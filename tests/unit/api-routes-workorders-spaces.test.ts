import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildServer } from "../../src/api/server.js";
import { __resetSpaces } from "../../src/runtime/space.js";

const event = {
  event_id: "<EXAMPLE_EVENT_API_1>",
  workorder_id: "<EXAMPLE_WORKORDER_API_1>",
  equipment_id: "<EXAMPLE_EQUIPMENT_CT_1>",
  fault_text: "图像出现伪影，等待授权工程师复核",
  priority: "urgent",
  reporter_dept: "<EXAMPLE_DEPARTMENT>",
  created_at: "2026-01-01T00:00:00.000Z",
  source: "patrol",
};

async function fixture(t: Parameters<typeof test>[1] extends (t: infer T) => unknown ? T : never) {
  const root = await mkdtemp(join(tmpdir(), "woh-routes-"));
  process.env.WOH_DB_PATH = join(root, "woh.db");
  __resetSpaces();
  const app = await buildServer({ authEnabled: false });
  t.after(async () => {
    await app.close();
    __resetSpaces();
    await rm(root, { recursive: true, force: true });
  });
  return app;
}

test("workorders: create, deduplicate, list and fetch detail", async (t) => {
  const app = await fixture(t);
  const created = await app.inject({ method: "POST", url: "/workorders", payload: event });
  assert.equal(created.statusCode, 201, created.body);
  const first = created.json();
  assert.match(first.space_id, /^space-/);

  const duplicate = await app.inject({ method: "POST", url: "/workorders", payload: event });
  assert.equal(duplicate.statusCode, 200);
  assert.equal(duplicate.json().space_id, first.space_id);
  assert.equal(duplicate.json().duplicate, true);

  const list = await app.inject({ method: "GET", url: "/workorders" });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().total, 1);
  const detail = await app.inject({ method: "GET", url: `/workorders/${event.workorder_id}` });
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.json().workorder.space_id, first.space_id);
});

test("spaces: claim, awaiting-human complete guard, handoff and replay", async (t) => {
  const app = await fixture(t);
  const created = await app.inject({ method: "POST", url: "/workorders", payload: event });
  const id = created.json().space_id as string;

  const claimed = await app.inject({ method: "POST", url: `/spaces/${id}/claim`, payload: { engineer_id: "<EXAMPLE_ENGINEER>" } });
  assert.equal(claimed.statusCode, 200, claimed.body);
  assert.equal(claimed.json().space.state, "in_progress");

  const db = (await import("../../src/adapters/db.js")).getDb();
  db.prepare("UPDATE spaces SET status='awaiting_human', state_sequence=? WHERE space_id=?")
    .run(JSON.stringify(["pending", "in_progress", "awaiting_human"]), id);
  __resetSpaces();

  const guarded = await app.inject({ method: "POST", url: `/spaces/${id}/complete`, payload: { evidence: {} } });
  assert.equal(guarded.statusCode, 422, guarded.body);
  assert.equal(guarded.json().error_code, "WOH_AWAITING_HUMAN");

  const handedOff = await app.inject({ method: "POST", url: `/spaces/${id}/handOff`, payload: { reason: "A 类工单班长接管", by: "<EXAMPLE_LEADER>" } });
  assert.equal(handedOff.statusCode, 200, handedOff.body);
  assert.equal(handedOff.json().space.state, "handed_off");

  const replay = await app.inject({ method: "POST", url: `/spaces/${id}/replay` });
  assert.equal(replay.statusCode, 200);
  assert.deepEqual(replay.json().state_sequence, ["pending", "in_progress", "awaiting_human", "handed_off"]);
});

test("routes return stable 404 and invalid-input errors", async (t) => {
  const app = await fixture(t);
  const missing = await app.inject({ method: "GET", url: "/spaces/not-found" });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().error_code, "WOH_TASK_SPACE_NOT_FOUND");

  const invalid = await app.inject({ method: "POST", url: "/workorders", payload: {} });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.json().error_code, "WOH_INVALID_ARGUMENT");
});
