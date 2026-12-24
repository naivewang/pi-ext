/**
 * Part H — 0.5.0 spill-memory unit tests (pure logic, no pi, no LLM):
 *
 *  - the rolling region history: the previous doc's Archive labels fold
 *    forward into bounded "Past regions" records instead of decaying to hex
 *    span ids (the memory collapse that made deep-spilled sessions unable
 *    to make the next decision);
 *  - split-turn tail resolution: pi compacts AFTER a turn and BEFORE the
 *    next user message exists, so the forward scan can never find the
 *    anchor — small prefixes move the cut back to the turn start, large
 *    ones carry the request into the doc, leading aborted spirals are
 *    skipped;
 *  - label sanitizing (single-line, separator-safe);
 *  - the post-spill degeneration canary signatures (aborted spirals,
 *    stalled loops, mega-thinking) — field evidence: session 01a1c32a.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
	REGION_HISTORY_KEEP,
	buildArchiveIndex,
	buildSpillDoc,
	detectDegeneration,
	parseSpillDoc,
	resolveTailStart,
	sanitizeLabel,
	type EntryLike,
} from "../extensions/lazy-compact-core.ts";

function msg(id: string, role: string, content: unknown, extra: Record<string, unknown> = {}): EntryLike {
	return { id, type: "message", message: { role, content }, ...extra } as EntryLike;
}

function thinkingEntry(id: string, chars: number, stopReason: string): EntryLike {
	return msg(id, "assistant", [{ type: "thinking", thinking: "t".repeat(chars) }], { stopReason });
}

function pastSectionOf(doc: string): string {
	return doc.slice(doc.indexOf("## Past regions"), doc.indexOf("## Head-ups"));
}

// ---------------------------------------------------------------------------
// Rolling region history (the memory-collapse fix)
// ---------------------------------------------------------------------------

test("labels fold forward: the previous doc's Archive becomes the newest rolling record", () => {
	const doc1 = buildSpillDoc({
		archive: [{ from: "a1", to: "a9", label: "first task", entries: 9 }],
		tokensBefore: 1000,
	});
	const doc2 = buildSpillDoc({
		previousDoc: doc1,
		archive: [{ from: "b1", to: "b9", label: "second task", entries: 9 }],
		tokensBefore: 2000,
	});
	const doc3 = buildSpillDoc({
		previousDoc: doc2,
		archive: [{ from: "c1", to: "c9", label: "third task", entries: 9 }],
		tokensBefore: 3000,
	});
	const past = pastSectionOf(doc3);
	// the semantic trail survives: both older regions keep their labels + spans
	assert.match(past, /labels: "first task"/);
	assert.match(past, /labels: "second task"/);
	assert.match(past, /a1→a9/);
	assert.match(past, /b1→b9/);
	// the current region's labels are in the Archive, not yet in Past regions
	const arch = doc3.slice(doc3.indexOf("## Archive"));
	assert.match(arch, /"third task"/);
	assert.doesNotMatch(past, /"third task"/);
	// no nesting, sentinel stays true
	assert.equal((doc3.match(/# Session summary/g) || []).length, 1);
	assert.match(doc3, /Condensed history begins with this spill/);
});

test("records are bounded: the 5 newest keep labels, older fold to a pointer", () => {
	let doc: string | undefined;
	for (let i = 1; i <= 8; i++) {
		doc = buildSpillDoc({
			previousDoc: doc,
			archive: [{ from: `e${i}`, to: `e${i + 9}`, label: `task ${i}`, entries: 10 }],
			tokensBefore: 100000 + i,
		});
		assert.equal((doc.match(/# Session summary/g) || []).length, 1, "no nesting at step " + i);
	}
	// at doc8: regions 1..7 are past; 5 kept (tasks 3..7), 2 folded
	const past = pastSectionOf(doc!);
	assert.match(past, /- 2 older regions \(span IDs in their spill dumps/);
	assert.match(past, /labels: "task 3"/);
	assert.match(past, /labels: "task 7"/);
	assert.doesNotMatch(past, /labels: "task 1"/);
	assert.doesNotMatch(past, /labels: "task 2"/);
	// bounded size: 8 spills of labeled records stay small
	assert.ok(doc!.length < 4000, `doc grew to ${doc!.length} chars`);
	assert.equal(REGION_HISTORY_KEEP, 5);
});

test("old hex-only Past regions lines migrate into records (spans kept, no labels)", () => {
	const oldDoc = [
		"# Session summary (lazy-compact — context spill)",
		"",
		"## Head-ups",
		"",
		"Condensed history begins with this spill — nothing older than the Past regions below was ever kept or summarized.",
		"",
		"## Past regions (already spilled — spans still pullable)",
		"",
		"- ~500000 tokens spilled: x1→x2, y3→y4",
		"- 7 older regions (span IDs in their spill dumps — same directory as the dump above — and in the raw session file)",
		"",
		"## Archive (the region spilled now — pull up with history_pull)",
		"",
		'- [p1 → p9] "prev region task" (9 entries)',
		"",
		"~600000 tokens were spilled into this document.",
	].join("\n");
	const doc = buildSpillDoc({
		previousDoc: oldDoc,
		archive: [{ from: "n1", to: "n9", label: "new task", entries: 9 }],
		tokensBefore: 700000,
	});
	const past = pastSectionOf(doc);
	// the pointer count carries over
	assert.match(past, /- 7 older regions/);
	// the old hex line became a record (new format, spans intact, no labels)
	assert.match(past, /~500000 tok · 2 spans: x1→x2, y3→y4(?! · labels)/);
	// the previous doc's Archive folded in WITH its label
	assert.match(past, /~600000 tok · 1 spans: p1→p9 · labels: "prev region task"/);
});

test("record label cap: 4 labels shown, the rest counted", () => {
	const archive7 = Array.from({ length: 7 }, (_, i) => ({
		from: `s${i}`,
		to: `s${i}`,
		label: `task ${i}`,
		entries: 1,
	}));
	const doc1 = buildSpillDoc({ archive: archive7, tokensBefore: 1000 });
	const doc2 = buildSpillDoc({
		previousDoc: doc1,
		archive: [{ from: "z1", to: "z2", label: "new", entries: 2 }],
		tokensBefore: 2000,
	});
	const past = pastSectionOf(doc2);
	assert.match(past, /labels: "task 0" · "task 1" · "task 2" · "task 3" · \+3 more/);
});

test("sanitizeLabel: single-line, quote/separator-safe, capped", () => {
	assert.equal(sanitizeLabel("line one\nline two\ttabbed", 100), "line one line two tabbed");
	assert.equal(sanitizeLabel('say "hi" · ok', 100), "say 'hi' • ok");
	assert.equal(sanitizeLabel("x".repeat(200), 80).length, 80);
});

test("buildArchiveIndex: multi-line user text becomes a single-line label", () => {
	const idx = buildArchiveIndex([
		{
			id: "u1",
			type: "message",
			message: { role: "user", content: [{ type: "text", text: "deploy complete:\n- ✅ done" }] },
		},
		{ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
	] as EntryLike[]);
	assert.equal(idx.length, 1);
	assert.equal(idx[0].label, "deploy complete: - ✅ done");
	// and the rendered archive line stays one line per span
	const doc = buildSpillDoc({ archive: idx, tokensBefore: 10 });
	const archLines = doc.slice(doc.indexOf("## Archive")).split("\n").filter((l) => l.startsWith("- ["));
	assert.equal(archLines.length, 1);
});

// ---------------------------------------------------------------------------
// Split-turn tail resolution (the orphaned-tail fix)
// ---------------------------------------------------------------------------

const smallTurn = (): EntryLike[] => [
	msg("u1", "user", "the big request"),
	msg("a1", "assistant", [
		{ type: "thinking", thinking: "x".repeat(100) },
		{ type: "text", text: "working" },
	]),
	msg("t1", "toolResult", "result"),
	msg("a2", "assistant", "continued"), // pi's cut landed here, mid-turn
];

test("forward alignment still wins (the cheap case)", () => {
	const entries: EntryLike[] = [
		msg("u1", "user", "first"),
		msg("a1", "assistant", "working"),
		msg("u2", "user", "second"), // within scan range
	];
	const r = resolveTailStart(entries, "a1", { isSplitTurn: true, splitTurnRequest: "the request" });
	assert.equal(r.firstKeptEntryId, "u2");
	assert.equal(r.anchor, undefined);
	assert.equal(r.movedToTurnStart, false);
});

test("small split-turn prefix moves the cut back to the turn start", () => {
	const r = resolveTailStart(smallTurn(), "a2", {
		isSplitTurn: true,
		splitTurnRequest: "the big request",
	});
	assert.equal(r.firstKeptEntryId, "u1");
	assert.equal(r.movedToTurnStart, true);
	assert.equal(r.anchor, undefined);
});

test("large split-turn prefix keeps the cut and anchors the request", () => {
	const entries: EntryLike[] = [
		msg("u1", "user", "the big request"),
		msg("a1", "assistant", [{ type: "thinking", thinking: "x".repeat(30000) }]),
		msg("a2", "assistant", "continued"),
	];
	const r = resolveTailStart(entries, "a2", {
		isSplitTurn: true,
		splitTurnRequest: "the big request\nwith more detail",
	});
	assert.equal(r.firstKeptEntryId, "a2"); // cut unchanged — moving would blow the budget
	assert.equal(r.movedToTurnStart, false);
	assert.equal(r.anchor, "the big request with more detail"); // sanitized, single-line
});

test("large prefix without request text → no anchor, cut stays", () => {
	const entries: EntryLike[] = [
		msg("u1", "user", "r"),
		msg("a1", "assistant", [{ type: "thinking", thinking: "x".repeat(30000) }]),
		msg("a2", "assistant", "continued"),
	];
	const r = resolveTailStart(entries, "a2", { isSplitTurn: true });
	assert.equal(r.firstKeptEntryId, "a2");
	assert.equal(r.anchor, undefined);
});

test("not a split turn → untouched", () => {
	const r = resolveTailStart(smallTurn(), "a2", { isSplitTurn: false });
	assert.equal(r.firstKeptEntryId, "a2");
	assert.equal(r.anchor, undefined);
	assert.equal(r.movedToTurnStart, false);
});

test("turn start missing from the branch (resumed mid-turn) → anchor, no move", () => {
	const entries: EntryLike[] = [
		msg("a0", "assistant", "resumed work"),
		msg("a2", "assistant", "continued"),
	];
	const r = resolveTailStart(entries, "a2", { isSplitTurn: true, splitTurnRequest: "the request" });
	assert.equal(r.firstKeptEntryId, "a2");
	assert.equal(r.anchor, "the request");
});

test("unknown cut id → identity, never invents a boundary or anchor", () => {
	const r = resolveTailStart([msg("u1", "user", "r")], "nope", {
		isSplitTurn: true,
		splitTurnRequest: "req",
	});
	assert.equal(r.firstKeptEntryId, "nope");
	assert.equal(r.anchor, undefined);
});

test("doc renders the anchor when provided, and nothing when not", () => {
	const doc = buildSpillDoc({
		archive: [{ from: "a1", to: "a2", label: "x", entries: 2 }],
		tokensBefore: 100,
		splitTurnAnchor: "the request that was split",
	});
	assert.match(doc, /The kept tail continues an in-progress turn whose opening was spilled with this document — the user request that started it:\n\n> the request that was split/);
	const doc2 = buildSpillDoc({
		archive: [{ from: "a1", to: "a2", label: "x", entries: 2 }],
		tokensBefore: 100,
	});
	assert.doesNotMatch(doc2, /continues an in-progress turn/);
});

// ---------------------------------------------------------------------------
// Leading aborted-spiral skip (the context-poison fix)
// ---------------------------------------------------------------------------

test("leading aborted spiral is skipped", () => {
	const entries: EntryLike[] = [
		msg("u1", "user", "request"),
		thinkingEntry("sp1", 12000, "aborted"),
		msg("a2", "assistant", "healthy"),
	];
	const r = resolveTailStart(entries, "sp1", {});
	assert.equal(r.firstKeptEntryId, "a2");
	assert.equal(r.skippedSpiral, "sp1");
});

test("consecutive spirals all skip", () => {
	const entries: EntryLike[] = [
		msg("u1", "user", "r"),
		thinkingEntry("s1", 9000, "aborted"),
		thinkingEntry("s2", 9000, "aborted"),
		msg("a3", "assistant", "ok"),
	];
	const r = resolveTailStart(entries, "s1", {});
	assert.equal(r.firstKeptEntryId, "a3");
	assert.equal(r.skippedSpiral, "s1");
});

test("the last entry stays even when it is a spiral (never empty the tail)", () => {
	const entries: EntryLike[] = [msg("u1", "user", "r"), thinkingEntry("sp1", 12000, "aborted")];
	const r = resolveTailStart(entries, "sp1", {});
	assert.equal(r.firstKeptEntryId, "sp1");
	assert.equal(r.skippedSpiral, undefined);
});

test("a small aborted turn is NOT skipped (signal, not poison)", () => {
	const entries: EntryLike[] = [
		msg("u1", "user", "r"),
		thinkingEntry("sp1", 500, "aborted"),
		msg("a2", "assistant", "x"),
	];
	const r = resolveTailStart(entries, "sp1", {});
	assert.equal(r.firstKeptEntryId, "sp1");
	assert.equal(r.skippedSpiral, undefined);
});

test("a NON-aborted huge turn is NOT skipped (it completed)", () => {
	const entries: EntryLike[] = [
		msg("u1", "user", "r"),
		thinkingEntry("s1", 50000, "stop"),
		msg("a2", "assistant", "x"),
	];
	const r = resolveTailStart(entries, "s1", {});
	assert.equal(r.firstKeptEntryId, "s1");
});

// ---------------------------------------------------------------------------
// Post-spill degeneration canary (the self-report-proof fix)
// ---------------------------------------------------------------------------

test("canary: aborted spiral signature", () => {
	const entries: EntryLike[] = [msg("u1", "user", "r"), thinkingEntry("s1", 10000, "aborted")];
	const sig = detectDegeneration(entries);
	assert.equal(sig?.kind, "aborted-spiral");
	assert.equal(sig?.entryId, "s1");
	assert.equal(sig?.thinkingChars, 10000);
});

test("canary: stalled loop — huge thinking, stop=stop, no tool call", () => {
	const entries: EntryLike[] = [msg("u1", "user", "r"), thinkingEntry("s1", 30000, "stop")];
	const sig = detectDegeneration(entries);
	assert.equal(sig?.kind, "stalled-loop");
	assert.equal(sig?.entryId, "s1");
});

test("canary: heavy thinking WITH a tool call is working, not degenerate", () => {
	const entries: EntryLike[] = [
		msg("u1", "user", "r"),
		msg(
			"s1",
			"assistant",
			[{ type: "thinking", thinking: "x".repeat(30000) }, { type: "toolCall", name: "bash", arguments: {} }],
			{ stopReason: "toolUse" },
		),
	];
	assert.equal(detectDegeneration(entries), null);
});

test("canary: mega-thinking is caught regardless of stop reason", () => {
	const entries: EntryLike[] = [
		msg("u1", "user", "r"),
		msg(
			"s1",
			"assistant",
			[{ type: "thinking", thinking: "x".repeat(70000) }, { type: "toolCall", name: "bash", arguments: {} }],
			{ stopReason: "toolUse" },
		),
	];
	const sig = detectDegeneration(entries);
	assert.equal(sig?.kind, "mega-thinking");
});

test("canary: afterEntryId filters pre-compaction turns", () => {
	const entries: EntryLike[] = [
		thinkingEntry("old1", 30000, "stop"), // pre-compaction: must be ignored
		{ id: "comp1", type: "compaction" } as EntryLike,
		msg("u1", "user", "r"),
		msg("a1", "assistant", [{ type: "text", text: "fine" }], { stopReason: "stop" }),
	];
	assert.equal(detectDegeneration(entries, "comp1"), null);
	assert.equal(detectDegeneration(entries)?.kind, "stalled-loop"); // unfiltered: caught
});

test("canary: no assistant turns → null", () => {
	assert.equal(detectDegeneration([msg("u1", "user", "r")]), null);
	assert.equal(detectDegeneration([]), null);
});

test("canary: stopReason on the message (not the entry) is also read", () => {
	const entries: EntryLike[] = [
		{
			id: "s1",
			type: "message",
			message: {
				role: "assistant",
				stopReason: "aborted",
				content: [{ type: "thinking", thinking: "x".repeat(10000) }],
			},
		} as EntryLike,
	];
	assert.equal(detectDegeneration(entries)?.kind, "aborted-spiral");
});

// 0.5.1 — harness-repaired turns are append-only tombstones, not live
// degeneration: the canary must not re-flag a turn pi-turnbreakfix (or pi's
// own overflow recovery) already omitted from the model's context.

test("canary: a turn the harness repaired (context_edit target) is not flagged", () => {
	// pi-turnbreakfix repair shape: truncated thinking omitted from context,
	// summary delivered as a custom message, turn continued.
	const entries: EntryLike[] = [
		msg("u1", "user", "r"),
		thinkingEntry("s1", 56000, "length"),
		{ id: "e1", type: "context_edit", targetId: "s1", replacement: null } as EntryLike,
		msg("u2", "custom", [{ type: "text", text: "your last thinking is too long..." }]),
		msg("a2", "assistant", [{ type: "text", text: "continued fine" }], { stopReason: "stop" }),
	];
	assert.equal(detectDegeneration(entries), null);
});

test("canary: an unrepaired truncated turn is still flagged (no regression)", () => {
	const entries: EntryLike[] = [msg("u1", "user", "r"), thinkingEntry("s1", 56000, "length")];
	const sig = detectDegeneration(entries);
	assert.equal(sig?.kind, "stalled-loop");
	assert.equal(sig?.entryId, "s1");
	assert.equal(sig?.stopReason, "length");
});

test("canary: content-replacement edits also count as repaired", () => {
	const entries: EntryLike[] = [
		thinkingEntry("s1", 30000, "length"),
		{
			id: "e1",
			type: "context_edit",
			targetId: "s1",
			replacement: { content: [{ type: "text", text: "x" }] },
		} as EntryLike,
	];
	assert.equal(detectDegeneration(entries), null);
});

test("canary: repaired mega-thinking is skipped too", () => {
	const entries: EntryLike[] = [
		thinkingEntry("s1", 70000, "length"),
		{ id: "e1", type: "context_edit", targetId: "s1", replacement: null } as EntryLike,
	];
	assert.equal(detectDegeneration(entries), null);
	// Without the repair tombstone, the same turn is caught.
	assert.equal(detectDegeneration(entries.slice(0, 1))?.kind, "mega-thinking");
});

test("canary: context edits targeting other entries do not shield a degenerate turn", () => {
	const entries: EntryLike[] = [
		msg("u1", "user", "r"),
		{ id: "e0", type: "context_edit", targetId: "u1", replacement: null } as EntryLike,
		thinkingEntry("s1", 30000, "stop"),
	];
	const sig = detectDegeneration(entries);
	assert.equal(sig?.kind, "stalled-loop");
	assert.equal(sig?.entryId, "s1");
});

// ---------------------------------------------------------------------------
// Round-trip: parse(build(x)) keeps the rolling record stable
// ---------------------------------------------------------------------------

test("round-trip: a built doc re-parses into the same records (no drift)", () => {
	let doc: string | undefined;
	for (let i = 1; i <= 4; i++) {
		doc = buildSpillDoc({
			previousDoc: doc,
			archive: [{ from: `a${i}`, to: `b${i}`, label: `task ${i}`, entries: 3 }],
			tokensBefore: 5000 + i,
		});
		const p = parseSpillDoc(doc!);
		assert.equal(p.isSpill, true);
		const expected = i - 1; // regions 1..i-1 are past
		assert.equal(
			p.pastRecords.length,
			Math.min(expected, REGION_HISTORY_KEEP),
			`step ${i}: ${p.pastRecords.length} past records`,
		);
		assert.equal(p.olderRegions, Math.max(0, expected - REGION_HISTORY_KEEP));
		// labels survive the round trip verbatim
		for (const r of p.pastRecords) {
			assert.ok(r.labels.length > 0, "record kept its labels");
		}
	}
});