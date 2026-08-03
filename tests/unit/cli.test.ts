/**
 * tests/unit/cli.test.ts — CLI 子进程冒烟测试(Task 29)
 *
 * 覆盖 `bin/woh.ts` 的 6 个 commander 子命令:
 *   list / show / claim / replay / export-audit / inbox-watch
 *
 * 策略:
 *   - 每个用例创建独立临时目录,通过 `WOH_DB_PATH` / `WOH_INBOX_DIR`
 *     把 CLI 重定向到该临时数据库与 inbox,避免污染项目运行时数据。
 *   - 用 `child_process.spawnSync` 调用 `npx tsx bin/woh.ts <args>`,
 *     把 stdout/stderr 与退出码作为断言依据。
 *   - 用 fixture JSON(<EXAMPLE_…> 占位)预填数据库:另起一个 tsx 子进程
 *     调用 `ingestWorkorderEvent` 直接写库,确保 CLI 断言面向真实数据。
 *
 * 边界:
 *   - 不依赖 docker / 企微 / 网络;inbox-watch 用本地目录。
 *   - 不修改项目 src/,只读 fixtures。
 *   - 每条用例独立目录,失败不影响后续用例。
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const projectRoot = path.resolve(import.meta.dirname, "../..");
const fixturesDir = path.join(projectRoot, "fixtures/workorders");
const binTsx = path.join(projectRoot, "bin/woh.ts");

interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

interface EnvFixture {
  root: string;
  dbPath: string;
  inboxDir: string;
  outboxDir: string;
  /** 期望被预填的工单数量;0 表示空库。 */
  preIngested: number;
}

const PRE_INGEST_SCRIPT = `
import { getDb, closeDb } from "${path
  .join(projectRoot, "src/adapters/db.ts")
  .replace(/\\\\/g, "/")}";
import { ingestWorkorderEvent } from "${path
  .join(projectRoot, "src/adapters/inbox.ts")
  .replace(/\\\\/g, "/")}";
import { readFile } from "node:fs/promises";

const fixtures = process.argv.slice(2);
const db = getDb();
for (const f of fixtures) {
  const raw = JSON.parse(await readFile(f, "utf8"));
  ingestWorkorderEvent(db, raw);
}
closeDb();
`;

function runCli(env: EnvFixture, args: string[]): CliResult {
  const result = spawnSync("npx", ["tsx", binTsx, ...args], {
    cwd: projectRoot,
    env: {
      ...process.env,
      WOH_DB_PATH: env.dbPath,
      WOH_INBOX_DIR: env.inboxDir,
      WOH_OUTBOX_DIR: env.outboxDir,
      WOH_API_KEY: "cli-smoke-test-key",
      WOH_LOG_LEVEL: "error",
    },
    encoding: "utf8",
    timeout: 30_000,
  });
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

async function ingestFixtures(env: EnvFixture): Promise<void> {
  const files = [
    path.join(fixturesDir, "example-ct.json"),
    path.join(fixturesDir, "example-ac.json"),
    path.join(fixturesDir, "example-vacuum.json"),
  ];
  const scriptPath = path.join(env.root, "ingest.mts");
  await writeFile(scriptPath, PRE_INGEST_SCRIPT, "utf8");
  const result = spawnSync(
    "npx",
    ["tsx", scriptPath, ...files],
    {
      cwd: projectRoot,
      env: {
        ...process.env,
        WOH_DB_PATH: env.dbPath,
        WOH_INBOX_DIR: env.inboxDir,
        WOH_OUTBOX_DIR: env.outboxDir,
        WOH_LOG_LEVEL: "error",
      },
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  assert.equal(
    result.status,
    0,
    `ingest fixture failed: status=${result.status}\nstderr=${result.stderr}\nstdout=${result.stdout}`,
  );
}

async function makeEnv(preIngested: number): Promise<EnvFixture> {
  const root = await mkdtemp(path.join(tmpdir(), "woh-cli-smoke-"));
  const dbPath = path.join(root, "woh.db");
  const inboxDir = path.join(root, "inbox");
  const outboxDir = path.join(root, "outbox");
  await mkdir(inboxDir, { recursive: true });
  await mkdir(outboxDir, { recursive: true });
  const env: EnvFixture = { root, dbPath, inboxDir, outboxDir, preIngested };
  if (preIngested > 0) await ingestFixtures(env);
  return env;
}

async function disposeEnv(env: EnvFixture): Promise<void> {
  await rm(env.root, { recursive: true, force: true });
}

test("CLI --help exits 0 and lists the six subcommands", async () => {
  const env = await makeEnv(0);
  try {
    const res = runCli(env, ["--help"]);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    assert.match(res.stdout, /Usage: woh/);
    assert.match(res.stdout, /claim/);
    assert.match(res.stdout, /list/);
    assert.match(res.stdout, /show/);
    assert.match(res.stdout, /replay/);
    assert.match(res.stdout, /export-audit/);
    assert.match(res.stdout, /inbox-watch/);
  } finally {
    await disposeEnv(env);
  }
});

test("CLI list on an empty database exits 0 with total=0", async () => {
  const env = await makeEnv(0);
  try {
    const res = runCli(env, ["list"]);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const json = JSON.parse(res.stdout) as { total: number; workorders: unknown[] };
    assert.equal(json.total, 0);
    assert.deepEqual(json.workorders, []);
  } finally {
    await disposeEnv(env);
  }
});

test("CLI list after ingesting three fixtures exits 0 and returns the workorders", async () => {
  const env = await makeEnv(3);
  try {
    const res = runCli(env, ["list"]);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const json = JSON.parse(res.stdout) as {
      total: number;
      workorders: Array<{ workorder_id: string; priority: string }>;
    };
    assert.equal(json.total, 3);
    const ids = json.workorders.map((row) => row.workorder_id);
    assert.ok(ids.includes("<EXAMPLE_WORKORDER_CT>"));
    assert.ok(ids.includes("<EXAMPLE_WORKORDER_AC>"));
    assert.ok(ids.includes("<EXAMPLE_WORKORDER_VACUUM>"));
    assert.ok(json.workorders.some((row) => row.priority === "urgent"));
  } finally {
    await disposeEnv(env);
  }
});

test("CLI show returns workorder, space and steps for an existing space", async () => {
  const env = await makeEnv(3);
  try {
    const list = JSON.parse(runCli(env, ["list"]).stdout) as {
      workorders: Array<{ space_id: string }>;
    };
    const spaceId = list.workorders[0].space_id;
    const res = runCli(env, ["show", spaceId]);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const payload = JSON.parse(res.stdout) as {
      space: { space_id: string; state_sequence: string[] };
      workorder: { workorder_id: string };
      steps: unknown[];
    };
    assert.equal(payload.space.space_id, spaceId);
    assert.deepEqual(payload.space.state_sequence, ["pending"]);
    assert.ok(payload.workorder.workorder_id);
    assert.ok(Array.isArray(payload.steps));
  } finally {
    await disposeEnv(env);
  }
});

test("CLI show for an unknown space exits non-zero with a helpful error", async () => {
  const env = await makeEnv(0);
  try {
    const res = runCli(env, ["show", "space-does-not-exist"]);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /WOH_TASK_SPACE_NOT_FOUND/);
  } finally {
    await disposeEnv(env);
  }
});

test("CLI claim transitions a pending space to in_progress", async () => {
  const env = await makeEnv(3);
  try {
    const list = JSON.parse(runCli(env, ["list"]).stdout) as {
      workorders: Array<{ space_id: string; status: string }>;
    };
    const target = list.workorders.find((row) => row.status === "pending");
    assert.ok(target, "expected at least one pending space");
    const res = runCli(env, ["claim", target.space_id, "engineer-test-001"]);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const payload = JSON.parse(res.stdout) as {
      space: { state: string; engineer_id: string; space_id: string };
    };
    assert.equal(payload.space.state, "in_progress");
    assert.equal(payload.space.engineer_id, "engineer-test-001");
    assert.equal(payload.space.space_id, target.space_id);

    // 再次 list,确认 list 输出里 status / engineer_id 已同步。
    const after = JSON.parse(runCli(env, ["list"]).stdout) as {
      workorders: Array<{ space_id: string; status: string; engineer_id: string }>;
    };
    const updated = after.workorders.find((row) => row.space_id === target.space_id);
    assert.ok(updated, "expected the claimed space in list");
    assert.equal(updated.status, "in_progress");
    assert.equal(updated.engineer_id, "engineer-test-001");
  } finally {
    await disposeEnv(env);
  }
});

test("CLI replay returns the state sequence and an empty steps array for a fresh space", async () => {
  const env = await makeEnv(3);
  try {
    const list = JSON.parse(runCli(env, ["list"]).stdout) as {
      workorders: Array<{ space_id: string }>;
    };
    const spaceId = list.workorders[0].space_id;
    const res = runCli(env, ["replay", spaceId]);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const payload = JSON.parse(res.stdout) as {
      space_id: string;
      state_sequence: string[];
      steps: unknown[];
    };
    assert.equal(payload.space_id, spaceId);
    assert.deepEqual(payload.state_sequence, ["pending"]);
    assert.ok(Array.isArray(payload.steps));
  } finally {
    await disposeEnv(env);
  }
});

test("CLI export-audit (JSON, stdout) returns a six-table envelope", async () => {
  const env = await makeEnv(3);
  try {
    const list = JSON.parse(runCli(env, ["list"]).stdout) as {
      workorders: Array<{ space_id: string }>;
    };
    const spaceId = list.workorders[0].space_id;
    const res = runCli(env, ["export-audit", spaceId]);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const envelope = JSON.parse(res.stdout) as {
      space_id: string;
      system_event: { row: { actor: string } } | null;
      tables: Record<string, unknown[]>;
      generated_at: string;
    };
    assert.equal(envelope.space_id, spaceId);
    for (const key of [
      "workorders",
      "spaces",
      "space_steps",
      "learned_notes",
      "part_usages",
      "audit_trails",
    ]) {
      assert.ok(Array.isArray(envelope.tables[key]), `missing table ${key}`);
    }
    assert.equal(envelope.tables.workorders.length, 1);
    assert.equal(envelope.tables.spaces.length, 1);
    // 预填 fixture 时 inbox 会写入一条 `system:inbox` 的 audit_trails,
    // 在 envelope 中提到顶层 `system_event` 而非 `tables.audit_trails`。
    assert.ok(envelope.system_event, "expected system_event captured");
    assert.equal(envelope.system_event.row.actor, "system:inbox");
    assert.match(envelope.generated_at, /^\d{4}-\d{2}-\d{2}T/);
  } finally {
    await disposeEnv(env);
  }
});

test("CLI export-audit --format csv writes CSV with section headers", async () => {
  const env = await makeEnv(3);
  try {
    const list = JSON.parse(runCli(env, ["list"]).stdout) as {
      workorders: Array<{ space_id: string }>;
    };
    const spaceId = list.workorders[0].space_id;
    const res = runCli(env, ["export-audit", spaceId, "--format", "csv"]);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    assert.match(res.stdout, /## workorders/);
    assert.match(res.stdout, /## space_steps/);
    assert.match(res.stdout, /## audit_trails/);
    assert.match(res.stdout, /workorder_id,event_id,equipment_id/);
  } finally {
    await disposeEnv(env);
  }
});

test("CLI export-audit --output writes the JSON envelope to the given file path", async () => {
  const env = await makeEnv(3);
  try {
    const list = JSON.parse(runCli(env, ["list"]).stdout) as {
      workorders: Array<{ space_id: string }>;
    };
    const spaceId = list.workorders[0].space_id;
    const outFile = path.join(env.root, "audit.json");
    const res = runCli(env, ["export-audit", spaceId, "--output", outFile]);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    const written = JSON.parse(await readFile(outFile, "utf8")) as {
      space_id: string;
      tables: { workorders: unknown[] };
    };
    assert.equal(written.space_id, spaceId);
    assert.equal(written.tables.workorders.length, 1);
  } finally {
    await disposeEnv(env);
  }
});

test("CLI export-audit rejects unknown format with WOH_INVALID_ARGUMENT", async () => {
  const env = await makeEnv(3);
  try {
    const list = JSON.parse(runCli(env, ["list"]).stdout) as {
      workorders: Array<{ space_id: string }>;
    };
    const spaceId = list.workorders[0].space_id;
    const res = runCli(env, ["export-audit", spaceId, "--format", "xml"]);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /WOH_INVALID_ARGUMENT/);
  } finally {
    await disposeEnv(env);
  }
});

test("CLI inbox-watch ingests a dropped fixture and the next list reflects it", async () => {
  const env = await makeEnv(0);
  try {
    // 拷贝一份新的 fixture 文件,改 event_id/workorder_id 以避免与其它用例冲突。
    const inboxFile = path.join(env.inboxDir, "inbox-cli.json");
    const original = JSON.parse(
      await readFile(path.join(fixturesDir, "example-ct.json"), "utf8"),
    ) as Record<string, unknown>;
    const stamped = {
      ...original,
      event_id: "evt-cli-inbox-test",
      workorder_id: "wo-cli-inbox-test",
      fault_text: "CLI inbox-watch 冒烟测试样本",
    };
    await writeFile(inboxFile, JSON.stringify(stamped, null, 2), "utf8");

    // 用 spawnSync 启动 inbox-watch,tsx 在 5s 后 SIGTERM 优雅退出。
    const child = spawnSync("npx", ["tsx", binTsx, "inbox-watch", "--dir", env.inboxDir], {
      cwd: projectRoot,
      env: {
        ...process.env,
        WOH_DB_PATH: env.dbPath,
        WOH_INBOX_DIR: env.inboxDir,
        WOH_OUTBOX_DIR: env.outboxDir,
        WOH_LOG_LEVEL: "error",
      },
      encoding: "utf8",
      timeout: 6_000,
    });
    // list 应当能看到 inbox 投递的工单。
    const list = JSON.parse(runCli(env, ["list"]).stdout) as {
      workorders: Array<{ workorder_id: string }>;
    };
    assert.ok(
      list.workorders.some((row) => row.workorder_id === "wo-cli-inbox-test"),
      `inbox ingest failed; saw workorders: ${JSON.stringify(list.workorders)}\nstdout=${child.stdout}\nstderr=${child.stderr}`,
    );
  } finally {
    await disposeEnv(env);
  }
});

test("CLI claim on an unknown space surfaces WOH_TASK_SPACE_NOT_FOUND", async () => {
  const env = await makeEnv(0);
  try {
    const res = runCli(env, ["claim", "space-missing", "engineer-x"]);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /WOH_TASK_SPACE_NOT_FOUND/);
  } finally {
    await disposeEnv(env);
  }
});
