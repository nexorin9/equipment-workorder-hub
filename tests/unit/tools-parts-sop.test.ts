/**
 * tests/unit/tools-parts-sop.test.ts
 *
 * 覆盖 Task 16 验收:
 *  - check_parts: happy-path / 缺 part_codes / 查无此 part_code;
 *  - consume_part: 扣减成功(剩余 > safety_stock)/ 扣减后 < safety_stock
 *    抛 WOH_PARTS_LOW 并挂 reorder_draft / 缺字段 / 非正整数 qty;
 *  - 异常抛出后 part_usages 行**已落库**(工单物理消耗不能因告警被回滚);
 *  - load_sop: 已知类目(exists=true)/ 未知类目(exists=false)/
 *    缺 equipment_class → WOH_INVALID_ARGUMENT;
 *  - 5s 超时降级。
 *
 * 注意:每个测试用例都用 :memory: SQLite(通过 process.env.WOH_DB_PATH),
 * 避免污染仓库的 ./data/woh.db。
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

// 用 tmp 文件跑 part_usages —— :memory: DB 在 Node 测试运行器下可能被
// per-test VM 上下文复位,跨 test() 块的状态会丢;改用唯一的 tmp 文件
// 既不污染 ./data/woh.db,又能让多步场景(part_usages 行累计)跨断言可见。
// 设置位置在 import 之后(ESM hoists imports),但 parts.ts 仅在
// handler 内调 getDb() —— registerTool 自注册不打开 DB,所以 env 仍生效。
const TMP_DB = path.join(
  os.tmpdir(),
  `woh-test-${Date.now()}-${process.pid}.db`,
);
process.env.WOH_DB_PATH = TMP_DB;

import { invokeTool, listTools, __resetRegistry } from "../../src/tools/registry.js";
import { wohErrorCode, isWohErrorCode } from "../../src/runtime/errors.js";
// 触发自注册:
import "../../src/tools/parts.js";
import "../../src/tools/sop.js";
import { closeDb, getDb, type WohDatabase } from "../../src/adapters/db.js";
import { createHash } from "node:crypto";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Insert a stub workorder row + matching space row so that the FK constraints
 * on part_usages / space_steps are satisfied. 生产路径里这两行由 inbox
 * adapter / runtime.space.ts 落库,本测试只关心 parts 工具本身的逻辑。
 */
function seedWorkorder(
  workorder_id: string,
  equipment_id = "<EXAMPLE_VENT_003>",
  priority: "urgent" | "high" | "normal" | "low" = "high",
): void {
  const db: WohDatabase = getDb();
  const now = new Date().toISOString();
  const fault_text = `<EXAMPLE_FAULT_${workorder_id}>`;
  const input_sha256 = createHash("sha256")
    .update(`${workorder_id}|${equipment_id}|${fault_text}`)
    .digest("hex");
  db.prepare(
    `INSERT OR IGNORE INTO workorders
       (workorder_id, event_id, equipment_id, fault_text, priority,
        reporter_dept, source, source_created_at, input_sha256, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    workorder_id,
    `<EXAMPLE_EVT_${workorder_id}>`,
    equipment_id,
    fault_text,
    priority,
    "<EXAMPLE_ICU_护士站>",
    "paper",
    now,
    input_sha256,
    now,
  );
  db.prepare(
    `INSERT OR IGNORE INTO spaces
       (space_id, workorder_id, equipment_id, engineer_id, status,
        state_sequence, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'in_progress', ?, ?, ?)`,
  ).run(
    `<EXAMPLE_SPACE_${workorder_id}>`,
    workorder_id,
    equipment_id,
    "<EXAMPLE_ENG_LI>",
    '["pending","in_progress"]',
    now,
    now,
  );
}

before(async () => {
  // 触发表迁移,确保 part_usages / workorders / spaces 等表存在。
  getDb();
  seedWorkorder("<EXAMPLE_WO_VENT_001>");
  seedWorkorder("<EXAMPLE_WO_CT_001>", "<EXAMPLE_CT_001>", "urgent");
});

after(async () => {
  closeDb();
  try {
    fs.unlinkSync(TMP_DB);
  } catch {
    /* ignore */
  }
  // WAL 副产物也清一下。
  for (const suffix of ["-wal", "-shm"]) {
    try {
      fs.unlinkSync(TMP_DB + suffix);
    } catch {
      /* ignore */
    }
  }
});

test("registry: check_parts / consume_part / load_sop 三个新工具已注册", () => {
  const all = listTools();
  for (const n of ["check_parts", "consume_part", "load_sop"]) {
    assert.ok(all.includes(n), `expected '${n}' to be registered; got ${JSON.stringify(all)}`);
  }
});

test("check_parts: happy-path 返回 qty_available / safety_stock / status", async () => {
  const res = await invokeTool(
    "check_parts",
    { part_codes: ["<EXAMPLE_PART_CT_TUBE>"] },
    { trace_id: "t-check-ok" },
  );
  assert.match(res.hash, /^[a-f0-9]{64}$/);
  const items = res.data as Array<{
    part_code: string;
    qty_available: number;
    safety_stock: number;
    status: string;
  }>;
  assert.equal(items.length, 1);
  assert.equal(items[0].part_code, "<EXAMPLE_PART_CT_TUBE>");
  assert.equal(items[0].safety_stock, 1);
  // fixture qty_available=2,无消耗时 remaining=2 ≥ safety_stock=1 → ok。
  assert.equal(items[0].qty_available, 2);
  assert.equal(items[0].status, "ok");
});

test("check_parts: 缺 part_codes → WOH_INVALID_ARGUMENT", async () => {
  await assert.rejects(
    invokeTool("check_parts", {}, { trace_id: "t-check-missing" }),
    (err: unknown) => {
      assert.equal(wohErrorCode(err), "WOH_INVALID_ARGUMENT");
      return true;
    },
  );
});

test("check_parts: 查无此 part_code → WOH_INVALID_ARGUMENT", async () => {
  await assert.rejects(
    invokeTool(
      "check_parts",
      { part_codes: ["<EXAMPLE_NOT_EXIST>"] },
      { trace_id: "t-check-404" },
    ),
    (err: unknown) => {
      assert.equal(wohErrorCode(err), "WOH_INVALID_ARGUMENT");
      return true;
    },
  );
});

test("consume_part: 扣减成功且剩余 > 安全库存(返回 status=ok)", async () => {
  // 备件 <EXAMPLE_PART_VENT_FILTER> qty_available=12 / safety_stock=6,扣 1 仍 ok。
  const res = await invokeTool(
    "consume_part",
    {
      workorder_id: "<EXAMPLE_WO_VENT_001>",
      part_code: "<EXAMPLE_PART_VENT_FILTER>",
      qty: 1,
      operator: "<EXAMPLE_ENG_LI>",
    },
    { trace_id: "t-consume-ok" },
  );
  const data = res.data as {
    usage_id: number;
    part_code: string;
    consumed_qty: number;
    current_remaining: number;
    safety_stock: number;
    status: string;
  };
  assert.equal(data.part_code, "<EXAMPLE_PART_VENT_FILTER>");
  assert.equal(data.consumed_qty, 1);
  assert.equal(data.current_remaining, 11);
  assert.equal(data.safety_stock, 6);
  assert.equal(data.status, "ok");
  assert.ok(data.usage_id > 0, "usage_id must be positive");
});

test(
  "consume_part: 扣减后剩余 < 安全库存 → 抛 WOH_PARTS_LOW + reorder_draft;且 part_usages 已落库",
  async () => {
    // <EXAMPLE_PART_CT_TUBE>:qty_available=2,safety_stock=1;
    // 先扣 1 → remaining=1(仍 ok),再扣 1 → remaining=0 → critical < safety → 抛。
    const r1 = await invokeTool(
      "consume_part",
      {
        workorder_id: "<EXAMPLE_WO_CT_001>",
        part_code: "<EXAMPLE_PART_CT_TUBE>",
        qty: 1,
        operator: "<EXAMPLE_ENG_LI>",
      },
      { trace_id: "t-consume-1" },
    );
    assert.equal(
      (r1.data as { status: string }).status,
      "ok",
      "first ct_tube consumption should still be ok",
    );

    await assert.rejects(
      invokeTool(
        "consume_part",
        {
          workorder_id: "<EXAMPLE_WO_CT_001>",
          part_code: "<EXAMPLE_PART_CT_TUBE>",
          qty: 1,
          operator: "<EXAMPLE_ENG_LI>",
        },
        { trace_id: "t-consume-low" },
      ),
      (err: unknown) => {
        assert.equal(wohErrorCode(err), "WOH_PARTS_LOW");
        assert.ok(isWohErrorCode("WOH_PARTS_LOW"));
        const data = (err as { data?: unknown }).data as {
          usage_id: number;
          current_remaining: number;
          reorder_draft: {
            part_code: string;
            reorder_qty: number;
            reason: string;
            generated_at: string;
          };
        };
        assert.ok(data && typeof data === "object", "err.data must be attached");
        assert.equal(data.current_remaining, 0);
        assert.equal(data.reorder_draft.part_code, "<EXAMPLE_PART_CT_TUBE>");
        assert.ok(data.reorder_draft.reorder_qty >= 1);
        assert.match(data.reorder_draft.generated_at, /^\d{4}-\d{2}-\d{2}T/);
        assert.ok(data.reorder_draft.reason.includes("WOH_PARTS_LOW"));
        return true;
      },
    );

    // 物理消耗不回滚:part_usages 应当有 2 行(ct_tube × qty=1 × 2 次)。
    const db = getDb();
    const row = db
      .prepare(
        "SELECT COUNT(*) AS n FROM part_usages WHERE workorder_id = ? AND part_code = ?",
      )
      .get("<EXAMPLE_WO_CT_001>", "<EXAMPLE_PART_CT_TUBE>") as { n: number };
    assert.equal(
      row.n,
      2,
      "part_usages must contain 2 rows for ct_tube under wo_ct_001",
    );
  },
);

test("consume_part: 缺字段 → WOH_INVALID_ARGUMENT", async () => {
  await assert.rejects(
    invokeTool(
      "consume_part",
      { workorder_id: "<EXAMPLE_WO_X>", part_code: "<EXAMPLE_PART_X>", qty: 1 },
      { trace_id: "t-consume-missing-op" },
    ),
    (err: unknown) => {
      assert.equal(wohErrorCode(err), "WOH_INVALID_ARGUMENT");
      return true;
    },
  );
});

test("consume_part: qty 非正整数 → WOH_INVALID_ARGUMENT", async () => {
  await assert.rejects(
    invokeTool(
      "consume_part",
      {
        workorder_id: "<EXAMPLE_WO_X>",
        part_code: "<EXAMPLE_PART_VENT_FILTER>",
        qty: 0,
        operator: "<EXAMPLE_ENG_LI>",
      },
      { trace_id: "t-consume-qty-zero" },
    ),
    (err: unknown) => {
      assert.equal(wohErrorCode(err), "WOH_INVALID_ARGUMENT");
      return true;
    },
  );
  await assert.rejects(
    invokeTool(
      "consume_part",
      {
        workorder_id: "<EXAMPLE_WO_X>",
        part_code: "<EXAMPLE_PART_VENT_FILTER>",
        qty: 1.5,
        operator: "<EXAMPLE_ENG_LI>",
      },
      { trace_id: "t-consume-qty-float" },
    ),
    (err: unknown) => {
      assert.equal(wohErrorCode(err), "WOH_INVALID_ARGUMENT");
      return true;
    },
  );
});

test("load_sop: 已知类目 ct → exists=true + notes + tools", async () => {
  const res = await invokeTool(
    "load_sop",
    { equipment_class: "CT" },
    { trace_id: "t-sop-ct" },
  );
  const data = res.data as {
    equipment_class: string;
    exists: boolean;
    classId: string | null;
    className: string | null;
    notes_count: number;
    tools_count: number;
  };
  assert.equal(data.equipment_class, "CT");
  assert.equal(data.exists, true);
  assert.equal(typeof data.classId, "string");
  assert.equal(typeof data.className, "string");
  assert.ok(data.notes_count >= 1, "CT 类目至少 1 条 note");
  assert.ok(data.tools_count >= 1, "CT 类目至少 1 个 tool signature");
});

test("load_sop: 未知类目 → exists=false(不抛错)", async () => {
  const res = await invokeTool(
    "load_sop",
    { equipment_class: "<EXAMPLE_UNKNOWN_CLASS>" },
    { trace_id: "t-sop-unknown" },
  );
  const data = res.data as { exists: boolean; notes_count: number; tools_count: number };
  assert.equal(data.exists, false);
  assert.equal(data.notes_count, 0);
  assert.equal(data.tools_count, 0);
});

test("load_sop: 缺 equipment_class → WOH_INVALID_ARGUMENT", async () => {
  await assert.rejects(
    invokeTool("load_sop", {}, { trace_id: "t-sop-missing" }),
    (err: unknown) => {
      assert.equal(wohErrorCode(err), "WOH_INVALID_ARGUMENT");
      return true;
    },
  );
});

test("teardown: 清空注册表", () => {
  __resetRegistry();
  assert.equal(listTools().length, 0);
});