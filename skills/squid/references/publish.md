# Upload and publish

Publishing takes a build from the user's machine to a running deployment in one conversation: upload the artifact to Squid's built-in feed, let Squid detect what it is, preview what it will create, and deploy on the user's yes. Tell the user what is happening at every stage, one short line each, so they are never left waiting in silence:

| Stage | Say | Calls |
| --- | --- | --- |
| Build | "Building the package…" | the project's own build, then the archive |
| Upload | "Uploading…" | `squid_prepare_package_upload`, then the `curl` or the upload page |
| Process | "Processing… detecting steps…" | `squid_recommend_recipes` |
| Plan | what it will create | `squid_plan_publish` |
| Deploy | "Creating deployment…" | `squid_apply_plan` |
| Progress | the step and new log lines | `squid_wait_task`, until it finishes |
| Done | the outcome and what to open in Squid | none |

## 1. Build the artifact

- Build with the repository's own tooling. Package the output as one `.zip` or `.tar.gz`; include a `Dockerfile`, `index.html`, `package.json` or `squid.yaml` at its root when the app has one, since detection reads them.
- Get the exact size in bytes and the SHA-256 of that file from the shell (`wc -c`, `sha256sum` or `shasum -a 256`). Do not estimate either.
- Choose a `packageId`: the app's name, the same for every later version. Pass `version` (the build's own, or one you choose); without it Squid takes the next version by the package's version rule, and only the upload's answer tells you which.

## 2. Upload

1. `squid_prepare_package_upload` with `packageId`, `version` (optional), `sizeBytes` and `sha256`, plus `spaceId` when needed. It is a direct Low-risk call: it stores nothing and needs no confirmation.
2. It answers `uploadUrl`, `curl`, `pageUrl` and `expiresAt` (minutes away), and sometimes a `warning`. Follow its `nextStep`. With a shell, run `curl` exactly as given, with `<file>` replaced by the artifact's path, before `expiresAt`. Do not rewrite the command or send the URL anywhere else; it is single use and lets anyone holding it store that one file.
3. The `curl` answer is the stored package: read its `packageId` and `version`. A refused upload prints Squid's error with an `errorKind` (see errors.md): fix the cause, then ask for a new URL.
4. Calling `squid_prepare_package_upload` again with the same arguments answers the same URL while it lives. For a new URL after one was used, pass a new `idempotencyKey`.
5. If there is a `warning` that the URL may not reach Squid, tell the user, and that an administrator can set Squid's external URL.

Without a shell: tell the user where the artifact is and ask them to open `pageUrl` (when the `warning` says it is only a path, to open that path in Squid in their browser) and choose that exact file before `expiresAt`. When they say it uploaded, go on with the `packageId` and `version` you asked the ticket for. If the upload page refused the file, ask for a new ticket.

## 3. Detect

`squid_recommend_recipes` with `packageId` and `version`. It answers:

- `inspected`: false for a version stored before Squid inspected packages; upload it again.
- `facts`: what Squid found (a Dockerfile and its port, an `index.html`, a Node app, `squid.yaml`). Tell the user in one line.
- `selection.candidates`: the recipes that fit, best first, each with `kind`, `score`, `reasons`, the `inputs` publishing with it asks for, and a `problem` when it cannot render a plan. `selection.unknownRecipe` and `selection.validKinds` say when `squid.yaml` names a recipe that does not exist.

Use the first candidate unless the user wants another. If none fits, say so and offer to build the steps yourself ([steps.md](steps.md)).

## 4. Plan

1. Resolve the environment with `squid_list_environments` and the target roles with `squid_list_targets` (the roles of the targets in that environment). Ask the user when more than one fits.
2. Fill the recipe's `inputs` from the repository (a port from the Dockerfile, for example), or ask the user.
3. `squid_plan_publish` with `packageId`, `version`, `environmentId`, `targetRoles`, `inputs`, and optionally `recipeKind` (a recipe other than the best), `projectName`, `projectGroupId`, `lifecycleId`.
4. Blockers: fix and preview again (errors.md lists each `code`).
5. Show the user the operation's `details` line by line (the project, its steps, the release, the deployment), the environment and the risk. It is High risk: ask a direct yes/no question.

## 5. Deploy and follow

1. On an explicit yes, call `squid_apply_plan` with `applyWith`, as SKILL.md sections 3 and 4 say.
2. The operation's `data` has `projectId`, `projectCreated`, `releaseId`, `deploymentId` and `taskId`.
3. Follow `taskId` with `squid_wait_task` (SKILL.md section 8), one short progress line per call, until `isCompleted`.
4. Summarise: the outcome, what was created, the version deployed, and on failure the cause from the log.

A later version of the same app: build, upload and publish again. The project and its process are reused; a release is created for the new version.
