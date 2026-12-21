import { appendFileSync, existsSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Bounded structured log: one JSON line per event, rotated by size, a fixed number of files
 * kept. Callers pass codes and identifiers, never PINs, tokens, card data or customer details;
 * `redact` strips any field whose name looks secret as a second line of defence.
 */
const SECRET_KEY = /pin|password|secret|token|credential|authorization|cookie|card|cvv|hash/i;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redact(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      key,
      SECRET_KEY.test(key) ? "[redacted]" : redact(item, depth + 1),
    ]),
  );
}

export type RuntimeLogger = {
  info: (event: string, fields?: Record<string, unknown>) => void;
  warn: (event: string, fields?: Record<string, unknown>) => void;
  error: (event: string, fields?: Record<string, unknown>) => void;
};

export function createRuntimeLogger(options: {
  directory?: string;
  maxFileBytes: number;
  retainFiles: number;
  console?: boolean;
}): RuntimeLogger {
  const file = options.directory ? join(options.directory, "runtime.log") : undefined;
  const rotate = () => {
    if (!file || !existsSync(file) || statSync(file).size < options.maxFileBytes) return;
    rmSync(`${file}.${options.retainFiles}`, { force: true });
    for (let index = options.retainFiles - 1; index >= 1; index -= 1)
      if (existsSync(`${file}.${index}`)) renameSync(`${file}.${index}`, `${file}.${index + 1}`);
    renameSync(file, `${file}.1`);
  };
  const write = (level: string, event: string, fields?: Record<string, unknown>) => {
    const line = JSON.stringify({
      at: new Date().toISOString(),
      level,
      event,
      ...(fields ? (redact(fields) as Record<string, unknown>) : {}),
    });
    if (options.console) (level === "error" ? console.error : console.info)(line);
    if (!file) return;
    try {
      rotate();
      appendFileSync(file, `${line}\n`, { mode: 0o600 });
    } catch {
      // Logging must never stop a sale; disk problems surface through diagnostics.
    }
  };
  return {
    info: (event, fields) => write("info", event, fields),
    warn: (event, fields) => write("warn", event, fields),
    error: (event, fields) => write("error", event, fields),
  };
}

export const silentLogger: RuntimeLogger = { info() {}, warn() {}, error() {} };
