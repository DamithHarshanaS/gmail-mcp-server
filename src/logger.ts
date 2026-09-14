import path from "node:path";
import winston from "winston";
import DailyRotateFile from "winston-daily-rotate-file";
import type { AppConfig, ToolLogEntry } from "./types.js";

const { combine, timestamp, printf, colorize, json } = winston.format;

let requestLogger: winston.Logger | null = null;

/**
 * Build the console formatter string.
 * @param useColor Whether to colorize the log level.
 * @returns A Winston formatter for console logs.
 */
function getConsoleFormat(useColor: boolean): winston.Logform.Format {
  const base = [
    timestamp({ format: "YYYY-MM-DD HH:mm:ss" }),
    printf(({ timestamp: ts, level, message, context }) => {
      const contextValue = typeof context === "string" && context.length > 0 ? context : "APP";
      return `[${ts}] [${level}] [${contextValue}] ${message}`;
    })
  ];

  if (useColor) {
    return combine(colorize({ all: true }), ...base);
  }

  return combine(...base);
}

/**
 * Main logger instance for general app logs.
 * @returns A configured Winston logger.
 */
function createBaseLogger(): winston.Logger {
  return winston.createLogger({
    level: "info",
    transports: [new winston.transports.Console({ format: getConsoleFormat(process.env.NODE_ENV !== "production") })]
  });
}

export const logger = createBaseLogger();

/**
 * Initialize logger transports based on app configuration.
 * @param config Validated app configuration.
 * @returns The configured main logger.
 */
export function initializeLogger(config: AppConfig): winston.Logger {
  logger.level = config.logging.level;

  if (config.logging.enable_request_log) {
    const filePath = path.join(config.logging.request_log_dir, "requests-%DATE%.log");
    requestLogger = winston.createLogger({
      level: "info",
      format: combine(timestamp(), json()),
      transports: [
        new DailyRotateFile({
          filename: filePath,
          datePattern: "YYYY-MM-DD",
          maxFiles: "14d",
          maxSize: "20m"
        })
      ]
    });
  } else {
    requestLogger = null;
  }

  return logger;
}

/**
 * Write a structured tool invocation record to request logs when enabled.
 * @param entry Structured tool call entry.
 * @returns Void.
 */
export function logToolCall(entry: ToolLogEntry): void {
  if (requestLogger === null) {
    return;
  }

  requestLogger.info({
    timestamp: entry.timestamp ?? new Date().toISOString(),
    tool: entry.tool,
    input: entry.input,
    success: entry.success,
    latency_ms: entry.latency_ms,
    result_summary: entry.result_summary ?? null,
    error: entry.error ?? null
  });
}
