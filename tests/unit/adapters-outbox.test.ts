/**
 * tests/unit/adapters-outbox.test.ts
 *
 * 覆盖 Task 19 验收:
 *  - file: 模式默认行为:写一个 .json 文件 + 包含 kind / payload /
 *    trace_id / requested_at;locator 返回绝对路径;
 *  - file: 模式 trace_id 含非法字符时安全替换为下划线(避免越权写
 *    任意路径);
 *  - http: 模式:用可注入的 fetch mock 验证 POST + JSON body + endpoint
 *    解析 + 非 2xx 抛错;
 *  - writeOutbox 默认走 active adapter(可被 setOutboxAdapter 替换),
 *    失败自动重试 1 次,重试后仍失败抛 WOH_TOOL_UNAVAILABLE;
 *  - 入参校验:缺 kind / payload 非对象 / 空 trace_id → WOH_INVALID_ARGUMENT;
 *  - teardown: __resetOutboxAdapter 把 adapter 重置为 file 默认;
 *
 * 不直接 mock 网络栈(避免引入 nock 等额外依赖);改用 setOutboxAdapter
 * 注入 stub adapter,验证 retry + error mapping 行为。
 */

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const TMP_DIR = path.join(os.tmpdir(), `woh-outbox-${Date.now()}-${process.pid}`);
fs.mkdirSync(TMP_DIR, { recursive: true });
const TMP_OUTBOX = path.join(TMP_DIR, "outbox");
process.env.WOH_OUTBOX_DIR = TMP_OUTBOX;

import {
  writeOutbox,
  FileOutboxAdapter,
  HttpOutboxAdapter,
  setOutboxAdapter,
  getOutboxAdapter,
  __resetOutboxAdapter,
  type OutboxAdapter,
  type OutboxReceipt,
  type OutboxRecord,
} from "../../src/adapters/outbox.js";
import { wohErrorCode } from "../../src/runtime/errors.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 测试用 stub adapter:可控制 send 的成功/失败次数与回执。 */
class StubAdapter implements OutboxAdapter {
  readonly name: string;
  readonly calls: OutboxRecord[] = [];
  /** 第 N 次 send 调用时的行为:第 1 次失败 / 第 2 次成功,演示重试。 */
  readonly failFirstN: number;
  /** 第 3+ 次 send 失败时的报错 message。 */
  readonly errorMessage: string;
  /** 自定义 locator(默认由调用计数派生)。 */
  readonly locatorPrefix: string;

  constructor(opts: {
    name?: string;
    failFirstN?: number;
    errorMessage?: string;
    locatorPrefix?: string;
  } = {}) {
    this.name = opts.name ?? "stub";
    this.failFirstN = opts.failFirstN ?? 0;
    this.errorMessage = opts.errorMessage ?? "stub send failure";
    this.locatorPrefix = opts.locatorPrefix ?? "stub://locator";
  }

  async send(record: OutboxRecord): Promise<OutboxReceipt> {
    this.calls.push(record);
    if (this.calls.length <= this.failFirstN) {
      throw new Error(this.errorMessage);
    }
    return {
      locator: `${this.locatorPrefix}/${record.trace_id}/${this.calls.length}`,
      kind: record.kind,
      trace_id: record.trace_id,
      retried: false,
    };
  }
}

before(() => {
  // 默认 adapter 在 import 时已设为 file,无需额外动作。
});

after(async () => {
  __resetOutboxAdapter();
  await fs.promises.rm(TMP_DIR, { recursive: true, force: true }).catch(() => {
    // ignore cleanup errors
  });
});

beforeEach(() => {
  __resetOutboxAdapter();
});

test("file: mode writes a JSON file with kind/payload/trace_id/requested_at", async () => {
  const adapter = new FileOutboxAdapter({ dir: TMP_OUTBOX });
  setOutboxAdapter(adapter);

  const receipt = await writeOutbox(
    "supervisor_takeover_request",
    {
      workorder_id: "<EXAMPLE_WO_CT_001>",
      space_id: "<EXAMPLE_SPACE_CT_001>",
      reason: "A 类工单现场需班长现场确认",
    },
    "trace-<EXAMPLE_T_001>",
    { metadata: { actor: "system:request_confirmation" } },
  );

  assert.equal(receipt.kind, "supervisor_takeover_request");
  assert.equal(receipt.trace_id, "trace-<EXAMPLE_T_001>");
  assert.equal(receipt.retried, false);
  assert.ok(receipt.locator.endsWith("outbox-trace-_EXAMPLE_T_001_.json"));

  const filePath = receipt.locator;
  assert.ok(fs.existsSync(filePath), `expected file at ${filePath}`);
  const body = JSON.parse(fs.readFileSync(filePath, "utf-8"));
  assert.equal(body.kind, "supervisor_takeover_request");
  assert.equal(body.trace_id, "trace-<EXAMPLE_T_001>");
  assert.equal(body.payload.workorder_id, "<EXAMPLE_WO_CT_001>");
  assert.equal(body.metadata.actor, "system:request_confirmation");
  assert.match(body.requested_at, /^\d{4}-\d{2}-\d{2}T/);

  // 验证 metadata 也写到磁盘(可观测 trace 上下文)。
  assert.equal(body.metadata.actor, "system:request_confirmation");
});

test("file: mode uses WOH_OUTBOX_DIR when no options.dir is provided", async () => {
  // 上面已设置 process.env.WOH_OUTBOX_DIR=TMP_OUTBOX,这里只换一个 trace_id 验证。
  const adapter = new FileOutboxAdapter();
  setOutboxAdapter(adapter);

  const receipt = await writeOutbox(
    "workorder_completed",
    { workorder_id: "<EXAMPLE_WO_VENT_001>", engineer_id: "<EXAMPLE_ENG_WANG>" },
    "trace-<EXAMPLE_T_VENT>",
  );
  assert.ok(receipt.locator.startsWith(TMP_OUTBOX));
  assert.ok(fs.existsSync(receipt.locator));
});

test("writeOutbox retries once on first failure and returns retried=true", async () => {
  const stub = new StubAdapter({
    failFirstN: 1,
    locatorPrefix: "stub://retry",
  });
  setOutboxAdapter(stub);

  const receipt = await writeOutbox(
    "parts_reorder_draft",
    { part_code: "CT_TUBE", suggested_qty: 5 },
    "trace-<EXAMPLE_T_RETRY>",
  );

  assert.equal(stub.calls.length, 2, "stub.send should be called twice (initial + retry)");
  assert.equal(receipt.retried, true);
  assert.equal(receipt.trace_id, "trace-<EXAMPLE_T_RETRY>");
  assert.equal(receipt.kind, "parts_reorder_draft");
  // stub 不做文件名消毒,trace_id 原样回显
  assert.equal(receipt.locator, "stub://retry/trace-<EXAMPLE_T_RETRY>/2");
});

test("writeOutbox raises WOH_TOOL_UNAVAILABLE after retry also fails", async () => {
  const stub = new StubAdapter({
    failFirstN: 99,
    errorMessage: "downstream write failure",
  });
  setOutboxAdapter(stub);

  await assert.rejects(
    () =>
      writeOutbox(
        "space_state_change",
        { space_id: "<EXAMPLE_SPACE_X>", state: "blocked" },
        "trace-<EXAMPLE_T_DOUBLE_FAIL>",
      ),
    (err: unknown) => {
      assert.equal(wohErrorCode(err), "WOH_TOOL_UNAVAILABLE");
      const message = err instanceof Error ? err.message : String(err);
      assert.match(message, /retry failed after 1 attempt/);
      return true;
    },
  );

  assert.equal(stub.calls.length, 2, "stub.send should be called twice even on persistent failure");
});

test("writeOutbox retry=false skips the second attempt and surfaces original error", async () => {
  const stub = new StubAdapter({
    failFirstN: 99,
    errorMessage: "no retry wanted",
  });
  setOutboxAdapter(stub);

  await assert.rejects(
    () =>
      writeOutbox(
        "workorder_completed",
        { workorder_id: "<EXAMPLE_WO_NO_RETRY>" },
        "trace-<EXAMPLE_T_NORETRY>",
        { retry: false },
      ),
    (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      assert.match(message, /no retry wanted/);
      // 不应是 WOH_TOOL_UNAVAILABLE 包装,因为 retry=false 直接抛出。
      assert.notEqual(wohErrorCode(err), "WOH_TOOL_UNAVAILABLE");
      return true;
    },
  );
  assert.equal(stub.calls.length, 1, "retry=false should call send only once");
});

test("writeOutbox validates kind / payload / trace_id", async () => {
  // 空 kind → 抛错
  await assert.rejects(
    () => writeOutbox("" as never, { x: 1 }, "trace-<EXAMPLE_T_INVALID_KIND>"),
    (err: unknown) => {
      assert.equal(wohErrorCode(err), "WOH_INVALID_ARGUMENT");
      return true;
    },
  );
  // payload 非对象(数组) → 抛错
  await assert.rejects(
    () => writeOutbox("space_state_change", [] as unknown as Record<string, unknown>, "trace-<EXAMPLE_T_INVALID_PAYLOAD>"),
    (err: unknown) => {
      assert.equal(wohErrorCode(err), "WOH_INVALID_ARGUMENT");
      return true;
    },
  );
  // payload 是 null → 抛错
  await assert.rejects(
    () => writeOutbox("space_state_change", null as unknown as Record<string, unknown>, "trace-<EXAMPLE_T_NULL_PAYLOAD>"),
    (err: unknown) => {
      assert.equal(wohErrorCode(err), "WOH_INVALID_ARGUMENT");
      return true;
    },
  );
  // 空 trace_id → 抛错
  await assert.rejects(
    () => writeOutbox("space_state_change", { x: 1 }, ""),
    (err: unknown) => {
      assert.equal(wohErrorCode(err), "WOH_INVALID_ARGUMENT");
      return true;
    },
  );
});

test("writeOutbox uses options.adapter override for one-shot delivery", async () => {
  // 不替换全局 adapter,只传 options.adapter 即可用 stub 投递一次。
  const stub = new StubAdapter({ locatorPrefix: "stub://oneshot" });
  const receipt = await writeOutbox(
    "supervisor_takeover_request",
    { workorder_id: "<EXAMPLE_WO_ONESHOT>" },
    "trace-<EXAMPLE_T_ONESHOT>",
    { adapter: stub },
  );
  assert.equal(stub.calls.length, 1);
  assert.match(receipt.locator, /^stub:\/\/oneshot\//);
  // 全局 adapter 仍是 file(被 beforeEach 重置过)
  assert.equal(getOutboxAdapter().name, "file");
});

test("HttpOutboxAdapter sends POST with JSON body and parses locator from response", async () => {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : (input as URL).toString();
    calls.push({ url, init });
    return new Response(JSON.stringify({ message_id: "msg-<EXAMPLE_REMOTE_001>" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const adapter = new HttpOutboxAdapter({
    endpoint: "http://example.test/woh-outbox",
    fetchImpl: fakeFetch,
  });
  const record: OutboxRecord = {
    kind: "workorder_completed",
    payload: { workorder_id: "<EXAMPLE_WO_HTTP_001>" },
    trace_id: "trace-<EXAMPLE_T_HTTP>",
    requested_at: new Date().toISOString(),
  };

  const receipt = await adapter.send(record);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://example.test/woh-outbox");
  assert.equal(calls[0].init?.method, "POST");
  const body = JSON.parse(calls[0].init?.body as string);
  assert.equal(body.trace_id, "trace-<EXAMPLE_T_HTTP>");
  assert.equal(body.kind, "workorder_completed");
  assert.equal(receipt.locator, "msg-<EXAMPLE_REMOTE_001>");
});

test("HttpOutboxAdapter falls back to default locator when response is not JSON", async () => {
  const fakeFetch: typeof fetch = async () =>
    new Response("plain text response", { status: 200 });
  const adapter = new HttpOutboxAdapter({
    endpoint: "http://example.test/woh-outbox",
    fetchImpl: fakeFetch,
  });
  const receipt = await adapter.send({
    kind: "workorder_completed",
    payload: { workorder_id: "<EXAMPLE_WO_HTTP_002>" },
    trace_id: "trace-<EXAMPLE_T_HTTP2>",
    requested_at: new Date().toISOString(),
  });
  assert.equal(receipt.locator, "http://example.test/woh-outbox#trace-<EXAMPLE_T_HTTP2>");
});

test("HttpOutboxAdapter throws when response status is non-2xx", async () => {
  const fakeFetch: typeof fetch = async () =>
    new Response("upstream busy", { status: 503 });
  const adapter = new HttpOutboxAdapter({
    endpoint: "http://example.test/woh-outbox",
    fetchImpl: fakeFetch,
  });
  await assert.rejects(
    () =>
      adapter.send({
        kind: "workorder_completed",
        payload: { x: 1 },
        trace_id: "trace-<EXAMPLE_T_HTTP3>",
        requested_at: new Date().toISOString(),
      }),
    (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      assert.match(message, /returned 503/);
      return true;
    },
  );
});

test("HttpOutboxAdapter propagates fetch rejection (network down)", async () => {
  const fakeFetch: typeof fetch = async () => {
    throw new TypeError("fetch failed: ECONNREFUSED");
  };
  const adapter = new HttpOutboxAdapter({
    endpoint: "http://example.test/woh-outbox",
    fetchImpl: fakeFetch,
  });
  await assert.rejects(
    () =>
      adapter.send({
        kind: "workorder_completed",
        payload: { x: 1 },
        trace_id: "trace-<EXAMPLE_T_HTTP4>",
        requested_at: new Date().toISOString(),
      }),
    (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      assert.match(message, /ECONNREFUSED/);
      return true;
    },
  );
});

test("writeOutbox via HttpOutboxAdapter goes through fetch and gets remote locator", async () => {
  const fakeFetch: typeof fetch = async () =>
    new Response(JSON.stringify({ message_id: "remote-<EXAMPLE_RID>" }), {
      status: 200,
    });
  const httpAdapter = new HttpOutboxAdapter({
    endpoint: "http://example.test/woh-outbox",
    fetchImpl: fakeFetch,
  });
  setOutboxAdapter(httpAdapter);

  const receipt = await writeOutbox(
    "supervisor_takeover_request",
    { workorder_id: "<EXAMPLE_WO_HTTP_INTL>" },
    "trace-<EXAMPLE_T_HTTP_INTL>",
  );
  assert.equal(receipt.locator, "remote-<EXAMPLE_RID>");
  assert.equal(receipt.retried, false);
  assert.equal(getOutboxAdapter().name, "http");
});

test("setOutboxAdapter returns the previous adapter (allow swap chains)", () => {
  const a = new FileOutboxAdapter();
  const b = new StubAdapter();
  const prev1 = setOutboxAdapter(a);
  assert.equal(prev1.name, "file"); // 之前是默认 file
  const prev2 = setOutboxAdapter(b);
  assert.equal(prev2.name, "file");
  assert.equal(getOutboxAdapter().name, "stub");
  __resetOutboxAdapter();
  assert.equal(getOutboxAdapter().name, "file");
});

test("trace_id with slashes is sanitized to underscores in file: filename", async () => {
  const adapter = new FileOutboxAdapter({ dir: TMP_OUTBOX });
  setOutboxAdapter(adapter);
  const receipt = await writeOutbox(
    "workorder_completed",
    { workorder_id: "<EXAMPLE_WO_SLASH>" },
    "trace/a/b",
  );
  // 'a/b' 中 '/' 与 '\' 不是 filename 合法字符,会被替换为 '_'
  assert.match(receipt.locator, /outbox-trace_a_b\.json$/);
  assert.ok(fs.existsSync(receipt.locator));
});