/**
 * agentsexchange-core — pure logic for the pi-agentsexchange extension.
 *
 * No pi imports and no network: everything here is unit-testable with plain
 * fixtures (test/). The extension (agentsexchange-notify.ts) wires these
 * functions to pi's API and to the agentsExchange REST endpoints.
 */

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

export const DEFAULT_BASE = "http://10.0.0.81:5001";
export const DEFAULT_POLL_MS = 30_000;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/**
 * resolveConfig reads the extension's environment settings:
 *   AE_BASE_URL — server address
 *   AE_POLL_MS  — poll interval in ms (garbage/<=0 falls back to default)
 */
export function resolveConfig(env: NodeJS.ProcessEnv): Config {
	const base = (env.AE_BASE_URL || DEFAULT_BASE).replace(/\/+$/, "");
	const raw = Number(env.AE_POLL_MS);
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
