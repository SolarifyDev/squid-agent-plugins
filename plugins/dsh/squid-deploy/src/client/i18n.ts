import { useSyncExternalStore } from "react";
import type { IApiError } from "../shared/types.ts";

export type SupportedLocale = "zh" | "en";

export interface ILocaleSnapshotLike {
  readonly active: string;
  readonly revision?: number;
}

export interface ILocaleRuntimeLike {
  getSnapshot(): ILocaleSnapshotLike;
  subscribe(fn: () => void): () => void;
}

const MESSAGES = {
  zh: {
    sectionTitle: "Squid Deploy",
    sectionIntroDisconnected:
      "配置 Squid 服务器地址与 AI Agent API Key 后，宿主将自动挂载 Squid MCP 工具与 squid 技能。",
    sectionIntroConnected: "管理当前 Squid 部署服务器连接、默认 Space 与安全凭据。",
    loadingStatus: "正在读取连接状态…",
    statusConnected: "已连接",
    statusDisconnected: "未连接",
    statusMcpMounted: "MCP 已挂载",
    statusMcpUnmounted: "MCP 未挂载",
    statusManagedByEnv: "由环境变量托管",
    statusManagedByConfig: "由宿主配置托管",
    labelServerUrl: "Squid 服务器地址",
    placeholderServerUrl: "http://localhost:5000",
    hintServerUrl: "填写 Squid 基础地址，无需附带 /mcp。",
    labelApiKey: "AI Agent API Key",
    placeholderApiKey: "输入 Squid AI Agent API Key",
    hintApiKey:
      "在 Squid 的「My Profile & API Keys → New API Key」创建 AI agent 类型密钥。密钥仅存入系统安全凭据库，不会落明文到磁盘。",
    labelDefaultSpace: "默认 Space",
    labelDefaultSpaceId: "默认 Space ID",
    placeholderSpaceId: "留空表示不指定（例如 1）",
    optionNoDefaultSpace: "不指定默认 Space（由 Agent 按需选择）",
    spaceOptionUnknown: "Space #{id}",
    actionSaveSpace: "保存 Space",
    actionClearSpace: "清除",
    labelStorage: "凭据存储",
    storageKeychain: "macOS 系统钥匙串",
    storageCredentials: "宿主安全凭据库",
    storageUnavailable: "无可用安全凭据库",
    labelVersion: "服务端版本",
    labelContractVersion: "Agent 契约版本",
    actionConnect: "连接并保存",
    actionConnecting: "正在连接…",
    actionTest: "测试连接",
    actionTesting: "正在测试…",
    actionUpdateConfig: "更新配置",
    actionOverrideConfig: "覆盖为本地配置",
    actionCancel: "取消",
    actionDisconnect: "断开连接",
    actionDisconnecting: "正在断开…",
    noticeConnected: "已连接到 Squid 并挂载 MCP 工具。",
    noticeConnectedWithoutMcp: "已保存 Squid 连接，但 MCP 客户端挂载失败。",
    noticeTestPassed: "连接测试通过。",
    noticeSpaceUpdated: "默认 Space 已更新并重新挂载 MCP。",
    noticeSpaceUpdatedWithoutMcp: "默认 Space 已保存，但 MCP 重新挂载失败。",
    noticeDisconnected: "已断开 Squid 连接并清除本地凭据。",
    summaryLoading: "Squid Deploy · 正在读取连接状态…",
    summaryUnavailable: "Squid Deploy · 状态不可用",
    summaryConnected: "Squid Deploy · 已连接",
    summaryConnectedWithUrl: "Squid Deploy · 已连接 · {url}",
    summaryDisconnected: "Squid Deploy · 未连接",
    cardUnavailable: "无法读取 Squid Deploy 连接状态。",
    cardConfigureHint: "尚未配置。请在「设置 → Squid Deploy」中填写服务器地址与 API Key。",
    errUnauthorized: "Squid 拒绝了该 API Key（HTTP 401），请检查密钥是否有效。",
    errForbidden: "Squid 拒绝了该请求（HTTP 403），请检查密钥权限或来源限制。",
    errHostUnauthorized: "宿主本地会话认证失败（HTTP 401），请刷新页面或重新打开应用。",
    errHostForbidden: "宿主拒绝了该本地请求（HTTP 403），请刷新页面或检查连接权限。",
    errHostGuardUnavailable: "宿主连接守卫尚未就绪，请稍后重试。",
    errUnsupportedMediaType: "请求格式无效，请确认使用 JSON 请求。",
    errMcpMountFailed: "无法在宿主中挂载 Squid MCP 客户端，请检查宿主日志。",
    errInvalidSpaceId: "Space ID 必须是正整数。",
    errUnreachable: "无法连接到 Squid 服务器，请检查地址与网络连通性。",
    errInvalidUrl: "Squid 服务器地址格式无效，请输入 http:// 或 https:// 开头的有效地址。",
    errMissingApiKey: "请输入 Squid API Key。",
    errManagedByEnv: "当前连接由环境变量或宿主配置托管，无法直接修改或断开；如需替换请使用「覆盖为本地配置」。",
    errCredentialUnavailable: "当前宿主未提供安全凭据存储，无法保存 API Key。",
    errKeychain: "系统钥匙串读写失败，请确认登录钥匙串已解锁后重试。",
    errTimeout: "请求超时，请稍后重试。",
    errNetwork: "无法连接本地宿主服务，请确认应用仍在运行。"
  },
  en: {
    sectionTitle: "Squid Deploy",
    sectionIntroDisconnected:
      "Configure your Squid server URL and AI Agent API key to automatically mount Squid MCP tools and the bundled squid skill.",
    sectionIntroConnected:
      "Manage your Squid deployment server connection, default Space, and stored credentials.",
    loadingStatus: "Loading connection status…",
    statusConnected: "Connected",
    statusDisconnected: "Disconnected",
    statusMcpMounted: "MCP Mounted",
    statusMcpUnmounted: "MCP Not Mounted",
    statusManagedByEnv: "Managed by Environment",
    statusManagedByConfig: "Managed by Host Config",
    labelServerUrl: "Squid Server URL",
    placeholderServerUrl: "http://localhost:5000",
    hintServerUrl: "Base URL of your Squid server (without trailing /mcp).",
    labelApiKey: "AI Agent API Key",
    placeholderApiKey: "Enter Squid AI Agent API key",
    hintApiKey:
      "Create an AI agent key under My Profile & API Keys → New API Key in Squid. Stored only in the OS keychain or host credential vault.",
    labelDefaultSpace: "Default Space",
    labelDefaultSpaceId: "Default Space ID",
    placeholderSpaceId: "Leave blank for none (e.g. 1)",
    optionNoDefaultSpace: "No default Space (let Agent choose)",
    spaceOptionUnknown: "Space #{id}",
    actionSaveSpace: "Save Space",
    actionClearSpace: "Clear",
    labelStorage: "Credential Storage",
    storageKeychain: "macOS Keychain",
    storageCredentials: "Host Credential Vault",
    storageUnavailable: "No Secure Store Available",
    labelVersion: "Server Version",
    labelContractVersion: "Agent Contract",
    actionConnect: "Connect & Save",
    actionConnecting: "Connecting…",
    actionTest: "Test Connection",
    actionTesting: "Testing…",
    actionUpdateConfig: "Update Config",
    actionOverrideConfig: "Override Locally",
    actionCancel: "Cancel",
    actionDisconnect: "Disconnect",
    actionDisconnecting: "Disconnecting…",
    noticeConnected: "Connected to Squid and mounted MCP tools.",
    noticeConnectedWithoutMcp: "Saved Squid connection, but failed to mount MCP client.",
    noticeTestPassed: "Connection test succeeded.",
    noticeSpaceUpdated: "Default Space updated and MCP remounted.",
    noticeSpaceUpdatedWithoutMcp: "Default Space saved, but failed to remount MCP client.",
    noticeDisconnected: "Disconnected from Squid and removed stored credentials.",
    summaryLoading: "Squid Deploy · Loading status…",
    summaryUnavailable: "Squid Deploy · Status unavailable",
    summaryConnected: "Squid Deploy · Connected",
    summaryConnectedWithUrl: "Squid Deploy · Connected · {url}",
    summaryDisconnected: "Squid Deploy · Disconnected",
    cardUnavailable: "Unable to read Squid Deploy connection status.",
    cardConfigureHint: "Not configured yet. Configure URL and API key in Settings → Squid Deploy.",
    errUnauthorized: "Squid rejected the API key (HTTP 401). Please check your key.",
    errForbidden: "Squid refused the request (HTTP 403). Check permissions or allowed origins.",
    errHostUnauthorized: "Host session authentication required (HTTP 401). Reload the app and try again.",
    errHostForbidden: "Host refused this local request (HTTP 403). Reload the app and check permissions.",
    errHostGuardUnavailable: "Host connection guard is not ready yet. Please retry shortly.",
    errUnsupportedMediaType: "Unsupported request format; application/json is required.",
    errMcpMountFailed: "Failed to mount the Squid MCP client in the host. Check host logs.",
    errInvalidSpaceId: "Space ID must be a positive integer.",
    errUnreachable: "Unable to reach the Squid server. Check the URL and network connectivity.",
    errInvalidUrl: "Invalid Squid URL. Enter a valid http:// or https:// URL.",
    errMissingApiKey: "Squid API key is required.",
    errManagedByEnv:
      "This connection is managed by environment variables or host config. Use Override Locally to save a new connection.",
    errCredentialUnavailable: "No secure credential store is available on this host.",
    errKeychain: "Unable to access macOS Keychain. Unlock your login keychain and try again.",
    errTimeout: "Request timed out. Please try again.",
    errNetwork: "Unable to reach the local host service. Verify the app is still running."
  }
} as const;

export type MessageKey = keyof (typeof MESSAGES)["zh"];

const ERROR_CODE_MAP: Readonly<Record<string, MessageKey>> = {
  unauthorized: "errUnauthorized",
  forbidden: "errForbidden",
  host_unauthorized: "errHostUnauthorized",
  host_forbidden: "errHostForbidden",
  host_guard_unavailable: "errHostGuardUnavailable",
  unsupported_media_type: "errUnsupportedMediaType",
  mcp_mount_failed: "errMcpMountFailed",
  invalid_space_id: "errInvalidSpaceId",
  unreachable: "errUnreachable",
  invalid_url: "errInvalidUrl",
  missing_api_key: "errMissingApiKey",
  managed_by_environment: "errManagedByEnv",
  credential_store_unavailable: "errCredentialUnavailable",
  keychain_write_failed: "errKeychain",
  keychain_read_failed: "errKeychain",
  keychain_verify_failed: "errKeychain",
  keychain_delete_failed: "errKeychain",
  keychain_error: "errKeychain",
  timeout: "errTimeout",
  network_error: "errNetwork"
};

let attachedRuntime: ILocaleRuntimeLike | undefined;
let detachRuntimeSubscription: (() => void) | undefined;
const subscribers = new Set<() => void>();

export function resolveLocale(tag?: string): SupportedLocale {
  const candidate =
    tag ??
    attachedRuntime?.getSnapshot().active ??
    (typeof navigator !== "undefined" ? navigator.language : "zh-CN");
  return candidate.toLowerCase().startsWith("zh") ? "zh" : "en";
}

export function attachLocaleRuntime(runtime: ILocaleRuntimeLike): () => void {
  detachRuntimeSubscription?.();
  attachedRuntime = runtime;
  detachRuntimeSubscription = runtime.subscribe(() => {
    notifySubscribers();
  });
  notifySubscribers();

  return () => {
    if (attachedRuntime !== runtime) return;
    detachRuntimeSubscription?.();
    detachRuntimeSubscription = undefined;
    attachedRuntime = undefined;
    notifySubscribers();
  };
}

export function translate(
  key: MessageKey,
  params?: Record<string, string | number>,
  locale: SupportedLocale = resolveLocale()
): string {
  const template: string = MESSAGES[locale][key];
  if (params === undefined) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/gu, (_match, name: string) => {
    const value = params[name];
    return value === undefined ? "" : String(value);
  });
}

export function localizeError(
  error: IApiError | undefined,
  locale: SupportedLocale = resolveLocale()
): string | undefined {
  if (error === undefined) return undefined;
  const mappedKey = ERROR_CODE_MAP[error.code];
  if (mappedKey !== undefined) {
    return translate(mappedKey, undefined, locale);
  }
  return error.message;
}

export function useI18n(): {
  locale: SupportedLocale;
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
  localizeError: (error: IApiError | undefined) => string | undefined;
} {
  const locale = useSyncExternalStore(subscribe, getLocaleSnapshot, getLocaleSnapshot);
  return {
    locale,
    t: (key, params) => translate(key, params, locale),
    localizeError: (error) => localizeError(error, locale)
  };
}

function getLocaleSnapshot(): SupportedLocale {
  return resolveLocale();
}

function subscribe(listener: () => void): () => void {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

function notifySubscribers(): void {
  for (const listener of subscribers) {
    listener();
  }
}
