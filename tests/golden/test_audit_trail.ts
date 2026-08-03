import test from "node:test";
import assert from "node:assert/strict";

import { closeDb, getDb } from "../../src/adapters/db.js";
import { ingestWorkorderEvent } from "../../src/adapters/inbox.js";
import {
  appendHumanAction,
  appendStep,
  buildAuditPackage,
  validateAuditPackage,
} from "../../src/audit/trail.js";
import {
  __resetSpaces,
  claim,
  complete,
  createSpace,
  handOff,
  resume,
} from "../../src/runtime/space.js";

test("golden audit package retains tool, state, and human evidence", async () => {
  closeDb();
  const db = getDb(":memory:");
  const event = {
    event_id: "<EXAMPLE_EVENT_AUDIT>",
    workorder_id: "<EXAMPLE_WORKORDER_AUDIT>",
    equipment_id: "<EXAMPLE_EQUIPMENT_CT>",
    fault_text: "脱敏样例：影像出现伪影，待设备工程师复核",
    priority: "urgent" as const,
    reporter_dept: "<EXAMPLE_DEPARTMENT>",
    created_at: "2026-01-01T00:00:00.000Z",
    source: "patrol" as const,
  };
  const ingested = ingestWorkorderEvent(db, event);

  __resetSpaces();
  createSpace(event.workorder_id, ingested.space_id);
  await claim(ingested.space_id, "<EXAMPLE_ENGINEER>");
  for (const [tool, summary] of [
    ["read_equipment", "设备台账已读取"],
    ["list_history", "历史工单已汇总"],
    ["check_parts", "备件库存已核对"],
  ] as const) {
    appendStep(ingested.space_id, {
      tool,
      args_summary: { equipment_id: event.equipment_id },
      result_summary: summary,
    }, db);
  }

  appendHumanAction(ingested.space_id, {
    action: "handOff",
    actor: "<EXAMPLE_FOREMAN>",
    reason: "A 类工单现场确认",
  }, db);
  await handOff(ingested.space_id, "A 类工单现场确认", "<EXAMPLE_FOREMAN>");
  await resume(ingested.space_id, "<EXAMPLE_ENGINEER>");
  await complete(ingested.space_id, { confirmation: "人工已复核" });

  db.prepare("UPDATE spaces SET status = ?, state_sequence = ? WHERE space_id = ?")
    .run("completed", JSON.stringify([
      "pending", "in_progress", "awaiting_human", "handed_off", "in_progress", "completed",
    ]), ingested.space_id);

  const pkg = buildAuditPackage(ingested.space_id, db);
  assert.equal(pkg.input_sha256.length, 64);
  assert.ok(pkg.steps.length >= 3);
  assert.deepEqual(pkg.steps.map((step) => step.tool), [
    "read_equipment", "list_history", "check_parts",
  ]);
  assert.deepEqual(pkg.state_sequence, [
    "pending", "in_progress", "awaiting_human", "handed_off", "in_progress", "completed",
  ]);
  assert.ok(pkg.human_actions.some((action) =>
    action.action === "handOff" && action.reason === "A 类工单现场确认"));
  assert.equal(pkg.outcome.status, "completed");
  assert.deepEqual(pkg.outcome.evidence, { confirmation: "人工已复核" });
  assert.deepEqual(validateAuditPackage(pkg), []);

  __resetSpaces();
  closeDb();
});

test("validateAuditPackage reports missing evidence fields", () => {
  const errors = validateAuditPackage({
    workorder_id: "",
    space_id: "",
    equipment_id: "",
    input_sha256: "bad",
    steps: [],
    state_sequence: [],
    human_actions: [],
    parts_usage: [],
    outcome: { status: "blocked" },
  });
  assert.ok(errors.includes("workorder_id is required"));
  assert.ok(errors.includes("input_sha256 must be 64 hex characters"));
  assert.ok(errors.includes("state_sequence is required"));
});
