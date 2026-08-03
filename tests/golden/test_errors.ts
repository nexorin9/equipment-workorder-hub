/**
 * tests/golden/test_errors.ts
 *
 * WOH 错误码 — golden 测试。
 *
 * 复用源参考 `ego-errors.test.mjs` 的 4 个核心断言形状:
 *
 *   1) `wohErrorCode` 从所有 err 形态抽出 code(resolved obj / Error 携带 .error_code /
 *      裸已知 code / 未来 code 透传 / 缺失 code 返回 undefined)。
 *   2) `isWohErrorCode` 仅收窄到已知 code 集合(未来 code / undefined → false)。
 *   3) `resolveWohError` 在 owned code 下用 WOH 静态文案替换原生 message(无原生 id 痕迹);
 *      在未知 future code 下透传原生 message;在 WOH 不拥有的 code 下走原生 message;
 *      裸非 owned code 走 code 兜底;裸 owned code 走 id-less 文案块。
 *   4) `isHumanTakeoverError` 按 stable code 判断,不看 message;wording 含接管字样但
 *      无 code → false;非接管 code → false。
 *
 * WOH 适配差异断言:hard-stop 类文案必须显式引用
 * `taskSpaces.claim(space_id)` / 班长接管提示,且不暴露原生 error 中的具体 space 数字。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  WOH_ERROR_CODES,
  isWohErrorCode,
  wohErrorCode,
  resolveWohError,
  isHumanTakeoverError,
  buildWohError,
  assertNoWohError,
  formatWohError,
} from "../../src/runtime/errors.js";

test("wohErrorCode extracts the code from every error shape", () => {
  // resolved { error, error_code } object
  assert.equal(
    wohErrorCode({ error: "nope", error_code: "WOH_BROWSER_UNAVAILABLE" }),
    "WOH_BROWSER_UNAVAILABLE",
  );
  // rejected / thrown Error carrying .error_code
  const err = Object.assign(new Error("boom"), {
    error_code: "WOH_PARTS_LOW",
  });
  assert.equal(wohErrorCode(err), "WOH_PARTS_LOW");
  // bare known code string
  assert.equal(
    wohErrorCode("WOH_HUMAN_TAKEOVER"),
    "WOH_HUMAN_TAKEOVER",
  );
  // future code this build does not know about is still returned
  assert.equal(
    wohErrorCode({ error_code: "WOH_FUTURE_CODE" }),
    "WOH_FUTURE_CODE",
  );
  // no code present → undefined
  assert.equal(wohErrorCode({ error: "plain message" }), undefined);
  assert.equal(wohErrorCode(new Error("plain message")), undefined);
  assert.equal(wohErrorCode(undefined), undefined);
});

test("isWohErrorCode narrows to known codes only", () => {
  assert.equal(isWohErrorCode("WOH_TASK_SPACE_NOT_FOUND"), true);
  assert.equal(isWohErrorCode("WOH_AWAITING_HUMAN"), true);
  assert.equal(isWohErrorCode("WOH_FUTURE_CODE"), false);
  assert.equal(isWohErrorCode(undefined), false);
  assert.equal(isWohErrorCode(42), false);
  // 全量已知码列表应当收窄为 true
  for (const code of WOH_ERROR_CODES) {
    assert.equal(isWohErrorCode(code), true);
  }
});

test("resolveWohError overrides the native error message with the owned wording for an owned code", () => {
  const { code, message } = resolveWohError({
    error: "工单空间 7 已不在 agent 名下",
    error_code: "WOH_TASK_SPACE_INACTIVE",
  });
  assert.equal(code, "WOH_TASK_SPACE_INACTIVE");
  // Owned id-less guidance 替换原生 "工单空间 7 ..." 文本
  assert.match(message, /taskSpaces\.claim\(space_id\)/);
  assert.match(message, /班长/);
  assert.doesNotMatch(message, /\b7\b/);
  assert.doesNotMatch(message, /工单空间 7/);
});

test("resolveWohError keeps the native error message for an unknown future code", () => {
  assert.deepEqual(
    resolveWohError({
      error: "Some build-specific detail",
      error_code: "WOH_FUTURE_CODE",
    }),
    {
      code: "WOH_FUTURE_CODE",
      message: "Some build-specific detail",
    },
  );
});

test("resolveWohError defers to the native error message for a code WOH does not own", () => {
  // WOH_OPERATION_FAILED 不在 owned 表里(实际客户端 wording 更具体)
  assert.deepEqual(
    resolveWohError({
      error: "Failed to create workorder space",
      error_code: "WOH_OPERATION_FAILED",
    }),
    {
      code: "WOH_OPERATION_FAILED",
      message: "Failed to create workorder space",
    },
  );
});

test("resolveWohError falls back to the raw code for a bare non-owned code", () => {
  // WOH_TASK_SPACE_NOT_SELECTED 不在 owned 表里,且裸 code 没有原生 message
  assert.deepEqual(resolveWohError("WOH_TASK_SPACE_NOT_SELECTED"), {
    code: "WOH_TASK_SPACE_NOT_SELECTED",
    message: "WOH_TASK_SPACE_NOT_SELECTED",
  });
});

test("resolveWohError uses the id-less guidance block for a bare human-takeover code", () => {
  const { code, message } = resolveWohError("WOH_HUMAN_TAKEOVER");
  assert.equal(code, "WOH_HUMAN_TAKEOVER");
  assert.match(message, /已被班长接管/);
  assert.match(message, /不要重试/);
  // 不暴露 <id> 痕迹
  assert.doesNotMatch(message, /<id>/);
});

test("resolveWohError falls back to the raw code, then a generic message", () => {
  assert.deepEqual(resolveWohError({ error_code: "WOH_FUTURE_CODE" }), {
    code: "WOH_FUTURE_CODE",
    message: "WOH_FUTURE_CODE",
  });
  assert.deepEqual(resolveWohError({}), {
    code: undefined,
    message: "Unknown WOH error",
  });
});

test("isHumanTakeoverError keys on the stable code, not wording", () => {
  // 携带 WOH_HUMAN_TAKEOVER code → true
  assert.equal(
    isHumanTakeoverError(
      Object.assign(new Error("anything at all"), {
        error_code: "WOH_HUMAN_TAKEOVER",
      }),
    ),
    true,
  );
  // 携带 WOH_TASK_SPACE_INACTIVE code → true(语义也是接管)
  assert.equal(
    isHumanTakeoverError({ error_code: "WOH_TASK_SPACE_INACTIVE" }),
    true,
  );
  // wording 含"接管"字样但 code 是别的 → false
  assert.equal(
    isHumanTakeoverError(new Error("班长接管")),
    false,
  );
  // 其他 code → false
  assert.equal(
    isHumanTakeoverError({ error_code: "WOH_PARTS_LOW" }),
    false,
  );
  assert.equal(isHumanTakeoverError(undefined), false);
});

test("buildWohError attaches error_code and respects op prefix", () => {
  const err = buildWohError("WOH_TOOL_UNAVAILABLE", "read_equipment");
  assert.equal(err.error_code, "WOH_TOOL_UNAVAILABLE");
  assert.match(err.message, /^read_equipment: /);
});

test("buildWohError omits the prefix when no op is given", () => {
  const err = buildWohError("WOH_PARTS_LOW");
  assert.equal(err.error_code, "WOH_PARTS_LOW");
  assert.doesNotMatch(err.message, /^[^:]+: /);
});

test("assertNoWohError resolves the message via the code and attaches error_code", () => {
  try {
    assertNoWohError(
      {
        error: "Space not selected",
        error_code: "WOH_TASK_SPACE_NOT_SELECTED",
      },
      "claimSpace",
    );
    assert.fail("expected assertNoWohError to throw");
  } catch (err) {
    assert.match((err as Error).message, /^claimSpace: /);
    assert.equal(
      (err as Error & { error_code?: string }).error_code,
      "WOH_TASK_SPACE_NOT_SELECTED",
    );
  }
});

test("assertNoWohError omits the prefix when no op is given", () => {
  try {
    assertNoWohError({
      error: "The workorder space is inactive: 10",
      error_code: "WOH_TASK_SPACE_INACTIVE",
    });
    assert.fail("expected assertNoWohError to throw");
  } catch (err) {
    // 无 op → 没有 "<op>: " 前缀;owned block 直接开头
    assert.match((err as Error).message, /^工单空间已不在当前 agent 名下/);
    assert.match((err as Error).message, /taskSpaces\.claim\(space_id\)/);
    assert.doesNotMatch((err as Error).message, /\b10\b/);
    assert.equal(
      (err as Error & { error_code?: string }).error_code,
      "WOH_TASK_SPACE_INACTIVE",
    );
  }
});

test("assertNoWohError passes through results with no error", () => {
  const ok = { workorders: [] };
  assert.equal(assertNoWohError(ok, "listWorkorders"), ok);
});

test("formatWohError handles strings, objects, errors, nullish", () => {
  assert.equal(formatWohError("plain"), "plain");
  assert.equal(formatWohError({ message: "m" }), "m");
  assert.equal(formatWohError(new Error("e")), "e");
  assert.equal(formatWohError(null), "null");
  assert.equal(formatWohError(undefined), "undefined");
});