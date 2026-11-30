import type { OcrResult, ParseOptions, ParseResult } from "./types";
export * from "./types";

/** TODO(port): replaced by the parser port (Go: api/internal/receipt). */
export function parse(_res: OcrResult, _opt?: ParseOptions): ParseResult {
  throw new Error("receipt parser not ported yet");
}
