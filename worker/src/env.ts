import type { Household } from "./household";
import type { TelemetryEnv } from "./telemetry";

export interface Env extends TelemetryEnv {
  HOUSEHOLD: DurableObjectNamespace<Household>;
  DB: D1Database;
  IMAGES: R2Bucket;
  /** Apple app bundle id (audience of Sign in with Apple identity tokens). */
  APPLE_BUNDLE_ID: string;
  /** Base URL of the self-hosted PP-OCR service (`POST /ocr`). Empty = no server OCR. */
  OCR_URL: string;
  /** Optional shared secret sent to the OCR service as a bearer token. */
  OCR_TOKEN?: string;
  /** Test override for Apple's signing keys. */
  APPLE_JWKS_URL?: string;
  /** Base of invite links, e.g. https://shop.example.com/join. */
  INVITE_BASE_URL?: string;
  /** logo.dev publishable token; without it shop logos are not fetched (logo requests 404). */
  LOGO_DEV_TOKEN?: string;
  LOGO_DEV_URL?: string;
  /** IANA zone for "today" and month boundaries in stats. Default Europe/Amsterdam. */
  TIMEZONE?: string;
}

/** Identity the gateway attaches to a request before it reaches a household. Never taken from the client. */
export interface Caller {
  householdId: string;
  accountId: string;
  deviceId: number;
  deviceName: string;
  deviceKind: string;
}
