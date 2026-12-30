/**
 * PART G — post-fix cache laws: what the compaction request costs, measured
 * with the same prefix-cache oracle as part-a/b/c (fake/provider.ts).
 *
 * The post-fix replaces a window of settled turns with a summary via
 * append-only context edits. Two request shapes were on the table:
 *
 *   L1 DETACHED: a separate request —
 *      [POSTFIX_SYSTEM_PROMPT] + [guide + serialized window].
 *   L2 PREFIX-EXTENSION (the part-a hot shape, scoped to the window):
 *      [SYSTEM] + [live tools] + [context up to window end] + [guide].
 *
 * SHAPE STATUS (0.5.0): L2 is the RUNTIME DEFAULT. The detached L1 shape
 * shared no prefix with the live context, so on a single-slot server
 * (-np 1 — field-confirmed via /props total_slots=1 on the user's llama.cpp
 * backend) it prefilled the whole window AND replaced the slot's KV, forcing
 * the next main turn to re-prefill EVERYTHING — defeating the feature's
 * goal: [start..end0][window] → [start..end0][new summary], prefill ONLY
 * for the summary part. L1 remains the fallback for pi versions lacking the
 * live-prefix inputs (getSystemPrompt/getActiveTools/getAllTools/
 * buildSessionProjection), flagged in details/log.
 *
 * What is proven here (structural — no real LLM):
 *
 *   L1  the detached call reads NOTHING from the cache (its prompt shares
 *       no prefix with the live context) and prefills the whole window.
 *       CAVEAT the oracle cannot model: a real single-slot llama.cpp server
 *       (-np 1) keeps ONE slot — the detached call's sequence replaces the
 *       main context's KV, so the next main turn re-prefills EVERYTHING
 *       (the oracle's persistent prompt-cache is the best case, and even it
 *       only credits the prefix up to the first edit).
 *   L2  the prefix-extension call cache-reads every live request up to the
 *       window end; only the guide is fresh. It keeps the slot warm — this
 *       is the shape that delivers the goal: the side call pays only for the
 *       guide, and the next main turn's prefill is bounded to the summary
 *       part ([start..end0] stays a cache hit).
 *   L3  the tool-template trap (C3) applies to post-fix too: a side request
 *       that drops or changes the tool list loses the hot prefix — the
 *       prefix-extension shape MUST replay the live tools verbatim. (The
 *       runtime replays the DECLARED set — active names ∩ all tools —
 *       because ctx.tools is the wider callable set; replaying it verbatim
 *       would diverge the prefix at the tools.)
 *   L4  the EDIT itself is shape-independent: after the window is replaced,
 *       the next main request re-prefills from the first edited entry in
 *       BOTH shapes — that cost is intrinsic to post-fix (context changed
 *       mid-stream), not a property of the side call. In the default shape
 *       it is the WHOLE post-fix prefill cost: [new summary] + the turn's
 *       own new content.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { makeGrownScenario, SYSTEM, BASE_TOOLS } from "./fake/agent.ts";
import { serializeMessage, type Prompt, type RequestRecord } from "./fake/provider.ts";
import { POSTFIX_SYSTEM_PROMPT, buildPostfixGuideMessage } from "../extensions/postfix-core.ts";

const GUIDE =
	"Keep: the backoff decision and why, the exact test output of step 2, and the open question about the scheduler config. Drop: the intermediate compile chatter.";

/**
 * The grown scenario's final context is
 *   [m0, a0,tr0, a1,tr1, a2,tr2, a3,tr3, aFinal]  (10 messages)
 * live requests: r_0=[m0], r_1=[m0,a0,tr0], r_2=[m0..a1,tr1], r_3=[m0..a2,tr2],
 * live final=+a3,tr3. Window = the whole turns 2-3 = indices 3..6 inclusive
 * = [a1,tr1,a2,tr2] → slice(3, 7).
 */
const WIN_START = 3;
const WIN_END = 7; // exclusive — whole turns only (never split a toolResult)

type Scenario = ReturnType<typeof makeGrownScenario>;

function windowText(s: Scenario): string {
	return s.session.projectContext().slice(WIN_START, WIN_END).map((m) => serializeMessage(m)).join("\n");
}

/** The main-context request AFTER the window was replaced by a summary. */
function postEditPrompt(s: Scenario, summary: string): Prompt {
	const msgs = s.session.projectContext();
	return {
		system: SYSTEM,
		tools: BASE_TOOLS,
		messages: [
			...msgs.slice(0, WIN_START),
			{ role: "user", content: `[post-fix] ${summary}` },
			...msgs.slice(WIN_END),
		],
	};
}

/** Longest prompt among `pool` that is a string prefix of `serialized`. */
function longestCachedPrefix(pool: RequestRecord[], serialized: string): number {
	let best = 0;
	for (const r of pool) {
		if (serialized.startsWith(r.serialized) && r.serialized.length > best) best = r.serialized.length;
	}
	return best;
}

const SUMMARY =
	"[post-fix summary] backoff chosen over fixed interval; step-2 tests green with 2 warnings; scheduler config question open.";

test("L1 detached: the side call reads nothing from cache and prefills the whole window", () => {
	const s = makeGrownScenario(4);

	const side = s.provider.complete(
		"postfix detached",
		{
			system: POSTFIX_SYSTEM_PROMPT,
			messages: [{ role: "user", content: `${GUIDE}\n\n--- WINDOW ---\n\n${windowText(s)}` }],
		},
		{ cacheRetention: "none", response: SUMMARY },
	);

	assert.equal(side.cacheRead, 0, "a different system prompt shares no prefix with the live context");
	assert.ok(
		side.freshInput > windowText(s).length,
		`the whole window is prefilled fresh (fresh=${side.freshInput})`,
	);

	// The next main turn (window replaced by the summary): the longest cached
	// prompt is the live request issued at the window start (r_1) — the
	// re-prefill begins there. CAVEAT: on a real -np 1 slot the detached call
	// already evicted the main KV, so reality is worse than this best case.
	const next = s.provider.complete("main post-edit", postEditPrompt(s, SUMMARY));
	assert.equal(next.cacheRead, longestCachedPrefix(s.live, next.serialized));
	assert.equal(next.cacheRead, s.live[1].serialized.length, "re-prefill starts at the first edited entry");
});

test("L2 prefix-extension: the side call cache-reads the live context; only the guide is fresh", () => {
	const s = makeGrownScenario(4);
	const msgs = s.session.projectContext();

	// The runtime's guide message: protocol + window locator + guide (the
	// live system prompt cannot carry the protocol — it must be replayed
	// verbatim — so the protocol travels as the head of this message).
	const guideMsg = buildPostfixGuideMessage({ guide: GUIDE, spans: 2, label: "add tests" });
	const side = s.provider.complete(
		"postfix prefix-ext",
		{ system: SYSTEM, tools: BASE_TOOLS, messages: [...msgs.slice(0, WIN_END), { role: "user", content: guideMsg }] },
		{ response: SUMMARY },
	);

	// The live request issued at the window end (r_3 = [m0..m6]) is an exact
	// prefix → everything but the guide comes from cache. (It is NOT a strict
	// extension of the LAST live request — it extends an earlier one; the
	// cache-read number is the meaningful metric.)
	assert.equal(side.cacheRead, s.live[3].serialized.length);
	assert.ok(side.freshInput <= guideMsg.length + 10, `only the guide message is fresh (fresh=${side.freshInput})`);

	// L4: the edit cost is intrinsic — the post-edit main turn re-prefills
	// from the first edited entry in BOTH shapes (same number as L1).
	const nextExt = s.provider.complete("main post-edit (ext shape)", postEditPrompt(s, SUMMARY));
	const l1 = makeGrownScenario(4);
	l1.provider.complete(
		"postfix detached",
		{
			system: POSTFIX_SYSTEM_PROMPT,
			messages: [{ role: "user", content: `${GUIDE}\n\n--- WINDOW ---\n\n${windowText(l1)}` }],
		},
		{ cacheRetention: "none", response: SUMMARY },
	);
	const nextDet = l1.provider.complete("main post-edit (det shape)", postEditPrompt(l1, SUMMARY));
	assert.equal(nextExt.cacheRead, nextDet.cacheRead, "the edit's re-prefill is shape-independent");
	assert.equal(nextExt.cacheRead, l1.live[1].serialized.length);
});

test("L3 tool-template trap: a side request that drops the tools loses the hot prefix (C3)", () => {
	const s = makeGrownScenario(4);
	const msgs = s.session.projectContext();
	const guideMsg = { role: "user" as const, content: GUIDE };

	const withTools = s.provider.complete("prefix-ext with tools", {
		system: SYSTEM,
		tools: BASE_TOOLS,
		messages: [...msgs.slice(0, WIN_END), guideMsg],
	});
	const noTools = s.provider.complete("prefix-ext WITHOUT tools", {
		system: SYSTEM,
		tools: [],
		messages: [...msgs.slice(0, WIN_END), guideMsg],
	});

	// Identical system + messages — the ONLY difference is the tool list —
	// yet the cache credit collapses to the system-prompt header. That is
	// exactly where the tools serialize: between system and messages.
	assert.ok(noTools.cacheRead < 200, `cache credit collapses without the tool list (cacheRead=${noTools.cacheRead})`);
	assert.ok(noTools.cacheRead * 10 < withTools.cacheRead, "dropping the tools loses the hot prefix");
});