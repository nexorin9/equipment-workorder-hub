import type { FastifyInstance, FastifySchema } from "fastify";
import type { WohDatabase } from "../adapters/db.js";
import { exportAuditCSV, exportAuditJSON } from "../audit/export.js";

const auditTag = { tags: ["audit"] };

const getAuditSchema: FastifySchema = {
  ...auditTag,
  summary: "完整审计包(JSON)",
  description:
    "按 space_id 查询完整审计包;含 workorders/spaces/space_steps/learned_notes/part_usages 关联行。\n" +
    "供院内自查 / 医保 / 卫健委评审导入。",
  params: {
    type: "object",
    properties: { space_id: { type: "string" } },
    required: ["space_id"],
  },
};

const exportAuditSchema: FastifySchema = {
  ...auditTag,
  summary: "审计导出(JSON / CSV)",
  description: "按 format=json|csv 导出多表 dump;CSV 段头带 ## 表名。",
  params: {
    type: "object",
    properties: { space_id: { type: "string" } },
    required: ["space_id"],
  },
  querystring: {
    type: "object",
    properties: {
      format: { type: "string", enum: ["json", "csv"], description: "导出格式" },
    },
  },
};

export async function registerAuditRoutes(app: FastifyInstance, db: WohDatabase): Promise<void> {
  app.get<{ Params: { space_id: string } }>(
    "/audit/:space_id",
    { schema: getAuditSchema },
    async (request, reply) => {
      try {
        return JSON.parse(exportAuditJSON(request.params.space_id, db));
      } catch (error) {
        return reply.code(404).send({ error_code: "WOH_TASK_SPACE_NOT_FOUND", message: error instanceof Error ? error.message : String(error) });
      }
    },
  );
  app.get<{ Params: { space_id: string }; Querystring: { format?: string } }>(
    "/audit/:space_id/export",
    { schema: exportAuditSchema },
    async (request, reply) => {
      try {
        if (request.query.format === "csv") {
          reply.type("text/csv; charset=utf-8");
          return exportAuditCSV(request.params.space_id, db);
        }
        reply.type("application/json; charset=utf-8");
        return exportAuditJSON(request.params.space_id, db);
      } catch (error) {
        return reply.code(404).send({ error_code: "WOH_TASK_SPACE_NOT_FOUND", message: error instanceof Error ? error.message : String(error) });
      }
    },
  );
}
