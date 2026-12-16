#!/usr/bin/env node
// squid-agent: lets a person's own AI harness answer in Squid. See `squid-agent --help`.

import { UsageError } from "../bridge/forwarding.ts";
import { runProxy } from "./proxy.ts";

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);

  if (command === "mcp-proxy") return runProxy(rest);

  throw new UsageError(`unknown command "${command ?? ""}"`);
}

main().catch((error: Error) => {
  process.stderr.write(`squid-agent: ${error instanceof UsageError ? error.message : (error.stack ?? error.message)}\n`);
  process.exitCode = 1;
});
