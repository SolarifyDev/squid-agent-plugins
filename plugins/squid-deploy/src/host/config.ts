import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const PLUGIN_DIRECTORY_NAME = "squid-deploy";
const HOME_PATHS_MODULE = ["@deepseek-ai", "dsh-home-paths"].join("/");

export class ConfigError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "ConfigError";
    this.code = code;
    this.status = status;
  }
}

export interface IHostConfig {
  /** Default Squid base URL (for example http://localhost:5000, no trailing /mcp). */
  baseUrl?: string;
  /** Optional static API key for headless/config-managed DSH deployments. */
  apiKey?: string;
  /** Optional default Space ID (positive integer). */
  defaultSpaceId?: number;
  /** Optional explicit plugin data directory override. */
  dataDir?: string;
  /** Register the bundled `squid` skill on `ctx.skills`; defaults to true. */
  skills?: boolean;
}

export interface IFallbackCredentials {
  baseUrl: string;
  apiKey: string;
  defaultSpaceId?: number;
}

export interface IResolvedHostConfig {
  defaultBaseUrl: string;
  dataDir: string;
  skills: boolean;
  configFallback?: IFallbackCredentials;
  envFallback?: IFallbackCredentials;
}

export function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/u, "").replace(/\/mcp$/iu, "").replace(/\/+$/u, "");
}

export function validateBaseUrl(value: string): string {
  const normalized = normalizeBaseUrl(value);
  if (normalized.length === 0) {
    throw new ConfigError("invalid_url", "Squid URL is required.");
  }

  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new ConfigError("invalid_url", "Squid URL must be a valid http(s) URL.");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError("invalid_url", "Squid URL must start with http:// or https://.");
  }

  return normalized;
}

export function resolveDataDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDirectory: string = homedir()
): string {
  const configured = nonEmpty(env.DSH_HOME);
  const platformHome =
    configured === undefined
      ? join(homeDirectory, ".dsh")
      : expandHome(configured, homeDirectory);
  return join(platformHome, "plugins", PLUGIN_DIRECTORY_NAME);
}

/**
 * Resolve the plugin data directory using the host's `@deepseek-ai/dsh-home-paths`
 * helper when available so any DSH distribution stores state under its own home
 * directory, falling back to `DSH_HOME` / `~/.dsh` outside a host runtime.
 */
export async function resolveHostDataDir(
  explicitDataDir?: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDirectory: string = homedir(),
  loadHomePaths: () => Promise<unknown> = () => import(HOME_PATHS_MODULE)
): Promise<string> {
  const explicit = nonEmpty(explicitDataDir);
  if (explicit !== undefined) {
    return expandHome(explicit, homeDirectory);
  }

  try {
    const mod = await loadHomePaths();
    if (typeof mod === "object" && mod !== null) {
      const record = mod as Record<string, unknown>;
      if (typeof record.dshHomePath === "function") {
        const resolved = (record.dshHomePath as (...segments: string[]) => unknown)(
          "plugins",
          PLUGIN_DIRECTORY_NAME
        );
        if (typeof resolved === "string" && resolved.trim().length > 0) {
          return resolved;
        }
      }
      if (typeof record.resolveDshHome === "function") {
        const home = (record.resolveDshHome as () => unknown)();
        if (typeof home === "string" && home.trim().length > 0) {
          return join(home, "plugins", PLUGIN_DIRECTORY_NAME);
        }
      }
    }
  } catch {
    // Fall back to DSH_HOME / ~/.dsh when host home-paths module is absent.
  }

  return resolveDataDir(env, homeDirectory);
}

export function resolveHostConfig(
  config: IHostConfig = {},
  env: NodeJS.ProcessEnv = process.env,
  homeDirectory: string = homedir()
): IResolvedHostConfig {
  const configBaseUrl = nonEmpty(config.baseUrl);
  const configApiKey = nonEmpty(config.apiKey);
  const configSpaceId = parsePositiveInt(config.defaultSpaceId);
  const explicitDataDir = nonEmpty(config.dataDir);

  const envBaseUrl = nonEmpty(env.SQUID_URL);
  const envApiKey = nonEmpty(env.SQUID_API_KEY);
  const envSpaceId = parsePositiveInt(env.SQUID_SPACE_ID);

  const configFallback =
    configBaseUrl !== undefined && configApiKey !== undefined
      ? buildFallback(configBaseUrl, configApiKey, configSpaceId)
      : undefined;

  const envFallback =
    envBaseUrl !== undefined && envApiKey !== undefined
      ? buildFallback(envBaseUrl, envApiKey, envSpaceId)
      : undefined;

  const defaultBaseUrl = normalizeBaseUrl(configBaseUrl ?? envBaseUrl ?? "");

  return {
    defaultBaseUrl,
    dataDir:
      explicitDataDir === undefined
        ? resolveDataDir(env, homeDirectory)
        : expandHome(explicitDataDir, homeDirectory),
    skills: config.skills ?? true,
    ...(configFallback === undefined ? {} : { configFallback }),
    ...(envFallback === undefined ? {} : { envFallback })
  };
}

function buildFallback(
  rawUrl: string,
  apiKey: string,
  defaultSpaceId: number | undefined
): IFallbackCredentials | undefined {
  try {
    const baseUrl = validateBaseUrl(rawUrl);
    return {
      baseUrl,
      apiKey,
      ...(defaultSpaceId === undefined ? {} : { defaultSpaceId })
    };
  } catch {
    return undefined;
  }
}

function parsePositiveInt(value: number | string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const num = typeof value === "number" ? value : Number(value.trim());
  if (!Number.isInteger(num) || num <= 0) return undefined;
  return num;
}

function expandHome(value: string, homeDirectory: string): string {
  if (value === "~") return homeDirectory;
  if (value.startsWith("~/")) return join(homeDirectory, value.slice(2));
  return resolve(value);
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}
