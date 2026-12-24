# Plans: preview, confirm, apply

## Build the operations

`squid_preview_plan` takes `operations` (1 to 50) and an optional `spaceId`. Each operation has:

- `ref`: a unique name within the plan: a lower-case letter first, then lower-case letters, digits, `-` or `_`, at most 32 characters.
- `operationId`: from `squid_search_operations` (`kind` `change`, `how` `preview_plan`).
- `routeValues` and `body`: shaped as `squid_describe_operation` shows.

A later operation can use an earlier one's result: put `{"$ref": "<ref>", "path": "<JSON pointer>"}` in place of a route value or body value. `ref` names an earlier operation of the same plan; `path` points into that operation's answer data, as the `dataSchema` of `squid_describe_operation` shows it: `{"$ref": "project", "path": "/id"}` for the id of a project an earlier operation creates, `/deploymentProcessId` for its process. Operations apply in order. A field holding a reference is checked when the plan applies (`deferred`, code `UnresolvedReference`); a reference to a later or unknown operation is an `InvalidReference` blocker.

The curated `squid_plan_*` tools build a one-operation plan for you (its `ref` is `op`). They take the operation's own input, plus `spaceId`.

## Read the preview

The result's `data` is the plan; next to it are `nextStep` and, when the plan can be applied, `applyWith`.

- `token` and `expiresAt`: present only when nothing is blocked. The token binds the user, the space, the exact operations and the current state of every resource they name.
- `risk`: the highest risk of the operations. For an agent, touching a protected environment raises it to `High`.
- `requiresConfirmation`: whether a person must confirm before it applies.
- Per operation: `ref`, `operationId`, `summary`, `risk`, `outcome` (`Ready`, `Blocked` or `Deferred`), `blockers`, `deferred` (checks that wait for an earlier operation's result and run at apply), `permissions`, `targets`, `riskReasons`, `diff`, `details` (what the operation will do, one line each, for the user to read; a publish lists the project, steps, release and deployment) and `completeness` (`Generic`, or `Rich` when the operation's own checks ran too, with the findings in `rich`).
- `secretsNeeded`: secrets a person must enter before the plan can apply; then there is `previewAgainWith` instead of `applyWith` (see Secrets below).
- `applyWith`: the exact arguments for `squid_apply_plan`.

Present it as a short list: what each operation does, where, the risk and why. Include every `details` line, and the diff for updates and deletes; secret fields show only as set.

## Apply

Call `squid_apply_plan` with `applyWith` exactly as given, before `expiresAt`. You may add `idempotencyKey` (letters, digits, `_`, `.`, `:`, `-`; at most 128 characters). Change nothing else: a different request is refused and needs a new preview. Never send `confirmationMethod`; only the server records how a plan was confirmed.

### When confirmation is required

The server decides how, never you:

1. **The harness can show a form.** During the apply call the server has the harness ask the user, with the plan summary and one yes/no question. On yes, the plan applies. On no, decline or cancel, the result is `data.status` `NotApplied` with `reason` `declined` and the user's `answer` (`decline`, `cancel` or `unconfirmed`); nothing ran and the token is unused. Report it; do not apply again unless the user asks. A `confirmedPlanId` you send in this case is ignored, so never use it to skip the question.
2. **The harness cannot show a form.** The apply call fails with `errorKind` `ConfirmationRequired` (`code` 409). Its text holds the plan summary; its `data` holds `planId`, `risk`, `expiresAt` and the operations.
   - Show the summary to the user as given and ask a direct yes/no question.
   - Only on an explicit yes, call `squid_apply_plan` again with the same arguments (including your `idempotencyKey`, if you set one) plus `confirmedPlanId` = that `planId`.
   - On no, or anything short of a clear yes, do not apply.

If the apply fails with `RequestStateInvalid`, the confirmation could not be verified and nothing ran: call `squid_apply_plan` again with the same arguments so the user is asked again.

### Idempotency, retries and resuming

Every apply carries an idempotency key: yours, or, when you send none, one derived from the token.

- **Retry** (timeout, dropped connection, unclear outcome): call again with exactly the same arguments and key. It never applies twice: a finished apply answers its first result again; one still running answers "in progress", so wait the stated seconds and call again.
- **Resume** after `Interrupted`, `PartiallyApplied` or `Failed`: calling again with the same key only answers the same result. Fix the cause of the failure first, then call `squid_apply_plan` with the same arguments and a **new** `idempotencyKey`. Operations that already completed answer their first result instead of running again; the rest run. Or preview the remaining work as a new plan.
- `IdempotencyKeyReused`: that key was already used for a different apply; use a new key only if you mean a new apply. If the server says the plan was already applied, do not apply it again; read what it did.
- A replayed result leaves out secret fields and the token. That is expected.

## After apply

The result's `data` has `planId`, `status` and `operations` (each with `ref`, `operationId`, `status`, `data` and `errors`), plus a `nextStep`.

- `Applied`: report what changed, with ids from each operation's `data`.
- `PartiallyApplied`: say which operations applied, which failed and which did not run (`NotRun`). What ran stays applied.
- `Failed`: the first operation failed; nothing was applied. Explain its `errors`.
- `Interrupted`: the call was cut off; what ran stays applied. Resume as above.
- Deployments and publishes: follow the `taskId` with `squid_wait_task` (SKILL.md section 9). Agent upgrades: `squid_wait_upgrade`; Octopus imports: `squid_wait_import`.

## Secrets

A secret never passes through you. Put a marker where the value goes, and a person enters the value on Squid's own page.

- `{"$secret": "new", "label": "<what it is>", "purpose": "<why it is needed>"}`: asks a person for it. `label` and `purpose` are what they see; write them for a person ("Production database password", "the app connects to its database with it").
- `{"$secret": "generate"}`: Squid makes a strong value up; nobody is asked.
- `{"$secret": "<slotId>"}`: the value a person entered in that slot. Use it only as `previewAgainWith` gives it.

Only a secret field of the body takes a marker: `squid_describe_operation` marks them; a sensitive variable's `value` is one, a sensitive prompted variable in a deployment's `sensitiveFormValues` is one, a step property whose key `squid_describe_step_type` marks `secret` is one, and so is an account or feed field that `squid_describe_resource_type` marks secret (its other fields, such as a user name or client id, take plain values). A lone `#{Variable}` reference is allowed in any secret field. A marker anywhere else, or in a route value, is a `SecretNotAllowed` blocker. A value you wrote out in a secret field is a `SecretInPlainArgument` blocker; one that looks like a key or token in any argument is refused before anything is sent.

When the preview has `secretsNeeded` (`slotId`, `label`, `path`, `url`), nothing can apply yet:

1. **The harness can open a page for the user.** The server sends the user to each page during the preview call, once per secret. When they finish, the preview runs again by itself and answers the new plan.
2. **Otherwise.** The result has `previewAgainWith` and no `applyWith`. Tell the user to open each `url` (or, when the result's `warning` says links are only paths, to open that path in Squid in their browser), sign in, and enter the value there. Do not ask them for the value. When they say they did, call `squid_preview_plan` with `previewAgainWith` exactly as given. A secret still missing comes back in `secretsNeeded`.

A slot lives minutes, belongs to the user who asked for it and fills one field only. A plan's token never outlives a slot it uses. If a slot expired or was used (`SecretSlotUnavailable`), put a `new` marker back in its place and preview again. Each user has a limit of secrets waiting to be entered (`SecretSlotLimitReached`): ask them to enter the ones open, or wait for them to expire.

After the apply, the value is in Squid and the slot is gone. Reads show it as `********`; results, diffs and replays never show it.

### Secrets in answers

Every answer to an agent masks secrets, REST and MCP alike; only what you must act on comes as it is (a plan `token`, an enrollment ticket's install commands).

- A value made for the person (a new API key) comes masked, with `revealUrl`: the Squid page where the person who owns your key views it once, for a few minutes. Give them the link and tell them to open it and store the value themselves. Never ask them to paste it back to you.
- A `$ref` cannot carry such a value into a later operation (`SecretReference`). Where it is needed, put a `{"$secret": "new", …}` marker and let the person enter it.
- `RevealNeedsAPerson`: the key belongs to an account that cannot sign in to view the value. Ask the user to do it in Squid, or to use a key of their own.
