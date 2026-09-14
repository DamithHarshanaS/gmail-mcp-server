import { GaxiosError } from "gaxios";
import { ZodError } from "zod";

export interface NormalisedError {
  message: string;
  code: string;
  retryable: boolean;
}

/**
 * Determine whether an HTTP status is retryable.
 * @param status HTTP status code.
 * @returns True when requests may be retried safely.
 */
function isRetryableStatus(status?: number): boolean {
  return status === 429 || status === 500 || status === 503;
}

/**
 * Determine whether an HTTP status should be treated as non-retryable.
 * @param status HTTP status code.
 * @returns True when retries should not be attempted.
 */
function isNonRetryableStatus(status?: number): boolean {
  return status === 400 || status === 401 || status === 403 || status === 404;
}

/**
 * Normalize unknown errors into a stable error shape.
 * @param err Unknown thrown value.
 * @returns Normalized error details.
 */
export function normaliseError(err: unknown): NormalisedError {
  if (
    err !== null &&
    typeof err === "object" &&
    "message" in err &&
    "code" in err &&
    "retryable" in err
  ) {
    const maybeNormalised = err as {
      message?: unknown;
      code?: unknown;
      retryable?: unknown;
    };

    if (
      typeof maybeNormalised.message === "string" &&
      typeof maybeNormalised.code === "string" &&
      typeof maybeNormalised.retryable === "boolean"
    ) {
      return {
        message: maybeNormalised.message,
        code: maybeNormalised.code,
        retryable: maybeNormalised.retryable
      };
    }
  }

  if (err instanceof GaxiosError) {
    const status = err.response?.status;
    const googleCode =
      typeof err.response?.data === "object" && err.response?.data !== null
        ? String((err.response.data as { error?: { code?: string | number } }).error?.code ?? "GOOGLE_API_ERROR")
        : "GOOGLE_API_ERROR";

    return {
      message: `Google API error${status ? ` (${status})` : ""}: ${err.message}`,
      code: googleCode,
      retryable: isRetryableStatus(status) ? true : !isNonRetryableStatus(status)
    };
  }

  if (err instanceof ZodError) {
    const message = err.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
    return {
      message: `Validation error: ${message}`,
      code: "VALIDATION_ERROR",
      retryable: false
    };
  }

  if (err instanceof Error) {
    return {
      message: err.message,
      code: "ERROR",
      retryable: false
    };
  }

  return {
    message: `Unknown error: ${String(err)}`,
    code: "UNKNOWN_ERROR",
    retryable: false
  };
}
