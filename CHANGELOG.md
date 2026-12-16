# Changelog

## 0.6.0

Packages: `@distri/core`, `@distri/state`, `@distri/react`, `@distri/react-native` (0.5.0 → 0.6.0). Angular, components and fs are unchanged and not published.

### @distri/core
- Tasks, questions and live updates (#107): `DistriClient.listTaskRows`, `getTaskDetail`, `createTask` / `createTasks`, `cancelTaskById`, `listTaskKinds`, `getTaskCounts`, `listQuestions`, `answerQuestion` and `subscribeEvents` (one live stream: after the server closes it, it resumes from `Last-Event-ID`; after an error it reopens without the cursor, and the hooks refetch to catch up). Types `TaskRow`, `TaskDetail`, `Question`, `TaskFile`, `TaskKind`, `TaskCounts`, `TaskEvent`; states queued, working, needs_input, done, failed, canceled. The client also reads today's `/v1/tasks` rows; its wire mappers are internal and not exported.
- Starting, cancelling and answering are sent once, never retried; file and output links are kept only when http(s) or a same-site path (`safeLink`) (#107).
- `TaskListQuery` filters by `startedBy` ('me' or an id) and `startedOnly`; also exported: `NewTask`, `QuestionAnswer`, `TaskOutput`.
- `getTaskCounts` takes `TaskCountsQuery` (`startedOnly`, `startedBy`), sent as `started_only` / `started_by` to `/v1/runs/counts` (#113).
- A client tool can declare `waits_on_person: 'approval' | 'question'` (e.g. `confirm_plan`); it is sent in `metadata.external_tools[]`, and any other value is dropped so it cannot fail the request (#111). `wrapTools` keeps it.
- `PendingCallKind` gains `'question'`: an exhaustive `switch` on it needs the new case.
- Fix: `completeTool` retries network errors and 5xx for about 31 s (7 attempts, waits of 1, 2, 4, 8, 8 and 8 s), up from about 4.5 s, so an API restart no longer drops an answer. This applies to every server, durable or not: an answer that keeps failing now errors after about 31 s instead of 4.5 s, and the retries are not cut short when the chat unmounts. An error before the request is sent (an expired token with no refresh, an `interceptor` that throws) is thrown as it is and not retried. `completeToolRetry` in the client config sets other values (#112).
- `stream_closed`: a stream the server ended at its idle limit decodes to a `StreamClosedEvent` (in `DistriEvent`), not a terminal event, also when the run is parked (#112).
- Also exported for tasks: the types `TaskRowState`, `QuestionKind`, `TaskChildCounts`, `TaskStartedBy`, `TaskInputSchema`, `TaskInputProperty`, `TaskEventType` and `ToolWaitsOnPerson`, and `TASK_ROW_STATES` and `isTaskRowStateTerminal`.

### @distri/state
- New entry `@distri/state/react` (#108): the task hooks `useTasks`, `useTask`, `useCreateTasks`, `useTaskCounts`, `useTaskKinds`, `useQuestions`, with `TaskApiProvider`, `TaskEventHub`, `useTaskLive` and the mock task server `createMockTaskApi`, with no browser code. A `react/` folder serves resolvers that ignore package exports (Metro before 0.82).
- React is an optional peer: the main entry never imports it.
- The live stream reopens about a second after the server's planned 5-minute close of a quiet stream (one open over 30 s), resuming from `Last-Event-ID`, instead of backing off (#109).
- `useTaskCounts` takes `startedBy` next to `startedOnly`; the mock task server counts by the same rule as its list (#113).
- With no provider, the hooks stay loading instead of throwing (#108). Also exported: `DefaultTaskApiProvider`, `useTaskApi`, `mockTaskRow`.
- Fix: after an answer reaches a durable server with no stream open, the chat follows the task again (`tasks/resubscribe`), so the resumed run shows, also after a thread switch in the same chat. An answer that lands after the chat was cleared, its agent changed or it unmounted follows nothing (#112).
- Fix: on a durable server, an answer whose send failed on the network or a 5xx after every retry is kept (`undelivered` on the tool call), not marked failed. It is sent again on the next reconnect or recover, and on a timer: after 15 s, 30 s, then every 1 to 2 minutes, for about 8 minutes. After that the call shows "Not sent yet" as an error, and the answer still goes on the next reconnect or recover. A 4xx shows the error on the call as before, and a 409 ends it. Kept answers live in memory only: a reload or a thread switch drops them, and the next recover asks the person again (#112).
- Fix: a stream the server closed at its idle limit (`stream_closed`) resubscribes after about a second and does not use up the chat's 3 retries; a pass with new events resets the count. A close that showed nothing new and came within 10 s counts as a retry, so a proxy that closes at once cannot loop; the same holds for a task follow (`TaskStreamingController`), which also reconnects after such a close instead of reporting the task finished. While a run stays parked and nobody answers, the chat keeps following it, so `isStreaming` stays true and `Chat` holds new messages in its queue until the call is answered or the person presses Stop (#112).
- `executeTool` answers every live call it owns but cannot run with a failed result (input that is not valid JSON, a renderer that throws, a tool of an unknown type), instead of leaving it unanswered so a durable run waited forever; the agent gets the parse error and can repair its input. A replayed, settled or manual call is never answered from here (also 0.5.1, #114).

### @distri/react
- Ready-made task parts (#107): `TaskList`, `TaskPage`, `StartSeveral`, `AskCard`, `AgentList` (a named export; the default export of `components/AgentList` is unchanged), `QuestionList`, styled from distri's theme tokens.
- `TaskList` shows started tasks by default, with an 'All activity' toggle (hidden when the host sets `query.startedOnly`). With `showStartedBy` it adds a Mine · All mine segment (Mine: the tasks the caller started; All mine: all of the caller's tasks, including those its end users started) and says who each task is for. Its counts line follows those filters and shows failed tasks. With no host theme, the segments fall back to distri's light colours, and the selected one has a ring (#113). `TaskPage` shows the task's files (signed links, refreshed before they lapse), Cancel and Try again (`useTask(id).cancel()`).
- `DistriProvider` feeds the task hooks; no `TaskApiProvider` is needed. Also exported: `TaskStateMark`, `TASK_STATE_WORDS`, `taskStateWord`, `taskNumber`, `startedByLabel`.
- New theme variables a host can set: `--distri-wait` and `--distri-run`.
- Re-exports the task hooks of `@distri/state/react` by name (#108), with their types: `TaskApi`, `MockTaskApi`, `MockTaskApiOptions`, `TaskLiveMode`, `TaskLiveOptions`, `UseTasksOptions`, `UseTasksResult`, `UseTaskResult`, `UseCreateTasksResult`, `UseTaskCountsResult`, `UseTaskKindsResult`, `UseQuestionsResult`. The parts' types are exported too: each part's `…Props`, `TaskListShow` and `StartLine`.
- Behaviour change: `wrapTools` / `wrapFnToolAsUiTool` now keep a function tool's `is_final` (0.5.0 and 0.5.1 dropped it). A wrapped tool marked `is_final: true` now ends the run after it runs.

### @distri/react-native
- The task hooks and their types, re-exported from `@distri/state/react`; `useDistriNative().client` feeds them with no setup. With `expo/fetch` the live stream works; with React Native's plain fetch the hooks poll every 10 s (#108).
- Fix: `useChat` recovers the thread's pending tool calls on load, as `@distri/react`'s does, and takes `threadKnown` (#112).

## 0.5.1

Packages: `@distri/core`, `@distri/state`, `@distri/react`, `@distri/react-native` (0.5.0 → 0.5.1, in lockstep: they pin each other exactly). A patch from `release/0.5.x` (tag v0.5.0); only `@distri/state` changes.

### @distri/state
- `executeTool` answers every call it cannot run with a failed result. A tool call whose input is not valid JSON (and a renderer that throws, or a tool of an unknown type) used to set the call's status to `error` and post nothing, so the agent waited forever and a durable run stayed on "Waiting for you". The agent now gets the error back and can repair its input.

## 0.5.0

Packages: `@distri/core`, `@distri/state`, `@distri/react`, `@distri/react-native` (0.4.7 → 0.5.0; `@distri/react` skips 0.4.7, it was 0.5.0 already on main). npm has 0.4.6 for core, state and react, and 0.1.0 for react-native.

### @distri/react
- Assistant: scoped, themable embed chat with a slot API, `useTranscript` and one answer per turn (#81, #85).
- Grouped tool calls (`groupToolCalls`), `ToolSteps` slot and the live line (#85).
- `showToolWaitStatus` prop, `clientId` apps name their embed host and origin, a `Chat` with no `threadId` starts its own conversation, composer placeholder and optional context dial.

### @distri/core
- `uuidv4` is exported again as a deprecated alias of `uuid` (0.4.6 exported it; apps import it). Still exported in 0.6.0; it goes in a later release (#98).
- Typed decisions: `DistriClient.decide` and the System One types (#82).
- Namespaced client tool registry and `registerBrowserTools`.
- One `uuid()` helper that works on plain-http origins.
- The encoder routes sub-agent frames by task and reports tool results by call (#84).

### @distri/state
- Reported tools run until their result; sub-agents nest under the call that started them, and one child's error no longer fails the root (#84).

### @distri/react-native
- Chat SDK and sample (#79), `SubTaskCard` nesting under the calling tool (#84).
