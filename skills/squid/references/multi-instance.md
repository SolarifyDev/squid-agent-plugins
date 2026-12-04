# Spaces and multiple Squid servers

## Spaces

- A Squid server holds one or more spaces. Most resources belong to one space.
- The harness configuration may send a default space (an `X-Space-Id` header). `squid_get_context` reports it as `defaultSpaceId`, or null when none is set or the user is not a member of it.
- Every space-scoped tool takes an optional `spaceId` argument. It overrides the default for that call.
- Keep one space per plan: pass the same `spaceId` to the preview and the apply.
- When the user names a space, match it against `spaces` by `name` or `slug` and use its `id`. If it matches none, say so and list the available ones.
- Each space has its own agent policy. A change allowed in one space may be read-only or disabled in another.

## Multiple servers

Each Squid server is a separate MCP server entry in the harness, with its own URL, key and name, for example `squid-prod` and `squid-staging`. The tool names are the same on each; the harness tells them apart by the server name it shows with each tool.

- Call `squid_get_context` on each server you use. `serverUrl` (empty when the server has none configured) and `serverVersion` identify it.
- Before any change, state which server and which space it targets, and confirm with the user if they did not name one.
- Never take a token, `planId` or id from one server and use it on another. Ids are local to a server.
- To promote something from one server to another, read on the first and plan on the second; each plan is previewed and confirmed on its own server.
