import { describe, expect, it } from 'vitest';
import {
  addressing, askFromElicitation, deliveryStateFromWire, elicitationReply, labelsFromWire, labelsToWire, messageSchema,
  parse, participantFromWire, readFixture, revisions, sender, ShapeError, structuredInput, threadFromWire, threadMessage,
  ADDRESSING_URI, ELICITATION_URI, REVISIONS_URI, SENDER_URI, THREAD_URI, type ExtensionView, type Message,
} from '../index';
import { sameJson } from '../mock';
import { loadFixtures } from './helpers';

const fixtures = loadFixtures();
const names = Object.keys(fixtures);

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

describe('fixtures', () => {
  it('there are fixtures, and each is named <area>.<case>', () => {
    expect(names.length).toBeGreaterThan(90);
    for (const name of names) expect(name).toMatch(/^[a-z0-9-]+\.[a-z0-9-]+$/);
  });

  it.each(names)('%s parses into its type and serialises back to the same JSON', (name) => {
    const text = JSON.stringify(fixtures[name]);
    const value = JSON.parse(text);
    const report = readFixture(name, value);
    // The type names every key of the fixture: nothing rides along unseen.
    expect(report.unknown).toEqual([]);
    expect(JSON.stringify(value)).toBe(text);
  });

  it('covers the cases CONTRACT.md asks for', () => {
    for (const wanted of [
      'send.direct-people', 'send.channel-40', 'list-deliveries.channel-40', 'stream.ask-answered-once',
      'send.interrupt-accepted', 'send.interrupt-rejected-person', 'stream.outside-agent-reply', 'send.plain-client',
      'stream.resume-from-cursor', 'send.rolled-back', 'list-messages.activated', 'list-messages.plain',
    ]) expect(names).toContain(wanted);
    const forty = fixtures['list-deliveries.channel-40'].response as { result: { deliveries: unknown[] } };
    expect(forty.result.deliveries).toHaveLength(40);
    const one = fixtures['send.channel-40'].response as { result: { task?: unknown; message?: unknown } };
    expect(Object.keys(one.result)).toEqual(['task']);
  });

  it('every extension on every message reads through its view and writes back the same', () => {
    const views: [string, ExtensionView<any>][] = [
      [SENDER_URI, sender], [THREAD_URI, threadMessage], [ADDRESSING_URI, addressing], [REVISIONS_URI, revisions],
    ];
    let checked = 0;
    for (const message of messagesIn(Object.values(fixtures))) {
      for (const [uri, view] of views) {
        const data = view.read(message);
        if (data === undefined) continue;
        expect(message.extensions ?? []).toContain(uri);
        const rewritten = view.write(view.remove(message), data);
        expect(sameJson(listed(rewritten), listed(message))).toBe(true);
        checked += 1;
      }
      // Elicitation has two shapes under one URI: a reply names ids, a status message carries what changed.
      const raw = message.metadata?.[ELICITATION_URI] as { elicitationIds?: unknown } | undefined;
      if (raw?.elicitationIds) {
        const data = elicitationReply.read(message);
        expect(sameJson(listed(elicitationReply.write(elicitationReply.remove(message), data!)), listed(message))).toBe(true);
        checked += 1;
      }
      for (const part of message.parts) {
        const form = structuredInput.read(part);
        if (form) expect(sameJson(structuredInput.write(structuredInput.remove(part), form), part)).toBe(true);
      }
    }
    expect(checked).toBeGreaterThan(30);
  });

  it('a plain message with no extension still parses, and every view of it is empty', () => {
    const plain = parse(messageSchema, fixtures['message.plain'].value);
    expect(plain.parts).toEqual([{ text: 'hello' }]);
    expect(sender.read(plain)).toBeUndefined();
    expect(threadMessage.read(plain)).toBeUndefined();
    expect(addressing.read(plain)).toBeUndefined();
    expect(revisions.read(plain)).toBeUndefined();
  });

  it('refuses what does not fit, naming the path', () => {
    const good = fixtures['message.every-extension'].value as Record<string, any>;
    const broken = (change: (m: Record<string, any>) => void) => {
      const copy = JSON.parse(JSON.stringify(good));
      change(copy);
      return () => readFixture('message.broken', { about: 'broken', value: copy });
    };
    expect(broken((m) => { delete m.messageId; })).toThrow(/messageId/);
    expect(broken((m) => { m.role = 'user'; })).toThrow(/value\.role|role/);
    expect(broken((m) => { m.parts[0].url = 'https://x'; })).toThrow(/exactly one of text, raw, url, data/);
    expect(() => sender.read({ metadata: { [SENDER_URI]: { id: 'm', kind: 'robot' } } })).toThrow(ShapeError);
    expect(sender.peek({ metadata: { [SENDER_URI]: { id: 'm', kind: 'robot' } } })).toBeUndefined();
    expect(() => readFixture('thread-event.two', { about: 'two', value: { cursor: 'c', contextId: 't', at: 'now', reset: {}, lagged: {} } })).toThrow(/exactly one of a2a, change, reset, lagged/);
    expect(() => readFixture('nonsense.case', { about: 'x', value: 1 })).toThrow(/no type is registered/);
    expect(readFixture('part.extra', { about: 'x', value: { text: 'a', colour: 'red' } }).unknown).toEqual(['value.colour']);
  });

  it('the wire objects turn into the core types of the Names table', () => {
    expect(threadFromWire(fixtures['thread-object.reply'].value as any)).toEqual({ id: 'th_reply_1', kind: 'reply', title: 'Re: launch date', parent_message: 'msg_c_7' });
    expect(threadFromWire(fixtures['thread-object.channel'].value as any).labels).toEqual({ project: 'launch', tags: ['urgent'] });
    expect(labelsToWire(labelsFromWire({ scope: 'launch', tags: ['a'] })!)).toEqual({ scope: 'launch', tags: ['a'] });
    expect(participantFromWire('th_channel', fixtures['member-object.left'].value as any, 4)).toEqual({ thread: 'th_channel', member: 'm_ben', role: 'reader', level: 'nothing', last_read_seq: 4 });
    expect(['queued', 'delivered', 'interrupted', 'read', 'rejected'].map((s) => deliveryStateFromWire(s as any))).toEqual(['accepted', 'handed', 'handed', 'read', 'failed']);
    const ask = askFromElicitation(fixtures['elicitation.resolved'].value as any, { taskId: 'task_ask_1', contextId: 'th_channel' });
    expect(ask).toMatchObject({ id: 'e1', state: 'resolved', people_only: true, may_answer: [{ kind: 'team', id: 'team_release' }], choices: ['Ship', 'Hold'], resolution: { outcome: 'accept', message: 'msg_c_ans' } });
  });
});
