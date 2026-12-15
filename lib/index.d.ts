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
import type { Context } from '@deepseek-ai/cordis';
/** Plugin settings supplied by the mount row. */
export interface Config {
    /** Report what would be dropped and send the request unchanged. */
    observeOnly?: boolean;
    /** Upper bound on emitted diagnostics; 0 silences them. */
    warnLimit?: number;
}
/** Settings after defaults are filled. */
export interface ResolvedConfig {
    readonly observeOnly: boolean;
    readonly warnLimit: number;
}
/** The minimal block shape the predicate reads. */
export interface FilterableBlock {
    readonly type?: string;
    readonly text?: string;
}
/** The minimal message shape the predicate reads. */
export interface FilterableMessage {
    readonly role?: string;
    readonly content?: readonly FilterableBlock[];
}
/** One filter pass's account of what it removed. */
export interface GuardOutcome<T extends FilterableMessage = FilterableMessage> {
    /** Messages kept after the drop. */
    readonly messages: T[];
    /** How many thinking-only assistant messages were removed. */
    readonly droppedMessages: number;
}
/** The plugin name used by the mount patch. */
export declare const name = "thinking-only-assistant-guard";
/** This plugin dispatches through `ctx.llm.stream()` and injects its service. */
export declare const inject: string[];
/** Fill every default so the filter can be driven without Cordis. */
export declare function resolveConfig(config?: Config): ResolvedConfig;
/**
 * Validate a mount row.
 *
 * A hand-written Standard Schema value rather than a schema library: the shipped
 * entry then has no runtime dependency at all. An unknown key or a wrong type
 * is a load-time failure with the offending key named, never a silent default.
 */
declare function validate(value: unknown): {
    value: ResolvedConfig;
} | {
    issues: {
        message: string;
    }[];
};
/** Plugin settings, validated by the loader through `Config['~standard']`. */
export declare const Config: {
    '~standard': {
        version: 1;
        vendor: string;
        validate: typeof validate;
    };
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
export declare function isThinkingOnlyAssistant(message: FilterableMessage): boolean;
/**
 * Remove every thinking-only assistant message from a message list.
 *
 * @returns `undefined` when nothing matched, so the caller can keep the
 *   original request identity; otherwise the kept messages plus the count.
 */
export declare function guardMessages<T extends FilterableMessage>(messages: readonly T[]): GuardOutcome<T> | undefined;
/** Render one outcome as a single bounded line. */
export declare function describeOutcome(outcome: GuardOutcome): string;
/**
 * Register the guard on the `llm/stream` waterfall.
 *
 * @param ctx - Cordis context carrying the `llm` service.
 * @param config - mount configuration.
 */
export declare function apply(ctx: Context, config?: Config): void;
export {};
