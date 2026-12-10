import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CredentialError,
  CredentialVault,
  type IKeychainAdapter
} from "../src/host/credentials.ts";
import type { ICredentialProviderLike } from "../src/host/context.ts";
import {
  deleteConnectionState,
  readConnectionState,
  writeConnectionState
} from "../src/host/state.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "squid-deploy-cred-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("CredentialVault", () => {
  it("stores, reads, and deletes secrets via keychain when available", async () => {
    const bag = new Map<string, string>();
    const keychain: IKeychainAdapter = {
      isAvailable: () => true,
      saveSecret: async (secret) => {
        const ref = `ref-${bag.size + 1}`;
        bag.set(ref, secret);
        return ref;
      },
      readSecret: async (ref) => bag.get(ref),
      deleteSecret: async (ref) => {
        bag.delete(ref);
      }
    };

    const vault = new CredentialVault(keychain);
    expect(vault.keychainAvailable).toBe(true);
    expect(vault.storageBackend).toBe("keychain");

    const ref = await vault.save({
      baseUrl: "http://localhost:5000/mcp",
      apiKey: "squid-test-secret-001"
    });
    expect(ref).toEqual({ keychainRef: "ref-1" });

    const loaded = await vault.read(ref);
    expect(loaded).toEqual({
      baseUrl: "http://localhost:5000",
      apiKey: "squid-test-secret-001"
    });

    await vault.delete(ref);
    expect(await vault.read(ref)).toBeUndefined();
  });

  it("falls back to DSH credentials provider when keychain is unavailable", async () => {
    const records = new Map<string, unknown>();
    const provider: ICredentialProviderLike = {
      readRecord: async (key) => records.get(key),
      modifyRecord: async (key, mutate) => {
        const next = await mutate(records.get(key));
        records.set(key, next);
        return next;
      },
      deleteRecord: async (key) => {
        records.delete(key);
      }
    };
    const disabledKeychain: IKeychainAdapter = {
      isAvailable: () => false,
      saveSecret: async () => {
        throw new Error("should not call keychain");
      },
      readSecret: async () => undefined,
      deleteSecret: async () => undefined
    };

    const vault = new CredentialVault(disabledKeychain);
    expect(vault.attachProvider(provider)).toBe(true);
    expect(vault.storageBackend).toBe("credentials");

    const ref = await vault.save({
      baseUrl: "https://squid.example.com/",
      apiKey: "squid-test-secret-002"
    });
    expect(ref).toEqual({ credentialRecord: true });
    expect(records.has("squid-deploy/api-key")).toBe(true);

    const loaded = await vault.read(ref);
    expect(loaded).toEqual({
      baseUrl: "https://squid.example.com",
      apiKey: "squid-test-secret-002"
    });

    await vault.delete(ref);
    expect(await vault.read(ref)).toBeUndefined();
  });

  it("throws credential_store_unavailable when neither keychain nor provider exists", async () => {
    const disabledKeychain: IKeychainAdapter = {
      isAvailable: () => false,
      saveSecret: async () => "",
      readSecret: async () => undefined,
      deleteSecret: async () => undefined
    };
    const vault = new CredentialVault(disabledKeychain);
    expect(vault.storageBackend).toBe("unavailable");

    await expect(
      vault.save({ baseUrl: "http://localhost:5000", apiKey: "squid-test-secret-003" })
    ).rejects.toMatchObject({
      code: "credential_store_unavailable"
    } satisfies Partial<CredentialError>);
  });
});

describe("connection state store", () => {
  it("persists metadata with 0600 permissions and never stores plaintext apiKey", async () => {
    const dir = makeTempDir();
    expect(await readConnectionState(dir)).toBeUndefined();

    await writeConnectionState(dir, {
      version: 1,
      baseUrl: "https://squid.example.com",
      defaultSpaceId: 4,
      keychainRef: "abc123",
      updatedAt: "2026-12-08T00:00:00.000Z"
    });

    const raw = readFileSync(join(dir, "connection.json"), "utf8");
    expect(raw).not.toContain("apiKey");
    if (process.platform !== "win32") {
      expect(statSync(join(dir, "connection.json")).mode & 0o777).toBe(0o600);
    }

    const loaded = await readConnectionState(dir);
    expect(loaded).toEqual({
      version: 1,
      baseUrl: "https://squid.example.com",
      defaultSpaceId: 4,
      keychainRef: "abc123",
      updatedAt: "2026-12-08T00:00:00.000Z"
    });

    await deleteConnectionState(dir);
    expect(await readConnectionState(dir)).toBeUndefined();
  });
});
