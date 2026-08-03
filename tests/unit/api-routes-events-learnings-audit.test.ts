import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { buildServer } from "../../src/api/server.js";
import { closeDb, getDb } from "../../src/adapters/db.js";

process.env.WOH_DB_PATH = ":memory:";
process.env.WOH_AUTH_DISABLED = "1";

afterEach(() => closeDb());

function seedSpace(): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare("INSERT INTO workorders VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    "<EXAMPLE_WORKORDER>", "<EXAMPLE_EVENT>", "<EXAMPLE_CT>", "图像有伪影", "urgent", "医工部", "patrol", now, "a".repeat(64), now,
  );
  db.prepare("INSERT INTO spaces (space_id, workorder_id, equipment_id, status, state_sequence, created_at, updated_at) VALUES (?, ?, ?, 'pending', '[\"pending\"]', ?, ?)").run(
    "<EXAMPLE_SPACE>", "<EXAMPLE_WORKORDER>", "<EXAMPLE_CT>", now, now,
  );
}

test("SSE、经验采纳与审计 JSON/CSV 路由形成闭环", async () => {
  seedSpace();
  const app = await buildServer({ authEnabled: false, inboxDir: "./fixtures/workorders", learningsDir: "./fixtures/learnings" });

  const events = await app.inject({ method: "GET", url: "/events" });
  assert.equal(events.statusCode, 200);
  assert.match(events.headers["content-type"] ?? "", /text\/event-stream/);
  assert.match(events.body, /<EXAMPLE_SPACE>/);

  const uploaded = await app.inject({ method: "POST", url: "/learnings", payload: {
    equipment_id: "<EXAMPLE_CT>", equipment_class: "ct", title: "伪影检查顺序", content: "仅供授权维保人员复核。", source_sha256: "b".repeat(64),
  } });
  assert.equal(uploaded.statusCode, 201);
  const learningId = uploaded.json().id;
  const approved = await app.inject({ method: "PUT", url: `/learnings/${learningId}/approve`, payload: { approved_by: "<EXAMPLE_SUPERVISOR>" } });
  assert.equal(approved.statusCode, 200);
  assert.equal(approved.json().approved, true);

  const auditJson = await app.inject({ method: "GET", url: "/audit/<EXAMPLE_SPACE>/export?format=json" });
  assert.equal(auditJson.statusCode, 200);
  assert.equal(JSON.parse(auditJson.body).space_id, "<EXAMPLE_SPACE>");
  const auditCsv = await app.inject({ method: "GET", url: "/audit/<EXAMPLE_SPACE>/export?format=csv" });
  assert.equal(auditCsv.statusCode, 200);
  assert.match(auditCsv.headers["content-type"] ?? "", /text\/csv/);
  assert.match(auditCsv.body, /workorder_id/);

  await app.close();
});
