import { createElement } from 'react';
import { act, create } from 'react-test-renderer';
import { describe, expect, it } from 'vitest';
import { createProtocolClient, createProtocolSession, textOf } from '../index';
import { createMockHub } from '../mock';
import { ProtocolProvider, useDeliveryTrail, useMessages, useOpenAsks, useStreamState, useThreads } from '../react';
import { eventsOf, instantTimers, loadFixtures, until } from './helpers';

// react-test-renderer is the renderer React Native's own tests use: no DOM, no jsdom.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('the React hooks, with no DOM', () => {
  it('there is no document or window in this run', () => {
    expect(typeof document).toBe('undefined');
    expect(typeof window).toBe('undefined');
  });

  it('draw threads, messages, the delivery trail and open asks, and redraw as the stream brings events', async () => {
    const hub = createMockHub(loadFixtures());
    const client = createProtocolClient({ url: 'https://hub.example/rpc', fetch: hub.fetch, stream: hub.stream, timers: instantTimers() });
    const session = createProtocolSession({ client, me: { id: 'm_asha', kind: 'person', teams: ['team_release'] } });

    let renders = 0;
    const shown: { threads?: string[]; messages?: string[]; trail?: string; asks?: number; stream?: string } = {};
    function Screen() {
      renders += 1;
      shown.threads = useThreads().map((t) => `${t.thread.name}:${t.unread}`);
      shown.messages = useMessages('th_ab').map((m) => `${textOf(m.message)}/${m.status}`);
      shown.trail = useDeliveryTrail('msg_ab_1')?.state;
      shown.asks = useOpenAsks().length;
      shown.stream = useStreamState().status;
      return null;
    }

    let root: ReturnType<typeof create> | undefined;
    await act(async () => {
      root = create(createElement(ProtocolProvider, { session }, createElement(Screen)));
    });
    expect(shown).toEqual({ threads: [], messages: [], trail: undefined, asks: 0, stream: 'idle' });

    await act(async () => {
      await session.start();
      await session.openThread('th_ab');
    });
    expect(shown.threads).toEqual(['Ben Okafor:0', 'launch:2']);
    expect(shown.messages).toEqual(['morning/sent', 'morning!/sent']);
    expect(shown.stream).toBe('open');

    await act(async () => {
      await session.send('th_ab', 'lunch?', { messageId: 'msg_ab_1' });
    });
    expect(shown.messages).toEqual(['morning/sent', 'morning!/sent', 'lunch?/sent']);
    expect(shown.trail).toBe('accepted');

    await act(async () => {
      for (const event of eventsOf('stream.delivery-trail')) hub.push(event);
      for (const event of eventsOf('stream.ask-answered-once').slice(0, 2)) hub.push(event);
      await until(() => session.store.getState().openAsks.length === 1);
    });
    expect(shown.trail).toBe('read');
    expect(shown.asks).toBe(1);
    expect(shown.threads).toEqual(['launch:3', 'Ben Okafor:0']);

    // Nothing changed: no redraw (each hook returns the same part of the state).
    const before = renders;
    await act(async () => {
      hub.push(eventsOf('stream.delivery-trail')[3]);
      await new Promise((resolve) => setImmediate(resolve));
    });
    expect(renders).toBe(before);

    await act(async () => {
      root?.unmount();
    });
    session.stop();
  });

  it('a hook with no store and no provider says what is missing', () => {
    function Lost() {
      useThreads();
      return null;
    }
    expect(() => act(() => { create(createElement(Lost)); })).toThrow(/ProtocolProvider/);
  });
});
