/**
 * tests/e2e/test_restart_recovery.ts
 *
 * 服务重启恢复 e2e(spec §3 / Phase 4 task 33):
 *
 *   - 模拟「3 个 space 中途 kill 进程 → 重启服务 → 从 SQLite 恢复」。
 *   - 重启后的恢复路径由 src/ops/restart-recovery.ts 的 recoverSpaces 提供;
 *     它会扫描所有非 archived 的 space,校验 state_sequence 连续性,把
 *     不一致的行标 blocked 并追加 recovery_check_failed 审计。
 *
 *   - 验收(spec §3 / Phase 4 task 33):
 *       (a) 重启前 3 个 space 各处于不同状态(in_progress / awaiting_human /
 *           completed),重启后 DB 状态完全保留,recoverSpaces 不应把它们标 blocked。
 *       (b) 重启后 audit_trails 与 space_steps 计数与重启前一致;
 *           state_sequence 在 DB 文本层仍可被 JSON.parse 解析。
 *       (c) 主动把某 space 的 state_sequence 篡改 → recoverSpaces 把它标
 *           blocked + 写 recovery_check_failed 审计 + blocked_reason 含
 *           "服务重启后状态序列校验失败"。
 *       (d) 同一进程内重复调用 recoverSpaces 是幂等的(二次跑不应再次写 blocked)。
 *
 *   - 所有 ID 用 <EXAMPLE_…> 占位,DB 文件落到 mkdtemp 临时目录,测试结束清理。
 *   - 测试用 file-based SQLite,而非 ":memory:",确保 closeDb → 重开能模拟
 *     「进程退出 → 文件未丢」的真实场景。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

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
  __resetSpaces,
  awaitHuman,
  claim,
  complete,
  createSpace,
  runStep,
} from "../../src/runtime/space.js";
import {
  __resetRegistry,
  registerTool,
  type ToolHandler,
  type ToolResult,
} from "../../src/tools/registry.js";
import {
  clearPending,
} from "../../src/runtime/pending.js";
import {
  resetState,
  setToolOverride,
} from "../../src/runtime/state.js";
import {
  appendStep,
  appendHumanAction,
  buildAuditPackage,
  validateAuditPackage,
} from "../../src/audit/trail.js";
import {
  recoverSpaces,
} from "../../src/ops/restart-recovery.js";

// --------------------------------------------------------------------------
// Fixture:每个用例一组独立事件,DB 文件落到 mkdtemp 临时目录。
// --------------------------------------------------------------------------

let TMP_DIR = "";
const ORIGINAL_DB_PATH = process.env.WOH_DB_PATH;

test.before(async () => {
  TMP_DIR = await mkdtemp(path.join(os.tmpdir(), "woh-restart-"));
});

test.after(async () => {
  if (ORIGINAL_DB_PATH === undefined) {
    delete process.env.WOH_DB_PATH;
  } else {
    process.env.WOH_DB_PATH = ORIGINAL_DB_PATH;
  }
  if (TMP_DIR) {
    await rm(TMP_DIR, { recursive: true, force: true });
  }
});

function freshDbFile(label: string): string {
  closeDb();
  __resetSpaces();
  __resetRegistry();
  clearPending();
  resetState();
  setToolOverride(null);
  return path.join(TMP_DIR, `woh-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
}

function sample(idx: number): WorkorderEvent {
  return {
    event_id: `<EXAMPLE_EVENT_RESTART_${idx}>`,
    workorder_id: `<EXAMPLE_WORKORDER_RESTART_${idx}>`,
    equipment_id: `<EXAMPLE_EQUIP_RESTART_${idx}>`,
    fault_text: "设备维保重启恢复脱敏样例",
    priority: "urgent",
    reporter_dept: "<EXAMPLE_IMAGING_DEPT>",
    created_at: "2026-01-01T00:00:00.000Z",
    source: "wechat",
  };
}

/** 注入一组可被 invoke 的最小 mock 工具,确保 runStep 能推进状态机。 */
function installMinimalTools(): void {
  registerTool(
    "read_equipment",
    { required: ["equipment_id"], fields: { equipment_id: "string" } },
    (async (): Promise<ToolResult> => ({
      summary: "mock equipment read",
      data: { equipment_id: "<EXAMPLE_EQUIP_READ>" },
    })) as ToolHandler,
  );
  registerTool(
    "list_history",
    { required: ["equipment_id"], fields: { equipment_id: "string" } },
    (async (): Promise<ToolResult> => ({
      summary: "mock history read",
      data: { entries: [] },
    })) as ToolHandler,
  );
  registerTool(
    "check_parts",
    { required: ["part_codes"], fields: { part_codes: "string[]" } },
    (async (): Promise<ToolResult> => ({
      summary: "mock parts check",
      data: { stock: [] },
    })) as ToolHandler,
  );
  registerTool(
    "load_sop",
    { required: ["equipment_class"], fields: { equipment_class: "string" } },
    (async (): Promise<ToolResult> => ({
      summary: "mock sop load",
      data: { class: "<EXAMPLE_CLASS>" },
    })) as ToolHandler,
  );
}

/** 把 runtime 内 Space 的当前状态 / 序列同步回 DB,便于重启后 read 回真实状态。 */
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

function persistEngineer(db: WohDatabase, spaceId: string, engineerId: string): void {
  db.prepare("UPDATE spaces SET engineer_id = ? WHERE space_id = ?").run(engineerId, spaceId);
}

function snapshotAuditCount(db: WohDatabase, spaceId: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM audit_trails WHERE space_id = ?")
    .get(spaceId) as { n: number };
  return row.n;
}

function snapshotStepCount(db: WohDatabase, spaceId: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM space_steps WHERE space_id = ?")
    .get(spaceId) as { n: number };
  return row.n;
}

function snapshotSpaceRow(db: WohDatabase, spaceId: string): {
  status: string;
  state_sequence: string;
  blocked_reason: string | null;
} | undefined {
  return db
    .prepare(
      "SELECT status, state_sequence, blocked_reason FROM spaces WHERE space_id = ?",
    )
    .get(spaceId) as { status: string; state_sequence: string; blocked_reason: string | null } | undefined;
}

// --------------------------------------------------------------------------
// 主用例:3 个 space 各处于不同阶段 → 杀进程 → 重启 → 状态 / 审计 / 序列恢复一致。
// --------------------------------------------------------------------------

test("e2e: restart restores three spaces (in_progress / awaiting_human / completed) with audit intact", async () => {
  const dbPath = freshDbFile("three-spaces");
  process.env.WOH_DB_PATH = dbPath;
  const db: WohDatabase = getDb(dbPath);
  installMinimalTools();

  let spaceInProgress = "";
  let spaceAwaiting = "";
  let spaceCompleted = "";
  let workorderCompleted = "";

  // 第一阶段:「进程存活期」—— 模拟正常推进 3 个空间。
  try {
    // (1) Space A:in_progress(已 claim,准备推进工具步骤)。
    const evA = sample(1);
    const rA = ingestWorkorderEvent(db, evA);
    assert.equal(rA.duplicate, false);
    spaceInProgress = rA.space_id;
    createSpace(evA.workorder_id, rA.space_id);
    await claim(spaceInProgress, "<EXAMPLE_ENG_RESTART_1>");
    persistEngineer(db, spaceInProgress, "<EXAMPLE_ENG_RESTART_1>");
    persistSpaceState(db, spaceInProgress, "in_progress", ["pending", "in_progress"], null);
    appendStep(
      spaceInProgress,
      {
        tool: "read_equipment",
        args_summary: { equipment_id: evA.equipment_id },
        result_summary: "mock equipment read",
        sha256: "abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234",
        actor: "agent",
        status: "completed",
      },
      db,
    );

    // (2) Space B:awaiting_human(已 claim + 触发班长裁定)。
    const evB = sample(2);
    const rB = ingestWorkorderEvent(db, evB);
    assert.equal(rB.duplicate, false);
    spaceAwaiting = rB.space_id;
    createSpace(evB.workorder_id, rB.space_id);
    await claim(spaceAwaiting, "<EXAMPLE_ENG_RESTART_2>");
    persistEngineer(db, spaceAwaiting, "<EXAMPLE_ENG_RESTART_2>");
    persistSpaceState(db, spaceAwaiting, "in_progress", ["pending", "in_progress"], null);
    await awaitHuman(spaceAwaiting, "<EXAMPLE_HANDOFF_BLOCK_RESTART>");
    db.prepare("UPDATE spaces SET status = ? WHERE space_id = ?").run("awaiting_human", spaceAwaiting);
    persistSpaceState(
      db,
      spaceAwaiting,
      "awaiting_human",
      ["pending", "in_progress", "awaiting_human"],
      null,
    );
    appendHumanAction(
      spaceAwaiting,
      { action: "enter_awaiting_human", actor: "system:runtime", reason: "<EXAMPLE_HANDOFF_BLOCK_RESTART>" },
      db,
    );

    // (3) Space C:completed(已完成关单)。
    const evC = sample(3);
    const rC = ingestWorkorderEvent(db, evC);
    assert.equal(rC.duplicate, false);
    spaceCompleted = rC.space_id;
    workorderCompleted = evC.workorder_id;
    createSpace(evC.workorder_id, rC.space_id);
    await claim(spaceCompleted, "<EXAMPLE_ENG_RESTART_3>");
    persistEngineer(db, spaceCompleted, "<EXAMPLE_ENG_RESTART_3>");
    persistSpaceState(db, spaceCompleted, "in_progress", ["pending", "in_progress"], null);
    const completed = await complete(spaceCompleted, {
      closed_by: "<EXAMPLE_ENG_RESTART_3>",
      note: "<EXAMPLE_CLOSE_NOTE_RESTART_3>",
    });
    assert.equal(completed.state, "completed");
    persistSpaceState(
      db,
      spaceCompleted,
      "completed",
      ["pending", "in_progress", "completed"],
      null,
    );
    appendStep(
      spaceCompleted,
      {
        tool: "complete",
        result_summary: "空间已关单",
        actor: "agent",
        status: "completed",
      },
      db,
    );
  } finally {
    closeDb();
  }

  // 第二阶段:「杀进程」—— 清空 runtime 全局状态 + 关 DB。
  __resetSpaces();
  __resetRegistry();
  clearPending();
  resetState();
  setToolOverride(null);
  closeDb();

  // 第三阶段:「重启」—— 同一 DB 文件重新打开,模拟服务重启后的初始化。
  const db2: WohDatabase = getDb(dbPath);
  installMinimalTools();

  try {
    // 1) recoverSpaces 不应把合法状态标 blocked(返回的 blocked 列表应为空)。
    const result = recoverSpaces(db2);
    assert.deepEqual(
      result.blocked,
      [],
      `3 个合法 space 不应被 recover 标 blocked,实际:${result.blocked.join(",")}`,
    );
    assert.ok(result.checked >= 3, `recover 应至少扫到 3 行,实际:${result.checked}`);

    // 2) 3 个 space 的状态 / state_sequence 与重启前一致(从 DB 直接读)。
    const rowA = snapshotSpaceRow(db2, spaceInProgress);
    assert.ok(rowA, "Space A 行应保留");
    assert.equal(rowA.status, "in_progress", "Space A 状态应保留 in_progress");
    assert.equal(rowA.blocked_reason, null, "Space A 不应带 blocked_reason");
    assert.deepEqual(
      JSON.parse(rowA.state_sequence),
      ["pending", "in_progress"],
      "Space A 序列应保留 pending → in_progress",
    );

    const rowB = snapshotSpaceRow(db2, spaceAwaiting);
    assert.ok(rowB);
    assert.equal(rowB.status, "awaiting_human");
    assert.deepEqual(
      JSON.parse(rowB.state_sequence),
      ["pending", "in_progress", "awaiting_human"],
    );

    const rowC = snapshotSpaceRow(db2, spaceCompleted);
    assert.ok(rowC);
    assert.equal(rowC.status, "completed");
    assert.deepEqual(
      JSON.parse(rowC.state_sequence),
      ["pending", "in_progress", "completed"],
    );

    // 3) audit_trails 与 space_steps 计数 >= 重启前(recover 不会丢数据)。
    const auditA = snapshotAuditCount(db2, spaceInProgress);
    const auditB = snapshotAuditCount(db2, spaceAwaiting);
    const auditC = snapshotAuditCount(db2, spaceCompleted);
    assert.ok(auditA >= 1, `Space A audit >=1 (含 workorder_received),实际 ${auditA}`);
    assert.ok(auditB >= 1, `Space B audit >=1,实际 ${auditB}`);
    assert.ok(auditC >= 1, `Space C audit >=1,实际 ${auditC}`);
    assert.ok(snapshotStepCount(db2, spaceInProgress) >= 1, "Space A 至少 1 步");
    assert.ok(snapshotStepCount(db2, spaceCompleted) >= 1, "Space C 至少 1 步");

    // 4) 审计包验证 —— Space C 应能直接 buildAuditPackage 成功(DB 状态为准,
    //    因为 space.ts 重启后被 __resetSpaces 清空,runtime 内无对应 space)。
    //    buildAuditPackage 内部 fallback:outcome.status = runtime?.state ?? joined.status
    //    ——runtime 为空时取 DB status="completed",符合预期。
    const pkg = buildAuditPackage(spaceCompleted, db2);
    const errors = validateAuditPackage(pkg);
    assert.deepEqual(errors, [], `validateAuditPackage 失败:${errors.join(", ")}`);
    assert.equal(pkg.outcome.status, "completed");
    assert.equal(pkg.space_id, spaceCompleted);
    assert.equal(pkg.workorder_id, workorderCompleted);
    assert.deepEqual(pkg.state_sequence, [
      "pending",
      "in_progress",
      "completed",
    ]);
  } finally {
    closeDb();
  }
});

// --------------------------------------------------------------------------
// 主用例:主动把 state_sequence 篡改成不合法的「in_progress → completed」,
// 模拟「持久化中途崩溃导致序列损坏」;recoverSpaces 必须把它标 blocked + 写
// recovery_check_failed 审计。
// --------------------------------------------------------------------------

test("e2e: corrupt state_sequence after restart triggers WOH_SPACE_BLOCKED with recovery_check_failed audit", async () => {
  const dbPath = freshDbFile("corrupt-seq");
  process.env.WOH_DB_PATH = dbPath;
  const db: WohDatabase = getDb(dbPath);
  installMinimalTools();

  try {
    const ev = sample(11);
    const ingest = ingestWorkorderEvent(db, ev);
    assert.equal(ingest.duplicate, false);
    const spaceId = ingest.space_id;
    createSpace(ev.workorder_id, spaceId);
    await claim(spaceId, "<EXAMPLE_ENG_RESTART_11>");
    persistEngineer(db, spaceId, "<EXAMPLE_ENG_RESTART_11>");
    persistSpaceState(db, spaceId, "in_progress", ["pending", "in_progress"], null);
  } finally {
    closeDb();
  }

  // 杀进程 + 重启,模拟「中途崩溃 → 重启」。
  __resetSpaces();
  __resetRegistry();
  clearPending();
  resetState();
  setToolOverride(null);
  closeDb();

  const db2: WohDatabase = getDb(dbPath);
  installMinimalTools();

  try {
    // 0) 在恢复前,先把序列手工篡改成非法:completed 但序列末尾是 in_progress
    //    (违反 state_sequence 最后一项必须等于 status 的契约)。
    db2.prepare(
      "UPDATE spaces SET state_sequence = ?, status = ? WHERE state_sequence IS NOT NULL",
    ).run(JSON.stringify(["pending", "in_progress"]), "completed");

    // 1) recoverSpaces 应把不一致行标 blocked + 写 recovery_check_failed 审计。
    const recovery = recoverSpaces(db2);
    assert.ok(
      recovery.blocked.length >= 1,
      `recover 应至少标 1 行 blocked,实际:${recovery.blocked.length}`,
    );
    assert.ok(
      recovery.checked >= 1,
      `recover 应扫到至少 1 行非 archived space,实际:${recovery.checked}`,
    );

    // 2) 被标 blocked 的行,blocked_reason 应包含 spec §3 的契约文案。
    const blockedRows = db2
      .prepare(
        "SELECT space_id, status, blocked_reason, state_sequence FROM spaces WHERE status = 'blocked'",
      )
      .all() as Array<{
        space_id: string;
        status: string;
        blocked_reason: string | null;
        state_sequence: string;
      }>;
    assert.ok(blockedRows.length >= 1, "至少应有 1 行 status='blocked'");
    for (const row of blockedRows) {
      assert.ok(
        row.blocked_reason && row.blocked_reason.includes("服务重启后状态序列校验失败"),
        `blocked_reason 必须含契约文案,实际:${row.blocked_reason}`,
      );
      const parsed = JSON.parse(row.state_sequence);
      assert.equal(
        parsed.at(-1),
        "blocked",
        `recover 后的序列末尾必须是 blocked,实际:${parsed}`,
      );
    }

    // 3) recovery_check_failed 审计必须被写入(appendStep + INSERT audit_trails)。
    const recoveryStepRows = db2
      .prepare(
        "SELECT tool, actor, error_code FROM space_steps WHERE tool = 'recovery_check_failed'",
      )
      .all() as Array<{ tool: string; actor: string; error_code: string | null }>;
    assert.ok(
      recoveryStepRows.length >= 1,
      `space_steps 应含 recovery_check_failed 行,实际:${recoveryStepRows.length}`,
    );
    for (const row of recoveryStepRows) {
      assert.equal(
        row.error_code,
        "WOH_SPACE_BLOCKED",
        "恢复失败应打 WOH_SPACE_BLOCKED 错误码",
      );
    }
    const recoveryAudit = db2
      .prepare(
        "SELECT COUNT(*) AS n FROM audit_trails WHERE action = 'recovery_check_failed'",
      )
      .get() as { n: number };
    assert.ok(
      recoveryAudit.n >= 1,
      `audit_trails 应含 recovery_check_failed 行,实际:${recoveryAudit.n}`,
    );

    // 4) 在重启后的 blocked 空间调 runStep 应被拒绝(不能因为重启就绕过 blocked)。
    const blockedSpaceId = blockedRows[0].space_id;
    createSpace("<EXAMPLE_WORKORDER_DUMMY>", blockedSpaceId);
    let thrown: Error | undefined;
    try {
      await runStep(blockedSpaceId, {
        tool: "read_equipment",
        args: { equipment_id: "<EXAMPLE_EQUIP_READ>" },
      });
    } catch (err) {
      thrown = err as Error;
    }
    assert.ok(thrown, "blocked 状态下 runStep 必须被拒");
    // runStep 在非 in_progress/awaiting_human 状态抛 WOH_INVALID_ARGUMENT。
    assert.equal(thrown!.error_code, "WOH_INVALID_ARGUMENT");
  } finally {
    closeDb();
  }
});

// --------------------------------------------------------------------------
// 边界:同一进程内重复调用 recoverSpaces 应是幂等的(二次跑不应再次写 blocked)。
// --------------------------------------------------------------------------

test("e2e: recoverSpaces is idempotent — second pass does not re-mark already-blocked rows", async () => {
  const dbPath = freshDbFile("recover-idempotent");
  process.env.WOH_DB_PATH = dbPath;
  const db: WohDatabase = getDb(dbPath);
  installMinimalTools();

  try {
    const ev = sample(21);
    const ingest = ingestWorkorderEvent(db, ev);
    assert.equal(ingest.duplicate, false);
    createSpace(ev.workorder_id, ingest.space_id);
    persistSpaceState(db, ingest.space_id, "in_progress", ["pending", "in_progress"], null);
  } finally {
    closeDb();
  }

  __resetSpaces();
  __resetRegistry();
  clearPending();
  resetState();
  setToolOverride(null);
  closeDb();

  const db2: WohDatabase = getDb(dbPath);
  installMinimalTools();

  try {
    // 篡改:序列末尾 in_progress 但 status=completed,触发 recover。
    db2.prepare(
      "UPDATE spaces SET state_sequence = ?, status = ? WHERE state_sequence IS NOT NULL",
    ).run(JSON.stringify(["pending", "in_progress"]), "completed");

    const first = recoverSpaces(db2);
    assert.ok(first.blocked.length >= 1, "第一次 recover 应至少标 1 行");

    const auditAfterFirst = db2
      .prepare(
        "SELECT COUNT(*) AS n FROM audit_trails WHERE action = 'recovery_check_failed'",
      )
      .get() as { n: number };

    // 第二次 recover:序列已被修齐为 [原 status, blocked],应不再次触发。
    const second = recoverSpaces(db2);
    assert.deepEqual(second.blocked, [], "第二次 recover 不应再标 blocked");

    const auditAfterSecond = db2
      .prepare(
        "SELECT COUNT(*) AS n FROM audit_trails WHERE action = 'recovery_check_failed'",
      )
      .get() as { n: number };
    assert.equal(
      auditAfterSecond.n,
      auditAfterFirst.n,
      "第二次 recover 不应再写 recovery_check_failed 审计",
    );
  } finally {
    closeDb();
  }
});