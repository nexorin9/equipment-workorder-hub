/**
 * sdk/entry golden test
 *
 * 参考 fixture 与断言形状来自：
 * `github_ref/ego-lite/package/ego-browser/src/index.test.mjs`。
 * 参考入口的浏览器依赖在本产品中被替换为同一输入下的
 * taskSpaces/tools/learnings facade；测试仍验证安装、ready 异步契约和
 * 同步 helper 不覆盖这三个可观察行为。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  installWorkorderHubSdk,
  SYNC_HELPERS,
  humanTakeoverLog,
} from "../../src/sdk/entry.js";

const referenceFacadeFixture = {
  taskSpaces: {
    claim: async (_spaceId: string, _engineerId: string) => ({ state: "in_progress" }),
    complete: async (_spaceId: string) => ({ state: "completed" }),
  },
  tools: {
    read_equipment: async (_args: Record<string, unknown>) => ({ summary: "台账" }),
  },
  learnings: {
    loadLearnedContext: async (_equipmentClass: string) => ({ exists: true }),
  },
};

test("install facade keeps the reference namespace shape with workorder names", () => {
  const originalHelp = () => "host help";
  const target: Record<string, unknown> = { help: originalHelp };

  installWorkorderHubSdk(target, { context: referenceFacadeFixture });

  const woh = target.woh as Record<string, Record<string, unknown>>;
  assert.deepEqual(Object.keys(woh), ["taskSpaces", "tools", "learnings"]);
  assert.equal(typeof woh.taskSpaces.claim, "function");
  assert.equal(typeof woh.taskSpaces.complete, "function");
  assert.equal(typeof woh.tools.read_equipment, "function");
  assert.equal(typeof woh.learnings.loadLearnedContext, "function");
  assert.equal(target.help, originalHelp, "同步 helper 不得被 SDK 安装覆盖");
  assert.ok(SYNC_HELPERS.has("help"));
});

test("async facade preserves the ready contract from the reference installer", async () => {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: string[] = [];
  const target: Record<string, unknown> = {};

  installWorkorderHubSdk(target, {
    ready,
    context: {
      taskSpaces: {
        claim: async (spaceId: string, engineerId: string) => {
          calls.push(`${spaceId}:${engineerId}`);
          return { state: "in_progress" };
        },
      },
    },
  });

  const claim = (target.woh as any).taskSpaces.claim("<EXAMPLE_SPACE>", "<EXAMPLE_ENGINEER>");
  assert.equal(typeof claim.then, "function");
  await Promise.resolve();
  assert.deepEqual(calls, [], "ready 未完成前不得调用异步 helper");
  release();
  assert.deepEqual(await claim, { state: "in_progress" });
  assert.deepEqual(calls, ["<EXAMPLE_SPACE>:<EXAMPLE_ENGINEER>"]);
});

test("default cliLog is adapted to humanTakeoverLog and accepts an audit payload", () => {
  const target: Record<string, unknown> = {};
  installWorkorderHubSdk(target);
  const woh = target.woh as { cliLog: (...args: unknown[]) => unknown };
  assert.equal(woh.cliLog, humanTakeoverLog);
  assert.equal(typeof woh.cliLog, "function");
  woh.cliLog({
    space_id: "<EXAMPLE_SPACE>",
    reason: "A 类需班长复核",
    operator: "<EXAMPLE_OPERATOR>",
  });
});
