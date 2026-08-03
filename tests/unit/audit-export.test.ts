/**
 * tests/unit/audit-export.test.ts
 *
 * Task 20 验收:
 *  - exportAuditJSON: 含 generated_at / space_id / workorder_id / 6 张表
 *    (workorders / spaces / space_steps / learned_notes / part_usages / audit_trails),
 *    JSON 可重新 parseAuditPackage(经 buildAuditPackage + validateAuditPackage 路径)
 *    验证字段对齐。
 *  - exportAuditCSV: 三段(`## workorders` / `## space_steps` / `## audit_trails`)
 *    header + 行数都齐全;含 workorder_id 与 space_steps.seq 顺序列;审计 trail
 *    含 handOff 记录。
 *  - 异常路径:未知 space_id 抛 WOH_TASK_SPACE_NOT_FOUND。
 *
 * 使用 `:memory:` SQLite 避免污染 ./data/woh.db;每条用例独立 fresh DB。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { closeDb, getDb, type WohDatabase } from "../../src/adapters/db.js";
import { ingestWorkorderEvent } from "../../src/adapters/inbox.js";
import {
  appendHumanAction,
  appendStep,
  buildAuditPackage,
  validateAuditPackage,
} from "../../src/audit/trail.js";
import {
  exportAuditCSV,
  exportAuditJSON,
  type ExportJsonEnvelope,
} from "../../src/audit/export.js";
import {
  __resetSpaces,
  claim,
  complete,
  createSpace,
  handOff,
  resume,
} from "../../src/runtime/space.js";

interface SeedResult {
  db: WohDatabase;
  spaceId: string;
  workorderId: string;
}

/** Build a fresh in-memory DB with one full lifecycle audit fixture. */
async function seedAuditFixture(): Promise<SeedResult> {
  closeDb();
  const db = getDb(":memory:");
  const event = {
    event_id: "<EXAMPLE_EVENT_EXPORT>",
    workorder_id: "<EXAMPLE_WORKORDER_EXPORT>",
    equipment_id: "<EXAMPLE_EQUIPMENT_CT>",
    fault_text: "脱敏样例:影像出现伪影,待设备工程师复核",
    priority: "urgent" as const,
    reporter_dept: "<EXAMPLE_DEPARTMENT>",
    created_at: "2026-02-01T00:00:00.000Z",
    source: "patrol" as const,
  };
  const ingested = ingestWorkorderEvent(db, event);

  // learned_notes 用同一 equipment_id 软关联,确认 dump 时能命中。
  db.prepare(
    `INSERT INTO learned_notes
       (equipment_id, equipment_class, title, content, version, source_sha256, approved_by, created_at)
     VALUES (?, 'CT', '<EXAMPLE_NOTE>', '<EXAMPLE_CONTENT>', 1, ?, '<EXAMPLE_ENG>', ?)`,
  ).run(
    event.equipment_id,
    "a".repeat(64),
    "2026-02-01T01:00:00.000Z",
  );

  __resetSpaces();
  createSpace(event.workorder_id, ingested.space_id);
  await claim(ingested.space_id, "<EXAMPLE_ENGINEER>");
  for (const [tool, summary] of [
    ["read_equipment", "设备台账已读取"],
    ["list_history", "历史工单已汇总"],
    ["check_parts", "备件库存已核对"],
  ] as const) {
    appendStep(
      ingested.space_id,
      {
        tool,
        args_summary: { equipment_id: event.equipment_id },
        result_summary: summary,
      },
      db,
    );
  }
  appendHumanAction(
    ingested.space_id,
    {
      action: "handOff",
      actor: "<EXAMPLE_FOREMAN>",
      reason: "A 类工单现场确认",
    },
    db,
  );
  await handOff(ingested.space_id, "A 类工单现场确认", "<EXAMPLE_FOREMAN>");
  await resume(ingested.space_id, "<EXAMPLE_ENGINEER>");
  await complete(ingested.space_id, { confirmation: "人工已复核" });

  db.prepare("UPDATE spaces SET status = ?, state_sequence = ? WHERE space_id = ?")
    .run(
      "completed",
      JSON.stringify([
        "pending", "in_progress", "awaiting_human", "handed_off", "in_progress", "completed",
      ]),
      ingested.space_id,
    );

  return {
    db,
    spaceId: ingested.space_id,
    workorderId: ingested.workorder_id,
  };
}

test("exportAuditJSON: returns envelope with all 6 table sections", async () => {
  const { db, spaceId } = await seedAuditFixture();

  const json = exportAuditJSON(spaceId, db);
  const parsed = JSON.parse(json) as ExportJsonEnvelope;

  assert.match(parsed.generated_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(parsed.space_id, spaceId);
  assert.equal(parsed.workorder_id, "<EXAMPLE_WORKORDER_EXPORT>");

  // 6 张表都要存在且为数组。
  for (const tbl of [
    "workorders",
    "spaces",
    "space_steps",
    "learned_notes",
    "part_usages",
    "audit_trails",
  ] as const) {
    assert.ok(Array.isArray(parsed.tables[tbl]), `tables.${tbl} must be an array`);
  }

  // workorders / spaces / space_steps / learned_notes / audit_trails 都有 1 行;
  // part_usages 在本 fixture 中没有 consume_part 调用,应为 0 行但仍存在。
  assert.equal(parsed.tables.workorders.length, 1);
  assert.equal(parsed.tables.spaces.length, 1);
  assert.equal(parsed.tables.space_steps.length, 3);
  assert.equal(parsed.tables.learned_notes.length, 1);
  assert.equal(parsed.tables.part_usages.length, 0);
  assert.equal(parsed.tables.audit_trails.length, 1);

  // workorders 行应保留 input_sha256(64 hex)。
  const woRow = parsed.tables.workorders[0].row as Record<string, unknown>;
  assert.equal(typeof woRow.input_sha256, "string");
  assert.match(woRow.input_sha256 as string, /^[a-f0-9]{64}$/);
  assert.equal(woRow.event_id, "<EXAMPLE_EVENT_EXPORT>");
  assert.equal(woRow.priority, "urgent");

  // space_steps 按 seq 顺序:1 / 2 / 3。
  const seqs = parsed.tables.space_steps.map(
    (r) => (r.row as { seq: number }).seq,
  );
  assert.deepEqual(seqs, [1, 2, 3]);

  // audit_trails 含 handOff 记录 + reason 透传。
  const trail = parsed.tables.audit_trails[0].row as Record<string, unknown>;
  assert.equal(trail.action, "handOff");
  assert.equal(trail.reason, "A 类工单现场确认");

  closeDb();
});

test("exportAuditJSON: parsed envelope fields match buildAuditPackage output", async () => {
  const { db, spaceId } = await seedAuditFixture();

  const json = exportAuditJSON(spaceId, db);
  const parsed = JSON.parse(json) as ExportJsonEnvelope;

  // 直接用 src/audit/trail.ts 的 buildAuditPackage 重新校验核心字段:
  // 确保 export 与 trail 模块的口径一致,JSON 可被 buildAuditPackage 重新解析。
  const trailPkg = buildAuditPackage(spaceId, db);

  assert.equal(trailPkg.workorder_id, parsed.workorder_id);
  assert.equal(trailPkg.space_id, parsed.space_id);
  assert.equal(trailPkg.equipment_id, parsed.tables.workorders[0].row.equipment_id);
  assert.equal(trailPkg.input_sha256, parsed.tables.workorders[0].row.input_sha256);
  assert.equal(trailPkg.steps.length, parsed.tables.space_steps.length);
  assert.equal(trailPkg.human_actions.length, parsed.tables.audit_trails.length);
  assert.equal(trailPkg.outcome.status, parsed.tables.spaces[0].row.status);

  // buildAuditPackage 的 state_sequence 应能从 spaces 行的 state_sequence 解析还原。
  const spaceRow = parsed.tables.spaces[0].row as { state_sequence: string; status: string };
  assert.deepEqual(JSON.parse(spaceRow.state_sequence), trailPkg.state_sequence);
  assert.equal(spaceRow.status, trailPkg.outcome.status);

  // trail 的 validateAuditPackage 不应有错误。
  assert.deepEqual(validateAuditPackage(trailPkg), []);

  closeDb();
});

test("exportAuditCSV: emits three sections with header + rows + handOff trail", async () => {
  const { db, spaceId } = await seedAuditFixture();

  const csv = exportAuditCSV(spaceId, db);
  const sections = csv.split(/\r\n\r\n/);

  assert.equal(sections.length, 3, "应有三段 CSV");

  // 第一段:workorders header + 1 行。
  const workorderLines = sections[0].split("\r\n");
  assert.match(workorderLines[0], /^## workorders$/);
  const woHeader = workorderLines[1].split(",");
  for (const col of [
    "workorder_id", "event_id", "equipment_id", "fault_text", "priority",
    "reporter_dept", "source", "source_created_at", "input_sha256", "received_at",
  ]) {
    assert.ok(woHeader.includes(col), `workorders header missing ${col}`);
  }
  assert.equal(workorderLines.length, 3, "workorders: 1 header + 1 行");
  assert.match(workorderLines[2], /^<EXAMPLE_WORKORDER_EXPORT>,/);

  // 第二段:space_steps header + 3 行。
  const stepsLines = sections[1].split("\r\n");
  assert.match(stepsLines[0], /^## space_steps$/);
  const stepsHeader = stepsLines[1].split(",");
  for (const col of ["seq", "tool", "args_hash", "status", "actor", "created_at"]) {
    assert.ok(stepsHeader.includes(col), `space_steps header missing ${col}`);
  }
  assert.equal(stepsLines.length, 5, "space_steps: 1 header + 3 行");
  // seq 列应为 1,2,3。
  assert.equal(stepsLines[2].split(",")[0], "1");
  assert.equal(stepsLines[3].split(",")[0], "2");
  assert.equal(stepsLines[4].split(",")[0], "3");

  // 第三段:audit_trails header + 1 行(含 handOff + reason)。
  const trailLines = sections[2].split("\r\n");
  assert.match(trailLines[0], /^## audit_trails$/);
  const trailHeader = trailLines[1].split(",");
  for (const col of ["action", "actor", "reason", "payload_sha256", "created_at"]) {
    assert.ok(trailHeader.includes(col), `audit_trails header missing ${col}`);
  }
  assert.equal(trailLines.length, 3, "audit_trails: 1 header + 1 行");
  // handOff,actor,reason 三列分别为 handOff / <EXAMPLE_FOREMAN> / A 类工单现场确认
  const trailCols = trailLines[2].split(",");
  assert.equal(trailCols[0], "handOff");
  assert.equal(trailCols[1], "<EXAMPLE_FOREMAN>");
  assert.equal(trailCols[2], "A 类工单现场确认");

  closeDb();
});

test("exportAuditCSV: cell with comma / quote / newline is RFC4180-escaped", () => {
  closeDb();
  const db = getDb(":memory:");
  const now = "2026-02-02T00:00:00.000Z";
  db.prepare(
    `INSERT INTO workorders
       (workorder_id, event_id, equipment_id, fault_text, priority,
        reporter_dept, source, source_created_at, input_sha256, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "<EXAMPLE_WO_ESCAPE>",
    "<EXAMPLE_EVT_ESCAPE>",
    "<EXAMPLE_EQ_X>",
    '样例:包含"双引号"、,逗号、\n换行',
    "high",
    "<EXAMPLE_DEPT>",
    "phone",
    now,
    "b".repeat(64),
    now,
  );
  db.prepare(
    `INSERT INTO spaces
       (space_id, workorder_id, equipment_id, engineer_id, status,
        state_sequence, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'completed', ?, ?, ?)`,
  ).run(
    "<EXAMPLE_SPACE_ESCAPE>",
    "<EXAMPLE_WO_ESCAPE>",
    "<EXAMPLE_EQ_X>",
    "<EXAMPLE_ENG>",
    '["pending","completed"]',
    now,
    now,
  );

  const csv = exportAuditCSV("<EXAMPLE_SPACE_ESCAPE>", db);
  // 含逗号/换行的字段必须被双引号包裹,内部 " 必须 ""。
  // 行末换行在原 fault_text 中,行内应表现为被 "" 包裹并展开成 \n。
  const lines = csv.split("\r\n");
  // workorders header(## 行 + header 行 + 1 行数据)。
  const dataLine = lines[2];
  assert.ok(dataLine.startsWith("<EXAMPLE_WO_ESCAPE>,"), "first col must remain unquoted");
  // 包含逗号 / 双引号的 fault_text 字段应整段被 "..." 包裹;
  // 行内出现的 \n(原始字符串)被保留在引号里,不影响按 \r\n 切分。
  assert.match(dataLine, /"样例:包含""双引号""、,逗号、\n换行"/);

  closeDb();
});

test("exportAuditJSON: unknown space_id throws WOH_TASK_SPACE_NOT_FOUND", () => {
  closeDb();
  const db = getDb(":memory:");

  assert.throws(
    () => exportAuditJSON("<EXAMPLE_SPACE_NONE>", db),
    /WOH_TASK_SPACE_NOT_FOUND/,
  );
  assert.throws(
    () => exportAuditCSV("<EXAMPLE_SPACE_NONE>", db),
    /WOH_TASK_SPACE_NOT_FOUND/,
  );

  closeDb();
});

test.after(() => {
  __resetSpaces();
  closeDb();
});