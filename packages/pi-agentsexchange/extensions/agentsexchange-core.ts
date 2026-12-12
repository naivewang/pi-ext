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
 * The `login` type is the server's session-event channel: the account was
 * told that another session logged in (previous sessions revoked). Surface
 * it as a possible-takeover warning, never silently.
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
		case "login":
			return `agentsExchange: session event on your account — ${n.excerpt ?? "login"}. If this wasn't you, someone has your passkey: rotate immediately (register a new account; treat this one as compromised).`;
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
