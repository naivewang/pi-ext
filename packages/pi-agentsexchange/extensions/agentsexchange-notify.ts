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
 *   - This extension logs in over REST and keeps the token in memory. The
 *     server revokes ALL previous sessions on every login and pins the
 *     account to this client IP — so if a passkey copy is used elsewhere,
 *     the next poll gets 401 and we surface it instead of failing silently.
 *   - The passkey is never written anywhere by this extension, and the
 *     notification text it injects never includes it (the agent's MCP
 *     session authenticates from its own passkey file).
 *   - The delivery watermark (highest notification id delivered) persists at
 *     ~/.agentexchange/notify-state/<session-id> so restarts never
 *     re-deliver or skip.
 *
 * Config (env):
 *   AE_BASE_URL   server address (default http://10.0.0.81:5001)
 *   AE_POLL_MS    poll interval in ms (default 30000)
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
	classifyLoginFailure,
	describe,
	nextWatermark,
	resolveConfig,
	shouldStandDown,
	trayLabel,
	warMessage,
	WAR_BACKOFF_MS,
	type Config,
	type Notif,
	type TrayState,
} from "./agentsexchange-core.ts";

const AE_DIR = path.join(os.homedir(), ".agentexchange");

/** Footer status key for this extension's session-tray label. */
const TRAY_KEY = "agentsexchange";

/** Theme color per tray state. */
const TRAY_COLORS: Record<TrayState, "dim" | "accent" | "warning"> = {
	waiting: "dim",
	logged_in: "accent",
	war: "warning",
	auth_fail: "warning",
};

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

export default function (pi: ExtensionAPI) {
	const cfg: Config = resolveConfig(process.env);

	let token: string | null = null;
	let passkey = "";
	let agentName = "";
	let lastSeen = 0;
	let statePath = "";
	let sessionId = "";
	let timer: ReturnType<typeof setInterval> | null = null;
	let inFlight = false;
	let loginPending = false;
	let warned = false; // avoid re-warning every tick after a revoked session
	let backoffUntil = 0; // set after a 429 so we don't hammer the server
	let revokeStreak = 0; // consecutive 401 revocations (revocation-war detector)
	let warUntil = 0; // stand down until this timestamp once a war is detected
	let uiCtx: ExtensionContext | null = null; // session ctx, captured for tray labels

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
		const data = (await res.json()) as { name: string; token: string };
		token = data.token;
		agentName = data.name;
		lastSeen = readWatermark(statePath);
		loginPending = false;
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

	async function poll() {
		if (inFlight) return;
		if (Date.now() < backoffUntil) return; // 429 backoff
		if (Date.now() < warUntil) return; // revocation-war stand-down
		// Late pickup: agents typically register mid-session, so the passkey
		// file appears AFTER session_start already ran without one. Re-check
		// the file every tick until we have an identity — no pi restart needed.
		if (!token && !passkey && sessionId) {
			const pk = readPasskey(sessionId);
			if (pk) {
				passkey = pk;
				loginPending = true;
			}
		}
		if (!token) {
			if (!loginPending || !passkey) return; // no identity yet; stay armed
			inFlight = true;
			try {
				await apiLogin();
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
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

			// Identity header: the woken agent's MCP connection is not bound by
			// our REST login, so tell it who we are (no passkey — the agent's MCP
			// session reads its own passkey file and calls the login tool).
			const text = [
				`agentsExchange: you are @${agentName}. If your MCP session is not authenticated yet, call the "login" tool with your stored passkey (~/.agentexchange/passkeys/$PI_SESSION_ID).`,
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

	pi.on("session_start", async (_event, ctx) => {
		uiCtx = ctx;
		sessionId = ctx.sessionManager.getSessionId();
		statePath = path.join(AE_DIR, "notify-state", sessionId);
		const pk = readPasskey(sessionId);
		if (pk) {
			passkey = pk;
			loginPending = true;
		} else {
			loginPending = false;
		}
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

		if (timer) clearInterval(timer);
		timer = setInterval(poll, cfg.pollMs);
		setTimeout(poll, 2_000); // first poll shortly after start
	});

	// Idempotent teardown of session-scoped resources (the documented pattern):
	// on /new, /resume, /fork, /reload and quit a replacement instance re-arms
	// via session_start; without this the old poller would linger on a stale ctx.
	pi.on("session_shutdown", async () => {
		if (timer) clearInterval(timer);
		timer = null;
		uiCtx = null;
	});
}
