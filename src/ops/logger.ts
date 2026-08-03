import { mkdirSync } from "node:fs";
import path from "node:path";
import pino, { type Logger } from "pino";
import { loadConfig, type WohConfig } from "./config.js";

let rootLogger: Logger | undefined;
let rootLogPath: string | undefined;

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Return a named logger; file receives normal logs while stderr receives errors only. */
export function getLogger(name: string, config: WohConfig = loadConfig()): Logger {
  const logPath = path.resolve(process.env.WOH_LOG_DIR ?? path.join(process.cwd(), "logs"), `woh-${today()}.log`);
  if (!rootLogger || rootLogPath !== logPath) {
    mkdirSync(path.dirname(logPath), { recursive: true });
    const file = pino.destination({ dest: logPath, sync: true });
    const stderr = pino.destination({ dest: 2, sync: true });
    rootLogger = pino(
      { level: config.logLevel, base: undefined, timestamp: pino.stdTimeFunctions.isoTime },
      pino.multistream([
        { level: config.logLevel, stream: file },
        { level: "error", stream: stderr },
      ]),
    );
    rootLogPath = logPath;
  }
  return rootLogger.child({ component: name });
}

/** Flush buffered log output, primarily for graceful shutdown and tests. */
export function flushLogs(): void {
  rootLogger?.flush();
}

/** Close the file destination and reset the singleton between test cases. */
export function resetLogger(): void {
  rootLogger = undefined;
  rootLogPath = undefined;
}
