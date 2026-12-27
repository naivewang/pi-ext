import test from "node:test";
import assert from "node:assert/strict";
import turnbreakfix from "../extensions/turnbreakfix.ts";
import { assistantMessage, createFakePi, createTurnCtx, createTurnEndEvent, firstHandler } from "./fake-pi.ts";

const MARKER = "your last thinking is too long and caused turn break, here is the summary of it:";
// Pinned contract (0.2.0): the directive appended to the summary so the
// continuation answers from it instead of re-deriving the analysis.
const SUMMARY_DIRECTIVE =
	"Continue directly from this summary — the analysis is already done. Produce the answer or next actions now; do not re-derive or restate it, and keep any further thinking brief.";

function setup() {
	const instance = createFakePi();
	turnbreakfix(instance.pi);
	return {
		turnEnd: firstHandler(instance, "turn_end"),
		agentStart: firstHandler(instance, "agent_start"),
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

test("nudge path has no budget cap: every mid-answer truncation continues (0.3.0)", async () => {
	const { turnEnd } = setup();
	const nudgeEvent = () => createTurnEndEvent(assistantMessage([
		{ type: "thinking", thinking: "reasoning..." },
		{ type: "text", text: "partial answer..." },
	]));

	// 0.3.0: the extension never ends a length-truncated turn — the nudge is
	// cheap (no distillation call), so it keeps going past the old budget of 3.
	for (let i = 1; i <= 6; i++) {
		const { ctx, completeCalls } = createTurnCtx();
		const result = await turnEnd(nudgeEvent(), ctx);
		assert.ok(result, `nudge ${i} must fix`);
		assert.equal(result.continue, true, `nudge ${i} continues the turn`);
		assert.equal(completeCalls(), 0, `nudge ${i}: no distillation`);
	}
});

// ── Loop guard ─────────────────────────────────────────────────────────────

test("no budget cap: continuations never end the turn; directive escalates after 3 repairs", async () => {
	const { turnEnd, agentStart } = setup();

	for (let i = 1; i <= 3; i++) {
		const { ctx, completeCalls } = createTurnCtx();
		const result = await turnEnd(truncatedEvent(), ctx);
		assert.ok(result, `fix ${i} should apply`);
		assert.equal(result.continue, true, `fix ${i} continues the turn`);
		assert.equal(completeCalls(), 1);
	}

	// 4th truncation within the same run: budget spent → FINAL-PUSH
	// continuation (0.3.0): still continue:true — the turn is never ended by
	// the extension — with the escalated final-answer directive.
	const exhausted = createTurnCtx();
	const finalPush = await turnEnd(truncatedEvent(), exhausted.ctx);
	assert.ok(finalPush, "budget spent must continue the turn, not end it");
	assert.equal(finalPush.continue, true, "the extension never ends a length-truncated turn");
	assert.equal(exhausted.completeCalls(), 1);
	const pushMessage = finalPush.entries.find((e: any) => e.type === "custom_message") as { content: string };
	assert.match(pushMessage.content, /STOP DELIBERATING/);
	assert.ok(exhausted.notifications.some((n) => n.message.includes("final-push")));

	// A new run resets the escalation (standard directive again).
	agentStart();
	const afterReset = createTurnCtx();
	const result = await turnEnd(truncatedEvent(), afterReset.ctx);
	assert.ok(result);
	assert.equal(result.continue, true);
	assert.equal(afterReset.completeCalls(), 1);
	const resetMessage = result.entries.find((e: any) => e.type === "custom_message") as { content: string };
	assert.ok(!resetMessage.content.includes("STOP DELIBERATING"), "new run uses the standard directive");
	assert.ok(resetMessage.content.includes(SUMMARY_DIRECTIVE));
});

// ── 0.3.0: final push (the extension never ends a length-truncated turn) ───

test("final push: budget spent continues with the final-answer directive — never settles", async () => {
	const { turnEnd } = setup();
	// Spend the standard budget with 3 continuations.
	for (let i = 0; i < 3; i++) {
		const r = await turnEnd(truncatedEvent(), createTurnCtx().ctx);
		assert.equal(r.continue, true);
	}

	// 4th truncation: final-push continuation instead of the old graceful
	// settle. Same repair mechanics (omit + summary), escalated directive,
	// continue:true — the turn is never ended by the extension.
	const { ctx, notifications } = createTurnCtx();
	const result = await turnEnd(truncatedEvent(), ctx);
	assert.ok(result, "must continue the turn, not end it");
	assert.equal(result.continue, true);
	assert.equal(result.entries.length, 2);
	const [edit, message] = result.entries;
	assert.deepEqual(edit, { type: "context_edit", targetId: "entry-42", replacement: null });
	assert.equal(message.type, "custom_message");
	assert.equal(message.customType, "turnbreakfix-summary");
	assert.equal(message.display, false);
	assert.ok(message.content.startsWith(`${MARKER}\n\nDISTILLED SUMMARY\n\n`));
	assert.ok(message.content.includes("STOP DELIBERATING"), "escalated final-answer directive");
	assert.ok(!message.content.includes(SUMMARY_DIRECTIVE), "standard directive replaced by the final push");
	assert.ok(notifications.some((n) => n.message.includes("final-push")));
});

test("final push: a failed distillation still proposes nothing", async () => {
	const { turnEnd } = setup();
	for (let i = 0; i < 3; i++) {
		await turnEnd(truncatedEvent(), createTurnCtx().ctx);
	}
	// Budget spent AND distill fails: no summary → nothing to continue with.
	const { ctx, notifications } = createTurnCtx({ completeError: new Error("server exploded") });
	assert.equal(await turnEnd(truncatedEvent(), ctx), undefined);
	assert.match(notifications.at(-1)?.message ?? "", /distilling failed/);
});