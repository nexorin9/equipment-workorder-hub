import { createHash } from "node:crypto";
import type { WohDatabase } from "../adapters/db.js";
import { getDb } from "../adapters/db.js";
import { getSpace, type SpaceState } from "../runtime/space.js";

export interface AuditStep {
  tool: string;
  args_summary?: unknown;
  result_summary?: string;
  sha256?: string;
  status?: "completed" | "failed";
  actor?: string;
  at?: string;
  error_code?: string;
}

export interface HumanAction {
  action: string;
  actor: string;
  reason?: string;
  at?: string;
}

export interface AuditPackage {
  workorder_id: string;
  space_id: string;
  equipment_id: string;
  input_sha256: string;
  steps: Array<AuditStep & { seq: number; sha256: string; at: string }>;
  state_sequence: SpaceState[];
  human_actions: Array<HumanAction & { sha256: string; at: string }>;
  parts_usage: Array<{
    part_code: string;
    qty: number;
    operator: string;
    created_at: string;
  }>;
  outcome: {
    status: SpaceState;
    blocked_reason?: string;
    evidence?: Record<string, unknown>;
  };
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function rowForSpace(db: WohDatabase, spaceId: string): {
  workorder_id: string;
  equipment_id: string;
} {
  const row = db.prepare(
    "SELECT workorder_id, equipment_id FROM spaces WHERE space_id = ?",
  ).get(spaceId) as { workorder_id: string; equipment_id: string } | undefined;
  if (!row) throw new Error(`WOH_TASK_SPACE_NOT_FOUND: ${spaceId}`);
  return row;
}

/** Append one tool step with argument/result summaries and a tamper-evident hash. */
export function appendStep(
  spaceId: string,
  step: AuditStep,
  db: WohDatabase = getDb(),
): void {
  const at = step.at ?? new Date().toISOString();
  const argsHash = digest(step.args_summary ?? {});
  const resultHash = step.sha256 ?? digest({
    result: step.result_summary ?? null,
    status: step.status ?? "completed",
    error_code: step.error_code ?? null,
  });
  const seqRow = db.prepare(
    "SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM space_steps WHERE space_id = ?",
  ).get(spaceId) as { seq: number };

  db.prepare(`INSERT INTO space_steps
    (space_id, seq, tool, args_hash, result_summary, result_hash, status, actor, error_code, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      spaceId,
      seqRow.seq,
      step.tool,
      argsHash,
      step.result_summary ?? null,
      resultHash,
      step.status ?? "completed",
      step.actor ?? "agent",
      step.error_code ?? null,
      at,
    );
}

/** Record a signed human decision such as confirmation, takeover, or closure. */
export function appendHumanAction(
  spaceId: string,
  action: HumanAction,
  db: WohDatabase = getDb(),
): void {
  const space = rowForSpace(db, spaceId);
  const at = action.at ?? new Date().toISOString();
  const payloadHash = digest({
    space_id: spaceId,
    action: action.action,
    actor: action.actor,
    reason: action.reason ?? null,
    at,
  });
  db.prepare(`INSERT INTO audit_trails
    (workorder_id, space_id, action, actor, reason, payload_sha256, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(
      space.workorder_id,
      spaceId,
      action.action,
      action.actor,
      action.reason ?? null,
      payloadHash,
      at,
    );
}

/** Build the portable evidence package consumed by JSON/CSV exporters. */
export function buildAuditPackage(
  spaceId: string,
  db: WohDatabase = getDb(),
): AuditPackage {
  const joined = db.prepare(`SELECT s.workorder_id, s.equipment_id, s.status,
      s.state_sequence, s.blocked_reason, w.input_sha256
    FROM spaces s JOIN workorders w ON w.workorder_id = s.workorder_id
    WHERE s.space_id = ?`).get(spaceId) as {
      workorder_id: string; equipment_id: string; status: SpaceState;
      state_sequence: string; blocked_reason: string | null; input_sha256: string;
    } | undefined;
  if (!joined) throw new Error(`WOH_TASK_SPACE_NOT_FOUND: ${spaceId}`);

  const steps = db.prepare(`SELECT seq, tool, result_summary, result_hash AS sha256,
      status, actor, error_code, created_at AS at
    FROM space_steps WHERE space_id = ? ORDER BY seq`).all(spaceId) as AuditPackage["steps"];
  const humanActions = db.prepare(`SELECT action, actor, reason,
      payload_sha256 AS sha256, created_at AS at
    FROM audit_trails WHERE space_id = ? AND actor NOT LIKE 'system:%'
    ORDER BY id`).all(spaceId) as AuditPackage["human_actions"];
  const parts = db.prepare(`SELECT part_code, qty, operator, created_at
    FROM part_usages WHERE workorder_id = ? ORDER BY id`).all(joined.workorder_id) as AuditPackage["parts_usage"];
  const runtime = getSpace(spaceId);

  return {
    workorder_id: joined.workorder_id,
    space_id: spaceId,
    equipment_id: joined.equipment_id,
    input_sha256: joined.input_sha256,
    steps,
    state_sequence: JSON.parse(joined.state_sequence) as SpaceState[],
    human_actions: humanActions,
    parts_usage: parts,
    outcome: {
      status: runtime?.state ?? joined.status,
      ...(joined.blocked_reason ? { blocked_reason: joined.blocked_reason } : {}),
      ...(runtime?.evidence ? { evidence: runtime.evidence } : {}),
    },
  };
}

export function validateAuditPackage(pkg: AuditPackage): string[] {
  const errors: string[] = [];
  for (const key of ["workorder_id", "space_id", "equipment_id", "input_sha256"] as const) {
    if (typeof pkg[key] !== "string" || pkg[key].length === 0) errors.push(`${key} is required`);
  }
  if (!/^[a-f0-9]{64}$/i.test(pkg.input_sha256)) errors.push("input_sha256 must be 64 hex characters");
  if (!Array.isArray(pkg.steps)) errors.push("steps must be an array");
  if (!Array.isArray(pkg.state_sequence) || pkg.state_sequence.length === 0) errors.push("state_sequence is required");
  if (!Array.isArray(pkg.human_actions)) errors.push("human_actions must be an array");
  if (!Array.isArray(pkg.parts_usage)) errors.push("parts_usage must be an array");
  if (!pkg.outcome?.status) errors.push("outcome.status is required");
  return errors;
}
