/**
 * tests/unit/cases.test.ts
 *
 * 覆盖 Task 18 验收:
 *  - workorderCases 注册表恰好 6 个 case
 *  - A 类 case(ct_fault)含 request_confirmation expected_step
 *  - human_takeover case 含 handOff expected_step
 *  - 每个 case.body 可独立跑通,产出:
 *      · steps_executed 至少包含 expected_steps 的所有元素(超集)
 *      · states_sequence 与 expected_states 一致(顺序匹配)
 *      · human_actions 与 expected_human_actions 一致
 *      · 完成时 final_state 至少处于 in_progress / completed / blocked
 *  - caseSummaries() 输出 6 行
 *  - findCase("ct_fault") 命中;findCase("not_exist") undefined
 *  - casesByEquipmentClass("ct") 至少包含 ct_fault + patrol_found
 *
 * 复用 Task 17 测试夹具的 tmp DB 隔离策略,避免污染 ./data/woh.db;
 * 工具走 toolOverride mock(避免 fixture 缺数据时硬失败)。
 */

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";

const TMP_DIR = path.join(os.tmpdir(), `woh-cases-${Date.now()}-${process.pid}`);
fs.mkdirSync(TMP_DIR, { recursive: true });
const TMP_DB = path.join(TMP_DIR, "woh.db");
process.env.WOH_DB_PATH = TMP_DB;
process.env.WOH_OUTBOX_DIR = path.join(TMP_DIR, "outbox");

import {
  setToolOverride,
  resetState,
  mutex,
} from "../../src/runtime/state.js";
import {
  __resetSpaces,
  getSpace,
} from "../../src/runtime/space.js";
import {
  __resetRegistry,
  registerTool,
  type ToolHandler,
} from "../../src/tools/registry.js";
import {
  workorderCases,
  findCase,
  casesByEquipmentClass,
  caseSummaries,
  type CaseContext,
} from "../../src/cases/index.js";

/** mock 一个工具:始终返回 success summary,支持携带 result 详情。 */
const mockTool = (summary: string, extra?: Record<string, unknown>): ToolHandler =>
  async (args, _ctx) => ({
    summary,
    hash: "deadbeef".repeat(8),
    data: { ...(extra ?? {}), echo_args: args },
  });

/** mock request_confirmation:模拟 outbox 写文件并返回 confirmation_id。 */
const mockConfirmation: ToolHandler = async (args) => {
  const confirmationId = `cfm-mock-${Date.now()}`;
  return {
    summary: "request_confirmation 已入 outbox",
    hash: "f".repeat(64),
    data: {
      confirmation_id: confirmationId,
      workorder_id: (args as { workorder_id?: string })?.workorder_id,
      reason: (args as { reason?: string })?.reason,
      outbox_path: `/tmp/outbox/${confirmationId}.json`,
    },
  };
};

/** 安装 6 个工具的 mock override。 */
function installOverrides(): void {
  const m = new Map<string, ToolHandler>();
  m.set("read_equipment", mockTool("read_equipment mock ok"));
  m.set("list_history", mockTool("list_history mock ok"));
  m.set("check_parts", mockTool("check_parts mock ok"));
  m.set("load_sop", mockTool("load_sop mock ok", { notes_count: 1, tools_count: 1 }));
  m.set("request_confirmation", mockConfirmation);
  m.set(
    "consume_part",
    mockTool("consume_part mock ok", { usage_id: 1, remaining: 4 }),
  );
  setToolOverride(m);
}

/** 同步等待 mutex 当前与 pending waiters 全部清空。 */
async function drainMutex(): Promise<void> {
  // 等当前 holder 释放
  for (let i = 0; i < 50 && mutex.isLocked(); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

const PLACEHOLDER_SCHEMA = (): { required: string[]; fields: Record<string, "string" | "number" | "boolean" | "object" | "array"> } => ({
  required: [],
  fields: { args: "object" },
});

/** 注册一个空 registry,然后用 mock 填充;每个 case body 都用同一组 mock。 */
function freshRegistry(): void {
  __resetRegistry();
  // 注册同名工具,handler 返回与 mockTool 一致的形态;
  // toolOverride 优先级最高,所以这里 registerTool 只是「占位」,避免
  // 真实 fixture 在测试环境缺失时报 WOH_TOOL_UNAVAILABLE。
  registerTool(
    "read_equipment",
    PLACEHOLDER_SCHEMA(),
    async (args) => ({
      summary: "read_equipment registry placeholder",
      hash: "0".repeat(64),
      data: args,
    }),
  );
  registerTool("list_history", PLACEHOLDER_SCHEMA(), async (args) => ({
    summary: "list_history registry placeholder",
    hash: "0".repeat(64),
    data: args,
  }));
  registerTool("check_parts", PLACEHOLDER_SCHEMA(), async (args) => ({
    summary: "check_parts registry placeholder",
    hash: "0".repeat(64),
    data: args,
  }));
  registerTool("load_sop", PLACEHOLDER_SCHEMA(), async (args) => ({
    summary: "load_sop registry placeholder",
    hash: "0".repeat(64),
    data: args,
  }));
  registerTool("request_confirmation", PLACEHOLDER_SCHEMA(), mockConfirmation);
  registerTool("consume_part", PLACEHOLDER_SCHEMA(), async (args) => ({
    summary: "consume_part registry placeholder",
    hash: "0".repeat(64),
    data: args,
  }));
}

const baseCtx = (workorder_id: string, equipment_id: string, priority: CaseContext["priority"]): CaseContext => ({
  workorder_id,
  equipment_id,
  engineer_id: `eng-${workorder_id}`,
  priority,
});

before(() => {
  installOverrides();
  freshRegistry();
});

beforeEach(() => {
  __resetSpaces();
  // resetState 不清 spaces,所以这里手动清 SPACES
  installOverrides();
});

after(async () => {
  resetState();
  __resetRegistry();
  __resetSpaces();
  await drainMutex();
  // 清理 tmp 目录
  try {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

/* ============================================================================
 * 注册表形状
 * ==========================================================================*/

test("workorderCases 注册表恰好 6 个 case", () => {
  assert.equal(workorderCases.length, 6);
});

test("注册表 id 与 priority 与 requires_confirmation 与 spec 一致", () => {
  const byId = Object.fromEntries(workorderCases.map((c) => [c.id, c]));
  // ct_fault: A 类(urgent),必走 request_confirmation
  assert.equal(byId["ct_fault"].priority, "urgent");
  assert.equal(byId["ct_fault"].requires_confirmation, true);
  // ac_airflow / vacuum_alarm / patrol_found / human_takeover / restart_recovery: 非 A 类
  assert.equal(byId["ac_airflow"].requires_confirmation, false);
  assert.equal(byId["vacuum_alarm"].requires_confirmation, false);
  assert.equal(byId["patrol_found"].requires_confirmation, false);
  assert.equal(byId["human_takeover"].requires_confirmation, false);
  assert.equal(byId["restart_recovery"].requires_confirmation, false);
});

test("A 类 case(ct_fault)expected_steps 含 request_confirmation", () => {
  const ct = findCase("ct_fault");
  assert.ok(ct, "ct_fault must exist");
  assert.ok(
    ct.expected_steps.includes("request_confirmation"),
    "A 类工单 expected_steps 必须含 request_confirmation",
  );
  assert.ok(
    ct.expected_human_actions.includes("request_confirmation"),
    "A 类工单 expected_human_actions 必须含 request_confirmation",
  );
  assert.ok(
    ct.expected_human_actions.includes("handOff"),
    "A 类工单 expected_human_actions 必须含 handOff",
  );
  assert.ok(
    ct.expected_human_actions.includes("resume"),
    "A 类工单 expected_human_actions 必须含 resume",
  );
});

test("human_takeover case 含 handOff + resume expected_step", () => {
  const c = findCase("human_takeover");
  assert.ok(c, "human_takeover must exist");
  assert.ok(c.expected_human_actions.includes("handOff"));
  assert.ok(c.expected_human_actions.includes("resume"));
  // expected_states 必须经过 handed_off
  assert.ok(c.expected_states.includes("handed_off"));
});

test("restart_recovery case 含 markBlocked + blocked 状态", () => {
  const c = findCase("restart_recovery");
  assert.ok(c, "restart_recovery must exist");
  assert.ok(c.expected_human_actions.includes("markBlocked"));
  assert.ok(c.expected_states.includes("blocked"));
});

test("findCase 按 id 查找;未命中返回 undefined", () => {
  assert.ok(findCase("ct_fault"));
  assert.ok(findCase("ac_airflow"));
  assert.ok(findCase("vacuum_alarm"));
  assert.ok(findCase("patrol_found"));
  assert.ok(findCase("human_takeover"));
  assert.ok(findCase("restart_recovery"));
  assert.equal(findCase("not_exist"), undefined);
});

test("casesByEquipmentClass 按设备类别过滤", () => {
  const ctCases = casesByEquipmentClass("ct");
  assert.ok(ctCases.length >= 2, "ct 至少 ct_fault + patrol_found");
  const ids = ctCases.map((c) => c.id);
  assert.ok(ids.includes("ct_fault"));
  assert.ok(ids.includes("patrol_found"));
});

test("caseSummaries 输出 6 行,字段齐", () => {
  const s = caseSummaries();
  assert.equal(s.length, 6);
  for (const r of s) {
    assert.ok(typeof r.id === "string");
    assert.ok(typeof r.name === "string");
    assert.ok(typeof r.equipment_class === "string");
    assert.ok(typeof r.priority === "string");
    assert.ok(typeof r.requires_confirmation === "boolean");
    assert.ok(typeof r.expected_steps_count === "number");
    assert.ok(r.expected_steps_count > 0);
  }
});

/* ============================================================================
 * 每个 case body 都能跑通并产出预期序列
 * ==========================================================================*/

test("ct_fault body: 完整状态机 + 工具序列 + 人工动作", async () => {
  __resetSpaces();
  const ctx = baseCtx("<EXAMPLE_WO_CT_001>", "CT-001", "urgent");
  const result = await workorderCases[0].body(ctx);

  assert.equal(result.final_state, "completed");
  // steps_executed 必须包含 expected_steps(超集即可)
  for (const s of workorderCases[0].expected_steps) {
    assert.ok(
      result.steps_executed.includes(s),
      `ct_fault steps_executed missing ${s}`,
    );
  }
  // states_sequence 顺序必须匹配 expected_states
  assert.deepEqual(result.states_sequence, workorderCases[0].expected_states);
  // human_actions 必须包含 expected_human_actions
  for (const h of workorderCases[0].expected_human_actions) {
    assert.ok(
      result.human_actions.includes(h),
      `ct_fault human_actions missing ${h}`,
    );
  }
  // 内存中的 space 状态也应等于 final_state
  assert.equal(getSpace(result.space_id)?.state, result.final_state);
});

test("ac_airflow body: B 类工单不经过 awaiting_human / handed_off", async () => {
  __resetSpaces();
  const ctx = baseCtx("<EXAMPLE_WO_AC_001>", "AC-3F-01", "high");
  const result = await workorderCases[1].body(ctx);

  assert.equal(result.final_state, "completed");
  assert.deepEqual(
    result.states_sequence,
    workorderCases[1].expected_states,
  );
  assert.equal(result.human_actions.length, 0);
  // 没有 A 类门禁
  assert.ok(!result.states_sequence.includes("awaiting_human"));
  assert.ok(!result.states_sequence.includes("handed_off"));
  // 包含 consume_part
  assert.ok(result.steps_executed.includes("consume_part"));
});

test("vacuum_alarm body: normal 工单完成", async () => {
  __resetSpaces();
  const ctx = baseCtx("<EXAMPLE_WO_VAC_001>", "VAC-ER-01", "normal");
  const result = await workorderCases[2].body(ctx);

  assert.equal(result.final_state, "completed");
  assert.deepEqual(
    result.states_sequence,
    workorderCases[2].expected_states,
  );
  // 不扣减备件(只是巡查报警)
  assert.ok(!result.steps_executed.includes("consume_part"));
});

test("patrol_found body: low 巡检工单完成", async () => {
  __resetSpaces();
  const ctx = baseCtx("<EXAMPLE_WO_PATROL_001>", "CT-001", "low");
  const result = await workorderCases[3].body(ctx);

  assert.equal(result.final_state, "completed");
  assert.deepEqual(
    result.states_sequence,
    workorderCases[3].expected_states,
  );
  assert.equal(result.human_actions.length, 0);
});

test("human_takeover body: 班长接管后工程师续接", async () => {
  __resetSpaces();
  const ctx = baseCtx("<EXAMPLE_WO_MRI_001>", "MRI-01", "high");
  const result = await workorderCases[4].body(ctx);

  assert.equal(result.final_state, "completed");
  assert.deepEqual(
    result.states_sequence,
    workorderCases[4].expected_states,
  );
  // 必有 handOff / resume 人工动作
  assert.ok(result.human_actions.includes("handOff"));
  assert.ok(result.human_actions.includes("resume"));
});

test("restart_recovery body: 工具超时 → blocked → handOff → resume → 完成", async () => {
  __resetSpaces();
  const ctx = baseCtx("<EXAMPLE_WO_RECOVER_001>", "AC-3F-01", "high");
  const result = await workorderCases[5].body(ctx);

  // final_state = completed(走合法状态机路径 blocked → handed_off → in_progress → completed)
  assert.equal(result.final_state, "completed");
  // 状态序列必经 blocked + handed_off + in_progress
  assert.ok(result.states_sequence.includes("blocked"));
  assert.ok(result.states_sequence.includes("handed_off"));
  // 人工动作含 markBlocked + handOff + resume
  assert.ok(result.human_actions.includes("markBlocked"));
  assert.ok(result.human_actions.includes("handOff"));
  assert.ok(result.human_actions.includes("resume"));
  // states_sequence 与 expected_states 严格一致
  assert.deepEqual(
    result.states_sequence,
    workorderCases[5].expected_states,
  );
});

/* ============================================================================
 * 跨 case 共享空间隔离
 * ==========================================================================*/

test("跨 case body 不互相污染 SPACES", async () => {
  __resetSpaces();
  const ctxA = baseCtx("<EXAMPLE_WO_A>", "CT-001", "urgent");
  const ctxB = baseCtx("<EXAMPLE_WO_B>", "AC-01", "high");
  const [resA, resB] = await Promise.all([
    workorderCases[0].body(ctxA),
    workorderCases[1].body(ctxB),
  ]);
  assert.notEqual(resA.space_id, resB.space_id);
  assert.equal(resA.final_state, "completed");
  assert.equal(resB.final_state, "completed");
  // 两 space 都在内存
  assert.ok(getSpace(resA.space_id));
  assert.ok(getSpace(resB.space_id));
});

test("ct_fault expected_audit_min >= 8(防止 audit trail 漏步)", () => {
  const c = findCase("ct_fault");
  assert.ok(c!.expected_audit_min >= 8);
});
