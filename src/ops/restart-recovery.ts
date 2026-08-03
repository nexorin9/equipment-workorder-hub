import { createHash } from "node:crypto";
import { appendStep } from "../audit/trail.js";
import { getDb, type WohDatabase } from "../adapters/db.js";
import type { SpaceState } from "../runtime/space.js";

const STATES: readonly SpaceState[] = [
  "pending", "in_progress", "blocked", "awaiting_human",
  "handed_off", "completed", "archived",
];
const TRANSITIONS: Record<SpaceState, readonly SpaceState[]> = {
  pending: ["in_progress", "blocked", "archived"],
  in_progress: ["blocked", "awaiting_human", "handed_off", "completed", "archived"],
  blocked: ["in_progress", "handed_off", "archived"],
  awaiting_human: ["handed_off", "blocked", "archived"],
  handed_off: ["in_progress", "completed", "blocked", "archived"],
  completed: ["archived"],
  archived: [],
};

function isState(value: unknown): value is SpaceState {
  return typeof value === "string" && (STATES as readonly string[]).includes(value);
}

function validSequence(sequence: unknown, status: unknown): sequence is SpaceState[] {
  if (!Array.isArray(sequence) || sequence.length === 0 || !isState(status)) return false;
  if (!sequence.every(isState) || sequence.at(-1) !== status) return false;
  for (let i = 1; i < sequence.length; i += 1) {
    const from = sequence[i - 1];
    const to = sequence[i];
    if (from === to) continue;
    if (!TRANSITIONS[from].includes(to)) return false;
  }
  return true;
}

/**
 * Validate persisted spaces after a restart. Corrupt or partially-written state
 * is made visible as blocked rather than being silently resumed as completed.
 */
export function recoverSpaces(db: WohDatabase = getDb()): { checked: number; blocked: string[] } {
  const rows = db.prepare(
    "SELECT space_id, status, state_sequence FROM spaces WHERE status != 'archived' ORDER BY created_at",
  ).all() as Array<{ space_id: string; status: SpaceState; state_sequence: string }>;
  const blocked: string[] = [];
  for (const row of rows) {
    let sequence: unknown;
    try {
      sequence = JSON.parse(row.state_sequence);
    } catch {
      sequence = undefined;
    }
    if (validSequence(sequence, row.status)) continue;

    const reason = "服务重启后状态序列校验失败，等待人工复核";
    blocked.push(row.space_id);
    const fallback: SpaceState[] = isState(row.status) && row.status !== "completed"
      ? [row.status, "blocked"]
      : ["pending", "blocked"];
    db.prepare(
      "UPDATE spaces SET status = 'blocked', blocked_reason = ?, state_sequence = ?, updated_at = ? WHERE space_id = ?",
    ).run(reason, JSON.stringify(fallback), new Date().toISOString(), row.space_id);
    try {
      appendStep(row.space_id, {
        tool: "recovery_check_failed",
        result_summary: reason,
        status: "failed",
        actor: "system:restart-recovery",
        error_code: "WOH_SPACE_BLOCKED",
      }, db);
    } catch {
      // A malformed legacy row may not have a usable step sequence; the state
      // update above remains the source of truth and is still observable.
    }
    const workorder = db.prepare(
      "SELECT workorder_id FROM spaces WHERE space_id = ?",
    ).get(row.space_id) as { workorder_id: string } | undefined;
    if (workorder) {
      const payload_sha256 = createHash("sha256").update(`${row.space_id}:${reason}`).digest("hex");
      db.prepare(`INSERT INTO audit_trails
        (workorder_id, space_id, action, actor, reason, payload_sha256, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(workorder.workorder_id, row.space_id, "recovery_check_failed", "system:restart-recovery", reason, payload_sha256, new Date().toISOString());
    }
  }
  return { checked: rows.length, blocked };
}

export { validSequence as __validStateSequence };
