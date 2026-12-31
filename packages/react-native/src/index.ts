export { DistriNativeProvider, useDistriNative } from './DistriNativeProvider';
export type { DistriNativeProviderProps, DistriNativeContextValue } from './DistriNativeProvider';
export { useAgent } from './useAgent';
export type { UseAgentOptions, UseAgentResult } from './useAgent';
export { useChat } from './useChat';
export type { UseChatOptions, UseChatReturn, SendMessageOptions, InterruptOptions, QueuedMessage } from './useChat';
export { useTurnLifecycle } from './useTurnLifecycle';
export type { UseTurnLifecycleResult } from './useTurnLifecycle';
export { useTaskStreaming } from './useTaskStreaming';
export type { UseTaskStreamingOptions, UseTaskStreamingReturn } from './useTaskStreaming';
export { TaskView } from './TaskView';
export type { TaskViewProps } from './TaskView';
export { Chat } from './Chat';
export type { ChatProps, ChatHeaderHelpers } from './Chat';
export { ChatMessageList } from './ChatMessageList';
export type { ChatMessageListProps } from './ChatMessageList';
export { ChatInput } from './ChatInput';
export type { ChatInputProps, NativeImageAttachment } from './ChatInput';
export { createChatStore } from './chatStateStore';
export type { ChatStore, ChatState, ChatStateStore, ToolCallState, TaskState, PlanState } from './chatStateStore';
export type { NativeToolRendererProps, NativeToolRendererMap, NativeUiToolProps, NativeUiTool, RenderingMode } from './types';
export { MessageRenderer } from './renderers/MessageRenderer';
export { ToolExecutionRenderer } from './renderers/ToolExecutionRenderer';
export { ContextRow } from './renderers/ContextRow';
export type { ContextRowProps } from './renderers/ContextRow';
export { SubTaskTree } from './renderers/SubTaskTree';
export { SubTaskCard, SubTaskContext, nestedTaskIds, tasksOfCall } from './renderers/SubTaskCard';
export type { SubTaskCardProps, SubTaskScope } from './renderers/SubTaskCard';
export type { SubTaskTreeProps } from './renderers/SubTaskTree';
export { Markdown, parseMarkdown } from './Markdown';
export type { MarkdownProps, MarkdownBlock } from './Markdown';
export { DistriThemeProvider, useDistriTheme, createNativeTheme, defaultNativeTheme } from './theme';
export type { DistriNativeTheme, DistriNativeThemeInput, DistriNativeStyleOverrides } from './theme';
export { LoadingStrip, DEFAULT_LOADING_WORDS } from './renderers/LoadingStrip';
export type { LoadingStripProps } from './renderers/LoadingStrip';
export { isVisibleMessage, isVisiblePart, isAwaitingReply, resolveVisibleMessages, HIDDEN_TOOL_NAMES } from './messageVisibility';
export { useThreads } from './useThreads';
export type { UseThreadsOptions, UseThreadsResult } from './useThreads';
export { ThreadPicker } from './ThreadPicker';
export type { ThreadPickerProps } from './ThreadPicker';
export { useThreadHistory } from './useThreadHistory';
export type { UseThreadHistoryResult } from './useThreadHistory';
export { useAgentList } from './useAgentList';
export type { UseAgentListResult } from './useAgentList';
export { ToolSteps } from './renderers/ToolSteps';
export type { ToolStepsProps } from './renderers/ToolSteps';
export { TranscriptBlockView } from './renderers/TranscriptBlock';
export type { TranscriptBlockContext } from './renderers/TranscriptBlock';

// Tasks, questions and live updates: the same hooks as @distri/react, with no
// DOM. DistriNativeProvider feeds them its client; pass `fetchImpl: fetch`
// from 'expo/fetch' in its config for the live stream, else they poll.
// Named, not `export *` (tsup drops a star re-export of an external from the ESM export list).
export {
  TaskApiProvider,
  DefaultTaskApiProvider,
  useTaskApi,
  TaskEventHub,
  taskEventHubFor,
  useTaskLive,
  useTasks,
  useTask,
  useCreateTasks,
  useTaskCounts,
  useTaskKinds,
  useTaskPage,
  useTaskThreads,
  useRetryTask,
  useQuestions,
  createMockTaskApi,
  mockTaskRow,
} from '@distri/state/react';
export type {
  TaskApi,
  TaskLiveMode,
  TaskLiveOptions,
  TaskLiveVerdict,
  UseTasksOptions,
  UseTasksResult,
  UseTaskResult,
  UseTaskOptions,
  UseTaskPageResult,
  UseTaskThreadsResult,
  UseRetryTaskResult,
  UseCreateTasksResult,
  UseTaskCountsResult,
  UseTaskKindsResult,
  UseQuestionsResult,
  MockTaskApi,
  MockTaskApiOptions,
} from '@distri/state/react';

// Headless Distri Wiki, Document, Export & Spyglass Analytics hooks (T856)
// Platform-agnostic hooks identical to `@distri/react` so Web and Expo Mobile share one SDK.
export {
  WikiClientProvider,
  useWikiClient,
  useDistriWiki,
  useDistriDocument,
  useDistriExport,
  useDistriAnalytics,
} from '@distri/state/react';
export type {
  WikiClientProviderProps,
  UseDistriWikiOptions,
  UseDistriWikiResult,
  UseDistriDocumentOptions,
  UseDistriDocumentResult,
  UseDistriExportOptions,
  UseDistriExportResult,
  UseDistriAnalyticsOptions,
  UseDistriAnalyticsResult,
} from '@distri/state/react';
export {
  DistriWikiClient,
  DistriWikiRpcError,
  createInMemoryDistriWikiStub,
  computeEditDiff,
} from '@distri/core';
export type {
  DistriWikiClientConfig,
  SpaceKind,
  WikiSpaceKind,
  DocForm,
  WikiDocForm,
  DocStatus,
  WikiDocStatus,
  WikiLifecycleStatus,
  DocVisibility,
  WikiVisibility,
  ReadScope,
  DocumentFormat,
  WikiDocumentFormat,
  WikiSpaceSummary,
  WikiPageIndexEntry,
  WikiDocument,
  WikiRevision,
  WikiProposal,
  WikiComment,
  WikiBlobRecord,
  ExportTarget,
  ExportDocument,
  DocumentBlock,
  FrozenSpyglassSnapshot,
  WikiExportRequest,
  WikiExportResponse,
  AnalyticsCubeConfig,
  UpsertAnalyticsCubeInput,
  SpyglassQuery,
  SpyglassColumn,
  RemoteQueryMeta,
  RemoteQueryResponse,
  ExecuteAnalyticsQueryInput,
  CreateAnalyticsReportInput,
  ListAnalyticsReportsParams,
  ExportAnalyticsReportInput,
  RefreshAnalyticsReportResponse,
  TasksQueryParams,
  TasksQueryResult,
  ReflectionSignal,
  ReflectionSignalAck,
  EditDiffMetrics,
} from '@distri/core';
