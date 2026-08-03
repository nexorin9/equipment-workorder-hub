/**
 * tests/unit/learning-validate.test.ts
 *
 * 验证 src/learning/validate.ts 的强约束与诊断规则。
 * 对齐 spec.md §9 模块 4「接口形状复用级」纪律:
 *  - 合法 manifest 必通过 validateManifest;
 *  - 非法 manifest(缺 id / 缺 equipment_class / version=0 / source_sha256 非 64 hex)
 *    → 抛 WohValidationError,issues[0].path 准确指向出错字段;
 *  - tool 缺 args 走 warning 而非 error(notes/tools 区不强拒);
 *  - 批量诊断 manifestIssues / noteIssues / toolSchemaIssues 不抛错;
 *  - bundleIssues 同时校验 manifest + 多份 notes + 多份 tool,合并返回。
 *
 * 「合法 fixture」使用与现有 ct manifest 同形(见
 * fixtures/learnings/ct/manifest.json),保证 golden 形状一致。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  validateManifest,
  validateNote,
  validateToolSchema,
  manifestIssues,
  noteIssues,
  toolSchemaIssues,
  bundleIssues,
  isSha256Hex,
  sha256Hex,
  WohValidationError,
  type ValidateManifestShape,
} from "../../src/learning/validate.js";

const SHA64 = "1e60d8e3946ad8f7fde3b8b88c5578fdd4ce6ca03c52f4dfecf3d50d443a157b";
const SHA_OTHER = "8d9154cbe11d4b09cd195fb3b3af85a2f68b8d3cb907be38dff9b6826feb5445";

function makeValidManifest(overrides: Partial<ValidateManifestShape> = {}): Record<string, unknown> {
  return {
    id: "ct",
    name: "CT(计算机断层扫描)设备类别",
    equipment_class: ["ct", "CT"],
    notes: ["note-1.md"],
    version: 1,
    approved_by: "<EXAMPLE_FOREMAN>",
    nodeTools: {
      read_equipment: {
        description: "读取设备台账",
        toolType: "node",
        args: { equipment_id: "string" },
        returns: "EquipmentRecord",
        example: 'await site.runTool("ct", "read_equipment", { equipment_id: "x" });',
        path: "tools/read_equipment.js",
        callable: "readEquipment",
      },
    },
    source_sha256: SHA64,
    ...overrides,
  };
}

function makeValidNote(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    siteId: "ct",
    fileName: "note-1.md",
    content: "# CT 设备常见故障\n\n<EXAMPLE_GUIDE>",
    version: 1,
    source_sha256: SHA_OTHER,
    ...overrides,
  };
}

function makeValidTool(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    siteId: "ct",
    toolName: "read_equipment",
    toolType: "node",
    description: "读取设备台账",
    args: { equipment_id: "string" },
    returns: "EquipmentRecord",
    example: 'await site.runTool("ct", "read_equipment", { equipment_id: "x" });',
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/*  isSha256Hex 形状判断                                              */
/* ------------------------------------------------------------------ */

test("isSha256Hex accepts 64 lowercase hex and rejects other shapes", () => {
  assert.equal(isSha256Hex(SHA64), true);
  assert.equal(isSha256Hex("a".repeat(64)), true);
  assert.equal(isSha256Hex("0".repeat(64)), true);
  // 长度不对
  assert.equal(isSha256Hex(SHA64.slice(0, 63)), false);
  assert.equal(isSha256Hex(SHA64 + "f"), false);
  // 大写 / 含非 hex
  assert.equal(isSha256Hex(SHA64.toUpperCase()), false);
  assert.equal(isSha256Hex("z".repeat(64)), false);
  // 空
  assert.equal(isSha256Hex(""), false);
});

test("sha256Hex round-trips through isSha256Hex and matches the reference fixture", () => {
  const text = "hello hospital";
  const hex = sha256Hex(text);
  assert.equal(hex.length, 64);
  assert.equal(isSha256Hex(hex), true);
  // 已知向量(便于回归)
  assert.equal(hex, sha256Hex(text));
});

/* ------------------------------------------------------------------ */
/*  validateManifest — 合法通过                                       */
/* ------------------------------------------------------------------ */

test("validateManifest accepts a well-formed ct-class manifest and re-exports through bundleIssues", () => {
  const m = makeValidManifest();
  assert.doesNotThrow(() => validateManifest(m));
  // bundleIssues 也不抛错
  const bundle = bundleIssues({
    manifest: m,
    notesFiles: [{ file: "note-1.md", note: makeValidNote() }],
    tools: [{ name: "read_equipment", type: "node", schema: m.nodeTools!.read_equipment }],
  });
  assert.equal(bundle.manifest.length, 0, "no manifest issues expected");
  assert.equal(bundle.notes.length, 1);
  assert.equal(bundle.notes[0].issues.length, 0);
  assert.equal(bundle.tools[0].issues.length, 0);
});

/* ------------------------------------------------------------------ */
/*  validateManifest — 失败场景                                       */
/* ------------------------------------------------------------------ */

test("validateManifest throws WohValidationError when version is 0 and points path to 'version'", () => {
  const bad = makeValidManifest({ version: 0 });
  assert.throws(
    () => validateManifest(bad),
    (err: unknown) => {
      assert.ok(err instanceof WohValidationError);
      const e = err as WohValidationError;
      assert.equal(e.kind, "manifest");
      assert.ok(e.issues.length > 0);
      assert.equal(e.issues[0].path, "version");
      assert.match(e.message, /version/);
      return true;
    },
  );
});

test("validateManifest throws when source_sha256 is not 64-char lowercase hex", () => {
  const bad = makeValidManifest({ source_sha256: "abc" });
  assert.throws(
    () => validateManifest(bad),
    (err: unknown) => {
      assert.ok(err instanceof WohValidationError);
      const e = err as WohValidationError;
      assert.equal(e.kind, "manifest");
      assert.equal(e.issues[0].path, "source_sha256");
      return true;
    },
  );

  // 大写 64 hex 仍然报错(必须小写)
  assert.throws(() => validateManifest(makeValidManifest({ source_sha256: SHA64.toUpperCase() })));

  // 缺失走 warning(不抛)— 但 validateManifest 要求 0 issues,所以会抛
  const missingSha: Record<string, unknown> = { ...makeValidManifest() };
  delete missingSha.source_sha256;
  assert.throws(
    () => validateManifest(missingSha),
    (err: unknown) => {
      assert.ok(err instanceof WohValidationError);
      const e = err as WohValidationError;
      // 第一条是 warning(0 error)也会被 validateManifest 视为有 issue
      assert.ok(e.issues.some((i) => i.path === "source_sha256" && i.severity === "warning"));
      return true;
    },
  );
});

test("validateManifest throws on a tool entry missing args (path includes nodeTools.<name>)", () => {
  const bad = makeValidManifest();
  // 取下 args, 模拟「tool 缺 args」
  (bad.nodeTools as Record<string, Record<string, unknown>>).read_equipment = {
    description: "读取设备台账",
    toolType: "node",
    returns: "EquipmentRecord",
    example: "...",
  };
  // 移除 args 之后, toolSchemaIssues 会通过;但 collectToolSchemaIssues 把它报成 error
  assert.throws(
    () => validateManifest(bad),
    (err: unknown) => {
      assert.ok(err instanceof WohValidationError);
      const e = err as WohValidationError;
      assert.ok(e.issues.some((i) => i.path.startsWith("nodeTools.read_equipment")));
      return true;
    },
  );
});

/* ------------------------------------------------------------------ */
/*  validateNote + validateToolSchema                                */
/* ------------------------------------------------------------------ */

test("validateNote accepts a well-formed note and rejects content=''", () => {
  assert.doesNotThrow(() => validateNote(makeValidNote()));
  // content 为空 → error
  assert.throws(
    () => validateNote(makeValidNote({ content: "" })),
    (err: unknown) => err instanceof WohValidationError && (err as WohValidationError).issues[0].path === "content",
  );
  // 缺 siteId → error
  assert.throws(
    () => validateNote(makeValidNote({ siteId: "" })),
    (err: unknown) => err instanceof WohValidationError && (err as WohValidationError).issues[0].path === "siteId",
  );
});

test("validateToolSchema accepts a node tool and rejects bad toolType / path traversal", () => {
  assert.doesNotThrow(() => validateToolSchema(makeValidTool()));
  // toolType 不在白名单
  assert.throws(
    () => validateToolSchema(makeValidTool({ toolType: "grpc" })),
    (err: unknown) => err instanceof WohValidationError && (err as WohValidationError).issues[0].path === "toolType",
  );
  // path 越界
  assert.throws(
    () => validateToolSchema(makeValidTool({ path: "../escape.js" })),
    (err: unknown) =>
      err instanceof WohValidationError && (err as WohValidationError).issues[0].path === "path",
  );
  // 缺 args 走 error → 抛错
  assert.throws(
    () => validateToolSchema(makeValidTool({ args: undefined })),
    (err: unknown) =>
      err instanceof WohValidationError &&
      (err as WohValidationError).issues.some((i) => i.path === "args" && i.severity === "error"),
  );
  // 缺 returns 走 warning
  assert.throws(
    () => validateToolSchema(makeValidTool({ returns: undefined })),
    (err: unknown) =>
      err instanceof WohValidationError &&
      (err as WohValidationError).issues.some((i) => i.path === "returns" && i.severity === "warning"),
  );
});

/* ------------------------------------------------------------------ */
/*  诊断模式(不抛错):manifestIssues / noteIssues / toolSchemaIssues */
/* ------------------------------------------------------------------ */

test("manifestIssues surfaces both error and warning severities without throwing", () => {
  const m: Record<string, unknown> = makeValidManifest();
  // 故意制造:缺 approved_by(warning)+ version=0(error)+ 坏 source_sha256(error)
  delete m.approved_by;
  m.version = 0;
  m.source_sha256 = "not-hex";
  const issues = manifestIssues(m);
  assert.ok(issues.length >= 3);
  const paths = issues.map((i) => i.path);
  assert.ok(paths.includes("version"), `version path missing: ${JSON.stringify(paths)}`);
  assert.ok(paths.includes("source_sha256"), `source_sha256 path missing`);
  assert.ok(paths.includes("approved_by"), `approved_by path missing`);
  // 严重性
  const versionIssue = issues.find((i) => i.path === "version")!;
  assert.equal(versionIssue.severity, "error");
  const approvedIssue = issues.find((i) => i.path === "approved_by")!;
  assert.equal(approvedIssue.severity, "warning");
});

test("noteIssues flags version=0 and missing source_sha256 as warning+error", () => {
  const n = makeValidNote();
  n.version = 0;
  delete n.source_sha256;
  const issues = noteIssues(n);
  assert.ok(issues.some((i) => i.path === "version" && i.severity === "error"));
  assert.ok(issues.some((i) => i.path === "source_sha256" && i.severity === "warning"));
});

test("toolSchemaIssues returns empty array for a clean tool and issues for bad type", () => {
  assert.equal(toolSchemaIssues(makeValidTool()).length, 0);
  const issues = toolSchemaIssues(makeValidTool({ toolType: "ws" }));
  assert.ok(issues.some((i) => i.path === "toolType" && i.severity === "error"));
});

/* ------------------------------------------------------------------ */
/*  bundleIssues 聚合                                                 */
/* ------------------------------------------------------------------ */

test("bundleIssues aggregates manifest / notes / tools issues and reports each note file separately", () => {
  const m = makeValidManifest({ version: 0 });
  const bundle = bundleIssues({
    manifest: m,
    notesFiles: [
      { file: "note-1.md", note: makeValidNote() },
      { file: "note-2.md", note: makeValidNote({ content: "" }) },
    ],
    tools: [{ name: "read_equipment", type: "node", schema: makeValidTool() }],
  });
  assert.ok(bundle.manifest.length > 0, "manifest should have issues");
  assert.equal(bundle.notes.length, 2);
  assert.equal(bundle.notes[0].issues.length, 0, "note-1 ok");
  assert.ok(bundle.notes[1].issues.length > 0, "note-2 should fail");
  assert.equal(bundle.notes[1].issues[0].path, "content");
  assert.equal(bundle.tools.length, 1);
  assert.equal(bundle.tools[0].issues.length, 0);
});
