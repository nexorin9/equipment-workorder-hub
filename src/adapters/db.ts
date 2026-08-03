import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import path from "node:path";

export type WohDatabase = Database.Database;

let sharedDb: WohDatabase | undefined;
let sharedDbPath: string | undefined;

function resolveDbPath(dbPath?: string): string {
  const configured = dbPath ?? process.env.WOH_DB_PATH ?? "./data/woh.db";
  return configured === ":memory:" ? configured : path.resolve(configured);
}

/** Return the process-wide database connection, opening and migrating it on first use. */
export function getDb(dbPath?: string): WohDatabase {
  const resolvedPath = resolveDbPath(dbPath);
  if (sharedDb?.open && sharedDbPath === resolvedPath) {
    return sharedDb;
  }
  if (sharedDb?.open && sharedDbPath !== resolvedPath) {
    sharedDb.close();
  }

  if (resolvedPath !== ":memory:") {
    mkdirSync(path.dirname(resolvedPath), { recursive: true });
  }
  sharedDb = new Database(resolvedPath);
  sharedDbPath = resolvedPath;
  enableWAL(sharedDb);
  migrate(sharedDb);
  return sharedDb;
}

/** Enable the durability and concurrency settings used by the single-process service. */
export function enableWAL(db: WohDatabase = getDb()): void {
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  if (db.name !== ":memory:") {
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
  }
}

/** Apply the idempotent v1 schema migration. */
export function migrate(db: WohDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workorders (
      workorder_id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL UNIQUE,
      equipment_id TEXT NOT NULL,
      fault_text TEXT NOT NULL,
      priority TEXT NOT NULL CHECK (priority IN ('urgent', 'high', 'normal', 'low')),
      reporter_dept TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('wechat', 'phone', 'paper', 'patrol', 'his-export')),
      source_created_at TEXT NOT NULL,
      input_sha256 TEXT NOT NULL,
      received_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS spaces (
      space_id TEXT PRIMARY KEY,
      workorder_id TEXT NOT NULL UNIQUE REFERENCES workorders(workorder_id) ON DELETE CASCADE,
      equipment_id TEXT NOT NULL,
      engineer_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (
        status IN ('pending', 'in_progress', 'blocked', 'awaiting_human', 'handed_off', 'completed', 'archived')
      ),
      blocked_reason TEXT,
      state_sequence TEXT NOT NULL DEFAULT '["pending"]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS space_steps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      space_id TEXT NOT NULL REFERENCES spaces(space_id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      tool TEXT NOT NULL,
      args_hash TEXT NOT NULL,
      result_summary TEXT,
      result_hash TEXT,
      status TEXT NOT NULL DEFAULT 'completed',
      actor TEXT NOT NULL DEFAULT 'agent',
      error_code TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(space_id, seq)
    );

    CREATE TABLE IF NOT EXISTS learned_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      equipment_id TEXT,
      equipment_class TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      source_sha256 TEXT NOT NULL,
      approved_by TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS part_usages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workorder_id TEXT NOT NULL REFERENCES workorders(workorder_id) ON DELETE CASCADE,
      part_code TEXT NOT NULL,
      qty INTEGER NOT NULL CHECK (qty > 0),
      operator TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_trails (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workorder_id TEXT NOT NULL REFERENCES workorders(workorder_id) ON DELETE CASCADE,
      space_id TEXT NOT NULL REFERENCES spaces(space_id) ON DELETE CASCADE,
      action TEXT NOT NULL,
      actor TEXT NOT NULL,
      reason TEXT,
      payload_sha256 TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_workorders_event_id ON workorders(event_id);
    CREATE INDEX IF NOT EXISTS idx_workorders_equipment_id ON workorders(equipment_id);
    CREATE INDEX IF NOT EXISTS idx_spaces_workorder_id ON spaces(workorder_id);
    CREATE INDEX IF NOT EXISTS idx_spaces_equipment_id ON spaces(equipment_id);
    CREATE INDEX IF NOT EXISTS idx_space_steps_space_id ON space_steps(space_id);
    CREATE INDEX IF NOT EXISTS idx_learned_notes_equipment_id ON learned_notes(equipment_id);
    CREATE INDEX IF NOT EXISTS idx_part_usages_workorder_id ON part_usages(workorder_id);
    CREATE INDEX IF NOT EXISTS idx_audit_trails_workorder_id ON audit_trails(workorder_id);
    CREATE INDEX IF NOT EXISTS idx_audit_trails_space_id ON audit_trails(space_id);
  `);
  db.pragma("user_version = 1");
}

/** Close and forget the shared connection; intended for graceful shutdown and tests. */
export function closeDb(): void {
  if (sharedDb?.open) {
    sharedDb.close();
  }
  sharedDb = undefined;
  sharedDbPath = undefined;
}
