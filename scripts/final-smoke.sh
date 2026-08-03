#!/usr/bin/env bash
# final-smoke.sh — 后勤工单中枢(WOH)端到端冒烟脚本
#
# 顺序:
#   1. pnpm test 全套件
#   2. 启动后端(Fastify + better-sqlite3)后台
#   3. 等待 /ready 200
#   4. curl /health + /ready
#   5. 投递 1 条脱敏 fixture 到 data/inbox-smoke/(File Drop)
#   6. 通过 SDK 跑完 1 个 space 全生命周期,导出审计包
#   7. 验证审计包 JSON 合法 + 关键字段
#   8. 关闭后端后台进程
#   9. exit 0
#
# 退出码:
#   0  全部步骤通过
#   非0 任意步骤失败(打印 [smoke] 失败原因,日志路径)
#
# 注意:
#   - 复用 scripts/demo.sh 已验证的 SDK 路径;
#     REST 路由 /workorders /spaces /events 在 Task 24/25 落地后
#     可改为 curl 验证(本轮先走 SDK 路径)。
#   - SMOKE_INBOX / SMOKE_AUDIT_DIR / SMOKE_DB 在脚本退出时隔离清理,
#     不污染主项目 data/。

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ROUND_ROOT="$(cd "$PROJECT_DIR/.." && pwd)"
ROUND_LOG_DIR="$ROUND_ROOT/logs"
mkdir -p "$ROUND_LOG_DIR"

# 使用 .nenv-22 的 node / pnpm 路径,避免 better-sqlite3 ABI 错配。
NENV_DIR="$ROUND_ROOT/.nenv-22"
if [ -x "$NENV_DIR/bin/node" ]; then
  export PATH="$NENV_DIR/bin:$PATH"
fi

SMOKE_PORT="${WOH_SMOKE_PORT:-8090}"
SMOKE_API_KEY="final-smoke-$(date +%s)"
SMOKE_DB="./data/woh-smoke.db"
SMOKE_INBOX="./data/inbox-smoke"
SMOKE_OUTBOX="./data/outbox-smoke"
SMOKE_AUDIT_DIR="./data/audit-smoke"

mkdir -p "$SMOKE_INBOX" "$SMOKE_OUTBOX" "$SMOKE_AUDIT_DIR"

BACKEND_PID=""

cleanup() {
  local code=$?
  if [ -n "$BACKEND_PID" ] && kill -0 "$BACKEND_PID" 2>/dev/null; then
    kill -TERM "$BACKEND_PID" 2>/dev/null || true
    sleep 0.5
    kill -KILL "$BACKEND_PID" 2>/dev/null || true
  fi
  rm -rf "$SMOKE_INBOX" "$SMOKE_AUDIT_DIR" 2>/dev/null
  rm -f "$SMOKE_DB" "$SMOKE_DB-shm" "$SMOKE_DB-wal" 2>/dev/null
  if [ $code -eq 0 ]; then
    echo "[smoke] PASS exit 0"
  else
    echo "[smoke] FAIL exit $code"
  fi
  exit $code
}
trap cleanup EXIT INT TERM

cd "$PROJECT_DIR"

# ---- 1) 运行全测试套件 ----
echo "[smoke] 1/9 运行全测试套件 ..."
PATH="$NENV_DIR/bin:$PATH" pnpm test > "$ROUND_LOG_DIR/task14-final-smoke-tests.log" 2>&1
TEST_RC=$?
if [ $TEST_RC -ne 0 ]; then
  echo "[smoke] 测试套件失败 RC=$TEST_RC,日志: $ROUND_LOG_DIR/task14-final-smoke-tests.log"
  exit $TEST_RC
fi
TESTS_PASSED=$(tail -10 "$ROUND_LOG_DIR/task14-final-smoke-tests.log" | grep -E "# tests" | tail -1)
echo "[smoke] 测试套件全绿 $TESTS_PASSED"

# ---- 2) 启动后端 ----
echo "[smoke] 2/9 启动后端(dist/api/server.js)后台 PID... 端口 $SMOKE_PORT"
PATH="$NENV_DIR/bin:$PATH" \
  WOH_API_KEY="$SMOKE_API_KEY" \
  WOH_PORT="$SMOKE_PORT" \
  WOH_HOST=127.0.0.1 \
  WOH_DB_PATH="$SMOKE_DB" \
  WOH_INBOX_DIR="$SMOKE_INBOX" \
  WOH_OUTBOX_DIR="$SMOKE_OUTBOX" \
  WOH_LOG_LEVEL=warn \
  WOH_AUTH_DISABLED=1 \
  nohup node dist/api/server.js > "$ROUND_LOG_DIR/task14-final-smoke-backend.log" 2>&1 &
BACKEND_PID=$!
echo "[smoke] 后台 PID=$BACKEND_PID"

# ---- 3) 等待 /ready ----
echo "[smoke] 3/9 等待 /ready 200 ..."
for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  CODE=$(curl -sS -o /dev/null -w "%{http_code}" "http://127.0.0.1:$SMOKE_PORT/ready" 2>/dev/null || echo 000)
  if [ "$CODE" = "200" ]; then
    echo "[smoke] /ready 在 $i 次尝试后返回 200"
    break
  fi
  sleep 0.5
done
if [ "$CODE" != "200" ]; then
  echo "[smoke] /ready 始终未 200,日志: $ROUND_LOG_DIR/task14-final-smoke-backend.log"
  exit 1
fi

# ---- 4) curl /health + /ready ----
echo "[smoke] 4/9 curl /health + /ready ..."
HEALTH_JSON=$(curl -sS "http://127.0.0.1:$SMOKE_PORT/health")
READY_JSON=$(curl -sS "http://127.0.0.1:$SMOKE_PORT/ready")
echo "[smoke] /health: $HEALTH_JSON"
echo "[smoke] /ready : ${READY_JSON:0:160}..."
if ! echo "$HEALTH_JSON" | grep -q '"status":"alive"' ; then
  echo "[smoke] /health 缺少 alive 字段"
  exit 1
fi
if ! echo "$READY_JSON" | grep -q '"status":"ready"' ; then
  echo "[smoke] /ready 缺少 ready 字段"
  exit 1
fi

# ---- 5) 投递 1 条脱敏 fixture(File Drop 入站)----
echo "[smoke] 5/9 投递 1 条脱敏 fixture → File Drop 入站 ..."
if [ ! -f "fixtures/workorders/example-ct.json" ]; then
  echo "[smoke] fixture 缺失: fixtures/workorders/example-ct.json"
  exit 1
fi
FIXTURE_NAME="incoming-ct-smoke-$$.json"
cp "fixtures/workorders/example-ct.json" "$SMOKE_INBOX/$FIXTURE_NAME"
if [ ! -f "$SMOKE_INBOX/$FIXTURE_NAME" ]; then
  echo "[smoke] fixture 复制失败"
  exit 1
fi
echo "[smoke] fixture 已落 $SMOKE_INBOX/$FIXTURE_NAME"

# ---- 6) 写一次性 TS runner + SDK 全生命周期 + 导出审计包 ----
echo "[smoke] 6/9 写一次性 runner.ts + 调用 SDK 推进 1 个 space ..."
RUNNER_DIR=".smoke-runner"
mkdir -p "$RUNNER_DIR"
cat > "$RUNNER_DIR/runner.ts" <<'TS_EOF'
// 一次性 TS runner:投递已落盘的 fixture → 1 个 space →
// 工程师 claim → 4 步工具栈 → complete → 导出审计包 JSON。
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

const PROJECT = process.cwd();
const inbox = process.env.WOH_INBOX_DIR || "./data/inbox-smoke";
const outDir = process.env.WOH_SMOKE_AUDIT_DIR || "./data/audit-smoke";

const { getDb } = await import(path.join(PROJECT, "src/adapters/db.ts"));
const { ingestWorkorderEvent, parseWorkorderEvent } = await import(
  path.join(PROJECT, "src/adapters/inbox.ts")
);
const { createSpace, claim, runStep, complete, hashOf } = await import(
  path.join(PROJECT, "src/runtime/space.ts")
);
const { buildAuditPackage, appendStep, appendHumanAction } = await import(
  path.join(PROJECT, "src/audit/trail.ts")
);
const { setToolOverride } = await import(path.join(PROJECT, "src/runtime/state.ts"));
const types = await import(path.join(PROJECT, "src/tools/registry.ts"));

// 触发工具自注册(模块顶层 import 时会调用 registerTool)
await import(path.join(PROJECT, "src/tools/equipment.ts"));
await import(path.join(PROJECT, "src/tools/history.ts"));

const fixName = process.env.WOH_SMOKE_FIXTURE_NAME;
if (!fixName) throw new Error("WOH_SMOKE_FIXTURE_NAME missing");

const db = getDb();

// 注入 mock 工具(Task 16/17 真实落地前先 mock,不全阻塞 e2e)
const overrides: Map<string, types.ToolHandler> = new Map();
const mk = (name: string): types.ToolHandler => async (args, _ctx) => ({
  summary: `${name} mock ok`,
  hash: hashOf({ tool: name, args }),
  data: { tool: name, mock: true, args },
});
for (const t of [
  "read_equipment",
  "list_history",
  "check_parts",
  "load_sop",
  "request_confirmation",
  "consume_part",
]) {
  overrides.set(t, mk(t));
}
setToolOverride(overrides);

// ingest
const raw = await readFile(path.join(inbox, fixName), "utf8");
const event = parseWorkorderEvent(JSON.parse(raw));
const ingest = ingestWorkorderEvent(db, event);
const space = createSpace(event.workorder_id, ingest.space_id);

const claimed = await claim(space.space_id, "eng-smoke");

// 顺序调用 4 个工具:每次 runStep 后,显式 appendStep 写入审计包
// (与 tests/e2e/test_three_parallel_spaces.ts 同模式;runStep 自身只走
// pending + TTL,不自动写 DB)
async function step(tool: string, args: Record<string, unknown>) {
  const r = await runStep(space.space_id, { tool, args });
  appendStep(space.space_id, {
    seq: 0, // appendStep 内部自增
    tool,
    args_summary: JSON.stringify(args),
    args_hash: hashOf(args),
    result_summary: r.summary ?? "ok",
    result_hash: r.hash ?? hashOf({ tool, args }),
    operator: "eng-smoke",
    at: new Date().toISOString(),
  });
}

await step("read_equipment", { equipment_id: event.equipment_id });
await step("list_history", { equipment_id: event.equipment_id });
await step("check_parts", { part_codes: ["<EXAMPLE_PART_XRAY_TUBE>"] });
await step("load_sop", { equipment_class: "ct" });

const completed = await complete(space.space_id, {
  evidence: {
    outcome: "completed",
    summary: "CT 伪影已现场复位 + 备件已扣减",
    by: "eng-smoke",
  },
});

const pkg = buildAuditPackage(completed.space_id, db);
await mkdir(outDir, { recursive: true });
const outFile = path.join(outDir, completed.space_id + ".json");
await writeFile(outFile, JSON.stringify(pkg, null, 2));

console.log("SPACE_ID=" + completed.space_id);
console.log("AUDIT_FILE=" + outFile);
console.log("STEPS=" + (pkg.steps?.length ?? 0));
const outcomeStatus =
  typeof pkg.outcome === "object" && pkg.outcome !== null
    ? (pkg.outcome.status ?? "unknown")
    : String(pkg.outcome ?? "unknown");
console.log("OUTCOME=" + outcomeStatus);
TS_EOF

# 用 tsx 执行 runner,继承环境变量
PATH="$NENV_DIR/bin:$PATH" \
  WOH_INBOX_DIR="$SMOKE_INBOX" \
  WOH_SMOKE_AUDIT_DIR="$SMOKE_AUDIT_DIR" \
  WOH_SMOKE_FIXTURE_NAME="$FIXTURE_NAME" \
  pnpm exec tsx "$RUNNER_DIR/runner.ts" > "$ROUND_LOG_DIR/task14-final-smoke-runner.log" 2>&1
RUNNER_RC=$?
if [ $RUNNER_RC -ne 0 ]; then
  echo "[smoke] runner.ts 失败 RC=$RUNNER_RC,日志: $ROUND_LOG_DIR/task14-final-smoke-runner.log"
  tail -30 "$ROUND_LOG_DIR/task14-final-smoke-runner.log"
  exit $RUNNER_RC
fi
RUNNER_OUTPUT=$(cat "$ROUND_LOG_DIR/task14-final-smoke-runner.log")
echo "$RUNNER_OUTPUT" | sed 's/^/[smoke]   /'

SPACE_ID=$(echo "$RUNNER_OUTPUT" | grep '^SPACE_ID=' | head -1 | cut -d= -f2-)
AUDIT_FILE=$(echo "$RUNNER_OUTPUT" | grep '^AUDIT_FILE=' | head -1 | cut -d= -f2-)
OUTCOME=$(echo "$RUNNER_OUTPUT" | grep '^OUTCOME=' | head -1 | cut -d= -f2-)
STEPS=$(echo "$RUNNER_OUTPUT" | grep '^STEPS=' | head -1 | cut -d= -f2-)

if [ -z "$SPACE_ID" ] || [ -z "$AUDIT_FILE" ] || [ -z "$OUTCOME" ]; then
  echo "[smoke] runner 输出缺关键字段: SPACE_ID=$SPACE_ID AUDIT_FILE=$AUDIT_FILE OUTCOME=$OUTCOME"
  exit 1
fi
if [ "$OUTCOME" != "completed" ]; then
  echo "[smoke] space 未 completed,outcome=$OUTCOME"
  exit 1
fi
echo "[smoke] space_id=$SPACE_ID steps=$STEPS outcome=$OUTCOME audit=$AUDIT_FILE"

# ---- 7) 验证审计包 JSON 合法 + 关键字段 ----
echo "[smoke] 7/9 验证审计包 JSON 合法 + 关键字段 ..."
if [ ! -f "$AUDIT_FILE" ]; then
  echo "[smoke] 审计包文件不存在: $AUDIT_FILE"
  exit 1
fi
PATH="$NENV_DIR/bin:$PATH" node -e '
const fs = require("fs");
const f = process.argv[1];
const pkg = JSON.parse(fs.readFileSync(f, "utf8"));
const need = ["workorder_id","space_id","equipment_id","outcome","steps"];
for (const k of need) {
  if (!(k in pkg)) {
    console.error("missing field:", k);
    process.exit(1);
  }
}
if (!Array.isArray(pkg.steps) || pkg.steps.length < 4) {
  console.error("steps count must be >= 4, got:", pkg.steps?.length);
  process.exit(1);
}
const outcomeStatus = typeof pkg.outcome === "object" && pkg.outcome !== null
  ? pkg.outcome.status
  : pkg.outcome;
if (outcomeStatus !== "completed") {
  console.error("outcome.status !== completed:", outcomeStatus);
  process.exit(1);
}
console.log("audit package OK; outcome=" + outcomeStatus + " steps=" + pkg.steps.length);
' "$AUDIT_FILE"
JS_RC=$?
if [ $JS_RC -ne 0 ]; then
  exit $JS_RC
fi

# ---- 8) 关闭后端后台进程 ----
echo "[smoke] 8/9 关闭后端后台进程 PID=$BACKEND_PID ..."
kill -TERM "$BACKEND_PID" 2>/dev/null || true
sleep 1
if kill -0 "$BACKEND_PID" 2>/dev/null; then
  kill -KILL "$BACKEND_PID" 2>/dev/null || true
fi
wait "$BACKEND_PID" 2>/dev/null || true
BACKEND_PID=""
echo "[smoke] 后端已关闭"

# ---- 9) 收尾 ----
echo "[smoke] 9/9 全部 9 步完成"
exit 0
