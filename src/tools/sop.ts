/**
 * SOP 加载工具(tools/sop.ts)
 *
 * 业务语义:按设备类别查询院内积累的 SOP 经验 + 内部工具签名清单,
 * 供工单空间里"工程师 + LLM"在扣减备件 / 申请班长接管之前先读一遍
 * "同类设备老问题 / 该走的步骤"。
 *
 * 实现:本工具**只做委托** —— 真正读 learnings 目录的是
 * `src/learning/index.ts` 的 `loadLearnedContext`。这里负责:
 *  - 入参校验(缺 equipment_class → WOH_INVALID_ARGUMENT);
 *  - 把 loadLearnedContext 的结果整理成 `{equipment_class, exists, summary,
 *    notes_count, tools_count}` 形态,供 audit / UI 直接渲染;
 *  - 把 notes/tools 列表一并透出到 data 字段,避免调用方二次查目录。
 *
 * 错误约定:
 *  - 入参缺 / 类型错 → `WOH_INVALID_ARGUMENT`;
 *  - loadLearnedContext 找不到 → 返回 `exists=false`,不抛错(常见情形,
 *    调用方按"无 SOP"分支走即可);
 *  - 读取超时(>5s)→ `WOH_TOOL_UNAVAILABLE`。
 */

import { loadLearnedContext, type LearnedContext } from "../learning/index.js";
import { buildWohError } from "../runtime/errors.js";
import {
  registerTool,
  type ToolContext,
  type ToolResult,
} from "./registry.js";
import crypto from "node:crypto";

const READ_TIMEOUT_MS = 5000;

export interface LoadSopArgs {
  equipment_class: string;
  /** 可选:覆盖默认 learnings 根目录(测试 / 容器内迁移)。 */
  root?: string;
}

/** 给 UI / 审计用的精简结果形态。 */
export interface SopSummary {
  equipment_class: string;
  exists: boolean;
  classId: string | null;
  className: string | null;
  notes_count: number;
  tools_count: number;
  /** notes 的 fileName 列表(供 UI 列链接)。 */
  notes: string[];
  /** tools 的 toolName 列表(供 UI 列选项)。 */
  tool_names: string[];
}

/** load_sop 工具 handler:委托给 learning/index.ts。 */
export async function loadSop(
  args: LoadSopArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (!args || typeof args !== "object") {
    throw buildWohError("WOH_INVALID_ARGUMENT", "load_sop: args must be an object");
  }
  const klass = args.equipment_class;
  if (typeof klass !== "string" || klass.trim() === "") {
    throw buildWohError(
      "WOH_INVALID_ARGUMENT",
      "load_sop: missing required field 'equipment_class'",
    );
  }

  let learned: LearnedContext;
  try {
    const opts: { root?: string } = {};
    if (typeof args.root === "string" && args.root.trim() !== "") {
      opts.root = args.root;
    }
    learned = await Promise.race([
      loadLearnedContext(klass, opts),
      new Promise<LearnedContext>((_resolve, reject) => {
        setTimeout(
          () =>
            reject(
              buildWohError(
                "WOH_TOOL_UNAVAILABLE",
                "load_sop",
                `load_sop timed out after ${READ_TIMEOUT_MS}ms`,
              ),
            ),
          READ_TIMEOUT_MS,
        );
      }),
    ]);
  } catch (err) {
    const code = (err as { error_code?: string })?.error_code;
    if (code) throw err; // 已经是 WOH_* 错误,直接抛
    const message = err instanceof Error ? err.message : String(err);
    throw buildWohError("WOH_TOOL_UNAVAILABLE", "load_sop", message);
  }

  const summary: SopSummary = {
    equipment_class: learned.equipmentClass,
    exists: learned.exists,
    classId: learned.classId,
    className: learned.className,
    notes_count: learned.knowledge.length,
    tools_count: learned.tools.length,
    notes: learned.knowledge.map((n) => n.fileName),
    tool_names: learned.tools.map((t) => t.toolName),
  };

  const summaryText = learned.exists
    ? `load_sop: ${klass} → ${learned.className} ` +
      `(notes=${summary.notes_count}, tools=${summary.tools_count})`
    : `load_sop: ${klass} 无匹配 SOP;按"无 SOP"分支继续`;

  const hash = crypto
    .createHash("sha256")
    .update(JSON.stringify({ ...summary, trace: ctx.trace_id ?? "" }))
    .digest("hex");

  return {
    summary: summaryText,
    hash,
    data: {
      ...summary,
      // 透传明细供 audit / UI 直接使用:
      knowledge: learned.knowledge,
      tools: learned.tools,
    },
  };
}

registerTool(
  "load_sop",
  {
    required: ["equipment_class"],
    fields: { equipment_class: "string", root: "string" },
  },
  loadSop as unknown as (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>,
);

export const __readTimeoutMs = READ_TIMEOUT_MS;