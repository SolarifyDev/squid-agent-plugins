import { normalizeBaseUrl } from "./config.ts";
import type { IHostContext, IPluginFork } from "./context.ts";
import { redactSecret } from "./squid-probe.ts";

const MCP_CLIENT_MODULE = ["@deepseek-ai", "dsh-mcp-client"].join("/");
const SERVER_NAME = "squid";
const TOOL_CALL_TIMEOUT_MS = 180_000;

interface IMcpClientModule {
  apply(ctx: IHostContext, config: IStreamableHttpMcpConfig): unknown;
}

interface IStreamableHttpMcpConfig {
  transport: "streamable-http";
  serverName: string;
  url: string;
  headers: Record<string, string>;
  toolCallTimeoutMs: number;
  failOnStartupError: boolean;
}

export interface IMcpMountTarget {
  baseUrl: string;
  apiKey: string;
  defaultSpaceId?: number;
}

export type McpClientLoader = () => Promise<unknown>;

/**
 * Serializes mount / remount / unmount operations for the `squid` Streamable HTTP
 * MCP client so an older fork is always disposed before a replacement is mounted.
 */
export class McpMountManager {
  readonly #ctx: IHostContext;
  readonly #loadModule: McpClientLoader;
  #fork: IPluginFork | undefined;
  #queue: Promise<void> = Promise.resolve();

  constructor(
    ctx: IHostContext,
    loadModule: McpClientLoader = () => import(MCP_CLIENT_MODULE)
  ) {
    this.#ctx = ctx;
    this.#loadModule = loadModule;
  }

  get mounted(): boolean {
    return this.#fork !== undefined;
  }

  mount(target: IMcpMountTarget): Promise<boolean> {
    let result = false;
    const next = this.#queue.then(async () => {
      await this.disposeCurrent();
      result = await this.mountFresh(target);
    });
    this.#queue = next.catch(() => undefined);
    return next.then(() => result);
  }

  unmount(): Promise<void> {
    const next = this.#queue.then(async () => {
      await this.disposeCurrent();
    });
    this.#queue = next.catch(() => undefined);
    return next;
  }

  private async disposeCurrent(): Promise<void> {
    const current = this.#fork;
    this.#fork = undefined;
    if (current === undefined) return;
    try {
      await current.dispose();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[squid-deploy] failed to dispose previous MCP client: ${message}`);
    }
  }

  private async mountFresh(target: IMcpMountTarget): Promise<boolean> {
    let mod: unknown;
    try {
      mod = await this.#loadModule();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[squid-deploy] failed to load @deepseek-ai/dsh-mcp-client: ${message}`);
      return false;
    }

    if (!isMcpClientModule(mod)) {
      console.error("[squid-deploy] @deepseek-ai/dsh-mcp-client does not export apply");
      return false;
    }

    const baseUrl = normalizeBaseUrl(target.baseUrl);
    const headers: Record<string, string> = {
      "X-API-KEY": target.apiKey
    };
    if (target.defaultSpaceId !== undefined) {
      headers["X-Space-Id"] = String(target.defaultSpaceId);
    }

    const config: IStreamableHttpMcpConfig = {
      transport: "streamable-http",
      serverName: SERVER_NAME,
      url: `${baseUrl}/mcp`,
      headers,
      toolCallTimeoutMs: TOOL_CALL_TIMEOUT_MS,
      failOnStartupError: false
    };

    try {
      const pendingFork = this.#ctx.plugin(mod, config);
      const settledFork = await pendingFork;
      const fork = isPluginFork(settledFork)
        ? settledFork
        : isPluginFork(pendingFork)
          ? pendingFork
          : { dispose: () => undefined };
      this.#fork = fork;
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        `[squid-deploy] failed to mount Squid MCP client: ${redactSecret(message, target.apiKey)}`
      );
      return false;
    }
  }
}

function isMcpClientModule(value: unknown): value is IMcpClientModule {
  return (
    typeof value === "object" &&
    value !== null &&
    "apply" in value &&
    typeof (value as { apply?: unknown }).apply === "function"
  );
}

function isPluginFork(value: unknown): value is IPluginFork {
  return (
    typeof value === "object" &&
    value !== null &&
    "dispose" in value &&
    typeof (value as { dispose?: unknown }).dispose === "function"
  );
}
