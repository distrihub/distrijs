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
import { DELIVERY_URI, REVISIONS_URI, THREAD_URI } from './extensions';
import {
  deliveryRecordSchema, memberObjectSchema, readStateSchema, threadObjectSchema, THREAD_KINDS, WIRE_ROLES,
  type DeliveryRecord, type MemberObject, type ReadState, type ThreadKind, type ThreadObject, type WireRole,
} from './model';
import { arr, bool, int, obj, oneOf, opt, str, struct, type JsonObject, type JsonValue, type Schema } from './schema';

export type Empty = Record<string, never>;

export interface Page {
  pageSize?: number;
  pageToken?: string;
}

// thread/v1
export interface ListThreadsParams extends Page { kind?: ThreadKind }
export interface ListThreadsResult { threads: ThreadObject[]; nextPageToken: string }
export interface GetThreadParams { contextId: string }
export interface ListMembersParams extends Page { contextId: string }
export interface ListMembersResult { members: MemberObject[]; nextPageToken: string }
export interface AddMemberParams { contextId: string; memberId: string; role?: WireRole }
export interface RemoveMemberParams { contextId: string; memberId: string }
/** `afterSeq` or `beforeSeq`, never both. */
export interface ListMessagesParams { contextId: string; afterSeq?: number; beforeSeq?: number; replyTo?: string; pageSize?: number }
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
export interface ListDeliveriesResult { deliveries: DeliveryRecord[]; nextPageToken: string }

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
  GetThread: [GetThreadParams, ThreadObject];
  ListMembers: [ListMembersParams, ListMembersResult];
  AddMember: [AddMemberParams, Empty];
  RemoveMember: [RemoveMemberParams, Empty];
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
  AddMember: THREAD_URI,
  RemoveMember: THREAD_URI,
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
 * is paged, `set` and `rm` take `ids[]`); their other inputs and their results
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
    obj<ListThreadsResult>('ListThreads result', { threads: arr(threadObjectSchema), nextPageToken: str }),
  ),
  GetThread: unary(obj<GetThreadParams>('GetThread', { contextId: str }), threadObjectSchema),
  ListMembers: unary(
    obj<ListMembersParams>('ListMembers', { contextId: str, ...page }),
    obj<ListMembersResult>('ListMembers result', { members: arr(memberObjectSchema), nextPageToken: str }),
  ),
  AddMember: unary(obj<AddMemberParams>('AddMember', { contextId: str, memberId: str, role: opt(oneOf('role', WIRE_ROLES)) }), emptySchema),
  RemoveMember: unary(obj<RemoveMemberParams>('RemoveMember', { contextId: str, memberId: str }), emptySchema),
  ListMessages: unary(
    obj<ListMessagesParams>('ListMessages', { contextId: str, afterSeq: opt(int), beforeSeq: opt(int), replyTo: opt(str), pageSize: opt(int) }, { atMostOne: [['afterSeq', 'beforeSeq']] }),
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
    obj<ListDeliveriesResult>('ListDeliveries result', { deliveries: arr(deliveryRecordSchema), nextPageToken: str }),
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
