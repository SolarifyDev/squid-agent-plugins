# Steps and processes

A project has one deployment process; a process is an ordered list of steps; a step holds one or more actions. Each action has an `actionType` (the step type) and `properties`, a list of `{ "propertyName": …, "propertyValue": … }`. Every value is a string.

## Pick and fill a step type

1. `squid_list_step_types`: one line per type (`type`, summary, category, where it runs, its package model). Narrow with `category` or `targetKind` only when the list is long; `totalCount` says how many there are.
2. `squid_describe_step_type` with `type` exactly as listed. It answers every property the type reads: `key`, `type`, `required`, `requiredWhen`, `default`, `allowedValues`, `secret`, `help`, `jsonSchema` (for a `Json` or `Yaml` key), and an `example`: the properties of a minimal valid step.
3. Fill the action:
   - Start from `example`; turn each of its entries into a `propertyName` / `propertyValue` pair.
   - Add every key whose `required` is `Always`.
   - `requiredWhen` is `<Key>=<Value>`: add the key when that other key has that value, or when it is unset and its `default` is that value.
   - Leave out a key to take its `default`. Send no key the type does not list.
   - Spell bool and enum values as the catalog does (`True`, `False`, a listed `allowedValues` value). A value may hold a `#{Variable}` reference.
   - A `secret` key never takes a value from you: see "Secrets in steps" below.
   - A `Json` or `Yaml` key: see "JSON and YAML values" below.
4. Set the settings every step has from `commonProperties`. Each has a `location`:
   - `StepProperty`: a `propertyName` / `propertyValue` pair in the step's own `properties`, never the action's (target tags, for example `Squid.Action.TargetRoles` with the tags comma-separated; run on server; condition expression; parallelism; timeout; retries).
   - `StepField`: a field of the step itself (`condition`, `startTrigger`, `packageRequirement`, `isRequired`, `isDisabled`).
   - `ActionField`: a field of the action itself (`environments`, `excludedEnvironments`, `channels` as id lists; `isDisabled`).

   A step that runs on targets needs their tags: read them from `squid_list_targets`, and ask the user when the targets have none or several fit.
5. Find the operation: `squid_search_operations` with `kind` `change` and a query such as "add a step to a deployment process" or "update a step", then `squid_describe_operation` for its exact shape.
6. Preview with `squid_preview_plan`, then show and apply as SKILL.md section 3 says.

## JSON and YAML values

Containers, ports, volumes, Helm value sources, IIS bindings, ingress rules, config map and secret data and similar keys hold a JSON (or YAML) document inside the string `propertyValue`. Their `jsonSchema` (contract 3) is the shape the step reads:

- Build the document to the schema: the exact key spelling and case, the types it names (a port is often a string, not a number), every key in its `required`, and only the keys it lists unless it is open. Shared shapes sit under `$defs`.
- Start from the type's `example`, which is schema-valid.
- Serialize the document to one JSON string and put that string in `propertyValue`.
- A `#{Variable}` inside a value is fine where the schema takes a string.

An error names the key and a JSON pointer inside the value (`<key> at <pointer>: <what is wrong>`, for example a number where the schema takes a string). Fix that place only and preview again. Without a schema (contract 2), copy the shape of the `example` exactly.

## Validation

The server checks every action against its type before anything is written. A refusal is a validation error or a preview blocker with a `nextStep` to follow first, a `path` (the JSON pointer into what you sent, for example `/step/actions/0/properties/2/propertyName`) and a message that says what is wrong:

- Unknown type, or another name for one: use the type the message names (it suggests the nearest).
- A key the type does not read: the message suggests the nearest valid key ("Did you mean …?"). Use it, or drop the key. A step setting sent among the action's properties is named as one that belongs on the step: move it there.
- A value the key does not take: use one the message lists.
- A required key missing: add it.

Fix only what is named, then preview again. A `warnings` list in a result is advice, not a refusal.

## Edit a step a person made

1. Read the step (search for the read of a deployment step or process) and keep it as read.
2. Change only what the user asked for. Send every other action, property and value back unchanged, including keys the catalog does not list and secret values read as `********` (the mask keeps the stored value): the server refuses only what your change introduces.
3. Keep each action's `id` so the server matches it to the stored action.
4. Show the `diff` from the preview before you apply.

## Secrets in steps

A property whose key `squid_describe_step_type` marks `secret` (a password, a certificate, a Kubernetes Secret's data) is a secret field:

- Put `{"$secret": "new", "label": "<what it is>"}` as its `propertyValue`, or `{"$secret": "generate"}`. The person enters the value on Squid's page as SKILL.md section 6 says.
- Or reference a sensitive variable that already holds it: a lone `#{<variable name>}` is allowed and shown back as written.
- Never write the value out: it is refused (`SecretInPlainArgument`).
- Reads show the stored value as `********`. Send it back unchanged to keep it.

## From a repository to a process

When the user wants a repository deployed and no recipe fits (or they want the steps themselves):

1. Inspect the repository. Look for, at least:

   | Found | Candidate step types |
   | --- | --- |
   | `Dockerfile`, a container image | container deployment to Kubernetes; a script that runs the container on a host |
   | a Helm chart (`Chart.yaml`) | Helm chart upgrade |
   | `kustomization.yaml` | Kustomize |
   | Kubernetes manifests (`kind:` and `apiVersion:` in YAML) | raw YAML; or the typed Kubernetes steps for services, config maps, secrets and ingresses |
   | `.csproj`, `web.config`, a published .NET web app | IIS web site deployment; a package deployment |
   | a .NET worker or Windows service | Windows service deployment |
   | `package.json`, a static site (`index.html`) | package deployment plus a script that starts it |
   | shell or PowerShell scripts that deploy | script step |
   | a manual approval in the team's process | manual intervention |

2. Match each candidate with `squid_list_step_types`. When two could fit, describe both and pick the one whose required keys the repository can fill; ask the user when it is still unclear.
3. Ask the user only what the repository cannot tell: the environment, the target roles, names, ports.
4. Build one plan with `squid_preview_plan`: create the project, then one operation per step, each step's process id taken from the project with `{"$ref": "<project op ref>", "path": "/deploymentProcessId"}`. The path is a JSON pointer into the earlier operation's answer, as its `dataSchema` in `squid_describe_operation` shows.
5. Show the whole plan, apply it once, then create a release and deploy only if the user asks (SKILL.md sections 8 and 9).

Prefer the publish flow ([publish.md](publish.md)) when the user has a build to upload and a recipe fits: it creates the project, steps, release and deployment in one confirmed plan.
