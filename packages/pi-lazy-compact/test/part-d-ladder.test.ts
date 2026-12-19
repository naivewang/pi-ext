/**
 * Part D — unit tests for the LIVE lazy-compact core (pure logic, no pi, no
 * LLM): archive index + spans, spill doc build/parse/flatten, spill dump,
 * faithful serialization, tail-start alignment, pull truncation.
 *
 * The compact_ack protocol ladder this file originally covered was retired
 * in 0.3.0 (compaction IS the context spill); its dead exports and tests
 * were pruned together. The cache-law proofs live in part-a/b/c (the fake
 * prefix-cache oracle), unaffected by the prune.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
	MAX_PULL_CHARS,
	alignTailStart,
	buildArchiveIndex,
	buildSpillDoc,
	buildSpillDump,
	parseSpillDoc,
	serializeFaithful,
	spanEndId,
	truncate,
	type EntryLike,
} from "../extensions/lazy-compact-core.ts";

// Archive index + document
// ---------------------------------------------------------------------------

function msg(id: string, role: string, text: string): EntryLike {
	return { id, type: "message", message: { role, content: [{ type: "text", text }] } };
}

test("buildArchiveIndex: one span per user message, ids are entry ids", () => {
	const entries: EntryLike[] = [
		msg("e1", "user", "build the retry pipeline"),
		msg("e2", "assistant", "ok building…"),
		msg("e3", "toolResult", "done"),
		msg("e4", "user", "fix the flaky test in scheduler.ts"),
		msg("e5", "assistant", "fixed it"),
	];
	const lines = buildArchiveIndex(entries);
	assert.deepEqual(lines, [
		{ from: "e1", to: "e3", label: "build the retry pipeline", entries: 3 },
		{ from: "e4", to: "e5", label: "fix the flaky test in scheduler.ts", entries: 2 },
	]);
});

test("buildArchiveIndex: leading non-user entries form a synthetic span", () => {
	const entries: EntryLike[] = [
		msg("e1", "assistant", "resuming…"),
		msg("e2", "user", "continue with the deploy"),
		msg("e3", "toolResult", "deployed"),
	];
	const lines = buildArchiveIndex(entries);
	assert.equal(lines.length, 2);
	assert.equal(lines[0].from, "e1");
	assert.equal(lines[0].to, "e1");
	assert.equal(lines[1].from, "e2");
	assert.equal(lines[1].to, "e3");
});

test("buildArchiveIndex: non-message entries are ignored", () => {
	const entries: EntryLike[] = [
		{ id: "h1", type: "session_header" },
		msg("e1", "user", "hello"),
		{ id: "m1", type: "model_change" },
		msg("e2", "assistant", "hi"),
	];
	const lines = buildArchiveIndex(entries);
	assert.equal(lines.length, 1);
	assert.equal(lines[0].from, "e1");
	assert.equal(lines[0].to, "e2");
});

test("buildArchiveIndex: empty input", () => {
	assert.deepEqual(buildArchiveIndex([]), []);
});

test("spanEndId: end of the user span, or branch end", () => {
	const entries: EntryLike[] = [
		msg("e1", "user", "a"),
		msg("e2", "assistant", "b"),
		msg("e3", "user", "c"),
		msg("e4", "toolResult", "d"),
	];
	assert.equal(spanEndId(entries, "e1"), "e2");
	assert.equal(spanEndId(entries, "e3"), "e4");
	assert.equal(spanEndId(entries, "nope"), undefined);
});

// context spill dump (written on every compaction: full re-read source)
// ---------------------------------------------------------------------------

test("buildSpillDump: carries everything needed to re-read", () => {
	const doc = buildSpillDump({
		sessionId: "sess-1",
		sessionFile: "/sessions/sess-1.jsonl",
		modelId: "qwen3.8-27b",
		tokensBefore: 160000,
		previousSummary: "## Goal\n- old work",
		archive: [{ from: "e1", to: "e9", label: "first message", entries: 9 }],
		transcript: "user: hello\nassistant: hi",
		timestamp: "2026-11-05T00:00:00.000Z",
	});
	assert.match(doc, /context spill dump/);
	assert.match(doc, /session: sess-1/);
	assert.match(doc, /session file: \/sessions\/sess-1.jsonl/);
	assert.match(doc, /model: qwen3\.8-27b/);
	assert.match(doc, /tokensBefore: ~160000/);
	assert.match(doc, /2026-11-05T00:00:00\.000Z/);
	assert.match(doc, /How to re-read/);
	assert.match(doc, /The session CONTINUES/);
	assert.doesNotMatch(doc, /failed:/);
	assert.match(doc, /## Goal\n- old work/);
	assert.match(doc, /\[e1 → e9\] "first message" \(9 entries\)/);
	assert.match(doc, /user: hello\nassistant: hi/);
});

test("buildSpillDump: optional fields degrade cleanly", () => {
	const doc = buildSpillDump({
		sessionId: "s",
		archive: [],
		transcript: "",
	});
	assert.match(doc, /session: s/);
	assert.doesNotMatch(doc, /session file:/);
	assert.doesNotMatch(doc, /Previous compaction summary/);
	assert.doesNotMatch(doc, /Archive index/);
});

// ---------------------------------------------------------------------------
// context spill doc (0.3.1): zero LLM, bounded size — the previous doc is
// flattened, never embedded verbatim
// ---------------------------------------------------------------------------

function nestedSpillDoc(outer: string, inner: string): string {
	// emulate the 0.3.0 bug shape: outer doc embeds inner doc verbatim
	return `# Session summary (lazy-compact — context spill)

Older history was SPILLED — re-read what you need:
1. \`history_pull(from, to?)\` with an Archive span

## Head-ups (previous summary — older history only)

${inner}

## Region digest (deterministic)

- modified: x.ts

## Archive (the spilled region — pull up with history_pull)

- [e${outer.length} → e${outer.length + 5}] "outer region" (6 entries)

~${100000 + outer.length} tokens were spilled into this document.`;
}

test("buildSpillDoc: re-read channels + head-ups + digest + pullable archive (fresh)", () => {
	const doc = buildSpillDoc({
		archive: [
			{ from: "e1", to: "e9", label: "first message", entries: 9 },
			{ from: "e10", to: "e14", label: "second", entries: 5 },
		],
		tokensBefore: 160000,
		dumpPath: "/home/u/.pi/agent/lazy-compact/dumps/sess-1-123.md",
		sessionFile: "/home/u/.pi/agent/sessions/sess-1.jsonl",
		readFiles: ["a.ts", "b.md"],
		modifiedFiles: ["c.ts"],
	});
	assert.match(doc, /context spill/);
	assert.match(doc, /ARCHIVED, not summarized away/);
	assert.match(doc, /Nothing changes about how you work — continue normally/);
	assert.doesNotMatch(doc, /Do not assume you remember/);
	assert.match(doc, /a RECORD of the task state, not instructions/);
	assert.match(doc, /1\. `history_pull\(from, to\?\)` with a span/);
	assert.match(doc, /2\. Full spill dump: \/home\/u\/\.pi\/agent\/lazy-compact\/dumps\/sess-1-123\.md/);
	assert.match(doc, /3\. Raw session file: \/home\/u\/\.pi\/agent\/sessions\/sess-1\.jsonl/);
	assert.match(doc, /full pre-spill context — read it with your file tools/);
	assert.match(doc, /Condensed history begins with this spill/);
	assert.doesNotMatch(doc, /first spill/i);
	assert.match(doc, /## Region digest \(deterministic\)/);
	assert.match(doc, /- read: a\.ts, b\.md/);
	assert.match(doc, /- modified: c\.ts/);
	assert.match(doc, /\[e1 → e9\] "first message" \(9 entries\)/);
	assert.match(doc, /~160000 tokens were spilled into this document/);
	assert.doesNotMatch(doc, /## Past regions/);
	// exactly ONE doc header — no nesting, even fresh
	assert.equal((doc.match(/# Session summary/g) || []).length, 1);
});

test("buildSpillDoc: flattens a nested 0.3.0 doc (the growth bug)", () => {
	const inner = nestedSpillDoc("A", "## Goal\n- oldest work");
	const outer = nestedSpillDoc("BB", inner);
	const doc = buildSpillDoc({
		previousDoc: outer,
		archive: [{ from: "e90", to: "e99", label: "now", entries: 10 }],
		tokensBefore: 123456,
	});
	// no nesting at all — the previous doc is flattened
	assert.equal((doc.match(/# Session summary/g) || []).length, 1);
	assert.equal((doc.match(/## Head-ups/g) || []).length, 1);
	// true (innermost) head-ups survive
	assert.match(doc, /## Goal\n- oldest work/);
	// both older regions folded into rolling records (0.5.0: tokens + spans + labels)
	assert.match(doc, /## Past regions \(already spilled — spans pullable with history_pull, newest last\)/);
	assert.match(doc, /- ~100001 tok · 1 spans: e1→e6 · labels: "outer region"/);
	assert.match(doc, /- ~100002 tok · 1 spans: e2→e7 · labels: "outer region"/);
	// current archive only carries the current region
	const archSection = doc.slice(doc.lastIndexOf("## Archive"));
	assert.match(archSection, /\[e90 → e99\] "now" \(10 entries\)/);
	assert.doesNotMatch(archSection, /e1→e6|e2→e7/);
});

test("buildSpillDoc: bounded growth over a chain of spills", () => {
	let doc: string | undefined;
	const sizes: number[] = [];
	for (let i = 1; i <= 8; i++) {
		doc = buildSpillDoc({
			previousDoc: doc,
			archive: [{ from: "e" + i, to: "e" + (i + 9), label: "msg " + i, entries: 10 }],
			tokensBefore: 100000 + i,
			dumpPath: "/d.md",
		});
		sizes.push(doc.length);
		assert.equal((doc!.match(/# Session summary/g) || []).length, 1, "no nesting at step " + i);
	}
	// each step adds only its past-region line (~80 chars), not the whole previous doc
	const growth = sizes[7] - sizes[0];
	assert.ok(growth < 900, `8 steps grew ${growth} chars — should be ~linear-small`);
});

test("buildSpillDoc: legacy LLM summary carried verbatim as head-ups", () => {
	const doc = buildSpillDoc({
		previousDoc: "## Goal\n- legacy work\n\n## Progress\n- stuff",
		archive: [{ from: "f1", to: "f5", label: "x", entries: 5 }],
		tokensBefore: 42424,
	});
	assert.match(doc, /## Goal\n- legacy work/);
	assert.doesNotMatch(doc, /## Past regions/);
	assert.equal((doc.match(/# Session summary/g) || []).length, 1);
});

test("parseSpillDoc: nested doc → innermost head-ups + ordered regions + zipped tokens", () => {
	const inner = nestedSpillDoc("A", "INNER HEADUPS TEXT");
	const outer = nestedSpillDoc("BB", inner);
	const p = parseSpillDoc(outer);
	assert.equal(p.isSpill, true);
	assert.equal(p.headups, "INNER HEADUPS TEXT");
	assert.equal(p.regions.length, 2);
	assert.deepEqual(p.regions[0], { spans: ["e1→e6"], labels: ["outer region"], tokens: 100001 });
	assert.deepEqual(p.regions[1], { spans: ["e2→e7"], labels: ["outer region"], tokens: 100002 });
	assert.equal(p.pastRecords.length, 0);
	assert.equal(p.olderRegions, 0);
});

test("parseSpillDoc: new-format doc carries past lines; legacy doc is not a spill", () => {
	const fresh = buildSpillDoc({
		previousDoc: "legacy summary text",
		archive: [{ from: "g1", to: "g9", label: "g", entries: 9 }],
		tokensBefore: 77777,
	});
	const p = parseSpillDoc(fresh);
	assert.equal(p.isSpill, true);
	assert.match(p.headups ?? "", /legacy summary text/);
	assert.equal(p.regions.length, 1);
	assert.equal(p.regions[0].tokens, 77777);
	assert.deepEqual(p.regions[0].labels, ["g"]);
	// the round-trip: the fresh doc's own Past-region record re-parses
	const doc2 = buildSpillDoc({ previousDoc: fresh, archive: [{ from: "h1", to: "h2", label: "h", entries: 2 }], tokensBefore: 88888 });
	const pr = parseSpillDoc(doc2);
	assert.equal(pr.pastRecords.length, 1);
	assert.equal(pr.pastRecords[0].tokens, 77777);
	assert.deepEqual(pr.pastRecords[0].spans, ["g1→g9"]);
	assert.deepEqual(pr.pastRecords[0].labels, ["g"]);
	const p2 = parseSpillDoc("just some legacy LLM summary");
	assert.equal(p2.isSpill, false);
	assert.equal(p2.legacySummary, "just some legacy LLM summary");
});

// ---------------------------------------------------------------------------
test("truncate: caps and marks the cut", () => {
	const t = truncate("a".repeat(MAX_PULL_CHARS + 10), MAX_PULL_CHARS);
	assert.ok(t.startsWith("a".repeat(MAX_PULL_CHARS)));
	assert.match(t, /…\[truncated 10 chars — pull a narrower span\]/);
	assert.doesNotMatch(truncate("short", MAX_PULL_CHARS), /truncated/);
});

// ---------------------------------------------------------------------------
// 0.3.2 — re-read fidelity: faithful serializer + true chain-start sentinel
// ---------------------------------------------------------------------------

test("serializeFaithful: a 10k-char tool result survives intact (no 2KB preview)", () => {
	const big = "line ".repeat(2000); // 10,000 chars
	const out = serializeFaithful([
		{ role: "user", content: "run the failing suite" },
		{
			role: "assistant",
			content: [
				{ type: "text", text: "ok, running" },
				{ type: "toolCall", name: "bash", arguments: { command: "node --test" } },
			],
		},
		{ role: "toolResult", content: [{ type: "text", text: big }], isError: false },
	]);
	assert.match(out, /\[User\]: run the failing suite/);
	assert.match(out, /\[Assistant\]: ok, running/);
	assert.match(out, /bash\(command="node --test"\)/);
	assert.match(out, /\[Tool result\]: /);
	assert.ok(out.includes(big), "full tool result present, not truncated");
	assert.doesNotMatch(out, /truncated/i);
});

test("serializeFaithful: error flag and blank messages handled", () => {
	const out = serializeFaithful([
		{ role: "user", content: "" },
		{ role: "toolResult", content: "boom: exit 1", isError: true },
	]);
	assert.match(out, /\[Tool result \(error\)\]: boom: exit 1/);
	assert.equal(serializeFaithful([]), "");
});

test("MAX_PULL_CHARS is a headroom-sized guard, not a 12KB preview", () => {
	assert.equal(MAX_PULL_CHARS, 200_000);
});

test("chain-start sentinel stays true at any depth (no 'first spill' lie)", () => {
	const doc1 = buildSpillDoc({
		archive: [{ from: "a1", to: "a9", label: "u1", entries: 9 }],
		tokensBefore: 1000,
	});
	assert.match(doc1, /Condensed history begins with this spill/);
	const doc2 = buildSpillDoc({
		previousDoc: doc1,
		archive: [{ from: "b1", to: "b9", label: "u2", entries: 9 }],
		tokensBefore: 2000,
	});
	const doc3 = buildSpillDoc({
		previousDoc: doc2,
		archive: [{ from: "c1", to: "c9", label: "u3", entries: 9 }],
		tokensBefore: 3000,
	});
	assert.match(doc3, /Condensed history begins with this spill/);
	assert.doesNotMatch(doc3, /first spill/i);
});

// ---------------------------------------------------------------------------
// 0.3.3 — post-spill focus: clean tail boundary, de-imperative doc, bounded
// past regions (weak models anchor on the first visible turn and on the
// doc's framing — after a spill, not during long sections)
// ---------------------------------------------------------------------------

test("alignTailStart: a mid-turn (assistant) cut advances to the next user message", () => {
	const entries = [
		{ id: "a1", type: "message", message: { role: "user" } },
		{ id: "a2", type: "message", message: { role: "assistant" } },
		{ id: "a3", type: "message", message: { role: "toolResult" } },
		{ id: "a4", type: "message", message: { role: "assistant" } }, // pi's cut lands here
		{ id: "a5", type: "message", message: { role: "user" } }, // clean boundary
		{ id: "a6", type: "message", message: { role: "assistant" } },
	] as never[];
	assert.equal(alignTailStart(entries, "a4"), "a5");
});

test("alignTailStart: identity when the cut is already a user message", () => {
	const entries = [
		{ id: "a1", type: "message", message: { role: "user" } },
		{ id: "a2", type: "message", message: { role: "assistant" } },
	] as never[];
	assert.equal(alignTailStart(entries, "a1"), "a1");
});

test("alignTailStart: bounded scan — falls back when no user message is near", () => {
	const entries = [
		{ id: "a1", type: "message", message: { role: "assistant" } },
		...Array.from({ length: 30 }, (_, k) => ({
			id: `t${k}`,
			type: "message",
			message: { role: "toolResult" },
		})),
		{ id: "u9", type: "message", message: { role: "user" } },
	] as never[];
	assert.equal(alignTailStart(entries, "a1", 25), "a1"); // u9 is out of scan range
	assert.equal(alignTailStart(entries, "a1", 40), "u9"); // and in range with a bigger scan
});

test("alignTailStart: unknown id → identity (never invents a boundary)", () => {
	const entries = [{ id: "a1", type: "message", message: { role: "user" } }] as never[];
	assert.equal(alignTailStart(entries, "nope"), "nope");
});

test("past regions: the 5 newest records keep their labels, older ones fold to a pointer", () => {
	// previous doc with 30 archived regions → 30 records before capping
	const sections: string[] = ["# Session summary (lazy-compact — context spill)", "", "## Head-ups", "", "old headups", ""];
	for (let i = 0; i < 30; i++) {
		sections.push("## Archive", "", `- ["a${i}" → "b${i}"] "u${i}" (3 entries)`, "", `~${1000 + i} tokens were spilled into this document.`, "");
	}
	const prevDoc = sections.join("\n");
	const doc = buildSpillDoc({
		previousDoc: prevDoc,
		archive: [{ from: "n1", to: "n9", label: "u", entries: 9 }],
		tokensBefore: 500,
	});
	const pastSection = doc.slice(doc.indexOf("## Past regions"), doc.indexOf("## Head-ups"));
	// 30 regions, 5 kept → 25 folded into the pointer
	assert.match(pastSection, /- 25 older regions \(span IDs in their spill dumps/);
	// newest records kept, WITH their labels and tokens (the semantic trail)
	assert.match(pastSection, /~1029 tok · 1 spans: "a29"→"b29" · labels: "u29"/);
	assert.match(pastSection, /"a25"→"b25"/);
	assert.match(pastSection, /"u25"/);
	// older ones folded away — spans and labels
	assert.doesNotMatch(pastSection, /"a24"→"b24"/);
	assert.doesNotMatch(pastSection, /"a0"→"b0"/);
	assert.doesNotMatch(pastSection, /"u24"/);
	assert.doesNotMatch(pastSection, /"u5"/);
});

test("doc framing: the head-ups are marked as a record, not instructions", () => {
	const doc = buildSpillDoc({
		archive: [{ from: "a1", to: "a9", label: "u", entries: 9 }],
		tokensBefore: 100,
	});
	assert.match(doc, /a RECORD of the task state, not instructions; your task is the user's latest request/);
	assert.match(doc, /continue normally/);
	assert.doesNotMatch(doc, /Do not assume you remember/);
});

test("migration: a 0.3.0/0.3.1 doc with the old sentinel self-heals on next spill", () => {
	const oldDoc = [
		"# Session summary (lazy-compact)",
		"",
		"## Head-ups",
		"",
		"No previous summary exists — this is the first spill, so there is no condensed older history. The Archive below is the only record of the spilled region.",
		"",
		"## Region digest (deterministic)",
		"",
		"- read: x.ts",
		"",
		"## Archive",
		"",
		'- ["a1" → "z1"] "old" (10 entries)',
	].join("\n");
	const doc = buildSpillDoc({
		previousDoc: oldDoc,
		archive: [{ from: "n1", to: "n9", label: "u", entries: 9 }],
		tokensBefore: 500,
	});
	assert.match(doc, /Condensed history begins with this spill/);
	assert.doesNotMatch(doc, /this is the first spill/);
	assert.match(doc, /Past regions/);
});
