/**
 * Wiring tests against a real Cordis context, a real `llm/stream` waterfall and
 * a real `dsh-llm` runtime with a stub adapter.
 *
 * What these prove, in the order the plugin depends on it:
 *  - the listener is reached by a real dispatch (the `inject` gate and the
 *    `prepend` placement both allow it);
 *  - when a filter fires, the adapter receives the shortened request, every
 *    other listener sees exactly one dispatch, and the loop's original request
 *    is untouched (including a deep-frozen one);
 *  - the guard makes the re-dispatch terminate: one adapter call per request;
 *  - a request with nothing to drop is dispatched as the identical object;
 *  - observeOnly, warnLimit and bad-config validation hold at mount.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import * as plugin from '../lib/index.js'

const SCRIPT = [{ type: 'text-delta', index: 0, text: 'ok' }, { type: 'finish', reason: { kind: 'stop' } }]

class RecordingAdapter extends LlmAdapter {
  seen = []

  async * stream(options) {
    this.seen.push(options)
    yield * SCRIPT
  }
}

async function mount(config = {}) {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  const warnings = []
  ctx.logger.exporter({
    levels: { default: 3 },
    export: (message) => { if (message.type === 'warn') warnings.push(message.args.map(String).join(' ')) },
  })
  const observed = []
  // Registered BEFORE the plugin, so it sits inside our listener's position in
  // the chain (the plugin prepends itself outermost) and observes exactly the
  // request that is finally dispatched.
  ctx.on('llm/stream', (options, next) => {
    observed.push(options)
    return next()
  })
  await ctx.plugin({ name: plugin.name, inject: plugin.inject, apply: plugin.apply, Config: plugin.Config }, config)
  const adapter = new RecordingAdapter()
  ctx.llm.registerAdapter(['probe'], adapter)
  return { ctx, adapter, observed, warnings }
}

const collect = async (stream) => {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
const assistant = (content) => ({ role: 'assistant', content, source: { kind: 'model', provider: 'probe', model: 'm' } })
const thinkingOnly = (text = 'thinking...') => assistant([{ type: 'reasoning', text }])
const reply = (text = 'answer') => assistant([{ type: 'text', text }])
const request = (messages) => ({ provider: 'probe', model: 'm', messages })

test('a thinking-only interrupted assistant message never reaches the adapter', async () => {
  const { ctx, adapter, observed, warnings } = await mount()
  const original = [user('hi'), thinkingOnly(), user('continue')]
  const req = request(original)
  await collect(ctx.llm.stream(req))

  assert.equal(adapter.seen.length, 1, 'exactly one adapter call — the guard terminated the re-dispatch')
  const dispatched = adapter.seen[0]
  assert.equal(dispatched.messages.length, 2, 'the thinking-only message is gone')
  assert.deepEqual(dispatched.messages.map((m) => m.role), ['user', 'user'])
  assert.equal(req.messages.length, 3, 'the request the loop assembled is untouched')
  assert.equal(req.messages[1], original[1], 'and its offending message is still that very object')
  assert.equal(observed.length, 1, 'every other listener sees one dispatch, not two')
  assert.equal(observed[0], dispatched, 'and it is the request actually sent')
  assert.notEqual(dispatched, req, 'the filtered request is a new object')
  assert.equal(warnings.length, 1, 'the filter is reported once')
  assert.match(warnings[0], /thinking-only-assistant-guard: 1 thinking-only assistant message removed/)
})

test('a deep-frozen loop-built request is filtered without mutating it', async () => {
  const { ctx, adapter } = await mount()
  const messages = [user('hi'), thinkingOnly(), reply('done')]
  for (const message of messages) Object.freeze(message.content), Object.freeze(message)
  Object.freeze(messages)
  const req = Object.freeze(request(messages))
  await collect(ctx.llm.stream(req))

  assert.equal(adapter.seen.length, 1)
  assert.equal(adapter.seen[0].messages.length, 2)
  assert.equal(messages.length, 3, 'the frozen original still has all three messages')
  assert.equal(adapter.seen[0].messages[1], messages[2])
})

test('a request with nothing thinking-only is dispatched as the identical object', async () => {
  const { ctx, adapter, warnings } = await mount()
  const req = request([
    user('hi'),
    reply('hello'),
    assistant([
      { type: 'reasoning', text: 'thinking...' },
      { type: 'text', text: 'visible answer' },
    ]),
    assistant([
      { type: 'reasoning', text: 'thinking...' },
      { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{}' },
    ]),
  ])
  await collect(ctx.llm.stream(req))

  assert.equal(adapter.seen[0], req, 'no match, no copy made')
  assert.deepEqual(warnings, [], 'and nothing to report')
})

test('two thinking-only messages in one request are both dropped and counted', async () => {
  const { ctx, adapter, warnings } = await mount()
  await collect(ctx.llm.stream(request([thinkingOnly('one'), user('hi'), thinkingOnly('two'), reply('done')])))

  assert.equal(adapter.seen[0].messages.length, 2)
  assert.match(warnings[0], /2 thinking-only assistant messages removed/)
})

test('observeOnly reports the finding without changing what is sent', async () => {
  const { ctx, adapter, warnings } = await mount({ observeOnly: true })
  const req = request([user('hi'), thinkingOnly(), user('continue')])
  await collect(ctx.llm.stream(req))

  assert.equal(adapter.seen[0], req, 'the request is sent exactly as assembled')
  assert.equal(adapter.seen[0].messages.length, 3)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /observeOnly, request left unchanged/)
})

test('a bounded warnLimit stops the log from growing per request', async () => {
  const { ctx, warnings } = await mount({ warnLimit: 1 })
  for (let round = 0; round < 3; round += 1) {
    await collect(ctx.llm.stream(request([user('hi'), thinkingOnly()])))
  }
  assert.equal(warnings.length, 1)
})

test('warnLimit 0 silences diagnostics while still filtering', async () => {
  const { ctx, adapter, warnings } = await mount({ warnLimit: 0 })
  await collect(ctx.llm.stream(request([user('hi'), thinkingOnly()])))
  assert.equal(adapter.seen[0].messages.length, 1)
  assert.deepEqual(warnings, [])
})

test('a second poisoned request is filtered again on a fresh re-dispatch', async () => {
  const { ctx, adapter } = await mount()
  await collect(ctx.llm.stream(request([user('one'), thinkingOnly('a')])))
  await collect(ctx.llm.stream(request([user('two'), thinkingOnly('b'), reply('x')])))
  assert.equal(adapter.seen.length, 2)
  assert.equal(adapter.seen[0].messages.length, 1)
  assert.equal(adapter.seen[1].messages.length, 2)
})

test('the guard does not modify the offending message object itself', async () => {
  const { ctx } = await mount()
  const poisoned = thinkingOnly()
  await collect(ctx.llm.stream(request([poisoned])))
  assert.equal(poisoned.content.length, 1)
  assert.equal(poisoned.content[0].type, 'reasoning')
})

test('a bad mount config is rejected at load time, naming the key', async () => {
  await assert.rejects(async () => {
    await mount({ nope: true })
  }, /unknown config key "nope"/)
})
