// What a harness failure is called when it is reported to Squid: the right errorKind, and a short message with no secrets.
import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyFailure, stopReasonOutcome } from "./failures.ts";
import { AcpError, AcpExitError } from "./acp.ts";
import { StartTimeoutError } from "./session.ts";

const kind = (error: unknown, stderr = "") => classifyFailure(error, stderr).kind;

test("a harness that could not be started is unavailable", () => {
  assert.equal(kind(new AcpExitError("could not start /x/agy: spawn ENOENT")), "HarnessUnavailable");
});

test("a harness that died is a crash", () => {
  assert.equal(kind(new AcpExitError("the harness exited (1)")), "HarnessCrashed");
  assert.equal(kind(new AcpExitError("the harness exited (SIGSEGV)")), "HarnessCrashed");
});

test("authentication errors mean not signed in", () => {
  assert.equal(kind(new AcpError(-32000, "Authentication required")), "HarnessNotSignedIn");
  assert.equal(kind(new AcpError(-32603, "please sign in again")), "HarnessNotSignedIn");
  assert.equal(kind(new AcpError(-32603, "OAuth token expired, login required")), "HarnessNotSignedIn");
  assert.equal(kind(new AcpError(401, "Unauthorized")), "HarnessNotSignedIn");
});

test("quota and rate limits mean the limit was reached", () => {
  assert.equal(kind(new AcpError(-32603, "RESOURCE_EXHAUSTED: quota exceeded")), "HarnessLimitReached");
  assert.equal(kind(new AcpError(-32603, "You have reached your usage limit")), "HarnessLimitReached");
  assert.equal(kind(new AcpError(429, "Too many requests")), "HarnessLimitReached");
});

test("anything else is a plain failure", () => {
  assert.equal(kind(new AcpError(-32603, "something odd")), "HarnessFailed");
  assert.equal(kind(new Error("boom")), "HarnessFailed");
});

test("the harness's stderr helps choose the kind when its error says nothing", () => {
  assert.equal(kind(new AcpExitError("the harness exited (1)"), "Error: not logged in. Run `agy login`"), "HarnessNotSignedIn");
});

// agy logs "You are not logged into Antigravity" during a perfectly good start.
test("the harness's stderr is only a hint for a bare exit, never an override of an error with its own message", () => {
  assert.equal(kind(new AcpError(-32603, "tool exploded"), "You are not logged into Antigravity"), "HarnessFailed");
  assert.equal(kind(new AcpError(-32603, "RESOURCE_EXHAUSTED"), "not logged in"), "HarnessLimitReached");
  assert.equal(kind(new AcpExitError("the harness exited (1)"), "Error: not logged in"), "HarnessNotSignedIn");
});

test("a harness that did not start in time is unavailable", () => {
  assert.equal(kind(new StartTimeoutError()), "HarnessUnavailable");
  assert.match(classifyFailure(new StartTimeoutError()).message, /60 seconds/);
});

test("a message is short, one line, and never carries a long or secret-looking token", () => {
  const { message } = classifyFailure(new AcpError(-32603, `bad\nthing sqt_abcdef0123456789abcdef0123456789 and sqr_abcdef0123456789abcdef0123456789 ${"x".repeat(1000)}`));

  assert.ok(message.length <= 240);
  assert.equal(message.includes("\n"), false);
  assert.doesNotMatch(message, /sq[rt]_[a-f0-9]{16}/);
});

test("end_turn completes, cancelled cancels, and the rest are named failures", () => {
  assert.deepEqual(stopReasonOutcome("end_turn"), { outcome: "completed", error: null });
  assert.deepEqual(stopReasonOutcome("cancelled"), { outcome: "cancelled", error: null });
  assert.equal(stopReasonOutcome("max_tokens").outcome, "failed");
  assert.equal(stopReasonOutcome("max_tokens").error?.kind, "HarnessFailed");
  assert.equal(stopReasonOutcome("refusal").outcome, "failed");
  assert.equal(stopReasonOutcome("max_turn_requests").outcome, "failed");
  assert.equal(stopReasonOutcome("something_new").outcome, "failed");
});
