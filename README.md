# 后勤工单中枢

> 设备工程师把报修交给中枢，中枢在每个工单的独立工作空间里持续编排台账/备件/SOP;班长可一键接管;全程留可回放的闭环证据。

后勤工单中枢(简称 WOH,Work Order Hub)是面向医院后勤/医工/信息科的工单编排服务。每一张工单对应一个独立的 **工作空间**(task space),空间内按顺序调用台账查询、历史回查、备件扣减、SOP 装载等工具,直到闭环或转人工接管;所有状态变更、工具调用、备件扣减、人为接管动作都会先写 SQLite、再推送 SSE、并可一键导出 JSON / CSV 审计包。

> 本仓库内置 **多工作空间持续编排 + 经验沉淀 + 接管契约** 能力;不替代维修安全责任人签字、不输出临床诊断、不会越权改写生产 HIS/EMR。

## 适用场景 / 目标岗位

| 岗位 | 触发时刻 | 本工具给出 |
|------|----------|------------|
| 设备工程师 | 收到报修,从站内或工单池中认领工单 | 独立工作空间、按 SOP 顺序工具调用、可继续推进或挂起 |
| 班组长 | 工程师触发 A 类安全事项请求确认,或工单搁置过久 | 一键接管(human takeover)、强制门禁、接管理由留痕 |
| 医工部备件岗 | 工单涉及备件扣减且库存临近安全线 | 自动提示告警、生成补货建议草稿,但不放任何外发动作 |
| 信息科接口员 | HIS / LIS / 后勤系统送来新工单事件 | 工单事件入库、自动幂等去重、可观测状态变化 |
| 科主任 | 月度复盘、应对飞行检查或厂商对账 | 工单审计包(JSON + CSV)、完整证据链、谁在何时改过什么 |

## 能力要点

- **每工单独立空间**:claim → in_progress → awaiting_human → handed_off → completed 七态状态机,空间互不干扰,工程师可并行推进多张工单。
- **A 类强制接管门禁**:A 类工单必须先 `request_confirmation` 等到班长 `handed_off`,不能直接 complete;非 `awaiting_human` 状态调用 `complete` 直接拒绝。
- **经验沉淀**:每个设备类目(CT / 中央空调 / 负压吸引 …)维护一份含版本、SHA256、审核人字段的 manifest,装载 SOP/工具签名笔记。
- **可回放审计**:每一步工具调用、参数摘要、返回摘要、SHA256、操作人都写 SQLite,工单完结后导出 JSON 或 CSV 审计包,可对接质控/内审平台。
- **运行时自恢复**:进程被 kill 后重启,会从 SQLite 恢复所有非 archived 空间,状态序列不连续的会标 blocked 并写恢复审计,保证证据不丢。
- **离线 + 在线统一接口**:同一套 SDK 既给 CLI 用(`pnpm tsx bin/woh.ts ...`),也给 API Server 与 SPA 用;数据契约与 `fixtures/` 样例一致,无需连真生产库就能自验证。

## 快速开始

```bash
# 1. 安装依赖(需要 Node ≥ 20、pnpm ≥ 9)
cd equipment-workorder-hub
pnpm install

# 2. 复制配置
cp .env.example .env
cp config.toml config.local.toml  # 可选,继续用 config.toml 也行

# 3. 投递一条 fixture 工单到收件箱
mkdir -p data/inbox data/outbox
cp fixtures/workorders/example-ct.json data/inbox/incoming-ct-001.json

# 4. 启动服务(后台)
pnpm start &
# 等待日志出现 "server listening on 8080"

# 5. 验证基础健康
curl -fsS http://127.0.0.1:8080/health   # → 200 {"status":"ok"}
curl -fsS http://127.0.0.1:8080/ready    # → 200 {"ready":true,...}

# 6. CLI 列表(订阅同一份 SQLite)
pnpm tsx bin/woh.ts list
# → 看到一条状态为 pending 的 CT 工单
```

> 想看端到端示例请直接跑 `bash scripts/demo.sh`;它会投递 3 条 fixture 工单、演示 claim→确认→闭环、导出审计包,执行完会输出 `演示完成` 后自动关闭后台服务。

## 命令 / API / 配置说明

> 本节按 Phase 4 全任务完成后的目标形态列出命令/API/路径;`CLI` 子命令与 `/workorders /spaces /events /learnings /audit` REST 路由分别由后续 task 26、24、25 落地,标 **「(后续 task 补齐)」** 的为本轮收尾时仍待落地的项。当前可在 SDK 路径下完成 claim / runStep / complete + buildAuditPackage(`scripts/demo.sh` 已演示),REST 注册开发中。

### CLI(`bin/woh.ts`,Phase 4 task 26 交付)

| 子命令 | 用途 | 典型形态 |
|--------|------|----------|
| `list` | 列出当前所有工单与对应空间 | `pnpm tsx bin/woh.ts list` |
| `claim <space_id> <engineer_id>` | 工程师认领空间,转入 `in_progress` | `pnpm tsx bin/woh.ts claim spc_xxx alice` |
| `show <space_id>` | 查看单空间详情与最近 10 步 | `pnpm tsx bin/woh.ts show spc_xxx` |
| `replay <space_id>` | 按时间序回放该空间的工具调用与状态变更 | `pnpm tsx bin/woh.ts replay spc_xxx` |
| `export-audit <space_id> [--format json\|csv]` | 导出审计包,默认 JSON | `pnpm tsx bin/woh.ts export-audit spc_xxx --format csv` |
| `inbox-watch [--dir ./data/inbox]` | 后台监听 File Drop 入站事件 | `pnpm tsx bin/woh.ts inbox-watch` |

### REST(`src/api/`,Phase 4 task 24/25 交付)

| 路径 | 方法 | 说明 |
|------|------|------|
| `/health` | GET | 进程存活探针,永远返回 200 |
| `/ready` | GET | 就绪探针,DB 可写 + inbox 可读 + learnings 目录可读才 200 |
| `/workorders` | POST | 入站事件;`event_id` 唯一约束,重复事件返回 existing space_id |
| `/workorders` | GET | 工单列表 + 过滤 |
| `/workorders/:id` | GET | 工单详情 |
| `/spaces` | GET | 空间列表 |
| `/spaces/:id` | GET | 空间详情 + 步骤 |
| `/spaces/:id/claim` | POST | 工程师认领 |
| `/spaces/:id/complete` | POST | 闭环;非 `awaiting_human` 状态 A 类工单会被 422 拒绝 |
| `/spaces/:id/handOff` | POST | 班长接管,记原因与操作人 |
| `/spaces/:id/replay` | POST | 回放(等同 `replay` CLI) |
| `/events` | GET | SSE 实时推送空间状态变更 |
| `/learnings` | GET/POST | 经验 manifest 列表 / 上传 |
| `/learnings/:id/approve` | PUT | 审核采纳 |
| `/audit/:space_id` | GET | 审计包详情 |
| `/audit/:space_id/export?format=json\|csv` | GET | 审计包导出 |
| `/docs` | GET | Swagger UI(Task 39 提供 `@fastify/swagger-ui`,Task 24/25 业务路由上线后即可看到完整定义) |
| `/openapi.json` | GET | OpenAPI 规范(同上,Task 39 落地) |

### 配置

- `.env`:`WOH_API_KEY`(必填,≥16 位随机串)、`WOH_DB_PATH`、`WOH_INBOX_DIR`、`WOH_OUTBOX_DIR`、`WOH_HUMAN_TIMEOUT_MS`、`WOH_PORT`、`WOH_LOG_LEVEL`、`WOH_AUTH_DISABLED`(非 1 时强制走 API Key)
- `config.toml`:`[server] port`、`[space] max_spaces / ttl_ms`、`[tools] equipment_mock / parts_mock`、`[audit] json_pretty`

## 典型场景

1. **CT 图像伪影报修(场景 ct_fault)**
   工程师从微信工单池拿到「CT-001 图像有伪影」,在 WOH `claim` 该空间后,按顺序 `read_equipment → list_history(30 天) → check_parts → load_sop` 查得「球管老化」常见诱因,执行完备件扣减与现场复位后,因属 A 类资产,先 `request_confirmation`,等班长在「Spaces」页面点击「接管」并写理由「球管需厂商检测」,变为 `handed_off`,工单再回到工程师侧完成 `complete`,自动产出审计包。

2. **中央空调风量偏低(场景 ac_airflow)**
   工程师巡检发现 3F 风量偏低,投递一份「high」级工单;中枢自动装载中央空调 manifest 中的「风量偏低 SOP」,提示「清洗滤网 → 检查皮带」;工程师 `claim` 后并行调 `read_equipment` 与 `list_history`,确认非重复故障后,扣减 5 片滤网备件,直接 `complete`;不需要班长接管,审计包自动落档备年终复盘。

3. **负压吸引报警(场景 vacuum_alarm)**
   急诊科负压吸引器报警,工程师凌晨 `claim` 后,中枢自动装载 manifest 并提示「先确认电源与管路无堵塞」;工具调用顺序与 SOP 完全一致,工单在 12 分钟内闭环,SSE 把状态变化推送给值班班长的「Spaces」页面。

## 输出样例

`pnpm tsx bin/woh.ts export-audit <space_id> --format json` 产出的审计包(脱敏示例):

```json
{
  "workorder_id": "wo_<EXAMPLE_WORKORDER>",
  "space_id": "spc_<EXAMPLE_SPACE>",
  "equipment_id": "eq_<EXAMPLE_EQUIPMENT>",
  "input_sha256": "<EXAMPLE_SHA256_64hex>",
  "outcome": "completed",
  "state_sequence": [
    "pending", "in_progress", "awaiting_human", "handed_off", "in_progress", "completed"
  ],
  "steps": [
    {
      "seq": 1, "tool": "read_equipment",
      "args_summary": "{\"equipment_id\":\"eq_<EXAMPLE_EQUIPMENT>\"}",
      "result_summary": "{\"class\":\"ct\",\"location\":\"影像楼-2F\"}",
      "sha256": "<EXAMPLE_SHA256_64hex>", "operator": "alice",
      "ts": "<EXAMPLE_TIMESTAMP>"
    }
  ],
  "human_actions": [
    { "actor": "foreman.bob", "action": "handOff",
      "reason": "球管需厂商检测", "at": "<EXAMPLE_TIMESTAMP>" }
  ],
  "parts_usage": [
    { "part_code": "<EXAMPLE_PART>", "qty": 1, "operator": "alice" }
  ]
}
```

CSV 导出按 `space_steps / human_actions / parts_usage` 三张表分别落,内容与 JSON 同源,便于 Excel/采购核对。

## 架构与数据流

```
┌──────────────────┐
│ 工单事件源      │
│  File Drop/HTTP  │
└────────┬─────────┘
         │
         ▼
┌──────────────────┐    唯一约束 event_id
│ adapters/inbox   │──────────────────────────────┐
└────────┬─────────┘                              │
         │                                        ▼
         ▼                                 ┌──────────────┐
┌──────────────────┐   workorders           │ adapters/db  │
│   SQLite (WAL)   │◀──────────────────────▶│ (Drizzle/    │
│ 6 张表 + 3 索引  │                        │  better-     │
└────────┬─────────┘                        │  sqlite3)    │
         │                                 └──────────────┘
         ▼
┌──────────────────┐  状态机 + TTL + pending
│  runtime/space   │──────────────────────────┐
└────────┬─────────┘                          │
         │ 工具调用                            ▼
         ▼                              ┌──────────────┐
┌──────────────────┐   注册表           │ tools/*      │
│ tools/registry   │◀──────────────────▶│ (6 mock 适配) │
└────────┬─────────┘                   └──────┬───────┘
         │                                    │
         ▼                                    ▼
┌──────────────────┐                  ┌──────────────────┐
│  audit/trail     │                  │  adapters/outbox │
└────────┬─────────┘                  │  (班长/关单通知) │
         │                            └──────────────────┘
         ▼
┌──────────────────────────────────────────────┐
│ REST/SSE/SPA  +  CLI(bin/woh.ts)             │
│ /workorders /spaces /events /learnings /audit │
└──────────────────────────────────────────────┘
```

模块边界与数据契约见 `spec.md` 与 `docs/architecture.md`(Task 34 落盘)。

## 安全与合规边界

- **不输出临床诊断 / 不替代医师签字**:WOH 只编排设备维保相关的工具调用,任何涉及诊断或临床建议的需求都导向人工复核。
- **不越权改写生产 HIS/EMR**:WOH 只读 `fixtures/` 与自有 SQLite,不会向 HIS/EMR/医保回写任何数据。
- **A 类强制接管门禁**:A 类工单必须先 `request_confirmation` → 等到班长 `handed_off` 才能 `complete`,`complete` 在非 `awaiting_human` 状态会直接 422。
- **API Key + 速率防护**:`X-API-Key` 头校验,所有写接口强制鉴权,可由 `WOH_AUTH_DISABLED=1` 在内网调试时关闭(默认开启)。
- **审计留痕**:每一步工具调用、参数摘要、SHA256、操作人都写 SQLite;审计包导出包含完整证据链,满足飞行检查 / 等级评审 / 内审要求。
- **样例数据脱敏**:`fixtures/` 内全部用 `<EXAMPLE_…>` 占位,绝不混入真实设备序列号、患者姓名、批次号,详见 `fixtures/README.md`。

## 项目结构

```
equipment-workorder-hub/
├── bin/                  # CLI 入口
├── data/                 # 运行时 SQLite + 入出站目录(Phase 7 清理)
├── docs/                 # 架构/运维/安全文档(Task 34/35/36 落盘)
├── fixtures/             # 脱敏样例数据(设备/备件/历史/工单事件/经验)
├── logs/                 # 运行时日志(Phase 7 清理)
├── scripts/              # demo.sh / final-smoke.sh
├── src/
│   ├── adapters/         # db / inbox / outbox
│   ├── api/              # Fastify auth + server
│   ├── audit/            # trail + export
│   ├── cases/            # 工单场景注册(占位)
│   ├── learning/         # loadLearnedContext + manifest 索引
│   ├── ops/              # config / logger / restart-recovery
│   ├── runtime/          # space / pending / state / output-sink / errors
│   └── tools/            # registry + equipment / history / parts / sop / confirmation + mock
├── tests/                # unit / golden / e2e
├── ui/                   # SPA(Vite + React 18 + react-router 6)
├── package.json
├── tsconfig.json
├── .env.example
├── config.toml
├── Dockerfile            # multi-stage build + runtime(node:20-alpine)
├── docker-compose.yml    # woh 服务 + healthcheck + 重启策略 + 资源限速
└── README.md
```

## License

MIT

---

## 关注我们

欢迎扫码关注公众号，获取项目更新与交流加群：

![关注我们](qrcode.jpg)