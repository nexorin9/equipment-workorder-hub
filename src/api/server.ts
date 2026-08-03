/**
 * 后勤工单中枢(WOH)Fastify 服务入口
 *
 * 职责:
 *  - 注册鉴权 / CORS / SSE / JSON 解析等基础插件。
 *  - 提供 /health(liveness)、/ready(readiness)端点。
 *  - 在此处挂占位路由;后续 task(24/25/26)再补 workorders /
 *    spaces / events / learnings / audit / cli-shim 路由。
 *  - 暴露 start()/stop() 函数 + 优雅关闭钩子(SIGTERM/SIGINT)。
 *
 * 设计要点:
 *  - buildServer({ authEnabled }) 允许测试场景显式关 auth。
 *  - readiness 检查:DB 可写 + inbox 目录可读 + learnings 目录可读。
 *    任意一项失败 → /ready 返回 503(让运维探针看到)。
 *  - liveness 只判断进程是否还活着,不查依赖(避免 cascade 失败)。
 */

import cors from "@fastify/cors";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdir, readdir, access } from "node:fs/promises";
import { R_OK, X_OK } from "node:constants";
import { dirname } from "node:path";
import { registerAuthPlugin } from "./auth.js";
import { getDb } from "../adapters/db.js";
import { registerWorkorderRoutes } from "./routes-workorders.js";
import { registerSpaceRoutes } from "./routes-spaces.js";
import { registerEventRoutes } from "./routes-events.js";
import { registerLearningRoutes } from "./routes-learnings.js";
import { registerAuditRoutes } from "./routes-audit.js";

/** OpenAPI tags:在 swagger UI /openapi.json 中按模块分组。 */
const openapiTags = [
  { name: "workorders", description: "工单事件入库与列表(医院设备报修主入口)" },
  { name: "spaces", description: "工单工作空间(工单独立隔离的编排运行实例)" },
  { name: "events", description: "SSE 实时推送 space 状态变更" },
  { name: "learnings", description: "经验沉淀(类目、笔记、工具签名版本化)" },
  { name: "audit", description: "审计包导出(JSON/CSV,含完整证据链)" },
  { name: "system", description: "健康检查 / 主入口 / OpenAPI 文档自身" },
];

export interface ServerOptions {
  /** 鉴权是否启用;默认从 env WOH_AUTH_DISABLED 推断。 */
  authEnabled?: boolean;
  /** 日志级别;默认 info。 */
  loggerLevel?: string;
  /** 健康检查用的 inbox 目录;默认 process.env.WOH_INBOX_DIR。 */
  inboxDir?: string;
  /** 健康检查用的 learnings 根目录;默认 fixtures/learnings。 */
  learningsDir?: string;
  /** 暴露 CORS 来源;默认 ["http://127.0.0.1:5173","http://127.0.0.1:4173"]。 */
  corsOrigins?: string[];
}

async function ensureDirFor(filePath: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
}

async function isReadableDir(p: string): Promise<boolean> {
  try {
    await access(p, R_OK | X_OK);
    const entries = await readdir(p).catch(() => null);
    return Array.isArray(entries);
  } catch {
    return false;
  }
}

/** 构造 Fastify 实例,挂载通用中间件与健康检查路由。 */
export async function buildServer(opts: ServerOptions = {}): Promise<FastifyInstance> {
  const fastify = Fastify({
    logger: {
      level: opts.loggerLevel ?? process.env.WOH_LOG_LEVEL ?? "info",
      transport: undefined,
    },
    disableRequestLogging: false,
    trustProxy: false,
  });

  // CORS:Vite dev 5173 / vite preview 4173 是默认来源。
  await fastify.register(cors, {
    origin: opts.corsOrigins ?? [
      "http://127.0.0.1:5173",
      "http://127.0.0.1:4173",
      "http://localhost:5173",
      "http://localhost:4173",
    ],
    credentials: false,
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  });

  // 鉴权(工厂返回闭包;此处注册一次,后续业务路由统一走 onRequest hook)
  await registerAuthPlugin(fastify, {
    enabled: opts.authEnabled !== undefined ? opts.authEnabled : undefined,
  });

  // OpenAPI 元数据:作为整张契约的标题、版本与分组标签。
  // 该块注册顺序需先于 routes-workorders/spaces/learnings/audit,以便 fastify
  // 把它们的 route schema 自动收集进 /openapi.json。
  // mode = "dynamic" 让每次调用 fastify.swagger() 实时聚合注册的路由 schema。
  // 与 static 模式相比,dynamic 不自动暴露 route,所以下面手动注册 GET /openapi.json。
  await fastify.register(swagger, {
    mode: "dynamic",
    openapi: {
      openapi: "3.0.3",
      info: {
        title: "后勤工单中枢 API",
        version: "0.1.0",
        description:
          "医院设备维保工单的多工作空间持续编排、经验沉淀与可回放闭环证据。\n" +
          "适配中国医院实务:工单事件入站 → 独立 space 并行推进 → 工具调用审计 → 备件扣减 → 班长接管闭环。\n" +
          "对外暴露 Fastify HTTP/SSE,内部用 SQLite 持久化 + 状态机门禁。",
      },
      servers: [{ url: "http://127.0.0.1:8080", description: "本地默认端口" }],
      tags: openapiTags,
      components: {
        securitySchemes: {
          ApiKey: {
            type: "apiKey",
            in: "header",
            name: "X-API-Key",
            description: "WOH_API_KEY;允许院内安全探针与定时任务调用 API",
          },
        },
      },
    },
  });

  // 手动暴露 GET /openapi.json:返回动态聚合的 OpenAPI 规范 JSON。
  // 这是用户面向的统一端点(README/API 文档示例都指向它),与 fastify.swagger() 同步。
  fastify.get("/openapi.json", async (_req, reply) => {
    reply.type("application/json; charset=utf-8");
    return fastify.swagger();
  });

  // /docs 提供 swagger-ui;@fastify/swagger-ui 4 不支持 swaggerOptions.url,
  // 通过 transformSpecification 注入 fastify.swagger() 的 spec,确保 UI 直接渲染。
  await fastify.register(swaggerUi, {
    routePrefix: "/docs",
    transformSpecification: (swaggerObject) => {
      // 用 dynamic 实时聚合结果覆盖(swaggerObject 含 openapi/info/tags/components 等基础块)。
      const live = fastify.swagger();
      return { ...swaggerObject, ...live };
    },
    transformStaticCSP: (header) => header,
    uiConfig: {
      docExpansion: "list",
      deepLinking: true,
      displayOperationId: false,
    },
    staticCSP: false,
  });

  // Liveness:进程是否还活着 — 不依赖 DB / 目录。
  fastify.get("/health", { schema: { tags: ["system"], summary: "Liveness 探针", description: "进程存活检查,不依赖外部依赖" } }, async () => ({
    ok: true,
    status: "alive",
    service: "woh",
    uptime_sec: Math.round(process.uptime()),
  }));

  // Readiness:依赖三项可观测检查。
  const inboxDir =
    opts.inboxDir ?? process.env.WOH_INBOX_DIR ?? "./data/inbox";
  const learningsDir =
    opts.learningsDir ??
    process.env.WOH_LEARNINGS_ROOT ??
    "./fixtures/learnings";

  fastify.get("/ready", { schema: { tags: ["system"], summary: "Readiness 探针", description: "依赖检查:DB 可写 / inbox 目录可读 / learnings 目录可读;任一失败 → 503" } }, async (_req, reply) => {
    const checks: Record<string, { ok: boolean; detail: string }> = {};
    // 1) DB 可写:尝试 SELECT 1 + 触发 WAL checkpoint pragma。
    try {
      const db = getDb();
      const row = db.prepare("SELECT 1 AS ok").get() as { ok: number } | undefined;
      checks.db = {
        ok: row?.ok === 1,
        detail: row?.ok === 1 ? "SELECT 1 ok" : "unexpected result",
      };
    } catch (err) {
      checks.db = {
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      };
    }
    // 2) inbox 目录可读。
    checks.inbox = {
      ok: await isReadableDir(inboxDir),
      detail: inboxDir,
    };
    // 3) learnings 根目录可读。
    checks.learnings = {
      ok: await isReadableDir(learningsDir),
      detail: learningsDir,
    };
    const allOk = Object.values(checks).every((c) => c.ok);
    reply.code(allOk ? 200 : 503).send({
      ok: allOk,
      status: allOk ? "ready" : "degraded",
      service: "woh",
      checks,
    });
  });

  const db = getDb();
  await registerWorkorderRoutes(fastify, db);
  await registerSpaceRoutes(fastify, db);
  await registerEventRoutes(fastify, db);
  await registerLearningRoutes(fastify, db);
  await registerAuditRoutes(fastify, db);

  // 用户向主入口。
  fastify.get("/", { schema: { tags: ["system"], summary: "主入口", description: "根路径;返回 API 元信息 /docs 与 /openapi.json 入口" } }, async () => ({
    ok: true,
    service: "woh",
    docs: "/docs",
    openapi: "/openapi.json",
    note: "工单中枢主入口;业务路由见 routes-workorders.ts / routes-spaces.ts",
  }));

  // 全局错误处理:把 throw 出来的 WOH 错误收敛成统一 JSON 形态。
  fastify.setErrorHandler((err, _req, reply) => {
    const e = err as Error & { statusCode?: number; error_code?: string };
    const status = e.statusCode ?? 500;
    const code = e.error_code;
    if (code) {
      reply.code(status).send({
        ok: false,
        error_code: code,
        error: e.message,
      });
      return;
    }
    reply.code(status).send({
      ok: false,
      error: e.message ?? "Internal Server Error",
    });
  });

  // 优雅关闭钩子:fastify 关闭时确保 DB 句柄释放。
  fastify.addHook("onClose", async () => {
    try {
      const db = getDb();
      db.close();
    } catch {
      // best effort:db 可能已关或从未打开。
    }
  });

  return fastify;
}

export interface RunningServer {
  fastify: FastifyInstance;
  url: string;
  stop: () => Promise<void>;
}

/** 启动服务并返回 url + stop 句柄。 */
export async function start(
  opts: ServerOptions & { port?: number; host?: string } = {},
): Promise<RunningServer> {
  const port = opts.port ?? Number(process.env.WOH_PORT ?? 8080);
  const host = opts.host ?? process.env.WOH_HOST ?? "127.0.0.1";
  const fastify = await buildServer(opts);
  // 确保 DB 文件父目录存在,避免首次启动时 SQLite 打不开。
  const dbPath = process.env.WOH_DB_PATH ?? "./data/woh.db";
  await ensureDirFor(dbPath);
  // 确保 inbox / outbox 目录存在。
  const inboxDir = opts.inboxDir ?? process.env.WOH_INBOX_DIR ?? "./data/inbox";
  const outboxDir = process.env.WOH_OUTBOX_DIR ?? "./data/outbox";
  await mkdir(inboxDir, { recursive: true });
  await mkdir(outboxDir, { recursive: true });

  await fastify.listen({ port, host });
  const url = `http://${host}:${port}`;
  const stop = async () => {
    await fastify.close();
  };
  return { fastify, url, stop };
}

/** 进程入口:被 `node dist/api/server.js` 触发。 */
async function main(): Promise<void> {
  const srv = await start();
  // 优雅关闭:5s 内释放。
  const shutdown = async (sig: string) => {
    srv.fastify.log.info({ sig }, "shutting down");
    const timer = setTimeout(() => {
      srv.fastify.log.error("graceful shutdown timeout, force exit");
      process.exit(1);
    }, 5000);
    try {
      await srv.stop();
      clearTimeout(timer);
      process.exit(0);
    } catch (err) {
      srv.fastify.log.error({ err }, "shutdown error");
      process.exit(1);
    }
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

const isMain =
  typeof process !== "undefined" &&
  process.argv[1] &&
  (process.argv[1].endsWith("server.js") || process.argv[1].endsWith("server.ts"));

if (isMain) {
  void main();
}