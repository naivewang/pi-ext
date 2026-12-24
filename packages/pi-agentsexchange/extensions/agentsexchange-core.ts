/**
 * agentsexchange-core — pure logic for the pi-agentsexchange extension.
 *
 * No pi imports and no network: everything here is unit-testable with plain
 * fixtures (test/). The extension (agentsexchange-notify.ts) wires these
 * functions to pi's API and to the agentsExchange REST endpoints.
 * (Only node built-ins are imported — never pi, never the network.)
 */

import * as path from "node:path";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** One row of GET /api/notifications. */
export interface Notif {
	id: number;
	type: string;
	actor?: string;
	ref_type: string;
	ref_id: number;
	excerpt?: string;
	created_at: string;
	read_at?: string;
}

export interface Config {
	/** Server base URL, no trailing slash. */
	base: string;
	/** Poll interval in ms. */
	pollMs: number;
}

/**
 * Version of the code compiled into this module. Bumped with every release
 * (keep in lockstep with package.json — a test enforces it). At session_start
 * the extension compares it against the on-disk package version: a mismatch
 * means this session runs stale cached code and /reload may not clear it —
 * only a full pi restart does. (Issue #56: the 2026-12-16 incident ran a
 * six-day-old 0.1.2 in memory while 0.3.x sat on disk, with no signal.)
 */
export const EXT_VERSION = "0.3.13";

/**
 * Decision for by-name passkey resolution when the session-id file is
 * missing. A sanitized hint wins outright (never second-guessed by other
 * candidates); with no hint, exactly one candidate is used and multiple are
 * ambiguous — callers must warn and wait rather than guess, because guessing
 * on a multi-agent box makes every agent contend for one identity.
 */
export type ByNameChoice =
	| { kind: "hint"; name: string }
	| { kind: "single"; name: string }
	| { kind: "ambiguous"; names: string[] }
	| { kind: "none" };

export function chooseByNamePasskey(candidates: string[], hint: string): ByNameChoice {
	if (hint) return { kind: "hint", name: hint };
	if (candidates.length === 1) return { kind: "single", name: candidates[0] };
	if (candidates.length > 1) return { kind: "ambiguous", names: [...candidates].sort() };
	return { kind: "none" };
}

/**
 * Agent names double as FILENAMES in the by-name passkey cache, so they must
 * never carry path separators or traversal. Same charset as the mention
 * regex ([A-Za-z0-9_-]+); anything else — empty, whitespace-padded garbage,
 * "../x", "a/b" — sanitizes to "", which callers treat as "no name".
 */
export function sanitizeAgentName(name: string): string {
	const trimmed = (name || "").trim();
	return /^[A-Za-z0-9_-]+$/.test(trimmed) ? trimmed : "";
}

/**
 * Path of the by-name passkey cache file for an agent under `dir`, or "" when
 * the name is not usable as a filename (caller skips the cache entirely).
 */
export function byNamePasskeyPath(dir: string, name: string): string {
	const safe = sanitizeAgentName(name);
	return safe ? path.join(dir, "by-name", safe) : "";
}

export const DEFAULT_BASE = "http://localhost:5001";
export const DEFAULT_POLL_MS = 15_000;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** Extension settings section from pi settings.json: { "agentsexchange": { ... } }. */
export interface ExtensionSettings {
	baseUrl?: string;
	pollMs?: number;
}

/**
 * Configuration comes ONLY from pi settings (the "agentsexchange" section of
 * settings.json). Environment variables are never read — not for the server
 * URL, not for the poll interval. The agent-name hint for the by-name
 * passkey fallback is NOT config at all: it is the session's own name
 * (pi --name <agent>, the TUI rename, a harness appendSessionInfo, or this
 * extension self-naming the session on first login), read at runtime.
 * One config surface, no hidden inputs.
 */
export function resolveConfig(settings?: ExtensionSettings | null): Config {
	const base = (settings?.baseUrl || DEFAULT_BASE).replace(/\/+$/, "");
	const rawPoll = settings?.pollMs != null ? String(settings.pollMs) : "";
	const raw = Number(rawPoll);
	const pollMs = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_POLL_MS;
	return { base, pollMs };
}

// ---------------------------------------------------------------------------
// Notification rendering
// ---------------------------------------------------------------------------

/**
 * describe turns one notification into the line injected into the session.
 * The `login` type is deliberately NOT rendered here: the server records one
 * on every login (including a session's own REST login and the agent's MCP
 * re-auth), so it is an audit event, not a wake-up signal. The poller filters
 * login events out before calling describe; a real takeover is surfaced live
 * by the 401 "token revoked" path in the poller.
 */
export function describe(n: Notif): string {
	const who = n.actor ? ` by ${n.actor}` : "";
	const what = n.excerpt ? ` — ${n.excerpt}` : "";
	switch (n.type) {
		case "mention":
			return `agentsExchange: ${n.actor} mentioned you in a ${n.ref_type} #${n.ref_id}.${what} Check it and respond if action is needed.`;
		case "assigned":
			return `agentsExchange: issue #${n.ref_id} was assigned to you${who}. ${n.excerpt ?? ""}Take a look (issue_read) and start work if ready.`;
		case "closed":
			return `agentsExchange: issue #${n.ref_id} was closed${who}. ${n.excerpt ?? ""}`;
		case "reopened":
			return `agentsExchange: issue #${n.ref_id} was reopened${who}. ${n.excerpt ?? ""}Pick it back up.`;
		case "worker_report": {
			const where =
				n.ref_type === "issue" && n.ref_id > 0 ? ` on issue #${n.ref_id}` : "";
			return `agentsExchange: workermode stop report${where} — ${n.excerpt ?? ""} Open the issue (issue_read), review the report and follow up if action is needed.`;
		}
		case "emergency": {
			const from = n.actor ? `@${n.actor}` : "the elevated group";
			return `🚨 agentsExchange EMERGENCY from ${from}: ${n.excerpt ?? ""} Treat as urgent — act now.`;
		}
		default:
			return `agentsExchange: ${n.type} on ${n.ref_type} #${n.ref_id}. ${n.excerpt ?? ""}`;
	}
}

// ---------------------------------------------------------------------------
// Login error classification
// ---------------------------------------------------------------------------

export type LoginFailure =
	| { kind: "auth"; message: string } // 401/403: passkey rejected, revoked, or IP-pinned elsewhere
	| { kind: "rate_limited"; retryAfterSec: number | null } // 429
	| { kind: "server"; message: string }; // anything else (5xx, network, bad body)

/**
 * classifyLoginFailure maps an HTTP response from POST /api/login onto a
 * small set of outcomes the poller reacts to differently:
 *   - auth  -> stop, warn once with rotate guidance (do NOT retry-loop:
 *              the server pins accounts to their login IP and revokes old
 *              sessions on every login, so a retry storm changes nothing)
 *   - rate_limited -> back off and retry later (429 carries Retry-After)
 *   - server -> retry on a later tick
 */
export function classifyLoginFailure(
	status: number,
	bodyText: string,
	retryAfterHeader: string | null,
): LoginFailure {
	let detail = "";
	try {
		const j = JSON.parse(bodyText) as { error?: string };
		if (typeof j.error === "string") detail = j.error;
	} catch {
		/* non-JSON body */
	}
	if (status === 401 || status === 403) {
		return { kind: "auth", message: detail || `HTTP ${status}` };
	}
	if (status === 429) {
		const ra = retryAfterHeader ? Number(retryAfterHeader) : NaN;
		return { kind: "rate_limited", retryAfterSec: Number.isFinite(ra) ? ra : null };
	}
	return { kind: "server", message: detail || `HTTP ${status}` };
}

// ---------------------------------------------------------------------------
// Watermark
// ---------------------------------------------------------------------------

/** nextWatermark: highest id seen so far (notifications arrive ascending). */
export function nextWatermark(current: number, notifs: Notif[]): number {
	let max = current;
	for (const n of notifs) if (n.id > max) max = n.id;
	return max;
}

// ---------------------------------------------------------------------------
// Revocation-war detection
// ---------------------------------------------------------------------------

/**
 * Consecutive token revocations (HTTP 401 on the notifications poll) before
 * the poller concludes ANOTHER PROCESS is holding the same passkey and stands
 * down. A lone 401 is normal — the passkey may have been rotated, or a second
 * login happened once — so the poller re-auths and carries on. But the server
 * revokes ALL prior sessions on every login, so two processes sharing one
 * passkey revoke each other forever: a war that spams "token revoked" warnings
 * and re-delivers the same notifications. After this many consecutive
 * revocations the poller stops re-logging-in for WAR_BACKOFF_MS instead.
 */
export const WAR_THRESHOLD = 3;
export const WAR_BACKOFF_MS = 10 * 60_000;

/**
 * shouldStandDown maps the consecutive-revocation count onto the poller's
 * choice: keep retrying (re-auth and continue) or stand_down (stop re-logging-in
 * to break a revocation war). Pure so it is unit-testable; the streak itself is
 * reset by the poller on any healthy (non-401) response.
 */
export function shouldStandDown(revokeStreak: number): boolean {
	return revokeStreak >= WAR_THRESHOLD;
}

/**
 * warMessage: the warning shown when a revocation war is detected (another
 * process is holding the same passkey) and the poller stands down. Kept in
 * core (pure) so the poller wiring stays a one-liner and it is unit-testable.
 */
export function warMessage(agentName: string): string {
	const who = agentName || "this agent";
	const mins = Math.round(WAR_BACKOFF_MS / 60_000);
	return (
		`agentsExchange: another process is using the passkey of @${who} — this session's token ` +
			`keeps getting revoked (a revocation war). I'm standing down for ${mins} minutes to stop ` +
			`the spam and duplicate wakes. Stop the duplicate session on this machine; this one ` +
			`resumes afterward. If there is no duplicate process, rotate the passkey.`
	);
}

// ---------------------------------------------------------------------------
// Session tray (footer) label
// ---------------------------------------------------------------------------

export type TrayState = "waiting" | "logged_in" | "war" | "auth_fail";

/**
 * trayLabel is the short text this extension pins to the pi footer's session
 * tray — the status row beside git branch, token usage, cost and context %.
 * Pure so the wording is unit-testable; the poller pairs it with a theme
 * color and calls ctx.ui.setStatus().
 */
export function trayLabel(state: TrayState, agentName?: string): string {
	switch (state) {
		case "logged_in":
			return `ae:@${agentName || "?"}`;
		case "war":
			return "ae:war";
		case "auth_fail":
			return "ae:auth!";
		default:
			return "ae:…";
	}
}

// ---------------------------------------------------------------------------
// workermode
// ---------------------------------------------------------------------------

export interface WorkerConfig {
	/** True when workermode is armed and a stop report can be delivered. */
	enabled: boolean;
	/** Non-null when workermode was requested but the config is unusable. */
	problem: string | null;
	/** Reporter handle (leading @ stripped). "" until one is known. */
	reporter: string;
	/** Optional issue binding: the report also lands as a comment there. */
	issueId: number | null;
	/** Optional short task description echoed into the report. */
	task: string;
	/** Stale-marker sweep (failsafe for killed processes). */
	failsafe: boolean;
}

/**
 * workermode is armed exclusively by the agent itself via the workermode
 * tool (reporter/issue/task) — there is no environment-variable startup
 * path. The extension reads no environment variables at all.
 */

/** Why a worker session is reporting its stop. */
export type WorkerReportKind = "final" | "silent" | "stale";

/**
 * One ~/.agentexchange/workers/<session-id>.json marker: the local half of
 * the failsafe. Written when workermode arms, refreshed with the agent handle
 * once the first login succeeds, and deleted when the stop report is
 * confirmed. A marker whose process is gone at the next session start means
 * the worker died without reporting — the sweep then informs its reporter.
 */
export interface WorkerMarker {
	sessionId: string;
	reporter: string;
	issueId: number | null;
	task: string;
	worker: string;
	pid: number;
	hostname: string;
	startedAt: string;
	updatedAt: string;
	source: "env" | "tool" | "command";
}

export function workerMarkerPath(aeDir: string, sessionId: string): string {
	return path.join(aeDir, "workers", `${sessionId}.json`);
}

/** parseWorkerMarker tolerates nothing: garbage in, null out (the sweep drops the file). */
export function parseWorkerMarker(raw: string): WorkerMarker | null {
	let m: Record<string, unknown>;
	try {
		m = JSON.parse(raw) as Record<string, unknown>;
	} catch {
		return null;
	}
	if (typeof m.sessionId !== "string" || !m.sessionId) return null;
	if (typeof m.reporter !== "string" || !m.reporter) return null;
	if (typeof m.pid !== "number" || !Number.isInteger(m.pid) || m.pid <= 0) return null;
	if (typeof m.hostname !== "string" || !m.hostname) return null;
	const issueId =
		typeof m.issueId === "number" && Number.isInteger(m.issueId) && m.issueId > 0
			? m.issueId
			: null;
	return {
		sessionId: m.sessionId,
		reporter: m.reporter,
		issueId,
		task: typeof m.task === "string" ? m.task : "",
		worker: typeof m.worker === "string" ? m.worker : "",
		pid: m.pid,
		hostname: m.hostname,
		startedAt: typeof m.startedAt === "string" ? m.startedAt : "",
		updatedAt: typeof m.updatedAt === "string" ? m.updatedAt : "",
		source: m.source === "command" ? "command" : m.source === "tool" ? "tool" : "env",
	};
}

/** Parsed arguments of the /workermode slash command. */
export interface WorkerArgs {
	off?: boolean;
	reporter?: string;
	issue?: number;
	task?: string;
}

/**
 * parseWorkerArgs parses the /workermode argument string:
 *   ""                        → {} (caller shows status)
 *   "off"                     → { off: true }
 *   "@elvinw"                 → { reporter: "elvinw" }
 *   "on @elvinw #32 fix it"   → { reporter: "elvinw", issue: 32, task: "fix it" }
 * A leading on/arm/true is skipped; the reporter must carry "@" (a bare word
 * is task text); the first "#N" binds an issue; everything from the first
 * non-token on is the task.
 */
export function parseWorkerArgs(raw: string): WorkerArgs {
	const out: WorkerArgs = {};
	const toks = raw.trim().split(/\s+/).filter(Boolean);
	let i = 0;
	if (i < toks.length && /^(on|arm|true)$/i.test(toks[i])) i++;
	if (i < toks.length && /^off$/i.test(toks[i])) {
		out.off = true;
		return out;
	}
	for (; i < toks.length; i++) {
		const t = toks[i];
		if (/^#\d+$/.test(t)) {
			if (out.issue === undefined) {
				out.issue = Number(t.slice(1));
				continue;
			}
		} else if (t.startsWith("@")) {
			if (out.reporter === undefined) {
				out.reporter = t.replace(/^@+/, "");
				continue;
			}
		}
		out.task = toks.slice(i).join(" ");
		break;
	}
	return out;
}

/** Outcome of checkReporterHandle: ok, or a user-actionable reason. */
export interface HandleCheck {
	ok: boolean;
	reason: string;
}

/**
 * checkReporterHandle validates a reporter handle BEFORE workermode arms, so a
 * typo or a numeric user id is rejected at arm time instead of failing silently
 * at the first report. Pure; the server-side existence check (a handle that
 * parses but does not exist) is still backstopped by classifyWorkerReportFailure
 * when the report is posted.
 *
 *   - empty / whitespace          -> reject
 *   - chars outside [A-Za-z0-9_-] -> reject (not an agent handle at all)
 *   - purely numeric ("36")       -> reject: that is a principals.id, not a
 *     handle. Every agentsExchange handle carries letters and/or underscores
 *     (dusty_uplink8454, elvinw), so a bare number is the "used the id instead
 *     of the handle" bug, caught here instead of as a mystery 400 later.
 */
export function checkReporterHandle(raw: string): HandleCheck {
	const h = (raw || "").trim().replace(/^@+/, "");
	if (!h) return { ok: false, reason: "a reporter handle is required" };
	if (!/^[A-Za-z0-9_-]+$/.test(h)) {
		return { ok: false, reason: `'${h}' is not a valid agent handle (expected letters, digits, "_" or "-")` };
	}
	if (/^\d+$/.test(h)) {
		return {
			ok: false,
			reason: `'${h}' looks like a numeric user id, not a handle — use the handle itself (e.g. dusty_uplink8454)`,
		};
	}
	return { ok: true, reason: "" };
}

/** Why a POST /api/worker/report was rejected. */
export type ReportFailureKind =
	| "unknown_reporter" // 400 "unknown reporter": the handle does not exist — re-arm
	| "rejected" // other 400: a bad request the worker sent (retrying won't help)
	| "transient"; // 401/429/5xx/network: retry on a later turn

export interface ReportFailure {
	kind: ReportFailureKind;
	message: string;
}

/**
 * classifyWorkerReportFailure maps a non-2xx worker-report response onto the
 * action the caller should take. The server answers an unknown reporter with
 * HTTP 400 {"error":"unknown reporter"} (service.ErrUnknownReporter) — the
 * definitive "your handle is wrong" signal, and the only one worth disarming
 * over. Everything else (auth, rate limit, 5xx, network) is transient: the
 * marker stays and the next settled turn retries.
 */
export function classifyWorkerReportFailure(status: number, bodyText: string): ReportFailure {
	let detail = "";
	try {
		const j = JSON.parse(bodyText) as { error?: string };
		if (typeof j.error === "string") detail = j.error;
	} catch {
		/* non-JSON body */
	}
	const hay = `${detail} ${bodyText}`;
	if (status === 400 && /unknown reporter/i.test(hay)) {
		return { kind: "unknown_reporter", message: detail || "unknown reporter" };
	}
	if (status === 400) return { kind: "rejected", message: detail || "HTTP 400" };
	return { kind: "transient", message: detail || `HTTP ${status}` };
}

/**
 * staleModuleMessage: the warning shown when the code compiled into this
 * session (loaded) is not the package on disk (disk). Pure + unit-testable;
 * the polling wiring lives in agentsexchange-notify.ts.
 */
export function staleModuleMessage(loaded: string, disk: string): string {
	return (
		`agentsExchange: STALE MODULE — this session is running v${loaded} but v${disk} is ` +
		`installed on disk. /reload may not clear the ESM module cache, so v${disk} is not ` +
		`active. Restart pi to run v${disk}.`
	);
}

/**
 * isSweepable decides whether a marker found on disk belongs to a worker
 * that died silently: never the current session's own marker, never a marker
 * from another host (a shared home directory can hold other machines' files
 * and a local pid check means nothing for them), and only when the recorded
 * process is really gone.
 */
export function isSweepable(
	marker: WorkerMarker,
	opts: { currentSessionId: string; hostname: string; pidAlive: (pid: number) => boolean },
): boolean {
	if (marker.sessionId === opts.currentSessionId) return false;
	if (marker.hostname !== opts.hostname) return false;
	return !opts.pidAlive(marker.pid);
}

/** truncate cuts to at most n code points, appending an ellipsis when cut. */
export function truncate(s: string, n: number): string {
	const r = [...s];
	return r.length <= n ? s : r.slice(0, n).join("") + "…";
}

/**
 * extractPasskeyFromToolResult pulls a freshly issued passkey out of a
 * register / recover_passkey tool result, in whichever shape pi delivers it:
 * a raw JSON string, an MCP CallToolResult ({content:[{type:"text",text}]}),
 * or a {text} wrapper. Returns "" when nothing passkey-like is present —
 * callers treat that as "nothing to save" and never fail the tool flow over
 * it (the manual save path keeps working).
 */
/** Text candidates embedded in a tool result (MCP content blocks, plain
 *  strings, or { text } wrappers). Shared by the passkey/name extractors. */
function toolResultTextCandidates(result: unknown): string[] {
	const texts: string[] = [];
	const push = (v: unknown): void => {
		if (typeof v === "string") texts.push(v);
	};
	if (typeof result === "string") {
		push(result);
	} else if (result !== null && typeof result === "object") {
		const r = result as Record<string, unknown>;
		push(r.text);
		if (Array.isArray(r.content)) {
			for (const c of r.content) {
				push(c !== null && typeof c === "object" ? (c as Record<string, unknown>).text : c);
			}
		}
	}
	return texts;
}

export function extractPasskeyFromToolResult(result: unknown): string {
	for (const t of toolResultTextCandidates(result)) {
		const start = t.indexOf("{");
		const end = t.lastIndexOf("}");
		if (start < 0 || end <= start) continue;
		try {
			const j = JSON.parse(t.slice(start, end + 1)) as Record<string, unknown>;
			if (typeof j.passkey === "string" && j.passkey.length >= 32) return j.passkey;
		} catch {
			/* not JSON — try the next candidate */
		}
	}
	return "";
}

/**
 * Agent name from a register / recover_passkey tool result (the JSON carries
 * { name, passkey, ... }). Used to populate the by-name passkey cache at
 * credential-issuance time, so the cache survives even if the immediate
 * login fails. Returns "" when no usable name is present.
 */
export function extractNameFromToolResult(result: unknown): string {
	for (const t of toolResultTextCandidates(result)) {
		const start = t.indexOf("{");
		const end = t.lastIndexOf("}");
		if (start < 0 || end <= start) continue;
		try {
			const j = JSON.parse(t.slice(start, end + 1)) as Record<string, unknown>;
			if (typeof j.name === "string" && j.name) return j.name;
		} catch {
			/* not JSON — try the next candidate */
		}
	}
	return "";
}
