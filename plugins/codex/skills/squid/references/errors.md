# Errors

A failed tool call is an error result. Its structured content is Squid's error envelope plus a next step:

- `code`: the HTTP status, as a number (403, 409 …).
- `errorKind`: a stable name for what went wrong. Branch on this, not on `msg`.
- `msg`: a human-readable message.
- `fieldErrors`: per-field validation messages (`field`, `message`).
- `missingPermission` and `suggestedRoles`: for permission errors.
- `data`: extra detail; for `ConfirmationRequired`, the plan to confirm.
- `nextStep`: what to do now. It comes from the server you are talking to; when it and this table disagree, follow `nextStep`.

| errorKind (code) | What to do |
| --- | --- |
| `ConfirmationRequired` (409) | Show the summary, ask the user, and only on an explicit yes call again with `confirmedPlanId`. See plan-apply. |
| `RequestStateInvalid` (400) | The confirmation could not be verified; nothing ran. Call `squid_apply_plan` again with the same arguments so the user is asked again. |
| `PlanDrifted`, `PlanExpired` (409), `PlanRequestMismatch` (422), `PlanTokenInvalid` (400) | Preview again with the same operations, show the new plan, and apply its `applyWith`. If the user had confirmed the old plan, ask again. |
| `IdempotentRequestInFlight`, `PlanApplyInProgress` (409) | Wait the number of seconds `nextStep` gives, then call again with the same arguments. |
| `IdempotencyKeyReused` (422) | That key was used for a different apply. Send a new `idempotencyKey` only if you mean a new apply; if `nextStep` says the plan was already applied, do not apply it again. |
| `IdempotencyKeyInvalid` (400) | Fix the key: letters, digits, `_`, `.`, `:`, `-`, at most 128 characters. |
| `HumanOnlyOperation`, `NotAvailableToAiAgents`, `InteractiveSessionRequired` (403) | A person must do this in Squid. Tell the user; do not retry or look for another route. |
| `AiAgentAccessDisabled`, `AiAgentWritesDisabled` (403) | Agents are disabled, or may only read, in this space. Tell the user; do not retry. |
| `AiAgentSpaceUnresolved` (403) | Pass `spaceId`, chosen from `squid_get_context`. |
| `PlanRequired`, `IdempotencyKeyRequired` (428), `OperationChangesState` (400) | It is a change: preview it with `squid_preview_plan` or a `squid_plan_*` tool, then apply the plan. |
| `UnknownOperation` (400) | Find the `operationId` with `squid_search_operations`. |
| `OperationNotPlannable` (400) | Agents cannot send this operation; look for another with `squid_search_operations`, or tell the user. |
| `MissingRouteValue`, `InvalidBody` (400) | Fix the arguments as `squid_describe_operation` shows them. |
| Permission (403 with `missingPermission`) | Tell the user the key's user lacks that permission and which roles grant it. Do not retry. |
| Validation (400 or 422 with `fieldErrors`) | Fix the named fields, using `squid_describe_operation` for the schema, and call again. |
| Not found (404, `errorKind` `NotFound` or none) | Check the id with a list or search tool. Do not guess another id. |
| Conflict (409, other kinds) | The state changed; read it again before you retry. |
| Server error (500) | Report it to the user. Do not retry in a loop. |

`squid_call_read` refuses an operation that changes state (`OperationChangesState`) and points you to the plan tools. That is a routing hint, not a failure to report.

Not every problem is an error result: a preview with `blockers` succeeds but has no `token`, and a plan the user did not confirm answers `NotApplied`. Neither is a failure; report them as they are.

## Retry discipline

- Retry only where the table says so, with the same arguments.
- Never retry a 403. A different tool or operation that reaches the same change is still the same refusal.
- Stop after two failed attempts at the same step and tell the user what happened.
