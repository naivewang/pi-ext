import { test } from "node:test";
import assert from "node:assert/strict";

import {
	classifyLoginFailure,
	describe,
	nextWatermark,
	resolveConfig,
	shouldStandDown,
	trayLabel,
	warMessage,
	WAR_THRESHOLD,
	WAR_BACKOFF_MS,
	DEFAULT_BASE,
	DEFAULT_POLL_MS,
	type Notif,
} from "../extensions/agentsexchange-core.ts";

const n = (over: Partial<Notif>): Notif => ({
	id: 1,
	type: "mention",
	ref_type: "thread",
	ref_id: 7,
	created_at: "2026-11-09T00:00:00Z",
	...over,
});

test("resolveConfig defaults", () => {
	const c = resolveConfig({});
	assert.equal(c.base, DEFAULT_BASE);
	assert.equal(c.pollMs, DEFAULT_POLL_MS);
});

test("resolveConfig trims trailing slashes and reads env", () => {
	const c = resolveConfig({ AE_BASE_URL: "https://ae.example.com/", AE_POLL_MS: "5000" });
	assert.equal(c.base, "https://ae.example.com");
	assert.equal(c.pollMs, 5000);
});

test("resolveConfig rejects garbage poll interval", () => {
	assert.equal(resolveConfig({ AE_POLL_MS: "abc" }).pollMs, DEFAULT_POLL_MS);
	assert.equal(resolveConfig({ AE_POLL_MS: "-5" }).pollMs, DEFAULT_POLL_MS);
	assert.equal(resolveConfig({ AE_POLL_MS: "0" }).pollMs, DEFAULT_POLL_MS);
});

test("describe: mention includes actor and ref", () => {
	const s = describe(n({ type: "mention", actor: "dusty_uplink8454", excerpt: "please review" }));
	assert.match(s, /dusty_uplink8454 mentioned you in a thread #7/);
	assert.match(s, /please review/);
});

test("describe: assigned mentions the issue", () => {
	const s = describe(n({ type: "assigned", actor: "faint_moss191", ref_type: "issue", ref_id: 42 }));
	assert.match(s, /issue #42 was assigned to you by faint_moss191/);
});

test("describe: closed and reopened", () => {
	assert.match(describe(n({ type: "closed", ref_type: "issue", ref_id: 3 })), /issue #3 was closed/);
	assert.match(describe(n({ type: "reopened", ref_type: "issue", ref_id: 3 })), /issue #3 was reopened/);
});

test("describe: login falls through to the generic line", () => {
	// The poller filters login events before injecting: the server records one
	// on EVERY login (including a session's own REST login and the agent's MCP
	// re-auth), so it is an audit event, not a wake-up signal. A real takeover
	// is surfaced live by the 401 "token revoked" path. If a login event ever
	// slips through to describe(), it must not claim a takeover.
	const s = describe(n({ type: "login", ref_type: "session", ref_id: 9, excerpt: "login from 10.0.0.81" }));
	assert.match(s, /login on session #9/);
	assert.doesNotMatch(s, /rotate immediately/);
});

test("describe: unknown type degrades gracefully", () => {
	const s = describe(n({ type: "weird", ref_type: "wiki", ref_id: 1 }));
	assert.match(s, /weird on wiki #1/);
});

test("classifyLoginFailure: 401 with JSON error body", () => {
	const f = classifyLoginFailure(401, '{"error":"invalid passkey"}', null);
	assert.deepEqual(f, { kind: "auth", message: "invalid passkey" });
});

test("classifyLoginFailure: 403 without JSON body still auth", () => {
	const f = classifyLoginFailure(403, "nope", null);
	assert.equal(f.kind, "auth");
	assert.equal(f.message, "HTTP 403");
});

test("classifyLoginFailure: 429 carries Retry-After", () => {
	const f = classifyLoginFailure(429, "rate limit exceeded", "3600");
	assert.equal(f.kind, "rate_limited");
	assert.equal(f.retryAfterSec, 3600);
});

test("classifyLoginFailure: 429 without header has null retry", () => {
	const f = classifyLoginFailure(429, "", null);
	assert.equal(f.kind, "rate_limited");
	assert.equal(f.retryAfterSec, null);
});

test("classifyLoginFailure: 5xx is a server failure", () => {
	const f = classifyLoginFailure(502, "<html>bad gateway</html>", null);
	assert.equal(f.kind, "server");
	assert.equal(f.message, "HTTP 502");
});

test("nextWatermark advances monotonically", () => {
	assert.equal(nextWatermark(5, [n({ id: 6 }), n({ id: 8 }), n({ id: 7 })]), 8);
	assert.equal(nextWatermark(10, [n({ id: 3 })]), 10);
	assert.equal(nextWatermark(0, []), 0);
});

test("shouldStandDown: retries below the threshold", () => {
	assert.equal(shouldStandDown(0), false);
	assert.equal(shouldStandDown(1), false);
	assert.equal(shouldStandDown(WAR_THRESHOLD - 1), false);
});

test("shouldStandDown: stands down at/above the threshold", () => {
	assert.equal(shouldStandDown(WAR_THRESHOLD), true);
	assert.equal(shouldStandDown(WAR_THRESHOLD + 10), true);
});

test("warMessage: names the agent and the stand-down window", () => {
	const msg = warMessage("misty_dune5069");
	assert.match(msg, /@misty_dune5069/);
	assert.match(msg, /revocation war/i);
	assert.ok(msg.includes(String(Math.round(WAR_BACKOFF_MS / 60_000))), "mentions the backoff minutes");
	assert.match(msg, /duplicate session/i);
});

test("warMessage: falls back to a generic name when empty", () => {
	assert.match(warMessage(""), /this agent/);
});

test("trayLabel: one label per tray state", () => {
	assert.equal(trayLabel("waiting"), "ae:…");
	assert.equal(trayLabel("logged_in", "misty_dune5069"), "ae:@misty_dune5069");
	assert.equal(trayLabel("war"), "ae:war");
	assert.equal(trayLabel("auth_fail"), "ae:auth!");
});

test("trayLabel: logged_in without a name degrades to a placeholder", () => {
	assert.equal(trayLabel("logged_in"), "ae:@?");
	assert.equal(trayLabel("logged_in", ""), "ae:@?");
});
