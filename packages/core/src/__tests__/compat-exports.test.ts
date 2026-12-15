import { describe, expect, it } from 'vitest';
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
});
