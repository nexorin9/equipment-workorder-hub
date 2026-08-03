#!/usr/bin/env bash
# 后勤工单中枢(WOH)·端到端演示脚本
# ----------------------------------------------------------------
# 流程:
#   1) 启动 Fastify 服务(后台)
#   2) 等待 /ready 200
#   3) 投递 3 条脱敏 fixture 工单 → data/inbox/
#   4) 通过 tsx 调用 SDK 端 ingest + 3 工程师 claim/replay
#   5) 导出 1 个审计包(JSON)→ data/audit-exports/
#   6) curl /health + /ready 全 200
#   7) kill 后台服务
#   8) 输出 "演示完成"
#
# 不依赖 docker / 企微 / 真实生产数据;mock 优先,失败即退出 1。
# ----------------------------------------------------------------
set -euo pipefail

# 切到项目根目录(脚本无论从哪被调都能定位)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${PROJECT_DIR}"

# 颜色(终端可用),失败不强制
if [[ -t 1 ]]; then
  C_GREEN="\033[0;32m"; C_YELLOW="\033[0;33m"; C_RED="\033[0;31m"; C_RESET="\033[0m"
else
  C_GREEN=""; C_YELLOW=""; C_RED=""; C_RESET=""
fi

log()  { printf "%b[demo]%b %s\n" "${C_GREEN}" "${C_RESET}" "$1"; }
warn() { printf "%b[demo]%b %s\n" "${C_YELLOW}" "${C_RESET}" "$1"; }
err()  { printf "%b[demo]%b %s\n" "${C_RED}" "${C_RESET}" "$1" >&2; }

# ---- 1) 准备运行时环境 ----
mkdir -p data/inbox data/outbox data/audit-exports logs

# 端口默认 8080;若被占用改用 8088
WOH_PORT="${WOH_PORT:-8080}"
WOH_HOST="${WOH_HOST:-127.0.0.1}"
WOH_API_KEY="${WOH_API_KEY:-demo-$(date +%s)}"
export WOH_PORT WOH_HOST WOH_API_KEY
export WOH_DB_PATH="${WOH_DB_PATH:-./data/woh.db}"
export WOH_INBOX_DIR="${WOH_INBOX_DIR:-./data/inbox}"
export WOH_OUTBOX_DIR="${WOH_OUTBOX_DIR:-./data/outbox}"
export WOH_LOG_LEVEL="${WOH_LOG_LEVEL:-warn}"
export NODE_ENV="${NODE_ENV:-development}"

# 选择运行方式:已编译 → node dist/;否则 → tsx src/
PNPM_OK=0
if command -v pnpm >/dev/null 2>&1; then
  PNPM_OK=1
fi

run_server() {
  if [[ -f dist/api/server.js && "${DEMO_FORCE_TS:-0}" != "1" ]]; then
    log "启动服务(node dist/api/server.js)..."
    node dist/api/server.js >logs/demo-server.log 2>&1 &
    SERVER_PID=$!
  else
    if [[ ${PNPM_OK} -eq 1 ]]; then
      log "启动服务(pnpm dev 加 tsx 监听)..."
      pnpm dev >logs/demo-server.log 2>&1 &
    else
      log "启动服务(npx tsx src/api/server.ts)..."
      npx --yes tsx src/api/server.ts >logs/demo-server.log 2>&1 &
    fi
    SERVER_PID=$!
  fi
}

cleanup() {
  local exit_code=$?
  if [[ -n "${SERVER_PID:-}" ]] && kill -0 "${SERVER_PID}" 2>/dev/null; then
    log "停止后台服务 PID=${SERVER_PID}..."
    kill -TERM "${SERVER_PID}" 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "${SERVER_PID}" 2>/dev/null || break
      sleep 0.5
    done
    kill -KILL "${SERVER_PID}" 2>/dev/null || true
  fi
  if [[ ${exit_code} -ne 0 ]]; then
    err "演示失败,exit=${exit_code};日志:logs/demo-server.log"
  fi
  exit ${exit_code}
}
trap cleanup EXIT INT TERM

# ---- 2) 启动服务 + 等待 /ready ----
log "端口: ${WOH_PORT};API Key: ${WOH_API_KEY:0:8}..."
run_server

log "等待 /ready..."
for i in $(seq 1 40); do
  if curl -fsS -H "X-API-Key: ${WOH_API_KEY}" \
       "http://${WOH_HOST}:${WOH_PORT}/ready" \
       >/dev/null 2>&1; then
    log "/ready 在 ${i} 次尝试后返回 200"
    break
  fi
  if ! kill -0 "${SERVER_PID}" 2>/dev/null; then
    err "服务进程已退出;查看 logs/demo-server.log"
    tail -40 logs/demo-server.log >&2 || true
    exit 1
  fi
  sleep 0.5
done

# 最终再独立检查一次 /ready 返回体
if ! curl -fsS -H "X-API-Key: ${WOH_API_KEY}" \
     "http://${WOH_HOST}:${WOH_PORT}/ready" >/dev/null; then
  err "/ready 仍未就绪;日志:logs/demo-server.log"
  tail -20 logs/demo-server.log >&2 || true
  exit 1
fi

# ---- 3) 投递 3 条 fixture 工单(File Drop) ----
log "投递 3 条脱敏 fixture 工单 → data/inbox/"
for f in example-ct.json example-ac.json example-vacuum.json; do
  src="fixtures/workorders/${f}"
  dst="data/inbox/${f}"
  if [[ ! -f "${src}" ]]; then
    err "缺少 fixture: ${src}"
    exit 1
  fi
  cp -f "${src}" "${dst}"
  log "  - ${dst}"
done

# ---- 4) 用 tsx 跑一段端到端 ingest + claim + complete + audit ----
# 这段脚本直接 import SDK 函数,绕过尚未接 REST 的 routes(后续 task 24/25/26)
DIGEST_DIR="data/audit-exports"
mkdir -p "${DIGEST_DIR}"

log "调用 SDK 完成 3 个 space 全生命周期 + 导出审计包..."

# 通过 tsx 跑一段 ESM 脚本(读 stdin),使用 -e 同步 inline
# runner 落在项目目录内(不用 /tmp),import 路径用绝对路径更稳
RUNNER_DIR="${PROJECT_DIR}/.demo-runner"
mkdir -p "${RUNNER_DIR}"
RUNNER="${RUNNER_DIR}/runner.ts"
rm -f "${RUNNER}"
cat > "${RUNNER}" <<'TS_EOF'
// 直接 ingest 3 条 fixture → 3 个 space → 工程师 claim → 完整工具栈 → complete
// 同步 inline,失败立即抛错
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT = path.resolve(__dirname, "..");

// 用绝对路径动态 import,避免 relative path 解析错误
const { getDb } = await import(path.join(PROJECT, "src/adapters/db.js"));
const { ingestWorkorderEvent, parseWorkorderEvent } = await import(
  path.join(PROJECT, "src/adapters/inbox.js")
);
const { createSpace, claim, runStep, complete, listSpaces } = await import(
  path.join(PROJECT, "src/runtime/space.js")
);
const { buildAuditPackage, validateAuditPackage } = await import(
  path.join(PROJECT, "src/audit/trail.js")
);
const { hashOf } = await import(path.join(PROJECT, "src/runtime/space.js"));
const { setToolOverride, resetState } = await import(
  path.join(PROJECT, "src/runtime/state.js")
);
const types = await import(path.join(PROJECT, "src/tools/registry.js"));
const { __resetRegistry } = await import(
  path.join(PROJECT, "src/tools/registry.js")
);

// 触发工具自注册(模块顶层 import 时会调用 registerTool)
await import(path.join(PROJECT, "src/tools/equipment.js"));
await import(path.join(PROJECT, "src/tools/history.js"));

const FILES = ["example-ct.json", "example-ac.json", "example-vacuum.json"];
const ENGINEERS = ["eng-alice", "eng-bob", "eng-carol"];

async function main() {
  const db = getDb();
  const spaceIds: string[] = [];

  // 注册 mock 工具实现(Task 16/17 尚未落地,这里用 state.toolOverride 注入)。
  // 不影响真实注册表;仅在本次 demo 进程内生效,服务下线即释放。
  const overrides: Map<string, types.ToolHandler> = new Map();
  const mockHandler = (toolName: string): types.ToolHandler => async (args, _ctx) => ({
    summary: `${toolName} mock ok`,
    hash: hashOf({ tool: toolName, args }),
    data: { tool: toolName, mock: true, args },
  });
  // fixtures/equipment.json 与 fixtures/history.json 当前为空,read_equipment /
  // list_history 也会因为「找不到 ID」而失败 → 全部走 mock 兜底,生产前由
  // Task 15 补齐真实 fixtures 后这些 override 自动失效。
  for (const tool of [
    "read_equipment",
    "list_history",
    "check_parts",
    "load_sop",
    "request_confirmation",
    "consume_part",
  ]) {
    overrides.set(tool, mockHandler(tool));
  }
  setToolOverride(overrides);
  console.log(`[demo] 已注入 toolOverride(mock)覆盖 6 个工具;后续 task 16/17 落地真实实现后此兜底可移除`);

  for (const f of FILES) {
    const raw = await readFile(path.join(PROJECT, "data/inbox", f), "utf8");
    const event = parseWorkorderEvent(JSON.parse(raw));
    const result = ingestWorkorderEvent(db, event);
    const space = createSpace(event.workorder_id, result.space_id);
    spaceIds.push(space.space_id);
    console.log(`[demo] ingest ${f} → workorder=${event.workorder_id} space_id=${space.space_id}`);
  }

  // 3 工程师并行 claim → 工具栈 → complete
  for (let i = 0; i < spaceIds.length; i++) {
    const sid = spaceIds[i];
    const eng = ENGINEERS[i];
    await claim(sid, eng);
    await runStep(sid, {
      tool: "read_equipment",
      args: { equipment_id: `<EXAMPLE_EQ_${i}>` },
    });
    await runStep(sid, {
      tool: "list_history",
      args: { equipment_id: `<EXAMPLE_EQ_${i}>`, days: 30 },
    });
    await runStep(sid, {
      tool: "check_parts",
      args: { part_codes: [`PART-${i}-A`, `PART-${i}-B`] },
    });
    await runStep(sid, {
      tool: "load_sop",
      args: {
        equipment_class: (["ct", "ac", "vacuum"][i] as "ct" | "ac" | "vacuum"),
      },
    });
    await complete(sid, { evidence: { message: "demo complete", by: eng } });
    console.log(`[demo] space ${sid} → completed by ${eng}`);
  }

  // 导出第一个 space 的审计包
  const target = spaceIds[0];
  const pkg = buildAuditPackage(target);
  const errors = validateAuditPackage(pkg);
  if (errors.length > 0) {
    throw new Error(`audit package invalid: ${errors.join("; ")}`);
  }
  const outPath = path.join(PROJECT, "data/audit-exports", `${target}.json`);
  await writeFile(outPath, JSON.stringify(pkg, null, 2));
  console.log(`[demo] audit package → ${outPath}`);
  console.log(`[demo] steps=${pkg.steps.length} human_actions=${pkg.human_actions.length} outcome=${pkg.outcome.status}`);
  console.log(`[demo] total spaces: ${listSpaces().length}`);
}

main().catch((err) => {
  console.error(`[demo] runner failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exit(1);
});
TS_EOF

# 执行 runner(若已有 tsx,则用 tsx;若没有则尝试 npx)
if [[ ${PNPM_OK} -eq 1 ]]; then
  pnpm exec tsx "${RUNNER}"
else
  npx --yes tsx "${RUNNER}"
fi
RC=$?
# 保留 .demo-runner 目录(folder 已在 .gitignore 排除),便于失败排查

if [[ ${RC} -ne 0 ]]; then
  err "端到端 ingest/claim/complete 失败 exit=${RC}"
  tail -40 logs/demo-server.log >&2 || true
  exit "${RC}"
fi

# ---- 5) curl /health + /ready(确认服务还在线)----
log "curl /health + /ready..."
HEALTH_CODE=$(curl -s -o /dev/null -w "%{http_code}" -H "X-API-Key: ${WOH_API_KEY}" \
  "http://${WOH_HOST}:${WOH_PORT}/health" || echo "000")
READY_CODE=$(curl -s -o /dev/null -w "%{http_code}" -H "X-API-Key: ${WOH_API_KEY}" \
  "http://${WOH_HOST}:${WOH_PORT}/ready" || echo "000")

if [[ "${HEALTH_CODE}" != "200" ]]; then
  err "/health 返回 ${HEALTH_CODE}(期望 200)"
  exit 1
fi
if [[ "${READY_CODE}" != "200" ]]; then
  err "/ready 返回 ${READY_CODE}(期望 200)"
  exit 1
fi
log "/health=200 /ready=200 → 闭环可核对"

# ---- 6) 演示完成 ----
echo ""
echo "演示完成"
