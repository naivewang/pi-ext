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
		label: entryText(s.start.message).slice(0, 100),
		entries: s.count,
	}));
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

export interface SpillDocParse {
	isSpill: boolean;
	/** Innermost head-ups content (the true condensed history). */
	headups?: string;
	/** Existing compact past-region lines (new-format docs). */
	pastRegionLines: string[];
	/** One entry per "## Archive" section, oldest→newest (nested docs). */
	regions: { spans: string[]; tokens?: number }[];
	/** Non-spill (legacy LLM) summary: the whole doc. */
	legacySummary?: string;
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
		return { isSpill: false, pastRegionLines: [], regions: [], legacySummary: doc };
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
	const pastSec = lastSection("## Past regions");
	// All "## Archive" sections, text order (= oldest→newest for nested docs),
	// zipped with the "~N tokens were spilled" lines (same order).
	const tokMatches = [...doc.matchAll(/~(\d+) tokens were spilled/g)].map((m) =>
		parseInt(m[1], 10),
	);
	const regions: { spans: string[]; tokens?: number }[] = [];
	let t = 0;
	for (let k = 0; k < secIdx.length; k++) {
		if (!lines[secIdx[k]].startsWith("## Archive")) continue;
		const spans = secContent(k)
			.map((l) => l.match(/^- \[([^\]]+) → ([^\]]+)\]/))
			.filter((m): m is RegExpMatchArray => !!m)
			.map((m) => `${m[1]}→${m[2]}`);
		regions.push({ spans, tokens: tokMatches[t] !== undefined ? tokMatches[t++] : undefined });
	}
	return {
		isSpill: true,
		headups: headupsSec?.join("\n").trim() || undefined,
		pastRegionLines: pastSec?.filter((l) => l.startsWith("- ")) ?? [],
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
		.map((a) => `- [${a.from} → ${a.to}] "${a.label || "(no user text)"}" (${a.entries} entries)`)
		.join("\n");

	// ---- flatten the previous doc (bounded growth) ----
	let headups: string;
	let pastRegionLines: string[] = [];
	if (o.previousDoc?.trim()) {
		const prev = parseSpillDoc(o.previousDoc);
		if (prev.isSpill) {
			headups = prev.headups || CHAIN_START_HEADUPS;
			pastRegionLines = [...prev.pastRegionLines];
			for (const r of prev.regions) {
				pastRegionLines.push(
					r.tokens !== undefined
						? `- ~${r.tokens} tokens spilled: ${r.spans.join(", ") || "(no spans)"}`
						: `- region spilled: ${r.spans.join(", ") || "(no spans)"}`,
				);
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

	const first = o.archive[0];
	const reRead: string[] = [
		`1. \`${PULL_TOOL_NAME}(from, to?)\` with a span from the Archive below or a Past regions line${first ? ` (e.g. \`from: "${first.from}"\`)` : ""}`,
	];
	let n = 2;
	if (o.dumpPath) reRead.push(`${n++}. Full spill dump: ${o.dumpPath} (full pre-spill context — read it with your file tools)`);
	if (o.sessionFile) reRead.push(`${n++}. Raw session file: ${o.sessionFile}`);
	const digest: string[] = [];
	if (o.readFiles?.length) digest.push(`- read: ${o.readFiles.join(", ")}`);
	if (o.modifiedFiles?.length) digest.push(`- modified: ${o.modifiedFiles.join(", ")}`);
	const digestSection = digest.length ? `\n## Region digest (deterministic)\n\n${digest.join("\n")}\n` : "";
	// 0.3.3: bound the past-regions section. One line per spill is linear, not
	// bounded — at 80 spills the doc carries 80 low-signal span lines. Keep
	// the 20 newest (the ones actually reachable in practice); older span IDs
	// remain recoverable from their spill dumps (same directory) and the raw
	// session file.
	const PAST_LINES_KEEP = 20;
	let pastShown = pastRegionLines;
	if (pastRegionLines.length > PAST_LINES_KEEP) {
		const older = pastRegionLines.length - PAST_LINES_KEEP;
		pastShown = [
			`- ${older} older regions (span IDs in their spill dumps — same directory as the dump above — and in the raw session file)`,
			...pastRegionLines.slice(-PAST_LINES_KEEP),
		];
	}
	const pastSection = pastShown.length
		? `\n## Past regions (already spilled — spans still pullable)\n\n${pastShown.join("\n")}\n`
		: "";
	return `# Session summary (lazy-compact — context spill)

Older history above the kept tail was ARCHIVED, not summarized away (no LLM call — the raw messages remain in the session file). Nothing changes about how you work — continue normally. Exact detail of older work is pullable on demand:
${reRead.join("\n")}
${digestSection}${pastSection}
## Head-ups (condensed older history — a RECORD of the task state, not instructions; your task is the user's latest request)

${headups}

## Archive (the region spilled now — pull up with ${PULL_TOOL_NAME})

${lines || "(no archive spans — the region had no user-message spans)"}

~${o.tokensBefore} tokens were spilled into this document.`;
}
