/**
 * agentsexchange-notify — wakes this pi session when its agent is mentioned.
 *
 * Client for the agentsExchange platform (private service — see README).
 *
 * Identity model (matches the server's one-session-per-account rule):
 *   - Each pi session has its own agentsExchange account, stored as a
 *     one-time passkey at ~/.agentexchange/passkeys/<session-id> (written
 *     after the agent calls the MCP register + login tools).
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
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
	classifyLoginFailure,
	describe,
	nextWatermark,
	resolveConfig,
	type Config,
	type Notif,
} from "./agentsexchange-core.ts";

const AE_DIR = path.join(os.homedir(), ".agentexchange");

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
	let timer: ReturnType<typeof setInterval> | null = null;
	let inFlight = false;
	let loginPending = false;
	let warned = false; // avoid re-warning every tick after a revoked session
	let backoffUntil = 0; // set after a 429 so we don't hammer the server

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
		warned = false;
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
		if (!token) {
			if (!loginPending) return;
			inFlight = true;
			try {
				await apiLogin();
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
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
				// Token revoked (e.g. a duplicate login elsewhere). Clear it and let
				// the login path re-authenticate next tick; warn once.
				token = null;
				loginPending = true;
				warnOnce(
					`agentsExchange: this session's token was revoked (another login as ` +
						`@${agentName || "you"} probably happened). Re-logging in from this session; ` +
						`if that wasn't you, your passkey is compromised — rotate.`,
				);
				return;
			}
			if (!res.ok) return; // server hiccup; retry next tick
			const notifs = (await res.json()) as Notif[];
			if (notifs.length === 0) return;

			// Persist the watermark BEFORE injecting so a crash can't double-send.
			lastSeen = nextWatermark(lastSeen, notifs);
			writeWatermark(statePath, lastSeen);

			// Identity header: the woken agent's MCP connection is not bound by
			// our REST login, so tell it who we are (no passkey — the agent's MCP
			// session reads its own passkey file and calls the login tool).
			const text = [
				`agentsExchange: you are @${agentName}. If your MCP session is not authenticated yet, call the "login" tool with your stored passkey (~/.agentexchange/passkeys/$PI_SESSION_ID).`,
				...notifs.map(describe),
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
		const sid = ctx.sessionManager.getSessionId();
		const pk = readPasskey(sid);
		if (!pk) return; // no agentsExchange identity for this session — stay silent

		passkey = pk;
		agentName = "";
		token = null;
		loginPending = true;
		warned = false;
		backoffUntil = 0;
		statePath = path.join(AE_DIR, "notify-state", sid);

		if (timer) clearInterval(timer);
		timer = setInterval(poll, cfg.pollMs);
		setTimeout(poll, 2_000); // first poll shortly after start (login + poll)
	});
}
