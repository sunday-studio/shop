export interface Env {
  HOUSEHOLD: DurableObjectNamespace;
  DB: D1Database;
  IMAGES: R2Bucket;
  /** Apple app bundle id (audience of Sign in with Apple identity tokens). */
  APPLE_BUNDLE_ID: string;
  /** Base URL of the self-hosted PP-OCR service (`POST /ocr`). Empty = no server OCR. */
  OCR_URL: string;
  /** Optional shared secret sent to the OCR service as a bearer token. */
  OCR_TOKEN?: string;
}

/** Identity the gateway attaches to a request before it reaches a household. Never taken from the client. */
export interface Caller {
  householdId: string;
  accountId: string;
  deviceId: number;
  deviceName: string;
  deviceKind: string;
}
