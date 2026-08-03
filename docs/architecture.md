# 后勤工单中枢 · 架构与数据流

> 文档面向二次开发 / 信息科接口员 / 院方评审。目标读者 3 分钟内看清：工单事件从哪儿进来、经过什么模块、落到哪里、谁能在哪儿接管 / 审计 / 回放。
>
> 数据契约详见 `spec.md` §2；产品定位与验收故事见 `spec.md` §1 / §3；模块覆盖矩阵见 `spec.md` §4 / §9（后者为本仓库内部溯源记录，仅在 spec 中保留）。

---

## 1. 顶层数据流图

```
                        ┌──────────────────────────────────────────────────────────┐
                        │                    外部世界（已授权院内资产）            │
                        └──────────────────────────────────────────────────────────┘
                                            │            │            │
                ┌───────────────────────────┘            │            ▼
                │  工单事件源（微信群 OCR / OA webhook /  │   ┌──────────────────┐
                │  巡检 App / 电话 / 纸质单 → 数字化）    │   │ 班组长 / 备件岗  │
                │                                              │ （人工接管）      │
                ▼                                              └──────────────────┘
        ┌───────────────┐                                                │
        │ adapters/     │  File Drop 监听 data/inbox/*.json              │
        │   inbox.ts    │  + REST POST /workorders                       │
        │ (idempotent)  │  事件去重：event_id 唯一约束                    │
        └───────┬───────┘                                                │
                │  WorkorderEvent → 解析 + SHA256(input)                │
                ▼                                                       │
        ┌───────────────┐                                                │
        │ adapters/     │                                                │
        │   db.ts       │  SQLite + WAL；六张表：                        │
        │               │   workorders / spaces / space_steps /          │
        │               │   learned_notes / part_usages / audit_trails   │
        └───────┬───────┘                                                │
                │                                                       │
                ▼                                                       │
        ┌─────────────────────────────────────────────────────────────┐  │
        │  runtime/space.ts     ← 状态机（pending / in_progress /     │  │
        │  runtime/pending.ts     blocked / awaiting_human /            │  │
        │  runtime/state.ts       handed_off / completed / archived）   │  │
        │  runtime/output-sink.ts ← 缓冲 / 单次 hard-stop 接管契约    │  │
        │  runtime/errors.ts      ← 稳定错误码（按 code 而非 message） │  │
        └───────┬───────────────────────────────────────────────┬──────┘  │
                │                                               │         │
        ┌───────▼────────┐    ┌──────────────────┐    ┌────────▼──────┐  │
        │ tools/         │    │ tools/           │    │ cases/        │  │
        │  equipment.ts  │    │  parts.ts        │    │  index.ts     │  │
        │  history.ts    │◀───┤  sop.ts          │    │  6 个场景注册 │  │
        │  registry.ts   │    │  confirmation.ts │    │  (CT / AC /   │  │
        │                │    │                  │    │   vacuum /    │  │
        │                │    │  阈值告警 / A 类 │    │   handOff …)  │  │
        │                │    │  强制确认        │    └───────────────┘  │
        └───────┬────────┘    └────────┬─────────┘                       │
                │   adapters/db.ts    │ adapters/outbox.ts               │
                │   (写备件 + 审计)   │ (班长通知 / 关单通知)              │
                ▼                     ▼                                   │
        ┌────────────────┐    ┌──────────────────┐                        │
        │ audit/trail.ts │    │ outbox           │  ──── 班长接管 ◀───────┘
        │ audit/export.ts│    │  file / http      │
        └────────┬───────┘    └──────────────────┘
                 │
                 ▼
        ┌──────────────────────────────────────────────────────────────┐
        │   api/server.ts  (Fastify · ./src/api/)                       │
        │     POST /workorders         GET /workorders/:id              │
        │     GET  /spaces             GET /spaces/:id                  │
        │     POST /spaces/:id/claim   POST /spaces/:id/complete        │
        │     POST /spaces/:id/handOff POST /spaces/:id/replay          │
        │     GET  /events   (SSE)     GET /learnings                   │
        │     POST /learnings          PUT /learnings/:id/approve       │
        │     GET  /audit/:space_id    GET /audit/:space_id/export      │
        │     GET  /health             GET /ready                       │
        └────────────┬──────────────────────────┬───────────────────────┘
                     │                          │
                     ▼                          ▼
        ┌────────────────────────┐    ┌───────────────────────────────┐
        │  bin/woh.ts (CLI)      │    │  ui/ (Vite + React 18 SPA)    │
        │   claim / list / show / │    │   Inbox / Spaces / SpaceDetail│
        │   replay / export-audit│    │   / Learnings · 浏览器工作台  │
        │   / inbox-watch        │    │   EventSource('/api/events')  │
        └────────────────────────┘    └───────────────────────────────┘
```

---

## 2. 模块边界

| 层级 | 模块 | 职责 | 不负责 |
|------|------|------|--------|
| **入站** | `adapters/db.ts` | SQLite + WAL 初始化 / schema 迁移 | 业务逻辑 |
| | `adapters/inbox.ts` | File Drop 监听 + REST POST + 幂等键去重 | 状态决策 |
| | `adapters/outbox.ts` | 通知写盘 / HTTP mock（替换后接企微） | 写入主数据 |
| **运行时** | `runtime/space.ts` | space 状态机：claim / complete / handOff / runStep | 直接调工具 |
| | `runtime/pending.ts` | 工具调用 pending Map + TTL（`RESPONSE_TIMEOUT_MS=15000` / `SESSION_TTL_MS=2000`） | 状态机 |
| | `runtime/state.ts` | 全局可变状态 + 工具 override（测试注入） | 状态机 |
| | `runtime/output-sink.ts` | 缓冲 / 单次 hard-stop / 终止时 flush 三态契约 | 状态机 |
| | `runtime/errors.ts` | `WOH_ERROR_CODES` 表 + `resolveWohError` + `isHumanTakeoverError` | 工具调用 |
| **业务工具** | `tools/registry.ts` | 工具注册表 + 统一签名 `(args, ctx) → {summary, hash}` | 工具实现 |
| | `tools/equipment.ts` | 只读 mock 台账（5s 超时降级） | 写操作 |
| | `tools/history.ts` | 同设备近 30 天故障（按时间倒序） | 跨设备查询 |
| | `tools/parts.ts` | 库存查询 + 扣减 + 阈值告警 + 采购草稿 | 采购决策 |
| | `tools/sop.ts` | 委托给 `learning/index.ts` 加载类目经验 | 直接读文件系统 |
| | `tools/confirmation.ts` | A 类工单强制 `request_confirmation` 门禁 | 班长调度 |
| **经验沉淀** | `learning/index.ts` | `loadLearnedContext(equipment_class)` + `siteSkillsForClass` | 校验 |
| | `learning/validate.ts` | manifest / note / tool schema 校验 | 渲染 |
| **场景** | `cases/index.ts` | 6 个工单场景注册表（与 e2e 共用） | 运行时调用 |
| **审计** | `audit/trail.ts` | 追加步骤 / 人工动作 / 构建审计包 | 渲染 |
| | `audit/export.ts` | JSON + CSV 导出（六张表 JOIN） | 收集 |
| **接口** | `api/server.ts` | Fastify + auth preHandler + /health + /ready + 优雅关闭 | 业务路由 |
| | `api/auth.ts` | API Key stub（`X-API-Key`） | RBAC |
| | `api/routes-workorders.ts` | POST /workorders + GET /workorders + GET /workorders/:id | space 状态 |
| | `api/routes-spaces.ts` | GET /spaces + GET /spaces/:id + POST claim / complete / handOff / replay | 学习与审计 |
| | `api/routes-events.ts` | GET /events（SSE 实时推送 space 状态） | 历史回放 |
| | `api/routes-learnings.ts` | GET /learnings + POST /learnings + PUT /learnings/:id/approve | 工具调用 |
| | `api/routes-audit.ts` | GET /audit/:space_id + GET /audit/:space_id/export?format=json\|csv | 入站 |
| **SDK** | `sdk/entry.ts` | `installWorkorderHubSdk(target, opts)` 挂载 facade | 命令行 |
| | `sdk/cli-shim.ts` | CLI 适配（避免重复 SDK 内部逻辑） | HTTP 路由 |
| **CLI** | `bin/woh.ts` | claim / list / show / replay / export-audit / inbox-watch | 浏览器 |
| **运维** | `ops/config.ts` | `.env` + `config.toml` 合并 + 校验 | 运行时 |
| | `ops/logger.ts` | pino 实例 + logs/woh-YYYY-MM-DD.log | 业务事件 |
| | `ops/restart-recovery.ts` | SELECT 所有非 archived space + state_sequence 校验 | 状态决策 |
| **前端** | `ui/*` | Vite + React 18 + react-router 6 + axios + EventSource | 服务端 |

### 2.1 边界原则

- **运行时**不依赖 Express / HTTP——`runtime/*.ts` 可被 CLI / SDK / e2e 共用。
- **工具**只通过 `tools/registry.ts` 注册；任意新建工具必须走 `registerTool(name, argsSchema, handler)`。
- **DB** 是系统唯一可信源；状态机与审计均从 DB 读；不允许在 Node 进程内自维护 mirror state。
- **outbox** 是可替换的接口（`file:` / `http:`），不要直接耦合到企微 SDK / mail 客户端。
- **SPA** 只通过 `/api/*` 与后端通信；不直接连 DB / 不直接读文件系统。

---

## 3. 数据契约（摘自 spec.md §2）

### 3.1 工单事件（入向）

```ts
WorkorderEvent {
  event_id: string           // 幂等键；同一 event 重复投递只生成一条 space
  workorder_id: string       // 院内报修编号（来源系统生成，本工具仅引用）
  equipment_id: string       // 设备编码；与台账对齐
  fault_text: string         // 故障描述（≤ 280 字）
  priority: 'urgent' | 'high' | 'normal' | 'low'
  reporter_dept: string      // 报修科室 / 总务 / 巡检
  created_at: string         // ISO-8601；时区显式
  source: 'wechat' | 'phone' | 'paper' | 'patrol' | 'his-export'
}
```

### 3.2 设备台账（只读 mock）

```ts
Equipment {
  equipment_id: string
  equipment_class: 'CT' | 'MRI' | 'ventilator' | 'central_ac' | 'oxygen_plant' | ...
  location: string           // 楼 / 层 / 房间
  install_date: string       // ISO-8601
  last_maintenance_date: string
  active_contract_ref?: string
  safety_class: 'A' | 'B' | 'C'  // A 类需班长确认
}
```

### 3.3 备件台账（mock + 可写）

```ts
SparePart {
  part_code: string
  name: string
  qty_available: number
  safety_stock: number
}
PartUsage { workorder_id: string; part_code: string; qty: number; operator: string; at: string }
```

### 3.4 SOP / 经验条目（learned context）

```ts
LearnedNote {
  site_id: string            // 等价于 equipment_class
  title: string
  content: string            // Markdown
  source_url?: string        // 院内文档链接
  source_sha256?: string     // 内容哈希
  version: number            // 人工采纳后递增
  approved_by?: string       // 班组长签字
}
```

### 3.5 Space 状态机输出

```ts
SpaceState = 'pending' | 'in_progress' | 'blocked' | 'awaiting_human' | 'handed_off' | 'completed' | 'archived'
SpaceStep {
  seq: number
  tool: string               // 工具名
  args_hash: string          // SHA256(参数)
  result_summary: string     // 截断摘要，不暴露敏感字段
  result_hash: string
  at: string
  by: 'agent' | 'human:<id>'
}
```

完整字段定义与反拟真纪律（`<EXAMPLE_…>` 占位）见 `spec.md` §2。

---

## 4. 状态机迁移

```
   pending
     │  (claim)
     ▼
   in_progress
     │  ┌──────────────┐
     │  │              │
     │  │  (tool 500)  │
     │  ▼              │
     │  blocked        │  (A 类 + request_confirmation)
     │                  │  ────────────────┐
     │  (tool 超时降级)  │                  ▼
     │  ──────────────► │            awaiting_human
     │                  │                  │
     │                  │                  │ (班长接管)
     │                  │                  ▼
     │                  │             handed_off
     │                  │                  │
     │                  │                  │ (resume)
     │                  │                  ▼
     │                  │            in_progress (resume)
     │                  │
     │  (normal flow)   │
     ▼                  │
   completed ◀──────────┘
     │
     │ (周期性归档)
     ▼
   archived
```

**规则**：

- `pending → in_progress` 仅由 `claim(space_id, engineer_id)` 触发。
- `in_progress → blocked` 仅由 `markBlocked(reason)` 或工具超时降级触发；不允许自动回 `completed`。
- `in_progress → awaiting_human` 仅由 A 类工单的 `request_confirmation` 触发。
- `awaiting_human → handed_off` 仅由 `handOff(reason, operator)` 触发。
- `handed_off → in_progress` 仅由 `resume(operator)` 触发；写审计 trail。
- `in_progress → completed` 仅由 `complete(evidence)` 触发；前置条件 ≠ `awaiting_human`。
- `completed → archived` 仅由后台归档任务触发；触发后空间只读。

**异常边界**：

- `markBlocked(reason)` 之后不允许自动 `complete`；需要人工 `unblock` + 重新 `runStep`。
- 服务重启时 `restart-recovery.ts` 校验 `state_sequence`；不一致强制标 `blocked` + 审计。

---

## 5. 关键不变量（Invariants）

| ID | 不变量 | 校验点 |
|----|--------|--------|
| INV-1 | 同一 `event_id` 仅产生 1 个 `space_id` | `adapters/inbox.ts` (event_id 唯一约束) |
| INV-2 | A 类工单在 `request_confirmation` 前绝不允许 `complete` | `runtime/space.ts::complete()` |
| INV-3 | `handed_off` 状态必须含 `human_actions[].handOff`（reason + operator） | `audit/trail.ts::buildAuditPackage` |
| INV-4 | 任一 `SpaceStep` 必含 `args_hash`（SHA256）与 `result_hash` | `audit/trail.ts::appendStep` |
| INV-5 | `WOH_SPACE_BLOCKED` 后不允许直接 `complete`；必须先 `unblock` | `runtime/space.ts::complete()` |
| INV-6 | 备件消耗后 `qty_available < safety_stock` → 写 `WOH_PARTS_LOW` + 返回 `reorder_draft` | `tools/parts.ts::consume_part` |
| INV-7 | 经验笔记 `version ≥ 1` + `source_sha256` 64 hex | `learning/validate.ts::validateManifest` |
| INV-8 | 服务重启后所有 `status != archived` 的 space 状态从 SQLite 恢复 | `ops/restart-recovery.ts::recoverSpaces` |
| INV-9 | `output-sink` 终止时 `flushSink` 至多 1 次；二次 flush 不重复输出 | `runtime/output-sink.ts` |
| INV-10 | CLI / SPA / SDK 触达后端必须带 `X-API-Key`（除非 `WOH_AUTH_DISABLED=1`） | `api/auth.ts` |

---

## 6. 模块与「参考机制」对应关系（内部溯源 · 不展示给最终用户）

> 只描述方法名 / 能力名，不展示具体项目代号。如需溯源到具体源文件请查阅 `spec.md` §9 的内部对照表（仅供维护者）。

| 产品模块 | 落地的参考机制（方法名） | 适配要点 |
|----------|-------------------------|----------|
| `runtime/space.ts` | task space facade（claim / complete / handOff）+ pending Map + RESPONSE_TIMEOUT_MS + SESSION_TTL_MS | 浏览器 `page` 概念替换为工单 space；保留状态机骨架 |
| `runtime/output-sink.ts` | bufferOutput / markHardStop / flushSink 三态契约 | `cliLog` 适配为 `humanTakeoverLog`，内容含 space_id + 接管理由 |
| `runtime/errors.ts` | 错误码表 + 解析函数 + owned wording 替换 | 改名 `WOH_*`；保留按 code 而非 message 判断 |
| `learning/index.ts` | loadLearnedContext + siteSkillsForUrl + notes / nodeTools 三件套 | 键空间 `domain` → `equipment_class` |
| `sdk/entry.ts` | installEgoSdk + SYNC_HELPERS + facade 安装 | namespace 改为 `taskSpaces` / `tools` / `learnings` |
| `cases/index.ts` | e2eCases 数组注册表 | 浏览器场景替换为工单场景 |
| `audit/trail.ts` | 无直接参考；结合 flush / facade 结构 | 新建；按医院审计字段（人员签字 / 接管理由 / A 类强制确认 / 备件扣减回执） |

---

## 7. 集成与扩展点

### 7.1 工单事件源（入站）

- **File Drop**：`data/inbox/*.json`，由 `adapters/inbox.ts::watchInboxDir` 监听。
- **REST POST**：`POST /workorders`（`api/routes-workorders.ts`）。
- **未来扩展点**：微信群 OCR、OA webhook、巡检 App 推送 → 统一通过 `adapters/inbox.ts` 规范化。

### 7.2 班长 / 备件岗通知（出站）

- **File Mode**：`data/outbox/<traceId>.json`（默认）。
- **HTTP Mode**：POST mock endpoint（可替换为企微 / 钉钉 webhook）。
- **替换契约**：实现 `OutboxAdapter` 接口即可切换。

### 7.3 设备台账 / 备件台账 / 经验笔记

- MVP 全部为 fixtures/ 静态数据（仅 `part_usages` 可写）。
- 替换为真实 DB 时：仅替换 `fixtures/equipment.json` / `fixtures/parts.json` 的读取路径，保持 `tools/equipment.ts` / `tools/parts.ts` 签名不变。

### 7.4 权限扩展

- 当前为 API Key stub（`api/auth.ts`）。
- 扩展 RBAC：在 `api/auth.ts` 增加 `guard(roles[])` 即可；不动路由。

---

## 8. 部署与运行

- **典型部署**：院内信息科内网单机 / Docker；端口 8080（REST/SSE）+ 8081（管理/调试 HTTP 暂留）；运行数据卷挂载 `./data/`（含 SQLite + 经验笔记 + 审计包）。
- **配置**：`.env.example` + `config.toml` 合并（详见 `ops/config.ts`）。
- **健康**：`GET /health`（liveness）+ `GET /ready`（含 DB 可写 / inbox 可读 / 经验笔记目录可读）。
- **不直接连**院内 HIS / EMR / LIS / PACS；不执行任何设备控制指令（不关氧气阀、不重启中央空调）。

详见 `docs/operations.md`。

---

## 9. 安全与合规边界

- 不输出临床诊断、不替代维修安全责任人签字。
- 不越权改写生产 HIS / EMR / LIS / PACS——所有写回以 mock DB / mock webhook 为默认。
- 数据脱敏：示例 / 测试数据使用 `<EXAMPLE_…>` 占位。
- 审计可追溯：所有空间步骤、接管动作、备件扣减均带操作人 + 时间戳 + 输入哈希。
- 权限：MVP 提供 API Key stub；详细 RBAC 扩展见 `docs/security.md`。

---

## 10. 一致性规则

- 任何修改本文件须同步更新 `spec.md` §2 / §4 / §9 中对应部分。
- 模块改名须同步更新 `phase4-execution` 任务表与 `README.md`（如出现在 § 项目结构 / 能力要点）。
- 状态机迁移图须与 `runtime/space.ts` 的 `complete` / `handOff` / `resume` 守卫一致。
