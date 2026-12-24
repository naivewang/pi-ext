/**
 * lazy-compact-core — pure logic for the lazy-compact pi extension.
 *
 * No pi imports: this file is unit-testable with plain fixtures (test/part-d).
 * The extension (lazy-compact.ts) wires these functions to pi's API.
 */

// ---------------------------------------------------------------------------
// Structural mirrors of pi/pi-ai types (kept local so tests need no deps).
// ---------------------------------------------------------------------------

export interface EntryLike {
	id: string;
	type?: string;
	message?: { role?: string; content?: unknown } | string;
	[k: string]: unknown;
}

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

// 0.3.2: was 12_000 — the re-read path must be faithful. A full span can
// carry large tool results (test output, file contents); 200k chars
// (~50k tokens) fits the post-spill headroom and still guards against
// pathological spans.
export const MAX_PULL_CHARS = 200_000;
export const PULL_TOOL_NAME = "history_pull";

// 0.5.0 — spill memory: the Past regions section is a bounded ROLLING
// RECORD (tokens + span ids + a few user-message labels per region), not a
// pile of hex span lines. Five newest regions keep their labels — the
// semantic trail a weak model needs to make the next decision; older ones
// fold into one pointer line (their span IDs live in their spill dumps).
export const REGION_HISTORY_KEEP = 5;
export const RECORD_LABELS_KEEP = 4;
export const RECORD_LABEL_CHARS = 80;

// 0.5.0 — tail resolution for split turns. pi compacts AFTER an assistant
// turn and BEFORE the next user message exists, so a forward scan can never
// find the turn's request. When preparation reports a split turn: move the
// cut back to the turn start when the prefix is small (clean tail), else
// carry the request into the doc as an anchor.
export const SPLIT_TURN_MOVE_BUDGET_CHARS = 24_000;
export const SPLIT_TURN_ANCHOR_CHARS = 600;

// 0.5.0 — degeneration handling. An aborted assistant turn with a huge
// thinking block at the head of the kept tail few-shots every later turn
// into the same loop; skip it. The canary (post-compaction watcher) uses
// the same signatures to WARN about loops the model cannot see itself.
export const SPIRAL_SKIP_CHARS = 8_000;
export const CANARY_ABORTED_THINKING_CHARS = 8_000;
export const CANARY_STALL_THINKING_CHARS = 25_000;
export const CANARY_MEGA_THINKING_CHARS = 60_000;

// ---------------------------------------------------------------------------
// Archive index (deterministic spans, no model work)
// ---------------------------------------------------------------------------

export interface ArchiveLine {
	from: string;
	to: string;
	label: string;
	entries: number;
}

/** First text of a session message's content (string or content-block array). */
export function entryText(message: EntryLike["message"]): string {
	if (message == null) return "";
	if (typeof message === "string") return message;
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		for (const part of content) {
			if (
				part &&
				typeof part === "object" &&
				(part as { type?: string }).type === "text" &&
				typeof (part as { text?: unknown }).text === "string"
			)
				return (part as { text: string }).text;
		}
	}
	return "";
}

function isMessageEntry(e: EntryLike): boolean {
	return e.type === "message" && !!e.message && typeof e.message !== "string";
}

function roleOf(e: EntryLike): string | undefined {
	if (!isMessageEntry(e)) return undefined;
	return (e.message as { role?: string }).role;
}

export interface Span {
	/** First entry of the span (its user message, or a synthetic leading entry). */
	start: EntryLike;
	/** Last entry of the span. */
	end: EntryLike;
	/** Message entries inside the span. */
	count: number;
}

/**
 * Group raw branch entries into user-message spans: a span starts at each user
 * message and runs until the entry before the next user message. THE UNIT OF
 * COMPACTION: full compaction archives the spans of the spilled region (the
 * Archive lines + default pull-up spans), and partial (post-fix) compaction
 * replaces whole selected spans. Because a span is exactly one turn, whole
 * spans never split an assistant toolCall from its toolResults — group
 * integrity is structural, not something callers must re-check.
 */
export function buildSpans(entries: EntryLike[]): Span[] {
	const spans: Span[] = [];
	let start: EntryLike | undefined;
	let count = 0;
	let prev: EntryLike | undefined;
	const flush = () => {
		if (start) spans.push({ start, end: prev ?? start, count });
		start = undefined;
		count = 0;
	};
	for (const e of entries) {
		const role = roleOf(e);
		if (role === "user") {
			flush();
			start = e;
			count = 1;
		} else if (role === "assistant" || role === "toolResult") {
			if (start) count++;
			else {
				// Leading entries before the first user message: fold into a synthetic span.
				start = e;
				count = 1;
			}
		}
		prev = e;
	}
	flush();
	return spans;
}

/**
 * The Archive lines of the compaction document: one per span, labelled with
 * the span's first user text. Same grouping as buildSpans — the index is its
 * projection.
 */
export function buildArchiveIndex(entries: EntryLike[]): ArchiveLine[] {
	return buildSpans(entries).map((s) => ({
		from: s.start.id,
		to: s.end.id,
		label: sanitizeLabel(entryText(s.start.message), 100),
		entries: s.count,
	}));
}

// ---------------------------------------------------------------------------
// Label sanitizing + content measuring (0.5.0)
// ---------------------------------------------------------------------------

/**
 * Single-line, quote/separator-safe label text. User messages carry
 * newlines and arbitrary punctuation; the doc's archive/record lines are
 * parsed back with line-oriented regexes and `·`-separated labels, so a raw
 * multi-line label (or one containing `"` / `·`) would corrupt the format.
 */
export function sanitizeLabel(text: string, max: number): string {
	return text
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, max)
		.replace(/"/g, "'")
		.replace(/·/g, "•");
}

/** Total chars of a message's content blocks (thinking + text + tool args). */
function contentChars(content: unknown): number {
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let n = 0;
	for (const b of content) {
		if (!b || typeof b !== "object") continue;
		const bb = b as Record<string, unknown>;
		if (typeof bb.thinking === "string") n += bb.thinking.length;
		if (typeof bb.text === "string") n += bb.text.length;
		if (bb.type === "toolCall" && bb.arguments !== undefined)
			n += JSON.stringify(bb.arguments).length;
	}
	return n;
}

/** Chars contributed by any entry (0 for non-message entries). */
export function entryChars(e: EntryLike): number {
	const m = e.message;
	if (m == null || typeof m === "string") return typeof m === "string" ? m.length : 0;
	return contentChars((m as { content?: unknown }).content);
}

/** Sum of the assistant message's thinking-block chars. */
export function thinkingCharsOf(e: EntryLike): number {
	if (!isMessageEntry(e)) return 0;
	const content = (e.message as { content?: unknown }).content;
	if (!Array.isArray(content)) return 0;
	let n = 0;
	for (const b of content) {
		if (b && typeof b === "object" && typeof (b as { thinking?: unknown }).thinking === "string")
			n += (b as { thinking: string }).thinking.length;
	}
	return n;
}

/** Total content chars of an assistant message (thinking + text + args). */
export function assistantContentChars(e: EntryLike): number {
	if (!isMessageEntry(e)) return 0;
	const m = e.message as { role?: string; content?: unknown };
	if (m.role !== "assistant") return 0;
	return contentChars(m.content);
}

function stopReasonOf(e: EntryLike): string | undefined {
	const top = (e.stopReason ?? (e.message as { stopReason?: string } | undefined)?.stopReason) as
		| string
		| undefined;
	return top;
}

/** An aborted assistant turn with degenerate-size content (a spiral). */
export function isAbortedSpiral(e: EntryLike, minChars: number): boolean {
	if (!isMessageEntry(e)) return false;
	if ((e.message as { role?: string }).role !== "assistant") return false;
	if (stopReasonOf(e) !== "aborted") return false;
	return assistantContentChars(e) > minChars;
}

/**
 * End of the span that starts at entry `fromId`: the entry just before the next
 * user message, or the end of the branch. Used as `history_pull`'s default `to`.
 */
export function spanEndId(entries: EntryLike[], fromId: string): string | undefined {
	const i = entries.findIndex((e) => e.id === fromId);
	if (i < 0) return undefined;
	for (let j = i + 1; j < entries.length; j++) {
		if (roleOf(entries[j]) === "user") return entries[j - 1].id;
	}
	return entries[entries.length - 1]?.id;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

export function truncate(text: string, max: number): string {
	if (text.length <= max) return text;
	return (
		text.slice(0, max) +
		`\n…[truncated ${text.length - max} chars — pull a narrower span]`
	);
}

// ---------------------------------------------------------------------------
// Tail-start alignment (0.3.3): pi's cut may land MID-TURN, at an assistant
// entry. The kept tail then starts with an assistant message that references
// context that was just spilled — and the doc (a USER message) appears to be
// "answered" by an orphaned mid-task reply. Weak models anchor on the first
// visible turn; a user request is a clean few-shot, that is not. Advance the
// cut to the next user message, so the tail begins at a clean turn boundary.
// Bounded scan; falls back to pi's cut when no user message is near.
// No-op when the cut already lands on a user message (or the id is unknown).
// ---------------------------------------------------------------------------

export function alignTailStart(
	entries: EntryLike[],
	firstKeptEntryId: string,
	maxScan = 25,
): string {
	const i = entries.findIndex((e) => e.id === firstKeptEntryId);
	if (i < 0) return firstKeptEntryId;
	const end = Math.min(entries.length, i + maxScan);
	for (let j = i; j < end; j++) {
		const m = entries[j].message;
		if (m && typeof m === "object" && m.role === "user") return entries[j].id;
	}
	return firstKeptEntryId;
}

// ---------------------------------------------------------------------------
// Tail resolution for split turns (0.5.0)
// ---------------------------------------------------------------------------
//
// alignTailStart's forward scan can never fix the common orphan case: pi
// fires threshold compaction AFTER an assistant turn and BEFORE the next
// user message is appended (agent-session._checkCompaction runs on the last
// assistant message), so at hook time the anchoring request does not exist
// yet. preparation.isSplitTurn / turnPrefixMessages carry exactly what the
// scan is missing. When the cut stays mid-turn:
//   - small turn prefix  → move the cut back to the turn's user message
//     (the kept tail grows by at most one turn, but every kept turn is
//     self-contained: a user request is a clean few-shot anchor);
//   - large prefix       → keep pi's cut and carry the request into the doc
//     as an anchor (bounded; moving would blow the kept-tail budget).
// Afterwards, a leading ABORTED spiral (degenerate thinking block) is
// skipped — it few-shots every later turn into the same loop.

export interface TailStartOptions {
	/** preparation.isSplitTurn — pi reports whether the cut splits a turn. */
	isSplitTurn?: boolean;
	/** The split turn's user request (from preparation.turnPrefixMessages). */
	splitTurnRequest?: string;
	moveBudgetChars?: number;
	anchorChars?: number;
	spiralSkipChars?: number;
}

export interface TailStartResolution {
	firstKeptEntryId: string;
	/** Doc anchor text when the cut stayed mid-turn with a large prefix. */
	anchor?: string;
	movedToTurnStart?: boolean;
	/** Id of the first leading aborted-spiral entry that was skipped. */
	skippedSpiral?: string;
}

export function resolveTailStart(
	entries: EntryLike[],
	piCutId: string,
	opts: TailStartOptions = {},
): TailStartResolution {
	const moveBudget = opts.moveBudgetChars ?? SPLIT_TURN_MOVE_BUDGET_CHARS;
	const anchorChars = opts.anchorChars ?? SPLIT_TURN_ANCHOR_CHARS;
	const spiralChars = opts.spiralSkipChars ?? SPIRAL_SKIP_CHARS;

	let cut = alignTailStart(entries, piCutId);
	let anchor: string | undefined;
	let movedToTurnStart = false;

	// Orphaned mid-turn cut + pi says the turn was split: resolve it here.
	if (cut === piCutId && opts.isSplitTurn) {
		const i = entries.findIndex((e) => e.id === cut);
		let turnIdx = -1;
		if (i >= 0) {
			for (let j = i - 1; j >= 0; j--) {
				if (roleOf(entries[j]) === "user") {
					turnIdx = j;
					break;
				}
			}
		}
		if (turnIdx >= 0 && i >= 0) {
			const prefixChars = entries
				.slice(turnIdx, i)
				.reduce((sum, e) => sum + entryChars(e), 0);
			if (prefixChars <= moveBudget) {
				cut = entries[turnIdx].id;
				movedToTurnStart = true;
			} else if (opts.splitTurnRequest) {
				anchor = sanitizeLabel(opts.splitTurnRequest, anchorChars);
			}
		} else if (opts.splitTurnRequest && i >= 0) {
			// Turn start not in the branch (e.g. resumed mid-turn): nothing to
			// move the cut to — carry the request into the doc instead.
			anchor = sanitizeLabel(opts.splitTurnRequest, anchorChars);
		}
		// Unknown cut id (i < 0): leave pi's cut alone — no anchor against it.
	}

	// Leading aborted spiral: skip it (never empty the tail — the last entry
	// stays even when it is a spiral).
	let skipped: string | undefined;
	let k = entries.findIndex((e) => e.id === cut);
	if (k >= 0) {
		while (k + 1 < entries.length && isAbortedSpiral(entries[k], spiralChars)) {
			skipped = skipped ?? entries[k].id;
			k++;
		}
		if (skipped) cut = entries[k].id;
	}

	return { firstKeptEntryId: cut, anchor, movedToTurnStart, skippedSpiral: skipped };
}

// ---------------------------------------------------------------------------
// Post-spill degeneration canary (0.5.0)
// ---------------------------------------------------------------------------
//
// Field evidence (session 01a1c32a): after a spill starves the context of
// decision record, weak/local models fall into degenerate turns — aborted
// spirals ("Outputting. Going. Now." ×N, stop=aborted) and stalled loops
// (40K chars of thinking, stop=stop, no tool call, ×9 until a compaction
// broke it). The model cannot self-report this (a /qq asked with the full
// context still answered "No. Functionally I'm fine"), so the watcher is
// deterministic: signatures below, checked on post-compaction turns.
//
// 0.5.1: entries the harness itself removed from model context (a later
// context_edit targets them — pi-turnbreakfix's truncated-thinking repair,
// or pi's own overflow recovery) are append-only tombstones, not live
// degeneration: the model already continued from the repair. Skipping them
// keeps the warning honest — and the canary armed for genuine signatures.

export interface DegenerationSignature {
	kind: "aborted-spiral" | "stalled-loop" | "mega-thinking";
	entryId: string;
	thinkingChars: number;
	stopReason?: string;
}

export function detectDegeneration(
	entries: EntryLike[],
	afterEntryId?: string,
): DegenerationSignature | null {
	let start = 0;
	if (afterEntryId) {
		const i = entries.findIndex((e) => e.id === afterEntryId);
		if (i >= 0) start = i + 1;
	}
	// 0.5.1: a context_edit targeting an entry is the harness's tombstone —
	// "the model no longer sees this" (pi-turnbreakfix repair of a
	// truncated-thinking turn, pi's overflow recovery, or a content
	// replacement). The original entry stays in the append-only tree, so
	// without this skip the canary would re-flag turns that were already
	// repaired and continued.
	const omitted = new Set<string>();
	for (const e of entries) {
		if (e.type === "context_edit" && typeof e.targetId === "string") omitted.add(e.targetId);
	}
	for (let i = start; i < entries.length; i++) {
		const e = entries[i];
		if (!isMessageEntry(e)) continue;
		if (omitted.has(e.id)) continue;
		const m = e.message as { role?: string };
		if (m.role !== "assistant") continue;
		const thinking = thinkingCharsOf(e);
		const stop = stopReasonOf(e);
		if (stop === "aborted" && thinking > CANARY_ABORTED_THINKING_CHARS)
			return { kind: "aborted-spiral", entryId: e.id, thinkingChars: thinking, stopReason: stop };
		if (thinking > CANARY_MEGA_THINKING_CHARS)
			return { kind: "mega-thinking", entryId: e.id, thinkingChars: thinking, stopReason: stop };
		if (thinking > CANARY_STALL_THINKING_CHARS && stop !== "toolUse")
			return { kind: "stalled-loop", entryId: e.id, thinkingChars: thinking, stopReason: stop };
	}
	return null;
}

// ---------------------------------------------------------------------------
// Faithful serialization (0.3.2): pi's serializeConversation() truncates
// every tool result to 2000 chars — fine for ITS summarization use, but the
// re-read channels (history_pull, spill dump) must return full content, or
// "re-read, don't remember" degrades to "re-read a 2KB preview". Same
// format as pi's serializer, zero truncation.
// ---------------------------------------------------------------------------

export function serializeFaithful(
	messages: Array<{ role: string; content: unknown; isError?: boolean }>,
): string {
	const textOf = (content: unknown): string => {
		if (typeof content === "string") return content;
		if (Array.isArray(content))
			return (content as Array<{ type?: string; text?: string }>)
				.filter((b) => b && b.type === "text" && typeof b.text === "string")
				.map((b) => b.text as string)
				.join("\n");
		return "";
	};
	const parts: string[] = [];
	for (const msg of messages) {
		if (msg.role === "user") {
			const content = textOf(msg.content);
			if (content) parts.push(`[User]: ${content}`);
		} else if (msg.role === "assistant") {
			const blocks = (Array.isArray(msg.content) ? msg.content : []) as Array<{
				type?: string;
				name?: string;
				arguments?: Record<string, unknown>;
			}>;
			const toolCalls: string[] = [];
			for (const b of blocks) {
				if (b && b.type === "toolCall" && b.name) {
					const argsStr = Object.entries(b.arguments ?? {})
						.map(([k, v]) => `${k}=${JSON.stringify(v)}`)
						.join(", ");
					toolCalls.push(`${b.name}(${argsStr})`);
				}
			}
			const text = textOf(msg.content);
			if (text) parts.push(`[Assistant]: ${text}`);
			if (toolCalls.length)
				parts.push(`[Assistant tool calls]: ${toolCalls.join("; ")}`);
		} else if (msg.role === "toolResult") {
			const content = textOf(msg.content);
			if (content)
				parts.push(`[Tool result${msg.isError ? " (error)" : ""}]: ${content}`);
		}
	}
	return parts.join("\n\n");
}

// ---------------------------------------------------------------------------
// Context spill dump (0.3.0): written on EVERY compaction — the full
// pre-spill session context on disk: the re-read source for the region
// spilled NOW (older regions live in older dumps) and a seed for a fresh
// session if ever wanted.
// ---------------------------------------------------------------------------

export interface SpillDumpOptions {
	sessionId: string;
	sessionFile?: string;
	modelId?: string;
	tokensBefore?: number;
	previousSummary?: string;
	archive: ArchiveLine[];
	/** Serialized current session projection (compaction-aware full context). */
	transcript: string;
	timestamp?: string;
}

export function buildSpillDump(o: SpillDumpOptions): string {
	const archiveLines = o.archive
		.map((a) => `- [${a.from} → ${a.to}] "${a.label || "(no user text)"}" (${a.entries} entries)`)
		.join("\n");
	const sections: string[] = [];
	sections.push("# lazy-compact context spill dump");
	sections.push("");
	sections.push(`- session: ${o.sessionId}`);
	if (o.sessionFile) sections.push(`- session file: ${o.sessionFile}`);
	if (o.modelId) sections.push(`- model: ${o.modelId}`);
	if (o.tokensBefore !== undefined) sections.push(`- tokensBefore: ~${o.tokensBefore}`);
	sections.push(`- timestamp: ${o.timestamp ?? new Date().toISOString()}`);
	sections.push("");
	sections.push("## How to re-read");
	sections.push("");
	sections.push(
		[
			"The session CONTINUES — the compaction was a deterministic context spill",
			"(no LLM call, nothing summarized away). The transcript below is the",
			"FULL CONTEXT AS IT STOOD BEFORE THIS SPILL — previous compaction",
			"summaries included. Regions spilled by OLDER compactions are not",
			"restated here: they live in their own dumps (same directory) and in",
			"the raw session file. Feed this file (or its relevant sections) to a",
			"new session if you ever want to start fresh. Everything else (raw",
			"entries, other branches) remains in the session file referenced above.",
		].join("\n"),
	);
	if (o.previousSummary) {
		sections.push("");
		sections.push("## Previous compaction summary (already-condensed history)");
		sections.push("");
		sections.push(o.previousSummary);
	}
	if (o.archive.length) {
		sections.push("");
		sections.push("## Archive index (spans of the spilled region)");
		sections.push("");
		sections.push(archiveLines);
	}
	sections.push("");
	sections.push("## Full pre-spill session context");
	sections.push("");
	sections.push(o.transcript);
	return sections.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Spill doc parsing (0.3.1): deterministic, lenient parser for OUR doc
// format. Used to FLATTEN the previous doc: keep only the innermost
// head-ups and fold every archived region into one compact "past region"
// line. 0.3.0 embedded the previous doc verbatim → the doc nested itself
// without bound (each spill carried the whole previous doc, which carried
// the one before, …). Flattening makes doc size bounded: constant head-ups
// + one small line per spill + the current region's archive.
// ---------------------------------------------------------------------------

export interface RegionRecord {
	tokens?: number;
	spans: string[];
	labels: string[];
}

export interface SpillDocParse {
	isSpill: boolean;
	/** Innermost head-ups content (the true condensed history). */
	headups?: string;
	/** Bounded rolling history from the "## Past regions" section (oldest→newest). */
	pastRecords: RegionRecord[];
	/** Count folded into a pointer line (older than the records above). */
	olderRegions: number;
	/** One entry per "## Archive" section, oldest→newest (nested docs). */
	regions: RegionRecord[];
	/** Non-spill (legacy LLM) summary: the whole doc. */
	legacySummary?: string;
}

/** Labels of a rendered record line: `"a" · "b" · +2 more` (sanitized at render). */
function parseRecordLabels(part: string): string[] {
	const p = part.replace(/ · \+\d+ more$/, "");
	return p
		.split(" · ")
		.map((l) => l.replace(/^"/, "").replace(/"$/, ""))
		.filter((l) => l.length > 0);
}

export function parseSpillDoc(doc: string): SpillDocParse {
	// 0.3.2: early 0.3.0 field docs used the plain header (no "— context
	// spill" suffix). Accept both — the plain form additionally requires one
	// of our section markers so foreign docs are never misparsed.
	const isSpill =
		doc.includes("# Session summary (lazy-compact — context spill)") ||
		(doc.includes("# Session summary (lazy-compact)") &&
			doc.includes("## Head-ups"));
	if (!isSpill) {
		return { isSpill: false, pastRecords: [], olderRegions: 0, regions: [], legacySummary: doc };
	}
	const lines = doc.split("\n");
	// Section boundaries are ONLY our own titles — head-ups text may contain
	// arbitrary "## " headings (legacy LLM summaries do: "## Goal", …).
	const KNOWN = ["## Head-ups", "## Region digest", "## Past regions", "## Archive"];
	const secIdx: number[] = [];
	for (let i = 0; i < lines.length; i++)
		if (KNOWN.some((k) => lines[i].startsWith(k))) secIdx.push(i);
	const secContent = (k: number): string[] =>
		lines.slice(secIdx[k] + 1, k + 1 < secIdx.length ? secIdx[k + 1] : lines.length);
	const lastSection = (prefix: string): string[] | undefined => {
		for (let k = secIdx.length - 1; k >= 0; k--)
			if (lines[secIdx[k]].startsWith(prefix)) return secContent(k);
		return undefined;
	};
	const headupsSec = lastSection("## Head-ups");
	// Rolling region history (0.5.0): record lines carry tokens + span ids +
	// labels; regions older than the record fold into a counted pointer line.
	// Both the 0.5.0 format and the pre-0.5.0 hex-only lines parse (labels
	// stay empty for those), so existing sessions migrate on their next spill.
	const pastRecords: RegionRecord[] = [];
	let olderRegions = 0;
	for (const line of lastSection("## Past regions") ?? []) {
		const ptr = line.match(/^- (\d+) older regions/);
		if (ptr) {
			olderRegions += parseInt(ptr[1], 10);
			continue;
		}
		const neu = line.match(/^- ~(\d+) tok · (\d+) spans: ([^·]+?)(?: · labels: (.*))?$/);
		if (neu) {
			pastRecords.push({
				tokens: parseInt(neu[1], 10),
				spans: neu[3].split(", ").map((s) => s.trim()).filter(Boolean),
				labels: neu[4] ? parseRecordLabels(neu[4]) : [],
			});
			continue;
		}
		const old = line.match(/^- ~(\d+) tokens spilled: (.+)$/);
		if (old) {
			pastRecords.push({
				tokens: parseInt(old[1], 10),
				spans: old[2].split(", ").map((s) => s.trim()).filter(Boolean),
				labels: [],
			});
		}
	}
	// All "## Archive" sections, text order (= oldest→newest for nested docs),
	// zipped with the "~N tokens were spilled" lines (same order). 0.5.0 also
	// lifts the labels, so the next spill folds them into the rolling record
	// instead of decaying the region to hex span ids.
	const tokMatches = [...doc.matchAll(/~(\d+) tokens were spilled/g)].map((m) =>
		parseInt(m[1], 10),
	);
	const regions: RegionRecord[] = [];
	let t = 0;
	for (let k = 0; k < secIdx.length; k++) {
		if (!lines[secIdx[k]].startsWith("## Archive")) continue;
		const spans: string[] = [];
		const labels: string[] = [];
		for (const l of secContent(k)) {
			const labeled = l.match(/^- \[([^\]]+) → ([^\]]+)\] "(.*)" \(\d+ entries\)/);
			if (labeled) {
				spans.push(`${labeled[1]}→${labeled[2]}`);
				labels.push(labeled[3]);
				continue;
			}
			const plain = l.match(/^- \[([^\]]+) → ([^\]]+)\]/);
			if (plain) spans.push(`${plain[1]}→${plain[2]}`);
		}
		regions.push({
			spans,
			labels,
			tokens: tokMatches[t] !== undefined ? tokMatches[t++] : undefined,
		});
	}
	return {
		isSpill: true,
		headups: headupsSec?.join("\n").trim() || undefined,
		pastRecords,
		olderRegions,
		regions,
	};
}

// ---------------------------------------------------------------------------
// Context spill doc (0.3.1): the compaction document itself. Deterministic,
// zero LLM, bounded size: the previous doc is FLATTENED (innermost head-ups
// + one compact line per older region), never embedded verbatim.
// ---------------------------------------------------------------------------

export interface SpillDocOptions {
	/** The previous compaction doc (any format) — flattened, never embedded. */
	previousDoc?: string;
	archive: ArchiveLine[];
	tokensBefore: number;
	dumpPath?: string;
	sessionFile?: string;
	readFiles?: string[];
	modifiedFiles?: string[];
	/** 0.5.0: the user request of a split turn whose cut stayed mid-turn —
	 *  rendered as an anchor so the kept tail is not orphaned. */
	splitTurnAnchor?: string;
}

// 0.3.2: the sentinel must stay TRUE in every doc of the chain. The old
// wording ("this is the first spill") was copied verbatim into doc #80, where
// it is a false statement. This one remains true at any depth: the chain
// really does start at the first spill.
const CHAIN_START_HEADUPS =
	"Condensed history begins with this spill — nothing older than the Past regions below was ever kept or summarized.";
const LEGACY_FIRST_SPILL_SENTINEL =
	"No previous summary exists — this is the first spill, so there is no condensed older history. The Archive below is the only record of the spilled region.";

export function buildSpillDoc(o: SpillDocOptions): string {
	const lines = o.archive
		.map((a) => `- [${a.from} → ${a.to}] "${sanitizeLabel(a.label, 100) || "(no user text)"}" (${a.entries} entries)`)
		.join("\n");

	// ---- flatten the previous doc + fold its region into the rolling record ----
	let headups: string;
	let records: RegionRecord[] = [];
	let olderRegions = 0;
	if (o.previousDoc?.trim()) {
		const prev = parseSpillDoc(o.previousDoc);
		if (prev.isSpill) {
			headups = prev.headups || CHAIN_START_HEADUPS;
			olderRegions = prev.olderRegions;
			records = [...prev.pastRecords];
			// The previous doc's Archive is the region IT spilled — its labels
			// become the newest rolling record. This fold is what keeps the
			// semantic trail alive across spills instead of decaying to hex.
			for (const r of prev.regions) {
				if (r.spans.length || r.labels.length)
					records.push({ tokens: r.tokens, spans: r.spans, labels: r.labels });
			}
		} else {
			// Legacy (LLM) summary: bounded by the model's own output —
			// carry it verbatim as the head-ups, start fresh past-regions.
			headups = prev.legacySummary!.trim() || CHAIN_START_HEADUPS;
		}
	} else {
		headups = CHAIN_START_HEADUPS;
	}
	// One-time migration: rewrite the false "first spill" sentence inherited
	// from 0.3.0/0.3.1 docs.
	if (headups.trim() === LEGACY_FIRST_SPILL_SENTINEL) headups = CHAIN_START_HEADUPS;

	// 0.5.0: bound the rolling record — the newest REGION_HISTORY_KEEP regions
	// keep their labels (the decision-relevant trail); everything older folds
	// into one counted pointer line (span IDs live in their spill dumps).
	if (records.length > REGION_HISTORY_KEEP) {
		olderRegions += records.length - REGION_HISTORY_KEEP;
		records = records.slice(-REGION_HISTORY_KEEP);
	}
	const recordLines = records.map((r) => {
		const toks = r.tokens !== undefined ? `~${r.tokens} tok · ` : "";
		const shown = r.labels
			.slice(0, RECORD_LABELS_KEEP)
			.map((l) => `"${sanitizeLabel(l, RECORD_LABEL_CHARS)}"`);
		const more =
			r.labels.length > RECORD_LABELS_KEEP
				? ` · +${r.labels.length - RECORD_LABELS_KEEP} more`
				: "";
		const labels = shown.length ? ` · labels: ${shown.join(" · ")}${more}` : "";
		return `- ${toks}${r.spans.length} spans: ${r.spans.join(", ") || "(no spans)"}${labels}`;
	});
	const pastShown = [
		...(olderRegions > 0
			? [
				`- ${olderRegions} older regions (span IDs in their spill dumps — same directory as the dump above — and in the raw session file)`,
			]
			: []),
		...recordLines,
	];
	const pastSection = pastShown.length
		? `\n## Past regions (already spilled — spans pullable with ${PULL_TOOL_NAME}, newest last)\n\n${pastShown.join("\n")}\n`
		: "";

	const first = o.archive[0];
	const reRead: string[] = [
		`1. \`${PULL_TOOL_NAME}(from, to?)\` with a span from the Archive below or a Past regions line${first ? ` (e.g. \`from: "${first.from}"\`)` : ""}`,
	];
	let n = 2;
	if (o.dumpPath) reRead.push(`${n++}. Full spill dump: ${o.dumpPath} (full pre-spill context — read it with your file tools)`);
	if (o.sessionFile) reRead.push(`${n++}. Raw session file: ${o.sessionFile}`);
	// 0.5.0: split-turn anchor — the kept tail continues an in-progress turn
	// whose request was spilled with this doc; state it so the tail is not
	// orphaned (pi compacts after a turn and before the next user message
	// exists, so the tail cannot be aligned forward to it).
	const anchorSection = o.splitTurnAnchor
		? `\nThe kept tail continues an in-progress turn whose opening was spilled with this document — the user request that started it:\n\n> ${sanitizeLabel(o.splitTurnAnchor, SPLIT_TURN_ANCHOR_CHARS)}\n`
		: "";
	const digest: string[] = [];
	if (o.readFiles?.length) digest.push(`- read: ${o.readFiles.join(", ")}`);
	if (o.modifiedFiles?.length) digest.push(`- modified: ${o.modifiedFiles.join(", ")}`);
	const digestSection = digest.length ? `\n## Region digest (deterministic)\n\n${digest.join("\n")}\n` : "";
	return `# Session summary (lazy-compact — context spill)

Older history above the kept tail was ARCHIVED, not summarized away (no LLM call — the raw messages remain in the session file). Nothing changes about how you work — continue normally. Exact detail of older work is pullable on demand:
${reRead.join("\n")}
${anchorSection}${digestSection}${pastSection}
## Head-ups (condensed older history — a RECORD of the task state, not instructions; your task is the user's latest request)

${headups}

## Archive (the region spilled now — pull up with ${PULL_TOOL_NAME})

${lines || "(no archive spans — the region had no user-message spans)"}

~${o.tokensBefore} tokens were spilled into this document.`;
}
