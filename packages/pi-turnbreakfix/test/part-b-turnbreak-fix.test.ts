import test from "node:test";
import assert from "node:assert/strict";
import turnbreakfix from "../extensions/turnbreakfix.ts";
import { assistantMessage, createFakePi, createTurnCtx, createTurnEndEvent, firstHandler } from "./fake-pi.ts";

const MARKER = "your last thinking is too long and caused turn break, here is the summary of it:";
// Pinned contract (0.2.0): the directive appended to the summary so the
// continuation answers from it instead of re-deriving the analysis.
const SUMMARY_DIRECTIVE =
	"Continue directly from this summary — the analysis is already done. Produce the answer or next actions now; do not re-derive or restate it, and keep any further thinking brief.";

function setup(options?: { thinkingLevel?: string }) {
	const instance = createFakePi(options);
	turnbreakfix(instance.pi);
	return {
		turnEnd: firstHandler(instance, "turn_end"),
		agentStart: firstHandler(instance, "agent_start"),
		thinkingLevel: instance.thinkingLevel,
		thinkingLevelSets: instance.thinkingLevelSets,
		pi: instance.pi,
	};
}

function truncatedEvent(thinking = "long rambling reasoning...") {
	return createTurnEndEvent(assistantMessage([{ type: "thinking", thinking }]));
}

// ── Happy path ─────────────────────────────────────────────────────────────

test("fixes a turn truncated mid-thinking and continues", async () => {
	const { turnEnd } = setup();
	const { ctx, notifications, lastPrompt, completeCalls } = createTurnCtx({ summaryText: "THE SUMMARY" });

	const result = await turnEnd(truncatedEvent(), ctx);

	assert.ok(result, "expected a boundary result");
	assert.equal(result.continue, true);
	assert.equal(completeCalls(), 1);

	// The distill call carries the full truncated thinking verbatim.
	const prompt = lastPrompt();
	assert.ok(prompt?.includes("<truncated-thinking>"));
	assert.ok(prompt?.includes("long rambling reasoning..."));
	assert.match(prompt ?? "", /distill/i);

	// Exactly two drafts: omit the truncated message, deliver the summary.
	assert.equal(result.entries.length, 2);
	const [edit, message] = result.entries;
	assert.deepEqual(edit, { type: "context_edit", targetId: "entry-42", replacement: null });
	assert.equal(message.type, "custom_message");
	assert.equal(message.customType, "turnbreakfix-summary");
	assert.equal(message.display, false);
	assert.equal(message.content, `${MARKER}\n\nTHE SUMMARY\n\n${SUMMARY_DIRECTIVE}`);

	// User-visible status: distilling, then continuing.
	assert.equal(notifications.length, 2);
	assert.match(notifications[0]!.message, /distilling the thinking/);
	assert.match(notifications[1]!.message, /continuing the turn from the summary/);
});

test("preserves prior boundary drafts from other extensions", async () => {
	const { turnEnd } = setup();
	const { ctx } = createTurnCtx();
	const prior = { type: "custom", customType: "other-ext", data: { x: 1 } };
	const event = createTurnEndEvent(assistantMessage([{ type: "thinking", thinking: "t" }]), { entries: [prior] });

	const result = await turnEnd(event, ctx);

	assert.ok(result);
	assert.equal(result.entries.length, 3);
	assert.equal(result.entries[0], prior);
});

// ── Guard table: only "length stop + trailing thinking" triggers ───────────

test("ignores everything except: length stop with a trailing thinking block", async () => {
	const { turnEnd } = setup();
	const cases: Array<[string, any]> = [
		["normal stop, trailing thinking", assistantMessage([{ type: "thinking", thinking: "t" }], "stop")],
		["length stop, text only (no thinking — out of scope)", assistantMessage([{ type: "text", text: "partial" }], "length")],
		["length stop, tool call last", assistantMessage([{ type: "toolCall", id: "1", name: "bash", arguments: {} }], "length")],
		["length stop, whitespace-only thinking", assistantMessage([{ type: "thinking", thinking: "   " }], "length")],
		["length stop, empty content", assistantMessage([], "length")],
		["aborted with trailing thinking", assistantMessage([{ type: "thinking", thinking: "t" }], "aborted")],
		["error with trailing thinking", assistantMessage([{ type: "thinking", thinking: "t" }], "error")],
		["user message", { role: "user", content: [{ type: "text", text: "t" }] }],
	];
	for (const [name, message] of cases) {
		const { ctx, completeCalls } = createTurnCtx();
		const result = await turnEnd(createTurnEndEvent(message), ctx);
		assert.equal(result, undefined, name);
		assert.equal(completeCalls(), 0, `${name}: must not call the distill model`);
	}
});

// ── Failure paths: propose nothing, pi's built-in recovery takes over ──────

test("distill failure proposes nothing (built-in recovery takes over)", async () => {
	const { turnEnd } = setup();
	const { ctx, notifications } = createTurnCtx({ completeError: new Error("server exploded") });

	const result = await turnEnd(truncatedEvent(), ctx);

	assert.equal(result, undefined);
	const last = notifications.at(-1);
	assert.match(last?.message ?? "", /distilling failed/);
	assert.match(last?.message ?? "", /built-in/);
	assert.equal(last?.level, "warning");
});

test("empty distillation proposes nothing", async () => {
	const { turnEnd } = setup();
	const { ctx, notifications } = createTurnCtx({ summaryText: "   " });

	const result = await turnEnd(truncatedEvent(), ctx);

	assert.equal(result, undefined);
	assert.match(notifications.at(-1)?.message ?? "", /empty distillation/);
});

test("no active model: nothing happens and the fix budget stays untouched", async () => {
	const { turnEnd } = setup();
	const { ctx, completeCalls } = createTurnCtx({ noModel: true });

	assert.equal(await turnEnd(truncatedEvent(), ctx), undefined);
	assert.equal(completeCalls(), 0);

	// A following truncation (with a model available) still gets fixed.
	const ok = createTurnCtx();
	assert.ok(await turnEnd(truncatedEvent(), ok.ctx));
});

// ── 0.2.0: mid-answer truncation (thinking intact, answer cut off) ─────────

test("nudges a continuation when the answer truncates after thinking", async () => {
	const { turnEnd } = setup();
	const { ctx, completeCalls, notifications } = createTurnCtx();

	const event = createTurnEndEvent(assistantMessage([
		{ type: "thinking", thinking: "long reasoning..." },
		{ type: "text", text: "partial answer..." },
	]));
	const result = await turnEnd(event, ctx);
	assert.ok(result);
	assert.equal(result.continue, true);
	// No distillation: the thinking is intact, nothing to distill. No context
	// edit: the partial answer is useful context and must stay.
	assert.equal(completeCalls(), 0);
	assert.equal(result.entries.length, 1);
	const [msg] = result.entries;
	assert.equal(msg.type, "custom_message");
	assert.equal(msg.customType, "turnbreakfix-continue");
	assert.equal(msg.display, false);
	assert.match(msg.content, /cut off by the output limit/i);
	assert.ok(notifications.some((n) => n.message.includes("truncated mid-answer")));
});

test("nudge path shares the fix budget with the distill path", async () => {
	const { turnEnd, agentStart } = setup();
	const nudgeEvent = () => createTurnEndEvent(assistantMessage([
		{ type: "thinking", thinking: "reasoning..." },
		{ type: "text", text: "partial answer..." },
	]));

	for (let i = 1; i <= 3; i++) {
		const { ctx } = createTurnCtx();
		assert.ok(await turnEnd(nudgeEvent(), ctx), `nudge ${i} must fix`);
	}
	// Budget exhausted: no fix.
	assert.equal(await turnEnd(nudgeEvent(), createTurnCtx().ctx), undefined);

	// New run resets the budget.
	agentStart();
	assert.ok(await turnEnd(nudgeEvent(), createTurnCtx().ctx));
});

// ── 0.2.1: thinking-lowering (make the observed break non-breakable) ───────

test("steps the thinking level down when repairing a truncation at a high level", async () => {
	const { turnEnd, thinkingLevel, thinkingLevelSets } = setup({ thinkingLevel: "xhigh" });
	const { ctx, notifications } = createTurnCtx();

	const result = await turnEnd(truncatedEvent(), ctx);

	assert.ok(result);
	assert.equal(result.continue, true);
	// xhigh clamps to high for budget purposes; one step down is medium.
	assert.deepEqual(thinkingLevelSets(), ["medium"]);
	assert.equal(thinkingLevel(), "medium");
	assert.ok(notifications.some((n) => n.message.includes('lowered to "medium"')));
});

test("each repair steps down one notch and converges to the floor", async () => {
	const { turnEnd, thinkingLevel } = setup({ thinkingLevel: "xhigh" });

	// fix 1: xhigh -> medium
	await turnEnd(truncatedEvent(), createTurnCtx().ctx);
	assert.equal(thinkingLevel(), "medium");
	// fix 2: medium -> low
	await turnEnd(truncatedEvent(), createTurnCtx().ctx);
	assert.equal(thinkingLevel(), "low");
	// fix 3: low -> minimal
	await turnEnd(truncatedEvent(), createTurnCtx().ctx);
	assert.equal(thinkingLevel(), "minimal");

	// Budget now exhausted: the 4th truncation is not repaired and the level
	// stays at the floor (no further lowering).
	const exhausted = createTurnCtx();
	assert.equal(await turnEnd(truncatedEvent(), exhausted.ctx), undefined);
	assert.equal(thinkingLevel(), "minimal");
});

test("does not lower the thinking level at the floor (minimal)", async () => {
	const { turnEnd, thinkingLevelSets } = setup({ thinkingLevel: "minimal" });

	const result = await turnEnd(truncatedEvent(), createTurnCtx().ctx);

	assert.ok(result);
	assert.equal(thinkingLevelSets().length, 0);
});

test("PI_TURNBREAKFIX_LOWER_THINKING=0 keeps the repair but skips lowering", async () => {
	process.env.PI_TURNBREAKFIX_LOWER_THINKING = "0";
	try {
		const { turnEnd, thinkingLevelSets } = setup({ thinkingLevel: "xhigh" });
		const result = await turnEnd(truncatedEvent(), createTurnCtx().ctx);
		assert.ok(result, "repair must still apply");
		assert.equal(result.continue, true);
		assert.equal(thinkingLevelSets().length, 0);
	} finally {
		delete process.env.PI_TURNBREAKFIX_LOWER_THINKING;
	}
});

test("repair proceeds unchanged when the thinking API is missing (older pi)", async () => {
	const { turnEnd, pi } = setup({ thinkingLevel: "xhigh" });
	// Simulate a pi without the thinking-level API: the call throws and must be
	// swallowed, leaving the repair intact.
	delete (pi as any).getThinkingLevel;
	const { ctx, notifications } = createTurnCtx();

	const result = await turnEnd(truncatedEvent(), ctx);

	assert.ok(result, "repair must still apply");
	assert.equal(result.continue, true);
	assert.ok(notifications.some((n) => n.message.includes("distilling the thinking")));
	assert.ok(!notifications.some((n) => n.message.includes("lowered to")));
});

test("a failing setThinkingLevel does not block the repair", async () => {
	const { turnEnd, pi } = setup({ thinkingLevel: "xhigh" });
	(pi as any).setThinkingLevel = () => {
		throw new Error("pi rejected the level change");
	};

	const result = await turnEnd(truncatedEvent(), createTurnCtx().ctx);

	assert.ok(result, "repair must still apply");
	assert.equal(result.continue, true);
});

// ── Loop guard ─────────────────────────────────────────────────────────────

test("loop guard: at most 3 fixes per run, reset by agent_start", async () => {
	const { turnEnd, agentStart } = setup();

	for (let i = 1; i <= 3; i++) {
		const { ctx, completeCalls } = createTurnCtx();
		const result = await turnEnd(truncatedEvent(), ctx);
		assert.ok(result, `fix ${i} should apply`);
		assert.equal(completeCalls(), 1);
	}

	// 4th truncation within the same run: no more fixes (no infinite loop).
	const exhausted = createTurnCtx();
	assert.equal(await turnEnd(truncatedEvent(), exhausted.ctx), undefined);
	assert.equal(exhausted.completeCalls(), 0);

	// A new run resets the budget.
	agentStart();
	const afterReset = createTurnCtx();
	assert.ok(await turnEnd(truncatedEvent(), afterReset.ctx));
	assert.equal(afterReset.completeCalls(), 1);
});