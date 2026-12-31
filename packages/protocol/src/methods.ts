/**
 * Every method, with the type of its params and of its result.
 *
 * Comms methods keep A2A's names (`SendMessage`); the extension methods are
 * named the same way and need their extension activated. Control methods are
 * `resource.verb` and are open: a product adds its own by declaring them on
 * `ControlMethods`.
 */
import {
  agentCardSchema, cancelTaskRequestSchema, sendMessageRequestSchema, subscribeToTaskRequestSchema, taskPushNotificationConfigSchema,
  type AgentCard, type CancelTaskRequest, type DeleteTaskPushNotificationConfigRequest, type GetExtendedAgentCardRequest,
  type GetTaskPushNotificationConfigRequest, type ListTaskPushNotificationConfigsRequest,
  type ListTaskPushNotificationConfigsResponse, type SendMessageRequest, type SubscribeToTaskRequest,
  type TaskPushNotificationConfig,
} from './a2a';
import { threadEventSchema } from './events';
import { DELIVERY_URI, REVISIONS_URI, THREAD_URI } from './extensions';
import { SHARED_CONTROL_SCHEMAS, type SharedControlMethods } from './generated/control';
import * as wire from './generated/wire';
import type {
  DeleteMessageParams, EditMessageParams, Empty, GetReadStateParams, GetReadStateResult, GetTaskRequest, GetThreadParams,
  LeaveThreadParams, ListDeliveriesParams, ListDeliveriesResult, ListMembersParams, ListMembersResult, ListMessagesParams,
  ListMessagesResult, ListTasksRequest, ListTasksResponse, ListThreadsParams, ListThreadsResult, MarkReadParams,
  MarkReadResult, Message, PinParams, ReactParams, SendMessageResponse, SetTypingParams, StreamResponse,
  SubscribeToThreadParams, Task, Thread, ThreadEvent,
} from './generated/wire';
import { arr, atMostOne, int, obj, opt, refine, str, struct, type Schema } from './schema';

// The extension methods' params and results, the one page of every list, and the control methods' are generated.
export {
  emptySchema, paged, pageSchema,
  type DeleteMessageParams, type EditMessageParams, type Empty, type GetReadStateParams, type GetReadStateResult,
  type GetThreadParams, type LeaveThreadParams, type ListDeliveriesParams, type ListDeliveriesResult,
  type ListMembersParams, type ListMembersResult, type ListMessagesParams, type ListMessagesResult,
  type ListThreadsParams, type ListThreadsResult, type MarkReadParams, type MarkReadResult, type Page, type Paged,
  type PinParams, type ReactParams, type SetTypingParams, type SubscribeToThreadParams,
} from './generated/wire';
export * from './generated/control';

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
 * The control methods: `[params, result]`. The shared core's are generated from
 * canopy's list: `ls` is paged and answers `Paged`, `show` takes one `id`,
 * `set` takes `ids[]` and only what is to change (a field left out stays as it
 * is, and `null` is refused) and answers `Many`, `rm` takes `ids[]`;
 * `thread.add` and `thread.drop` put members in a thread and take them out
 * (thread/v1 has no `AddMember`); `methods` lists every method a hub has. A
 * product adds its own:
 *
 * ```ts
 * declare module '@distri/protocol' {
 *   interface ControlMethods { 'widget.ls': [Page, Paged<Widget>] }
 * }
 * ```
 */
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface ControlMethods extends SharedControlMethods {}

export type ControlMethod = keyof ControlMethods;

/** Whether a method name is a control method's: `resource.verb`, where comms names have no dot, or `methods`, the list itself. */
export function isControlMethod(method: string): boolean {
  return method.includes('.') || method === 'methods';
}

// The same, for values that arrive as JSON.

const { emptySchema, messageSchema, streamResponseSchema, taskSchema, threadSchema } = wire;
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

/** The generated schema, and that a page reads forward or back, never both: the contract says so, its schema does not. */
export const listMessagesParamsSchema: Schema<ListMessagesParams> = refine(wire.listMessagesParamsSchema, atMostOne(['afterSeq', 'beforeSeq']));

export const METHOD_SCHEMAS: Record<CommsMethod | StreamMethod, MethodSchema> = {
  SendMessage: unary(sendMessageRequestSchema, wire.sendMessageResponseSchema),
  GetTask: unary(wire.getTaskRequestSchema, taskSchema),
  ListTasks: unary(wire.listTasksRequestSchema, wire.listTasksResponseSchema),
  CancelTask: unary(cancelTaskRequestSchema, taskSchema),
  CreateTaskPushNotificationConfig: unary(taskPushNotificationConfigSchema, taskPushNotificationConfigSchema),
  GetTaskPushNotificationConfig: unary(obj<GetTaskPushNotificationConfigRequest>('GetTaskPushNotificationConfigRequest', { tenant: opt(str), taskId: str, id: str }), taskPushNotificationConfigSchema),
  ListTaskPushNotificationConfigs: unary(
    obj<ListTaskPushNotificationConfigsRequest>('ListTaskPushNotificationConfigsRequest', { tenant: opt(str), taskId: str, ...page }),
    obj<ListTaskPushNotificationConfigsResponse>('ListTaskPushNotificationConfigsResponse', { configs: opt(arr(taskPushNotificationConfigSchema)), nextPageToken: opt(str) }),
  ),
  DeleteTaskPushNotificationConfig: unary(obj<DeleteTaskPushNotificationConfigRequest>('DeleteTaskPushNotificationConfigRequest', { tenant: opt(str), taskId: str, id: str }), emptySchema),
  GetExtendedAgentCard: unary(obj<GetExtendedAgentCardRequest>('GetExtendedAgentCardRequest', { tenant: opt(str) }), agentCardSchema),

  ListThreads: unary(wire.listThreadsParamsSchema, wire.listThreadsResultSchema),
  GetThread: unary(wire.getThreadParamsSchema, threadSchema),
  ListMembers: unary(wire.listMembersParamsSchema, wire.listMembersResultSchema),
  ListMessages: unary(listMessagesParamsSchema, wire.listMessagesResultSchema),
  LeaveThread: unary(wire.leaveThreadParamsSchema, emptySchema),
  SetTyping: unary(wire.setTypingParamsSchema, emptySchema),

  MarkRead: unary(wire.markReadParamsSchema, wire.markReadResultSchema),
  GetReadState: unary(wire.getReadStateParamsSchema, wire.getReadStateResultSchema),
  ListDeliveries: unary(wire.listDeliveriesParamsSchema, wire.listDeliveriesResultSchema),

  EditMessage: unary(wire.editMessageParamsSchema, messageSchema),
  DeleteMessage: unary(wire.deleteMessageParamsSchema, emptySchema),
  React: unary(wire.reactParamsSchema, emptySchema),
  Pin: unary(wire.pinParamsSchema, emptySchema),

  SendStreamingMessage: { params: sendMessageRequestSchema, result: streamResponseSchema, stream: true },
  SubscribeToTask: { params: subscribeToTaskRequestSchema, result: streamResponseSchema, stream: true },
  SubscribeToThread: { params: wire.subscribeToThreadParamsSchema, result: threadEventSchema, stream: true },
};

export function methodSchema(method: string): MethodSchema | undefined {
  return Object.prototype.hasOwnProperty.call(METHOD_SCHEMAS, method)
    ? METHOD_SCHEMAS[method as CommsMethod | StreamMethod]
    : undefined;
}

/** The schema of a control method the shared core does not have, a product's own: any JSON object. */
export const CONTROL_SCHEMA: MethodSchema = { params: struct, result: struct };

/** The shared control methods' params and results. */
export const CONTROL_SCHEMAS: { [method: string]: MethodSchema } = SHARED_CONTROL_SCHEMAS;

export function controlSchema(method: string): MethodSchema {
  return Object.prototype.hasOwnProperty.call(CONTROL_SCHEMAS, method) ? CONTROL_SCHEMAS[method] : CONTROL_SCHEMA;
}
