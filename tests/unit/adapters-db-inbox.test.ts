import assert from "node:assert/strict";
import { readFile, rm, writeFile, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { closeDb, getDb, migrate, type WohDatabase } from "../../src/adapters/db.js";
import {
  ingestWorkorderEvent,
  parseWorkorderEvent,
  watchInboxDir,
  type WorkorderEvent,
} from "../../src/adapters/inbox.js";

const projectRoot = path.resolve(import.meta.dirname, "../..");
const fixtureDir = path.join(projectRoot, "fixtures/workorders");
const fixtureNames = ["example-ct.json", "example-ac.json", "example-vacuum.json"];

async function loadFixture(name: string): Promise<WorkorderEvent> {
  return parseWorkorderEvent(
    JSON.parse(await readFile(path.join(fixtureDir, name), "utf8")) as unknown,
  );
}

async function withTempDb<T>(run: (db: WohDatabase, root: string) => Promise<T> | T): Promise<T> {
  const root = await mkdtemp(path.join(os.tmpdir(), "woh-db-inbox-"));
  const db = getDb(path.join(root, "woh.db"));
  try {
    return await run(db, root);
  } finally {
    closeDb();
    await rm(root, { recursive: true, force: true });
  }
}

test("database migration is idempotent and creates the six domain tables with WAL", async () => {
  await withTempDb((db) => {
    migrate(db);
    migrate(db);

    const rows = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>;
    assert.deepEqual(
      rows.map((row) => row.name),
      [
        "audit_trails",
        "learned_notes",
        "part_usages",
        "space_steps",
        "spaces",
        "workorders",
      ],
    );
    assert.equal(db.pragma("user_version", { simple: true }), 1);
    assert.equal(db.pragma("journal_mode", { simple: true }), "wal");

    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all() as Array<{ name: string }>;
    const names = new Set(indexes.map((row) => row.name));
    assert.ok(names.has("idx_workorders_event_id"));
    assert.ok(names.has("idx_workorders_equipment_id"));
    assert.ok(names.has("idx_spaces_workorder_id"));
  });
});

test("three fixture events create three independent pending spaces", async () => {
  await withTempDb(async (db) => {
    const events = await Promise.all(fixtureNames.map(loadFixture));
    const results = events.map((event) => ingestWorkorderEvent(db, event));

    assert.equal(new Set(results.map((result) => result.space_id)).size, 3);
    assert.ok(results.every((result) => !result.duplicate));
    assert.ok(results.every((result) => /^[a-f0-9]{64}$/.test(result.input_sha256)));
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM workorders").get() as { count: number }).count,
      3,
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM spaces WHERE status = 'pending'").get() as { count: number })
        .count,
      3,
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM audit_trails").get() as { count: number }).count,
      3,
    );
  });
});

test("a repeated event_id returns the original space without extra rows", async () => {
  await withTempDb(async (db) => {
    const event = await loadFixture("example-ct.json");
    const first = ingestWorkorderEvent(db, event);
    const second = ingestWorkorderEvent(db, { ...event, fault_text: "重复投递不覆盖首条内容" });

    assert.equal(first.duplicate, false);
    assert.equal(second.duplicate, true);
    assert.equal(second.space_id, first.space_id);
    assert.equal(second.input_sha256, first.input_sha256);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM workorders").get() as { count: number }).count,
      1,
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM spaces").get() as { count: number }).count,
      1,
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM audit_trails").get() as { count: number }).count,
      1,
    );
  });
});

test("File Drop watcher processes an existing JSON event through the same idempotent path", async () => {
  await withTempDb(async (db, root) => {
    const inboxDir = path.join(root, "inbox");
    await writeFile(path.join(root, "placeholder"), "", "utf8");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(inboxDir, { recursive: true });
    const event = await loadFixture("example-vacuum.json");
    await writeFile(path.join(inboxDir, "event.json"), JSON.stringify(event), "utf8");

    const ingested: string[] = [];
    const errors: Error[] = [];
    const watcher = watchInboxDir(
      inboxDir,
      async (received) => {
        ingested.push(ingestWorkorderEvent(db, received).space_id);
      },
      { onError: (error) => errors.push(error) },
    );
    await watcher.ready;
    watcher.close();

    assert.deepEqual(errors, []);
    assert.equal(ingested.length, 1);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM workorders").get() as { count: number }).count,
      1,
    );
  });
});
