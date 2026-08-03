/**
 * Output sink for the workorder-hub runtime.
 *
 * `console.log` is the only channel an operator (engineer / 班组长 / 信息科) reads
 * (the runtime routes it here). A single human takeover turns that channel into noise:
 * while the 班组长 holds control, every tool call in a loop re-reports the same
 * takeover event, so a script that swallows each error (try/catch, `.catch()`) prints
 * the same handoff line on every iteration, buried under its own business logging and
 * success rows.
 *
 * To collapse that to one clean line we buffer console.log output instead of writing it
 * straight through. When a human takeover is born (see `markHumanTakeover`) we record its
 * owned message once. At the end of the run we either:
 *   - a human takeover occurred -> discard the whole buffer and emit the owned message once
 *   - otherwise                 -> flush the buffered output verbatim
 * and in both cases append the update-notice trailer (if any) last, so an out-of-band
 * "WOH 新版本可用" hint reads as a footer after the command's own output.
 *
 * Buffering is the price of discarding pre-takeover output: bytes already written cannot be
 * recalled, so nothing may be written until we know the run did not hard-stop. Each
 * workorder run lives in a short-lived CLI / heredoc process, so this module state is
 * per-run and needs no cross-round reset; `resetSink()` exists only so in-process tests
 * can reuse the run.
 *
 * 与浏览器版 ego-lite 的差异:把 "cliLog" 替换为 "humanTakeoverLog",
 * 把硬停错误码 message 替换为「space_id + 接管理由 + 操作人」三要素的格式化输出,
 * 沿用「缓冲 / 单次接管替换 / 终止时 flush」三态契约与「硬停时不再二次输出」语义。
 */

type WritableLike = { write(chunk: string): unknown };

/** 班长接管事件的最小字段集(医院审计可追溯)。 */
export interface HumanTakeoverPayload {
  /** 触发起接管的 space_id;在 owned message 中用于可回追。 */
  space_id: string;
  /** 接管理由(自由文本,例如「A 类需班长复核」)。 */
  reason: string;
  /** 接管人(工号 / 姓名 / 系统账号均可)。 */
  operator: string;
}

let buffer: string[] = [];
let takeoverMessage: string | null = null;
let noticeTrailer: string | null = null;
let flushed = false;
let lifecycleHooked = false;

/** Buffer one already-formatted console.log chunk (the trailing newline is included). */
export function bufferOutput(chunk: string): void {
  buffer.push(chunk);
}

/**
 * Record the update-notice line to append after this run's output. Set out-of-band by
 * the fire-and-forget version check; appended by `flushSink` so it trails the command's
 * own output rather than racing ahead of it. Last write wins.
 */
export function setNoticeTrailer(line: string): void {
  noticeTrailer = line;
}

/**
 * 把 payload 渲染为一行 owned message,用于 flush 阶段单次输出。
 * 行尾自动补 "\n";已带 "\n" 的不会双重终止。
 */
export function renderHumanTakeoverLine(payload: HumanTakeoverPayload): string {
  const space = String(payload.space_id ?? "").trim() || "<unknown-space>";
  const operator = String(payload.operator ?? "").trim() || "<unknown-operator>";
  const reason = String(payload.reason ?? "").trim() || "unspecified";
  return `HUMAN TAKEOVER [space_id=${space}] operator=${operator} reason=${reason}`;
}

/**
 * Record the owned message of the first human takeover seen this run. Later takeovers
 * — the same handoff re-reported on each loop iteration — are ignored so the operator
 * sees the guidance exactly once.
 */
export function markHumanTakeover(payload: HumanTakeoverPayload): void {
  if (takeoverMessage === null) {
    takeoverMessage = renderHumanTakeoverLine(payload);
  }
}

/**
 * 兼容旧名称:`markHardStop(payload)` 等同于 `markHumanTakeover(payload)`。
 * 保留硬停语义,只是渲染为人接管日志(在 WOH 语义里这就是同一件事)。
 */
export function markHardStop(messageOrPayload: string | HumanTakeoverPayload): void {
  if (typeof messageOrPayload === "string") {
    if (takeoverMessage === null) takeoverMessage = messageOrPayload;
    return;
  }
  markHumanTakeover(messageOrPayload);
}

/**
 * Emit the run's output exactly once.
 *
 * `thrown` separates a completed run from one ending on an uncaught error. On a clean
 * finish we are the only writer, so a takeover must print its message here. On an
 * uncaught error the propagating Error already surfaces the message (the host prints it),
 * so we stay silent and only drop the buffer. Non-takeover output is flushed either way,
 * so an ordinary failure still shows what the run logged before it threw.
 */
export function flushSink(stream: WritableLike, thrown: boolean): void {
  if (flushed) return;
  flushed = true;
  if (takeoverMessage !== null) {
    // Drop every buffered line — business logs, success rows, and the repeated
    // takeover echoes — so the owned guidance is all that remains.
    if (!thrown) {
      stream.write(
        takeoverMessage.endsWith("\n")
          ? takeoverMessage
          : `${takeoverMessage}\n`,
      );
    }
  } else {
    for (const chunk of buffer) stream.write(chunk);
  }
  // The update hint is independent of the run's own output (and of a takeover), so it
  // is appended last in every case — after the business output or the owned guidance.
  if (noticeTrailer !== null) {
    stream.write(
      noticeTrailer.endsWith("\n") ? noticeTrailer : `${noticeTrailer}\n`,
    );
  }
  buffer = [];
}

/** Clear sink state. Real runs get a fresh process; this is only for in-process tests. */
export function resetSink(): void {
  buffer = [];
  takeoverMessage = null;
  noticeTrailer = null;
  flushed = false;
}

/**
 * Flush on process teardown for the SDK path, where the host runs each heredoc directly
 * and never calls the CLI `execute()` wrapper, so lifecycle events are our only hook.
 *
 * A clean finish drains the event loop and reaches `beforeExit`; an uncaught async
 * rejection skips `beforeExit` but still reaches `exit` (`thrown: true`, so a takeover
 * stays silent and lets the propagating Error surface the message). The stream still
 * accepts writes in both events, so the same `stream` serves both. Registered once.
 */
export function installLifecycleFlush(stream: WritableLike): void {
  if (lifecycleHooked) return;
  lifecycleHooked = true;
  process.on("beforeExit", () => flushSink(stream, false));
  process.on("exit", () => flushSink(stream, true));
}