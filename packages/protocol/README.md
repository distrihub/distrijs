# @distri/protocol

The shared conversation protocol, for React on the web and React Native: A2A 1.0.1 as it is, people added by extensions, a JSON-RPC client, streams that resume, and the state a chat screen draws from.

It is built to `docs/designs/core-3.0/CONTRACT.md` on branch `feat/3.0` of distrihub/canopy, and to `a2a.proto` at tag v1.0.1 of a2aproject/A2A. Nothing of a product is in it: a project is a label (a name and tags); there is no session, action, run or release.

```ts
import { createProtocolClient, createProtocolSession } from '@distri/protocol';
import { ProtocolProvider, useThreads, useMessages, useDeliveryTrail, useOpenAsks } from '@distri/protocol/react';

const client = createProtocolClient({ url: 'https://hub.example/rpc', headers: () => ({ Authorization: `Bearer ${token}` }) });
const session = createProtocolSession({ client, me: { id: 'm_asha', kind: 'person' } });
await session.start();                      // subscribe, then load my threads and what I have not read
await session.openThread('th_ab');          // its participants and newest messages
await session.send('th_ab', 'lunch?');      // shown at once; accepted, handed, read follow from the stream
```

## What is in it

| File | Holds |
|---|---|
| `src/a2a.ts` | A2A 1.0.1 in its JSON form: `Message`, `Part`, `Task`, `TaskState`, `Artifact`, `StreamResponse`, the two update events, the requests and responses, `AgentCard`. |
| `src/extensions.ts` | Each extension's URI, the type of its data, and a view that reads and writes it under the URI key in `metadata`: `sender`, `threadMessage`, `addressing`, `deliveryRequest` / `deliveryTask` / `deliveryStatus`, `revisions`, `labels`, and the adopted `elicitationTask` / `elicitationReply` with our `ask` inside it, `structuredInput`, and A2UI's parts. |
| `src/model.ts` | The core's names (`Member`, `Thread`, `Participant`, `Delivery`, `Ask`, `Labels`), the objects the hub sends for them (`ThreadObject`, `MemberObject`, `DeliveryRecord`, `ReadState`), and the functions from one to the other. |
| `src/events.ts` | `ThreadEvent`: a cursor, the thread, a seq, the time, and one of `a2a`, `change`, `reset`, `lagged`. |
| `src/methods.ts` | Every method with the type of its params and result; `ControlMethods` is open for a product's own. |
| `src/errors.ts` | The one error shape `{ word, reason, try }`, as `ProtocolError`. |
| `src/client.ts` | `ProtocolClient`: one call (`request`, a named method per comms method, `call('resource.verb', params)` for control), a batch (`prepare` + `batch`), and the three streams. |
| `src/transport.ts`, `src/stream.ts` | Server-sent events with no DOM, and streams that resume. |
| `src/store.ts`, `src/session.ts` | The state, framework-free, and the session that keeps it current. |
| `src/react/` | `@distri/protocol/react`: the store as hooks (`useSyncExternalStore`), no UI. |
| `src/mock/` | `@distri/protocol/mock`: a hub for tests that answers from fixtures. |
| `src/schema.ts`, `src/fixtures.ts` | The runtime check of a JSON value against a type, and which type a fixture holds. |
| `fixtures/` | One JSON file per case, `<area>.<case>.json`. |

Every type is a hand-written interface with a schema beside it; the compiler holds the two to the same keys. `parse(schema, json)` checks a value and returns it typed and unchanged, so it serialises back to the same JSON.

## The client

- **Headers.** A comms method (A2A's or an extension's) goes out with `A2A-Version: 1.0` and `A2A-Extensions` listing what the client activates (default: all eight; `extensions: []` is a plain A2A client). A control method carries neither. `client.activatedExtensions()` is what the hub answered.
- **Errors.** A failure is always a `ProtocolError` with `word`, `reason`, `try`. The reason is the hub's code when it sends one (`NOT_A_MEMBER`, `INTERRUPT_UNAVAILABLE`, `STALE_REV`), read from `google.rpc.ErrorInfo` in the error's `data` or from a bare `{ word, reason, try }` there. No network, a proxy's page and a malformed answer take the same shape (`network`, `http`, `malformed`).
- **Batch.** `client.batch([client.prepare('GetThread', …), client.prepare('GetTask', …)])` is one request; each call has its own outcome. A hub may refuse batches altogether (the protocol review says canopy's will): then the batch rejects with the hub's error.

## Streams

All three are a JSON-RPC POST answered with server-sent events.

- `subscribeToThread` keeps the cursor of the last event it handed on. After a drop it reconnects with it (in `params.cursor` and as `Last-Event-ID`), so nothing is lost; an event that comes again with the cursor already handed on is skipped, so nothing is seen twice. Events are handed on in arrival order, which in a thread is seq order; the store places by seq whatever the order.
- When the hub says the reader **lagged**, the stream stops and `onLagged` is called. The session then subscribes again and reads again what it held.
- `reset` (the cursor is older than the log) is handed to `onReset`; the session reads again.
- `sendStreamingMessage` and `subscribeToTask` are pure A2A and have no cursor. After a drop they go on with `SubscribeToTask` for the task they learnt; the message is never sent twice.

## On the web and in React Native

The core names no DOM type (its `tsconfig` has no DOM lib) and looks up nothing on the platform until it is used. `fetch` and the stream transport are injected:

| Where | `fetch` | Streams |
|---|---|---|
| Browser, Node | the default (the platform's) | the default, `fetchStreamTransport`: reads the response body as it arrives |
| React Native | the default (the platform's) | `eventSourceTransport(EventSource)`, with the class from a library that can POST, such as `react-native-sse`. React Native's `fetch` gives no body to read, and the default says so. |

The browser's own `EventSource` is not used: it can only GET.

**What is tested, and what is not.** The tests run in Node with no jsdom. One of them builds the package and runs a whole conversation (load, subscribe, send, the delivery trail, a drop and a resume) in a fresh JavaScript realm that has the language and nothing else: no `window`, `document`, `fetch`, `EventSource`, `TextDecoder`, `AbortController`, `crypto`, not even `setTimeout`. The hooks are tested with `react-test-renderer`, which has no DOM. **Not tested:** on a device or a simulator, under Hermes, through Metro, or against `react-native-sse` itself (its interface is imitated by a fake in the tests).

## Fixtures

`{ "about", "request", "response" }` (a JSON-RPC request and its response; for a streaming method the response is `{ "stream": [ <JSON-RPC response>, … ] }`) or `{ "about", "value" }` (one value, typed by the area in its file name; see `VALUE_SCHEMAS`). An optional `extensions` beside `request` is the `A2A-Extensions` the request was sent with, for a case that differs by activation.

To read another set of fixtures with these types (the Rust core's, in `crates/shared/fixtures` of distrihub/canopy):

```bash
DISTRI_SHARED_FIXTURES=/path/to/crates/shared/fixtures pnpm test
```

Every file that does not fit, and every key these types do not name, is listed.

## Where CONTRACT.md was silent or disagreed, and what this package does

1. **Two spellings of the same things.** The Names table says a participant's role is `owner, member, reader` and level `all, mentions, nothing`; thread/v1 says `owner, member, guest` and `all, mentions, none`. The table says a delivery is `accepted, handed, read, failed`; delivery/v1 says `queued, delivered, interrupted, read, rejected`. The table says a thread has `title` and `parent_message` and labels have `project`; the wire says `name`, `parentMessageId` and `scope`. Both are typed: the core types follow the table, the wire objects follow the extension specs, and `model.ts` maps one to the other (`guest` → `reader`, `none` → `nothing`, `queued` → `accepted`, `delivered` and `interrupted` → `handed`, `rejected` → `failed`, `scope` → `project`).
2. **The stream method's name.** thread/v1 lists it as `Subscribe`; the Streaming section and plan.md call it `SubscribeToThread`. This package calls `SubscribeToThread`.
3. **`AddMember` and `RemoveMember`** are in plan.md's table and not in thread/v1's method list (the review moved them to control). Both are typed and callable, with params `{ contextId, memberId, role? }` that are this package's guess. `LeaveThread` and `SetTyping`, which the contract does list, are typed too.
4. **`ThreadEvent` casing.** The Streaming section writes `context_id`; thread/v1 writes `contextId`. This package reads `contextId`, as every other wire key is camelCase.
5. **The shape of a `change`** is not given beyond its type names (`message_edited`, `message_deleted`, `reaction`, `pin`, and typing). This package's: `{ type, messageId, revisions, parts?, emoji?, memberId?, remove? }`, where `revisions` is the message's revisions/v1 data after the change, so a reader settles by `rev`; typing is `{ type: 'typing', memberId }`. Any other type is kept as it came, and the session reads the thread again.
6. **`ListMessages` returns `nextPageToken` but takes no `pageToken`.** This package pages with `afterSeq` / `beforeSeq` and treats an empty `nextPageToken` as the end.
7. **The error shape on the wire.** The contract says `{ word, reason, try }`; the protocol review says errors are `google.rpc.ErrorInfo` and `Help` in `data`. Whether `reason` is a code or a sentence is not said. This package reads both forms into the one shape (a word and a hint may ride in `ErrorInfo.metadata`).
8. **Batches.** The task asks for a batch; the review says the hub refuses them. The client can send one and surfaces a refusal.
9. **Elicitation state names.** The contract writes `WAITING | BLOCKED | RESOLVED`; the draft's values are `ELICITATION_STATE_WAITING` and so on (pinned at commit `aaa7aa1`). This package uses the draft's. The draft also puts what changed on `TaskStatus.message.metadata`, not on the status event's metadata; the store reads it there.
10. **Not given at all:** where an ask's choices sit (read from `data.choices` when it is a list of strings); the fields of `Ask`, of `Member`'s card (typed as an A2A `AgentCard`), and `Delivery`'s "times" (typed as one time per state); where a Thread object's labels sit (read from its `metadata` under the labels URI); the params and results of the control methods (only `ids[]` on `set` and `rm`, and paging on `ls`, are typed); the control layer's own version header (none is sent); whether a send should wait for the receiver (the session sends `returnImmediately: true`).
11. **40 or 39.** The contract's fixture list says a channel of 40 has "one Task, 40 deliveries"; the review's test says `ListDeliveries` shows 39 rows (the sender is one of the 40). The fixture here has 40 receivers.
12. **Against `a2a.proto`:** nothing in the contract contradicts the proto. One thing to know: A2A's JSON form may leave out a field at its default (`closed: false`, `unread: 0`, an empty `nextPageToken`). The schemas here require every field the contract lists without a `?`, so a hub that omits defaults fails `validate: true`; the client's validation is off unless asked for.

## Not done

- No UI: the conversation list, the chat page and the member profile of plan.md 5a are not in this package.
- No gRPC and no HTTP+JSON binding: JSON-RPC only.
- Types are written by hand, not generated from a proto (there is no `shared.proto` yet).
- An artifact update is passed on by the streams and not kept in the store.
- Not published: the package is not in the publish workflow's list.
