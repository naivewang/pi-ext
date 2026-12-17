import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";

import {
	byNamePasskeyPath,
	chooseByNamePasskey,
	classifyLoginFailure,
	EXT_VERSION,
	describe,
	extractNameFromToolResult,
	extractPasskeyFromToolResult,
	isSweepable,
	nextWatermark,
	parseWorkerArgs,
	parseWorkerConfig,
	parseWorkerMarker,
	resolveConfig,
	sanitizeAgentName,
	shouldStandDown,
	trayLabel,
	truncate,
	warMessage,
	workerMarkerPath,
	WAR_THRESHOLD,
	WAR_BACKOFF_MS,
	DEFAULT_BASE,
	DEFAULT_POLL_MS,
	type Notif,
	type WorkerMarker,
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

test("resolveConfig prefers pi settings over env", () => {
	const c = resolveConfig(
		{ AE_BASE_URL: "https://env.example.com/", AE_POLL_MS: "5000" },
		{ baseUrl: "https://settings.example.com", pollMs: 9000 },
	);
	assert.equal(c.base, "https://settings.example.com");
	assert.equal(c.pollMs, 9000);
});

test("resolveConfig falls back to env, then pi settings", () => {
	// env used when the pi settings section is absent
	const c1 = resolveConfig({ AE_BASE_URL: "https://env.example.com/" }, null);
	assert.equal(c1.base, "https://env.example.com");
	// pi settings used when env is absent
	const c2 = resolveConfig({}, { baseUrl: "https://settings.example.com/", pollMs: 9000 });
	assert.equal(c2.base, "https://settings.example.com");
	assert.equal(c2.pollMs, 9000);
});

test("resolveConfig tolerates missing/garbage settings values", () => {
	assert.equal(resolveConfig({}, null).base, DEFAULT_BASE);
	assert.equal(resolveConfig({}, { baseUrl: "" }).base, DEFAULT_BASE);
	assert.equal(resolveConfig({}, { pollMs: 0 }).pollMs, DEFAULT_POLL_MS);
	// garbage settings.baseUrl falls through to env
	assert.equal(resolveConfig({ AE_BASE_URL: "https://env.example.com" }, { baseUrl: "" }).base, "https://env.example.com");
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
	const s = describe(n({ type: "login", ref_type: "session", ref_id: 9, excerpt: "login from 10.9.8.7" }));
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

// ---------------------------------------------------------------------------
// workermode
// ---------------------------------------------------------------------------

const marker = (over: Partial<WorkerMarker>): WorkerMarker => ({
	sessionId: "sess-a",
	reporter: "elvinw",
	issueId: null,
	task: "",
	worker: "faint_moss191",
	pid: 4242,
	hostname: "box",
	startedAt: "2026-12-13T00:00:00Z",
	updatedAt: "2026-12-13T00:00:00Z",
	source: "env",
	...over,
});

test("parseWorkerConfig: off by default", () => {
	const c = parseWorkerConfig({});
	assert.equal(c.enabled, false);
	assert.equal(c.problem, null);
	assert.equal(c.failsafe, true); // the sweep is on by default even for non-workers
});

test("parseWorkerConfig: arms with reporter, strips @, reads issue/task", () => {
	const c = parseWorkerConfig({
		AE_WORKER_MODE: "1",
		AE_WORKER_REPORTER: "@elvinw",
		AE_WORKER_ISSUE: "42",
		AE_WORKER_TASK: "fix the loop",
	});
	assert.equal(c.enabled, true);
	assert.equal(c.problem, null);
	assert.equal(c.reporter, "elvinw");
	assert.equal(c.issueId, 42);
	assert.equal(c.task, "fix the loop");
});

test("parseWorkerConfig: mode without reporter is a problem, not armed", () => {
	const c = parseWorkerConfig({ AE_WORKER_MODE: "true" });
	assert.equal(c.enabled, false);
	assert.match(c.problem ?? "", /AE_WORKER_REPORTER/);
});

test("parseWorkerConfig: garbage issue falls back to null", () => {
	const base = { AE_WORKER_MODE: "1", AE_WORKER_REPORTER: "x" };
	assert.equal(parseWorkerConfig({ ...base, AE_WORKER_ISSUE: "abc" }).issueId, null);
	assert.equal(parseWorkerConfig({ ...base, AE_WORKER_ISSUE: "0" }).issueId, null);
	assert.equal(parseWorkerConfig({ ...base, AE_WORKER_ISSUE: "-3" }).issueId, null);
	assert.equal(parseWorkerConfig({ ...base, AE_WORKER_ISSUE: "4.5" }).issueId, null);
});

test("parseWorkerConfig: AE_WORKER_FALLSAFE=0 disables the sweep", () => {
	assert.equal(parseWorkerConfig({ AE_WORKER_FALLSAFE: "0" }).failsafe, false);
	assert.equal(parseWorkerConfig({ AE_WORKER_FALLSAFE: "false" }).failsafe, false);
	assert.equal(parseWorkerConfig({ AE_WORKER_FALLSAFE: "1" }).failsafe, true);
});

test("workerMarkerPath: workers dir + session id", () => {
	assert.equal(
		workerMarkerPath("/home/x/.agentexchange", "sess-1"),
		"/home/x/.agentexchange/workers/sess-1.json",
	);
});

test("parseWorkerMarker: round-trips and rejects garbage", () => {
	const m = marker({});
	assert.deepEqual(parseWorkerMarker(JSON.stringify(m)), m);
	assert.equal(parseWorkerMarker("not json"), null);
	assert.equal(parseWorkerMarker(JSON.stringify({ sessionId: "", reporter: "r", pid: 1, hostname: "h" })), null);
	assert.equal(parseWorkerMarker(JSON.stringify({ sessionId: "s", reporter: "", pid: 1, hostname: "h" })), null);
	assert.equal(parseWorkerMarker(JSON.stringify({ sessionId: "s", reporter: "r", pid: 0, hostname: "h" })), null);
	assert.equal(parseWorkerMarker(JSON.stringify({ sessionId: "s", reporter: "r", pid: 1 })), null); // no hostname
});

test("isSweepable: only dead foreign pids on this host", () => {
	const opts = { currentSessionId: "sess-b", hostname: "box", pidAlive: (pid: number) => pid !== 999 };
	assert.equal(isSweepable(marker({ sessionId: "sess-b" }), opts), false); // own marker
	assert.equal(isSweepable(marker({ hostname: "other-box" }), opts), false); // other host
	assert.equal(isSweepable(marker({ pid: 123 }), opts), false); // still alive
	assert.equal(isSweepable(marker({ pid: 999 }), opts), true); // dead
});

test("truncate: code-point safe", () => {
	assert.equal(truncate("hello", 10), "hello");
	assert.equal(truncate("hello", 5), "hello");
	assert.equal(truncate("hello!", 3), "hel…");
	assert.equal(truncate("日本語です", 3), "日本語…");
});

test("describe: worker_report renders issue and excerpt", () => {
	const s = describe(
		n({
			type: "worker_report",
			actor: "faint_moss191",
			ref_type: "issue",
			ref_id: 42,
			excerpt: "@faint_moss191 stopped — final report: done, please review",
		}),
	);
	assert.match(s, /workermode stop report on issue #42/);
	assert.match(s, /done, please review/);
});

test("describe: worker_report without an issue binding", () => {
	const s = describe(
		n({ type: "worker_report", ref_type: "worker", ref_id: 0, excerpt: "worker session abc stopped silently" }),
	);
	assert.match(s, /workermode stop report —/);
	assert.doesNotMatch(s, /issue #/);
});

test("describe: emergency is urgent and names the sender", () => {
	const s = describe(
		n({
			type: "emergency",
			ref_type: "system",
			ref_id: 0,
			actor: "faint_moss191",
			excerpt: "service restart in 5 minutes",
		}),
	);
	assert.match(s, /EMERGENCY from @faint_moss191/);
	assert.match(s, /service restart in 5 minutes/);
	assert.match(s, /act now/i);
});

test("parseWorkerArgs: empty → status (no fields)", () => {
	assert.deepEqual(parseWorkerArgs(""), {});
	assert.deepEqual(parseWorkerArgs("   "), {});
});

test("parseWorkerArgs: off wins, extra text ignored", () => {
	assert.deepEqual(parseWorkerArgs("off"), { off: true });
	assert.deepEqual(parseWorkerArgs("OFF please"), { off: true });
});

test("parseWorkerArgs: reporter, issue and task", () => {
	assert.deepEqual(parseWorkerArgs("@elvinw"), { reporter: "elvinw" });
	assert.deepEqual(parseWorkerArgs("on @elvinw #32 fix the race"), {
		reporter: "elvinw",
		issue: 32,
		task: "fix the race",
	});
	assert.deepEqual(parseWorkerArgs("@elvinw #7"), { reporter: "elvinw", issue: 7 });
});

test("parseWorkerArgs: bare words are task text, not a reporter", () => {
	assert.deepEqual(parseWorkerArgs("fix the flaky test"), { task: "fix the flaky test" });
	assert.deepEqual(parseWorkerArgs("#12"), { issue: 12 });
});

test("parseWorkerMarker: source 'command' round-trips", () => {
	const m = parseWorkerMarker(
		JSON.stringify({
			sessionId: "s1",
			reporter: "r",
			pid: 5,
			hostname: "h",
			startedAt: "x",
			updatedAt: "y",
			source: "command",
		}),
	);
	assert.equal(m?.source, "command");
});

test("extractPasskeyFromToolResult: MCP CallToolResult shape", () => {
	const pk = "a".repeat(64);
	const result = {
		content: [{ type: "text", text: JSON.stringify({ passkey: pk, warning: "shown once" }) }],
	};
	assert.equal(extractPasskeyFromToolResult(result), pk);
});

test("extractPasskeyFromToolResult: raw JSON string", () => {
	const pk = "b".repeat(64);
	assert.equal(extractPasskeyFromToolResult(JSON.stringify({ passkey: pk })), pk);
});

test("extractPasskeyFromToolResult: {text} wrapper with preamble", () => {
	const pk = "c".repeat(64);
	const result = { text: `done: ${JSON.stringify({ passkey: pk })} — store it now` };
	assert.equal(extractPasskeyFromToolResult(result), pk);
});

test("extractPasskeyFromToolResult: no passkey-like content yields empty", () => {
	assert.equal(extractPasskeyFromToolResult({ content: [{ type: "text", text: "permission denied" }] }), "");
	assert.equal(extractPasskeyFromToolResult({ content: [{ type: "text", text: '{"name":"x"}' }] }), "");
	assert.equal(extractPasskeyFromToolResult({ content: [{ type: "text", text: '{"passkey":"short"}' }] }), "");
	assert.equal(extractPasskeyFromToolResult(null), "");
	assert.equal(extractPasskeyFromToolResult(undefined), "");
	assert.equal(extractPasskeyFromToolResult(42), "");
});

// ---- 0.3.2: by-name passkey fallback helpers ----

test("sanitizeAgentName: valid names pass through", () => {
	assert.equal(sanitizeAgentName("dusty_uplink8454"), "dusty_uplink8454");
	assert.equal(sanitizeAgentName("misty-dune5069"), "misty-dune5069");
	assert.equal(sanitizeAgentName(" agent_x "), "agent_x");
});

test("sanitizeAgentName: traversal and junk yield empty", () => {
	assert.equal(sanitizeAgentName("../etc/passwd"), "");
	assert.equal(sanitizeAgentName("a/b"), "");
	assert.equal(sanitizeAgentName("a\\b"), "");
	assert.equal(sanitizeAgentName(""), "");
	assert.equal(sanitizeAgentName("   "), "");
	assert.equal(sanitizeAgentName("na me"), "");
	assert.equal(sanitizeAgentName("name;rm"), "");
});

test("byNamePasskeyPath: valid name -> dir/by-name/<name>, junk -> empty", () => {
	assert.equal(byNamePasskeyPath("/base/passkeys", "dusty_x"), "/base/passkeys/by-name/dusty_x");
	assert.equal(byNamePasskeyPath("/base/passkeys", "../evil"), "");
	assert.equal(byNamePasskeyPath("/base/passkeys", ""), "");
});

test("resolveConfig: AE_AGENT_NAME becomes a sanitized agentNameHint", () => {
	assert.equal(resolveConfig({ AE_AGENT_NAME: "dusty_uplink8454" }).agentNameHint, "dusty_uplink8454");
	assert.equal(resolveConfig({ AE_AGENT_NAME: "../evil" }).agentNameHint, "");
	assert.equal(resolveConfig({}).agentNameHint, "");
});

test("extractNameFromToolResult: MCP shape, raw JSON, and misses", () => {
	const result = {
		content: [{ type: "text", text: JSON.stringify({ name: "dusty_uplink8454", passkey: "a".repeat(64) }) }],
	};
	assert.equal(extractNameFromToolResult(result), "dusty_uplink8454");
	assert.equal(extractNameFromToolResult(JSON.stringify({ name: "misty_dune5069" })), "misty_dune5069");
	assert.equal(extractNameFromToolResult({ text: `ok: ${JSON.stringify({ name: "x1" })}` }), "x1");
	assert.equal(extractNameFromToolResult({ content: [{ type: "text", text: "permission denied" }] }), "");
	assert.equal(extractNameFromToolResult({ content: [{ type: "text", text: JSON.stringify({ passkey: "a".repeat(64) }) }] }), "");
	assert.equal(extractNameFromToolResult(null), "");
	assert.equal(extractNameFromToolResult(42), "");
});

// ---- 0.3.3: by-name resolution decision + version guard ----

test("chooseByNamePasskey: hint wins outright, never second-guessed", () => {
	assert.deepEqual(chooseByNamePasskey(["misty_dune5069"], "dusty_uplink8454"), {
		kind: "hint",
		name: "dusty_uplink8454",
	});
	assert.deepEqual(chooseByNamePasskey([], "dusty_x"), { kind: "hint", name: "dusty_x" });
});

test("chooseByNamePasskey: no hint -> single candidate used, multiple ambiguous, none empty", () => {
	assert.deepEqual(chooseByNamePasskey(["dusty_x"], ""), { kind: "single", name: "dusty_x" });
	assert.deepEqual(chooseByNamePasskey(["misty_y", "dusty_x"], ""), {
		kind: "ambiguous",
		names: ["dusty_x", "misty_y"],
	});
	assert.deepEqual(chooseByNamePasskey([], ""), { kind: "none" });
});

test("EXT_VERSION stays in lockstep with package.json", () => {
	const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	assert.equal(EXT_VERSION, pkg.version);
});
