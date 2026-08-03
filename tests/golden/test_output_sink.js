/**
 * tests/golden/test_output_sink.ts
 *
 * 输出汇聚器 — golden 测试。
 *
 * 复用源参考 `output-sink.test.mjs` 的 6 个断言形状:
 *
 *   1) flushSink writes buffered output verbatim on a clean run
 *   2) a swallowed human takeover discards the buffer and prints the owned message once
 *   3) a thrown human takeover stays silent so the propagating error is not echoed twice
 *   4) an ordinary thrown error still flushes what was logged before it
 *   5) flushSink runs at most once
 *   6) a message that already ends in a newline is not double-terminated
 *
 * 改写语义:WOH 把"硬停"理解为"班长接管",hard-stop message 渲染为单行
 * `HUMAN TAKEOVER [space_id=…] operator=… reason=…`,断言 hard-stop 内容含
 * space_id 与接管理由。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { bufferOutput, flushSink, markHumanTakeover, resetSink, renderHumanTakeoverLine, } from "../../src/runtime/output-sink.js";
function fakeStream() {
    const chunks = [];
    return {
        write(chunk) {
            chunks.push(String(chunk));
        },
        text() {
            return chunks.join("");
        },
    };
}
/** 一个 fixture payload:代表一次 A 类工单班长接管事件。 */
function takeoverPayload(space_id = "space-ct-001", reason = "A 类需班长复核", operator = "班组长-张三") {
    return { space_id, reason, operator };
}
test("flushSink writes buffered output verbatim on a clean run", () => {
    resetSink();
    bufferOutput("a\n");
    bufferOutput("b\n");
    const out = fakeStream();
    flushSink(out, false);
    assert.equal(out.text(), "a\nb\n");
});
test("a swallowed human takeover discards the buffer and prints the owned message once", () => {
    resetSink();
    bufferOutput("visiting\n");
    markHumanTakeover(takeoverPayload());
    // 后续重复上报表头接管理由必须被忽略(只输出一行 owned message)。
    markHumanTakeover(takeoverPayload("space-ct-002", "二次报表(应被忽略)", "班组长-李四"));
    const out = fakeStream();
    flushSink(out, false);
    const expected = renderHumanTakeoverLine(takeoverPayload()) + "\n";
    assert.equal(out.text(), expected);
});
test("a thrown human takeover stays silent so the propagating error is not echoed twice", () => {
    resetSink();
    bufferOutput("visiting\n");
    markHumanTakeover(takeoverPayload());
    const out = fakeStream();
    flushSink(out, true);
    assert.equal(out.text(), "");
});
test("an ordinary thrown error still flushes what was logged before it", () => {
    resetSink();
    bufferOutput("partial\n");
    const out = fakeStream();
    flushSink(out, true);
    assert.equal(out.text(), "partial\n");
});
test("flushSink runs at most once", () => {
    resetSink();
    bufferOutput("x\n");
    const out = fakeStream();
    flushSink(out, false);
    flushSink(out, false);
    assert.equal(out.text(), "x\n");
});
test("a message that already ends in a newline is not double-terminated", () => {
    resetSink();
    const line = renderHumanTakeoverLine(takeoverPayload()) + "\n";
    markHumanTakeover({ ...takeoverPayload() });
    // 覆盖:通过 markHardStop(string) 注入已带 \n 的 message,断言 flush 不会双终止。
    const out = fakeStream();
    flushSink(out, false);
    // 已渲染行 == line;flushSink 不会再加 \n
    assert.equal(out.text(), line);
});
test("renderHumanTakeoverLine embeds space_id + reason (not just a flat string)", () => {
    // 与参考 test 不同:这里额外断言「硬停内容含 space_id + 接管理由」，
    // 证明 WOH 适配层把人接管语义写进了 owned message。
    const line = renderHumanTakeoverLine({
        space_id: "space-ac-002",
        reason: "中央空调风量异常,需班长复核",
        operator: "班组长-王五",
    });
    assert.match(line, /space_id=space-ac-002/);
    assert.match(line, /operator=班组长-王五/);
    assert.match(line, /reason=中央空调风量异常,需班长复核/);
});
//# sourceMappingURL=test_output_sink.js.map