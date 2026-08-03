import type { FastifyInstance, FastifySchema } from "fastify";
import type { WohDatabase } from "../adapters/db.js";

const learningsTag = { tags: ["learnings"] };

const listLearningsSchema: FastifySchema = {
  ...learningsTag,
  summary: "经验沉淀列表",
  description: "按设备类目聚合的学习笔记与工具签名,带版本与 SHA256 摘要。",
};

const postLearningSchema: FastifySchema = {
  ...learningsTag,
  summary: "新增学习笔记",
  description:
    "经验沉淀新增;source_sha256 必须为 64 hex,version 由系统自动 +1。\n" +
    "approved_by 为空 → false,需后续 PUT /:id/approve 升级。",
};

const approveLearningSchema: FastifySchema = {
  ...learningsTag,
  summary: "采纳 / 签收某条学习笔记",
  description: "由具备权限的人员(信息科 / 主管)签字后,该条进入正式生效区。",
};

export async function registerLearningRoutes(app: FastifyInstance, db: WohDatabase): Promise<void> {
  app.get("/learnings", { schema: listLearningsSchema }, async () => ({
    learnings: db.prepare("SELECT id, equipment_id, equipment_class, title, version, source_sha256, approved_by, created_at FROM learned_notes ORDER BY created_at DESC").all(),
  }));

  app.post<{ Body: { equipment_id?: string; equipment_class: string; title: string; content: string; source_sha256: string } }>(
    "/learnings",
    { schema: postLearningSchema },
    async (request, reply) => {
      const body = request.body;
      if (!body?.equipment_class || !body.title || !body.content || !/^[a-f0-9]{64}$/i.test(body.source_sha256)) {
        return reply.code(400).send({ error_code: "WOH_INVALID_ARGUMENT", message: "equipment_class, title, content and 64-hex source_sha256 are required" });
      }
      const result = db.prepare("INSERT INTO learned_notes (equipment_id, equipment_class, title, content, version, source_sha256, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)").run(body.equipment_id ?? null, body.equipment_class, body.title, body.content, body.source_sha256, new Date().toISOString());
      return reply.code(201).send({ id: result.lastInsertRowid, approved: false });
    },
  );

  app.put<{ Params: { id: string }; Body: { approved_by: string } }>(
    "/learnings/:id/approve",
    { schema: approveLearningSchema },
    async (request, reply) => {
      if (!request.body?.approved_by) return reply.code(400).send({ error_code: "WOH_INVALID_ARGUMENT", message: "approved_by is required" });
      const result = db.prepare("UPDATE learned_notes SET approved_by = ? WHERE id = ?").run(request.body.approved_by, request.params.id);
      if (!result.changes) return reply.code(404).send({ error_code: "WOH_TASK_SPACE_NOT_FOUND", message: "learning not found" });
      return { id: request.params.id, approved: true, approved_by: request.body.approved_by };
    },
  );
}

export async function registerRoutesLearnings(app: FastifyInstance, db: WohDatabase): Promise<void> {
  return registerLearningRoutes(app, db);
}

export default registerLearningRoutes;
