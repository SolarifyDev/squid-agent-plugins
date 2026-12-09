import { resolveHostConfig, resolveHostDataDir, type IHostConfig } from "./config.ts";
import type { IHostContext } from "./context.ts";
import { CredentialVault } from "./credentials.ts";
import { registerSquidRoutes } from "./http.ts";
import { McpMountManager } from "./mount-mcp.ts";
import { mountSquidSkill } from "./mount-skills.ts";
import { SquidConnectionService } from "./service.ts";

export const name = "squid-deploy";
export type { IHostConfig as Config };

/**
 * Activate `squid-deploy`. Remains explicitly `async` so Cordis waits for
 * initial MCP client mount + tool discovery before opening the first agent turn.
 */
export async function apply(ctx: IHostContext, config: IHostConfig = {}): Promise<void> {
  const dataDir = await resolveHostDataDir(config.dataDir);
  const resolved = resolveHostConfig({ ...config, dataDir });
  const vault = new CredentialVault();
  const mcp = new McpMountManager(ctx);
  const service = new SquidConnectionService({
    config: resolved,
    vault,
    mcp
  });

  let started = false;
  const initialProvider = ctx.reflect?.get("credentials");
  if (vault.attachProvider(initialProvider)) {
    ctx.effect(
      () => () => vault.detachProvider(initialProvider),
      "squid-deploy: credential store"
    );
  }

  ctx.inject(["credentials"], (credentialCtx) => {
    const provider = credentialCtx.credentials;
    if (!vault.attachProvider(provider)) {
      console.error("[squid-deploy] credentials service does not expose the record API");
      return;
    }
    if (started) {
      void service.onCredentialStoreAttached();
    }
    credentialCtx.effect(
      () => () => vault.detachProvider(provider),
      "squid-deploy: credential store"
    );
  });

  ctx.effect(() => () => service.stop(), "squid-deploy: connection lifecycle");

  registerSquidRoutes(ctx, service);

  if (resolved.skills) {
    mountSquidSkill(ctx);
  }

  started = true;
  await service.start();
}
