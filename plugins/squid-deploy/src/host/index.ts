import { resolveHostConfig, type IHostConfig } from "./config.ts";
import type { IHostContext } from "./context.ts";
import { CredentialVault } from "./credentials.ts";
import { registerSquidRoutes } from "./http.ts";
import { McpMountManager } from "./mount-mcp.ts";
import { mountSquidSkill } from "./mount-skills.ts";
import { SquidConnectionService } from "./service.ts";

export const name = "squid-deploy";
export type { IHostConfig as Config };

export function apply(ctx: IHostContext, config: IHostConfig = {}): void {
  const resolved = resolveHostConfig(config);
  const vault = new CredentialVault();
  const mcp = new McpMountManager(ctx);
  const service = new SquidConnectionService({
    config: resolved,
    vault,
    mcp
  });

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
    void service.onCredentialStoreAttached();
    credentialCtx.effect(
      () => () => vault.detachProvider(provider),
      "squid-deploy: credential store"
    );
  });

  ctx.effect(() => {
    void service.start();
    return () => service.stop();
  }, "squid-deploy: connection lifecycle");

  registerSquidRoutes(ctx, service);

  if (resolved.skills) {
    mountSquidSkill(ctx);
  }
}
