import { STORAGE_BACKEND, type StorageBackend } from "../shared/types.ts";
import { normalizeBaseUrl } from "./config.ts";
import type { ICredentialProviderLike } from "./context.ts";
import {
  deleteSecret,
  isKeychainAvailable,
  KeychainError,
  readSecret,
  saveSecret
} from "./keychain.ts";

const CREDENTIAL_RECORD_KEY = "squid-deploy/api-key";

export interface ISquidSecretMaterial {
  baseUrl: string;
  apiKey: string;
}

export interface IStoredCredentialRef {
  keychainRef?: string;
  credentialRecord?: boolean;
}

export type SecretReference = { keychainRef: string } | { credentialRecord: true };

export interface IKeychainAdapter {
  isAvailable(): boolean;
  saveSecret(secret: string): Promise<string>;
  readSecret(ref: string): Promise<string | undefined>;
  deleteSecret(ref: string): Promise<void>;
}

const DEFAULT_KEYCHAIN_ADAPTER: IKeychainAdapter = {
  isAvailable: () => isKeychainAvailable(),
  saveSecret,
  readSecret,
  deleteSecret
};

export class CredentialError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 503) {
    super(message);
    this.name = "CredentialError";
    this.code = code;
    this.status = status;
  }
}

/**
 * Stores only the Squid API key material. Metadata files never receive the key;
 * they keep either a macOS Keychain reference or a DSH credential record marker.
 */
export class CredentialVault {
  readonly #keychain: IKeychainAdapter;
  #provider: ICredentialProviderLike | undefined;

  constructor(keychain: IKeychainAdapter = DEFAULT_KEYCHAIN_ADAPTER) {
    this.#keychain = keychain;
  }

  attachProvider(value: unknown): boolean {
    if (!isCredentialProvider(value)) return false;
    this.#provider = value;
    return true;
  }

  detachProvider(value: unknown): void {
    if (this.#provider === value) this.#provider = undefined;
  }

  get keychainAvailable(): boolean {
    return this.#keychain.isAvailable();
  }

  get credentialStoreAvailable(): boolean {
    return !this.keychainAvailable && this.#provider !== undefined;
  }

  get storageBackend(): StorageBackend {
    if (this.keychainAvailable) return STORAGE_BACKEND.KEYCHAIN;
    if (this.#provider !== undefined) return STORAGE_BACKEND.CREDENTIALS;
    return STORAGE_BACKEND.UNAVAILABLE;
  }

  async save(material: ISquidSecretMaterial): Promise<SecretReference> {
    const normalized: ISquidSecretMaterial = {
      baseUrl: normalizeBaseUrl(material.baseUrl),
      apiKey: material.apiKey
    };

    if (this.keychainAvailable) {
      try {
        return { keychainRef: await this.#keychain.saveSecret(JSON.stringify(normalized)) };
      } catch (error) {
        throw toCredentialError(error);
      }
    }

    const provider = this.requireProvider();
    try {
      await provider.modifyRecord(CREDENTIAL_RECORD_KEY, async () => ({
        kind: "grant",
        payload: normalized
      }));
      return { credentialRecord: true };
    } catch (error) {
      throw toCredentialError(error);
    }
  }

  async read(reference: IStoredCredentialRef): Promise<ISquidSecretMaterial | undefined> {
    if (this.keychainAvailable) {
      const ref = reference.keychainRef;
      if (ref === undefined || ref.length === 0) return undefined;
      try {
        const text = await this.#keychain.readSecret(ref);
        return text === undefined ? undefined : parseStoredText(text);
      } catch (error) {
        throw toCredentialError(error);
      }
    }

    if (reference.keychainRef !== undefined && reference.credentialRecord !== true) {
      return undefined;
    }
    if (reference.credentialRecord !== true && this.#provider === undefined) return undefined;

    const provider = this.requireProvider();
    try {
      const record = await provider.readRecord(CREDENTIAL_RECORD_KEY);
      return record === undefined ? undefined : parseStoredRecord(record);
    } catch (error) {
      throw toCredentialError(error);
    }
  }

  async delete(reference: IStoredCredentialRef): Promise<void> {
    if (this.keychainAvailable) {
      const ref = reference.keychainRef;
      if (ref === undefined || ref.length === 0) return;
      try {
        await this.#keychain.deleteSecret(ref);
      } catch (error) {
        throw toCredentialError(error);
      }
      return;
    }

    if (this.#provider === undefined) return;
    try {
      await this.#provider.deleteRecord(CREDENTIAL_RECORD_KEY);
    } catch (error) {
      throw toCredentialError(error);
    }
  }

  private requireProvider(): ICredentialProviderLike {
    if (this.#provider === undefined) {
      throw new CredentialError(
        "credential_store_unavailable",
        "No secure credential store is available on this host."
      );
    }
    return this.#provider;
  }
}

function isCredentialProvider(value: unknown): value is ICredentialProviderLike {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.readRecord === "function" &&
    typeof candidate.modifyRecord === "function" &&
    typeof candidate.deleteRecord === "function"
  );
}

function parseStoredText(text: string): ISquidSecretMaterial | undefined {
  try {
    return parseMaterial(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function parseStoredRecord(record: unknown): ISquidSecretMaterial | undefined {
  if (typeof record !== "object" || record === null) return undefined;
  const obj = record as Record<string, unknown>;
  return parseMaterial(obj.payload ?? obj);
}

function parseMaterial(value: unknown): ISquidSecretMaterial | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const obj = value as Record<string, unknown>;
  if (typeof obj.baseUrl !== "string" || typeof obj.apiKey !== "string") return undefined;
  const baseUrl = normalizeBaseUrl(obj.baseUrl);
  const apiKey = obj.apiKey.trim();
  if (baseUrl.length === 0 || apiKey.length === 0) return undefined;
  return { baseUrl, apiKey };
}

function toCredentialError(error: unknown): CredentialError {
  if (error instanceof CredentialError) return error;
  if (error instanceof KeychainError) {
    return new CredentialError(error.code, error.message, 503);
  }
  const message = error instanceof Error ? error.message : String(error);
  return new CredentialError("credential_store_error", message, 503);
}
