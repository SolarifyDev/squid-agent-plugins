#!/usr/bin/env node
// squid-agent: lets a person's own AI harness answer in Squid. See `squid-agent --help`.

import { UsageError } from "../bridge/forwarding.ts";
import { withOwnDescriptors, parseCli, connectCommand, statusCommand, disconnectCommand, signInCommand, checkCommand, installCommand, defaultDataDir, defaultDeps, usage } from "./cli.ts";
import { buildCatalogue } from "./catalogue.ts";
import { adapterLocks, harnessSources, listedSources, runnerVersion } from "./generated.ts";
import { runProxy } from "./proxy.ts";
import { followCommand } from "./follow.ts";
import { createOut } from "./ui.ts";
import { ApiError, CertificateError } from "./api.ts";

// The harness starts the proxy with this program's own entry file, through the node that runs it.
function proxyCommand(): { command: string; args: string[] } {
  return { command: process.execPath, args: [process.argv[1]] };
}

// The first Ctrl-C (or SIGTERM) stops cleanly; a second one leaves at once.
function stopSignal(out: ReturnType<typeof createOut>): AbortSignal {
  const controller = new AbortController();

  const onSignal = () => {
    if (controller.signal.aborted) return process.exit(130);

    out.say("Stopping... (press Ctrl-C again to leave at once)");
    controller.abort();
  };

  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return controller.signal;
}

async function run(argv: string[]): Promise<number> {
  if (argv[0] === "mcp-proxy") return runProxy(argv.slice(1)).then(() => 0);

  const args = parseCli(argv);
  if (args.command === "help") return process.stdout.write(usage), 0;
  if (args.command === "version") return console.log(runnerVersion), 0;

  const out = createOut();
  if (args.command === "follow") return followCommand(args, { out, env: process.env, version: runnerVersion }, stopSignal(out));

  const dataDir = args.dataDir ?? defaultDataDir(process.platform, process.env);
  const catalogue = withOwnDescriptors(buildCatalogue(listedSources, "listed", buildCatalogue(harnessSources)), dataDir, (text) => out.warn(text));
  const deps = { ...defaultDeps(out, dataDir, catalogue, runnerVersion, proxyCommand()), adapterLocks };
  out.say(`squid-agent ${runnerVersion}`);

  if (args.command === "status") return statusCommand(args, deps);
  if (args.command === "disconnect") return disconnectCommand(args, deps);
  if (args.command === "sign-in") return signInCommand(args, deps);
  if (args.command === "check") return checkCommand(args, deps);
  if (args.command === "install") return installCommand(args, deps);

  return connectCommand(args, deps, stopSignal(out));
}

function describe(error: Error): string {
  if (error instanceof UsageError || error instanceof CertificateError || error instanceof ApiError) return error.message;
  return error.stack ?? error.message;
}

run(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: Error) => {
    process.stderr.write(`squid-agent: ${describe(error)}\n`);
    process.exitCode = 1;
  }
);
