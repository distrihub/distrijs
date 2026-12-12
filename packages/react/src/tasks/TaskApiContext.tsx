import { createContext, useContext, type ReactNode } from 'react';
import type { DistriClient } from '@distri/core';
import { useDistri } from '../DistriProvider';

/**
 * The calls the task hooks and parts use. A `DistriClient` is one; so is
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
>;

const TaskApiContext = createContext<TaskApi | null>(null);

/**
 * Overrides the task API for the parts under it (a mock, or a client other
 * than `DistriProvider`'s). Without it the hooks use `DistriProvider`'s client.
 */
export function TaskApiProvider({ api, children }: { api: TaskApi; children: ReactNode }) {
  return <TaskApiContext.Provider value={api}>{children}</TaskApiContext.Provider>;
}

/** The task API in scope: `TaskApiProvider`'s, else `DistriProvider`'s client, else null while it loads. */
export function useTaskApi(): TaskApi | null {
  const override = useContext(TaskApiContext);
  const { client } = useDistri();
  return override ?? client;
}
