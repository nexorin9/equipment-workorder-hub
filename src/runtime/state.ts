/**
 * runtime/state.ts — 全局可变状态(测试可重置)
 *
 * 保留源参考 `browser-runtime.ts` 的设计骨架,把"会话/标签页"语义替换为"工单空间/工程师";
 * 主要承载:
 *  - toolOverride:测试时注入 mock 工具(handler override);生产置 null。
 *  - overrides:任意键值映射,供 SDK 安装 / 单元测试打桩。
 *  - mutex:空间运行时并发的串行化互斥锁(防止状态机多步交错竞争)。
 *
 * 与浏览器 runtime 的区别:本系统没有"browser tabs/sessions",因此 state.sessionId /
 * state.preferredTargetId 等字段不再保留;取而代之的是 space 维度的锁与覆盖。
 */

import type { ToolHandler, ToolContext } from "../tools/registry.js";

/** 测试用工具覆盖表 — key=tool_name,value=替换的 handler。null 表示无覆盖。 */
export let toolOverride: Map<string, ToolHandler> | null = null;

/** 测试 / SDK 安装期的通用键值覆盖。 */
export const overrides: Map<string, unknown> = new Map();

/**
 * 简单互斥锁 — 串行化并发的空间操作,防止两个 await 链交叉写状态机。
 * 通过 acquire/release API 使用;lock() 失败直接抛 WOH_OPERATION_FAILED。
 */
class Mutex {
  private locked = false;
  private waiters: Array<() => void> = [];

  async acquire(): Promise<void> {
    if (!this.locked) {
      this.locked = true;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    // Lock is already transferred in release(); nothing more to do here.
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) {
      // Transfer ownership synchronously: keep `locked = true` while handing off,
      // so concurrent acquire() callers don't slip in between release and the
      // waiter's microtask resume.
      next();
    } else {
      this.locked = false;
    }
  }

  isLocked(): boolean {
    return this.locked;
  }
}

/** 运行时全局互斥锁(单例);供 runtime/space.ts 的状态机变更串行化。 */
export const mutex: Mutex = new Mutex();

/** 重置全部运行时状态 — 仅用于单测 teardown。生产代码不应调用。 */
export function resetState(): void {
  toolOverride = null;
  overrides.clear();
  // mutex 不主动清 waiters;若测试需要让所有等待方失败,
  // 应在调用 resetState 之前先 unlock 或 reject 等待方。
}

/**
 * 若 toolOverride 命中工具名,返回 mock handler;否则返回 undefined(走原始 handler)。
 * 调用方负责把 ctx(含 trace_id 等)原样透传给替换 handler。
 */
export function resolveToolOverride(
  name: string,
  ctx: ToolContext,
): ToolHandler | undefined {
  if (!toolOverride) return undefined;
  const fn = toolOverride.get(name);
  return typeof fn === "function" ? fn : undefined;
}

/** 把整个 tool override 表整体替换(测试夹具用)。 */
export function setToolOverride(map: Map<string, ToolHandler> | null): void {
  toolOverride = map;
}
