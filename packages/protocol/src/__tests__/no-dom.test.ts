import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { build } from 'tsup';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadFixtures } from './helpers';

/**
 * The claim: the core runs where there is no DOM and almost no platform, as in
 * React Native. The proof here: build the package as it ships, then run it in
 * a fresh JavaScript realm that has the language and nothing else (no window,
 * document, fetch, EventSource, TextDecoder, AbortController, crypto, URL, not
 * even setTimeout), giving it only the two injections it asks for.
 *
 * What this does not prove: that it runs on a device. See the README.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
let out = '';

beforeAll(async () => {
  out = mkdtempSync(join(tmpdir(), 'distri-protocol-'));
  await build({
    config: false,
    entry: { index: join(root, 'src/index.ts'), mock: join(root, 'src/mock/index.ts') },
    format: ['cjs'],
    outDir: out,
    dts: false,
    splitting: false,
    clean: false,
    silent: true,
    target: 'es2020',
  });
}, 60000);

afterAll(() => {
  if (out) rmSync(out, { recursive: true, force: true });
});

function bareRealm() {
  const logs: string[] = [];
  const context = vm.createContext({ console: { log: (...a: unknown[]) => logs.push(a.join(' ')), warn: () => undefined, error: () => undefined } });
  const load = (file: string) => {
    const module: { exports: Record<string, any> } = { exports: {} };
    const wrapper = vm.runInContext(`(function (module, exports, require) {${readFileSync(join(out, file), 'utf8')}\n})`, context, { filename: file });
    wrapper(module, module.exports, (name: string) => { throw new Error(`the core must not require anything, it asked for ${name}`); });
    return module.exports;
  };
  return { context, load, logs };
}

describe('with no DOM and no platform', () => {
  it('the realm really is bare', () => {
    const { context } = bareRealm();
    const missing = vm.runInContext(
      "['window','document','navigator','fetch','EventSource','XMLHttpRequest','TextDecoder','TextEncoder','AbortController','crypto','URL','setTimeout','localStorage','process','require'].filter((n) => typeof globalThis[n] !== 'undefined')",
      context,
    );
    expect(Array.from(missing)).toEqual([]);
  });

  it('the built core loads and names every part of the package', () => {
    const { load } = bareRealm();
    const core = load('index.js');
    for (const name of ['createProtocolClient', 'createProtocolStore', 'createProtocolSession', 'fetchStreamTransport', 'eventSourceTransport', 'readFixture', 'sender', 'SENDER_URI', 'ProtocolError']) {
      expect(core[name], name).toBeDefined();
    }
  });

  it('a whole conversation runs: load, subscribe, send, the trail from the stream, a drop and a resume', async () => {
    const { context, load } = bareRealm();
    context.core = load('index.js');
    context.mock = load('mock.js');
    context.fixturesJson = JSON.stringify(loadFixtures());
    const result = await vm.runInContext(`(async () => {
      const fixtures = JSON.parse(fixturesJson);
      const events = (name) => fixtures[name].response.stream.map((f) => f.result);
      const hub = mock.createMockHub(fixtures);
      // The only platform it is given: a fetch, a stream transport, and timers.
      const timers = { setTimeout: (fn) => { Promise.resolve().then(fn); return 1; }, clearTimeout: () => {} };
      const client = core.createProtocolClient({ url: 'https://hub.example/rpc', fetch: hub.fetch, stream: hub.stream, timers, validate: true });
      const session = core.createProtocolSession({ client, me: { id: 'm_asha', kind: 'person' } });
      await session.start();
      await session.openThread('th_ab');
      const sent = await session.send('th_ab', 'lunch?', { messageId: 'msg_ab_1' });
      const trail = events('stream.delivery-trail');
      hub.push(trail[0]); hub.push(trail[1]);
      await mock.settle();
      hub.drop();                       // the connection goes
      hub.push(trail[2]); hub.push(trail[3]); // and these happen while it is away
      for (let i = 0; i < 200 && session.store.getState().deliveries.msg_ab_1.state !== 'read'; i += 1) await mock.settle();
      const state = session.store.getState();
      const failed = await session.send('th_ab', 'now!', { messageId: 'msg_ab_int', mode: 'interrupt' }).catch((e) => e.toShape());
      const id = core.newId();
      session.stop();
      return JSON.stringify({
        sent: sent.status,
        steps: state.deliveries.msg_ab_1.steps,
        seqs: state.messages.th_ab.map((m) => m.seq),
        subscribes: hub.callsOf('SubscribeToThread').map((c) => c.params),
        failed,
        idLooksRight: /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id),
      });
    })()`, context);
    expect(JSON.parse(result)).toEqual({
      sent: 'sent',
      steps: ['accepted', 'handed', 'read'],
      seqs: [1, 2, 3],
      subscribes: [{}, { cursor: 'd2' }],
      failed: { word: 'unsupported', reason: 'INTERRUPT_UNAVAILABLE', try: 'send it for the next turn' },
      idLooksRight: true,
    });
  });

  it('with no fetch on the platform and none injected, it says so in the one shape instead of crashing', async () => {
    const { context, load } = bareRealm();
    context.core = load('index.js');
    const shape = await vm.runInContext(`core.createProtocolClient({ url: 'u' }).getTask({ id: 't' }).catch((e) => JSON.stringify(e.toShape()))`, context);
    expect(JSON.parse(shape)).toEqual({ word: 'network', reason: 'no fetch on this platform: pass one in the client options' });
  });
});
