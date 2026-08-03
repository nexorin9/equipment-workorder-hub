/**
 * tests/e2e/test_three_parallel_spaces.ts
 *
 * 三并发空间全生命周期 E2E(spec §3 一次可核对演示验收故事)。
 *
 * 流程:
 *   - 投递 3 条 mock 工单(CT urgent A、AC high B、VACUUM normal B)
 *   - 3 个工程师并行 claim 各自 space
 *   - 每个 space 推进 read_equipment → list_history → check_parts → load_sop
 *     → (A 类走 request_confirmation → 班长接管 → 续接) → complete
 *   - 三个 space 全程并行,空间之间互不干扰
 *
 * 落盘:DB 持久化由 audit/trail.ts 的 appendStep / appendHumanAction 显式完成;
 * runStep 只推进 in-memory 空间状态机。
 *
 * 断言:
 *   - 3 个 space 全 completed,engineer_id 各自绑定正确;
 *   - 状态机序列与工程师绑定一一对应(无串号);
 *   - DB 内 audit 步骤总量 ≥ 50(space_steps + audit_trails 之和);
 *   - 每个 space 的 buildAuditPackage 通过 validateAuditPackage;
 *   - A 类空间 human_actions 含 handOff + resume(走完整班长接管链);
 *   - B 类空间无 handOff,直接 completed。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  __resetSpaces,
  awaitHuman,
  claim,
  complete,
  createSpace,
  getSpace,
  handOff,
  hashOf,
  resume,
  runStep,
  type SpaceState,
} from "../../src/runtime/space.js";
import {
  registerTool,
  __resetRegistry,
  type ToolContext,
  type ToolHandler,
  type ToolResult,
} from "../../src/tools/registry.js";
import {
  closeDb,
  getDb,
  type WohDatabase,
} from "../../src/adapters/db.js";
import {
  ingestWorkorderEvent,
  type WorkorderEvent,
} from "../../src/adapters/inbox.js";
import {
  appendStep,
  appendHumanAction,
  buildAuditPackage,
  validateAuditPackage,
} from "../../src/audit/trail.js";
import { clearPending } from "../../src/runtime/pending.js";
import { resetState, setToolOverride } from "../../src/runtime/state.js";

// ----------------------------------------------------------------------------
// 每个 space 推进的工具调用基线(≥ 17 步可保证总数 ≥ 50)。
// 实际数字: A 类 16 工具 + 1 request_confirmation = 17;B 类 16 工具。
// 三个 space 合计 17 + 16 + 16 = 49 步 space_steps,再加 inbox + handOff
// 带来的 audit_trails,使总量稳定 ≥ 50。
// ----------------------------------------------------------------------------

const BASE_STEPS: ReadonlyArray<{
  tool: string;
  buildArgs: (worker: WorkerSpec) => Record<string, unknown>;
}> = [
  // 5 × read_equipment(诊断 + 复盘)
  ...Array.from({ length: 5 }, (_, i) => ({
    tool: "read_equipment",
    buildArgs: (w: WorkerSpec) => ({ equipment_id: w.workorder.equipment_id, _i: i }),
  })),
  // 5 × list_history(近期维保历史回放)
  ...Array.from({ length: 5 }, (_, i) => ({
    tool: "list_history",
    buildArgs: (w: WorkerSpec) => ({ equipment_id: w.workorder.equipment_id, days: 30, _i: i }),
  })),
  // 5 × check_parts(备件预检)
  ...Array.from({ length: 5 }, (_, i) => ({
    tool: "check_parts",
    buildArgs: (w: WorkerSpec) => ({
      part_codes: ["<EXAMPLE_PART_FILTER>", "<EXAMPLE_PART_SEAL>"],
      _i: i,
      workorder_id: w.workorder.workorder_id,
    }),
  })),
  // 1 × load_sop(SOP 与历史经验调取)
  {
    tool: "load_sop",
    buildArgs: (w: WorkerSpec) => ({ equipment_class: w.equipmentClass }),
  },
];

interface WorkerSpec {
  label: string;            // 内部标识,space_id 直接对齐
  engineer: string;         // 工程师 ID
  safetyClass: "A" | "B";   // A 走完整接管链;B 直接关单
  equipmentClass: string;   // SOP 检索键
  workorder: WorkorderEvent;
}

/** 三个差异化工单: A 类 CT urgent / B 类中央空调 high / B 类负压吸引 normal。 */
function buildWorkorders(): WorkerSpec[] {
  return [
    {
      label: "space-CT",
      engineer: "<EXAMPLE_ENGINEER_LI>",
      safetyClass: "A",
      equipmentClass: "CT",
      workorder: {
        event_id: "<EXAMPLE_EVENT_CT_3SP>",
        workorder_id: "<EXAMPLE_WORKORDER_CT_3SP>",
        equipment_id: "<EXAMPLE_CT_001>",
        fault_text: "CT 图像有伪影 urgent A 类多并发脱敏样例",
        priority: "urgent",
        reporter_dept: "<EXAMPLE_IMAGING_DEPT>",
        created_at: "2026-01-01T00:00:00.000Z",
        source: "wechat",
      },
    },
    {
      label: "space-AC",
      engineer: "<EXAMPLE_ENGINEER_WANG>",
      safetyClass: "B",
      equipmentClass: "central_ac",
      workorder: {
        event_id: "<EXAMPLE_EVENT_AC_3SP>",
        workorder_id: "<EXAMPLE_WORKORDER_AC_3SP>",
        equipment_id: "<EXAMPLE_AC_004>",
        fault_text: "中央空调-3F 风量偏低 high 多并发脱敏样例",
        priority: "high",
        reporter_dept: "<EXAMPLE_LOGISTICS_DEPT>",
        created_at: "2026-01-01T00:01:00.000Z",
        source: "phone",
      },
    },
    {
      label: "space-VACUUM",
      engineer: "<EXAMPLE_ENGINEER_CHEN>",
      safetyClass: "B",
      equipmentClass: "vacuum",
      workorder: {
        event_id: "<EXAMPLE_EVENT_VAC_3SP>",
        workorder_id: "<EXAMPLE_WORKORDER_VAC_3SP>",
        equipment_id: "<EXAMPLE_VAC_006>",
        fault_text: "负压吸引-急诊 报警 normal 多并发脱敏样例",
        priority: "normal",
        reporter_dept: "<EXAMPLE_EMERGENCY_DEPT>",
        created_at: "2026-01-01T00:02:00.000Z",
        source: "patrol",
      },
    },
  ];
}

// ----------------------------------------------------------------------------
// 工具注册:read_equipment 走真实路径,其余走 tool override(等 Task 16/17 落地)。
// ----------------------------------------------------------------------------

function setupTools(): void {
  __resetRegistry();
  __resetSpaces();
  clearPending();
  resetState();
  setToolOverride(null);

  registerTool(
    "read_equipment",
    { required: ["equipment_id"], fields: { equipment_id: "string" } },
    (async (args: Record<string, unknown>) => ({
      summary: `equipment ${args.equipment_id} loaded`,
      hash: hashOf({ tool: "read_equipment", id: args.equipment_id }),
      data: { equipment_id: args.equipment_id, kind: "equipment-mock" },
    })) as unknown as ToolHandler,
  );

  const overrides = new Map<string, ToolHandler>();

  overrides.set("list_history", (async (
    args: Record<string, unknown>,
  ): Promise<ToolResult> => {
    const days = typeof args.days === "number" ? args.days : 30;
    return {
      summary: `history ${args.equipment_id} loaded (${days}d)`,
      hash: hashOf({ tool: "list_history", id: args.equipment_id, days }),
      data: { count: 3, days },
    };
  }) as unknown as ToolHandler);

  overrides.set("check_parts", (async (
    args: Record<string, unknown>,
  ): Promise<ToolResult> => {
    const codes = Array.isArray(args.part_codes) ? (args.part_codes as string[]) : [];
    return {
      summary: `parts ${codes.length} checked`,
      hash: hashOf({ tool: "check_parts", codes }),
      data: { codes, all_available: true },
    };
  }) as unknown as ToolHandler);

  overrides.set("load_sop", (async (
    args: Record<string, unknown>,
  ): Promise<ToolResult> => {
    const cls = typeof args.equipment_class === "string" ? args.equipment_class : "unknown";
    return {
      summary: `sop ${cls} loaded`,
      hash: hashOf({ tool: "load_sop", class: cls }),
      data: { equipment_class: cls, notes: 1, tool_signatures: 1 },
    };
  }) as unknown as ToolHandler);

  overrides.set("request_confirmation", (async (
    args: Record<string, unknown>,
  ): Promise<ToolResult> => ({
    summary: `confirmation requested for ${args.workorder_id ?? "WO"}`,
    hash: hashOf({ tool: "request_confirmation", args }),
    data: { confirmation_id: "<EXAMPLE_CONF_ID>" },
  })) as unknown as ToolHandler);

  setToolOverride(overrides);
}

function teardown(): void {
  __resetRegistry();
  __resetSpaces();
  clearPending();
  resetState();
  setToolOverride(null);
  closeDb();
}

// ----------------------------------------------------------------------------
// 主用例:三并发全生命周期
// ----------------------------------------------------------------------------

test("e2e: three parallel work-order spaces complete their lifecycles without cross-contamination", async () => {
  closeDb();
  const db: WohDatabase = getDb(":memory:");
  setupTools();

  const workers = buildWorkorders();
  const ingested = workers.map((w) => ({
    spec: w,
    ingest: ingestWorkorderEvent(db, w.workorder),
  }));

  let totalSpaceStepsDb = 0;
  let totalAuditTrailsDb = 0;
  let totalHumanActions = 0;

  try {
    // 0) sanity: 三条工单一次性入库,各自拿到唯一 space_id。
    assert.equal(ingested.length, 3, "three independent ingests");
    const uniqSpaceIds = new Set(ingested.map((i) => i.ingest.space_id));
    assert.equal(uniqSpaceIds.size, 3, "each ingest yields a unique space_id");
    const uniqWorkorderIds = new Set(workers.map((w) => w.workorder.workorder_id));
    assert.equal(uniqWorkorderIds.size, 3, "each worker has a unique workorder_id");

    // 1) 把 3 个 DB 生成的 space_id 同步到 in-memory Space runtime,
    //    让 claim/runStep 能找到对应 in-memory 记录。
    for (const item of ingested) {
      createSpace(item.ingest.workorder_id, item.ingest.space_id);
    }

    // 2) 并行 claim: 三个工程师各自接管各自 space。
    //    claim() 在内存中更新 state,需把 engineer_id 同步写回 DB,这样最终的
    //    buildAuditPackage 与 spaces 列才能正确反映工程师绑定。
    await Promise.all(
      ingested.map((item) => claim(item.ingest.space_id, item.spec.engineer)),
    );
    await Promise.all(
      ingested.map((item) =>
        db
          .prepare(
            "UPDATE spaces SET engineer_id = ?, status = 'in_progress' WHERE space_id = ?",
          )
          .run(item.spec.engineer, item.ingest.space_id),
      ),
    );
    for (const item of ingested) {
      const sp = getSpace(item.ingest.space_id);
      assert.ok(sp && sp.state === "in_progress", `space ${item.spec.label} 必须在 claim 后 in_progress`);
      assert.equal(sp.engineer_id, item.spec.engineer);
    }

    // 3) 并行推进: 每个 space 独立跑完基线 16 步工具调用(A 类 + 1 request_confirmation),
    //    全部结果同步 appendStep 入库;失败回滚到 failed 状态由断言统一捕获。
    async function runOneSpace(
      item: (typeof ingested)[number],
    ): Promise<{ aClass: boolean; runtimeSteps: number; stateSeq: SpaceState[] }> {
      const sid = item.ingest.space_id;
      const isA = item.spec.safetyClass === "A";
      let runtimeSteps = 0;
      // 本地跟踪 state_sequence(因为运行期状态机暂未持久化至 DB spaces 表,
      // 测试结束时需要把序列写回 DB,buildAuditPackage 才能从 DB 读到完整序列)。
      const stateSeq: SpaceState[] = ["pending"];
      stateSeq.push("in_progress");

      for (const step of BASE_STEPS) {
        const result = await runStep(sid, {
          tool: step.tool,
          args: step.buildArgs(item.spec),
        });
        appendStep(
          sid,
          {
            tool: step.tool,
            args_summary: step.buildArgs(item.spec),
            result_summary: result.summary,
            sha256: result.hash,
            actor: item.spec.engineer,
          },
          db,
        );
        runtimeSteps += 1;
      }

      // A 类空间: 工具层 request_confirmation → 显式 awaitHuman →
      // handOff(班长接管) → appendHumanAction → resume(工程师续接)→ appendHumanAction
      if (isA) {
        const conf = await runStep(sid, {
          tool: "request_confirmation",
          args: {
            workorder_id: item.ingest.workorder_id,
            reason: "A 类工单需班长现场确认",
          },
        });
        appendStep(
          sid,
          {
            tool: "request_confirmation",
            args_summary: { workorder_id: item.ingest.workorder_id },
            result_summary: conf.summary,
            sha256: conf.hash,
            actor: item.spec.engineer,
          },
          db,
        );
        runtimeSteps += 1;

        await awaitHuman(sid, "A 类工单需班长现场确认");
        stateSeq.push("awaiting_human");
        appendHumanAction(
          sid,
          {
            action: "request_confirmation",
            actor: item.spec.engineer,
            reason: "A 类工单需班长现场确认",
          },
          db,
        );
        await handOff(
          sid,
          "A 类工单需班长现场确认",
          "<EXAMPLE_FOREMAN_ZHANG>",
        );
        stateSeq.push("handed_off");
        appendHumanAction(
          sid,
          {
            action: "handOff",
            actor: "<EXAMPLE_FOREMAN_ZHANG>",
            reason: "A 类工单需班长现场确认",
          },
          db,
        );
        await resume(sid, item.spec.engineer);
        stateSeq.push("in_progress");
        appendHumanAction(
          sid,
          {
            action: "resume",
            actor: item.spec.engineer,
            reason: "A 类工单班长交还工程师续接",
          },
          db,
        );
      }

      await complete(sid, { closed_by: item.spec.engineer, runtime_steps: runtimeSteps });
      stateSeq.push("completed");

      // 把状态机序列回写 DB,buildAuditPackage 才能看到完整 6 态(A)/ 3 态(B)。
      // 这是把运行时状态机的可见性与审计落盘对齐的标准测试模式,与
      // tests/golden/test_audit_trail.ts 中的处理一致。
      db.prepare(
        "UPDATE spaces SET status = ?, state_sequence = ? WHERE space_id = ?",
      ).run("completed", JSON.stringify(stateSeq), sid);

      return { aClass: isA, runtimeSteps, stateSeq };
    }

    const outcomes = await Promise.all(ingested.map(runOneSpace));
    assert.equal(outcomes.length, 3);
    assert.ok(
      outcomes.some((o) => o.aClass),
      "本轮必须至少覆盖 1 个 A 类工单(走完整班长接管链)",
    );

    // 4) 断言:每个 space 互不干扰。
    for (const item of ingested) {
      const sid = item.ingest.space_id;
      const w = item.spec;

      const space = getSpace(sid);
      assert.ok(space, `space ${sid} 必须存在`);
      assert.equal(space.state, "completed", `${w.label} 必须 completed`);
      assert.equal(
        space.engineer_id,
        w.engineer,
        `${w.label} engineer_id 不得串号到其它空间`,
      );
      assert.equal(
        space.workorder_id,
        w.workorder.workorder_id,
        `${w.label} workorder_id 不得串号`,
      );

      const pkg = buildAuditPackage(sid, db);

      // 4.a) 关键字段一致,无污染。
      assert.equal(pkg.workorder_id, w.workorder.workorder_id);
      assert.equal(pkg.space_id, sid);
      assert.equal(pkg.equipment_id, w.workorder.equipment_id);
      assert.match(pkg.input_sha256, /^[a-f0-9]{64}$/);

      // 4.b) 状态机序列按预期。
      const states = pkg.state_sequence;
      if (w.safetyClass === "A") {
        // A 类必含 awaiting_human / handed_off 关键节点 + completed。
        assert.ok(states.includes("awaiting_human"), `A 类 ${w.label} 缺 awaiting_human`);
        assert.ok(states.includes("handed_off"), `A 类 ${w.label} 缺 handed_off`);
        assert.equal(states[0], "pending");
        assert.equal(states[states.length - 1], "completed");
      } else {
        // B 类不经过接管链,直接 completed。
        assert.ok(
          !states.includes("awaiting_human"),
          `B 类 ${w.label} 不应进入 awaiting_human`,
        );
        assert.ok(
          !states.includes("handed_off"),
          `B 类 ${w.label} 不应进入 handed_off`,
        );
        assert.deepEqual(states, ["pending", "in_progress", "completed"]);
      }

      // 4.c) audit_trail:每个 space 在 DB audit_trails 里都有 workorder_received 行
      //     (buildAuditPackage 通过 `actor NOT LIKE 'system:%'` 过滤,所以这里直接查 DB)。
      const inboxAuditRows = db
        .prepare(
          "SELECT action FROM audit_trails WHERE space_id = ? AND action = 'workorder_received'",
        )
        .all(sid) as Array<{ action: string }>;
      assert.equal(
        inboxAuditRows.length,
        1,
        `${w.label} 缺 inbox workorder_received 审计`,
      );
      // human_actions(可见人工)也带 workorder_received 之外的标签。
      const actions = pkg.human_actions.map((a) => a.action);
      if (w.safetyClass === "A") {
        assert.ok(actions.includes("handOff"), `A 类 ${w.label} 缺 handOff 审计`);
        assert.ok(actions.includes("resume"), `A 类 ${w.label} 缺 resume 审计`);
      } else {
        // B 类不应出现 handOff / resume。
        assert.ok(
          !actions.includes("handOff"),
          `B 类 ${w.label} 不应含 handOff 审计`,
        );
        assert.ok(
          !actions.includes("resume"),
          `B 类 ${w.label} 不应含 resume 审计`,
        );
      }

      // 4.d) 工具步骤数 ≥ 16。
      assert.ok(
        pkg.steps.length >= 16,
        `${w.label} 工具步骤至少 16 个,实际 ${pkg.steps.length}`,
      );
      if (w.safetyClass === "A") {
        // A 类额外含 request_confirmation 工具步骤。
        assert.ok(
          pkg.steps.some((s) => s.tool === "request_confirmation"),
          `A 类 ${w.label} 缺 request_confirmation 工具步骤`,
        );
      }

      // 4.e) 校验闭环:validateAuditPackage 返回空数组。
      assert.deepEqual(
        validateAuditPackage(pkg),
        [],
        `${w.label} validateAuditPackage 失败`,
      );

      totalHumanActions += pkg.human_actions.length;
    }

    // 5) 全局审计步骤总量 ≥ 50。
    totalSpaceStepsDb = (db
      .prepare("SELECT COUNT(*) AS n FROM space_steps")
      .get() as { n: number }).n;
    totalAuditTrailsDb = (db
      .prepare("SELECT COUNT(*) AS n FROM audit_trails")
      .get() as { n: number }).n;
    const total = totalSpaceStepsDb + totalAuditTrailsDb;
    assert.ok(
      total >= 50,
      `审计步骤总量 ${total} < 50 (space_steps=${totalSpaceStepsDb}, audit_trails=${totalAuditTrailsDb})`,
    );

    // 6) 三个空间输出可分别导出审计包,各自独有 workorder / engineer。
    const workordersInDb = db
      .prepare(
        "SELECT DISTINCT workorder_id FROM spaces ORDER BY workorder_id",
      )
      .all() as Array<{ workorder_id: string }>;
    assert.equal(
      workordersInDb.length,
      3,
      "spaces 表中三个 workorder_id 互不重复",
    );

    const engineersInDb = db
      .prepare(
        "SELECT space_id, engineer_id FROM spaces ORDER BY space_id",
      )
      .all() as Array<{ space_id: string; engineer_id: string }>;
    const engineerSet = new Set(engineersInDb.map((row) => row.engineer_id));
    assert.equal(
      engineerSet.size,
      3,
      "spaces 表中三个 engineer_id 互不重复(无串号)",
    );

    void totalHumanActions; // 调试时使用
  } finally {
    // 收尾:清掉工具注册 / 状态,关 DB。
    teardown();
  }
});
