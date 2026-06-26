import fs from "node:fs";
import os from "node:os";
import path from "node:path";

type ConsoleMethod = (...args: unknown[]) => void;

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value, (_key, item) => {
      if (item instanceof Error) {
        return {
          name: item.name,
          message: item.message,
          stack: item.stack
        };
      }
      return item;
    });
  } catch {
    return String(value);
  }
}

class Logger {
  private logStream: fs.WriteStream | null = null;

  setLogFile(logFilePath: string): void {
    try {
      fs.mkdirSync(path.dirname(logFilePath), { recursive: true });
      this.logStream?.end();
      this.logStream = fs.createWriteStream(logFilePath, { flags: "a" });
    } catch (error) {
      process.stderr.write(`Failed to initialize log file ${logFilePath}: ${String(error)}\n`);
    }
  }

  write(level: string, message: unknown, ...args: unknown[]): void {
    const renderedArgs = args.length > 0 ? ` ${safeStringify(args)}` : "";
    const line = `[${new Date().toISOString()}] ${level.toUpperCase()}: ${String(message)}${renderedArgs}`;
    process.stderr.write(`${line}\n`);
    this.logStream?.write(`${line}\n`);
  }

  method(level: string): ConsoleMethod {
    return (message: unknown, ...args: unknown[]) => this.write(level, message, ...args);
  }
}

export const logger = new Logger();

export function defaultLogPath(): string {
  const explicit = process.env.CODEX_VISION_MCP_LOG_PATH?.trim();
  if (explicit) {
    return path.resolve(explicit);
  }
  const date = new Date().toISOString().slice(0, 10);
  return path.join(os.homedir(), ".codex-vision-mcp", `codex-vision-mcp-${date}.log`);
}

export function setupConsoleRedirection(): void {
  logger.setLogFile(defaultLogPath());
  console.info = logger.method("info");
  console.error = logger.method("error");
  console.warn = logger.method("warn");
  console.debug = logger.method("debug");
  console.log = logger.method("info");
}
