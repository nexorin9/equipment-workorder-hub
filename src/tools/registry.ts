/**
 * 工具注册表(tools/registry.ts)
 *
 * 统一的工具注册与调用门面:
 *  - registerTool(name, argsSchema, handler):声明一个工具;
 *  - getTool(name):拿到工具描述;
 *  - listTools():罗列已注册工具名(供 audit / debug / UI 显示);
 *  - invokeTool(name, args, ctx):统一签名 handler(args, ctx) → Promise<{summary, hash}>。
 *
 * handler 返回 {summary, hash}:
 *  - summary:简短文本(展示给 agent / 工程师),便于审计与 SSE 推送;
 *  - hash:SHA256(输入 + 输出摘要)摘要,供 audit/trail 与 restarts recovery 对账。
 *
 * Task 2 注册 6 个工具的占位入口;Task 16/17 会补齐 check_parts /
 * load_sop / request_confirmation / consume_part 等实现。其它模块(learnings /
 * adapters / runtime/space)通过 invokeTool(name, args, ctx) 调用本表。
 */

import { buildWohError, wohErrorCode } from "../runtime/errors.js";

/** 工具入参 schema(本轮仅作占位;Task 18 会接入 cases 的 expected_steps 校验)。 */
export interface ToolArgsSchema {
  /** 必填字段名(本系统内由 handler 自行兜底校验,此处只声明文档)。 */
  required: string[];
  /** 字段名 → 类型,用于 UI 渲染表头。 */
  fields: Record<string, "string" | "number" | "boolean" | "object" | "array">;
}

/** 工具调用上下文(由 runtime/space.ts 注入)。 */
export interface ToolContext {
  space_id?: string;
  workorder_id?: string;
  engineer_id?: string;
  trace_id?: string;
  /** 取消信号:工具运行超过 5s 时 runtime 应触发 reject。 */
  signal?: AbortSignal;
}

/** handler 统一返回结构。 */
export interface ToolResult {
  summary: string;
  hash: string;
  /** 可选 payload(handler 自填,UI / 审计可读)。 */
  data?: unknown;
}

export type ToolHandler = (
  args: Record<string, unknown>,
  ctx: ToolContext,
) => Promise<ToolResult>;

export interface ToolDescriptor {
  name: string;
  argsSchema: ToolArgsSchema;
  handler: ToolHandler;
}

const REGISTRY = new Map<string, ToolDescriptor>();

/** 注册一个工具;同名重复注册抛 WOH_INVALID_ARGUMENT。 */
export function registerTool(
  name: string,
  argsSchema: ToolArgsSchema,
  handler: ToolHandler,
): void {
  if (!name || typeof name !== "string") {
    throw buildWohError("WOH_INVALID_ARGUMENT", "registerTool(name)");
  }
  if (typeof handler !== "function") {
    throw buildWohError(
      "WOH_INVALID_ARGUMENT",
      `registerTool(${name}): handler must be a function`,
    );
  }
  if (REGISTRY.has(name)) {
    throw buildWohError(
      "WOH_INVALID_ARGUMENT",
      `registerTool: tool '${name}' already registered`,
    );
  }
  REGISTRY.set(name, { name, argsSchema, handler });
}

/** 取一个工具的描述;不存在返回 undefined。 */
export function getTool(name: string): ToolDescriptor | undefined {
  return REGISTRY.get(name);
}

/** 罗列已注册工具名(按注册顺序)。 */
export function listTools(): string[] {
  return Array.from(REGISTRY.keys());
}

/**
 * 同步调用工具的入口(空间运行时走这里)。
 *
 * 错误约定:
 *  - 找不到工具 → 抛 WOH_INVALID_ARGUMENT;
 *  - handler 抛出的 err 若带 error_code → 原样透传,否则包成 WOH_TOOL_UNAVAILABLE
 *    (模拟设备台账/备件台账等 mock 后端故障时的统一降级路径)。
 */
export async function invokeTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolResult> {
  const tool = REGISTRY.get(name);
  if (!tool) {
    throw buildWohError(
      "WOH_INVALID_ARGUMENT",
      `invokeTool: tool '${name}' not registered`,
    );
  }
  try {
    return await tool.handler(args, ctx);
  } catch (err) {
    const code = wohErrorCode(err);
    if (code) throw err; // 已是 WOH_* 错误,原样上抛
    // 未带 error_code → 视为后端故障,统一收敛为 WOH_TOOL_UNAVAILABLE。
    const message = err instanceof Error ? err.message : String(err);
    throw buildWohError("WOH_TOOL_UNAVAILABLE", `invokeTool(${name})`, message);
  }
}

/** 清空注册表(仅供单测 teardown;生产代码不应使用)。 */
export function __resetRegistry(): void {
  REGISTRY.clear();
}