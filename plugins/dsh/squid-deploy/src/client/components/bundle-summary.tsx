import type { ReactNode } from "react";
import { useI18n } from "../i18n.ts";
import { useConnectionStatus } from "../use-connection-status.ts";
import { ErrorNotice } from "./error-notice.tsx";

export interface IBundleSummaryProps {
  view?: "summary" | "page" | undefined;
}

export function BundleSummary({ view }: IBundleSummaryProps): ReactNode {
  const { t } = useI18n();
  const { status, loading, error } = useConnectionStatus();
  const connected = status?.connected === true;
  const activeSpace = status?.spaces.find((item) => item.id === status.defaultSpaceId);

  if (view === "summary") {
    if (loading) return t("summaryLoading");
    if (error !== undefined && status === undefined) return t("summaryUnavailable");
    if (connected) {
      return status.baseUrl === undefined
        ? t("summaryConnected")
        : t("summaryConnectedWithUrl", { url: status.baseUrl });
    }
    return t("summaryDisconnected");
  }

  return (
    <div className="squid-deploy">
      <div className="squid-deploy__card">
        <div className="squid-deploy__summary-head">
          <span className="squid-deploy__summary-name">{t("sectionTitle")}</span>
          <span
            className={`squid-deploy__badge${connected ? " squid-deploy__badge--ok" : ""}`}
          >
            {connected ? t("statusConnected") : t("statusDisconnected")}
          </span>
        </div>

        {loading ? (
          <p className="squid-deploy__muted" role="status">
            {t("loadingStatus")}
          </p>
        ) : connected ? (
          <p className="squid-deploy__muted">
            {status.baseUrl ?? "—"}
            {activeSpace === undefined ? "" : ` · ${activeSpace.name}`}
          </p>
        ) : error !== undefined && status === undefined ? (
          <p className="squid-deploy__muted">{t("cardUnavailable")}</p>
        ) : (
          <p className="squid-deploy__muted">{t("cardConfigureHint")}</p>
        )}

        <ErrorNotice error={error ?? status?.error} />
      </div>
    </div>
  );
}
