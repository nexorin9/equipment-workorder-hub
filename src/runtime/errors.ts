/**
 * 后勤工单中枢(WOH)错误码 — 稳定契约。
 *
 * 设计参考:`github_ref/ego-lite/package/ego-browser/src/ego-errors.ts`。
 * 单源真源 — 错误处理原先分散在 runtime/helpers / tools/* / api/* 等位置,
 * 现在统一在此。
 *
 * 错误处理约定(与源参考一致):
 *  - `error_code` 是稳定契约;wording 可随版本漂移。Agent / CLI / SPA 必须按
 *    code 判断,而不是按 message。
 *  - `WOH_ERROR_MESSAGES` 是 WOH 自身拥有措辞的少数错误码;其余(包括未知
 *    future code)走原生 message → 兜底字符串。
 *  - `WOH_TASK_SPACE_*` / `WOH_AWAITING_HUMAN` / `WOH_HUMAN_TAKEOVER` / `WOH_SPACE_BLOCKED`
 *    是 agent 必须主动响应的硬停(班长接管 / 空间失效 / 阻塞待人工恢复)。
 *
 * 适配差异:
 *  - 把 "browser" 改写为 "工单 space" / "工具" / "备件" 等医院语汇;
 *  - 增加 `WOH_AWAITING_HUMAN` / `WOH_HUMAN_TAKEOVER` / `WOH_SPACE_BLOCKED` /
 *    `WOH_PARTS_LOW` 等医院场景特有硬停码;
 *  - `buildWohError` / `assertNoWohError` 复用源参考签名,但内部加 `op?`
 *    前缀与 markHumanTakeover 联动。
 */

import { markHumanTakeover } from "./output-sink.js";

/** 稳定错误码列表(WOH 业务契约,不要随意改字面量;可增不可减)。 */
export const WOH_ERROR_CODES = [
  "WOH_BROWSER_UNAVAILABLE",
  "WOH_INVALID_ARGUMENT",
  "WOH_TASK_SPACE_INACTIVE",
  "WOH_TASK_SPACE_NOT_FOUND",
  "WOH_TASK_SPACE_NOT_SELECTED",
  "WOH_SPACE_BLOCKED",
  "WOH_AWAITING_HUMAN",
  "WOH_HUMAN_TAKEOVER",
  "WOH_TOOL_UNAVAILABLE",
  "WOH_PARTS_LOW",
  "WOH_OPERATION_FAILED",
] as const;

export type WohErrorCode = (typeof WOH_ERROR_CODES)[number];

/**
 * WOH 自身拥有措辞的错误码。其余码(包括未来新增码)走原生 message。
 *
 * 这里列出的都是「agent / CLI / SPA 必须主动响应」的硬停 ——
 * 其余(`WOH_TOOL_UNAVAILABLE` / `WOH_PARTS_LOW` 等)交给原生 message
 * 更具体。
 */
const WOH_ERROR_MESSAGES: Partial<Record<WohErrorCode, string>> = {
  WOH_TASK_SPACE_INACTIVE: [
    "工单空间已不在当前 agent 名下(可能已被班长接管或人工结束)。",
    "这是硬停,不要重试也不要擅自取回控制权。",
    "等待班长明确「继续」后再 claim 并 resume:",
    "  await taskSpaces.claim(space_id)",
    "",
    `面向班长可提示:「您已接管工单空间 <id>,回复「继续」后 agent 将 resume。」`,
  ].join("\n"),
  WOH_AWAITING_HUMAN: [
    "工单空间未进入 awaiting_human(或非 A 类工单)。",
    "request_confirmation 仅在 A 类工单 + space 处于 awaiting_human 时允许调用。",
    "请先 awaitHuman,或核对工单 priority_class === 'A'。",
  ].join("\n"),
  WOH_HUMAN_TAKEOVER: [
    "工单空间已被班长接管,工具调用已暂停。",
    "这是硬停,不要重试也不要擅自取回控制权。",
    "等待班长明确「继续」后由 agent 主动 resume;接管日志见 output-sink。",
  ].join("\n"),
};

/** 类型守卫:code 是否在 WOH 已知错误码集合内。 */
export function isWohErrorCode(value: unknown): value is WohErrorCode {
  return (
    typeof value === "string" &&
    (WOH_ERROR_CODES as readonly string[]).includes(value)
  );
}

/**
 * 从任意 err 形态抽出 stable code。覆盖:
 *  - resolved `{ error, error_code }` 对象;
 *  - rejected / thrown Error 携带 `.error_code`;
 *  - 裸的已知 code 字符串。
 * 返回 raw code(可能 WOH 不识别 → 也照实返回)。
 */
export function wohErrorCode(err: unknown): string | undefined {
  if (typeof err === "string") {
    // 字符串若是已知 code,直接返回;否则不是 code。
    return err;
  }
  if (err && typeof err === "object") {
    const code = (err as Record<string, unknown>).error_code;
    if (typeof code === "string" && code) return code;
  }
  return undefined;
}

/**
 * 把任意 err 解析为稳定 `{ code, message }`。
 *  - 若 code 是 WOH 拥有措辞的 → 用 WOH 静态文案;
 *  - 否则 → 走原生 message → 裸 code → "Unknown WOH error" 兜底。
 */
export function resolveWohError(err: unknown): { code?: string; message: string } {
  const code = wohErrorCode(err);
  const message =
    (isWohErrorCode(code) ? WOH_ERROR_MESSAGES[code] : undefined) ??
    nativeErrorText(err) ??
    code ??
    "Unknown WOH error";
  return { code, message };
}

/** 是否"班长接管"语义错误(WOH_HUMAN_TAKEOVER / WOH_TASK_SPACE_INACTIVE)。 */
export function isHumanTakeoverError(err: unknown): boolean {
  const code = wohErrorCode(err);
  return code === "WOH_HUMAN_TAKEOVER" || code === "WOH_TASK_SPACE_INACTIVE";
}

/** 是否硬停(agent 不应重试 / 不应绕过)。 */
export function isWohHardStopError(err: unknown): boolean {
  const code = wohErrorCode(err);
  return (
    code === "WOH_HUMAN_TAKEOVER" ||
    code === "WOH_TASK_SPACE_INACTIVE" ||
    code === "WOH_AWAITING_HUMAN" ||
    code === "WOH_SPACE_BLOCKED"
  );
}

/**
 * 构造一个携带 error_code 的 Error 对象。
 * 共享给 assertNoWohError(throw 用)与 tools/* 失败路径(reject pending 用),
 * 让所有 WOH 失败的 Error 形态一致。
 */
export function buildWohError(
  code: WohErrorCode,
  op?: string,
  nativeMessage?: string,
): Error & { error_code: WohErrorCode } {
  // 硬停 / 班长接管 → 顺手写一行 takeover 日志(供 output-sink 渲染)。
  if (isHumanTakeoverError(code)) {
    markHumanTakeover({
      space_id: "<unspecified>",
      reason: WOH_ERROR_MESSAGES[code] ?? code,
      operator: "<unspecified>",
    });
  }
  const message =
    nativeMessage ?? WOH_ERROR_MESSAGES[code] ?? code ?? "Unknown WOH error";
  const err: Error & { error_code: WohErrorCode } = new Error(
    op ? `${op}: ${message}` : message,
  ) as Error & { error_code: WohErrorCode };
  err.error_code = code;
  return err;
}

/**
 * 把 `{ error, error_code }` 形态的 resolved 结果检查一遍;无 error 则透传,
 * 有 error 则抛 `buildWohError(err, op)` 生成的 Error。
 */
export function assertNoWohError<T>(
  result: T,
  op?: string,
): T extends { error: any } ? T extends { error_code: any } ? T : T : T {
  if (
    result &&
    typeof result === "object" &&
    "error" in result &&
    (result as Record<string, unknown>).error != null
  ) {
    throw buildWohErrorFromShape(result, op);
  }
  return result as any;
}

/** 把任意错误形态转成 Error;用于 assertNoWohError 内部。 */
function buildWohErrorFromShape(
  result: unknown,
  op?: string,
): Error & { error_code?: WohErrorCode } {
  const { code, message } = resolveWohError(result);
  const err: Error & { error_code?: WohErrorCode } = new Error(
    op ? `${op}: ${message}` : message,
  );
  if (code && isWohErrorCode(code)) err.error_code = code;
  return err;
}

/** 把任意 err 渲染为人类可读字符串(兜底 JSON.stringify)。 */
export function formatWohError(err: unknown): string {
  if (err == null) return String(err);
  if (typeof err === "string") return err;
  if (typeof err === "object") {
    const obj = err as Record<string, unknown>;
    if (typeof obj.message === "string") return obj.message;
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

/** 原生错误文本(从 `error` / `message` 抽出来)。 */
function nativeErrorText(err: unknown): string | undefined {
  if (typeof err === "string") return err;
  if (err && typeof err === "object") {
    const obj = err as Record<string, unknown>;
    if (obj.error != null) return formatWohError(obj.error);
    if (typeof obj.message === "string" && obj.message) return obj.message;
  }
  return undefined;
}