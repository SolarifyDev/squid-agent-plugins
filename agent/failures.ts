// Names a failure the way Squid's finish call wants it: an errorKind and a short message without secrets or conversation text.

import { AcpError, AcpExitError } from "./acp.ts";
import { StartTimeoutError } from "./session.ts";

export type ErrorKind = "HarnessNotSignedIn" | "HarnessCrashed" | "HarnessUnavailable" | "HarnessLimitReached" | "HarnessFailed";
export type Failure = { kind: ErrorKind; message: string };
export type Outcome = { outcome: "completed" | "cancelled" | "failed"; error: Failure | null };

const notSignedIn = /authenticat|authoriz|sign.?in|log.?in\b|logged in|credential|oauth|unauthori[sz]ed|\b401\b|token (?:expired|invalid)/i;
const limitReached = /quota|rate.?limit|resource_exhausted|limit reached|usage limit|too many requests|\b429\b|exhausted|capacity/i;
const secretShaped = /sq[rt]_[A-Za-z0-9_-]{8,}/g;

function shortMessage(text: string): string {
  return text.replace(secretShaped, "[redacted]").replace(/\s+/g, " ").trim().slice(0, 240);
}

// An error that says something of its own is classified by that; stderr only helps a bare "the harness exited".
function kindOf(error: unknown, stderr: string): ErrorKind {
  const said = `${(error as Error).message ?? ""} ${error instanceof AcpExitError ? stderr : ""}`;
  const code = error instanceof AcpError ? error.code : 0;

  if (error instanceof StartTimeoutError || (error instanceof AcpExitError && /could not start/.test(error.message))) return "HarnessUnavailable";
  if (code === -32000 || code === 401 || notSignedIn.test(said)) return "HarnessNotSignedIn";
  if (code === 429 || limitReached.test(said)) return "HarnessLimitReached";
  if (error instanceof AcpExitError) return "HarnessCrashed";

  return "HarnessFailed";
}

export function classifyFailure(error: unknown, stderr = ""): Failure {
  const kind = kindOf(error, stderr);
  const message = shortMessage((error as Error).message ?? "The harness failed");

  return { kind, message: message || "The harness failed" };
}

const failures: Record<string, string> = {
  max_tokens: "The model stopped because it reached its output limit",
  refusal: "The model declined to answer",
  max_turn_requests: "The harness stopped after too many steps in one answer"
};

export function stopReasonOutcome(stopReason: string): Outcome {
  if (stopReason === "end_turn") return { outcome: "completed", error: null };
  if (stopReason === "cancelled") return { outcome: "cancelled", error: null };

  return { outcome: "failed", error: { kind: "HarnessFailed", message: failures[stopReason] ?? `The harness stopped unexpectedly (${shortMessage(stopReason)})` } };
}
