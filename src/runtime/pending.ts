/**
 * runtime/pending.ts — 工具调用 pending 队列 + TTL
 *
 * 源参考:`browser-runtime.ts` 中的 `pending` Map + RESPONSE_TIMEOUT_MS +
 * SESSION_TTL_MS。语义迁移:把浏览器 CDP request/response 替换为工单工具调用的
 * pending record;每个工具调用挂上超时计时器,超时则 reject 并清理。
 *
 * 设计要点:
 *  - id 由调用方提供(本系统里通常是 trace_id / step_seq 组合),全局唯一即可。
 *  - registerPending(id, resolve, reject, timeoutMs) → 注册回调 + 启动 timer;
 *  - resolvePending / rejectPending 必须先 clearTimeout 再 delete,防止 timer 残留;
 *  - drainPending 在测试 / 服务关闭时把所有等待方 reject 一次。
 *
 * 常量沿用源参考的两条:
 *  - RESPONSE_TIMEOUT_MS = 15000 (工具调用最长挂起时间;超时 → blocked)
 *  - SESSION_TTL_MS = 2000 (空间内连续步骤的紧凑 TTL;用于 runStep 节流)
 */

export const RESPONSE_TIMEOUT_MS = 15000;
export const SESSION_TTL_MS = 2000;

/** 上限:同时间可挂起的工具调用数;超过则新 register 直接 reject(防止内存爆)。 */
export const MAX_BUFFERED_PENDING = 1000;

interface PendingRecord {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  /** 关联的 space_id,便于 drain 时定位。 */
  space_id?: string;
}

const pending: Map<string, PendingRecord> = new Map();

/** 注册一个 pending 回调;超时后自动 reject 并清理。 */
export function registerPending(
  id: string,
  resolve: (value: unknown) => void,
  reject: (error: Error) => void,
  timeoutMs: number = RESPONSE_TIMEOUT_MS,
  space_id?: string,
): void {
  if (pending.has(id)) {
    reject(new Error(`registerPending: id '${id}' already pending`));
    return;
  }
  if (pending.size >= MAX_BUFFERED_PENDING) {
    reject(new Error(`registerPending: buffer full (>${MAX_BUFFERED_PENDING})`));
    return;
  }
  const timer = setTimeout(() => {
    if (pending.has(id)) {
      pending.delete(id);
      reject(new Error(`pending timeout after ${timeoutMs}ms: ${id}`));
    }
  }, timeoutMs);
  pending.set(id, { resolve, reject, timer, space_id });
}

/** 解析一个 pending 回调;若不存在则返回 false。 */
export function resolvePending(id: string, value: unknown): boolean {
  const rec = pending.get(id);
  if (!rec) return false;
  clearTimeout(rec.timer);
  pending.delete(id);
  rec.resolve(value);
  return true;
}

/** 拒绝一个 pending 回调;若不存在则返回 false。 */
export function rejectPending(id: string, error: Error): boolean {
  const rec = pending.get(id);
  if (!rec) return false;
  clearTimeout(rec.timer);
  pending.delete(id);
  rec.reject(error);
  return true;
}

/** 当前 pending 数量(测试 / 监控用)。 */
export function pendingSize(): number {
  return pending.size;
}

/** 清空 pending 表;测试 teardown 或服务优雅关闭时调用。 */
export function clearPending(): void {
  for (const [id, rec] of pending) {
    clearTimeout(rec.timer);
    rec.reject(new Error(`clearPending: forced reject ${id}`));
  }
  pending.clear();
}

/**
 * 把指定 space_id 关联的所有 pending 全部 reject(space 进入 blocked / handed_off
 * 时调用,确保空间内悬挂的工具调用不会留下"幽灵"回调)。
 */
export function rejectBySpace(space_id: string, reason: string): number {
  let count = 0;
  for (const [id, rec] of pending) {
    if (rec.space_id === space_id) {
      clearTimeout(rec.timer);
      pending.delete(id);
      rec.reject(new Error(`space ${space_id}: ${reason}`));
      count += 1;
    }
  }
  return count;
}
