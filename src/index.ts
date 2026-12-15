/**
 * Thinking-only assistant guard — keep a session usable after a turn is
 * interrupted while the model is still thinking.
 *
 * ## The gap this closes (dsh discussion #15613)
 *
 * When the abort branch of the agent loop settles an interrupted turn
 * (`packages/core/agent-loop/src/agent.ts:485-501`), it persists the blocks
 * `BlockAssembler.interruptedBlocks()` returned and appends them as an
 * `assistant/message` with `interrupted: true`. That method keeps every block
 * of type `text` or `reasoning` whose text is not whitespace, and drops tool
 * calls. A stream interrupted before any text or tool call therefore leaves a
 * message whose single content block is `reasoning`.
 *
 * Every later request rebuilds its history from the session. The DeepSeek
 * Messages serializer (`packages/llm/llm-deepseek/src/serialize.ts`) turns a
 * `reasoning` block into `{ type: 'thinking', thinking, signature? }` and only
 * skips empty `text` blocks; nothing skips a wire message whose content would
 * be thinking blocks alone. The turn mapping in the same file drops only a
 * message whose converted content is empty (`:123`), and one thinking block is
 * not empty. The provider answers HTTP 400 `INVALID_REQUEST: The content field
 * is a required field.` — on every retry too, because the poison is in the
 * durable history, not in the response. Only editing or rolling back the turn
 * recovered it.
 *
 * ## What this plugin does
 *
 * It sits on the public `llm/stream` waterfall and removes from the request
 * any assistant message that would serialize to thinking blocks only — an
 * assistant message with at least one `reasoning` block and no non-empty
 * `text` block and no `tool-call` block. Everything else is left byte-for-byte
 * as the loop assembled it:
 *
 * - a genuine reply (text) or tool call keeps the message;
 * - an assistant message with no content at all, or with unknown block types,
 *   is not this plugin's predicate and is passed through;
 * - consecutive user turns created by the removal are fine: the serializer
 *   already merges adjacent same-role wire turns (`serialize.ts:127`).
 *
 * This repairs sessions that are already poisoned as well as preventing new
 * ones: the durable log is never modified, the request the model sees is.
 *
 * ## Why a re-dispatch, not an in-place edit
 *
 * `llm/stream`'s last argument is the innermost `next`, and cordis closes over
 * the listener's argument list, so a listener cannot substitute the options
 * object for the rest of the chain. A loop-built request is also deep-frozen
 * (`packages/core/agent-loop/src/agent.ts:710-724`). The filtered request is
 * therefore dispatched as a **new** object through `ctx.llm.stream()`, and
 * registered in a `WeakSet` before it is sent so the listener recognises its
 * own re-dispatch on the way back through the waterfall and terminates. The
 * listener registers with `prepend: true` so every other `llm/stream`
 * listener sees exactly one dispatch per request — the one actually sent.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'

/** Plugin settings supplied by the mount row. */
export interface Config {
  /** Report what would be dropped and send the request unchanged. */
  observeOnly?: boolean
  /** Upper bound on emitted diagnostics; 0 silences them. */
  warnLimit?: number
}

/** Settings after defaults are filled. */
export interface ResolvedConfig {
  readonly observeOnly: boolean
  readonly warnLimit: number
}

/** The minimal block shape the predicate reads. */
export interface FilterableBlock {
  readonly type?: string
  readonly text?: string
}

/** The minimal message shape the predicate reads. */
export interface FilterableMessage {
  readonly role?: string
  readonly content?: readonly FilterableBlock[]
}

/** One filter pass's account of what it removed. */
export interface GuardOutcome<T extends FilterableMessage = FilterableMessage> {
  /** Messages kept after the drop. */
  readonly messages: T[]
  /** How many thinking-only assistant messages were removed. */
  readonly droppedMessages: number
}

/** The plugin name used by the mount patch. */
export const name = 'thinking-only-assistant-guard'

/** This plugin dispatches through `ctx.llm.stream()` and injects its service. */
export const inject = ['llm']

/** Fill every default so the filter can be driven without Cordis. */
export function resolveConfig(config: Config = {}): ResolvedConfig {
  return {
    observeOnly: config.observeOnly ?? false,
    warnLimit: config.warnLimit ?? 5,
  }
}

/**
 * Validate a mount row.
 *
 * A hand-written Standard Schema value rather than a schema library: the shipped
 * entry then has no runtime dependency at all. An unknown key or a wrong type
 * is a load-time failure with the offending key named, never a silent default.
 */
function validate(value: unknown): { value: ResolvedConfig } | { issues: { message: string }[] } {
  if (value === undefined || value === null) return { value: resolveConfig() }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { issues: [{ message: 'thinking-only-assistant-guard config must be an object' }] }
  }
  const row = value as Record<string, unknown>
  const known = new Set(['observeOnly', 'warnLimit'])
  const issues: { message: string }[] = []
  for (const key of Object.keys(row)) {
    if (!known.has(key)) issues.push({ message: `thinking-only-assistant-guard: unknown config key "${key}"` })
  }
  const observeOnly = row['observeOnly']
  if (observeOnly !== undefined && typeof observeOnly !== 'boolean') {
    issues.push({ message: 'thinking-only-assistant-guard: "observeOnly" must be a boolean' })
  }
  const warnLimit = row['warnLimit']
  if (warnLimit !== undefined && (typeof warnLimit !== 'number' || !Number.isInteger(warnLimit) || warnLimit < 0)) {
    issues.push({ message: 'thinking-only-assistant-guard: "warnLimit" must be a non-negative integer' })
  }
  if (issues.length > 0) return { issues }
  return { value: resolveConfig(row as Config) }
}

/** Plugin settings, validated by the loader through `Config['~standard']`. */
export const Config = {
  '~standard': {
    version: 1 as const,
    vendor: 'dsh-thinking-only-assistant-guard',
    validate,
  },
}

/**
 * Whether this message would be serialized as an assistant wire message whose
 * only blocks are thinking blocks — the shape the gateway rejects with
 * `The content field is a required field.`.
 *
 * A message with any non-empty text block or any tool-call block is not
 * thinking-only. An assistant message with no blocks, or carrying a block type
 * this predicate does not know, is left alone: it is not the reported defect.
 */
export function isThinkingOnlyAssistant(message: FilterableMessage): boolean {
  if (message.role !== 'assistant') return false
  const blocks = message.content
  if (!Array.isArray(blocks) || blocks.length === 0) return false
  let hasReasoning = false
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') return false
    if (block.type === 'tool-call') return false
    if (block.type === 'text') {
      if (typeof block.text === 'string' && block.text.length > 0) return false
      continue
    }
    if (block.type === 'reasoning') {
      hasReasoning = true
      continue
    }
    return false
  }
  return hasReasoning
}

/**
 * Remove every thinking-only assistant message from a message list.
 *
 * @returns `undefined` when nothing matched, so the caller can keep the
 *   original request identity; otherwise the kept messages plus the count.
 */
export function guardMessages<T extends FilterableMessage>(messages: readonly T[]): GuardOutcome<T> | undefined {
  if (!Array.isArray(messages) || messages.length === 0) return undefined
  let dropped = 0
  const kept: T[] = []
  for (const message of messages) {
    if (isThinkingOnlyAssistant(message)) {
      dropped += 1
      continue
    }
    kept.push(message)
  }
  if (dropped === 0) return undefined
  return { messages: kept, droppedMessages: dropped }
}

/** Render one outcome as a single bounded line. */
export function describeOutcome(outcome: GuardOutcome): string {
  const noun = outcome.droppedMessages === 1 ? 'message' : 'messages'
  return `${outcome.droppedMessages} thinking-only assistant ${noun} removed from the request`
}

/**
 * Register the guard on the `llm/stream` waterfall.
 *
 * @param ctx - Cordis context carrying the `llm` service.
 * @param config - mount configuration.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const resolved = resolveConfig(config)
  // Requests this plugin dispatched itself. Membership is what stops the guard
  // from re-entering: the filtered request is registered before it is sent, so
  // the listener recognises it on the way back through the waterfall.
  const dispatched = new WeakSet<object>()
  let warned = 0

  const report = (line: string): void => {
    if (resolved.warnLimit <= 0 || warned >= resolved.warnLimit) return
    warned += 1
    ctx.logger.warn(`thinking-only-assistant-guard: ${line}`)
  }

  ctx.on('llm/stream', (
    options: GenerateOptions,
    next: () => AsyncIterable<StreamChunk>,
  ): AsyncIterable<StreamChunk> => {
    if (dispatched.has(options)) return next()
    const outcome = guardMessages(options.messages as readonly FilterableMessage[])
    if (outcome === undefined) return next()
    if (resolved.observeOnly) {
      report(`${outcome.droppedMessages} thinking-only assistant message(s) found — observeOnly, request left unchanged`)
      return next()
    }
    report(describeOutcome(outcome))
    const replacement: GenerateOptions = {
      ...options,
      messages: outcome.messages as unknown as GenerateOptions['messages'],
    }
    dispatched.add(replacement)
    return ctx.llm.stream(replacement)
  }, { prepend: true })
}
