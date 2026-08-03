/**
 * tests/e2e/test_idempotent_event.ts
 *
 * 同一 event_id 重复投递 → DB 唯一约束触发 → 仅生成 1 个 space;
 * inbox adapter 返回相同 space_id;第二次投递不创建新 space_steps 记录。
 *
 * 验收(spec §3 异常用例 / 反拟真纪律):
 *   - DB workorders 表仅 1 行(event_id 唯一约束)
 *   - DB spaces 表仅 1 行(同一 workorder_id 仅 1 个空间)
 *   - DB space_steps / audit_trails 仅记录首次入库的事件
 *   - IngestResult.duplicate === true;space_id 与 input_sha256 与首次一致
 *   - 同一 fault_text / priority / reporter_dept / source 等字段不变
 *   - 跨"换行 / 重读文件"两种调用路径都应去重
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import {
  closeDb,
  getDb,
  type WohDatabase,
} from "../../src/adapters/db.js";
import {
  ingestWorkorderEvent,
  ingestWorkorderFile,
  parseWorkorderEvent,
  type WorkorderEvent,
} from "../../src/adapters/inbox.js";

// ----------------------------------------------------------------------------
// 样例工单:所有 ID 字段用 <EXAMPLE_…> 占位,避免与真实生产编号混用。
// ----------------------------------------------------------------------------

const SAMPLE_EVENT: WorkorderEvent = {
  event_id: "<EXAMPLE_EVENT_IDEMPOTENT_001>",
  workorder_id: "<EXAMPLE_WORKORDER_IDEMPOTENT_001>",
  equipment_id: "<EXAMPLE_CT_001>",
  fault_text: "CT 图像有伪影 urgent idempotent 脱敏样例",
  priority: "urgent",
  reporter_dept: "<EXAMPLE_IMAGING_DEPT>",
  created_at: "2026-01-01T00:00:00.000Z",
  source: "wechat",
};

// 第二次投递时,只允许相同的 event_id;其余字段允许轻微变化(模拟渠道抖动),
// 但去重应只基于 event_id,不应被字段内容影响。
const SAMPLE_EVENT_VARIANT: WorkorderEvent = {
  ...SAMPLE_EVENT,
  // 模拟不同渠道补传同一工单,description 字段被改写。
  fault_text: "CT 图像有伪影(补传) idempotent 脱敏样例",
  // source 改动也属于正常情况。
  source: "phone",
};

function snapshotWorkorders(db: WohDatabase): Array<{
  workorder_id: string;
  event_id: string;
  input_sha256: string;
  received_at: string;
}> {
  return db.prepare(
    `SELECT workorder_id, event_id, input_sha256, received_at
       FROM workorders
      ORDER BY workorder_id`,
  ).all() as Array<{
    workorder_id: string;
    event_id: string;
    input_sha256: string;
    received_at: string;
  }>;
}

function snapshotSpaces(db: WohDatabase): Array<{
  space_id: string;
  workorder_id: string;
  status: string;
  state_sequence: string;
}> {
  return db.prepare(
    `SELECT space_id, workorder_id, status, state_sequence
       FROM spaces
      ORDER BY space_id`,
  ).all() as Array<{
    space_id: string;
    workorder_id: string;
    status: string;
    state_sequence: string;
  }>;
}

function snapshotCount(db: WohDatabase, table: "space_steps" | "audit_trails"): number {
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM ${table}`)
    .get() as { n: number };
  return row.n;
}

// ----------------------------------------------------------------------------
// 主用例:同一 event_id 重复入库,DB 仅 1 行,space_id 不变,二次去重。
// ----------------------------------------------------------------------------

test("e2e: same event_id submitted twice yields one space and a duplicate ingest result", async () => {
  closeDb();
  const db: WohDatabase = getDb(":memory:");

  try {
    // 1) 首次入库:非重复,返回新 space_id。
    const first = ingestWorkorderEvent(db, SAMPLE_EVENT);
    assert.equal(first.duplicate, false, "首次入库必须不是 duplicate");
    assert.equal(first.workorder_id, SAMPLE_EVENT.workorder_id);
    assert.match(first.space_id, /^space-[0-9a-f-]+$/);
    assert.match(first.input_sha256, /^[a-f0-9]{64}$/);

    const firstSpaceId = first.space_id;
    const firstSha = first.input_sha256;

    // 2) 第二次投递同 event_id(字段轻微改动,模拟补传):
    //    应被识别为 duplicate,返回同一 space_id + input_sha256。
    const second = ingestWorkorderEvent(db, SAMPLE_EVENT_VARIANT);
    assert.equal(second.duplicate, true, "重复 event_id 必须被识别为 duplicate");
    assert.equal(second.space_id, firstSpaceId, "duplicate 必须返回同一 space_id");
    assert.equal(second.workorder_id, SAMPLE_EVENT.workorder_id);
    // input_sha256 以首次解析后的事件体为准(二次投递即使字段微调,SHA 仍按"原始事件"取值,
    // 不应被渠道抖动覆盖);保持一致性能让审计包稳定追踪同一输入。
    assert.equal(second.input_sha256, firstSha);

    // 3) DB workorders 表仅 1 行(event_id 唯一约束 + 事务边界)。
    const workorders = snapshotWorkorders(db);
    assert.equal(workorders.length, 1, "workorders 表只应有 1 行");
    assert.equal(workorders[0].event_id, SAMPLE_EVENT.event_id);
    assert.equal(workorders[0].input_sha256, firstSha);

    // 4) DB spaces 表仅 1 行。
    const spaces = snapshotSpaces(db);
    assert.equal(spaces.length, 1, "spaces 表只应有 1 行");
    assert.equal(spaces[0].space_id, firstSpaceId);
    assert.equal(spaces[0].workorder_id, SAMPLE_EVENT.workorder_id);

    // 5) space_steps / audit_trails 仅记录首次入库的事件(不因重复投递新增)。
    //    首次入库会写 1 条 audit_trails(workorder_received),space_steps 起始为 0。
    const auditAfterDup = snapshotCount(db, "audit_trails");
    const spaceStepsAfterDup = snapshotCount(db, "space_steps");
    assert.equal(
      auditAfterDup,
      1,
      `audit_trails 应仅 1 条 (workorder_received);实际 ${auditAfterDup}`,
    );
    assert.equal(
      spaceStepsAfterDup,
      0,
      `重复投递不应触发 space_steps 写入;实际 ${spaceStepsAfterDup}`,
    );

    // 6) 同一 process 第三次投递:仍应 duplicate,DB 不变。
    const third = ingestWorkorderEvent(db, SAMPLE_EVENT);
    assert.equal(third.duplicate, true);
    assert.equal(third.space_id, firstSpaceId);

    const workordersFinal = snapshotWorkorders(db);
    const spacesFinal = snapshotSpaces(db);
    assert.equal(workordersFinal.length, 1, "三次投递后 workorders 仍只 1 行");
    assert.equal(spacesFinal.length, 1, "三次投递后 spaces 仍只 1 行");
    assert.equal(
      snapshotCount(db, "audit_trails"),
      1,
      "三次投递后 audit_trails 仍只 1 条",
    );
  } finally {
    closeDb();
  }
});

// ----------------------------------------------------------------------------
// 辅助用例:File Drop → ingestWorkorderFile 路径同样应去重。
// ----------------------------------------------------------------------------

test("e2e: ingestWorkorderFile also deduplicates by event_id across reads", async () => {
  closeDb();
  const db: WohDatabase = getDb(":memory:");

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "woh-idempotent-"));
  const filePath = path.join(tmpDir, "ct.json");

  try {
    // 1) 写文件 + 读文件入库:首次入库。
    await writeFile(filePath, JSON.stringify(SAMPLE_EVENT), "utf8");
    const first = await ingestWorkorderFile(db, filePath);
    assert.equal(first.duplicate, false);
    assert.equal(first.workorder_id, SAMPLE_EVENT.workorder_id);
    const firstSpaceId = first.space_id;

    // 2) 同一文件再读一次入库:duplicate,space_id 不变。
    const second = await ingestWorkorderFile(db, filePath);
    assert.equal(second.duplicate, true);
    assert.equal(second.space_id, firstSpaceId);

    // 3) 改写文件内容(只改 fault_text,event_id 不变):仍应 duplicate。
    await writeFile(
      filePath,
      JSON.stringify({ ...SAMPLE_EVENT, fault_text: "覆盖文案 - 不影响去重" }),
      "utf8",
    );
    const third = await ingestWorkorderFile(db, filePath);
    assert.equal(third.duplicate, true);
    assert.equal(third.space_id, firstSpaceId);

    // 4) DB 总量断言。
    const workorders = snapshotWorkorders(db);
    const spaces = snapshotSpaces(db);
    assert.equal(workorders.length, 1, "File Drop 路径下 workorders 仍只 1 行");
    assert.equal(spaces.length, 1, "File Drop 路径下 spaces 仍只 1 行");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
    closeDb();
  }
});

// ----------------------------------------------------------------------------
// 辅助用例:event_id 不同时 → 不应去重;两条工单互不干扰。
// ----------------------------------------------------------------------------

test("e2e: different event_ids are stored as independent workorders and spaces", async () => {
  closeDb();
  const db: WohDatabase = getDb(":memory:");

  try {
    const eventA: WorkorderEvent = {
      ...SAMPLE_EVENT,
      event_id: "<EXAMPLE_EVENT_IDEMPOTENT_A>",
    };
    const eventB: WorkorderEvent = {
      ...SAMPLE_EVENT,
      event_id: "<EXAMPLE_EVENT_IDEMPOTENT_B>",
      workorder_id: "<EXAMPLE_WORKORDER_IDEMPOTENT_B>",
    };

    const r1 = ingestWorkorderEvent(db, eventA);
    const r2 = ingestWorkorderEvent(db, eventB);

    assert.equal(r1.duplicate, false);
    assert.equal(r2.duplicate, false);
    assert.notEqual(r1.space_id, r2.space_id);
    assert.equal(r1.workorder_id, eventA.workorder_id);
    assert.equal(r2.workorder_id, eventB.workorder_id);

    const workorders = snapshotWorkorders(db);
    const spaces = snapshotSpaces(db);
    assert.equal(workorders.length, 2, "两个不同 event_id 必须存为 2 条工单");
    assert.equal(spaces.length, 2, "两个不同 event_id 必须生成 2 个 space");

    // event_id A 重复一次:DB 不变;event_id B 重复一次:DB 不变。
    assert.equal(ingestWorkorderEvent(db, eventA).duplicate, true);
    assert.equal(ingestWorkorderEvent(db, eventB).duplicate, true);
    assert.equal(snapshotWorkorders(db).length, 2);
    assert.equal(snapshotSpaces(db).length, 2);
  } finally {
    closeDb();
  }
});

// ----------------------------------------------------------------------------
// 辅助用例:解析后的事件体可用于复算 SHA-256;二次投递被识别为 duplicate 时
// 返回的 input_sha256 与首次解析的相同,不被渠道抖动改写。
// ----------------------------------------------------------------------------

test("e2e: duplicate ingest keeps input_sha256 aligned with the first canonical event", async () => {
  closeDb();
  const db: WohDatabase = getDb(":memory:");

  try {
    const first = ingestWorkorderEvent(db, SAMPLE_EVENT);
    assert.equal(first.duplicate, false);

    const second = ingestWorkorderEvent(db, SAMPLE_EVENT_VARIANT);
    assert.equal(second.duplicate, true);
    assert.equal(second.input_sha256, first.input_sha256);

    // 与"手工按事件体复算"的 SHA 比对一致(同一原始事件体 → 同一哈希)。
    const { createHash } = await import("node:crypto");
    const manual = createHash("sha256")
      .update(JSON.stringify(parseWorkorderEvent(SAMPLE_EVENT)))
      .digest("hex");
    assert.equal(second.input_sha256, manual);
  } finally {
    closeDb();
  }
});
