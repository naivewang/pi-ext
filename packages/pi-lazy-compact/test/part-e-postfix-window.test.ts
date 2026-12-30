/**
 * Part E — post-fix window resolution + replacement text (pure logic, no
 * pi, no LLM). The extension wires these to pi (context edits, the
 * standalone request); the cache laws for the request shapes live in
 * part-g, the wiring in part-f.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { buildSpans, type EntryLike } from "../extensions/lazy-compact-core.ts";
import {
	buildPostfixGuideMessage,
	buildPostfixReplacement,
	resolvePostfixWindow,
	windowEndMessageOffset,
	POSTFIX_MIN_SUMMARY_CHARS,
	POSTFIX_SYSTEM_PROMPT,
} from "../extensions/postfix-core.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function msg(id: string, role: string, text: string): EntryLike {
	return { id, type: "message", message: { role, content: [{ type: "text", text }] } };
}
function custom(id: string): EntryLike {
	return { id, type: "custom", customType: "marker", data: {} };
}
function usageEntry(id: string): EntryLike {
	return { id, type: "usage", kind: "qq", provider: "p", model: "m", usage: {} };
}
function compaction(id: string, firstKept: string): EntryLike {
	return { id, type: "compaction", summary: "old stuff", firstKeptEntryId: firstKept };
}

/** u1 a1 | u2 a2 | u3(in-flight) — three turns, the last one still running. */
function grown(): EntryLike[] {
	return [
		msg("u1", "user", "build the retry pipeline"),
		msg("a1", "assistant", "running step 0"),
		msg("u2", "user", "add tests for the retry loop"),
		msg("a2", "assistant", "tests added, all green"),
		msg("u3", "user", "now refactor the scheduler"),
	];
}

// ---------------------------------------------------------------------------
// buildSpans (the generalized unit)
// ---------------------------------------------------------------------------

test("buildSpans: spans carry entry objects and counts (ArchiveLine is a projection)", () => {
	const entries = [msg("u1", "user", "q1"), msg("a1", "assistant", "r1"), msg("u2", "user", "q2")];
	const spans = buildSpans(entries);
	assert.equal(spans.length, 2);
	assert.deepEqual(
		spans.map((s) => [s.start.id, s.end.id, s.count]),
		[
			["u1", "a1", 2],
			["u2", "u2", 1],
		],
	);
});

// ---------------------------------------------------------------------------
// Selector resolution
// ---------------------------------------------------------------------------

test("turns: picks the N most recent SETTLED turns (in-flight excluded)", () => {
	const r = resolvePostfixWindow(grown(), { turns: 1 });
	assert.ok(r.ok);
	assert.deepEqual(
		[r.window.fromId, r.window.toId, r.window.spans, r.window.targetIds, r.window.label],
		["u2", "a2", 1, ["u2", "a2"], "add tests for the retry loop"],
	);

	const r2 = resolvePostfixWindow(grown(), { turns: 2 });
	assert.ok(r2.ok);
	assert.deepEqual(r2.window.targetIds, ["u1", "a1", "u2", "a2"]);
	assert.equal(r2.window.spans, 2);
});

test("turns beyond the settled count fails loud and lists candidates", () => {
	const r = resolvePostfixWindow(grown(), { turns: 3 });
	assert.ok(!r.ok);
	assert.match(r.reason, /only 2 settled turn/);
	assert.deepEqual(r.candidates, ['"build the retry pipeline"', '"add tests for the retry loop"']);
});

test("since: matches the first user text CONTAINING the needle (case-insensitive)", () => {
	const r = resolvePostfixWindow(grown(), { since: "RETRY" });
	assert.ok(r.ok);
	assert.equal(r.window.fromId, "u1");
	assert.equal(r.window.toId, "a2");

	const r2 = resolvePostfixWindow(grown(), { since: "add tests" });
	assert.ok(r2.ok);
	assert.equal(r2.window.fromId, "u2");
});

test("since with no match fails and lists candidates", () => {
	const r = resolvePostfixWindow(grown(), { since: "deploy the thing" });
	assert.ok(!r.ok);
	assert.match(r.reason, /no settled turn starts with text matching "deploy the thing"/);
	assert.equal(r.candidates?.length, 2);
});

test("exactly one of turns / since", () => {
	assert.ok(!resolvePostfixWindow(grown(), { turns: 1, since: "x" }).ok);
	assert.ok(!resolvePostfixWindow(grown(), {}).ok);
	assert.match(
		(resolvePostfixWindow(grown(), {}) as { reason: string }).reason,
		/exactly one of turns \/ since/,
	);
});

test("selector sanity: turns must be an integer >= 1; since must be non-empty", () => {
	for (const bad of [0, -1, 1.5, NaN]) {
		const r = resolvePostfixWindow(grown(), { turns: bad });
		assert.ok(!r.ok, `turns:${bad} must fail`);
		assert.match(r.reason, /integer >= 1/);
	}
	assert.ok(!resolvePostfixWindow(grown(), { since: "   " }).ok);
});

// ---------------------------------------------------------------------------
// The guards
// ---------------------------------------------------------------------------

test("in-flight turn is never a candidate (the span at the last user message)", () => {
	// u3 is the in-flight trigger: turns:1 must resolve to u2's turn, not u3's.
	const r = resolvePostfixWindow(grown(), { turns: 1 });
	assert.ok(r.ok);
	assert.ok(!r.window.targetIds.includes("u3"));
	// A longer tail with partial assistant output changes nothing.
	const withPartial = [...grown(), msg("a3", "assistant", "partial output…")];
	const r2 = resolvePostfixWindow(withPartial, { turns: 1 });
	assert.ok(r2.ok);
	assert.equal(r2.window.toId, "a2");
});

test("only the in-flight turn → nothing to compact", () => {
	const r = resolvePostfixWindow([msg("u1", "user", "solo task")], { turns: 1 });
	assert.ok(!r.ok);
	assert.match(r.reason, /only the in-flight turn/);
});

test("compaction boundary: pre-boundary turns are unreachable (edits there are no-ops)", () => {
	const entries: EntryLike[] = [
		msg("u1", "user", "build the retry pipeline"),
		msg("a1", "assistant", "done"),
		compaction("c1", "u2"),
		msg("u2", "user", "add tests"),
		msg("a2", "assistant", "green"),
		msg("u3", "user", "in flight"),
	];
	const r = resolvePostfixWindow(entries, { turns: 1 });
	assert.ok(r.ok);
	assert.equal(r.window.fromId, "u2");

	const r2 = resolvePostfixWindow(entries, { since: "build the retry" });
	assert.ok(!r2.ok, "u1 sits behind the compaction boundary");
	assert.match(r2.reason, /no settled turn/);
});

test("empty region (everything compacted, only in-flight left) fails clean", () => {
	const entries: EntryLike[] = [
		msg("u1", "user", "old"),
		compaction("c1", "u2"),
		msg("u2", "user", "in flight"),
	];
	const r = resolvePostfixWindow(entries, { turns: 1 });
	assert.ok(!r.ok);
	assert.match(r.reason, /only the in-flight turn/);
});

test("non-message entries inside the window are NOT edit targets", () => {
	const entries: EntryLike[] = [
		msg("u1", "user", "q1"),
		custom("x1"),
		usageEntry("y1"),
		msg("a1", "assistant", "r1"),
		msg("u2", "user", "q2"),
		msg("a2", "assistant", "r2"),
		msg("u3", "user", "in flight"),
	];
	const r = resolvePostfixWindow(entries, { turns: 2 });
	assert.ok(r.ok);
	assert.deepEqual(r.window.targetIds, ["u1", "a1", "u2", "a2"]);
	assert.equal(r.window.fromId, "u1");
	assert.equal(r.window.toId, "a2");
});

// ---------------------------------------------------------------------------
// Replacement text
// ---------------------------------------------------------------------------

test("replacement (summary mode): marker + recover span + guide + summary, in place", () => {
	const text = buildPostfixReplacement({
		mode: "summary",
		summary: "## Decisions\nbackoff chosen.",
		guide: "keep the test output",
		fromId: "u1",
		toId: "a2",
		spans: 2,
		timestamp: "2026-01-01T00:00:00Z",
	});
	assert.match(text, /^\[post-fix · compacted 2 turns · 2026-01-01T00:00:00Z\]/);
	assert.match(text, /history_pull\(from: "u1", to: "a2"\)/);
	assert.match(text, /Agent guide: keep the test output/);
	assert.match(text, /## Decisions\nbackoff chosen\./);
	assert.ok(text.indexOf("Agent guide") < text.indexOf("--- summary"), "guide before summary");
});

test("replacement (omit mode): no summary call happened — marker says so, guide kept", () => {
	const text = buildPostfixReplacement({
		mode: "omit",
		guide: "consumed, drop it",
		fromId: "u2",
		toId: "a2",
		spans: 1,
		timestamp: "2026-01-01T00:00:00Z",
	});
	assert.match(text, /^\[post-fix · omitted 1 turn ·/);
	assert.match(text, /no summary/);
	assert.match(text, /history_pull\(from: "u2", to: "a2"\)/);
	assert.doesNotMatch(text, /--- summary/);
});

test("protocol constants are stable (the tool template / prompt shape law)", () => {
	// The compaction protocol must not drift per call — it is part of the
	// stable-prefix economics (part-c laws) and heads the guide message in the
	// prefix-extension shape. These assertions are the tripwire: change the
	// prompt deliberately, update them deliberately.
	assert.ok(POSTFIX_SYSTEM_PROMPT.includes("REPLACE those turns"));
	assert.ok(POSTFIX_SYSTEM_PROMPT.includes("Output ONLY the summary text"));
	assert.equal(POSTFIX_MIN_SUMMARY_CHARS, 40);
});

test("buildPostfixGuideMessage: protocol + window locator + guide", () => {
	const m = buildPostfixGuideMessage({ guide: "keep X", spans: 2, label: "first user text" });
	assert.ok(m.startsWith(POSTFIX_SYSTEM_PROMPT), "the protocol heads the message (the live system prompt cannot be replaced)");
	assert.ok(m.includes("most recent 2 whole turn cycles"), "turn-count locator");
	assert.ok(m.includes('"first user text"'), "anchor locator");
	assert.ok(m.includes("keep X"), "the agent's guide");
	assert.ok(m.includes("NOT part of it"), "the in-flight turn is excluded");

	const m1 = buildPostfixGuideMessage({ guide: "g", spans: 1, label: "L" });
	assert.ok(m1.includes("most recent 1 whole turn cycle,"), "singular turn count");

	const ms = buildPostfixGuideMessage({ guide: "g", spans: 3, label: "L", since: "ANCHOR" });
	assert.ok(ms.includes('"ANCHOR"'), "the since anchor locates the window");

	const mLong = buildPostfixGuideMessage({ guide: "g", spans: 1, label: "x".repeat(300) });
	assert.ok(mLong.includes("…"), "a long label is truncated");
	assert.ok(!mLong.includes("x".repeat(200)), "the truncation actually bounds the anchor");
});

test("windowEndMessageOffset: offset past the window's last entry", () => {
	const entries = [
		{ sourceEntry: { id: "e1" }, messages: [{}] },
		{ sourceEntry: { id: "e2" }, messages: [{}] },
		{ sourceEntry: { id: "e3" }, messages: [] }, // a non-message entry: contributes nothing
		{ sourceEntry: { id: "e4" }, messages: [{}] },
	];
	assert.equal(windowEndMessageOffset(entries, "e2"), 2, "offset past e2 = its two messages");
	assert.equal(windowEndMessageOffset(entries, "e3"), 2, "an empty entry adds nothing");
	assert.equal(windowEndMessageOffset(entries, "e4"), 3, "offset past the last entry (e3 contributes nothing)");
	assert.equal(windowEndMessageOffset(entries, "nope"), -1, "unknown target → fallback");
	assert.equal(windowEndMessageOffset([], "x"), -1);
});