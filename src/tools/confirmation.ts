/**
 * 工单确认工具(tools/confirmation.ts)
 *
 * 业务语义:A 类(priority === 'urgent')工单必须由班长签字确认,
 * 工程师不可单独关单。`request_confirmation` 是把 space 从
 * `awaiting_human` 推到「已通知班长等待接管」的桥梁:
 *
 *   1) 校验 workorder 存在 + priority === 'urgent';
 *   2) 校验 space 状态 === 'awaiting_human'(只有到达这个状态才算
 *      "准备请求接管",其它状态不允许发起);
 *   3) 写一行 outbox 通知到 ./data/outbox/<confirmation_id>.json
 *      —— 班长读取通知 → 调 handOff() 进入 handed_off → 续接 → complete。
 *   4) 在 audit_trails 落一行 action='request_confirmation' 的人
 *      工动作(由 appendHumanAction 写),供 buildAuditPackage 拼
 *      evidence 包时回放。
 *
 * 错误约定:
 *  - 入参缺失 → `WOH_INVALID_ARGUMENT`;
 *  - 非 A 类工单 / space 不在 awaiting_human → `WOH_AWAITING_HUMAN`;
 *  - 工单不存在 → `WOH_INVALID_ARGUMENT`;
 *  - 任何持久化/文件系统故障 → `WOH_TOOL_UNAVAILABLE`,供 space
 *    进 blocked 等待恢复。
 *
 * 反拟真纪律:reason 字段会落 audit_trails,本工具在写入前不强制
 * 模板,但要求长度 ≤ 500 字符;测试与样例只用 <EXAMPLE_…> 占位。
 *
 * 设计参考:Task 19 落地 adapters/outbox.ts 后,本工具会把 outbox
 * 写文件换成 writeOutbox(kind, payload, traceId);当前以 inline
 * helper 维持任务验收。
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { buildWohError } from "../runtime/errors.js";
import {
  registerTool,
  type ToolContext,
  type ToolResult,
} from "./registry.js";
import { getDb, type WohDatabase } from "../adapters/db.js";
import { appendHumanAction } from "../audit/trail.js";

const REASON_MAX_LEN = 500;

/** 解析当前进程的 outbox 目录;每次调用都重新读 env(避免 ESM 顶层 const
 * 在 test 环境 process.env 还未就绪时就被固化)。 */
function resolveOutboxDir(): string {
  return path.resolve(process.env.WOH_OUTBOX_DIR ?? "./data/outbox");
}

export interface RequestConfirmationArgs {
  workorder_id: string;
  reason: string;
}

export interface ConfirmationPayload {
  /** 班长需要确认的关键摘要(故障描述 + 设备 + 优先级),用于通知上下文。 */
  fault_text: string;
  equipment_id: string;
  priority: string;
  /** 待签字的工单 ID。 */
  workorder_id: string;
  /** 与之绑定的 space(取自 spaces 表)。 */
  space_id: string;
  /** 工程师请求接管的现场理由(≤ 500 字符)。 */
  reason: string;
  /** 本次通知的 trace_id(便于 audit 串接)。 */
  trace_id: string;
  requested_at: string;
}

export interface ConfirmationOutboxRecord extends ConfirmationPayload {
  confirmation_id: string;
  kind: "supervisor_takeover_request";
  version: 1;
}

export interface RequestConfirmationResult {
  confirmation_id: string;
  workorder_id: string;
  space_id: string;
  reason: string;
  requested_at: string;
  outbox_path: string;
}

interface WorkorderRow {
  workorder_id: string;
  equipment_id: string;
  fault_text: string;
  priority: string;
}

interface SpaceRow {
  space_id: string;
  workorder_id: string;
  status: string;
}

/** 工单级 lookups(测试与工具内复用)。 */
export function lookupWorkorder(
  db: WohDatabase,
  workorder_id: string,
): WorkorderRow | undefined {
  return db
    .prepare(
      `SELECT workorder_id, equipment_id, fault_text, priority
         FROM workorders WHERE workorder_id = ?`,
    )
    .get(workorder_id) as WorkorderRow | undefined;
}

/** 由 workorder_id 找对应的 space 行(每个 workorder 一一对应一个 space)。 */
export function lookupSpaceByWorkorder(
  db: WohDatabase,
  workorder_id: string,
): SpaceRow | undefined {
  return db
    .prepare(
      `SELECT space_id, workorder_id, status FROM spaces WHERE workorder_id = ?`,
    )
    .get(workorder_id) as SpaceRow | undefined;
}

/**
 * 把班长接管请求写到 outbox 目录,文件名为 <confirmation_id>.json。
 *
 * Task 19 落地 OutboxAdapter 后,此处会替换为 writeOutbox(kind, payload, traceId);
 * 目前以"直接写文件"的方式满足验收要求,与 Task 19 的 file: 模式行为一致。
 */
export async function writeOutboxFile(
  record: ConfirmationOutboxRecord,
  dir?: string,
): Promise<string> {
  const targetDir = dir ?? resolveOutboxDir();
  await fs.mkdir(targetDir, { recursive: true });
  const filePath = path.join(targetDir, `${record.confirmation_id}.json`);
  await fs.writeFile(filePath, JSON.stringify(record, null, 2), "utf-8");
  return filePath;
}

/** request_confirmation 工具 handler。 */
export async function requestConfirmation(
  args: RequestConfirmationArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (!args || typeof args !== "object") {
    throw buildWohError(
      "WOH_INVALID_ARGUMENT",
      "request_confirmation: args must be an object",
    );
  }
  const workorder_id = args.workorder_id;
  const reason = args.reason;
  if (typeof workorder_id !== "string" || workorder_id.trim() === "") {
    throw buildWohError(
      "WOH_INVALID_ARGUMENT",
      "request_confirmation: missing required field 'workorder_id'",
    );
  }
  if (typeof reason !== "string" || reason.trim() === "") {
    throw buildWohError(
      "WOH_INVALID_ARGUMENT",
      "request_confirmation: missing required field 'reason'",
    );
  }
  if (reason.length > REASON_MAX_LEN) {
    throw buildWohError(
      "WOH_INVALID_ARGUMENT",
      `request_confirmation: 'reason' exceeds ${REASON_MAX_LEN} characters`,
    );
  }

  const db = getDb();
  const wo = lookupWorkorder(db, workorder_id);
  if (!wo) {
    throw buildWohError(
      "WOH_INVALID_ARGUMENT",
      `request_confirmation: workorder_id '${workorder_id}' not found`,
    );
  }

  // 门禁 1:仅 A 类(priority === 'urgent')工单允许走接管流程。
  if (wo.priority !== "urgent") {
    throw buildWohError(
      "WOH_AWAITING_HUMAN",
      "request_confirmation",
      `workorder '${workorder_id}' priority='${wo.priority}' is not class A; supervisor takeover is only allowed for 'urgent' priority.`,
    );
  }

  // 门禁 2:space 必须处于 awaiting_human(代表已经走到"准备请求接管"这一步)。
  const space = lookupSpaceByWorkorder(db, workorder_id);
  if (!space) {
    throw buildWohError(
      "WOH_OPERATION_FAILED",
      `request_confirmation: no space bound to workorder '${workorder_id}'`,
    );
  }
  if (space.status !== "awaiting_human") {
    throw buildWohError(
      "WOH_AWAITING_HUMAN",
      "request_confirmation",
      `space '${space.space_id}' is in state '${space.status}'; 'awaiting_human' is required to request supervisor takeover.`,
    );
  }

  const confirmation_id = `cfm-${randomUUID()}`;
  const requested_at = new Date().toISOString();
  const trace_id = ctx.trace_id ?? `step-${randomUUID()}`;

  const payload: ConfirmationOutboxRecord = {
    confirmation_id,
    kind: "supervisor_takeover_request",
    version: 1,
    fault_text: wo.fault_text,
    equipment_id: wo.equipment_id,
    priority: wo.priority,
    workorder_id: wo.workorder_id,
    space_id: space.space_id,
    reason,
    trace_id,
    requested_at,
  };

  let outbox_path: string;
  try {
    outbox_path = await writeOutboxFile(payload);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw buildWohError(
      "WOH_TOOL_UNAVAILABLE",
      "request_confirmation: writeOutboxFile",
      message,
    );
  }

  // 把这次请求作为「人工动作」落到 audit_trails(actor 默认 system:agent —
  // 由工程师工具调用发起,但属于与人工接管流程同源的人为决策痕迹)。
  try {
    appendHumanAction(space.space_id, {
      action: "request_confirmation",
      actor: "system:request_confirmation",
      reason,
      at: requested_at,
    });
  } catch (err) {
    // outbox 已写,审计补写失败不能让用户重发(否则会双通知);折叠为 tool unavailable。
    const message = err instanceof Error ? err.message : String(err);
    throw buildWohError(
      "WOH_TOOL_UNAVAILABLE",
      "request_confirmation: appendHumanAction",
      message,
    );
  }

  const result: RequestConfirmationResult = {
    confirmation_id,
    workorder_id: wo.workorder_id,
    space_id: space.space_id,
    reason,
    requested_at,
    outbox_path,
  };
  const summary =
    `request_confirmation: ${confirmation_id} 已通知班长 ` +
    `(workorder=${wo.workorder_id}, space=${space.space_id}); ` +
    `请等待 handOff 后再 complete。`;
  const hashPayload = JSON.stringify({ result, trace_id });
  const hash = await import("node:crypto").then((c) =>
    c.createHash("sha256").update(hashPayload).digest("hex"),
  );

  return { summary, hash, data: result };
}

// 自注册(在 import 时生效)。
registerTool(
  "request_confirmation",
  {
    required: ["workorder_id", "reason"],
    fields: {
      workorder_id: "string",
      reason: "string",
    },
  },
  requestConfirmation as unknown as (
    args: Record<string, unknown>,
    ctx: ToolContext,
  ) => Promise<ToolResult>,
);

export const __internal = {
  REASON_MAX_LEN,
  resolveOutboxDir,
};