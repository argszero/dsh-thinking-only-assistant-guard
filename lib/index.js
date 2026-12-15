/** The plugin name used by the mount patch. */
export const name = 'thinking-only-assistant-guard';
/** This plugin dispatches through `ctx.llm.stream()` and injects its service. */
export const inject = ['llm'];
/** Fill every default so the filter can be driven without Cordis. */
export function resolveConfig(config = {}) {
    return {
        observeOnly: config.observeOnly ?? false,
        warnLimit: config.warnLimit ?? 5,
    };
}
/**
 * Validate a mount row.
 *
 * A hand-written Standard Schema value rather than a schema library: the shipped
 * entry then has no runtime dependency at all. An unknown key or a wrong type
 * is a load-time failure with the offending key named, never a silent default.
 */
function validate(value) {
    if (value === undefined || value === null)
        return { value: resolveConfig() };
    if (typeof value !== 'object' || Array.isArray(value)) {
        return { issues: [{ message: 'thinking-only-assistant-guard config must be an object' }] };
    }
    const row = value;
    const known = new Set(['observeOnly', 'warnLimit']);
    const issues = [];
    for (const key of Object.keys(row)) {
        if (!known.has(key))
            issues.push({ message: `thinking-only-assistant-guard: unknown config key "${key}"` });
    }
    const observeOnly = row['observeOnly'];
    if (observeOnly !== undefined && typeof observeOnly !== 'boolean') {
        issues.push({ message: 'thinking-only-assistant-guard: "observeOnly" must be a boolean' });
    }
    const warnLimit = row['warnLimit'];
    if (warnLimit !== undefined && (typeof warnLimit !== 'number' || !Number.isInteger(warnLimit) || warnLimit < 0)) {
        issues.push({ message: 'thinking-only-assistant-guard: "warnLimit" must be a non-negative integer' });
    }
    if (issues.length > 0)
        return { issues };
    return { value: resolveConfig(row) };
}
/** Plugin settings, validated by the loader through `Config['~standard']`. */
export const Config = {
    '~standard': {
        version: 1,
        vendor: 'dsh-thinking-only-assistant-guard',
        validate,
    },
};
/**
 * Whether this message would be serialized as an assistant wire message whose
 * only blocks are thinking blocks — the shape the gateway rejects with
 * `The content field is a required field.`.
 *
 * A message with any non-empty text block or any tool-call block is not
 * thinking-only. An assistant message with no blocks, or carrying a block type
 * this predicate does not know, is left alone: it is not the reported defect.
 */
export function isThinkingOnlyAssistant(message) {
    if (message.role !== 'assistant')
        return false;
    const blocks = message.content;
    if (!Array.isArray(blocks) || blocks.length === 0)
        return false;
    let hasReasoning = false;
    for (const block of blocks) {
        if (block === null || typeof block !== 'object')
            return false;
        if (block.type === 'tool-call')
            return false;
        if (block.type === 'text') {
            if (typeof block.text === 'string' && block.text.length > 0)
                return false;
            continue;
        }
        if (block.type === 'reasoning') {
            hasReasoning = true;
            continue;
        }
        return false;
    }
    return hasReasoning;
}
/**
 * Remove every thinking-only assistant message from a message list.
 *
 * @returns `undefined` when nothing matched, so the caller can keep the
 *   original request identity; otherwise the kept messages plus the count.
 */
export function guardMessages(messages) {
    if (!Array.isArray(messages) || messages.length === 0)
        return undefined;
    let dropped = 0;
    const kept = [];
    for (const message of messages) {
        if (isThinkingOnlyAssistant(message)) {
            dropped += 1;
            continue;
        }
        kept.push(message);
    }
    if (dropped === 0)
        return undefined;
    return { messages: kept, droppedMessages: dropped };
}
/** Render one outcome as a single bounded line. */
export function describeOutcome(outcome) {
    const noun = outcome.droppedMessages === 1 ? 'message' : 'messages';
    return `${outcome.droppedMessages} thinking-only assistant ${noun} removed from the request`;
}
/**
 * Register the guard on the `llm/stream` waterfall.
 *
 * @param ctx - Cordis context carrying the `llm` service.
 * @param config - mount configuration.
 */
export function apply(ctx, config = {}) {
    const resolved = resolveConfig(config);
    // Requests this plugin dispatched itself. Membership is what stops the guard
    // from re-entering: the filtered request is registered before it is sent, so
    // the listener recognises it on the way back through the waterfall.
    const dispatched = new WeakSet();
    let warned = 0;
    const report = (line) => {
        if (resolved.warnLimit <= 0 || warned >= resolved.warnLimit)
            return;
        warned += 1;
        ctx.logger.warn(`thinking-only-assistant-guard: ${line}`);
    };
    ctx.on('llm/stream', (options, next) => {
        if (dispatched.has(options))
            return next();
        const outcome = guardMessages(options.messages);
        if (outcome === undefined)
            return next();
        if (resolved.observeOnly) {
            report(`${outcome.droppedMessages} thinking-only assistant message(s) found — observeOnly, request left unchanged`);
            return next();
        }
        report(describeOutcome(outcome));
        const replacement = {
            ...options,
            messages: outcome.messages,
        };
        dispatched.add(replacement);
        return ctx.llm.stream(replacement);
    }, { prepend: true });
}
