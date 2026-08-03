# 后勤工单中枢(WOH)·Docker 多阶段镜像
# ----------------------------------------------------------------
# build stage: 安装依赖并编译 TypeScript
# run stage  : 仅包含 dist/ 与 production 依赖 + 非 root 运行
# ----------------------------------------------------------------

# ---- builder ----
FROM node:20-alpine AS builder
WORKDIR /app

# 启用 pnpm
RUN corepack enable && corepack prepare pnpm@9.12.0 --activate

# 复制依赖清单 → 优先利用层缓存
COPY package.json pnpm-workspace.yaml .npmrc ./
COPY tsconfig.json ./

# 安装 **全部** 依赖(包含 devDependencies,后续 build 用)
# pnpm fetch 阶段允许网络/cache-proxy 加速;此处仅 install 即可
RUN pnpm install --frozen-lockfile=false

# 复制源码与测试(下次源代码变更仅触发 FROM 这一层之后的重建)
COPY src ./src
COPY bin ./bin
COPY tests ./tests
COPY fixtures ./fixtures

# 编译 TypeScript → dist/
RUN pnpm exec tsc

# ---- runtime ----
FROM node:20-alpine AS runtime
WORKDIR /app

# 启用 pnpm(corepack 一行搞定)
RUN corepack enable && corepack prepare pnpm@9.12.0 --activate

# 仅复制必要的运行时产物
COPY package.json pnpm-workspace.yaml .npmrc ./
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/fixtures ./fixtures

# 仅安装 production 依赖
RUN pnpm install --prod --frozen-lockfile=false \
    && pnpm store prune

# 创建运行时数据目录(SQLite / inbox / outbox / logs)
# 容器内非 root 用户写入通过挂载卷实现
RUN mkdir -p /app/data/inbox /app/data/outbox /app/logs \
    && chown -R node:node /app

# 切换到 node 用户(node:20-alpine 自带)
USER node

# 暴露 Fastify 端口
EXPOSE 8080

# 环境变量默认值(可被 compose -e 覆盖)
ENV WOH_PORT=8080 \
    WOH_HOST=0.0.0.0 \
    WOH_DB_PATH=/app/data/woh.db \
    WOH_INBOX_DIR=/app/data/inbox \
    WOH_OUTBOX_DIR=/app/data/outbox \
    WOH_LOG_LEVEL=info

# 启动:直接执行编译产物
CMD ["node", "dist/api/server.js"]

# 容器健康探针:每 30s 命中 /health;超时 5s;3 次失败视为 unhealthy
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/health || exit 1
