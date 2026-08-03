import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseToml } from "@iarna/toml";
import { buildWohError } from "../runtime/errors.js";

export interface WohConfig {
  apiKey: string;
  dbPath: string;
  inboxDir: string;
  outboxDir: string;
  humanTimeoutMs: number;
  logLevel: "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";
  server: { port: number; host: string };
  space: { maxSpaces: number; ttlMs: number };
  tools: { equipmentMock: boolean; partsMock: boolean };
  audit: { jsonPretty: boolean };
  inbox: { pollIntervalMs: number; maxEventSizeKb: number };
  outbox: { mode: "file" | "http" };
}

type RawRecord = Record<string, unknown>;

function parseEnvFile(filePath: string): RawRecord {
  if (!existsSync(filePath)) return {};
  const values: RawRecord = {};
  for (const line of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const separator = trimmed.indexOf("=");
    if (separator < 1) continue;
    const key = trimmed.slice(0, separator).trim();
    let value = trimmed.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

function numberValue(value: unknown, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (["1", "true", "yes", "on"].includes(value.toLowerCase())) return true;
    if (["0", "false", "no", "off"].includes(value.toLowerCase())) return false;
  }
  return fallback;
}

/** Load config.toml first, then apply .env and process environment overrides. */
export function loadConfig(options: { cwd?: string; env?: NodeJS.ProcessEnv; configPath?: string; envPath?: string } = {}): WohConfig {
  const cwd = options.cwd ?? process.cwd();
  const env = { ...parseEnvFile(options.envPath ?? path.join(cwd, ".env")), ...process.env, ...options.env };
  const configPathValue = env.WOH_CONFIG_PATH;
  const configPath = options.configPath ?? (typeof configPathValue === "string" ? configPathValue : path.join(cwd, "config.toml"));
  let toml: RawRecord = {};
  if (existsSync(configPath)) {
    const parsed = parseToml(readFileSync(configPath, "utf8"));
    toml = parsed as unknown as RawRecord;
  }
  const server = (toml.server ?? {}) as RawRecord;
  const space = (toml.space ?? {}) as RawRecord;
  const tools = (toml.tools ?? {}) as RawRecord;
  const audit = (toml.audit ?? {}) as RawRecord;
  const inbox = (toml.inbox ?? {}) as RawRecord;
  const outbox = (toml.outbox ?? {}) as RawRecord;
  const config: WohConfig = {
    apiKey: String(env.WOH_API_KEY ?? "changeme"),
    dbPath: String(env.WOH_DB_PATH ?? "./data/woh.db"),
    inboxDir: String(env.WOH_INBOX_DIR ?? "./data/inbox"),
    outboxDir: String(env.WOH_OUTBOX_DIR ?? "./data/outbox"),
    humanTimeoutMs: numberValue(env.WOH_HUMAN_TIMEOUT_MS, 1_800_000),
    logLevel: (String(env.WOH_LOG_LEVEL ?? "info") as WohConfig["logLevel"]),
    server: {
      port: numberValue(env.WOH_PORT, numberValue(server.port, 8080)),
      host: String(env.WOH_HOST ?? server.host ?? "0.0.0.0"),
    },
    space: {
      maxSpaces: numberValue(env.WOH_MAX_SPACES, numberValue(space.max_spaces, 64)),
      ttlMs: numberValue(env.WOH_SPACE_TTL_MS, numberValue(space.ttl_ms, 7_200_000)),
    },
    tools: {
      equipmentMock: booleanValue(env.WOH_EQUIPMENT_MOCK, booleanValue(tools.equipment_mock, true)),
      partsMock: booleanValue(env.WOH_PARTS_MOCK, booleanValue(tools.parts_mock, true)),
    },
    audit: { jsonPretty: booleanValue(env.WOH_AUDIT_JSON_PRETTY, booleanValue(audit.json_pretty, true)) },
    inbox: {
      pollIntervalMs: numberValue(env.WOH_INBOX_POLL_INTERVAL_MS, numberValue(inbox.poll_interval_ms, 500)),
      maxEventSizeKb: numberValue(env.WOH_INBOX_MAX_EVENT_SIZE_KB, numberValue(inbox.max_event_size_kb, 256)),
    },
    outbox: { mode: String(env.WOH_OUTBOX_MODE ?? outbox.mode ?? "file") as WohConfig["outbox"]["mode"] },
  };
  validateConfig(config);
  return config;
}

export function validateConfig(config: WohConfig): void {
  const invalid = !config.dbPath || !config.inboxDir || !config.outboxDir ||
    !Number.isInteger(config.server.port) || config.server.port < 1 || config.server.port > 65535 ||
    !config.server.host || config.humanTimeoutMs <= 0 || config.space.maxSpaces <= 0 ||
    config.space.ttlMs <= 0 || config.inbox.pollIntervalMs <= 0 || config.inbox.maxEventSizeKb <= 0 ||
    !["fatal", "error", "warn", "info", "debug", "trace", "silent"].includes(config.logLevel) ||
    !["file", "http"].includes(config.outbox.mode);
  if (invalid) throw buildWohError("WOH_INVALID_ARGUMENT", "validateConfig");
}
