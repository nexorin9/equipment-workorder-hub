import type { FastifyInstance, FastifyReply, FastifySchema } from "fastify";
import type { WohDatabase } from "../adapters/db.js";
import {
  claim,
  complete,
  createSpace,
  getSpace,
  handOff,
  type Space,
} from "../runtime/space.js";

interface SpaceRow {
  space_id: string;
  workorder_id: string;
  equipment_id: string;
  engineer_id: string | null;
  status: string;
  blocked_reason: string | null;
  state_sequence: string;
  created_at: string;
  updated_at: string;
}

function parseSequence(raw: string): string[] {
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value) ? value.map(String) : [];
  } catch {
    return [];
  }
}

function rowView(row: SpaceRow) {
  return { ...row, state_sequence: parseSequence(row.state_sequence) };
}

function findRow(db: WohDatabase, id: string): SpaceRow | undefined {
  return db.prepare("SELECT * FROM spaces WHERE space_id = ?").get(id) as SpaceRow | undefined;
}

function notFound(reply: FastifyReply, id: string) {
  return reply.code(404).send({
    error_code: "WOH_TASK_SPACE_NOT_FOUND",
    message: `space '${id}' not found`,
  });
}

function ensureRuntimeSpace(row: SpaceRow): Space {
  let space = getSpace(row.space_id);
  if (!space) space = createSpace(row.workorder_id, row.space_id);
  space.engineer_id = row.engineer_id ?? undefined;
  space.state = row.status as Space["state"];
  space.created_at = row.created_at;
  space.updated_at = row.updated_at;
  space.blocked_reason = row.blocked_reason ?? undefined;
  return space;
}

function persistRuntimeSpace(db: WohDatabase, space: Space): void {
  const row = findRow(db, space.space_id);
  const sequence = row ? parseSequence(row.state_sequence) : [];
  if (sequence.at(-1) !== space.state) sequence.push(space.state);
  db.prepare(`
    UPDATE spaces SET engineer_id = ?, status = ?, blocked_reason = ?,
      state_sequence = ?, updated_at = ? WHERE space_id = ?
  `).run(
    space.engineer_id ?? null,
    space.state,
    space.blocked_reason ?? null,
    JSON.stringify(sequence),
    space.updated_at,
    space.space_id,
  );
}

function apiError(reply: FastifyReply, error: unknown) {
  const err = error as Error & { error_code?: string };
  const awaiting = err.message?.includes("awaiting_human");
  return reply.code(awaiting ? 422 : 409).send({
    error_code: awaiting ? "WOH_AWAITING_HUMAN" : err.error_code ?? "WOH_INVALID_ARGUMENT",
    message: err.message,
  });
}

const spacesTags = { tags: ["spaces"] };

const listSpacesSchema: FastifySchema = {
  ...spacesTags,
  summary: "工单工作空间列表",
  description: "所有已创建 space 的当前状态(state_sequence 完整可读)",
};

const getSpaceSchema: FastifySchema = {
  ...spacesTags,
  summary: "工单工作空间详情",
  description: "返回 space 当前行 + 完整步骤审计(sapce_steps 顺序)",
  params: {
    type: "object",
    properties: { id: { type: "string" } },
    required: ["id"],
  },
};

const claimSchema: FastifySchema = {
  ...spacesTags,
  summary: "工程师认领工单",
  description:
    "pending → in_progress 状态迁移;由工程师 ID 标记归属;\n" +
    "同一 space 重复 claim 由状态机门禁拒绝。",
};

const completeSchema: FastifySchema = {
  ...spacesTags,
  summary: "工单关单",
  description:
    "in_progress/handed_off → completed 状态迁移;\n" +
    "若 space 处于 awaiting_human(未走班长接管),返回 422 + WOH_AWAITING_HUMAN。",
};

const handOffSchema: FastifySchema = {
  ...spacesTags,
  summary: "班长接管(人工接管契约)",
  description:
    "由人工将 space 标注为 handed_off;A 类工单在班长同意后,系统可继续推进至 complete。",
};

const replaySchema: FastifySchema = {
  ...spacesTags,
  summary: "回放 space 状态与步骤序列",
  description: "按 seq 倒序输出 space_steps 用于审计 / 排障回放。",
};

export async function registerSpaceRoutes(app: FastifyInstance, db: WohDatabase): Promise<void> {
  app.get("/spaces", { schema: listSpacesSchema }, async () => {
    const spaces = db.prepare("SELECT * FROM spaces ORDER BY created_at DESC").all() as SpaceRow[];
    return { spaces: spaces.map(rowView), total: spaces.length };
  });

  app.get<{ Params: { id: string } }>(
    "/spaces/:id",
    { schema: getSpaceSchema },
    async (request, reply) => {
      const row = findRow(db, request.params.id);
      if (!row) return notFound(reply, request.params.id);
      const steps = db.prepare("SELECT * FROM space_steps WHERE space_id = ? ORDER BY seq").all(row.space_id);
      return { space: rowView(row), steps };
    },
  );

  app.post<{ Params: { id: string }; Body: { engineer_id?: string } }>(
    "/spaces/:id/claim",
    { schema: claimSchema },
    async (request, reply) => {
      const row = findRow(db, request.params.id);
      if (!row) return notFound(reply, request.params.id);
      try {
        ensureRuntimeSpace(row);
        const space = await claim(row.space_id, request.body?.engineer_id ?? "");
        persistRuntimeSpace(db, space);
        return { space };
      } catch (error) {
        return apiError(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { evidence?: Record<string, unknown> } }>(
    "/spaces/:id/complete",
    { schema: completeSchema },
    async (request, reply) => {
      const row = findRow(db, request.params.id);
      if (!row) return notFound(reply, request.params.id);
      const runtime = ensureRuntimeSpace(row);
      if (runtime.state === "awaiting_human") {
        return reply.code(422).send({ error_code: "WOH_AWAITING_HUMAN", message: "班长确认前不可关单" });
      }
      try {
        const space = await complete(row.space_id, request.body?.evidence);
        persistRuntimeSpace(db, space);
        return { space };
      } catch (error) {
        return apiError(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { reason?: string; by?: string } }>(
    "/spaces/:id/handOff",
    { schema: handOffSchema },
    async (request, reply) => {
      const row = findRow(db, request.params.id);
      if (!row) return notFound(reply, request.params.id);
      ensureRuntimeSpace(row);
      try {
        const space = await handOff(row.space_id, request.body?.reason ?? "", request.body?.by ?? "");
        persistRuntimeSpace(db, space);
        return { space };
      } catch (error) {
        return apiError(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/spaces/:id/replay",
    { schema: replaySchema },
    async (request, reply) => {
      const row = findRow(db, request.params.id);
      if (!row) return notFound(reply, request.params.id);
      const steps = db.prepare("SELECT seq, tool, status, actor, error_code, created_at FROM space_steps WHERE space_id = ? ORDER BY seq").all(row.space_id);
      return { space_id: row.space_id, state_sequence: parseSequence(row.state_sequence), steps };
    },
  );
}
