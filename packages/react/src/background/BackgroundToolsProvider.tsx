import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  BackgroundCallRunner,
  type BackgroundCall,
  type BackgroundCallsState,
  type BackgroundCard,
  type BackgroundEventSource,
  type BackgroundRun,
  type BackgroundToolSpec,
  type DistriClient,
  type QuestionAnswer,
  type ToolWaitsOnPerson,
} from '@distri/core';
import { taskEventHubFor } from '@distri/state/react';

/** A layout effect in a browser; a plain effect on the server. */
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

/** What a background tool's own card gets (`render`). */
export interface BackgroundCallRenderProps {
  call: BackgroundCall;
  input: any;
  /** Sends the tool's result (`respond({approved: true})`); the first answer wins. */
  respond: (value: unknown) => Promise<void>;
  /** Answers through `POST /v1/pending-calls/{id}/answer` instead. */
  answer: (answer: QuestionAnswer) => Promise<void>;
  status: BackgroundCard['status'];
  /** Who answered, when it was answered elsewhere. */
  answeredBy?: string;
  error?: Error;
}

/**
 * A tool as `<DistriProvider tools={…}>` takes it: any client tool. Only those
 * with `background: true` serve background tasks. A look-up has a `handler`;
 * a tool that waits on a person (`waitsOnPerson`) shows a card, its own
 * (`render`) or the ready-made one.
 */
export interface BackgroundClientTool {
  name: string;
  description?: string;
  parameters?: object;
  background?: boolean;
  waitsOnPerson?: ToolWaitsOnPerson;
  waits_on_person?: ToolWaitsOnPerson;
  handler?: BackgroundToolSpec['handler'];
  render?: (props: BackgroundCallRenderProps) => ReactNode;
  [key: string]: unknown;
}

export interface BackgroundCallsContextValue extends BackgroundCallsState {
  /** False when no tool has `background: true`, or serving is off. */
  enabled: boolean;
  /** This tab's id on claims. */
  instanceId?: string;
  respond: (callId: string, value: unknown) => Promise<void>;
  answer: (callId: string, answer: QuestionAnswer) => Promise<void>;
  dismiss: (callId: string) => void;
  /** The registered tool of a call (for its `render`). */
  toolFor: (name: string) => BackgroundClientTool | undefined;
}

const EMPTY: BackgroundCallsState = { running: [], cards: [], recent: [] };

const notReady = () => Promise.reject(new Error('Background client tools are not running'));

const BackgroundCallsContext = createContext<BackgroundCallsContextValue>({
  ...EMPTY,
  enabled: false,
  respond: notReady,
  answer: notReady,
  dismiss: () => {},
  toolFor: () => undefined,
});

export interface BackgroundToolsProviderProps {
  client: DistriClient | null;
  /**
   * A person is signed in and auth is ready (default true). False stops serving:
   * the held calls are given back, running handlers abort, and the cards clear.
   * The one exception is {@link refreshing}.
   */
  ready?: boolean;
  /**
   * A token refresh is under way (an embed's provisioner, near expiry). While it
   * is, serving that already runs for the same person and client goes on, even
   * though `ready` is false: nothing is aborted, given back or run twice.
   */
  refreshing?: boolean;
  /**
   * Who is signed in (a user and workspace key). A change stops serving for the
   * previous person (their claims given back, their cards cleared) and starts
   * afresh for the new one.
   */
  identity?: string | null;
  tools?: BackgroundClientTool[];
  /** Serve background calls (default true). A per-person switch turns it off. */
  enabled?: boolean;
  /** Options for the runner (tests: lease, renew interval, an event source). */
  runnerOptions?: {
    leaseSecs?: number;
    renewEveryMs?: number;
    pollMs?: number;
    events?: BackgroundEventSource;
    instanceId?: string;
    onError?: (error: unknown, call?: BackgroundCall) => void;
  };
  children?: ReactNode;
}

function backgroundNames(tools: BackgroundClientTool[] | undefined): string {
  return (tools ?? [])
    .filter((t) => t.background === true)
    .map((t) => t.name)
    .sort()
    .join(',');
}

/**
 * Serves the background client tool calls this person may take while the app
 * is open: lists and follows them (on the task hooks' live stream), claims and
 * runs look-ups, and keeps cards for those that wait on a person. Gives back
 * what it holds on unmount and when the tab closes. `DistriProvider` renders
 * it; an app with its own provider renders it under that.
 */
export function BackgroundToolsProvider({
  client,
  tools,
  ready = true,
  refreshing = false,
  identity = null,
  enabled = true,
  runnerOptions,
  children,
}: BackgroundToolsProviderProps) {
  const [state, setState] = useState<BackgroundCallsState>(EMPTY);
  const [runner, setRunner] = useState<BackgroundCallRunner | null>(null);
  const toolsRef = useRef(tools ?? []);
  const optionsRef = useRef(runnerOptions);
  // Refs follow the props after each commit (never written during render); a layout
  // effect runs before the runner's effect below, so a new runner sees the latest.
  useIsomorphicLayoutEffect(() => {
    toolsRef.current = tools ?? [];
    optionsRef.current = runnerOptions;
  });
  const names = backgroundNames(tools);
  // Whom serving runs for (the last commit's). It starts when ready, and goes on through
  // a token refresh only for the same client and person; sign-out, another person or
  // another client stop it.
  const [serving, setServing] = useState<{ client: DistriClient; identity: string | null } | null>(null);
  const serve =
    !!client &&
    enabled &&
    names.length > 0 &&
    (ready || (refreshing && !!serving && serving.client === client && serving.identity === identity));
  useEffect(() => {
    const next = serve && client ? { client, identity } : null;
    setServing((was) => (was?.client === next?.client && was?.identity === next?.identity ? was : next));
  }, [serve, client, identity]);
  const activeClient = serve ? client : null;

  useEffect(() => {
    const client = activeClient;
    if (!client) return;
    const opts = optionsRef.current ?? {};
    const r = new BackgroundCallRunner({
      client,
      tools: toolsRef.current,
      leaseSecs: opts.leaseSecs,
      renewEveryMs: opts.renewEveryMs,
      pollMs: opts.pollMs,
      instanceId: opts.instanceId,
      events: opts.events ?? taskEventHubFor(client),
      onError: opts.onError,
      onChange: setState,
    });
    setRunner(r);
    r.start();
    return () => {
      setRunner(null);
      setState(EMPTY);
      void r.stop();
    };
  }, [activeClient, identity]);

  // New handlers, and new names (a refresh), without a new runner.
  useEffect(() => {
    runner?.setTools(toolsRef.current);
  }, [runner, tools]);

  const value = useMemo<BackgroundCallsContextValue>(
    () => ({
      ...state,
      enabled: !!runner,
      instanceId: runner?.instanceId,
      respond: (callId, v) => (runner ? runner.respond(callId, v) : notReady()),
      answer: (callId, a) => (runner ? runner.answer(callId, a) : notReady()),
      dismiss: (callId) => runner?.dismiss(callId),
      toolFor: (name) => toolsRef.current.find((t) => t.name === name),
    }),
    [state, runner],
  );

  return <BackgroundCallsContext.Provider value={value}>{children}</BackgroundCallsContext.Provider>;
}

export interface UseBackgroundCallsOptions {
  /** Only the calls of this task. */
  taskId?: string;
  /** Keep cards answered here or closed elsewhere (default true, until dismissed). */
  includeClosed?: boolean;
}

export interface UseBackgroundCallsResult {
  enabled: boolean;
  instanceId?: string;
  /** Calls waiting on this person, as cards. */
  cards: BackgroundCard[];
  /** Look-ups running in this tab now. */
  running: BackgroundCall[];
  /** The last look-ups this tab ran ("lookup_customer ran here 10:02"). */
  recent: BackgroundRun[];
  respond: (callId: string, value: unknown) => Promise<void>;
  answer: (callId: string, answer: QuestionAnswer) => Promise<void>;
  dismiss: (callId: string) => void;
  toolFor: (name: string) => BackgroundClientTool | undefined;
}

/**
 * The background client tool calls of this tab: the cards waiting on this
 * person, the look-ups running here and the ones that ran. Needs
 * `<DistriProvider tools={…}>` with at least one `background: true` tool.
 */
export function useBackgroundCalls(options: UseBackgroundCallsOptions = {}): UseBackgroundCallsResult {
  const ctx = useContext(BackgroundCallsContext);
  const { taskId, includeClosed = true } = options;
  return useMemo(() => {
    const byTask = <T extends { taskId: string }>(c: T) => !taskId || c.taskId === taskId;
    return {
      enabled: ctx.enabled,
      instanceId: ctx.instanceId,
      cards: ctx.cards.filter((c) => byTask(c.call) && (includeClosed || c.status === 'waiting' || c.status === 'sending')),
      running: ctx.running.filter(byTask),
      recent: ctx.recent.filter((r) => byTask(r.call)),
      respond: ctx.respond,
      answer: ctx.answer,
      dismiss: ctx.dismiss,
      toolFor: ctx.toolFor,
    };
  }, [ctx, taskId, includeClosed]);
}
