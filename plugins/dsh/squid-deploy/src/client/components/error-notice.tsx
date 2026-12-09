import type { ReactNode } from "react";
import type { IApiError } from "../../shared/types.ts";
import { useI18n } from "../i18n.ts";

export interface IErrorNoticeProps {
  error: IApiError | undefined;
}

export function ErrorNotice({ error }: IErrorNoticeProps): ReactNode {
  const { localizeError } = useI18n();
  const text = localizeError(error);
  if (text === undefined) return null;

  return (
    <p className="squid-deploy__error" role="alert">
      {text}
    </p>
  );
}
