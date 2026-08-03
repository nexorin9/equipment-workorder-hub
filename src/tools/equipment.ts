/**
 * read_equipment 工具(tools/equipment.ts)
 *
 * 业务语义:根据设备 ID 查询院内设备台账(型号 / 位置 / 安全级别 /
 * 上次保养日期 / 风险提示),作为工单空间第一步的输入。
 *
 * 数据源:fixtures/equipment.json(脱敏样例;生产环境会被 adapter 替换为
 * HIS / 设备管理系统的真实接口)。本工具仅在 config.toml 的
 * [tools].equipment_mock=true 时启用。
 *
 * 错误约定:
 *  - 入参缺 equipment_id → WOH_INVALID_ARGUMENT;
 *  - 找不到设备 → WOH_INVALID_ARGUMENT(查无此 ID);
 *  - 读取/解析超时(>5s)→ WOH_TOOL_UNAVAILABLE。
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { buildWohError } from "../runtime/errors.js";
import { registerTool, type ToolContext, type ToolResult } from "./registry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.resolve(__dirname, "../../fixtures/equipment.json");

const READ_TIMEOUT_MS = 5000;

/** 单台设备的台账记录形状(与 fixtures/equipment.json 对齐)。 */
export interface EquipmentRecord {
  equipment_id: string;
  class: string;
  location: string;
  install_date: string;
  last_maintenance_date: string;
  safety_class: "A" | "B" | "C";
  notes?: string;
}

/** read_equipment 工具的入参类型。 */
export interface ReadEquipmentArgs {
  equipment_id: string;
}

/**
 * 读取 equipment fixtures 并按 equipment_id 索引。
 * fixture 形态约定:顶层为数组(或 {records:[]} 形态),逐条为 EquipmentRecord。
 * 文件不存在或为空数组时返回空 Map,read_equipment 找不到 ID 即抛 WOH_INVALID_ARGUMENT。
 */
async function loadEquipmentIndex(): Promise<Map<string, EquipmentRecord>> {
  const raw = await fs.readFile(FIXTURE_PATH, "utf-8");
  const parsed: unknown = raw.trim() ? JSON.parse(raw) : [];
  const list: EquipmentRecord[] = Array.isArray(parsed)
    ? (parsed as EquipmentRecord[])
    : Array.isArray((parsed as { records?: unknown[] })?.records)
      ? ((parsed as { records: EquipmentRecord[] }).records)
      : [];
  const idx = new Map<string, EquipmentRecord>();
  for (const r of list) {
    if (r && typeof r === "object" && typeof r.equipment_id === "string") {
      idx.set(r.equipment_id, r);
    }
  }
  return idx;
}

/** 计算结果 hash(用于 audit/trail 对账)。 */
function sha256(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

/** 带超时的工具 handler 包装;超时统一抛 WOH_TOOL_UNAVAILABLE。 */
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
          `read_equipment timed out after ${ms}ms`,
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

/**
 * read_equipment 工具 handler。
 * 返回 {summary, hash, data:{equipment_id, ...}}。
 */
export async function readEquipment(
  args: ReadEquipmentArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (!args || typeof args !== "object") {
    throw buildWohError(
      "WOH_INVALID_ARGUMENT",
      "read_equipment: args must be an object",
    );
  }
  const id = args.equipment_id;
  if (typeof id !== "string" || id.trim() === "") {
    throw buildWohError(
      "WOH_INVALID_ARGUMENT",
      "read_equipment: missing required field 'equipment_id'",
    );
  }
  const idx = await withTimeout(
    loadEquipmentIndex(),
    READ_TIMEOUT_MS,
    "read_equipment",
  );
  const record = idx.get(id);
  if (!record) {
    throw buildWohError(
      "WOH_INVALID_ARGUMENT",
      `read_equipment: equipment_id '${id}' not found in fixture`,
    );
  }
  const summary =
    `${record.class} @ ${record.location}; ` +
    `上次保养 ${record.last_maintenance_date}; 安全级别 ${record.safety_class}`;
  const hash = sha256(JSON.stringify({ id, record, trace: ctx.trace_id ?? "" }));
  return { summary, hash, data: record };
}

// 在本模块被 import 时自动注册;Task 16/17 之后还会有其它工具在此自注册。
registerTool(
  "read_equipment",
  {
    required: ["equipment_id"],
    fields: { equipment_id: "string" },
  },
  // handler 签名是 (args, ctx);registry 的 invokeTool 会按需调用。
  readEquipment as unknown as (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>,
);

export const __fixturePath = FIXTURE_PATH;
export const __readTimeoutMs = READ_TIMEOUT_MS;