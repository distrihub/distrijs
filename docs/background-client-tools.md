# Background client tools

A client tool normally serves only the chat that called it. With `background: true`, it also serves
**background tasks**: a workflow's `client_tool` step, or a task a webhook started. These are runs that
no open chat started. The server parks such a call as a pending call, with a list of who may answer it.
Every open browser of someone on that list that registered the tool sees the call.

```tsx
import { DistriProvider, BackgroundCalls } from '@distri/react';

const tools = [
  {
    name: 'lookup_customer',
    description: 'Customer and orders from the shop admin',
    parameters: { type: 'object', properties: { email: { type: 'string' } } },
    background: true,                       // background tasks may use it
    handler: ({ email }) => shopAdmin.customers.find(email),
  },
  {
    name: 'confirm_refund',
    description: 'Ask a support agent to approve a refund',
    waitsOnPerson: 'approval',              // never runs unattended
    background: true,
    render: ({ input, respond }) => (
      <RefundCard refund={input}
        onApprove={() => respond({ approved: true })}
        onDecline={() => respond({ approved: false })} />
    ),
  },
];

<DistriProvider config={{ baseUrl, accessToken, workspaceId }} tools={tools}>
  <Desk />
  <BackgroundCalls />   {/* the cards waiting on this person */}
</DistriProvider>
```

## What the provider does

- **Lists** `GET /v1/pending-calls?kind=client_tool&tools=<the background tools>` on start, on each
  reconnect of the live stream, and every 60 s as a safety net. It **follows** the `client_tool.waiting`,
  `client_tool.claimed` and `client_tool.closed` events on `GET /v1/events`, on the same stream the task
  hooks use.
- **A look-up** (a tool with no `waitsOnPerson`) is claimed
  (`POST /v1/pending-calls/{id}/claim {instance_id, lease_secs: 120}`) and runs in exactly one tab, the
  first to claim it. While it runs, the claim is renewed every 40 s (`/renew`). The handler's return
  value goes to `POST /v1/pending-calls/{id}/complete {result, instance_id}`; only the claim's holder may
  complete a claimed call. A network error or a 5xx is retried, and a 409 `completed` on the retry is the
  tab's own first try. A handler that throws sends `{success: false, error: BACKGROUND_TOOL_FAILED}`, a
  generic message, never the raw error text (it may name the app's internals). The error itself goes to
  `onError` in this tab.
- **A lost claim** (409 or 404 on a renewal, or another tab's `client_tool.claimed`) stops quietly: the
  handler's `signal` aborts, and its result is never sent. Nothing runs twice.
- **The tab closing** (`pagehide`) gives back every call it holds
  (`POST /v1/pending-calls/{id}/release`, with `keepalive`, best effort), and a claim that lands after
  it runs nothing. Unmounting the provider does the same. Another tab can then claim the call at once,
  without waiting out the 2 minutes. A tab that crashes or sleeps loses its claim when the lease runs
  out, and another tab picks the call up. A page restored from the back-forward cache serves again.
- **A token refresh** (an embed's provisioner, near expiry) keeps the provider serving on the same
  client for the same person: nothing running is aborted, given back or run twice.
- **Signing out or switching person stops it.** On the host's `authReady: false`, a lost token, or a
  different person or workspace (the token's `sub`; a token with no readable subject counts as a new
  person on every change, so its refresh restarts serving), the provider stops serving the previous person:
  running handlers abort and their results are never sent, held calls are given back on sign-out (after
  a switch the client already sends as the next person, so nothing is given back and the leases run out),
  and the cards clear. A new person starts afresh, and `DistriProvider` hands the client the new token first, so
  nothing goes out under the previous person's. With `BackgroundToolsProvider`, pass `ready`, `refreshing` and
  `identity` for the same.
- **Nothing goes out under the next person's credentials.** The host can change the shared client's
  token or workspace before React stops the runner. So before every list, claim, renewal, completion
  try, release and card answer, the runner first waits for the client's token (`ensureAccessToken`: a
  refresh in progress clears it, and that means not known yet, never another person). Then it compares
  that token's identity and the workspace (`backgroundCredentialKey`) with the ones it started with, and
  sends the request with exactly that token as its `Authorization` header, and the checked workspace as
  `X-Workspace-Id`. This covers a card's `/answer` too. The client never replaces a header that is
  already set, also on its 401 retry. The shared live stream is signed in the same way, and it records
  whom it signed in as when the request goes, not when the response comes. If they differ, it sends nothing, not even a
  release (the leases run out instead), and forgets what it held. The `keepalive` sends as the page goes
  use the token the client holds at that moment, checked the same way. During a refresh they send
  nothing. A host with a fixed `Authorization` header and no managed token sends with that header.
- **Who a token names:** its `sub`, plus the end user an embed's token acts for (`end_user_provider` and
  `end_user_external_id`, or `end_user_key`), because an embed token's `sub` is the minter. A switch
  between two end users of one embed is a new person. These are held only as a fingerprint.
- **The live stream follows the person too.** `/v1/events` signs in once, when it opens. The shared
  stream (`taskEventHubFor`, also the task hooks') reopens as the new person when the client's
  credentials change: `DistriProvider` reopens it when it hands the client a new token, and the hub
  itself reopens at the next subscribe or event that finds them changed. An event still arriving on the
  old stream is dropped. The runner also makes no card or claim from an event unless the stream it came
  on signed in as the person and workspace the runner serves (`streamKey`).
- **A token with no readable subject that the client refreshes itself** (host mode, `onTokenRefresh`)
  counts as a new person at each refresh: the runner stops sending, and nothing restarts it because
  `config.accessToken` did not change. Serving then stops until the page reloads or the host passes the
  new token. **Background serving needs tokens with a `sub`** (any JWT the cloud issues has one).
  Otherwise, restart the runner after it halts: remount `BackgroundToolsProvider`, or call `stop()` and
  `start()` on a `BackgroundCallRunner`.
- **A 401 on a checked token** (clock skew, a rotated key): the client refreshes its token, and the
  runner sends the same request once more with the refreshed token, checking whom it names again. If
  the refresh hands back the same token (an embed's cached one), it is not sent again now. A result is
  held and sent later, under the same check, once a new token comes (at most `resendRounds` rounds,
  then given up here, never rerun). A second 401 with a fresh token gives the call up in this tab: a result is not sent, the claim goes back, and another tab
  may run it. A card's answer shows the error, and the person can answer again. If no token comes back
  (the refresh fails), nothing is sent: the result is held and tried again like a server error, at most
  `resendRounds` rounds. Then the call is given up in this tab, never rerun here, and another tab may
  run it once the claim goes back or the lease lapses.
- **The shared stream reopens only when the person changes**, not on a refresh of the same person.
  **Signing out closes it** (the host's `authReady: false`, or the token gone outside an embed's own
  refresh; `TaskEventHub.pause()`), so a mounted task hook hears nothing more of the previous person. It
  opens again at the next sign-in. An app that mounts with no token opens the stream as soon as its first
  token comes, without waiting out the stream's retry.
- **A result the server refuses** (a 4xx other than 404/409, e.g. a result that does not fit) ends the
  call in this tab: it is given back and never run here again. **Server errors** (a 5xx or the network,
  after the retries) keep the claim and the result, and the same result is sent again: 5 rounds, 30 s
  apart (`resendRounds`, `resendEveryMs`). The handler never runs twice in a tab. If the claim's lease
  runs out meanwhile, the tab claims it again as its own and goes on with the same result. If that
  claim fails on the network or a 5xx, the tab keeps the call and its result and claims again on the next
  renewal tick (at most `resendRounds` tries in a row; then the call is given up here, never rerun). Only
  another holder, a close or a 404 lets it go. A tab closing with a result it has (waiting for a resend
  or a re-claim, or on its way now) sends it once more (`keepalive`) before it releases the claim. That
  send is best effort: no token refresh happens as the page goes, and a `keepalive` body is at most
  64 KB. A result that does not go is lost there, and the release that follows lets another tab serve
  the call (which may run the tool again). When
  every round fails, the tab gives the call back, and **another tab may then run it** before its
  deadline.
- **Worst case per call**, when the server keeps failing: 5 rounds × 4 tries = 20 `complete` requests,
  each of which the client may itself retry on a network error (`retryAttempts`, default 3), so up to
  about 80 POSTs. Add a renewal every 40 s and a claim, plus a release when it ends.
- **A 409** is read by its `status` (contract r2), never by `claimed_by`, which end users don't get.
  `status: "claimed"` with `mine: false` (or no `mine`), or a lease body with `until` and no `status`,
  means another tab holds it: this tab drops its result and does not mark the call done, so a later
  list takes it after a release or the lease running out. With `mine: true` it is this tab's own lapsed
  claim: it claims again and keeps the result. Any other `status` (completed, expired, canceled) is
  done.
- **A tool that waits on a person** (`waitsOnPerson: 'approval' | 'question'`, or a call the server marks
  `waits_on_person`) is never claimed or run unattended. It becomes a card on every screen that may
  answer it. The first answer wins. The other cards close and say who answered (`answered_by`).
- **A 404** (an unknown call, or one the caller may not take) or **a 409 `claimed`** (another tab holds it)
  on completion ends the call quietly, like a lost claim. No other route is tried after a refusal.
- **Rate limits (429).** The server counts requests per minute per person (per workspace and user,
  or per end user), never per token, so every tab of one person shares one bucket (100 a minute on
  the free tier). A claim, a renewal, a release and a `complete` that get a 429 are sent again after
  the wait the server asks for: the JSON body's `retry_after` first (a page on another origin cannot
  read `Retry-After`, which distri-cloud's CORS does not expose), then the `Retry-After` header, capped
  at 120 s, plus jitter; a 429 that names no wait backs off like a network error. Network errors and
  5xx back off with jitter too. Each write stops after 5 minutes in all (`leaseRetry`, and
  `completeRetry.totalMs`); then `onError` hears it. A result that still could not go is kept and sent
  again in the rounds above, and when they run out the call is marked `failed` here: it is never
  dropped without a word. A **renewal** never retries past its lease (120 s): its tries stop 2 s before
  the lease ends. The next tick then claims the call again: if no other tab took it meanwhile, this tab
  keeps running it and sends its result; if one did, this tab's run is aborted and its result never
  sent, and that tab serves the call. **So a lapsed lease can mean both tabs ran the tool**: the abort
  comes after whatever the handler already did. The server keeps the result single-writer (only the
  live claim's holder may `complete`, and the first answer wins), so the call gets one result, but a
  handler with side effects should be safe to run twice. Only the request failing on the way is
  retried, never an error before it (a token refresh that failed), and the client adds no retries of
  its own under these. The 60 s list waits out a 429 (and any 429 this client, or another tab of the
  same person and workspace, got) before it lists again, and lists never stack.
- **`DistriClient.dispose()`** closes the client's rate-limit channel to the other tabs. `DistriProvider`
  does not call it (React's StrictMode would close a client still in use); a host that makes its own
  clients calls it when it drops one.

Tools without `background: true` are untouched. They serve their own chat, as before.

## Input may come from outside

A background call's `input` is whatever the workflow put there, and a workflow started by a webhook
fills it from the sender's payload. Treat it as untrusted:

- **Validate it in the handler** (types, lengths, formats) before using it, and refuse anything else.
- **Keep look-ups narrow.** A background tool runs with the signed-in person's own access and no click.
  Make it read one specific thing (one customer by email). Never take a URL, a query or a path to fetch
  from the input.
- **Anything that changes something** (a refund, a message sent) should be `waitsOnPerson: 'approval'`,
  so a person sees the input on a card and presses before it happens.

## Cards

```tsx
const { cards, running, recent, respond, answer, dismiss } = useBackgroundCalls({ taskId });
```

- `cards`: the calls waiting on this person. Each has a `status`: `waiting`, `sending`, `answered`
  (here) or `closed` (elsewhere, expired or canceled, with `answeredBy`).
- `respond(callId, value)` sends `value` as the tool's result, through `POST /v1/pending-calls/{id}/complete`.
  `answer(callId, {text} | {choice} | {approved})` goes through `POST /v1/pending-calls/{id}/answer`.
- `running` lists the look-ups running in this tab now. `recent` lists the last 20 it ran, for a line
  such as "lookup_customer ran here 10:02".

`BackgroundCallCard` is the ready-made card. It draws the tool's own `render` when it has one.
Otherwise it shows Approve / Decline for an approval, or the input's `choices` and a written answer for
a question. `BackgroundCalls` lists every card.

## Turning it off

`<DistriProvider serveBackgroundCalls={false}>` turns serving off for this person, for a "distri
connected" switch. A workspace owner turns a tool off for everyone by not marking it `background: true`.

## Without React

`BackgroundCallRunner` in `@distri/core` does the same: `new BackgroundCallRunner({client, tools,
onChange}).start()`, and `stop()` when done.
