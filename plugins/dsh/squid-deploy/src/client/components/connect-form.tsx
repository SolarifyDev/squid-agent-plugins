import { useState } from "react";
import type { FormEvent, ReactNode } from "react";
import type { IApiError, IConnectionStatus } from "../../shared/types.ts";
import { connectSquid, toApiError } from "../api.ts";
import { useI18n } from "../i18n.ts";
import { ErrorNotice } from "./error-notice.tsx";

export interface IConnectFormProps {
  initialBaseUrl?: string | undefined;
  initialDefaultSpaceId?: number | undefined;
  statusError?: IApiError | undefined;
  onSuccess: (next: IConnectionStatus) => void;
  onCancel?: (() => void) | undefined;
}

function normalizeUrlForCompare(value: string): string {
  return value.trim().replace(/\/+$/u, "").replace(/\/mcp$/iu, "").replace(/\/+$/u, "");
}

export function ConnectForm({
  initialBaseUrl,
  initialDefaultSpaceId,
  statusError,
  onSuccess,
  onCancel
}: IConnectFormProps): ReactNode {
  const { t } = useI18n();
  const [baseUrl, setBaseUrl] = useState<string>(initialBaseUrl ?? "http://localhost:5000");
  const [apiKey, setApiKey] = useState<string>("");
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [formError, setFormError] = useState<IApiError | undefined>(undefined);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (submitting) return;

    const trimmedUrl = baseUrl.trim();
    const trimmedKey = apiKey.trim();
    if (trimmedUrl.length === 0) {
      setFormError({ code: "invalid_url", message: t("errInvalidUrl") });
      return;
    }
    if (trimmedKey.length === 0) {
      setFormError({ code: "missing_api_key", message: t("errMissingApiKey") });
      return;
    }

    setSubmitting(true);
    setFormError(undefined);
    try {
      const keepDefaultSpace =
        initialBaseUrl !== undefined &&
        initialDefaultSpaceId !== undefined &&
        normalizeUrlForCompare(trimmedUrl) === normalizeUrlForCompare(initialBaseUrl);
      const next = await connectSquid({
        baseUrl: trimmedUrl,
        apiKey: trimmedKey,
        ...(keepDefaultSpace ? { defaultSpaceId: initialDefaultSpaceId } : {})
      });
      setApiKey("");
      onSuccess(next);
    } catch (cause) {
      setFormError(toApiError(cause));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form className="squid-deploy__card squid-deploy__form" onSubmit={(e) => void handleSubmit(e)}>
      <div className="squid-deploy__field">
        <label className="squid-deploy__label" htmlFor="squid-deploy-url">
          {t("labelServerUrl")}
        </label>
        <input
          id="squid-deploy-url"
          className="squid-deploy__input"
          type="url"
          value={baseUrl}
          placeholder={t("placeholderServerUrl")}
          onChange={(e) => setBaseUrl(e.currentTarget.value)}
          disabled={submitting}
          autoComplete="url"
        />
        <span className="squid-deploy__hint">{t("hintServerUrl")}</span>
      </div>

      <div className="squid-deploy__field">
        <label className="squid-deploy__label" htmlFor="squid-deploy-api-key">
          {t("labelApiKey")}
        </label>
        <input
          id="squid-deploy-api-key"
          className="squid-deploy__input"
          type="password"
          value={apiKey}
          placeholder={t("placeholderApiKey")}
          onChange={(e) => setApiKey(e.currentTarget.value)}
          disabled={submitting}
          autoComplete="off"
        />
        <span className="squid-deploy__hint">{t("hintApiKey")}</span>
      </div>

      <ErrorNotice error={formError ?? statusError} />

      <div className="squid-deploy__actions">
        <button
          type="submit"
          className="squid-deploy__btn squid-deploy__btn--primary"
          disabled={submitting}
        >
          {submitting ? t("actionConnecting") : t("actionConnect")}
        </button>
        {onCancel === undefined ? null : (
          <button
            type="button"
            className="squid-deploy__btn"
            onClick={onCancel}
            disabled={submitting}
          >
            {t("actionCancel")}
          </button>
        )}
      </div>
    </form>
  );
}
