import type { TaskKind, TaskRow } from '@distri/core';
import { mockTaskRow } from '../../tasks/mockTaskApi';

export const msTan = { kind: 'end_user' as const, id: 'eu-ms-tan', label: 'Ms Tan' };
export const jun = { kind: 'member' as const, id: 'm-jun', label: 'jun@heyzippy.io' };

/** Demo data for the stories and tests: Zippy's three kinds and a few of Ms Tan's tasks. */

export const demoKinds: TaskKind[] = [
  {
    kind: 'create_lessons',
    title: 'Create lessons',
    description: 'One lesson or a unit; a plan to approve, then each lesson written, checked and saved as a draft.',
    agentId: 'zippy_lessons',
    access: ['teacher'],
    tags: ['class:{{class}}'],
    inputs: {
      type: 'object',
      properties: {
        topic: { type: 'string', title: 'Topic', description: 'What the lesson is about' },
        class: { type: 'string', title: 'Class', enum: ['1A', '1B', '2A'] },
        minutes: { type: 'integer', title: 'Minutes', default: 25 },
      },
      required: ['topic', 'class'],
    },
  },
  {
    kind: 'analyse_class',
    title: 'Analyse my class',
    description: 'A question about results you may see, answered with charts.',
    agentId: 'zippy_class_analyst',
    access: ['teacher'],
    inputs: {
      type: 'object',
      properties: { question: { type: 'string', title: 'Question', format: 'textarea' } },
      required: ['question'],
    },
  },
  {
    kind: 'write_report',
    title: 'Write a report',
    description: 'A report for the school or a note for parents, as a draft.',
    agentId: 'zippy_reporter',
    access: ['teacher'],
  },
];

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

export const demoQuestionTask: TaskRow = mockTaskRow({
  id: 'task-44',
  n: 44,
  title: 'Counter-arguments · Sec 1 English',
  kind: 'create_lessons',
  agentId: 'zippy_lessons',
  tags: ['class:1A', 'subject:english'],
  startedBy: msTan,
  state: 'needs_input',
  needsInput: true,
  createdAt: minutesAgo(36),
  updatedAt: minutesAgo(2),
  question: {
    callId: 'call-44',
    taskId: 'task-44',
    kind: 'ask_user',
    question: 'Which game for page 3?',
    choices: ['Debate ladder', 'Spot the flaw', 'Rebuttal relay'],
    allowText: true,
    askedAt: minutesAgo(2),
  },
  files: [
    { name: 'plan.md', size: 2_140, mime: 'text/markdown', url: 'https://files.example/plan.md' },
    { name: 'pages-1-2.lesson.mdx', size: 48_213, mime: 'text/markdown', url: 'https://files.example/pages-1-2.lesson.mdx' },
  ],
});

export const demoUnitTask: TaskRow = mockTaskRow({
  id: 'task-41',
  n: 41,
  title: 'Narrative writing · a unit of 3',
  kind: 'create_lessons',
  agentId: 'zippy_lessons',
  tags: ['class:1A', 'subject:english'],
  startedBy: msTan,
  state: 'working',
  step: 'Writing lesson 3 of 3',
  createdAt: minutesAgo(50),
  updatedAt: minutesAgo(1),
});

export const demoUnitChildren: TaskRow[] = [
  mockTaskRow({ id: 'task-41-1', n: 47, title: 'Lesson 1 · Openings that hook', kind: 'create_lessons', agentId: 'zippy_lessons', state: 'done', result: 'Saved as a draft.', parentTaskId: 'task-41', outputs: [{ kind: 'lesson', id: 'L-301', title: 'Openings that hook', url: 'https://app.example/lessons/L-301' }] }),
  mockTaskRow({ id: 'task-41-2', n: 48, title: 'Lesson 2 · Show, not tell', kind: 'create_lessons', agentId: 'zippy_lessons', state: 'done', result: 'Saved as a draft.', parentTaskId: 'task-41' }),
  mockTaskRow({ id: 'task-41-3', n: 49, title: 'Lesson 3 · Endings', kind: 'create_lessons', agentId: 'zippy_lessons', state: 'working', step: 'Checking the lesson', parentTaskId: 'task-41' }),
];

export const demoTasks: TaskRow[] = [
  demoQuestionTask,
  demoUnitTask,
  mockTaskRow({
    id: 'task-46', n: 46, title: 'How did 1A do on comprehension this term?', kind: 'analyse_class', agentId: 'zippy_class_analyst',
    tags: ['class:1A'], startedBy: jun, state: 'queued', createdAt: minutesAgo(1), updatedAt: minutesAgo(1),
  }),
  mockTaskRow({
    id: 'task-42', n: 42, title: 'What makes writing persuasive', kind: 'create_lessons', agentId: 'zippy_lessons',
    tags: ['class:1A', 'subject:english'], startedBy: msTan, state: 'done', result: 'Saved “What makes writing persuasive” as a draft.',
    createdAt: minutesAgo(90), updatedAt: minutesAgo(60), endedAt: minutesAgo(60),
    outputs: [{ kind: 'lesson', id: 'L-288', title: 'What makes writing persuasive', url: 'https://app.example/lessons/L-288' }],
  }),
  mockTaskRow({
    id: 'task-43', n: 43, title: 'Note for parents · term 4', kind: 'write_report', agentId: 'zippy_reporter',
    tags: ['class:1A'], startedBy: msTan, state: 'failed', error: 'Zippy said the key has lapsed: open Zippy again.',
    createdAt: minutesAgo(80), updatedAt: minutesAgo(78), endedAt: minutesAgo(78),
  }),
];

/** The question the demo's first new lesson asks. */
export const demoAsk = {
  create_lessons: {
    kind: 'ask_user' as const,
    question: 'Which game for page 3?',
    choices: ['Debate ladder', 'Spot the flaw', 'Rebuttal relay'],
    allowText: true,
  },
};
