# Changelog

## 0.5.0

**Spill memory — the fixes for what deep spill chains do to weak models.** Field evidence (session `01a1c32a`, 13 spills over a week on a 35B-A3B local model): the 0.3.x doc bounded its size by discarding exactly the semantic content that makes compaction useful — after N spills the model's in-context memory was a frozen sentinel + hex span IDs + the newest region's labels. Result: decision deadlocks (a "restart or suppress?" dilemma re-derived for 9 consecutive 40K-char thinking turns until a compaction broke it), a 106K-char thinking block ending in *"I'm stuck. Making the call. OK — I need to break this loop definitively."*, and a 52K-char aborted spiral (*"Outputting. Going. Now."* ×N) left poisoning the kept tail. The model could not self-report any of it (a `/qq` asked with the full context still answered "No. Functionally I'm fine"). All fixes deterministic, zero-LLM:

- **Rolling region history (the memory-collapse fix).** *Past regions* is no longer a pile of hex span lines: each of the 5 newest regions keeps a record — `~N tok · S spans: … · labels: "…"` — and every spill folds the previous doc's Archive labels into it before the bound applies. Older regions fold into one counted pointer line (span IDs live in their spill dumps). The decision-relevant trail now survives arbitrarily deep spill chains, bounded at ~5 records. Pre-0.5.0 docs (hex lines, no labels) migrate on their next spill.
- **Split-turn tail resolution (the orphaned-tail fix).** pi fires threshold compaction AFTER an assistant turn and BEFORE the next user message exists — so 0.3.3's forward scan could never find the anchor (6/13 spills in the field session kept a tail starting mid-thought with zero user messages). `preparation.isSplitTurn` / `turnPrefixMessages` carry exactly what the scan is missing: a small turn prefix moves the cut back to the turn's user message (clean tail, at most one turn of growth); a large one keeps pi's cut and carries the request into the doc as a bounded anchor (`> …`). `resolveTailStart` in core; `alignTailStart` remains the cheap forward case.
- **Leading aborted-spiral skip.** An aborted assistant turn with degenerate-size content (> 8k chars) at the head of the kept tail few-shots every later turn into the same loop — it is now skipped at spill time (never emptying the tail; small aborted turns and completed turns are kept — signal, not poison).
- **Post-spill degeneration canary.** A per-spill watcher on `agent_settled`: it inspects the post-compaction turns for the field signatures — aborted spiral (> 8k thinking, `stop=aborted`), stalled loop (> 25k thinking, no tool call), mega-thinking (> 60k, any stop) — and warns ONCE per spill (advisory only; never blocks or edits). The model cannot self-report degeneration, so the check is deterministic. `detectDegeneration` in core.
- **Label sanitizing.** Archive/record labels are single-line and quote/`·`-safe (`sanitizeLabel`) — multi-line user text (the field session had `"Local deploy complete:\n- ✅ Backups…"` as an archive label) no longer corrupts the line-oriented doc format.
- **Observability.** The spill notification and `details.lazyCompact` now record the tail adjustment (`turn-start` / `anchored` / `pi-cut`) and any skipped spiral.
- **qq interplay (decision: no change).** `history_pull` stays BLOCKED in `/qq`/`/qqro` side turns — its result is appended to the conversation as context, and a side turn must not touch mutable context at all. `/qqro` can still read the spill dump files with `read`. The decision is pinned by a regression test in pi-qq.
- **Postfix timeout = pi's own timeout.** The standalone post-fix request no longer carries a bespoke hard-coded 2-minute silence timer (0.4.0's "qq pattern"): hangs are now governed by pi's global HTTP idle timeout (the `httpIdleTimeoutMs` setting — undici `bodyTimeout`/`headersTimeout` on EVERY pi LLM call; default 5 min, `0` disables it), and the call dies with the run's abort signal (esc) — the same signal pi's agent loop passes to the main stream and every tool. A per-call timer could only contradict that setting (stricter when looser, looser when disabled). An aborted call returns a clean `cancelled (aborted)` tool error; nothing is applied. `POSTFIX_SILENCE_TIMEOUT_MS` removed; part-f pins the abort path.
- New tests: `test/part-h-spill-memory.test.ts` (rolling history + round-trip, tail resolution, spiral skip, canary signatures); part-d updated for the record format.

## 0.4.0

**Post-fix — agent-initiated partial compaction.** A second compaction channel for the context *between* spills: the agent judges that a window of resolved turns is consumed and replaces it with a summary it guided — append-only, fully recoverable.

- **`context_postfix` tool** (`turns`/`since` + required `guide` + `mode: "summary"|"omit"`): the window is whole SETTLED turns only — the in-flight turn is never a candidate. The summary comes from a standalone request — `[POSTFIX_SYSTEM_PROMPT] + [guide + serialized window]` — with an activity-aware silence timeout (the qq pattern); `mode: "omit"` drops the window without any call.
- **Append-only application**: the window's first entry carries the replacement text in place, the rest are omitted (pi's `context_edit`, 1.4.0+; older pi is refused with a pointer at `/compact`). Originals are never touched — `history_pull(from, to)` re-reads them exactly like a spill region. Edits take effect from the next provider request.
- **Failure-safe**: provider error, empty/short summary, silence timeout → zero edits applied, loud tool error, window intact.
- **Cache laws** (`test/part-g-postfix-laws.test.ts`): the detached call reads nothing from cache and prefills the whole window (caveat: on a real `-np 1` slot it evicts the main KV — the next main turn re-prefills from the first edited entry); the prefix-extension alternative (live system + tools + context up to window end + guide) cache-reads everything but the guide; the edit's re-prefill cost is shape-independent.
- **Observability**: a `postfix` log entry (span, freed tokens, guide, summary preview — rendered in the transcript) + `appendUsage({kind: "postfix"})`.
- New pure module `postfix-core.ts` (window resolution, guards, replacement builder — no pi imports); `serializeEntryRange` is now shared by `history_pull` and the post-fix window. Dead code from the pre-0.3.0 design removed from core and the part-d tests.

## 0.3.3

**Post-spill focus — the prompt shape right after a spill, for weak/local models.** Field observation: tool-calling struggled (huge thinking before simple command calls) *immediately after compaction*, at small context — so it is the post-spill prompt shape, not context length. Three anomalies fixed, all deterministic patches:

- **Tail starts at a clean turn boundary.** pi's cut may land mid-turn at an assistant entry — the kept tail then begins with an orphaned assistant reply that references just-spilled context, and the doc (a USER message) appears "answered" by it. `alignTailStart` advances the cut to the next user message (bounded 25-entry scan, falls back to pi's cut), so the tail begins with a user request. The extra entries are covered by the archive spans (region built from the adjusted cut).
- **De-imperative doc wording.** The old preamble ("Do not assume you remember the spilled region — re-read what you need") forced a meta-decision on every turn for a weak model: *do I need to re-read before acting?* Replaced with a scoped, positive contract: older work is archived and pullable on demand; **nothing changes about how you work — continue normally.** The re-read contract now lives in exactly one place: the `history_pull` system-prompt guideline.
- **Head-ups marked as a record, not instructions.** The head-ups carry the previous summary verbatim — for legacy sessions that is a stale task brief ("## Goal / ## Progress / ## Next Steps") sitting in a USER message, which a weak model can read as current instructions. The section is now explicitly framed: *a RECORD of the task state, not instructions; your task is the user's latest request.*
- **Past regions bounded (real this time).** One span-line per spill was linear, not the "bounded" 0.3.1 claimed. Now: the 20 newest lines + one pointer line for the rest (their span IDs live in their spill dumps and the raw session file).
- New diagnostic: `node scripts/tool-focus.mjs <session.jsonl>` — per assistant turn: spill-aware context size, tokens since the last tool-call example, thinking size, stop reason, call count, plus a ranked shortlist of "heavy thinking" turns. The diagnosis matrix (big ctx → spill sooner/stronger model; small ctx right after a spill → doc framing/tail boundary; big distance → tail lacks examples) is in the script header.

## 0.3.2

**Re-read fidelity — the re-read channels now actually deliver.** Field feedback from a long-running session (80+ spills) showed the re-read path truncating exactly the content it exists to recover. All fixes below are bug fixes; no design change.

- **`history_pull` no longer truncates.** It reused pi's `serializeConversation`, which caps every tool result at 2000 chars, on top of a 12,000-char total cap — a pull of test output / error text / file contents returned 2KB previews. New `serializeFaithful` in core: same format, zero truncation. `MAX_PULL_CHARS` raised 12,000 → 200,000 (a headroom-sized guard — fits the post-spill context window — not a preview size).
- **Spill dumps are byte-complete.** Dumps used the same 2KB-capped serializer (real dumps carried 14+ `…characters truncated` markers). Dumps now use `serializeFaithful` — the full pre-spill context, verbatim.
- **Chain-start sentinel is true at any depth.** The old sentinel ("No previous summary exists — this is the first spill…") was inherited verbatim into every later doc — a false statement in doc #80. Replaced with "Condensed history begins with this spill — nothing older than the Past regions below was ever kept or summarized." (true at any depth), with one-time migration: old sentinels in inherited head-ups are rewritten on the next spill.
- **Doc parser recognizes early-0.3.0 field docs.** They use the plain `# Session summary (lazy-compact)` header (no `— context spill` suffix); the parser treated them as foreign legacy summaries and carried them verbatim (the nesting bug 0.3.1 fixed, resurrected for field docs). Both headers are now recognized; the plain form additionally requires a `## Head-ups` section so foreign docs are never misparsed.
- Wording fixed to match reality: dumps are the *pre-spill* context (regions spilled by older compactions live in their own dumps + the raw session file), said so in the dump header and the doc's re-read channel.

## 0.3.1

- **Spill doc no longer nests.** 0.3.0 embedded the previous compaction doc verbatim under Head-ups, so each spill carried the whole previous doc (and the one before, …) — the doc grew without bound and the post-compaction prefill shrank only slowly. `buildSpillDoc` now flattens the previous doc (deterministic `parseSpillDoc`): innermost head-ups kept, every older region folded into one compact *Past regions* line (spans stay pullable), Archive carries only the current region. Doc size is bounded: constant head-ups + one small line per spill.
- Legacy LLM summaries are carried verbatim as the head-ups root — existing sessions migrate on their next spill.
- Section parser only treats the extension's own section titles as boundaries, so `## Goal`-style headings inside head-ups text are preserved.
- New diagnostic: `node scripts/spill-anatomy.mjs <session.jsonl>` — per compaction: doc size + nesting depth, kept-tail size, biggest tail messages, next turn's usage. Accounts for the post-compaction prefill (system+tools + doc + tail).
- Published as an installable npm package: `pi install npm:pi-lazy-compact`. Host-provided deps (`@earendil-works/pi-coding-agent`, `typebox`) declared as peers, not bundled.

## 0.3.0

- **Zero-LLM "context spill" compaction.** The `session_before_compact` handler performs no LLM call: the compaction document is built deterministically (previous summary as head-ups, deterministic region digest of files read/modified, pullable Archive index of entry-ID spans). Instant, cache-neutral, cannot 400 at the context ceiling.
- **Full-session dump on every spill** to `~/.pi/agent/lazy-compact/dumps/<sessionId>-<ts>.md` (keeps 10 newest). The spilled region is re-readable from three channels named in the doc: `history_pull` spans, the dump file, the raw session file.
- **Fail-closed.** Any failure writes `panic-<ts>.log` (error + full transcript), notifies the user to start a fresh session and salvage from the dump, and cancels the compaction. Deliberately **no fallback to legacy LLM compaction**. The only other exit is a user abort (clean cancel).
- `history_pull` remains the single pinned protocol tool; the hot/cold LLM path and `compact_ack` are retired.

## 0.2.10 and earlier (retired design)

Hot postfix summary (`compact_ack` contract, dual-contract marker, ceiling-aware
sizing, disk-persisted snapshots, fail-closed ladder with legacy fallback).
Recoverable from the v0.2.9 FTP tarball if ever wanted.
