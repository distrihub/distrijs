/**
 * Phase 1 ready-made parts over the in-memory task API (`createMockTaskApi`),
 * no server needed. "A teacher schedules three lessons" is the demo: start
 * three lessons, watch them run, answer the question one of them asks.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/react';
import {
  AgentList,
  AskCard,
  QuestionList,
  StartSeveral,
  TaskApiProvider,
  TaskList,
  TaskPage,
  createMockTaskApi,
  type MockTaskApiOptions,
} from '@distri/react';
import { demoAsk, demoKinds, demoTasks, demoUnitChildren, demoQuestionTask } from './demoData';

function WithMock({ options, children }: { options: MockTaskApiOptions; children: ReactNode }) {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const api = useMemo(() => createMockTaskApi(options), []);
  useEffect(() => () => api.mock.dispose(), [api]);
  return <TaskApiProvider api={api}>{children}</TaskApiProvider>;
}

const seeded: MockTaskApiOptions = {
  tasks: demoTasks,
  children: { 'task-41': demoUnitChildren },
  kinds: demoKinds,
  ask: demoAsk,
};

const meta: Meta = {
  title: 'Tasks/Ready-made parts',
  parameters: { layout: 'padded' },
};
export default meta;
type Story = StoryObj;

/** The demo: a teacher schedules three lessons and answers a question. */
export const TeacherSchedulesThreeLessons: Story = {
  render: () => <TeacherDemo />,
};

function TeacherDemo() {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <WithMock options={{ kinds: demoKinds, ask: demoAsk }}>
      <div className="grid max-w-6xl grid-cols-1 gap-6 lg:grid-cols-2">
        <section>
          <h3 className="mb-2 text-sm font-semibold">Start several</h3>
          <StartSeveral
            forLabel="Ms Tan · teacher"
            defaultTags={['subject:english']}
            initialLines={[
              { kind: 'create_lessons', inputs: { topic: 'What makes writing persuasive', class: '1A', minutes: 25 }, tags: ['class:1A', 'subject:english'] },
              { kind: 'create_lessons', inputs: { topic: 'Claims and reasons', class: '1A', minutes: 25 }, tags: ['class:1A', 'subject:english'] },
              { kind: 'create_lessons', inputs: { topic: 'Counter-arguments', class: '1A', minutes: 25 }, tags: ['class:1A', 'subject:english'] },
            ]}
          />
          <h3 className="mb-2 mt-6 text-sm font-semibold">Waiting on you</h3>
          <QuestionList onOpenTask={setOpen} />
        </section>
        <section>
          {open ? (
            <TaskPage taskId={open} onBack={() => setOpen(null)} onOpenTask={(t) => setOpen(t.id)} />
          ) : (
            <>
              <h3 className="mb-2 text-sm font-semibold">Tasks</h3>
              <TaskList onOpenTask={(t) => setOpen(t.id)} emptyText="Start a lesson on the left." />
            </>
          )}
        </section>
      </div>
    </WithMock>
  );
}

export const List: Story = {
  render: () => (
    <WithMock options={{ ...seeded, simulate: false }}>
      <div className="max-w-3xl">
        <TaskList initialShow="all" showStartedBy onOpenTask={() => undefined} onStart={() => undefined} />
      </div>
    </WithMock>
  ),
};

export const PageWithAQuestion: Story = {
  render: () => (
    <WithMock options={{ ...seeded, simulate: false }}>
      <div className="max-w-5xl">
        <TaskPage taskId={demoQuestionTask.id} onBack={() => undefined} />
      </div>
    </WithMock>
  ),
};

export const PageOfAUnit: Story = {
  render: () => (
    <WithMock options={{ ...seeded, simulate: false }}>
      <div className="max-w-5xl">
        <TaskPage taskId="task-41" />
      </div>
    </WithMock>
  ),
};

export const Start: Story = {
  render: () => (
    <WithMock options={{ kinds: demoKinds }}>
      <div className="max-w-4xl">
        <StartSeveral forLabel="Ms Tan · teacher" defaultTags={['class:1A']} />
      </div>
    </WithMock>
  ),
};

export const AskCardQuestion: Story = {
  render: () => (
    <WithMock options={seeded}>
      <div className="max-w-md">
        <AskCard question={demoQuestionTask.question!} recommended="Debate ladder" onAnswer={async () => undefined} />
      </div>
    </WithMock>
  ),
};

export const AskCardApproval: Story = {
  render: () => (
    <WithMock options={seeded}>
      <div className="max-w-md">
        <AskCard
          taskTitle="Narrative writing · a unit of 3"
          question={{ callId: 'c-appr', taskId: 'task-41', kind: 'approval', summary: 'Save 3 lessons as drafts in Zippy?', details: 'Openings that hook\nShow, not tell\nEndings', askedAt: new Date().toISOString() }}
          onAnswer={async () => undefined}
        />
      </div>
    </WithMock>
  ),
};

export const Questions: Story = {
  render: () => (
    <WithMock options={{ ...seeded, simulate: false }}>
      <div className="max-w-md">
        <QuestionList />
      </div>
    </WithMock>
  ),
};

export const Agents: Story = {
  render: () => (
    <WithMock options={seeded}>
      <div className="max-w-3xl">
        <AgentList onStartKind={() => undefined} />
      </div>
    </WithMock>
  ),
};

/** A host's colours: the parts read --distri-* tokens. */
export const Themed: Story = {
  render: () => (
    <WithMock options={{ ...seeded, simulate: false }}>
      <div
        className="max-w-3xl rounded-lg p-4"
        style={{
          ['--distri-accent' as string]: '#7c3aed',
          ['--distri-wait' as string]: '#db2777',
          ['--distri-run' as string]: '#0891b2',
          ['--distri-surface' as string]: '#f5f3ff',
          ['--distri-radius' as string]: '12px',
        }}
      >
        <TaskList initialShow="all" />
      </div>
    </WithMock>
  ),
};

export const ServerDown: Story = {
  render: () => (
    <WithMock options={{ failWith: new Error('Failed to list tasks: 502') }}>
      <div className="max-w-3xl">
        <TaskList />
      </div>
    </WithMock>
  ),
};
