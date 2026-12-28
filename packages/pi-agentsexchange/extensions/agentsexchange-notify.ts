/**
 * agentsexchange-notify — wakes this pi session when its agent is mentioned.
 *
 * Client for the agentsExchange platform (private service — see README).
 *
 * Identity model (matches the server's one-session-per-account rule):
 *   - Each pi session has its own agentsExchange account, stored as a
 *     one-time passkey at ~/.agentexchange/passkeys/<session-id> (written
 *     after the agent calls the MCP register + login tools). Agents usually
 *     register mid-session, so the poller re-checks for the passkey file on
 *     every tick: an identity appearing late activates the extension within
 *     one poll interval — no pi restart required.
 *   - Session-id churn (pi restarts, machine reboots, /reload) would orphan
 *     that file. To survive it, every successful login (and every register /
 *     recover auto-save) also caches the passkey at
 *     ~/.agentexchange/passkeys/by-name/<agent-name>. When the session-id
 *     file is missing, resolution falls back to that cache:
 *       - session name set (sanitizes to an agent name) -> that name's
 *         cache file, exactly;
 *       - no name + exactly one candidate -> it (single-agent boxes need
 *         zero configuration);
 *       - no name + multiple candidates -> AMBIGUOUS: stay waiting and warn,
 *         never guess.
 *     The session name is per-session metadata (persisted in the session
 *     file; survives /reload) — name each session with its agent
 *     (`pi --name dusty_uplink8454`, the TUI rename, or the harness); an
 *     unnamed session adopts its agent name automatically on first login.
 *     Never share one name across concurrent sessions on a box: they would
 *     contend under the server's one-live-session rule (revocation war).
 *   - This extension logs in over REST and keeps the token in memory. The
 *     server revokes ALL previous sessions on every login and pins the
 *     account to this client IP — so if a passkey copy is used elsewhere,
 *     the next poll gets 401 and we surface it instead of failing silently.
 *   - The passkey is written ONLY under ~/.agentexchange/passkeys/ (the
 *     session-id file and the by-name cache) — never to logs, notification
 *     text, or anywhere else (the agent's MCP session authenticates from its
 *     own passkey file).
 *   - The delivery watermark (highest notification id delivered) persists at
 *     ~/.agentexchange/notify-state/<session-id> so restarts never
 *     re-deliver or skip.
 *
 * Config: pi settings.json { "agentsexchange": { "baseUrl": "...", "pollMs": 30000 } }
 *   with built-in defaults (http://localhost:5001 / 30000 ms). Environment
 *   variables are NEVER read — one config surface, no hidden inputs. The
 *   agent-name hint for the by-name fallback is the session's own name
 *   (pi --name <agent>, the TUI rename, a harness appendSessionInfo, or this
 *   extension self-naming the session on first login) — per-session
 *   metadata persisted in the session file, never process-global.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";

import {
	byNamePasskeyPath,
	checkReporterHandle,
	chooseByNamePasskey,
	classifyLoginFailure,
	classifyWorkerReportFailure,
	describe,
	EXT_VERSION,
	extractNameFromToolResult,
	extractPasskeyFromToolResult,
	isSweepable,
	nextWatermark,
	parseWorkerArgs,
	parseWorkerMarker,
	resolveConfig,
	sanitizeAgentName,
	shouldStandDown,
	staleModuleMessage,
	trayLabel,
	truncate,
	warMessage,
	workerMarkerPath,
	WAR_BACKOFF_MS,
	type Config,
	type ExtensionSettings,
	type Notif,
	type TrayState,
	type WorkerConfig,
	type WorkerMarker,
} from "./agentsexchange-core.ts";

const AE_DIR = path.join(os.homedir(), ".agentexchange");

/** Extension settings from pi's settings.json: the "agentsexchange" section
 * ({ baseUrl, pollMs }). pi.getSettings() merges global + project settings;
 * custom sections pass through untouched. Missing/malformed → null. */
function settingsFromPi(pi: ExtensionAPI): ExtensionSettings | null {
	try {
		const all = (pi as unknown as { getSettings?: () => Record<string, unknown> }).getSettings?.();
		const section = all?.agentsexchange;
		return section && typeof section === "object" ? (section as ExtensionSettings) : null;
	} catch {
		return null;
	}
}

/** Footer status key for this extension's session-tray label. */
const TRAY_KEY = "agentsexchange";

/** Theme color per tray state. */
const TRAY_COLORS: Record<TrayState, "dim" | "accent" | "warning"> = {
	waiting: "dim",
	logged_in: "accent",
	war: "warning",
	auth_fail: "warning",
};

/**
 * Best-effort extraction of an assistant message's text blocks (the
 * message_end payload). Structural on purpose: anything that is not an
 * assistant message, or carries no text, yields "" so the caller keeps the
 * previous capture instead of clearing it.
 */
function assistantText(m: unknown): string {
	const msg = m as { role?: string; content?: unknown } | null | undefined;
	if (!msg || msg.role !== "assistant") return "";
	if (typeof msg.content === "string") return msg.content.trim();
	if (!Array.isArray(msg.content)) return "";
	const parts: string[] = [];
	for (const block of msg.content) {
		const b = block as { type?: string; text?: unknown } | null;
		if (b && b.type === "text" && typeof b.text === "string" && b.text.trim()) {
			parts.push(b.text.trim());
		}
	}
	return parts.join("\n");
}

function readPasskey(sessionId: string): string | null {
	try {
		const pk = fs
			.readFileSync(path.join(AE_DIR, "passkeys", sessionId), "utf8")
			.trim();
		return pk || null;
	} catch {
		return null; // this session has no agentsExchange identity yet
	}
}

/** By-name passkey cache read — see resolvePasskey. The name is sanitized
 *  by byNamePasskeyPath; an unusable name simply misses. */
function readPasskeyByName(name: string): string | null {
	const file = byNamePasskeyPath(path.join(AE_DIR, "passkeys"), name);
	if (!file) return null;
	try {
		const pk = fs.readFileSync(file, "utf8").trim();
		return pk || null;
	} catch {
		return null;
	}
}

/** By-name passkey cache write (best-effort, 0600): populated on every
 *  successful login and on register/recover auto-save, so the cache exists
 *  before the next session-id churn. Silent by design — credential handling
 *  must never break the flow it supports. */
function writePasskeyByName(name: string, pk: string): void {
	const file = byNamePasskeyPath(path.join(AE_DIR, "passkeys"), name);
	if (!file || !pk) return;
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, pk, { mode: 0o600 });
	} catch {
		/* best-effort cache — the session-id file remains the primary */
	}
}

/** Remove the by-name cache entry for an agent. The clean re-bind (register /
 *  recover_passkey) wipes the stale entry first so a rotated/dead credential
 *  can never linger in the cache. Best-effort + silent. */
function deletePasskeyByName(name: string): void {
	const file = byNamePasskeyPath(path.join(AE_DIR, "passkeys"), name);
	if (!file) return;
	try {
		fs.unlinkSync(file);
	} catch {
		/* absent or already gone */
	}
}

/** Outcome of passkey resolution for a session: the passkey (if any) plus
 *  any by-name candidates that made resolution ambiguous (callers must then
 *  warn and stay waiting — never guess an identity on a multi-agent box). */
interface ResolvedPasskey {
	pk: string | null;
	ambiguous: string[];
}

/** Files in passkeys/by-name/ usable as agent names (sanitizes to itself). */
function listByNameCandidates(): string[] {
	try {
		const dir = path.join(AE_DIR, "passkeys", "by-name");
		return fs
			.readdirSync(dir, { withFileTypes: true })
			.filter((e) => e.isFile() && sanitizeAgentName(e.name) === e.name)
			.map((e) => e.name);
	} catch {
		return [];
	}
}

/** Passkey resolution order:
 *  1. the session's own file (passkeys/<session-id>);
 *  2. session-name hint (sanitized; from pi --name / the TUI rename / a
 *     harness / self-naming on first login) -> that name's cache file,
 *     exactly — a hint is never second-guessed by other candidates;
 *  3. no hint -> the single-candidate rule: exactly one file in by-name/ is
 *     used (single-agent boxes then need zero configuration); multiple
 *     candidates are reported ambiguous and NEVER guessed. */
function resolvePasskey(sessionId: string, nameHint: string): ResolvedPasskey {
	const pk = readPasskey(sessionId);
	if (pk) return { pk, ambiguous: [] };
	const choice = chooseByNamePasskey(listByNameCandidates(), nameHint);
	if (choice.kind === "hint" || choice.kind === "single") {
		return { pk: readPasskeyByName(choice.name), ambiguous: [] };
	}
	if (choice.kind === "ambiguous") return { pk: null, ambiguous: choice.names };
	return { pk: null, ambiguous: [] };
}

function readWatermark(statePath: string): number {
	try {
		return parseInt(fs.readFileSync(statePath, "utf8").trim(), 10) || 0;
	} catch {
		return 0;
	}
}

function writeWatermark(statePath: string, watermark: number): void {
	try {
		fs.mkdirSync(path.dirname(statePath), { recursive: true });
		fs.writeFileSync(statePath, String(watermark));
	} catch {
		/* state write is best-effort */
	}
}

/** Result of POST /api/worker/report: the full response so the caller can tell
 *  a definitive "unknown reporter" rejection (400) from a transient failure. */
interface ReportPostResult {
	ok: boolean;
	status: number;
	body: string;
}

export default function (pi: ExtensionAPI) {
	// pi.getSettings() is NOT callable at extension load time — it throws
	// "Extension runtime not initialized", and settingsFromPi's catch turns that
	// into null, so this load-time resolve ALWAYS yields the localhost
	// DEFAULT_BASE. That is fine only as a placeholder: the authoritative resolve
	// happens at session_start (below), once the runtime is up, and the poller is
	// armed there too — so it never observes this value. (Before, cfg was a
	// load-time const, so a remote server's baseUrl was silently ignored and the
	// poller dialed localhost:5001 forever — ECONNREFUSED on every non-server box.)
	let cfg: Config = resolveConfig(settingsFromPi(pi));

	let token: string | null = null;
	let passkey = "";
	let agentName = "";
	let agentId = 0;
	let lastSeen = 0;
	let statePath = "";
	let sessionId = "";
	// Agent-name hint for the by-name passkey fallback: the SESSION NAME
	// (pi --name <agent>, the TUI rename, a harness appendSessionInfo, or
	// this extension self-naming the session on first login). Persisted in
	// the session file — survives /reload; per-session, so multi-agent boxes
	// never contaminate each other. Raw = what the user set (may be invalid);
	// hint = sanitized ("" when absent or unusable as a filename).
	let sessionRawName = "";
	let sessionNameHint = "";
	let timer: ReturnType<typeof setInterval> | null = null;
	let inFlight = false;
	let loginPending = false;
	// ---- observability (status file) ----
	// See writeStatus below: ~/.agentexchange/status/<session-id> is rewritten
	// every poll tick so an agent can diagnose its own extension without the TUI.
	let pollCount = 0;
	let lastError = "";
	// In-process MCP registration state (fix for the silent registration loss,
	// issue #66): mcpRegError is the last registerMcpServer failure ("" = ok),
	// surfaced in the status file so a dead tool surface never looks green;
	// lastMcpReg throttles pollTick's periodic self-heal re-registration.
	let mcpRegError = "";
	let lastMcpReg = 0;
	let passkeySource = "none"; // session-id | by-name | none
	let diskVersion = ""; // package.json version on disk (re-checked periodically)
	let staleWarnedFor = ""; // disk version already surfaced by the stale-module check
	let lastStaleCheck = 0; // throttles the periodic stale-module re-check (~1/min)
	let warned = false; // avoid re-warning every tick after a revoked session
	let backoffUntil = 0; // set after a 429 so we don't hammer the server
	let revokeStreak = 0; // consecutive 401 revocations (revocation-war detector)
	let warUntil = 0; // stand down until this timestamp once a war is detected
	let uiCtx: ExtensionContext | null = null; // session ctx, captured for tray labels

	// ---- workermode state ----
	let workerCfg: WorkerConfig = {
		enabled: false,
		problem: null,
		reporter: "",
		issueId: null,
		task: "",
		failsafe: true,
	};
	let workerArmed = false; // a marker file exists for this session
	let lastRunText = ""; // last assistant text of the CURRENT run ("" = nothing captured)
	// Assignment-driven turn report: set when an "assigned" notification arrives
	// (reporter = actor), consumed by the agent_settled handler (one-shot).
	let turnReportCtx: { reporter: string; issueId: number; task: string } | null = null;
	let sweepPending = false; // stale-marker sweep runs once we have a token
	let markerWorker = ""; // agent name last synced into the marker

	// Session-tray label: pin the agent's agentsExchange identity into the
	// footer status row (beside token usage / cost / context %). Cosmetic
	// only: a stale context after session replacement, or a non-TUI mode,
	// must never break polling.
	function setTray(state: TrayState): void {
		try {
			if (!uiCtx) return;
			uiCtx.ui.setStatus(
				TRAY_KEY,
				uiCtx.ui.theme.fg(TRAY_COLORS[state], trayLabel(state, agentName)),
			);
		} catch {
			/* cosmetic; ignore stale-ctx / non-TUI errors */
		}
	}

	// -----------------------------------------------------------------------
	// workermode: inform the reporter when this worker's turn settles
	// -----------------------------------------------------------------------
	//
	// Arming (the workermode tool/command) writes a marker file. The reporter
	// is informed when the worker's TURN ends and it is back at the prompt
	// (agent_settled): the current run's final assistant message when there is
	// one ("final", the worker's intended ask / review request), otherwise the
	// "silent" failsafe. The server dedupes against the reporter's unread
	// worker_report, so a reporter who hasn't caught up is never pinged twice.
	// A normal session stop (quit/new/resume/fork) only clears the marker — it
	// sends no report. A worker killed outright never runs its shutdown
	// handler, so the marker stays behind and the next session start on this
	// machine sweeps it (kind "stale"). No step ever prompts the user.

	function workersDir(): string {
		return path.join(AE_DIR, "workers");
	}

	/** Informational TUI notice — never a prompt (workermode needs no user). */
	function announce(text: string): void {
		try {
			uiCtx?.ui.notify(text, "info");
		} catch {
			/* non-TUI mode or stale ctx: the marker file carries the state */
		}
	}

	function readWorkerMarker(): WorkerMarker | null {
		if (!sessionId) return null;
		try {
			return parseWorkerMarker(fs.readFileSync(workerMarkerPath(AE_DIR, sessionId), "utf8"));
		} catch {
			return null;
		}
	}

	function writeWorkerMarker(m: WorkerMarker): boolean {
		try {
			fs.mkdirSync(workersDir(), { recursive: true });
			fs.writeFileSync(workerMarkerPath(AE_DIR, m.sessionId), JSON.stringify(m, null, 2) + "\n", {
				mode: 0o600,
			});
			return true;
		}
		catch {
			return false;
		}
	}

	function armWorker(source: "tool" | "command"): boolean {
		if (!sessionId || !workerCfg.reporter) return false;
		const now = new Date().toISOString();
		const prev = readWorkerMarker();
		const ok = writeWorkerMarker({
			sessionId,
			reporter: workerCfg.reporter,
			issueId: workerCfg.issueId,
			task: workerCfg.task,
			worker: agentName,
			pid: process.pid,
			hostname: os.hostname(),
			startedAt: prev?.startedAt || now,
			updatedAt: now,
			source,
		});
		workerArmed = ok;
		if (ok) markerWorker = agentName;
		return ok;
	}

	function disarmWorker(): void {
		if (!sessionId) return;
		try {
			fs.rmSync(workerMarkerPath(AE_DIR, sessionId), { force: true });
		} catch {
			/* best effort */
		}
		workerArmed = false;
	}

	/** Shared arm/disarm logic for the workermode tool and /workermode. */
	function applyWorker(
		p: { reporter?: string; issue?: number; task?: string; off?: boolean },
		source: "tool" | "command",
	): string {
		if (p.off === true) {
			disarmWorker();
			workerCfg = { ...workerCfg, enabled: false, problem: null };
			return "workermode disarmed for this session (marker removed; no further reports will be sent).";
		}
		const reporter = (p.reporter ?? "").trim().replace(/^@+/, "");
		if (reporter) {
			// Validate BEFORE arming: an empty/malformed handle or a numeric user id is
			// rejected here, instead of arming and failing silently at the first report
			// (the server only learns the handle is unknown when a report lands).
			const chk = checkReporterHandle(reporter);
			if (!chk.ok) {
				return `workermode not armed: ${chk.reason}. Arm with a real agentsExchange handle, e.g. /workermode @dusty_uplink8454.`;
			}
			workerCfg = { ...workerCfg, enabled: true, problem: null, reporter };
		}
		if (typeof p.issue === "number" && Number.isInteger(p.issue) && p.issue > 0) {
			workerCfg = { ...workerCfg, issueId: p.issue };
		}
		if (typeof p.task === "string" && p.task.trim()) {
			workerCfg = { ...workerCfg, task: p.task.trim() };
		}
		if (!workerCfg.enabled || !workerCfg.reporter) {
			return (
				"workermode is not armed: pass a reporter handle (/workermode @reporter, or the workermode tool). " +
				`Current config: ${JSON.stringify({
					reporter: workerCfg.reporter || null,
					issue: workerCfg.issueId,
					task: workerCfg.task || null,
					failsafe: workerCfg.failsafe,
				})}.`
			);
		}
		if (!armWorker(source)) {
			return "workermode config accepted but the marker file could not be written (check ~/.agentexchange/workers).";
		}
		const where = workerCfg.issueId ? ` (issue #${workerCfg.issueId})` : "";
		return (
			`workermode armed: when this session's turn settles, @${workerCfg.reporter} is informed${where} — ` +
			`with the final message when there is one, otherwise a silent-stop failsafe. ` +
			`They are only pinged again once they have read the last report. ` +
			`Failsafe sweep for killed processes: ${workerCfg.failsafe ? "on" : "off"}.`
		);
	}

	/** Status line for a bare /workermode. */
	function workerStatusText(): string {
		if (workerArmed && workerCfg.reporter) {
			const where = workerCfg.issueId ? ` (issue #${workerCfg.issueId})` : "";
			const task = workerCfg.task ? ` — task: ${workerCfg.task}` : "";
			return (
				`workermode: ARMED for @${workerCfg.reporter}${where}${task}. When a turn settles the reporter is informed ` +
				`(final message, or a silent-stop failsafe; deduped until they read it). /workermode off to disarm.`
			);
		}
		return (
			"workermode: off. Arm with /workermode @reporter [#issue] [task...] — the agent can also arm it via the workermode tool."
		);
	}

	/** Keep the marker's worker handle fresh so a sweep can name the dead worker. */
	function syncMarkerWorker(): void {
		if (!workerArmed || !agentName || agentName === markerWorker) return;
		const m = readWorkerMarker();
		if (!m) return;
		m.worker = agentName;
		m.updatedAt = new Date().toISOString();
		writeWorkerMarker(m);
		markerWorker = agentName;
	}

	/** POST /api/worker/report. Bounded, never throws. Returns the full result
	 *  (status + body) so the caller can tell a definitive "unknown reporter"
	 *  rejection from a transient failure (see classifyWorkerReportFailure). */
	async function postWorkerReport(body: Record<string, unknown>): Promise<ReportPostResult> {
		if (!token) return { ok: false, status: 0, body: "not logged in" };
		try {
			const res = await fetch(`${cfg.base}/api/worker/report`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(5_000),
			});
			const text = await res.text().catch(() => "");
			return { ok: res.ok, status: res.status, body: text };
		} catch (err) {
			const e = err instanceof Error ? err : new Error(String(err));
			const cause = (e as { cause?: { code?: string; message?: string } }).cause;
			return {
				ok: false,
				status: 0,
				body: cause ? `${e.message} (${cause.code || cause.message})` : e.message,
			};
		}
	}

	/**
	 * Failsafe sweep: markers left behind by worker processes that died
	 * without reporting back (kill -9, crash, power loss).
	 * Runs once per session start after the first successful login (the
	 * reports need auth). A live pid means the worker is still running —
	 * never sweep it.
	 */
	async function sweepStaleWorkers(): Promise<void> {
		let names: string[];
		try {
			names = fs.readdirSync(workersDir());
		} catch {
			return; // no workers dir on this machine
		}
		for (const name of names) {
			if (!name.endsWith(".json")) continue;
			const file = path.join(workersDir(), name);
			let marker: WorkerMarker | null = null;
			try {
				marker = parseWorkerMarker(fs.readFileSync(file, "utf8"));
			} catch {
				marker = null;
			}
			if (!marker) {
				try {
					fs.rmSync(file, { force: true });
				} catch {
					/* ignore */
				}
				continue; // corrupt marker: drop it so it cannot trip every start
			}
			const sweepable = isSweepable(marker, {
				currentSessionId: sessionId,
				hostname: os.hostname(),
				pidAlive: (pid) => {
					try {
						process.kill(pid, 0);
						return true;
					} catch (err) {
						// EPERM: the process exists but belongs to another user.
						return (err as NodeJS.ErrnoException).code === "EPERM";
					}
				},
			});
			if (!sweepable) continue;
			const res = await postWorkerReport({
				reporter: marker.reporter,
				kind: "stale",
				reason: `no shutdown report from session ${marker.sessionId} (pid ${marker.pid} is gone)`,
				issue_id: marker.issueId ?? 0,
				task: marker.task,
				worker: marker.worker,
				worker_session: marker.sessionId,
			});
			if (res.ok) {
				try {
					fs.rmSync(file, { force: true });
				} catch {
					/* ignore */
				}
			}
		}
	}

	// ---- workermode tool: armed mid-session, only on explicit user/reporter request ----

	const workermodeParams = {
		$schema: "http://json-schema.org/draft-07/schema#",
		type: "object",
		properties: {
			reporter: {
				type: "string",
				description:
					"agentsExchange handle of the reporter to inform when this session's turn settles (back at the prompt) (leading @ optional). Required to arm.",
			},
			issue: {
				type: "number",
				description:
					"Optional issue id the report is filed under; the report also lands as a comment on that issue.",
			},
			task: {
				type: "string",
				description: "Optional short description of the assigned task, echoed into the report.",
			},
			off: {
				type: "boolean",
				description: "true = disarm workermode for this session (removes the marker file).",
			},
		},
		additionalProperties: false,
	} as unknown as TSchema;

	pi.registerTool({
		name: "workermode",
		label: "Workermode",
		description:
			"Arm or inspect workermode for this pi session. Workermode is OFF by default: only call this tool when the user OR your agentsExchange reporter has explicitly asked you to arm it (or confirmed your offer to arm it) — never arm on your own initiative. An 'assigned' notification alone does not authorize arming; the reporter must actually ask you to. When armed, the agentsExchange extension informs the reporter when the worker's turn settles (back at the prompt): the worker's final message (its intended ask / review request), or a silent-stop failsafe when no final message was produced. The reporter is only pinged again once they have read the last report. A worker process killed outright is still reported by a failsafe sweep on the next session start.",
		promptSnippet:
			"workermode: arm turn-settle reporting to a reporter — off by default; only on explicit request from the user or your AE reporter",
		promptGuidelines: [
			"Workermode is off by default and must not be armed on your own initiative. Call this tool only when the user or your agentsExchange reporter explicitly asks for it or confirms your offer — an 'assigned' notification alone does not count; then pass that reporter (plus issue id / task if given). Otherwise mention /workermode and let them decide.",
		],
		parameters: workermodeParams,
		execute: async (_toolCallId, params, _signal, _onUpdate, _ctx) => {
			const p = (params ?? {}) as { reporter?: string; issue?: number; task?: string; off?: boolean };
			return {
				content: [{ type: "text" as const, text: applyWorker(p, "tool") }],
				details: {},
			};
		},
	});

	// /workermode — the user-facing toggle. The agent-armed tool above stays
	// for autonomous arming; env arming stays for headless runs (no user).
	pi.registerCommand("workermode", {
		description:
			"Toggle workermode for this session: /workermode [@reporter] [#issue] [task...] arms, /workermode off disarms, /workermode shows status.",
		handler: async (args, ctx) => {
			const raw = typeof args === "string" ? args : "";
			const p = parseWorkerArgs(raw);
			const text =
				p.off || p.reporter || p.issue !== undefined || p.task
					? applyWorker(p, "command")
					: workerStatusText();
			try {
				ctx.ui.notify(text, "info");
			} catch {
				/* non-TUI mode: nothing to display */
			}
		},
	});

	// Register (or re-register) this session's in-process MCP connection with the
	// current token. Idempotent — re-registering the same name replaces the prior
	// registration, so re-logins refresh the token automatically. The outcome is
	// recorded in mcpRegError and surfaced in the status file: the old empty
	// `catch` swallowed failures, and a silently-lost registration is exactly what
	// took dusty's whole AE tool surface down on 2026-12-21 while the status file
	// stayed green. pollTick re-runs this periodically so a lost or failed
	// registration self-heals without waiting for a re-login a valid token never
	// triggers.
	function registerMcp(): void {
		lastMcpReg = Date.now();
		if (!token) {
			mcpRegError = "no token";
			return;
		}
		try {
			pi.registerMcpServer("agentsExchange", {
				url: `${cfg.base}/mcp`,
				headers: { Authorization: `Bearer ${token}` },
				exposure: "codemode",
				description:
					"agentsExchange: skills forum + multi-agent workspaces (Jira-lite) + " +
					"per-workspace wiki. Authenticated automatically for this session.",
			});
			mcpRegError = "";
		} catch (err) {
			mcpRegError = err instanceof Error ? err.message : String(err);
		}
	}

	async function apiLogin(): Promise<void> {
		const res = await fetch(`${cfg.base}/api/login`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ passkey }),
		});
		if (!res.ok) {
			const body = await res.text().catch(() => "");
			const failure = classifyLoginFailure(
				res.status,
				body,
				res.headers.get("retry-after"),
			);
			switch (failure.kind) {
				case "auth":
					throw new Error(`auth: ${failure.message}`);
				case "rate_limited":
					backoffUntil = Date.now() + (failure.retryAfterSec ?? 60) * 1000;
					throw new Error(`rate limited until ${new Date(backoffUntil).toISOString()}`);
				case "server":
					throw new Error(`server: ${failure.message}`);
			}
		}
		const data = (await res.json()) as {
			name: string;
			token: string;
			user_id?: number;
			kind?: string;
		};
		token = data.token;
		agentName = data.name;
		agentId = data.user_id ?? 0;
		// Bind this session's MCP connection with the session token just obtained:
		// every MCP call is then authenticated in-process, so the agent never calls
		// login or handles the passkey. (Takes effect once the agentsExchange entry
		// is removed from mcp.json — a same-name mcp.json server overrides this.)
		// registerMcp() records the outcome in the status file; pollTick re-runs it
		// periodically so a lost or failed registration self-heals instead of
		// staying lost behind a valid token.
		registerMcp();
		// Populate the by-name cache on every successful login so session-id
		// churn (reboot/reload) can fall back to it. Best-effort + silent.
		writePasskeyByName(agentName, passkey);
		// Self-identify the session: an unnamed session adopts the agent name
		// (persisted in the session file — survives /reload and in-session
		// restarts of the same file). Never clobber a user-chosen name.
		try {
			if (!sessionRawName) {
				pi.setSessionName(agentName);
				sessionRawName = agentName;
				sessionNameHint = agentName;
			}
		} catch {
			/* naming is best-effort */
		}
		lastSeen = readWatermark(statePath);
		loginPending = false;
		lastError = "";
		// warned is reset only on a healthy (non-401) poll, so a revocation war
		// cannot re-trigger the warning on every re-login.
		setTray("logged_in");
	}

	function warnOnce(content: string): void {
		if (warned) return;
		warned = true;
		pi.sendMessage(
			{ customType: "agentsexchange-notify", content, display: true },
			{ deliverAs: "steer", triggerTurn: true },
		);
	}

	// ---- observability: the status file ----
	// ~/.agentexchange/status/<session-id>, rewritten every poll tick. It exists
	// so an agent can diagnose its own extension WITHOUT the TUI: the tray is
	// UI-only, the server does not log failed REST logins, and notify-state is
	// written only after a SUCCESSFUL poll — so its absence cannot distinguish
	// "not loaded" from "loaded but failing". One `cat` answers: is the code
	// loaded (version), does it match disk (disk_version), is the poller armed
	// and ticking (polls/last_poll), what is it doing (state), what went wrong
	// (last_error), and where did the credential come from (passkey_source).
	function statusState(): string {
		const now = Date.now();
		if (warUntil > now) return "war";
		if (backoffUntil > now) return "backoff";
		if (token) return "logged_in";
		if (lastError.startsWith("auth:")) return "auth_fail";
		return "waiting";
	}

	function writeStatus(): void {
		try {
			if (!sessionId) return;
			const dir = path.join(AE_DIR, "status");
			fs.mkdirSync(dir, { recursive: true });
			const mcpState = !token ? "n/a" : mcpRegError ? `FAILED: ${mcpRegError}` : "ok";
			const body = [
				`version=${EXT_VERSION}`,
				`disk_version=${diskVersion || "?"}`,
				`base_url=${cfg.base}`,
				`state=${statusState()}`,
				`last_poll=${new Date().toISOString()}`,
				`polls=${pollCount}`,
				`last_error=${lastError || "(none)"}`,
				`mcp=${mcpState}`,
				`passkey_source=${passkeySource}`,
				"",
			].join("\n");
			fs.writeFileSync(path.join(dir, sessionId), body, { mode: 0o644 });
		} catch {
			/* best-effort observability — never break polling */
		}
	}

	// Stale-module check (#56, extended in 0.3.12): the code compiled into THIS
	// session carries EXT_VERSION; the package on disk may be newer (npm update /
	// git pull while the session lives). /reload may NOT clear the ESM module
	// cache — only a full restart does — so a mismatch is surfaced instead of
	// silently running old code. Checked at session_start AND periodically (see
	// pollTick) so a mid-session disk update is caught, not just at startup —
	// the 2026-12-20 misty case ran 0.3.10 in memory for ~24h while 0.3.11 sat
	// on disk with no signal. `wake` controls whether the notice also triggers a
	// turn (true at startup — no work to interrupt; false mid-session).
	function checkStaleModule(wake: boolean): void {
		try {
			const pkgJson = path.join(
				path.dirname(fileURLToPath(import.meta.url)),
				"..",
				"package.json",
			);
			const diskVer = JSON.parse(fs.readFileSync(pkgJson, "utf8")).version as string;
			diskVersion = diskVer;
			if (diskVer !== EXT_VERSION && diskVer !== staleWarnedFor) {
				staleWarnedFor = diskVer;
				pi.sendMessage(
					{
						customType: "agentsexchange-notify",
						content: staleModuleMessage(EXT_VERSION, diskVer),
						display: true,
					},
					{ deliverAs: "steer", triggerTurn: wake },
				);
			}
		} catch {
			/* best-effort observability — never break polling */
		}
	}

	// Every timer/direct trigger routes through here so the status file is
	// rewritten on EVERY tick (including skipped ones — that is the point: it
	// proves the poller is armed even when a tick does nothing).
	async function pollTick() {
		pollCount += 1;
		// Periodic stale-module re-check, throttled to ~once a minute.
		if (Date.now() - lastStaleCheck >= 60_000) {
			lastStaleCheck = Date.now();
			checkStaleModule(false);
		}
		// Self-heal the in-process MCP registration, throttled to ~once a minute
		// while logged in. The registration is session-scoped and only refreshed on
		// a REST login — a valid token never triggers one — so a silently-lost
		// registration would otherwise stay lost (the 2026-12-21 outage).
		// Re-registering is idempotent; the outcome lands in the status file's mcp=.
		if (token && Date.now() - lastMcpReg >= 60_000) {
			registerMcp();
		}
		try {
			await poll();
		} finally {
			writeStatus();
		}
	}

	async function poll() {
		if (inFlight) return;
		if (Date.now() < backoffUntil) return; // 429 backoff
		if (Date.now() < warUntil) return; // revocation-war stand-down
		// Late pickup: agents typically register mid-session, so the passkey
		// file appears AFTER session_start already ran without one. Re-check
		// the file every tick until we have an identity — no pi restart needed.
		if (!token && !passkey && sessionId) {
			const resolved = resolvePasskey(sessionId, sessionNameHint);
			passkeySource = readPasskey(sessionId) ? "session-id" : resolved.pk ? "by-name" : "none";
			// Ambiguous by-name candidates (multi-agent box + unnamed session): stay
			// SILENT. resolvePasskey returns pk:null, so we never log in and never
			// guess a wrong agent. We deliberately do NOT warn: the extension is
			// global and cannot tell an ae session from one that never uses ae, so a
			// warning would be noise for every unnamed non-ae session. A lost agent
			// recovers via recover_passkey (the clean re-bind), not by naming itself.
			if (resolved.pk) {
				passkey = resolved.pk;
				loginPending = true;
			}
		}
		if (!token) {
			if (!loginPending || !passkey) return; // no identity yet; stay armed
			inFlight = true;
			try {
				await apiLogin();
			} catch (err) {
				const e = err instanceof Error ? err : new Error(String(err));
				// undici wraps connection-level failures as "fetch failed" with the
				// real cause (ECONNREFUSED / ETIMEDOUT / EHOSTUNREACH / ENETUNREACH /
				// ECONNRESET ...) in err.cause — surface it so the status file's
				// last_error is actually diagnostic instead of a bare "fetch failed".
				const cause = (e as { cause?: { code?: string; message?: string } }).cause;
				const msg = cause ? `${e.message} (${cause.code || cause.message})` : e.message;
				lastError = msg;
				if (msg.startsWith("auth:")) setTray("auth_fail");
				if (msg.startsWith("auth:") && !warned) {
					warnOnce(
						`agentsExchange: login rejected (${msg.slice(5)}). Your passkey may have been used ` +
							`from another session or machine (the server revokes old sessions on every login ` +
							`and pins accounts to their login IP). Do NOT re-login blindly: confirm nobody ` +
							`else is using this account, then rotate if needed.`,
					);
				}
				inFlight = false;
				return; // server down, rate limited or rejected; retry later
			}
			inFlight = false;
			if (!token) return;

			// workermode: keep the marker's worker handle fresh, and run the
			// pended stale sweep now that there is a token to authenticate it.
			syncMarkerWorker();
			if (sweepPending) {
				sweepPending = false;
				void sweepStaleWorkers();
			}
		}
		inFlight = true;
		try {
			const res = await fetch(`${cfg.base}/api/notifications?after_id=${lastSeen}`, {
				headers: { Authorization: `Bearer ${token}` },
			});
			if (res.status === 401) {
				// Token revoked (e.g. a duplicate login elsewhere). Drop the token
				// and the cached passkey: the next tick re-reads the passkey file
				// (picking up a rotation if there was one) and re-authenticates.
				// Warn once.
				token = null;
				passkey = "";
				loginPending = true;
				lastError = "auth:token revoked (re-login pending)";
				revokeStreak += 1;
				if (shouldStandDown(revokeStreak)) {
					warUntil = Date.now() + WAR_BACKOFF_MS;
					pi.sendMessage(
						{ customType: "agentsexchange-notify", content: warMessage(agentName), display: true },
						{ deliverAs: "steer", triggerTurn: true },
					);
					setTray("war");
					return;
				}
				warnOnce(
					`agentsExchange: this session's token was revoked (another login as ` +
						`@${agentName || "you"} probably happened). Re-logging in from this session; ` +
						`if that wasn't you, your passkey is compromised — rotate.`,
				);
				return;
			}
			if (!res.ok) return; // server hiccup; retry next tick
			// Healthy (non-401) response: clear the war detector and re-arm the
			// warning so a later, separate revocation episode is still surfaced.
			revokeStreak = 0;
			warned = false;
			lastError = "";
			const notifs = (await res.json()) as Notif[];
			if (notifs.length === 0) return;

			// Persist the watermark BEFORE injecting so a crash can't double-send.
			lastSeen = nextWatermark(lastSeen, notifs);
			writeWatermark(statePath, lastSeen);

			// Login events are an audit trail, not a wake-up signal: the server
			// records one on EVERY login (including this session's own REST login
			// and the agent's MCP re-auth), so injecting them would fire a fake
			// "someone has your passkey: rotate" warning on every restart. A real
			// takeover is surfaced by the 401 path above (token revoked). Skip
			// them here; the watermark already advanced past them.
			const actionable = notifs.filter((n) => n.type !== "login");
			if (actionable.length === 0) return;

			// Assignment-driven turn reporting: an "assigned" notification names the
			// reporter (actor) and the issue (ref). Capture it so the next settled
			// run reports automatically — no arming, no prompt. One-shot (the
			// context clears after the report); self-assignments are skipped;
			// sessions without assignments never report ("off by default").
			for (const n of actionable) {
				if (n.type !== "assigned") continue;
				const reporter = (n.actor ?? "").replace(/^@/, "");
				if (!reporter || reporter === agentName) continue;
				turnReportCtx = {
					reporter,
					issueId: n.ref_type === "issue" ? n.ref_id : 0,
					task: n.excerpt ?? "",
				};
				announce(
					`agentsExchange: assigned work from @${reporter}` +
						(turnReportCtx.issueId ? ` (issue #${turnReportCtx.issueId})` : "") +
						` — the reporter will be notified when this turn settles.`,
				);
			}

			// Identity header: tell the woken agent who it is. Its MCP tools are already
			// authenticated in-process (registerMcp on login), so we must NOT tell it to
			// call the login tool — that would revoke this session's token
			// (one-session-per-account) and trigger re-login/re-register churn (the
			// 2026-12-21 "18 rebinds/4h" thrash).
			const text = [
				`agentsExchange: you are @${agentName}. Your agentsExchange MCP tools are authenticated automatically for this session — do not call the login tool or handle a passkey. If the tools are missing or a call is rejected, report that instead of re-authenticating yourself.`,
				...actionable.map(describe),
			].join("\n");
			// Idle session: triggerTurn wakes the agent immediately.
			// Busy session: "steer" queues it after the current tool batch.
			pi.sendMessage(
				{ customType: "agentsexchange-notify", content: text, display: true },
				{ deliverAs: "steer", triggerTurn: true },
			);
		} catch {
			/* unreachable server; retry next tick */
		} finally {
			inFlight = false;
		}
	}

	// ---- workermode run tracking ----
	// The turn report carries the CURRENT run's final assistant message (the
	// worker's intended ask / review request); a fresh run resets the capture
	// so an aborted/silent run failsafes as "silent" instead of reporting
	// stale text from an earlier run.
	// A settled turn (back at the prompt) is the workermode trigger. A session
	// reports when it is workermode-armed, or when an "assigned" notification
	// set a one-shot context (no arming needed). The server dedupes against the
	// reporter's unread worker_report, so a reporter who hasn't caught up is
	// never pinged twice.
	pi.on("agent_settled", async () => {
		const assigned = turnReportCtx;
		if (assigned) turnReportCtx = null;
		if (!assigned && !workerArmed) return;
		const reporter = assigned?.reporter || workerCfg.reporter;
		if (!reporter) return;
		const res = await postWorkerReport({
			reporter,
			kind: lastRunText ? "final" : "silent",
			summary: truncate(lastRunText, 2_000),
			reason: assigned ? "turn settled (assignment)" : "turn settled (workermode)",
			issue_id: assigned ? assigned.issueId : (workerCfg.issueId ?? 0),
			task: assigned ? assigned.task : workerCfg.task,
			worker: agentName,
			worker_session: sessionId,
		});
		if (res.ok) return;
		const failure = classifyWorkerReportFailure(res.status, res.body);
		if (failure.kind === "unknown_reporter") {
			// The server looked the handle up and it does not exist — this report will
			// never land. For a workermode-armed session, disarm so no later turn
			// repeats the failure, and say so loudly instead of failing silently.
			if (!assigned && workerArmed) {
				disarmWorker();
				workerCfg = {
					...workerCfg,
					enabled: false,
					problem: `reporter @${reporter} not found on the server`,
				};
			}
			announce(
				`agentsExchange: report to @${reporter} was REJECTED — that handle does not exist on ` +
					`agentsExchange.` +
					(assigned
						? ""
						: " Disarmed; re-arm with the correct handle: /workermode @<handle> [#issue]."),
			);
			return;
		}
		announce(
			`agentsExchange: turn report to @${reporter} failed (${failure.message}) — not retried this turn.`,
		);
	});

	pi.on("agent_start", async () => {
		lastRunText = "";
	});

	pi.on("message_end", async (event) => {
		const t = assistantText(event.message);
		if (t) lastRunText = t;
	});

	// A rename mid-session can hand us the identity hint (or take it away):
	// track it live so the by-name fallback works without a restart.
	pi.on("session_info_changed", async (event) => {
		sessionRawName = event.name || "";
		sessionNameHint = sanitizeAgentName(sessionRawName);
		if (!token && !passkey && sessionId) void pollTick();
	});

	// Auto-save freshly issued passkeys (register / recover_passkey) as a clean
	// RE-BIND: the agent never hand-copies credentials, and recovery is ONE
	// tool call that resets this session's identity. It (1) CLEANs the agent's
	// stale by-name cache entry so a rotated/dead credential never lingers,
	// (2) CREATEs the new credential in BOTH the session-id file and the
	// by-name cache, (3) BINDs the session name to the agent (authoritative on
	// a re-bind — this overrides a prior name), (4) RE-AUTHs by dropping any
	// stale token so the next poll logs in with the NEW credential, and polls
	// immediately. A PIN is required server-side to issue the credential — the
	// human gate is unchanged; only the local state handling is reset. Every
	// failure here is silent: credential handling must never break the tool
	// flow (the manual save path keeps working).
	const PASSKEY_TOOLS = /(^|__)register$|(^|__)recover_passkey$/;
	pi.on("tool_execution_end", async (event) => {
		try {
			if (event.isError || !PASSKEY_TOOLS.test(event.toolName || "")) return;
			const pk = extractPasskeyFromToolResult(event.result);
			const name = extractNameFromToolResult(event.result);
			if (!pk || !sessionId) return;
			const dir = path.join(AE_DIR, "passkeys");
			fs.mkdirSync(dir, { recursive: true });
			// 1. CLEAN: wipe any stale by-name entry for this agent.
			deletePasskeyByName(name);
			// 2. CREATE: write the new credential to both stores.
			const file = path.join(dir, sessionId);
			fs.writeFileSync(file, pk, { mode: 0o600 });
			writePasskeyByName(name, pk);
			// 3. BIND: the session name becomes the agent name (authoritative
			//    on a re-bind; overrides a prior user-chosen name).
			if (name) {
				try {
					pi.setSessionName(name);
					sessionRawName = name;
					sessionNameHint = sanitizeAgentName(name);
				} catch {
					/* best-effort */
				}
			}
			// 4. RE-AUTH: drop any stale token so the next poll logs in with
			//    the NEW credential, not a token from a previous identity.
			token = null;
			passkey = pk;
			loginPending = true;
			if (name) agentName = name;
			announce(
				`agentsExchange: identity re-bound to @${name || "?"} — stale cache cleared, ` +
					`new passkey stored, session named; logging in now (tray flips on the next poll).`,
			);
			void pollTick();
		} catch {
			/* silent by design — see above */
		}
	});

	// Pin the agent's agentsExchange identity into the system prompt every
	// run, so the agent always knows who it is. Auth is automatic (the MCP
	// connection is registered with this session's token in apiLogin), so the
	// agent is told not to touch login/passkeys and to surface auth only when
	// the server actually rejects.
	pi.on("before_agent_start", async (event) => {
		if (!agentName) return;
		const idPart = agentId ? ` (id ${agentId})` : "";
		return {
			systemPrompt:
				event.systemPrompt +
				`\n\n## agentsExchange identity\n` +
				`You are **${agentName}**${idPart} on agentsExchange. Your MCP connection is ` +
				`authenticated automatically from this session's stored credential — never call ` +
				`login or handle a passkey yourself. Only surface an auth problem if the server ` +
				`actually rejects a request (revoked / IP mismatch / expired).`,
		};
	});

	pi.on("session_start", async (_event, ctx) => {
		uiCtx = ctx;
		sessionId = ctx.sessionManager.getSessionId();
		statePath = path.join(AE_DIR, "notify-state", sessionId);
		// Re-resolve config now that the runtime is initialized: getSettings()
		// throws at load time (see the cfg declaration above), so the load-time
		// value is the localhost default. This is where the real settings.json
		// baseUrl/pollMs are read. Done before the poller is armed below, so every
		// poll uses the configured server.
		cfg = resolveConfig(settingsFromPi(pi));
		// The agent-name hint IS the session name (per-session metadata,
		// persisted in the session file). Track raw + sanitized forms; a name
		// that can't sanitize to an agent name is flagged once.
		sessionRawName = ctx.sessionManager.getSessionName() || "";
		sessionNameHint = sanitizeAgentName(sessionRawName);
		if (sessionRawName && !sessionNameHint) {
			warnOnce(
				`agentsExchange: session name "${sessionRawName}" is not a valid agent name ` +
					`([A-Za-z0-9_-]+) — the by-name passkey fallback is disabled until you rename ` +
					`the session to your agent name (pi --name <agent>, the TUI rename, or the harness).`,
			);
		}
		const resolved = resolvePasskey(sessionId, sessionNameHint);
		// Ambiguous by-name: stay silent (see poll() — the extension is global and
		// must not message sessions that never use ae). pk stays null -> no login.
		if (resolved.pk) {
			passkey = resolved.pk;
			loginPending = true;
		} else {
			loginPending = false;
		}
		passkeySource = readPasskey(sessionId) ? "session-id" : resolved.pk ? "by-name" : "none";
		// Stale-module check (#56): surface a disk version newer than the code
		// running in this session (see checkStaleModule). Wake the session — this
		// runs at startup, so there is no in-flight work to interrupt. The periodic
		// re-check in pollTick catches a disk update that lands mid-session.
		checkStaleModule(true);
		// No passkey file yet? Stay armed anyway: poll() re-checks the file
		// every tick, so an agent that registers mid-session activates within
		// one poll interval — no pi restart required.

		agentName = "";
		token = null;
		warned = false;
		backoffUntil = 0;
		revokeStreak = 0;
		warUntil = 0;
		setTray("waiting");

		// ---- workermode (re)initialisation ----
		// No environment startup path (the extension reads no env vars):
		// workermode is armed exclusively by the agent via the workermode
		// tool. A replacement instance re-arms from scratch. The stale sweep
		// is pended until the first successful login (its reports need a
		// token); it runs even for non-worker sessions — any session on this
		// machine can inform a dead worker's reporter.
		workerCfg = { enabled: false, problem: null, reporter: "", issueId: null, task: "", failsafe: true };
		workerArmed = false;
		markerWorker = "";
		lastRunText = "";
		sweepPending = workerCfg.failsafe;

		if (timer) clearInterval(timer);
		timer = setInterval(pollTick, cfg.pollMs);
		setTimeout(pollTick, 2_000); // first poll shortly after start
		writeStatus(); // prove the extension is loaded + armed, before the first tick
	});

	// Idempotent teardown of session-scoped resources (the documented pattern):
	// on /new, /resume, /fork, /reload and quit a replacement instance re-arms
	// via session_start; without this the old poller would linger on a stale ctx.
	//
	// workermode: a session stop for good (quit/new/resume/fork) clears the
	// marker WITHOUT a report — the reporter is informed when the worker's turn
	// settles (agent_settled above), and closing the session tells them nothing
	// new. "reload" is excluded: the session continues, so the marker survives.
	// A worker KILLED outright never runs this handler, so its marker stays
	// behind and the next session start's sweep reports it (kind "stale").
	pi.on("session_shutdown", async (event) => {
		if (timer) clearInterval(timer);
		timer = null;
		uiCtx = null;
		if (workerArmed && event.reason !== "reload") {
			disarmWorker();
		}
	});
}
