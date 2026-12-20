import { createElement } from 'react';
import { act, create } from 'react-test-renderer';
import { describe, expect, it } from 'vitest';
import { textOf, type ListTasksResponse, type ThreadEvent } from '../index';
import { ProtocolProvider, useDeliveryTrail, useMessages, useOpenAsks, useStreamState, useThreads } from '../react';
import { eventsOf, resultOf, until, valueOf } from './helpers';
import { ana, NO_TASKS, storySession } from './story';

// react-test-renderer is the renderer React Native's own tests use: no DOM, no jsdom.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('the React hooks, with no DOM', () => {
  it('there is no document or window in this run', () => {
    const platform = globalThis as { document?: unknown; window?: unknown };
    expect(typeof platform.document).toBe('undefined');
    expect(typeof platform.window).toBe('undefined');
  });

  it('draw threads, messages, the delivery trail and open asks, and redraw as the stream brings events', async () => {
    const { hub, session } = storySession(ana);
    hub.handle('ListTasks', (params) => ((params as { contextId?: string }).contextId === 'th_eng' ? resultOf<ListTasksResponse>('ask.list-open') : NO_TASKS));

    let renders = 0;
    const shown: { threads?: string[]; messages?: string[]; trail?: string; asks?: number; stream?: string } = {};
    function Screen() {
      renders += 1;
      shown.threads = useThreads().map((t) => `${t.thread.name || t.id}:${t.unread}`);
      shown.messages = useMessages('th_ana_ravi').map((m) => `${textOf(m.message)}/${m.status}`);
      shown.trail = useDeliveryTrail('msg-d-3')?.state;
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
      await session.openThread('th_ana_ravi');
    });
    expect(shown.threads).toEqual(['th_ana_ravi:0', 'engineering:2']);
    expect(shown.messages).toEqual([]);
    expect(shown.asks).toBe(1); // read on start, with the hub's word that it is mine
    expect(shown.stream).toBe('open');

    await act(async () => {
      await session.send('th_ana_ravi', 'Lunch at one?', { messageId: 'msg-d-3' });
    });
    expect(shown.messages).toEqual(['Lunch at one?/sent']);
    expect(shown.trail).toBe('queued');

    const trail = eventsOf('stream.delivery-trail');
    await act(async () => {
      hub.push(valueOf<ThreadEvent>('direct.receive'));
      for (const event of trail) hub.push(event);
      hub.push(eventsOf('stream.resume-from-cursor')[2]); // Ravi, in the channel
      hub.push(valueOf<ThreadEvent>('ask.closed-event'));
      await until(() => session.store.getState().openAsks.length === 0 && session.store.getState().deliveries['msg-d-3'].state === 'read');
    });
    expect(shown.trail).toBe('read');
    expect(shown.asks).toBe(0);
    expect(shown.threads).toEqual(['engineering:3', 'th_ana_ravi:0']);

    // Nothing changed: no redraw (each hook returns the same part of the state).
    const before = renders;
    await act(async () => {
      session.store.applyEvent(trail[2]);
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
