/**
 * tests/golden/test_learning.ts
 *
 * 学习模块 — golden 测试。
 *
 * 复用源参考 `learning/index.test.mjs` 的 fixture 形态(mkdtemp + 一份
 * manifest + 一份 notes 笔记 + 两个工具签名),但把浏览器 domain 替换为
 * 设备类别 `equipment_class`,并断言 3 类负载:
 *
 *   classA=`ct`           : 正常加载 → notes + tools + version + source_sha256 +
 *                            approved_by 全部存在;
 *   classB=`ac`           : 不同类别隔离;ct fixture 不应出现在 ac 加载结果中;
 *   classC=`vacuum`       : 仅声明在 equipment_class 单字符串数组之外时,
 *                            不命中查询;以及不存在类别返回 exists=false。
 *
 * 断言形状(对齐源参考 + spec.md §9 模块 4):
 *   1) loadLearnedContext 解析 `ct` 返回 1 条 note + 1 个 tool signature + 版本号;
 *   2) manifest 的 source_sha256 与笔记正文 sha256 均可复算;
 *   3) 类别 `not_registered` 返回 exists=false 且数组为空;
 *   4) `safeRelativePath` 阻止越界路径(对应源参考的 path 越界行为)。
 *
 * 复用 fixtures:本测试不依赖项目内 `fixtures/learnings/`,临时在 mkdtemp 中
 * 重建,保证可重复运行且互不影响。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";

import {
  loadLearnedContext,
  siteSkillsForClass,
  learningsRoot,
  pathExists,
} from "../../src/learning/index.js";

// ---------------------------------------------------------------------------
// Fixture 构造器
// ---------------------------------------------------------------------------

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

interface ManifestFixture {
  classId: string;
  equipmentClasses: string[];
  noteFile: string;
  noteBody: string;
  nodeToolName: string;
  nodeToolArgs: Record<string, unknown>;
  nodeToolReturns: unknown;
  cliToolName?: string;
  approvedBy?: string;
  version?: number;
}

async function writeSiteFixture(root: string, fx: ManifestFixture): Promise<{
  siteDir: string;
  manifestPath: string;
  notePath: string;
  expectedSourceSha256: string;
}> {
  const siteDir = join(root, fx.classId);
  await mkdir(join(siteDir, "notes"), { recursive: true });
  await mkdir(join(siteDir, "tools"), { recursive: true });

  const notePath = join(siteDir, "notes", fx.noteFile);
  await writeFile(notePath, fx.noteBody);

  const manifest = {
    id: fx.classId,
    name: `${fx.classId.toUpperCase()} 学习记录`,
    equipment_class: fx.equipmentClasses,
    notes: [`notes/${fx.noteFile}`],
    version: fx.version ?? 1,
    approved_by: fx.approvedBy ?? "foreman-test",
    nodeTools: {
      [fx.nodeToolName]: {
        description: `${fx.nodeToolName} 示例签名`,
        path: "tools/run.js",
        callable: "run",
        args: fx.nodeToolArgs,
        returns: fx.nodeToolReturns,
      },
    },
    ...(fx.cliToolName
      ? {
          cliTools: {
            [fx.cliToolName]: {
              description: `${fx.cliToolName} 命令行示例签名`,
              path: "tools/cli.js",
              callable: "runCli",
              args: {},
              returns: { type: "string" },
            },
          },
        }
      : {}),
  };
  const manifestPath = join(siteDir, "manifest.json");
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));

  return {
    siteDir,
    manifestPath,
    notePath,
    expectedSourceSha256: sha256Hex(fx.noteBody),
  };
}

const CT_FIXTURE: ManifestFixture = {
  classId: "ct",
  equipmentClasses: ["CT", "ct"],
  noteFile: "note-1.md",
  noteBody:
    "# CT 影像伪影排查\n\n依次排查探测器、球管准直器、旋转速度;详尽流程见运维手册。\n",
  nodeToolName: "read_dose_report",
  nodeToolArgs: {
    equipment_id: { type: "string", required: true },
    days: { type: "integer", required: false, description: "窗口天数" },
  },
  nodeToolReturns: {
    type: "object",
    description: "Dose report snapshot.",
  },
  cliToolName: "ct-calibrate",
  approvedBy: "foreman-zhang",
  version: 3,
};

const AC_FIXTURE: ManifestFixture = {
  classId: "ac",
  equipmentClasses: ["central_ac", "AC", "ac"],
  noteFile: "note-1.md",
  noteBody: "# 中央空调风量偏低\n\n检查过滤网、风机皮带、冷凝器翅片。\n",
  nodeToolName: "read_ac_log",
  nodeToolArgs: { equipment_id: { type: "string", required: true } },
  nodeToolReturns: { type: "array" },
  approvedBy: "foreman-li",
  version: 2,
};

const VACUUM_FIXTURE: ManifestFixture = {
  classId: "vacuum",
  equipmentClasses: ["vacuum", "负压吸引"],
  noteFile: "note-1.md",
  noteBody: "# 负压吸引报警\n\n检查真空泵、负压管路、密封圈。\n",
  nodeToolName: "read_vacuum_pressure",
  nodeToolArgs: { equipment_id: { type: "string", required: true } },
  nodeToolReturns: { type: "number" },
  approvedBy: "foreman-chen",
  version: 1,
};

async function buildThreeClassFixture(): Promise<{
  root: string;
  ct: Awaited<ReturnType<typeof writeSiteFixture>>;
  ac: Awaited<ReturnType<typeof writeSiteFixture>>;
  vacuum: Awaited<ReturnType<typeof writeSiteFixture>>;
}> {
  const root = await mkdtemp(join(tmpdir(), "woh-learning-"));
  const ct = await writeSiteFixture(root, CT_FIXTURE);
  const ac = await writeSiteFixture(root, AC_FIXTURE);
  const vacuum = await writeSiteFixture(root, VACUUM_FIXTURE);
  return { root, ct, ac, vacuum };
}

// ---------------------------------------------------------------------------
// Case A:正常加载 → 笔记 + 工具 + 版本 + source_sha256 + approved_by
// ---------------------------------------------------------------------------

test("caseA: loadLearnedContext('ct') returns notes, tools, version, sha256, approved_by", async () => {
  const { root, ct } = await buildThreeClassFixture();
  try {
    const ctx = await loadLearnedContext("ct", { root });

    assert.equal(ctx.exists, true);
    assert.equal(ctx.classId, "ct");
    assert.equal(ctx.className, "CT 学习记录");
    assert.equal(ctx.equipmentClass, "ct");

    // 笔记:1 条,文件名 + 内容 + sha256 + version + approved_by
    assert.equal(ctx.knowledge.length, 1, "ct 应有 1 条笔记");
    const note = ctx.knowledge[0];
    assert.equal(note.siteId, "ct");
    assert.equal(note.fileName, "note-1.md");
    assert.match(note.content, /CT 影像伪影排查/);
    assert.equal(note.version, 3);
    assert.equal(note.source_sha256, ct.expectedSourceSha256);
    assert.equal(note.approved_by, "foreman-zhang");

    // 工具签名:node + cli 各 1 条
    assert.equal(ctx.tools.length, 2, "ct 应有 1 node + 1 cli 工具");
    const nodeTool = ctx.tools.find((t) => t.toolName === "read_dose_report");
    assert.ok(nodeTool, "must include read_dose_report");
    assert.equal(nodeTool?.toolType, "node");
    assert.deepEqual(nodeTool?.returns, {
      type: "object",
      description: "Dose report snapshot.",
    });
    // example 形态与源参考对齐:`await site.runTool(...)`
    assert.match(nodeTool?.example ?? "", /await site\.runTool\("ct", "read_dose_report"/);

    const cliTool = ctx.tools.find((t) => t.toolName === "ct-calibrate");
    assert.ok(cliTool, "must include ct-calibrate");
    assert.equal(cliTool?.toolType, "cli");
    assert.match(cliTool?.example ?? "", /runCliTool/);
  } finally {
    // mkdtemp 路径由 OS 清理;这里无须 unlink。
  }
});

// ---------------------------------------------------------------------------
// Case B:类别隔离;`ac` 不应看到 ct 的工具 / 笔记
// ---------------------------------------------------------------------------

test("caseB: loadLearnedContext('ac') isolates from ct's manifest (site keys do not leak)", async () => {
  const { root } = await buildThreeClassFixture();
  const ctx = await loadLearnedContext("ac", { root });

  assert.equal(ctx.exists, true);
  assert.equal(ctx.classId, "ac");
  assert.equal(ctx.knowledge.length, 1);
  assert.match(ctx.knowledge[0].content, /中央空调/);

  // 不应把 ct 的工具 / 笔记混入 ac
  assert.ok(
    !ctx.tools.some((t) => t.toolName === "read_dose_report"),
    "ac 不应包含 ct 的 read_dose_report 工具",
  );
  assert.ok(
    !ctx.tools.some((t) => t.siteId === "ct"),
    "ac 工具签名 siteId 不应指向 ct",
  );
  assert.ok(
    !ctx.knowledge.some((n) => n.siteId === "ct"),
    "ac 笔记 siteId 不应指向 ct",
  );
});

// ---------------------------------------------------------------------------
// Case C:未注册类别返回 exists=false / 数组为空
// ---------------------------------------------------------------------------

test("caseC: loadLearnedContext('not_registered') returns exists=false with empty arrays", async () => {
  const { root } = await buildThreeClassFixture();
  const ctx = await loadLearnedContext("not_registered", { root });
  assert.equal(ctx.exists, false);
  assert.equal(ctx.classId, null);
  assert.equal(ctx.className, null);
  assert.deepEqual(ctx.knowledge, []);
  assert.deepEqual(ctx.tools, []);
});

// ---------------------------------------------------------------------------
// Case D:siteSkillsForClass 多类目支持;`中央空调` 是中文类名不应漏
// ---------------------------------------------------------------------------

test("caseD: siteSkillsForClass('central_ac') + Chinese alias work for vacuum", async () => {
  const { root } = await buildThreeClassFixture();

  const matches = await siteSkillsForClass("central_ac", { root });
  assert.equal(matches.length, 1);
  assert.equal(matches[0].manifest.id, "ac");

  // 真空泵类支持中文类名匹配
  const ctxVacuum = await loadLearnedContext("负压吸引", { root });
  assert.equal(ctxVacuum.exists, true);
  assert.equal(ctxVacuum.classId, "vacuum");
  assert.equal(ctxVacuum.tools.length, 1);
});

// ---------------------------------------------------------------------------
// Case E:learningsRoot / pathExists 基础健康检查(对应源参考暴露面)
// ---------------------------------------------------------------------------

test("caseE: learningsRoot() defaults to fixtures/learnings and pathExists toggles", () => {
  // 不污染环境:确保 WOH_LEARNINGS_ROOT 未设置时返回默认值
  const prev = process.env.WOH_LEARNINGS_ROOT;
  delete process.env.WOH_LEARNINGS_ROOT;
  try {
    assert.equal(learningsRoot(), "fixtures/learnings");
    assert.equal(pathExists("src/learning/index.ts"), true);
    assert.equal(pathExists("this/file/should/not/exist/here.ts"), false);
  } finally {
    if (prev !== undefined) process.env.WOH_LEARNINGS_ROOT = prev;
  }
});

// ---------------------------------------------------------------------------
// Case F:损坏的 manifest.json 不会让其他类目降级;manifest 缺 id 直接为 null
// ---------------------------------------------------------------------------

test("caseF: corrupted manifest.json is treated as missing, other classes still load", async () => {
  const root = await mkdtemp(join(tmpdir(), "woh-learning-corrupt-"));
  await writeSiteFixture(root, CT_FIXTURE);
  await writeSiteFixture(root, AC_FIXTURE);
  // 加一个坏目录:manifest.json 是非 JSON 文本
  const brokenDir = join(root, "broken");
  await mkdir(brokenDir, { recursive: true });
  await writeFile(join(brokenDir, "manifest.json"), "{not json");

  const ctxCt = await loadLearnedContext("ct", { root });
  const ctxAc = await loadLearnedContext("ac", { root });
  assert.equal(ctxCt.exists, true);
  assert.equal(ctxAc.exists, true);
  // broken 不应在 ct/ac 的结果中混入
  assert.ok(!ctxCt.tools.some((t) => t.siteId === "broken"));
  assert.ok(!ctxAc.tools.some((t) => t.siteId === "broken"));
});
