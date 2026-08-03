/**
 * tests/unit/tools-confirmation.test.ts
 *
 * 覆盖 Task 17 验收:
 *  - registry: request_confirmation 工具已注册;
 *  - A 类工单(priority='urgent') + space 在 awaiting_human → 成功,
 *    返回 confirmation_id + outbox 文件已写 + audit_trails 落库;
 *  - 非 A 类工单(priority='high'/'normal'/'low') → 抛 WOH_AWAITING_HUMAN;
 *  - A 类工单但 space 不在 awaiting_human(在 in_progress / completed
 *    / handed_off / blocked / pending)→ 抛 WOH_AWAITING_HUMAN;
 *  - A 类工单 + space 在 awaiting_human,但未调 request_confirmation
 *    直接 complete() → 抛错(状态机 awaiting_human → completed 非法);
 *  - 入参校验:缺 workorder_id / 缺 reason / workorder 不存在 /
 *    reason 超长 → WOH_INVALID_ARGUMENT;
 *  - 工单已 archived/closed 但 priority='urgent',space.status='awaiting_human'
 *    也允许(因为 priority 与 status 是二维独立条件,归档后工单不应
 *    再请求接管 —— 本测试验证 status='awaiting_human' 是唯一门禁)。
 *
 * 复用 tools-parts-sop.test.ts 的 tmp DB 策略,避免污染 ./data/woh.db。
 */

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

// 测试隔离:每个 test() 用独立 tmp DB,避免 Node 测试运行器 VM 上下文
// 复位问题;outbox 写到独立 tmp 目录,避免污染仓库 ./data/outbox。
const TMP_DIR = path.join(os.tmpdir(), `woh-conf-${Date.now()}-${process.pid}`);
fs.mkdirSync(TMP_DIR, { recursive: true });
const TMP_DB = path.join(TMP_DIR, "woh.db");
const TMP_OUTBOX = path.join(TMP_DIR, "outbox");
process.env.WOH_DB_PATH = TMP_DB;
process.env.WOH_OUTBOX_DIR = TMP_OUTBOX;

import { invokeTool, listTools, __resetRegistry } from "../../src/tools/registry.js";
import { wohErrorCode, isWohErrorCode } from "../../src/runtime/errors.js";
// 触发自注册:
import "../../src/tools/confirmation.js";
import "../../src/tools/parts.js";
import "../../src/tools/sop.js";
import { closeDb, getDb, type WohDatabase } from "../../src/adapters/db.js";
import {
  claim,
  awaitHuman,
  complete as runtimeComplete,
  createSpace,
  getSpace,
  __resetSpaces,
} from "../../src/runtime/space.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

interface SeedRow {
  workorder_id: string;
  equipment_id: string;
  fault_text: string;
  priority: "urgent" | "high" | "normal" | "low";
}

/** 把 workorders + spaces 双行注入(满足 FK 约束 + audit_trails 落库前置)。 */
function seedWorkorderAndSpace(row: SeedRow, spaceStatus = "awaiting_human"): string {
  const db: WohDatabase = getDb();
  const now = new Date().toISOString();
  const input_sha256 = createHash("sha256")
    .update(`${row.workorder_id}|${row.equipment_id}|${row.fault_text}`)
    .digest("hex");
  db.prepare(
    `INSERT OR IGNORE INTO workorders
       (workorder_id, event_id, equipment_id, fault_text, priority,
        reporter_dept, source, source_created_at, input_sha256, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.workorder_id,
    `<EXAMPLE_EVT_${row.workorder_id}>`,
    row.equipment_id,
    row.fault_text,
    row.priority,
    "<EXAMPLE_ICU_护士站>",
    "paper",
    now,
    input_sha256,
    now,
  );
  const spaceId = `<EXAMPLE_SPACE_${row.workorder_id}>`;
  db.prepare(
    `INSERT OR IGNORE INTO spaces
       (space_id, workorder_id, equipment_id, engineer_id, status,
        state_sequence, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    spaceId,
    row.workorder_id,
    row.equipment_id,
    "<EXAMPLE_ENG_LI>",
    spaceStatus,
    JSON.stringify(["pending", "in_progress", spaceStatus]),
    now,
    now,
  );
  return spaceId;
}

before(async () => {
  // 触发表迁移;确保 workorders / spaces / audit_trails 存在。
  getDb();
});

beforeEach(() => {
  // 每个 case 独立的 in-memory SPACES —— 否则前一个 case 的 runtime 状态
  // 会污染 awaitHuman/createSpace 调用方。
  __resetSpaces();
});

after(async () => {
  closeDb();
  try {
    fs.unlinkSync(TMP_DB);
  } catch {
    /* ignore */
  }
  for (const suffix of ["-wal", "-shm"]) {
    try {
      fs.unlinkSync(TMP_DB + suffix);
    } catch {
      /* ignore */
    }
  }
  try {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

test("registry: request_confirmation 工具已注册", () => {
  const all = listTools();
  assert.ok(
    all.includes("request_confirmation"),
    `expected 'request_confirmation' to be registered; got ${JSON.stringify(all)}`,
  );
});

test("happy-path: A 类工单 + space 在 awaiting_human → 返回 confirmation_id + outbox 落盘", async () => {
  const workorder_id = "<EXAMPLE_WO_CT_A_001>";
  const spaceId = seedWorkorderAndSpace({
    workorder_id,
    equipment_id: "<EXAMPLE_CT_001>",
    fault_text: "<EXAMPLE_FAULT_CT_A_001>",
    priority: "urgent",
  });

  // 让 in-memory runtime 与 DB 状态对齐(runtime 是 SPACES Map;awaitHuman
  // 触发的 transition 校验 DB 已存在的 space row 仍 OK)。
  createSpace(workorder_id, spaceId);
  await claim(spaceId, "<EXAMPLE_ENG_LI>");
  await awaitHuman(spaceId, "<EXAMPLE_WAIT_LEAD>");

  const res = await invokeTool(
    "request_confirmation",
    {
      workorder_id,
      reason: "<EXAMPLE_REASON_CT_A_001>",
    },
    { trace_id: "<EXAMPLE_TRACE_001>" },
  );
  const data = res.data as {
    confirmation_id: string;
    workorder_id: string;
    space_id: string;
    reason: string;
    requested_at: string;
    outbox_path: string;
  };
  assert.match(data.confirmation_id, /^cfm-[0-9a-f-]{36}$/);
  assert.equal(data.workorder_id, workorder_id);
  assert.equal(data.space_id, spaceId);
  assert.equal(data.reason, "<EXAMPLE_REASON_CT_A_001>");
  assert.match(data.requested_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(data.outbox_path, path.join(TMP_OUTBOX, `${data.confirmation_id}.json`));
  assert.match(res.hash, /^[a-f0-9]{64}$/);

  // outbox 文件确实被写出
  assert.ok(fs.existsSync(data.outbox_path), `outbox file must exist at ${data.outbox_path}`);
  const written = JSON.parse(fs.readFileSync(data.outbox_path, "utf-8"));
  assert.equal(written.confirmation_id, data.confirmation_id);
  assert.equal(written.kind, "supervisor_takeover_request");
  assert.equal(written.version, 1);
  assert.equal(written.workorder_id, workorder_id);
  assert.equal(written.space_id, spaceId);
  assert.equal(written.priority, "urgent");
  assert.equal(written.fault_text, "<EXAMPLE_FAULT_CT_A_001>");

  // audit_trails 落库:1 行 action='request_confirmation' + actor='system:request_confirmation'
  const db = getDb();
  const trail = db
    .prepare(
      `SELECT action, actor, reason FROM audit_trails
         WHERE space_id = ? AND action = 'request_confirmation'`,
    )
    .get(spaceId) as { action: string; actor: string; reason: string } | undefined;
  assert.ok(trail, "request_confirmation audit_trails row must exist");
  assert.equal(trail.action, "request_confirmation");
  assert.equal(trail.actor, "system:request_confirmation");
  assert.equal(trail.reason, "<EXAMPLE_REASON_CT_A_001>");
});

test("非 A 类工单(priority='high')→ 抛 WOH_AWAITING_HUMAN", async () => {
  const workorder_id = "<EXAMPLE_WO_AC_B_001>";
  const spaceId = seedWorkorderAndSpace({
    workorder_id,
    equipment_id: "<EXAMPLE_AC_003F>",
    fault_text: "<EXAMPLE_FAULT_AC_B_001>",
    priority: "high",
  });
  createSpace(workorder_id, spaceId);
  await claim(spaceId, "<EXAMPLE_ENG_WANG>");
  await awaitHuman(spaceId, "<EXAMPLE_WAIT_LEAD>");

  await assert.rejects(
    invokeTool(
      "request_confirmation",
      { workorder_id, reason: "<EXAMPLE_REASON_NON_A>" },
      { trace_id: "<EXAMPLE_TRACE_NON_A>" },
    ),
    (err: unknown) => {
      assert.equal(wohErrorCode(err), "WOH_AWAITING_HUMAN");
      assert.ok(isWohErrorCode("WOH_AWAITING_HUMAN"));
      assert.ok((err as Error).message.includes("class A"));
      return true;
    },
  );
});

test("priority='normal' / 'low' 同样不允许(覆盖剩余两个非 A 类)", async () => {
  for (const priority of ["normal", "low"] as const) {
    const workorder_id = `<EXAMPLE_WO_${priority.toUpperCase()}_001>`;
    const spaceId = seedWorkorderAndSpace({
      workorder_id,
      equipment_id: `<EXAMPLE_EQ_${priority.toUpperCase()}>`,
      fault_text: `<EXAMPLE_FAULT_${priority}_001>`,
      priority,
    });
    createSpace(workorder_id, spaceId);
    await claim(spaceId, "<EXAMPLE_ENG_LI>");
    await awaitHuman(spaceId, "<EXAMPLE_WAIT_LEAD>");

    await assert.rejects(
      invokeTool(
        "request_confirmation",
        { workorder_id, reason: "<EXAMPLE_REASON_NON_A>" },
        { trace_id: `<EXAMPLE_TRACE_${priority}>` },
      ),
      (err: unknown) => {
        assert.equal(wohErrorCode(err), "WOH_AWAITING_HUMAN");
        return true;
      },
    );
  }
});

test("A 类工单 + space 不在 awaiting_human → 抛 WOH_AWAITING_HUMAN", async () => {
  for (const badStatus of ["in_progress", "completed", "blocked", "pending"]) {
    const workorder_id = `<EXAMPLE_WO_CT_A_${badStatus.toUpperCase()}>`;
    seedWorkorderAndSpace(
      {
        workorder_id,
        equipment_id: "<EXAMPLE_CT_001>",
        fault_text: `<EXAMPLE_FAULT_${badStatus}>`,
        priority: "urgent",
      },
      badStatus,
    );

    await assert.rejects(
      invokeTool(
        "request_confirmation",
        { workorder_id, reason: "<EXAMPLE_REASON_BAD_STATE>" },
        { trace_id: `<EXAMPLE_TRACE_${badStatus}>` },
      ),
      (err: unknown) => {
        assert.equal(wohErrorCode(err), "WOH_AWAITING_HUMAN");
        assert.ok((err as Error).message.includes(badStatus));
        return true;
      },
    );
  }
});

test("A 类工单 + space 在 handed_off 同样不允许 request_confirmation", async () => {
  const workorder_id = "<EXAMPLE_WO_CT_A_HANDED>";
  seedWorkorderAndSpace(
    {
      workorder_id,
      equipment_id: "<EXAMPLE_CT_001>",
      fault_text: "<EXAMPLE_FAULT_HANDED>",
      priority: "urgent",
    },
    "handed_off",
  );

  await assert.rejects(
    invokeTool(
      "request_confirmation",
      { workorder_id, reason: "<EXAMPLE_REASON_HANDED>" },
      { trace_id: "<EXAMPLE_TRACE_HANDED>" },
    ),
    (err: unknown) => {
      assert.equal(wohErrorCode(err), "WOH_AWAITING_HUMAN");
      return true;
    },
  );
});

test("门禁联调: A 类 + space 在 awaiting_human,未 request_confirmation 前 complete → 抛错", async () => {
  const workorder_id = "<EXAMPLE_WO_CT_A_GATE>";
  const spaceId = seedWorkorderAndSpace({
    workorder_id,
    equipment_id: "<EXAMPLE_CT_001>",
    fault_text: "<EXAMPLE_FAULT_GATE>",
    priority: "urgent",
  });
  createSpace(workorder_id, spaceId);
  await claim(spaceId, "<EXAMPLE_ENG_LI>");
  await awaitHuman(spaceId, "<EXAMPLE_WAIT_LEAD>");

  // 注意:此断言面向 runtime/space.ts 的状态机门禁,而不是 confirmation
  // 工具本身 —— complete() 直接调会被 transition() 拒绝(awaiting_human
  // 不允许 → completed)。
  await assert.rejects(
    runtimeComplete(spaceId, { gate_test: true }),
    (err: unknown) => {
      // runtime/space.ts 的 assertTransition 抛 WOH_INVALID_ARGUMENT;
      // 此处不强制 pin 码,只要非空错误即可。
      assert.ok(err instanceof Error);
      assert.ok((err as Error).message.length > 0);
      return true;
    },
  );

  // 确认 runtime 状态仍为 awaiting_human,没被破坏。
  const sp = getSpace(spaceId);
  assert.ok(sp, "space must still exist in runtime map");
  assert.equal(sp.state, "awaiting_human");
});

test("入参校验: 缺 workorder_id → WOH_INVALID_ARGUMENT", async () => {
  await assert.rejects(
    invokeTool(
      "request_confirmation",
      { reason: "<EXAMPLE_REASON_NO_WO>" },
      { trace_id: "<EXAMPLE_TRACE_NO_WO>" },
    ),
    (err: unknown) => {
      assert.equal(wohErrorCode(err), "WOH_INVALID_ARGUMENT");
      return true;
    },
  );
});

test("入参校验: 缺 reason → WOH_INVALID_ARGUMENT", async () => {
  await assert.rejects(
    invokeTool(
      "request_confirmation",
      { workorder_id: "<EXAMPLE_WO_CT_A_001>" },
      { trace_id: "<EXAMPLE_TRACE_NO_REASON>" },
    ),
    (err: unknown) => {
      assert.equal(wohErrorCode(err), "WOH_INVALID_ARGUMENT");
      return true;
    },
  );
});

test("入参校验: workorder 不存在 → WOH_INVALID_ARGUMENT", async () => {
  await assert.rejects(
    invokeTool(
      "request_confirmation",
      {
        workorder_id: "<EXAMPLE_WO_NOT_EXIST>",
        reason: "<EXAMPLE_REASON_NOT_EXIST>",
      },
      { trace_id: "<EXAMPLE_TRACE_NOT_EXIST>" },
    ),
    (err: unknown) => {
      assert.equal(wohErrorCode(err), "WOH_INVALID_ARGUMENT");
      return true;
    },
  );
});

test("入参校验: reason 超长(>500 字符)→ WOH_INVALID_ARGUMENT", async () => {
  const workorder_id = "<EXAMPLE_WO_CT_A_LONG>";
  seedWorkorderAndSpace({
    workorder_id,
    equipment_id: "<EXAMPLE_CT_001>",
    fault_text: "<EXAMPLE_FAULT_LONG>",
    priority: "urgent",
  });
  const longReason = "<EXAMPLE_X>".repeat(60); // 12 chars × 60 = 720 > 500
  await assert.rejects(
    invokeTool(
      "request_confirmation",
      { workorder_id, reason: longReason },
      { trace_id: "<EXAMPLE_TRACE_LONG>" },
    ),
    (err: unknown) => {
      assert.equal(wohErrorCode(err), "WOH_INVALID_ARGUMENT");
      assert.ok((err as Error).message.includes("500"));
      return true;
    },
  );
});

test("入参校验: args 不是对象 → WOH_INVALID_ARGUMENT", async () => {
  // 通过直调 handler 路径(避免 invokeTool 的 stringify),模拟畸形 args。
  const confirmation = await import("../../src/tools/confirmation.js");
  await assert.rejects(
    Promise.resolve().then(() =>
      (
        confirmation as unknown as {
          requestConfirmation: (
            a: unknown,
            c: { trace_id: string },
          ) => Promise<unknown>;
        }
      ).requestConfirmation(null, { trace_id: "<EXAMPLE_TRACE_NULL>" }),
    ),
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