#!/usr/bin/env bash
# scripts/cli-smoke.sh · CLI 子命令冒烟脚本(Task 29)
# ----------------------------------------------------------------
# 流程(每一步必须 exit 0):
#   1) 创建临时目录 → 数据完全隔离
#   2) 用 tsx 直接调用 ingestWorkorderEvent 预填 3 条 fixture
#   3) 依次执行 list / show <space> / claim / replay / export-audit
#      (json / csv / --output) / --help / 错误用例
#   4) inbox-watch 临时启动 3 秒后 SIGTERM,期间投递 1 条新工单
#   5) 退出时清理临时目录
#   6) 末行打印"冒烟完成"
#
# 与 demo.sh / final-smoke.sh 的区别:
#   - 不依赖任何后台服务进程,只验证 bin/woh.ts 6 个 commander 子命令。
#   - 用临时 WOH_DB_PATH,不写 ./data/woh.db。
#   - 退出码非 0 即失败,便于 pnpm test 集成。
# ----------------------------------------------------------------
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${PROJECT_DIR}"

if [[ -t 1 ]]; then
  C_GREEN="\033[0;32m"; C_YELLOW="\033[0;33m"; C_RED="\033[0;31m"; C_RESET="\033[0m"
else
  C_GREEN=""; C_YELLOW=""; C_RED=""; C_RESET=""
fi

log()  { printf "%b[cli-smoke]%b %s\n" "${C_GREEN}" "${C_RESET}" "$1"; }
warn() { printf "%b[cli-smoke]%b %s\n" "${C_YELLOW}" "${C_RESET}" "$1"; }
err()  { printf "%b[cli-smoke]%b %s\n" "${C_RED}" "${C_RESET}" "$1" >&2; }

WORK_ROOT="$(mktemp -d -t woh-cli-smoke-XXXXXX)"
trap 'rm -rf "${WORK_ROOT}"' EXIT
log "临时目录: ${WORK_ROOT}"

export WOH_DB_PATH="${WORK_ROOT}/woh.db"
export WOH_INBOX_DIR="${WORK_ROOT}/inbox"
export WOH_OUTBOX_DIR="${WORK_ROOT}/outbox"
export WOH_API_KEY="${WOH_API_KEY:-cli-smoke-key}"
export WOH_LOG_LEVEL="${WOH_LOG_LEVEL:-error}"
mkdir -p "${WOH_INBOX_DIR}" "${WOH_OUTBOX_DIR}"

log "step 1/6: 预填 3 条 fixture 工单"
npx tsx -e '
import { getDb, closeDb } from "./src/adapters/db.ts";
import { ingestWorkorderEvent } from "./src/adapters/inbox.ts";
import { readFile } from "node:fs/promises";
(async () => {
  const fixtures = [
    "fixtures/workorders/example-ct.json",
    "fixtures/workorders/example-ac.json",
    "fixtures/workorders/example-vacuum.json",
  ];
  const db = getDb();
  for (const f of fixtures) {
    ingestWorkorderEvent(db, JSON.parse(await readFile(f, "utf8")));
  }
  closeDb();
})();
' >/dev/null
log "  预填成功"

log "step 2/6: woh --help 应退出 0"
npx tsx bin/woh.ts --help >/dev/null

log "step 3/6: list / show / claim / replay / export-audit"
LIST_JSON="$(npx tsx bin/woh.ts list)"
TOTAL="$(printf '%s' "${LIST_JSON}" | python3 -c 'import sys,json;print(json.load(sys.stdin)["total"])')"
[[ "${TOTAL}" == "3" ]] || { err "list total != 3, got ${TOTAL}"; exit 1; }

SPACE_ID="$(printf '%s' "${LIST_JSON}" | python3 -c 'import sys,json;print(json.load(sys.stdin)["workorders"][0]["space_id"])')"
[[ -n "${SPACE_ID}" ]] || { err "未取到 space_id"; exit 1; }

npx tsx bin/woh.ts show "${SPACE_ID}" >/dev/null
npx tsx bin/woh.ts claim "${SPACE_ID}" engineer-smoke-001 >/dev/null

CLAIMED="$(npx tsx bin/woh.ts list | python3 -c '
import sys,json
data=json.load(sys.stdin)
for w in data["workorders"]:
    if w["space_id"]=="'${SPACE_ID}'":
        print(w["status"],w["engineer_id"]);break
')"
[[ "${CLAIMED}" == "in_progress engineer-smoke-001" ]] || { err "claim 后状态异常: ${CLAIMED}"; exit 1; }

npx tsx bin/woh.ts replay "${SPACE_ID}" >/dev/null

JSON_OUT="${WORK_ROOT}/audit.json"
npx tsx bin/woh.ts export-audit "${SPACE_ID}" >/dev/null
npx tsx bin/woh.ts export-audit "${SPACE_ID}" --format csv | grep -q "## workorders"
npx tsx bin/woh.ts export-audit "${SPACE_ID}" --output "${JSON_OUT}" >/dev/null
[[ -s "${JSON_OUT}" ]] || { err "export-audit --output 未落盘"; exit 1; }

log "step 4/6: 错误分支(必须非 0)"
if npx tsx bin/woh.ts show space-missing >/dev/null 2>&1; then
  err "show 不存在的空间未报错"; exit 1
fi
if npx tsx bin/woh.ts export-audit "${SPACE_ID}" --format xml >/dev/null 2>&1; then
  err "export-audit --format xml 未报错"; exit 1
fi

log "step 5/6: inbox-watch 投递新工单"
INBOX_FILE="${WOH_INBOX_DIR}/inbox-cli.json"
cat > "${INBOX_FILE}" <<'JSON'
{
  "event_id": "evt-cli-smoke-inbox",
  "workorder_id": "wo-cli-smoke-inbox",
  "equipment_id": "<EXAMPLE_CT_001>",
  "fault_text": "CLI 冒烟脚本 inbox-watch 投递样本",
  "priority": "high",
  "reporter_dept": "<EXAMPLE_IMAGING_DEPT>",
  "created_at": "1970-01-01T00:00:00.000Z",
  "source": "wechat"
}
JSON

( npx tsx bin/woh.ts inbox-watch --dir "${WOH_INBOX_DIR}" >"${WORK_ROOT}/watch.log" 2>&1 ) &
WATCH_PID=$!
sleep 3
kill -TERM "${WATCH_PID}" 2>/dev/null || true
wait "${WATCH_PID}" 2>/dev/null || true

INGESTED="$(npx tsx bin/woh.ts list | python3 -c '
import sys,json
data=json.load(sys.stdin)
print(any(w["workorder_id"]=="wo-cli-smoke-inbox" for w in data["workorders"]))
')"
[[ "${INGESTED}" == "True" ]] || { err "inbox-watch 投递未被 list 看到"; cat "${WORK_ROOT}/watch.log" || true; exit 1; }

log "step 6/6: 清理 + 收尾"
log "  list workorders=$(npx tsx bin/woh.ts list | python3 -c 'import sys,json;print(json.load(sys.stdin)["total"])')"
log "  audit export bytes=$(wc -c < "${JSON_OUT}" | tr -d ' ')"
log "  inbox-watch log=${WORK_ROOT}/watch.log"

printf "%b[cli-smoke]%b 冒烟完成\n" "${C_GREEN}" "${C_RESET}"
