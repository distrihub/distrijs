/**
 * Every method, with the type of its params and of its result.
 *
 * Comms methods keep A2A's names (`SendMessage`); the extension methods are
 * named the same way and need their extension activated. Control methods are
 * `resource.verb` and are open: a product adds its own by declaring them on
 * `ControlMethods`.
 */
import {
  agentCardSchema, cancelTaskRequestSchema, getTaskRequestSchema, listTasksRequestSchema, listTasksResponseSchema,
  messageSchema, partSchema, sendMessageRequestSchema, sendMessageResponseSchema, streamResponseSchema,
  subscribeToTaskRequestSchema, taskPushNotificationConfigSchema, taskSchema,
  type AgentCard, type CancelTaskRequest, type DeleteTaskPushNotificationConfigRequest, type GetExtendedAgentCardRequest,
  type GetTaskPushNotificationConfigRequest, type GetTaskRequest, type ListTaskPushNotificationConfigsRequest,
  type ListTaskPushNotificationConfigsResponse, type ListTasksRequest, type ListTasksResponse, type Message, type Part,
  type SendMessageRequest, type SendMessageResponse, type StreamResponse, type SubscribeToTaskRequest, type Task,
  type TaskPushNotificationConfig,
} from './a2a';
import { threadEventSchema, type ThreadEvent } from './events';
import { deliveryUpdateSchema, DELIVERY_URI, REVISIONS_URI, THREAD_URI, type DeliveryUpdate } from './extensions';
import {
  LEVELS, readStateSchema, threadMemberSchema, threadSchema, THREAD_KINDS, THREAD_ROLES,
  type Level, type ReadState, type Thread, type ThreadKind, type ThreadMember, type ThreadRole,
} from './model';
import { arr, bool, int, obj, oneOf, opt, str, struct, type JsonObject, type JsonValue, type Schema } from './schema';

export type Empty = Record<string, never>;

export interface Page {
  pageSize?: number;
  pageToken?: string;
}

// thread/v1
export interface ListThreadsParams extends Page { kind?: ThreadKind }
export interface ListThreadsResult { threads: Thread[]; nextPageToken: string }
export interface GetThreadParams { contextId: string }
export interface ListMembersParams extends Page { contextId: string }
export interface ListMembersResult { members: ThreadMember[]; nextPageToken: string }
/**
 * `afterSeq` reads forward, `beforeSeq` back, never both; with neither, the
 * newest page. A `pageToken` continues the same query and wins over both.
 */
export interface ListMessagesParams extends Page { contextId: string; afterSeq?: number; beforeSeq?: number; replyTo?: string }
export interface ListMessagesResult { messages: Message[]; nextPageToken: string }
export interface LeaveThreadParams { contextId: string }
export interface SetTypingParams { contextId: string }
/** No `contextIds` means every thread of the caller. */
export interface SubscribeToThreadParams { contextIds?: string[]; cursor?: string }

// delivery/v1
export interface MarkReadParams { contextId: string; upToSeq: number }
export interface MarkReadResult { lastReadSeq: number; unread: number }
export interface GetReadStateParams { contextIds: string[] }
export interface GetReadStateResult { states: ReadState[] }
export interface ListDeliveriesParams extends Page { messageId: string }
export interface ListDeliveriesResult { deliveries: DeliveryUpdate[]; nextPageToken: string }

// revisions/v1
export interface EditMessageParams { messageId: string; parts: Part[]; ifRev?: number }
export interface DeleteMessageParams { messageId: string }
export interface ReactParams { messageId: string; emoji: string; remove?: boolean }
export interface PinParams { contextId: string; messageId: string; remove?: boolean }

/** Unary comms methods: `[params, result]`. */
export interface CommsMethods {
  // A2A 1.0.1
  SendMessage: [SendMessageRequest, SendMessageResponse];
  GetTask: [GetTaskRequest, Task];
  ListTasks: [ListTasksRequest, ListTasksResponse];
  CancelTask: [CancelTaskRequest, Task];
  CreateTaskPushNotificationConfig: [TaskPushNotificationConfig, TaskPushNotificationConfig];
  GetTaskPushNotificationConfig: [GetTaskPushNotificationConfigRequest, TaskPushNotificationConfig];
  ListTaskPushNotificationConfigs: [ListTaskPushNotificationConfigsRequest, ListTaskPushNotificationConfigsResponse];
  DeleteTaskPushNotificationConfig: [DeleteTaskPushNotificationConfigRequest, Empty];
  GetExtendedAgentCard: [GetExtendedAgentCardRequest, AgentCard];
  // thread/v1
  ListThreads: [ListThreadsParams, ListThreadsResult];
  GetThread: [GetThreadParams, Thread];
  ListMembers: [ListMembersParams, ListMembersResult];
  ListMessages: [ListMessagesParams, ListMessagesResult];
  LeaveThread: [LeaveThreadParams, Empty];
  SetTyping: [SetTypingParams, Empty];
  // delivery/v1
  MarkRead: [MarkReadParams, MarkReadResult];
  GetReadState: [GetReadStateParams, GetReadStateResult];
  ListDeliveries: [ListDeliveriesParams, ListDeliveriesResult];
  // revisions/v1
  EditMessage: [EditMessageParams, Message];
  DeleteMessage: [DeleteMessageParams, Empty];
  React: [ReactParams, Empty];
  Pin: [PinParams, Empty];
}

/** Streaming comms methods: `[params, one item of the stream]`. */
export interface StreamMethods {
  SendStreamingMessage: [SendMessageRequest, StreamResponse];
  SubscribeToTask: [SubscribeToTaskRequest, StreamResponse];
  SubscribeToThread: [SubscribeToThreadParams, ThreadEvent];
}

export type CommsMethod = keyof CommsMethods;
export type StreamMethod = keyof StreamMethods;

/** The extension a method belongs to. A method with none is core A2A. */
export const METHOD_EXTENSION: Partial<Record<CommsMethod | StreamMethod, string>> = {
  ListThreads: THREAD_URI,
  GetThread: THREAD_URI,
  ListMembers: THREAD_URI,
  ListMessages: THREAD_URI,
  LeaveThread: THREAD_URI,
  SetTyping: THREAD_URI,
  SubscribeToThread: THREAD_URI,
  MarkRead: DELIVERY_URI,
  GetReadState: DELIVERY_URI,
  ListDeliveries: DELIVERY_URI,
  EditMessage: REVISIONS_URI,
  DeleteMessage: REVISIONS_URI,
  React: REVISIONS_URI,
  Pin: REVISIONS_URI,
};

/**
 * Control methods, `resource.verb`: `[params, result]`.
 *
 * The shared ones are named here with what CONTRACT.md fixes about them (`ls`
 * is paged, `set` and `rm` take `ids[]`, `thread.add` and `thread.drop` put
 * members in a thread and take them out); their other inputs and their results
 * are not fixed yet and stay open. A product adds its own:
 *
 * ```ts
 * declare module '@distri/protocol' {
 *   interface ControlMethods { 'widget.ls': [{ pageSize?: number }, { widgets: Widget[] }] }
 * }
 * ```
 */
export interface ControlMethods {
  'member.ls': [ControlListParams, JsonObject];
  'member.show': [ControlShowParams, JsonObject];
  'member.new': [JsonObject, JsonObject];
  'member.set': [ControlSetParams, JsonObject];
  'member.rm': [ControlRemoveParams, JsonObject];
  'team.ls': [ControlListParams, JsonObject];
  'team.show': [ControlShowParams, JsonObject];
  'team.new': [JsonObject, JsonObject];
  'team.set': [ControlSetParams, JsonObject];
  'team.rm': [ControlRemoveParams, JsonObject];
  'thread.new': [JsonObject, JsonObject];
  'thread.set': [ControlSetParams, JsonObject];
  'thread.rm': [ControlRemoveParams, JsonObject];
  'thread.add': [ThreadAddParams, JsonObject];
  'thread.drop': [ThreadDropParams, JsonObject];
  'tag.ls': [ControlListParams, JsonObject];
  'tag.show': [ControlShowParams, JsonObject];
  'tag.new': [JsonObject, JsonObject];
  'tag.set': [ControlSetParams, JsonObject];
  'tag.rm': [ControlRemoveParams, JsonObject];
  'project.ls': [ControlListParams, JsonObject];
  'project.show': [ControlShowParams, JsonObject];
}

export interface ControlListParams extends Page { [key: string]: JsonValue | undefined }
export interface ControlShowParams { id: string; [key: string]: JsonValue | undefined }
export interface ControlSetParams { ids: string[]; [key: string]: JsonValue | undefined }
export interface ControlRemoveParams { ids: string[]; [key: string]: JsonValue | undefined }

/** One member to put in a thread. */
export interface ThreadAddMember { member: string; role?: ThreadRole; level?: Level }
/** `thread.add`: `id` is the thread. thread/v1 has no `AddMember`: who is in a thread is control. */
export interface ThreadAddParams { id: string; members: ThreadAddMember[] }
/** `thread.drop`: `id` is the thread, `members` the ids to take out. */
export interface ThreadDropParams { id: string; members: string[] }

export type ControlMethod = keyof ControlMethods;

/** Whether a method name is a control method's: `resource.verb`, where comms names have no dot. */
export function isControlMethod(method: string): boolean {
  return method.includes('.');
}

// The same, for values that arrive as JSON.

const emptySchema: Schema<Empty> = obj<Empty>('{}', {});
const page = { pageSize: opt(int), pageToken: opt(str) };

export interface MethodSchema {
  params: Schema<unknown>;
  result: Schema<unknown>;
  /** A streaming method: `result` is one item of its stream. */
  stream?: boolean;
}

function unary<P, R>(params: Schema<P>, result: Schema<R>): MethodSchema {
  return { params, result };
}

export const METHOD_SCHEMAS: Record<CommsMethod | StreamMethod, MethodSchema> = {
  SendMessage: unary(sendMessageRequestSchema, sendMessageResponseSchema),
  GetTask: unary(getTaskRequestSchema, taskSchema),
  ListTasks: unary(listTasksRequestSchema, listTasksResponseSchema),
  CancelTask: unary(cancelTaskRequestSchema, taskSchema),
  CreateTaskPushNotificationConfig: unary(taskPushNotificationConfigSchema, taskPushNotificationConfigSchema),
  GetTaskPushNotificationConfig: unary(obj<GetTaskPushNotificationConfigRequest>('GetTaskPushNotificationConfigRequest', { tenant: opt(str), taskId: str, id: str }), taskPushNotificationConfigSchema),
  ListTaskPushNotificationConfigs: unary(
    obj<ListTaskPushNotificationConfigsRequest>('ListTaskPushNotificationConfigsRequest', { tenant: opt(str), taskId: str, ...page }),
    obj<ListTaskPushNotificationConfigsResponse>('ListTaskPushNotificationConfigsResponse', { configs: opt(arr(taskPushNotificationConfigSchema)), nextPageToken: opt(str) }),
  ),
  DeleteTaskPushNotificationConfig: unary(obj<DeleteTaskPushNotificationConfigRequest>('DeleteTaskPushNotificationConfigRequest', { tenant: opt(str), taskId: str, id: str }), emptySchema),
  GetExtendedAgentCard: unary(obj<GetExtendedAgentCardRequest>('GetExtendedAgentCardRequest', { tenant: opt(str) }), agentCardSchema),

  ListThreads: unary(
    obj<ListThreadsParams>('ListThreads', { kind: opt(oneOf('thread kind', THREAD_KINDS)), ...page }),
    obj<ListThreadsResult>('ListThreads result', { threads: arr(threadSchema), nextPageToken: str }),
  ),
  GetThread: unary(obj<GetThreadParams>('GetThread', { contextId: str }), threadSchema),
  ListMembers: unary(
    obj<ListMembersParams>('ListMembers', { contextId: str, ...page }),
    obj<ListMembersResult>('ListMembers result', { members: arr(threadMemberSchema), nextPageToken: str }),
  ),
  ListMessages: unary(
    obj<ListMessagesParams>('ListMessages', { contextId: str, afterSeq: opt(int), beforeSeq: opt(int), replyTo: opt(str), ...page }, { atMostOne: [['afterSeq', 'beforeSeq']] }),
    obj<ListMessagesResult>('ListMessages result', { messages: arr(messageSchema), nextPageToken: str }),
  ),
  LeaveThread: unary(obj<LeaveThreadParams>('LeaveThread', { contextId: str }), emptySchema),
  SetTyping: unary(obj<SetTypingParams>('SetTyping', { contextId: str }), emptySchema),

  MarkRead: unary(
    obj<MarkReadParams>('MarkRead', { contextId: str, upToSeq: int }),
    obj<MarkReadResult>('MarkRead result', { lastReadSeq: int, unread: int }),
  ),
  GetReadState: unary(
    obj<GetReadStateParams>('GetReadState', { contextIds: arr(str) }),
    obj<GetReadStateResult>('GetReadState result', { states: arr(readStateSchema) }),
  ),
  ListDeliveries: unary(
    obj<ListDeliveriesParams>('ListDeliveries', { messageId: str, ...page }),
    obj<ListDeliveriesResult>('ListDeliveries result', { deliveries: arr(deliveryUpdateSchema), nextPageToken: str }),
  ),

  EditMessage: unary(obj<EditMessageParams>('EditMessage', { messageId: str, parts: arr(partSchema), ifRev: opt(int) }), messageSchema),
  DeleteMessage: unary(obj<DeleteMessageParams>('DeleteMessage', { messageId: str }), emptySchema),
  React: unary(obj<ReactParams>('React', { messageId: str, emoji: str, remove: opt(bool) }), emptySchema),
  Pin: unary(obj<PinParams>('Pin', { contextId: str, messageId: str, remove: opt(bool) }), emptySchema),

  SendStreamingMessage: { params: sendMessageRequestSchema, result: streamResponseSchema, stream: true },
  SubscribeToTask: { params: subscribeToTaskRequestSchema, result: streamResponseSchema, stream: true },
  SubscribeToThread: {
    params: obj<SubscribeToThreadParams>('SubscribeToThread', { contextIds: opt(arr(str)), cursor: opt(str) }),
    result: threadEventSchema,
    stream: true,
  },
};

export function methodSchema(method: string): MethodSchema | undefined {
  return Object.prototype.hasOwnProperty.call(METHOD_SCHEMAS, method)
    ? METHOD_SCHEMAS[method as CommsMethod | StreamMethod]
    : undefined;
}

/** The schema of a control method's params and result: any JSON object, until CONTRACT.md fixes them. */
export const CONTROL_SCHEMA: MethodSchema = { params: struct, result: struct };

/** The control methods whose params the contract fixes. */
export const CONTROL_SCHEMAS: { [method: string]: MethodSchema } = {
  'thread.add': {
    params: obj<ThreadAddParams>('thread.add', {
      id: str,
      members: arr(obj<ThreadAddMember>('thread.add member', { member: str, role: opt(oneOf('thread role', THREAD_ROLES)), level: opt(oneOf('level', LEVELS)) })),
    }),
    result: struct,
  },
  'thread.drop': { params: obj<ThreadDropParams>('thread.drop', { id: str, members: arr(str) }), result: struct },
};

export function controlSchema(method: string): MethodSchema {
  return Object.prototype.hasOwnProperty.call(CONTROL_SCHEMAS, method) ? CONTROL_SCHEMAS[method] : CONTROL_SCHEMA;
}
