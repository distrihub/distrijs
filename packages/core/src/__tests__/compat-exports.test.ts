import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as core from '../index';

// Names @distri/core 0.4.6 exported that apps still import. Removing one
// breaks their build on upgrade; deprecate first, remove in a minor with a note.
describe('0.4.x export compatibility', () => {
  it('still exports uuidv4 as an alias of uuid', () => {
    expect(typeof core.uuidv4).toBe('function');
    expect(core.uuidv4()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

// 0.6.0's public task surface: the helpers it names, not the wire mappers,
// which are the client's internals (the rc.2 release review, finding 2).
describe('0.6.0 task exports', () => {
  it('exports the named task helpers', () => {
    for (const name of ['DURABLE_RUNS_EXTENSION_URI', 'ToolCallClosedError', 'cardHasDurableRuns', 'TASK_ROW_STATES', 'isTaskRowStateTerminal', 'safeLink']) {
      expect(core, name).toHaveProperty(name);
    }
  });

  it('does not export the wire mappers', () => {
    for (const name of [
      'taskRowFromWire', 'taskRowStateFromWire', 'taskRowStateToWire', 'questionFromWire', 'startedByFromWire',
      'childTasksFromRun', 'taskKindFromWire', 'taskCountsFromWire', 'taskEventFromWire', 'newTaskToWire',
      'questionAnswerToWire', 'wireTimeToIso', 'isQuestionCall', 'isToolWaitsOnPerson',
    ]) {
      expect(core, name).not.toHaveProperty(name);
    }
  });

  it('names every type durable-runs.ts exports', () => {
    // Types vanish at runtime, so this reads the sources: a type added to
    // durable-runs.ts but left out of index.ts is missing from the package.
    const src = readFileSync(join(__dirname, '..', 'durable-runs.ts'), 'utf8');
    const index = readFileSync(join(__dirname, '..', 'index.ts'), 'utf8');
    const types = [...src.matchAll(/^export (?:interface|type) ([A-Za-z0-9_]+)/gm)].map((m) => m[1]);
    expect(types).toContain('StreamClosedEvent');
    expect(types).toContain('TaskCountsQuery');
    const missing = types.filter((t) => !new RegExp(`^\\s+${t},$`, 'm').test(index));
    expect(missing).toEqual([]);
  });
});
