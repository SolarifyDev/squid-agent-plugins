import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { IHostContext, IPluginFork } from "../src/host/context.ts";
import { CredentialVault, type IKeychainAdapter } from "../src/host/credentials.ts";
import { McpMountManager } from "../src/host/mount-mcp.ts";
import type { ISquidProbeInput, ISquidProbeResult } from "../src/host/squid-probe.ts";
import { SquidConnectionService, SquidServiceError } from "../src/host/service.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "squid-deploy-svc-"));
  tempDirs.push(dir);
  return dir;
}

function makeFakeKeychain(): { adapter: IKeychainAdapter; bag: Map<string, string> } {
  const bag = new Map<string, string>();
  let counter = 0;
  return {
    bag,
    adapter: {
      isAvailable: () => true,
      saveSecret: async (secret) => {
        const ref = `kc-${++counter}`;
        bag.set(ref, secret);
        return ref;
      },
      readSecret: async (ref) => bag.get(ref),
      deleteSecret: async (ref) => {
        bag.delete(ref);
      }
    }
  };
}

function makeMountManager(): {
  manager: McpMountManager;
  mountedConfigs: Array<Record<string, unknown>>;
  disposedCount: () => number;
} {
  const mountedConfigs: Array<Record<string, unknown>> = [];
  let disposed = 0;
  const ctx: IHostContext = {
    inject: () => undefined,
    effect: () => undefined,
    plugin: (_plugin, config): IPluginFork => {
      mountedConfigs.push(config as Record<string, unknown>);
      return {
        dispose: () => {
          disposed += 1;
        }
      };
    }
  };
  return {
    manager: new McpMountManager(ctx, async () => ({ apply: () => undefined })),
    mountedConfigs,
    disposedCount: () => disposed
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("SquidConnectionService", () => {
  const fakeProbe = async (input: ISquidProbeInput): Promise<ISquidProbeResult> => ({
    baseUrl: input.baseUrl.replace(/\/+$/u, "").replace(/\/mcp$/iu, ""),
    serverVersion: "2.5.0",
    agentContractVersion: 3,
    defaultSpaceId: input.defaultSpaceId ?? 1,
    spaces: [
      { id: 1, name: "Default", slug: "default", policy: { agentAccess: "Enabled" } },
      { id: 2, name: "Production", slug: "prod", policy: { agentAccess: "ReadOnly" } }
    ]
  });

  it("connects, persists without plaintext key, switches space, restores on restart, and disconnects", async () => {
    const dataDir = makeTempDir();
    const { adapter, bag } = makeFakeKeychain();
    const vault = new CredentialVault(adapter);
    const { manager, mountedConfigs, disposedCount } = makeMountManager();

    const service = new SquidConnectionService({
      config: { defaultBaseUrl: "", dataDir, skills: true },
      vault,
      mcp: manager,
      probe: fakeProbe
    });

    const connected = await service.connect({
      baseUrl: "https://squid.example.com/mcp",
      apiKey: "squid-svc-secret-01"
    });
    expect(connected.connected).toBe(true);
    expect(connected.credentialSource).toBe("stored");
    expect(connected.mcpMounted).toBe(true);
    expect(connected.serverVersion).toBe("2.5.0");
    expect(connected.spaces).toHaveLength(2);
    expect(readFileSync(join(dataDir, "connection.json"), "utf8")).not.toContain(
      "squid-svc-secret-01"
    );
    expect(mountedConfigs).toHaveLength(1);

    const switched = await service.switchSpace({ spaceId: 2 });
    expect(switched.defaultSpaceId).toBe(2);
    expect(mountedConfigs).toHaveLength(2);
    expect((mountedConfigs[1]?.headers as Record<string, string>)["X-Space-Id"]).toBe("2");
    expect(disposedCount()).toBe(1);

    // Simulate restart with a fresh service instance over the same dataDir & keychain.
    const { manager: manager2, mountedConfigs: mounted2 } = makeMountManager();
    const restarted = new SquidConnectionService({
      config: { defaultBaseUrl: "", dataDir, skills: true },
      vault,
      mcp: manager2,
      probe: fakeProbe
    });
    await restarted.start();
    const restoredStatus = await restarted.status();
    expect(restoredStatus.connected).toBe(true);
    expect(restoredStatus.defaultSpaceId).toBe(2);
    expect(restoredStatus.mcpMounted).toBe(true);
    expect(mounted2).toHaveLength(1);

    const disconnected = await restarted.disconnect();
    expect(disconnected.connected).toBe(false);
    expect(disconnected.mcpMounted).toBe(false);
    expect(bag.size).toBe(0);
  });

  it("supports env fallback as read-only until overridden by connect", async () => {
    const dataDir = makeTempDir();
    const { adapter } = makeFakeKeychain();
    const vault = new CredentialVault(adapter);
    const { manager } = makeMountManager();

    const service = new SquidConnectionService({
      config: {
        defaultBaseUrl: "http://env.squid.local",
        dataDir,
        skills: true,
        envFallback: {
          baseUrl: "http://env.squid.local",
          apiKey: "squid-env-secret-02",
          defaultSpaceId: 1
        }
      },
      vault,
      mcp: manager,
      probe: fakeProbe
    });

    await service.start();
    const envStatus = await service.status();
    expect(envStatus.connected).toBe(true);
    expect(envStatus.credentialSource).toBe("env");
    expect(envStatus.mcpMounted).toBe(true);

    await expect(service.switchSpace({ spaceId: 2 })).rejects.toMatchObject({
      code: "managed_by_environment",
      status: 409
    } satisfies Partial<SquidServiceError>);

    await expect(service.disconnect()).rejects.toMatchObject({
      code: "managed_by_environment",
      status: 409
    } satisfies Partial<SquidServiceError>);

    const overridden = await service.connect({
      baseUrl: "https://stored.squid.local",
      apiKey: "squid-stored-secret-03"
    });
    expect(overridden.connected).toBe(true);
    expect(overridden.credentialSource).toBe("stored");
    expect(overridden.baseUrl).toBe("https://stored.squid.local");
  });

  it("recovers MCP mount when credentials provider attaches asynchronously after start() and prevents mount after stop()", async () => {
    const dataDir = makeTempDir();
    const disabledKeychain: IKeychainAdapter = {
      isAvailable: () => false,
      saveSecret: async () => "",
      readSecret: async () => undefined,
      deleteSecret: async () => undefined
    };
    const records = new Map<string, unknown>([
      [
        "squid-deploy/api-key",
        { kind: "grant", payload: { baseUrl: "https://async.squid.local", apiKey: "squid-async-secret" } }
      ]
    ]);
    const provider = {
      readRecord: async (key: string) => records.get(key),
      modifyRecord: async (key: string, mutate: (cur: unknown) => Promise<unknown>) => {
        const next = await mutate(records.get(key));
        records.set(key, next);
        return next;
      },
      deleteRecord: async (key: string) => {
        records.delete(key);
      }
    };

    // Pre-write stored connection metadata pointing at credentialRecord.
    const { writeConnectionState } = await import("../src/host/state.ts");
    await writeConnectionState(dataDir, {
      version: 1,
      baseUrl: "https://async.squid.local",
      credentialRecord: true,
      updatedAt: "2026-12-08T00:00:00.000Z"
    });

    const vault = new CredentialVault(disabledKeychain);
    const { manager, mountedConfigs } = makeMountManager();
    const service = new SquidConnectionService({
      config: { defaultBaseUrl: "", dataDir, skills: true },
      vault,
      mcp: manager,
      probe: fakeProbe
    });

    // start() before credentials provider is attached -> cannot mount yet.
    await service.start();
    expect(mountedConfigs).toHaveLength(0);

    // Provider attaches asynchronously later -> service recovers and clears stale error.
    vault.attachProvider(provider);
    await service.onCredentialStoreAttached();
    const recovered = await service.status();
    expect(recovered.connected).toBe(true);
    expect(recovered.mcpMounted).toBe(true);
    expect(recovered.error).toBeUndefined();
    expect(mountedConfigs).toHaveLength(1);

    // Calling stop() prevents subsequent start() or onCredentialStoreAttached() from mounting.
    await service.stop();
    expect(manager.mounted).toBe(false);
    await service.onCredentialStoreAttached();
    expect(manager.mounted).toBe(false);
  });

  it("resolves start() as soon as MCP mount settles without blocking on a slow probe", async () => {
    const dataDir = makeTempDir();
    const { adapter } = makeFakeKeychain();
    const vault = new CredentialVault(adapter);
    const { manager } = makeMountManager();

    let resolveProbe!: (value: ISquidProbeResult) => void;
    const slowProbe = (): Promise<ISquidProbeResult> =>
      new Promise<ISquidProbeResult>((resolve) => {
        resolveProbe = resolve;
      });

    const service = new SquidConnectionService({
      config: {
        defaultBaseUrl: "http://env.squid.local",
        dataDir,
        skills: true,
        envFallback: {
          baseUrl: "http://env.squid.local",
          apiKey: "squid-env-secret-slow"
        }
      },
      vault,
      mcp: manager,
      probe: slowProbe
    });

    await Promise.race([
      service.start(),
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error("start() blocked on slow probe")), 150)
      )
    ]);
    expect(manager.mounted).toBe(true);

    resolveProbe({
      baseUrl: "http://env.squid.local",
      serverVersion: "2.6.0",
      agentContractVersion: 3,
      spaces: [{ id: 1, name: "Default" }]
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await service.status()).serverVersion).toBe("2.6.0");
  });

  it("upgrades from fallback mount to stored credentials when credentials provider attaches later", async () => {
    const dataDir = makeTempDir();
    const disabledKeychain: IKeychainAdapter = {
      isAvailable: () => false,
      saveSecret: async () => "",
      readSecret: async () => undefined,
      deleteSecret: async () => undefined
    };
    const records = new Map<string, unknown>([
      [
        "squid-deploy/api-key",
        { kind: "grant", payload: { baseUrl: "https://stored.squid.local", apiKey: "squid-stored-upgrade" } }
      ]
    ]);
    const provider = {
      readRecord: async (key: string) => records.get(key),
      modifyRecord: async (key: string, mutate: (cur: unknown) => Promise<unknown>) => {
        const next = await mutate(records.get(key));
        records.set(key, next);
        return next;
      },
      deleteRecord: async (key: string) => {
        records.delete(key);
      }
    };

    const { writeConnectionState } = await import("../src/host/state.ts");
    await writeConnectionState(dataDir, {
      version: 1,
      baseUrl: "https://stored.squid.local",
      credentialRecord: true,
      updatedAt: "2026-12-08T00:00:00.000Z"
    });

    const vault = new CredentialVault(disabledKeychain);
    const { manager, mountedConfigs } = makeMountManager();
    const service = new SquidConnectionService({
      config: {
        defaultBaseUrl: "http://env.squid.local",
        dataDir,
        skills: true,
        envFallback: {
          baseUrl: "http://env.squid.local",
          apiKey: "squid-env-fallback"
        }
      },
      vault,
      mcp: manager,
      probe: fakeProbe
    });

    await service.start();
    expect(mountedConfigs).toHaveLength(1);
    expect(mountedConfigs[0]?.url).toBe("http://env.squid.local/mcp");

    vault.attachProvider(provider);
    await service.onCredentialStoreAttached();
    expect(mountedConfigs).toHaveLength(2);
    expect(mountedConfigs[1]?.url).toBe("https://stored.squid.local/mcp");
    expect((await service.status()).credentialSource).toBe("stored");
  });

  it("ignores stale startup probe after testConnection() and records mcp_mount_failed when mount returns false", async () => {
    const dataDir = makeTempDir();
    const { adapter } = makeFakeKeychain();
    const vault = new CredentialVault(adapter);

    let rejectStartupProbe!: (err: Error) => void;
    let probeCalls = 0;
    const probe = async (input: ISquidProbeInput): Promise<ISquidProbeResult> => {
      probeCalls += 1;
      if (probeCalls === 1) {
        return new Promise<ISquidProbeResult>((_resolve, reject) => {
          rejectStartupProbe = reject;
        });
      }
      return fakeProbe(input);
    };

    const { manager } = makeMountManager();
    const service = new SquidConnectionService({
      config: {
        defaultBaseUrl: "http://env.squid.local",
        dataDir,
        skills: true,
        envFallback: { baseUrl: "http://env.squid.local", apiKey: "squid-env-race" }
      },
      vault,
      mcp: manager,
      probe
    });

    await service.start();
    const tested = await service.testConnection();
    expect(tested.serverVersion).toBe("2.5.0");
    expect(tested.error).toBeUndefined();

    // Stale startup probe rejects after testConnection() already succeeded -> must NOT overwrite #lastError.
    rejectStartupProbe(new Error("stale startup timeout"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await service.status()).error).toBeUndefined();

    // Failing MCP mount records mcp_mount_failed.
    const failingCtx: IHostContext = {
      inject: () => undefined,
      effect: () => undefined,
      plugin: () => undefined
    };
    const failingMcp = new McpMountManager(failingCtx, async () => {
      throw new Error("module missing");
    });
    const failingService = new SquidConnectionService({
      config: { defaultBaseUrl: "", dataDir: makeTempDir(), skills: true },
      vault,
      mcp: failingMcp,
      probe: fakeProbe
    });
    const status = await failingService.connect({
      baseUrl: "https://squid.example.com",
      apiKey: "squid-mount-fail-secret"
    });
    expect(status.mcpMounted).toBe(false);
    expect(status.error?.code).toBe("mcp_mount_failed");

    // testConnection() succeeds against Squid but preserves mcp_mount_failed since MCP is still unmounted.
    const retested = await failingService.testConnection();
    expect(retested.mcpMounted).toBe(false);
    expect(retested.error?.code).toBe("mcp_mount_failed");
  });

  it("does not remount env fallback on onCredentialStoreAttached() when no connection.json exists", async () => {
    const dataDir = makeTempDir();
    const { adapter } = makeFakeKeychain();
    const vault = new CredentialVault(adapter);
    const { manager, mountedConfigs } = makeMountManager();

    const service = new SquidConnectionService({
      config: {
        defaultBaseUrl: "http://env.squid.local",
        dataDir,
        skills: true,
        envFallback: { baseUrl: "http://env.squid.local", apiKey: "squid-env-only" }
      },
      vault,
      mcp: manager,
      probe: fakeProbe
    });

    await service.start();
    expect(mountedConfigs).toHaveLength(1);

    await service.onCredentialStoreAttached();
    expect(mountedConfigs).toHaveLength(1);
  });

  it("restores previous non-macOS credential when connect fails writing connection.json", async () => {
    const dataDir = makeTempDir();
    const disabledKeychain: IKeychainAdapter = {
      isAvailable: () => false,
      saveSecret: async () => "",
      readSecret: async () => undefined,
      deleteSecret: async () => undefined
    };
    const records = new Map<string, unknown>();
    const provider = {
      readRecord: async (key: string) => records.get(key),
      modifyRecord: async (key: string, mutate: (cur: unknown) => Promise<unknown>) => {
        const next = await mutate(records.get(key));
        records.set(key, next);
        return next;
      },
      deleteRecord: async (key: string) => {
        records.delete(key);
      }
    };

    const vault = new CredentialVault(disabledKeychain);
    vault.attachProvider(provider);
    const { manager } = makeMountManager();

    const service = new SquidConnectionService({
      config: { defaultBaseUrl: "", dataDir, skills: true },
      vault,
      mcp: manager,
      probe: fakeProbe
    });

    await service.connect({
      baseUrl: "https://first.squid.local",
      apiKey: "squid-first-working-key"
    });

    // Make writing connection.json fail on the second connect by making dataDir read-only.
    const { chmodSync } = await import("node:fs");
    chmodSync(dataDir, 0o500);
    try {
      await expect(
        service.connect({
          baseUrl: "https://second.squid.local",
          apiKey: "squid-second-failing-key"
        })
      ).rejects.toThrow();
    } finally {
      chmodSync(dataDir, 0o700);
    }

    const restored = await service.status();
    expect(restored.connected).toBe(true);
    expect(restored.baseUrl).toBe("https://first.squid.local");
    expect(records.get("squid-deploy/api-key")).toEqual({
      kind: "grant",
      payload: {
        baseUrl: "https://first.squid.local",
        apiKey: "squid-first-working-key"
      }
    });
  });
});
