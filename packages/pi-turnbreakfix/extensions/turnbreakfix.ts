/**
 * pi-turnbreakfix
 *
 * Two mechanisms for surviving broken/truncated turns:
 *
 * ── 1. Turn-break fix (thinking truncated by the output limit) ─────────────
 *
 * Narrowed scope (by design):
 *   - Trigger: turn_end on an assistant message with stopReason "length"
 *     whose LAST content block is a thinking block (the turn stopped at
 *     thinking). Nothing else is inspected or touched.
 *   - Fix: distill only that last thinking block with one LLM call
 *     (same modelRegistry.complete() path compaction uses), then replace it
 *     in the model's context with:
 *       "your last thinking is too long and caused turn break, here is the
 *        summary of it:" + distilled summary
 *     and continue the turn once so the model can pick up from the summary.
 *
 * Mechanics (pi 1.11):
 *   - A message truncated mid-thinking contains only thinking block(s), so
 *     `context_edit` with `replacement: null` (omit the message from context)
 *     is exactly "replace its thinking content". The original entry stays in
 *     the session file (append-only) and remains browsable via /tree.
 *   - The summary is delivered as a `custom_message` draft (user role), which
 *     is also what makes `continue: true` legal: pi rejects a continuation
 *     when the projected context ends on an assistant message.
 *   - On any failure (distill error, abort, empty summary, fix budget
 *     exhausted) we propose no drafts and no continuation, so pi's built-in
 *     "recoverable length" recovery (omit + compact + retry once) or normal
 *     settlement takes over.
 *
 * ── 2. Patient server-break retries (10x longer window) ────────────────────
 *
 * When a server is down/restarting/loading (e.g. llama.cpp "Loading model"),
 * pi's built-in agent retry gives up after 3 attempts with a ~14s backoff
 * window (2s+4s+8s) — far too short for a model that takes minutes to load.
 * pi exposes no retry hooks or settings setters to extensions, so this
 * extension wraps `globalThis.fetch` (pi's providers resolve it at call time)
 * with a patient retry layer that sits BELOW pi's own retry machinery:
 *
 *   - Retried failures: connection-level errors (ECONNREFUSED, ECONNRESET,
 *     ETIMEDOUT, EPIPE, UND_ERR_SOCKET / "other side closed", "socket hang
 *     up", "terminated", "fetch failed", "Connection error", ...) and HTTP
 *     502/503/504 responses ("Loading model", server unavailable).
 *   - Window: ~10x pi's default agent-retry window. Default 140s
 *     (10 x 14s), backoff 2s doubling, capped at 60s per sleep.
 *   - Esc/abort always wins: the request's own AbortSignal is honored, so
 *     pi timeouts and user cancels pass through immediately.
 *   - Non-transient errors, aborts, and anything outside the window pass
 *     through untouched, so pi's own retry/compaction/settlement logic still
 *     runs on top as a second layer.
 *
 * Knobs (env):
 *   PI_TURNBREAKFIX_WINDOW_MS   patient-retry window (default 140000)
 *   PI_TURNBREAKFIX_DISABLE=1   disable the fetch wrapper
 */

import { uuidv7 } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const CUSTOM_TYPE = "turnbreakfix-summary";
const MARKER = "your last thinking is too long and caused turn break, here is the summary of it:";
const MAX_FIXES_PER_RUN = 3;

// 0.2.0: directive appended to the distillation summary. Without it the model
// tends to re-derive the whole analysis from the summary instead of answering
// from it — burning the output budget again and truncating the continuation.
const SUMMARY_DIRECTIVE =
	"Continue directly from this summary — the analysis is already done. Produce the answer or next actions now; do not re-derive or restate it, and keep any further thinking brief.";

// 0.2.0: nudge for the mid-answer truncation case (thinking intact, answer
// cut off). Nothing to distill; the partial answer is useful context.
const CONTINUE_CUSTOM_TYPE = "turnbreakfix-continue";
const CONTINUE_NUDGE =
	"Your previous response was cut off by the output limit. Continue exactly from where you left off — do not repeat or restate what you already wrote.";

// 0.2.1: make the observed break non-breakable.
//
// Field-triaged failure: runaway xhigh thinking exhausts the generation
// budget; the case-1 repair distills and continues, but the continuation
// re-runs away at the same thinking level and re-breaks — repeatedly, until
// the fix budget is spent and the turn ends broken. The root cause is the
// thinking LEVEL, which the repair cannot see but pi exposes to extensions.
//
// Fix: every case-1 repair steps the session thinking level DOWN one budget
// notch (pi.setThinkingLevel), so each continuation thinks less and can
// finish. Repeated truncations keep stepping down and converge to "minimal",
// where the answer always has room — the turn self-heals instead of breaking.
// pi clamps xhigh/max to "high" for budget purposes, so the ladder treats them
// as "high" (stepping down from xhigh lands on "medium", a real reduction).
//
// Safety: lowering is additive. It only ever runs after a successful distill;
// it is wrapped in try/catch (missing API or a failed set leaves the repair
// exactly as before); PI_TURNBREAKFIX_LOWER_THINKING=0 disables it. A lower
// thinking level cannot itself break a turn.
type ThinkingLevel = ReturnType<ExtensionAPI["getThinkingLevel"]>;
const THINKING_LADDER: ThinkingLevel[] = ["minimal", "low", "medium", "high"];

function stepDownThinkingLevel(current: ThinkingLevel): ThinkingLevel | null {
	const normalized: ThinkingLevel = current === "xhigh" || current === "max" ? "high" : current;
	const index = THINKING_LADDER.indexOf(normalized);
	if (index <= 0) return null; // already at the floor (minimal/off/unknown)
	return THINKING_LADDER[index - 1];
}

const SUMMARIZE_PROMPT = `You are repairing a turn that was cut off because its internal thinking exceeded the output limit.
Below is the truncated thinking, verbatim. Distill it into a faithful, self-contained summary that preserves everything needed to continue the work without re-deriving it: decisions made, facts found, files/paths/code inspected, plans and steps already taken, open questions, and the exact point where it stopped. Be concise but do not drop load-bearing details. Output only the summary itself, no preamble.`;

// ── Patient-fetch configuration ────────────────────────────────────────────

const PATCH_MARKER = "__piTurnbreakfixPatientFetch";
const STORE_KEY = "__piTurnbreakfixState";

export const DEFAULT_WINDOW_MS = 140_000; // ~10x pi's default agent-retry backoff window (2s+4s+8s)
const BACKOFF_BASE_MS = 2_000;
const BACKOFF_CAP_MS = 60_000;
const MAX_ATTEMPTS = 20;
// Server-unavailable class only. 429/500 are deliberately excluded: pi's own
// retry logic owns rate-limit/quota handling and must not be preempted.
export const RETRY_STATUSES = new Set([502, 503, 504]);
const NETWORK_CODES = new Set([
	"ECONNREFUSED",
	"ECONNRESET",
	"ETIMEDOUT",
	"EPIPE",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"EHOSTDOWN",
	"ENETDOWN",
	"UND_ERR_SOCKET",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
]);
const TRANSIENT_MESSAGE_PATTERN =
	/other side closed|socket hang up|terminated|fetch failed|connection error|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN/i;

export function parseWindowMs(): number {
	const parsed = Number(process.env.PI_TURNBREAKFIX_WINDOW_MS);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_WINDOW_MS;
}

export function isAbortError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		(error as { name?: string }).name === "AbortError"
	);
}

/** Walk the error cause chain looking for connection-level failures. */
export function isTransientServerBreak(error: unknown): boolean {
	let current: unknown = error;
	const seen = new Set<unknown>();
	while (current && typeof current === "object" && !seen.has(current)) {
		seen.add(current);
		const err = current as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown };
		if (typeof err.code === "string" && NETWORK_CODES.has(err.code)) return true;
		if (typeof err.name === "string" && err.name.startsWith("UND_ERR")) return true;
		if (typeof err.message === "string" && TRANSIENT_MESSAGE_PATTERN.test(err.message)) return true;
		current = err.cause;
	}
	return false;
}

function summarizeError(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	const firstLine = message.split("\n")[0] ?? message;
	return firstLine.length > 120 ? `${firstLine.slice(0, 117)}...` : firstLine;
}

export function backoffDelay(attempt: number, baseMs: number = BACKOFF_BASE_MS): number {
	return Math.min(baseMs * 2 ** Math.max(0, attempt - 1), BACKOFF_CAP_MS);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				reject(signal.reason ?? new Error("Aborted"));
			},
			{ once: true },
		);
	});
}

interface TurnbreakfixStore {
	notify: ((message: string, level: "info" | "warning" | "error") => void) | null;
}

export function getStore(): TurnbreakfixStore {
	const global = globalThis as Record<string, unknown>;
	if (!global[STORE_KEY]) {
		global[STORE_KEY] = { notify: null };
	}
	return global[STORE_KEY] as TurnbreakfixStore;
}

function notify(message: string, level: "info" | "warning" | "error"): void {
	try {
		getStore().notify?.(message, level);
	} catch {
		// Never let status reporting break a request.
	}
}

export function makePatientFetch(
	rawFetch: typeof fetch,
	windowMs: number,
	backoffBaseMs: number = BACKOFF_BASE_MS,
): typeof fetch {
	const patientFetch = async function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
		const signal = init?.signal ?? undefined;
		const startedAt = Date.now();
		let attempt = 0;
		let episodeNotified = false;

		for (;;) {
			signal?.throwIfAborted?.();
			const elapsed = Date.now() - startedAt;
			try {
				const response = await rawFetch(input, init);
				if (!RETRY_STATUSES.has(response.status)) {
					if (attempt > 0) {
						notify(`pi-turnbreakfix: server responded (HTTP ${response.status}) after ${attempt} patient ${attempt === 1 ? "retry" : "retries"}.`, "info");
					}
					return response;
				}
				// Retryable server status (e.g. llama.cpp "Loading model").
				// Outside the window or budget: hand back to pi's own retry logic.
				if (attempt >= MAX_ATTEMPTS || elapsed >= windowMs) return response;
				try {
					await response.body?.cancel();
				} catch {
					// Body already gone; nothing to free.
				}
				attempt += 1;
				if (!episodeNotified) {
					episodeNotified = true;
					notify(`pi-turnbreakfix: server unavailable (HTTP ${response.status}); retrying patiently for up to ~${Math.round(windowMs / 1000)}s...`, "warning");
				}
				await sleep(backoffDelay(attempt, backoffBaseMs), signal);
			} catch (error) {
				// User cancel / pi timeout always wins.
				if (isAbortError(error) || signal?.aborted) throw error;
				if (!isTransientServerBreak(error)) throw error;
				if (attempt >= MAX_ATTEMPTS || elapsed >= windowMs) throw error;
				attempt += 1;
				if (!episodeNotified) {
					episodeNotified = true;
					notify(`pi-turnbreakfix: server unreachable (${summarizeError(error)}); retrying patiently for up to ~${Math.round(windowMs / 1000)}s...`, "warning");
				}
				await sleep(backoffDelay(attempt, backoffBaseMs), signal);
			}
		}
	};
	Object.defineProperty(patientFetch, "name", { value: "piTurnbreakfixPatientFetch" });
	(patientFetch as unknown as Record<string, unknown>)[PATCH_MARKER] = true;
	return patientFetch;
}

// ── Extension ──────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
	let fixesThisRun = 0;

	pi.on("agent_start", () => {
		fixesThisRun = 0;
	});

	// Install the patient-fetch wrapper once per process. The marker guard
	// keeps /reload from double-wrapping; the store's notify is refreshed per
	// session so notifications always target the live UI.
	pi.on("session_start", (_event, ctx) => {
		getStore().notify = (message, level) => {
			try {
				ctx.ui.notify(message, level);
			} catch {
				// Session torn down underneath us; ignore.
			}
		};

		if (process.env.PI_TURNBREAKFIX_DISABLE === "1") return;
		const current = globalThis.fetch;
		if (typeof current !== "function") return;
		if ((current as unknown as Record<string, unknown>)[PATCH_MARKER]) return;
		globalThis.fetch = makePatientFetch(current, parseWindowMs());
	});

	// ── Mechanism 1: thinking-truncation fix ───────────────────────────────

	pi.on("turn_end", async (event, ctx) => {
		const message = event.message;

		// Narrowed trigger: turn stopped at the output limit.
		if (message.role !== "assistant") return;
		if (message.stopReason !== "length") return;
		if (!Array.isArray(message.content) || message.content.length === 0) return;
		const lastBlock = message.content[message.content.length - 1];

		// ── Case 1: turn stopped INSIDE thinking (last block is thinking).
		// Distill only that last thinking block, replace it in the model's
		// context with the summary, and continue from the summary.
		if (lastBlock.type === "thinking") {
			const thinkingText = lastBlock.thinking;
			if (typeof thinkingText !== "string" || !thinkingText.trim()) return;

			// Loop guard: a continuation that truncates again would re-enter here.
			if (fixesThisRun >= MAX_FIXES_PER_RUN) return;
			if (!ctx.model) return;

			fixesThisRun += 1;
			ctx.ui.notify("pi-turnbreakfix: turn stopped inside thinking (output limit); distilling the thinking...", "info");

			// Distill ONLY the last thinking block, like compaction distills a
			// conversation: one plain model call with the full thinking as input.
			let summary = "";
			try {
				const response = await ctx.modelRegistry.complete(
					ctx.model,
					{
						messages: [
							{
								role: "user",
								content: [
									{
										type: "text",
										text: `${SUMMARIZE_PROMPT}\n\n<truncated-thinking>\n${thinkingText}\n</truncated-thinking>`,
									},
								],
								timestamp: Date.now(),
							},
						],
					},
					{ signal: ctx.signal, cacheRetention: "none", sessionId: uuidv7() },
				);
				summary = response.content
					.filter((block): block is { type: "text"; text: string } => block.type === "text")
					.map((block) => block.text)
					.join("\n")
					.trim();
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`pi-turnbreakfix: distilling failed (${detail}); leaving pi's built-in truncated-response recovery to handle it.`, "warning");
				return;
			}

			if (!summary) {
				ctx.ui.notify("pi-turnbreakfix: empty distillation; leaving pi's built-in truncated-response recovery to handle it.", "warning");
				return;
			}

			ctx.ui.notify("pi-turnbreakfix: thinking distilled; continuing the turn from the summary.", "info");

			// Step the thinking level down so the continuation cannot re-run-away
			// and re-break (see THINKING_LADDER above). Best-effort: any failure
			// leaves the repair unchanged.
			if (process.env.PI_TURNBREAKFIX_LOWER_THINKING !== "0") {
				try {
					const current = pi.getThinkingLevel();
					const next = stepDownThinkingLevel(current);
					if (next) {
						pi.setThinkingLevel(next);
						ctx.ui.notify(`pi-turnbreakfix: thinking truncated at "${current}"; lowered to "${next}" so the continuation can finish.`, "info");
					}
				} catch {
					// setThinkingLevel unavailable (older pi) or failed; the
					// repair proceeds unchanged.
				}
			}

			return {
				entries: [
					...event.entries,
					// Omit the truncated message from the model context. It carried
					// only the (truncated) thinking; the original stays in the
					// session file.
					{ type: "context_edit", targetId: event.messageEntryId, replacement: null },
					// User-role carrier for the replacement content; also makes the
					// continuation runnable (context no longer ends on assistant).
					{
						type: "custom_message",
						customType: CUSTOM_TYPE,
						content: `${MARKER}\n\n${summary}\n\n${SUMMARY_DIRECTIVE}`,
						display: false,
					},
				],
				continue: true,
			};
		}

		// ── Case 2 (0.2.0): turn stopped MID-ANSWER after thinking (last block
		// is text; thinking present earlier in the message). The thinking is
		// intact and the partial answer is useful context — there is nothing to
		// distill. Nudge the model to continue exactly where it stopped.
		// No context edit: the partial text stays in context.
		if (lastBlock.type === "text" && message.content.some((block) => block.type === "thinking")) {
			// Same budget as case 1: a continuation that truncates again would
			// re-enter here.
			if (fixesThisRun >= MAX_FIXES_PER_RUN) return;

			fixesThisRun += 1;
			ctx.ui.notify("pi-turnbreakfix: response truncated mid-answer (output limit); continuing from where it stopped.", "info");

			return {
				entries: [
					...event.entries,
					{
						type: "custom_message",
						customType: CONTINUE_CUSTOM_TYPE,
						content: CONTINUE_NUDGE,
						display: false,
					},
				],
				continue: true,
			};
		}

		return;
	});
}