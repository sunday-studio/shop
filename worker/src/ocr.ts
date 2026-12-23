// Client of the OCR sidecar (Go: api/internal/ocr/client.go): POST ${OCR_URL}/ocr, multipart "image" -> OcrResult.
import type { Env } from "./env";
import { KIND, span, traceparent } from "./telemetry";
import type { OcrResult } from "./receipt/types";

export const OCR_TIMEOUT_MS = 25_000;

export const ocrConfigured = (env: Env) => !!env.OCR_URL?.trim();

export async function recognize(env: Env, filename: string, image: Uint8Array, contentType = "application/octet-stream"): Promise<OcrResult> {
  const form = new FormData();
  form.append("image", new Blob([image], { type: contentType }), filename);
  const headers: Record<string, string> = {};
  if (env.OCR_TOKEN) headers.authorization = "Bearer " + env.OCR_TOKEN;
  return span("ocr", { "shop.peer": "ocr" }, async (s) => {
    const trace = traceparent(); // our own service, so the trace continues there
    if (trace) headers.traceparent = trace;
    const resp = await fetch(env.OCR_URL.trim().replace(/\/+$/, "") + "/ocr", {
      method: "POST", body: form, headers, signal: AbortSignal.timeout(OCR_TIMEOUT_MS),
    });
    s.attrs["http.response.status_code"] = resp.status;
    if (!resp.ok) {
      const msg = (await resp.text().catch(() => "")).slice(0, 512).trim();
      throw new Error(`ocr: ${resp.status} ${resp.statusText}: ${msg}`);
    }
    return (await resp.json()) as OcrResult;
  }, KIND.client);
}
