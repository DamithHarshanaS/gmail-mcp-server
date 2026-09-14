import type { OAuth2Client } from "google-auth-library";
import { logger, logToolCall } from "../logger.js";
import { normaliseError } from "./errorHandler.js";

interface ContentResponse {
  content: Array<{ type: "text"; text: string }>;
}

/**
 * Redact sensitive fields recursively from objects and arrays before logging.
 * @param value Unknown input to sanitize.
 * @returns Sanitized copy safe for logs.
 */
function sanitiseForLogs(value: unknown): unknown {
  const redactedKeyRegex = /(token|secret|password|key)/i;

  if (Array.isArray(value)) {
    return value.map((item) => sanitiseForLogs(item));
  }

  if (value !== null && typeof value === "object") {
    const inputRecord = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};

    for (const [k, v] of Object.entries(inputRecord)) {
      result[k] = redactedKeyRegex.test(k) ? "[REDACTED]" : sanitiseForLogs(v);
    }

    return result;
  }

  return value;
}

/**
 * Wrap an MCP tool handler with common logging, timing, and error handling behavior.
 * @param toolName Name of the registered tool.
 * @param handler Underlying tool implementation.
 * @param auth Authenticated OAuth2 client.
 * @returns MCP SDK-compatible tool handler.
 */
export function wrapTool<TInput, TOutput>(
  toolName: string,
  handler: (input: TInput, auth: OAuth2Client) => Promise<TOutput>,
  auth: OAuth2Client
): (input: TInput) => Promise<ContentResponse> {
  return async (input: TInput): Promise<ContentResponse> => {
    const startTime = Date.now();
    const safeInput = sanitiseForLogs(input);
    logger.debug(`[TOOL:START] ${toolName} input=${JSON.stringify(safeInput)}`);

    try {
      const result = await handler(input, auth);
      const latencyMs = Date.now() - startTime;

      logger.info(`[TOOL:OK] ${toolName} latency=${latencyMs}ms`);
      logToolCall({
        tool: toolName,
        input: safeInput,
        success: true,
        latency_ms: latencyMs,
        result_summary: String(result)
      });

      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
      };
    } catch (err) {
      const latencyMs = Date.now() - startTime;
      const normalised = normaliseError(err);

      logger.error(`[TOOL:ERROR] ${toolName} error=${normalised.message} latency=${latencyMs}ms`);
      logToolCall({
        tool: toolName,
        input: safeInput,
        success: false,
        latency_ms: latencyMs,
        error: normalised.message
      });

      throw new Error(
        `${normalised.message} (code=${normalised.code}, retryable=${String(normalised.retryable)})`
      );
    }
  };
}
