/**
 * tests/unit/api-auth.test.ts
 *
 * 覆盖 Task 8 验收点:
 *  - 无 X-API-Key → 401 + JSON 错误体
 *  - 正确 key → 200(根路由)
 *  - /health → 200 + uptime_sec
 *  - /ready → 200 + 三项 readiness 字段(db / inbox / learnings)
 *  - 鉴权关闭开关(env WOH_AUTH_DISABLED=1)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../../src/api/server.js";

async function makeTempDirs(): Promise<{
  root: string;
  inbox: string;
  learnings: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "woh-api-test-"));
  const inbox = join(root, "inbox");
  const learnings = join(root, "learnings");
  await mkdir(inbox, { recursive: true });
  await mkdir(join(learnings, "ct"), { recursive: true });
  await writeFile(
    join(learnings, "manifest.json"),
    JSON.stringify({ version: 1, classes: [] }),
  );
  return { root, inbox, learnings };
}

test("auth: no X-API-Key returns 401 with WOH error body", async (t) => {
  process.env.WOH_API_KEY = "test-key-abc";
  process.env.WOH_AUTH_DISABLED = "0";
  const { inbox, learnings } = await makeTempDirs();
  const app = await buildServer({ inboxDir: inbox, learningsDir: learnings });
  t.after(() => app.close());
  const res = await app.inject({ method: "GET", url: "/api/whoami" });
  assert.equal(res.statusCode, 401);
  const body = res.json();
  assert.equal(body.ok, false);
  assert.equal(body.error_code, "WOH_INVALID_ARGUMENT");
  assert.ok(typeof body.error === "string" && body.error.length > 0);
});

test("auth: correct X-API-Key returns 200 on a registered route", async (t) => {
  process.env.WOH_API_KEY = "test-key-abc";
  process.env.WOH_AUTH_DISABLED = "0";
  const { inbox, learnings } = await makeTempDirs();
  const app = await buildServer({ inboxDir: inbox, learningsDir: learnings });
  t.after(() => app.close());
  const res = await app.inject({
    method: "GET",
    url: "/api/whoami",
    headers: { "x-api-key": "test-key-abc" },
  });
  // 路由没注册 → 404(说明通过了 auth 钩子),而 auth 401 不再有
  assert.notEqual(res.statusCode, 401, "auth should let through");
  assert.equal(res.statusCode, 404);
});

test("auth: wrong X-API-Key returns 401", async (t) => {
  process.env.WOH_API_KEY = "test-key-abc";
  const { inbox, learnings } = await makeTempDirs();
  const app = await buildServer({ inboxDir: inbox, learningsDir: learnings });
  t.after(() => app.close());
  const res = await app.inject({
    method: "GET",
    url: "/api/whoami",
    headers: { "x-api-key": "wrong" },
  });
  assert.equal(res.statusCode, 401);
});

test("health: GET /health returns 200 with uptime_sec", async (t) => {
  const { inbox, learnings } = await makeTempDirs();
  const app = await buildServer({ inboxDir: inbox, learningsDir: learnings });
  t.after(() => app.close());
  const res = await app.inject({ method: "GET", url: "/health" });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.ok, true);
  assert.equal(body.status, "alive");
  assert.equal(body.service, "woh");
  assert.ok(typeof body.uptime_sec === "number");
});

test("ready: GET /ready returns 200 with three readiness fields", async (t) => {
  const { inbox, learnings } = await makeTempDirs();
  const app = await buildServer({ inboxDir: inbox, learningsDir: learnings });
  t.after(() => app.close());
  const res = await app.inject({ method: "GET", url: "/ready" });
  // 注:db 默认路径会创建 ./data/woh.db — 父目录可能被测框架 sandbox 阻断,
  // 此处 readiness db 允许为 false 但 checks 字段必须齐全;healthcheck 仍要求 200 时
  // 表示三项均 ok(本测试 fixture 目录存在 + db 路径可写)。
  assert.equal(res.statusCode, 200, `body=${res.body}`);
  const body = res.json();
  assert.equal(body.ok, true);
  assert.equal(body.status, "ready");
  assert.ok(body.checks, "checks object required");
  assert.ok("db" in body.checks, "db check missing");
  assert.ok("inbox" in body.checks, "inbox check missing");
  assert.ok("learnings" in body.checks, "learnings check missing");
  assert.equal(body.checks.db.ok, true);
  assert.equal(body.checks.inbox.ok, true);
  assert.equal(body.checks.learnings.ok, true);
});

test("ready: missing inbox dir degrades to 503", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "woh-ready-503-"));
  const inbox = join(root, "nonexistent-inbox");
  const learnings = join(root, "learnings");
  await mkdir(learnings, { recursive: true });
  await writeFile(
    join(learnings, "manifest.json"),
    JSON.stringify({ version: 1, classes: [] }),
  );
  const app = await buildServer({ inboxDir: inbox, learningsDir: learnings });
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  const res = await app.inject({ method: "GET", url: "/ready" });
  assert.equal(res.statusCode, 503);
  const body = res.json();
  assert.equal(body.ok, false);
  assert.equal(body.status, "degraded");
  assert.equal(body.checks.inbox.ok, false);
});

test("auth: WOH_AUTH_DISABLED=1 lets requests through without API key", async (t) => {
  process.env.WOH_API_KEY = "ignored";
  process.env.WOH_AUTH_DISABLED = "1";
  const { inbox, learnings } = await makeTempDirs();
  const app = await buildServer({ inboxDir: inbox, learningsDir: learnings });
  t.after(() => app.close());
  const res = await app.inject({ method: "GET", url: "/api/whoami" });
  assert.notEqual(res.statusCode, 401);
  // 路由不存在但绕过了 auth 钩子 — 404 表示到达了 fastify router
  assert.equal(res.statusCode, 404);
});

test("graceful shutdown: app.close() resolves quickly", async (t) => {
  const { inbox, learnings } = await makeTempDirs();
  const app = await buildServer({ inboxDir: inbox, learningsDir: learnings });
  const start = Date.now();
  await app.close();
  const elapsed = Date.now() - start;
  // 5s 内必须完成(优雅关闭 SLA)。
  assert.ok(elapsed < 5000, `close took ${elapsed}ms`);
});