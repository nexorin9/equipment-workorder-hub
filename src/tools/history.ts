/**
 * list_history 工具(tools/history.ts)
 *
 * 业务语义:列某台设备近 N 天的历史故障/保养记录,按时间倒序,
 * 帮工单空间里的工程师 / LLM 在 read_equipment 之后做"老问题复盘"。
 *
 * 数据源:fixtures/history.json(脱敏样例)。fixture 形态:
 *   [
 *     { equipment_id, occurred_at, kind: 'fault'|'maintenance', summary, workorder_id? },
 *     ...
 *   ]
 *   occurred_at 须为 ISO-8601 字符串(本系统按字典序即可比较时间)。
 *
 * 错误约定:
 *  - 入参缺 equipment_id 或 days 非正数 → WOH_INVALID_ARGUMENT;
 *  - 读取/解析超时(>5s)→ WOH_TOOL_UNAVAILABLE。
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { buildWohError } from "../runtime/errors.js";
import {
  registerTool,
  type ToolContext,
  type ToolResult,
} from "./registry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.resolve(__dirname, "../../fixtures/history.json");

const READ_TIMEOUT_MS = 5000;

export interface HistoryRecord {
  equipment_id: string;
  occurred_at: string;
  kind: "fault" | "maintenance";
  summary: string;
  workorder_id?: string;
}

export interface ListHistoryArgs {
  equipment_id: string;
  /** 默认 30 天;不允许非正数。 */
  days?: number;
}

/** 解析 fixture 并按 equipment_id 过滤;按 occurred_at 倒序返回近 N 天记录。 */
async function loadHistoryForEquipment(
  equipment_id: string,
  days: number,
): Promise<HistoryRecord[]> {
  const raw = await fs.readFile(FIXTURE_PATH, "utf-8");
  const parsed: unknown = raw.trim() ? JSON.parse(raw) : [];
  const list: HistoryRecord[] = Array.isArray(parsed)
    ? (parsed as HistoryRecord[])
    : Array.isArray((parsed as { records?: unknown[] })?.records)
      ? ((parsed as { records: HistoryRecord[] }).records)
      : [];
  const now = Date.now();
  const windowMs = days * 24 * 60 * 60 * 1000;
  const filtered: HistoryRecord[] = [];
  for (const r of list) {
    if (
      !r ||
      typeof r !== "object" ||
      typeof r.equipment_id !== "string" ||
      r.equipment_id !== equipment_id ||
      typeof r.occurred_at !== "string"
    ) {
      continue;
    }
    const t = Date.parse(r.occurred_at);
    if (Number.isNaN(t)) continue;
    if (now - t > windowMs) continue;
    filtered.push(r);
  }
  // 时间倒序:最新在前。
  filtered.sort((a, b) => (a.occurred_at < b.occurred_at ? 1 : -1));
  return filtered;
}

function sha256(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  op: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        buildWohError(
          "WOH_TOOL_UNAVAILABLE",
          op,
          `list_history timed out after ${ms}ms`,
        ),
      );
    }, ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function listHistory(
  args: ListHistoryArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (!args || typeof args !== "object") {
    throw buildWohError(
      "WOH_INVALID_ARGUMENT",
      "list_history: args must be an object",
    );
  }
  const id = args.equipment_id;
  if (typeof id !== "string" || id.trim() === "") {
    throw buildWohError(
      "WOH_INVALID_ARGUMENT",
      "list_history: missing required field 'equipment_id'",
    );
  }
  const days = args.days ?? 30;
  if (typeof days !== "number" || !Number.isFinite(days) || days <= 0) {
    throw buildWohError(
      "WOH_INVALID_ARGUMENT",
      `list_history: 'days' must be a positive number (got ${days})`,
    );
  }
  const records = await withTimeout(
    loadHistoryForEquipment(id, days),
    READ_TIMEOUT_MS,
    "list_history",
  );
  const summary = `${records.length} 条历史记录(近 ${days} 天,时间倒序)`;
  const hash = sha256(
    JSON.stringify({ id, days, records, trace: ctx.trace_id ?? "" }),
  );
  return { summary, hash, data: records };
}

registerTool(
  "list_history",
  {
    required: ["equipment_id"],
    fields: { equipment_id: "string", days: "number" },
  },
  listHistory as unknown as (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>,
);

export const __fixturePath = FIXTURE_PATH;
export const __readTimeoutMs = READ_TIMEOUT_MS;