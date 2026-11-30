import type { Context } from "hono";

/** An error that becomes an RFC 7807 problem response, matching the Go `apitypes.Problem` shape. */
export class ApiError extends Error {
  constructor(
    public status: number,
    public title: string,
    public detail?: string,
    public code?: string,
    public extra?: Record<string, unknown>,
  ) {
    super(title);
  }
}

export const bad = (detail: string) => new ApiError(400, "bad request", detail);
export const notFound = (detail?: string) => new ApiError(404, "not found", detail);
export const conflict = (title: string, detail?: string, code?: string, extra?: Record<string, unknown>) =>
  new ApiError(409, title, detail, code, extra);

export function problem(e: ApiError): Response {
  const body: Record<string, unknown> = { status: e.status, title: e.title, ...e.extra };
  if (e.detail) body.detail = e.detail;
  if (e.code) body.code = e.code;
  return new Response(JSON.stringify(body), {
    status: e.status,
    headers: { "content-type": "application/problem+json" },
  });
}

export function json(c: Context, data: unknown, status = 200): Response {
  return c.json(data as object, status as 200);
}

/** Positive integer path parameter, 400 when malformed (the Go `pathID`). */
export function pathId(c: Context, name = "id"): number {
  const n = Number(c.req.param(name));
  if (!Number.isInteger(n) || n <= 0) throw bad(`${name} must be a positive integer`);
  return n;
}

/** Decode a JSON request body; 400 on malformed JSON. */
export async function body<T = Record<string, unknown>>(c: Context): Promise<T> {
  try {
    const v = await c.req.json();
    if (v === null || typeof v !== "object") throw new Error("not an object");
    return v as T;
  } catch {
    throw bad("body must be a JSON object");
  }
}
