import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Minimal fake ExtensionAPI / context harness for unit-testing the extension
 * without a pi runtime. Handlers are captured by event name and invoked
 * directly with plain-object events.
 */

export type Handler = (event?: any, ctx?: any) => any;

export interface FakePi {
	pi: ExtensionAPI;
	handlers: Map<string, Handler[]>;
	/** Current fake session thinking level. */
	thinkingLevel: () => string;
	/** Levels setThinkingLevel was called with, in order. */
	thinkingLevelSets: () => string[];
}

export function createFakePi(options: { thinkingLevel?: string } = {}): FakePi {
	const handlers = new Map<string, Handler[]>();
	// Default to the ladder floor so tests that do not care about the
	// 0.2.1 thinking-lowering never see an extra step-down or notification.
	let level = options.thinkingLevel ?? "minimal";
	const sets: string[] = [];
	const pi = {
		on(event: string, handler: Handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {
				const index = list.indexOf(handler);
				if (index >= 0) list.splice(index, 1);
			};
		},
		getThinkingLevel() {
			return level;
		},
		setThinkingLevel(next: string) {
			level = next;
			sets.push(next);
		},
	};
	return {
		pi: pi as unknown as ExtensionAPI,
		handlers,
		thinkingLevel: () => level,
		thinkingLevelSets: () => sets,
	};
}

export function firstHandler(instance: FakePi, event: string): Handler {
	const list = instance.handlers.get(event);
	if (!list || list.length === 0) throw new Error(`no handler registered for "${event}"`);
	return list[0]!;
}

// ── turn_end (mechanism 1) helpers ─────────────────────────────────────────

export interface TurnCtxOptions {
	/** Text the fake distillation model returns (default: "DISTILLED SUMMARY"). */
	summaryText?: string;
	/** Make modelRegistry.complete() reject with this error. */
	completeError?: Error;
	/** Simulate a session with no active model. */
	noModel?: boolean;
}

export interface FakeTurnCtx {
	ctx: any;
	notifications: Array<{ message: string; level: string }>;
	lastPrompt: () => string | undefined;
	completeCalls: () => number;
}

export function createTurnCtx(options: TurnCtxOptions = {}): FakeTurnCtx {
	const notifications: Array<{ message: string; level: string }> = [];
	let lastPrompt: string | undefined;
	let completeCalls = 0;

	const ctx = {
		model: options.noModel ? undefined : { id: "test-model", provider: "test" },
		signal: undefined,
		ui: {
			notify: (message: string, level: string) => {
				notifications.push({ message, level });
			},
		},
		modelRegistry: {
			complete: async (
				_model: unknown,
				context: { messages: Array<{ content?: Array<{ text?: string }> }> },
				_options: unknown,
			) => {
				completeCalls += 1;
				if (options.completeError) throw options.completeError;
				lastPrompt = context.messages[0]?.content?.[0]?.text;
				const text = options.summaryText ?? "DISTILLED SUMMARY";
				return {
					role: "assistant",
					content: text ? [{ type: "text", text }] : [],
					stopReason: "stop",
				};
			},
		},
	};

	return {
		ctx,
		notifications,
		lastPrompt: () => lastPrompt,
		completeCalls: () => completeCalls,
	};
}

export function createTurnEndEvent(message: any, overrides: Record<string, unknown> = {}) {
	return {
		type: "turn_end",
		turnIndex: 0,
		message,
		toolResults: [],
		messageEntryId: "entry-42",
		toolResultEntryIds: [],
		outcome: "completed",
		entries: [],
		continue: false,
		context: {},
		...overrides,
	};
}

export function assistantMessage(content: any[], stopReason = "length") {
	return {
		role: "assistant",
		content,
		stopReason,
		api: "test-api",
		provider: "test",
		model: "test-model",
		usage: {},
		timestamp: Date.now(),
	};
}