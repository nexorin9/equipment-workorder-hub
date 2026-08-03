/**
 * sdk/entry.ts — 后勤工单中枢 SDK 安装器。
 *
 * 迁移自参考入口的安装骨架：保留「同步 helper 不等待 ready、异步 facade
 * 在 ready 后执行、重复安装不破坏宿主对象」的契约，但把浏览器 page/ego
 * 命名空间改写成 taskSpaces/tools/learnings 三个工单命名空间。
 */

import {
  awaitHuman,
  claim,
  complete,
  createSpace,
  getSpace,
  handOff,
  listSpaces,
  resume,
  runStep,
  type Space,
  type RunStepInput,
} from "../runtime/space.js";
import {
  bufferOutput,
  markHumanTakeover,
  type HumanTakeoverPayload,
} from "../runtime/output-sink.js";
import { invokeTool, type ToolContext, type ToolResult } from "../tools/registry.js";
import "../tools/equipment.js";
import "../tools/history.js";
import { loadLearnedContext, siteSkillsForClass } from "../learning/index.js";

export type HelperFunction = (...args: unknown[]) => unknown;

export interface WorkorderHubSdkOptions {
  /** 可注入测试或宿主实现；缺失的命名空间使用默认实现。 */
  context?: Partial<WorkorderHubContext>;
  /** 所有异步 helper 在执行前等待该信号。 */
  ready?: unknown;
  /** 默认适配为 humanTakeoverLog，而不是浏览器 cliLog。 */
  cliLog?: HelperFunction;
}

export interface WorkorderHubContext {
  taskSpaces: Record<string, unknown>;
  tools: Record<string, unknown>;
  learnings: Record<string, unknown>;
  help?: HelperFunction;
}

export type WorkorderHubRuntime = {
  taskSpaces: Record<string, unknown>;
  tools: Record<string, unknown>;
  learnings: Record<string, unknown>;
  /** 非枚举属性，避免改变对外 facade 的三命名空间形状。 */
  cliLog: HelperFunction;
};

type InstallTarget = Record<string, unknown> & {
  woh?: WorkorderHubRuntime;
};

/**
 * 与参考入口相同的同步 helper 集合机制。
 * `help` 是唯一不等待 ready 的同步 helper；create 是返回对象的工厂方法。
 */
export const SYNC_HELPERS = new Set(["help"]);
export const SYNC_FACTORY_HELPERS = new Set(["taskSpaces.create"]);
const SYNC_FACTORY_METHODS = new Set(["create"]);

const DEFAULT_CONTEXT: WorkorderHubContext = {
  taskSpaces: {
    create: (workorder_id: string, space_id?: string) =>
      createSpace(workorder_id, space_id),
    get: (space_id: string) => getSpace(space_id),
    list: () => listSpaces(),
    claim: (space_id: string, engineer_id: string) =>
      claim(space_id, engineer_id),
    complete: (space_id: string, evidence?: Record<string, unknown>) =>
      complete(space_id, evidence),
    handOff: (space_id: string, reason: string, by: string) =>
      handOff(space_id, reason, by),
    resume: (space_id: string, by: string) => resume(space_id, by),
    awaitHuman: (space_id: string, reason: string) =>
      awaitHuman(space_id, reason),
    runStep: (space_id: string, input: RunStepInput) => runStep(space_id, input),
  },
  tools: {
    read_equipment: (args: Record<string, unknown>, ctx: ToolContext = {}) =>
      invokeTool("read_equipment", args, ctx),
    list_history: (args: Record<string, unknown>, ctx: ToolContext = {}) =>
      invokeTool("list_history", args, ctx),
  },
  learnings: {
    loadLearnedContext,
    siteSkillsForClass,
  },
  help: (...names: unknown[]) => {
    const available = [
      "taskSpaces.create",
      "taskSpaces.get",
      "taskSpaces.list",
      "taskSpaces.claim",
      "taskSpaces.complete",
      "taskSpaces.handOff",
      "taskSpaces.resume",
      "taskSpaces.awaitHuman",
      "taskSpaces.runStep",
      "tools.read_equipment",
      "tools.list_history",
      "learnings.loadLearnedContext",
      "learnings.siteSkillsForClass",
    ];
    if (names.length === 0) return available;
    return names.map((name) =>
      available.includes(String(name))
        ? { name: String(name), available: true }
        : `Unknown helper: ${String(name)}`,
    );
  },
};

/**
 * 默认输出适配。接管事件会进入 output-sink，由 flushSink 负责单次稳定输出；
 * 普通字符串仍走缓冲通道，确保 CLI 与 SDK 在同一输出契约下工作。
 */
export function humanTakeoverLog(
  payload: HumanTakeoverPayload | string,
): void {
  if (typeof payload === "string") {
    bufferOutput(payload.endsWith("\n") ? payload : `${payload}\n`);
    return;
  }
  markHumanTakeover(payload);
}

/**
 * 在 Node 目标对象上安装 WOH facade。
 *
 * 参考入口的 `installEgoSdk` 会把 helper facade 安装到宿主对象；这里仅写入
 * `target.woh`，不删除或覆盖宿主已有的同步 helper，从而可安全嵌入 CLI、API
 * handler 和测试 harness。
 */
export function installWorkorderHubSdk(
  target: InstallTarget = globalThis as InstallTarget,
  options: WorkorderHubSdkOptions = {},
): InstallTarget {
  if (!target || typeof target !== "object") return target;

  const readySignal = Promise.resolve(options.ready);
  let readyError: unknown = null;
  readySignal.catch((error) => {
    readyError = error;
  });

  const context: WorkorderHubContext = {
    taskSpaces: options.context?.taskSpaces ?? DEFAULT_CONTEXT.taskSpaces,
    tools: options.context?.tools ?? DEFAULT_CONTEXT.tools,
    learnings: options.context?.learnings ?? DEFAULT_CONTEXT.learnings,
    help: options.context?.help ?? DEFAULT_CONTEXT.help,
  };
  const installed = {
    taskSpaces: wrapReady(context.taskSpaces, readySignal, () => readyError, ["taskSpaces"]),
    tools: wrapReady(context.tools, readySignal, () => readyError, ["tools"]),
    learnings: wrapReady(context.learnings, readySignal, () => readyError, ["learnings"]),
  } as WorkorderHubRuntime;

  Object.defineProperty(installed, "cliLog", {
    value: options.cliLog ?? humanTakeoverLog,
    writable: true,
    configurable: true,
    enumerable: false,
  });
  Object.defineProperty(target, "woh", {
    value: installed,
    writable: true,
    configurable: true,
    enumerable: true,
  });

  // SYNC_HELPERS 的安装遵循参考入口：已有宿主 helper 不被覆盖。
  if (context.help && !Object.prototype.hasOwnProperty.call(target, "help")) {
    Object.defineProperty(target, "help", {
      value: context.help,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
  return target;
}

function wrapReady(
  value: unknown,
  readySignal: Promise<unknown>,
  readyError: () => unknown,
  path: string[],
): unknown {
  if (typeof value === "function") {
    if (isSyncFactoryHelper(path)) {
      return (...args: unknown[]) =>
        wrapReady(value(...args), readySignal, readyError, path);
    }
    return async (...args: unknown[]) => {
      await readySignal;
      const error = readyError();
      if (error) throw error;
      return value(...args);
    };
  }
  if (!value || typeof value !== "object") return value;
  const wrapped: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    wrapped[key] = wrapReady(child, readySignal, readyError, [...path, key]);
  }
  return wrapped;
}

function isSyncFactoryHelper(path: string[]): boolean {
  if (SYNC_FACTORY_HELPERS.has(path.join("."))) return true;
  return path[0] === "taskSpaces" && SYNC_FACTORY_METHODS.has(path.at(-1) || "");
}

export type { Space, ToolContext, ToolResult };
