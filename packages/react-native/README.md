# @distri/react-native

React Native bindings for Distri. This package shares agent and chat behavior with `@distri/react` through `@distri/core` and `@distri/state`, but does not import browser UI, DOM APIs, Tailwind, or React DOM.

```tsx
import { fetch as expoFetch } from 'expo/fetch';
import { Chat, DistriNativeProvider, useAgent } from '@distri/react-native';

function AgentChat() {
  const { agent, loading, error } = useAgent({ agentIdOrDef: 'support' });
  if (loading) return <Text>Loading…</Text>;
  if (error || !agent) return <Text>{error?.message ?? 'Agent unavailable'}</Text>;
  return <Chat agent={agent} threadId="support-thread" />;
}

export function App() {
  return (
    <DistriNativeProvider config={{
      baseUrl: 'https://api.distri.dev/v1',
      accessToken: 'short-lived-user-token',
      fetchImpl: expoFetch,
    }}>
      <AgentChat />
    </DistriNativeProvider>
  );
}
```

The app owns authentication and secure persistence. Keep API keys and refresh tokens in a trusted server or platform secure storage, never in the JavaScript bundle or AsyncStorage. `accessToken` is held in the `DistriClient` instance; use `onTokenRefresh` for refresh coordination.

Streaming responses are required for agent chat. Inject a Fetch implementation that returns a readable response body (`body.getReader()`) and provides `TextDecoder`; Expo apps should use `expo/fetch`. Bare React Native apps should confirm their networking implementation supports streamed POST responses before enabling chat.

## Conversations between people and agents

`@distri/react-native/conversation` draws a conversation, a thread and an agent's own transcript as plain components, on a phone and through react-native-web. It is an entry of its own: it takes [`@distri/protocol`](../protocol)'s types and callbacks, and loads no chat store, client or network. It needs two optional peers: `@distri/protocol` and `react-native-svg`.

```tsx
import { useMessages, useOpenAsks, useProtocolState, useStreamState, useThread } from '@distri/protocol/react';
import { Conversation, ConversationProvider, ConversationScroll, conversationRows } from '@distri/react-native/conversation';

function Channel({ id, me }) {
  const messages = useMessages(id), thread = useThread(id), stream = useStreamState();
  const asks = useProtocolState((s) => s.asks), trails = useProtocolState((s) => s.deliveries), open = useOpenAsks();
  // `open` is there so that the rows are made again when an ask's time ends.
  const rows = useMemo(() => conversationRows(messages, { asks: Object.values(asks), trails, thread: id }), [messages, asks, trails, id, open]);
  return (
    <ConversationProvider me={me}>
      <ConversationScroll onEarlier={readOlder}>
        <Conversation rows={rows} behind={stream.lagged || stream.stale} unreadAfter={thread?.lastReadSeq} days onAnswer={answer} onOpenThread={openThread} />
      </ConversationScroll>
    </ConversationProvider>
  );
}
```

- **Rows.** `conversationRows` makes them from the store; an app may put its own between them: an agent's tool calls (`calls`, from `describeCall`), an agent it started (`agent`), a line of what it did (`activity`), a `note`, or anything it draws itself (`own`). `look="transcript"` draws the same rows as an agent's transcript.
- **Asks.** An ask stands at the message that asked. The store cannot always tell which one did; such an ask is a card after the last message, never left out. One past its time, or whose message was deleted, takes no answer. `onAnswer` gets what was pressed or typed; a form's `content` has the values as its JSON Schema has them.
- **`behind`** says that what is shown may be out of date while the session reads it again. Pass it: the store keeps `lagged` or `stale` until every read went well.
- **What is half written stays.** A question's answer being typed is kept by the ask's key in `ConversationProvider`, above the rows: it outlives the rows moving around it, the question moving to its message, and the conversation being left and opened again. Rows are drawn one by one with their own keys, and each is drawn again only when what it shows changes (rows are compared by value, callbacks may be new each time).
- **Nothing is left out without a word.** A message of files alone shows its files; a question in a thread is a card that leads there; one of no known conversation, declined, withdrawn or left too long says so; one with no `onAnswer` says it is answered elsewhere; `unsent` marks where a reply of the user's was not sent.
- **The scroll.** `ConversationScroll` keeps the row one reads in place while older ones load, opens at `mark` a little below the top, and calls `onNewest` once the newest is in sight (not on the way to a marked row): mark the conversation read there.
- **Threads.** `ThreadPane` always draws the replies. Its root may be a message, a row the app draws (`own`, a run's update), or none while `found` says it is looked for, further back (with "Read on") or failed (with "Try again"); `canWrite` says whether one can write. On Android it takes Back while `inFront`.
- **On a phone.** Words one may want to copy are selectable, except words kept to some lines on Android, where a selectable text draws no "…". Rows keep their heights; a press reaches 40 high through its `hitSlop` (`slop`, `TOUCH`), and where presses stand one on another it reaches to the middle of the room between them, so that a touch never falls to two.
- **Theme.** The one theme of this package: `theme.conversation` takes a wider palette (CSS variables work on the web), `theme.fonts.weight` a font per weight. What is left out is worked out from `theme.colors`.
- **What the app around it gives**, all optional, is in `ConversationProvider`: names and faces, where a link goes, the clipboard, hover hints, every word (`words`), and the test ids.
- **Links and pictures.** The conversation accepts HTTP(S), mail, anchors and relative links. Attachments with unsupported addresses keep their names. Supply `onLink` to handle presses in your app. Markdown and attachment images appear as links by default, so reading a message makes no image request. To show pictures inline, give `ConversationProvider` an `allowImage` function that returns `true` only for trusted HTTP(S) URLs, for example `allowImage={href => trustedImageUrls.has(href)}`. The policy sees the resolved address, including the document base when set. Only allow hosts that also control their redirects.

`samples/conversation` shows all of it with recorded conversations. Its `screens` script checks the pieces against reference pictures of every screen (`screens/*.png`), at a desk's width and a phone's: a change to how anything is drawn fails it until the pictures are taken again with `--update`. Five of them are drawn as on a phone (`touch`). It runs by hand, on Linux with Playwright's Chromium (the pictures are of its fonts and drawing); no CI runs it.

## Theming

Every renderer reads tokens from `DistriNativeProvider`'s `theme` prop. Pass only what differs; the rest keeps the defaults. `styles` overrides individual slots after the tokens are applied.

```tsx
<DistriNativeProvider
  config={config}
  theme={{
    colors: { primary: '#6a3ad5', userBubble: '#f1ebff', userText: '#39266c', assistantBubble: '#fffdf9' },
    fonts: { body: 'Quicksand', heading: 'Outfit' },
    radii: { bubble: 14, input: 15 },
    styles: { sendButton: { width: 44 } },
  }}
>
```

Slots: `list`, `userBubble`, `assistantBubble`, `userText`, `assistantText`, `composer`, `input`, `sendButton`, `sendButtonText`, `toolCard`, `loadingStrip`. `useDistriTheme()` gives custom components the same tokens.

## Markdown, images, threads

- Assistant text renders through `Markdown` (headings, lists, quotes, fenced code, rules, bold, italic, inline code, links). It is exported for app screens too.
- `onPickImage` on `Chat`/`ChatInput` adds an attach button. Return `{ uri, base64, mimeType, name }` from your picker (e.g. expo-image-picker with `base64: true`); images are sent as `image` parts in the same shape `@distri/react` sends.
- `ThreadPicker` lists the user's threads (`useThreads`) with a "New conversation" entry; the app chooses the new thread id. `useThreadHistory(threadId)` loads a stored thread the way `@distri/react` does; pass its `messages` as `initialMessages`.
- Inside a bottom sheet, pass the sheet's list and input as `ListComponent` / `InputComponent` (e.g. `BottomSheetFlatList`, `BottomSheetTextInput`). `renderHeader({ sendMessage, isEmpty })` renders a welcome or suggestion chips above the transcript.

As on the web, the transcript leaves out the `final` tool call, tool results and run bookkeeping events, and shows `LoadingStrip` until the first visible reply arrives.

## Native parity surface

`Chat` uses a native `FlatList` (or the list you pass), a multiline composer, a stop control, optimistic user messages, and incremental assistant text. Its default message renderer supports text, images (URL and base64), files, artifacts, data/resource parts, tool calls/results, handovers, errors, todo updates, context-budget/compaction events, and live-view links. Unsupported parts render a safe readable fallback. `rendering="rich"` adds tool input/result detail and action controls; the default `minimal` mode keeps tool summaries compact.

Client functions and native custom renderers use the same shared chat controller as `@distri/react`:

```tsx
const tools = [{
  name: 'update_profile',
  type: 'function' as const,
  autoExecute: true,
  description: 'Update a profile field',
  parameters: { type: 'object', properties: { field: { type: 'string' }, value: { type: 'string' } } },
  handler: async ({ field, value }: { field: string; value: string }) => {
    await saveProfileField(field, value);
    return { saved: true };
  },
}];

<Chat
  agent={agent}
  threadId={threadId}
  externalTools={tools}
  beforeSendMessage={async message => ({
    ...message,
    parts: [...message.parts, {
      part_type: 'text',
      data: `Current profile: ${JSON.stringify(profile)}`,
    }],
    metadata: {
      ...message.metadata,
      parts: { ...message.metadata?.parts, [message.parts.length]: { developer: true } },
    },
  })}
  toolRenderers={{
    update_profile: ({ toolCall, completeTool }) => (
      <ProfileUpdateCard call={toolCall} onComplete={completeTool} />
    ),
  }}
  rendering="rich"
/>
```

`beforeSendMessage` is useful for attaching current form/app context without showing it as user-authored text. A custom `toolRenderers` entry replaces only that tool's presentation; registered `externalTools` still execute through the shared store/controller. Non-auto tools show native approve/decline actions. Tools with `type: 'ui'` may provide a React Native component and receive `completeTool` for interactive completion.

Use `useChat` when you want controller/state access without the built-in layout, and `ChatMessageList` to reuse the standard renderer in a custom screen. `useTaskStreaming({ agent, taskId })` follows an existing task read-only; `TaskView` adds task messages, nested subtask transcripts, todo progress and context usage. `createChatStore` lets screens share a store explicitly. These are native adapters around `@distri/state`, not a second implementation of stream or tool-execution logic.

The package intentionally does not include browser-only iframe embedding for `live_view`, hover interactions, DOM-based form scraping, Tailwind styles, the web cassette/replay scrubber, or web feedback/read-tracking widgets. On native, live views open through `Linking`, app context is supplied explicitly with `beforeSendMessage`, and recorded UI mutations should be adapted to real native state/tools rather than replayed through the browser bridge. Apps may provide these product-specific experiences with `renderMessage`, `toolRenderers`, and native components.

See [`samples/react-native-chat`](../../samples/react-native-chat) for the runnable Expo and on-device Storybook catalogs, including client tools, approval, custom renderers, rich content, and nested task streams.

See [`samples/react-native-chat`](../../samples/react-native-chat) for a runnable Expo example targeting the local server.

## Tasks, questions and live updates

The task hooks of `@distri/react`, with no DOM: `useTasks`, `useTask` (with
`cancel()`), `useCreateTasks`, `useTaskCounts`, `useTaskKinds`, `useQuestions`
(with `answer(callId, {text} | {choice} | {approved})`). `DistriNativeProvider`
feeds them its client, so no other provider is needed. With a server that has the Tasks
redesign: `useTaskThreads` (the caller's conversations, paged by thread),
`useTaskPage` (a page with its total), `useRetryTask`, `useTask(id).retry()`,
and `withNoReply` on `useTask` and `useTaskCounts`; `@distri/react`'s README
shows them.

```tsx
import { fetch } from 'expo/fetch';
import { DistriNativeProvider, useTasks, useQuestions } from '@distri/react-native';

<DistriNativeProvider config={{ baseUrl, accessToken, fetchImpl: fetch }}>
  <Actions />
</DistriNativeProvider>

function Actions() {
  const { tasks, live } = useTasks({ startedOnly: true });
  const { questions, answer } = useQuestions();
  …
}
```

The lists follow `GET /v1/events` when `fetchImpl` can stream a response body
(`expo/fetch` can); with React Native's default `fetch` they poll every 10 s.
To build before the server is there: `createMockTaskApi({ kinds, tasks })` inside
`<TaskApiProvider api={…}>`. The same hooks are in `@distri/state/react` for any
other React renderer.
