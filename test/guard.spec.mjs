/**
 * Unit tests for the guard decision itself: which message is thinking-only,
 * which one is not, and what a message list looks like afterwards.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Config, describeOutcome, guardMessages, isThinkingOnlyAssistant, resolveConfig } from '../lib/index.js'

const assistant = (content) => ({ role: 'assistant', content })
const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })

test('a reasoning-only assistant message is thinking-only', () => {
  assert.equal(isThinkingOnlyAssistant(assistant([{ type: 'reasoning', text: 'thinking...' }])), true)
})

test('several reasoning blocks still make a thinking-only message', () => {
  assert.equal(isThinkingOnlyAssistant(assistant([
    { type: 'reasoning', text: 'first' },
    { type: 'reasoning', text: 'second' },
  ])), true)
})

test('an empty reasoning block is still thinking-only (zero-length thinking is also rejected)', () => {
  assert.equal(isThinkingOnlyAssistant(assistant([{ type: 'reasoning', text: '' }])), true)
})

test('reasoning plus an empty text block is thinking-only', () => {
  assert.equal(isThinkingOnlyAssistant(assistant([
    { type: 'reasoning', text: 'thinking...' },
    { type: 'text', text: '' },
  ])), true)
})

test('reasoning plus a non-empty text block is a real reply and is kept', () => {
  assert.equal(isThinkingOnlyAssistant(assistant([
    { type: 'reasoning', text: 'thinking...' },
    { type: 'text', text: 'answer' },
  ])), false)
})

test('a tool call keeps the message even when reasoning precedes it', () => {
  assert.equal(isThinkingOnlyAssistant(assistant([
    { type: 'reasoning', text: 'thinking...' },
    { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{}' },
  ])), false)
})

test('a text-only assistant message is not thinking-only', () => {
  assert.equal(isThinkingOnlyAssistant(assistant([{ type: 'text', text: 'answer' }])), false)
})

test('an assistant message with empty content is not this predicate', () => {
  assert.equal(isThinkingOnlyAssistant(assistant([])), false)
})

test('a non-assistant role is never touched', () => {
  assert.equal(isThinkingOnlyAssistant({ role: 'user', content: [{ type: 'reasoning', text: 'x' }] }), false)
  assert.equal(isThinkingOnlyAssistant({ role: 'tool', content: [{ type: 'reasoning', text: 'x' }] }), false)
})

test('an unknown block type is left alone rather than guessed at', () => {
  assert.equal(isThinkingOnlyAssistant(assistant([
    { type: 'reasoning', text: 'thinking...' },
    { type: 'image', attachment: {} },
  ])), false)
})

test('a missing content array is not thinking-only', () => {
  assert.equal(isThinkingOnlyAssistant({ role: 'assistant' }), false)
})

test('guardMessages returns undefined when nothing matches, preserving request identity', () => {
  assert.equal(guardMessages([user('hi'), assistant([{ type: 'text', text: 'hello' }])]), undefined)
})

test('guardMessages drops the offending message and keeps the rest in order', () => {
  const first = user('hi')
  const poisoned = assistant([{ type: 'reasoning', text: 'thinking...' }])
  const next = user('continue')
  const outcome = guardMessages([first, poisoned, next])
  assert.ok(outcome)
  assert.equal(outcome.droppedMessages, 1)
  assert.deepEqual(outcome.messages, [first, next])
  assert.equal(outcome.messages[0], first, 'kept messages are the same objects')
  assert.equal(outcome.messages[1], next)
})

test('guardMessages drops every offending message in one pass', () => {
  const a = assistant([{ type: 'reasoning', text: 'one' }])
  const b = assistant([{ type: 'reasoning', text: 'two' }])
  const kept = user('hi')
  const outcome = guardMessages([a, kept, b])
  assert.ok(outcome)
  assert.equal(outcome.droppedMessages, 2)
  assert.deepEqual(outcome.messages, [kept])
})

test('guardMessages leaves an empty list alone', () => {
  assert.equal(guardMessages([]), undefined)
})

test('resolveConfig fills defaults and keeps supplied values', () => {
  assert.deepEqual(resolveConfig(), { observeOnly: false, warnLimit: 5 })
  assert.deepEqual(resolveConfig({ observeOnly: true, warnLimit: 0 }), { observeOnly: true, warnLimit: 0 })
})

test('describeOutcome names the count with singular and plural', () => {
  assert.match(describeOutcome({ messages: [], droppedMessages: 1 }), /^1 thinking-only assistant message removed/)
  assert.match(describeOutcome({ messages: [], droppedMessages: 2 }), /^2 thinking-only assistant messages removed/)
})

test('the mount config schema accepts an empty config and named settings', () => {
  const schema = Config['~standard']
  assert.deepEqual(schema.validate(undefined), { value: resolveConfig() })
  assert.deepEqual(schema.validate({ observeOnly: true }), { value: { observeOnly: true, warnLimit: 5 } })
})

test('the mount config schema rejects unknown keys and wrong types, naming the key', () => {
  const schema = Config['~standard']
  const unknown = schema.validate({ nope: 1 })
  assert.ok('issues' in unknown)
  assert.match(unknown.issues[0].message, /unknown config key "nope"/)

  const badBool = schema.validate({ observeOnly: 'yes' })
  assert.ok('issues' in badBool)
  assert.match(badBool.issues[0].message, /"observeOnly" must be a boolean/)

  const badLimit = schema.validate({ warnLimit: -1 })
  assert.ok('issues' in badLimit)
  assert.match(badLimit.issues[0].message, /"warnLimit" must be a non-negative integer/)
})
