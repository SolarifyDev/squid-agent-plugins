import { describe, expect, it } from "vitest";
import type { IHostContext, IPluginFork } from "../src/host/context.ts";
import { McpMountManager } from "../src/host/mount-mcp.ts";

describe("McpMountManager", () => {
  it("mounts @deepseek-ai/dsh-mcp-client with streamable-http and optional X-Space-Id", async () => {
    const calls: Array<{ plugin: unknown; config: unknown }> = [];
    const fakeModule = { apply: () => undefined };
    const ctx: IHostContext = {
      inject: () => undefined,
      effect: () => undefined,
      plugin: (plugin, config): IPluginFork => {
        calls.push({ plugin, config });
        return { dispose: () => undefined };
      }
    };

    const manager = new McpMountManager(ctx, async () => fakeModule);
    expect(manager.mounted).toBe(false);

    const ok = await manager.mount({
      baseUrl: "https://squid.example.com",
      apiKey: "squid-mount-secret-1",
      defaultSpaceId: 2
    });
    expect(ok).toBe(true);
    expect(manager.mounted).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      plugin: fakeModule,
      config: {
        transport: "streamable-http",
        serverName: "squid",
        url: "https://squid.example.com/mcp",
        headers: {
          "X-API-KEY": "squid-mount-secret-1",
          "X-Space-Id": "2"
        },
        toolCallTimeoutMs: 180_000,
        failOnStartupError: false
      }
    });
  });

  it("serializes dispose before remount on rapid sequential calls and supports unmount", async () => {
    const events: string[] = [];
    const fakeModule = { apply: () => undefined };
    let seq = 0;

    const ctx: IHostContext = {
      inject: () => undefined,
      effect: () => undefined,
      plugin: (_plugin, config): IPluginFork => {
        const id = ++seq;
        const url = (config as { url: string }).url;
        events.push(`mount:${id}:${url}`);
        return {
          dispose: async () => {
            await new Promise((resolve) => setTimeout(resolve, 15));
            events.push(`dispose:${id}`);
          }
        };
      }
    };

    const manager = new McpMountManager(ctx, async () => fakeModule);
    await Promise.all([
      manager.mount({ baseUrl: "http://first.local", apiKey: "secret-a" }),
      manager.mount({ baseUrl: "http://second.local", apiKey: "secret-b" })
    ]);

    expect(events).toEqual([
      "mount:1:http://first.local/mcp",
      "dispose:1",
      "mount:2:http://second.local/mcp"
    ]);
    expect(manager.mounted).toBe(true);

    await manager.unmount();
    expect(events).toEqual([
      "mount:1:http://first.local/mcp",
      "dispose:1",
      "mount:2:http://second.local/mcp",
      "dispose:2"
    ]);
    expect(manager.mounted).toBe(false);
  });

  it("awaits a thenable Cordis ForkScope before mount() resolves", async () => {
    let toolsReady = false;
    const fakeModule = { apply: () => undefined };
    const ctx: IHostContext = {
      inject: () => undefined,
      effect: () => undefined,
      plugin: () => {
        const readyPromise = new Promise<IPluginFork>((resolve) => {
          setTimeout(() => {
            toolsReady = true;
            resolve({ dispose: () => undefined });
          }, 25);
        });
        return {
          dispose: () => undefined,
          then: readyPromise.then.bind(readyPromise)
        };
      }
    };

    const manager = new McpMountManager(ctx, async () => fakeModule);
    const ok = await manager.mount({ baseUrl: "http://localhost:5000", apiKey: "secret-ready" });
    expect(ok).toBe(true);
    expect(toolsReady).toBe(true);
  });
});
