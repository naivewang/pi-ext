/**
 * lazy-compact — context-spill compaction + lazy re-read for pi.
 *
 * WHY: pi's default compaction costs TWO full fresh prefills (the summary
 * call + the post-compaction rebuild) and at the context ceiling can 400 on
 * its own. That design is INFERIOR and is strictly deprecated by this
 * extension.
 *
 * 0.3.0 design (user-directed): compaction IS the context spill.
 *
 *  SPILL — deterministic, ZERO LLM calls, ZERO prefills, instant. When pi
 *  fires session_before_compact this hook immediately returns a spill doc
 *  in place of the old region:
 *    - Head-ups: the previous compaction's summary (older history only)
 *    - Region digest: deterministic file ops of the spilled region
 *    - Archive: entry-ID spans covering the spilled region
 *  Nothing is lost: the raw messages stay in the session file, and the full
 *  session context is additionally spilled to a dump file.
 *
 *  RE-READ — on demand, and on failure. The agent re-reads spilled detail:
 *    1. `history_pull(from, to?)` — raw messages by Archive span; results
 *       are tail-appended tool results (append-only prefix → the next turn
 *       is a cache read plus exactly the pulled chunk)
 *    2. the spill dump file (full context, readable with the file tools)
 *    3. the raw session file
 *
 *  STRICT DEPRECATION — the hook ALWAYS produces the compaction (or a clean
 *  cancel on abort/error), so pi's default path never runs; a
 *  session_compact monitor alarms loudly if a legacy (fromExtension:false)
 *  compaction ever lands.
 *
 *  Retired in 0.3.0: the hot/cold LLM summarization path (v0.2.x —
 *  recoverable from the v0.2.9 tarball if ever wanted), the compact_ack
 *  protocol tool, and the live-call snapshot capture.
 *
 * Install:  pi install npm:@elvinw/pi-lazy-compact
 *   or copy/symlink this directory into ~/.pi/agent/extensions/ and /reload.
 */

import { writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	convertToLlm,
	sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionToolContext, SessionEntry } from "@earendil-works/pi-coding-agent";
// Entry-renderer components for the post-fix log (the registerEntryRenderer
// pattern). pi-tui is a transitive dependency of pi-coding-agent; the runtime
// resolves it through pi's own copy (the extension loader aliases it), the
// typecheck against the pinned devDependency.
import { Box, Text } from "@earendil-works/pi-tui";
import type { TSchema } from "typebox";
import {
	MAX_PULL_CHARS,
	PULL_TOOL_NAME,
	buildArchiveIndex,
	buildSpillDoc,
	buildSpillDump,
	detectDegeneration,
	entryText,
	resolveTailStart,
	serializeFaithful,
	spanEndId,
	truncate,
	type EntryLike,
} from "./lazy-compact-core.ts";
import {
	POSTFIX_LOG_CUSTOM_TYPE,
	POSTFIX_MIN_SUMMARY_CHARS,
	POSTFIX_SYSTEM_PROMPT,
	POSTFIX_TOOL_NAME,
	buildPostfixGuideMessage,
	buildPostfixReplacement,
	resolvePostfixWindow,
	windowEndMessageOffset,
	type PostfixLogData,
} from "./postfix-core.ts";

// ---------------------------------------------------------------------------
// Entry helpers over pi's raw session entries
// ---------------------------------------------------------------------------

function entriesAsLike(entries: SessionEntry[]): EntryLike[] {
	return entries as unknown as EntryLike[];
}

/** Raw branch entries that a compaction at `firstKeptEntryId` would summarize. */
function summarizedRegion(entries: SessionEntry[], firstKeptEntryId: string): SessionEntry[] {
	const keepIdx = firstKeptEntryId
		? entries.findIndex((e) => e.id === firstKeptEntryId)
		: entries.length;
	const upper = keepIdx === -1 ? entries.length : keepIdx;
	let compactIdx = -1;
	for (let i = upper - 1; i >= 0; i--) {
		if (entries[i].type === "compaction") {
			compactIdx = i;
			break;
		}
	}
	return entries.slice(compactIdx + 1, upper);
}

/**
 * Faithful serialization of an entry range [fromId..toId] — shared by the
 * history_pull re-read channel and the post-fix window. (0.3.2: pi's
 * serializeConversation caps every tool result at 2000 chars — fine for ITS
 * summarization use, but the re-read channels must return full content, or
 * "re-read, don't remember" degrades to "re-read a 2KB preview". Same format
 * as pi's serializer, zero truncation.)
 */
function serializeEntryRange(entries: SessionEntry[], fromId: string, toId?: string): string {
	const i = entries.findIndex((e) => e.id === fromId);
	const j = toId ? entries.findIndex((e) => e.id === toId) : i;
	const slice = entries.slice(i, j + 1);
	const messages = slice.flatMap((e) =>
		e.type === "message" ? sessionEntryToContextMessages(e) : [],
	);
	return serializeFaithful(convertToLlm(messages) as never);
}

/** pi's FileOperations (Sets) → JSON-friendly sorted arrays. */
function fileOpsToArrays(fileOps: {
	read?: Set<string>;
	written?: Set<string>;
	edited?: Set<string>;
}): { readFiles: string[]; modifiedFiles: string[] } {
	const read = new Set(fileOps.read ?? []);
	const modified = new Set([...(fileOps.written ?? []), ...(fileOps.edited ?? [])]);
	for (const f of modified) read.delete(f);
	return {
		readFiles: [...read].sort(),
		modifiedFiles: [...modified].sort(),
	};
}

/** The user request that started a split turn (preparation.turnPrefixMessages). */
function turnPrefixRequestText(messages: unknown): string | undefined {
	for (const m of (messages ?? []) as Array<{ role?: string }>) {
		if (m && m.role === "user") {
			const t = entryText(m).trim();
			if (t) return t;
		}
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function lazyCompact(pi: ExtensionAPI) {
	// ---- Pinned protocol tool (registered once, never changed) ----
	//
	// Hand-written JSON schema: no runtime typebox import, so the extension
	// has zero dependencies beyond pi itself. The tool list is constant for
	// the life of the session → the tool template is a stable prefix.

	const pullParams = {
		$schema: "http://json-schema.org/draft-07/schema#",
		type: "object",
		properties: {
			from: {
				type: "string",
				description:
					"Start entry ID, exactly as listed in the compaction document's Archive section.",
			},
			to: {
				type: "string",
				description:
					"Optional end entry ID, inclusive. Defaults to the end of the span that starts at `from`.",
			},
		},
		required: ["from"],
		additionalProperties: false,
	} as unknown as TSchema;

	pi.registerTool({
		name: PULL_TOOL_NAME,
		label: "History Pull",
		description:
			"Pull up the raw archived conversation for a span of session entry IDs from the compaction document's Archive section. Read-only; the result is appended to the conversation as context.",
		promptSnippet:
			"history_pull: read raw archived conversation by entry-ID span (from the compaction document's Archive section)",
		promptGuidelines: [
			"Spilled (compacted) history is re-read, not remembered: when the compaction document's head-ups lack detail you need (exact error text, a command, a file state, a quote), call history_pull with the matching Archive span instead of guessing.",
		],
		parameters: pullParams,
		execute: async (_toolCallId, params, _signal, _onUpdate, ctx: ExtensionToolContext) => {
			const p = params as { from: string; to?: string };
			const entries = ctx.sessionManager.getBranch();
			const i = entries.findIndex((e) => e.id === p.from);
			if (i < 0) {
				const region = entriesAsLike(summarizedRegion(entries, ""));
				const spans = buildArchiveIndex(region);
				const hint = spans.length
					? `Current archive spans: ${spans.map((a) => `${a.from}→${a.to}`).join(", ")}`
					: "No summarized archive on this branch.";
				return {
					content: [
						{
							type: "text",
							text: `No entry with id "${p.from}" on the current branch. ${hint} If the span comes from an old compaction document, re-read the spill dump file or the raw session file instead.`,
						},
					],
					details: { error: "not-found" },
				};
			}
			const toId = p.to ?? spanEndId(entriesAsLike(entries), p.from);
			const j = toId ? entries.findIndex((e) => e.id === toId) : i;
			if (j < i)
				return {
					content: [
						{
							type: "text",
							text: `history_pull: "to" (${toId}) must be at or after "from" (${p.from}).`,
						},
					],
					details: { error: "bad-span" },
				};
			const text = serializeEntryRange(entries, p.from, toId);
			return {
				content: [
					{
						type: "text",
						text: truncate(text || "(no message content in span)", MAX_PULL_CHARS),
					},
				],
				details: { from: p.from, to: toId ?? p.from, chars: text.length },
			};
		},
	});

	// ---- Agent-initiated partial compaction (post-fix) ----
	//
	// The agent judges that a WINDOW of recent turns is consumed and has it
	// REPLACED by a summary — append-only context edits (pi's context_edit
	// entries): the window's first entry carries the replacement text (it
	// lands IN PLACE), the rest are omitted. Originals stay in the session
	// file: history_pull recovers them by span, exactly like a spilled
	// region. The threshold spill below stays the backstop; post-fix drags
	// the growth between two compactions out. Pure logic (window resolution,
	// guards, replacement text) lives in postfix-core.ts; this is the wiring.

	// Hand-written JSON schema (same discipline as history_pull): the tool
	// list is constant for the life of the session → a stable prompt prefix.
	const postfixParams = {
		$schema: "http://json-schema.org/draft-07/schema#",
		type: "object",
		properties: {
			turns: {
				type: "integer",
				minimum: 1,
				description:
					"Compact the N most recent SETTLED turns (whole turns; the in-flight turn is never a candidate). Provide exactly one of turns / since.",
			},
			since: {
				type: "string",
				description:
					"Compact from the turn whose first user message contains this text (case-insensitive) through the most recent settled turn. Provide exactly one of turns / since.",
			},
			guide: {
				type: "string",
				description:
					"Compaction guide for the summarizer: what must survive (decisions + rationale, file states, exact commands/outputs that matter, open threads) and what may go. Required.",
			},
			mode: {
				type: "string",
				enum: ["summary", "omit"],
				description:
					"summary (default): a standalone request summarizes [guide + window] and the summary replaces the window. omit: drop the window from context without a summary call.",
			},
		},
		required: ["guide"],
		additionalProperties: false,
	} as unknown as TSchema;

	pi.registerTool({
		name: POSTFIX_TOOL_NAME,
		label: "Context Post-fix",
		description:
			"Compact resolved recent turns: the window (whole settled turns) is replaced in context by a summary of [guide + window] via append-only edits — the originals remain in the session file and stay re-readable with history_pull. Agent-initiated; keeps context lean between compactions.",
		promptSnippet:
			"context_postfix: replace resolved recent turns with an agent-guided summary (originals stay re-readable via history_pull)",
		promptGuidelines: [
			"Post-fix keeps context lean BETWEEN compactions: when recent turns are fully consumed (test output read, sub-task finished, decision settled), call context_postfix with turns or since + a guide. The window is replaced by a summary; originals remain pullable. Never post-fix the in-flight turn, and when in doubt leave the turn alone — a wrong post-fix costs a re-read, not data.",
		],
		parameters: postfixParams,
		execute: async (_toolCallId, params, signal, _onUpdate, ctx: ExtensionToolContext) => {
			const p = params as { turns?: number; since?: string; guide: string; mode?: string };
			const mode = p.mode === "omit" ? "omit" : "summary";
			const guide = typeof p.guide === "string" ? p.guide.trim() : "";
			const fail = (text: string) => ({
				content: [{ type: "text" as const, text: `context_postfix: ${text}` }],
				details: { error: text },
			});
			if (!guide) return fail("guide is required — say what must survive the compaction");

			// Version gate: context edits (present since pi 1.4.0). The session
			// manager handed to extensions is typed read-only, but the runtime
			// object is the full SessionManager — the same guarded-call pattern
			// pi-qq uses for appendUsage.
			const sm = ctx.sessionManager;
			const appendContextEdit = (
				sm as unknown as {
					appendContextEdit?: (targetId: string, replacement: { content: string } | null) => string;
				}
			).appendContextEdit;
			if (typeof appendContextEdit !== "function")
				return fail(
					"this pi does not support context edits (SessionManager.appendContextEdit missing) — post-fix unavailable; use /compact instead",
			);

			const branch = sm.getBranch();
			const res = resolvePostfixWindow(branch as unknown as EntryLike[], { turns: p.turns, since: p.since });
			if (!res.ok)
				return fail(
					`${res.reason}${res.candidates?.length ? `. Settled candidates: ${res.candidates.join(", ")}` : ""}`,
				);
			const w = res.window;

			// The window text: feeds the detached fallback request AND the
			// freed-token estimate (both modes).
			const windowText = serializeEntryRange(branch, w.fromId, w.toId);
			const tokensApprox = Math.round(windowText.length / 4);

			// The summary: one request in the PREFIX-EXTENSION shape (L2 —
			// the cache laws live in test/part-g); the detached shape (L1) is
			// the fallback. mode "omit" skips the call entirely.
			let summary: string | undefined;
			let usage: unknown;
			let shape: "prefix-extension" | "detached" | undefined;
			if (mode === "summary") {
				const model = ctx.model;
				const registry = ctx.modelRegistry;
				if (!model || typeof registry?.streamSimple !== "function")
					return fail(
						"no model / streamSimple unavailable — cannot summarize (mode: \"omit\" works without a model)",
					);
				if (!windowText.trim()) return fail("the window has no message content — nothing to summarize");

				// Request shape = L2 PREFIX-EXTENSION (the part-g cache laws):
				// replay the live request prefix VERBATIM — [system prompt +
				// declared tools + the live context up to the window end] —
				// with the compaction protocol + guide as the final user
				// message. The goal: [start..end0][window] →
				// [start..end0][new summary] with prefill ONLY for the summary
				// part. The side call cache-reads everything but the guide and
				// leaves the slot's pre-window KV intact, so the next main turn
				// cache-hits [start..end0]. The old detached shape shared no
				// prefix with the live context: it prefilled the whole window
				// AND (single-slot servers) replaced the slot's KV, forcing the
				// next main turn to re-prefill EVERYTHING — that defeated the
				// feature's goal. Detached = fallback when the live-prefix
				// inputs are unavailable (older pi); flagged in details/log.
				//
				// Timeout policy = pi's own, no bespoke timer: a hang is
				// governed by the global HTTP idle timeout (settings
				// httpIdleTimeoutMs — undici bodyTimeout/headersTimeout on
				// EVERY pi LLM call; default 5 min, 0 = disabled), and the
				// call dies with the run's abort signal (esc). A failed or
				// cancelled call applies NOTHING.
				const guideMsg = {
					role: "user" as const,
					content: buildPostfixGuideMessage({
						guide,
						spans: w.spans,
						label: w.label,
						since: p.since !== undefined ? String(p.since) : undefined,
					}),
					timestamp: Date.now(),
				};
				// The live prefix, replayed verbatim: system prompt (kept in step
				// with what the provider sees), the DECLARED tool set (active
				// names ∩ all tools — NOT ctx.tools, which is the wider callable
				// set and would diverge the prefix at the tools), and the
				// projection's messages up to the window end (agent.state.messages
				// IS the projection — the request prefix).
				const projection = (
					sm as unknown as {
						buildSessionProjection?: () => {
							entries: Array<{ sourceEntry?: { id?: string }; messages?: Array<unknown> }>;
							messages: Array<unknown>;
						};
					}
				).buildSessionProjection?.call(sm);
				const getSystemPrompt = (ctx as unknown as { getSystemPrompt?: () => string }).getSystemPrompt;
				const getActiveTools = (ctx as unknown as { getActiveTools?: () => string[] }).getActiveTools;
				const getAllTools = (
					ctx as unknown as {
						getAllTools?: () => Array<{ name: string; description: string; parameters: object }>;
					}
				).getAllTools;
				const system = typeof getSystemPrompt === "function" ? getSystemPrompt.call(ctx) : undefined;
				let declaredTools: Array<{ name: string; description: string; parameters: object }> | undefined;
				if (typeof getActiveTools === "function" && typeof getAllTools === "function") {
					const active = new Set(getActiveTools.call(ctx));
					declaredTools = getAllTools
						.call(ctx)
						.filter((t) => active.has(t.name))
						.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
				}
				const offset = projection
					? windowEndMessageOffset(projection.entries, w.targetIds[w.targetIds.length - 1])
					: -1;
				let summaryContext: { systemPrompt?: string; tools?: unknown; messages: unknown[] };
				if (projection !== undefined && offset >= 0 && typeof system === "string" && declaredTools !== undefined) {
					shape = "prefix-extension";
					summaryContext = {
						systemPrompt: system,
						tools: declaredTools,
						messages: [...projection.messages.slice(0, offset), guideMsg],
					};
				} else {
					shape = "detached";
					summaryContext = {
						systemPrompt: POSTFIX_SYSTEM_PROMPT,
						messages: [
							{
								role: "user" as const,
								content: `${guide}\n\n--- WINDOW (being compacted) ---\n\n${windowText}`,
								timestamp: Date.now(),
							},
						],
					};
				}
				try {
					const stream = registry.streamSimple(
						model,
						summaryContext as Parameters<typeof registry.streamSimple>[1],
						{ signal },
					);
					for await (const _ev of stream) {
						// drain: mid-stream errors surface through the iterator
					}
					const msg = await stream.result();
					const parts: string[] = [];
					for (const block of (msg as { content?: unknown } | undefined)?.content as
						| Array<{ type?: string; text?: string }>
						| undefined
						?? []) {
						if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
					}
					summary = parts.join("\n").trim();
					usage = (msg as { usage?: unknown } | undefined)?.usage;
				} catch (err) {
					if (signal?.aborted)
						return fail(
							"the standalone compaction request was cancelled (aborted) — no edits applied; the window is intact",
						);
					return fail(
						`the standalone compaction request failed: ${err instanceof Error ? err.message : String(err)} — no edits applied; the window is intact`,
					);
				}
				if (summary.length < POSTFIX_MIN_SUMMARY_CHARS)
					return fail(
						`summary too short (${summary.length} < ${POSTFIX_MIN_SUMMARY_CHARS} chars) — no edits applied; the window is intact`,
					);
			}

			// Apply: the window's FIRST entry carries the replacement text (in
			// place); the rest are omitted. Append-only — the originals are
			// never touched, and the edits take effect from the NEXT provider
			// request (the current run keeps its in-memory context).
			const replacement = buildPostfixReplacement({
				mode,
				summary,
				guide,
				fromId: w.fromId,
				toId: w.toId,
				spans: w.spans,
			});
			try {
				appendContextEdit.call(sm, w.targetIds[0], { content: replacement });
				for (const id of w.targetIds.slice(1)) appendContextEdit.call(sm, id, null);
			} catch (err) {
				return fail(
					`context edit failed: ${err instanceof Error ? err.message : String(err)} — some edits may have applied; re-check the window before retrying`,
				);
			}

			// Log entry (rendered in the transcript below) + session usage stats.
			const logData: PostfixLogData = {
				from: w.fromId,
				to: w.toId,
				spans: w.spans,
				targetCount: w.targetIds.length,
				mode,
				guide,
				ts: Date.now(),
				summaryPreview: summary ? summary.slice(0, 200) : undefined,
				tokensApprox,
				shape,
			};
			pi.appendEntry(POSTFIX_LOG_CUSTOM_TYPE, logData);
			if (usage) {
				const appendUsage = (pi as unknown as { appendUsage?: (record: unknown) => void }).appendUsage;
				if (typeof appendUsage === "function")
					appendUsage.call(pi, {
						kind: "postfix",
						provider: ctx.model?.provider ?? "?",
						model: ctx.model?.id ?? "?",
						usage,
						note: "post-fix standalone compaction",
					});
			}
			try {
				ctx.ui.notify(
					`lazy-compact: post-fix — ${w.spans} turn${w.spans === 1 ? "" : "s"} ${mode === "omit" ? "omitted" : "compacted"} (${w.fromId}→${w.toId}, ~${tokensApprox} tokens freed)`,
					"info",
			);
			} catch {
				// headless mode: no UI
			}
			return {
				content: [
					{
						type: "text" as const,
						text:
							`Post-fix applied: ${w.spans} turn${w.spans === 1 ? "" : "s"} (${w.targetIds.length} entries, ${w.fromId}→${w.toId}) ${mode === "omit" ? "omitted from context" : "replaced by a summary"} — ~${tokensApprox} tokens freed. ` +
							`Append-only: the originals remain in the session file — re-read with history_pull(from: "${w.fromId}", to: "${w.toId}"). ` +
							`The replacement takes effect from the next provider request (this run keeps its in-memory context).` +
							(summary ? `\n\nSummary applied (echo):\n${truncate(summary, 2000)}` : ""),
					},
				],
				details: { from: w.fromId, to: w.toId, spans: w.spans, mode, targets: w.targetIds.length, tokensApprox, shape },
			};
		},
	});

	// The post-fix log renders in place (the qq-mid note pattern): what was
	// compacted, the span to pull it back, the guide, and the summary preview.
	pi.registerEntryRenderer<PostfixLogData>(POSTFIX_LOG_CUSTOM_TYPE, (entry, _options, theme) => {
		const d = entry.data;
		if (!d || typeof d.from !== "string" || typeof d.to !== "string") return undefined;
		const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		box.addChild(
			new Text(
				`${theme.fg("accent", `[post-fix · ${d.mode === "omit" ? "omitted" : "compacted"} ${d.spans ?? "?"} turn${d.spans === 1 ? "" : "s"}]`)} ${theme.fg("dim", "not in context — originals pullable; effective from the next request")}`,
				0,
				0,
			),
		);
		box.addChild(
			new Text(
				`${theme.fg("accent", "span:")} ${d.from} → ${d.to}${d.tokensApprox ? ` · ~${d.tokensApprox} tokens freed` : ""}`,
				0,
				0,
			),
		);
		if (typeof d.guide === "string" && d.guide) box.addChild(new Text(`${theme.fg("accent", "guide:")} ${d.guide}`, 0, 0));
		if (typeof d.summaryPreview === "string" && d.summaryPreview)
			box.addChild(new Text(`${theme.fg("accent", "summary:")} ${d.summaryPreview}${d.summaryPreview.length >= 200 ? " …" : ""}`, 0, 0));
		return box;
	});

	// ---- Compaction = CONTEXT SPILL (deterministic, zero LLM, zero prefill) ----

	pi.on("session_before_compact", async (event, ctx) => {
		const { preparation, signal } = event;
		const notify = (text: string, level: "info" | "warning" = "info") => {
			try {
				ctx.ui.notify(`lazy-compact: ${text}`, level);
			} catch {
				// headless mode: no UI
			}
		};

		// Abort (your escape) stays a clean cancel.
		if (signal.aborted) {
			notify("compaction aborted — clean cancel", "info");
			return { cancel: true };
		}

		try {
			const branch = ctx.sessionManager.getBranch();
			const sessionId = ctx.sessionManager.getSessionId();
			const sessionFile = ctx.sessionManager.getSessionFile();
			// 0.5.0 tail resolution: forward alignment first (the cheap case —
			// cut mid-turn with the next user message near), then the split-turn
			// resolution pi itself reports. pi compacts AFTER a turn and BEFORE
			// the next user message exists, so the forward scan can never see
			// the anchor (field evidence: 6/13 spills in session 01a1c32a kept
			// a tail starting mid-thought with zero user messages). Small turn
			// prefixes move the cut back to the turn start (clean tail); large
			// ones carry the request into the doc as an anchor. A leading
			// aborted spiral is skipped — it few-shots every later turn into
			// the same loop.
			const tail = resolveTailStart(entriesAsLike(branch), preparation.firstKeptEntryId, {
				isSplitTurn: preparation.isSplitTurn,
				splitTurnRequest: turnPrefixRequestText(preparation.turnPrefixMessages),
			});
			const firstKept = tail.firstKeptEntryId;
			const archive = buildArchiveIndex(
				entriesAsLike(summarizedRegion(branch, firstKept)),
			);
			const { readFiles, modifiedFiles } = fileOpsToArrays(preparation.fileOps);

			// Spill dump: the FULL session context to disk — the definitive
			// re-read source (and a seed for a fresh session if ever wanted).
			let dumpPath: string | undefined;
			try {
				const dir = join(homedir(), ".pi", "agent", "lazy-compact", "dumps");
				mkdirSync(dir, { recursive: true });
				const projection = ctx.sessionManager.buildSessionProjection();
				const doc = buildSpillDump({
					sessionId,
					sessionFile,
					modelId: ctx.model?.id,
					tokensBefore: preparation.tokensBefore,
					previousSummary: preparation.previousSummary,
					archive,
					// 0.3.2: faithful — the dump must be byte-complete for the
					// pre-spill context (no 2KB tool-result previews).
					transcript: serializeFaithful(
						convertToLlm(projection.messages) as never,
					),
				});
				dumpPath = join(dir, `${sessionId}-${Date.now()}.md`);
				writeFileSync(dumpPath, doc);
			} catch {
				// dump is a re-read convenience; the session file remains intact
			}

			const summary = buildSpillDoc({
				previousDoc: preparation.previousSummary,
				archive,
				tokensBefore: preparation.tokensBefore,
				dumpPath,
				sessionFile,
				readFiles,
				modifiedFiles,
				splitTurnAnchor: tail.anchor,
			});

			const tailNote = tail.movedToTurnStart
				? "; tail moved to the split turn's start"
				: tail.anchor
					? "; tail anchored (split turn — request carried in the doc)"
					: "";
			notify(
				`context spill — ${archive.length} spans, ~${preparation.tokensBefore} tokens spilled (no LLM call); session continues; re-read via ${PULL_TOOL_NAME}${dumpPath ? ` or ${dumpPath}` : ""}${tailNote}${tail.skippedSpiral ? `; skipped aborted spiral ${tail.skippedSpiral}` : ""}`,
				"info",
			);
			// Arm the degeneration canary for the post-spill turns (warns once
			// per spill; the next spill re-arms fresh).
			canaryPending = true;
			canaryNotified = false;
			return {
				compaction: {
					summary,
					firstKeptEntryId: firstKept,
					tokensBefore: preparation.tokensBefore,
					details: {
						readFiles,
						modifiedFiles,
						lazyCompact: {
							tier: "spill",
							dump: dumpPath ?? null,
							tail: tail.movedToTurnStart
								? "turn-start"
								: tail.anchor
									? "anchored"
									: "pi-cut",
							skippedSpiral: tail.skippedSpiral ?? null,
						},
					},
				},
			};
		} catch (err) {
			// Even if the spill machinery itself throws: never degrade to the
			// deprecated default compaction — leave the session intact.
			notify(
				`spill failed — cancelling compaction (session left intact; the default compaction is deprecated and was NOT used): ${err instanceof Error ? err.message : String(err)}`,
				"warning",
			);
			return { cancel: true };
		}
	});

	// ---- Post-spill degeneration canary (0.5.0) ----
	//
	// Armed by a successful spill; on every settled run it inspects the
	// post-compaction turns for the degeneration signatures (aborted
	// spirals, stalled loops, mega-thinking) and warns ONCE per spill. The
	// model cannot self-report this — a /qq asked with the full context
	// still answered "No. Functionally I'm fine" — so the check is
	// deterministic. Advisory only: it never blocks or edits anything.
	// (Edge: a /qq side turn with huge thinking could trip a signature —
	// the warning is per-spill and advisory, so that is tolerable.)
	let canaryPending = false;
	let canaryNotified = false;
	pi.on("agent_settled", (_event, ctx) => {
		if (!canaryPending || canaryNotified) return;
		try {
			const branch = entriesAsLike(ctx.sessionManager.getBranch());
			let compIdx = -1;
			for (let i = branch.length - 1; i >= 0; i--) {
				if (branch[i].type === "compaction") {
					compIdx = i;
					break;
				}
			}
			const after = compIdx >= 0 ? branch.slice(compIdx + 1) : branch;
			const sig = detectDegeneration(after);
			if (!sig) return;
			canaryNotified = true;
			ctx.ui.notify(
				`lazy-compact canary: a post-compaction turn shows a degeneration signature (${sig.kind}, ${Math.round(sig.thinkingChars / 1000)}k chars of thinking, stop=${sig.stopReason ?? "?"}) — the model may be looping or unable to act. Consider context_postfix(mode: "omit") on that turn, or seeding a fresh session from the latest dump.`,
				"warning",
			);
		} catch {
			// headless mode / transient: the canary is advisory only
		}
	});

	// ---- Strict-deprecation monitor ----
	//
	// pi emits session_compact after EVERY compaction with fromExtension set.
	// If a legacy (default) compaction ever lands, the inferior path ran
	// (extension not loaded, or hook not registered) — alarm loudly.
	pi.on("session_compact", (event, ctx) => {
		const e = event as { fromExtension?: boolean };
		if (e.fromExtension === false) {
			try {
				ctx.ui.notify(
					"lazy-compact: ⚠️ DEFAULT COMPACTION RAN — the deprecated legacy path (full prefill) produced this compaction; the lazy-compact hook did not produce it. Check that the extension is loaded and /reload.",
					"warning",
				);
			} catch {
				// headless mode: no UI
			}
		}
	});
}
