/**
 * 备件工具(tools/parts.ts)
 *
 * 业务语义:
 *  - `check_parts({part_codes})` —— 查询若干备件码的库存与安全库存水位,
 *    返回每条 part_code 的 qty_available / safety_stock / status
 *    (status 取值: 'ok' | 'low' | 'critical')。供工程师在 load_sop 之后、
 *    实际扣减之前做"库存够不够"的预判。
 *  - `consume_part({workorder_id, part_code, qty, operator})` —— 实际扣减
 *    备件:写一行 part_usages,然后根据 (qty_available - 历史消耗) 重新核算
 *    剩余库存;若剩余 < safety_stock,抛 `WOH_PARTS_LOW`,同时在异常对象上
 *    挂 `reorder_draft` 字段供审计 / UI / SSE 推送。
 *
 * 数据源:
 *  - `fixtures/parts.json`(脱敏样例;生产环境由 adapter 替换为院内备件系统接口)。
 *  - 实际扣减写入 `part_usages` 表(参见 `src/adapters/db.ts` 的 schema)。
 *
 * 错误约定:
 *  - 入参缺失 / 类型不符 → `WOH_INVALID_ARGUMENT`;
 *  - 扣减后剩余 < safety_stock → `WOH_PARTS_LOW`(记录已落库,异常对象
 *    `error_code === 'WOH_PARTS_LOW'` 且 `data.reorder_draft` 含补货建议);
 *  - 读取/写入异常 → `WOH_TOOL_UNAVAILABLE`(供 space 进入 blocked)。
 *
 * 反拟真纪律:本工具的所有 part_code 字段都按 `<EXAMPLE_…>` 占位约定
 * 校验;fixture 里禁止混入真实批次/序列号。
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
import { getDb, type WohDatabase } from "../adapters/db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.resolve(__dirname, "../../fixtures/parts.json");

const READ_TIMEOUT_MS = 5000;
const PARTS_LOW_RECOMMENDED_REORDER = 5;

export interface PartsRecord {
  part_code: string;
  name: string;
  class: string;
  unit: string;
  qty_available: number;
  safety_stock: number;
  location?: string;
  supplier?: string;
  last_received_at?: string;
  notes?: string;
}

export interface CheckPartsArgs {
  part_codes: string[];
}

export interface PartsCheckItem {
  part_code: string;
  qty_available: number;
  safety_stock: number;
  status: "ok" | "low" | "critical";
  /** 当 status 非 ok 时,建议补货量(= safety_stock - 剩余 + 经验值)。 */
  reorder_recommended?: number;
}

export interface ConsumePartArgs {
  workorder_id: string;
  part_code: string;
  qty: number;
  operator: string;
}

export interface PartUsageRow {
  id: number;
  workorder_id: string;
  part_code: string;
  qty: number;
  operator: string;
  created_at: string;
}

export interface ReorderDraft {
  part_code: string;
  current_remaining: number;
  safety_stock: number;
  reorder_qty: number;
  reason: string;
  generated_at: string;
}

async function loadPartsFixture(): Promise<PartsRecord[]> {
  const raw = await fs.readFile(FIXTURE_PATH, "utf-8");
  const parsed: unknown = raw.trim() ? JSON.parse(raw) : [];
  if (Array.isArray(parsed)) return parsed as PartsRecord[];
  if (Array.isArray((parsed as { records?: unknown[] })?.records)) {
    return (parsed as { records: PartsRecord[] }).records;
  }
  return [];
}

async function partsIndex(): Promise<Map<string, PartsRecord>> {
  const list = await loadPartsFixture();
  const idx = new Map<string, PartsRecord>();
  for (const r of list) {
    if (r && typeof r === "object" && typeof r.part_code === "string") {
      idx.set(r.part_code, r);
    }
  }
  return idx;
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
          `${op} timed out after ${ms}ms`,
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

function sha256(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

/** 对单一备件码计算状态(在 fixture qty_available 已扣减 part_usages 累计之后)。 */
function classify(remaining: number, safety: number): {
  status: "ok" | "low" | "critical";
  reorder_recommended?: number;
} {
  if (remaining <= 0) {
    return { status: "critical", reorder_recommended: safety + 1 };
  }
  if (remaining < safety) {
    return {
      status: "low",
      reorder_recommended: Math.max(
        safety - remaining + PARTS_LOW_RECOMMENDED_REORDER,
        1,
      ),
    };
  }
  return { status: "ok" };
}

/** 统计某 part_code 在 part_usages 表中的累计扣减量。 */
function sumConsumed(db: WohDatabase, part_code: string): number {
  const row = db
    .prepare(
      "SELECT COALESCE(SUM(qty), 0) AS total FROM part_usages WHERE part_code = ?",
    )
    .get(part_code) as { total: number } | undefined;
  return row?.total ?? 0;
}

/** 计算"剩余库存"(fixture qty_available - 累计扣减),并按结果分类。 */
function projectRemaining(
  fixtureQty: number,
  consumed: number,
  safety: number,
): { remaining: number; status: "ok" | "low" | "critical"; reorder_recommended?: number } {
  const remaining = Math.max(0, fixtureQty - consumed);
  return { remaining, ...classify(remaining, safety) };
}

function buildReorderDraft(
  part_code: string,
  remaining: number,
  safety: number,
): ReorderDraft {
  return {
    part_code,
    current_remaining: remaining,
    safety_stock: safety,
    reorder_qty: Math.max(safety - remaining + PARTS_LOW_RECOMMENDED_REORDER, 1),
    reason: `扣减后剩余 ${remaining} < 安全库存 ${safety},触发 WOH_PARTS_LOW;已生成补货草稿,待备件岗/医工部确认。`,
    generated_at: new Date().toISOString(),
  };
}

/** check_parts 工具 handler。 */
export async function checkParts(
  args: CheckPartsArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (!args || typeof args !== "object") {
    throw buildWohError("WOH_INVALID_ARGUMENT", "check_parts: args must be an object");
  }
  const codes = args.part_codes;
  if (!Array.isArray(codes) || codes.length === 0) {
    throw buildWohError(
      "WOH_INVALID_ARGUMENT",
      "check_parts: 'part_codes' must be a non-empty array",
    );
  }
  const idx = await withTimeout(partsIndex(), READ_TIMEOUT_MS, "check_parts");
  const db = getDb();
  const items: PartsCheckItem[] = [];
  for (const raw of codes) {
    if (typeof raw !== "string" || raw.trim() === "") {
      throw buildWohError(
        "WOH_INVALID_ARGUMENT",
        `check_parts: part_codes entry must be a non-empty string (got ${JSON.stringify(raw)})`,
      );
    }
    const rec = idx.get(raw);
    if (!rec) {
      throw buildWohError(
        "WOH_INVALID_ARGUMENT",
        `check_parts: part_code '${raw}' not found in fixture`,
      );
    }
    const consumed = sumConsumed(db, raw);
    const { remaining, status, reorder_recommended } = projectRemaining(
      rec.qty_available,
      consumed,
      rec.safety_stock,
    );
    const item: PartsCheckItem = {
      part_code: raw,
      qty_available: remaining,
      safety_stock: rec.safety_stock,
      status,
    };
    if (reorder_recommended != null) item.reorder_recommended = reorder_recommended;
    items.push(item);
  }
  const summary =
    `check_parts: ${items.length} 项;` +
    items
      .map(
        (i) =>
          `${i.part_code}=${i.qty_available}/${i.safety_stock}(${i.status})`,
      )
      .join("; ");
  const hash = sha256(
    JSON.stringify({ codes, items, trace: ctx.trace_id ?? "" }),
  );
  return { summary, hash, data: items };
}

/** consume_part 工具 handler:写 part_usages,扣减后低于安全库存则抛 WOH_PARTS_LOW。 */
export async function consumePart(
  args: ConsumePartArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (!args || typeof args !== "object") {
    throw buildWohError("WOH_INVALID_ARGUMENT", "consume_part: args must be an object");
  }
  const workorder_id = args.workorder_id;
  const part_code = args.part_code;
  const qty = args.qty;
  const operator = args.operator;
  if (typeof workorder_id !== "string" || workorder_id.trim() === "") {
    throw buildWohError(
      "WOH_INVALID_ARGUMENT",
      "consume_part: missing required field 'workorder_id'",
    );
  }
  if (typeof part_code !== "string" || part_code.trim() === "") {
    throw buildWohError(
      "WOH_INVALID_ARGUMENT",
      "consume_part: missing required field 'part_code'",
    );
  }
  if (
    typeof qty !== "number" ||
    !Number.isFinite(qty) ||
    !Number.isInteger(qty) ||
    qty <= 0
  ) {
    throw buildWohError(
      "WOH_INVALID_ARGUMENT",
      `consume_part: 'qty' must be a positive integer (got ${qty})`,
    );
  }
  if (typeof operator !== "string" || operator.trim() === "") {
    throw buildWohError(
      "WOH_INVALID_ARGUMENT",
      "consume_part: missing required field 'operator'",
    );
  }

  const idx = await withTimeout(partsIndex(), READ_TIMEOUT_MS, "consume_part");
  const rec = idx.get(part_code);
  if (!rec) {
    throw buildWohError(
      "WOH_INVALID_ARGUMENT",
      `consume_part: part_code '${part_code}' not found in fixture`,
    );
  }
  const db = getDb();
  // 1) 写 part_usages —— better-sqlite3 是同步事务,本条 commit 后再判断水位。
  const created_at = new Date().toISOString();
  const info = db
    .prepare(
      `INSERT INTO part_usages (workorder_id, part_code, qty, operator, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(workorder_id, part_code, qty, operator, created_at);
  const usageId = Number(info.lastInsertRowid);

  // 2) 重新核算剩余库存(含本笔扣减)。
  const consumedAfter = sumConsumed(db, part_code);
  const { remaining, status } = projectRemaining(
    rec.qty_available,
    consumedAfter,
    rec.safety_stock,
  );

  // 3) 剩余 < 安全库存 → 抛 WOH_PARTS_LOW;异常对象上挂 reorder_draft + usage 摘要,
  //    供 audit / SSE / UI 读取。注意 part_usages 行已经在 1) commit,异常抛
  //    不会回滚它(工单物理消耗已发生,只是触发补货预警)。
  if (status !== "ok") {
    const draft = buildReorderDraft(part_code, remaining, rec.safety_stock);
    const err = buildWohError(
      "WOH_PARTS_LOW",
      "consume_part",
      `扣减后剩余 ${remaining} < 安全库存 ${rec.safety_stock};已生成补货草稿。`,
    );
    (err as Error & { data?: unknown }).data = {
      usage_id: usageId,
      part_code,
      consumed_qty: qty,
      current_remaining: remaining,
      safety_stock: rec.safety_stock,
      reorder_draft: draft,
    };
    throw err;
  }

  const summary =
    `consume_part: ${part_code} ×${qty} 已扣减;` +
    `剩余 ${remaining}/${rec.safety_stock}(${status})`;
  const hash = sha256(
    JSON.stringify({
      workorder_id,
      part_code,
      qty,
      operator,
      remaining,
      trace: ctx.trace_id ?? "",
    }),
  );
  return {
    summary,
    hash,
    data: {
      usage_id: usageId,
      part_code,
      consumed_qty: qty,
      current_remaining: remaining,
      safety_stock: rec.safety_stock,
      status,
    },
  };
}

// 自注册(在 import 时生效)。
registerTool(
  "check_parts",
  {
    required: ["part_codes"],
    fields: { part_codes: "array" },
  },
  checkParts as unknown as (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>,
);

registerTool(
  "consume_part",
  {
    required: ["workorder_id", "part_code", "qty", "operator"],
    fields: {
      workorder_id: "string",
      part_code: "string",
      qty: "number",
      operator: "string",
    },
  },
  consumePart as unknown as (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>,
);

export const __fixturePath = FIXTURE_PATH;
export const __readTimeoutMs = READ_TIMEOUT_MS;
// 仅供测试或外部脚本读取的内部 helper。
export const __internal = {
  classify,
  projectRemaining,
  sumConsumed,
  buildReorderDraft,
};