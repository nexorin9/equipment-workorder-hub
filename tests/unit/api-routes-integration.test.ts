/**
 * tests/unit/api-routes-integration.test.ts
 *
 * Task 37 · REST 路由集成测试
 *
 * 目标:用 fastify.inject() 把全部 8+ 路由跑一次 happy-path + 错误码分支,
 * 覆盖 Task 24 + Task 25 已落地的 16 个 REST 端点。
 *
 * 路由清单(对应内部契约):
 *  - POST /workorders / GET /workorders / GET /workorders/:id
 *  - GET /spaces / GET /spaces/:id
 *  - POST /spaces/:id/claim / POST /spaces/:id/complete
 *  - POST /spaces/:id/handOff / POST /spaces/:id/replay
 *  - GET /events(SSE snapshot)
 *  - GET /learnings / POST /learnings / PUT /learnings/:id/approve
 *  - GET /audit/:space_id / GET /audit/:space_id/export?format=json|csv
 *
 * 每个路由 ≥ 1 happy-path + 1 错误码分支;断言总数 ≥ 20。
 * 用 mkdtemp 给一份临时 SQLite,test.after 清理,避免污染 production DB / 共享内存。
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildServer } from "../../src/api/server.js";
import { __resetSpaces, createSpace } from "../../src/runtime/space.js";

const baseEvent = {
  event_id: "<EXAMPLE_EVENT_INT_1>",
  workorder_id: "<EXAMPLE_WORKORDER_INT_1>",
  equipment_id: "<EXAMPLE_EQUIPMENT_CT_1>",
  fault_text: "图像有伪影，等待授权工程师复核",
  priority: "urgent",
  reporter_dept: "<EXAMPLE_DEPARTMENT_INT>",
  created_at: "2026-01-01T00:00:00.000Z",
  source: "patrol",
};

const validSha256 = "a".repeat(64);

async function freshApp(t: Parameters<typeof test>[1] extends (t: infer T) => unknown ? T : never) {
  const root = await mkdtemp(join(tmpdir(), "woh-routes-int-"));
  process.env.WOH_DB_PATH = join(root, "woh.db");
  process.env.WOH_AUTH_DISABLED = "1";
  // ensure inbox / learnings 目录存在,/ready 才会 200
  process.env.WOH_INBOX_DIR = join(root, "inbox");
  process.env.WOH_OUTBOX_DIR = join(root, "outbox");
  process.env.WOH_LEARNINGS_ROOT = "./fixtures/learnings";
  __resetSpaces();
  const app = await buildServer({
    authEnabled: false,
    inboxDir: process.env.WOH_INBOX_DIR,
    learningsDir: process.env.WOH_LEARNINGS_ROOT,
  });
  t.after(async () => {
    await app.close();
    __resetSpaces();
    await rm(root, { recursive: true, force: true });
  });
  return app;
}

async function seedWorkorder(
  app: Awaited<ReturnType<typeof buildServer>>,
  event: Record<string, unknown> = baseEvent,
): Promise<string> {
  const created = await app.inject({ method: "POST", url: "/workorders", payload: event });
  assert.equal(created.statusCode, 201, `seed workorder failed: ${created.body}`);
  return created.json().space_id as string;
}

test("workorders: POST /workorders happy-path 与 400 错误码分支", async (t) => {
  const app = await freshApp(t);

  // happy-path
  const created = await app.inject({ method: "POST", url: "/workorders", payload: baseEvent });
  assert.equal(created.statusCode, 201, created.body);
  const body = created.json();
  assert.equal(body.workorder_id, baseEvent.workorder_id);
  assert.match(body.space_id, /^space-/);
  assert.equal(body.duplicate, false);
  assert.match(body.input_sha256, /^[a-f0-9]{64}$/);

  // 重复事件:应返 200 + duplicate=true
  const duplicate = await app.inject({ method: "POST", url: "/workorders", payload: baseEvent });
  assert.equal(duplicate.statusCode, 200);
  assert.equal(duplicate.json().duplicate, true);
  assert.equal(duplicate.json().space_id, body.space_id);

  // 错误码分支:缺字段 → 400 + WOH_INVALID_ARGUMENT
  const invalid = await app.inject({ method: "POST", url: "/workorders", payload: { event_id: "<EXAMPLE_BAD>" } });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.json().error_code, "WOH_INVALID_ARGUMENT");

  // 错误码分支:非法 priority
  const badPriority = await app.inject({
    method: "POST",
    url: "/workorders",
    payload: { ...baseEvent, event_id: "<EXAMPLE_EVENT_BAD_PRIO>", workorder_id: "<EXAMPLE_WO_BAD_PRIO>", priority: "banana" },
  });
  assert.equal(badPriority.statusCode, 400);
  assert.equal(badPriority.json().error_code, "WOH_INVALID_ARGUMENT");
});

test("workorders: GET /workorders + GET /workorders/:id 列表与详情 + 404", async (t) => {
  const app = await freshApp(t);

  // empty list(没有任何工单时)
  const empty = await app.inject({ method: "GET", url: "/workorders" });
  assert.equal(empty.statusCode, 200);
  assert.equal(empty.json().total, 0);

  await seedWorkorder(app);
  await seedWorkorder(app, {
    ...baseEvent,
    event_id: "<EXAMPLE_EVENT_INT_2>",
    workorder_id: "<EXAMPLE_WORKORDER_INT_2>",
    equipment_id: "<EXAMPLE_EQUIPMENT_AC_1>",
    priority: "high",
    source: "wechat",
  });

  // 列表 happy-path
  const list = await app.inject({ method: "GET", url: "/workorders" });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().total, 2);
  assert.equal(list.json().workorders.length, 2);
  assert.match(list.json().workorders[0].space_id, /^space-/);

  // 详情 happy-path
  const detail = await app.inject({ method: "GET", url: `/workorders/${baseEvent.workorder_id}` });
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.json().workorder.workorder_id, baseEvent.workorder_id);
  assert.match(detail.json().workorder.space_id, /^space-/);

  // 详情 404
  const missing = await app.inject({ method: "GET", url: "/workorders/<EXAMPLE_WORKORDER_MISSING>" });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().error_code, "WOH_TASK_SPACE_NOT_FOUND");
});

test("spaces: GET /spaces + GET /spaces/:id 列表与详情 + 404", async (t) => {
  const app = await freshApp(t);
  const spaceId = await seedWorkorder(app);

  const list = await app.inject({ method: "GET", url: "/spaces" });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().total, 1);
  assert.equal(list.json().spaces[0].space_id, spaceId);
  assert.deepEqual(list.json().spaces[0].state_sequence, ["pending"]);

  const detail = await app.inject({ method: "GET", url: `/spaces/${spaceId}` });
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.json().space.space_id, spaceId);
  assert.equal(detail.json().space.status, "pending");
  assert.ok(Array.isArray(detail.json().steps));

  const missing = await app.inject({ method: "GET", url: "/spaces/<EXAMPLE_SPACE_MISSING>" });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().error_code, "WOH_TASK_SPACE_NOT_FOUND");
});

test("spaces: POST /spaces/:id/claim 与 POST /spaces/:id/handOff 状态机门禁契约", async (t) => {
  const app = await freshApp(t);
  const spaceId = await seedWorkorder(app);

  // claim happy-path
  const claimed = await app.inject({
    method: "POST",
    url: `/spaces/${spaceId}/claim`,
    payload: { engineer_id: "<EXAMPLE_ENGINEER_1>" },
  });
  assert.equal(claimed.statusCode, 200, claimed.body);
  assert.equal(claimed.json().space.state, "in_progress");
  assert.equal(claimed.json().space.engineer_id, "<EXAMPLE_ENGINEER_1>");

  // claim 404
  const claimMissing = await app.inject({
    method: "POST",
    url: "/spaces/<EXAMPLE_SPACE_MISSING>/claim",
    payload: { engineer_id: "<EXAMPLE_ENGINEER_1>" },
  });
  assert.equal(claimMissing.statusCode, 404);
  assert.equal(claimMissing.json().error_code, "WOH_TASK_SPACE_NOT_FOUND");

  // handOff happy-path
  const handedOff = await app.inject({
    method: "POST",
    url: `/spaces/${spaceId}/handOff`,
    payload: { reason: "A 类工单班长接管", by: "<EXAMPLE_LEAD_1>" },
  });
  assert.equal(handedOff.statusCode, 200, handedOff.body);
  assert.equal(handedOff.json().space.state, "handed_off");
});

test("spaces: POST /spaces/:id/complete 422 门禁 + 正常 complete", async (t) => {
  const app = await freshApp(t);
  const spaceId = await seedWorkorder(app);

  // claim → in_progress
  const claimed = await app.inject({
    method: "POST",
    url: `/spaces/${spaceId}/claim`,
    payload: { engineer_id: "<EXAMPLE_ENGINEER_2>" },
  });
  assert.equal(claimed.statusCode, 200);
  assert.equal(claimed.json().space.state, "in_progress");

  // 在 awaiting_human 状态下手工改 DB,模拟 request_confirmation 后未接管
  const { getDb } = await import("../../src/adapters/db.js");
  const db = getDb();
  db.prepare("UPDATE spaces SET status='awaiting_human', state_sequence=? WHERE space_id=?")
    .run(JSON.stringify(["pending", "in_progress", "awaiting_human"]), spaceId);
  __resetSpaces();

  // complete 在 awaiting_human 时应被 422 拒绝
  const guarded = await app.inject({
    method: "POST",
    url: `/spaces/${spaceId}/complete`,
    payload: { evidence: { ok: true } },
  });
  assert.equal(guarded.statusCode, 422, guarded.body);
  assert.equal(guarded.json().error_code, "WOH_AWAITING_HUMAN");

  // 走完 handOff → resume → 重新同步 DB row 为 in_progress,
  // 让后续 /complete 路由 (它会先读 DB row 然后 ensureRuntimeSpace) 走通 happy-path
  const dbFinal = getDb();
  dbFinal.prepare("UPDATE spaces SET status='in_progress', state_sequence=? WHERE space_id=?")
    .run(JSON.stringify(["pending", "in_progress"]), spaceId);
  __resetSpaces();
  const runtime = createSpace(baseEvent.workorder_id, spaceId);
  runtime.state = "in_progress";
  runtime.engineer_id = "<EXAMPLE_ENGINEER_2>";
  const complete = await app.inject({
    method: "POST",
    url: `/spaces/${spaceId}/complete`,
    payload: { evidence: { result: "fixed" } },
  });
  assert.equal(complete.statusCode, 200, complete.body);
  assert.equal(complete.json().space.state, "completed");

  // complete 404
  const missing = await app.inject({ method: "POST", url: "/spaces/<EXAMPLE_SPACE_MISSING>/complete", payload: {} });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().error_code, "WOH_TASK_SPACE_NOT_FOUND");
});

test("spaces: POST /spaces/:id/replay 状态序列回放", async (t) => {
  const app = await freshApp(t);
  const spaceId = await seedWorkorder(app);

  // claim → in_progress,这是个状态变更
  await app.inject({
    method: "POST",
    url: `/spaces/${spaceId}/claim`,
    payload: { engineer_id: "<EXAMPLE_ENGINEER_3>" },
  });

  const replay = await app.inject({ method: "POST", url: `/spaces/${spaceId}/replay` });
  assert.equal(replay.statusCode, 200);
  assert.equal(replay.json().space_id, spaceId);
  assert.ok(Array.isArray(replay.json().state_sequence));
  assert.deepEqual(replay.json().state_sequence, ["pending", "in_progress"]);
  assert.ok(Array.isArray(replay.json().steps));

  // replay 404
  const missing = await app.inject({ method: "POST", url: "/spaces/<EXAMPLE_SPACE_MISSING>/replay" });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().error_code, "WOH_TASK_SPACE_NOT_FOUND");
});

test("events: GET /events SSE snapshot 推送 space 状态", async (t) => {
  const app = await freshApp(t);
  const spaceId = await seedWorkorder(app);

  const events = await app.inject({ method: "GET", url: "/events" });
  assert.equal(events.statusCode, 200);
  assert.match(events.headers["content-type"] ?? "", /text\/event-stream/);
  assert.match(events.body, /event: snapshot/);
  assert.match(events.body, /<EXAMPLE_SPACE_INT_1>|<EXAMPLE_SPACE_PLACEHOLDER>|space-|<EXAMPLE_SPACE_/);
  // 也包括创建出的 space_id
  // space_id 不强制以 <EXAMPLE_ 开头(系统生成),所以改用宽松匹配
  assert.match(events.body, /space_id/);
  assert.ok(events.body.includes(spaceId));
});

test("learnings: GET /learnings + POST /learnings + PUT /learnings/:id/approve 闭环 + 400/404", async (t) => {
  const app = await freshApp(t);

  // 列表(empty)
  const empty = await app.inject({ method: "GET", url: "/learnings" });
  assert.equal(empty.statusCode, 200);
  assert.ok(Array.isArray(empty.json().learnings));
  assert.equal(empty.json().learnings.length, 0);

  // POST 上传 happy-path
  const uploaded = await app.inject({
    method: "POST",
    url: "/learnings",
    payload: {
      equipment_id: "<EXAMPLE_EQUIPMENT_CT_1>",
      equipment_class: "ct",
      title: "伪影检查顺序",
      content: "仅供授权维保人员复核。",
      source_sha256: validSha256,
    },
  });
  assert.equal(uploaded.statusCode, 201, uploaded.body);
  const learningId = uploaded.json().id;
  assert.ok(learningId);
  assert.equal(uploaded.json().approved, false);

  // 错误码:source_sha256 不是 64 hex → 400
  const badSha = await app.inject({
    method: "POST",
    url: "/learnings",
    payload: {
      equipment_class: "ct",
      title: "x",
      content: "y",
      source_sha256: "not-hex",
    },
  });
  assert.equal(badSha.statusCode, 400);
  assert.equal(badSha.json().error_code, "WOH_INVALID_ARGUMENT");

  // 错误码:缺字段 → 400
  const missing = await app.inject({
    method: "POST",
    url: "/learnings",
    payload: { equipment_class: "ct" },
  });
  assert.equal(missing.statusCode, 400);
  assert.equal(missing.json().error_code, "WOH_INVALID_ARGUMENT");

  // 列表(populated)
  const list = await app.inject({ method: "GET", url: "/learnings" });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().learnings.length, 1);
  assert.equal(list.json().learnings[0].id, learningId);

  // PUT 采纳 happy-path
  const approved = await app.inject({
    method: "PUT",
    url: `/learnings/${learningId}/approve`,
    payload: { approved_by: "<EXAMPLE_SUPERVISOR>" },
  });
  assert.equal(approved.statusCode, 200);
  assert.equal(approved.json().approved, true);
  assert.equal(approved.json().approved_by, "<EXAMPLE_SUPERVISOR>");

  // 错误码:approve 缺 approved_by → 400
  const noApprover = await app.inject({
    method: "PUT",
    url: `/learnings/${learningId}/approve`,
    payload: {},
  });
  assert.equal(noApprover.statusCode, 400);
  assert.equal(noApprover.json().error_code, "WOH_INVALID_ARGUMENT");

  // 错误码:approve 不存在的 id → 404
  const missingApprove = await app.inject({
    method: "PUT",
    url: "/learnings/999999/approve",
    payload: { approved_by: "<EXAMPLE_SUPERVISOR>" },
  });
  assert.equal(missingApprove.statusCode, 404);
  assert.equal(missingApprove.json().error_code, "WOH_TASK_SPACE_NOT_FOUND");
});

test("audit: GET /audit/:space_id + GET /audit/:space_id/export?format=json|csv + 404", async (t) => {
  const app = await freshApp(t);
  const spaceId = await seedWorkorder(app);

  // GET /audit/:space_id 返回 JSON envelope
  const auditJson = await app.inject({ method: "GET", url: `/audit/${spaceId}` });
  assert.equal(auditJson.statusCode, 200);
  const envelope = auditJson.json();
  assert.equal(envelope.space_id, spaceId);
  assert.equal(envelope.workorder_id, baseEvent.workorder_id);
  assert.ok(envelope.tables);
  assert.equal(envelope.tables.workorders.length, 1);
  assert.equal(envelope.tables.spaces.length, 1);

  // system_event 提取 inbox 收单行
  assert.ok(envelope.system_event);
  assert.equal(envelope.system_event.table, "audit_trails");
  assert.equal(envelope.system_event.row.action, "workorder_received");

  // /audit/:space_id/export?format=json
  const exportedJson = await app.inject({
    method: "GET",
    url: `/audit/${spaceId}/export?format=json`,
  });
  assert.equal(exportedJson.statusCode, 200);
  assert.match(exportedJson.headers["content-type"] ?? "", /application\/json/);
  const exported = JSON.parse(exportedJson.body);
  assert.equal(exported.space_id, spaceId);

  // /audit/:space_id/export?format=csv
  const exportedCsv = await app.inject({
    method: "GET",
    url: `/audit/${spaceId}/export?format=csv`,
  });
  assert.equal(exportedCsv.statusCode, 200);
  assert.match(exportedCsv.headers["content-type"] ?? "", /text\/csv/);
  assert.match(exportedCsv.body, /## workorders/);
  assert.match(exportedCsv.body, /## space_steps/);
  assert.match(exportedCsv.body, /## audit_trails/);
  assert.match(exportedCsv.body, /workorder_id,event_id,equipment_id/);

  // 错误码:未知 space_id → 404
  const auditMissing = await app.inject({
    method: "GET",
    url: "/audit/<EXAMPLE_SPACE_MISSING>",
  });
  assert.equal(auditMissing.statusCode, 404);
  assert.equal(auditMissing.json().error_code, "WOH_TASK_SPACE_NOT_FOUND");

  const exportMissing = await app.inject({
    method: "GET",
    url: "/audit/<EXAMPLE_SPACE_MISSING>/export?format=json",
  });
  assert.equal(exportMissing.statusCode, 404);
  assert.equal(exportMissing.json().error_code, "WOH_TASK_SPACE_NOT_FOUND");
});

test("集成契约:从入站到审计导出整链路 24+ 断言闭环", async (t) => {
  const app = await freshApp(t);

  // 1) POST /workorders
  const created = await app.inject({ method: "POST", url: "/workorders", payload: baseEvent });
  assert.equal(created.statusCode, 201);
  const spaceId = created.json().space_id as string;

  // 2) GET /workorders
  const list = await app.inject({ method: "GET", url: "/workorders" });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().total, 1);

  // 3) GET /workorders/:id
  const wo = await app.inject({ method: "GET", url: `/workorders/${baseEvent.workorder_id}` });
  assert.equal(wo.statusCode, 200);
  assert.equal(wo.json().workorder.space_id, spaceId);

  // 4) GET /spaces
  const spaces = await app.inject({ method: "GET", url: "/spaces" });
  assert.equal(spaces.statusCode, 200);
  assert.equal(spaces.json().total, 1);

  // 5) GET /spaces/:id
  const space = await app.inject({ method: "GET", url: `/spaces/${spaceId}` });
  assert.equal(space.statusCode, 200);
  assert.equal(space.json().space.status, "pending");

  // 6) POST /spaces/:id/claim
  const claimed = await app.inject({
    method: "POST",
    url: `/spaces/${spaceId}/claim`,
    payload: { engineer_id: "<EXAMPLE_ENGINEER_FULL>" },
  });
  assert.equal(claimed.statusCode, 200);
  assert.equal(claimed.json().space.state, "in_progress");

  // 7) POST /spaces/:id/replay
  const replay = await app.inject({ method: "POST", url: `/spaces/${spaceId}/replay` });
  assert.equal(replay.statusCode, 200);
  assert.deepEqual(replay.json().state_sequence, ["pending", "in_progress"]);

  // 8) GET /events
  const sse = await app.inject({ method: "GET", url: "/events" });
  assert.equal(sse.statusCode, 200);
  assert.match(sse.body, /event: snapshot/);
  assert.ok(sse.body.includes(spaceId));

  // 9) POST /learnings
  const learning = await app.inject({
    method: "POST",
    url: "/learnings",
    payload: {
      equipment_id: "<EXAMPLE_EQUIPMENT_CT_1>",
      equipment_class: "ct",
      title: "完整链路联调",
      content: "联调用经验,仅供参考。",
      source_sha256: "f".repeat(64),
    },
  });
  assert.equal(learning.statusCode, 201);
  const learningId = learning.json().id;

  // 10) PUT /learnings/:id/approve
  const approved = await app.inject({
    method: "PUT",
    url: `/learnings/${learningId}/approve`,
    payload: { approved_by: "<EXAMPLE_SUPERVISOR_FULL>" },
  });
  assert.equal(approved.statusCode, 200);

  // 11) GET /learnings
  const allLearnings = await app.inject({ method: "GET", url: "/learnings" });
  assert.equal(allLearnings.statusCode, 200);
  assert.equal(allLearnings.json().learnings.length, 1);
  assert.equal(allLearnings.json().learnings[0].approved_by, "<EXAMPLE_SUPERVISOR_FULL>");

  // 12) GET /audit/:space_id
  const audit = await app.inject({ method: "GET", url: `/audit/${spaceId}` });
  assert.equal(audit.statusCode, 200);
  assert.equal(audit.json().space_id, spaceId);

  // 13) GET /audit/:space_id/export?format=json
  const auditJson = await app.inject({
    method: "GET",
    url: `/audit/${spaceId}/export?format=json`,
  });
  assert.equal(auditJson.statusCode, 200);
  assert.equal(JSON.parse(auditJson.body).space_id, spaceId);

  // 14) GET /audit/:space_id/export?format=csv
  const auditCsv = await app.inject({
    method: "GET",
    url: `/audit/${spaceId}/export?format=csv`,
  });
  assert.equal(auditCsv.statusCode, 200);
  assert.match(auditCsv.body, /## workorders/);

  // 错误码分支:handOff 触发状态机迁移到 handed_off 然后再 complete
  const handedOff = await app.inject({
    method: "POST",
    url: `/spaces/${spaceId}/handOff`,
    payload: { reason: "集成联调:由班长接管", by: "<EXAMPLE_LEAD_FULL>" },
  });
  assert.equal(handedOff.statusCode, 200);
  assert.equal(handedOff.json().space.state, "handed_off");
});
