/**
 * adapters/outbox.ts — 通知出站适配器(班长接管 / 关单通知)
 *
 * 业务语义:把「需要外部可达」的通知(班长接管请求、关单回执等)
 * 写到出站适配器。默认 file: 模式:写到 ./data/outbox/<prefix>-<trace_id>.json,
 * 班长读取通知 → 调 handOff() 进入 handed_off → 续接 → complete。
 * 可选 http: 模式:POST 到企业微信 mock endpoint(本轮不直连企微)。
 *
 * 错误约定:
 *  - 入参缺失 → WOH_INVALID_ARGUMENT;
 *  - 文件 / HTTP 失败 → 自动重试 1 次(固定退避 100ms),失败后抛
 *    WOH_TOOL_UNAVAILABLE;
 *  - 默认 outbox 目录 ./data/outbox,可由 WOH_OUTBOX_DIR 环境变量
 *    覆盖;默认 endpoint 由 WOH_OUTBOX_ENDPOINT 覆盖;
 *  - 适配器可通过 setOutboxAdapter(adapter) 替换,便于单测 mock。
 *
 * 反拟真纪律:trace_id / payload 等字段在测试与样例中只用 <EXAMPLE_…>
 * 占位;不混入真实批次号 / 设备序列 / 病房号。
 *
 * 设计参考:不依赖源参考(此模块为产品新增的可替换 adapter 层);
 * 与 src/tools/confirmation.ts 的 writeOutboxFile 共存,后续 Task 25
 * 落地 SSE / routes 后此处会被 routes-audit.ts 等调用。
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { buildWohError } from "../runtime/errors.js";

/** outbox 通知种类(供 trace 上下文与 UI 卡片区分)。 */
export type OutboxKind =
  | "supervisor_takeover_request"
  | "workorder_completed"
  | "parts_reorder_draft"
  | "space_state_change";

/** 通用 payload 形态:kind / payload / trace_id 三件套 + 可选 metadata。 */
export interface OutboxPayload {
  /** 通知种类。 */
  kind: OutboxKind;
  /** 通知正文(JSON 可序列化对象)。 */
  payload: Record<string, unknown>;
  /** 与上游工具调用关联的 trace_id(从 ToolContext 透传)。 */
  trace_id: string;
  /** 可选元数据(可选 space_id / workorder_id / 收件人 等)。 */
  metadata?: Record<string, unknown>;
  /** 通知发出时间(ISO-8601;默认调用时由 writeOutbox 填充)。 */
  requested_at?: string;
}

/** Adapter 通用接口:send() 接受 payload 并落地或投递;返回落地标识。 */
export interface OutboxAdapter {
  /** Adapter 名称(便于 log / 监控)。 */
  readonly name: string;
  /** 投递一条通知;返回的 kind 与 trace_id 一并用于回执。 */
  send(record: OutboxRecord): Promise<OutboxReceipt>;
}

/** 写到 adapter 的不可变记录(含 requested_at 默认填充)。 */
export interface OutboxRecord extends OutboxPayload {
  /** 通知发出时间(ISO-8601);由 writeOutbox 填充。 */
  requested_at: string;
}

/** Adapter 投递回执。 */
export interface OutboxReceipt {
  /** 落地标识(file: 模式为文件路径;http: 模式为远端 message_id 或 URL)。 */
  locator: string;
  /** 通知种类回显。 */
  kind: OutboxKind;
  /** 通知 trace_id 回显(便于 audit 串接)。 */
  trace_id: string;
  /** 是否经历过重试(用于监控 / 测试断言)。 */
  retried: boolean;
}

/** 默认 file: 适配器配置。 */
export interface FileOutboxOptions {
  /** 落盘目录;默认 ./data/outbox。 */
  dir?: string;
  /** 文件名前缀;默认 outbox。 */
  filenamePrefix?: string;
  /** 是否 JSON pretty(默认 true,便于人工查看)。 */
  pretty?: boolean;
}

/** file: 适配器:写到 <dir>/<prefix>-<trace_id>.json。 */
export class FileOutboxAdapter implements OutboxAdapter {
  readonly name = "file";

  constructor(private readonly options: FileOutboxOptions = {}) {}

  private resolveDir(): string {
    const dir = this.options.dir ?? process.env.WOH_OUTBOX_DIR ?? "./data/outbox";
    return path.resolve(dir);
  }

  async send(record: OutboxRecord): Promise<OutboxReceipt> {
    const dir = this.resolveDir();
    await fs.mkdir(dir, { recursive: true });
    const safeTrace = record.trace_id.replace(/[^a-zA-Z0-9._-]/g, "_");
    const prefix = this.options.filenamePrefix ?? "outbox";
    const filename = `${prefix}-${safeTrace}.json`;
    const filePath = path.join(dir, filename);
    const body = this.options.pretty === false
      ? JSON.stringify(record)
      : JSON.stringify(record, null, 2);
    await fs.writeFile(filePath, body, "utf-8");
    return {
      locator: filePath,
      kind: record.kind,
      trace_id: record.trace_id,
      retried: false,
    };
  }
}

/** 默认 http: 适配器配置。 */
export interface HttpOutboxOptions {
  /** 远端 endpoint URL;默认 http://127.0.0.1:8081/woh-outbox(本地 mock 占位)。 */
  endpoint?: string;
  /** HTTP timeout 毫秒;默认 5000。 */
  timeoutMs?: number;
  /** 注入 fetch 实现(便于单测;默认用全局 fetch)。 */
  fetchImpl?: typeof fetch;
}

/** http: 适配器:POST JSON 到 endpoint。 */
export class HttpOutboxAdapter implements OutboxAdapter {
  readonly name = "http";

  private readonly endpoint: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpOutboxOptions = {}) {
    this.endpoint = options.endpoint
      ?? process.env.WOH_OUTBOX_ENDPOINT
      ?? "http://127.0.0.1:8081/woh-outbox";
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof this.fetchImpl !== "function") {
      throw buildWohError(
        "WOH_TOOL_UNAVAILABLE",
        "HttpOutboxAdapter: global fetch is not available (Node <18?)",
      );
    }
  }

  async send(record: OutboxRecord): Promise<OutboxReceipt> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(record),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw buildWohError(
          "WOH_TOOL_UNAVAILABLE",
          `HttpOutboxAdapter: POST ${this.endpoint} returned ${response.status}`,
        );
      }
      const text = await response.text();
      let locator = `${this.endpoint}#${record.trace_id}`;
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object") {
          const m = (parsed as Record<string, unknown>).message_id
            ?? (parsed as Record<string, unknown>).locator;
          if (typeof m === "string" && m.length > 0) {
            locator = m;
          }
        }
      } catch {
        // 非 JSON 响应,保持默认 locator
      }
      return {
        locator,
        kind: record.kind,
        trace_id: record.trace_id,
        retried: false,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** 当前进程默认 adapter(由 setOutboxAdapter 替换)。 */
let activeAdapter: OutboxAdapter = new FileOutboxAdapter();

/** 替换默认 adapter(单测 / 配置切换用);返回上一个 adapter。 */
export function setOutboxAdapter(adapter: OutboxAdapter): OutboxAdapter {
  const previous = activeAdapter;
  activeAdapter = adapter;
  return previous;
}

/** 读取当前 adapter。 */
export function getOutboxAdapter(): OutboxAdapter {
  return activeAdapter;
}

/** 重置为默认 file adapter(单测 teardown 用)。 */
export function __resetOutboxAdapter(): void {
  activeAdapter = new FileOutboxAdapter();
}

/** 默认失败重试退避(ms)。 */
const RETRY_BACKOFF_MS = 100;

/**
 * writeOutbox — 把通知投递到当前 adapter,失败自动重试 1 次。
 * 返回 adapter receipt(包含 locator 与 retry 标志)。
 */
export async function writeOutbox(
  kind: OutboxKind,
  payload: Record<string, unknown>,
  traceId: string,
  options?: {
    metadata?: Record<string, unknown>;
    adapter?: OutboxAdapter;
    retry?: boolean;
  },
): Promise<OutboxReceipt> {
  if (typeof kind !== "string" || kind.trim() === "") {
    throw buildWohError("WOH_INVALID_ARGUMENT", "writeOutbox(kind)");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw buildWohError("WOH_INVALID_ARGUMENT", "writeOutbox(payload)");
  }
  if (typeof traceId !== "string" || traceId.trim() === "") {
    throw buildWohError("WOH_INVALID_ARGUMENT", "writeOutbox(trace_id)");
  }

  const record: OutboxRecord = {
    kind,
    payload,
    trace_id: traceId,
    metadata: options?.metadata,
    requested_at: new Date().toISOString(),
  };

  const adapter = options?.adapter ?? activeAdapter;
  const allowRetry = options?.retry !== false;

  try {
    return await adapter.send(record);
  } catch (firstError) {
    if (!allowRetry) {
      throw firstError;
    }
    // 退避后重试 1 次
    await new Promise((resolve) => setTimeout(resolve, RETRY_BACKOFF_MS));
    try {
      const receipt = await adapter.send(record);
      return { ...receipt, retried: true };
    } catch (secondError) {
      const message = secondError instanceof Error
        ? secondError.message
        : String(secondError);
      throw buildWohError(
        "WOH_TOOL_UNAVAILABLE",
        `writeOutbox(${adapter.name}): retry failed after 1 attempt`,
        message,
      );
    }
  }
}

/** 内部辅助:导出 adapter 类与默认构造,便于 bin/woh.ts CLI 切换模式。 */
export const __internal = {
  RETRY_BACKOFF_MS,
};