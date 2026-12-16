import { createContext, createElement, useContext, type ReactNode } from 'react';
import type { DistriClient } from '@distri/core';

/**
 * The calls the task hooks use. A `DistriClient` is one; so is
 * {@link createMockTaskApi}, which a product builds against before the
 * server lands (and Storybook shows).
 */
export type TaskApi = Pick<
  DistriClient,
  | 'listTaskRows'
  | 'getTaskDetail'
  | 'createTask'
  | 'createTasks'
  | 'cancelTaskById'
  | 'getTaskCounts'
  | 'listTaskKinds'
  | 'listQuestions'
  | 'answerQuestion'
  | 'subscribeEvents'
> &
  // Added with the Tasks redesign: optional so a TaskApi written for 0.6.0-rc
  // still type-checks. The hooks that need one report an error without it.
  Partial<Pick<DistriClient, 'listTaskPage' | 'listTaskThreads' | 'retryTask'>>;

/** An explicit API (`TaskApiProvider`): a mock, or a client other than the app's. */
const TaskApiContext = createContext<TaskApi | null>(null);
/** The app's client, supplied by `DistriProvider` (web) or `DistriNativeProvider` (React Native). */
const DefaultTaskApiContext = createContext<TaskApi | null>(null);

/** Overrides the task API for the hooks and parts under it. */
export function TaskApiProvider({ api, children }: { api: TaskApi; children?: ReactNode }) {
  return createElement(TaskApiContext.Provider, { value: api }, children);
}

/**
 * The app-wide client for the task hooks. The Distri providers render it;
 * an app wires it itself only with its own provider.
 */
export function DefaultTaskApiProvider({ api, children }: { api: TaskApi | null; children?: ReactNode }) {
  return createElement(DefaultTaskApiContext.Provider, { value: api }, children);
}

/** The task API in scope: `TaskApiProvider`'s, else the Distri provider's client, else null while it loads. */
export function useTaskApi(): TaskApi | null {
  const override = useContext(TaskApiContext);
  const fallback = useContext(DefaultTaskApiContext);
  return override ?? fallback;
}
