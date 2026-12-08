import type { IncomingMessage, ServerResponse } from "node:http";

export interface IPluginFork {
  dispose(): void | Promise<void>;
}

export interface IWebRoute {
  auth: "required";
  kind: "prefix";
  path: string;
  handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>;
}

export interface IWebServerLike {
  register(route: IWebRoute): () => void;
}

export interface IConnectionGuard {
  requestRejection(request: {
    readonly headers: IncomingMessage["headers"];
  }): 401 | 403 | undefined;
}

export interface ICredentialProviderLike {
  readRecord(key: string): Promise<unknown>;
  modifyRecord(
    key: string,
    mutate: (current: unknown) => Promise<unknown>
  ): Promise<unknown>;
  deleteRecord(key: string): Promise<void>;
}

export interface ISkillResourceBase {
  readonly kind: "directory";
  readonly path: string;
}

export interface ISkillInvocationPolicy {
  readonly modelInvocable: boolean;
  readonly userInvocable: boolean;
}

export interface ISkillSummary {
  readonly path?: string;
  readonly name: string;
  readonly description: string;
  readonly invocation: ISkillInvocationPolicy;
  readonly source: string;
  readonly provider: string;
  readonly resourceBase?: ISkillResourceBase;
}

export interface ISkillCandidate extends ISkillSummary {
  readonly rank: number;
  readonly locator: unknown;
}

export interface ISkillDefinition extends ISkillSummary {
  readonly content: string;
}

export interface ISkillProvider {
  readonly name: string;
  list(): Promise<readonly ISkillCandidate[]>;
  get(
    candidate: ISkillCandidate,
    options?: { readonly signal?: AbortSignal }
  ): Promise<ISkillDefinition>;
}

export interface ISkillRegistryLike {
  registerProvider(factory: () => ISkillProvider): (() => void) | void;
}

/**
 * Minimal slice of Cordis / DSH Host context required by `squid-deploy`.
 * Host packages are externalized so the plugin builds without private host types.
 */
export interface IHostContext {
  inject(dependencies: readonly string[], callback: (ctx: IHostContext) => void): unknown;
  effect(setup: () => void | (() => void | Promise<void>), label?: string): unknown;
  plugin(plugin: unknown, config?: unknown): unknown;
  reflect?: {
    get(name: string, strict?: boolean): unknown;
  };
  connection?: unknown;
  credentials?: unknown;
  webServer?: unknown;
  skills?: unknown;
}
