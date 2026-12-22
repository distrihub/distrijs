import { describe, expect, it } from 'vitest';
import {
  A2UI_RENDERER_CAPABILITIES_KEY, addressing, ADDRESSING_URI, agentCardSchema, askFromElicitation, askRequest, declaredExtension,
  deliveryRequest, deliveryStep, DELIVERY_STATES, DELIVERY_URI, elicitationReply, elicitationsOfTask, ELICITATION_URI,
  isA2uiPart, messageSchema, parse, readA2ui, readRendererCapabilities, revisions, REVISIONS_URI, sender, SENDER_URI,
  sendMessageRequestSchema, ShapeError, structuredInput, supportedCatalogs, takesInterrupt, threadMessage, THREAD_URI,
  writeRendererCapabilities,
  type AgentCard, type Ask, type ExtensionView, type ListTasksResponse, type Message, type SendMessageRequest,
  type SendMessageResponse, type Task, type ThreadEvent,
} from '../index';
import { isExchangeFixture, readFixture, sameJson, TYPE_SCHEMAS } from '../mock';
import { clone, loadFixtures, loadShared, paramsOf, resultOf, valueOf } from './helpers';

const fixtures = loadFixtures();

/** Every message anywhere inside a JSON value. */
function messagesIn(value: unknown, found: Message[] = []): Message[] {
  if (Array.isArray(value)) value.forEach((v) => messagesIn(v, found));
  else if (typeof value === 'object' && value !== null) {
    const o = value as Record<string, unknown>;
    if (typeof o.messageId === 'string' && Array.isArray(o.parts) && typeof o.role === 'string') found.push(parse(messageSchema, o));
    Object.values(o).forEach((v) => messagesIn(v, found));
  }
  return found;
}

/** `extensions` is a set: writing a view back lists its URI last. */
function listed<T extends { extensions?: string[] }>(holder: T): T {
  return holder.extensions ? { ...holder, extensions: [...holder.extensions].sort() } : holder;
}

describe('the fixture format', () => {
  it('a value names its type; an exchange holds headers and a body each way; a stream holds events with their SSE ids', () => {
    expect(readFixture('part.x', { about: 'x', type: 'Part', value: { text: 'a' } })).toEqual({ kind: 'Part', unknown: [] });
    expect(() => readFixture('part.x', { about: 'x', value: { text: 'a' } })).toThrow(/a value fixture names its type/);
    expect(() => readFixture('part.x', { about: 'x', type: 'Nonsense', value: 1 })).toThrow(/no type is registered as "Nonsense"/);
    // The format before revision 2 is not read: a bare JSON-RPC request, a `stream`, an `extensions` beside them.
    const old = { about: 'x', extensions: [], request: { jsonrpc: '2.0', id: 1, method: 'GetTask', params: { id: 't' } }, response: { stream: [] } };
    expect(() => readFixture('get-task.x', old)).toThrow(/request\.body/);
    const stream = { about: 'x', request: { body: { jsonrpc: '2.0', id: 1, method: 'SubscribeToThread', params: {} } }, response: { events: [{ id: 'c1', data: { jsonrpc: '2.0', id: 1, result: { cursor: 'c2', contextId: 't', at: 'now', reset: {} } } }] } };
    expect(() => readFixture('stream.x', stream)).toThrow(/the SSE id "c1" is not the event's cursor "c2"/);
    expect(() => readFixture('send.x', { about: 'x', request: { body: { jsonrpc: '2.0', id: 1, method: 'GetTask', params: { id: 't' } } }, response: { events: [] } })).toThrow(/GetTask is not a streaming method/);
    expect(() => readFixture('send.x', { about: 'x', request: { body: { jsonrpc: '2.0', id: 1, method: 'AddMember', params: {} } }, response: { body: { jsonrpc: '2.0', id: 1, result: {} } } })).toThrow(/"AddMember" is no method of the protocol/);
    expect(readFixture('part.extra', { about: 'x', type: 'Part', value: { text: 'a', colour: 'red' } }).unknown).toEqual(['value.colour']);
  });

  it('every type a shared fixture names is a type this package has', () => {
    const types = new Set(Object.values(loadShared()).map((f) => ('type' in f ? f.type : undefined)).filter((t): t is string => t !== undefined));
    expect(types.size).toBeGreaterThan(10);
    for (const type of types) expect(TYPE_SCHEMAS[type], type).toBeDefined();
  });

  it('the cases the contract lists are in the shared set', () => {
    const shared = Object.keys(loadShared());
    for (const wanted of [
      'direct.send', 'direct.receive', 'channel.send-40', 'channel.deliveries-40', 'channel.one-task', 'ask.raise', 'ask.answered-once',
      'ask.closed-for-rest', 'ask.list-open', 'interrupt.accepted', 'interrupt.rejected-person', 'interrupt.rejected-mixed',
      'outside-agent.forward', 'outside-agent.reply-rewritten', 'plain-client.no-extension', 'plain-client.unknown-extension',
      'stream.resume-from-cursor', 'stream.cursor-too-old', 'stream.lagged-reader', 'send.rolled-back', 'send.duplicate-message-id',
      'forged.hub-set-keys', 'unknown-extension.preserved', 'error.version-not-supported', 'ext-a2ui.no-text-refused',
    ]) expect(shared, wanted).toContain(wanted);
    // One Task per sent message, a delivery per receiver, and the sender has none.
    expect(Object.keys(resultOf<SendMessageResponse>('channel.send-40'))).toEqual(['task']);
    expect(resultOf<{ deliveries: unknown[] }>('channel.deliveries-40').deliveries).toHaveLength(40);
    expect(resultOf<ListTasksResponse>('channel.one-task').tasks).toHaveLength(1);
  });
});

describe('extensions', () => {
  it('every extension on every message of both sets reads through its view and writes back the same', () => {
    const views: [string, ExtensionView<unknown>][] = [
      [SENDER_URI, sender as ExtensionView<unknown>], [THREAD_URI, threadMessage as ExtensionView<unknown>],
      [ADDRESSING_URI, addressing as ExtensionView<unknown>], [REVISIONS_URI, revisions as ExtensionView<unknown>],
    ];
    let checked = 0;
    for (const [name, found] of Object.entries(fixtures)) {
      if (name === 'forged.hub-set-keys') continue; // keys no client may set, on purpose: its own test is below
      for (const message of messagesIn(found)) {
        for (const [uri, view] of views) {
          const data = view.read(message);
          if (data === undefined) continue;
          expect(message.extensions ?? [], `${name}: ${uri} is listed`).toContain(uri);
          const rewritten = view.write(view.remove(message), data);
          expect(sameJson(listed(rewritten), listed(message)), `${name}: ${uri}`).toBe(true);
          checked += 1;
        }
        // Elicitation has two shapes under one URI: a reply names ids, a status message carries what changed.
        const raw = message.metadata?.[ELICITATION_URI] as { elicitationIds?: unknown } | undefined;
        if (raw?.elicitationIds) {
          const data = elicitationReply.read(message);
          expect(data && sameJson(listed(elicitationReply.write(elicitationReply.remove(message), data)), listed(message))).toBe(true);
          checked += 1;
        }
        for (const part of message.parts) {
          const form = structuredInput.read(part);
          if (form) expect(sameJson(structuredInput.write(structuredInput.remove(part), form), part)).toBe(true);
        }
      }
    }
    expect(checked).toBeGreaterThan(40);
  });

  it('a message with no extension still parses, and every view of it is empty', () => {
    const plain = parse(messageSchema, valueOf<Message>('ext-sender.absent'));
    expect(plain.parts).toEqual([{ text: 'The batch is green.' }]);
    expect(sender.read(plain)).toBeUndefined();
    expect(threadMessage.read(plain)).toBeUndefined();
    expect(addressing.read(plain)).toBeUndefined();
    expect(revisions.read(plain)).toBeUndefined();
  });

  it('another system\'s extension and a bare key are kept through reading and writing', () => {
    const message = parse(messageSchema, clone(valueOf<Message>('unknown-extension.preserved')));
    const other = 'https://example.com/ext/trace/v1';
    expect(message.metadata?.[other]).toEqual({ traceId: 'abc', spans: [1, 2, { deep: null }] });
    expect(message.metadata?.legacyFlag).toBe(true);
    // Writing ours beside them, and taking ours away again, loses neither and does not move them.
    const withReply = threadMessage.write(message, { replyTo: 'msg-eng-412' });
    expect(withReply.metadata?.[other]).toEqual(message.metadata?.[other]);
    expect(withReply.metadata?.legacyFlag).toBe(true);
    expect(withReply.extensions).toEqual([SENDER_URI, other, THREAD_URI]);
    const back = threadMessage.remove(withReply);
    expect(sameJson(back, message)).toBe(true);
    expect(JSON.parse(JSON.stringify(back))).toEqual(valueOf<Message>('unknown-extension.preserved'));
  });

  it('a send that sets the hub\'s keys is a legal request: the hub drops them, and this client never writes one', () => {
    const forged = parse(sendMessageRequestSchema, clone(valueOf<SendMessageRequest>('forged.hub-set-keys')));
    // What the client may set is still read: the reply and how it is to arrive.
    expect(threadMessage.read(forged.message)?.replyTo).toBe('msg-eng-412');
    expect(deliveryRequest.peek(forged)).toMatchObject({ mode: 'next_turn', notify: 'normal' });
    // The forged ones are there to be dropped by the hub; a reader must not trust a request for them.
    expect(sender.read(forged.message)?.id).toBe('m_ana');
    expect(threadMessage.read(forged.message)?.seq).toBe(9999);
    expect(Object.keys(forged.metadata?.[DELIVERY_URI] as object)).toEqual(['mode', 'notify', 'state', 'counts']);
  });

  it('the hub-to-agent leg: the outside agent sees its own context and the hub\'s member as the user; its reply comes back rewritten to the thread', () => {
    const first = paramsOf<SendMessageRequest>('outside-agent.first-forward');
    const forward = paramsOf<SendMessageRequest>('outside-agent.forward');
    expect(first.message.contextId).toBeUndefined(); // no context of the agent's yet, and never the hub's thread id
    expect(forward.message.contextId).toBe(resultOf<SendMessageResponse>('outside-agent.first-forward').task?.contextId);
    for (const request of [first, forward]) {
      expect(request.message.role).toBe('ROLE_USER');
      expect(sender.read(request.message)?.id).toBe('m_ana'); // the same sender on every hop
      expect(threadMessage.read(request.message)).toBeUndefined();
    }
    const reply = valueOf<ThreadEvent>('outside-agent.reply-rewritten').a2a?.message;
    expect(reply).toMatchObject({ role: 'ROLE_AGENT', contextId: 'th_eng', taskId: 'task-eng-430' });
    expect(reply && sender.read(reply)).toMatchObject({ id: 'm_translator', kind: 'agent' });
    expect(reply && threadMessage.read(reply)).toEqual({ seq: 431, replyTo: 'msg-eng-430' });
  });

  it('sender/v1 may say on whose behalf an agent wrote', () => {
    expect(sender.read(valueOf<Message>('ext-sender.on-behalf-of'))).toMatchObject({ id: 'm_builder', kind: 'agent', onBehalfOf: 'm_ana' });
  });

  it('A2UI renderer capabilities are keyed by the A2UI version; the card\'s params are the inner object alone', () => {
    const message = valueOf<Message>('ext-a2ui.renderer');
    expect(Object.keys(message.metadata?.[A2UI_RENDERER_CAPABILITIES_KEY] as object)).toEqual(['1.0']);
    const capabilities = readRendererCapabilities(message);
    expect(capabilities?.supportedCatalogIds).toHaveLength(1);
    expect(readRendererCapabilities(message, '2.0')).toBeUndefined();
    // The flat form, as this package once wrote it, is not the wire's and reads as nothing.
    expect(readRendererCapabilities({ metadata: { [A2UI_RENDERER_CAPABILITIES_KEY]: { supportedCatalogIds: ['x'] } } })).toBeUndefined();
    const bare: Message = { messageId: 'm', role: 'ROLE_USER', parts: [{ text: 'x' }] };
    const written = writeRendererCapabilities(bare, { supportedCatalogIds: capabilities?.supportedCatalogIds ?? [] });
    expect(written.metadata).toEqual(message.metadata);
    const card = parse(agentCardSchema, valueOf<AgentCard>('card.agent-member'));
    expect(supportedCatalogs(card)).toEqual(capabilities?.supportedCatalogIds);
    expect(declaredExtension(card, DELIVERY_URI)?.params).toEqual({ interrupt: true });
    expect(takesInterrupt(card)).toBe(true);
  });

  it('an A2UI action is a card part with its text, and carries nothing that answers an ask', () => {
    const action = valueOf<Message>('ext-a2ui.action');
    expect(action.parts.filter(isA2uiPart)).toHaveLength(1);
    expect(readA2ui(action.parts[1])?.[0]).toHaveProperty('action');
    expect(action.parts[0].text).toBeTruthy();
    expect(elicitationReply.read(action)).toBeUndefined();
    expect(action.taskId).toBeUndefined();
  });
});

describe('asks: the wire\'s elicitation is the hub\'s row', () => {
  const where = { task: 'task-ask-1', message: 'msg-ask-1', thread: 'th_eng' };

  it('an open and a resolved elicitation of the shared set turn into exactly the shared Ask rows', () => {
    const [open] = elicitationsOfTask(valueOf<Task>('ext-elicitation.present'));
    expect(askFromElicitation(open, where)).toEqual(valueOf<Ask>('ask.open'));
    const [resolved] = elicitationsOfTask(resultOf<SendMessageResponse>('ask.answered-once').task as Task);
    expect(askFromElicitation(resolved, where)).toEqual(valueOf<Ask>('ask.resolved'));
  });

  it('what a member sends to raise an ask is what the hub\'s elicitation then says', () => {
    const request = paramsOf<SendMessageRequest>('ask.raise');
    const raised = askRequest.read(request.message);
    expect(addressing.read(request.message)?.kind).toBe('ask');
    const [made] = elicitationsOfTask(resultOf<SendMessageResponse>('ask.raise').task as Task);
    expect(made.state).toBe(raised?.blocking ? 'ELICITATION_STATE_BLOCKED' : 'ELICITATION_STATE_WAITING');
    expect(askFromElicitation(made, where)).toMatchObject({ prompt: raised?.prompt, choices: raised?.choices, mayAnswer: raised?.mayAnswer, peopleOnly: raised?.peopleOnly, expiresAt: raised?.expiresAt });
  });

  it('an elicitation the hub closed itself has an outcome and no message', () => {
    const closed = askFromElicitation(valueOf('ext-elicitation.timed-out'), where);
    expect(closed?.resolution).toEqual({ outcome: 'timed_out', at: '2026-12-20T12:00:00Z' });
    expect(valueOf<Ask>('ask.form').resolution).toEqual({ outcome: 'timed_out', at: '2026-12-20T10:30:00Z' });
  });
});

describe('one vocabulary', () => {
  it('no fixture of either set, and no type, spells a name in snake_case', () => {
    const snake = /^[a-z]+(_[a-z]+)+$/;
    const keysIn = (value: unknown, path: string, found: string[]): string[] => {
      if (Array.isArray(value)) value.forEach((v, i) => keysIn(v, `${path}[${i}]`, found));
      else if (typeof value === 'object' && value !== null) {
        for (const [key, v] of Object.entries(value)) {
          // What sits under `metadata` or a part's `data` may be another system's, or a form's own field names.
          if (snake.test(key)) found.push(`${path}.${key}`);
          if (key !== 'data' && key !== 'properties' && !key.startsWith('https://example.com/')) keysIn(v, `${path}.${key}`, found);
        }
      }
      return found;
    };
    for (const [name, found] of Object.entries(fixtures)) {
      const body = isExchangeFixture(found) ? { request: found.request.body, response: found.response.body ?? found.response.events } : found.value;
      expect(keysIn(body, name, []), name).toEqual([]);
    }
  });

  it('a delivery has the wire\'s five states; what a screen calls them is a function, not a second set', () => {
    expect([...DELIVERY_STATES]).toEqual(['queued', 'delivered', 'interrupted', 'read', 'rejected']);
    expect(DELIVERY_STATES.map(deliveryStep)).toEqual(['accepted', 'handed', 'handed', 'read', 'failed']);
  });
});

describe('what does not fit is refused, naming the path', () => {
  it('for a message, an extension, an event and a row', () => {
    const good = valueOf<Message>('ext-revisions.present');
    const broken = (change: (m: Record<string, unknown> & { parts: Record<string, unknown>[] }) => void) => {
      const copy = clone(good) as unknown as Record<string, unknown> & { parts: Record<string, unknown>[] };
      change(copy);
      return () => readFixture('message.broken', { about: 'broken', type: 'Message', value: copy });
    };
    expect(broken((m) => { delete m.messageId; })).toThrow(/value\.messageId/);
    expect(broken((m) => { m.role = 'user'; })).toThrow(/value\.role/);
    expect(broken((m) => { m.parts[0].url = 'https://x'; })).toThrow(/exactly one of text, raw, url, data/);
    expect(() => sender.read({ metadata: { [SENDER_URI]: { id: 'm', kind: 'robot' } } })).toThrow(ShapeError);
    expect(sender.peek({ metadata: { [SENDER_URI]: { id: 'm', kind: 'robot' } } })).toBeUndefined();
    expect(() => readFixture('thread-event.two', { about: 'two', type: 'ThreadEvent', value: { cursor: 'c', contextId: 't', at: 'now', reset: {}, lagged: {} } })).toThrow(/exactly one of a2a, change, reset, lagged/);
    // The second vocabulary is gone: the Names table's old words are not read.
    expect(() => readFixture('thread.old', { about: 'x', type: 'Thread', value: { id: 't', kind: 'reply', title: 'Re', parent_message: 'm' } })).toThrow(/value\.closed: Thread has no "closed"/);
    expect(() => readFixture('participant.old', { about: 'x', type: 'Participant', value: { thread: 't', member: 'm', role: 'reader', level: 'nothing', last_read_seq: 4 } })).toThrow(/value\.joinedSeq/);
    expect(() => readFixture('delivery.old', { about: 'x', type: 'Delivery', value: { message: 'm', member: 'm', state: 'handed', attempts: 1, times: {} } })).toThrow(/value\.mode/);
    expect(() => readFixture('error.old', { about: 'x', type: 'Error', value: { word: 'invalid', reason: 'x' } })).toThrow(/value\.try/);
  });
});
