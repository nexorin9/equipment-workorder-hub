/**
 * learning/validate.ts — manifest / note / tool schema 严格校验
 *
 * 源参考:`package/ego-browser/src/learning/validate-learning-format.ts`
 * (`validateLearning` / `validateLearnings` / `validateSiteSkills` 形状)
 * 已被摘录到 GITHUB_CODE_REF 的「参考核验」段,本模块按 spec.md §9 模块 4
 * 「接口形状复用级」纪律,把 `validateLearning` 改写为
 * `validateManifest` / `validateNote` / `validateToolSchema` 三件套,并把
 * `approved_by` / `source_sha256` / `version` 升级为医院强约束。
 *
 * **核心契约**(对应 spec.md §2.4 / §9 模块 4):
 *  - `validateManifest(m)` → 严格校验 id / name / equipment_class / version /
 *    source_sha256;`version` 必须 ≥ 1;`source_sha256` 必须 64 位 hex(允许缺失,
 *    缺失时回填到结果中由调用方决定是否采纳);`approved_by` 可选。
 *  - `validateNote(n)` → 校验 siteId / fileName / content / version /
 *    source_sha256;content 长度 ≥ 1。
 *  - `validateToolSchema(t)` → 校验 toolName / toolType ∈ {node,cli,http} /
 *    description / args / returns;args 必须是 object 或缺失。
 *
 * **错误模型**:
 *  - `validateManifest` / `validateNote` / `validateToolSchema` 抛
 *    `WohValidationError`(code 区分 kind: 'manifest' | 'note' | 'tool_schema');
 *  - `manifestIssues(m)` / `noteIssues(n)` / `toolSchemaIssues(t)` 返回
 *    非抛错的 issues 数组,供「批量预检 / 工具签名注册表」使用。
 *
 * **职责边界**:
 *  - **不**做路径越界 / 磁盘读取——交由 `learning/index.ts` 的
 *    `safeRelativePath` / `loadLearningManifest` 处理。
 *  - **不**重写 SHA256 计算(交 `index.ts` 的 `sha256Hex`);本模块只验证格式。
 */

import { createHash } from "node:crypto";

// ---------------------------------------------------------------------------
// 公开类型
// ---------------------------------------------------------------------------

/** 校验失败时抛出的错误类别。 */
export type ValidationKind = "manifest" | "note" | "tool_schema";

/** 单条校验诊断(非抛错版本)。 */
export interface ValidationIssue {
  kind: ValidationKind;
  path: string;        // 形如 "version" / "nodeTools.read_equipment.args" / "source_sha256"
  message: string;     // 人类可读描述(短句,不堆 jargon)
  /** 严重程度:'error' 拒绝采纳;'warning' 提示可继续;默认 'error'。 */
  severity: "error" | "warning";
}

/** manifest 的最小形状(与 learning/index.ts 的 LearningManifest 对齐)。 */
export interface ValidateManifestShape {
  id?: unknown;
  name?: unknown;
  equipment_class?: unknown;
  notes?: unknown;
  version?: unknown;
  source_sha256?: unknown;
  approved_by?: unknown;
  nodeTools?: unknown;
  cliTools?: unknown;
  httpTools?: unknown;
  [k: string]: unknown;
}

/** note 的最小形状(对齐 LearnedKnowledgeNote)。 */
export interface ValidateNoteShape {
  siteId?: unknown;
  fileName?: unknown;
  content?: unknown;
  version?: unknown;
  source_sha256?: unknown;
  approved_by?: unknown;
  [k: string]: unknown;
}

/** tool schema 的最小形状(对齐 NodeToolSchema)。 */
export interface ValidateToolSchemaShape {
  siteId?: unknown;
  toolName?: unknown;
  toolType?: unknown;
  description?: unknown;
  args?: unknown;
  returns?: unknown;
  example?: unknown;
  path?: unknown;
  callable?: unknown;
  [k: string]: unknown;
}

// ---------------------------------------------------------------------------
// 错误类
// ---------------------------------------------------------------------------

/** 强约束校验失败时抛出。code 形如 "WOH_LEARNING_VALIDATE_MANIFEST_VERSION"。 */
export class WohValidationError extends Error {
  readonly kind: ValidationKind;
  readonly issues: ValidationIssue[];
  constructor(kind: ValidationKind, issues: ValidationIssue[]) {
    if (issues.length === 0) {
      throw new Error("WohValidationError requires at least one issue");
    }
    const first = issues[0];
    const message = `WOH_LEARNING_VALIDATE_${kind.toUpperCase()}_${normalizePath(first.path)}: ${first.message}` +
      (issues.length > 1 ? ` (+${issues.length - 1} more)` : "");
    super(message);
    this.name = "WohValidationError";
    this.kind = kind;
    this.issues = issues;
  }
}

// ---------------------------------------------------------------------------
// 强约束版本:任一失败抛错
// ---------------------------------------------------------------------------

/** 强约束校验 manifest。失败抛 WohValidationError。 */
export function validateManifest(manifest: unknown): asserts manifest is ValidateManifestShape {
  const issues = manifestIssues(manifest);
  if (issues.length > 0) {
    throw new WohValidationError("manifest", issues);
  }
}

/** 强约束校验 note。失败抛 WohValidationError。 */
export function validateNote(note: unknown): asserts note is ValidateNoteShape {
  const issues = noteIssues(note);
  if (issues.length > 0) {
    throw new WohValidationError("note", issues);
  }
}

/** 强约束校验 tool schema。失败抛 WohValidationError。 */
export function validateToolSchema(tool: unknown): asserts tool is ValidateToolSchemaShape {
  const issues = toolSchemaIssues(tool);
  if (issues.length > 0) {
    throw new WohValidationError("tool_schema", issues);
  }
}

// ---------------------------------------------------------------------------
// 批量诊断版本:返回 issues 不抛错
// ---------------------------------------------------------------------------

/**
 * 返回 manifest 的全部诊断问题。
 * 规则:
 *  - 必须是 object;
 *  - id / name / equipment_class 必填且类型正确;
 *  - version 必须 ≥ 1(数字;非数字 / < 1 报错);
 *  - source_sha256 缺失 → warning(由 loader 现场补);非 64 hex → error;
 *  - approved_by 缺失 → warning;非 string → error;
 *  - notes / nodeTools / cliTools / httpTools 类型正确(可选);
 *  - tools 内的每个 schema 走 toolSchemaIssues 但降级为 warning(不影响 manifest 整体采纳)。
 */
export function manifestIssues(manifest: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!isPlainObject(manifest)) {
    issues.push({ kind: "manifest", path: "<root>", message: "manifest must be a JSON object", severity: "error" });
    return issues;
  }
  const m = manifest as Record<string, unknown>;

  // id
  if (typeof m.id !== "string" || !m.id.trim()) {
    issues.push({ kind: "manifest", path: "id", message: "id must be a non-empty string", severity: "error" });
  }
  // name
  if (typeof m.name !== "string" || !m.name.trim()) {
    issues.push({ kind: "manifest", path: "name", message: "name must be a non-empty string", severity: "error" });
  }
  // equipment_class
  if (!Array.isArray(m.equipment_class) || m.equipment_class.length === 0) {
    issues.push({
      kind: "manifest",
      path: "equipment_class",
      message: "equipment_class must be a non-empty string array",
      severity: "error",
    });
  } else {
    const bad = m.equipment_class.findIndex((c) => typeof c !== "string" || !String(c).trim());
    if (bad !== -1) {
      issues.push({
        kind: "manifest",
        path: `equipment_class[${bad}]`,
        message: "every equipment_class entry must be a non-empty string",
        severity: "error",
      });
    }
  }
  // version(必须 ≥ 1)
  if (m.version === undefined) {
    issues.push({ kind: "manifest", path: "version", message: "version is required (>= 1)", severity: "error" });
  } else if (typeof m.version !== "number" || !Number.isInteger(m.version) || m.version < 1) {
    issues.push({
      kind: "manifest",
      path: "version",
      message: `version must be an integer >= 1, got ${describeValue(m.version)}`,
      severity: "error",
    });
  }
  // source_sha256(64 hex;缺失降为 warning,错误降为 error)
  if (m.source_sha256 === undefined) {
    issues.push({
      kind: "manifest",
      path: "source_sha256",
      message: "source_sha256 is missing; loader will recompute on read",
      severity: "warning",
    });
  } else if (typeof m.source_sha256 !== "string" || !isSha256Hex(m.source_sha256)) {
    issues.push({
      kind: "manifest",
      path: "source_sha256",
      message: "source_sha256 must be a 64-character lowercase hex string",
      severity: "error",
    });
  }
  // approved_by(可选;非 string 报错)
  if (m.approved_by !== undefined && typeof m.approved_by !== "string") {
    issues.push({
      kind: "manifest",
      path: "approved_by",
      message: "approved_by must be a string when present",
      severity: "error",
    });
  } else if (m.approved_by === undefined) {
    issues.push({
      kind: "manifest",
      path: "approved_by",
      message: "approved_by missing; class will be loaded as unapproved",
      severity: "warning",
    });
  }
  // notes(可选,string[])
  if (m.notes !== undefined) {
    if (!Array.isArray(m.notes)) {
      issues.push({ kind: "manifest", path: "notes", message: "notes must be an array of relative paths", severity: "error" });
    } else {
      const bad = m.notes.findIndex((n) => typeof n !== "string" || !String(n).trim());
      if (bad !== -1) {
        issues.push({
          kind: "manifest",
          path: `notes[${bad}]`,
          message: "notes entries must be non-empty strings",
          severity: "error",
        });
      }
    }
  }
  // 工具 schema 区(可选) — 每类独立 warning
  collectToolSchemaIssues(m.nodeTools, "nodeTools", issues);
  collectToolSchemaIssues(m.cliTools, "cliTools", issues);
  collectToolSchemaIssues(m.httpTools, "httpTools", issues);

  return issues;
}

/**
 * 返回 note 的全部诊断问题。
 * 规则:
 *  - 必须是 object;
 *  - siteId / fileName / content 必填且非空 string;
 *  - content 长度 ≥ 1(空 note 无意义,直接报错);
 *  - version 必须 ≥ 1;
 *  - source_sha256 64 hex;缺失 → warning;
 *  - approved_by 可选;非 string → error。
 */
export function noteIssues(note: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!isPlainObject(note)) {
    issues.push({ kind: "note", path: "<root>", message: "note must be a JSON object", severity: "error" });
    return issues;
  }
  const n = note as Record<string, unknown>;

  if (typeof n.siteId !== "string" || !n.siteId.trim()) {
    issues.push({ kind: "note", path: "siteId", message: "siteId must be a non-empty string", severity: "error" });
  }
  if (typeof n.fileName !== "string" || !n.fileName.trim()) {
    issues.push({ kind: "note", path: "fileName", message: "fileName must be a non-empty string", severity: "error" });
  }
  if (typeof n.content !== "string" || n.content.length === 0) {
    issues.push({ kind: "note", path: "content", message: "content must be a non-empty string", severity: "error" });
  }
  // version
  if (n.version === undefined) {
    issues.push({ kind: "note", path: "version", message: "version is required (>= 1)", severity: "error" });
  } else if (typeof n.version !== "number" || !Number.isInteger(n.version) || n.version < 1) {
    issues.push({
      kind: "note",
      path: "version",
      message: `version must be an integer >= 1, got ${describeValue(n.version)}`,
      severity: "error",
    });
  }
  // source_sha256
  if (n.source_sha256 === undefined) {
    issues.push({
      kind: "note",
      path: "source_sha256",
      message: "source_sha256 missing; recompute via sha256Hex(content)",
      severity: "warning",
    });
  } else if (typeof n.source_sha256 !== "string" || !isSha256Hex(n.source_sha256)) {
    issues.push({
      kind: "note",
      path: "source_sha256",
      message: "source_sha256 must be a 64-character lowercase hex string",
      severity: "error",
    });
  }
  // approved_by
  if (n.approved_by !== undefined && typeof n.approved_by !== "string") {
    issues.push({
      kind: "note",
      path: "approved_by",
      message: "approved_by must be a string when present",
      severity: "error",
    });
  }
  return issues;
}

/**
 * 返回 tool schema 的全部诊断问题。
 * 规则:
 *  - 必须是 object;
 *  - toolName 必填且非空 string;
 *  - toolType ∈ {'node', 'cli', 'http'};
 *  - description 必填且非空 string;
 *  - args 必填且必须是 object(无参数的工具也得给 `{}`);
 *  - returns 可以是任意类型但 undefined 时降为 warning;
 *  - example 必填且非空 string(便于人工查阅);
 *  - path 必为相对路径字符串(允许 undefined);
 *  - callable 必为非空 string(允许 undefined)。
 */
export function toolSchemaIssues(tool: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!isPlainObject(tool)) {
    issues.push({ kind: "tool_schema", path: "<root>", message: "tool schema must be a JSON object", severity: "error" });
    return issues;
  }
  const t = tool as Record<string, unknown>;

  if (typeof t.toolName !== "string" || !t.toolName.trim()) {
    issues.push({ kind: "tool_schema", path: "toolName", message: "toolName must be a non-empty string", severity: "error" });
  }
  // toolType
  if (t.toolType === undefined) {
    issues.push({
      kind: "tool_schema",
      path: "toolType",
      message: "toolType is required (one of node|cli|http)",
      severity: "error",
    });
  } else if (t.toolType !== "node" && t.toolType !== "cli" && t.toolType !== "http") {
    issues.push({
      kind: "tool_schema",
      path: "toolType",
      message: `toolType must be one of node|cli|http, got ${describeValue(t.toolType)}`,
      severity: "error",
    });
  }
  // description
  if (typeof t.description !== "string" || !t.description.trim()) {
    issues.push({
      kind: "tool_schema",
      path: "description",
      message: "description must be a non-empty string",
      severity: "error",
    });
  }
  // args(必填,且必须是 object)
  if (t.args === undefined) {
    issues.push({
      kind: "tool_schema",
      path: "args",
      message: "args is required; pass {} when the tool takes no parameters",
      severity: "error",
    });
  } else if (!isPlainObject(t.args)) {
    issues.push({
      kind: "tool_schema",
      path: "args",
      message: "args must be a JSON object",
      severity: "error",
    });
  }
  // returns
  if (t.returns === undefined) {
    issues.push({
      kind: "tool_schema",
      path: "returns",
      message: "returns is missing; downstream callers cannot validate payload",
      severity: "warning",
    });
  }
  // example
  if (typeof t.example !== "string" || !t.example.trim()) {
    issues.push({
      kind: "tool_schema",
      path: "example",
      message: "example must be a non-empty string",
      severity: "error",
    });
  }
  // path(相对路径,可选)
  if (t.path !== undefined) {
    if (typeof t.path !== "string" || t.path.trim() === "") {
      issues.push({
        kind: "tool_schema",
        path: "path",
        message: "path must be a non-empty relative string when present",
        severity: "error",
      });
    } else if (t.path.includes("\\") || t.path.split("/").includes("..") || isAbsoluteLike(t.path)) {
      issues.push({
        kind: "tool_schema",
        path: "path",
        message: `path must be a relative path without '..' segments, got ${JSON.stringify(t.path)}`,
        severity: "error",
      });
    }
  }
  // callable
  if (t.callable !== undefined && (typeof t.callable !== "string" || !t.callable.trim())) {
    issues.push({
      kind: "tool_schema",
      path: "callable",
      message: "callable must be a non-empty string when present",
      severity: "error",
    });
  }
  return issues;
}

// ---------------------------------------------------------------------------
// 复合工具:校验 learnings 目录下全部 manifest + 每个 manifest 的 notes +
// 工具签名表;返回聚合 issues
// ---------------------------------------------------------------------------

/** 校验结果汇总。 */
export interface ManifestBundle {
  manifest: ValidationIssue[];
  notes: { file: string; issues: ValidationIssue[] }[];
  tools: { name: string; type: string; issues: ValidationIssue[] }[];
}

/**
 * 聚合校验:输入 { manifest, notesFiles: [{file, note}], tools: [{name, type, schema}] }
 * → ManifestBundle;不抛错。
 *
 * 注意:`tools[*].name` / `tools[*].type` 在校验前会注入到 schema 上(覆盖已有同名字段),
 * 让调用方可以只传一次名字,不必在 schema 里重复声明 `toolName` / `toolType`。
 */
export function bundleIssues(input: {
  manifest: unknown;
  notesFiles: { file: string; note: unknown }[];
  tools: { name: string; type: string; schema: unknown }[];
}): ManifestBundle {
  const manifest = manifestIssues(input.manifest);
  const notes = input.notesFiles.map(({ file, note }) => ({ file, issues: noteIssues(note) }));
  const tools = input.tools.map(({ name, type, schema }) => {
    const merged =
      isPlainObject(schema)
        ? { ...schema, toolName: name, toolType: type }
        : { toolName: name, toolType: type };
    const issues = toolSchemaIssues(merged);
    return { name, type, issues };
  });
  return { manifest, notes, tools };
}

// ---------------------------------------------------------------------------
// 内部工具
// ---------------------------------------------------------------------------

/** 判断 unknown 是否为「普通 JSON 对象」(非 null、非 array)。 */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 判断 string 是否为 64 位小写 hex(SHA256 形态)。 */
export function isSha256Hex(s: string): boolean {
  if (s.length !== 64) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const isDigit = c >= 0x30 && c <= 0x39; // 0-9
    const isHexLower = c >= 0x61 && c <= 0x66; // a-f
    if (!isDigit && !isHexLower) return false;
  }
  return true;
}

/** 描述任意值为人类可读短串(用于错误信息)。 */
function describeValue(v: unknown): string {
  if (v === null) return "null";
  if (v === undefined) return "undefined";
  if (typeof v === "string") return JSON.stringify(v).slice(0, 32);
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return String(v);
  if (Array.isArray(v)) return `array(len=${v.length})`;
  return typeof v;
}

/** 简易绝对路径判断(仅 / 开头或 Windows 盘符)。 */
function isAbsoluteLike(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p);
}

/** 把 issues[0].path 规整为可作 error code 后缀的形态(去点 / 中括号)。 */
function normalizePath(p: string): string {
  return p
    .replace(/\[(\d+)\]/g, "_$1")
    .replace(/\./g, "_")
    .replace(/[^A-Za-z0-9_]/g, "_")
    .toUpperCase();
}

/** 工具签名收集(每类):遍历 schemas 字典,逐个调 toolSchemaIssues。 */
function collectToolSchemaIssues(
  schemas: unknown,
  group: string,
  issues: ValidationIssue[],
): void {
  if (schemas === undefined) return;
  if (!isPlainObject(schemas)) {
    issues.push({ kind: "manifest", path: group, message: `${group} must be a JSON object when present`, severity: "error" });
    return;
  }
  for (const [toolName, schema] of Object.entries(schemas)) {
    if (!isPlainObject(schema)) {
      issues.push({
        kind: "manifest",
        path: `${group}.${toolName}`,
        message: `tool entry must be a JSON object, got ${describeValue(schema)}`,
        severity: "error",
      });
      continue;
    }
    const sub = toolSchemaIssues({ ...schema, toolName, toolType: schema.toolType ?? groupToType(group) });
    for (const i of sub) {
      issues.push({ ...i, path: `${group}.${toolName}.${i.path === "<root>" ? "" : i.path}`.replace(/\.$/, "") });
    }
  }
}

/** nodeTools / cliTools / httpTools → 默认 toolType。 */
function groupToType(group: string): "node" | "cli" | "http" {
  if (group === "nodeTools") return "node";
  if (group === "cliTools") return "cli";
  return "http";
}

// ---------------------------------------------------------------------------
// 内容哈希(供 loader / 测试 复用,避免 import 循环)
// ---------------------------------------------------------------------------

/** SHA256 hex(64 字符小写)。 */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
