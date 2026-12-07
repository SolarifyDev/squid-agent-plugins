# Errors

A failed tool call is an error result. Its structured content is Squid's error envelope plus a next step:

- `code`: the HTTP status, as a number (403, 409 …).
- `errorKind`: a stable name for what went wrong. Branch on this, not on `msg`.
- `msg`: a human-readable message.
- `fieldErrors`: per-field validation messages (`field`, `message`).
- `missingPermission` and `suggestedRoles`: for permission errors.
- `data`: extra detail; for `ConfirmationRequired`, the plan to confirm.
- `nextStep`: what to do now. Every failure has one. Read it first and follow it; it comes from the server you are talking to, so when it and this table disagree, follow `nextStep`.
- `path`: on each field error, the camelCase JSON pointer of the field in what you sent (`/step/actions/0/name`). Use it to find the field; `field` is the server's own name for it.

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
| `SecretInPlainArgument` (400) | A secret was written out in an argument; nothing was sent. Do not send it again: put a `{"$secret": "new", …}` marker in the secret field instead. If it was a real secret, tell the user to rotate it. |
| `SecretSlotClosed`, `SecretSlotLimitReached` (409) | The slot was already filled or used, or the user has too many secrets waiting. Ask for a new slot once they entered or let the open ones expire. |
| `AmbiguousProperty` | A property is named twice in spellings that differ only by case. Name each property once, then call again. |
| `UploadTicketExpired` (410), `UploadTicketUsed` (409), `UploadTicketInvalid` (403) | From the upload `curl` or page. Call `squid_prepare_package_upload` again (with a new `idempotencyKey` when the URL was used) and run the new `curl` at once, or send the user to the new `pageUrl`. |
| `UploadSizeMismatch`, `UploadDigestMismatch` (400) | The file sent is not the one the ticket names. Measure the exact file again, ask for a new URL with its size and SHA-256, and upload that file. |
| `UploadSignInRequired` | A page-mode ticket names no file, so only the person who asked for it, signed in to Squid, uploads with it. Send the user to `pageUrl`. |
| `UploadDeclarationMissing` | A page-mode ticket names no file: upload on `pageUrl`, or, from a shell, ask for a new URL with `sizeBytes` and `sha256`. |
| `EnrollmentTicketExpired`, `EnrollmentTicketUsed`, `EnrollmentTicketInvalid` | From an install command. Plan a new ticket with `squid_plan_enroll_target`, apply it on the user's yes, and run its new command. |
| `EnrollmentTicketRevoked` | A person revoked it. Tell the user; plan a new ticket only if they ask. |
| `EnrollmentOutsideTicket` | The registration asked for more than the ticket covers. Run the command exactly as given, or plan a new ticket with what the target needs. |
| `EnrollmentServerUrlMissing` | Ask the user for the address targets reach Squid at; pass `serverUrl` (and `serverCommsUrl` for a polling target) and preview again. |
| `SecretRevealClosed` (409) | A value shown to the person once (a new API key) was already viewed or expired; it is never shown again. If they still need it, plan the change that made it again. |
| Permission (403 with `missingPermission`) | Tell the user the key's user lacks that permission and which roles grant it. Do not retry. |
| Validation (400 or 422 with `fieldErrors`) | Fix the named fields, using `squid_describe_operation` for the schema, and call again. |
| Not found (404, `errorKind` `NotFound` or none) | Check the id with a list or search tool. Do not guess another id. |
| Conflict (409, other kinds) | The state changed; read it again before you retry. |
| Server error (500) | Report it to the user. Do not retry in a loop. |

## Preview blockers

A preview that succeeds can still block an operation. Each blocker has a `code`, a `message` and often a `field` and its `path`; the preview's `nextStep` says what to do about each code. An apply refused for the same reason fails with the code as its `errorKind`.

| Blocker `code` | What to do |
| --- | --- |
| `ValidationFailed` | Fix the named `field`; for a step, use the property the message suggests (see steps.md). |
| `SecretNeeded` | A person must enter a secret on Squid's page. Follow `secretsNeeded` and preview again with `previewAgainWith`. |
| `SecretNotAllowed` | A `{"$secret": …}` is outside a secret field, in a route value, or malformed. Put the value itself there, or move the marker to a secret field. |
| `SecretInPlainArgument` | A secret field holds a value you wrote. Replace it with `{"$secret": "new", …}`. |
| `SecretSlotUnavailable` | The slot is unknown, expired, used, or not yours for this field. Put `{"$secret": "new", …}` back in its place and preview again. |
| `SecretSlotLimitReached` | The user has too many secrets waiting. Ask them to enter the open ones, or wait for them to expire. |
| `AmbiguousProperty` | Name each property once, in one spelling. |
| `PackageNotFound` | The package version is not stored. Check `packageId` and `version` against the upload answer, or upload it again. |
| `BuiltInFeedNotFound` | The space has no built-in feed. Tell the user; an administrator must add one. |
| `RecipeUnknown` | Use a recipe `kind` the message or `squid_recommend_recipes` lists. |
| `NoRecipeFits` | Pass `recipeKind` from the listed kinds, upload again if the version was never inspected, or build the steps yourself (steps.md). |
| `InputInvalid` | Fix the named input as the recipe's `inputs` describe it, or ask the user. |
| `RecipeTargetMismatch` | The recipe runs on none of the targets the publish deploys to. Preview again with the `recipeKind` the message names, or ask the user which targets to use; do not change targets unasked. |
| `TargetRolesConflict` | The app's process already targets other roles, shared by every environment. Use one of those roles, or ask the user; do not change the process unasked. |
| `EnvironmentNotFound` | Check the id with `squid_list_environments`. |
| `EnvironmentNotAllowedByLifecycle` | The lifecycle does not let a release reach that environment yet. Ask the user for another environment or a `lifecycleId` that lists it. |
| `DeploymentBlocked` | Squid would refuse the deployment; explain the message to the user. |
| `PromptedVariableMissing` | Ask the user for each named prompted variable by its label and preview again with it in `formValues`; a sensitive one goes in `sensitiveFormValues` as `{"$secret": "new", …}` (releases.md). |
| `ReleaseVersionRequired`, `ReleaseVersionExists`, `PackageVersionNotFound`, `FeedUnreachable`, `ChannelRuleViolation` | See releases.md. |
| `RevealNeedsAPerson` | The change makes a value only a person may see (a new API key), and the key's account cannot sign in to view it. Ask the user to do it in Squid, or to use a key of their own. |
| `SecretReference` | A `$ref` may not copy a secret from an earlier result. Leave the value out, or put `{"$secret": "new", …}` there. |
| `PermissionDenied`, `HumanOnlyOperation`, `AiAgentWritesDisabled` and other agent-gate codes | As the error of the same name above. |
| `UnknownOperation`, `OperationNotPlannable`, `InvalidBody`, `MissingRouteValue` | As the error of the same name above. |
| `InvalidReference` | A `$ref` must name an earlier operation's `ref` and a `path` into its answer (`dataSchema`). Fix it and preview again. |
| `UnresolvedReference` | Nothing to fix: the field waits for an earlier operation's result and is checked at apply. |
| `NotFound`, `Conflict` | Check the id; read the state again before you retry. |
| `PreviewFailed`, `Rejected` | The operation's checks could not run or refused it. Report the message; do not retry blindly. |

`squid_call_read` refuses an operation that changes state (`OperationChangesState`) and points you to the plan tools. That is a routing hint, not a failure to report.

Not every problem is an error result: a preview with `blockers` succeeds but has no `token`, and a plan the user did not confirm answers `NotApplied`. Neither is a failure; report them as they are.

## Retry discipline

- Retry only where the table says so, with the same arguments.
- Never retry a 403. A different tool or operation that reaches the same change is still the same refusal.
- Stop after two failed attempts at the same step and tell the user what happened.
