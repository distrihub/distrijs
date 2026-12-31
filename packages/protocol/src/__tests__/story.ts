import type { ListTasksResponse } from '../a2a';
import { createProtocolClient, type ProtocolClientOptions } from '../client';
import type { ThreadEvent } from '../events';
import type { ListMembersResult, ListMessagesParams, ListMessagesResult, ListTasksParamsLike } from './types';
import { createMockHub, type MockHub } from '../mock';
import type { Thread, ThreadMember } from '../model';
import { createProtocolSession, type SessionOptions } from '../session';
import type { Me } from '../store';
import { instantTimers, loadFixtures, resultOf, valueOf } from './helpers';

/** Ana Lima, an owner of the engineering channel: the member most of the shared fixtures are told from. */
export const ana: Me = { id: 'm_ana' };
export const ravi: Me = { id: 'm_ravi' };

export const NO_TASKS: ListTasksResponse = { tasks: [], nextPageToken: '', pageSize: 50, totalSize: 0 };

/**
 * A hub that answers from both fixture sets. The lists a session pages
 * through are answered by handlers built from the shared fixtures, since a
 * fixture is one page of one query: Ana's two threads, the channel's members
 * in two pages, the channel's newest messages, and no task with an ask until
 * a test says otherwise.
 */
export function storyHub(): MockHub {
  const hub = createMockHub(loadFixtures());
  hub.handle('ListThreads', () => ({ threads: [valueOf<Thread>('thread.direct'), valueOf<Thread>('thread.channel')], nextPageToken: '' }));
  hub.handle('ListMembers', (params) => {
    const { contextId, pageToken } = params as { contextId: string; pageToken?: string };
    if (contextId !== 'th_eng') return { members: [], nextPageToken: '' };
    const first = resultOf<ListMembersResult>('thread.list-members');
    // The fixture's page ends with a token: the next page is the rest.
    if (pageToken === undefined) return first;
    if (pageToken !== first.nextPageToken) throw { code: -32602, message: 'Invalid params' };
    return { members: [{ id: 'm_ravi', kind: 'person', name: 'Ravi Shah', role: 'member', level: 'all', joinedSeq: 3 } satisfies ThreadMember], nextPageToken: '' };
  });
  hub.handle('ListMessages', (params) => {
    const { contextId } = params as ListMessagesParams;
    return contextId === 'th_eng' ? resultOf<ListMessagesResult>('thread.list-messages') : { messages: [], nextPageToken: '' };
  });
  hub.handle('ListTasks', (params) => ({ ...NO_TASKS, pageSize: (params as ListTasksParamsLike).pageSize ?? 50 }));
  return hub;
}

export function storyClient(hub: MockHub, options: Partial<ProtocolClientOptions> = {}) {
  return createProtocolClient({ url: 'https://hub.example/rpc', fetch: hub.fetch, stream: hub.stream, timers: instantTimers(), validate: true, ...options });
}

export function storySession(me: Me = ana, options: Partial<SessionOptions> = {}) {
  const hub = storyHub();
  const client = storyClient(hub);
  const lagged: ThreadEvent[] = [];
  const errors: unknown[] = [];
  const session = createProtocolSession({ client, me, onLagged: (e) => lagged.push(e), onError: (e) => errors.push(e), ...options });
  return { hub, client, session, store: session.store, lagged, errors };
}
