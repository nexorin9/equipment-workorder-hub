import type { FastifyInstance, FastifySchema } from "fastify";
import type { WohDatabase } from "../adapters/db.js";
import { createWorkorderPostHandler } from "../adapters/inbox.js";

interface WorkorderRow {
  workorder_id: string;
  event_id: string;
  equipment_id: string;
  fault_text: string;
  priority: string;
  reporter_dept: string;
  source: string;
  source_created_at: string;
  input_sha256: string;
  received_at: string;
  space_id?: string;
  space_status?: string;
}

/** POST /workorders 的请求 schema:工单事件入库。 */
const postWorkorderSchema: FastifySchema = {
  tags: ["workorders"],
  summary: "工单事件入库",
  description:
    "接收设备报修 / 巡检发现事件;归一化字段后生成 workorder 并新建独立 space。\n" +
    "事件幂等:同一 event_id 重复入库会返回已有 space_id(duplicate=true,HTTP 200)。\n" +
    "字段校验在 handler 内部(WOH_INVALID_ARGUMENT)执行,不在 fastify 路由层强制。",
  // 不强制 body 必填字段:fastify 内置校验会拦截错误,但这里希望 WOH_INVALID_ARGUMENT
  // 由 handler 统一返回,避免 400 响应格式分裂。所以仅在 OpenAPI 文档标注,不在路由层校验。
  response: {
    201: {
      description: "新工单入库成功",
      type: "object",
      additionalProperties: true,
      properties: {
        workorder_id: { type: "string" },
        space_id: { type: "string" },
        input_sha256: { type: "string", description: "入参的 SHA256 摘要(证据链)" },
        duplicate: { type: "boolean", enum: [false] },
      },
    },
    400: {
      description: "字段缺失或 priority 非法",
      type: "object",
      additionalProperties: true,
      properties: {
        error_code: { type: "string" },
        message: { type: "string" },
      },
    },
  },
};

const listWorkordersSchema: FastifySchema = {
  tags: ["workorders"],
  summary: "工单列表",
  description: "按入库时间倒序返回工单;附带 space_id 与 space_status 关联。",
  response: {
    200: {
      type: "object",
      additionalProperties: true,
      properties: {
        workorders: { type: "array" },
        total: { type: "integer" },
      },
    },
  },
};

const getWorkorderSchema: FastifySchema = {
  tags: ["workorders"],
  summary: "工单详情",
  description: "按 workorder_id 查询;同时返回关联 space 信息。",
  params: {
    type: "object",
    properties: { id: { type: "string", description: "业务工单号" } },
    required: ["id"],
  },
  response: {
    200: { type: "object", additionalProperties: true },
    404: {
      type: "object",
      additionalProperties: true,
      properties: {
        error_code: { type: "string" },
        message: { type: "string" },
      },
    },
  },
};

export async function registerWorkorderRoutes(
  app: FastifyInstance,
  db: WohDatabase,
): Promise<void> {
  app.post("/workorders", { schema: postWorkorderSchema }, createWorkorderPostHandler(db));

  app.get("/workorders", { schema: listWorkordersSchema }, async () => {
    const workorders = db.prepare(`
      SELECT w.*, s.space_id, s.status AS space_status
      FROM workorders w JOIN spaces s ON s.workorder_id = w.workorder_id
      ORDER BY w.received_at DESC
    `).all() as WorkorderRow[];
    return { workorders, total: workorders.length };
  });

  app.get<{ Params: { id: string } }>(
    "/workorders/:id",
    { schema: getWorkorderSchema },
    async (request, reply) => {
      const workorder = db.prepare(`
        SELECT w.*, s.space_id, s.status AS space_status
        FROM workorders w JOIN spaces s ON s.workorder_id = w.workorder_id
        WHERE w.workorder_id = ?
      `).get(request.params.id) as WorkorderRow | undefined;
      if (!workorder) {
        return reply.code(404).send({
          error_code: "WOH_TASK_SPACE_NOT_FOUND",
          message: `workorder '${request.params.id}' not found`,
        });
      }
      return { workorder };
    },
  );
}
