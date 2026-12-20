/**
 * A2A 1.0.1, as `a2a.proto` at tag v1.0.1 of github.com/a2aproject/A2A spells
 * it, in its ProtoJSON form: camelCase keys, enums by their proto names
 * (`ROLE_USER`, `TASK_STATE_WORKING`), a `oneof` as the one key that is set,
 * a `Timestamp` as an RFC 3339 string, `bytes` as base64.
 *
 * Nothing here is ours. What we add sits in `metadata` under an extension's
 * URI (see `extensions.ts`), never as a new field or enum value.
 */
import {
  arr, bool, int, json, lazy, obj, oneOf, opt, str, struct,
  type JsonObject, type JsonValue, type Schema,
} from './schema';

export const A2A_VERSION = '1.0';
export const A2A_VERSION_HEADER = 'A2A-Version';
export const A2A_EXTENSIONS_HEADER = 'A2A-Extensions';

export const ROLES = ['ROLE_UNSPECIFIED', 'ROLE_USER', 'ROLE_AGENT'] as const;
/** A direction, never who wrote it: USER is client to server, AGENT is server to client. */
export type Role = (typeof ROLES)[number];

export const TASK_STATES = [
  'TASK_STATE_UNSPECIFIED',
  'TASK_STATE_SUBMITTED',
  'TASK_STATE_WORKING',
  'TASK_STATE_COMPLETED',
  'TASK_STATE_FAILED',
  'TASK_STATE_CANCELED',
  'TASK_STATE_INPUT_REQUIRED',
  'TASK_STATE_REJECTED',
  'TASK_STATE_AUTH_REQUIRED',
] as const;
export type TaskState = (typeof TASK_STATES)[number];

const TERMINAL: readonly TaskState[] = [
  'TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED',
];
export function isTerminalTaskState(state: TaskState): boolean {
  return TERMINAL.includes(state);
}

export type Metadata = JsonObject;

/** `oneof content`: exactly one of `text`, `raw`, `url`, `data`. */
export interface Part {
  text?: string;
  /** Bytes, base64. */
  raw?: string;
  url?: string;
  data?: JsonValue;
  metadata?: Metadata;
  filename?: string;
  mediaType?: string;
}

export interface Message {
  messageId: string;
  contextId?: string;
  taskId?: string;
  role: Role;
  parts: Part[];
  metadata?: Metadata;
  /** URIs of the extensions present in or contributing to this message. */
  extensions?: string[];
  referenceTaskIds?: string[];
}

export interface TaskStatus {
  state: TaskState;
  message?: Message;
  timestamp?: string;
}

export interface Artifact {
  artifactId: string;
  name?: string;
  description?: string;
  parts: Part[];
  metadata?: Metadata;
  extensions?: string[];
}

export interface Task {
  id: string;
  contextId?: string;
  status: TaskStatus;
  artifacts?: Artifact[];
  history?: Message[];
  metadata?: Metadata;
}

export interface TaskStatusUpdateEvent {
  taskId: string;
  contextId: string;
  status: TaskStatus;
  metadata?: Metadata;
}

export interface TaskArtifactUpdateEvent {
  taskId: string;
  contextId: string;
  artifact: Artifact;
  append?: boolean;
  lastChunk?: boolean;
  metadata?: Metadata;
}

/** `oneof payload`: exactly one key. */
export interface StreamResponse {
  task?: Task;
  message?: Message;
  statusUpdate?: TaskStatusUpdateEvent;
  artifactUpdate?: TaskArtifactUpdateEvent;
}

/** `oneof payload`: exactly one key. */
export interface SendMessageResponse {
  task?: Task;
  message?: Message;
}

export interface AuthenticationInfo {
  scheme: string;
  credentials?: string;
}

export interface TaskPushNotificationConfig {
  tenant?: string;
  id?: string;
  taskId?: string;
  url: string;
  token?: string;
  authentication?: AuthenticationInfo;
}

export interface SendMessageConfiguration {
  acceptedOutputModes?: string[];
  taskPushNotificationConfig?: TaskPushNotificationConfig;
  historyLength?: number;
  returnImmediately?: boolean;
}

export interface SendMessageRequest {
  tenant?: string;
  message: Message;
  configuration?: SendMessageConfiguration;
  metadata?: Metadata;
}

export interface GetTaskRequest {
  tenant?: string;
  id: string;
  historyLength?: number;
}

export interface ListTasksRequest {
  tenant?: string;
  contextId?: string;
  status?: TaskState;
  pageSize?: number;
  pageToken?: string;
  historyLength?: number;
  statusTimestampAfter?: string;
  includeArtifacts?: boolean;
}

export interface ListTasksResponse {
  tasks: Task[];
  nextPageToken: string;
  pageSize: number;
  totalSize: number;
}

export interface CancelTaskRequest {
  tenant?: string;
  id: string;
  metadata?: Metadata;
}

export interface SubscribeToTaskRequest {
  tenant?: string;
  id: string;
}

export interface GetTaskPushNotificationConfigRequest {
  tenant?: string;
  taskId: string;
  id: string;
}

export type DeleteTaskPushNotificationConfigRequest = GetTaskPushNotificationConfigRequest;

export interface ListTaskPushNotificationConfigsRequest {
  tenant?: string;
  taskId: string;
  pageSize?: number;
  pageToken?: string;
}

export interface ListTaskPushNotificationConfigsResponse {
  configs?: TaskPushNotificationConfig[];
  nextPageToken?: string;
}

export interface GetExtendedAgentCardRequest {
  tenant?: string;
}

export interface AgentInterface {
  url: string;
  protocolBinding: string;
  tenant?: string;
  protocolVersion: string;
}

export interface AgentProvider {
  url: string;
  organization: string;
}

export interface AgentExtension {
  uri?: string;
  description?: string;
  required?: boolean;
  params?: JsonObject;
}

export interface AgentCapabilities {
  streaming?: boolean;
  pushNotifications?: boolean;
  extensions?: AgentExtension[];
  extendedAgentCard?: boolean;
}

export interface SecurityRequirement {
  schemes?: { [scheme: string]: JsonValue };
}

export interface AgentSkill {
  id: string;
  name: string;
  description: string;
  tags: string[];
  examples?: string[];
  inputModes?: string[];
  outputModes?: string[];
  securityRequirements?: SecurityRequirement[];
}

export interface AgentCardSignature {
  protected: string;
  signature: string;
  header?: JsonObject;
}

export interface AgentCard {
  name: string;
  description: string;
  supportedInterfaces: AgentInterface[];
  provider?: AgentProvider;
  version: string;
  documentationUrl?: string;
  capabilities: AgentCapabilities;
  /** A map of `SecurityScheme`; each is a `oneof` we carry as it came. */
  securitySchemes?: JsonObject;
  securityRequirements?: SecurityRequirement[];
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: AgentSkill[];
  signatures?: AgentCardSignature[];
  iconUrl?: string;
}

// The same shapes, for a value that arrives as JSON.

export const roleSchema = oneOf('Role', ROLES);
export const taskStateSchema = oneOf('TaskState', TASK_STATES);

export const partSchema: Schema<Part> = obj<Part>('Part', {
  text: opt(str),
  raw: opt(str),
  url: opt(str),
  data: opt(json),
  metadata: opt(struct),
  filename: opt(str),
  mediaType: opt(str),
}, { exactlyOne: [['text', 'raw', 'url', 'data']] });

export const messageSchema: Schema<Message> = obj<Message>('Message', {
  messageId: str,
  contextId: opt(str),
  taskId: opt(str),
  role: roleSchema,
  parts: arr(partSchema),
  metadata: opt(struct),
  extensions: opt(arr(str)),
  referenceTaskIds: opt(arr(str)),
});

export const taskStatusSchema: Schema<TaskStatus> = obj<TaskStatus>('TaskStatus', {
  state: taskStateSchema,
  message: opt(messageSchema),
  timestamp: opt(str),
});

export const artifactSchema: Schema<Artifact> = obj<Artifact>('Artifact', {
  artifactId: str,
  name: opt(str),
  description: opt(str),
  parts: arr(partSchema),
  metadata: opt(struct),
  extensions: opt(arr(str)),
});

export const taskSchema: Schema<Task> = obj<Task>('Task', {
  id: str,
  contextId: opt(str),
  status: taskStatusSchema,
  artifacts: opt(arr(artifactSchema)),
  history: opt(arr(lazy('Message', () => messageSchema))),
  metadata: opt(struct),
});

export const taskStatusUpdateEventSchema: Schema<TaskStatusUpdateEvent> = obj<TaskStatusUpdateEvent>('TaskStatusUpdateEvent', {
  taskId: str,
  contextId: str,
  status: taskStatusSchema,
  metadata: opt(struct),
});

export const taskArtifactUpdateEventSchema: Schema<TaskArtifactUpdateEvent> = obj<TaskArtifactUpdateEvent>('TaskArtifactUpdateEvent', {
  taskId: str,
  contextId: str,
  artifact: artifactSchema,
  append: opt(bool),
  lastChunk: opt(bool),
  metadata: opt(struct),
});

export const STREAM_RESPONSE_KEYS = ['task', 'message', 'statusUpdate', 'artifactUpdate'] as const;

export const streamResponseSchema: Schema<StreamResponse> = obj<StreamResponse>('StreamResponse', {
  task: opt(taskSchema),
  message: opt(messageSchema),
  statusUpdate: opt(taskStatusUpdateEventSchema),
  artifactUpdate: opt(taskArtifactUpdateEventSchema),
}, { exactlyOne: [STREAM_RESPONSE_KEYS] });

export const sendMessageResponseSchema: Schema<SendMessageResponse> = obj<SendMessageResponse>('SendMessageResponse', {
  task: opt(taskSchema),
  message: opt(messageSchema),
}, { exactlyOne: [['task', 'message']] });

export const authenticationInfoSchema: Schema<AuthenticationInfo> = obj<AuthenticationInfo>('AuthenticationInfo', {
  scheme: str,
  credentials: opt(str),
});

export const taskPushNotificationConfigSchema: Schema<TaskPushNotificationConfig> = obj<TaskPushNotificationConfig>('TaskPushNotificationConfig', {
  tenant: opt(str),
  id: opt(str),
  taskId: opt(str),
  url: str,
  token: opt(str),
  authentication: opt(authenticationInfoSchema),
});

export const sendMessageConfigurationSchema: Schema<SendMessageConfiguration> = obj<SendMessageConfiguration>('SendMessageConfiguration', {
  acceptedOutputModes: opt(arr(str)),
  taskPushNotificationConfig: opt(taskPushNotificationConfigSchema),
  historyLength: opt(int),
  returnImmediately: opt(bool),
});

export const sendMessageRequestSchema: Schema<SendMessageRequest> = obj<SendMessageRequest>('SendMessageRequest', {
  tenant: opt(str),
  message: messageSchema,
  configuration: opt(sendMessageConfigurationSchema),
  metadata: opt(struct),
});

export const getTaskRequestSchema: Schema<GetTaskRequest> = obj<GetTaskRequest>('GetTaskRequest', {
  tenant: opt(str),
  id: str,
  historyLength: opt(int),
});

export const listTasksRequestSchema: Schema<ListTasksRequest> = obj<ListTasksRequest>('ListTasksRequest', {
  tenant: opt(str),
  contextId: opt(str),
  status: opt(taskStateSchema),
  pageSize: opt(int),
  pageToken: opt(str),
  historyLength: opt(int),
  statusTimestampAfter: opt(str),
  includeArtifacts: opt(bool),
});

export const listTasksResponseSchema: Schema<ListTasksResponse> = obj<ListTasksResponse>('ListTasksResponse', {
  tasks: arr(taskSchema),
  nextPageToken: str,
  pageSize: int,
  totalSize: int,
});

export const cancelTaskRequestSchema: Schema<CancelTaskRequest> = obj<CancelTaskRequest>('CancelTaskRequest', {
  tenant: opt(str),
  id: str,
  metadata: opt(struct),
});

export const subscribeToTaskRequestSchema: Schema<SubscribeToTaskRequest> = obj<SubscribeToTaskRequest>('SubscribeToTaskRequest', {
  tenant: opt(str),
  id: str,
});

export const agentInterfaceSchema: Schema<AgentInterface> = obj<AgentInterface>('AgentInterface', {
  url: str,
  protocolBinding: str,
  tenant: opt(str),
  protocolVersion: str,
});

export const agentExtensionSchema: Schema<AgentExtension> = obj<AgentExtension>('AgentExtension', {
  uri: opt(str),
  description: opt(str),
  required: opt(bool),
  params: opt(struct),
});

export const agentCapabilitiesSchema: Schema<AgentCapabilities> = obj<AgentCapabilities>('AgentCapabilities', {
  streaming: opt(bool),
  pushNotifications: opt(bool),
  extensions: opt(arr(agentExtensionSchema)),
  extendedAgentCard: opt(bool),
});

export const securityRequirementSchema: Schema<SecurityRequirement> = obj<SecurityRequirement>('SecurityRequirement', {
  schemes: opt(struct),
});

export const agentSkillSchema: Schema<AgentSkill> = obj<AgentSkill>('AgentSkill', {
  id: str,
  name: str,
  description: str,
  tags: arr(str),
  examples: opt(arr(str)),
  inputModes: opt(arr(str)),
  outputModes: opt(arr(str)),
  securityRequirements: opt(arr(securityRequirementSchema)),
});

export const agentCardSchema: Schema<AgentCard> = obj<AgentCard>('AgentCard', {
  name: str,
  description: str,
  supportedInterfaces: arr(agentInterfaceSchema),
  provider: opt(obj<AgentProvider>('AgentProvider', { url: str, organization: str })),
  version: str,
  documentationUrl: opt(str),
  capabilities: agentCapabilitiesSchema,
  securitySchemes: opt(struct),
  securityRequirements: opt(arr(securityRequirementSchema)),
  defaultInputModes: arr(str),
  defaultOutputModes: arr(str),
  skills: arr(agentSkillSchema),
  signatures: opt(arr(obj<AgentCardSignature>('AgentCardSignature', { protected: str, signature: str, header: opt(struct) }))),
  iconUrl: opt(str),
});

/** The text of a message: its text parts joined, which is what a client with no extension shows. */
export function textOf(message: Pick<Message, 'parts'>): string {
  return message.parts.map((p) => p.text ?? '').filter((t) => t !== '').join('\n');
}
