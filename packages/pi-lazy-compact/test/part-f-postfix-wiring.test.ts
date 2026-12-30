/**
 * Part F — post-fix WIRING tests: the context_postfix tool against a mock
 * pi (tool capture, session with appendContextEdit, streamSimple mock).
 * The pure window logic is part-e; the cache laws are part-g. This file
 * proves the handler end to end: guards surface as tool errors, the summary
 * request replays the live prefix up to the window end + the guide message
 * (prefix-extension shape — or the detached shape when the live-prefix
 * inputs are unavailable), edits land on the RIGHT entries (first carries
 * the replacement, rest omitted), the log entry and usage are recorded, and
 * every failure path applies NOTHING.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import lazyCompact from "../extensions/lazy-compact.ts";
import { POSTFIX_TOOL_NAME, POSTFIX_LOG_CUSTOM_TYPE, POSTFIX_SYSTEM_PROMPT } from "../extensions/postfix-core.ts";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

interface MockEntry {
	id: string;
	type: string;
	message?: { role: string; content: unknown };
	[k: string]: unknown;
}

interface EditCall {
	targetId: string;
	replacement: { content: string } | null;
}

interface StreamCall {
	model: unknown;
	context: { systemPrompt?: string; tools?: unknown; messages: Array<{ role: string; content: unknown }> };
	options?: unknown;
}

const MOCK_SYSTEM = "MOCK LIVE SYSTEM PROMPT — what the provider sees";

function msg(id: string, role: string, text: string): MockEntry {
	return { id, type: "message", message: { role, content: [{ type: "text", text }] } };
}

/** u1 a1 | u2 a2 | u3(in-flight) */
function grown(): MockEntry[] {
	return [
		msg("u1", "user", "build the retry pipeline"),
		msg("a1", "assistant", "running step 0"),
		msg("u2", "user", "add tests for the retry loop"),
		msg("a2", "assistant", "tests added, all green"),
		msg("u3", "user", "now refactor the scheduler"),
	];
}

interface StreamBehavior {
	response?: string;
	noText?: boolean;
	fail?: boolean;
	/** Hang until the request's abort signal fires (simulates a stalled call). */
	abortHang?: boolean;
	usage?: unknown;
}

function makeEnv(
	opts: { behavior?: StreamBehavior; withAppendContextEdit?: boolean; noPrefixInputs?: boolean; entries?: MockEntry[] } = {},
) {
	const behavior = opts.behavior ?? {};
	const entries = opts.entries ?? grown();
	const edits: EditCall[] = [];
	const appended: Array<{ type: string; data: unknown }> = [];
	const usages: Array<Record<string, unknown>> = [];
	const notifs: string[] = [];
	const streamCalls: StreamCall[] = [];
	const tools = new Map<string, { description?: string; promptSnippet?: string; execute: (...args: unknown[]) => Promise<unknown> }>();
	const renderers = new Map<string, (entry: unknown, options: unknown, theme: unknown) => unknown>();
	const listeners = new Map<string, Set<(event: unknown, ctx: unknown) => unknown>>();

	const sm: Record<string, unknown> = {
		getBranch: () => entries,
	};
	if (!opts.noPrefixInputs) {
		// Mirror pi's buildSessionProjection: { sourceEntry, messages }[] + the
		// flat messages (agent.state.messages IS the projection — the request
		// prefix the tool must replay verbatim).
		sm.buildSessionProjection = () => {
			const projected = entries.map((e) => ({
				sourceEntry: e,
				messages: e.type === "message" && e.message ? [e.message] : [],
			}));
			return { entries: projected, messages: projected.flatMap((p) => p.messages) };
		};
	}
	if (opts.withAppendContextEdit !== false) {
		sm.appendContextEdit = (targetId: string, replacement: { content: string } | null) => {
			edits.push({ targetId, replacement });
			return `edit-${edits.length}`;
		};
	}

	const pi = {
		registerTool: (def: { name: string; description?: string; promptSnippet?: string; execute: (...args: unknown[]) => Promise<unknown> }) => {
			tools.set(def.name, def);
		},
		registerEntryRenderer: (customType: string, renderer: (entry: unknown, options: unknown, theme: unknown) => unknown) => {
			renderers.set(customType, renderer);
		},
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			if (!listeners.has(event)) listeners.set(event, new Set());
			listeners.get(event)!.add(handler);
			return () => listeners.get(event)?.delete(handler);
		},
		appendEntry: (type: string, data: unknown) => appended.push({ type, data }),
		appendUsage: (record: Record<string, unknown>) => usages.push(record),
	};

	const ctx: Record<string, unknown> = {
		sessionManager: sm,
		model: { id: "mock-model", provider: "mock" },
		modelRegistry: {
			streamSimple: (model: unknown, context: StreamCall["context"], options?: unknown) => {
				streamCalls.push({ model, context, options });
				if (behavior.fail) throw new Error("provider exploded");
				if (behavior.abortHang) {
					// The real streamSimple dies with the signal pi passes (the
					// run's abort signal) — simulate: already-aborted throws at
					// once, otherwise hang until the signal fires, then reject.
					const sig = (options as { signal?: AbortSignal } | undefined)?.signal;
					if (sig?.aborted) throw new Error("This operation was aborted");
					return {
						async *[Symbol.asyncIterator]() {
							await new Promise((_, reject) => {
								const onAbort = () => reject(new Error("This operation was aborted"));
								if (sig?.aborted) onAbort();
								else sig?.addEventListener("abort", onAbort, { once: true });
							});
						},
						async result() {
							throw new Error("This operation was aborted");
						},
					};
				}
				const text = behavior.noText ? "" : (behavior.response ?? "the standalone summary text, long enough to pass validation.");
				return {
					async *[Symbol.asyncIterator]() {
						await new Promise((r) => setTimeout(r, 0));
						if (text) yield { type: "text_delta", delta: text };
					},
					async result() {
						return {
							role: "assistant",
							content: text ? [{ type: "text", text }] : [],
							stopReason: "stop",
							usage: behavior.usage ?? { input: 100, output: 42 },
						};
					},
				};
			},
		},
		ui: {
			notify: (message: string) => notifs.push(message),
		},
	};
	if (!opts.noPrefixInputs) {
		ctx.getSystemPrompt = () => MOCK_SYSTEM;
		ctx.getActiveTools = () => ["read", "bash"];
		ctx.getAllTools = () => [
			{ name: "read", description: "read files", parameters: { type: "object" } },
			{ name: "bash", description: "run commands", parameters: { type: "object" } },
			{ name: "callable-only", description: "callable but NOT declared — must be filtered out", parameters: { type: "object" } },
		];
	}

	lazyCompact(pi as never);
	const call = (params: unknown, signal: AbortSignal = new AbortController().signal) =>
		tools
			.get(POSTFIX_TOOL_NAME)!
			.execute("tc-1", params, signal, () => {}, ctx as never) as Promise<{
			content: Array<{ text: string }>;
			details?: Record<string, unknown>;
		}>;

	return { entries, edits, appended, usages, notifs, streamCalls, tools, renderers, call };
}

const GUIDE = "keep the backoff decision and the step-2 test output; drop the compile chatter";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("the tool is registered with a stable name + snippet", () => {
	const env = makeEnv();
	const def = env.tools.get(POSTFIX_TOOL_NAME);
	assert.ok(def, "context_postfix registered");
	assert.ok(def!.promptSnippet, "promptSnippet present (stable tool template)");
	assert.equal(env.renderers.has(POSTFIX_LOG_CUSTOM_TYPE), true, "postfix log renderer registered");
});

test("happy path: summary mode — prefix-extension request, edits land in place, log + usage recorded", async () => {
	const env = makeEnv({ behavior: { response: "Backoff chosen over fixed interval; step-2 tests green." } });
	const res = await env.call({ turns: 1, guide: GUIDE });

	// The request: PREFIX-EXTENSION shape — live system prompt + DECLARED
	// tools + the live context up to the window end + the guide message.
	assert.equal(env.streamCalls.length, 1);
	const call = env.streamCalls[0];
	assert.equal(call.context.systemPrompt, MOCK_SYSTEM, "the live system prompt is replayed verbatim");
	assert.deepEqual(
		(call.context.tools as Array<{ name: string }>).map((t) => t.name),
		["read", "bash"],
		"the DECLARED tool set is replayed (the wider callable set is filtered out)",
	);
	// Window (turns:1) = u2,a2 — the in-flight turn u3 is NOT in the prefix.
	assert.equal(call.context.messages.length, 5, "prefix (u1,a1,u2,a2) + guide message");
	assert.equal(call.context.messages[0].role, "user");
	assert.ok(JSON.stringify(call.context.messages[0].content).includes("build the retry pipeline"), "the prefix replays the live context");
	assert.equal(call.context.messages[3].role, "assistant", "the window's last entry is in the prefix");
	const guideMsg = call.context.messages[4];
	assert.equal(guideMsg.role, "user");
	const guideText = guideMsg.content as string;
	assert.ok(guideText.includes(POSTFIX_SYSTEM_PROMPT), "the protocol heads the guide message (the system prompt cannot be replaced)");
	assert.ok(guideText.includes(GUIDE), "the agent's guide is in the guide message");
	assert.ok(guideText.includes("add tests for the retry loop"), "the locator anchors the window's first user text");
	assert.ok(guideText.includes("most recent 1 whole turn cycle"), "the locator gives the turn count");
	assert.equal((res.details as { shape?: string }).shape, "prefix-extension");

	// Edits: the window (turn 2 — the in-flight turn u3 is NOT a candidate).
	assert.deepEqual(
		env.edits.map((e) => e.targetId),
		["u2", "a2"],
	);
	const replacement = env.edits[0].replacement!.content;
	assert.match(replacement, /^\[post-fix · compacted 1 turn ·/);
	assert.ok(replacement.includes("Backoff chosen"), "summary embedded");
	assert.ok(replacement.includes(GUIDE), "guide embedded");
	assert.ok(replacement.includes('history_pull(from: "u2", to: "a2")'), "recovery span embedded");
	assert.equal(env.edits[1].replacement, null, "the rest of the window is omitted");

	// Log entry + usage + notify + result.
	assert.equal(env.appended.length, 1);
	assert.equal(env.appended[0].type, POSTFIX_LOG_CUSTOM_TYPE);
	const log = env.appended[0].data as { mode: string; spans: number; from: string; to: string; shape?: string };
	assert.equal(log.mode, "summary");
	assert.equal(log.spans, 1);
	assert.equal(log.shape, "prefix-extension");
	assert.equal(env.usages.length, 1);
	assert.equal(env.usages[0].kind, "postfix");
	assert.ok(env.notifs.some((n) => n.includes("post-fix")));
	assert.ok(res.content[0].text.includes("Post-fix applied"));
	assert.ok(res.content[0].text.includes("Backoff chosen"), "summary echoed back to the agent");
	assert.ok(res.content[0].text.includes("takes effect from the next provider request"));
});

test("since selector works end to end", async () => {
	const env = makeEnv();
	const res = await env.call({ since: "RETRY", guide: GUIDE });
	assert.ok(res.content[0].text.includes("u1→a2"), "window spans both settled turns");
	const guideText = env.streamCalls[0].context.messages[4].content as string;
	assert.ok(guideText.includes("RETRY"), "the since anchor locates the window");
	assert.equal(env.streamCalls[0].context.messages.length, 5, "prefix (u1,a1,u2,a2) + guide message");
	assert.deepEqual(env.edits.map((e) => e.targetId), ["u1", "a1", "u2", "a2"]);
	assert.match(env.edits[0].replacement!.content, /^\[post-fix · compacted 2 turns/);
	assert.deepEqual(
		env.edits.slice(1).map((e) => e.replacement),
		[null, null, null],
		"the rest of the window is omitted",
	);
});

test("fallback: pi without the live-prefix inputs → detached shape, edits still land", async () => {
	// Older pi (no getSystemPrompt/getActiveTools/getAllTools/buildSessionProjection):
	// the detached shape is the graceful degradation — the protocol IS the
	// system prompt, the window is serialized into the user message. Flagged
	// in details/log so the cache cost is visible.
	const env = makeEnv({ noPrefixInputs: true });
	const res = await env.call({ turns: 1, guide: GUIDE });
	assert.equal(env.streamCalls.length, 1);
	const call = env.streamCalls[0];
	assert.equal(call.context.systemPrompt, POSTFIX_SYSTEM_PROMPT, "detached shape: the fixed protocol is the system prompt");
	const userMsg = call.context.messages[0];
	const text = JSON.stringify(userMsg.content);
	assert.ok(text.includes(GUIDE), "the guide heads the request");
	assert.ok(text.includes("--- WINDOW (being compacted) ---"), "the window is serialized in");
	assert.equal((res.details as { shape?: string }).shape, "detached");
	assert.deepEqual(env.edits.map((e) => e.targetId), ["u2", "a2"], "edits land regardless of shape");
	const log = env.appended[0].data as { shape?: string };
	assert.equal(log.shape, "detached");
});

test("omit mode: no standalone call, window omitted, marker says so", async () => {
	const env = makeEnv();
	const res = await env.call({ turns: 1, guide: GUIDE, mode: "omit" });
	assert.equal(env.streamCalls.length, 0, "no LLM call in omit mode");
	assert.deepEqual(env.edits.map((e) => e.targetId), ["u2", "a2"]);
	const replacement = env.edits[0].replacement!.content;
	assert.match(replacement, /^\[post-fix · omitted 1 turn ·/);
	assert.doesNotMatch(replacement, /--- summary/);
	assert.ok(res.content[0].text.includes("omitted from context"));
	assert.equal(env.usages.length, 0, "no usage without a call");
});

test("provider failure: no edits, no log, loud tool error", async () => {
	const env = makeEnv({ behavior: { fail: true } });
	const res = await env.call({ turns: 1, guide: GUIDE });
	assert.ok(res.content[0].text.includes("failed"));
	assert.equal(env.edits.length, 0, "nothing applied");
	assert.equal(env.appended.length, 0, "no log entry");
});

test("abort (esc) cancels the standalone call — clean cancel, no edits, no log", async () => {
	// The standalone request carries pi's run abort signal (no bespoke timer):
	// esc kills it like any other pi LLM call, and nothing is applied.
	const env = makeEnv({ behavior: { abortHang: true } });
	const ac = new AbortController();
	const p = env.call({ turns: 1, guide: GUIDE }, ac.signal);
	await new Promise((r) => setTimeout(r, 10)); // let the call reach the hang
	ac.abort();
	const res = await p;
	assert.ok(res.content[0].text.includes("cancelled (aborted)"), "clean cancel message");
	assert.equal(env.edits.length, 0, "nothing applied");
	assert.equal(env.appended.length, 0, "no log entry");

	// An already-aborted signal: cancelled at once, same guarantees.
	const ac2 = new AbortController();
	ac2.abort();
	const res2 = await env.call({ turns: 1, guide: GUIDE }, ac2.signal);
	assert.ok(res2.content[0].text.includes("cancelled (aborted)"));
	assert.equal(env.edits.length, 0, "nothing applied");
	assert.equal(env.appended.length, 0, "no log entry");
});

test("empty or short summary: no edits (the window stays intact)", async () => {
	const env1 = makeEnv({ behavior: { noText: true } });
	const r1 = await env1.call({ turns: 1, guide: GUIDE });
	assert.ok(r1.content[0].text.includes("too short"));
	assert.equal(env1.edits.length, 0);

	const env2 = makeEnv({ behavior: { response: "ok" } });
	const r2 = await env2.call({ turns: 1, guide: GUIDE });
	assert.ok(r2.content[0].text.includes("too short"));
	assert.equal(env2.edits.length, 0);
});

test("older pi (no appendContextEdit): refused with a pointer at /compact", async () => {
	const env = makeEnv({ withAppendContextEdit: false });
	const res = await env.call({ turns: 1, guide: GUIDE });
	assert.ok(res.content[0].text.includes("does not support context edits"));
	assert.ok(res.content[0].text.includes("/compact"));
	assert.equal(env.streamCalls.length, 0, "no call wasted");
});

test("guards surface as tool errors: missing guide, both selectors, nothing settled", async () => {
	const env = makeEnv();
	assert.ok((await env.call({ turns: 1 })).content[0].text.includes("guide is required"));
	assert.ok((await env.call({ turns: 1, since: "x", guide: GUIDE })).content[0].text.includes("exactly one"));
	const onlyInflight = makeEnv({ entries: [msg("u1", "user", "solo task")] });
	assert.ok(
		(await onlyInflight.call({ turns: 1, guide: GUIDE })).content[0].text.includes("only the in-flight turn"),
	);
	assert.equal(env.streamCalls.length, 0);
	assert.equal(env.edits.length, 0);
});

test("the log renderer renders valid data and rejects garbage", () => {
	const env = makeEnv();
	const renderer = env.renderers.get(POSTFIX_LOG_CUSTOM_TYPE)!;
	const theme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t };
	const comp = renderer(
		{ data: { from: "u1", to: "a2", spans: 2, targetCount: 4, mode: "summary", guide: "g", ts: 1, tokensApprox: 123, summaryPreview: "s" } },
		{},
		theme,
	);
	assert.ok(comp, "renders");
	assert.equal(renderer({ data: { nope: true } }, {}, theme), undefined, "garbage renders nothing");
});