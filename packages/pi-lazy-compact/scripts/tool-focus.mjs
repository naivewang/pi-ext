#!/usr/bin/env node
/**
 * tool-focus.mjs — find where tool-calling focus degrades, and WHY.
 *
 * Usage: node tool-focus.mjs <session-file.jsonl>
 *
 * For every assistant turn it prints (spill-aware):
 *   ctx    — estimated context tokens at that turn (doc + kept tail after
 *            each compaction; the counter resets at every compaction entry)
 *   dist   — estimated tokens since the LAST assistant tool-call example
 *            (weak models anchor tool-call FORMAT on recent examples;
 *            this is the distance that decay measures)
 *   think  — thinking chars in that turn (the "struggled with lots of
 *            thinking" signal)
 *   stop   — stop reason (length/error/aborted = mechanical trouble)
 *   calls  — tool calls in that turn
 *
 * How to read it (the diagnosis matrix):
 *   - big think at BIG ctx, any dist      → model/context-length limit:
 *     spill sooner (compaction.keepRecentTokens / reserveTokens) or stronger model
 *   - big think at SMALL ctx right after a spill (ctx ≈ doc+tail)
 *                                      → post-spill prompt shape: the doc
 *     framing / tail boundary — compare the doc wording across versions
 *   - big dist anywhere                  → the tail lacks recent tool-call
 *     examples; the section is text-heavy
 *
 * No dependencies; token estimates are chars/4 (same order of magnitude as
 * pi's estimator — good enough to find the correlation).
 */
import { readFileSync } from "node:fs";

const F = process.argv[2];
if (!F) {
	console.error("usage: node tool-focus.mjs <session-file.jsonl>");
	process.exit(2);
}

const entries = readFileSync(F, "utf8")
	.split("\n")
	.filter(Boolean)
	.map((l) => JSON.parse(l));

const T = (s) => Math.round(s / 4);

let ctx = 0; // tokens in the LIVE context (resets at each compaction)
let lastTCTokenPos = -1; // token position of the last tool-call example
let pos = 0; // running token position within the live context
const rows = [];

for (const e of entries) {
	if (e.type === "compaction") {
		// live context after this compaction = the doc (replayed) + kept tail
		ctx = T(e.summary?.length ?? 0);
		pos = ctx;
		lastTCTokenPos = -1;
		rows.push({ kind: "spill", ts: e.timestamp, ctx });
		continue;
	}
	if (e.type !== "message") continue;
	const m = e.message;
	const size = T(JSON.stringify(m).length);
	if (m.role === "assistant") {
		const blocks = m.content ?? [];
		const think = blocks
			.filter((b) => b.type === "thinking")
			.map((b) => (b.thinking ?? "").length)
			.reduce((a, b) => a + b, 0);
		const tcs = blocks.filter((b) => b.type === "toolCall");
		const cmd = tcs.length
			? JSON.stringify(tcs[0].arguments).slice(0, 60).replace(/\n/g, " ")
			: "(text)";
		rows.push({
			kind: "turn",
			ctx,
			dist: lastTCTokenPos < 0 ? null : pos - lastTCTokenPos,
			think: T(think),
			stop: m.stopReason ?? "?",
			calls: tcs.length,
			cmd,
		});
		if (tcs.length) lastTCTokenPos = pos;
	}
	ctx += size;
	pos += size;
}

console.log(
	"kind  time                 ctx     dist    think   stop     calls  first call",
);
for (const r of rows) {
	if (r.kind === "spill") {
		console.log(
			`SPILL ${r.ts}  ctx≈${String(r.ctx).padStart(6)} (doc; tail follows)`,
		);
		continue;
	}
	console.log(
		`${"turn ".padEnd(5)} ${String(r.ctx).padStart(6)} ${r.dist === null ? "   —".padStart(7) : String(r.dist).padStart(7)} ${String(r.think).padStart(7)} ${String(r.stop).padStart(8)} ${String(r.calls).padStart(6)}  ${r.cmd}`,
	);
}

// summary: the turns most likely to be "the struggle"
const suspect = rows
	.filter((r) => r.kind === "turn" && r.think >= 2000 && r.calls <= 2)
	.sort((a, b) => b.think - a.think)
	.slice(0, 10);
if (suspect.length) {
	console.log("\nTop heavy-thinking turns (candidates for 'struggled on a simple call'):");
	for (const r of suspect)
		console.log(
			`  ctx≈${String(r.ctx).padStart(6)}  dist=${r.dist === null ? "—" : String(r.dist).padStart(7)}  think≈${String(r.think).padStart(6)}  stop=${r.stop}  ${r.cmd}`,
		);
}
