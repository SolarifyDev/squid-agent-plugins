import { useEffect, useState } from "react";
import type { IApiError, IConnectionStatus } from "../shared/types.ts";
import { getStatus, toApiError } from "./api.ts";

type StatusListener = (status: IConnectionStatus) => void;
const listeners = new Set<StatusListener>();

export function broadcastConnectionStatus(status: IConnectionStatus): void {
  for (const listener of listeners) {
    listener(status);
  }
}

export interface IUseConnectionStatusResult {
  status: IConnectionStatus | undefined;
  loading: boolean;
  error: IApiError | undefined;
  reload: () => Promise<IConnectionStatus | undefined>;
  setStatus: (next: IConnectionStatus) => void;
}

export function useConnectionStatus(): IUseConnectionStatusResult {
  const [status, setStatusState] = useState<IConnectionStatus | undefined>(undefined);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<IApiError | undefined>(undefined);

  const applyStatus = (next: IConnectionStatus): void => {
    setStatusState(next);
    setError(undefined);
    broadcastConnectionStatus(next);
  };

  const reload = async (): Promise<IConnectionStatus | undefined> => {
    setLoading(true);
    try {
      const next = await getStatus();
      applyStatus(next);
      return next;
    } catch (cause) {
      setError(toApiError(cause));
      return undefined;
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let active = true;
    let receivedBroadcast = false;
    const onBroadcast: StatusListener = (next) => {
      if (!active) return;
      receivedBroadcast = true;
      setStatusState(next);
      setError(undefined);
      setLoading(false);
    };
    listeners.add(onBroadcast);

    void getStatus()
      .then((next) => {
        if (!active || receivedBroadcast) return;
        setStatusState(next);
        setError(undefined);
      })
      .catch((cause: unknown) => {
        if (!active || receivedBroadcast) return;
        setError(toApiError(cause));
      })
      .finally(() => {
        if (active && !receivedBroadcast) setLoading(false);
      });

    return () => {
      active = false;
      listeners.delete(onBroadcast);
    };
  }, []);

  return {
    status,
    loading,
    error,
    reload,
    setStatus: applyStatus
  };
}
