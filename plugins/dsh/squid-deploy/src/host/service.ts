import {
  CREDENTIAL_SOURCE,
  type CredentialSource,
  type IApiError,
  type IConnectInput,
  type IConnectionStatus,
  type ISquidSpace,
  type ISwitchSpaceInput
} from "../shared/types.ts";
import { ConfigError, validateBaseUrl, type IResolvedHostConfig } from "./config.ts";
import { CredentialError, type CredentialVault } from "./credentials.ts";
import type { McpMountManager } from "./mount-mcp.ts";
import {
  probeSquidConnection,
  SquidProbeError,
  type ISquidProbeInput,
  type ISquidProbeResult
} from "./squid-probe.ts";
import {
  deleteConnectionState,
  readConnectionState,
  writeConnectionState,
  type IStoredConnectionState
} from "./state.ts";

export class SquidServiceError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "SquidServiceError";
    this.code = code;
    this.status = status;
  }
}

export interface ISquidConnectionServiceOptions {
  config: IResolvedHostConfig;
  vault: CredentialVault;
  mcp: McpMountManager;
  probe?: (input: ISquidProbeInput) => Promise<ISquidProbeResult>;
}

interface IActiveCredentials {
  source: CredentialSource;
  baseUrl: string;
  apiKey: string;
  defaultSpaceId?: number;
  storedState?: IStoredConnectionState;
}

export class SquidConnectionService {
  readonly #config: IResolvedHostConfig;
  readonly #vault: CredentialVault;
  readonly #mcp: McpMountManager;
  readonly #probe: (input: ISquidProbeInput) => Promise<ISquidProbeResult>;

  #spaces: ISquidSpace[] = [];
  #serverVersion: string | undefined;
  #agentContractVersion: number | undefined;
  #lastError: IApiError | undefined;
  #mountedSource: CredentialSource | undefined;
  #disposed = false;
  #generation = 0;
  #queue: Promise<void> = Promise.resolve();

  constructor(options: ISquidConnectionServiceOptions) {
    this.#config = options.config;
    this.#vault = options.vault;
    this.#mcp = options.mcp;
    this.#probe = options.probe ?? probeSquidConnection;
  }

  start(): Promise<void> {
    return this.enqueue(async () => {
      if (this.#disposed) return;
      await this.restoreAndMountLocked();
    });
  }

  onCredentialStoreAttached(): Promise<void> {
    return this.enqueue(async () => {
      if (this.#disposed) return;
      if (this.#mcp.mounted) {
        if (this.#mountedSource === CREDENTIAL_SOURCE.STORED) return;
        const storedState = await readConnectionState(this.#config.dataDir);
        if (storedState === undefined) return;
      }
      await this.restoreAndMountLocked();
    });
  }

  stop(): Promise<void> {
    this.#disposed = true;
    this.#generation += 1;
    return this.enqueue(async () => {
      await this.unmountTarget();
    });
  }

  status(): Promise<IConnectionStatus> {
    return this.enqueue(() => this.readStatusLocked());
  }

  connect(input: IConnectInput): Promise<IConnectionStatus> {
    return this.enqueue(async () => {
      const baseUrl = normalizeAndValidateUrl(input.baseUrl);
      const apiKey = input.apiKey.trim();
      if (apiKey.length === 0) {
        throw new SquidServiceError("missing_api_key", "Squid API key is required.", 400);
      }

      const requestedSpaceId = parseOptionalSpaceId(input.defaultSpaceId);
      const probed = await this.#probe({
        baseUrl,
        apiKey,
        ...(requestedSpaceId === undefined ? {} : { defaultSpaceId: requestedSpaceId })
      });

      const previousState = await readConnectionState(this.#config.dataDir);
      const previousSecret =
        previousState !== undefined && previousState.credentialRecord === true
          ? await this.#vault.read(previousState).catch(() => undefined)
          : undefined;
      const reference = await this.#vault.save({ baseUrl, apiKey });

      const effectiveSpaceId = requestedSpaceId ?? probed.defaultSpaceId;
      const nextState: IStoredConnectionState = {
        version: 1,
        baseUrl,
        ...(effectiveSpaceId === undefined ? {} : { defaultSpaceId: effectiveSpaceId }),
        ...reference,
        updatedAt: new Date().toISOString()
      };

      try {
        await writeConnectionState(this.#config.dataDir, nextState);
      } catch (error) {
        if (
          "credentialRecord" in reference &&
          previousState?.credentialRecord === true &&
          previousSecret !== undefined
        ) {
          await this.#vault.save(previousSecret).catch(() => undefined);
        } else {
          await this.#vault.delete(reference).catch(() => undefined);
        }
        throw error;
      }

      // Clean up any replaced Keychain entry after the new state is safely persisted.
      if (
        previousState?.keychainRef !== undefined &&
        previousState.keychainRef !== nextState.keychainRef
      ) {
        await this.#vault.delete({ keychainRef: previousState.keychainRef }).catch(() => undefined);
      }

      this.#generation += 1;
      this.applyProbeResult(probed);
      this.#lastError = undefined;

      if (!this.#disposed) {
        await this.mountTarget(CREDENTIAL_SOURCE.STORED, {
          baseUrl,
          apiKey,
          ...(effectiveSpaceId === undefined ? {} : { defaultSpaceId: effectiveSpaceId })
        });
      }

      return this.buildStatus({
        connected: true,
        baseUrl,
        ...(effectiveSpaceId === undefined ? {} : { defaultSpaceId: effectiveSpaceId }),
        credentialSource: CREDENTIAL_SOURCE.STORED
      });
    });
  }

  testConnection(): Promise<IConnectionStatus> {
    return this.enqueue(async () => {
      const active = await this.resolveActiveCredentials({ updateError: true });
      if (active === undefined) {
        throw new SquidServiceError("not_connected", "Squid is not configured yet.", 400);
      }

      this.#generation += 1;
      try {
        const probed = await this.#probe({
          baseUrl: active.baseUrl,
          apiKey: active.apiKey,
          ...(active.defaultSpaceId === undefined ? {} : { defaultSpaceId: active.defaultSpaceId })
        });
        this.applyProbeResult(probed);
        if (this.#lastError?.code !== "mcp_mount_failed") {
          this.#lastError = undefined;
        }
      } catch (error) {
        this.#lastError = toApiError(error);
        throw error;
      }

      return this.buildStatus({
        connected: true,
        baseUrl: active.baseUrl,
        ...(active.defaultSpaceId === undefined ? {} : { defaultSpaceId: active.defaultSpaceId }),
        credentialSource: active.source
      });
    });
  }

  switchSpace(input: ISwitchSpaceInput): Promise<IConnectionStatus> {
    return this.enqueue(async () => {
      const active = await this.resolveActiveCredentials({ updateError: true });
      if (active === undefined) {
        throw new SquidServiceError("not_connected", "Squid is not configured yet.", 400);
      }
      if (active.source !== CREDENTIAL_SOURCE.STORED || active.storedState === undefined) {
        throw new SquidServiceError(
          "managed_by_environment",
          "Connection is managed by host config or environment variables. Save a new connection to override.",
          409
        );
      }

      const nextSpaceId = input.spaceId === null ? undefined : parseRequiredSpaceId(input.spaceId);
      const nextState: IStoredConnectionState = {
        version: 1,
        baseUrl: active.storedState.baseUrl,
        ...(nextSpaceId === undefined ? {} : { defaultSpaceId: nextSpaceId }),
        ...(active.storedState.keychainRef === undefined
          ? {}
          : { keychainRef: active.storedState.keychainRef }),
        ...(active.storedState.credentialRecord === true ? { credentialRecord: true } : {}),
        updatedAt: new Date().toISOString()
      };

      await writeConnectionState(this.#config.dataDir, nextState);
      this.#generation += 1;
      this.#lastError = undefined;

      if (!this.#disposed) {
        await this.mountTarget(CREDENTIAL_SOURCE.STORED, {
          baseUrl: active.baseUrl,
          apiKey: active.apiKey,
          ...(nextSpaceId === undefined ? {} : { defaultSpaceId: nextSpaceId })
        });
      }

      return this.buildStatus({
        connected: true,
        baseUrl: active.baseUrl,
        ...(nextSpaceId === undefined ? {} : { defaultSpaceId: nextSpaceId }),
        credentialSource: CREDENTIAL_SOURCE.STORED
      });
    });
  }

  disconnect(): Promise<IConnectionStatus> {
    return this.enqueue(async () => {
      const storedState = await readConnectionState(this.#config.dataDir);
      if (storedState === undefined) {
        const fallback = this.resolveFallbackCredentials();
        if (fallback !== undefined) {
          throw new SquidServiceError(
            "managed_by_environment",
            "Connection is managed by host config or environment variables and cannot be disconnected from settings.",
            409
          );
        }
        await this.unmountTarget();
        this.#generation += 1;
        this.clearRuntimeCache();
        return this.readStatusLocked();
      }

      await this.#vault.delete(storedState);
      await deleteConnectionState(this.#config.dataDir);
      await this.unmountTarget();
      this.#generation += 1;
      this.clearRuntimeCache();

      // If a fallback exists after clearing stored credentials, restore it.
      const fallback = this.resolveFallbackCredentials();
      if (fallback !== undefined && !this.#disposed) {
        await this.mountTarget(fallback.source, {
          baseUrl: fallback.baseUrl,
          apiKey: fallback.apiKey,
          ...(fallback.defaultSpaceId === undefined
            ? {}
            : { defaultSpaceId: fallback.defaultSpaceId })
        });
      }

      return this.readStatusLocked();
    });
  }

  private async readStatusLocked(): Promise<IConnectionStatus> {
    const active = await this.resolveActiveCredentials({ updateError: false });
    if (active === undefined) {
      return this.buildStatus({
        connected: false,
        credentialSource: CREDENTIAL_SOURCE.NONE,
        ...(this.#config.defaultBaseUrl.length > 0
          ? { baseUrl: this.#config.defaultBaseUrl }
          : {})
      });
    }

    return this.buildStatus({
      connected: true,
      baseUrl: active.baseUrl,
      ...(active.defaultSpaceId === undefined ? {} : { defaultSpaceId: active.defaultSpaceId }),
      credentialSource: active.source
    });
  }

  private async mountTarget(
    source: CredentialSource,
    target: { baseUrl: string; apiKey: string; defaultSpaceId?: number }
  ): Promise<boolean> {
    const mounted = await this.#mcp.mount(target);
    if (mounted) {
      this.#mountedSource = source;
      if (this.#lastError?.code === "mcp_mount_failed") {
        this.#lastError = undefined;
      }
      return true;
    }
    this.#mountedSource = undefined;
    this.#lastError = {
      code: "mcp_mount_failed",
      message: "Failed to mount Squid MCP client in host."
    };
    return false;
  }

  private async unmountTarget(): Promise<void> {
    await this.#mcp.unmount();
    this.#mountedSource = undefined;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(operation, operation);
    this.#queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async restoreAndMountLocked(): Promise<void> {
    const active = await this.resolveActiveCredentials({ updateError: true });
    if (active === undefined || this.#disposed) return;

    const gen = ++this.#generation;
    await this.mountTarget(active.source, {
      baseUrl: active.baseUrl,
      apiKey: active.apiKey,
      ...(active.defaultSpaceId === undefined ? {} : { defaultSpaceId: active.defaultSpaceId })
    });

    // Populate UI metadata (spaces/version) in the background so plugin startup
    // only waits for MCP tool registration and never blocks on a second round-trip.
    void this.#probe({
      baseUrl: active.baseUrl,
      apiKey: active.apiKey,
      ...(active.defaultSpaceId === undefined ? {} : { defaultSpaceId: active.defaultSpaceId })
    }).then(
      (probed) => {
        if (this.#disposed || this.#generation !== gen) return;
        this.applyProbeResult(probed);
        if (this.#lastError?.code !== "mcp_mount_failed") {
          this.#lastError = undefined;
        }
      },
      (error: unknown) => {
        if (this.#disposed || this.#generation !== gen) return;
        this.#lastError = toApiError(error);
      }
    );
  }

  private async resolveActiveCredentials(options: {
    updateError: boolean;
  }): Promise<IActiveCredentials | undefined> {
    const storedState = await readConnectionState(this.#config.dataDir);
    if (storedState !== undefined) {
      try {
        const secret = await this.#vault.read(storedState);
        if (secret !== undefined) {
          if (
            options.updateError &&
            (this.#lastError?.code === "credential_store_unavailable" ||
              this.#lastError?.code === "credential_missing")
          ) {
            this.#lastError = undefined;
          }
          return {
            source: CREDENTIAL_SOURCE.STORED,
            baseUrl: storedState.baseUrl,
            apiKey: secret.apiKey,
            ...(storedState.defaultSpaceId === undefined
              ? {}
              : { defaultSpaceId: storedState.defaultSpaceId }),
            storedState
          };
        }
        if (options.updateError) {
          this.#lastError = {
            code: "credential_missing",
            message: "Saved Squid API key is no longer available in the credential store."
          };
        }
      } catch (error) {
        if (options.updateError) {
          this.#lastError = toApiError(error);
        }
      }
    }

    return this.resolveFallbackCredentials();
  }

  private resolveFallbackCredentials(): IActiveCredentials | undefined {
    if (this.#config.configFallback !== undefined) {
      return {
        source: CREDENTIAL_SOURCE.CONFIG,
        ...this.#config.configFallback
      };
    }
    if (this.#config.envFallback !== undefined) {
      return {
        source: CREDENTIAL_SOURCE.ENV,
        ...this.#config.envFallback
      };
    }
    return undefined;
  }

  private applyProbeResult(probed: ISquidProbeResult): void {
    this.#spaces = probed.spaces;
    this.#serverVersion = probed.serverVersion;
    this.#agentContractVersion = probed.agentContractVersion;
  }

  private clearRuntimeCache(): void {
    this.#spaces = [];
    this.#serverVersion = undefined;
    this.#agentContractVersion = undefined;
    this.#lastError = undefined;
  }

  private buildStatus(partial: {
    connected: boolean;
    baseUrl?: string;
    defaultSpaceId?: number;
    credentialSource: CredentialSource;
  }): IConnectionStatus {
    return {
      connected: partial.connected,
      ...(partial.baseUrl === undefined ? {} : { baseUrl: partial.baseUrl }),
      ...(partial.defaultSpaceId === undefined ? {} : { defaultSpaceId: partial.defaultSpaceId }),
      spaces: this.#spaces,
      ...(this.#serverVersion === undefined ? {} : { serverVersion: this.#serverVersion }),
      ...(this.#agentContractVersion === undefined
        ? {}
        : { agentContractVersion: this.#agentContractVersion }),
      credentialSource: partial.credentialSource,
      mcpMounted: this.#mcp.mounted,
      storage: this.#vault.storageBackend,
      keychainAvailable: this.#vault.keychainAvailable,
      credentialStoreAvailable: this.#vault.credentialStoreAvailable,
      ...(this.#lastError === undefined ? {} : { error: this.#lastError })
    };
  }
}

function normalizeAndValidateUrl(value: string): string {
  try {
    return validateBaseUrl(value);
  } catch (error) {
    if (error instanceof ConfigError) {
      throw new SquidServiceError(error.code, error.message, error.status);
    }
    throw error;
  }
}

function parseOptionalSpaceId(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  return parseRequiredSpaceId(value);
}

function parseRequiredSpaceId(value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new SquidServiceError("invalid_space_id", "Space ID must be a positive integer.", 400);
  }
  return value;
}

export function toApiError(error: unknown): IApiError {
  if (
    error instanceof SquidServiceError ||
    error instanceof SquidProbeError ||
    error instanceof CredentialError ||
    error instanceof ConfigError
  ) {
    return { code: error.code, message: error.message };
  }
  return {
    code: "internal_error",
    message: error instanceof Error ? error.message : String(error)
  };
}
