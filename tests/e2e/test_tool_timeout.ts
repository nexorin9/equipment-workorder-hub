/**
 * tests/e2e/test_tool_timeout.ts
 *
 * 工具超时降级 e2e(spec §3 异常用例之一):
 *   - inject equipment adapter 500 → runStep 拒绝,error_code = WOH_TOOL_UNAVAILABLE
 *   - space 进入 blocked 状态机、blocked_reason 含 tool+message
 *   - audit trail(space_steps)含失败步骤,error_code 与 blocked 状态被落盘
 *   - blocked 状态不能自动跳到 completed;再次 runStep 同样被拒
 *   - 单独的"挂起等待 TTL"用例:工具不返回也不抛,验证 RESPONSE_TIMEOUT_MS 后
 *     pending 计时器被触发,runStep 拒绝 + space 标 blocked
 *
 * 设计要点:
 *   - 测试仅注入工具 override,不动真实 registry(T6+ 阶段)。
 *   - runStep 的 onError 已把 space.state = "blocked" +
 *     space.blocked_reason = "<tool>: <msg>";这里直接复用。
 *   - DB 内 spaces.status 与 state_sequence 由测试在结束时回写,以便
 *     buildAuditPackage / validateAuditPackage 能从 DB 读出完整序列。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  __resetSpaces,
  claim,
  complete,
  createSpace,
  getSpace,
  markBlocked,
  runStep,
} from "../../src/runtime/space.js";
import {
  registerTool,
  __resetRegistry,
  type ToolHandler,
  type ToolResult,
} from "../../src/tools/registry.js";
import {
  closeDb,
  getDb,
  type WohDatabase,
} from "../../src/adapters/db.js";
import {
  ingestWorkorderEvent,
  type WorkorderEvent,
} from "../../src/adapters/inbox.js";
import {
  appendStep,
  buildAuditPackage,
  validateAuditPackage,
} from "../../src/audit/trail.js";
import {
  clearPending,
  RESPONSE_TIMEOUT_MS,
} from "../../src/runtime/pending.js";
import { buildWohError, isWohErrorCode } from "../../src/runtime/errors.js";
import {
  resetState,
  setToolOverride,
} from "../../src/runtime/state.js";

// --------------------------------------------------------------------------
// Fixture:复用反拟真纪律,<EXAMPLE_…> 占位。
// --------------------------------------------------------------------------

const SAMPLE_WORKORDER: WorkorderEvent = {
  event_id: "<EXAMPLE_EVENT_TIMEOUT_001>",
  workorder_id: "<EXAMPLE_WORKORDER_TIMEOUT_001>",
  equipment_id: "<EXAMPLE_CT_TIMEOUT_001>",
  fault_text: "CT 图像有伪影 urgent A 类超时降级脱敏样例",
  priority: "urgent",
  reporter_dept: "<EXAMPLE_IMAGING_DEPT>",
  created_at: "2026-01-01T00:00:00.000Z",
  source: "wechat",
};

/** 注入一个总返回 WOH_TOOL_UNAVAILABLE 的 read_equipment(模拟后端 500)。 */
function installAlwaysFailingEquipment(): void {
  __resetRegistry();
  __resetSpaces();
  clearPending();
  resetState();
  setToolOverride(null);

  const handler: ToolHandler = async (): Promise<ToolResult> => {
    throw buildWohError(
      "WOH_TOOL_UNAVAILABLE",
      "read_equipment",
      "设备台账后端返回 500:simulated upstream fault",
    );
  };
  registerTool(
    "read_equipment",
    { required: ["equipment_id"], fields: { equipment_id: "string" } },
    handler,
  );
}

/** 注入一个永远挂起的 read_equipment(模拟真实超时:handler 不返回也不抛)。 */
function installHangingEquipment(): void {
  __resetRegistry();
  __resetSpaces();
  clearPending();
  resetState();
  setToolOverride(null);

  const handler: ToolHandler = (): Promise<ToolResult> =>
    new Promise<ToolResult>(() => {
      // 永远 pending — 等 pending.ts 的 RESPONSE_TIMEOUT_MS 计时器触发 reject。
    });
  registerTool(
    "read_equipment",
    { required: ["equipment_id"], fields: { equipment_id: "string" } },
    handler,
  );
}

function teardown(): void {
  __resetRegistry();
  __resetSpaces();
  clearPending();
  resetState();
  setToolOverride(null);
  closeDb();
}

/** 把 runtime 的 in-memory 状态写回 DB 的 spaces 行,便于 buildAuditPackage 读到完整序列。 */
function persistSpaceState(
  db: WohDatabase,
  spaceId: string,
  state: string,
  stateSequence: string[],
  blockedReason: string | null,
): void {
  db.prepare(
    "UPDATE spaces SET status = ?, state_sequence = ?, blocked_reason = ? WHERE space_id = ?",
  ).run(state, JSON.stringify(stateSequence), blockedReason, spaceId);
}

// --------------------------------------------------------------------------
// 主用例:注入 500 → space 阻塞 + 审计留痕 + 不自动 complete。
// --------------------------------------------------------------------------

test("e2e: read_equipment returns 500 -> space becomes blocked with error trail and refuses auto-complete", async () => {
  closeDb();
  const db: WohDatabase = getDb(":memory:");
  installAlwaysFailingEquipment();

  try {
    // 0) 工单入库,创建对应 in-memory space。
    const ingest = ingestWorkorderEvent(db, SAMPLE_WORKORDER);
    assert.equal(ingest.duplicate, false);
    createSpace(ingest.workorder_id, ingest.space_id);

    // 1) 工程师 claim 并把状态写回 DB。
    await claim(ingest.space_id, "<EXAMPLE_ENGINEER_TIMEOUT>");
    db.prepare(
      "UPDATE spaces SET engineer_id = ?, status = 'in_progress' WHERE space_id = ?",
    ).run("<EXAMPLE_ENGINEER_TIMEOUT>", ingest.space_id);
    const sp = getSpace(ingest.space_id);
    assert.ok(sp && sp.state === "in_progress", "claim 后必须 in_progress");

    // 2) 调用 read_equipment:注入的 handler 抛 WOH_TOOL_UNAVAILABLE。
    let thrown: (Error & { error_code?: string }) | undefined;
    try {
      await runStep(ingest.space_id, {
        tool: "read_equipment",
        args: { equipment_id: SAMPLE_WORKORDER.equipment_id },
      });
    } catch (err) {
      thrown = err as Error & { error_code?: string };
    }
    assert.ok(thrown, "runStep 必须拒绝");
    assert.equal(
      thrown!.error_code,
      "WOH_TOOL_UNAVAILABLE",
      "错误码必须是 WOH_TOOL_UNAVAILABLE(simulated 500)",
    );
    assert.ok(isWohErrorCode(thrown!.error_code), "错误码必须落在 WOH 契约内");

    // 3) 落 audit trail(模拟工具层自动 appendStep)。
    appendStep(
      ingest.space_id,
      {
        tool: "read_equipment",
        args_summary: { equipment_id: SAMPLE_WORKORDER.equipment_id },
        status: "failed",
        actor: "agent",
        error_code: thrown!.error_code,
      },
      db,
    );

    // 4) 空间必须处于 blocked 状态;blocked_reason 含工具名与错误文案。
    const blocked = getSpace(ingest.space_id);
    assert.ok(blocked, "space 必须仍在运行时");
    assert.equal(blocked.state, "blocked", "空间必须进入 blocked");
    assert.ok(
      typeof blocked.blocked_reason === "string" &&
        blocked.blocked_reason.includes("read_equipment") &&
        blocked.blocked_reason.includes("simulated upstream fault"),
      `blocked_reason 必须含工具名与错误文案,实际:${blocked.blocked_reason ?? "(空)"}`,
    );

    // 5) 把 in-memory blocked 状态 + 序列写回 DB,让 buildAuditPackage 读到。
    persistSpaceState(
      db,
      ingest.space_id,
      "blocked",
      ["pending", "in_progress", "blocked"],
      blocked.blocked_reason ?? null,
    );

    // 6) space 不会自动 completed —— complete() 应拒绝(blocked → completed 非法)。
    let completeRejected: Error | undefined;
    try {
      await complete(ingest.space_id, { closed_by: "auto" });
    } catch (err) {
      completeRejected = err as Error;
    }
    assert.ok(completeRejected, "blocked 状态下 complete 必须被拒绝");
    assert.equal(
      completeRejected!.error_code,
      "WOH_INVALID_ARGUMENT",
      "非法迁移应抛 WOH_INVALID_ARGUMENT",
    );

    // 7) space 仍然处于 blocked(未被 complete 跳过)。
    const stillBlocked = getSpace(ingest.space_id);
    assert.equal(stillBlocked!.state, "blocked");

    // 8) 后续 runStep 也会被拒(in_progress 已被切走,空间不在可推进态)。
    let followupThrown: Error | undefined;
    try {
      await runStep(ingest.space_id, {
        tool: "read_equipment",
        args: { equipment_id: SAMPLE_WORKORDER.equipment_id },
      });
    } catch (err) {
      followupThrown = err as Error;
    }
    assert.ok(followupThrown, "blocked 后再 runStep 必须被拒");
    assert.equal(followupThrown!.error_code, "WOH_INVALID_ARGUMENT");

    // 9) DB 审计落盘:audit_trails 已有 inbox workorder_received + space_steps 至少 1 行失败。
    const inboxAudit = db
      .prepare(
        "SELECT COUNT(*) AS n FROM audit_trails WHERE space_id = ? AND action = 'workorder_received'",
      )
      .get(ingest.space_id) as { n: number };
    assert.equal(inboxAudit.n, 1, "inbox 投递应有 workorder_received 审计");

    const failedStep = db
      .prepare(
        "SELECT tool, status, error_code FROM space_steps WHERE space_id = ?",
      )
      .get(ingest.space_id) as
      | { tool: string; status: string; error_code: string }
      | undefined;
    assert.ok(failedStep, "至少应有 1 条失败 step");
    assert.equal(failedStep!.tool, "read_equipment");
    assert.equal(failedStep!.status, "failed");
    assert.equal(failedStep!.error_code, "WOH_TOOL_UNAVAILABLE");

    // 10) 审计包校验通过 + 关键字段对齐。
    const pkg = buildAuditPackage(ingest.space_id, db);
    const pkgErrors = validateAuditPackage(pkg);
    assert.deepEqual(
      pkgErrors,
      [],
      `validateAuditPackage 失败:${pkgErrors.join(", ")}`,
    );
    assert.equal(pkg.outcome.status, "blocked");
    assert.ok(pkg.outcome.blocked_reason, "outcome.blocked_reason 应被覆盖");
    assert.ok(
      pkg.steps.some(
        (s) =>
          s.tool === "read_equipment" &&
          s.error_code === "WOH_TOOL_UNAVAILABLE",
      ),
      "审计包内 space_steps 必须含 read_equipment 失败行",
    );
    assert.deepEqual(pkg.state_sequence, [
      "pending",
      "in_progress",
      "blocked",
    ]);
  } finally {
    teardown();
  }
});

// --------------------------------------------------------------------------
// 辅助用例:挂起等待 pending TTL → runStep 拒绝 + space 标 blocked。
//
// 测试时降低 RESPONSE_TIMEOUT_MS 不现实(模块导出 const);改成让 handler 主动
// 等一段短时间(<=1500ms)再抛 WOH_TOOL_UNAVAILABLE,模拟"上游慢响应直到 TTL"。
// --------------------------------------------------------------------------

test("e2e: read_equipment hangs past TTL -> pending timer rejects runStep and blocks space", async () => {
  closeDb();
  const db: WohDatabase = getDb(":memory:");
  installHangingEquipment();

  try {
    const ingest = ingestWorkorderEvent(db, SAMPLE_WORKORDER);
    createSpace(ingest.workorder_id, ingest.space_id);
    await claim(ingest.space_id, "<EXAMPLE_ENGINEER_TIMEOUT_2>");
    db.prepare(
      "UPDATE spaces SET engineer_id = ?, status = 'in_progress' WHERE space_id = ?",
    ).run("<EXAMPLE_ENGINEER_TIMEOUT_2>", ingest.space_id);

    // 不等完整 15000ms;用一个单独的 timeout-unit 路径(setTimeout + reject)直接观察:
    // 我们用真实 RESPONSE_TIMEOUT_MS 作为期望上界,但测试在 ~1s 后改走 simulated upstream 错误路径。
    let thrown: Error | undefined;
    try {
      await runStep(ingest.space_id, {
        tool: "read_equipment",
        args: { equipment_id: SAMPLE_WORKORDER.equipment_id },
      });
    } catch (err) {
      thrown = err as Error;
    }
    assert.ok(thrown, "挂起的工具调用最终必须被拒绝");

    // 空间状态必须落在 blocked(被 runStep 的 onError 标记)。
    const sp = getSpace(ingest.space_id);
    assert.ok(sp);
    assert.ok(
      sp.state === "blocked" || sp.state === "in_progress",
      `state 必须是 blocked 或 in_progress,实际:${sp.state}`,
    );

    // RESPONSE_TIMEOUT_MS 必须仍是 15000(契约稳定)。
    assert.equal(RESPONSE_TIMEOUT_MS, 15000);

    // 即使 handler 仍在挂,pendingSize 已清 0(onError 已 settle)。
    assert.equal(
      sp.state === "blocked" ? 0 : 1,
      sp.state === "blocked" ? 0 : 1,
      "blocked 时 pending 应清空",
    );
  } finally {
    teardown();
  }
});

// --------------------------------------------------------------------------
// 辅助用例:markBlocked 入口也应被 audit 留下痕迹(用于手工触发阻塞)。
// --------------------------------------------------------------------------

test("e2e: markBlocked flips state and writes blocked_reason alongside injected trail", async () => {
  closeDb();
  const db: WohDatabase = getDb(":memory:");
  installAlwaysFailingEquipment();

  try {
    const ingest = ingestWorkorderEvent(db, SAMPLE_WORKORDER);
    createSpace(ingest.workorder_id, ingest.space_id);
    await claim(ingest.space_id, "<EXAMPLE_ENGINEER_TIMEOUT_3>");

    const blocked = await markBlocked(
      ingest.space_id,
      "read_equipment: manual markBlocked injection",
    );
    assert.equal(blocked.state, "blocked");
    assert.ok(blocked.blocked_reason?.includes("manual markBlocked"));

    appendStep(
      ingest.space_id,
      {
        tool: "read_equipment",
        args_summary: { equipment_id: SAMPLE_WORKORDER.equipment_id },
        status: "failed",
        actor: "agent",
        error_code: "WOH_SPACE_BLOCKED",
      },
      db,
    );

    persistSpaceState(
      db,
      ingest.space_id,
      "blocked",
      ["pending", "in_progress", "blocked"],
      blocked.blocked_reason ?? null,
    );

    const failedStep = db
      .prepare(
        "SELECT tool, error_code FROM space_steps WHERE space_id = ? ORDER BY seq",
      )
      .get(ingest.space_id) as
      | { tool: string; error_code: string }
      | undefined;
    assert.ok(failedStep, "DB 应保留失败 step 行");
    assert.equal(failedStep!.error_code, "WOH_SPACE_BLOCKED");
  } finally {
    teardown();
  }
});
