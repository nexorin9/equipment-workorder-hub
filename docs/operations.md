# 运维手册 · 后勤工单中枢

> 面向信息科/医工部运维工程师；覆盖部署、监控、备份、升级四个阶段。
> 不含临床/诊疗决策；只面向已授权院内资产。

## 1. 部署

### 1.1 运行环境

| 组件 | 版本 | 说明 |
|------|------|------|
| Node.js | ≥ 20 | LTS 即可；推荐 20.x |
| pnpm | ≥ 9 | workspace + 锁文件依赖 |
| SQLite | ≥ 3.40 | 系统包；启用 WAL |
| better-sqlite3 | ≥ 11.5 | 应用自带，npm 预编译 |

外网不需要直连；可放在院内 VPN 段内。

### 1.2 配置前置

部署前必须先在目标机器创建：

```bash
mkdir -p /opt/woh/{data/inbox,data/outbox,logs,fixtures}
cd /opt/woh
cp equipment-workorder-hub/.env.example .env
cp equipment-workorder-hub/config.toml config.toml
```

`.env` 必须项：

```ini
WOH_API_KEY=<随机 32 字节十六进制>
WOH_DB_PATH=./data/woh.db
WOH_INBOX_DIR=./data/inbox
WOH_OUTBOX_DIR=./data/outbox
WOH_HUMAN_TIMEOUT_MS=1800000
WOH_PORT=8080
WOH_LOG_LEVEL=info
```

> **API Key 安全**：禁止写入仓库；通过密钥管理工具（Vault / 院内 KMS / systemd `LoadCredential=`）注入。

### 1.3 部署方式一：Docker Compose（推荐）

```bash
cd /opt/woh/equipment-workorder-hub
docker compose up -d --build
docker compose ps          # 应为 healthy
docker compose logs --tail 100 woh
```

`docker-compose.yml` 内置：

- 单容器 `woh` 服务，端口 `8080`
- 数据卷 `./data:/app/data` 持久化 SQLite 与 inbox/outbox
- healthcheck 周期 30s 调用 `GET /health`
- `restart: unless-stopped`

### 1.4 部署方式二：systemd unit（内网裸机/虚拟机）

```ini
# /etc/systemd/system/woh.service
[Unit]
Description=后勤工单中枢
After=network.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/woh/equipment-workorder-hub
EnvironmentFile=/opt/woh/.env
ExecStart=/usr/bin/node dist/api/server.js
Restart=on-failure
RestartSec=5s
User=woh
Group=woh
LoadCredentialEncrypted=woh_api_key:/etc/woh/api_key.age

[Install]
WantedBy=multi-user.target
```

启用与启动：

```bash
systemctl daemon-reload
systemctl enable --now woh
systemctl status woh
journalctl -u woh -f
```

### 1.5 反向代理（Nginx 摘录）

```nginx
location /woh/ {
    proxy_pass         http://127.0.0.1:8080/;
    proxy_set_header   Host              $host;
    proxy_set_header   X-Forwarded-For   $remote_addr;
    proxy_buffering    off;              # SSE 需要
    proxy_cache        off;
    proxy_read_timeout 86400s;           # SSE 长连接
}
```

### 1.6 入站 File Drop 投递

工单事件可通过两种方式入站，二选一或并存：

1. **REST POST** `POST /workorders`（鉴权 `X-API-Key`）
2. **File Drop**：把 JSON 事件写到 `WOH_INBOX_DIR`，服务每秒轮询一次

File Drop 示例（脱敏）：

```bash
cp fixtures/workorders/example-ct.json /opt/woh/data/inbox/
```

幂等：`event_id` 唯一；同 ID 重复投递只返回 `existing space_id`，不创建新空间。

---

## 2. 监控

### 2.1 健康检查端点

| 端点 | 用途 | 期望 |
|------|------|------|
| `GET /health` | liveness | `200 {"status":"ok"}`；不依赖 DB |
| `GET /ready` | readiness | `200 {"ready":true,...}`；DB 可写 + inbox 可读 + learnings 目录可读 |

`/ready` 任一依赖失败 → `503`，由上游负载均衡/容器编排摘除流量。

### 2.2 监控指标（建议接入 Prometheus / VictoriaMetrics）

应用为日志驱动，建议从以下信号采集：

| 类别 | 来源 | 抓取方式 |
|------|------|----------|
| 服务可用性 | `/health`、`/ready` | blackbox_exporter / probe |
| 错误码计数 | pino JSON 日志 `error_code=...` | mtail / vector → counter |
| 工单处理时延 | pino `step duration_ms` | vector → histogram |
| SQLite 连接状态 | `WOH_DB_PATH` 文件 mtime + `db_size_bytes` | node_exporter textfile collector |
| 备件阈值告警 | outbox 中 `kind=parts_low` | 自定义 webhook / 邮件 |
| 班长接管超时 | `state=awaiting_human` 持续时长 | 日志聚合 |

示例 Prometheus 抓取（blackbox）：

```yaml
- job_name: woh_health
  metrics_path: /health
  scrape_interval: 15s
  static_configs:
    - targets: ['127.0.0.1:8080']
```

### 2.3 日志

| 类型 | 路径 | 轮转 |
|------|------|------|
| 应用 JSON 日志 | `./logs/woh-YYYY-MM-DD.log`（容器内 `/app/logs/...`） | logrotate 日切 + 保留 30 天 |
| 容器 stdout/stderr | `docker compose logs woh` | journald / Loki 收 |

pino 默认 `info` 级；排障可临时设 `WOH_LOG_LEVEL=debug`，**禁止**长期开 debug。

### 2.4 告警建议

| 触发条件 | 告警级别 | 处置 |
|----------|----------|------|
| `/ready` 5xx 持续 1 分钟 | P2 | 检查 DB 写权限、inbox 目录 |
| `state=awaiting_human` 持续 > 30 分钟 | P3 | 通知班组长；超过 `WOH_HUMAN_TIMEOUT_MS` 会由运行时接管 |
| `WOH_SPACE_BLOCKED` 日志突增 | P2 | 检查上游工具适配器 |
| outbox 文件堆积 | P3 | 检查 outbox 出站 adapter（http/file） |
| `WOH_PARTS_LOW` 连续触发 | P3 | 通知备件岗补货 |

---

## 3. 备份

### 3.1 SQLite WAL 备份

WAL 模式下，简单 `cp woh.db` 在写入瞬间会丢 `-wal`/`-shm`，**禁止**直接复制。推荐两种：

#### 方案 A：在线 `.backup`（推荐）

```bash
# cron 每日 02:00
sqlite3 /opt/woh/data/woh.db ".backup /opt/woh/backup/woh-$(date +%F).db"
find /opt/woh/backup -name 'woh-*.db' -mtime +30 -delete
```

`.backup` 会先做 checkpoint，保证一致性；运行中可执行。

#### 方案 B：VACUUM INTO（更紧凑）

```bash
sqlite3 /opt/woh/data/woh.db "VACUUM INTO '/opt/woh/backup/woh-$(date +%F)-vac.db'"
```

> 占用更多 IO；建议周级。

### 3.2 备份保留与异地

| 周期 | 本地保留 | 异地 |
|------|----------|------|
| 日 | 30 天 | rsync → 院内备份存储 |
| 周 | 12 周 | 同上 |
| 月 | 12 月 | 长期归档 |

异地通过加密 rsync / 对象存储（OSS/S3）推送；传输前 `gpg -c` 或服务端 SSE 加密。

### 3.3 inbox / outbox 备份

- `inbox/` 入站事件处理后即落 SQLite，可不长期备份；建议保留 7 天以排查重复投递。
- `outbox/` 是出站通知（mock 模式）；非生产数据可不备份。

### 3.4 恢复演练

每季度至少 1 次：

```bash
# 1. 停服
systemctl stop woh   # 或 docker compose down

# 2. 恢复
cp /opt/woh/backup/woh-2026-08-01.db /opt/woh/data/woh.db
chown woh:woh /opt/woh/data/woh.db

# 3. 启动 + 自检
systemctl start woh
curl -fsS http://127.0.0.1:8080/health
curl -fsS http://127.0.0.1:8080/ready
tsx bin/woh.ts list | head -5
```

恢复完成后建议跑一次 `tests/e2e/test_restart_recovery.ts` 复演契约。

---

## 4. 升级

### 4.1 版本号约定

仓库遵循 SemVer：`MAJOR.MINOR.PATCH`。

- **MAJOR**：DB schema 不兼容升级；或接口破坏性变更
- **MINOR**：向后兼容的新增模块/新工具
- **PATCH**：bugfix、文案、性能

### 4.2 升级前

1. 阅读 `CHANGELOG.md` 与对应 PR 描述
2. 在测试环境完整跑 `pnpm test` 与 `bash scripts/final-smoke.sh`
3. 备份当前 SQLite（§3.1）
4. 冻结外部工单事件源入站（REST 限流 / File Drop 暂停）

### 4.3 DB Schema 升级

```sql
-- src/adapters/db.ts 内集中维护版本表
-- 升级时新增一条 ALTER；不可 DROP COLUMN
```

约定：

- 新增列必须有默认值或可空
- 禁止直接 `DROP COLUMN`；旧字段保留到下一个 MAJOR
- 索引变更走 `CREATE INDEX ... IF NOT EXISTS`

应用启动时会自动跑 `migrate(db)`；旧字段在「双写兼容期」保留。

### 4.4 双写兼容期（关键流程）

当升级涉及关键字段（`workorders` / `spaces` / `space_steps` / `audit_trails`）：

```
       v1.x        v2.x（双写）         切换       v1.x 下线
   ┌──────────┐  ┌───────────────┐  ┌──────────┐
   │ only old │  │ write old+new│  │ read new │  ┌──────────┐
   │  read    │→ │ read old      │→ │ write new│→ │ only new │
   │          │  │               │  │ read new │  │  read    │
   └──────────┘  └───────────────┘  └──────────┘  └──────────┘
```

| 阶段 | 服务端行为 | 持续时间 |
|------|-----------|----------|
| 双写期 | 同时写入新旧列/新旧表；读取仍走旧 | 1 周（覆盖 ≥ 7 天的工单全生命周期） |
| 切换期 | 写入新列；读取走新；旧列保留只读 | 1 周（观察回读命中率） |
| 下线期 | 旧列移除；DDL 调整在下一个 MAJOR | 永久 |

### 4.5 滚动升级步骤（多副本场景）

```bash
# 1. 逐副本摘除流量（LB / Nginx upstream）
# 2. 拉取新版本
git pull --ff-only
pnpm install --frozen-lockfile
pnpm build

# 3. 重启当前副本
docker compose restart woh
# 或
systemctl restart woh

# 4. 验证
curl -fsS http://127.0.0.1:8080/ready
tsx bin/woh.ts list | head -5

# 5. 重新挂回流量，观察 5 分钟无异常后继续下一副本
```

单副本场景建议在夜间低峰期执行，并保留回滚窗口。

### 4.6 回滚

```bash
# 代码回滚
git checkout v1.x.y

# DB 回滚（必须！schema 不兼容时）
systemctl stop woh
cp /opt/woh/backup/woh-pre-upgrade.db /opt/woh/data/woh.db
systemctl start woh
```

回滚决策点（任一触发即回滚）：

- `/ready` 持续 503 > 5 分钟
- `WOH_SPACE_BLOCKED` / `WOH_TOOL_UNAVAILABLE` 日志突增 10×
- 审计包导出不可用

### 4.7 升级后验证

```bash
pnpm test                          # 全套测试
bash scripts/final-smoke.sh        # 端到端
tsx bin/woh.ts list                # CLI 工作
curl -fsS http://127.0.0.1:8080/docs  # OpenAPI UI
```

完成后在 `progress.txt` 与运维交接本记录升级时间、版本、操作人。

---

## 附录 A · 故障定位速查

| 现象 | 检查项 |
|------|--------|
| `/health` 200 `/ready` 503 | DB 写权限 / inbox 目录 / learnings 目录 |
| 工单长时间 `pending` | `pnpm logs` 看 inbox 解析；`event_id` 是否冲突 |
| `state=blocked` 累积 | 看 `blocked_reason` 字段；常见为工具超时 |
| `awaiting_human` 超时未接管 | `WOH_HUMAN_TIMEOUT_MS` 默认 30min；超时后由运行时接管但仍阻塞 complete |
| 出站通知丢失 | 检查 `data/outbox/` 文件堆积；http 模式日志 |
| 审计包 JSON 校验失败 | `tsx bin/woh.ts export-audit <space_id> --format json` 触发 `validateAuditPackage` |

## 附录 B · 常用命令

```bash
# 服务
systemctl status woh
docker compose logs --tail 200 woh

# 诊断
curl -fsS http://127.0.0.1:8080/health
curl -fsS http://127.0.0.1:8080/ready
tsx bin/woh.ts list
tsx bin/woh.ts show <space_id>
tsx bin/woh.ts replay <space_id>
tsx bin/woh.ts export-audit <space_id> --format json --output audit.json

# 数据
sqlite3 /opt/woh/data/woh.db ".tables"
sqlite3 /opt/woh/data/woh.db "SELECT count(*) FROM workorders;"

# 备份
sqlite3 /opt/woh/data/woh.db ".backup /opt/woh/backup/woh-$(date +%F).db"
```

## 附录 C · 安全边界（运维视角）

- 仅操作授权资产；不接入未授权设备台账
- API Key 走 KMS / `LoadCredentialEncrypted`，禁止进 git
- 审计包导出后需在医院档案系统归档 ≥ 5 年（设备维保法规要求）
- 日志中不出现真实患者姓名/住院号/设备序列；脱敏规则见 `fixtures/README.md`
- 升级回滚涉及生产 HIS/EMR 时，先确认本工具对外部系统**只读/只追加**