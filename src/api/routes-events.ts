import type { FastifyInstance, FastifySchema } from "fastify";
import type { WohDatabase } from "../adapters/db.js";

const eventsSchema: FastifySchema = {
  tags: ["events"],
  summary: "SSE 实时推送 space 状态",
  description:
    "GET /events 返回 text/event-stream;首帧为 snapshot event(全量空间状态),后续为单空间状态变更。\n" +
    "由 SPA / 监控通过 EventSource 订阅。",
  response: {
    200: {
      description: "SSE 流",
      type: "string",
    },
  },
};

export async function registerEventRoutes(app: FastifyInstance, db: WohDatabase): Promise<void> {
  app.get("/events", { schema: eventsSchema }, async (_request, reply) => {
    const spaces = db.prepare("SELECT space_id, status, updated_at FROM spaces ORDER BY updated_at DESC").all();
    reply.header("Content-Type", "text/event-stream");
    reply.header("Cache-Control", "no-cache");
    reply.header("Connection", "keep-alive");
    return `event: snapshot\ndata: ${JSON.stringify({ spaces })}\n\n`;
  });
}
