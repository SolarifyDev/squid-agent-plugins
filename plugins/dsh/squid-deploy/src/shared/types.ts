export interface ISquidSpacePolicy {
  agentAccess?: string;
}

export interface ISquidSpace {
  id: number;
  name: string;
  slug?: string;
  policy?: ISquidSpacePolicy;
}

export interface IApiError {
  code: string;
  message: string;
}

export const CREDENTIAL_SOURCE = {
  STORED: "stored",
  CONFIG: "config",
  ENV: "env",
  NONE: "none"
} as const;

export type CredentialSource = (typeof CREDENTIAL_SOURCE)[keyof typeof CREDENTIAL_SOURCE];

export const STORAGE_BACKEND = {
  KEYCHAIN: "keychain",
  CREDENTIALS: "credentials",
  UNAVAILABLE: "unavailable"
} as const;

export type StorageBackend = (typeof STORAGE_BACKEND)[keyof typeof STORAGE_BACKEND];

export interface IConnectionStatus {
  connected: boolean;
  baseUrl?: string;
  defaultSpaceId?: number;
  spaces: ISquidSpace[];
  serverVersion?: string;
  agentContractVersion?: number;
  credentialSource: CredentialSource;
  mcpMounted: boolean;
  storage: StorageBackend;
  keychainAvailable: boolean;
  credentialStoreAvailable: boolean;
  error?: IApiError;
}

export interface IConnectInput {
  baseUrl: string;
  apiKey: string;
  defaultSpaceId?: number;
}

export interface ISwitchSpaceInput {
  spaceId: number | null;
}
