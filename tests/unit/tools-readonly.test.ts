/**
 * tests/unit/tools-readonly.test.ts
 *
 * 覆盖 Task 2 验收:
 *  - 6 个工具已注册(目前真实注册 read_equipment / list_history;其它 4 个
 *    read_equipment / list_history / check_parts / load_sop 的预留注册留待
 *    Task 16/17 接入;本测试用 registerTool 临时塞 4 个 stub 验证注册表 API)。
 *  - read_equipment happy-path:fixtures/equipment.json 内 <EXAMPLE_CT_001>
 *    可读、summary/hash 字段齐全。
 *  - read_equipment 缺字段 → WOH_INVALID_ARGUMENT(error_code 已挂上)。
 *  - list_history 按时间倒序:fixture 里 CT 设备 ≥2 条;返回数组 occurred_at 倒序。
 *  - 5s 超时降级:通过 monkey-patch fs 让读取挂起,断言抛 WOH_TOOL_UNAVAILABLE。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { registerTool, listTools, invokeTool, __resetRegistry } from "../../src/tools/registry.js";
import { wohErrorCode, resolveWohError, isWohErrorCode } from "../../src/runtime/errors.js";
// 触发自注册
import "../../src/tools/equipment.js";
import "../../src/tools/history.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test("registry: 6 个工具可注册 + listTools 完整罗列", async () => {
  // 临时塞 4 个 stub(代表本轮尚未实现的 check_parts / load_sop /
  // request_confirmation / consume_part);read_equipment / list_history
  // 由 equipment.ts / history.ts 的自注册负责。
  const stubNames = ["check_parts", "load_sop", "request_confirmation", "consume_part"];
  for (const name of stubNames) {
    registerTool(
      name,
      { required: [], fields: {} },
      async () => ({ summary: `stub ${name}`, hash: "0".repeat(64) }),
    );
  }
  const all = listTools();
  for (const n of ["read_equipment", "list_history", ...stubNames]) {
    assert.ok(all.includes(n), `expected '${n}' to be registered; got ${JSON.stringify(all)}`);
  }
  assert.equal(all.length, 6, `expected exactly 6 tools, got ${all.length}`);
});

test("read_equipment: happy-path 返回 summary/hash/data", async () => {
  const res = await invokeTool(
    "read_equipment",
    { equipment_id: "<EXAMPLE_CT_001>" },
    { trace_id: "t-ct-1" },
  );
  assert.ok(res.summary.length > 0, "summary must not be empty");
  assert.match(res.hash, /^[a-f0-9]{64}$/, "hash must be 64-char hex");
  const data = res.data as { equipment_id: string; class: string; safety_class: string };
  assert.equal(data.equipment_id, "<EXAMPLE_CT_001>");
  assert.equal(data.class, "CT");
  assert.equal(data.safety_class, "A");
});

test("read_equipment: 缺 equipment_id → WOH_INVALID_ARGUMENT", async () => {
  await assert.rejects(
    invokeTool("read_equipment", {}, { trace_id: "t-ct-missing" }),
    (err: unknown) => {
      const code = wohErrorCode(err);
      assert.equal(code, "WOH_INVALID_ARGUMENT");
      // err.error_code 已挂在 Error 对象上,可直接读取
      assert.equal(
        (err as { error_code?: string }).error_code,
        "WOH_INVALID_ARGUMENT",
      );
      return true;
    },
  );
});

test("read_equipment: 查无此 ID → WOH_INVALID_ARGUMENT", async () => {
  await assert.rejects(
    invokeTool(
      "read_equipment",
      { equipment_id: "<EXAMPLE_NOT_EXIST>" },
      { trace_id: "t-ct-404" },
    ),
    (err: unknown) => {
      assert.equal(wohErrorCode(err), "WOH_INVALID_ARGUMENT");
      return true;
    },
  );
});

test("list_history: 按 occurred_at 倒序返回 ≥2 条", async () => {
  const res = await invokeTool(
    "list_history",
    { equipment_id: "<EXAMPLE_CT_001>", days: 90 },
    { trace_id: "t-history-ct" },
  );
  assert.match(res.hash, /^[a-f0-9]{64}$/);
  const records = res.data as Array<{ occurred_at: string }>;
  assert.ok(records.length >= 2, `expected ≥2 history records, got ${records.length}`);
  for (let i = 1; i < records.length; i++) {
    assert.ok(
      records[i - 1].occurred_at >= records[i].occurred_at,
      `records not time-desc at index ${i}: ${records[i - 1].occurred_at} < ${records[i].occurred_at}`,
    );
  }
});

test("list_history: days 非正数 → WOH_INVALID_ARGUMENT", async () => {
  await assert.rejects(
    invokeTool(
      "list_history",
      { equipment_id: "<EXAMPLE_CT_001>", days: 0 },
      { trace_id: "t-history-bad-days" },
    ),
    (err: unknown) => {
      assert.equal(wohErrorCode(err), "WOH_INVALID_ARGUMENT");
      return true;
    },
  );
});

test("read_equipment: 5s 超时降级 → WOH_TOOL_UNAVAILABLE", async () => {
  // 通过劫持 fs.readFile 让 read_equipment 内部读取挂起,触发 5s 超时。
  const realReadFile = fs.readFile;
  // 用一个永不 resolve 的 promise 替换 readFile。
  // 仅劫持 equipment fixture 路径,避免污染其它 test。
  const target = path.resolve(__dirname, "../../fixtures/equipment.json");
  (fs as { readFile: typeof fs.readFile }).readFile = ((p: unknown) => {
    if (typeof p === "string" && p === target) {
      return new Promise(() => {
        /* never resolves */
      });
    }
    return realReadFile(p as Parameters<typeof fs.readFile>[0]);
  }) as typeof fs.readFile;

  try {
    await assert.rejects(
      invokeTool(
        "read_equipment",
        { equipment_id: "<EXAMPLE_CT_001>" },
        { trace_id: "t-ct-timeout" },
      ),
      (err: unknown) => {
        const code = wohErrorCode(err);
        // err.error_code 是注册表 / handler 透传的稳定码
        assert.equal(
          (err as { error_code?: string }).error_code,
          "WOH_TOOL_UNAVAILABLE",
        );
        assert.equal(code, "WOH_TOOL_UNAVAILABLE");
        // isWohErrorCode 是字符串层面的类型守卫;这里用于 code 字符串本身
        assert.ok(isWohErrorCode(code));
        return true;
      },
    );
  } finally {
    (fs as { readFile: typeof fs.readFile }).readFile = realReadFile;
  }
});

test("teardown: 清空注册表", () => {
  __resetRegistry();
  assert.equal(listTools().length, 0);
});