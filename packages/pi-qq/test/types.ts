/** Shared mock types (kept separate so mock.ts and qq.test.ts don't cycle). */

/** Mirrors pi's Usage (the subset the session stats read). */
export interface MockUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite1h?: number;
	reasoning?: number;
	totalTokens: number;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

/** Build a MockUsage from input/output token counts (cost zeroed for tests). */
export function mkUsage(input: number, output: number): MockUsage {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

export interface MockEntry {
	id: string;
	type: string; // "message" | "custom" | "usage" | ...
	customType?: string; // set when type === "custom" (mirrors pi's CustomEntry)
	data?: {
		question?: string;
		fork?: boolean;
		closed?: boolean;
		// "qq-mid" note entry (mid-turn direct answer):
		label?: string;
		answer?: string;
		sessionId?: string;
		ts?: number;
		// custom_message entry (merged mid-turn Q&A), mirroring pi's CustomMessage:
		content?: unknown;
		display?: boolean;
	}; // CustomEntry.data
	parentId: string | null;
	message?: { role: string; content: unknown; usage?: MockUsage; provider?: string; model?: string; responseModel?: string };
	// usage-entry fields (type === "usage"), mirroring pi's UsageEntry:
	usage?: MockUsage;
	kind?: string;
	provider?: string;
	model?: string;
}

export class MockSession {
	entries = new Map<string, MockEntry>();
	leafId: string | null = null;
	sessionId = "session-1";
	private n = 0;

	// SessionManager method surface (the extension calls these):
	getLeafId(): string | null {
		return this.leafId;
	}
	getSessionId(): string {
		return this.sessionId;
	}
	getBranch(leafId?: string): MockEntry[] {
		return this.branch(leafId);
	}

	add(
		type: string,
		message?: {
			role: string;
			content: unknown;
			usage?: MockUsage;
			provider?: string;
			model?: string;
			responseModel?: string;
		},
		parentId?: string,
	): MockEntry {
		const parent = parentId !== undefined ? parentId : this.leafId;
		const e: MockEntry = { id: `e${++this.n}`, type, parentId: parent, message };
		this.entries.set(e.id, e);
		this.leafId = e.id;
		return e;
	}

	/** Mirrors pi's SessionManager.appendUsage (child of current leaf, advances leaf). */
	appendUsage(kind: string, provider: string, model: string, usage: MockUsage, note?: string): MockEntry {
		const e: MockEntry = { id: `e${++this.n}`, type: "usage", parentId: this.leafId, usage, kind, provider, model };
		this.entries.set(e.id, e);
		this.leafId = e.id;
		return e;
	}

	/**
	 * Mirrors pi's SessionManager.buildSessionProjection — the real one is
	 * compaction-aware; the mock projects the branch's message entries (the
	 * extension feeds them through pi's REAL convertToLlm at runtime).
	 */
	buildSessionProjection(): { messages: Array<{ role: string; content: unknown }> } {
		const messages: Array<{ role: string; content: unknown }> = [];
		for (const e of this.getBranch()) {
			if (e.type === "message" && e.message) messages.push(e.message as { role: string; content: unknown });
		}
		return { messages };
	}

	/** Entries from the root to the given leaf (default: current leaf). */
	branch(leafId?: string): MockEntry[] {
		let cur = leafId ?? this.leafId;
		const out: MockEntry[] = [];
		while (cur && this.entries.has(cur)) {
			out.unshift(this.entries.get(cur)!);
			cur = this.entries.get(cur)!.parentId;
		}
		return out;
	}

	/**
	 * A small main conversation so a branch point exists. The main answer
	 * carries a known usage (100 tokens) so tests can check that the session
	 * stats still see the main conversation's tokens alongside any preserved
	 * side-thread usage.
	 */
	seed(): void {
		this.add("message", { role: "user", content: "main question" });
		this.add("message", {
			role: "assistant",
			content: [{ type: "text", text: "main answer" }],
			usage: mkUsage(60, 40),
		});
	}

	/**
	 * True-deletion tier simulation: tests set `pruneBranches` to make
	 * dropThread take the PRUNE tier (it is undefined by default, i.e.
	 * "unpatched pi" — the ladder then falls to rewind).
	 */
	pruneBranches?: (keepLeafId?: string) => number;
	/** keepLeafIds passed to pruneBranches. */
	pruneCalls: string[] = [];
	/** Drop every branch not on the root→keepLeafId path; re-pin the leaf. */
	pruneSim(keepLeafId?: string): number {
		const target = keepLeafId ?? this.leafId;
		const keep = new Set<string>();
		let cur: string | null | undefined = target;
		while (cur && this.entries.has(cur)) {
			keep.add(cur);
			cur = this.entries.get(cur)!.parentId;
		}
		const before = this.entries.size;
		for (const id of [...this.entries.keys()]) if (!keep.has(id)) this.entries.delete(id);
		this.leafId = target;
		this.pruneCalls.push(target ?? "");
		return before - this.entries.size;
	}

	/** Find the entry whose user text starts with a prefix (side messages are "qq: ..."). */
	findUserEntry(prefix: string): MockEntry | undefined {
		return this.branch().find(
			(e) => e.type === "message" && e.message?.role === "user" && typeof e.message.content === "string" && (e.message.content as string).startsWith(prefix),
		);
	}
}

export class MockCtx {
	/** Mirrors pi's ExtensionCommandContext.sessionManager. */
	sessionManager: MockSession;
	idle = true;
	notifs: { message: string; level?: string }[] = [];
	statuses: { key: string; status: string | undefined }[] = [];
	terminal = new Set<(data: string) => { consume?: boolean } | undefined>();
	navigatedTo: string[] = [];
	model = { id: "mock-model", provider: "mock" };
	/**
	 * Mirrors pi's ExtensionContext.modelRegistry — makeEnv wires
	 * streamSimple to the mock pi's fake mid-turn stream. Tests can set it to
	 * undefined to simulate an older pi (no direct calls possible → the
	 * extension skips the mid-turn path silently and queues).
	 */
	modelRegistry?: { streamSimple: (model: unknown, context: unknown, options?: unknown) => unknown };
	contextUsage: { tokens: number | null; contextWindow: number } | null = null;
	/**
	 * Fork simulation: tests install this to document the regression guard —
	 * dropThread must NEVER take a fork tier (a fork duplicates the session
	 * file in /resume per dismiss).
	 */
	fork?: (entryId: string, options?: { position?: "before" | "at"; withSession?: (c: { ui: { notify: (m: string, l?: string) => void } }) => void | Promise<void> }) => Promise<{ cancelled: boolean }>;
	forkCalls: Array<{ entryId: string; options?: { position?: "before" | "at"; withSession?: unknown } }> = [];
	/** Notices emitted through the withSession callback after a simulated fork. */
	forkReplacedNotifs: { message: string; level?: string }[] = [];
	/** Install a successful fork simulation (records calls, fires withSession). */
	installForkSim(): void {
		this.fork = async (entryId, options) => {
			this.forkCalls.push({ entryId, options });
			if (options?.withSession)
				await options.withSession({
					ui: {
						notify: (message, level) => {
							this.forkReplacedNotifs.push({ message, level });
						},
					},
				});
			return { cancelled: false };
		};
	}
	/** Autocomplete wrapper factories passed to ui.addAutocompleteProvider. */
	autocompleteFactories: Array<(current: unknown) => unknown> = [];
	/** setEditorComponent calls, in order (last = current; undefined = default). */
	editorComponents: Array<unknown> = [];
	get editorComponent(): unknown {
		return this.editorComponents[this.editorComponents.length - 1] ?? undefined;
	}

	constructor(session: MockSession) {
		this.sessionManager = session;
	}

	isIdle(): boolean {
		return this.idle;
	}

	/** Mirrors pi's guard: refuse to navigate while a run/compaction is active. */
	async navigateTree(leafId: string): Promise<void> {
		if (!this.sessionManager.entries.has(leafId)) throw new Error(`navigateTree: no such leaf ${leafId}`);
		if (!this.idle) throw new Error("navigateTree: session busy");
		this.sessionManager.leafId = leafId;
		this.navigatedTo.push(leafId);
	}

	getContextUsage(): { tokens: number | null; contextWindow: number } {
		return this.contextUsage ?? { tokens: null, contextWindow: 0 };
	}

	ui = {
		addAutocompleteProvider: (factory: (current: unknown) => unknown) => {
			this.autocompleteFactories.push(factory);
		},
		setEditorComponent: (factory: unknown) => {
			this.editorComponents.push(factory);
		},
		notify: (message: string, level?: string) => {
			this.notifs.push({ message, level });
		},
		setStatus: (key: string, status: string | undefined) => {
			this.statuses.push({ key, status });
		},
		onTerminalInput: (handler: (data: string) => { consume?: boolean } | undefined): (() => void) => {
			this.terminal.add(handler);
			return () => {
				this.terminal.delete(handler);
			};
		},
	};

	/** Simulate a physical keypress while PENDING; returns the handler results. */
	press(data: string): ({ consume?: boolean } | undefined)[] {
		const handlers = [...this.terminal];
		if (handlers.length === 0) throw new Error("press() but no terminal handler active (not PENDING)");
		return handlers.map((h) => h(data));
	}

	/** Find a notification whose message matches. */
	notifyOf(pred: (m: string) => boolean): { message: string; level?: string } | undefined {
		return this.notifs.find((n) => pred(n.message));
	}
}
