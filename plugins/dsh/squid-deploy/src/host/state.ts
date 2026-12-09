import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

const STATE_FILE_NAME = "connection.json";

export interface IStoredConnectionState {
  version: 1;
  baseUrl: string;
  defaultSpaceId?: number;
  keychainRef?: string;
  credentialRecord?: boolean;
  updatedAt: string;
}

export async function readConnectionState(
  dataDir: string
): Promise<IStoredConnectionState | undefined> {
  const filePath = join(dataDir, STATE_FILE_NAME);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    return parseConnectionState(parsed);
  } catch {
    return undefined;
  }
}

export async function writeConnectionState(
  dataDir: string,
  state: IStoredConnectionState
): Promise<void> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const target = join(dataDir, STATE_FILE_NAME);
  const temp = join(dataDir, `.${STATE_FILE_NAME}.${randomBytes(8).toString("hex")}.tmp`);

  // Explicitly pick allowed metadata fields so an API key can never slip into connection.json.
  const sanitized: IStoredConnectionState = {
    version: 1,
    baseUrl: state.baseUrl,
    ...(state.defaultSpaceId === undefined ? {} : { defaultSpaceId: state.defaultSpaceId }),
    ...(state.keychainRef === undefined ? {} : { keychainRef: state.keychainRef }),
    ...(state.credentialRecord === true ? { credentialRecord: true } : {}),
    updatedAt: state.updatedAt
  };

  await writeFile(temp, `${JSON.stringify(sanitized, null, 2)}\n`, { mode: 0o600 });
  if (process.platform !== "win32") {
    await chmod(temp, 0o600);
  }
  await rename(temp, target);
}

export async function deleteConnectionState(dataDir: string): Promise<void> {
  const target = join(dataDir, STATE_FILE_NAME);
  await rm(target, { force: true });
}

function parseConnectionState(value: unknown): IStoredConnectionState | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const obj = value as Record<string, unknown>;
  if (obj.version !== 1 || typeof obj.baseUrl !== "string" || typeof obj.updatedAt !== "string") {
    return undefined;
  }

  const defaultSpaceId =
    typeof obj.defaultSpaceId === "number" &&
    Number.isInteger(obj.defaultSpaceId) &&
    obj.defaultSpaceId > 0
      ? obj.defaultSpaceId
      : undefined;
  const keychainRef =
    typeof obj.keychainRef === "string" && obj.keychainRef.length > 0
      ? obj.keychainRef
      : undefined;
  const credentialRecord = obj.credentialRecord === true ? true : undefined;

  return {
    version: 1,
    baseUrl: obj.baseUrl,
    ...(defaultSpaceId === undefined ? {} : { defaultSpaceId }),
    ...(keychainRef === undefined ? {} : { keychainRef }),
    ...(credentialRecord === undefined ? {} : { credentialRecord }),
    updatedAt: obj.updatedAt
  };
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}
