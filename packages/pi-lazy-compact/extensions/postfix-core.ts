/**
 * postfix-core — pure logic for AGENT-INITIATED PARTIAL COMPACTION ("post-fix").
 * No pi imports: unit-testable with plain fixtures (test/part-e).
 *
 * What a post-fix is: the agent judges that a WINDOW of recent turns is
 * consumed (test output read, sub-task finished, decision settled) and asks
 * for those turns to be REPLACED by a compact summary — so the session's
 * live context shrinks instead of only ever growing. The threshold spill
 * (full compaction) stays the backstop; post-fix drags the growth between
 * two compactions out.
 *
 * Mechanics (wired in lazy-compact.ts, decided here):
 *   - a window is always WHOLE ARCHIVE SPANS (buildSpans) — the same unit
 *     full compaction archives; whole spans never split a toolCall from its
 *     toolResults, so group integrity is structural;
 *   - the replacement is applied with pi's append-only context edits
 *     (SessionManager.appendContextEdit): the window's FIRST entry carries
 *     the summary (the text lands in place), the rest are omitted (null);
 *   - the original entries stay in the session file — `history_pull` reads
 *     raw branch entries, so post-fixed content is recoverable by span
 *     exactly like a spilled region. Nothing is ever destroyed;
 *   - the summary itself comes from a STANDALONE request ([guide + window],
 *     user-directed) — or from `mode: "omit"`, which skips the call entirely.
 *
 * This module decides WHICH entries and WHAT text; the extension performs
 * the I/O (streamSimple, appendContextEdit, appendEntry, usage).
 */

import { buildSpans, entryText, type EntryLike } from "./lazy-compact-core.ts";

// ---------------------------------------------------------------------------
// Protocol constants
// ---------------------------------------------------------------------------

export const POSTFIX_TOOL_NAME = "context_postfix";
/** Custom-entry type of the post-fix log (rendered in the transcript). */
export const POSTFIX_LOG_CUSTOM_TYPE = "postfix";
/** A summary shorter than this counts as a failure — no edits are applied. */
export const POSTFIX_MIN_SUMMARY_CHARS = 40;
// The standalone compaction request has NO bespoke timeout: hangs are
// governed by pi's global HTTP idle timeout (settings httpIdleTimeoutMs —
// undici bodyTimeout/headersTimeout on every pi LLM call) and the call dies
// with the run's abort signal, exactly like pi's own agent requests.

/**
 * Fixed compaction protocol. Kept constant for the life of the session —
 * the tool list and prompt shapes are stable prefixes (the part-c cache
 * laws); nothing here may drift per call.
 *
 * In the DEFAULT prefix-extension shape (L2) this text travels as the head
 * of the guide message, NOT as the system prompt: the live system prompt
 * must be replayed verbatim or the wire prefix diverges at position 0 and
 * the cache is lost. (It is still the system prompt of the detached L1
 * fallback shape, used only when the live-prefix inputs are unavailable.)
 */
export const POSTFIX_SYSTEM_PROMPT = `You are compacting a WINDOW of a coding session. Your summary will REPLACE those turns in the model's context — the original turns remain in the session file and can be re-read on demand, so be faithful and sufficient, not byte-complete.

Preserve, in the priority order the agent's guide gives:
- decisions made, and their rationale
- file states: paths created, modified, or read — and what changed
- exact commands and their results when the result matters (errors, test output)
- open questions, blockers, and next steps
- anything the guide flags as important

Rules: do NOT continue the conversation, answer the last user message, or start new work. Do NOT invent details. Output ONLY the summary text (plain markdown).`;

export interface PostfixGuideMessageOptions {
	/** The agent's guide: what must survive the compaction. */
	guide: string;
	/** Whole turns (spans) in the window — the turns: selector. */
	spans: number;
	/** First user text of the window — the locator anchor (the window label). */
	label: string;
	/** The since: anchor text, when the window was selected by since. */
	since?: string;
}

/**
 * The guide message that ENDS the prefix-extension request. The window is
 * in place (the live context up to its end is the cache-read prefix), so
 * the model must be told exactly which turns are the window — the edit
 * replaces precisely the resolved entries, and a summary of the wrong
 * range would misrepresent the replaced span. Locator: turn count + the
 * window's first user text.
 */
export function buildPostfixGuideMessage(o: PostfixGuideMessageOptions): string {
	const anchor = o.label.length > 160 ? `${o.label.slice(0, 160)}…` : o.label;
	const locator =
		o.since !== undefined
			? `the settled turns after the point you marked ("${o.since}"), up to the most recent settled turn`
			: `the most recent ${o.spans} whole turn cycle${o.spans === 1 ? "" : "s"}, beginning with the user message: "${anchor}"`;
	return `${POSTFIX_SYSTEM_PROMPT}

---

The WINDOW to compact is ${locator}. The in-flight turn that follows the window is NOT part of it — do not summarize it.

What must survive, per the agent's guide:
${o.guide}`;
}

/**
 * Message offset just past the window's last entry in a session projection
 * (the { sourceEntry, messages }[] the projection exposes). The
 * prefix-extension request replays the projection's messages up to this
 * offset VERBATIM — that region is the cache-read prefix ([start..end0]).
 * Returns -1 when the target entry is not in the projection (the caller
 * then falls back to the detached shape).
 */
export function windowEndMessageOffset(
	entries: ReadonlyArray<{ sourceEntry?: { id?: string } | undefined; messages?: ReadonlyArray<unknown> | undefined }>,
	lastTargetId: string,
): number {
	let offset = 0;
	for (const e of entries) {
		const n = e.messages?.length ?? 0;
		if (e.sourceEntry?.id === lastTargetId) return offset + n;
		offset += n;
	}
	return -1;
}

// ---------------------------------------------------------------------------
// Window resolution (the guards)
// ---------------------------------------------------------------------------

export interface PostfixWindow {
	fromId: string;
	toId: string;
	/** Number of whole turns (spans) in the window. */
	spans: number;
	/**
	 * Editable message-entry ids inside the window, in order. [0] is the
	 * summary carrier (its content becomes the replacement text); the rest
	 * are omitted. Non-message entries inside the range (custom, usage,
	 * labels, earlier context edits) are NOT targets — they contribute
	 * nothing to the context and appendContextEdit would refuse them.
	 */
	targetIds: string[];
	/** First user text of the window (log label). */
	label: string;
}

export interface WindowSelector {
	/** The N most recent settled turns. */
	turns?: number;
	/** From the turn whose first user message contains this text … */
	since?: string;
	/** … through the most recent settled turn. */
}

export type WindowResolution =
	| { ok: true; window: PostfixWindow }
	| { ok: false; reason: string; /** settled candidate labels, to help a retry */ candidates?: string[] };

function isEditableMessageEntry(e: EntryLike): boolean {
	if (e.type !== "message" || !e.message || typeof e.message === "string") return false;
	const role = (e.message as { role?: string }).role;
	return role === "user" || role === "assistant" || role === "toolResult";
}

/**
 * Resolve a selector to a post-fix window over raw branch entries.
 *
 * Guards, in order:
 *  1. IN-CONTEXT ONLY — the region after the last compaction entry. Edits
 *     targeting pre-boundary entries are native no-ops, so they are refused
 *     here instead (the window simply cannot reach them).
 *  2. SETTLED TURNS ONLY — the span starting at the region's LAST user
 *     message is the in-flight turn (the tool runs mid-run; those entries
 *     are still being produced) and is never a candidate. Conservative by
 *     design: in a continuation run it may exclude one already-settled turn
 *     — that is safe, never wrong.
 *  3. WHOLE SPANS — windows are unions of consecutive candidate spans, so
 *     toolCall/toolResult groups are never split.
 *  4. EXACTLY ONE selector key (turns XOR since); since matches the first
 *     user text CONTAINING the needle (case-insensitive).
 */
export function resolvePostfixWindow(entries: EntryLike[], selector: WindowSelector): WindowResolution {
	const hasTurns = selector.turns !== undefined;
	const hasSince = selector.since !== undefined;
	if (hasTurns === hasSince)
		return { ok: false, reason: "provide exactly one of turns / since" };

	// 1. region after the last compaction
	let compactIdx = -1;
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i].type === "compaction") {
			compactIdx = i;
			break;
		}
	}
	const region = entries.slice(compactIdx + 1);
	const spans = buildSpans(region);
	if (spans.length === 0)
		return {
			ok: false,
			reason: "nothing compactable in the current context (no settled turns — everything is behind the compaction boundary or still in flight)",
		};

	// 2. candidates = settled spans (exclude the in-flight turn's span: the
	//    span starting at the region's LAST user message)
	const lastStart = spans[spans.length - 1].start;
	const lastIsUser =
		!!lastStart.message &&
		typeof lastStart.message === "object" &&
		(lastStart.message as { role?: string }).role === "user";
	const candidates = lastIsUser ? spans.slice(0, -1) : spans;
	if (candidates.length === 0)
		return {
			ok: false,
			reason: "only the in-flight turn exists — nothing settled to compact yet",
		};

	const labels = candidates.map((s) => `"${entryText(s.start.message).slice(0, 60) || "(no user text)"}"`);

	// 4. selector
	let from: number;
	if (hasTurns) {
		const n = selector.turns as number;
		if (!Number.isInteger(n) || n < 1) return { ok: false, reason: "turns must be an integer >= 1" };
		if (n > candidates.length)
			return {
				ok: false,
				reason: `only ${candidates.length} settled turn(s) available (asked for ${n})`,
				candidates: labels,
			};
		from = candidates.length - n;
	} else {
		const needle = (selector.since as string).trim().toLowerCase();
		if (!needle) return { ok: false, reason: "since must be non-empty text" };
		from = candidates.findIndex((s) => entryText(s.start.message).toLowerCase().includes(needle));
		if (from < 0)
			return {
				ok: false,
				reason: `no settled turn starts with text matching "${(selector.since as string).trim()}"`,
				candidates: labels,
			};
	}
	const window = candidates.slice(from);

	// 3. targets: editable message entries across the window's entry range
	const regionStartIdx = region.findIndex((e) => e.id === window[0].start.id);
	const regionEndIdx = region.findIndex((e) => e.id === window[window.length - 1].end.id);
	const targetIds: string[] = [];
	for (const e of region.slice(regionStartIdx, regionEndIdx + 1)) {
		if (isEditableMessageEntry(e)) targetIds.push(e.id);
	}
	if (targetIds.length === 0)
		return { ok: false, reason: "internal: the window resolved to no editable entries" };

	return {
		ok: true,
		window: {
			fromId: window[0].start.id,
			toId: window[window.length - 1].end.id,
			spans: window.length,
			targetIds,
			label: entryText(window[0].start.message).slice(0, 100),
		},
	};
}

// ---------------------------------------------------------------------------
// Replacement text + log shape
// ---------------------------------------------------------------------------

export interface PostfixReplacementOptions {
	mode: "summary" | "omit";
	/** The standalone request's summary (mode "summary" only). */
	summary?: string;
	guide: string;
	fromId: string;
	toId: string;
	spans: number;
	timestamp?: string;
}

/**
 * The text the window's FIRST entry is edited to. It must be self-describing
 * in place: what happened, when, how to recover the originals, and the
 * agent's guide (the summary reflects it, but the guide is the durable
 * statement of intent for a later re-reader).
 */
export function buildPostfixReplacement(o: PostfixReplacementOptions): string {
	const ts = o.timestamp ?? new Date().toISOString();
	const turns = `${o.spans} turn${o.spans === 1 ? "" : "s"}`;
	const recover = `The originals remain in the session file (append-only edit — nothing was destroyed). Re-read them with history_pull(from: "${o.fromId}", to: "${o.toId}").`;
	if (o.mode === "omit") {
		return `[post-fix · omitted ${turns} · ${ts}] — these turns were dropped from the model's context at the agent's request, with no summary.\n\n${recover}\n\nAgent guide: ${o.guide}`;
	}
	return `[post-fix · compacted ${turns} · ${ts}] — these turns were replaced by the summary below at the agent's request.\n\n${recover}\n\nAgent guide: ${o.guide}\n\n--- summary of the compacted turns ---\n\n${o.summary ?? ""}`;
}

/** Data of the "postfix" log entry (rendered in the transcript by the extension). */
export interface PostfixLogData {
	from: string;
	to: string;
	spans: number;
	targetCount: number;
	mode: "summary" | "omit";
	guide: string;
	ts: number;
	/** First chars of the applied summary (mode "summary"). */
	summaryPreview?: string;
	/** Rough freed-context estimate (mode "summary": serialized window chars / 4). */
	tokensApprox?: number;
	/** Which request shape produced the summary (mode "summary"). */
	shape?: "prefix-extension" | "detached";
}