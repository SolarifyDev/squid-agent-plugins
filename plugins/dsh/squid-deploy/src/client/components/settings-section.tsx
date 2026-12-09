import { useEffect, useState } from "react";
import type { ChangeEvent, ReactNode } from "react";
import {
  CREDENTIAL_SOURCE,
  STORAGE_BACKEND,
  type IApiError,
  type IConnectionStatus
} from "../../shared/types.ts";
import { disconnectSquid, switchSpace, testConnection, toApiError } from "../api.ts";
import { useI18n } from "../i18n.ts";
import { useConnectionStatus } from "../use-connection-status.ts";
import { ConnectForm } from "./connect-form.tsx";
import { ErrorNotice } from "./error-notice.tsx";

type PendingAction = "test" | "space" | "disconnect";

export function SettingsSection(): ReactNode {
  const { t } = useI18n();
  const { status, loading, error, setStatus } = useConnectionStatus();
  const [pendingAction, setPendingAction] = useState<PendingAction | undefined>(undefined);
  const [actionError, setActionError] = useState<IApiError | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [editing, setEditing] = useState<boolean>(false);
  const [spaceInput, setSpaceInput] = useState<string>("");

  const busy = pendingAction !== undefined;
  const visibleError = actionError ?? error ?? status?.error;

  const runAction = async (
    action: PendingAction,
    operation: () => Promise<IConnectionStatus>,
    resolveNotice: (next: IConnectionStatus) => string
  ): Promise<void> => {
    if (busy) return;
    setPendingAction(action);
    setActionError(undefined);
    setNotice(undefined);
    try {
      const next = await operation();
      setStatus(next);
      setNotice(resolveNotice(next));
      if (action === "disconnect") {
        setEditing(false);
      }
    } catch (cause) {
      setActionError(toApiError(cause));
    } finally {
      setPendingAction(undefined);
    }
  };

  const handleConnected = (next: IConnectionStatus): void => {
    setStatus(next);
    setEditing(false);
    setActionError(undefined);
    setNotice(next.mcpMounted ? t("noticeConnected") : t("noticeConnectedWithoutMcp"));
  };

  const spaceNotice = (next: IConnectionStatus): string =>
    next.mcpMounted ? t("noticeSpaceUpdated") : t("noticeSpaceUpdatedWithoutMcp");

  const handleSpaceChange = (event: ChangeEvent<HTMLSelectElement>): void => {
    const raw = event.currentTarget.value;
    const nextSpaceId = raw === "" ? null : Number(raw);
    if (nextSpaceId !== null && (!Number.isInteger(nextSpaceId) || nextSpaceId <= 0)) return;
    void runAction("space", () => switchSpace(nextSpaceId), spaceNotice);
  };

  const handleSaveManualSpace = (): void => {
    const trimmed = spaceInput.trim();
    if (trimmed.length === 0) {
      void runAction("space", () => switchSpace(null), spaceNotice);
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      setActionError({ code: "invalid_space_id", message: t("errInvalidSpaceId") });
      return;
    }
    void runAction("space", () => switchSpace(parsed), spaceNotice);
  };

  const storageLabel = (current: IConnectionStatus): string => {
    if (current.storage === STORAGE_BACKEND.KEYCHAIN) return t("storageKeychain");
    if (current.storage === STORAGE_BACKEND.CREDENTIALS) return t("storageCredentials");
    return t("storageUnavailable");
  };

  useEffect(() => {
    setSpaceInput(status?.defaultSpaceId === undefined ? "" : String(status.defaultSpaceId));
  }, [status?.defaultSpaceId]);

  if (loading && status === undefined) {
    return (
      <section className="squid-deploy" aria-busy="true">
        <h2 className="squid-deploy__title">{t("sectionTitle")}</h2>
        <p className="squid-deploy__muted" role="status">
          {t("loadingStatus")}
        </p>
      </section>
    );
  }

  if (status === undefined || !status.connected) {
    return (
      <section className="squid-deploy">
        <div>
          <h2 className="squid-deploy__title">{t("sectionTitle")}</h2>
          <p className="squid-deploy__intro">{t("sectionIntroDisconnected")}</p>
        </div>
        {notice === undefined ? null : (
          <p className="squid-deploy__success" role="status">
            {notice}
          </p>
        )}
        <ConnectForm
          initialBaseUrl={status?.baseUrl}
          statusError={visibleError}
          onSuccess={handleConnected}
        />
      </section>
    );
  }

  const managedExternally =
    status.credentialSource === CREDENTIAL_SOURCE.ENV ||
    status.credentialSource === CREDENTIAL_SOURCE.CONFIG;

  return (
    <section className="squid-deploy">
      <div>
        <h2 className="squid-deploy__title">{t("sectionTitle")}</h2>
        <p className="squid-deploy__intro">{t("sectionIntroConnected")}</p>
      </div>

      {notice === undefined ? null : (
        <p className="squid-deploy__success" role="status">
          {notice}
        </p>
      )}

      <div className="squid-deploy__card">
        <div className="squid-deploy__summary-head">
          <span className="squid-deploy__badge squid-deploy__badge--ok">
            {t("statusConnected")}
          </span>
          <span
            className={`squid-deploy__badge${status.mcpMounted ? " squid-deploy__badge--ok" : " squid-deploy__badge--warn"}`}
          >
            {status.mcpMounted ? t("statusMcpMounted") : t("statusMcpUnmounted")}
          </span>
          {status.credentialSource === CREDENTIAL_SOURCE.ENV ? (
            <span className="squid-deploy__badge squid-deploy__badge--warn">
              {t("statusManagedByEnv")}
            </span>
          ) : null}
          {status.credentialSource === CREDENTIAL_SOURCE.CONFIG ? (
            <span className="squid-deploy__badge squid-deploy__badge--warn">
              {t("statusManagedByConfig")}
            </span>
          ) : null}
        </div>

        <dl className="squid-deploy__meta">
          <dt>{t("labelServerUrl")}</dt>
          <dd>{status.baseUrl ?? "—"}</dd>

          {status.serverVersion === undefined ? null : (
            <>
              <dt>{t("labelVersion")}</dt>
              <dd>{status.serverVersion}</dd>
            </>
          )}

          {status.agentContractVersion === undefined ? null : (
            <>
              <dt>{t("labelContractVersion")}</dt>
              <dd>{status.agentContractVersion}</dd>
            </>
          )}

          <dt>{t("labelStorage")}</dt>
          <dd>{storageLabel(status)}</dd>
        </dl>

        {status.spaces.length > 0 ? (
          <div className="squid-deploy__field">
            <label className="squid-deploy__label" htmlFor="squid-deploy-space">
              {t("labelDefaultSpace")}
            </label>
            <select
              id="squid-deploy-space"
              className="squid-deploy__select"
              value={status.defaultSpaceId === undefined ? "" : String(status.defaultSpaceId)}
              onChange={handleSpaceChange}
              disabled={busy || managedExternally}
            >
              <option value="">{t("optionNoDefaultSpace")}</option>
              {status.defaultSpaceId !== undefined &&
              !status.spaces.some((space) => space.id === status.defaultSpaceId) ? (
                <option value={String(status.defaultSpaceId)}>
                  {t("spaceOptionUnknown", { id: status.defaultSpaceId })}
                </option>
              ) : null}
              {status.spaces.map((space) => (
                <option key={space.id} value={String(space.id)}>
                  {space.name}
                  {space.policy?.agentAccess === undefined
                    ? ""
                    : ` (${space.policy.agentAccess})`}
                </option>
              ))}
            </select>
          </div>
        ) : (
          <div className="squid-deploy__field">
            <label className="squid-deploy__label" htmlFor="squid-deploy-space-id">
              {t("labelDefaultSpaceId")}
            </label>
            <div className="squid-deploy__actions">
              <input
                id="squid-deploy-space-id"
                className="squid-deploy__input"
                type="number"
                min={1}
                step={1}
                value={spaceInput}
                placeholder={t("placeholderSpaceId")}
                onChange={(e) => setSpaceInput(e.currentTarget.value)}
                disabled={busy || managedExternally}
              />
              <button
                type="button"
                className="squid-deploy__btn"
                disabled={busy || managedExternally}
                onClick={handleSaveManualSpace}
              >
                {t("actionSaveSpace")}
              </button>
              {status.defaultSpaceId === undefined ? null : (
                <button
                  type="button"
                  className="squid-deploy__btn"
                  disabled={busy || managedExternally}
                  onClick={() => void runAction("space", () => switchSpace(null), spaceNotice)}
                >
                  {t("actionClearSpace")}
                </button>
              )}
            </div>
          </div>
        )}

        <ErrorNotice error={visibleError} />

        <div className="squid-deploy__actions">
          <button
            type="button"
            className="squid-deploy__btn"
            disabled={busy}
            onClick={() => void runAction("test", testConnection, () => t("noticeTestPassed"))}
          >
            {pendingAction === "test" ? t("actionTesting") : t("actionTest")}
          </button>

          <button
            type="button"
            className="squid-deploy__btn"
            disabled={busy}
            onClick={() => setEditing((prev) => !prev)}
          >
            {managedExternally ? t("actionOverrideConfig") : t("actionUpdateConfig")}
          </button>

          <button
            type="button"
            className="squid-deploy__btn squid-deploy__btn--danger"
            disabled={busy || managedExternally}
            onClick={() =>
              void runAction("disconnect", disconnectSquid, () => t("noticeDisconnected"))
            }
          >
            {pendingAction === "disconnect" ? t("actionDisconnecting") : t("actionDisconnect")}
          </button>
        </div>
      </div>

      {editing ? (
        <ConnectForm
          initialBaseUrl={status.baseUrl}
          initialDefaultSpaceId={status.defaultSpaceId}
          onSuccess={handleConnected}
          onCancel={() => setEditing(false)}
        />
      ) : null}
    </section>
  );
}
