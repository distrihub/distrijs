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
  agentExtensionSchema, sendMessageRequestSchema as wireSendMessageRequestSchema,
  type AgentExtension, type Message, type Metadata, type SendMessageRequest as WireSendMessageRequest, type TaskState,
} from './generated/wire';
import { arr, bool, int, obj, opt, refine, str, struct, type JsonObject, type JsonValue, type Schema } from './schema';

// What canopy's schema holds of A2A is generated.
export {
  agentExtensionSchema, artifactSchema, getTaskRequestSchema, listTasksRequestSchema, listTasksResponseSchema, messageSchema,
  partSchema, ROLES, roleSchema, sendMessageResponseSchema, streamResponseSchema, taskArtifactUpdateEventSchema, taskSchema,
  taskStateSchema, taskStatusSchema, taskStatusUpdateEventSchema, TASK_STATES,
  type AgentExtension, type Artifact, type GetTaskRequest, type ListTasksRequest, type ListTasksResponse, type Message,
  type Metadata, type Part, type Role, type SendMessageResponse, type StreamResponse, type Task,
  type TaskArtifactUpdateEvent, type TaskState, type TaskStatus, type TaskStatusUpdateEvent,
} from './generated/wire';

export const A2A_VERSION = '1.0';
export const A2A_VERSION_HEADER = 'A2A-Version';
export const A2A_EXTENSIONS_HEADER = 'A2A-Extensions';

const TERMINAL: readonly TaskState[] = [
  'TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED',
];
export function isTerminalTaskState(state: TaskState): boolean {
  return TERMINAL.includes(state);
}

export const STREAM_RESPONSE_KEYS = ['task', 'message', 'statusUpdate', 'artifactUpdate'] as const;

// By hand, from `a2a.proto`: what the schema does not hold. See the README, "What canopy does not publish yet".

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

/** The generated type with its `configuration` typed: the schema has it as an open object. */
export interface SendMessageRequest extends Omit<WireSendMessageRequest, 'configuration'> {
  configuration?: SendMessageConfiguration;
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

export const sendMessageRequestSchema: Schema<SendMessageRequest> = refine(wireSendMessageRequestSchema, (value, path, ctx) => {
  if (value.configuration !== undefined) sendMessageConfigurationSchema.read(value.configuration, path ? `${path}.configuration` : 'configuration', ctx);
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
