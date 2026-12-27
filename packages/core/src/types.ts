// Distri Framework Types - Based on A2A Protocol and SSE
import { AgentSkill, Message, Task, TaskArtifactUpdateEvent, TaskStatusUpdateEvent } from '@a2a-js/sdk';
import { DistriEvent } from './events';
import { Agent } from './agent';
import type { Invocation } from './invocation';

/**
 * Message roles supported by Distri
 */
export type MessageRole = 'system' | 'assistant' | 'user' | 'tool' | 'developer';

/**
 * Runtime environment in which the agent executes.
 * Matches Rust's `RuntimeMode` enum in distri-types.
 */
export type RuntimeMode = 'cli' | 'cloud' | 'browser';

/**
 * Definition overrides supplied by the client.
 * Matches Rust's `DefinitionOverrides` in distri-types.
 */
export interface DefinitionOverrides {
  model?: string;
  temperature?: number;
  max_tokens?: number;
  max_iterations?: number;
  instructions?: string;
  use_browser?: boolean;
  remote?: boolean;
  dynamic_tools?: Array<Record<string, unknown>>;
}

/**
 * External tool definition sent to the server.
 * Matches Rust's `ExternalTool` in distri-types.
 */
export interface ExternalToolDefinition {
  name: string;
  description: string;
  parameters: object; // JSON Schema
  is_final?: boolean;
  prompt?: string;
  /** The tool waits on a person; see {@link ToolWaitsOnPerson}. */
  waits_on_person?: ToolWaitsOnPerson;
}

/**
 * Marks a client tool that waits on a person (an approval or a question).
 * The server keeps such a call through compaction and exempts it from the
 * repeated-call guard. Any other value fails the request, so the client
 * sends only these two.
 */
export type ToolWaitsOnPerson = 'approval' | 'question';

/**
 * Dynamic prompt section injected into the template per-call.
 * Matches Rust's `PromptSection` in distri-types.
 */
export interface PromptSection {
  key: string;
  content: string;
}

/**
 * Inbound distributed trace context propagated to the backend.
 * Matches Rust's trace-context shape (W3C-style ids).
 * `trace_id` is 32 lowercase hex chars, `parent_span_id` is 16 lowercase hex chars.
 */
export interface TraceContext {
  trace_id: string;
  parent_span_id: string;
}

/**
 * Metadata sent by clients alongside A2A messages.
 * This is the canonical schema — matches Rust's `ExecutorContextMetadata` in distri-types.
 * All clients (CLI, browser SDK, etc.) serialize this shape.
 */
export interface ExecutorContextMetadata {
  /** Additional context for tools to use, passed as meta in tool calls */
  tool_metadata?: Record<string, unknown>;
  /** Generic metadata */
  metadata?: unknown;
  /** Additional attributes for thread/task */
  additional_attributes?: { thread?: unknown; task?: unknown };
  /** External tools that delegate execution to the client */
  external_tools?: ExternalToolDefinition[];
  /** Definition overrides supplied by the client */
  definition_overrides?: DefinitionOverrides;
  /** Dynamic prompt sections to inject into the template per-call */
  dynamic_sections?: PromptSection[];
  /** Dynamic key-value pairs available in templates per-call */
  dynamic_values?: Record<string, unknown>;
  /** Browser session ID for browser tool integration */
  browser_session_id?: string;
  /** Environment variables passed from the client for execution */
  env_vars?: Record<string, string>;
  /** When true, unsafe tools are simulated via LLM instead of executed */
  dry_run?: boolean;
  /** Runtime environment. Determines which system agent variants to use. */
  runtime_mode?: RuntimeMode;
  /** Arbitrary search tags attached to the resulting spans/traces. */
  tags?: Record<string, string>;
  /** Inbound distributed trace context to continue an existing trace. */
  trace_context?: TraceContext;
  /** Explicit task id to cancel atomically before starting this turn. */
  interrupt_task_id?: string;
  /** Delivery mode: `'next_turn'` (default) or `'interrupt'` (cancel active thread turn first). */
  delivery_mode?: 'next_turn' | 'interrupt';
  /** Client-supplied idempotency key for deduplicating retries and redirects. */
  idempotency_key?: string;
  /**
   * Skills to auto-load at task start (by id), WITHOUT the agent having to
   * call `load_skill` first. Inline skills are injected up-front so the run
   * reaches the actual task without a wasted round-trip; fork-type skills are
   * deferred to explicit dispatch. Maps to the backend's
   * `ExecutorContextMetadata.load_skills`.
   */
  load_skills?: string[];
  /**
   * Dictate fork behaviour for this task: dispatch it as an isolated subtask
   * (child context, returns only a gist to the parent) instead of running
   * inline. Reuses the {@link Invocation} model (targets / context / join /
   * tools). Backend dispatch of a metadata-supplied fork is landing in a
   * follow-up; the field is part of the wire contract now so callers can adopt
   * it. Child runs already surface in chat via the parent/child task tree.
   */
  fork?: Invocation;
}

/**
 * Message metadata structure that matches the backend.
 * The 'parts' field maps part indices to PartMetadata for save filtering.
 */
export interface DistriMessageMetadata {
  /** Per-part metadata indexed by part position (0-based). Parts with save: false
   *  are filtered before DB save; parts with developer: true are skipped by
   *  chat renderers. */
  parts?: Record<number, PartMetadata>;
  /** Session ID for browser sessions */
  session_id?: string;
  /** Browser session ID */
  browser_session_id?: string;
  /** Model/definition overrides */
  definition_overrides?: DefinitionOverrides;
  /** Additional arbitrary metadata */
  [key: string]: unknown;
}

/**
 * Distri-specific message structure with parts
 */
export interface DistriMessage {
  id: string;
  role: MessageRole;
  parts: DistriPart[];
  created_at: number;
  step_id?: string;
  /** The turn's final answer (server `metadata.is_final`); earlier same-turn assistant text is a draft. */
  is_final?: boolean;
  /** The ID of the agent that generated this message (for assistant messages) */
  agent_id?: string;
  /** The name of the agent that generated this message (for assistant messages) */
  agent_name?: string;
  /** Message metadata including parts metadata for save filtering */
  metadata?: DistriMessageMetadata;
  /**
   * Task this message belongs to. Required for the chat store's parent↔child
   * task tree (SubTaskCard filters by `m.taskId === task.id`). Without it,
   * sub-agent text/tool_result messages never land in their owning card.
   */
  taskId?: string;
  /** Parent task when this message was produced inside a sub-agent run. */
  parentTaskId?: string;
}

export interface LlmExecuteOptions {
  thread_id?: string;
  parent_task_id?: string;
  run_id?: string;
  model_settings?: any;
  is_sub_task?: boolean;
  headers?: Record<string, string>;
  agent_id?: string;
  external_id?: string;
  load_history?: boolean;
  title?: string;
}

export interface AssistantWithToolCalls {
  id: string;
  type: 'llm_response';
  timestamp: number;
  content: string;
  tool_calls: any[];
  step_id?: string;
  success: boolean;
  rejected: boolean;
  is_external: boolean;
  reason: string | null;
}

export interface UseToolsOptions {
  agent?: Agent;
  externalTools?: DistriBaseTool[];
  executionOptions?: ToolExecutionOptions;
}

export interface ToolExecutionOptions {
  autoExecute?: boolean;
}

export interface HookMutation {
  dynamic_values: Record<string, any>;
}

export interface HookContext {
  agent_id: string;
  thread_id: string;
  task_id: string;
  run_id: string;
}

export interface InlineHookRequest {
  hook_id: string;
  hook: string;
  context: HookContext;
  timeout_ms?: number;
  fire_and_forget?: boolean;
  message?: any;
  plan?: any;
  result?: any;
}

export interface InlineHookEventData extends InlineHookRequest { }

export type HookHandler = (req: InlineHookRequest) => Promise<HookMutation> | HookMutation;


export interface ToolResults {
  id: string;
  type: 'tool_results';
  timestamp: number;
  results: any[];
  step_id?: string;
  success: boolean;
  rejected: boolean;
  reason: string | null;
}

export interface DistriPlan {
  id: string;
  type: 'plan';
  timestamp: number;
  reasoning: string;
  steps: PlanStep[];
}

export interface BasePlanStep {
  id: string;
}

export interface ThoughtPlanStep extends BasePlanStep {
  type: 'thought';
  message: string;
}

export interface ActionPlanStep extends BasePlanStep {
  type: 'action';
  action: PlanAction;
}

export interface CodePlanStep extends BasePlanStep {
  type: 'code';
  code: string;
  language: string;
}

export interface FinalResultPlanStep extends BasePlanStep {
  type: 'final_result';
  content: string;
  tool_calls: any[]; // Vec<ToolCall> in Rust
}

// Action can be either a tool call or an LLM call
export interface PlanAction {
  tool_name?: string;
  input?: string;
  prompt?: string;
  context?: any[];
  tool_calling_config?: any;
}

export type PlanStep = ThoughtPlanStep | ActionPlanStep | CodePlanStep | FinalResultPlanStep;

// Legacy types for backward compatibility
export interface LlmPlanStep extends BasePlanStep {
  type: 'llm_call';
  prompt: string;
  context: any[];
}

export interface BatchToolCallsStep extends BasePlanStep {
  type: 'batch_tool_calls';
  tool_calls: any[];
}

export interface ThoughtStep extends BasePlanStep {
  type: 'thought';
  message: string;
}

export interface ReactStep extends BasePlanStep {
  type: 'react_step';
  thought: string;
  action: string;
}

export type DistriStreamEvent = DistriMessage | DistriEvent;



/**
 * A named prompt section that can be dynamically injected into templates per-call.
 */
export interface PromptSection {
  key: string;
  content: string;
}

/**
 * Metadata for individual message parts.
 * Used to control part behavior such as persistence and rendering.
 */
export interface PartMetadata {
  /** If false, this part will be filtered out before saving to the database.
   *  Useful for ephemeral/dynamic content that should only be sent in the
   *  current turn. Defaults to true. */
  save?: boolean;
  /** If true, this part is developer context — the model still receives it,
   *  but chat renderers skip it. Independent of `save`. Common pairing for
   *  big inline payloads (attached images, dumped context blocks):
   *  `{ developer: true, save: false }`. Defaults to false. */
  developer?: boolean;
}

/**
 * Dynamic metadata that can be provided per invoke call to customise
 * prompt template rendering on the server.
 */
export interface DynamicMetadata {
  /** Dynamic prompt sections injected into the template per-call */
  dynamic_sections?: PromptSection[];
  /** Dynamic key-value pairs available in templates per-call */
  dynamic_values?: Record<string, unknown>;
  /** Per-part metadata indexed by part position (0-based).
   *  Parts not listed will use default metadata (save: true). */
  parts?: Record<number, PartMetadata>;
}

/**
 * Tier of context compaction applied by the server.
 */
export type CompactionTier = 'trim' | 'summarize' | 'reset';

/**
 * Emitted when the agent performs context compaction to stay within
 * token budget limits. Mirrors the server-side ContextCompaction event.
 */
export interface ContextCompactionEvent {
  type: 'context_compaction';
  /** Which tier of compaction was applied */
  tier: CompactionTier;
  /** Token count before compaction */
  tokens_before: number;
  /** Token count after compaction */
  tokens_after: number;
  /** Number of entries removed or summarized */
  entries_affected: number;
  /** Context budget limit that triggered compaction */
  context_limit: number;
  /** Usage ratio that triggered compaction (0.0 - 1.0) */
  usage_ratio: number;
  /** Optional summary text (for Tier 2 summarization) */
  summary?: string;
  /** "auto" when fired by the agent loop, "manual" when via /compact. */
  source?: 'auto' | 'manual';
}

/**
 * Per-component context budget breakdown. Mirrors `ContextBudget` on the
 * server. Emitted on every turn as part of `ContextBudgetUpdate`.
 */
export interface ContextBudget {
  system_prompt_static_tokens: number;
  system_prompt_dynamic_tokens: number;
  tool_schema_tokens: number;
  deferred_tool_tokens: number;
  skill_listing_tokens: number;
  conversation_tokens: number;
  tool_result_tokens: number;
  context_window_size: number;
  static_prefix_cache_hit: boolean;
  static_prefix_hash?: string;
}

/**
 * Result body returned by `DistriClient.compactTask()` /
 * `Agent.compact()` — mirrors `POST /v1/tasks/{task_id}/compact`.
 */
export interface CompactTaskResult {
  /** True when entries were modified; false means there was nothing to compact. */
  compacted: boolean;
  /** Reason text when `compacted === false`. */
  reason?: string;
  /** Compaction tier applied (only set when `compacted === true`). */
  tier?: CompactionTier;
  tokens_before?: number;
  tokens_after?: number;
  entries_affected?: number;
  usage_ratio?: number;
}

/**
 * Task status as reported by the task-monitor endpoints
 * (`GET /tasks`, `GET /tasks/{id}`). Superset of the client-side
 * `TaskState.status` union — `input_required` and `canceled` only
 * exist on the wire.
 */
export type TaskSummaryStatus =
  | 'pending'
  | 'running'
  | 'input_required'
  | 'completed'
  | 'failed'
  | 'canceled';

/**
 * Enriched task object returned by the task-monitor endpoints
 * (`GET /tasks`, `GET /tasks/{id}`). Field names are snake_case —
 * the server's wire format is passed through untouched (same
 * convention as {@link CompactTaskResult}).
 */
export interface TaskSummary {
  id: string;
  thread_id: string;
  /** Dispatching (parent) task id, or `null` for a root task. */
  parent_task_id: string | null;
  status: TaskSummaryStatus;
  /** Creation time (epoch ms). */
  created_at: number;
  /** Last update time (epoch ms). */
  updated_at: number;
  /** Latest activity preview text, when available. */
  preview: string | null;
  /** Timestamp of the most recent event (epoch ms), when available. */
  last_event_at: number | null;
  /** The task's first user message — its intent/prompt (human label). */
  intent?: string | null;
  /** Latest context usage from the task's context_budget_update events. */
  context_used_tokens?: number | null;
  context_window_tokens?: number | null;
}

/** Query params for `DistriClient.listTasks`. */
export interface ListTasksParams {
  /** Only tasks belonging to this thread. */
  threadId?: string;
  /**
   * Scope results to the sub-tree under this task. The named task
   * itself (the root of the sub-tree) is excluded by the server.
   */
  parentTaskId?: string;
  /** Filter by a single {@link TaskSummaryStatus} value. */
  status?: string;
  limit?: number;
  offset?: number;
}

/**
 * Current context health information derived from compaction events
 * and usage tracking.
 */
export interface ContextHealth {
  /** Current usage ratio (0.0 - 1.0) */
  usage_ratio: number;
  /** Estimated tokens currently used */
  tokens_used: number;
  /** Token budget limit */
  tokens_limit: number;
  /** Last compaction event, if any */
  last_compaction?: ContextCompactionEvent;
}

/**
 * Context required for constructing A2A messages from DistriMessage
 */
export interface InvokeContext {
  thread_id: string;
  run_id?: string;
  task_id?: string; // A2A taskId to preserve context
  getMetadata?: () => any; // Additional metadata to attach to MessageSendParams
}

/**
 * Distri message parts - equivalent to Rust enum Part
 */

export type TextPart = { part_type: 'text'; data: string }
export type ToolCallPart = { part_type: 'tool_call'; data: ToolCall }
export type ToolResultRefPart = { part_type: 'tool_result'; data: ToolResult }
export type ImagePart = { part_type: 'image'; data: FileType }
export type FilePart = { part_type: 'file'; data: FileType }
export type DataPart = { part_type: 'data'; data: object }
export type ArtifactPart = { part_type: 'artifact'; data: {
  file_id?: string;
  relative_path?: string;
  content_type?: string;
  original_filename?: string;
  size?: number;
} }
/** MCP-Apps resource reference returned by a tool. Hosts that understand
 * the `_meta.ui.resourceUri` convention render this as a sandboxed iframe;
 * everyone else falls back to the optional `text` field. Mirrors
 * `distri_types::ResourceLink` on the Rust side. */
export type ResourceLinkPart = {
  part_type: 'resource_link';
  data: {
    uri: string;
    mime_type?: string;
    text?: string;
    /** The raw `_meta` object the MCP server attached, e.g.
     *  `{ ui: { resourceUri, preferredSize } }` */
    meta?: Record<string, unknown>;
  };
}
/** MCP Apps (SEP-1865) — what the distri runtime adds to a resource link's
 * `meta` under `distri`: which connection served the app, which tool was
 * called, and the call's result (text content + structuredContent) that the
 * host sends the app as `ui/notifications/tool-result`. */
export interface McpAppHostMeta {
  /** Connection (MCP server) name the app belongs to. */
  server: string;
  /** Remote tool name (without the `<server>__` prefix). */
  tool: string;
  result?: McpAppCallToolResult;
}

/** MCP `CallToolResult` as sent to/returned from an MCP App. */
export interface McpAppCallToolResult {
  content?: Array<{ type: string; text?: string; [k: string]: unknown }>;
  structuredContent?: unknown;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

/** `_meta.ui.csp` on a `ui://` resource. */
export interface McpAppCsp {
  connectDomains?: string[];
  resourceDomains?: string[];
  frameDomains?: string[];
  baseUriDomains?: string[];
}

/** `_meta.ui.permissions` on a `ui://` resource. */
export interface McpAppPermissions {
  camera?: Record<string, never> | boolean;
  microphone?: Record<string, never> | boolean;
  geolocation?: Record<string, never> | boolean;
  clipboardWrite?: Record<string, never> | boolean;
}

/** One entry of an MCP `ReadResourceResult`. */
export interface McpAppResourceContent {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
  _meta?: {
    ui?: {
      csp?: McpAppCsp;
      permissions?: McpAppPermissions;
      prefersBorder?: boolean;
      domain?: string;
      [k: string]: unknown;
    };
    [k: string]: unknown;
  };
}

/** MCP `ReadResourceResult`. */
export interface McpAppReadResourceResult {
  contents: McpAppResourceContent[];
}

export type DistriPart =
  | TextPart
  | ToolCallPart
  | ToolResultRefPart
  | ImagePart
  | FilePart
  | DataPart
  | ArtifactPart
  | ResourceLinkPart;



/**
 * File type for images - matches Rust FileType::Bytes
 */
export interface FileBytes {
  type: 'bytes';
  mime_type: string;
  bytes: string; // Base64 encoded data
  name?: string;
}

export interface FileUrl {
  type: 'url';
  mime_type: string;
  url: string; // File Url
  name?: string;
}
export type FileType = FileBytes | FileUrl;


export interface ToolDefinition {
  name: string;
  description: string;
  parameters: object; // JSON Schema
  examples?: string;
  output_schema?: object;
}
/**
 * Tool definition interface following AG-UI pattern
 */
export interface DistriBaseTool extends ToolDefinition {
  type: 'function' | 'ui';
  is_final?: boolean;
  /** Sent as `waits_on_person` on the tool's definition (see {@link ToolWaitsOnPerson}). */
  waits_on_person?: ToolWaitsOnPerson;
  /** The camelCase spelling of {@link waits_on_person}; either is read (`waits_on_person` wins). */
  waitsOnPerson?: ToolWaitsOnPerson;
  /**
   * Background tasks may use this tool: a tab with `DistriProvider tools={…}` open
   * serves the tool's calls from runs it did not start (a workflow step, a webhook's
   * task). A look-up runs by itself in one tab; a tool that waits on a person shows a
   * card instead. Without it, the tool serves only its own chat, as before.
   */
  background?: boolean;
  autoExecute?: boolean;
  isExternal?: boolean; // True if frontend handles execution, false if backend handles it
  /**
   * Early-stop: end the agent's turn as soon as THIS tool's result is sent back,
   * instead of letting the loop chain into another LLM round-trip. Implemented by
   * appending a `{ should_continue: false }` data part to the tool result, which
   * the backend's `ExecutionStrategy::should_continue` already honors
   * (server/distri-core/.../execution/default.rs). Use for interactive editor
   * tools (e.g. `save_content`) so execution returns control to the UI instantly
   * and "feels fast". Distinct from `is_final` (an LLM-side terminal-tool flag).
   */
  stopAfterTurn?: boolean;
}

export interface DistriFnTool extends DistriBaseTool {
  type: 'function';
  handler: ToolHandler;
  onToolComplete?: (toolCallId: string, toolResult: ToolResult) => void;
}

/**
 * Tool handler function
 */
export interface ToolHandler {
  (input: any): Promise<string | number | boolean | null | DistriPart[] | object>;
}


/**
 * Tool call from agent
 */
export interface ToolCall {
  tool_call_id: string;
  tool_name: string;
  input: any; // Parsed JSON input
}

/**
 * Tool result structure that can come from backend or frontend
 */
export interface ToolResult {
  readonly tool_call_id: string;
  readonly tool_name: string;
  readonly parts: readonly DistriPart[];
  /** Per-part metadata indexed by part position (0-based). Parts with save: false will be filtered out when storing. */
  readonly parts_metadata?: Record<number, PartMetadata>;
}

/**
 * Tool result data that goes inside the parts array
 */
export interface ToolResultData {
  result: string | number | boolean | null | object;
  success: boolean;
  error?: string;
}

export function isArrayParts(result: any): boolean {
  return Array.isArray(result) && result[0].part_type
}
/**
 * Type-safe helper to create a successful ToolResult.
 *
 * Per-part metadata (e.g. `{ save: false, developer: true }`) is passed via
 * the explicit `partsMetadata` map keyed by part index — same shape that
 * lands on the wire as `Message.metadata.parts`. No inline side-channel
 * fields on the parts themselves.
 *
 * Image parts are persisted with `save: true` (the default) so the worker's
 * NEXT planning turn can still see them. Server-side rolling-context
 * compaction (`compact_for_history`) strips inline images from non-latest
 * entries at display time — that's where the size control belongs, not at
 * storage time.
 */
export function createSuccessfulToolResult(
  toolCallId: string,
  toolName: string,
  result: string | number | boolean | null | object | DistriPart[],
  partsMetadata?: Record<number, PartMetadata>,
  options?: { stopAfterTurn?: boolean }
): ToolResult {
  const parts: DistriPart[] = isArrayParts(result) ? result as DistriPart[] : [{
    part_type: 'data' as const,
    data: {
      result,
      success: true,
      error: undefined
    } satisfies ToolResultData
  }];

  // Early-stop signal: a standalone control data part the backend's
  // `should_continue()` scans for. Appended (rather than merged into the result
  // part) so it works whether `result` is a primitive/object or a DistriPart[].
  if (options?.stopAfterTurn) {
    parts.push({
      part_type: 'data' as const,
      data: { should_continue: false }
    });
  }

  return {
    tool_call_id: toolCallId,
    tool_name: toolName,
    parts,
    parts_metadata: partsMetadata && Object.keys(partsMetadata).length > 0 ? partsMetadata : undefined
  };
}

/**
 * Type-safe helper to create a failed ToolResult
 * Uses proper DistriPart structure - conversion to backend format happens in encoder
 */
export function createFailedToolResult(
  toolCallId: string,
  toolName: string,
  error: string,
  result?: string | number | boolean | null | object
): ToolResult {
  return {
    tool_call_id: toolCallId,
    tool_name: toolName,
    parts: [{
      part_type: 'data' as const,
      data: {
        result: result ?? `Tool execution failed: ${error}`,
        success: false,
        error
      } satisfies ToolResultData
    }]
  };
}

/**
 * Type guard to check if an object is a frontend DistriPart with data
 */
function isDataPart(part: unknown): part is DataPart {
  return (
    typeof part === 'object' &&
    part !== null &&
    'part_type' in part &&
    part.part_type === 'data' &&
    'data' in part
  );
}
/**
 * Type guard to check if data has ToolResultData structure
 */
function isToolResultData(data: unknown): data is ToolResultData {
  return (
    typeof data === 'object' &&
    data !== null &&
    'success' in data &&
    typeof (data as ToolResultData).success === 'boolean'
  );
}

/**
 * Type-safe helper to extract ToolResultData from a ToolResult
 * Handles both frontend DistriPart format and backend BackendPart format
 */
export function extractToolResultData(toolResult: ToolResult): ToolResultData | null {
  if (!toolResult.parts || !Array.isArray(toolResult.parts) || toolResult.parts.length === 0) {
    return null;
  }

  const firstPart = toolResult.parts[0];

  // Handle frontend DistriPart structure (type field)
  if (isDataPart(firstPart)) {
    const data = firstPart.data;

    // If data is already ToolResultData structure
    if (isToolResultData(data)) {
      return {
        result: data.result,
        success: data.success,
        error: data.error
      };
    }

    // If data is a string, try to parse as JSON
    if (typeof data === 'string') {
      try {
        const parsed = JSON.parse(data);
        if (isToolResultData(parsed)) {
          return {
            result: parsed.result,
            success: parsed.success,
            error: parsed.error
          };
        }
        // If parsed but not ToolResultData structure, treat as successful result
        return {
          result: parsed,
          success: true,
          error: undefined
        };
      } catch {
        // JSON parsing failed, treat string as successful result
        return {
          result: data,
          success: true,
          error: undefined
        };
      }
    }

    // For other data types, assume successful result
    return {
      result: data,
      success: true,
      error: undefined
    };
  }

  return null;
}

export interface AgentConfigWithTools extends AgentDefinition {
  markdown?: string,
  resolved_tools?: ToolDefinition[]
}

/**
 * Distri-specific Agent type that wraps A2A AgentCard
 */
export interface AgentDefinition {
  /** The name of the agent — canonical identifier. */
  name: string;

  /** A brief description of the agent's purpose. */
  description?: string;

  /** The version of the agent. */
  version?: string;

  /** The system prompt for the agent, if any. */
  system_prompt?: string | null;

  /** A list of MCP server definitions associated with the agent. */
  mcp_servers?: McpDefinition[];

  /** Settings related to the model used by the agent. */
  model_settings?: ModelSettings;

  /** Secondary Model Settings used for analysis */
  analysis_model_settings?: ModelSettings;

  /** The size of the history to maintain for the agent. */
  history_size?: number;

  /** The planning configuration for the agent, if any. */
  plan?: any;

  /** A2A-specific fields */
  icon_url?: string;

  max_iterations?: number;

  skills?: AgentSkill[];

  /** List of sub-agents that this agent can transfer control to */
  sub_agents?: string[];

  agent_type?: string;

  context_size?: number;

  tools?: DistriBaseTool[];

  browser_config?: BrowserAgentConfig;

  /** Agent usage statistics */
  stats?: AgentStats;

  /** Whether the current user owns this agent (cloud only) */
  is_owner?: boolean;

  /** Whether this is a system agent (cloud only) */
  is_system?: boolean;

  /** Whether this agent belongs to the current workspace (cloud only) */
  is_workspace?: boolean;

  /** Workspace slug the agent belongs to (cloud only, for cross-workspace display) */
  workspace_slug?: string | null;

  /** Whether this agent is published/public (cloud only) */
  published?: boolean;

  /** When this agent was published (cloud only) */
  published_at?: string | null;
}

/**
 * Agent usage statistics
 */
export interface AgentStats {
  thread_count: number;
  sub_agent_usage_count: number;
  last_used_at?: string | null;
}

export interface BrowserAgentConfig {
  enabled?: boolean;
  persist_session?: boolean;
  runtime?: DistriBrowserRuntimeConfig | null;
}

export interface DistriBrowserRuntimeConfig {
  window_size?: [number, number];
  headless?: boolean;
  enable_stealth_mode?: boolean;
  enable_real_emulation?: boolean;
}


export interface McpDefinition {
  /** The filter applied to the tools in this MCP definition. */
  filter?: string[];

  /** The name of the MCP server. */
  name: string;

  /** The type of the MCP server (Tool or Agent). */
  type?: McpServerType; // Use 'type' here instead of 'r#type'
}

export interface ModelSettings {
  model?: string;
  temperature: number;
  max_tokens?: number;
  context_size: number;
  top_p: number;
  frequency_penalty: number;
  presence_penalty: number;
  provider: ModelProviderConfig;
  /** Additional parameters for the agent, if any. */
  parameters?: any;

  /** The format of the response, if specified. */
  response_format?: any;
}

export type McpServerType = 'tool' | 'agent';

export type ModelProviderName = 'openai' | 'openai_compat' | 'vllora' | string;

export type ModelProviderConfig =
  | { name: 'openai' }
  | { name: 'openai_compat'; base_url: string; project_id?: string }
  | { name: 'vllora'; base_url?: string }
  | { name: string;[key: string]: any };

/**
 * Distri Thread type for conversation management
 */
export interface DistriThread {
  id: string;
  title: string;
  agent_id: string;
  agent_name: string;
  updated_at: string;
  message_count: number;
  last_message?: string;
  user_id?: string;
  external_id?: string;
  channel_id?: string;
  channel_name?: string;
  tags?: string[];
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
}

export interface Thread {
  id: string;
  title: string;
  agent_id: string;
  agent_name: string;
  updated_at: string;
  message_count: number;
  last_message?: string;
  user_id?: string;
  external_id?: string;
  channel_id?: string;
  tags?: string[];
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
}

/**
 * Parameters for listing threads with filtering and pagination
 */
export interface ThreadListParams {
  agent_id?: string;
  external_id?: string;
  search?: string;
  from_date?: string;  // ISO 8601 format
  to_date?: string;    // ISO 8601 format
  tags?: string[];
  limit?: number;
  offset?: number;
}

/**
 * Paginated response for thread listing
 */
export interface ThreadListResponse {
  threads: DistriThread[];
  total: number;
  page: number;
  page_size: number;
}

/**
 * Agent usage information for sorting agents by thread count
 */
export interface AgentUsageInfo {
  agent_id: string;
  agent_name: string;
  thread_count: number;
}

export interface ChatProps {
  thread: Thread;
  agent: AgentDefinition;
  onThreadUpdate?: () => void;
}

export interface SpeechToTextConfig {
  /** STT provider: 'openai' (default) or 'azure_openai'. */
  provider?: 'openai' | 'azure_openai';
  model?: string;
  language?: string;
  temperature?: number;
}

/**
 * Connection Status
 */
export type ConnectionStatus = 'connecting' | 'connected' | 'disconnected' | 'error';

/**
 * Default base URL for the Distri cloud service
 */
export const DEFAULT_BASE_URL = 'https://api.distri.dev';

/**
 * Distri Client Configuration
 */
export interface DistriClientConfig {
  /**
   * Base URL of the Distri server
   * Default: https://api.distri.dev
   */
  baseUrl: string;

  /**
   * Fetch-compatible transport used for every API and A2A request. Defaults to
   * the platform's global `fetch`; React Native apps may inject a transport
   * that supports their runtime's networking and streaming implementation.
   */
  fetchImpl?: typeof fetch;

  /**
   * API version (currently unused)
   */
  apiVersion?: string;

  /**
   * Request timeout in milliseconds (default: 30000)
   */
  timeout?: number;

  /**
   * Number of retry attempts for failed requests (default: 3)
   */
  retryAttempts?: number;

  /**
   * Delay between retry attempts in milliseconds (default: 1000)
   */
  retryDelay?: number;

  /**
   * Enable debug logging
   */
  debug?: boolean;

  /**
   * Custom headers to include in all requests
   */
  headers?: Record<string, string>;

  /**
   * Retry policy for `complete-tool` (network errors and 5xx). A tool result
   * is the one write a durable run cannot lose, so it retries with backoff.
   */
  completeToolRetry?: import('./durable-runs').CompleteToolRetryOptions;

  /**
   * Request interceptor for modifying requests before sending
   */
  interceptor?: (init?: RequestInit) => Promise<RequestInit | undefined>;

  /**
   * Hook to refresh the access token when it expires.
   * Useful for public clients where only an access token is available.
   */
  onTokenRefresh?: () => Promise<string | null>;

  /**
   * Access token for bearer auth (optional)
   */
  accessToken?: string;

  /**
   * Refresh token for bearer auth (optional)
   */
  refreshToken?: string;

  /**
   * Token refresh skew in milliseconds (default: 60000)
   */
  tokenRefreshSkewMs?: number;

  /**
   * Client ID from Distri Cloud.
   */
  clientId?: string;

  /**
   * Workspace ID for multi-tenant support (Distri Cloud).
   * When provided, all requests will include X-Workspace-Id header.
   */
  workspaceId?: string;

  /**
   * A2A extensions this client activates on every A2A call (`A2A-Extensions`
   * header): distri short names (`'event-stream'`, …) or full URIs. Default
   * {@link DEFAULT_CLIENT_EXTENSIONS}. Extensions a request's metadata needs
   * (`run-config` for `env_vars` / `definition_overrides`, `observability`
   * for `tags` / `trace_context`, …) are added per request; `durable-runs`
   * pulls in `client-tools`. `[]` speaks plain A2A (no distri events: text
   * arrives as artifacts and is decoded as such).
   */
  a2aExtensions?: readonly string[];

  /**
   * Whether the server serves the run tree `GET /v1/runs/{task_id}`, which
   * `getTaskDetail` reads for a task's smaller tasks. distri-server does
   * (default `true`); distri cloud does not, so a cloud client passes `false`
   * and the smaller tasks come from `GET /v1/tasks?parent_task_id=` alone,
   * with no request that can only answer 404.
   */
  runTree?: boolean;
}

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

export interface LLMResponse {
  finish_reason: string;
  content: string;
  tool_calls: ToolCall[];
  usage?: TokenUsage;
  tools?: any[];
}

export interface ExternalMcpServer {
  name: string;
  [key: string]: any;
}

export interface ServerConfig {
  base_url?: string;
  host?: string;
  port?: number;
  [key: string]: any;
}

export interface DistriConfiguration {
  name: string;
  version: string;
  description?: string;
  license?: string;
  working_directory?: string;
  agents?: string[];
  mcp_servers?: ExternalMcpServer[];
  server?: ServerConfig;
  model_settings?: ModelSettings;
  analysis_model_settings?: ModelSettings;
  keywords?: string[];
  [key: string]: any;
}

export interface ConfigurationMeta {
  base_path: string;
  overrides_path: string;
  overrides_active: boolean;
}

export interface ConfigurationResponse {
  configuration: DistriConfiguration;
  meta: ConfigurationMeta;
}

/**
 * Error Types
 */
export class DistriError extends Error {
  constructor(
    message: string,
    public code: string,
    public details?: any
  ) {
    super(message);
    this.name = 'DistriError';
  }
}

export class A2AProtocolError extends DistriError {
  constructor(message: string, details?: any) {
    super(message, 'A2A_PROTOCOL_ERROR', details);
    this.name = 'A2AProtocolError';
  }
}

export class ApiError extends DistriError {
  constructor(message: string, public statusCode: number, details?: any) {
    super(message, 'API_ERROR', details);
    this.name = 'ApiError';
  }
}

export class ConnectionError extends DistriError {
  constructor(message: string, details?: any) {
    super(message, 'CONNECTION_ERROR', details);
    this.name = 'ConnectionError';
  }
}

// Re-export A2A types for convenience. The card is the A2A 1.0 card (see ./a2a).
export type { Message, Task, TaskStatus, MessageSendParams, TaskStatusUpdateEvent, TaskArtifactUpdateEvent } from '@a2a-js/sdk';
export type { AgentCard } from './a2a';

export type A2AStreamEventData = Message | TaskStatusUpdateEvent | TaskArtifactUpdateEvent | Task;


export function isDistriMessage(event: DistriStreamEvent): event is DistriMessage {
  return 'id' in event && 'role' in event && 'parts' in event;
}

export function isDistriEvent(event: DistriStreamEvent): event is DistriEvent {
  return 'type' in event && 'data' in event;
}

export type DistriChatMessage = DistriEvent | DistriMessage;

// ========== Message Read Status Types ==========

/**
 * Vote type for message feedback
 */
export type VoteType = 'upvote' | 'downvote';

/**
 * Record of a message being read
 */
export interface MessageReadStatus {
  thread_id: string;
  message_id: string;
  user_id: string;
  read_at: string; // ISO 8601 format
}

/**
 * Request to vote on a message
 */
export interface VoteMessageRequest {
  vote_type: VoteType;
  /** Required for downvotes */
  comment?: string;
}

/**
 * A vote on a message with optional feedback comment
 */
export interface MessageVote {
  id: string;
  thread_id: string;
  message_id: string;
  user_id: string;
  vote_type: VoteType;
  /** Comment is required for downvotes, optional for upvotes */
  comment?: string;
  created_at: string;
  updated_at: string;
}

/**
 * Summary of votes for a message
 */
export interface MessageVoteSummary {
  message_id: string;
  upvotes: number;
  downvotes: number;
  /** Current user's vote on this message, if any */
  user_vote?: VoteType;
}

// ========== Models API Types ==========

export type ModelCapability = 'completion' | 'tts' | 'stt' | 'image' | 'decision';

export type ModelPricing =
  | { type: 'completion'; input: number; output: number; cached_input?: number }
  | { type: 'tts'; per_1m_chars: number }
  | { type: 'stt'; per_minute: number }
  | { type: 'image'; per_image: number; per_quality?: Record<string, number> }
  /** Decision models — per 1M input tokens (USD); they generate no output. */
  | { type: 'decision'; input: number };

// ========== Typed Decisions (System One) ==========
//
// `POST /v1/decisions` speaks TypeSafe's `/v1/systemone` wire format
// (https://docs.typesafe.ai/api). `model` is Distri's "provider/model":
// `typesafe/jev-latest`, `workers_ai/clef-flash`, or a workspace `custom_*`
// provider pointing at a llama-server (Kev, Laya, Clef).
// Mirrors `distri_types::decision`.

/** Plain text, or structured data the model renders as key/value lines. */
export type DecisionContent = string | Record<string, unknown> | unknown[];

/** Pick one option. `criteria` maps option key → optional description. */
export interface DecisionChoiceQuestion<K extends string = string> {
  type: 'choice';
  instructions: DecisionContent;
  criteria: Record<K, string | null>;
}

/** Place on an ordered scale of 2–10 levels, lowest first. */
export interface DecisionScoreQuestion {
  type: 'score';
  instructions: DecisionContent;
  criteria: string[];
}

/** Yes/no. The answer is the probability of yes. */
export interface DecisionNoulQuestion {
  type: 'noul';
  instructions: DecisionContent;
  criteria?: { true?: string; false?: string };
}

export type DecisionQuestion = DecisionChoiceQuestion | DecisionScoreQuestion | DecisionNoulQuestion;

export type DecisionQuestions = Record<string, DecisionQuestion>;

export interface DecisionRequest<Q extends DecisionQuestions = DecisionQuestions> {
  /** "provider/model", e.g. "typesafe/jev-latest" or "custom_llama/kev". */
  model: string;
  state: DecisionContent;
  questions: Q;
}

export interface DecisionChoiceAnswer<K extends string = string> {
  type: 'choice';
  choice: K;
  probabilities: Record<K, number>;
  confidence: number;
}

export interface DecisionScoreAnswer {
  type: 'score';
  /** Probability-weighted level index (0 = lowest level). */
  score: number;
  /** Level index → level description. */
  legend: Record<string, string>;
  probabilities: Record<string, number>;
  confidence: number;
}

export interface DecisionNoulAnswer {
  type: 'noul';
  /** Probability of yes, 0..1. */
  noul: number;
}

export type DecisionAnswer = DecisionChoiceAnswer | DecisionScoreAnswer | DecisionNoulAnswer;

/** The answer type a question produces. */
export type DecisionAnswerOf<Q extends DecisionQuestion> = Q extends DecisionChoiceQuestion<infer K>
  ? DecisionChoiceAnswer<K>
  : Q extends DecisionScoreQuestion
    ? DecisionScoreAnswer
    : DecisionNoulAnswer;

export interface DecisionUsage {
  input_tokens: number;
  output_tokens: number;
}

export interface DecisionResponse<Q extends DecisionQuestions = DecisionQuestions> {
  /** The model that answered, as the provider reports it. */
  model: string;
  answers: { [Id in keyof Q]: DecisionAnswerOf<Q[Id]> };
  usage: DecisionUsage;
}

/**
 * A model with its capability, pricing, and metadata.
 */
export interface Model {
  id: string;
  name: string;
  capability: ModelCapability;
  context_window?: number;
  pricing?: ModelPricing;
  voices?: TtsVoiceInfo[];
  formats?: string[];
}

/**
 * A model with denormalized provider info — returned by GET /v1/models.
 */
export interface ModelWithProvider extends Model {
  provider_id: string;
  provider_label: string;
  configured: boolean;
}

/**
 * Provider key definition.
 */
export interface ProviderKeyDefinition {
  key: string;
  label: string;
  placeholder: string;
  required: boolean;
  sensitive: boolean;
}

/**
 * A provider definition with its keys and models.
 */
export interface ModelProviderDefinition {
  id: string;
  label: string;
  keys: ProviderKeyDefinition[];
  models: Model[];
  is_custom: boolean;
}

/**
 * Provider type info — returned by GET /v1/provider-types.
 */
export interface ProviderTypeInfo {
  id: string;
  label: string;
}

/**
 * @deprecated Use ModelWithProvider grouped manually if needed.
 */
export interface ProviderModelsStatus {
  provider_id: string;
  provider_label: string;
  configured: boolean;
  models: { id: string; name: string }[];
}

// ========== Text-to-Speech Types ==========

/**
 * Request to generate speech from text.
 *
 * Only `input` is required. When `model`, `provider`, or `voice` are omitted
 * the server resolves them from the workspace's default TTS settings
 * (configured in Agent Settings > Text-to-Speech).
 */
export interface TtsSpeechRequest {
  /** The text to synthesize (max 4096 characters). */
  input: string;
  /** TTS model ID (e.g. "tts-1", "tts-1-hd", "gpt-4o-mini-tts"). Omit to use workspace default. */
  model?: string;
  /** Voice ID (e.g. "alloy", "nova", "en-US-JennyNeural"). Omit to use workspace default. */
  voice?: string;
  /** Provider name (e.g. "openai", "azure_openai", "azure", "elevenlabs"). Omit to use workspace default. */
  provider?: string;
  /** Audio output format (e.g. "mp3", "wav", "opus"). Defaults to "mp3". */
  response_format?: string;
  /** Speech speed multiplier (0.25 to 4.0). Provider-dependent. */
  speed?: number;
  /** Additional instructions for the TTS model (e.g. emotion, style). */
  instructions?: string;
  /** Azure OpenAI deployment name (defaults to model name). */
  azure_deployment?: string;
  /** Azure Speech region override. */
  azure_region?: string;
  /** ElevenLabs voice ID override. */
  voice_id?: string;
  /** ElevenLabs model ID override. */
  elevenlabs_model_id?: string;
}

/**
 * Response from TTS speech generation.
 */
export interface TtsSpeechResponse {
  /** Raw audio bytes as an ArrayBuffer. */
  audio: ArrayBuffer;
  /** MIME content type (e.g. "audio/mpeg", "audio/wav"). */
  contentType: string;
  /** Provider that was used (from X-TTS-Provider header). */
  provider?: string;
  /** Model that was used (from X-TTS-Model header). */
  model?: string;
  /** Voice that was used (from X-TTS-Voice header). */
  voice?: string;
}

/**
 * Information about a TTS voice.
 */
export interface TtsVoiceInfo {
  id: string;
  name: string;
  description?: string;
}

// Usage analytics types for enhanced history API
export interface UsageHistoryEntry {
  date: string
  tokens: number
  identifier_id?: string | null
  channel_id?: string | null
  channel_name?: string | null
  agent_id?: string | null
}

export interface ChannelUsageSummary {
  id: string
  name: string | null
  provider: string
}

export interface UsageHistoryFilters {
  identifier_id?: string
  channel_id?: string
  agent_id?: string
}
