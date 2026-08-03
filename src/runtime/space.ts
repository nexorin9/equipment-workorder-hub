/**
 * runtime/space.ts — 工单空间生命周期(claim / complete / handOff / runStep)
 *
 * 源参考:`helpers.ts` 的 `taskSpaces.claim/complete/handOff` + `browser-runtime.ts`
 * 的 pending 队列与 TTL。把浏览器 tab → 工单空间,把 CDP send/response → 工具调用。
 *
 * 状态机:
 *   pending → in_progress → (awaiting_human ↔ in_progress) → completed
 *      └─→ blocked(任意步骤失败)
 *      └─→ handed_off(班长接管)→ in_progress (续接)
 *      └─→ completed → archived(事后清理)
 *
 * 关键约束(产品契约):
 *  - awaiting_human 状态下,complete() 必须被拒绝(A 类工单需班长接管后才能关单)。
 *  - runStep() 内部走 pending 队列,超时 → space 标 blocked + appendStep;
 *  - handOff() 同时清理该 space 关联的所有 pending(避免幽灵回调)。
 *  - 所有状态变更都在 mutex 内串行化,防止两个 await 链交错写状态。
 */

import { randomUUID, createHash } from "node:crypto";
import { invokeTool, type ToolContext, type ToolResult } from "../tools/registry.js";
import {
  resolveToolOverride,
  mutex,
} from "./state.js";
import {
  RESPONSE_TIMEOUT_MS,
  SESSION_TTL_MS,
  registerPending,
  resolvePending,
  rejectPending,
  rejectBySpace,
  pendingSize,
} from "./pending.js";
import { buildWohError } from "./errors.js";

/** 工单空间状态机的 7 个状态(与 spec.md §2.5 一致)。 */
export type SpaceState =
  | "pending"
  | "in_progress"
  | "blocked"
  | "awaiting_human"
  | "handed_off"
  | "completed"
  | "archived";

/** 状态机内允许的合法迁移;非法迁移抛 WOH_INVALID_ARGUMENT。 */
const ALLOWED_TRANSITIONS: Record<SpaceState, SpaceState[]> = {
  pending: ["in_progress", "blocked", "archived"],
  in_progress: [
    "blocked",
    "awaiting_human",
    "handed_off",
    "completed",
    "archived",
  ],
  blocked: ["in_progress", "handed_off", "archived"],
  awaiting_human: ["handed_off", "blocked", "archived"],
  handed_off: ["in_progress", "completed", "blocked", "archived"],
  completed: ["archived"],
  archived: [],
};

/** 空间内每一步的痕迹(供 audit/trail.ts 落盘)。 */
export interface SpaceStep {
  seq: number;
  tool: string;
  args_hash: string;
  result_summary?: string;
  result_hash?: string;
  at: string;
  by: "agent" | `human:${string}`;
  error_code?: string;
  error_message?: string;
}

/** 空间记录(运行期 + 持久化共用形状)。 */
export interface Space {
  space_id: string;
  workorder_id: string;
  engineer_id?: string;
  state: SpaceState;
  steps: SpaceStep[];
  created_at: string;
  updated_at: string;
  /** 班长接管的累积次数(>=1 即该空间至少发生过 1 次接管)。 */
  handoff_count: number;
  /** 阻塞原因(若 state==='blocked')。 */
  blocked_reason?: string;
  /** 完成时附带的证据摘要(备件扣减 / 现场照片哈希 等)。 */
  evidence?: Record<string, unknown>;
}

const SPACES: Map<string, Space> = new Map();

/** 新建一个空间;workorder_id 必填,engineer_id 可后置(claim 时再绑定)。 */
export function createSpace(workorder_id: string, space_id?: string): Space {
  if (!workorder_id || typeof workorder_id !== "string") {
    throw buildWohError("WOH_INVALID_ARGUMENT", "createSpace(workorder_id)");
  }
  const id = space_id ?? `space-${randomUUID()}`;
  const now = new Date().toISOString();
  const space: Space = {
    space_id: id,
    workorder_id,
    state: "pending",
    steps: [],
    created_at: now,
    updated_at: now,
    handoff_count: 0,
  };
  SPACES.set(id, space);
  return space;
}

/** 取一个空间记录(测试 / audit 用);不存在返回 undefined。 */
export function getSpace(space_id: string): Space | undefined {
  return SPACES.get(space_id);
}

/** 罗列所有空间(测试 / SSE 推送 / UI 看板用)。 */
export function listSpaces(): Space[] {
  return Array.from(SPACES.values());
}

/** 替换内部 SPACES(仅供测试 / 持久化恢复)。 */
export function __setSpaces(spaces: Space[]): void {
  SPACES.clear();
  for (const s of spaces) SPACES.set(s.space_id, s);
}

/** 清空全部 spaces(仅供单测 teardown)。 */
export function __resetSpaces(): void {
  SPACES.clear();
}

/** 校验状态迁移合法性;非法抛 WOH_INVALID_ARGUMENT。 */
function assertTransition(from: SpaceState, to: SpaceState, op: string): void {
  if (from === to) return;
  const allowed = ALLOWED_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    throw buildWohError(
      "WOH_INVALID_ARGUMENT",
      `${op}: illegal transition ${from} → ${to}`,
    );
  }
}

/** 内部:在 mutex 内更新状态机 + 推进 updated_at;返回新 state。 */
async function transition(
  space_id: string,
  next: SpaceState,
  op: string,
  patch?: Partial<Space>,
): Promise<Space> {
  await mutex.acquire();
  try {
    const space = SPACES.get(space_id);
    if (!space) {
      throw buildWohError(
        "WOH_OPERATION_FAILED",
        `${op}: space '${space_id}' not found`,
      );
    }
    assertTransition(space.state, next, op);
    space.state = next;
    space.updated_at = new Date().toISOString();
    if (patch) Object.assign(space, patch);
    return space;
  } finally {
    mutex.release();
  }
}

/**
 * claim — 工程师接管一个 pending 空间,绑定 engineer_id 并切到 in_progress。
 * 若 space 不在 pending 或已 claimed,直接返回当前状态(幂等)。
 */
export async function claim(space_id: string, engineer_id: string): Promise<Space> {
  if (!engineer_id || typeof engineer_id !== "string") {
    throw buildWohError("WOH_INVALID_ARGUMENT", "claim(engineer_id)");
  }
  const space = SPACES.get(space_id);
  if (!space) {
    throw buildWohError("WOH_OPERATION_FAILED", `claim: not found ${space_id}`);
  }
  if (space.state === "in_progress" && space.engineer_id === engineer_id) {
    return space;
  }
  await mutex.acquire();
  try {
    if (space.state === "pending") {
      assertTransition("pending", "in_progress", "claim");
      space.state = "in_progress";
    } else if (space.state !== "in_progress") {
      throw buildWohError(
        "WOH_INVALID_ARGUMENT",
        `claim: cannot claim space in state ${space.state}`,
      );
    }
    space.engineer_id = engineer_id;
    space.updated_at = new Date().toISOString();
    return space;
  } finally {
    mutex.release();
  }
}

/**
 * complete — 关单。
 * 关键约束:若 space 在 awaiting_human,必须先 handOff → in_progress 后才能 complete。
 * evidence 为可选的关单证据(备件扣减 / 现场照片哈希等)。
 */
export async function complete(
  space_id: string,
  evidence?: Record<string, unknown>,
): Promise<Space> {
  return transition(space_id, "completed", "complete", { evidence });
}

/**
 * handOff — 班长接管 / 让出;同时清理该 space 关联的所有 pending,
 * 防止 runStep 在悬挂态被 resolve 时错误推进。
 */
export async function handOff(
  space_id: string,
  reason: string,
  by: string,
): Promise<Space> {
  if (!reason || typeof reason !== "string") {
    throw buildWohError("WOH_INVALID_ARGUMENT", "handOff(reason)");
  }
  if (!by || typeof by !== "string") {
    throw buildWohError("WOH_INVALID_ARGUMENT", "handOff(by)");
  }
  const space = await transition(space_id, "handed_off", "handOff", {
    handoff_count: (SPACES.get(space_id)?.handoff_count ?? 0) + 1,
  });
  // 清掉悬挂的工具调用(避免 resolvePending 在 handed_off 之后还错误推进状态机)。
  rejectBySpace(space_id, `space handed off: ${reason}`);
  // 记录人工动作
  space.steps.push({
    seq: nextSeq(space),
    tool: "human_handoff",
    args_hash: hashOf({ reason, by }),
    result_summary: `handed off to ${by}`,
    result_hash: hashOf({ reason, by }),
    at: new Date().toISOString(),
    by: `human:${by}`,
  });
  return space;
}

/** 进入 awaiting_human — 工具层调用 request_confirmation 之前的过渡。 */
export async function awaitHuman(
  space_id: string,
  reason: string,
): Promise<Space> {
  return transition(space_id, "awaiting_human", "awaitHuman", {
    blocked_reason: reason,
  });
}

/** 续接 — 把 handed_off 拉回 in_progress(班长交还或工程师续接)。 */
export async function resume(space_id: string, by: string): Promise<Space> {
  if (!by) {
    throw buildWohError("WOH_INVALID_ARGUMENT", "resume(by)");
  }
  const space = await transition(space_id, "in_progress", "resume");
  space.steps.push({
    seq: nextSeq(space),
    tool: "human_resume",
    args_hash: hashOf({ by }),
    result_summary: `resumed by ${by}`,
    result_hash: hashOf({ by }),
    at: new Date().toISOString(),
    by: `human:${by}`,
  });
  return space;
}

/** 把 space 标为 blocked(工具超时 / 缺字段 / 数据不可用时)。 */
export async function markBlocked(
  space_id: string,
  reason: string,
): Promise<Space> {
  return transition(space_id, "blocked", "markBlocked", {
    blocked_reason: reason,
  });
}

/** 工具层 step 的入参。 */
export interface RunStepInput {
  tool: string;
  args: Record<string, unknown>;
  by?: `human:${string}`;
}

/**
 * runStep — 在 space 内顺序执行一个工具调用。
 * 流程:
 *   1) mutex 串行化;校验 state ∈ {in_progress, handed_off} 中能继续的;
 *   2) 走 pending 队列挂起 Promise + TTL;
 *   3) 调用 resolveToolOverride → invokeTool → resolvePending;
 *   4) 异常:rejectPending → space 进 blocked + appendStep。
 */
export async function runStep(
  space_id: string,
  input: RunStepInput,
): Promise<ToolResult> {
  if (!input || typeof input !== "object" || !input.tool) {
    throw buildWohError("WOH_INVALID_ARGUMENT", "runStep(input.tool)");
  }
  const ctx: ToolContext = {
    space_id,
    trace_id: `step-${randomUUID()}`,
  };
  const args_hash = hashOf(input.args);
  const started_at = new Date().toISOString();

  // pending id 维度:trace_id 即唯一键;TTL 沿用 RESPONSE_TIMEOUT_MS。
  const pendingId = ctx.trace_id!;

  // 先确认 space 存在且状态允许推进;不允许则直接抛错(不写 pending)。
  const pre = SPACES.get(space_id);
  if (!pre) {
    throw buildWohError("WOH_OPERATION_FAILED", `runStep: space not found`);
  }
  if (
    pre.state !== "in_progress" &&
    pre.state !== "handed_off" &&
    pre.state !== "awaiting_human"
  ) {
    throw buildWohError(
      "WOH_INVALID_ARGUMENT",
      `runStep: cannot run tool in state ${pre.state}`,
    );
  }

  // runStep 本身不 await mutex(避免与 pending 内回调死锁);
  // state 校验通过即可推进。
  return new Promise<ToolResult>((resolve, reject) => {
    const onSuccess = async (value: unknown) => {
      const result = value as ToolResult;
      await mutex.acquire();
      try {
        const space = SPACES.get(space_id);
        if (!space) {
          resolve(result);
          return;
        }
        // 若在 awaited 时已进入 handed_off / blocked / completed,丢弃结果。
        if (
          space.state === "blocked" ||
          space.state === "completed" ||
          space.state === "handed_off" ||
          space.state === "awaiting_human"
        ) {
          resolve(result);
          return;
        }
        space.steps.push({
          seq: nextSeq(space),
          tool: input.tool,
          args_hash,
          result_summary: result.summary,
          result_hash: result.hash,
          at: new Date().toISOString(),
          by: input.by ?? "agent",
        });
        space.updated_at = new Date().toISOString();
      } finally {
        mutex.release();
      }
      resolve(result);
    };

    const onError = async (err: Error) => {
      const code = (err as Error & { error_code?: string }).error_code;
      await mutex.acquire();
      try {
        const space = SPACES.get(space_id);
        if (space) {
          // 仅当 space 仍在 in_progress(可推进到 blocked)时才追加错误步骤并切 blocked。
          // 若已经被 handOff / completed / blocked,保留人类主导的状态;只把错误作为
          // 一条 audit 痕迹记到 steps。
          const canBlock = space.state === "in_progress";
          space.steps.push({
            seq: nextSeq(space),
            tool: input.tool,
            args_hash,
            at: new Date().toISOString(),
            by: input.by ?? "agent",
            error_code: code,
            error_message: err.message,
          });
          if (canBlock) {
            space.state = "blocked";
            space.updated_at = new Date().toISOString();
            space.blocked_reason = `${input.tool}: ${err.message}`;
          }
        }
      } finally {
        mutex.release();
      }
      reject(err);
    };

    registerPending(
      pendingId,
      onSuccess,
      (err) => onError(err),
      RESPONSE_TIMEOUT_MS,
      space_id,
    );

    // 立即派发 invokeTool;resolveToolOverride 命中则走 mock,否则走 registry。
    Promise.resolve()
      .then(async () => {
        const override = resolveToolOverride(input.tool, ctx);
        const handler = override ?? (await import("../tools/registry.js")).getTool(input.tool)?.handler;
        if (!handler) {
          throw buildWohError(
            "WOH_INVALID_ARGUMENT",
            `runStep: tool '${input.tool}' not registered`,
          );
        }
        const result = await handler(input.args, ctx);
        if (!resolvePending(pendingId, result)) {
          // pending 已被 reject (超时 / handOff);丢弃结果。
          return;
        }
      })
      .catch((err) => {
        if (!rejectPending(pendingId, err as Error)) {
          /* already settled */
        }
      });
  });
}

/** 下一个步骤序号(从现有 steps 中推导 +1)。 */
function nextSeq(space: Space | undefined): number {
  if (!space) return 1;
  return space.steps.length + 1;
}

/** SHA256(对象序列化) → 64 hex;用于 args_hash / result_hash。 */
export function hashOf(obj: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(obj))
    .digest("hex");
}

/** 当前 pending 数(监控 / 测试用)。 */
export function currentPendingCount(): number {
  return pendingSize();
}

/** SESSION_TTL_MS / RESPONSE_TIMEOUT_MS 重新导出,便于 SDK 统一读取。 */
export { SESSION_TTL_MS, RESPONSE_TIMEOUT_MS };
