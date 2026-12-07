# Connect a deployment target

A deployment target is a machine or cluster Squid deploys to. An agent connects one with an enrollment ticket: a one-time, short-lived ticket that registers exactly one target, of one kind, into the environments and roles the plan named. Needs agent contract 3.

## Pick the kind

| The user has | `kind` | Notes |
| --- | --- | --- |
| A Kubernetes cluster | `KubernetesAgent` | Runs in the cluster and polls Squid. `namespace`: the namespace its deployments use by default. |
| A Linux or Windows host that can reach Squid | `TentaclePolling` | The host polls Squid; no inbound port needed. `serverCommsUrl` when Squid's polling address is not the configured one. |
| A host Squid can reach | `TentacleListening` | Squid connects to it. `listeningHostName`: the host name Squid connects to; `listeningPort`: 10933 when left out. |

For a Tentacle, `operatingSystem` (`Linux` or `Windows`) narrows the commands to that system; left out, every system's commands come back. Ask the user when the kind or system is unclear.

## Plan and apply

1. Resolve `environmentIds` with `squid_list_environments`, and the `roles` (target tags) the deployment process uses from its steps or `squid_list_targets`. Ask the user when unsure.
2. `squid_plan_enroll_target` with `kind`, `environmentIds`, `roles`, and optionally `name`, `expiresInMinutes` (30 by default, at most 60), and the fields above.
3. `EnrollmentServerUrlMissing`: Squid does not know the address targets reach it at. Ask the user for it and pass `serverUrl` (and `serverCommsUrl` for a polling target).
4. It is always High risk: show the plan (environments, roles, kind) and ask a direct yes/no question. Apply only on a yes.

## Install

The applied result's `data` has `ticketId`, `expiresAt`, `serverThumbprint`, `installCommands` (each with `label`, `operatingSystem`, `installationMethod`, `content`, `isRecommended`) and sometimes a `warning` that an address in the commands may not reach Squid (tell the user).

- Run the command marked `isRecommended` for the target's system, or the one the user picks, before `expiresAt`.
- From your shell only when it reaches that host or cluster (for a cluster, the command is a `helm` command that uses the current kube context: check it is the right cluster, and ask). Otherwise give the command to the user to run there.
- The command carries the ticket. Treat it like a password: run or hand it over, never write it to a file, a commit, an issue or another tool.
- A replay of the apply holds no commands. If you lost them, plan a new ticket.
- Do not edit the command. A registration that asks for something the ticket does not cover is refused (`EnrollmentOutsideTicket`).

## Confirm

Call `squid_list_targets` until the new target is listed and healthy. Tell the user its name, environments and roles. If it does not appear, ask the user for the install command's output; do not run it again with a used ticket (`EnrollmentTicketUsed`) or an expired one (`EnrollmentTicketExpired`): plan a new ticket.

## Revoke

If the command or ticket leaked, or the user wants it unusable: find the revocation with `squid_search_operations` ("revoke a target enrollment ticket"), preview it with the `ticketId` (never the ticket), and apply on the user's yes. The target itself stays; a Kubernetes agent registers on every pod start, so it stops starting until it gets a new ticket. `EnrollmentTicketRevoked` means a person revoked it: tell the user; plan a new ticket only if they ask.
