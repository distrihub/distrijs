// Every word the pieces say by themselves, in one place, so an app can say them its own way or in another language. None names a product.

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const defaultWords = {
  reading: 'Reading the conversation…',
  earlier: '↑ earlier ones are read as you scroll up',
  newest: 'The newest ↓',
  behind: 'Some of this may be out of date: it is being read again…',
  typing: (names: readonly string[]) => `${names.join(', ')} ${names.length > 1 ? 'are' : 'is'} typing…`,
  today: 'Today',
  yesterday: 'Yesterday',
  unread: 'New',
  from: (time: string) => `From ${time}`,
  you: 'You',
  someone: 'someone',
  agent: 'its agent',

  // a message
  replyInThread: 'Reply in a thread',
  copyLink: 'Copy link',
  more: 'More',
  moreFor: (name: string) => `More for ${name}`,
  replies: (n: number) => plural(n, 'reply', 'replies'),
  names: (names: readonly string[]) =>
    names.length > 2 ? `${names.slice(0, 2).join(', ')} and ${names.length - 2} more` : names.join(' and '),
  threadOf: (replies: string, names: string) => `${replies} from ${names}: the thread`,
  underEarlier: 'a reply in a thread',
  unsent: 'Your reply was not sent',
  file: 'a file',
  data: 'data',
  deleted: 'Taken back by who wrote it.',
  edited: 'edited',
  answeredBy: (who: string) => `Answered by ${who}`,
  declinedBy: (who: string, why: string) => `Declined${who ? ` by ${who}` : ''}${why ? `: ${why}` : ''}`,
  withdrawn: (who: string) => `Withdrawn${who ? ` by ${who}` : ''}`,
  timedOut: 'Nobody answered it in time.',
  startedWith: 'started it with',

  // how far a message of mine has got
  sending: 'sending…',
  notSent: (why: string) => `✕ not sent${why ? `: ${why}` : ''}`,
  sendAgain: 'Send again',
  accepted: '✓ accepted',
  acceptedAgain: (why: string) => `✓ accepted, waiting to be handed over again${why ? `: ${why}` : ''}`,
  handed: (time: string) => `✓✓ handed over${time ? `, ${time}` : ''}`,
  read: (time: string) => `✓✓ read${time ? `, ${time}` : ''}`,
  rejected: (why: string) => `✕ rejected${why ? `: ${why}` : ''}`,

  // messages handed over together
  message: 'message',
  ask: 'ask',
  answer: 'answer',
  details: 'details ›',
  readTogether: (n: number, places: number, name: string) =>
    `read ${plural(n, 'message')} from ${n === 1 ? name : plural(places, 'place')} in one turn`,
  newMessages: (n: number) => plural(n, 'new message'),
  newFrom: (name: string, place: string) => `from ${name} · ${place}`,
  newFromPlaces: (places: number, askFirst: boolean) =>
    `from ${plural(places, 'place')}, handed over together at this turn${askFirst ? ' · the ask first' : ''}`,

  // what an agent did
  calls: (n: number) => plural(n, 'tool call'),
  running: 'running',
  idle: 'idle',
  runningInBackground: 'running in the background',
  done: 'done',
  failed: 'failed',

  // the bar over the box
  working: 'Working',
  inBackground: 'In the background',
  agentsRunning: (on: number, all: number) => `${on}/${all} agents running`,
  interrupt: 'Interrupt',

  // a question
  approve: 'Approve',
  decline: 'Reject',
  whyNot: 'Why not',
  whyNotHint: 'Why not (it is sent with the no)',
  yourAnswer: 'Your answer',
  send: 'Answer',
  cancel: 'Cancel',
  fill: (n: number) => `Fill ${plural(n, 'field')}`,
  reply: 'Reply',
  putAside: 'Put aside',
  bringBack: 'Bring back',
  expired: 'The time to answer this is over.',
  lost: (why: string) => `It was not put aside, and waits for nobody now${why ? `: ${why}` : ''}`,
  gotIt: 'Got it',
  notAnsweredHere: 'It waits for an answer, which is not given here.',
  askedInThread: 'asked in a thread',
  unplaced: 'It does not say which conversation it is of.',

  // a thread
  thread: 'Thread',
  noReplies: 'No replies yet',
  readingThread: 'Reading the thread…',
  threadGone: 'The message this thread is under is not here any more.',
  threadUnshown: 'It is under something that is not shown here.',
  threadFurther: 'The message this thread is under is further back than what was read.',
  threadFailed: (why: string) => `The message this thread is under could not be read: ${why}`,
  readOn: 'Read on',
  tryAgain: 'Try again',

  back: 'Back',
  close: 'Close',
  closeMenu: 'Close the menu',
  copy: 'copy',
  copied: 'copied',
  picture: 'picture',
};

export type ConversationWords = typeof defaultWords;
