import type { WohDatabase } from "../adapters/db.js";
import { getDb } from "../adapters/db.js";
import {
  ingestWorkorderEvent,
  watchInboxDir,
  type WorkorderEvent,
} from "../adapters/inbox.js";
import { exportAuditCSV, exportAuditJSON } from "../audit/export.js";
import { createSpace, getSpace, type Space } from "../runtime/space.js";
import { installWorkorderHubSdk } from "./entry.js";

interface SpaceRow {
  space_id: string;
  workorder_id: string;
  equipment_id: string;
  engineer_id: string | null;
  status: Space["state"];
  blocked_reason: string | null;
  state_sequence: string;
  created_at: string;
  updated_at: string;
}

export interface CliContext {
  db?: WohDatabase;
}

function database(context: CliContext): WohDatabase {
  return context.db ?? getDb();
}

function parseSequence(raw: string): string[] {
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value) ? value.map(String) : [];
  } catch {
    return [];
  }
}

function findSpace(db: WohDatabase, spaceId: string): SpaceRow {
  const row = db.prepare("SELECT * FROM spaces WHERE space_id = ?").get(spaceId) as
    | SpaceRow
    | undefined;
  if (!row) throw new Error(`WOH_TASK_SPACE_NOT_FOUND: ${spaceId}`);
  return row;
}

function hydrateRuntimeSpace(row: SpaceRow): Space {
  const space = getSpace(row.space_id) ?? createSpace(row.workorder_id, row.space_id);
  space.engineer_id = row.engineer_id ?? undefined;
  space.state = row.status;
  space.blocked_reason = row.blocked_reason ?? undefined;
  space.created_at = row.created_at;
  space.updated_at = row.updated_at;
  return space;
}

function persistRuntimeSpace(db: WohDatabase, space: Space): void {
  const row = findSpace(db, space.space_id);
  const sequence = parseSequence(row.state_sequence);
  if (sequence.at(-1) !== space.state) sequence.push(space.state);
  db.prepare(`
    UPDATE spaces
       SET engineer_id = ?, status = ?, blocked_reason = ?, state_sequence = ?, updated_at = ?
     WHERE space_id = ?
  `).run(
    space.engineer_id ?? null,
    space.state,
    space.blocked_reason ?? null,
    JSON.stringify(sequence),
    space.updated_at,
    space.space_id,
  );
}

function sdkTaskSpaces(): Record<string, (...args: unknown[]) => unknown> {
  const target: Record<string, unknown> = {};
  installWorkorderHubSdk(target);
  const runtime = target.woh as { taskSpaces: Record<string, (...args: unknown[]) => unknown> };
  return runtime.taskSpaces;
}

export function cliList(context: CliContext = {}): Record<string, unknown> {
  const db = database(context);
  const workorders = db.prepare(`
    SELECT w.workorder_id, w.event_id, w.equipment_id, w.fault_text, w.priority,
           w.reporter_dept, w.received_at, s.space_id, s.status, s.engineer_id
      FROM workorders w JOIN spaces s ON s.workorder_id = w.workorder_id
     ORDER BY w.received_at DESC
  `).all();
  return { workorders, total: workorders.length };
}

export function cliShow(spaceId: string, context: CliContext = {}): Record<string, unknown> {
  const db = database(context);
  const space = findSpace(db, spaceId);
  const workorder = db.prepare("SELECT * FROM workorders WHERE workorder_id = ?").get(space.workorder_id);
  const steps = db.prepare("SELECT * FROM space_steps WHERE space_id = ? ORDER BY seq").all(spaceId);
  return { space: { ...space, state_sequence: parseSequence(space.state_sequence) }, workorder, steps };
}

export async function cliClaimSpace(
  spaceId: string,
  engineerId: string,
  context: CliContext = {},
): Promise<Record<string, unknown>> {
  const db = database(context);
  const row = findSpace(db, spaceId);
  hydrateRuntimeSpace(row);
  const taskSpaces = sdkTaskSpaces();
  const claimed = (await taskSpaces.claim(spaceId, engineerId)) as Space;
  persistRuntimeSpace(db, claimed);
  return { space: claimed };
}

export function cliReplay(spaceId: string, context: CliContext = {}): Record<string, unknown> {
  const db = database(context);
  const row = findSpace(db, spaceId);
  const steps = db.prepare(`
    SELECT seq, tool, status, actor, error_code, created_at
      FROM space_steps WHERE space_id = ? ORDER BY seq
  `).all(spaceId);
  return {
    space_id: spaceId,
    state_sequence: parseSequence(row.state_sequence),
    steps,
  };
}

export function cliExportAudit(
  spaceId: string,
  format: "json" | "csv",
  context: CliContext = {},
): string {
  const db = database(context);
  return format === "csv" ? exportAuditCSV(spaceId, db) : exportAuditJSON(spaceId, db);
}

export async function cliInvokeTool(
  spaceId: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const taskSpaces = sdkTaskSpaces();
  return taskSpaces.runStep(spaceId, { tool, args });
}

export async function cliWatchInbox(
  dir: string,
  context: CliContext = {},
  onIngest?: (result: Record<string, unknown>) => void,
): Promise<() => void> {
  const db = database(context);
  const watcher = watchInboxDir(dir, (event: WorkorderEvent) => {
    const result = ingestWorkorderEvent(db, event);
    onIngest?.(result as unknown as Record<string, unknown>);
  });
  await watcher.ready;
  return () => watcher.close();
}
