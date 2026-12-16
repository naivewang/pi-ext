/**
 * /qq — quick side questions that don't pollute the conversation (Claude Code's /btw, for pi).
 *
 * Six commands:
 *
 *  /qq <question>            side question, no tools
 *  /qqro <question>          side question, read-only tools only (read, grep, find, ls)
 *  /ro                       (side thread) toggle follow-ups between no-tools and read-only
 *  /sub                      (side thread) start a sub-thread from the current position —
 *                             it stays part of the SAME side session (visible in /tree and
 *                             on resume); /nvm and /merge always act on the WHOLE session.
 *                             (Named /sub, not /fork: pi's built-in /fork — fork the
 *                             SESSION — wins the exact match in interactive mode.)
 *  /merge                    (side thread) keep EVERYTHING (initial /qq + follow-ups +
 *                             sub-threads) as conversation — the side session becomes
 *                             mainline and the mode ends
 *  /nvm                      (side thread) "never mind" — drop the WHOLE side session
 *                             (initial /qq + follow-ups + sub-threads) and return to the
 *                             main conversation
 *
 *  Neither side-question command touches the active tool set: the request is a
 *  byte-identical prefix extension of your last turn, so on llama.cpp/vLLM
 *  it costs ZERO extra prefill (the cache only grows). Tool policy is
 *  two-layer:
 *    1. the prompt note asks the model to comply (no tools / read-only);
 *    2. a hard guardrail: a tool_call handler is active for the duration of
 *       the side turn and BLOCKS any call outside the allow-list.
 *       The model receives the block reason as a tool error and falls back
 *       to answering in text. A rogue write/bash can therefore never
 *       execute during a side question.
 *
 * The Q&A takes over the main transcript like a normal turn. It STAYS there —
 * read it in place at your own pace. The FIRST side answer ends in a
 * keypress choice:
 *
 *   f    → side-thread mode: the side branch stays and the input goes back
 *          to you. From now on, PLAIN TEXT in the editor runs as the next
 *          side question (no /qq needed); /ro toggles the tool policy;
 *          /sub starts a sub-thread (still part of the session); /merge
 *          keeps it all as conversation; /nvm drops the whole session.
 *          Inside the mode there is NO keypress after a follow-up answer
 *          — it just stays on the branch and you keep typing follow-ups
 *          until /merge, /nvm (or a real turn absorbs the thread).
 *   m    → MERGE: no rewind — the whole thread becomes part of the
 *          conversation and the next message continues right after it.
 *   any  → DISMISS: the WHOLE side thread (every question and answer in
 *          it) is rewound away and the conversation continues as if it
 *          never happened (mechanism: append Q&A on a side branch of pi's
 *          session tree, then navigateTree() back to the thread root).
 *
 *  Built-in pi commands (/new, /fork, /resume, /compact, /tree, …) are
 *  handled by pi before any extension can see them, so the mode detects
 *  their EFFECTS via session events (session_start / session_compact /
 *  session_tree) and ends itself: the thread is absorbed or orphaned, and
 *  plain text goes back to the main conversation. (The sub-thread command
 *  is /sub for the same reason: pi's built-in /fork wins the exact match.
 *
 *  The mode is also visible at all times:
 *    - the editor's top border switches to a "qq side thread" title
 *      (setEditorComponent with a CustomEditor subclass), and the footer
 *      status shows the live tool policy;
 *    - the slash-command list adapts (pi has no unregister, so via an
 *      autocomplete filter): inside the thread /qq and /qqro disappear
 *      (plain text is the question), outside it /ro and /nvm disappear.
 *      Hidden commands are still typeable — /qq inside the thread simply
 *      asks the next question, /ro and /nvm outside it only warn.
 *
 * Side questions:
 *   - MID-TURN (config.midTurn, default on): /qq while the agent is busy is
 *     answered RIGHT NOW via a direct model call — the same context the
 *     session would send (compaction-aware), no tools, nothing queued.
 *     The answer is persisted as a "qq-mid" note in the transcript (it is
 *     NOT part of the conversation context) and the f/m/d choice is
 *     DEFERRED: the gate (f follow-up · m merge into the conversation ·
 *     d dismiss) is offered when the flow settles. On any failure the
 *     question falls back to the queue path below. /qqro never mid-turns
 *     (its read-only guardrail is a real session turn); follow-ups inside
 *     a side thread also queue (serial turn semantics).
 *   - QUEUED (fallback / /qqro / in-thread follow-ups): the question
 *     waits for the flow to fully settle (agent_settled is the final
 *     boundary — retries, continuations included) and then runs. Aborting
 *     the flow also unblocks. Strictly serial, so single-slot llama.cpp
 *     (-np 1) is fine — a mid-turn direct call shares the same queue and
 *     gets a slot between the main turn's tool calls.
 *   - cancel auto-compaction for the duration of the side turn: a side
 *     question must never compact the MAIN conversation (if the compaction
 *     entry were stranded on the main line, it would truncate the real
 *     history out of context)
 *   - never leave the session stuck: the rewind waits for true idle
 *     (no run, no compaction) before navigating
 *
 * Inline-mode mechanics:
 *   1. homeLeaf = current leaf; append a marker entry.
 *   2. sendUserMessage("<label>: <question>") — appears in the transcript,
 *      agent streams the answer inline. Subscribe to agent_settled BEFORE
 *      sending (it is the final boundary: retries, auto-compaction and
 *      queued continuations are all done).
 *   3. On settled, if an assistant reply exists: enter PENDING state.
 *      - First answer (no mode yet): footer status + notification tell you
 *        the choices. A persistent keypress gate waits: m merges (no
 *        rewind), f opens the side thread, d dismisses (rewinds the whole
 *        thread to its root). Any other key is swallowed and the gate stays
 *        armed — a stray keypress can no longer dismiss the thread by
 *        accident. Only an explicit f / m / d leaves the pending state.
 *      - Follow-up answer (mode active): NO keypress — the answer stays on
 *        the branch, a status + notification point at the input box, and
 *        the next plain text is simply the next follow-up. (A single-key
 *        gate would eat the first character of whatever you type.)
 *   4. If no assistant reply was produced (aborted before answering), rewind
 *      immediately — nothing to read.
 *
 * After a dismiss, the thread is dropped by the first tier that works
 * (see dropThread): when the SessionManager self-patch is active (running pi
 * is one of config.patchTargetPiVersions) the thread is PRUNED from the
 * session file — physically gone; on any other pi it is rewound in place
 * (dead branch left in /tree). It is NEVER forked away: a fork would
 * duplicate the whole history in /resume once per dismiss.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CustomEditor, SessionManager, convertToLlm } from "@earendil-works/pi-coding-agent";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	InputEvent,
	InputEventResult,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
// Entry-renderer components (the registerEntryRenderer pattern). pi-tui is a
// transitive dependency of pi-coding-agent; the runtime resolves it through
// pi's own copy (the extension loader aliases it), the typecheck against the
// pinned devDependency.
import { Box, Text } from "@earendil-works/pi-tui";

// pi's EditorFactory (ui.setEditorComponent's factory) is not re-exported
// from the package root, and the exports map blocks deep imports — so the
// argument types are derived from the ui type itself.
type QqEditorFactory = NonNullable<Parameters<ExtensionCommandContext["ui"]["setEditorComponent"]>[0]>;
type QqEditorArgs = QqEditorFactory extends (...args: infer A) => unknown ? A : never;

/**
 * Timeouts (ms). Exported so tests can shrink them (and so the impatient
 * can tune them) without touching the logic.
 */
export const config = {
	/**
	 * How long the side turn may go SILENT (no streaming output, no tool
	 * activity) before it is declared hung. The clock re-arms on every sign of
	 * life, so a long-but-active answer (e.g. a long reasoning stream) never
	 * times out — only a run that produces nothing for this long does.
	 */
	settleTimeoutMs: 5 * 60 * 1000,
	/** How long to wait for true idle before declaring a rewind failed. */
	idleTimeoutMs: 60 * 1000,
	/** How long a queued question may wait for the agent to settle. */
	queueTimeoutMs: 2 * 60 * 60 * 1000,
	/**
	 * Answer /qq MID-TURN: while the session is busy, a direct model call
	 * (no queueing) produces the answer right away; it is persisted as a
	 * "qq-mid" note entry and the f/m/d choice is deferred until the flow
	 * settles. Falls back to the queue path on any failure. Only /qq (text-
	 * only by design) and only outside a side thread — /qqro keeps the
	 * read-only guardrail (a real session turn) and follow-ups keep their
	 * serial turn semantics.
	 */
	midTurn: true,
	/**
	 * The pi versions the pruneBranches self-patch may install on. An explicit
	 * allowlist, NOT a semver range: the patch touches private-by-convention
	 * internals (_buildIndex, _rewriteFile, byId, fileEntries, leafId), so a
	 * version is added only after confirming those methods are unchanged
	 * (1.1.0, 1.2.0, 1.3.0, 1.4.0, the whole 1.5 line 1.5.0–1.5.2, whose
	 * SessionManager is byte-identical across all three, 1.6.0, 1.7.0, and
	 * 1.9.0, whose _buildIndex/_rewriteFile/fileEntries/byId/leafId were
	 * re-verified: _buildIndex still clears+rebuilds byId/labels/leaf from
	 * fileEntries and pins the leaf to the last non-"session" entry;
	 * _rewriteFile still rewrites the session file as JSONL over fileEntries
	 * (1.9.0 additionally mkdirSyncs the dirname first — harmless to the
	 * patch). 1.10.0 was re-verified: no native pruneBranches, _buildIndex
	 * still clears+rebuilds byId/labels/leaf from fileEntries and pins the leaf
	 * to the last non-"session" entry, _rewriteFile still mkdirSyncs the dirname
	 * and rewrites the session file as JSONL over fileEntries, and entries
	 * still carry id/parentId. 1.8.0 is NOT listed: it was never installed
	 * locally, so its internals were never verified — the allowlist only ever
	 * takes verified versions. On any other pi the patch does not install and
	 * drops degrade to an in-place rewind.
	 */
	patchTargetPiVersions: ["1.1.0", "1.2.0", "1.3.0", "1.4.0", "1.5.0", "1.5.1", "1.5.2", "1.6.0", "1.7.0", "1.9.0", "1.10.0"],
};

// ── True deletion of dismissed threads: additive SessionManager self-patch ──
//
// Mainline pi is append-only: a dismissed thread can at best be ORPHANED
// (leaf moved back; the entries stay in the file/tree). This extension
// closes that gap by ADDITIVELY installing `pruneBranches(keepLeafId?)` on
// SessionManager.prototype at load time — and ONLY when the running pi is
// one of config.patchTargetPiVersions (a verified allowlist). Additive by design:
// an existing (native) pruneBranches is never overridden, and a version
// mismatch leaves the class untouched (the drop ladder degrades to an
// in-place rewind instead of risking a bad rewrite). In-memory only —
// uninstalling the extension leaves pi completely untouched.

/** Structural view of the SessionManager internals the patch relies on. */
interface SessionManagerInternal {
	fileEntries: Array<{ type: string; id: string; parentId: string | null }>;
	byId: Map<string, { id: string; parentId: string | null }>;
	leafId: string | null;
	_buildIndex(): void;
	_rewriteFile(): void;
}

export interface PruneInstallStatus {
	installed: boolean;
	/** True when pi already ships a native pruneBranches (we stand down). */
	native?: boolean;
	/** Why the patch was not installed (installed === false). */
	reason?: string;
}

/**
 * Version of the RUNNING pi package (the extension loads inside it).
 * pi's exports map has no "require" condition, so plain require.resolve is
 * not an option; try several anchors and validate the package NAME at each
 * candidate (a wrong package.json must never be trusted):
 *  A. import.meta.resolve (ESM "import" condition — the running pi)
 *  B. walk up from this file (repo/dev layout: our own node_modules)
 *  C. the process entry point (production: pi's own dist entry)
 */
function readPiVersion(): string | undefined {
	const candidates: string[] = [];
	const meta = import.meta as { resolve?: (s: string) => string };
	if (typeof meta.resolve === "function") {
		try {
			candidates.push(join(dirname(fileURLToPath(meta.resolve("@earendil-works/pi-coding-agent"))), "..", "package.json"));
		} catch {
			// fall through
		}
	}
	for (let dir = dirname(fileURLToPath(import.meta.url)); ; dir = dirname(dir)) {
		candidates.push(join(dir, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"));
		if (dir === dirname(dir)) break;
	}
	if (process.argv[1]) candidates.push(join(dirname(process.argv[1]), "..", "package.json"));
	for (const p of candidates) {
		try {
			const pkg = JSON.parse(readFileSync(p, "utf8")) as { name?: string; version?: string };
			if (pkg.name === "@earendil-works/pi-coding-agent" && typeof pkg.version === "string") return pkg.version;
		} catch {
			// try the next candidate
		}
	}
	return undefined;
}

/**
 * Install `pruneBranches(keepLeafId?)` on SessionManager.prototype when
 * (and only when) the running pi is one of config.patchTargetPiVersions and
 * the required internals are present. Idempotent.
 *
 * The installed method keeps only the root→keepLeafId path, drops every
 * other branch, rebuilds pi's own in-memory index (_buildIndex), re-pins
 * the leaf, and rewrites the session file (_rewriteFile). Returns the
 * number of removed entries.
 */
export function installSessionPrune(): PruneInstallStatus {
	const version = readPiVersion();
	if (!version || !config.patchTargetPiVersions.includes(version)) {
		return { installed: false, reason: `pi ${version ?? "unknown"} not in supported [${config.patchTargetPiVersions.join(", ")}]` };
	}
	const proto = SessionManager.prototype as unknown as Record<string, unknown>;
	if (typeof proto.pruneBranches === "function") return { installed: true, native: true };
	if (typeof proto._buildIndex !== "function" || typeof proto._rewriteFile !== "function") {
		return { installed: false, reason: "SessionManager internals (_buildIndex/_rewriteFile) missing" };
	}
	(proto as { pruneBranches: unknown }).pruneBranches = function (this: SessionManagerInternal, keepLeafId?: string): number {
		const target = keepLeafId ?? this.leafId;
		if (!target || !this.byId.has(target)) throw new Error(`pruneBranches: unknown entry ${String(target)}`);
		const keep = new Set<string>();
		for (let id: string | null = target; id; id = this.byId.get(id)?.parentId ?? null) keep.add(id);
		const before = this.fileEntries.length;
		this.fileEntries = this.fileEntries.filter((e) => e.type === "session" || keep.has(e.id));
		this._buildIndex(); // pi's own state rebuild (byId, labels, leaf)
		this.leafId = target; // _buildIndex pins the leaf to last-in-file; re-pin
		this._rewriteFile(); // pi's own file writer
		return before - this.fileEntries.length;
	};
	return { installed: true };
}

/** Set once when the extension loads (module-global: the patch is on the
 *  prototype, i.e. process-global, so a module-global status matches it). */
let pruneStatus: PruneInstallStatus = { installed: false, reason: "not installed yet" };

/**
 * Editor variant shown while the side thread is open: the top border
 * carries the mode title so the input box never masquerades as the main
 * conversation. All app keybindings are preserved (interactive mode copies
 * them onto any CustomEditor subclass).
 */
class QqSideEditor extends CustomEditor {
	private readonly title: () => string;

	constructor(
		tui: QqEditorArgs[0],
		theme: QqEditorArgs[1],
		keybindings: QqEditorArgs[2],
		title: () => string,
	) {
		super(tui, theme, keybindings);
		this.title = title;
	}

	protected override renderTopBorder(width: number, hiddenLineCount: number): string {
		// Live getter: the sub-thread depth changes while the mode is on.
		const title = ` ${this.title()} `;
		if (width < 2 + title.length) return super.renderTopBorder(width, hiddenLineCount);
		return this.borderColor(`──${title}` + "─".repeat(width - 2 - title.length));
	}
}

/** Structural mirror of pi-ai's ImageContent (avoids importing pi-ai directly). */
type QqImage = { type: "image"; data: string; mimeType: string };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Wait for the next agent settle. Subscribe BEFORE re-checking idle so a
 * settle landing in the gap between the caller's check and the subscription
 * cannot be missed. Resolves false after config.queueTimeoutMs so a broken
 * settle can never wedge /qq (and the inFlight guard) forever.
 */
async function waitUntilSettled(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<boolean> {
	let resolveSettled: () => void;
	const settled = new Promise<void>((r) => (resolveSettled = r));
	const off = pi.on("agent_settled", () => resolveSettled());
	let queueTimer: ReturnType<typeof setTimeout> | undefined;
	try {
		if (ctx.isIdle()) return true; // settled in the gap between check and subscribe
		const timeout = new Promise<"timeout">((r) => {
			queueTimer = setTimeout(() => r("timeout"), config.queueTimeoutMs);
		});
		const result = await Promise.race([settled.then(() => "settled" as const), timeout]);
		return result === "settled";
	} finally {
		if (queueTimer !== undefined) clearTimeout(queueTimer);
		off();
	}
}

/** navigateTree refuses while a run or compaction is active; wait for true idle. */
async function waitUntilIdle(ctx: ExtensionCommandContext, timeoutMs: number): Promise<boolean> {
	const start = Date.now();
	while (!ctx.isIdle()) {
		if (Date.now() - start > timeoutMs) return false;
		await sleep(100);
	}
	return true;
}

/**
 * Rewind to a target leaf: no-op if the session was swapped or we're already
 * there; wait for true idle first (navigateTree refuses while a run or
 * compaction is active); re-check both before navigating.
 */
async function rewindLeaf(ctx: ExtensionCommandContext, sessionId: string, target: string): Promise<void> {
	if (ctx.sessionManager.getSessionId() !== sessionId || ctx.sessionManager.getLeafId() === target) return;
	if (!(await waitUntilIdle(ctx, config.idleTimeoutMs))) {
		throw new Error("session still busy after 60s — nothing was rewound");
	}
	// pi hands event handlers the BASE context (createContext), which does
	// NOT expose navigateTree — only command contexts do. A side thread
	// entered from an event context (a resumed thread, or the mid-turn
	// gate's "f") would otherwise crash here with a TypeError on a failed
	// follow-up rewind. Fail loud and actionable instead (runInline turns
	// the throw into a "rewind failed" notification; /nvm still works — it
	// runs on a command context).
	if (typeof ctx.navigateTree !== "function") {
		throw new Error(
			"this pi context cannot navigate the session tree (event contexts lack navigateTree) — nothing was rewound; /nvm can still drop the thread",
		);
	}
	if (ctx.sessionManager.getSessionId() === sessionId && ctx.sessionManager.getLeafId() !== target) {
		await ctx.navigateTree(target);
	}
}

// ---------------------------------------------------------------------------
// Side question: take over the transcript, dismiss/merge on next keypress
// ---------------------------------------------------------------------------

/** A side thread: root is the leaf before the thread's first question. */
interface ThreadState {
	root: string | null;
	sessionId: string | null;
	/** Number of /sub sub-threads opened in this thread (title/status only —
	 *  /nvm and /merge always span everything since the first /qq). */
	forks: number;
}

/** The mode-scoped commands, for the near-miss check in onModeInput. */
const MODE_SCOPED_COMMANDS = ["/ro", "/sub", "/merge", "/nvm"] as const;

/**
 * If `text` is a MISTYPED mode command — it starts with the command token
 * but is neither the exact command nor "command + space" (e.g. "/nvm'",
 * "/subx", "/merge!") — return the intended command; otherwise null.
 * A near-miss is a typo, not a command: in the thread it is just text.
 */
function nearMissModeCommand(text: string): string | null {
	for (const cmd of MODE_SCOPED_COMMANDS) {
		if (text.startsWith(cmd) && text !== cmd && !text.startsWith(cmd + " ")) return cmd;
	}
	return null;
}

/** Clear all side-thread state (drop target + session + sub-thread count). */
const clearThread = (t: ThreadState): void => {
	t.root = null;
	t.sessionId = null;
	t.forks = 0;
};

/** Side-thread mode control (state lives in the extension closure). */
interface ModeCtl {
	/** Enter mode after a "f" keypress (no-op if already active). */
	enter: (ctx: ExtensionCommandContext) => void;
	/** Leave mode: clears the status and removes ALL mode subscriptions. */
	exit: () => void;
	/** True while the side thread is open (plain text = follow-up). */
	active: () => boolean;
}

/**
 * A "real" user turn: a user message that is NOT one of our own labeled
 * side questions. The first real turn after the thread root absorbs the
 * thread into the conversation — it can never be rewound away again.
 */
/** Extract the visible text of a user message, whether pi stored the
 *  content as a plain string or as a block array. sendUserMessage called
 *  with a string is normalized to [{ type: "text", text }] on disk, so the
 *  resume detection MUST handle both or it never matches a real session
 *  (this is what broke mid-thread resume: every real side question is an
 *  array, so the string-only check saw no side Q&A to re-anchor on). */
function userMessageText(content: unknown): string {
	return typeof content === "string"
		? content
		: Array.isArray(content)
			? (content as { type?: string; text?: string }[])
					.filter((x) => x?.type === "text")
					.map((x) => x.text ?? "")
					.join(" ")
			: "";
}

function isRealTurn(e: { type?: string; message?: { role?: string; content?: unknown } }): boolean {
	if (e.type !== "message") return false;
	const m = e.message;
	if (!m || m.role !== "user") return false;
	const text = userMessageText(m.content);
	return !text.startsWith("qq: ") && !text.startsWith("qqro: ");
}

/**
 * A structural copy of pi's Usage (pi-coding-agent does not re-export the
 * type). Only the fields pi's session stats read are needed; the optional
 * splits (cacheWrite1h, reasoning) are preserved when present.
 */
interface QqUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite1h?: number;
	reasoning?: number;
	totalTokens: number;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

function addQqUsage(a: QqUsage, b: QqUsage): QqUsage {
	return {
		input: a.input + b.input,
		output: a.output + b.output,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		...(a.cacheWrite1h !== undefined || b.cacheWrite1h !== undefined
			? { cacheWrite1h: (a.cacheWrite1h ?? 0) + (b.cacheWrite1h ?? 0) }
			: {}),
		...(a.reasoning !== undefined || b.reasoning !== undefined
			? { reasoning: (a.reasoning ?? 0) + (b.reasoning ?? 0) }
			: {}),
		totalTokens: a.totalTokens + b.totalTokens,
		cost: {
			input: a.cost.input + b.cost.input,
			output: a.cost.output + b.cost.output,
			cacheRead: a.cost.cacheRead + b.cost.cacheRead,
			cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite,
			total: a.cost.total + b.cost.total,
		},
	};
}

/**
 * The session-manager surface dropThread needs beyond the readonly pick
 * (appendUsage is a mutating method, so it is not on ReadonlySessionManager).
 */
interface QqSessionManager {
	pruneBranches?: (keepLeafId?: string) => number;
	getBranch(leafId?: string): SessionEntry[];
	appendUsage(
		kind: string,
		provider: string,
		model: string,
		usage: QqUsage,
		note?: string,
	): { id: string };
}

/**
 * Sum the billed usage of the side branch — everything on the current
 * root→leaf path after the branch point `targetId`. Mirrors the entry types
 * pi's own session stats read (assistant + toolResult messages, usage
 * entries, compaction/branch summaries) so nothing the stats would have
 * counted is lost when the branch is pruned. Returns null when there is no
 * usage to preserve. The provider/model come from the last usage-bearing
 * entry so /cost groups the preserved total under the model that actually
 * ran the side thread.
 */
function sumSideBranchUsage(
	sm: { getBranch(): SessionEntry[] },
	targetId: string,
): { provider: string; model: string; usage: QqUsage } | null {
	const branch = sm.getBranch();
	const targetIdx = branch.findIndex((e) => e.id === targetId);
	if (targetIdx < 0) return null;
	let total: QqUsage | null = null;
	let provider = "";
	let model = "";
	for (let i = targetIdx + 1; i < branch.length; i++) {
		const e = branch[i];
		let u: QqUsage | undefined;
		let p = "";
		let m = "";
		if (e.type === "message") {
			const msg = e.message as {
				role: string;
				usage?: QqUsage;
				provider?: string;
				model?: string;
				responseModel?: string;
			};
			if (msg.role === "assistant" && msg.usage) {
				u = msg.usage;
				p = msg.provider ?? "";
				m = msg.responseModel ?? msg.model ?? "";
			} else if (msg.role === "toolResult" && msg.usage) {
				u = msg.usage;
			}
		} else if (e.type === "usage") {
			u = e.usage as QqUsage;
			p = e.provider;
			m = e.model;
		} else if ((e.type === "branch_summary" || e.type === "compaction") && (e as { usage?: QqUsage }).usage) {
			u = (e as { usage?: QqUsage }).usage;
		}
		if (!u) continue;
		total = total ? addQqUsage(total, u) : { ...u };
		if (p) provider = p;
		if (m) model = m;
	}
	return total ? { provider, model, usage: total } : null;
}

/**
 * Drop a side thread anchored at `target` (the leaf before its first
 * question). Ladder — the first tier that succeeds wins:
 *
 *  1. PRUNE  (self-patch active — the running pi exactly matches the pin):
 *     the thread is physically removed from the session file: no dead
 *     branch in /tree, same session id. (Also tidies any other orphans.)
 *     The branch's billed usage is preserved first — a `usage` entry is
 *     appended at the branch point and the prune keeps it — so the tokens
 *     keep counting in the session stats even though the entries are gone.
 *  2. REWIND (any other pi): orphan the thread — it leaves the context,
 *     the entries remain in the tree (and so their usage keeps counting).
 *
 * There is deliberately NO fork tier: `ctx.fork()` "removes" the thread
 * by creating a NEW session file holding the entire history, so every
 * dismiss would duplicate the session in /resume. Rewind is always safe
 * (same file, same session id); its cost — a dead branch in /tree — is
 * how mainline pi treats any orphaned branch. The one-time fallback
 * notice (flag in `flags`, one per pi process) makes the degradation
 * visible.
 */
async function dropThread(
	ctx: ExtensionCommandContext,
	sessionId: string,
	target: string,
	flags: { pruneFallbackNotified: boolean },
): Promise<"pruned" | "rewound"> {
	const sm = ctx.sessionManager as unknown as QqSessionManager;
	if (
		pruneStatus.installed &&
		typeof sm.pruneBranches === "function" &&
		ctx.sessionManager.getSessionId() === sessionId &&
		(await waitUntilIdle(ctx, config.idleTimeoutMs))
	) {
		// Preserve the side branch's billed usage before it is pruned away. The
		// tokens were really spent, so they must keep counting in the session
		// stats even though the entries are physically removed. The prune keeps
		// only the root→leaf path, so append a `usage` entry AT the branch point
		// and prune to THAT entry — it survives on the keep path. Usage entries
		// are invisible to the model context (sessionEntryToContextMessages
		// skips them), so this adds nothing the model sees.
		const preserved = sumSideBranchUsage(ctx.sessionManager, target);
		let keepLeaf = target;
		if (preserved) {
			if (ctx.sessionManager.getLeafId() !== target) await ctx.navigateTree(target);
			const u = sm.appendUsage(
				"qq_side",
				preserved.provider,
				preserved.model,
				preserved.usage,
				"qq side thread (removed)",
			);
			keepLeaf = u.id;
		}
		sm.pruneBranches(keepLeaf);
		ctx.ui.notify("Side thread removed from the session.", "info");
		return "pruned";
	}
	if (!flags.pruneFallbackNotified) {
		flags.pruneFallbackNotified = true;
		ctx.ui.notify(
			`qq: true deletion is unavailable (${pruneStatus.reason ?? "the session changed while waiting"}) — rewinding in place instead. The side thread's entries stay in the file (visible in /tree); true deletion targets pi ${config.patchTargetPiVersions.join(" or ")}.`,
			"warning",
		);
	}
	await rewindLeaf(ctx, sessionId, target);
	ctx.ui.notify("Side thread removed from the conversation.", "info");
	return "rewound";
}

async function runInline(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	label: string,
	question: string,
	policy: "none" | "ro", // tool policy for the prompt note (no freeze)
	thread: ThreadState,
	mode: ModeCtl,
	dropFlags: { pruneFallbackNotified: boolean },
	images?: QqImage[],
): Promise<void> {
	const sm = ctx.sessionManager;
	const homeLeaf = sm.getLeafId();
	if (!homeLeaf) {
		ctx.ui.notify(`/${label} needs an existing session (empty session has no branch point).`, "warning");
		return;
	}
	const sessionId = sm.getSessionId();

	// Thread bookkeeping. The thread is invalid (→ start fresh) when:
	//  - a real (non-qq) turn continued the branch after a follow-up prompt —
	//    the thread was absorbed into the conversation and can never be
	//    rewound away again, or
	//  - the root is no longer on the active path (e.g. /tree'd away).
	// In both cases the side-thread mode (if any) ends with it: the plain-text
	// hijack must never outlive the thread it feeds.
	if (thread.root && thread.sessionId === sessionId) {
		const b = sm.getBranch(sm.getLeafId() ?? undefined);
		const i = b.findIndex((e) => e.id === thread.root);
		if (i < 0 || b.slice(i + 1).some(isRealTurn)) {
			clearThread(thread);
			mode.exit();
		}
	}
	// A stale root from another session (/new mid-thread) is dropped; a fresh
	// question anchors the thread at homeLeaf; a follow-up keeps it.
	if (thread.root && thread.sessionId !== sessionId) {
		clearThread(thread);
		mode.exit();
	}
	if (!thread.root) {
		thread.root = homeLeaf;
		thread.sessionId = sessionId;
	}

	// No tool freeze: keep the request a byte-identical prefix extension of
	// the last turn (zero extra prefill on llama.cpp/vLLM). Tool behavior is
	// requested in the prompt note AND enforced by the guardrail below.
	pi.appendEntry(label, { question });

	// Activity-aware settle timeout. A fixed deadline from send would kill a
	// long-but-active answer (e.g. a /qqro answer with a long reasoning stream
	// still producing output well past 5 minutes). Instead the timer re-arms
	// on every sign of life — a streaming chunk (message_update) or a tool
	// call — so the deadline is "settleTimeoutMs of SILENCE", not
	// "settleTimeoutMs in total". A genuinely hung run (no output for 5
	// minutes) still times out; an active one never does.
	let resolveTimeout: (r: "timeout") => void;
	let settleTimer: ReturnType<typeof setTimeout> | undefined;
	let settleTimerFired = false;
	const armSettleTimer = () => {
		if (settleTimerFired) return;
		if (settleTimer !== undefined) clearTimeout(settleTimer);
		settleTimer = setTimeout(() => {
			settleTimerFired = true;
			resolveTimeout("timeout");
		}, config.settleTimeoutMs);
	};
	const settleTimeout = new Promise<"timeout">((r) => (resolveTimeout = r));
	const offActivity = pi.on("message_update", () => armSettleTimer());

	// Guardrail: block any tool call outside this command's allow-list for
	// the duration of the side turn. The blocked call becomes an error result
	// the model sees, so it falls back to a text answer. A tool call is also a
	// sign of life, so it re-arms the settle timer (covers the gap while a
	// read-only tool runs, when no message_update fires).
	const allow = policy === "ro" ? new Set(["read", "grep", "find", "ls"]) : new Set<string>();
	const offToolCall = pi.on("tool_call", (event) => {
		armSettleTimer();
		if (allow.has(event.toolName)) return;
		return {
			block: true,
			reason:
				policy === "ro"
					? `/${label} side question is read-only: ${event.toolName} is blocked (allowed: read, grep, find, ls). Answer in text instead.`
					: `/${label} side question has no tools: ${event.toolName} is blocked. Answer in text instead.`,
		};
	});

	// Subscribe BEFORE sending: agent_settled can race sendUserMessage.
	let resolveSettled: () => void;
	const settled = new Promise<void>((r) => (resolveSettled = r));
	const offSettled = pi.on("agent_settled", () => resolveSettled());

	// Cancel auto-compaction for the duration of the side turn. A compaction
	// triggered by the side question would summarize (and truncate) the MAIN
	// conversation — and if the side branch is later rewound, the compaction
	// entry could be stranded on the main line with a side-branch summary.
	const offBeforeCompact = pi.on("session_before_compact", () => ({ cancel: true }));

	// Readable in the transcript while pending. The note constrains the MODEL
	// (single self-contained reply, no questions back) — it does not prevent
	// the USER from following up in the side thread; each follow-up arrives
	// as a new turn carrying its own note.
	const note = policy === "ro" ? SIDE_QUESTION_RO_NOTE : SIDE_QUESTION_NOTE;

	// Send and wait for the settle; the subscriptions are ALWAYS removed —
	// a leaked session_before_compact handler would silently cancel every
	// future compaction, and a leaked guardrail would block tools forever.
	let result: "settled" | "timeout";
	try {
		pi.sendUserMessage(
			images && images.length > 0
				? [{ type: "text", text: `${label}: ${question}\n\n(${note})` }, ...images]
				: `${label}: ${question}\n\n(${note})`,
		);
		armSettleTimer(); // start the silence clock
		result = await Promise.race([settled.then(() => "settled" as const), settleTimeout]);
	} finally {
		if (settleTimer !== undefined) clearTimeout(settleTimer);
		offSettled();
		offBeforeCompact();
		offActivity();
		offToolCall();
	}

	// Failure paths discard only THIS question (the rest of the thread,
	// if any, survives); a deliberate dismiss rewinds the WHOLE thread.
	const rewindTo = (target: string) => rewindLeaf(ctx, sessionId, target);
	const rewindThisQuestion = () => rewindTo(homeLeaf);

	if (sm.getSessionId() !== sessionId || sm.getLeafId() === homeLeaf) {
		// Session was replaced or nothing was appended — nothing to rewind.
		if (result === "timeout") ctx.ui.notify(`/${label}: timed out waiting for the agent to settle.`, "error");
		return;
	}

	// "Answered" = an assistant message WITH readable text ANYWHERE on the
	// side branch (never trust the leaf alone: trailing entries may follow
	// the reply; a batch of blocked tool calls has no text and is not an
	// answer worth reading).
	const hasText = (e: { type?: string; message?: { role?: string; content?: unknown } }): boolean => {
		if (e.type !== "message" || e.message?.role !== "assistant") return false;
		const c = e.message.content;
		if (typeof c === "string") return c.length > 0;
		if (!Array.isArray(c)) return false;
		return c.some(
			(b): b is { type: "text"; text: string } =>
				typeof b === "object" && b !== null && (b as { type?: string }).type === "text" &&
				typeof (b as { text?: string }).text === "string" && (b as { text: string }).text.length > 0,
		);
	};
	const branch = sm.getBranch(sm.getLeafId() ?? undefined);
	const homeIdx = branch.findIndex((e) => e.id === homeLeaf);
	const side = homeIdx >= 0 ? branch.slice(homeIdx + 1) : branch;
	const answered = side.some(hasText);

	if (result === "timeout" || !answered) {
		// No (readable) assistant reply — discard only this question.
		let ok = true;
		try {
			await rewindThisQuestion();
		} catch (e) {
			ok = false;
			ctx.ui.notify(`/${label} rewind failed: ${e instanceof Error ? e.message : String(e)}`, "error");
		}
		if (ok) {
			ctx.ui.notify(
				result === "timeout"
					? `/${label}: timed out — side question removed from the conversation.`
					: `/${label}: no answer produced — side question removed from the conversation.`,
				"warning",
			);
		}
		return;
	}

	// PENDING: the answer sits in the transcript.
	if (mode.active()) {
		// Side-thread mode: NO keypress gate. The answer stays on the branch
		// and the input box is already yours — just type the next follow-up
		// (it is hijacked into a side question). The thread ends with /nvm
		// (drop), when a real turn absorbs it, or /merge (keep it all). A
		// single-key "m" gate is impossible in mode: the first character of
		// a message starting with "m" would merge, and any other character
		// would drop the whole thread.
		ctx.ui.setStatus(label, "side answer ready — type a follow-up · /sub sub-thread · /merge to main · /nvm back");
		ctx.ui.notify(`${label} side answer ready — just type the next follow-up (/sub sub-thread, /merge to main, /nvm drops the session).`, "info");
		return;
	}
	// First answer (no mode yet): wait for a keypress.
	if (typeof ctx.ui.onTerminalInput !== "function") {
		// Non-interactive mode: can't wait — discard this question now.
		try {
			await rewindThisQuestion();
		} catch (e) {
			ctx.ui.notify(`/${label} rewind failed: ${e instanceof Error ? e.message : String(e)}`, "error");
		}
		return;
	}

	const leaf = sm.getLeafId() as string;

	ctx.ui.setStatus(label, "side answer · f follow-up · m merges · d dismisses (other keys ignored)");
	ctx.ui.notify(`${label} side answer ready — f follow-up, m merges, d dismisses the side thread (other keys are ignored).`, "info");

	// The gate is PERSISTENT: the handler stays subscribed for every keypress
	// until one of the three explicit choices (f / m / d) calls offInput().
	// Any other key is swallowed and the gate re-checks the next key — so a
	// stray keypress can no longer dismiss the thread by accident.
	const offInput = ctx.ui.onTerminalInput((data: string) => {
		// m / M: MERGE — the leaf is already at the side answer, so keeping it
		// means simply NOT rewinding: the next message continues right after
		// the Q&A and it becomes part of the live context. Thread ends.
		if (data === "m" || data === "M") {
			offInput();
			ctx.ui.setStatus(label, undefined);
			mode.exit();
			// Close marker: without it a resumed session cannot tell a MERGED
			// thread from an OPEN one (identical branch shape). Custom
			// entries don't participate in the LLM context — it's free.
			pi.appendEntry(label, { closed: true });
			clearThread(thread);
			ctx.ui.notify(`${label} merged — side Q&A is now part of the conversation.`, "info");
			return { consume: true };
		}

		// f / F: FOLLOW-UP — open the side thread: the branch stays and the
		// input goes back to the user. From now on, plain text in the editor
		// runs as the next side question; /ro toggles the tool policy; /nvm
		// drops the whole thread.
		if (data === "f" || data === "F") {
			offInput();
			ctx.ui.setStatus(label, undefined);
			mode.enter(ctx);
			ctx.ui.notify(
				`${label} side thread open — just type a follow-up (it runs as a side question) · /ro read-only · /sub sub-thread · /merge to main · /nvm back.`,
				"info",
			);
			return { consume: true };
		}

		// d / D: DISMISS — drop the WHOLE side thread via the ladder
		// (prune → rewind; see dropThread, which emits the success
		// notice itself). The thread state is cleared only AFTER a
		// successful drop so a failed one can be retried with another /qq.
		if (data === "d" || data === "D") {
			offInput();
			ctx.ui.setStatus(label, undefined);
			mode.exit();
			void (async () => {
				try {
					if (sm.getLeafId() === leaf) {
						const target = thread.root ?? homeLeaf;
						await dropThread(ctx, sessionId, target, dropFlags);
					}
					clearThread(thread);
				} catch (e) {
					ctx.ui.notify(`/${label} dismiss failed: ${e instanceof Error ? e.message : String(e)} — the side Q&A is still in the transcript.`, "error");
				}
			})();
			return { consume: true };
		}

		// anything else: NO ACTION — swallow the key and stay in PENDING. The
		// handler is NOT unsubscribed, so the next keypress is checked again.
		// Only an explicit f / m / d leaves the pending state.
		return { consume: true };
	});
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

/** Structural view of a branch entry (message or custom marker). */
type QqBranchEntry = {
	id: string;
	type: string;
	customType?: string;
	data?: { question?: string; fork?: boolean; closed?: boolean };
	message?: { role: string; content: unknown };
};

/**
 * Resume detection (see the session_start handler): the in-memory thread
 * state dies with the process, but the thread itself lives in the session
 * file. If the branch ENDS in side Q&A — a run of consecutive
 * (marker, "label: question", assistant answer) triples, optionally
 * separated by /sub FORK markers (sub-thread boundaries, transparent to
 * the walk), optionally followed by an UNANSWERED (marker, "label:
 * question") pair (pi was exited while the follow-up was still streaming)
 * — the user most likely quit mid-thread. Returns the thread root (the
 * entry before the thread's first marker), whether the last question was
 * answered, and the number of sub-threads, or null.
 *
 * A MERGED thread is distinguishable: the merge appends a close marker, so
 * the branch no longer ends in a triple/pair. An ABSORBED thread (a normal
 * message followed the side Q&A) likewise fails the walk.
 */
/** The "no tools" side-question note: constrains the answering model (single
 *  self-contained reply, no questions back, nothing modified). Shared by
 *  runInline and the mid-turn direct call so both send the SAME instruction
 *  (runInline keeps the read-only variant for /qqro). */
const SIDE_QUESTION_NOTE =
	"quick side question — answer it directly and concisely in a single reply, and do not ask me anything. Do not use any tools and do not modify anything.";
const SIDE_QUESTION_RO_NOTE =
	"quick side question — answer it directly and concisely in a single reply, and do not ask me anything. You may use read-only tools (read, grep, find, ls) to inspect files, but do not modify anything and do not run commands.";

/** Data of a mid-turn note entry ("qq-mid"): a /qq answer produced by a
 *  direct model call WHILE the session was busy. Rendered in the transcript
 *  by the registered entry renderer; NEVER part of the LLM context unless
 *  the user merges it at the deferred gate. */
export interface QqMidEntryData {
	label: string;
	question: string;
	answer: string;
	sessionId: string;
	ts: number;
}

/** A mid-turn answer awaiting the deferred f/m/d gate. */
interface MidTurnPending {
	label: "qq" | "qqro";
	question: string;
	answer: string;
	sessionId: string;
}

/**
 * Mid-turn direct answer: run /qq RIGHT NOW while the session is busy — one
 * direct model call (ctx.modelRegistry.streamSimple) with the same context
 * the session would send (compaction-aware projection + the side question),
 * no tools — /qq is text-only by design. This is a provider call, not a
 * session turn: nothing is queued behind the flow, nothing is appended to
 * the session, and the main turn is untouched. On a single-slot llama.cpp
 * server the call shares the queue (it gets a slot between the main turn's
 * tool calls), so the answer may take a moment to arrive — but it does NOT
 * wait for the whole flow to settle.
 *
 * The follow-up/merge decision is NOT made here: the caller persists the
 * answer as a "qq-mid" note entry and arms the deferred f/m/d gate for when
 * the flow settles.
 *
 * Returns the answer text, or null on ANY failure (no model, pi without
 * streamSimple, provider error, silence timeout, empty answer) — the caller
 * then falls back to the queue path.
 */
async function runMidTurnAnswer(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	label: "qq" | "qqro",
	question: string,
): Promise<string | null> {
	const model = ctx.model;
	const registry = ctx.modelRegistry;
	if (!model || typeof registry?.streamSimple !== "function") return null;

	// Activity-aware silence timeout (same pattern as runInline): only a call
	// that produces NOTHING for settleTimeoutMs is declared hung; every event
	// re-arms the clock, so a long-but-active answer is never cut off.
	const ac = new AbortController();
	let settleTimer: ReturnType<typeof setTimeout> | undefined;
	let settleTimerFired = false;
	const armSettleTimer = () => {
		if (settleTimerFired) return;
		if (settleTimer !== undefined) clearTimeout(settleTimer);
		settleTimer = setTimeout(() => {
			settleTimerFired = true;
			ac.abort();
		}, config.settleTimeoutMs);
	};

	try {
		// The session's own view of the conversation (compaction-aware —
		// pre-compaction history is NOT resent), plus the side question. The
		// system message rides along in the projection; no separate
		// systemPrompt (that would duplicate it). No tools are declared —
		// the note forbids them anyway.
		const messages = convertToLlm(ctx.sessionManager.buildSessionProjection().messages);
		const context = {
			messages: [
				...messages,
				{ role: "user" as const, content: `${label}: ${question}\n\n(${SIDE_QUESTION_NOTE})`, timestamp: Date.now() },
			],
		};

		armSettleTimer();
		const stream = registry.streamSimple(model, context, { signal: ac.signal });
		let chars = 0;
		let lastStatus = 0;
		for await (const ev of stream) {
			armSettleTimer();
			if (ev.type === "text_delta") {
				chars += ev.delta.length;
				const now = Date.now();
				if (now - lastStatus > 500) {
					lastStatus = now;
					ctx.ui.setStatus(label, `mid-turn answer… ${chars} chars`);
				}
			}
		}
		if (settleTimer !== undefined) clearTimeout(settleTimer);
		ctx.ui.setStatus(label, undefined);
		if (settleTimerFired) return null; // hung: the queue path gets its chance

		const msg = await stream.result();
		const parts: string[] = [];
		for (const block of msg?.content ?? []) {
			if (block.type === "text") parts.push(block.text);
		}
		const answer = parts.join("\n").trim();
		if (!answer) return null;

		// Usage lands in the session's stats (footer). appendUsage is newer
		// than the oldest allowlisted pi — guard for older runtimes.
		const usage = msg?.usage;
		const appendUsage = (pi as { appendUsage?: (record: unknown) => void }).appendUsage;
		if (usage && typeof appendUsage === "function") {
			appendUsage.call(pi, {
				kind: "qq-mid",
				provider: model.provider,
				model: model.id,
				usage,
				note: "mid-turn side question",
			});
		}
		return answer;
	} catch {
		if (settleTimer !== undefined) clearTimeout(settleTimer);
		ctx.ui.setStatus(label, undefined);
		return null;
	}
}

export function detectSideThreadRoot(
	branch: QqBranchEntry[],
): { root: string; answered: boolean; forks: number } | null {
	const isQMarker = (e: QqBranchEntry) =>
		e.type === "custom" &&
		(e.customType === "qq" || e.customType === "qqro") &&
		typeof e.data?.question === "string";
	// /sub boundary: a grouping inside the SAME side session — the walk
	// skips over it (it is not a question marker, not a close marker).
	const isForkMarker = (e: QqBranchEntry) =>
		e.type === "custom" && (e.customType === "qq" || e.customType === "qqro") && e.data?.fork === true;
	const isSideUser = (e: QqBranchEntry) => {
		const text = userMessageText(e.message?.content);
		return (
			e.type === "message" &&
			e.message?.role === "user" &&
			(text.startsWith("qq: ") || text.startsWith("qqro: "))
		);
	};
	const isAnswer = (e: QqBranchEntry) => e.type === "message" && e.message?.role === "assistant";

	let j = branch.length - 1;
	let answered = true;
	let forks = 0;
	const skipForks = (): void => {
		while (j >= 0 && isForkMarker(branch[j])) {
			j -= 1;
			forks += 1;
		}
	};
	skipForks();
	if (j >= 1 && isQMarker(branch[j - 1]) && isSideUser(branch[j])) {
		j -= 2; // trailing unanswered question (exited mid-stream)
		answered = false;
		skipForks();
	}
	let matched = false;
	while (j - 2 >= 0) {
		if (isQMarker(branch[j - 2]) && isSideUser(branch[j - 1]) && isAnswer(branch[j])) {
			matched = true;
			j -= 3;
			skipForks();
			continue;
		}
		break;
	}
	if (!matched && answered) return null; // leaf is not part of any side Q&A
	return j >= 0 ? { root: branch[j].id, answered, forks } : null;
}

/** Warn (don't block) when the side turn is likely to overflow the window. */
function preflightUsage(ctx: ExtensionCommandContext, label: string): void {
	const usage = ctx.getContextUsage?.();
	if (usage && usage.tokens !== null && usage.contextWindow > 0) {
		const pct = Math.round((usage.tokens / usage.contextWindow) * 100);
		if (pct >= 90) {
			ctx.ui.notify(`/${label}: context is at ~${pct}% of the window — the side turn may fail; consider /compact first.`, "warning");
		}
	}
}

export default function qqExtension(pi: ExtensionAPI) {
	// True deletion: install SessionManager.pruneBranches when the running
	// pi is one of config.patchTargetPiVersions. On any mismatch this
	// is a no-op and drops degrade to an in-place rewind.
	pruneStatus = installSessionPrune();

	// Drop-ladder fallback flag: one "true deletion unavailable" warning
	// per pi process (see dropThread). Kept out of `thread` on purpose —
	// it must survive thread clears.
	const dropFlags = { pruneFallbackNotified: false };

	let inFlight = false;
	// The active side thread: root is the leaf before the thread's first
	// question — a dismiss rewinds the WHOLE thread back to it. Cleared on
	// merge, on a successful dismiss, and by runInline when the thread is
	// absorbed (a real turn continues the branch) or orphaned (/tree away).
	const thread: ThreadState = { root: null, sessionId: null, forks: 0 };

	/** Can the recorded thread still be rewound away? False once it has been
	 *  absorbed (a real, unlabeled turn landed after the root — the branch is
	 *  now the conversation), orphaned (the root is off the active path, e.g.
	 *  /tree'd away), or left behind in another session (/new, /resume). */
	const threadAlive = (sm: ExtensionCommandContext["sessionManager"]): boolean => {
		if (!thread.root || !thread.sessionId) return false;
		if (sm.getSessionId() !== thread.sessionId) return false;
		const b = sm.getBranch(sm.getLeafId() ?? undefined);
		const i = b.findIndex((e) => e.id === thread.root);
		return i >= 0 && !b.slice(i + 1).some(isRealTurn);
	};

	// ── Side-thread mode (opened with "f" on a side answer) ──────────────
	// While active, plain editor input is hijacked into the next side
	// question. The mode CANNOT outlive its thread: built-in pi commands
	// (/new, /fork, /resume, /compact, /tree, …) never reach extension input
	// handlers, so their effects are detected via session events and end the
	// mode. Our own rewinds navigate only AFTER exitMode(), so the
	// session_tree handler never reacts to them.
	let sideMode = false;
	let followUpPolicy: "none" | "ro" = "none";
	let modeCtx: ExtensionCommandContext | null = null;
	let modeSubs: Array<() => void> = [];

	const modeStatus = (): string =>
		`side thread${followUpPolicy === "ro" ? " · read-only" : ""}${thread.forks > 0 ? ` · sub ${thread.forks}` : ""} — /ro toggles · /sub sub-thread · /merge to main · /nvm back`;

	/** Live title for the mode editor's top border (the sub-thread depth
	 *  changes on /sub while the editor is alive — hence a getter). */
	const sideTitle = (): string =>
		`qq side thread${thread.forks > 0 ? ` · sub-thread ${thread.forks}` : ""} — type a follow-up · /ro read-only · /sub sub-thread · /merge to main · /nvm back`;

	const exitMode = (): void => {
		if (!sideMode) return;
		sideMode = false;
		for (const off of modeSubs) off();
		modeSubs = [];
		modeCtx?.ui.setEditorComponent(undefined); // restore the default editor
		modeCtx?.ui.setStatus("qq", undefined);
		modeCtx = null;
	};

	const dropThreadAndExit = (): void => {
		clearThread(thread);
		exitMode();
	};

	function enterMode(ctx: ExtensionCommandContext): void {
		if (sideMode) return;
		sideMode = true;
		followUpPolicy = "none";
		modeCtx = ctx;
		// The input box itself advertises the mode: top border becomes the
		// side-thread title (restored by exitMode via setEditorComponent(undefined)).
		ctx.ui.setEditorComponent((tui, theme, keybindings) => new QqSideEditor(tui, theme, keybindings, sideTitle));
		ctx.ui.setStatus("qq", modeStatus());
		// (session_start is handled by the PERMANENT handler below — one
		// place that both voids the mode and re-detects a resumable thread.)
		modeSubs = [
			pi.on("input", onModeInput),
			pi.on("session_compact", dropThreadAndExit),
			pi.on("session_shutdown", exitMode),
			pi.on("session_tree", (e) => {
				if (e.fromExtension) return; // our own rewinds navigate after exitMode
				dropThreadAndExit();
			}),
		];
	}

	const modeCtl: ModeCtl = { enter: enterMode, exit: exitMode, active: () => sideMode };

	// ── Mid-turn direct answers (/qq while busy) ────────────────────────
	// A mid-turn answer is a NOTE, not a conversation turn: it is persisted
	// as a "qq-mid" custom entry (rendered by the renderer below, never part
	// of the LLM context) and its f/m/d choice is DEFERRED until the flow
	// settles. The gate then offers the same contract as the first-answer
	// gate: f follow-up (open the side thread), m merge (the Q&A becomes a
	// custom message — the only injection channel into the context), d
	// dismiss (the note stays in the transcript, out of context). Until a
	// choice is made, every other key is swallowed — same as the existing
	// gate; the status bar always shows the pending choice.

	/** Entry renderer for "qq-mid" notes — registered once, at load. */
	pi.registerEntryRenderer<QqMidEntryData>("qq-mid", (entry, _options, theme) => {
		const d = entry.data;
		if (!d || typeof d.question !== "string" || typeof d.answer !== "string") return undefined;
		const label = typeof d.label === "string" ? d.label : "qq";
		const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		box.addChild(
			new Text(
				`${theme.fg("accent", `[${label} · mid-turn]`)} ${theme.fg("dim", "side answer — offered for merge / follow-up when the turn settles; not in the conversation context")}`,
				0,
				0,
			),
		);
		box.addChild(new Text(`${theme.fg("accent", "Q:")} ${d.question}`, 0, 0));
		box.addChild(new Text(`${theme.fg("accent", "A:")} ${d.answer}`, 0, 0));
		return box;
	});

	let pendingMidTurn: MidTurnPending[] = [];
	let midTurnGateOff: (() => void) | null = null;
	let midTurnWaitOff: (() => void) | null = null;

	const clearMidTurnListeners = (): void => {
		midTurnGateOff?.();
		midTurnGateOff = null;
		midTurnWaitOff?.();
		midTurnWaitOff = null;
	};

	/** Present the deferred gate: f follow-up · m merge · d dismiss. */
	const presentMidTurnGate = (ctx: ExtensionCommandContext): void => {
		const sessionId = ctx.sessionManager.getSessionId();
		pendingMidTurn = pendingMidTurn.filter((p) => p.sessionId === sessionId);
		if (pendingMidTurn.length === 0) {
			clearMidTurnListeners();
			return;
		}
		if (typeof ctx.ui.onTerminalInput !== "function") {
			// Non-interactive (rpc/eval): no gate possible. The answers stay
			// as transcript notes — they never entered the context either way.
			const n = pendingMidTurn.length;
			pendingMidTurn = [];
			clearMidTurnListeners();
			ctx.ui.notify(
				`qq: ${n} mid-turn answer${n === 1 ? "" : "s"} saved as transcript notes (no interactive gate in this mode).`,
				"info",
			);
			return;
		}
		const n = pendingMidTurn.length;
		const s = n === 1 ? "" : "s";
		ctx.ui.setStatus(
			"qq",
			`${n} mid-turn side answer${s} · f follow-up · m merge${n === 1 ? "" : " all"} · d dismiss${n === 1 ? "" : " all"} (other keys ignored)`,
		);
		ctx.ui.notify(
			`qq mid-turn side answer${s} ready — f follow-up, m merge${n === 1 ? "" : " all"} into the conversation, d dismiss${n === 1 ? "" : " all"} (stays a note). Other keys are ignored until you choose.`,
			"info",
		);
		midTurnGateOff = ctx.ui.onTerminalInput((data) => {
			const count = pendingMidTurn.length;
			if (data === "m" || data === "M") {
				clearMidTurnListeners();
				ctx.ui.setStatus("qq", undefined);
				// Merge = inject the Q&A as custom messages (the only channel
				// into the LLM context short of a real turn). The qq-mid notes
				// stay in the transcript as the visible record.
				for (const p of pendingMidTurn) {
					pi.sendMessage(
						{
							customType: p.label,
							content: [{ type: "text", text: `${p.label}: ${p.question}\n\n${p.answer}` }],
							display: true,
						},
						{ triggerTurn: false },
					);
				}
				pendingMidTurn = [];
				ctx.ui.notify(`qq merged — ${count} side Q&A now part of the conversation.`, "info");
				return { consume: true };
			}
			if (data === "f" || data === "F") {
				clearMidTurnListeners();
				ctx.ui.setStatus("qq", undefined);
				pendingMidTurn = [];
				// Anchor the thread HERE (at the gate): without a root,
				// threadAlive() would end the mode on the first follow-up.
				// The mid-turn notes stay as transcript records ahead of it;
				// /nvm rewinds to the root and leaves them (they are records,
				// not thread entries — and dropping them would take the main
				// flow with them).
				thread.root = ctx.sessionManager.getLeafId();
				thread.sessionId = ctx.sessionManager.getSessionId();
				enterMode(ctx);
				ctx.ui.notify(
					"qq side thread open — type a follow-up (/nvm to drop it). The mid-turn answers stay as transcript notes.",
					"info",
			);
				return { consume: true };
			}
			if (data === "d" || data === "D") {
				clearMidTurnListeners();
				ctx.ui.setStatus("qq", undefined);
				pendingMidTurn = [];
				ctx.ui.notify(
					`qq dismissed — ${count} note${count === 1 ? "" : "s"} stay${count === 1 ? "s" : ""} in the transcript; none entered the conversation.`,
					"info",
			);
				return { consume: true };
			}
			return { consume: true };
		});
	};

	/** Arm the deferred gate: present as soon as the flow settles (the
	 *  answers are already persisted, so nothing is lost by waiting). The
	 *  listener lives until the session goes idle or switches — no cap: an
	 *  unresolved gate never blocks anything, it only waits. */
	const armMidTurnGate = (pi: ExtensionAPI, ctx: ExtensionCommandContext): void => {
		if (midTurnGateOff || midTurnWaitOff) return; // already armed/presented
		if (ctx.isIdle()) {
			presentMidTurnGate(ctx);
			return;
		}
		midTurnWaitOff = pi.on("agent_settled", (_event, lctx) => {
			const c = lctx as ExtensionCommandContext;
			if (pendingMidTurn.length > 0 && c.sessionManager.getSessionId() !== pendingMidTurn[0].sessionId) {
				// Session switched (/new, /resume): the notes live in the old
				// session's file — drop the in-memory pending state.
				pendingMidTurn = [];
				clearMidTurnListeners();
				return;
			}
			if (c.isIdle()) presentMidTurnGate(c);
		});
	};

	// The slash-command list is static (pi has no unregister), so the mode is
	// reflected in the AUTOCOMPLETE surface instead: while the side thread is
	// open, /qq and /qqro disappear from the list — and their handlers
	// decline to run in-mode (hidden == not executed; plain text is the
	// question now). /ro and /nvm are not registered commands at all —
	// they only exist while the thread is open. Registered
	// once, on the first session_start (fires at startup);
	// addAutocompleteProvider applies the wrapper immediately and it reads
	// the live mode state per suggestion.
	let autocompleteWrapped = false;
	pi.on("session_start", (_event, ctx) => {
		const c = ctx as ExtensionCommandContext;
		if (!autocompleteWrapped) {
			autocompleteWrapped = true;
			c.ui.addAutocompleteProvider((current) => ({
				triggerCharacters: current.triggerCharacters,
				shouldTriggerFileCompletion: current.shouldTriggerFileCompletion?.bind(current),
				getSuggestions: (lines, line, col, opts) =>
					current.getSuggestions(lines, line, col, opts).then((s) => {
						if (!s) return s;
						// /nvm is a real command but a mode command — keep it out of
						// the slash list always; /qq//qqro are hidden while in the
						// thread (hidden == declined in-mode).
						const hidden = new Set(sideMode ? ["qq", "qqro", "nvm"] : ["nvm"]);
						const items = s.items.filter((it) => !hidden.has(it.value));
						return items.length === 0 ? null : { ...s, items };
					}),
				applyCompletion: (lines, line, col, item, prefix) => current.applyCompletion(lines, line, col, item, prefix),
			}));
		}
		// A session start voids any in-memory mode (and a resumed process has
		// none) — but the thread itself lives in the session file. If the
		// branch ends in side Q&A, the user exited pi mid-thread: re-anchor
		// the thread. An ANSWERED thread re-enters the mode (plain text
		// resumes the follow-up; /nvm drops it; every follow-up answer just
		// stays on the branch until then); an unanswered one (exited
		// mid-stream) only restores the thread state so /nvm can still drop
		// it.
		const found = detectSideThreadRoot(c.sessionManager.getBranch() as QqBranchEntry[]);
		if (found) {
			exitMode();
			thread.root = found.root;
			thread.sessionId = c.sessionManager.getSessionId();
			thread.forks = found.forks;
			if (found.answered) {
				enterMode(c);
				c.ui.notify(
					"Resumed the side thread you left open — type a follow-up · /ro read-only · /sub sub-thread · /merge to main · /nvm drops the session.",
					"info",
				);
			} else {
				c.ui.notify(
					"You left a side question without an answer — /nvm drops the thread, or just continue in the main conversation.",
					"info",
				);
			}
		} else {
			dropThreadAndExit();
		}
	});

	// Plain editor input becomes the next side question while the side
	// thread is open. Must NOT hijack:
	//  - our own side messages (sendUserMessage arrives with source
	//    "extension" — hijacking those would recurse forever);
	//  - rpc/extension drivers (a remote caller never meant a side question);
	//  - slash input: built-ins are handled by pi before prompt() at all;
	//    /qq and /qqro are registered commands dispatched before this
	//    event (their in-mode guard lives in the command handler); /ro,
	//    /sub, /merge and /nvm are consumed by the permanent input handler
	//    (registered before this one); a MISTYPED mode command ("/nvm'")
	//    is not a command — it runs as a follow-up question; any other
	//    unknown slash passes through untouched (a real message).
	async function onModeInput(event: InputEvent, ctx: unknown): Promise<InputEventResult> {
		if (!sideMode) return { action: "continue" };
		if (event.source !== "interactive") return { action: "continue" };
		// The mode cannot outlive its thread: if it has been absorbed (a real,
		// unlabeled turn landed — e.g. via an rpc driver) or orphaned, this
		// input is a REAL message, not a follow-up.
		if (!threadAlive((ctx as ExtensionCommandContext).sessionManager)) {
			exitMode();
			return { action: "continue" };
		}
		const text = event.text.trim();
		if (!text) return { action: "handled" }; // never let an empty prompt through in mode
		if (text.startsWith("/")) {
			// A near-miss of a mode command ("/nvm'", "/subx") is a typo, not a
			// command: in the thread the box IS the side conversation, so it
			// runs as a follow-up question (thread intact). Genuinely unknown
			// slashes still pass through as real messages — the escape hatch.
			const near = nearMissModeCommand(text);
			if (!near) return { action: "continue" };
			(ctx as ExtensionCommandContext).ui.notify(
				`"${text}" is not a command — ran it as a follow-up. Type ${near} exactly to run it.`,
				"info",
			);
		}
		if (!modeCtx) return { action: "continue" };
		await executeSideQuestion(modeCtx, followUpPolicy === "ro" ? "qqro" : "qq", text, event.images);
		return { action: "handled" };
	}

	/** Shared by the /qq commands and the side-thread input hijack. */
	async function executeSideQuestion(
		ctx: ExtensionCommandContext,
		label: "qq" | "qqro",
		question: string,
		images?: QqImage[],
	): Promise<void> {
		if (inFlight) {
			ctx.ui.notify("A side question is already in flight.", "warning");
			return;
		}
		if (!ctx.model) {
			ctx.ui.notify(`No model selected for /${label}.`, "warning");
			return;
		}

		inFlight = true;
		try {
			// Mid-turn: /qq while the session is busy is answered NOW via a
			// direct model call (no queueing). The answer is persisted as a
			// "qq-mid" note and its f/m/d choice is deferred until the flow
			// settles (armMidTurnGate). Only /qq (text-only by design) and
			// only outside a side thread — /qqro keeps the read-only
			// guardrail (a real session turn) and follow-ups keep their serial
			// turn semantics. Any failure falls through to the queue path.
			if (
				config.midTurn &&
				label === "qq" &&
				!sideMode &&
				!ctx.isIdle() &&
				typeof ctx.modelRegistry?.streamSimple === "function"
			) {
				const answer = await runMidTurnAnswer(pi, ctx, label, question);
				if (answer !== null) {
					const sessionId = ctx.sessionManager.getSessionId();
					pi.appendEntry("qq-mid", { label, question, answer, sessionId, ts: Date.now() } satisfies QqMidEntryData);
					pendingMidTurn.push({ label, question, answer, sessionId });
					armMidTurnGate(pi, ctx);
					return;
				}
				ctx.ui.notify(`/${label}: mid-turn answer failed — queueing until the flow settles.`, "warning");
			}
			// Busy: QUEUE the question instead of rejecting it. Wait for
			// the current flow to fully settle, then run. The loop
			// re-checks after every settle so a run that starts right
			// after one (queued continuation, new user message) is also
			// waited out. Aborting the flow settles it and unblocks.
			// homeLeaf is captured inside runInline — AFTER the wait —
			// so the rewind target is the leaf the flow ended on.
			let queued = false;
			while (!ctx.isIdle()) {
				if (!queued) {
					queued = true;
					ctx.ui.notify(`/${label}: agent is busy — queued, will run when the current flow settles (abort unblocks).`, "info");
					ctx.ui.setStatus(label, "queued · waiting for the agent to settle");
				}
				if (!(await waitUntilSettled(pi, ctx))) {
					ctx.ui.notify(`/${label}: gave up waiting after 2h — question dropped.`, "error");
					return;
				}
			}
			ctx.ui.setStatus(label, undefined);

			preflightUsage(ctx, label);
			await runInline(pi, ctx, label, question, label === "qqro" ? "ro" : "none", thread, modeCtl, dropFlags, images);
		} finally {
			inFlight = false;
		}
	}

	const register = (label: "qq" | "qqro", description: string) =>
		pi.registerCommand(label, {
			description,
			handler: async (args: string, ctx: ExtensionCommandContext) => {
				// Hidden == not executed: inside a LIVE side thread, /qq and
				// /qqro are hidden from the list — but pi's registry is static
				// and it dispatches registered commands BEFORE the input event
				// (agent-session prompt()), so the guard has to live here:
				// decline with a pointer at what plain text already does. (If
				// the thread has already been absorbed, /qq is the cleanup path
				// — let it run.)
				if (sideMode) {
					if (threadAlive(ctx.sessionManager)) {
						ctx.ui.notify("Already in the side thread — just type the follow-up (/merge to main, /nvm to drop it).", "info");
						return;
					}
					// The thread was absorbed OUT-OF-BAND (e.g. an rpc driver
					// sent a real turn) — the mode cannot outlive its thread:
					// end the stale mode so this FRESH /qq gets the normal
					// first-answer keypress choices (m / f / dismiss).
					exitMode();
				}
				const question = args.trim();
				if (!question) {
					ctx.ui.notify(`Usage: /${label} <question>`, "warning");
					return;
				}
				await executeSideQuestion(ctx, label, question);
			},
		});

	register("qq", "Quick side question (no tools) — f follow-up, m merges, d dismisses the thread");
	register(
		"qqro",
		"Quick side question (read-only tools only) — f follow-up, m merges, d dismisses",
	);

	// /nvm (drop the whole side session) IS a registered command — unlike
	// /ro, /sub, /merge, dropping needs ctx.navigateTree, which only a
	// COMMAND context has (the input-event context does not — the input
	// handler used to call dropThread and crashed with "navigateTree is
	// not a function"). So /nvm is registered: inside a side thread (fresh
	// or resumed) it drops via the command context; outside one it passes
	// through to the model as a plain message, the same as any unknown
	// slash text. It is hidden from autocomplete — a mode command you learn
	// from the mode banner.
	pi.registerCommand("nvm", {
		description:
			"Side thread only: drop the whole side session (never mind). Outside a side thread it is sent to the model as a message.",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const c = ctx;
			if (sideMode || thread.root) {
				if (inFlight) {
					c.ui.notify("A side question is in flight — wait for it (or abort with esc), then /nvm.", "warning");
					return;
				}
				if (!threadAlive(c.sessionManager)) {
					// A stale root (absorbed out-of-band or orphaned) must
					// NEVER be rewound — that would drop real conversation.
					exitMode();
					clearThread(thread);
					return;
				}
				const sessionId = c.sessionManager.getSessionId();
				const root = thread.root && thread.sessionId === sessionId ? thread.root : null;
				exitMode();
				if (root) {
					try {
						await dropThread(c, sessionId, root, dropFlags);
						clearThread(thread);
					} catch (err) {
						c.ui.notify(
							`Failed to dismiss the side thread: ${err instanceof Error ? err.message : String(err)}`,
							"error",
						);
					}
				} else {
					clearThread(thread);
					c.ui.notify("Back to the main conversation — the side session is dropped.", "info");
				}
				return;
			}
			// Outside a side thread: pass through to the model as a message.
			const fullText = args.trim() ? `/nvm ${args.trim()}` : "/nvm";
			pi.sendUserMessage(fullText);
		},
	});

	// /ro, /sub and /merge are MODE-SCOPED. pi's command registry is
	// static (no unregister), so they are NOT registered commands at all —
	// this permanent input handler (registered before the mode handler
	// below) intercepts them instead: inside a side thread (or with a
	// restored thread) it consumes them; outside, it lets them pass
	// through, so pi treats them like any unknown slash text — a plain
	// message. (pi dispatches REGISTERED extension commands before the
	// input event — agent-session prompt() — so /qq, /qqro and /nvm cannot
	// be intercepted here: /qq//qqro's in-mode guard lives in the command
	// handler, and /nvm is itself a command that passes through there.
	// And pi's BUILT-IN /fork — fork the session — wins the bare /fork
	// exact match, which is why the sub-thread command is /sub.)
	pi.on("input", async (event: InputEvent, ctx) => {
		const c = ctx as ExtensionCommandContext;
		if (event.source !== "interactive") return { action: "continue" };
		const text = event.text.trim();
		if (text === "/ro" || text.startsWith("/ro ")) {
			if (!sideMode) return { action: "continue" };
			followUpPolicy = followUpPolicy === "ro" ? "none" : "ro";
			c.ui.notify(
				followUpPolicy === "ro"
					? "Follow-ups are now read-only (read, grep, find, ls)."
					: "Follow-ups are back to no tools.",
			);
			c.ui.setStatus("qq", modeStatus());
			return { action: "handled" };
		}
		if (text === "/sub" || text.startsWith("/sub ")) {
			if (!sideMode && !thread.root) return { action: "continue" };
			if (inFlight) {
				c.ui.notify("A side question is in flight — wait for it (or abort with esc), then /sub.", "warning");
				return { action: "handled" };
			}
			if (!threadAlive(c.sessionManager)) {
				// Stale state (absorbed out-of-band or orphaned): the session is
				// already the main conversation — clear and end quietly.
				exitMode();
				clearThread(thread);
				return { action: "handled" };
			}
			// Restored thread (state only, no mode yet): entering the mode is
			// what makes the next plain text a side question again.
			if (!sideMode) enterMode(c);
			// The fork marker is a BOUNDARY only: it shows up in /tree and on
			// resume, but the sub-thread is part of the SAME side session —
			// /nvm and /merge always span everything since the first /qq.
			// Custom entries don't participate in the LLM context — free.
			pi.appendEntry("qq", { fork: true });
			thread.forks += 1;
			c.ui.setStatus("qq", modeStatus());
			c.ui.notify(
				`Sub-thread ${thread.forks} started — it stays part of the side session (/sub, /merge and /nvm act on everything since the first /qq).`,
				"info",
			);
			return { action: "handled" };
		}
		if (text === "/merge" || text.startsWith("/merge ")) {
			if (!sideMode && !thread.root) return { action: "continue" };
			if (inFlight) {
				c.ui.notify("A side question is in flight — wait for it (or abort with esc), then /merge.", "warning");
				return { action: "handled" };
			}
			if (!threadAlive(c.sessionManager)) {
				// Absorbed out-of-band or orphaned: everything is ALREADY part
				// of the conversation — there is nothing to merge.
				exitMode();
				clearThread(thread);
				return { action: "handled" };
			}
			// MERGE: the leaf already sits at the last side answer, so keeping
			// it means simply NOT rewinding — the next message continues right
			// after the whole Q&A chain (initial /qq + follow-ups + sub-threads)
			// and it becomes part of the live context. The close marker is what
			// distinguishes this from an OPEN thread on resume. Mode ends.
			exitMode();
			pi.appendEntry("qq", { closed: true });
			clearThread(thread);
			c.ui.notify("Side session merged — everything since the first /qq is now part of the conversation.", "info");
			return { action: "handled" };
		}
		// /nvm is a registered command (see above) — pi dispatches it before
		// the input event, so it never reaches this handler.
		return { action: "continue" };
	});
}
