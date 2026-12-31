/**
 * Headless, platform-agnostic React hooks for Distri Wiki, Document lifecycle,
 * Export, and Spyglass Analytics — shared by `@distri/react` (web) and
 * `@distri/react-native` (Expo / mobile) with zero DOM or UI dependencies.
 */
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  DistriWikiClient,
  type AnalyticsCubeConfig,
  type CreateAnalyticsReportInput,
  type CreateWikiSpaceParams,
  type DistriWikiClientConfig,
  type DocStatus,
  type ExecuteAnalyticsQueryInput,
  type ExportAnalyticsReportInput,
  type ExportDocument,
  type ExportTarget,
  type ListAnalyticsReportsParams,
  type ReadScope,
  type RefreshAnalyticsReportResponse,
  type RemoteQueryResponse,
  type UpsertAnalyticsCubeInput,
  type WikiComment,
  type WikiDocument,
  type WikiEditParams,
  type WikiExportResponse,
  type WikiLsParams,
  type WikiNewParams,
  type WikiPageIndexEntry,
  type WikiPatchParams,
  type WikiProposal,
  type WikiProposeParams,
  type WikiPublishParams,
  type WikiSpaceSummary,
  type WikiStartResult,
} from '@distri/core';

// ── Context ────────────────────────────────────────────────────────────

const WikiClientContext = createContext<DistriWikiClient | null>(null);

export interface WikiClientProviderProps {
  client: DistriWikiClient | null;
  children?: ReactNode;
}

/** Provides a shared `DistriWikiClient` to all wiki, document, export, and analytics hooks below it. */
export function WikiClientProvider({ client, children }: WikiClientProviderProps) {
  return createElement(WikiClientContext.Provider, { value: client }, children);
}

/** Returns the `DistriWikiClient` from the nearest `WikiClientProvider`, or `null`. */
export function useWikiClient(): DistriWikiClient | null {
  return useContext(WikiClientContext);
}

function useResolvedWikiClient(
  explicitClient?: DistriWikiClient | null,
  config?: DistriWikiClientConfig,
): DistriWikiClient | null {
  const ctxClient = useWikiClient();
  const configKey = config
    ? JSON.stringify({
        baseUrl: config.baseUrl,
        accessToken: config.accessToken,
        workspaceId: config.workspaceId,
        endUserKey: config.endUserKey,
        readScope: config.readScope,
        protocol: config.protocol,
      })
    : '';
  const configRef = useRef(config);
  configRef.current = config;

  const constructed = useMemo(() => {
    if (!configKey || !configRef.current) return null;
    return new DistriWikiClient(configRef.current);
  }, [configKey]);

  return explicitClient ?? constructed ?? ctxClient;
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

// ── useDistriWiki ──────────────────────────────────────────────────────

export interface UseDistriWikiOptions {
  client?: DistriWikiClient | null;
  config?: DistriWikiClientConfig;
  spaceId?: string;
  readScope?: ReadScope;
  maxBytes?: number;
  /** Automatically call `start()` on mount / client change. Defaults to `true`. */
  autoStart?: boolean;
}

export interface UseDistriWikiResult {
  client: DistriWikiClient | null;
  spaces: WikiSpaceSummary[];
  pages: WikiPageIndexEntry[];
  l0L1Rollup: string;
  contextBytes: number;
  isLoading: boolean;
  error: Error | null;
  start: () => Promise<WikiStartResult | null>;
  listPages: (params: WikiLsParams) => Promise<WikiPageIndexEntry[]>;
  createSpace: (params: CreateWikiSpaceParams) => Promise<WikiSpaceSummary>;
  createDocument: (params: WikiNewParams) => Promise<WikiDocument>;
  refresh: () => Promise<WikiStartResult | null>;
}

export function useDistriWiki(options: UseDistriWikiOptions = {}): UseDistriWikiResult {
  const {
    client: explicitClient,
    config,
    spaceId,
    readScope,
    maxBytes,
    autoStart = true,
  } = options;
  const client = useResolvedWikiClient(explicitClient, config);

  const [spaces, setSpaces] = useState<WikiSpaceSummary[]>([]);
  const [pages, setPages] = useState<WikiPageIndexEntry[]>([]);
  const [l0L1Rollup, setL0L1Rollup] = useState('');
  const [contextBytes, setContextBytes] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const start = useCallback(async (): Promise<WikiStartResult | null> => {
    if (!client) return null;
    setIsLoading(true);
    setError(null);
    try {
      const res = await client.start({
        ...(spaceId ? { space_id: spaceId } : {}),
        ...(readScope ? { read_scope: readScope } : {}),
        ...(maxBytes !== undefined ? { max_bytes: maxBytes } : {}),
      });
      setSpaces(res.spaces);
      setPages(res.pages);
      setL0L1Rollup(res.l0_l1_rollup);
      setContextBytes(res.context_bytes);
      return res;
    } catch (err) {
      const e = toError(err);
      setError(e);
      return null;
    } finally {
      setIsLoading(false);
    }
  }, [client, spaceId, readScope, maxBytes]);

  useEffect(() => {
    if (!autoStart || !client) return;
    void start();
  }, [autoStart, client, start]);

  const listPages = useCallback(
    async (params: WikiLsParams): Promise<WikiPageIndexEntry[]> => {
      if (!client) throw new Error('DistriWikiClient is not configured');
      setError(null);
      try {
        const res = await client.ls(params);
        setPages(res.entries);
        return res.entries;
      } catch (err) {
        const e = toError(err);
        setError(e);
        throw e;
      }
    },
    [client],
  );

  const createSpace = useCallback(
    async (params: CreateWikiSpaceParams): Promise<WikiSpaceSummary> => {
      if (!client) throw new Error('DistriWikiClient is not configured');
      setError(null);
      try {
        const created = await client.createSpace(params);
        setSpaces((prev) => [...prev, created]);
        return created;
      } catch (err) {
        const e = toError(err);
        setError(e);
        throw e;
      }
    },
    [client],
  );

  const createDocument = useCallback(
    async (params: WikiNewParams): Promise<WikiDocument> => {
      if (!client) throw new Error('DistriWikiClient is not configured');
      setError(null);
      try {
        const created = await client.create(params);
        setPages((prev) => [
          {
            doc_id: created.doc_id,
            space_id: created.space_id,
            path: created.path,
            title: created.title,
            doc_form: created.doc_form,
            format: created.format,
            status: created.status,
            visibility: created.visibility,
            rev: created.rev,
            updated_at: created.updated_at,
          },
          ...prev.filter((p) => p.doc_id !== created.doc_id),
        ]);
        return created;
      } catch (err) {
        const e = toError(err);
        setError(e);
        throw e;
      }
    },
    [client],
  );

  return {
    client,
    spaces,
    pages,
    l0L1Rollup,
    contextBytes,
    isLoading,
    error,
    start,
    listPages,
    createSpace,
    createDocument,
    refresh: start,
  };
}

// ── useDistriDocument ──────────────────────────────────────────────────

export interface UseDistriDocumentOptions {
  client?: DistriWikiClient | null;
  config?: DistriWikiClientConfig;
  docId?: string;
  spaceId?: string;
  path?: string;
  rev?: number;
  /** Automatically fetch the document when `docId` (or `spaceId` + `path`) is provided. Defaults to `true`. */
  autoLoad?: boolean;
}

export interface UseDistriDocumentResult {
  document: WikiDocument | null;
  isLoading: boolean;
  isSaving: boolean;
  error: Error | null;
  reload: () => Promise<WikiDocument | null>;
  edit: (params: Omit<WikiEditParams, 'doc_id'>) => Promise<WikiDocument>;
  patch: (params: Omit<WikiPatchParams, 'doc_id'>) => Promise<WikiDocument>;
  publish: (params: Omit<WikiPublishParams, 'doc_id'>) => Promise<WikiDocument>;
  archive: (why?: string) => Promise<WikiDocument>;
  restore: (status?: DocStatus, why?: string) => Promise<WikiDocument>;
  comment: (body: string) => Promise<WikiComment>;
  propose: (params: Omit<WikiProposeParams, 'doc_id'>) => Promise<WikiProposal>;
}

export function useDistriDocument(options: UseDistriDocumentOptions = {}): UseDistriDocumentResult {
  const {
    client: explicitClient,
    config,
    docId,
    spaceId,
    path,
    rev,
    autoLoad = true,
  } = options;
  const client = useResolvedWikiClient(explicitClient, config);

  const [document, setDocument] = useState<WikiDocument | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const activeDocId = docId ?? document?.doc_id;

  const reload = useCallback(async (): Promise<WikiDocument | null> => {
    if (!client) return null;
    if (!docId && !(spaceId && path)) return null;
    setIsLoading(true);
    setError(null);
    try {
      const doc = await client.show({
        ...(docId ? { doc_id: docId } : {}),
        ...(spaceId ? { space_id: spaceId } : {}),
        ...(path ? { path } : {}),
        ...(rev !== undefined ? { rev } : {}),
      });
      setDocument(doc);
      return doc;
    } catch (err) {
      const e = toError(err);
      setError(e);
      return null;
    } finally {
      setIsLoading(false);
    }
  }, [client, docId, spaceId, path, rev]);

  useEffect(() => {
    if (!autoLoad || !client) return;
    if (!docId && !(spaceId && path)) return;
    void reload();
  }, [autoLoad, client, docId, spaceId, path, reload]);

  const requireDocId = useCallback((): string => {
    if (!activeDocId) throw new Error('No document loaded (docId is required)');
    return activeDocId;
  }, [activeDocId]);

  const edit = useCallback(
    async (params: Omit<WikiEditParams, 'doc_id'>): Promise<WikiDocument> => {
      if (!client) throw new Error('DistriWikiClient is not configured');
      const id = requireDocId();
      setIsSaving(true);
      setError(null);
      try {
        const updated = await client.edit({ ...params, doc_id: id });
        setDocument(updated);
        return updated;
      } catch (err) {
        const e = toError(err);
        setError(e);
        throw e;
      } finally {
        setIsSaving(false);
      }
    },
    [client, requireDocId],
  );

  const patch = useCallback(
    async (params: Omit<WikiPatchParams, 'doc_id'>): Promise<WikiDocument> => {
      if (!client) throw new Error('DistriWikiClient is not configured');
      const id = requireDocId();
      setIsSaving(true);
      setError(null);
      try {
        const updated = await client.patch({ ...params, doc_id: id });
        setDocument(updated);
        return updated;
      } catch (err) {
        const e = toError(err);
        setError(e);
        throw e;
      } finally {
        setIsSaving(false);
      }
    },
    [client, requireDocId],
  );

  const publish = useCallback(
    async (params: Omit<WikiPublishParams, 'doc_id'>): Promise<WikiDocument> => {
      if (!client) throw new Error('DistriWikiClient is not configured');
      const id = requireDocId();
      setIsSaving(true);
      setError(null);
      try {
        const updated = await client.publish({ ...params, doc_id: id });
        setDocument(updated);
        return updated;
      } catch (err) {
        const e = toError(err);
        setError(e);
        throw e;
      } finally {
        setIsSaving(false);
      }
    },
    [client, requireDocId],
  );

  const archive = useCallback(
    async (why?: string): Promise<WikiDocument> => {
      if (!client) throw new Error('DistriWikiClient is not configured');
      const id = requireDocId();
      setIsSaving(true);
      setError(null);
      try {
        const updated = await client.archive(id, why);
        setDocument(updated);
        return updated;
      } catch (err) {
        const e = toError(err);
        setError(e);
        throw e;
      } finally {
        setIsSaving(false);
      }
    },
    [client, requireDocId],
  );

  const restore = useCallback(
    async (status: DocStatus = 'draft', why?: string): Promise<WikiDocument> => {
      if (!client) throw new Error('DistriWikiClient is not configured');
      const id = requireDocId();
      setIsSaving(true);
      setError(null);
      try {
        const updated = await client.restore(id, status, why);
        setDocument(updated);
        return updated;
      } catch (err) {
        const e = toError(err);
        setError(e);
        throw e;
      } finally {
        setIsSaving(false);
      }
    },
    [client, requireDocId],
  );

  const comment = useCallback(
    async (body: string): Promise<WikiComment> => {
      if (!client) throw new Error('DistriWikiClient is not configured');
      const id = requireDocId();
      setError(null);
      try {
        return await client.comment({ doc_id: id, body });
      } catch (err) {
        const e = toError(err);
        setError(e);
        throw e;
      }
    },
    [client, requireDocId],
  );

  const propose = useCallback(
    async (params: Omit<WikiProposeParams, 'doc_id'>): Promise<WikiProposal> => {
      if (!client) throw new Error('DistriWikiClient is not configured');
      const id = requireDocId();
      setError(null);
      try {
        return await client.propose({ ...params, doc_id: id });
      } catch (err) {
        const e = toError(err);
        setError(e);
        throw e;
      }
    },
    [client, requireDocId],
  );

  return {
    document,
    isLoading,
    isSaving,
    error,
    reload,
    edit,
    patch,
    publish,
    archive,
    restore,
    comment,
    propose,
  };
}

// ── useDistriExport ────────────────────────────────────────────────────

export interface UseDistriExportOptions {
  client?: DistriWikiClient | null;
  config?: DistriWikiClientConfig;
}

export interface UseDistriExportResult {
  lastExport: WikiExportResponse | null;
  lastReportExport: ExportDocument | null;
  isExporting: boolean;
  error: Error | null;
  exportDocument: (
    docId: string,
    target?: ExportTarget,
    rev?: number,
    docParams?: Record<string, unknown>,
  ) => Promise<WikiExportResponse>;
  exportReport: (
    reportId: string,
    input?: ExportAnalyticsReportInput,
  ) => Promise<ExportDocument>;
  reset: () => void;
}

export function useDistriExport(options: UseDistriExportOptions = {}): UseDistriExportResult {
  const client = useResolvedWikiClient(options.client, options.config);
  const [lastExport, setLastExport] = useState<WikiExportResponse | null>(null);
  const [lastReportExport, setLastReportExport] = useState<ExportDocument | null>(null);
  const [isExporting, setIsExporting] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const exportDocument = useCallback(
    async (
      docId: string,
      target: ExportTarget = 'markdown',
      rev?: number,
      docParams?: Record<string, unknown>,
    ): Promise<WikiExportResponse> => {
      if (!client) throw new Error('DistriWikiClient is not configured');
      setIsExporting(true);
      setError(null);
      try {
        const res = await client.exportDocument(docId, target, rev, docParams);
        setLastExport(res);
        if (res.export) setLastReportExport(res.export);
        return res;
      } catch (err) {
        const e = toError(err);
        setError(e);
        throw e;
      } finally {
        setIsExporting(false);
      }
    },
    [client],
  );

  const exportReport = useCallback(
    async (reportId: string, input?: ExportAnalyticsReportInput): Promise<ExportDocument> => {
      if (!client) throw new Error('DistriWikiClient is not configured');
      setIsExporting(true);
      setError(null);
      try {
        const res = await client.exportAnalyticsReport(reportId, input);
        setLastReportExport(res);
        return res;
      } catch (err) {
        const e = toError(err);
        setError(e);
        throw e;
      } finally {
        setIsExporting(false);
      }
    },
    [client],
  );

  const reset = useCallback(() => {
    setLastExport(null);
    setLastReportExport(null);
    setError(null);
  }, []);

  return {
    lastExport,
    lastReportExport,
    isExporting,
    error,
    exportDocument,
    exportReport,
    reset,
  };
}

// ── useDistriAnalytics ─────────────────────────────────────────────────

export interface UseDistriAnalyticsOptions {
  client?: DistriWikiClient | null;
  config?: DistriWikiClientConfig;
  spaceId?: string;
  /** Automatically fetch registered cubes on mount. Defaults to `false`. */
  autoLoadCubes?: boolean;
  /** Automatically fetch reports on mount. Defaults to `false`. */
  autoLoadReports?: boolean;
}

export interface UseDistriAnalyticsResult {
  cubes: AnalyticsCubeConfig[];
  reports: WikiDocument[];
  lastQueryResult: RemoteQueryResponse | null;
  isLoading: boolean;
  error: Error | null;
  loadCubes: () => Promise<AnalyticsCubeConfig[]>;
  upsertCube: (slug: string, input: UpsertAnalyticsCubeInput) => Promise<AnalyticsCubeConfig>;
  deleteCube: (cubeConfigId: string) => Promise<void>;
  query: (input: ExecuteAnalyticsQueryInput) => Promise<RemoteQueryResponse>;
  loadReports: (params?: ListAnalyticsReportsParams) => Promise<WikiDocument[]>;
  createReport: (input: CreateAnalyticsReportInput) => Promise<WikiDocument>;
  refreshReport: (
    reportId: string,
    docParams?: Record<string, unknown>,
  ) => Promise<RefreshAnalyticsReportResponse>;
}

export function useDistriAnalytics(
  options: UseDistriAnalyticsOptions = {},
): UseDistriAnalyticsResult {
  const {
    client: explicitClient,
    config,
    spaceId,
    autoLoadCubes = false,
    autoLoadReports = false,
  } = options;
  const client = useResolvedWikiClient(explicitClient, config);

  const [cubes, setCubes] = useState<AnalyticsCubeConfig[]>([]);
  const [reports, setReports] = useState<WikiDocument[]>([]);
  const [lastQueryResult, setLastQueryResult] = useState<RemoteQueryResponse | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const loadCubes = useCallback(async (): Promise<AnalyticsCubeConfig[]> => {
    if (!client) throw new Error('DistriWikiClient is not configured');
    setIsLoading(true);
    setError(null);
    try {
      const list = await client.listAnalyticsCubes();
      setCubes(list);
      return list;
    } catch (err) {
      const e = toError(err);
      setError(e);
      throw e;
    } finally {
      setIsLoading(false);
    }
  }, [client]);

  const upsertCube = useCallback(
    async (slug: string, input: UpsertAnalyticsCubeInput): Promise<AnalyticsCubeConfig> => {
      if (!client) throw new Error('DistriWikiClient is not configured');
      setError(null);
      try {
        const cfg = await client.upsertAnalyticsCubeBySlug(slug, input);
        setCubes((prev) => [...prev.filter((c) => c.id !== cfg.id), cfg]);
        return cfg;
      } catch (err) {
        const e = toError(err);
        setError(e);
        throw e;
      }
    },
    [client],
  );

  const deleteCube = useCallback(
    async (cubeConfigId: string): Promise<void> => {
      if (!client) throw new Error('DistriWikiClient is not configured');
      setError(null);
      try {
        await client.deleteAnalyticsCube(cubeConfigId);
        setCubes((prev) => prev.filter((c) => c.id !== cubeConfigId));
      } catch (err) {
        const e = toError(err);
        setError(e);
        throw e;
      }
    },
    [client],
  );

  const query = useCallback(
    async (input: ExecuteAnalyticsQueryInput): Promise<RemoteQueryResponse> => {
      if (!client) throw new Error('DistriWikiClient is not configured');
      setIsLoading(true);
      setError(null);
      try {
        const res = await client.queryAnalytics(input);
        setLastQueryResult(res);
        return res;
      } catch (err) {
        const e = toError(err);
        setError(e);
        throw e;
      } finally {
        setIsLoading(false);
      }
    },
    [client],
  );

  const loadReports = useCallback(
    async (params?: ListAnalyticsReportsParams): Promise<WikiDocument[]> => {
      if (!client) throw new Error('DistriWikiClient is not configured');
      setIsLoading(true);
      setError(null);
      try {
        const list = await client.listAnalyticsReports({
          ...(spaceId ? { space_id: spaceId } : {}),
          ...(params ?? {}),
        });
        setReports(list);
        return list;
      } catch (err) {
        const e = toError(err);
        setError(e);
        throw e;
      } finally {
        setIsLoading(false);
      }
    },
    [client, spaceId],
  );

  const createReport = useCallback(
    async (input: CreateAnalyticsReportInput): Promise<WikiDocument> => {
      if (!client) throw new Error('DistriWikiClient is not configured');
      setError(null);
      try {
        const created = await client.createAnalyticsReport(input);
        setReports((prev) => [created, ...prev.filter((r) => r.doc_id !== created.doc_id)]);
        return created;
      } catch (err) {
        const e = toError(err);
        setError(e);
        throw e;
      }
    },
    [client],
  );

  const refreshReport = useCallback(
    async (
      reportId: string,
      docParams?: Record<string, unknown>,
    ): Promise<RefreshAnalyticsReportResponse> => {
      if (!client) throw new Error('DistriWikiClient is not configured');
      setIsLoading(true);
      setError(null);
      try {
        return await client.refreshAnalyticsReport(reportId, docParams);
      } catch (err) {
        const e = toError(err);
        setError(e);
        throw e;
      } finally {
        setIsLoading(false);
      }
    },
    [client],
  );

  useEffect(() => {
    if (!autoLoadCubes || !client) return;
    void loadCubes().catch(() => {});
  }, [autoLoadCubes, client, loadCubes]);

  useEffect(() => {
    if (!autoLoadReports || !client) return;
    void loadReports().catch(() => {});
  }, [autoLoadReports, client, loadReports]);

  return {
    cubes,
    reports,
    lastQueryResult,
    isLoading,
    error,
    loadCubes,
    upsertCube,
    deleteCube,
    query,
    loadReports,
    createReport,
    refreshReport,
  };
}
