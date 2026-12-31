export type { ListMembersResult, ListMessagesParams, ListMessagesResult, ListThreadsResult, ListDeliveriesResult, GetReadStateResult } from '../methods';

export interface ListTasksParamsLike {
  contextId?: string;
  pageSize?: number;
  pageToken?: string;
}
