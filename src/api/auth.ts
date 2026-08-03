/**
 * 后勤工单中枢(WOH)API Key 鉴权桩
 *
 * 定位:轻量级 preHandler,只做"header 是否等于服务端配置 key"的硬校验。
 *  - 不做 RBAC / 用户体系(预留 RBAC 扩展点见 docs/security.md)。
 *  - 不做签名 / 时间戳 / nonce(内网单机维保场景;后续要开放外网
 *    接入企微 webhook 时再升级为 HMAC 签名)。
 *  - 默认开启;可通过环境变量 WOH_AUTH_DISABLED=1 关闭(用于
 *    本地 SPA vite proxy 调试)。
 *
 * 契约:
 *  - registerAuthPlugin(fastify, opts?) — 工厂;返回闭包允许 host
 *    在 start() 时再决定是否启用(便于测试场景下关掉 auth)。
 *  - apiKeyAuth — preHandler,缺失/错误 X-API-Key 头 → 401 + JSON
 *    错误体;命中 WOH_INVALID_ARGUMENT 错误码。
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { buildWohError, resolveWohError } from "../runtime/errors.js";

export interface AuthPluginOptions {
  /** 是否启用鉴权;默认 true。env WOH_AUTH_DISABLED=1 时强制 false。 */
  enabled?: boolean;
  /** 期望的 API Key(默认取 process.env.WOH_API_KEY)。 */
  apiKey?: string;
  /** 跳过鉴权的路径前缀(默认 ["/health", "/ready", "/docs", "/openapi.json"])。 */
  skipPrefixes?: string[];
}

const DEFAULT_SKIP_PREFIXES = [
  "/health",
  "/ready",
  "/docs",
  "/openapi.json",
];

/** 规范化 env 开关:仅当字符串 === '1' 或 === 'true' 才视为禁用。 */
function envAuthDisabled(): boolean {
  const v = process.env.WOH_AUTH_DISABLED;
  return v === "1" || v === "true";
}

/** 工厂:挂载鉴权 preHandler + 给 host 一个 toggle 控制启用。 */
export async function registerAuthPlugin(
  fastify: FastifyInstance,
  opts: AuthPluginOptions = {},
): Promise<{ enabled: boolean }> {
  const enabled =
    opts.enabled !== undefined ? opts.enabled : !envAuthDisabled();
  const expectedKey = opts.apiKey ?? process.env.WOH_API_KEY ?? "";
  const skipPrefixes = opts.skipPrefixes ?? DEFAULT_SKIP_PREFIXES;

  fastify.addHook("onRequest", async (req, reply) => {
    if (!enabled) return; // 关闭:全放行
    const url = req.url.split("?")[0];
    if (skipPrefixes.some((p) => url === p || url.startsWith(p + "/"))) {
      return; // 健康检查 / openapi 不参与鉴权
    }
    const provided = req.headers["x-api-key"];
    const providedStr = Array.isArray(provided) ? provided[0] : provided;
    if (!providedStr || providedStr !== expectedKey) {
      const err = buildWohError(
        "WOH_INVALID_ARGUMENT",
        "api_key_auth",
        providedStr ? "X-API-Key 不正确" : "X-API-Key 缺失",
      );
      const { code, message } = resolveWohError(err);
      reply.code(401).send({
        ok: false,
        error_code: code,
        error: message,
      });
    }
  });

  return { enabled };
}

/** 单测可用:导出原始 preHandler(默认 enabled=true,需要显式传 key)。 */
export async function apiKeyAuth(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const expected = process.env.WOH_API_KEY ?? "";
  const provided = req.headers["x-api-key"];
  const providedStr = Array.isArray(provided) ? provided[0] : provided;
  if (!providedStr || providedStr !== expected) {
    const err = buildWohError(
      "WOH_INVALID_ARGUMENT",
      "api_key_auth",
      providedStr ? "X-API-Key 不正确" : "X-API-Key 缺失",
    );
    const { code, message } = resolveWohError(err);
    reply.code(401).send({
      ok: false,
      error_code: code,
      error: message,
    });
  }
}