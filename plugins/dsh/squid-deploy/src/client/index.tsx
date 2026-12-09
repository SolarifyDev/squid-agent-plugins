import type { ComponentType } from "react";
import { BundleSummary } from "./components/bundle-summary.tsx";
import { SettingsSection } from "./components/settings-section.tsx";
import { attachLocaleRuntime, translate, type ILocaleRuntimeLike } from "./i18n.ts";
import { clientStyles } from "./styles.ts";

const PACKAGE_NAME = "squid-deploy";
const STYLE_ELEMENT_ID = "squid-deploy-styles";

type EffectDisposer = () => void;
type EffectFactory = () => void | EffectDisposer;

interface ISlotOptions {
  name: string;
  id?: string;
  key?: string;
  order?: number;
  label?: string | (() => string);
}

interface ISlotRegistry {
  inject: (name: string, callback: () => unknown) => unknown;
  register: (options: ISlotOptions, component: ComponentType<never>) => unknown;
}

export interface IClientContext {
  slots?: ISlotRegistry | undefined;
  locale?: unknown;
  effect?: ((factory: EffectFactory, label?: string) => unknown) | undefined;
  inject?: ((names: string[], callback: (ctx: IClientContext) => void) => unknown) | undefined;
}

export const inject = ["slots"];

export function apply(ctx: IClientContext): void {
  installStyles(ctx);
  connectLocale(ctx);

  const slots = ctx.slots;
  if (!isSlotRegistry(slots)) return;

  registerContribution(
    ctx,
    slots,
    "settings.section",
    {
      name: "settings.section",
      id: "squid-deploy",
      order: 38,
      label: () => translate("sectionTitle")
    },
    SettingsSection as ComponentType<never>
  );

  registerContribution(
    ctx,
    slots,
    "plugins.bundle.config",
    {
      name: "plugins.bundle.config",
      key: PACKAGE_NAME
    },
    BundleSummary as ComponentType<never>
  );
}

function connectLocale(ctx: IClientContext): void {
  if (typeof ctx.inject !== "function") return;
  try {
    ctx.inject(["locale"], (localeCtx) => {
      if (!isLocaleRuntime(localeCtx.locale)) return;
      const detach = attachLocaleRuntime(localeCtx.locale);
      runWithEffect(localeCtx, () => detach, "squid-deploy: locale sync");
    });
  } catch (cause) {
    console.warn("[squid-deploy] failed to subscribe to locale service:", cause);
  }
}

function installStyles(ctx: IClientContext): void {
  runWithEffect(
    ctx,
    () => {
      if (typeof document === "undefined") return undefined;
      if (document.getElementById(STYLE_ELEMENT_ID) !== null) return undefined;
      const style = document.createElement("style");
      style.id = STYLE_ELEMENT_ID;
      style.textContent = clientStyles;
      document.head.appendChild(style);
      return () => {
        style.remove();
      };
    },
    "squid-deploy: styles"
  );
}

function registerContribution(
  ctx: IClientContext,
  slots: ISlotRegistry,
  slotName: string,
  options: ISlotOptions,
  component: ComponentType<never>
): void {
  runWithEffect(
    ctx,
    () => {
      const disposer = slots.inject(slotName, () => {
        try {
          return slots.register(options, component);
        } catch (cause) {
          console.warn(`[squid-deploy] failed to register ${slotName}:`, cause);
          return undefined;
        }
      });
      return typeof disposer === "function"
        ? () => {
            (disposer as EffectDisposer)();
          }
        : undefined;
    },
    `squid-deploy: ${slotName}`
  );
}

function runWithEffect(ctx: IClientContext, factory: EffectFactory, label: string): void {
  if (typeof ctx.effect === "function") {
    try {
      ctx.effect(factory, label);
      return;
    } catch (cause) {
      console.warn(`[squid-deploy] ${label} effect failed:`, cause);
    }
  }

  try {
    factory();
  } catch (cause) {
    console.warn(`[squid-deploy] ${label} initialization failed:`, cause);
  }
}

function isSlotRegistry(value: unknown): value is ISlotRegistry {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as Record<string, unknown>;
  return typeof obj.inject === "function" && typeof obj.register === "function";
}

function isLocaleRuntime(value: unknown): value is ILocaleRuntimeLike {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as Record<string, unknown>;
  return typeof obj.getSnapshot === "function" && typeof obj.subscribe === "function";
}
