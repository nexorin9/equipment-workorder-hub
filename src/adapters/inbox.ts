import { createHash, randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { mkdir, readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { WohDatabase } from "./db.js";

const PRIORITIES = ["urgent", "high", "normal", "low"] as const;
const SOURCES = ["wechat", "phone", "paper", "patrol", "his-export"] as const;

export interface WorkorderEvent {
  event_id: string;
  workorder_id: string;
  equipment_id: string;
  fault_text: string;
  priority: (typeof PRIORITIES)[number];
  reporter_dept: string;
  created_at: string;
  source: (typeof SOURCES)[number];
}

export interface IngestResult {
  workorder_id: string;
  space_id: string;
  input_sha256: string;
  duplicate: boolean;
}

export interface WatchInboxOptions {
  onError?: (error: Error, filePath?: string) => void;
  processExisting?: boolean;
}

export interface InboxWatcher {
  close(): void;
  ready: Promise<void>;
}

function requiredString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`WOH_INVALID_ARGUMENT: '${key}' must be a non-empty string`);
  }
  return value;
}

export function parseWorkorderEvent(input: unknown): WorkorderEvent {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("WOH_INVALID_ARGUMENT: workorder event must be an object");
  }
  const record = input as Record<string, unknown>;
  const priority = requiredString(record, "priority");
  const source = requiredString(record, "source");
  const faultText = requiredString(record, "fault_text");
  const createdAt = requiredString(record, "created_at");

  if (!(PRIORITIES as readonly string[]).includes(priority)) {
    throw new Error(`WOH_INVALID_ARGUMENT: unsupported priority '${priority}'`);
  }
  if (!(SOURCES as readonly string[]).includes(source)) {
    throw new Error(`WOH_INVALID_ARGUMENT: unsupported source '${source}'`);
  }
  if (faultText.length > 280) {
    throw new Error("WOH_INVALID_ARGUMENT: 'fault_text' exceeds 280 characters");
  }
  if (Number.isNaN(Date.parse(createdAt))) {
    throw new Error("WOH_INVALID_ARGUMENT: 'created_at' must be ISO-8601");
  }

  return {
    event_id: requiredString(record, "event_id"),
    workorder_id: requiredString(record, "workorder_id"),
    equipment_id: requiredString(record, "equipment_id"),
    fault_text: faultText,
    priority: priority as WorkorderEvent["priority"],
    reporter_dept: requiredString(record, "reporter_dept"),
    created_at: createdAt,
    source: source as WorkorderEvent["source"],
  };
}

function eventHash(event: WorkorderEvent): string {
  return createHash("sha256").update(JSON.stringify(event)).digest("hex");
}

/** Persist one inbound event and its initial space in one transaction. */
export function ingestWorkorderEvent(
  db: WohDatabase,
  input: unknown,
): IngestResult {
  const event = parseWorkorderEvent(input);
  const inputSha256 = eventHash(event);

  return db.transaction((): IngestResult => {
    const existing = db
      .prepare(
        `SELECT w.workorder_id, w.input_sha256, s.space_id
           FROM workorders w
           JOIN spaces s ON s.workorder_id = w.workorder_id
          WHERE w.event_id = ?`,
      )
      .get(event.event_id) as
      | { workorder_id: string; input_sha256: string; space_id: string }
      | undefined;

    if (existing) {
      return {
        workorder_id: existing.workorder_id,
        space_id: existing.space_id,
        input_sha256: existing.input_sha256,
        duplicate: true,
      };
    }

    const sameWorkorder = db
      .prepare("SELECT event_id FROM workorders WHERE workorder_id = ?")
      .get(event.workorder_id) as { event_id: string } | undefined;
    if (sameWorkorder) {
      throw new Error(
        `WOH_INVALID_ARGUMENT: workorder_id '${event.workorder_id}' already belongs to event '${sameWorkorder.event_id}'`,
      );
    }

    const spaceId = `space-${randomUUID()}`;
    const receivedAt = new Date().toISOString();
    db.prepare(
      `INSERT INTO workorders (
        workorder_id, event_id, equipment_id, fault_text, priority,
        reporter_dept, source, source_created_at, input_sha256, received_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      event.workorder_id,
      event.event_id,
      event.equipment_id,
      event.fault_text,
      event.priority,
      event.reporter_dept,
      event.source,
      event.created_at,
      inputSha256,
      receivedAt,
    );
    db.prepare(
      `INSERT INTO spaces (
        space_id, workorder_id, equipment_id, status, state_sequence, created_at, updated_at
      ) VALUES (?, ?, ?, 'pending', '["pending"]', ?, ?)`,
    ).run(spaceId, event.workorder_id, event.equipment_id, receivedAt, receivedAt);
    db.prepare(
      `INSERT INTO audit_trails (
        workorder_id, space_id, action, actor, reason, payload_sha256, created_at
      ) VALUES (?, ?, 'workorder_received', 'system:inbox', NULL, ?, ?)`,
    ).run(event.workorder_id, spaceId, inputSha256, receivedAt);

    return {
      workorder_id: event.workorder_id,
      space_id: spaceId,
      input_sha256: inputSha256,
      duplicate: false,
    };
  })();
}

export async function ingestWorkorderFile(
  db: WohDatabase,
  filePath: string,
): Promise<IngestResult> {
  const raw = await readFile(filePath, "utf8");
  return ingestWorkorderEvent(db, JSON.parse(raw) as unknown);
}

/** Fastify route handler used by POST /workorders. */
export function createWorkorderPostHandler(db: WohDatabase) {
  return async function workorderPostHandler(
    request: FastifyRequest<{ Body: unknown }>,
    reply: FastifyReply,
  ): Promise<FastifyReply> {
    try {
      const result = ingestWorkorderEvent(db, request.body);
      return reply.code(result.duplicate ? 200 : 201).send(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return reply.code(400).send({
        error_code: "WOH_INVALID_ARGUMENT",
        message,
      });
    }
  };
}

/** Watch a File Drop directory and ingest each stable JSON path once. */
export function watchInboxDir(
  dir: string,
  onEvent: (event: WorkorderEvent, filePath: string) => void | Promise<void>,
  options: WatchInboxOptions = {},
): InboxWatcher {
  const absoluteDir = path.resolve(dir);
  const processed = new Map<string, number>();
  let watcher: FSWatcher | undefined;
  let closed = false;

  const processFile = async (fileName: string): Promise<void> => {
    if (closed || path.extname(fileName).toLowerCase() !== ".json") return;
    const filePath = path.join(absoluteDir, fileName);
    try {
      const info = await stat(filePath);
      if (!info.isFile() || processed.get(filePath) === info.mtimeMs) return;
      const event = parseWorkorderEvent(
        JSON.parse(await readFile(filePath, "utf8")) as unknown,
      );
      await onEvent(event, filePath);
      processed.set(filePath, info.mtimeMs);
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      options.onError?.(normalized, filePath);
    }
  };

  const ready = (async () => {
    await mkdir(absoluteDir, { recursive: true });
    if (options.processExisting !== false) {
      const existing = await readdir(absoluteDir);
      await Promise.all(existing.map(processFile));
    }
    if (closed) return;
    watcher = watch(absoluteDir, (_eventType, fileName) => {
      if (fileName) void processFile(fileName.toString());
    });
    watcher.on("error", (error) => options.onError?.(error));
  })();

  return {
    ready,
    close() {
      closed = true;
      watcher?.close();
    },
  };
}
