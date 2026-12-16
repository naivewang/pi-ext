/**
 * Mock pi environment for testing extensions/qq.ts.
 *
 * The extension imports pi's types ONLY (no runtime dependency), so the
 * whole logic can be exercised against a mock ExtensionAPI + an in-memory
 * session tree that mirrors the shape of pi's JSONL entries.
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { MockSession, MockCtx } from "./types.ts";
import type { MockEntry, MockUsage } from "./types.ts";
import qqExtension from "../extensions/qq.ts";

// ---------------------------------------------------------------------------
// Agent behavior (what the model does after a user message is sent)
// ---------------------------------------------------------------------------

export interface AgentBehavior {
	/** Assistant reply text; null/undefined = the agent produces no text answer. */
	answer?: string | null;
	/** Tool name the model "attempts" before answering (exercises the guardrail). */
	toolCall?: string;
	/** Delay before the run settles, ms (default 20). */
	delayMs?: number;
	/** false = the run never settles (timeout tests). */
	settles?: boolean;
	/**
	 * Stream `message_update` events every `everyMs` for `totalMs` before
	 * settling — simulates a long, actively-streaming answer (e.g. a long
	 * reasoning chain). Exercises the activity-aware settle timeout.
	 */
	stream?: { everyMs: number; totalMs: number };
	/** Billed usage for the side answer (exercises session-stat preservation on prune). */
	usage?: MockUsage;
	/**
	 * Mid-turn direct-call behavior (ctx.modelRegistry.streamSimple):
	 *  - answer:  the text answer (default "mid-turn answer")
	 *  - fail:    streamSimple throws (registry-level failure → queue fallback)
	 *  - noText:  the result carries no text blocks (empty answer → fallback)
	 *  - hang:    the stream never yields and never ends on its own — only the
	 *             caller's abort (silence timeout) ends it (timeout tests)
	 *  - delayMs: delay before the (single) event
	 *  - usage:   attach usage to the result (appendUsage recording test)
	 */
	midTurn?: { answer?: string; fail?: boolean; noText?: boolean; hang?: boolean; delayMs?: number; usage?: MockUsage };
}

// ---------------------------------------------------------------------------
// Mock Pi
// ---------------------------------------------------------------------------

export interface ToolResult {
	block?: boolean;
	reason?: string;
}

export class MockPi {
	/** Handlers receive (event, ctx), mirroring pi. */
	listeners = new Map<string, Set<(event: unknown, ctx: unknown) => unknown>>();
	commands = new Map<string, { description: string; handler: (args: string, ctx: unknown) => Promise<void> | void }>();
	/** Listener count right after extension registration (permanent subs, e.g. session_start). */
	baselineActive = 0;
	sentMessages: string[] = [];
	appended: { type: string; data: unknown }[] = [];
	toolResults: (ToolResult | undefined)[] = [];
	/** Recorded direct mid-turn calls (ctx.modelRegistry.streamSimple). */
	streamCalls: { model: unknown; context: unknown; options: unknown }[] = [];
	/** pi.appendUsage records (mid-turn kind "qq-mid"). */
	usages: { kind: string; provider: string; model: string; usage: unknown; note?: string }[] = [];
	/** pi.sendMessage records (merged mid-turn Q&A). */
	sentCustomMessages: { message: { customType: string; content: unknown; display?: boolean }; options?: unknown }[] = [];
	/** pi.registerEntryRenderer records (customType → renderer). */
	entryRenderers = new Map<string, (entry: unknown, options: unknown, theme: unknown) => unknown>();
	session: MockSession;
	ctx: MockCtx;
	behavior: AgentBehavior;

	constructor(session: MockSession, ctx: MockCtx, behavior: AgentBehavior) {
		this.session = session;
		this.ctx = ctx;
		this.behavior = behavior;
	}

	on(event: string, handler: (event: unknown) => unknown): () => void {
		if (!this.listeners.has(event)) this.listeners.set(event, new Set());
		this.listeners.get(event)!.add(handler);
		return () => {
			this.listeners.get(event)?.delete(handler);
		};
	}

	/**
	 * pi emits events with createContext() — the BASE context, which lacks
	 * the command-only members (navigateTree, newSession, fork, waitForIdle,
	 * getSystemPromptOptions). Mirror that: handlers get a view without
	 * them, so a mode entered from an event context (resumed thread, the
	 * mid-turn gate's "f") exercises the same guards as in pi.
	 */
	eventContext(): MockCtx {
		const COMMAND_ONLY = new Set(["navigateTree", "newSession", "fork", "waitForIdle", "getSystemPromptOptions"]);
		return new Proxy(this.ctx, {
			get(target, prop) {
				if (typeof prop === "string" && COMMAND_ONLY.has(prop)) return undefined;
				const v = (target as unknown as Record<PropertyKey, unknown>)[prop];
				return typeof v === "function" ? v.bind(target) : v;
			},
		});
	}

	/** Invoke every registered handler for an event; returns their results. */
	emit(event: string, payload?: unknown): unknown[] {
		// Mirrors pi: handlers receive (event, ctx) — the reduced event ctx.
		const ctx = this.eventContext();
		return [...(this.listeners.get(event) ?? [])].map((h) => h(payload, ctx));
	}

	activeByEvent(event: string): number {
		return this.listeners.get(event)?.size ?? 0;
	}

	activeCount(): number {
		let n = 0;
		for (const s of this.listeners.values()) n += s.size;
		return n;
	}

	registerCommand(name: string, def: { description: string; handler: (args: string, ctx: unknown) => Promise<void> | void }): void {
		this.commands.set(name, def);
	}

	/** pi.appendEntry: a custom marker entry that also lands in the session tree. */
	appendEntry(type: string, data: unknown): void {
		this.appended.push({ type, data });
		const e = this.session.add("custom", undefined);
		e.customType = type;
		e.data = data as NonNullable<MockEntry["data"]>;
	}

	/** Mirrors pi's ExtensionAPI.appendUsage (newer than the oldest allowlisted pi). */
	appendUsage(record: { kind: string; provider: string; model: string; usage: unknown; note?: string }): void {
		this.usages.push(record);
	}

	/** Mirrors pi's ExtensionAPI.sendMessage — records the call and lands the
	 *  custom message in the session (the idle, no-triggerTurn append path;
	 *  this is what the mid-turn gate's "m" merge uses). */
	sendMessage(
		message: { customType: string; content: unknown; display?: boolean },
		options?: unknown,
	): void {
		this.sentCustomMessages.push({ message, options });
		const e = this.session.add("custom_message", undefined);
		e.customType = message.customType;
		e.data = { content: message.content, display: message.display };
	}

	/** Mirrors pi's ExtensionAPI.registerEntryRenderer. */
	registerEntryRenderer(
		customType: string,
		renderer: (entry: unknown, options: unknown, theme: unknown) => unknown,
	): void {
		this.entryRenderers.set(customType, renderer);
	}

	/**
	 * The fake mid-turn stream — ctx.modelRegistry.streamSimple delegates
	 * here (wired in makeEnv). Records the call; behavior comes from
	 * behavior.midTurn. The returned object mirrors the AssistantMessageEvent
	 * -Stream surface the extension uses: async iteration (events) + result().
	 */
	makeMidTurnStream(model: unknown, context: unknown, options?: unknown): unknown {
		this.streamCalls.push({ model, context, options });
		const cfg = this.behavior.midTurn ?? {};
		if (cfg.fail) throw new Error("mid-turn stream failed");
		const answer = cfg.noText ? "" : (cfg.answer ?? "mid-turn answer");
		const signal = (options as { signal?: AbortSignal } | undefined)?.signal;
		return {
			async *[Symbol.asyncIterator]() {
				if (cfg.hang) {
					// Never yields, never ends on its own — only the caller's
					// abort (silence timeout) ends the iteration.
					if (signal && !signal.aborted)
						await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
					return;
				}
				await new Promise((r) => setTimeout(r, cfg.delayMs ?? 0));
				if (answer) yield { type: "text_delta", delta: answer };
			},
			async result() {
				return {
					role: "assistant",
					content: answer ? [{ type: "text", text: answer }] : [],
					stopReason: "stop",
					usage: cfg.usage,
				};
			},
		};
	}

	/** pi.sendUserMessage: appends the user entry, then simulates the agent run. */
	sendUserMessage(text: string): void {
		this.beginRun(text);
	}

	/** Simulate the agent executing a user message (append entry, run, settle). */
	beginRun(text: string): void {
		this.sentMessages.push(text);
		this.session.add("message", { role: "user", content: text });
		this.ctx.idle = false;
		if (this.behavior.settles === false) {
			// The run never emits agent_settled (broken/lost settle event), but
			// the session itself goes idle — the realistic failure mode.
			this.ctx.idle = true;
			return;
		}
		if (this.behavior.stream) {
			// Actively-streaming run: emit message_update on an interval for the
			// whole duration, then finish. The updates keep re-arming the
			// activity-aware settle timer, so the run settles even if totalMs is
			// far longer than settleTimeoutMs.
			const { everyMs, totalMs } = this.behavior.stream;
			let elapsed = 0;
			const tick = () => {
				this.emit("message_update", {});
				elapsed += everyMs;
				if (elapsed >= totalMs) this.finishRun();
				else setTimeout(tick, everyMs);
			};
			setTimeout(tick, everyMs);
			return;
		}
		setTimeout(() => this.finishRun(), this.behavior.delayMs ?? 20);
	}

	/** The run ends: optional tool-call attempt, optional answer, then settle. */
	finishRun(): void {
		if (this.behavior.toolCall) {
			const results = this.emit("tool_call", { toolName: this.behavior.toolCall, input: {} });
			this.toolResults.push(...(results as (ToolResult | undefined)[]));
		}
		const answer = this.behavior.answer;
		if (typeof answer === "string") {
			this.session.add("message", {
				role: "assistant",
				content: [{ type: "text", text: answer }],
				usage: this.behavior.usage,
				provider: "mock",
				model: "mock-model",
			});
		}
		this.ctx.idle = true;
		this.emit("agent_settled", {});
	}
}

// ---------------------------------------------------------------------------
// Env factory + helpers
// ---------------------------------------------------------------------------

export interface Env {
	pi: MockPi;
	session: MockSession;
	ctx: MockCtx;
	behavior: AgentBehavior;
}

/** Build a fresh environment with a seeded main conversation. */
export function makeEnv(behavior: AgentBehavior = {}): Env {
	const session = new MockSession();
	session.seed();
	const ctx = new MockCtx(session);
	const pi = new MockPi(session, ctx, behavior);
	// Wire the direct-call registry to the mock pi (the extension checks
	// typeof streamSimple === "function" before taking the mid-turn path).
	ctx.modelRegistry = {
		streamSimple: (model: unknown, context: unknown, options?: unknown) => pi.makeMidTurnStream(model, context, options),
	};
	(qqExtension as unknown as (pi: unknown) => void)(pi);
	pi.baselineActive = pi.activeCount();
	return { pi, session, ctx, behavior };
}

/** Invoke a registered command handler. */
export function run(env: Env, name: string, args: string): Promise<void> {
	const cmd = env.pi.commands.get(name);
	if (!cmd) throw new Error(`command /${name} not registered`);
	return Promise.resolve(cmd.handler(args, env.ctx as unknown as ExtensionCommandContext));
}

/** Simulate a main-conversation run (NOT via the extension) for queue tests. */
export function externalRun(
	env: Env,
	opts: { settleAfterMs?: number; answer?: string; text?: string; then?: () => void },
): void {
	env.session.add("message", { role: "user", content: opts.text ?? "external task" });
	env.ctx.idle = false;
	setTimeout(
		() => {
			if (opts.answer) env.session.add("message", { role: "assistant", content: [{ type: "text", text: opts.answer }] });
			env.ctx.idle = true;
			env.pi.emit("agent_settled", {});
			opts.then?.();
		},
		opts.settleAfterMs ?? 30,
	);
}

/** Poll until cond() is true (or fail). */
export async function waitFor(cond: () => boolean, what: string, ms = 3000): Promise<void> {
	const start = Date.now();
	while (!cond()) {
		if (Date.now() - start > ms) throw new Error(`timed out waiting for: ${what}`);
		await new Promise((r) => setTimeout(r, 5));
	}
}

/** True while the extension is in PENDING (waiting for a keypress). */
export const isPending = (env: Env): boolean => env.ctx.terminal.size > 0;

/**
 * Faithful to pi: the input-event context (createContext) does NOT expose
 * navigateTree — only command contexts (createCommandContext) do. The mock
 * otherwise hands the same full MockCtx to both, which is exactly the
 * divergence that let /nvm "work" in tests while crashing in pi with
 * "ctx.navigateTree is not a function". So input handlers get a view of the
 * context with navigateTree removed.
 */
export function inputContext(ctx: MockCtx): MockCtx {
	return new Proxy(ctx, {
		get(target, prop) {
			if (prop === "navigateTree") return undefined;
			const v = (target as unknown as Record<PropertyKey, unknown>)[prop];
			return typeof v === "function" ? v.bind(target) : v;
		},
	});
}

/**
 * Submit text the way pi's editor would (agent-session prompt()):
 *  1. if the text is a registered slash command, dispatch it IMMEDIATELY
 *     (before the input event — extension commands manage their own LLM
 *     interaction and cannot be intercepted by input handlers);
 *  2. otherwise fire the `input` event — handlers run in registration
 *     order, and a `{action: "handled"}` result short-circuits the rest (pi
 *     consumes it);
 *  3. otherwise it becomes a plain model message (what pi does with unknown
 *     slash text too).
 * NOTE: in side-thread mode a plain-text submission resolves when the
 * resulting side ANSWER settles — there is no keypress to press. For the
 * first answer (no mode yet) it resolves at the keypress instead: fire it
 * (const p = submitInput(...)), wait for PENDING, press, then await p.
 */
export async function submitInput(
	env: Env,
	text: string,
	source: "interactive" | "rpc" | "extension" = "interactive",
): Promise<"consumed" | "command" | "message"> {
	if (text.startsWith("/")) {
		const space = text.indexOf(" ");
		const name = space === -1 ? text.slice(1) : text.slice(1, space);
		const cmd = env.pi.commands.get(name);
		if (cmd) {
			await cmd.handler(space === -1 ? "" : text.slice(space + 1), env.ctx as unknown as ExtensionCommandContext);
			return "command";
		}
	}
	for (const h of env.pi.listeners.get("input") ?? []) {
		const r = (await h({ type: "input", text, source }, inputContext(env.ctx))) as { action?: string } | undefined;
		if (r?.action === "handled") return "consumed";
	}
	env.pi.sentMessages.push(text);
	// Faithful to pi: an unconsumed input becomes a user message on the
	// current leaf (which, if it lands after a thread root, absorbs the
	// thread into the conversation).
	env.session.add("message", { role: "user", content: text });
	return "message";
}
