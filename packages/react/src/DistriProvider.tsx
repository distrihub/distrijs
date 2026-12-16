import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, ReactNode, useMemo, useCallback } from 'react';
import { DistriClient, DistriClientConfig } from '@distri/core';
import { DistriAuthProvider, useDistriAuth } from './DistriAuthProvider';
import { DefaultTaskApiProvider } from '@distri/state/react';
import { BackgroundToolsProvider, type BackgroundClientTool } from './background/BackgroundToolsProvider';

interface DistriContextValue {
  client: DistriClient | null;
  error: Error | null;
  isLoading: boolean;
  token?: string | null;
  workspaceId?: string | null;
  setWorkspaceId?: (workspaceId: string | null) => void;
}

export const DistriContext = createContext<DistriContextValue>({
  client: null,
  error: null,
  isLoading: true,
});

export type DistriProviderConfig = DistriClientConfig & {
  authReady?: boolean;
  /**
   * Embed host that mints a short-lived token for `clientId`
   * (default `https://embed.distri.dev`). Set it only when `baseUrl` points
   * at a distri deployment other than distri.dev, e.g. local development.
   */
  embedUrl?: string;
};

/** The person a JWT names (`sub`), for telling a refresh from a switch; null for any other token. */
function tokenSubject(token: string | null | undefined): string | null {
  if (!token) return null;
  try {
    const part = token.split('.')[1];
    if (!part) return null;
    const payload = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));
    const sub = payload?.sub ?? payload?.user_id ?? payload?.uid;
    return typeof sub === 'string' || typeof sub === 'number' ? String(sub) : null;
  } catch {
    return null;
  }
}

/** A short fingerprint of a token (FNV-1a), so a token with no readable subject still names one person. */
function tokenFingerprint(token: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < token.length; i++) {
    h ^= token.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

/**
 * Who a token signs in, for background serving: its `sub`, else (no readable
 * subject) the token itself, so every change of such a token counts as a new
 * person (a refresh restarts serving: the safe side). Empty with no token.
 */
function tokenIdentity(token: string | null): string {
  if (!token) return '';
  const sub = tokenSubject(token);
  return sub !== null ? `sub:${sub}` : `token:${tokenFingerprint(token)}`;
}

/** Runs before any passive effect (background serving starts in one); a plain effect on the server. */
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

/** Sent with every request from a `clientId` app; integration health shows it. */
const CLIENT_HEADER = '@distri/react';

interface DistriProviderProps {
  /**
   * Distri client config. Include `authReady: false` while waiting for auth token.
   * When authReady is false, isLoading will be true and hooks will wait.
   * Defaults to true (auth is ready).
   *
   * @example
   * const [token, setToken] = useState<string | null>(null);
   * useEffect(() => { fetchToken().then(setToken); }, []);
   *
   * <DistriProvider config={{
   *   baseUrl: '...',
   *   accessToken: token,
   *   authReady: token !== null
   * }} />
   */
  config: DistriProviderConfig;
  children: ReactNode;
  /**
   * The app's client tools. Those with `background: true` serve background tasks
   * (a workflow's `client_tool` step, a webhook's task) while the app is open: a
   * look-up runs here by itself, in one tab only; a tool with `waitsOnPerson`
   * shows a card (`useBackgroundCalls`, `BackgroundCallCard`). Tools without
   * `background: true` are untouched.
   */
  tools?: BackgroundClientTool[];
  /** Serve background calls (default true): a per-person switch turns it off. */
  serveBackgroundCalls?: boolean;
  /** @deprecated Theme is no longer managed by DistriProvider. Use ThemeProvider at app level instead. */
  defaultTheme?: 'dark' | 'light' | 'system';
}

/**
 * Inner component to synchronize client with auth state
 */
function DistriProviderInner({ config, children, tools, serveBackgroundCalls }: Omit<DistriProviderProps, 'authReady'>) {
  const authReady = config.authReady ?? true;
  const { token, status, error: authError, requestAuth } = useDistriAuth();
  const [client, setClient] = useState<DistriClient | null>(null);
  const [initError, setInitError] = useState<Error | null>(null);
  const [workspaceId, setWorkspaceIdState] = useState<string | null>(config.workspaceId || null);

  // Initialize client only when authReady is true
  useEffect(() => {
    try {
      if (!client && authReady) {
        const currentClient = new DistriClient({
          ...config,
          headers: config.clientId ? { 'X-Distri-Client': CLIENT_HEADER, ...config.headers } : config.headers,
          accessToken: token || config.accessToken,
          workspaceId: workspaceId || config.workspaceId,
          // If clientId is provided, we use the requestAuth logic from our provider
          onTokenRefresh: config.clientId ? requestAuth : config.onTokenRefresh
        });
        setClient(currentClient);
      }
    } catch (err) {
      console.error('[DistriProvider] Failed to initialize client:', err);
      setInitError(err instanceof Error ? err : new Error('Failed to initialize client'));
    }
  }, [config, client, requestAuth, token, authReady, workspaceId]);

  // Sync workspaceId from config when it changes externally
  useEffect(() => {
    const configWorkspaceId = config.workspaceId || null;
    if (configWorkspaceId !== workspaceId) {
      setWorkspaceIdState(configWorkspaceId);
      if (client) {
        client.workspaceId = configWorkspaceId || undefined;
      }
    }
  }, [config.workspaceId, client, workspaceId]);

  // Update client's workspaceId when it changes
  const setWorkspaceId = useCallback((newWorkspaceId: string | null) => {
    setWorkspaceIdState(newWorkspaceId);
    if (client) {
      client.workspaceId = newWorkspaceId || undefined;
    }
  }, [client]);

  // Determine if we're still loading:
  // - Client not created yet
  // - Auth is in progress (status is 'loading')
  // - External authReady flag is false (waiting for backend token)
  const isAuthInProgress = status === 'loading';
  const isLoading = !client || isAuthInProgress || !authReady;

  // Background client tools serve only for a signed-in person. The host's authReady false
  // or a lost token is a sign-out (stop); the embed's own token refresh is not (keep
  // serving); another person or workspace starts afresh.
  const bgToken = token || config.accessToken || null;
  // The client is made once: a later token (sign-in as someone else, a host's new token)
  // goes into it here, before any effect under this provider sends a request. Only a
  // change is pushed, so a token the client refreshed itself is never overwritten.
  const pushedToken = useRef<string | null | undefined>(undefined);
  useIsomorphicLayoutEffect(() => {
    if (!client) return;
    if (pushedToken.current === undefined) {
      pushedToken.current = bgToken;
      return;
    }
    if (pushedToken.current === bgToken) return;
    pushedToken.current = bgToken;
    client.setTokens({ accessToken: bgToken ?? undefined });
  }, [client, bgToken]);
  const usesTokens = !!config.clientId || config.accessToken !== undefined || !!config.onTokenRefresh;
  const bgReady = !!client && authReady && !isAuthInProgress && (!usesTokens || !!bgToken);
  const bgRefreshing = !!config.clientId && authReady && isAuthInProgress && !!bgToken;
  const bgIdentity = `${workspaceId ?? ''}|${tokenIdentity(bgToken)}`;

  const contextValue: DistriContextValue = useMemo(() => ({
    client,
    error: initError || (authError ? new Error(authError) : null),
    isLoading,
    token,
    workspaceId,
    setWorkspaceId,
  }), [client, initError, authError, isLoading, token, workspaceId, setWorkspaceId]);

  return (
    <DistriContext.Provider value={contextValue}>
      <DefaultTaskApiProvider api={contextValue.client}>
        <BackgroundToolsProvider
          client={client}
          ready={bgReady}
          refreshing={bgRefreshing}
          identity={bgIdentity}
          tools={tools}
          enabled={serveBackgroundCalls ?? true}
        >
          {children}
        </BackgroundToolsProvider>
      </DefaultTaskApiProvider>
    </DistriContext.Provider>
  );
}

/**
 * Core provider for Distri SDK. Initializes the DistriClient and handles authentication.
 * 
 * If `config.clientId` is provided, it will automatically handle cloud authentication
 * using a dedicated headless provisioner.
 */
export function DistriProvider(props: DistriProviderProps) {
  const { config, defaultTheme } = props;

  const content = <DistriProviderInner {...props} />;

  // Wrap with AuthProvider if clientId is present to handle automatic token provisioning
  if (config.clientId) {
    return (
      <DistriAuthProvider
        clientId={config.clientId}
        theme={defaultTheme === 'system' ? 'dark' : (defaultTheme || 'dark')}
        debug={config.debug}
        baseUrl={config.baseUrl}
        workspaceId={config.workspaceId}
        embedUrl={config.embedUrl}
      >
        {content}
      </DistriAuthProvider>
    );
  }

  return content;
}

export function useDistri(): DistriContextValue {
  const context = useContext(DistriContext);
  if (!context) {
    throw new Error('useDistri must be used within a DistriProvider');
  }
  return context;
}

export function useDistriToken() {
  const { token, isLoading } = useDistri();
  return { token, isLoading };
}

export function useWorkspace() {
  const { workspaceId, setWorkspaceId, isLoading } = useDistri();
  return { workspaceId, setWorkspaceId, isLoading };
}
