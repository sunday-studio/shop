import { ApiError } from "../http";

/** Problem titles by contract code (Go `hostedapi/problem.go`). */
const TITLES: Record<string, string> = {
  token_invalid: "Invalid token", apple_token_invalid: "Apple sign-in failed", apple_nonce_invalid: "Sign-in expired",
  account_locked: "Account locked", plan_required: "Plan required", read_only: "Read-only",
  feature_unavailable: "Feature unavailable", not_household_owner: "Not the household owner", not_found: "Not found",
  no_household: "No household", invite_invalid: "Invite not valid", household_full: "Household is full",
  already_in_household: "Already in a household", owner_cannot_leave: "The owner cannot leave",
  cannot_remove_owner: "The owner cannot be removed", file_too_large: "File too large", invalid_request: "Invalid request",
  limit_reached: "Limit reached", rate_limited: "Too many requests", apple_unavailable: "Apple unavailable",
  internal_error: "Internal error",
};

/** A problem+json error with a contract `code`, as the Go hosted API writes them. */
export function gerr(status: number, code: string, detail: string, extra?: Record<string, unknown>): ApiError {
  return new ApiError(status, TITLES[code] ?? "error", detail, code, extra);
}

export const invalid = (detail: string) => gerr(400, "invalid_request", detail);
export const tokenInvalid = () => gerr(401, "token_invalid", "The token is missing, unknown or revoked.");
export const notFoundCode = () => gerr(404, "not_found", "not found");
export const noHousehold = () => gerr(404, "no_household", "no household");
export const inviteInvalid = () => gerr(404, "invite_invalid", "invite is not valid");
export const notOwner = () => gerr(403, "not_household_owner", "only the household owner can do this");
export const accountLocked = () => gerr(403, "account_locked", "account is locked");
export const appleTokenInvalid = (why: string) => gerr(401, "apple_token_invalid", "identity token is invalid: " + why);
export const appleNonceInvalid = () => gerr(401, "apple_nonce_invalid", "nonce is unknown, used or expired");
