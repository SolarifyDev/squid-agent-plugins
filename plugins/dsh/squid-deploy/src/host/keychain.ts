import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

export const KEYCHAIN_SERVICE = "squid-deploy";
export const MAX_SECRET_BASE64_BYTES = 3_800;

const SECURITY_BIN = "/usr/bin/security";
const SECURITY_TIMEOUT_MS = 60_000;
const CLEANUP_TIMEOUT_MS = 10_000;
const ITEM_NOT_FOUND_EXIT_CODE = 44;

export class KeychainError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "KeychainError";
    this.code = code;
  }
}

export function isKeychainAvailable(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin";
}

export async function saveSecret(secret: string): Promise<string> {
  assertKeychainAvailable();

  const encoded = Buffer.from(secret, "utf8").toString("base64");
  if (Buffer.byteLength(encoded, "utf8") > MAX_SECRET_BASE64_BYTES) {
    throw new KeychainError(
      "keychain_value_too_large",
      `The credential exceeds the macOS Keychain limit of ${MAX_SECRET_BASE64_BYTES} base64 bytes.`
    );
  }

  const ref = randomBytes(24).toString("hex");
  const script =
    `add-generic-password -a ${quoteArgument(ref)} -s ${quoteArgument(KEYCHAIN_SERVICE)} ` +
    `-w ${quoteArgument(encoded)}\n`;

  try {
    const result = await runSecurity(["-i", "-q"], script);
    if (result.code !== 0) {
      throw new KeychainError(
        "keychain_write_failed",
        "Unable to save the API key to the macOS Keychain. Unlock the login keychain and retry."
      );
    }

    const readBack = await readSecret(ref);
    if (readBack !== secret) {
      throw new KeychainError(
        "keychain_verify_failed",
        "The macOS Keychain write could not be verified. Unlock the login keychain and retry."
      );
    }
    return ref;
  } catch (error) {
    await deleteSecret(ref, CLEANUP_TIMEOUT_MS).catch(() => undefined);
    throw normalizeKeychainError(error);
  }
}

export async function readSecret(ref: string): Promise<string | undefined> {
  assertKeychainAvailable();
  if (ref.length === 0) return undefined;

  const result = await runSecurity([
    "find-generic-password",
    "-a",
    ref,
    "-s",
    KEYCHAIN_SERVICE,
    "-w"
  ]);
  if (result.code !== 0) {
    if (result.code === ITEM_NOT_FOUND_EXIT_CODE) return undefined;
    throw new KeychainError(
      "keychain_read_failed",
      "Unable to read the API key from the macOS Keychain. Unlock the login keychain and retry."
    );
  }

  const raw = result.stdout.trim();
  if (raw.length === 0) return undefined;
  const decoded = Buffer.from(raw, "base64");
  return decoded.toString("base64") === raw ? decoded.toString("utf8") : raw;
}

export async function deleteSecret(ref: string, timeoutMs = SECURITY_TIMEOUT_MS): Promise<void> {
  if (!isKeychainAvailable() || ref.length === 0) return;

  const result = await runSecurity(
    ["delete-generic-password", "-a", ref, "-s", KEYCHAIN_SERVICE],
    undefined,
    timeoutMs
  );
  if (result.code !== 0 && result.code !== ITEM_NOT_FOUND_EXIT_CODE) {
    throw new KeychainError(
      "keychain_delete_failed",
      "Unable to delete the API key from the macOS Keychain."
    );
  }
}

function assertKeychainAvailable(): void {
  if (!isKeychainAvailable()) {
    throw new KeychainError("keychain_unavailable", "macOS Keychain is only available on darwin.");
  }
}

function normalizeKeychainError(error: unknown): KeychainError {
  if (error instanceof KeychainError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new KeychainError("keychain_error", message);
}

function quoteArgument(value: string): string {
  return `"${value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`;
}

interface ISecurityResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runSecurity(
  args: string[],
  stdinText?: string,
  timeoutMs = SECURITY_TIMEOUT_MS
): Promise<ISecurityResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(SECURITY_BIN, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new KeychainError("keychain_timeout", "macOS Keychain operation timed out."));
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new KeychainError("keychain_spawn_failed", error.message));
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });

    if (stdinText !== undefined) {
      child.stdin.write(stdinText);
    }
    child.stdin.end();
  });
}
