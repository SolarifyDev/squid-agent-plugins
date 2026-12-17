// Rule 5: the harness starts with an environment built from this short list, not a copy of the person's.
// Anything else in their shell (cloud keys, tokens, SSH agent, NODE_OPTIONS) stays behind.

export const baseAllowList = [
  "PATH", "PATHEXT", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "TERM", "TZ", "TMPDIR", "TMP", "TEMP",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS",
  "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "USERNAME", "COMPUTERNAME",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS"
];

// `extra` is what one harness's own descriptor asks for (its own API key variable, for example).
export function harnessEnvironment(parent: Record<string, string | undefined>, extra: string[]): Record<string, string> {
  const allowed = new Set([...baseAllowList, ...extra].map((name) => name.toUpperCase()));
  const env: Record<string, string> = {};

  for (const [name, value] of Object.entries(parent)) {
    if (value === undefined) continue;
    if (allowed.has(name.toUpperCase()) || name.toUpperCase().startsWith("LC_")) env[name] = value;
  }

  return env;
}
