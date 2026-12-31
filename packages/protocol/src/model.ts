/**
 * The names of the shared core, spelt once: as the wire spells them.
 *
 * Every name is camelCase, as A2A's JSON binding, and every word is the
 * extension's (`guest`, `none`, `queued`, `delivered`, `rejected`). There is no
 * second vocabulary: what a screen calls a state (`handed over`) is a function
 * over the wire's word (`deliveryStep`), never another type.
 *
 * `Thread`, `ThreadMember`, `DeliveryUpdate` and `ReadState` are what the
 * extension methods answer. `Member`, `Team`, `Project`, `Participant`,
 * `Delivery` and `Ask` are the hub's rows, which control methods answer and the
 * shared fixtures hold. Nothing of a product is here: a project is a label
 * (`scope`, what a thread's labels name, and a `name`), who is in a team is a
 * paged list and not a field, and there is no session, action, run or release.
 *
 * The types are generated from canopy's schema.
 */
import type { Part, Task } from './a2a';
import { ask as askView, elicitationTask, formOf, outcomeOf } from './extensions';
import { askDataSchema, type Ask, type DeliveryState, type Elicitation, type LabelsData } from './generated/wire';
import { accepts } from './schema';

export {
  askResolutionSchema, askRowSchema, deliverySchema, levelSchema, LEVELS, memberKindSchema, memberSchema, MEMBER_KINDS,
  participantSchema, projectSchema, readStateSchema, teamSchema, threadKindSchema, threadMemberSchema, threadRoleSchema,
  threadSchema, THREAD_KINDS, THREAD_ROLES,
  type Ask, type AskResolution, type Delivery, type Level, type Member, type MemberKind, type Participant, type Project,
  type ReadState, type Team, type Thread, type ThreadKind, type ThreadMember, type ThreadRole,
} from './generated/wire';

/** An opaque scope (a product puts its own id there: a project's, for one) and tags. A label, not an entity. */
export type Labels = LabelsData;

// ── A screen's words, as functions over the wire's ───────────────────────────

/** How far a delivery has got, in the plan's words. `interrupted` is a hand-over too: it went in at once. */
export type DeliveryStep = 'accepted' | 'handed' | 'read' | 'failed';

const STEP_OF_STATE: Record<DeliveryState, DeliveryStep> = {
  queued: 'accepted',
  delivered: 'handed',
  interrupted: 'handed',
  read: 'read',
  rejected: 'failed',
};

/** What a screen calls a delivery state. A word to draw, not a type of the protocol. */
export function deliveryStep(state: DeliveryState): DeliveryStep {
  return STEP_OF_STATE[state];
}

// ── From an elicitation to an ask ────────────────────────────────────────────

/**
 * An elicitation as the hub's `Ask` row. `message` is the message that asked;
 * `parts` are the parts of a message that carries its form, when the
 * elicitation's own `data` does not. `undefined` when the elicitation is not
 * one of ours (no ask/v1 in its metadata, or no prompt).
 */
export function askFromElicitation(
  elicitation: Elicitation,
  where: { task: string; message: string; thread: string; parts?: readonly Part[] },
): Ask | undefined {
  const ours = askView.peek(elicitation);
  const question = elicitation.data;
  if (ours === undefined || !accepts(askDataSchema, question)) return undefined;
  const result: Ask = {
    id: elicitation.elicitationId,
    task: where.task,
    message: where.message,
    thread: where.thread,
    state: elicitation.state,
    prompt: question.prompt,
    mayAnswer: ours.mayAnswer,
    peopleOnly: ours.peopleOnly,
  };
  if (question.choices !== undefined) result.choices = question.choices;
  const form = question.form ?? (where.parts ? formOf(where.parts)?.schema : undefined);
  if (form !== undefined) result.form = form;
  if (ours.expiresAt !== undefined) result.expiresAt = ours.expiresAt;
  const outcome = outcomeOf(elicitation.resolution);
  if (outcome !== undefined) {
    const messageId = elicitation.resolution?.messageId;
    result.resolution = messageId === undefined ? { ...outcome } : { ...outcome, messageId };
  }
  return result;
}

/** The elicitations of a task, from the snapshot in its metadata; none when it carries no elicitation. */
export function elicitationsOfTask(task: Task): Elicitation[] {
  return elicitationTask.peek(task)?.elicitations ?? [];
}
