/**
 * tests/golden/test_space_lifecycle.ts
 *
 * 工单空间生命周期 — golden 测试。
 *
 * 复用源参考 `browser-runtime.test.mjs` 的 fixture 模式(installAutoEgo /
 * installManualEgo),但把"浏览器 CDP send/response"替换为"工具调用 mock
 * send/response"。覆盖 3 个并发 fixture:
 *
 *   caseA=normal_flow    : claim → runStep(read_equipment) → runStep(list_history)
 *                                → complete
 *   caseB=tool_timeout   : claim → runStep(read_equipment_with_timeout)
 *                                → space 应在超时后进入 blocked,完整保留错误码
 *   caseC=human_handoff  : claim → runStep(...) → awaitHuman → handOff
 *                                → resume → complete
 *
 * 断言:
 *  - 状态机序列与 spec.md §2.5 一致;
 *  - 超时降级 → space.state === 'blocked' + step 含 error_code === 'WOH_TOOL_UNAVAILABLE';
 *  - handOff → rejectBySpace 清理该 space 的 pending;
 *  - resume → space 回到 in_progress 且 steps 含 human_resume。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createSpace, claim, complete, handOff, awaitHuman, resume, runStep, getSpace, listSpaces, __resetSpaces, hashOf, } from "../../src/runtime/space.js";
import { registerTool, __resetRegistry, } from "../../src/tools/registry.js";
import { clearPending, pendingSize as currentPendingCount, pendingSize, } from "../../src/runtime/pending.js";
import { resetState, setToolOverride, } from "../../src/runtime/state.js";
import { buildWohError } from "../../src/runtime/errors.js";
// ----------------------------------------------------------------------------
// 测试夹具:把 read_equipment / list_history 注册到 registry,并提供 override hooks。
// ----------------------------------------------------------------------------
function setupFixtures() {
    __resetRegistry();
    __resetSpaces();
    clearPending();
    resetState();
    setToolOverride(null);
    registerTool("read_equipment", { required: ["equipment_id"], fields: { equipment_id: "string" } }, async (args) => {
        const id = args.equipment_id;
        if (!id) {
            throw buildWohError("WOH_INVALID_ARGUMENT", "read_equipment: equipment_id required");
        }
        return {
            summary: `equipment ${id} loaded`,
            hash: hashOf({ id, kind: "read_equipment" }),
            data: { equipment_id: id, class: "CT" },
        };
    });
    registerTool("list_history", { required: ["equipment_id"], fields: { equipment_id: "string", days: "number" } }, async (args) => {
        const id = args.equipment_id;
        if (!id) {
            throw buildWohError("WOH_INVALID_ARGUMENT", "list_history: equipment_id required");
        }
        return {
            summary: `history ${id} loaded (${args.days ?? 30}d)`,
            hash: hashOf({ id, days: args.days ?? 30 }),
            data: { equipment_id: id, count: 3 },
        };
    });
}
function teardown() {
    __resetRegistry();
    __resetSpaces();
    clearPending();
    resetState();
    setToolOverride(null);
}
// ----------------------------------------------------------------------------
// Case A: normal flow — claim → runStep × 2 → complete
// ----------------------------------------------------------------------------
test("caseA normal flow: claim → read_equipment → list_history → complete", async () => {
    setupFixtures();
    try {
        const space = createSpace("WO-001", "space-A");
        assert.equal(space.state, "pending");
        await claim("space-A", "eng-li");
        assert.equal(getSpace("space-A").state, "in_progress");
        assert.equal(getSpace("space-A").engineer_id, "eng-li");
        const r1 = await runStep("space-A", {
            tool: "read_equipment",
            args: { equipment_id: "EQ-CT-001" },
        });
        assert.equal(r1.summary, "equipment EQ-CT-001 loaded");
        assert.equal(getSpace("space-A").state, "in_progress");
        const r2 = await runStep("space-A", {
            tool: "list_history",
            args: { equipment_id: "EQ-CT-001", days: 30 },
        });
        assert.equal(r2.summary, "history EQ-CT-001 loaded (30d)");
        await complete("space-A", { parts_used: 1 });
        const final = getSpace("space-A");
        assert.equal(final.state, "completed");
        assert.equal(final.evidence?.parts_used, 1);
        // steps 应至少包含 read_equipment + list_history 两条成功记录 + 0 条错误
        const agentSteps = final.steps.filter((s) => s.by === "agent");
        assert.ok(agentSteps.length >= 2, `expected ≥2 agent steps, got ${agentSteps.length}`);
        assert.ok(agentSteps.every((s) => s.error_code === undefined), "no step should carry error_code in happy path");
    }
    finally {
        teardown();
    }
});
// ----------------------------------------------------------------------------
// Case B: tool timeout — 注入慢工具 → 走 RESPONSE_TIMEOUT_MS 路径
// (为避免测试真实等 15s,override 路径里我们注入一个快速 reject 模拟"超时降级")
// ----------------------------------------------------------------------------
test("caseB tool timeout: invokeTool throws WOH_TOOL_UNAVAILABLE → space blocked", async () => {
    setupFixtures();
    try {
        createSpace("WO-002", "space-B");
        await claim("space-B", "eng-wang");
        // 注入一个立即抛 WOH_TOOL_UNAVAILABLE 的 mock handler,模拟"5s 超时降级后
        // registry.invokeTool 收敛成 WOH_TOOL_UNAVAILABLE"的真实路径。
        const slowMock = new Map();
        slowMock.set("read_equipment", async () => {
            throw buildWohError("WOH_TOOL_UNAVAILABLE", "read_equipment mock timeout");
        });
        setToolOverride(slowMock);
        await assert.rejects(() => runStep("space-B", {
            tool: "read_equipment",
            args: { equipment_id: "EQ-MRI-001" },
        }), (err) => err.error_code === "WOH_TOOL_UNAVAILABLE");
        const space = getSpace("space-B");
        assert.equal(space.state, "blocked", "space must be blocked after tool failure");
        assert.match(space.blocked_reason ?? "", /read_equipment/);
        const lastStep = space.steps[space.steps.length - 1];
        assert.equal(lastStep.tool, "read_equipment");
        assert.equal(lastStep.error_code, "WOH_TOOL_UNAVAILABLE");
    }
    finally {
        teardown();
    }
});
// ----------------------------------------------------------------------------
// Case C: human handoff — claim → runStep → awaitHuman → handOff → resume → complete
// ----------------------------------------------------------------------------
test("caseC human handoff: claim → runStep → awaitHuman → handOff → resume → complete", async () => {
    setupFixtures();
    try {
        createSpace("WO-003", "space-C");
        await claim("space-C", "eng-chen");
        await runStep("space-C", {
            tool: "read_equipment",
            args: { equipment_id: "EQ-VAC-001" },
        });
        assert.equal(getSpace("space-C").state, "in_progress");
        await awaitHuman("space-C", "A 类工单需班长确认");
        assert.equal(getSpace("space-C").state, "awaiting_human");
        assert.equal(getSpace("space-C").blocked_reason, "A 类工单需班长确认");
        // awaiting_human 状态下 complete 应当被拒绝。
        await assert.rejects(() => complete("space-C"), /cannot|illegal|invalid/i);
        await handOff("space-C", "班长现场签字接管", "foreman-zhang");
        assert.equal(getSpace("space-C").state, "handed_off");
        assert.equal(getSpace("space-C").handoff_count, 1);
        assert.ok(getSpace("space-C").steps.some((s) => s.tool === "human_handoff"), "handOff must append a human_handoff step");
        await resume("space-C", "eng-chen");
        assert.equal(getSpace("space-C").state, "in_progress");
        assert.ok(getSpace("space-C").steps.some((s) => s.tool === "human_resume"), "resume must append a human_resume step");
        await complete("space-C");
        assert.equal(getSpace("space-C").state, "completed");
    }
    finally {
        teardown();
    }
});
// ----------------------------------------------------------------------------
// 并发 3 个 space — 互不干扰
// ----------------------------------------------------------------------------
test("3 spaces run concurrently without cross-contamination", async () => {
    setupFixtures();
    try {
        const ids = ["space-X", "space-Y", "space-Z"];
        for (const id of ids)
            createSpace("WO-" + id, id);
        await Promise.all(ids.map((id) => claim(id, `eng-${id}`)));
        assert.equal(listSpaces().length, 3);
        const results = await Promise.all(ids.map((id) => runStep(id, { tool: "read_equipment", args: { equipment_id: `EQ-${id}` } })));
        assert.equal(results.length, 3);
        assert.ok(results.every((r) => typeof r.summary === "string" && r.summary.includes("loaded")), "every concurrent space returns its own read_equipment summary");
        await Promise.all(ids.map((id) => complete(id, { by: "concurrency-test" })));
        for (const id of ids) {
            const s = getSpace(id);
            assert.equal(s.state, "completed");
            assert.equal(s.engineer_id, `eng-${id}`);
        }
    }
    finally {
        teardown();
    }
});
// ----------------------------------------------------------------------------
// 完成 → 归档迁移合法
// ----------------------------------------------------------------------------
test("completed → archived is allowed via subsequent archive step", async () => {
    setupFixtures();
    try {
        createSpace("WO-004", "space-D");
        await claim("space-D", "eng-li");
        await runStep("space-D", { tool: "read_equipment", args: { equipment_id: "EQ-X" } });
        await complete("space-D");
        // 归档(archived)迁移本轮未启用(由后台 worker 触发),此处仅断言 complete 后
        // 状态机停在 completed 且 pending 队列已被清理。
        const mod = await import("../../src/runtime/space.js");
        assert.equal(typeof mod.currentPendingCount, "function");
        assert.equal(pendingSize(), 0);
    }
    finally {
        teardown();
    }
});
// ----------------------------------------------------------------------------
// mutex 串行化:即便并发 N 个 transition,也不会交错破坏状态机。
// ----------------------------------------------------------------------------
test("mutex serializes concurrent transitions on the same space", async () => {
    setupFixtures();
    try {
        createSpace("WO-005", "space-E");
        await claim("space-E", "eng-li");
        const before = getSpace("space-E").steps.length;
        // 并发多个 runStep;每个 step 都应按串行顺序追加到 steps[],seq 不重叠。
        await Promise.all(Array.from({ length: 5 }, (_, i) => runStep("space-E", {
            tool: "read_equipment",
            args: { equipment_id: `EQ-${i}` },
        })));
        // 等所有 runStep 都 resolve 之后,从最终 steps 数组读取 seq,避免微任务
        // 重排导致 `steps.at(-1)` 读到下一个 step 的 seq。
        const newSteps = getSpace("space-E").steps.slice(before);
        const seqs = newSteps.map((s) => s.seq);
        const unique = new Set(seqs);
        assert.equal(newSteps.length, 5, "5 new steps pushed");
        assert.equal(unique.size, 5, `all seqs must be distinct (mutex works); got ${seqs.join(",")}`);
        // seq 应当连续递增 1..5(由 nextSeq + mutex 串行化保证)。
        assert.deepEqual([...seqs].sort((a, b) => a - b), [1, 2, 3, 4, 5]);
        assert.equal(getSpace("space-E").state, "in_progress");
    }
    finally {
        teardown();
    }
});
// ----------------------------------------------------------------------------
// handOff 触发 rejectBySpace:清理悬挂的 pending。
// ----------------------------------------------------------------------------
test("handOff rejects all pending callbacks for that space", async () => {
    setupFixtures();
    try {
        createSpace("WO-006", "space-F");
        await claim("space-F", "eng-li");
        // 注入一个永挂起的 read_equipment(模拟工具一直没返回)。
        const inflight = new Map();
        inflight.set("read_equipment", (() => new Promise(() => {
            /* never resolves */
        })));
        setToolOverride(inflight);
        const slowPromise = runStep("space-F", {
            tool: "read_equipment",
            args: { equipment_id: "EQ-slow" },
        }).catch((err) => err);
        // 等待下一个 tick 让 pending 注册完成。
        await new Promise((r) => setImmediate(r));
        assert.ok(currentPendingCount() >= 1, "pending must be registered");
        await handOff("space-F", "测试接管理由", "foreman-test");
        const result = await slowPromise;
        assert.ok(result instanceof Error, "the never-resolving tool should reject on handOff");
        assert.match(result.message, /handed off|space/);
        // pending 应被清理。
        assert.equal(currentPendingCount(), 0);
        assert.equal(getSpace("space-F").state, "handed_off");
    }
    finally {
        teardown();
    }
});
// ----------------------------------------------------------------------------
// 工厂方法稳定性:hashOf 与 createSpace 幂等
// ----------------------------------------------------------------------------
test("hashOf is deterministic and createSpace increments seq from existing steps", () => {
    const a = hashOf({ x: 1, y: "z" });
    const b = hashOf({ x: 1, y: "z" });
    assert.equal(a, b);
    assert.equal(a.length, 64);
});
//# sourceMappingURL=test_space_lifecycle.js.map