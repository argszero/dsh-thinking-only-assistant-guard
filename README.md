# @argszero/dsh-thinking-only-assistant-guard

Keep a session usable after a turn is interrupted while the model is still thinking.

Answers [discussion #15613](https://github.com/deepseek-ai/deepseek-harness/discussions/15613).

## The problem this removes

When a turn is aborted before the model emitted any text or tool call, the agent
loop settles the interruption by persisting the blocks that
`BlockAssembler.interruptedBlocks()` returned as an `assistant/message` with
`interrupted: true`. That method keeps `text` and `reasoning` blocks with
non-whitespace text — and a stream interrupted during thinking has one
`reasoning` block and nothing else.

Every later request rebuilds history from the session. The DeepSeek Messages
serializer maps that `reasoning` block to a `thinking` block, skips only empty
`text` blocks, and drops a message only when its converted content is empty —
one thinking block is not empty. The provider therefore answers HTTP 400
`INVALID_REQUEST: The content field is a required field.` on every request,
including every automatic retry, because the poison is in the durable history:

```
user:      "do the task"
assistant: [ thinking: "..." ]      <- persisted interrupted message, no text, no tool_use
user:      "try again"              -> 400
```

Interrupting after visible text or a tool call began does **not** trigger it, and
only editing or rolling back the turn recovered the session.

## What the plugin does

It filters the request on the public `llm/stream` waterfall, between the loop that
assembled it and the adapter that serializes it:

- an assistant message with at least one `reasoning` block and no non-empty
  `text` block and no `tool-call` block would serialize to thinking blocks only
  — it is removed from the request;
- a genuine reply (any non-empty text), a tool call, an empty message, or a
  message carrying a block type the predicate does not know is left exactly as
  assembled;
- a request with nothing to drop takes the identity path: the same object is
  dispatched, with no copy, no re-dispatch and no diagnostic;
- consecutive user turns created by the removal are valid for the Messages
  serializer, which already merges adjacent same-role wire turns.

Because the filter runs on every request rather than only on the interrupted
one, it **repairs already-poisoned sessions** as well as preventing new ones: no
rollback is needed to continue a session that hit the 400.

## What it does not do

- It does not modify the session log. The durable history keeps the interrupted
  message, so the filter runs again on each request — the repair is what the
  provider receives, not what the disk holds.
- It does not change `interruptedBlocks()` or the serializer (core fixes); the
  plugin lives entirely on the supported `llm/stream` extension surface.
- It does not touch non-assistant messages or anything outside this predicate.

## Install

```sh
dsh plugin --profile <profile> add github:argszero/dsh-thinking-only-assistant-guard#v0.1.0
```

No configuration is required. To tune it, add a profile layer:

```yaml
- set:
    - id: thinking-only-assistant-guard
      config:
        observeOnly: false   # true = report what would be dropped, send unchanged
        warnLimit: 5         # bounded diagnostics; 0 silences them
```

`warnLimit` caps the warnings over the life of the mount so a long session with a
poisoned turn reports it a bounded number of times.

## How it is built

- Entry: `lib/index.js`, built by `tsc` from `src/index.ts`; named exports only
  (`name`, `inject`, `Config`, `apply`, `isThinkingOnlyAssistant`, `guardMessages`).
- No runtime dependencies: both imports are type-only and erased by `tsc`.
- Filtered requests are re-dispatched through `ctx.llm.stream()` under a
  `WeakSet` guard, because `llm/stream`'s `next()` takes no arguments and a
  loop-built request is deep-frozen. The listener registers with `prepend: true`
  so other listeners see exactly one dispatch per request.
- `engines.dsh` covers the three reported lines: `0.2.2-rc.x`, `0.2.3-alpha.x`
  and `0.3.0-rc.x`.

## Tests

```sh
npm test
```

Runs unit tests for the predicate and filter, mount tests against a real Cordis
context, a real `llm/stream` waterfall and a real `dsh-llm` runtime with a stub
adapter (including a deep-frozen loop-built request), and packaging receipts for
the published artifact.
