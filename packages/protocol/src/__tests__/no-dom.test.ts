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

type Loaded = Record<string, unknown>;
type Wrapper = (module: { exports: Loaded }, exports: Loaded, require: (name: string) => never) => void;

function bareRealm() {
  const logs: string[] = [];
  const context = vm.createContext({ console: { log: (...a: unknown[]) => logs.push(a.join(' ')), warn: () => undefined, error: () => undefined } });
  const load = (file: string): Loaded => {
    const module: { exports: Loaded } = { exports: {} };
    const wrapper = vm.runInContext(`(function (module, exports, require) {${readFileSync(join(out, file), 'utf8')}\n})`, context, { filename: file }) as Wrapper;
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
    expect(Array.from(missing as string[])).toEqual([]);
  });

  it('the built core loads and names every part of the package', () => {
    const { load } = bareRealm();
    const core = load('index.js');
    for (const name of ['createProtocolClient', 'createProtocolStore', 'createProtocolSession', 'fetchStreamTransport', 'eventSourceTransport', 'sender', 'SENDER_URI', 'ProtocolError', 'shapeOf', 'knownChange']) {
      expect(core[name], name).toBeDefined();
    }
    // The fixture reader is a test aid: it ships with the mock, not with the core.
    expect(core.readFixture).toBeUndefined();
    expect(core.TYPE_SCHEMAS).toBeUndefined();
    const mock = load('mock.js');
    for (const name of ['createMockHub', 'readFixture', 'TYPE_SCHEMAS', 'settle']) expect(mock[name], name).toBeDefined();
  });

  it('a whole conversation runs: load, subscribe, send, the trail from the stream, a drop and a resume', async () => {
    const { context, load } = bareRealm();
    context.core = load('index.js');
    context.mock = load('mock.js');
    context.fixturesJson = JSON.stringify(loadFixtures());
    const result = await vm.runInContext(`(async () => {
      const fixtures = JSON.parse(fixturesJson);
      const events = (name) => fixtures[name].response.events.map((e) => e.data.result);
      const hub = mock.createMockHub(fixtures);
      // A fixture is one page of one query: the lists a session pages through are answered from the same files, whole.
      hub.handle('ListThreads', () => ({ threads: [fixtures['thread.direct'].value, fixtures['thread.channel'].value], nextPageToken: '' }));
      hub.handle('ListMembers', () => ({ members: [], nextPageToken: '' }));
      hub.handle('ListMessages', () => ({ messages: [], nextPageToken: '' }));
      hub.handle('ListTasks', () => ({ tasks: [], nextPageToken: '', pageSize: 50, totalSize: 0 }));
      // The only platform it is given: a fetch, a stream transport, and timers.
      const timers = { setTimeout: (fn) => { Promise.resolve().then(fn); return 1; }, clearTimeout: () => {} };
      const client = core.createProtocolClient({ url: 'https://hub.example/rpc', fetch: hub.fetch, stream: hub.stream, timers, validate: true });
      const session = core.createProtocolSession({ client, me: { id: 'm_ana' } });
      await session.start();
      await session.openThread('th_ana_ravi');
      const sent = await session.send('th_ana_ravi', 'Lunch at one?', { messageId: 'msg-d-3' });
      const trail = events('stream.delivery-trail');
      hub.push(fixtures['direct.receive'].value); hub.push(trail[0]);
      await mock.settle();
      hub.drop();                       // the connection goes
      hub.push(trail[1]); hub.push(trail[2]); // and these happen while it is away
      for (let i = 0; i < 200 && session.store.getState().deliveries['msg-d-3'].state !== 'read'; i += 1) await mock.settle();
      const state = session.store.getState();
      const failed = await session.send('th_ana_ravi', 'Look at this now.', { messageId: 'msg-int-2', mode: 'interrupt' }).catch((e) => e.toShape());
      const id = core.newId();
      session.stop();
      return JSON.stringify({
        sent: sent.status,
        steps: state.deliveries['msg-d-3'].steps,
        seqs: state.messages.th_ana_ravi.map((m) => m.seq),
        subscribes: hub.callsOf('SubscribeToThread').map((c) => c.params),
        failed,
        idLooksRight: /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id),
      });
    })()`, context) as string;
    expect(JSON.parse(result)).toEqual({
      sent: 'sent',
      steps: ['queued', 'delivered', 'read'],
      seqs: [3],
      subscribes: [{}, { cursor: 'c_000000000904' }],
      failed: { word: 'interrupt_unavailable', reason: 'Ravi Shah is a person and takes no interrupt.', try: 'Send it without mode interrupt.' },
      idLooksRight: true,
    });
  });

  it('with no fetch on the platform and none injected, it says so in the one shape instead of crashing', async () => {
    const { context, load } = bareRealm();
    context.core = load('index.js');
    const shape = await vm.runInContext(`core.createProtocolClient({ url: 'u' }).getTask({ id: 't' }).catch((e) => JSON.stringify(e.toShape()))`, context) as string;
    expect(JSON.parse(shape)).toEqual({ word: 'network', reason: 'no fetch on this platform: pass one in the client options', try: '' });
  });
});
