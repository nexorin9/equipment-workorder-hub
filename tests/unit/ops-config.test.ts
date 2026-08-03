import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadConfig, validateConfig, type WohConfig } from "../../src/ops/config.js";
import { flushLogs, getLogger, resetLogger } from "../../src/ops/logger.js";
import { recoverSpaces } from "../../src/ops/restart-recovery.js";
import { closeDb, getDb } from "../../src/adapters/db.js";
import { ingestWorkorderEvent } from "../../src/adapters/inbox.js";

test("loadConfig merges TOML defaults with .env and explicit environment", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "woh-config-"));
  writeFileSync(path.join(dir, "config.toml"), [
    "[server]",
    "port = 9191",
    'host = "127.0.0.1"',
    "[space]",
    "max_spaces = 12",
    "ttl_ms = 5000",
    "[tools]",
    "equipment_mock = false",
    "parts_mock = true",
    "[outbox]",
    'mode = "file"',
  ].join("\n"));
  writeFileSync(path.join(dir, ".env"), [
    "WOH_DB_PATH=./tmp/test.db",
    "WOH_API_KEY=from-dotenv",
    "WOH_PORT=9292",
  ].join("\n"));

  const config = loadConfig({ cwd: dir, env: { WOH_PORT: "9393", WOH_LOG_LEVEL: "debug" } });
  assert.equal(config.server.port, 9393);
  assert.equal(config.server.host, "127.0.0.1");
  assert.equal(config.space.maxSpaces, 12);
  assert.equal(config.space.ttlMs, 5000);
  assert.equal(config.tools.equipmentMock, false);
  assert.equal(config.dbPath, "./tmp/test.db");
  assert.equal(config.apiKey, "from-dotenv");
  assert.equal(config.logLevel, "debug");
});

test("validateConfig rejects missing or invalid required fields", () => {
  const valid = loadConfig({ cwd: mkdtempSync(path.join(os.tmpdir(), "woh-config-")), env: {} });
  const invalid: WohConfig = { ...valid, dbPath: "", server: { ...valid.server, port: 0 } };
  assert.throws(() => validateConfig(invalid), (error: unknown) =>
    typeof error === "object" && error !== null &&
    (error as { error_code?: string }).error_code === "WOH_INVALID_ARGUMENT",
  );
});

test("getLogger writes structured JSON to the configured log file", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "woh-logs-"));
  const oldLogDir = process.env.WOH_LOG_DIR;
  process.env.WOH_LOG_DIR = dir;
  try {
    const logger = getLogger("config-test", loadConfig({ cwd: dir, env: { WOH_LOG_LEVEL: "info" } }));
    logger.info({ space_id: "<EXAMPLE_SPACE>" }, "配置加载完成");
    logger.error({ error_code: "WOH_INVALID_ARGUMENT" }, "配置校验失败");
    flushLogs();
    const logFile = path.join(dir, `woh-${new Date().toISOString().slice(0, 10)}.log`);
    const records = readFileSync(logFile, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(records.length, 2);
    assert.equal(records[0].component, "config-test");
    assert.equal(records[0].msg, "配置加载完成");
    assert.equal(records[0].space_id, "<EXAMPLE_SPACE>");
    assert.equal(records[1].level, 50);
  } finally {
    resetLogger();
    if (oldLogDir === undefined) delete process.env.WOH_LOG_DIR;
    else process.env.WOH_LOG_DIR = oldLogDir;
  }
});

test("recoverSpaces blocks inconsistent persisted state and writes audit evidence", () => {
  closeDb();
  const db = getDb(":memory:");
  const result = ingestWorkorderEvent(db, {
    event_id: "<EXAMPLE_EVENT_RECOVERY>",
    workorder_id: "<EXAMPLE_WORKORDER_RECOVERY>",
    equipment_id: "<EXAMPLE_EQUIPMENT_RECOVERY>",
    fault_text: "脱敏样例：重启恢复检查",
    priority: "normal",
    reporter_dept: "<EXAMPLE_DEPARTMENT>",
    created_at: "2026-01-01T00:00:00.000Z",
    source: "patrol",
  });
  db.prepare("UPDATE spaces SET status = 'in_progress', state_sequence = ? WHERE space_id = ?")
    .run('["pending","completed"]', result.space_id);

  const recovered = recoverSpaces(db);
  assert.deepEqual(recovered, { checked: 1, blocked: [result.space_id] });
  const row = db.prepare("SELECT status, blocked_reason FROM spaces WHERE space_id = ?")
    .get(result.space_id) as { status: string; blocked_reason: string };
  assert.equal(row.status, "blocked");
  assert.match(row.blocked_reason, /状态序列校验失败/);
  const action = db.prepare("SELECT action FROM audit_trails WHERE space_id = ? AND action = 'recovery_check_failed'")
    .get(result.space_id) as { action: string };
  assert.equal(action.action, "recovery_check_failed");
  closeDb();
});

test("loadConfig accepts a custom env file without mutating process.env", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "woh-config-"));
  const envPath = path.join(dir, "custom.env");
  writeFileSync(envPath, "WOH_PORT=9001\nWOH_MAX_SPACES=7\n");
  const before = process.env.WOH_PORT;
  const config = loadConfig({ cwd: dir, envPath, env: { WOH_API_KEY: "<EXAMPLE_KEY>" } });
  assert.equal(config.server.port, 9001);
  assert.equal(config.space.maxSpaces, 7);
  assert.equal(process.env.WOH_PORT, before);
});

 test.after(() => {
  resetLogger();
 });
