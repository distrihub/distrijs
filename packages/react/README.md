# @distri/react

React components and hooks for building chat applications with DistriJS.

## Installation

```bash
npm install @distri/react @distri/core
```

## Basic Usage

```tsx
import React from 'react';
import { DistriProvider, EmbeddableChat, useAgent } from '@distri/react';

function App() {
  const { agent } = useAgent({ agentId: 'assistant' });

  return (
    <DistriProvider config={{ baseUrl: 'http://localhost:8080/v1' }}>
      <EmbeddableChat 
        agent={agent}
        placeholder="Ask me anything..."
      />
    </DistriProvider>
  );
}
```

## Auth Tokens

Your server mints a token for each signed-in user (`POST /v1/token` with its API key, `X-Workspace-Id` and `identifier_id`; see the [root README](../../README.md#use-it-in-react)) and gives the browser only the `access_token`. When it expires, the client calls `onTokenRefresh` (`() => Promise<string | null>`) and uses the token it returns; the refresh token stays on your server.

```tsx
import { Chat, DistriProvider } from '@distri/react';

// Your endpoint mints a new token for the signed-in user (or refreshes with the refresh token it kept).
const onTokenRefresh = (): Promise<string | null> =>
  fetch('/api/distri-token').then((r) => (r.ok ? r.json() : null)).then((j) => j?.access_token ?? null);

export function App({ accessToken }: { accessToken: string }) {
  return (
    <DistriProvider config={{ baseUrl: 'https://api.distri.dev/v1', accessToken, onTokenRefresh }}>
      <Chat agentId="support" />
    </DistriProvider>
  );
}
```

## Using Built-in Tools

DistriJS provides built-in tools that render as React components within chat messages:

```tsx
import React, { useEffect } from 'react';
import { 
  DistriProvider, 
  EmbeddableChat, 
  useAgent,
  createBuiltinTools
} from '@distri/react';

function App() {
  const { agent } = useAgent({ agentId: 'assistant' });

  useEffect(() => {
    if (agent) {
      // Register all built-in tools
      const builtinTools = createBuiltinTools();
      builtinTools.forEach(tool => agent.registerTool(tool));
    }
  }, [agent]);

  return (
    <DistriProvider config={{ baseUrl: 'http://localhost:8080/v1' }}>
      <EmbeddableChat 
        agent={agent}
        placeholder="Ask me anything..."
      />
    </DistriProvider>
  );
}
```

## Available Built-in Tools

### Approval Tool
Shows an interactive approval dialog within the chat:

```tsx
import { createApprovalTool } from '@distri/react';

const approvalTool = createApprovalTool();
agent.registerTool(approvalTool);
```

When called by the agent, it renders an interactive component with "Approve" and "Deny" buttons right in the chat.

### Toast Tool  
Shows toast notifications and displays confirmation in chat:

```tsx
import { createToastTool } from '@distri/react';

const toastTool = createToastTool();
agent.registerTool(toastTool);
```

When called, it shows a toast notification and displays the confirmation in the chat message.

## How Built-in Tools Work

1. **Register the tool** with your agent like any other tool
2. **Agent calls the tool** during conversation
3. **React component renders** in the chat message showing the tool's UI
4. **User interacts** with the component (approve/deny, etc.)
5. **Tool completes** and returns result to the agent
6. **Tool results are automatically sent via streaming** to the agent when all pending tools are complete
7. **Conversation continues** with the agent having all tool results

## Tool Call State Management

The new `useToolCallState` hook provides clean, organized tool call management:

```tsx
import { useToolCallState } from '@distri/react';

const toolState = useToolCallState({
  onAllToolsCompleted: (toolResults) => {
    // Automatically triggered when all tools finish
    console.log('All tools completed:', toolResults);
  }
});

// Easy state management methods
toolState.addToolCall(toolCall);
toolState.setToolCallRunning(toolCallId);
toolState.completeToolCall(toolCallId, result, success);
toolState.setToolCallError(toolCallId, error);

// Query methods
const status = toolState.getToolCallStatus(toolCallId);
const hasPending = toolState.hasPendingToolCalls();
```

### Key Features:
- **Automatic Tool Result Sending**: When all tool calls are completed, results are automatically sent via streaming to the agent
- **Streaming Integration**: Reuses the same streaming logic as regular messages for consistency
- **Clean State Updates**: Friendlier methods like `setToolCallRunning()`, `completeToolCall()` 
- **Centralized State**: All tool call state in one place with `toolCallStates` Map
- **Status Tracking**: Each tool call maintains `pending`, `running`, `completed`, `error`, `user_action_required` states
- **Tool Retriggering**: Tool calls can be retriggered or cancelled through the state management
- **Completion Callbacks**: `onAllToolsCompleted` triggers when no pending tools remain

## Custom Tools

You can create your own tools with custom React components:

```tsx
const customTool = {
  name: 'my_custom_tool',
  description: 'Does something custom',
  parameters: {
    type: 'object',
    properties: {
      input: { type: 'string' }
    }
  },
  handler: async (input: { input: string }) => {
    // Your custom logic here
    return { result: `Processed: ${input.input}` };
  }
};

agent.registerTool(customTool);
```

Then add a custom renderer in `MessageComponents.tsx`:

```tsx
{toolCall.toolCall.tool_name === 'my_custom_tool' && (
  <MyCustomToolComponent
    toolCall={toolCall.toolCall}
    onComplete={(result, success, error) => {
      onCompleteTool?.(toolCall.toolCall.tool_call_id, result, success, error);
    }}
    status={toolCall.status}
  />
)}
```

## Components

- `EmbeddableChat` - Complete chat interface with built-in tool rendering
- `FullChat` - Full-page chat with sidebar
- `AgentSelect` - Dropdown for selecting agents
- `ChatInput` - Message input component

## Hooks

- `useAgent` - Manage a single agent
- `useAgentDefinitions` - List available agents  
- `useChat` - Chat functionality with automatic tool call state management
- `useThreads` - Thread management
- `useTools` - Tool registration and management

## Tasks, questions and live updates

Ready-made parts for tasks an agent runs on the server: start several at once,
follow them live, answer the questions the server asks.

```tsx
import { TaskList, TaskPage, StartSeveral, QuestionList, AgentList } from '@distri/react';

<DistriProvider config={{ baseUrl, accessToken }}>
  <StartSeveral defaultTags={['class:1A']} onStarted={(rows) => …} />
  <QuestionList onOpenTask={open} />
  <TaskList onOpenTask={(t) => open(t.id)} />
  <TaskPage taskId={id} onBack={…} />
</DistriProvider>
```

Hooks under them: `useTasks(query)`, `useTask(id)`, `useCreateTasks()`,
`useTaskCounts()`, `useTaskKinds()`, `useQuestions()` (with
`answer(callId, {text} | {choice} | {approved})`). Lists follow `GET /v1/events`
(one stream per page, fetch-based so the bearer header goes with it) and poll
every 10 s while it is down. The server scopes every list to the person in the
token.

### Threads, pages and retry (Tasks redesign)

These need a server with the Tasks redesign (distri-cloud contract v2). Each
asks for `no_reply` explicitly, so a task that ended with its question
unanswered shows as `no_reply`, and a state word this client does not know
shows as `unknown` (never as working).

```tsx
// The caller's own conversations (Mine), paged by thread.
const { threads, total, hasMore } = useTaskThreads({
  status: 'open',            // or 'ended'; absent: both
  tags: ['class:7b'], kind: 'feedback', agentId: 'tutor',
  search: 'essay',           // titles only
  order: 'activity',         // or 'ended_at'
  limit: 20, offset: 0,
});
// threads[i]: { threadId, title, agentId, tags, updatedAt, endedAt, latest, rollup, question, tasks, endedAs }

// One page of tasks with its total.
const { tasks, total } = useTaskPage({ order: 'ended_at', search, since, until, states: ['failed', 'no_reply'], tags });

// Counts by kind and tags, no_reply on its own.
const { counts } = useTaskCounts({ kind: 'feedback', tags: ['class:7b'], withNoReply: true }); // counts.noReply

// A task's steps and questions (kept after answering), and Try again.
const { task, retry } = useTask(id, { withNoReply: true }); // task.steps, task.questions
await retry(); // POST /v1/tasks/{id}/retry; a double tap sends one request
```

`useRetryTask().retry(taskId)` retries from a list row. Each retry carries a
`clientRef`: sending it again answers with the same new task; a `clientRef` of
another task is a `TaskRetryConflictError` (409), and so is a task with no
start to repeat (a chat's). The `clientRef` is the hook's own: `useTask().retry()`
and a separate `useRetryTask()` retrying the same task send two, so a double
tap across the two can show the second as a 409. `TaskPage` uses
`useTask(id, { withNoReply: true })` and its Try again calls `retry()`.

`useTaskThreads` and `useTaskPage` stay live on `GET /v1/events` (events carry
`thread_id` and the task's state):
- an event of a thread or task on the page, a new task or a new question
  anywhere: refetch within 250 ms (at most 1.5 s in a burst, `maxWaitMs`);
- a change off the page that can bring a row onto it: page 1 (offset 0), a
  state the filter takes (`status: 'ended'` takes an end; `state: 'failed'` a
  failure; `no_reply` takes done and failed, since the event never says
  no_reply), in an order that puts it there (`activity`: any change;
  `ended_at`: an end; `created`: only through a state filter). These refetch
  at most once per 3 s (`slowMs`), so a busy workspace costs one request per
  window;
- any other change off the page (a later page, a state the filter excludes)
  is ignored. A later page catches up on the next poll, reopened stream or
  refetch.

`useTasks` and the bare `useTaskCounts()` / `useTask(id)` read as they did in
0.6.0 (no `no_reply` unless asked); counts now always carry `noReply` (0 unless
asked), which a deep-equal check will see.

Build before the server is there with the in-memory API:

```tsx
const api = createMockTaskApi({ kinds, tasks, ask: { create_lessons: { kind: 'ask_user', question: 'Which game?', choices: ['A', 'B'] } } });
<TaskApiProvider api={api}><TaskList /></TaskApiProvider>
```

The parts read the theme tokens (`--distri-accent`, `--distri-surface`,
`--distri-radius`, …) plus `--distri-wait` (a question, amber) and
`--distri-run` (working, green). Storybook: `Tasks/Ready-made parts`.
