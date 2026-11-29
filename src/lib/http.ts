import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

/** Standard OpenAI-shaped error envelope used by every endpoint. */
export interface ApiErrorBody {
  error: {
    message: string;
    type: string;
    code: string | null;
    param?: string | null;
  };
}

export class ApiError extends Error {
  readonly status: ContentfulStatusCode;
  readonly type: string;
  readonly code: string | null;

  constructor(status: ContentfulStatusCode, message: string, type = "invalid_request_error", code: string | null = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.type = type;
    this.code = code;
  }
}

export function errorBody(message: string, type = "invalid_request_error", code: string | null = null): ApiErrorBody {
  return { error: { message, type, code } };
}

export function jsonError(c: Context, status: ContentfulStatusCode, message: string, type?: string, code?: string | null) {
  return c.json(errorBody(message, type, code ?? null), status);
}

export async function readJson<T>(c: Context): Promise<T> {
  try {
    return (await c.req.json()) as T;
  } catch {
    throw new ApiError(400, "Request body must be valid JSON", "invalid_request_error", "invalid_json");
  }
}

export function requireString(value: unknown, field: string, options: { max?: number; min?: number } = {}): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ApiError(400, `Field \`${field}\` is required`, "invalid_request_error", "missing_field");
  }
  const trimmed = value.trim();
  const min = options.min ?? 1;
  const max = options.max ?? 512;
  if (trimmed.length < min || trimmed.length > max) {
    throw new ApiError(400, `Field \`${field}\` must be between ${min} and ${max} characters`);
  }
  return trimmed;
}

export function isEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value) && value.length <= 254;
}
