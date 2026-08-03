/**
 * src/audit/export.ts
 *
 * Task 20 · 后勤工单中枢审计包导出
 *
 * 把一个 space 的完整闭环证据导出为可机读 / 可归档的字符串:
 *  - exportAuditJSON(space_id, db):
 *      串联 workorders / spaces / space_steps / learned_notes /
 *      part_usages / audit_trails 六张表,与 src/audit/trail.ts 的
 *      AuditPackage 字段保持一致(同一 workorder 下 notes 由 equipment_id
 *      软关联,part_usages / audit_trails 直接按 workorder_id / space_id 关联)。
 *  - exportAuditCSV(space_id, db):
 *      输出三段 CSV:workorders / space_steps / audit_trails(关键证据表),
 *      用空行 + `## <table>` 头分隔,便于人工查阅与 Excel 直接打开。
 *
 * 边界:
 *  - 不写文件、不发 HTTP;只返回字符串。落盘 / 上传由调用方(CLI / REST)负责。
 *  - JSON 部分单独 dump 六张表原始行,**不**复用 buildAuditPackage 的 state_sequence
 *    推导逻辑,避免一处统计口径变化影响归档;CSV 三表选择对临床/医工/审计最常用字段。
 *  - 对 SQLite NULL/字符串/JSON 列做安全 escape:JSON 中保留 null,CSV 中 NULL→""。
 */

import type { WohDatabase } from "../adapters/db.js";

export interface ExportJsonRow {
  table: string;
  row: Record<string, unknown>;
}

export interface ExportJsonEnvelope {
  generated_at: string;
  space_id: string;
  workorder_id: string;
  /** system 类的 audit_trails 行(由 inbox / runtime 自动写入),顶层独立可见。 */
  system_event: ExportJsonRow | null;
  tables: {
    workorders: ExportJsonRow[];
    spaces: ExportJsonRow[];
    space_steps: ExportJsonRow[];
    learned_notes: ExportJsonRow[];
    part_usages: ExportJsonRow[];
    audit_trails: ExportJsonRow[];
  };
}

const TABLES = [
  "workorders",
  "spaces",
  "space_steps",
  "learned_notes",
  "part_usages",
  "audit_trails",
] as const;

/** Look up the workorder_id bound to a given space, used as the join key. */
function lookupWorkorderId(db: WohDatabase, spaceId: string): string {
  const row = db
    .prepare("SELECT workorder_id FROM spaces WHERE space_id = ?")
    .get(spaceId) as { workorder_id: string } | undefined;
  if (!row) throw new Error(`WOH_TASK_SPACE_NOT_FOUND: ${spaceId}`);
  return row.workorder_id;
}

/** Dump every column of every row for the named table as plain JS objects. */
function dumpTable(
  db: WohDatabase,
  table: string,
  where: string,
  bind: unknown[],
): ExportJsonRow[] {
  const stmt = db.prepare(`SELECT * FROM ${table} WHERE ${where}`);
  return (stmt.all(...bind) as Array<Record<string, unknown>>).map((row) => ({
    table,
    row,
  }));
}

/**
 * `system:*` 行(inbox 收单 / runtime 状态机标记)在 buildAuditPackage 中被排除
 * 出 `human_actions`;export 的 `audit_trails` section 与之口径一致,把自动行
 * 提到信封顶层 `system_event` 以便审计追溯。
 */

/**
 * Export the complete six-table join for a single space as a pretty-printed
 * JSON envelope. Designed for archive / re-import by `parseAuditPackage`.
 *
 * 字段一致性:
 *  - `tables.audit_trails` 仅含**人工动作**(`actor NOT LIKE 'system:%'`),
 *    与 `src/audit/trail.ts → buildAuditPackage.human_actions` 同口径。
 *  - 自动 `system:*` 行(inbox 收单 / runtime 状态机标记等)落在顶层
 *    `system_event`,便于审计追溯且不污染人工接管链条。
 */
export function exportAuditJSON(
  spaceId: string,
  db: WohDatabase,
  options: { pretty?: boolean } = {},
): string {
  const workorderId = lookupWorkorderId(db, spaceId);

  const envelope: ExportJsonEnvelope = {
    generated_at: new Date().toISOString(),
    space_id: spaceId,
    workorder_id: workorderId,
    system_event: (() => {
      const sysRows = dumpTable(
        db,
        "audit_trails",
        "space_id = ? AND actor LIKE 'system:%'",
        [spaceId],
      );
      return sysRows[0] ?? null;
    })(),
    tables: {
      workorders: dumpTable(db, "workorders", "workorder_id = ?", [workorderId]),
      spaces: dumpTable(db, "spaces", "space_id = ?", [spaceId]),
      space_steps: dumpTable(db, "space_steps", "space_id = ?", [spaceId]),
      // learned_notes 按 equipment_id 软关联;无 equipment_id 时回退取空集。
      learned_notes: dumpTable(
        db,
        "learned_notes",
        "equipment_id = (SELECT equipment_id FROM spaces WHERE space_id = ?)",
        [spaceId],
      ),
      part_usages: dumpTable(db, "part_usages", "workorder_id = ?", [workorderId]),
      audit_trails: dumpTable(
        db,
        "audit_trails",
        "space_id = ? AND actor NOT LIKE 'system:%'",
        [spaceId],
      ),
    },
  };
  return options.pretty === false
    ? JSON.stringify(envelope)
    : JSON.stringify(envelope, null, 2);
}

/** RFC 4180-ish CSV escaping:wrap field in double-quotes if it contains comma/quote/newline;double-up internal quotes. */
function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const s = typeof value === "string" ? value : String(value);
  if (s === "") return "";
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/** Render an array of rows as a CSV string with the given header column list. */
function renderCsv(
  header: string[],
  rows: Array<Record<string, unknown>>,
): string {
  const lines: string[] = [];
  lines.push(header.join(","));
  for (const r of rows) {
    lines.push(header.map((col) => csvCell(r[col])).join(","));
  }
  return lines.join("\r\n");
}

interface CsvSection {
  title: string;
  header: string[];
  rows: Array<Record<string, unknown>>;
}

/** Three canonical CSV sections;column order is fixed for reproducible archives. */
function buildCsvSections(db: WohDatabase, spaceId: string, workorderId: string): CsvSection[] {
  const workorders = db
    .prepare(
      `SELECT workorder_id, event_id, equipment_id, fault_text, priority,
              reporter_dept, source, source_created_at, input_sha256, received_at
         FROM workorders WHERE workorder_id = ?`,
    )
    .all(workorderId) as Array<Record<string, unknown>>;

  const spaceSteps = db
    .prepare(
      `SELECT seq, tool, args_hash, result_summary, result_hash, status,
              actor, error_code, created_at
         FROM space_steps WHERE space_id = ? ORDER BY seq`,
    )
    .all(spaceId) as Array<Record<string, unknown>>;

  const auditTrails = db
    .prepare(
      `SELECT action, actor, reason, payload_sha256, created_at
         FROM audit_trails WHERE space_id = ? AND actor NOT LIKE 'system:%' ORDER BY id`,
    )
    .all(spaceId) as Array<Record<string, unknown>>;

  return [
    {
      title: "workorders",
      header: [
        "workorder_id", "event_id", "equipment_id", "fault_text", "priority",
        "reporter_dept", "source", "source_created_at", "input_sha256", "received_at",
      ],
      rows: workorders,
    },
    {
      title: "space_steps",
      header: [
        "seq", "tool", "args_hash", "result_summary", "result_hash",
        "status", "actor", "error_code", "created_at",
      ],
      rows: spaceSteps,
    },
    {
      title: "audit_trails",
      header: ["action", "actor", "reason", "payload_sha256", "created_at"],
      rows: auditTrails,
    },
  ];
}

/**
 * Export a space's evidence as a three-section CSV (workorders / space_steps /
 * audit_trails). Sections are separated by a blank line + `## <table>` header.
 */
export function exportAuditCSV(spaceId: string, db: WohDatabase): string {
  const workorderId = lookupWorkorderId(db, spaceId);
  const sections = buildCsvSections(db, spaceId, workorderId);
  return sections
    .map((sec) => `## ${sec.title}\r\n${renderCsv(sec.header, sec.rows)}`)
    .join("\r\n\r\n");
}