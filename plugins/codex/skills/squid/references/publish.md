# Upload and publish

Publishing takes a build from the user's machine to a running deployment in one conversation: upload the artifact to Squid's built-in feed, let Squid detect what it is, preview what it will create, and deploy on the user's yes. Tell the user what is happening at every stage, one short line each, so they are never left waiting in silence:

| Stage | Say | Calls |
| --- | --- | --- |
| Build | "Building the package…" | the project's own build, then the archive |
| Upload | "Uploading…" | `squid_prepare_package_upload`, then the `curl`, or the upload page and `squid_wait_upload` |
| Process | "Processing… detecting steps…" | `squid_recommend_recipes` |
| Plan | what it will create | `squid_plan_publish` |
| Deploy | "Creating deployment…" | `squid_apply_plan` |
| Progress | the step and new log lines | `squid_wait_task`, until it finishes |
| Done | the outcome and what to open in Squid | none |

## 1. Build the artifact

- Build with the repository's own tooling. Package the output as one `.zip` or `.tar.gz`; include a `Dockerfile`, `index.html`, `package.json` or `squid.yaml` at its root when the app has one, since detection reads them. On macOS, prefer `.zip` (or strip macOS extended attributes when running `tar`) so AppleDouble (`._*`) metadata files are not included in the archive.
- With a shell, get the exact size in bytes and the SHA-256 of that file (`wc -c`, `sha256sum` or `shasum -a 256`). Do not estimate either.
- Choose a `packageId`: the app's name, the same for every later version. Pass `version` (the build's own, or one you choose); without it Squid takes the next version by the package's version rule, and only the upload's answer tells you which.

## 2. Upload

### With a shell

1. `squid_prepare_package_upload` with `packageId`, `version` (optional), `sizeBytes` and `sha256`, plus `spaceId` when needed. It is a direct Low-risk call: it stores nothing and needs no confirmation.
2. It answers `uploadUrl`, `curl`, `pageUrl` and `expiresAt` (minutes away), and sometimes a `warning`. Follow its `nextStep`. With a shell, run `curl` exactly as given, with `<file>` replaced by the artifact's path, before `expiresAt`. Do not rewrite the command or send the URL anywhere else; it is single use and lets anyone holding it store that one file.
3. The `curl` answer is the stored package: read its `packageId` and `version`. A refused upload prints Squid's error with an `errorKind` (see errors.md): fix the cause, then ask for a new URL.
4. Calling `squid_prepare_package_upload` again with the same arguments answers the same URL while it lives. For a new URL after one was used, pass a new `idempotencyKey`.
5. If there is a `warning` that the URL may not reach Squid, tell the user, and that an administrator can set Squid's external URL.

### Without a shell (contract 3)

1. `squid_prepare_package_upload` with `packageId`, `version` (optional) and `mode` `page`; leave out `sizeBytes` and `sha256`. It answers `ticketId`, `pageUrl` and `expiresAt`, and no `curl`.
2. Tell the user where the artifact is and ask them to open `pageUrl` (when the `warning` says it is only a path, to open that path in Squid in their browser), sign in to Squid as themselves, and choose that exact file before `expiresAt`. The page measures the file. Only the person who owns the API key can upload with this ticket (`UploadSignInRequired` otherwise).
3. Call `squid_wait_upload` with `ticketId` and tell the user what happened after each call. `state` `Pending`: call again. `Failed`: tell the user the `error`; they can choose the file again on the same page while it lives. Expired: prepare a new ticket. `Uploaded`: go on with the `packageId` and `version` it reports (Squid picks the version when you gave none).

A service account's key (no person signs in as it) must pass `sizeBytes` and `sha256`, in page mode too. On contract 2, there is no page mode: pass `sizeBytes` and `sha256`, send the user to `pageUrl`, and go on with the `packageId` and `version` you asked for once they say it uploaded.

## 3. Detect

`squid_recommend_recipes` with `packageId`, `version` and the `environmentId` you publish to (resolve it first with `squid_list_environments`). It answers:

- `inspected`: false for a version stored before Squid inspected packages; upload it again.
- `facts`: what Squid found (a Dockerfile and its port, an `index.html`, a Node app, `squid.yaml`). Tell the user in one line.
- `selection.candidates`: the recipes that fit, best first, each with `kind`, `score`, `reasons`, the `inputs` publishing with it asks for, a `problem` when it cannot render a plan, the `actionTypes` and `targetKinds` it produces, and `runsInEnvironment`. Those that run in the environment come first (a recipe `squid.yaml` pins comes first whatever its fit); one that does not has `runsInEnvironment: false` and `environmentMismatch` (the target kinds it needs and those the environment has). `environmentTargetKinds` lists what the environment has. `selection.unknownRecipe` and `selection.validKinds` say when `squid.yaml` names a recipe that does not exist.

Use the first candidate that runs in the environment, as `nextStep` names it, unless the user wants another. If none runs there, tell the user why and ask for another environment or a target of the needed kind; do not change targets unasked. If none fits at all, say so and offer to build the steps yourself ([steps.md](steps.md)).

### The Kubernetes recipe

`kubernetes-containers` runs a Dockerfile app on Kubernetes targets (an agent or the API) as a Deployment, plus a Service when the port is known. Squid does not build images, and its built-in feed is not a registry, so:

- `image` (required): build the image from the package's Dockerfile and push it to a registry the cluster can pull from without credentials, then pass its reference (`registry/name:tag` or a digest). Ask the user which registry; never put registry credentials in an argument.
- `namespace` (optional): the namespace in this environment; empty uses the target's own namespace.

A new image for the same app: publish again with the new `image`.

## 4. Plan

1. Resolve the environment with `squid_list_environments` and the target roles with `squid_list_targets` (the roles of the targets in that environment). Ask the user when more than one fits.
2. Fill the recipe's `inputs` from the repository (a port from the Dockerfile, for example), or ask the user.
3. `squid_plan_publish` with `packageId`, `version`, `environmentId`, `targetRoles`, `inputs`, `recipeKind` (the recipe you chose), and optionally `projectName`, `projectGroupId`, `lifecycleId`.
4. Blockers: fix and preview again (errors.md lists each `code`). `RecipeTargetMismatch`: the recipe runs on none of the targets the publish deploys to; preview again with the `recipeKind` the message names, or ask the user.
5. Show the user the operation's `details` line by line (the project, its steps, the release, the deployment), the environment and the risk. It is High risk: ask a direct yes/no question.

## 5. Deploy and follow

1. On an explicit yes, call `squid_apply_plan` with `applyWith`, as SKILL.md sections 3 and 4 say.
2. The operation's `data` has `projectId`, `projectCreated`, `releaseId`, `deploymentId` and `taskId`.
3. Follow `taskId` with `squid_wait_task` (SKILL.md section 9), one short progress line per call, until `isCompleted`.
4. Summarise: the outcome, what was created, the version deployed, and on failure the cause from the log.

A later version of the same app: build, upload and publish again. The project and its process are reused; a release is created for the new version.
