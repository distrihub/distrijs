import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, ReactNode, useMemo, useCallback } from 'react';
import { DistriClient, DistriClientConfig, tokenIdentity } from '@distri/core';
import { DistriAuthProvider, useDistriAuth } from './DistriAuthProvider';
import { DefaultTaskApiProvider, taskEventHubFor } from '@distri/state/react';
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
  /** Whom the last token present named: a token briefly gone (an embed's refresh) is no new person. */
  const lastIdentity = useRef<string | undefined>(undefined);
  useIsomorphicLayoutEffect(() => {
    if (!client) return;
    if (pushedToken.current === undefined) {
      pushedToken.current = bgToken;
      if (bgToken) lastIdentity.current = tokenIdentity(bgToken);
      return;
    }
    if (pushedToken.current === bgToken) return;
    pushedToken.current = bgToken;
    client.setTokens({ accessToken: bgToken ?? undefined });
    if (!bgToken) return;
    // Another person: the shared live stream signed in as the previous one, so reopen
    // it now (the hub also drops what the old stream still brings). A refresh of the
    // same person, also through a moment with no token, keeps it open.
    const identity = tokenIdentity(bgToken);
    const before = lastIdentity.current;
    lastIdentity.current = identity;
    const hub = taskEventHubFor(client);
    if (before !== undefined && before !== identity) hub.reopen();
    // The first token (an app that mounted with none): a stream that could not sign in
    // waits up to its retry (30 s) to try again; open it now.
    else if (before === undefined && hub.mode !== 'live' && !hub.isPaused) hub.reopen();
  }, [client, bgToken]);
  const usesTokens = !!config.clientId || config.accessToken !== undefined || !!config.onTokenRefresh;
  const bgReady = !!client && authReady && !isAuthInProgress && (!usesTokens || !!bgToken);
  const bgRefreshing = !!config.clientId && authReady && isAuthInProgress && !!bgToken;
  const bgIdentity = `${workspaceId ?? ''}|${tokenIdentity(bgToken)}`;
  // Signed out (the host's authReady false, or the token gone outside an embed's own
  // refresh): the shared live stream closes, so a mounted task hook hears nothing more
  // of the previous person. It opens again at the next sign-in.
  const hadToken = useRef(false);
  useIsomorphicLayoutEffect(() => {
    if (!client) return;
    if (bgToken) hadToken.current = true;
    // Before the first token (an embed still provisioning) nobody has signed out: the
    // stream's own request asks for the token.
    const signedOut = !authReady || (!bgToken && !isAuthInProgress && hadToken.current);
    const hub = taskEventHubFor(client);
    if (signedOut) hub.pause();
    else if (hub.isPaused) hub.reopen();
  }, [client, authReady, bgToken, isAuthInProgress]);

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
