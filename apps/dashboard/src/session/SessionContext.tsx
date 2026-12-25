import { MuxPayError } from "@muxpay/sdk";
import { useCallback, useContext, createContext, useMemo, useState, type ReactNode } from "react";
import { createDashboardApi, type DashboardApi } from "../api/client.js";

export interface DashboardSession {
  /** SDK-backed API client. The key stays inside the SDK's private field. */
  readonly api: DashboardApi;
  readonly apiBaseUrl: string;
  /** True when the key can write or administer: the dashboard keeps working but warns. */
  readonly canWrite: boolean;
  /** True when the key has `read`, `write` and `admin`: Settings can manage webhook endpoints and API keys. */
  readonly canManage: boolean;
}

export interface ConnectInput {
  readonly apiKey: string;
  readonly baseUrl: string;
}

interface SessionContextValue {
  readonly session: DashboardSession | null;
  connect(this: void, input: ConnectInput): Promise<void>;
  disconnect(this: void): void;
}

const SessionContext = createContext<SessionContextValue | null>(null);

/**
 * Holds the dashboard's API session in React state only: no localStorage, sessionStorage or
 * cookies, so a refresh requires pasting the key again. The key is verified with a read request
 * before the shell is shown and is never rendered. A key that can write is accepted with a warning.
 */
export function SessionProvider({ children }: { readonly children: ReactNode }): ReactNode {
  const [session, setSession] = useState<DashboardSession | null>(null);

  const connect = useCallback(async (input: ConnectInput): Promise<void> => {
    const apiKey = input.apiKey.trim();
    if (apiKey === "") throw new MuxPayError("Paste a read-scoped API key to continue.");
    const api = createDashboardApi({ apiKey, baseUrl: input.baseUrl.trim() });
    const access = await api.verifyReadAccess();
    setSession({ api, apiBaseUrl: api.baseUrl, canWrite: access.canWrite, canManage: access.canManage });
  }, []);

  const disconnect = useCallback((): void => {
    setSession(null);
  }, []);

  const value = useMemo<SessionContextValue>(() => ({ session, connect, disconnect }), [session, connect, disconnect]);

  return <SessionContext value={value}>{children}</SessionContext>;
}

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (value === null) throw new Error("useSession must be used inside SessionProvider.");
  return value;
}

/** The API of the connected session. Routed pages render only behind the connect gate, so it is always there. */
export function useApi(): DashboardApi {
  const { session } = useSession();
  if (session === null) throw new Error("useApi must be used behind the connect screen.");
  return session.api;
}
