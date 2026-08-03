/**
 * learning/index.ts — 工单经验库(按设备类别加载 learned context)
 *
 * 源参考:`package/ego-browser/src/learning/index.ts` 中的
 * `loadLearnedContext` + `siteSkillsForUrl` + notes / nodeTools 处理流程。
 *
 * **语义迁移**:
 *  - 把 `domain`(浏览器 URL host)替换为 `equipment_class`(医院设备类别);
 *  - 把"站点技能清单"替换为"设备类别的 SOP 经验 + 内部工具签名";
 *  - 每个类别以独立子目录承载,目录内有 manifest + notes/*.md + tools/*.json;
 *  - 保留 source 模块的"manifest + notes + tool signatures"三件套,新增医院
 *    上下文需要的 `version` / `source_sha256` / `approved_by` 字段(由
 *    `validate.ts` 任务 23 落实硬性校验)。
 *
 * **核心契约**:
 *  - `loadLearnedContext(equipment_class, opts)` → 返回 `{exists, classId, ...}`
 *    三态结构;无匹配时 `exists=false` 且 knowledge/tools 为空数组;
 *  - 笔记路径必须在 `<dir>/notes/<name>.md`(`relative` 校验,拒绝 path 越界);
 *  - 工具签名 schema 校验由 `tools/confirmation.ts` / 工具调用层负责,本模块只
 *    完成读取 + 形状归一,不做强制校验(交由 validate.ts);
 *  - manifest 读不到或 JSON 损坏 → 视为该类别无匹配,降级为 `exists=false`;
 *    不抛错,避免一个损坏的 SOP 子目录炸掉整个 loadLearnedContext。
 *
 * **职责边界**:
 *  - 本文件**不**校验 manifest 的合规字段(version / source_sha256 / approved_by);
 *    留给 `learning/validate.ts`(任务 23)。
 *  - 本文件**不**实现 file lock / 多进程并发保护;learnings 目录是只读输入,
 *    写回由 `cases/index.ts` 与 adapter 控制。
 */

import { readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";

// ---------------------------------------------------------------------------
// 公开类型
// ---------------------------------------------------------------------------

/** 设备类别(医疗设备分类),与 spec.md §2.2 `equipment_class` 对齐。 */
export type EquipmentClass = string;

/** 加载结果(无类别 / 有类别 两个分支)。 */
export interface LearnedContext {
  /** 是否在 learnings 根目录下找到匹配 `equipment_class` 的子目录与 manifest。 */
  exists: boolean;
  /** 类别 ID(对应 manifest.id)。无匹配时为 null。 */
  classId: string | null;
  /** 类别显示名(对应 manifest.name)。无匹配时为 null。 */
  className: string | null;
  /** 询查的设备类别(输入回显,便于日志/审计)。 */
  equipmentClass: EquipmentClass;
  /** 该类别下登记的经验笔记(Markdown 原文 + 元数据)。 */
  knowledge: LearnedKnowledgeNote[];
  /** 该类别下登记的工具签名示例(供工程师 load_sop 时查阅)。 */
  tools: LearnedToolSignature[];
}

/** 一条 SOP 经验笔记(从 `notes/*.md` 读取并附带元数据)。 */
export interface LearnedKnowledgeNote {
  /** 设备类别(== manifest.id)。 */
  siteId: EquipmentClass;
  /** 文件名(`note-1.md` …)。 */
  fileName: string;
  /** Markdown 原文。 */
  content: string;
  /** manifest 申报的 version 号(缺失时回退到 1)。 */
  version: number;
  /** 笔记正文 sha256(64 位 hex)。 */
  source_sha256: string;
  /** manifest 里的 approved_by 字段(可空字符串表示"未采纳")。 */
  approved_by?: string;
}

/** 一个工具签名(从 manifest.nodeTools[*] / cliTools[*] 归一而来)。 */
export interface LearnedToolSignature {
  siteId: EquipmentClass;
  toolName: string;
  toolType: "node" | "cli" | "http";
  description: string;
  args: Record<string, unknown>;
  returns: unknown;
  /**
   * 工程师可粘贴执行的示例调用字符串;不直接执行,只用于人工核对。
   * 形式参考源参考 `await site.runTool(...)` 的写法,这里是 WOH 版本。
   */
  example: string;
}

/** manifest.json 的最小结构(load 时容错,严格校验交 validate.ts)。 */
export interface LearningManifest {
  id: string;
  name: string;
  /** 对外可命中的设备类别列表;任一命中即视为匹配。 */
  equipment_class?: string[];
  notes?: string[];
  /** manifest 版本号;>=1;为 0 或缺省时回退到 1。 */
  version?: number;
  /** manifest 内容的 64 hex sha256;缺省时由 loader 现场计算。 */
  source_sha256?: string;
  approved_by?: string;
  /** Node 工具签名(在浏览器版本里叫 nodeTools,沿用同名)。 */
  nodeTools?: Record<string, NodeToolSchema>;
  /** CLI / 内部命令型工具(医院特有,WOH 扩展)。 */
  cliTools?: Record<string, NodeToolSchema>;
  /** HTTP/外部接口型工具。 */
  httpTools?: Record<string, NodeToolSchema>;
}

/** 单个工具的 schema(描述 + 形参 + 返回)。 */
export interface NodeToolSchema {
  description?: string;
  /** 相对 site 目录的相对路径,防止 path 越界;由 loader 强制校验。 */
  path?: string;
  callable?: string;
  args?: Record<string, unknown>;
  returns?: unknown;
}

/** loadLearnedContext / siteSkillsForClass 的可选项。 */
export interface LearningOptions {
  /** learnings 根目录;默认 `<repo>/fixtures/learnings`。 */
  root?: string;
}

// ---------------------------------------------------------------------------
// 路径与 manifest 加载
// ---------------------------------------------------------------------------

const DEFAULT_LEARNINGS_ROOT = "fixtures/learnings";

/**
 * Resolve the learnings root directory.
 * 允许通过 `WOH_LEARNINGS_ROOT` 环境变量覆盖,便于测试 / 容器内迁移。
 */
function learningsRoot(): string {
  return process.env.WOH_LEARNINGS_ROOT || DEFAULT_LEARNINGS_ROOT;
}

/** 判断路径是否存在(用于静默降级)。 */
function pathExists(p: string): boolean {
  try {
    return existsSync(p);
  } catch {
    return false;
  }
}

/** 列出 learnings 根目录下所有"具 manifest.json 的子目录"(site dirs)。 */
export async function iterLearningDirs(root: string): Promise<string[]> {
  if (!pathExists(root)) return [];
  const entries = await readdir(root, { withFileTypes: true });
  const dirs: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const dir = resolve(root, e.name);
    if (pathExists(resolve(dir, "manifest.json"))) dirs.push(dir);
  }
  return dirs;
}

/** 容错读取 manifest.json;读不到 / JSON 损坏 → 返回 null,不抛。 */
export async function loadLearningManifest(
  siteDir: string,
): Promise<LearningManifest | null> {
  const p = resolve(siteDir, "manifest.json");
  if (!pathExists(p)) return null;
  try {
    const raw = await readFile(p, "utf8");
    const parsed = JSON.parse(raw) as LearningManifest;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.id !== "string" ||
      typeof parsed.name !== "string"
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Scan all learnings dirs and find the first site whose `equipment_class`
 * contains the queried class string (case-insensitive).
 *
 * 与源参考的 `siteSkillsForUrl` 形态一致:返回**首个**匹配项。
 * 多个目录声明同一类别时,取字典序最小的目录名,保持测试可复现性。
 */
export async function siteSkillsForClass(
  equipment_class: EquipmentClass,
  options: LearningOptions = {},
): Promise<{ siteDir: string; manifest: LearningManifest }[]> {
  const root = options.root ?? learningsRoot();
  const wanted = String(equipment_class || "").trim().toLowerCase();
  if (!wanted) return [];
  const dirs = (await iterLearningDirs(root)).sort();
  const matches: { siteDir: string; manifest: LearningManifest }[] = [];
  for (const d of dirs) {
    const manifest = await loadLearningManifest(d);
    if (!manifest) continue;
    const claimed = (manifest.equipment_class ?? []).map((c) =>
      String(c).toLowerCase(),
    );
    if (claimed.includes(wanted)) {
      matches.push({ siteDir: d, manifest });
    }
  }
  return matches;
}

/** 单 site 查询(给 tools 层 `load_sop` 用):findSiteSkill(equipment_class) */
export async function findSiteSkill(
  equipment_class: EquipmentClass,
  options: LearningOptions = {},
): Promise<{ siteDir: string; manifest: LearningManifest }> {
  const matches = await siteSkillsForClass(equipment_class, options);
  if (matches.length === 0) {
    throw siteSkillNotFoundError(equipment_class, options.root ?? learningsRoot());
  }
  return matches[0];
}

// ---------------------------------------------------------------------------
// 公开 API — loadLearnedContext
// ---------------------------------------------------------------------------

/**
 * Load learned context for a given equipment class.
 *
 * 形参替换:源参考 `loadLearnedContext(url, options)` → `loadLearnedContext(
 * equipment_class, options)`,语义等价;其余返回形状按 spec.md §9 模块 4 微调。
 */
export async function loadLearnedContext(
  equipment_class: EquipmentClass,
  options: LearningOptions = {},
): Promise<LearnedContext> {
  const matches = await siteSkillsForClass(equipment_class, options);
  if (matches.length === 0) {
    return {
      exists: false,
      classId: null,
      className: null,
      equipmentClass: String(equipment_class),
      knowledge: [],
      tools: [],
    };
  }

  const toolSignatures: LearnedToolSignature[] = [];
  const knowledgeNotes: LearnedKnowledgeNote[] = [];

  for (const { siteDir, manifest } of matches) {
    const siteId = manifest.id;

    // Notes: 读取 manifest.notes 列出的 markdown 文件;路径必须在 site 目录下。
    for (const noteRel of manifest.notes ?? []) {
      if (typeof noteRel !== "string") continue;
      const absNote = safeRelativePath(siteDir, noteRel, "note");
      if (!absNote) continue;
      let content: string;
      try {
        content = await readFile(absNote, "utf8");
      } catch {
        continue;
      }
      const fileName = absNote.split(/[\\/]/).pop() || "";
      knowledgeNotes.push({
        siteId,
        fileName,
        content,
        version: manifest.version && manifest.version >= 1 ? manifest.version : 1,
        source_sha256: sha256Hex(content),
        approved_by: manifest.approved_by,
      });
    }

    // Tool signatures: 来自 nodeTools / cliTools / httpTools,统一归一为 LearnedToolSignature
    appendToolSignatures(toolSignatures, siteId, siteDir, manifest.nodeTools, "node", manifest);
    appendToolSignatures(toolSignatures, siteId, siteDir, manifest.cliTools, "cli", manifest);
    appendToolSignatures(toolSignatures, siteId, siteDir, manifest.httpTools, "http", manifest);
  }

  return {
    exists: true,
    classId: matches[0].manifest.id,
    className: matches[0].manifest.name,
    equipmentClass: String(equipment_class),
    knowledge: knowledgeNotes,
    tools: toolSignatures,
  };
}

// ---------------------------------------------------------------------------
// 内部工具
// ---------------------------------------------------------------------------

/** SHA256 → 64 hex;用于笔记 / result 摘要。 */
function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function appendToolSignatures(
  out: LearnedToolSignature[],
  siteId: EquipmentClass,
  siteDir: string,
  schemas: Record<string, NodeToolSchema> | undefined,
  toolType: LearnedToolSignature["toolType"],
  manifest: LearningManifest,
) {
  if (!schemas || typeof schemas !== "object") return;
  for (const [toolName, schema] of Object.entries(schemas)) {
    if (!schema || typeof schema !== "object") continue;
    // 仅 path 字段做路径越界校验;无关 path 的工具类型(cli/http)跳过。
    if (schema.path != null && typeof schema.path === "string") {
      try {
        safeRelativePath(siteDir, schema.path, `${toolType} tool`);
      } catch {
        // 越界路径 → 跳过该工具,不入 registry。
        continue;
      }
    }
    out.push({
      siteId,
      toolName,
      toolType,
      description: schema.description || "",
      args: schema.args || {},
      returns: schema.returns ?? null,
      example: exampleFor(toolType, siteId, toolName, manifest),
    });
  }
}

/** 构造示例调用字符串(形如源参考 `await site.runTool("...","...",...)`)。 */
function exampleFor(
  toolType: LearnedToolSignature["toolType"],
  siteId: string,
  toolName: string,
  _manifest: LearningManifest,
): string {
  switch (toolType) {
    case "node":
      return `await site.runTool(${JSON.stringify(siteId)}, ${JSON.stringify(toolName)}, { ... });`;
    case "cli":
      return `await site.runCliTool(${JSON.stringify(siteId)}, ${JSON.stringify(toolName)}, [ ... ]);`;
    case "http":
      return `await site.runHttpTool(${JSON.stringify(siteId)}, ${JSON.stringify(toolName)}, { ... });`;
  }
}

/**
 * 校验 `manifestPath` 必须在 `siteDir` 下(防 `..` 跳出),否则抛错。
 * 与源参考的 `relativeSitePath` 行为一致。
 */
function safeRelativePath(
  siteDir: string,
  manifestPath: string,
  label: string,
): string | null {
  if (typeof manifestPath !== "string" || !manifestPath.trim()) {
    return null;
  }
  if (
    manifestPath.includes("\\") ||
    isAbsolute(manifestPath) ||
    manifestPath.split("/").includes("..")
  ) {
    // 越界或绝对路径 → 跳过,不抛(学习库不应让一个坏 manifest 炸掉整次加载)。
    return null;
  }
  const resolved = resolve(siteDir, manifestPath);
  const siteRoot = resolve(siteDir);
  if (resolved !== siteRoot && !resolved.startsWith(`${siteRoot}/`)) {
    return null;
  }
  return resolved;
}

function siteSkillNotFoundError(
  equipment_class: EquipmentClass,
  searchedRoot: string,
): Error {
  const workspace = process.env.WOH_LEARNINGS_ROOT || "unset";
  const lines = [
    `equipment class not found in learnings: ${JSON.stringify(equipment_class)}`,
    `  searched: ${searchedRoot}`,
    `  WOH_LEARNINGS_ROOT: ${workspace}`,
    `  hint: ensure the equipment_class appears under equipment_class[] of a manifest.json`,
  ];
  return new Error(lines.join("\n"));
}

// ---------------------------------------------------------------------------
// 公开工具方法 / 重新导出(便于 tools 层一行导入)
// ---------------------------------------------------------------------------

export { learningsRoot, pathExists };
