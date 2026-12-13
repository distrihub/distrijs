// The task hooks live in @distri/state/react (DOM-free, shared with
// @distri/react-native). Named, not `export *`: with @distri/state external,
// tsup turns `export *` into a runtime namespace copy that the ESM build's
// export list drops.
export {
  TaskApiProvider,
  DefaultTaskApiProvider,
  useTaskApi,
  TaskEventHub,
  useTaskLive,
  useTasks,
  useTask,
  useCreateTasks,
  useTaskCounts,
  useTaskKinds,
  useQuestions,
  createMockTaskApi,
  mockTaskRow,
} from '@distri/state/react';
export type {
  TaskApi,
  TaskLiveMode,
  TaskLiveOptions,
  UseTasksOptions,
  UseTasksResult,
  UseTaskResult,
  UseCreateTasksResult,
  UseTaskCountsResult,
  UseTaskKindsResult,
  UseQuestionsResult,
  MockTaskApi,
  MockTaskApiOptions,
} from '@distri/state/react';
