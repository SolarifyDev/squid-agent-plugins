# Steps and processes

A project has one deployment process; a process is an ordered list of steps; a step holds one or more actions. Each action has an `actionType` (the step type) and `properties`, a list of `{ "propertyName": …, "propertyValue": … }`. Every value is a string.

## Pick and fill a step type

1. `squid_list_step_types`: one line per type (`type`, summary, category, where it runs, its package model). Narrow with `category` or `targetKind` only when the list is long; `totalCount` says how many there are.
2. `squid_describe_step_type` with `type` exactly as listed. It answers every property the type reads: `key`, `type`, `required`, `requiredWhen`, `default`, `allowedValues`, `secret`, `help`, and an `example`: the properties of a minimal valid step.
3. Fill the action:
   - Start from `example`; turn each of its entries into a `propertyName` / `propertyValue` pair.
   - Add every key whose `required` is `Always`.
   - `requiredWhen` is `<Key>=<Value>`: add the key when that other key has that value, or when it is unset and its `default` is that value.
   - Leave out a key to take its `default`. Send no key the type does not list.
   - Spell bool and enum values as the catalog does (`True`, `False`, a listed `allowedValues` value). A value may hold a `#{Variable}` reference.
   - A `secret` key never takes a value from you: see "Secrets in steps" below.
4. Where it runs: a step that runs on targets needs the roles of those targets, as a step-level property (`properties` of the step, not of the action) named `Squid.Action.TargetRoles` with the roles comma-separated. Read the roles from `squid_list_targets`; ask the user when the targets have none or several fit.
5. Find the operation: `squid_search_operations` with `kind` `change` and a query such as "add a step to a deployment process" or "update a step", then `squid_describe_operation` for its exact shape.
6. Preview with `squid_preview_plan`, then show and apply as SKILL.md section 3 says.

## Validation

The server checks every action against its type before anything is written. A refusal is a validation error or a preview blocker whose `field` names the action and the property (for example `Step.Actions[0].Properties[2].PropertyName`) and whose message says what is wrong:

- Unknown type, or another name for one: use the type the message names (it suggests the nearest).
- A key the type does not read: the message suggests the nearest valid key ("Did you mean …?"). Use it, or drop the key.
- A value the key does not take: use one the message lists.
- A required key missing: add it.

Fix only what is named, then preview again. A `warnings` list in a result is advice, not a refusal.

## Edit a step a person made

1. Read the step (search for the read of a deployment step or process) and keep it as read.
2. Change only what the user asked for. Send every other action, property and value back unchanged, including keys the catalog does not list: the server refuses only what your change introduces.
3. Keep each action's `id` so the server matches it to the stored action.
4. Show the `diff` from the preview before you apply.

## Secrets in steps

Step properties are not secret fields: a `{"$secret": …}` marker there is refused (`SecretNotAllowed`), and so is a written-out value. To give a step a password or token:

1. Plan a sensitive project variable (`isSensitive: true`) whose value is `{"$secret": "new", "label": "<what it is>"}` (search for the operation that changes a project's variables).
2. Reference it in the step property as `#{<variable name>}`.

The person enters the value on Squid's page as SKILL.md section 6 says.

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
4. Build one plan with `squid_preview_plan`: create the project, then one operation per step, each step's process id taken from the project with `{ "$ref": "<project op ref>", "path": "<pointer>" }`. Read the pointer from the create-project operation's answer schema (`squid_describe_operation`); the project answers its deployment process id there.
5. Show the whole plan, apply it once, then create a release and deploy only if the user asks (SKILL.md sections 3 and 8).

Prefer the publish flow ([publish.md](publish.md)) when the user has a build to upload and a recipe fits: it creates the project, steps, release and deployment in one confirmed plan.
