# distrijs

[![npm](https://img.shields.io/npm/v/@distri/react?label=%40distri%2Freact&color=3b82f6)](https://www.npmjs.com/package/@distri/react)

The client SDKs for [Distri](https://github.com/distrihub/distri): AI Agents that live natively in your product. Put a chat UI in your web or mobile app and let the agent call your app's own functions, in the signed-in user's session.

The agent server, the CLI and the [samples gallery](https://distri.dev/samples/) live in [distrihub/distri](https://github.com/distrihub/distri).

## Packages

| Package | What it is |
|---|---|
| [`@distri/core`](packages/core) | A2A client for Distri agents: streaming, tasks, client-side tools, durable runs |
| [`@distri/state`](packages/state) | Framework-agnostic state for chat, tasks and workflows, used by the React, React Native and Angular packages |
| [`@distri/protocol`](packages/protocol) | The shared conversation protocol: A2A 1.0.1 with people (sender, threads, addressing, delivery, revisions, labels), a JSON-RPC client, resumable streams and state for React and React Native |
| [`@distri/react`](packages/react) | `DistriProvider`, `<Chat>`, `useChat` and the tool hooks for React |
| [`@distri/react-native`](packages/react-native) | Hooks and chat UI for React Native and Expo; `/conversation` draws `@distri/protocol`'s conversations |
| [`@distri/angular`](packages/angular) | Signal-based services and chat components for Angular |
| [`@distri/components`](packages/components) | Tailwind and shadcn primitives the chat UIs are built from |
| [`@distri/fs`](packages/fs) | IndexedDB filesystem tools and workspace components |

See the [0.6.0 upgrade notes](CHANGELOG.md#060) for the new protocol, runtime record handling and changes to client tools. The [conversation sample](samples/conversation) runs locally without a server.

## Use it

```bash
npm i @distri/react @distri/core
```

Three pieces: a token for the signed-in user, the provider, and the chat with your tools.

**1. A token for each signed-in user, minted on your server.** For every user who signs in, your server exchanges its `DISTRI_API_KEY` for a token bound to that one user, and hands only that token to their browser. The key never reaches the page:

```ts
// On your server, for the signed-in user (`user.id` is your own id for them).
const r = await fetch('https://api.distri.dev/v1/token', {
  method: 'POST',
  headers: {
    'x-api-key': process.env.DISTRI_API_KEY!,
    'x-workspace-id': process.env.DISTRI_WORKSPACE_ID!, // required: the workspace the user's token acts in
    'content-type': 'application/json',
  },
  body: JSON.stringify({ identifier_id: user.id }),
});
const { access_token, refresh_token } = await r.json();
```

`identifier_id` makes it an end-user token (`scope=user`): the browser sees that user's threads, tasks and questions, and no one else's. Without it the server mints a workspace-member token for the whole workspace, and every visitor who got it would see, and answer, each other's tasks and questions: never send that one to a browser. An API key is not tied to a workspace, so `x-workspace-id` names the one the token acts in; without it the server answers 400. The token lasts 60 minutes by default; keep `refresh_token` on your server.

On Distri Cloud a public client id (`dpc_…`, from the Integrate page or `distri apply` on a blueprint with `[embed]`) can take the token's place: pass `clientId` instead of `accessToken`, and `DistriProvider` gets the token from the embed host.

**2. The provider and the styles.** When the token expires, the client calls `onTokenRefresh` for a new one: point it at an endpoint of yours that mints again for the signed-in user (or refreshes with the `refresh_token` it kept) and returns the new `access_token`.

```tsx
import { DistriProvider, Chat } from '@distri/react';
import '@distri/react/globals.css';

// Your endpoint runs step 1 again for the signed-in user.
const onTokenRefresh = (): Promise<string | null> =>
  fetch('/api/distri-token').then((r) => (r.ok ? r.json() : null)).then((j) => j?.access_token ?? null);

<DistriProvider config={{ baseUrl: 'https://api.distri.dev/v1', accessToken, workspaceId, authReady: true, onTokenRefresh }}>
  …
</DistriProvider>
```

**3. The chat, and the functions the agent may call in the page.**

```tsx
import type { DistriFnTool } from '@distri/core';

const addToCart: DistriFnTool = {
  name: 'add_to_cart',
  description: 'Add a product to the cart',
  type: 'function',
  parameters: { type: 'object', properties: { sku: { type: 'string' } }, required: ['sku'] },
  handler: async ({ sku }) => {
    await cart.add(sku); // your code, in the user's browser
    return { ok: true, items: cart.count };
  },
};

<Chat agentId="shop_agent" threadId={threadId} externalTools={[addToCart]} />
```

The agent lists `add_to_cart` under `[tools] external` in its markdown file. When it calls the tool, the handler runs in the page and the cart changes the way it does for a click. Without `autoExecute` the user confirms each call, as here; set `autoExecute: true` only on tools that are safe to run without asking. `baseUrl` can be a self-hosted `distri-server` (`http://127.0.0.1:8081/v1`) instead of Distri Cloud. The snippets are fragments: each typechecks against 0.6.0 (`tsc --strict`) once the names it uses but does not define (`user`, `accessToken`, `workspaceId`, `threadId`, `cart`, `navigate`) are declared, with steps 2 and 3 in one file.

A complete app with all three pieces, tested end to end in Chromium: [distri `samples/docs-agent`](https://github.com/distrihub/distri/tree/main/samples/docs-agent) (a React docs portal whose agent searches and opens its pages).

Without a bundler, one script tag loads the hosted embed: `<script src="https://embed.distri.dev/v1/embed.js"></script>`; Distri Cloud's Integrate page prints the full snippet for an agent.

## Tasks and questions

Since 0.6, `@distri/react` also shows an agent's longer work: tasks that run without the chat open, the questions they stop to ask the person, and live counts. Inside `DistriProvider` the hooks need no other setup; the server is Distri Cloud, whose task API they call.

The ready-made parts, styled from distri's theme tokens:

```tsx
import { QuestionList, TaskList, TaskPage } from '@distri/react';

// The open questions across the person's tasks, answered in place, over their tasks.
export const TasksHome = () => (
  <>
    <QuestionList onOpenTask={(taskId) => navigate(`/tasks/${taskId}`)} />
    <TaskList showStartedBy onOpenTask={(task) => navigate(`/tasks/${task.id}`)} />
  </>
);

// One task: its question, files and smaller tasks, Cancel and Try again.
export const TaskScreen = ({ taskId }: { taskId: string }) => (
  <TaskPage taskId={taskId} onBack={() => navigate('/tasks')} />
);
```

Or your own UI on the hooks, which stay live (a stream, or polling when it cannot open):

```tsx
import { AskCard, useTask, useTaskCounts } from '@distri/react';

function WaitingBadge() {
  const { counts, open } = useTaskCounts({ startedBy: 'me' });
  return <span>{counts.needsInput} waiting on you · {open} open</span>;
}

function TaskQuestion({ taskId }: { taskId: string }) {
  const { task, answer } = useTask(taskId);
  if (!task?.question) return null;
  return <AskCard question={task.question} onAnswer={answer} />;
  // or answer it yourself: answer(task.question.callId, { choice: 'Yes' })
}
```

`answer(callId, …)` takes `{ text }`, `{ choice }` or `{ approved, text? }`; the task carries on on the server whether the page stays open or not. Also: `useTasks(query)`, `useQuestions()`, `useCreateTasks()`, `useTaskKinds()`, the `StartSeveral` sheet, and `createMockTaskApi` to build these screens with no server. The same hooks come from `@distri/react-native` and, with no UI, from `@distri/state/react`.

## Use it in React Native

```bash
npm i @distri/react-native @distri/core
```

```tsx
import { useMemo } from 'react';
import { Text } from 'react-native';
import { fetch as expoFetch } from 'expo/fetch';
import { Chat, DistriNativeProvider, useAgent } from '@distri/react-native';

function AgentChat() {
  const { agent, loading, error } = useAgent({ agentIdOrDef: 'support' });
  if (loading) return <Text>Loading…</Text>;
  if (error || !agent) return <Text>{error?.message ?? 'Agent unavailable'}</Text>;
  return <Chat agent={agent} threadId="support-thread" />;
}

export function App({ accessToken }: { accessToken: string }) {
  // Memoized: the provider makes a new client whenever `config` changes.
  const config = useMemo(() => ({ baseUrl: 'https://api.distri.dev/v1', accessToken, fetchImpl: expoFetch }), [accessToken]);
  return (
    <DistriNativeProvider config={config}>
      <AgentChat />
    </DistriNativeProvider>
  );
}
```

Chat streams, so the fetch must return a readable body: Expo apps pass `expo/fetch`. The task hooks (`useTask`, `useQuestions`, `useTaskCounts`…) work here too, fed by the provider; with React Native's plain fetch they poll every 10 s instead of streaming. Tools, theming, images and threads: [`packages/react-native`](packages/react-native).

## Upgrading

`@distri/core`, `@distri/state`, `@distri/react` and `@distri/react-native` move together and pin each other exactly: upgrade every one of them your package.json lists to 0.6.0 in one step, e.g. `npm i @distri/react@0.6.0 @distri/core@0.6.0`, or `npm i @distri/react-native@0.6.0 @distri/core@0.6.0`. If you list `@distri/state` yourself (for `@distri/state/react`), add `@distri/state@0.6.0`, or you end up with two copies of it. The full list is in [CHANGELOG.md](CHANGELOG.md).

### From 0.5 to 0.6

Nothing is renamed or removed; the task API above is new. Check these:

- `PendingCallKind` gains `'question'`, and `DistriEvent` gains `StreamClosedEvent` (`stream_closed`, a stream the server ended at its idle limit; the chat resubscribes by itself). An exhaustive `switch` on either needs the new case.
- `wrapTools` / `wrapFnToolAsUiTool` now keep a function tool's `is_final`, which 0.5 dropped: a wrapped tool marked `is_final: true` now ends the run after it runs.
- `completeTool` retries network errors and 5xx for about 31 s instead of about 4.5 s, so an answer that keeps failing errors later. `completeToolRetry` in the client config sets other values.
- On a durable server, an answer that could not be sent is kept and sent again (`undelivered` on the tool call) instead of failing, and while a run waits on the person `isStreaming` stays true, so `Chat` queues new messages until the call is answered or the person presses Stop.
- `@distri/react-native`: `useChat` recovers the thread's pending tool calls on load, as `@distri/react`'s does.

### From 0.4

Everything in "From 0.5 to 0.6", and:

- 0.5 speaks A2A 1.0: it reads the agent card from `/.well-known/agent-card.json`, so it needs a server that serves it (Distri Cloud, or a `distri-server` built from distri `main` since distri#187, 2026-11-21). 0.4.x clients keep working against those servers: the server still serves the older card on `/.well-known/agent.json` with the fields 0.4.x reads (distri#190, distri-cloud#284).
- `DistriClient.createBrowserSession()` and the `BrowserSession` type are removed (since 0.5, with the server's browser sessions).
- `uuidv4` is deprecated: use `uuid` (the same function, which also works on plain-http origins). 0.6 still exports `uuidv4`; it goes in a later release.
- `@distri/react-native` was 0.1.0 on npm; 0.5 is its chat SDK, on the same version as the other packages.

## Samples

Each runs against a Distri backend; its README says which agent to register.

| Sample | What the agent does |
|---|---|
| [form-filler](samples/form-filler) ([Angular](samples/form-filler-angular)) | Fills a security-incident report from a conversation |
| [data-reconciliation](samples/data-reconciliation) ([Angular](samples/data-reconciliation-angular)) | Matches internal records against a bank statement and flags discrepancies |
| [lesson-planner](samples/lesson-planner) | Reads a scheme of work and generates a lesson |
| [maps-demo](samples/maps-demo) | Drives a Google Map |
| [react-native-chat](samples/react-native-chat) | Expo chat app on `@distri/react-native` |
| [conversation](samples/conversation) | Recorded conversations drawn with `@distri/react-native/conversation`, in a browser |

## Develop

```bash
git clone https://github.com/distrihub/distrijs && cd distrijs
pnpm install
pnpm build          # builds packages/*
```

```
 Tasks:    7 successful, 7 total
Cached:    0 cached, 7 total
  Time:    17.549s
```

Guides: [task streaming](docs/task-streaming.md) (`useTaskStreaming`, `<TaskView>`), [A2A client migration](docs/a2a-client-migration.md). Changes: [CHANGELOG.md](CHANGELOG.md); upgrading: [above](#upgrading).
