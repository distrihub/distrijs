# @distri/protocol

The shared conversation protocol, for React on the web and React Native: A2A 1.0.1 as it is, people added by extensions, a JSON-RPC client, streams that resume, and the state a chat screen draws from.

It is built to `docs/designs/core-3.0/CONTRACT.md` (revision 7) of distrihub/canopy, and to `a2a.proto` at tag v1.0.1 of a2aproject/A2A. Nothing of a product is in it: a project is a label (`scope` and `name`); there is no session, action, run or release.

```ts
import { createProtocolClient, createProtocolSession } from '@distri/protocol';
import { ProtocolProvider, useThreads, useMessages, useDeliveryTrail, useOpenAsks } from '@distri/protocol/react';

const client = createProtocolClient({ url: 'https://hub.example/rpc', headers: () => ({ Authorization: `Bearer ${token}` }) });
const session = createProtocolSession({ client, me: { id: 'm_ana' } });
await session.start();                          // subscribe, then load my threads, what I have not read, and my open asks
await session.openThread('th_eng');             // its participants, newest messages and asks
await session.send('th_eng', 'Lunch at one?');  // shown at once; queued, delivered, read follow from the stream
```

## What is in it

| File | Holds |
|---|---|
| `src/generated/` | The wire types, written by `scripts/generate-types.mjs` from canopy's JSON Schema: `wire.ts` (A2A, the extensions' data, the records, the event, the error, the extension methods' params and results) and `control.ts` (the control methods). Never edited by hand. The files below hand them on under this package's names. |
| `src/a2a.ts` | A2A 1.0.1 in its JSON form: `Message`, `Part`, `Task`, `TaskState`, `Artifact`, `StreamResponse`, the two update events, the requests and responses, `AgentCard`. |
| `src/extensions.ts` | Each extension's URI, the type of its data, and a view that reads and writes it under the URI key in `metadata`: `sender`, `threadMessage`, `addressing`, `deliveryRequest` / `deliveryTask` / `deliveryUpdate`, `revisions`, `labels`, the adopted `elicitationTask` / `elicitationReply` with our `ask` inside it and `askRequest` to raise one, `structuredInput`, and A2UI's parts and renderer capabilities. |
| `src/model.ts` | The core's names, spelt once, as the wire spells them: `Member`, `Team`, `Project`, `Thread`, `Participant`, `ThreadMember`, `Delivery`, `ReadState`, `Ask`. `deliveryStep` gives a screen's word (`handed`) for a wire state. |
| `src/events.ts` | `ThreadEvent`: a cursor, the thread, a seq, the time, and one of `a2a`, `change`, `reset`, `lagged`; and `Change`, typed by its `type`. |
| `src/methods.ts` | Every method with the type of its params and result, comms and control; the one `Page` and `Paged` of every list; `ControlMethods` is open for a product's own. |
| `src/errors.ts` | The one error shape `{ word, reason, try }`, as `ProtocolError`, and how it is read from a JSON-RPC error. |
| `src/client.ts` | `ProtocolClient`: one call (`request`, a named method per comms method, `call('resource.verb', params)` for control), a batch of control calls (`prepare` + `batch`), and the three streams. |
| `src/transport.ts`, `src/stream.ts` | Server-sent events with no DOM, and streams that resume. |
| `src/store.ts`, `src/session.ts` | The state, framework-free, and the session that keeps it current. |
| `src/react/` | `@distri/protocol/react`: the store as hooks (`useSyncExternalStore`), no UI. |
| `src/mock/` | `@distri/protocol/mock`: a hub for tests that answers from fixtures, and the reader of the shared fixtures (`readFixture`, `TYPE_SCHEMAS`). A test aid: not part of the core. |
| `src/schema.ts` | The runtime check of a JSON value against a type. |
| `shared-fixtures.json`, `fixtures/shared/`, `schema/` | The pin of the contract's files, and the vendored copies of its fixtures and its JSON Schema. |
| `fixtures/local/` | Cases the one set does not have yet. |

Every type is an interface with a runtime schema beside it; the compiler holds the two to the same keys. `parse(schema, json)` checks a value and returns it typed and unchanged, so it serialises back to the same JSON. `inspect` does the same, also reads the extensions' data in every `metadata`, and lists the keys the types do not name.

**One vocabulary.** Every name is camelCase and every word is the extension's: a participant is `owner`, `member` or `guest` at level `all`, `mentions` or `none`; a delivery is `queued`, `delivered`, `interrupted`, `read` or `rejected`; a thread has `name`, `parentMessageId`, `lastSeq`, `closed` and a typed `labels`. There is no second set of types to map to.

## The client

- **Headers.** A comms method (A2A's or an extension's) goes out with `A2A-Version: 1.0` and `A2A-Extensions` listing what the client activates (default: all eight; `extensions: []` is a plain A2A client). A control method carries neither. `client.activatedExtensions()` is what the hub's answer said it activated.
- **Errors.** A failure is always a `ProtocolError` with `word`, `reason`, `try`. On the wire, on both layers, it is a JSON-RPC error whose `data` is an array with one `google.rpc.ErrorInfo` of domain `distri.dev`: its `reason` is the word in capitals (`NOT_A_MEMBER`, `STALE_REV`, `ASK_CLOSED`, `INTERRUPT_UNAVAILABLE`, `SEND_FAILED`), read here in lower case as `word`; its `metadata.reason` is the sentence and `metadata.try` what to do next. `try` is always there, empty when there is nothing to try. An error with no `ErrorInfo` of ours takes its word from A2A's `ErrorInfo` or from the code, and its sentence from the message. No network, a proxy's page and a malformed answer take the same shape (`network`, `http`, `malformed`).
- **Control.** `client.call('member.ls', { team })`: every shared control method is typed, params and result. `ls` answers `Paged`, `set` takes `ids[]` and only what is to change and answers the records as they now are, `rm` answers the ids that are gone. In a `set` a field left out stays as it is and `null` is refused. A product adds its own methods to `ControlMethods`; a method declared nowhere takes any params and answers `unknown`.
- **Batch.** `client.batch([client.prepare('member.ls', …), client.prepare('thread.set', …)])` is one request; each call has its own outcome, and the hub runs the writes in the order sent. Control methods only: the hub takes no batch of comms methods, and one in a batch is refused before anything is sent.
- **Who is in a thread** is control: `client.call('thread.add', { id, members: [{ member, role?, level? }] })` and `client.call('thread.drop', { id, members })`. thread/v1 has no `AddMember` or `RemoveMember`.

## Streams

All three are a JSON-RPC POST answered with server-sent events.

- `subscribeToThread` keeps the cursor of the last event it handed on. After a drop it reconnects with it (in `params.cursor` and as `Last-Event-ID`), and the hub sends every kept event after it once, so nothing is lost. A cursor is an event's identity (no other event has it): an event whose cursor was already handed on is a repeat and is skipped, however far back, so nothing is seen twice and the cursor never goes back. Events are handed on in arrival order; the store places by seq whatever the order.
- A **frame that does not decode** is skipped and reported to `onProblem`, and the stream goes on; so does a handler that throws. Only the hub's own refusal ends a stream. The session reads again after a skipped frame, as after a reset.
- When the hub says the reader **lagged**, the stream stops and `onLagged` is called. The notice's cursor goes on after the newest event there was, so the session subscribes again from it: nothing falls between the two. It then reads again what the gap may have hidden: the threads and their read state, the asks, the members and messages of every opened thread, and the deliveries of messages I sent that are not over.
- A **read that failed** after a lag, a reset or a skipped frame is told to `onError` and tried again, waiting longer each time, until it goes well or the session stops; what the hub refuses is not asked again. The stream state says `lagged` or `stale` until then.
- `reset` (the cursor is older than the feed) is handed to `onReset`; the session reads again.
- A **change** is `{ type, messageId?, memberId?, message?, revisions?, member?, thread? }`: `message_edited` carries the `message` as it now is; `message_deleted`, `reaction` and `pin` carry `messageId` and `revisions`; `member_joined` and `member_left` carry `member`; `thread_updated` carries `thread`; `read` and `typing` carry `memberId`, take no seq and make nothing unread. The higher `rev` wins (every edit, delete, reaction and pin adds one). A type this version does not know is skipped, and the session reads the thread again.
- A **delivery** can go back to `queued`: a hand-over nobody confirmed is taken back, with why, and tried again. Of two things said of one receiver the later (`at`) stands, in whatever order they arrive.
- A **deleted** message's words are gone from every copy the store holds: its tombstone keeps who wrote it, where it stands and whom it was for, and an ask it raised says nothing of what it asked. How the ask ended stays. Where a task holds several asks the store does not guess which one the message raised: the session reads the thread's asks again, and the hub has taken the words out of the right one.
- `sendStreamingMessage` and `subscribeToTask` are pure A2A and have no cursor. After a drop they go on with `SubscribeToTask` for the task they learnt; the message is never sent twice.

## Asks

- **Read** on start, when a thread is opened, and after `lagged`, `reset` or a skipped frame: `ListTasks{contextId}` for each thread that is not closed, whose elicitations say `mine`, the hub's word on whether the caller may answer. The store works nothing out about teams or roles. An ask the hub no longer lists is dropped.
- **Raise**: `session.send(thread, text, { ask: { prompt, choices?, mayAnswer, peopleOnly, expiresAt?, blocking? } })`: a message of kind `ask` with ask/v1 on it.
- **Answer**: `session.answer(key, { text })` sends a message with the ask's `taskId`, `replyTo` the message that asked, and `elicitationIds`. It is a message in the ask's task, not a new task. A later answer is refused with `ask_closed`, and the session then reads the thread's asks again.
- **Expiry**: an ask past its `expiresAt` takes no answer, whether or not the hub has marked it closed. `openAsks` in the state is the hub's word; `useOpenAsks` leaves each out as its time comes. Without React, `openAsksNow(state, Date.now())` does, and `askTakesAnswer(ask, Date.now())` says it of one.

## On the web and in React Native

The core names no DOM type (its `tsconfig` has no DOM lib) and looks up nothing on the platform until it is used. `fetch` and the stream transport are injected:

| Where | `fetch` | Streams |
|---|---|---|
| Browser, Node | the default (the platform's) | the default, `fetchStreamTransport`: reads the response body as it arrives |
| React Native | the default (the platform's) | `eventSourceTransport(EventSource)`, with the class from a library that can POST, such as `react-native-sse`. React Native's `fetch` gives no body to read, and the default says so. |

The browser's own `EventSource` is not used: it can only GET.

**What is tested, and what is not.** The tests run in Node with no jsdom, and `tsc` type-checks them (`tsconfig.test.json`, part of `pnpm lint` and `pnpm type-check`). One of them builds the package and runs a whole conversation (load, subscribe, send, the delivery trail, a drop and a resume) in a fresh JavaScript realm that has the language and nothing else: no `window`, `document`, `fetch`, `EventSource`, `TextDecoder`, `AbortController`, `crypto`, not even `setTimeout`. The hooks are tested with `react-test-renderer`, which has no DOM. **What the tests prove** is shapes, and that the store mirrors what a hub says: the hub in them is a mock that answers from fixtures. They do not prove a hub's behaviour (that an ask resolves once, that an interrupt is refused whole, that a resume loses nothing): that is owed by the stores' conformance suite and the comms server's tests. **Not tested:** on a device or a simulator, under Hermes, through Metro, or against `react-native-sse` itself (its interface is imitated by a fake in the tests).

## The contract's files

The contract is canopy's: the fixtures in `crates/shared/fixtures/`, one set for both halves, and the JSON Schema of every type in `crates/shared/schema/`, with `methods.json`, the control methods. This package reads both at one pinned commit:

- `shared-fixtures.json` is the one file that records the commit.
- `pnpm fixtures:fetch` fetches both at that commit, vendors them under `fixtures/shared/` and `schema/`, and generates the types again. Each copy's `_source.json` is its header: the commit and a digest of the files. `--commit <sha>` or `--branch <name>` moves the pin; `--from <checkout>` (or `DISTRI_CANOPY_DIR`) reads a local clone of canopy instead of the network, which is much faster.
- `pnpm types:generate` writes `src/generated/`; `pnpm types:check` fails when it is not what the schema says. The generator stops at a form of schema it does not know, and the day the schema has a type that is written by hand here, so nothing of the contract is lost in silence.
- The checks are never skipped: `pnpm test` fails on a copy that is missing, not the pinned commit's or edited by hand, on stale types, on a fixture that does not fit, on a key the types do not name, also inside an extension's data, and on a shared change of a type this version does not know. No environment variable switches them on. One fixture does not fit, on purpose (`forged.hub-set-keys`, a send with keys only the hub writes); the test names exactly what is said of it.

A value fixture is `{ "about", "type", "value" }`, where `type` names a type in `crates/shared/schema/`; an exchange is `{ "about", "request": { "headers"?, "body" }, "response": { "headers"?, "body" } }`, each `body` the JSON-RPC request or response; a stream's response is `{ "headers"?, "events": [{ "id", "data" }] }`, `id` the SSE id and `data` a JSON-RPC response.

`fixtures/local/` holds the cases the one set does not have yet, in the same format; each is owed to the one set, and a local file whose name appears there fails the test until it is deleted. Today: parts as bytes and by reference; an artifact and an artifact chunk; `SendStreamingMessage`, `SubscribeToTask` and `CancelTask`; a task not found; `NOT_A_MEMBER` as an exchange; the thread after a rolled back send; a message id that is taken; a send that reaches nobody; `onBehalfOf`; an elicitation the hub timed out; an ask arriving on the stream (its message and its status update), one whose message was deleted, and an answer after its time; the delivery trail, one taken back and one whose message was deleted; an edit-then-delete as a stream; a change of an unknown type; eleven exchanges of control methods.

### What canopy does not publish yet

Written by hand here, each because the schema does not hold it:

| What | Where it is here | What canopy would publish |
|---|---|---|
| Which message raised an ask. A task can hold several asks, and an elicitation does not name its message. | `src/store.ts` works it out where it is plain: the one message of the task that asked, or of several the one with this question | The asking message's id on each ask (`AskExt`). |
| The whole agent card: `AgentCard`, `AgentCapabilities`, `AgentInterface`, `AgentProvider`, `AgentSkill`, `AgentCardSignature`, `SecurityRequirement` | `src/a2a.ts`, from `a2a.proto` | Their schema; today `AgentCard` names `name` and `capabilities.extensions` only. |
| `SendMessageConfiguration`, `TaskPushNotificationConfig`, `AuthenticationInfo` | `src/a2a.ts` | Their schema; `SendMessageRequest.configuration` is an open object. |
| The params of `CancelTask`, `SubscribeToTask`, `GetExtendedAgentCard` and the four push notification methods | `src/a2a.ts`, `src/methods.ts` | Their schema. |
| `Task.contextId` and `AgentExtension.uri` are optional in `a2a.proto` and required in the schema | an exception in the generator, which stops when it is no longer needed | Both optional. |
| The comms methods: which params and result each has, its extension, whether it streams | `src/methods.ts` | `METHODS` of the types crate as a file, as `methods.json` is for control. |
| What a change of each type carries, and the list of types | `src/events.ts` | A choice by `type` in `Change.json`; today every field is optional and `type` is any string. |
| `afterSeq` or `beforeSeq`, never both | `src/methods.ts` | The same in `ListMessagesRequest.json`. |
| The extensions' URIs, and that `ask/v1` sits in an elicitation's `metadata` with `AskData` and `AskOutcome` as its `data` | `src/extensions.ts` | `PLACEMENTS` of the types crate as a file. |
| The error words and their codes | `src/errors.ts` has the contract's five | The list, for comms and control. |

## Decided here, where the contract says nothing

1. **A send carries no `configuration`.** The shared fixtures show a member's send without one, and the hub answers at once with the message's task. `returnImmediately` is an option for a plain A2A agent that would otherwise hold the call.
2. **Which threads' asks are read on start**: every thread of mine that is not closed (R10 says "per open thread"), one `ListTasks` each. Reversible: a `ListAsks` method would replace it.
3. **The message that asked.** A reply names it as `replyTo`, and an elicitation on the wire does not carry its id. The store works it out from the messages of kind `ask` that have the task's id (on the stream, in a page of messages, or in the task's `history`): the only one, or the one whose question it is. Until that is plain, `answer()` sends `taskId` and `elicitationIds` and no `replyTo` unless the caller gives one.
4. **`mine` on a stream.** A status update's elicitation does not say `mine` (R10 puts it in `ListTasks`). An ask the stream brings is not shown as mine until the session has read the thread's tasks, which it does at once.
5. **A `read` change** says who and not up to where. When it is me, the session asks `GetReadState`, and never answers with a `MarkRead` of its own.
6. **Unread between two reads of the hub's count** is the hub's number plus one for each message from someone else that arrives on the stream: a guess to draw with, which the hub's next number replaces.
7. **A2A's JSON form may leave out a field at its default** (`closed: false`, an empty `nextPageToken`). The schemas here require every field the contract lists without a `?` (R15 says they are always written), so a hub that omits defaults fails `validate: true`; validation is off unless asked for.

## Not done

- No UI: the conversation list, the chat page and the member profile of plan.md 5a are not in this package.
- No gRPC and no HTTP+JSON binding: JSON-RPC only.
- The form of a time (RFC 3339) is not checked: it is a string here.
- A row of `ListDeliveries` that was taken back carries the time it was first queued, so a trail that missed the stream's word for it stays at what it last heard.
- An artifact update is passed on by the streams and not kept in the store.
- Not published: the package is not in the publish workflow's list.
