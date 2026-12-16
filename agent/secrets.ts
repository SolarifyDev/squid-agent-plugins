// Where the runner token lives: the OS keychain (macOS `security`, Windows Credential Manager, Linux `secret-tool`),
// otherwise a file readable only by the person, as the MCP bridge does. A secret is never an argument of a command, where every other
// process of the same computer can read it: each tool is given it on stdin, and the one that cannot take it that way is not used.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { ensurePrivate, writePrivateFile } from "../bridge/forwarding.ts";

export type ExecResult = { code: number | null; stdout: string; stderr: string };
export type Exec = (command: string, args: string[], stdin?: string) => Promise<ExecResult>;
export type Where = { kind: "keychain" | "file"; note?: string };
export type TokenStore = {
  save: (account: string, token: string) => Promise<Where>;
  load: (account: string) => Promise<{ token: string; where: Where["kind"] } | undefined>;
  remove: (account: string) => Promise<void>;
};
type Keychain = { save: (account: string, token: string) => Promise<void>; load: (account: string) => Promise<string | undefined>; remove: (account: string) => Promise<void> };

const service = "squid-agent";
const label = "Squid agent runner token";

export const execFile: Exec = (command, args, stdin) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.stdin.on("error", () => {});
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin ?? "");
  });

async function succeeds(exec: Exec, command: string, args: string[], stdin?: string): Promise<ExecResult> {
  const result = await exec(command, args, stdin);
  if (result.code !== 0) throw new Error(`${command} failed`);
  return result;
}

// ── macOS ────────────────────────────────────────────────────────────

const quoted = (value: string) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

// `security -i` reads its commands from stdin, so the token is never one of its arguments (as it would be with `add-generic-password -w <token>`).
function macKeychain(exec: Exec): Keychain {
  return {
    save: async (account, token) => void (await succeeds(exec, "security", ["-i"], `add-generic-password -a ${quoted(account)} -s ${quoted(service)} -w ${quoted(token)} -U\n`)),
    load: async (account) => {
      const result = await exec("security", ["find-generic-password", "-a", account, "-s", service, "-w"]);
      return result.code === 0 ? result.stdout.replace(/\r?\n$/, "") : undefined;
    },
    remove: async (account) => void (await exec("security", ["delete-generic-password", "-a", account, "-s", service]))
  };
}

// ── Linux ────────────────────────────────────────────────────────────

function linuxKeychain(exec: Exec): Keychain {
  const attributes = (account: string) => ["service", service, "account", account];

  return {
    save: async (account, token) => void (await succeeds(exec, "secret-tool", ["store", `--label=${label}`, ...attributes(account)], token)),
    load: async (account) => {
      const result = await exec("secret-tool", ["lookup", ...attributes(account)]);
      return result.code === 0 && result.stdout ? result.stdout.replace(/\r?\n$/, "") : undefined;
    },
    remove: async (account) => void (await exec("secret-tool", ["clear", ...attributes(account)]))
  };
}

// ── Windows ──────────────────────────────────────────────────────────

const credentialApi = `
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class SquidCredential {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct CREDENTIAL { public int Flags; public int Type; public string TargetName; public string Comment; public long LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist; public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName; }
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CredWrite(ref CREDENTIAL credential, int flags);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CredRead(string target, int type, int flags, out IntPtr credential);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CredDelete(string target, int type, int flags);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr buffer);
  public static void Write(string target, string secret) {
    byte[] blob = Encoding.Unicode.GetBytes(secret);
    CREDENTIAL c = new CREDENTIAL(); c.Type = 1; c.TargetName = target; c.UserName = "squid-agent"; c.Persist = 2; c.CredentialBlobSize = blob.Length;
    c.CredentialBlob = Marshal.AllocHGlobal(blob.Length); Marshal.Copy(blob, 0, c.CredentialBlob, blob.Length);
    try { if (!CredWrite(ref c, 0)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()); } finally { Marshal.FreeHGlobal(c.CredentialBlob); }
  }
  public static string Read(string target) {
    IntPtr p; if (!CredRead(target, 1, 0, out p)) return null;
    try { CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL)); return Encoding.Unicode.GetString(ManagedBlob(c)); } finally { CredFree(p); }
  }
  static byte[] ManagedBlob(CREDENTIAL c) { byte[] b = new byte[c.CredentialBlobSize]; Marshal.Copy(c.CredentialBlob, b, 0, b.Length); return b; }
  public static void Delete(string target) { CredDelete(target, 1, 0); }
}
'@
`;

const psString = (value: string) => `'${value.replace(/'/g, "''")}'`;

// The script is passed encoded and the token on stdin, so neither the token nor a readable script is on the command line.
function powershell(exec: Exec, body: string, stdin?: string): Promise<ExecResult> {
  const script = `$ErrorActionPreference = 'Stop'\n${credentialApi}\n${body}`;
  const encoded = Buffer.from(script, "utf16le").toString("base64");

  return exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], stdin);
}

function windowsKeychain(exec: Exec): Keychain {
  const target = (account: string) => psString(`${service}:${account}`);

  return {
    save: async (account, token) => {
      const result = await powershell(exec, `[SquidCredential]::Write(${target(account)}, [Console]::In.ReadLine())`, `${token}\n`);
      if (result.code !== 0) throw new Error("Credential Manager failed");
    },
    load: async (account) => {
      const result = await powershell(exec, `$v = [SquidCredential]::Read(${target(account)}); if ($v) { [Console]::Out.WriteLine($v) } else { exit 1 }`);
      return result.code === 0 ? result.stdout.replace(/\r?\n$/, "") : undefined;
    },
    remove: async (account) => void (await powershell(exec, `[SquidCredential]::Delete(${target(account)})`))
  };
}

// ── File ─────────────────────────────────────────────────────────────

function fileStore(dataDir: string) {
  const path = join(dataDir, "credentials.json");

  const read = (): Record<string, string> => {
    if (!existsSync(path)) return {};

    ensurePrivate(path);
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
  };

  return {
    save: (account: string, token: string) => writePrivateFile(path, `${JSON.stringify({ ...read(), [account]: token }, null, 2)}\n`),
    load: (account: string) => read()[account],
    remove: (account: string) => {
      const { [account]: removed, ...rest } = read();
      if (removed !== undefined) writePrivateFile(path, `${JSON.stringify(rest, null, 2)}\n`);
    }
  };
}

// ── Store ────────────────────────────────────────────────────────────

function keychainFor(platform: NodeJS.Platform, exec: Exec): Keychain | undefined {
  if (platform === "darwin") return macKeychain(exec);
  if (platform === "win32") return windowsKeychain(exec);
  if (platform === "linux") return linuxKeychain(exec);

  return undefined;
}

// A keychain counts only if the token can be read back out of it.
async function tryKeychain(keychain: Keychain | undefined, account: string, token: string): Promise<boolean> {
  if (!keychain) return false;

  try {
    await keychain.save(account, token);
    return (await keychain.load(account)) === token;
  } catch {
    return false;
  }
}

const fileNote = (platform: NodeJS.Platform) => (platform === "win32" ? "No usable Credential Manager; the token is in a file in your user profile." : "No usable keychain; the token is in a file only you can read.");

export function createTokenStore(options: { dataDir: string; platform?: NodeJS.Platform; exec?: Exec }): TokenStore {
  const platform = options.platform ?? process.platform;
  const keychain = keychainFor(platform, options.exec ?? execFile);
  const file = fileStore(options.dataDir);

  const fromKeychain = async (account: string) => {
    try {
      return await keychain?.load(account);
    } catch {
      return undefined;
    }
  };

  return {
    async save(account, token) {
      if (await tryKeychain(keychain, account, token)) return { kind: "keychain" };

      await keychain?.remove(account).catch(() => {});
      file.save(account, token);
      return { kind: "file", note: fileNote(platform) };
    },

    async load(account) {
      const stored = await fromKeychain(account);
      if (stored) return { token: stored, where: "keychain" };

      const inFile = file.load(account);
      return inFile ? { token: inFile, where: "file" } : undefined;
    },

    async remove(account) {
      try {
        await keychain?.remove(account);
      } catch {
        // No keychain tool: nothing there to remove.
      }

      file.remove(account);
    }
  };
}
