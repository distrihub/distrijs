// One ordered session feed from distri_types::runtime_adapter.
import { convertA2AStatusUpdateToDistri } from './encoder';
import type { DistriEvent } from './events';

export interface RuntimeSubmission {
  session_id: string;
  generation: string;
  submission_id: string;
}

export interface RuntimeReceipt {
  submission: RuntimeSubmission;
  state: 'queued' | 'accepted' | 'uncertain' | 'rejected';
}

export function confirmsSubmission(receipt: RuntimeReceipt, expected: RuntimeSubmission): boolean {
  const seen = receipt.submission;
  return receipt.state === 'accepted' && seen.session_id === expected.session_id &&
    seen.generation === expected.generation && seen.submission_id === expected.submission_id;
}

export interface RuntimeRecord {
  seq: number;
  task_id: string;
  payload:
    | { kind: 'execution'; data: Record<string, unknown> }
    | { kind: 'receipt'; data: RuntimeReceipt }
    | { kind: 'extension'; data: { uri: string; value: unknown } };
}

export interface RuntimeRecordConsumer {
  event(event: DistriEvent): void;
  receipt?(receipt: RuntimeReceipt, taskId: string): void;
  extension?(uri: string, value: unknown, taskId: string): void;
}

/** Apply a single record from an ordered feed. Persist the returned checkpoint
 * alongside the projection. Replayed records have no effects, and unknown
 * events still advance the cursor. Use one checkpoint per session. */
export function applyRuntimeRecord(after: number, record: RuntimeRecord, consumer: RuntimeRecordConsumer): number {
  if (!Number.isSafeInteger(record.seq) || record.seq < 1) throw new RangeError('Invalid runtime sequence');
  if (record.seq <= after) return after;
  const payload = record.payload;
  switch (payload.kind) {
    case 'execution': {
      const event = convertA2AStatusUpdateToDistri({ taskId: record.task_id, metadata: payload.data });
      if (event) consumer.event(event);
      break;
    }
    case 'receipt':
      consumer.receipt?.(payload.data, record.task_id);
      break;
    case 'extension':
      consumer.extension?.(payload.data.uri, payload.data.value, record.task_id);
      break;
  }
  return record.seq;
}
