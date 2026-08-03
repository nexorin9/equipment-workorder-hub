/**
 * tests/e2e/test_human_handoff.ts
 *
 * A 类工单人工接管 e2e(spec §3 / Phase 4 task 32):
 *
 *   - A 类(priority === 'urgent')工单必须由班长签字确认,工程师不可单独关单。
 *   - 测试覆盖 4 段门禁契约:
 *       (a) space 进入 awaiting_human 之后,complete() 抛 WOH_INVALID_ARGUMENT
 *           ——「接管前 complete 必须被拒」的状态机层门禁;
 *       (b) request_confirmation 在 awaiting_human 状态可成功调用,写出 outbox 文件
 *           + 写 audit_trails(action='request_confirmation', actor 以 system: 起头);
 *       (c) 班长 handOff → handed_off → 工程师 resume → in_progress → complete →
 *           completed;审计包 human_actions 含 handoff(actor 以 human: 起头)记录,
 *           payload_sha256 是 64-hex SHA-256;
 *       (d) 非 awaiting_human 状态 / 非 A 类工单 调用 request_confirmation 必须
 *           被 WOH_AWAITING_HUMAN 拒绝。
 *
 *   - request_confirmation 是直接调用注册表内的 handler(tools/confirmation.ts),
 *     避免依赖 runStep 的 pending 队列;本测试聚焦「门禁 + 审计 + 状态机」三个轴。
 *   - 所有 ID 用 <EXAMPLE_…> 占位,outbox 文件落入 mkdtemp 临时目录,测试结束清理。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir, readFile } from "node:fs/promises";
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
  getSpace,
  handOff,
  resume,
} from "../../src/runtime/space.js";
import {
  invokeTool,
  type ToolResult,
} from "../../src/tools/registry.js";
// 触发 import-time 注册(request_confirmation),保证独立运行
// pnpm test tests/e2e/test_human_handoff.ts 时也已有工具。
import "../../src/tools/confirmation.js";
// 审计落盘工具:空间运行时只更新内存 space.steps,审计包构建(buildAuditPackage)
// 从 DB 读 audit_trails / space_steps,所以 handOff / resume 要手动落库。
import {
  appendStep,
  appendHumanAction,
  buildAuditPackage,
  validateAuditPackage,
} from "../../src/audit/trail.js";
import { clearPending } from "../../src/runtime/pending.js";
import { resetState, setToolOverride } from "../../src/runtime/state.js";
import { isWohErrorCode } from "../../src/runtime/errors.js";

// ---------------------------------------------------------------------------
// Fixture & 上下文:每个用例用独立事件 ID 隔离,outbox 走临时目录。
// ---------------------------------------------------------------------------

const ORIGINAL_OUTBOX_DIR = process.env.WOH_OUTBOX_DIR;
const ORIGINAL_DB_PATH = process.env.WOH_DB_PATH;
let OUTBOX_DIR = "";

test.before(async () => {
  OUTBOX_DIR = await mkdtemp(path.join(os.tmpdir(), "woh-handoff-"));
  process.env.WOH_OUTBOX_DIR = OUTBOX_DIR;
  // 让 confirmation.ts 内部 getDb() 默认参数也走 ":memory:",避免落到磁盘 DB。
  process.env.WOH_DB_PATH = ":memory:";
});

test.after(async () => {
  if (ORIGINAL_OUTBOX_DIR === undefined) {
    delete process.env.WOH_OUTBOX_DIR;
  } else {
    process.env.WOH_OUTBOX_DIR = ORIGINAL_OUTBOX_DIR;
  }
  if (ORIGINAL_DB_PATH === undefined) {
    delete process.env.WOH_DB_PATH;
  } else {
    process.env.WOH_DB_PATH = ORIGINAL_DB_PATH;
  }
  if (OUTBOX_DIR) {
    await rm(OUTBOX_DIR, { recursive: true, force: true });
  }
});

interface Harness {
  db: WohDatabase;
  space_id: string;
  workorder_id: string;
  sample: WorkorderEvent;
}

function makeSample(idx: number): WorkorderEvent {
  return {
    event_id: `<EXAMPLE_EVENT_HANDOFF_${idx}>`,
    workorder_id: `<EXAMPLE_WORKORDER_HANDOFF_${idx}>`,
    equipment_id: `<EXAMPLE_CT_HANDOFF_${idx}>`,
    fault_text: "CT 图像有伪影 urgent A 类人工接管脱敏样例",
    priority: "urgent",
    reporter_dept: "<EXAMPLE_IMAGING_DEPT>",
    created_at: "2026-01-01T00:00:00.000Z",
    source: "wechat",
  };
}

/** 每个用例启始都重新初始化 runtime + DB in-memory。
 *  注意:__resetRegistry() 会清空 tools/* 在 import-time 自动注册的 6 个工具;
 *  本测试依赖 invokeTool('request_confirmation') 走注册表,所以不能 reset;
 *  若需注入其它工具,用 setToolOverride / registerTool 而非 __resetRegistry。 */
function freshHarness(idx: number): Harness {
  closeDb();
  __resetSpaces();
  clearPending();
  resetState();
  setToolOverride(null);
  const db: WohDatabase = getDb(":memory:");
  const sample = makeSample(idx);
  const ingest = ingestWorkorderEvent(db, sample);
  assert.equal(ingest.duplicate, false);
  createSpace(sample.workorder_id, ingest.space_id);
  return { db, space_id: ingest.space_id, workorder_id: sample.workorder_id, sample };
}

/** 把 runtime 内 Space.state 同步到 DB spaces 行,便于 buildAuditPackage 读出完整序列。
 *  注:handoff_count 仅在 runtime 层维护(spaces 表无 handoff_count 列)。 */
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

// ---------------------------------------------------------------------------
// 主用例:A 类工单走「claim → 触发 awaiting_human → request_confirmation →
// handOff → resume → complete」完整流程;统计 human_actions + 校验审计包。
// ---------------------------------------------------------------------------

test("e2e: A-class workorder requires supervisor handoff before complete; full chain writes request_confirmation + handoff in human_actions", async () => {
  const harness = freshHarness(1);
  const { db, space_id, workorder_id } = harness;

  try {
    // 1) 工程师 claim:runtime in_progress,DB 同步。
    await claim(space_id, "<EXAMPLE_ENGINEER_HANDOFF_1>");
    persistSpaceState(db, space_id, "in_progress", ["pending", "in_progress"], null);
    assert.equal(getSpace(space_id)!.state, "in_progress");

    // 2) 工程场景内,某种原因需要班长现场裁定(例:CT 涉辐射 + 主治医生在场
    //    要求班长陪同 → 进入 awaiting_human)。
    await awaitHuman(space_id, "CT 辐射安全: 需班长现场裁定后再继续");
    db.prepare("UPDATE spaces SET status = ? WHERE space_id = ?").run("awaiting_human", space_id);

    // 3) 在 awaiting_human 状态,工程师若尝试 complete,会被状态机直接拒绝。
    let earlyCompleteErr: Error | undefined;
    try {
      await complete(space_id, { closed_by: "engineer" });
    } catch (err) {
      earlyCompleteErr = err as Error;
    }
    assert.ok(earlyCompleteErr, "awaiting_human 状态下 complete 必须被拒绝");
    assert.equal(
      earlyCompleteErr!.error_code,
      "WOH_INVALID_ARGUMENT",
      "非法迁移 awaiting_human → completed 必须抛 WOH_INVALID_ARGUMENT",
    );
    assert.ok(
      isWohErrorCode(earlyCompleteErr!.error_code),
      "错误码必须落在 WOH 契约内",
    );
    assert.equal(getSpace(space_id)!.state, "awaiting_human", "状态保持 awaiting_human");

    // 4) 调用 request_confirmation 工具:space 必须 awaiting_human 才能进门。
    const confirmationResult = (await invokeTool(
      "request_confirmation",
      {
        workorder_id,
        reason: "涉辐射 CT 现场需班长陪同 — 模板原因 <EXAMPLE_HANDOFF_REASON_1>",
      },
      { space_id, trace_id: "trace-handoff-confirm-1" },
    )) as ToolResult;
    const confirmationData = confirmationResult.data as
      | { confirmation_id: string; outbox_path: string }
      | undefined;
    assert.ok(
      confirmationData && confirmationData.confirmation_id,
      "request_confirmation 必须返回 confirmation_id",
    );
    assert.ok(
      confirmationData!.outbox_path.startsWith(OUTBOX_DIR),
      `outbox 文件必须落到临时目录 ${OUTBOX_DIR},实际:${confirmationData!.outbox_path}`,
    );

    // 5) outbox 文件确实写入。
    const outboxFiles = await readdir(OUTBOX_DIR);
    assert.equal(outboxFiles.length, 1, "outbox 应恰好 1 条通知");
    const outboxContent = JSON.parse(
      await readFile(path.join(OUTBOX_DIR, outboxFiles[0]), "utf8"),
    );
    assert.equal(outboxContent.kind, "supervisor_takeover_request");
    assert.equal(outboxContent.workorder_id, workorder_id);
    assert.equal(outboxContent.space_id, space_id);
    assert.equal(outboxContent.priority, "urgent");

    // 6) 班长接管 handOff → handed_off;手动落 audit_trails(actor=human:*)
    //    让 buildAuditPackage.human_actions 含 handoff 痕迹。
    const handed = await handOff(
      space_id,
      "班长 <EXAMPLE_LEAD_1> 接管:CT 现场陪同关单",
      "<EXAMPLE_LEAD_1>",
    );
    assert.equal(handed.state, "handed_off");
    assert.equal(handed.handoff_count, 1, "首次接管,handoff_count=1");
    appendHumanAction(
      space_id,
      {
        action: "handoff",
        actor: "human:<EXAMPLE_LEAD_1>",
        reason: "班长 <EXAMPLE_LEAD_1> 接管:CT 现场陪同关单",
      },
      db,
    );
    // handOff 同时在内存 space.steps 追加一行 human_handoff,这里落库一份。
    const lastHandoffStep = handed.steps.at(-1);
    appendStep(
      space_id,
      {
        tool: "human_handoff",
        args_summary: { reason: lastHandoffStep?.args_hash ?? "", by: "<EXAMPLE_LEAD_1>" },
        result_summary: lastHandoffStep?.result_summary ?? "",
        sha256: lastHandoffStep?.result_hash ?? "",
        actor: "human:<EXAMPLE_LEAD_1>",
        status: "completed",
      },
      db,
    );
    persistSpaceState(
      db,
      space_id,
      "handed_off",
      ["pending", "in_progress", "awaiting_human", "handed_off"],
      null,
    );

    // 7) 班长交还 → resume → in_progress;落 space_steps。
    const resumed = await resume(space_id, "<EXAMPLE_LEAD_1>");
    assert.equal(resumed.state, "in_progress");
    const lastResumeStep = resumed.steps.at(-1);
    appendStep(
      space_id,
      {
        tool: "human_resume",
        args_summary: { by: "<EXAMPLE_LEAD_1>" },
        result_summary: lastResumeStep?.result_summary ?? "",
        sha256: lastResumeStep?.result_hash ?? "",
        actor: "human:<EXAMPLE_LEAD_1>",
        status: "completed",
      },
      db,
    );
    persistSpaceState(
      db,
      space_id,
      "in_progress",
      ["pending", "in_progress", "awaiting_human", "handed_off", "in_progress"],
      null,
    );

    // 8) 关单 — 此时 in_progress → completed 是合法迁移。
    const completed = await complete(space_id, {
      closed_by: "engineer",
      note: "<EXAMPLE_CLOSE_NOTE_1>",
    });
    assert.equal(completed.state, "completed");
    persistSpaceState(
      db,
      space_id,
      "completed",
      ["pending", "in_progress", "awaiting_human", "handed_off", "in_progress", "completed"],
      null,
    );

    // 9) audit_trails 至少含 request_confirmation(由 confirmation.ts 写入)。
    const auditRows = db
      .prepare(
        `SELECT action, actor, reason FROM audit_trails
          WHERE space_id = ? ORDER BY id`,
      )
      .all(space_id) as Array<{ action: string; actor: string; reason: string | null }>;
    const actions = auditRows.map((r) => r.action);
    assert.ok(
      actions.includes("workorder_received"),
      "inbox 入库必须留 workorder_received 痕迹",
    );
    assert.ok(
      actions.includes("request_confirmation"),
      `audit_trails 必须含 request_confirmation 行,实际:${actions.join(",")}`,
    );

    // 10) space_steps 必须含 human_handoff 一行,actor 以 'human:' 起头。
    const humanStep = db
      .prepare(
        `SELECT tool, actor, args_hash FROM space_steps
          WHERE space_id = ? AND tool = 'human_handoff'`,
      )
      .get(space_id) as
      | { tool: string; actor: string; args_hash: string }
      | undefined;
    assert.ok(humanStep, "space_steps 必须含 human_handoff 一行");
    assert.ok(
      humanStep!.actor.startsWith("human:"),
      `human_handoff 行的 actor 字段必须以 'human:' 起头,实际:${humanStep!.actor}`,
    );

    // 11) buildAuditPackage 必须能产出有效包,且 outcome.status === completed。
    const pkg = buildAuditPackage(space_id, db);
    const validationErrors = validateAuditPackage(pkg);
    assert.deepEqual(
      validationErrors,
      [],
      `validateAuditPackage 失败:${validationErrors.join(", ")}`,
    );
    assert.equal(pkg.outcome.status, "completed");
    assert.deepEqual(pkg.state_sequence, [
      "pending",
      "in_progress",
      "awaiting_human",
      "handed_off",
      "in_progress",
      "completed",
    ]);
    // human_actions 含 handoff(actor 以 human: 起头,不会被 system:* 过滤)。
    const hcActions = pkg.human_actions.map((h) => h.action);
    assert.ok(
      hcActions.includes("handoff"),
      `审计包 human_actions 必须含 handoff 痕迹,实际:${hcActions.join(",")}`,
    );
    assert.ok(
      pkg.human_actions.some((h) => h.actor.startsWith("human:")),
      `审计包 human_actions 内至少要有 'human:' 起头的 actor,实际:${pkg.human_actions.map((h) => h.actor).join(",")}`,
    );
    for (const ha of pkg.human_actions) {
      assert.equal(ha.sha256.length, 64, `human_action[${ha.action}].sha256 应为 64 hex`);
    }
  } finally {
    closeDb();
  }
});

// ---------------------------------------------------------------------------
// 边界 1:在 awaiting_human 直接 complete 抛错,关单动作不应留下 audit 痕迹。
// ---------------------------------------------------------------------------

test("e2e: A-class complete before handOff is rejected and leaves no completion audit", async () => {
  const harness = freshHarness(2);
  const { db, space_id } = harness;

  try {
    await claim(space_id, "<EXAMPLE_ENGINEER_HANDOFF_2>");
    await awaitHuman(space_id, "<EXAMPLE_HANDOFF_BLOCK_2>");

    let thrown: Error | undefined;
    try {
      await complete(space_id, { closed_by: "early-engineer" });
    } catch (err) {
      thrown = err as Error;
    }
    assert.ok(thrown);
    assert.equal(thrown!.error_code, "WOH_INVALID_ARGUMENT");

    // 状态不应被推进:依然 awaiting_human。
    assert.equal(getSpace(space_id)!.state, "awaiting_human");

    // 审计不应出现「close / complete / close_attempted」之类的字样。
    const rows = db
      .prepare("SELECT action FROM audit_trails WHERE space_id = ?")
      .all(space_id) as Array<{ action: string }>;
    const actions = rows.map((r) => r.action);
    assert.ok(
      !actions.some((a) => a.includes("close") || a.includes("complete")),
      `audit_trails 不应留下关单痕迹,实际:${actions.join(",")}`,
    );
  } finally {
    closeDb();
  }
});

// ---------------------------------------------------------------------------
// 边界 2:非 awaiting_human 状态调 request_confirmation 必须抛 WOH_AWAITING_HUMAN。
// ---------------------------------------------------------------------------

test("e2e: request_confirmation outside awaiting_human rejects with WOH_AWAITING_HUMAN", async () => {
  const harness = freshHarness(3);
  const { db, space_id, workorder_id } = harness;

  try {
    // 仅 claim 切到 in_progress,未 awaitHuman。
    await claim(space_id, "<EXAMPLE_ENGINEER_HANDOFF_3>");
    persistSpaceState(db, space_id, "in_progress", ["pending", "in_progress"], null);

    let thrown: Error | undefined;
    try {
      await invokeTool(
        "request_confirmation",
        {
          workorder_id,
          reason: "冒烟调用 — 实际上不应进入这一步",
        },
        { space_id, trace_id: "trace-confirm-3" },
      );
    } catch (err) {
      thrown = err as Error;
    }
    assert.ok(thrown, "在 in_progress 调用 request_confirmation 必须被拒");
    assert.equal(
      thrown!.error_code,
      "WOH_AWAITING_HUMAN",
      "门禁错误码必须是 WOH_AWAITING_HUMAN",
    );
    assert.ok(isWohErrorCode(thrown!.error_code));
  } finally {
    closeDb();
  }
});

// ---------------------------------------------------------------------------
// 边界 3:非 A 类工单调 request_confirmation 也必须被拒(priority 门禁)。
// ---------------------------------------------------------------------------

test("e2e: request_confirmation for non-A-class (priority != urgent) rejects with WOH_AWAITING_HUMAN", async () => {
  const harness = freshHarness(4);
  const { db, space_id, workorder_id } = harness;
  // 改写 workorder 的 priority 为 high(非 urgent)。
  db.prepare("UPDATE workorders SET priority = 'high' WHERE workorder_id = ?").run(workorder_id);

  try {
    await claim(space_id, "<EXAMPLE_ENGINEER_HANDOFF_4>");
    await awaitHuman(space_id, "<EXAMPLE_HANDOFF_BLOCK_4>");
    persistSpaceState(
      db,
      space_id,
      "awaiting_human",
      ["pending", "in_progress", "awaiting_human"],
      null,
    );

    let thrown: Error | undefined;
    try {
      await invokeTool(
        "request_confirmation",
        {
          workorder_id,
          reason: "非 A 类不应进入班长接管通道",
        },
        { space_id, trace_id: "trace-confirm-4" },
      );
    } catch (err) {
      thrown = err as Error;
    }
    assert.ok(thrown, "非 A 类工单必须被拒");
    assert.equal(
      thrown!.error_code,
      "WOH_AWAITING_HUMAN",
      "priority 门禁也必须使用 WOH_AWAITING_HUMAN 错误码",
    );
  } finally {
    closeDb();
  }
});
