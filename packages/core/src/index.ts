// Core exports
export * from './types';
export type { LLMResponse } from './types';
export * from './events';
export * from './runtime-record';
// Durable runs and tasks. Named, not `export *`: the wire mappers
// (taskRowFromWire, newTaskToWire, …) are the client's internals.
export {
  DURABLE_RUNS_EXTENSION_URI,
  ToolCallClosedError,
  TaskRetryConflictError,
  cardHasDurableRuns,
  TASK_ROW_STATES,
  isTaskRowStateTerminal,
  safeLink,
} from './durable-runs';
export type {
  PendingCallKind,
  PendingCallStatus,
  PendingCall,
  ClaimPendingCallResult,
  CompleteToolOutcome,
  CompleteToolRetryOptions,
  RunParkedEvent,
  StreamClosedEvent,
  TaskRowState,
  QuestionKind,
  Question,
  QuestionAnswer,
  TaskFile,
  TaskOutput,
  TaskChildCounts,
  TaskRow,
  TaskStartedBy,
  TaskDetail,
  TaskKind,
  TaskInputSchema,
  TaskInputProperty,
  NewTask,
  TaskCounts,
  TaskListQuery,
  TaskCountsQuery,
  TaskOrder,
  TaskStateFilter,
  TaskPage,
  TaskStep,
  TaskQuestion,
  TaskDetailQuery,
  TaskRetryOptions,
  TaskRetryResult,
  TaskThreadOrder,
  TaskThreadQuery,
  TaskThreadLatest,
  TaskThread,
  TaskThreadPage,
  TaskEventType,
  TaskEvent,
} from './durable-runs';
export * from './a2a';
export * from './distri-client';
export * from './end-users';
export * from './agent';
export * from './tool-registry';
export type { A2AStreamDecoderOptions } from './encoder';
export {
  convertA2AMessageToDistri,
  convertA2AStatusUpdateToDistri,
  convertA2APartToDistri,
  convertDistriMessageToA2A,
  convertDistriPartToA2A,
  extractTextFromDistriMessage,
  extractToolCallsFromDistriMessage,
  extractToolResultsFromDistriMessage,
  decodeA2AStreamEvent,
  A2AStreamDecoder,
  processA2AMessagesData,
  processA2AStreamData,
} from './encoder';

export { uuid, uuidv4 } from './uuid';

// Workflow types and runner
export * from './workflow';
export * from './workflow-runner';

// Typed Invocation surface (sub-agent dispatch model)
export * from './invocation';

// Variable resolution and HTTP request handler
export * from './resolve';
export { SecretCache } from './secret-cache';
export { executeHttpRequest as executeHttpRequestWithSecrets } from './http-request-handler';

// HTTP request types and auto-detect handler
export * from './http-request';

// Background client tools: serve the client tool calls of runs this tab did not start (T6084 N5)
export {
  BackgroundCallRunner,
  listBackgroundCalls,
  claimBackgroundCall,
  renewBackgroundCall,
  releaseBackgroundCall,
  backgroundCallFromWire,
  completeBackgroundCall,
  backgroundCredentialKey,
  compareCredentialKeys,
  TokenRefusedError,
  tokenIdentity,
  tokenSubject,
  BACKGROUND_CLAIM_LEASE_SECS,
  BACKGROUND_RENEW_EVERY_MS,
  BACKGROUND_TOOL_FAILED,
  CLIENT_TOOL_WAITING,
  CLIENT_TOOL_CLAIMED,
  CLIENT_TOOL_CLOSED,
} from './background-calls';
export type {
  BackgroundCall,
  BackgroundCard,
  BackgroundRun,
  BackgroundCallsState,
  BackgroundToolSpec,
  BackgroundRunContext,
  BackgroundEventSource,
  BackgroundCallRunnerOptions,
  BackgroundCallsClient,
  RequestHeaders,
  BackgroundCompleteOutcome,
  BackgroundCompleteRetry,
  LeaseOutcome,
  UnloadTarget,
} from './background-calls';

// Rate limits: retries of the writes that must not be lost, and polls that wait out a 429 (T8378)
export {
  sendWithRetry,
  retryAfterMs,
  retryAfterOfError,
  rateLimitedForMs,
  backoffMs,
  isRetryableStatus,
  isRequestFailure,
  fingerprint,
  RateLimitGate,
  WRITE_RETRY_TOTAL_MS,
  DEFAULT_RETRY_AFTER_MS,
  MAX_RETRY_AFTER_MS,
} from './rate-limit';
export type { WriteRetryOptions, ChannelLike, ChannelFactory, RateLimited } from './rate-limit';
// One poller per resource across a person's tabs (T8378)
export { SharedPoller } from './shared-poller';
export type { SharedPollerOptions, SharedPollerEnv, SharedPollerRole, LockManagerLike, VisibilityLike } from './shared-poller';

// Distri Wiki, Spyglass Analytics & Document Export SDK (T856 / T830 / T831 / T835)
export * from './wiki';
