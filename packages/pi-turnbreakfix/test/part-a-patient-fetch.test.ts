import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import turnbreakfix, {
	backoffDelay,
	getStore,
	isAbortError,
	isTransientServerBreak,
	makePatientFetch,
	parseWindowMs,
	DEFAULT_WINDOW_MS,
} from "../extensions/turnbreakfix.ts";
import { createFakePi, firstHandler } from "./fake-pi.ts";

// Captured before any test can patch globalThis.fetch, so the real-network
// tests below always exercise undici directly.
const REAL_FETCH = globalThis.fetch;
const PATCH_MARKER = "__piTurnbreakfixPatientFetch";

const URL = "http://127.0.0.1:9/v1/chat/completions";

function errWith(code: string, message = "fetch failed"): Error {
	return Object.assign(new Error(message), { code });
}

// ── isTransientServerBreak ─────────────────────────────────────────────────

test("isTransientServerBreak: connection codes (direct and via cause chain)", () => {
	assert.equal(isTransientServerBreak(errWith("ECONNREFUSED", "connect ECONNREFUSED 10.0.0.78:8080")), true);
	// Node's fetch wraps connect errors: TypeError "fetch failed" with cause.
	assert.equal(
		isTransientServerBreak(new Error("fetch failed", { cause: errWith("ECONNREFUSED") })),
		true,
	);
	for (const code of ["ECONNRESET", "ETIMEDOUT", "EPIPE", "EHOSTUNREACH", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]) {
		assert.equal(isTransientServerBreak(errWith(code)), true, code);
	}
});

test("isTransientServerBreak: undici names and message patterns", () => {
	assert.equal(isTransientServerBreak(Object.assign(new Error("terminated"), { name: "UND_ERR_SOCKET" })), true);
	assert.equal(isTransientServerBreak(new Error("terminated: other side closed (UND_ERR_SOCKET)")), true);
	assert.equal(isTransientServerBreak(new Error("Connection error.: connect ECONNREFUSED 10.0.0.78:8080")), true);
	assert.equal(isTransientServerBreak(new Error("socket hang up")), true);
	assert.equal(isTransientServerBreak(new Error("Error: other side closed")), true);
});

test("isTransientServerBreak: non-transient errors pass through", () => {
	assert.equal(isTransientServerBreak(new Error("Invalid API key")), false);
	assert.equal(isTransientServerBreak(new Error("401 unauthorized")), false);
	assert.equal(
		isTransientServerBreak(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })),
		false,
	);
	assert.equal(isTransientServerBreak(undefined), false);
	assert.equal(isTransientServerBreak("ECONNREFUSED"), false);
});

test("isTransientServerBreak: circular cause chains terminate", () => {
	// Non-matching messages: the walk must terminate and return false.
	const a = new Error("opaque outer") as Error & { cause?: unknown };
	const b = new Error("opaque inner") as Error & { cause?: unknown };
	a.cause = b;
	b.cause = a;
	assert.equal(isTransientServerBreak(a), false);

	// Matching code deeper in a circular chain: still terminates, returns true.
	const c = new Error("opaque") as Error & { cause?: unknown };
	const d = errWith("ECONNREFUSED") as Error & { cause?: unknown };
	c.cause = d;
	d.cause = c;
	assert.equal(isTransientServerBreak(c), true);
});

// ── isAbortError / backoffDelay / parseWindowMs ────────────────────────────

test("isAbortError", () => {
	assert.equal(isAbortError(Object.assign(new Error("x"), { name: "AbortError" })), true);
	assert.equal(isAbortError(new Error("x")), false);
	assert.equal(isAbortError(undefined), false);
});

test("backoffDelay: doubling with cap", () => {
	assert.equal(backoffDelay(1), 2_000);
	assert.equal(backoffDelay(2), 4_000);
	assert.equal(backoffDelay(3), 8_000);
	assert.equal(backoffDelay(4), 16_000);
	assert.equal(backoffDelay(10), 60_000);
	// Custom base (used by tests and tuning).
	assert.equal(backoffDelay(1, 100), 100);
	assert.equal(backoffDelay(3, 100), 400);
	assert.equal(backoffDelay(20, 100), 60_000);
});

test("parseWindowMs: env override with sane fallbacks", () => {
	const orig = process.env.PI_TURNBREAKFIX_WINDOW_MS;
	try {
		delete process.env.PI_TURNBREAKFIX_WINDOW_MS;
		assert.equal(parseWindowMs(), DEFAULT_WINDOW_MS);
		process.env.PI_TURNBREAKFIX_WINDOW_MS = "5000";
		assert.equal(parseWindowMs(), 5_000);
		process.env.PI_TURNBREAKFIX_WINDOW_MS = "0";
		assert.equal(parseWindowMs(), 0);
		process.env.PI_TURNBREAKFIX_WINDOW_MS = "abc";
		assert.equal(parseWindowMs(), DEFAULT_WINDOW_MS);
		process.env.PI_TURNBREAKFIX_WINDOW_MS = "-5";
		assert.equal(parseWindowMs(), DEFAULT_WINDOW_MS);
	} finally {
		if (orig === undefined) delete process.env.PI_TURNBREAKFIX_WINDOW_MS;
		else process.env.PI_TURNBREAKFIX_WINDOW_MS = orig;
	}
});

// ── makePatientFetch (fake transport) ──────────────────────────────────────

function countingFetch(behavior: (call: number) => Promise<Response>): { fn: typeof fetch; calls: () => number } {
	let calls = 0;
	const fn = (async () => {
		calls += 1;
		return behavior(calls);
	}) as unknown as typeof fetch;
	return { fn, calls: () => calls };
}

test("makePatientFetch: passes 200 through untouched", async () => {
	const { fn, calls } = countingFetch(() => Promise.resolve(new Response("ok", { status: 200 })));
	const res = await makePatientFetch(fn, 10_000, 1)(URL, { method: "POST" });
	assert.equal(res.status, 200);
	assert.equal(calls(), 1);
});

test("makePatientFetch: retries 503 then succeeds", async () => {
	const { fn, calls } = countingFetch((n) =>
		Promise.resolve(n < 3 ? new Response("Loading model", { status: 503 }) : new Response("ok", { status: 200 })),
	);
	const res = await makePatientFetch(fn, 10_000, 1)(URL, {});
	assert.equal(res.status, 200);
	assert.equal(calls(), 3);
});

test("makePatientFetch: retries 502/504 too", async () => {
	for (const status of [502, 504]) {
		const { fn, calls } = countingFetch((n) =>
			Promise.resolve(n < 2 ? new Response("bad gateway", { status }) : new Response("ok", { status: 200 })),
		);
		const res = await makePatientFetch(fn, 10_000, 1)(URL, {});
		assert.equal(res.status, 200, `status ${status}`);
		assert.equal(calls(), 2, `status ${status}`);
	}
});

test("makePatientFetch: does NOT retry 429/500 (pi owns rate-limit/quota handling)", async () => {
	for (const status of [429, 500]) {
		const { fn, calls } = countingFetch(() => Promise.resolve(new Response("nope", { status })));
		const res = await makePatientFetch(fn, 10_000, 1)(URL, {});
		assert.equal(res.status, status, `status ${status}`);
		assert.equal(calls(), 1, `status ${status}`);
	}
});

test("makePatientFetch: retries transient network errors then succeeds", async () => {
	const { fn, calls } = countingFetch((n) => {
		if (n < 2) return Promise.reject(new Error("fetch failed", { cause: errWith("ECONNREFUSED") }));
		return Promise.resolve(new Response("ok", { status: 200 }));
	});
	const res = await makePatientFetch(fn, 10_000, 1)(URL, {});
	assert.equal(res.status, 200);
	assert.equal(calls(), 2);
});

test("makePatientFetch: non-transient errors and aborts pass through immediately", async () => {
	const badKey = countingFetch(() => Promise.reject(new Error("Invalid API key")));
	await assert.rejects(makePatientFetch(badKey.fn, 10_000, 1)(URL, {}), /Invalid API key/);
	assert.equal(badKey.calls(), 1);

	const aborted = countingFetch(() =>
		Promise.reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })),
	);
	await assert.rejects(makePatientFetch(aborted.fn, 10_000, 1)(URL, {}));
	assert.equal(aborted.calls(), 1);
});

test("makePatientFetch: gives up once the window is exhausted", async () => {
	// Window 0: first failure exhausts it immediately.
	const refused = countingFetch(() => Promise.reject(errWith("ECONNREFUSED")));
	await assert.rejects(makePatientFetch(refused.fn, 0)(URL, {}));
	assert.equal(refused.calls(), 1);

	// Status variant: 503 handed back without retry.
	const busy = countingFetch(() => Promise.resolve(new Response("Loading model", { status: 503 })));
	const res = await makePatientFetch(busy.fn, 0)(URL, {});
	assert.equal(res.status, 503);
	assert.equal(busy.calls(), 1);
});

test("makePatientFetch: pre-aborted signal never hits the network", async () => {
	const controller = new AbortController();
	controller.abort();
	const { fn, calls } = countingFetch(() => Promise.resolve(new Response("ok", { status: 200 })));
	await assert.rejects(makePatientFetch(fn, 10_000, 1)(URL, { signal: controller.signal }));
	assert.equal(calls(), 0);
});

test("makePatientFetch: abort during backoff rejects instead of retrying", async () => {
	const controller = new AbortController();
	const { fn, calls } = countingFetch(() => Promise.resolve(new Response("Loading model", { status: 503 })));
	const pending = makePatientFetch(fn, 10_000, 50)(URL, { signal: controller.signal });
	setTimeout(() => controller.abort(), 10);
	await assert.rejects(pending);
	assert.equal(calls(), 1);
});

test("makePatientFetch: retryable response bodies are cancelled before retry", async () => {
	const seen: Response[] = [];
	const fn = (async () => {
		const res = new Response("Loading model", { status: seen.length === 0 ? 503 : 200 });
		seen.push(res);
		return res;
	}) as unknown as typeof fetch;
	const res = await makePatientFetch(fn, 10_000, 1)(URL, {});
	assert.equal(res.status, 200);
	assert.equal(seen.length, 2);
	assert.equal(seen[0]!.bodyUsed, true);
});

test("makePatientFetch: notifies once per episode (start + recovery)", async () => {
	const store = getStore();
	const original = store.notify;
	const messages: string[] = [];
	store.notify = (message) => {
		messages.push(message);
	};
	try {
		const { fn } = countingFetch((n) =>
			Promise.resolve(n < 2 ? new Response("Loading model", { status: 503 }) : new Response("ok", { status: 200 })),
		);
		const res = await makePatientFetch(fn, 10_000, 1)(URL, {});
		assert.equal(res.status, 200);
		assert.equal(messages.length, 2);
		assert.match(messages[0]!, /server unavailable \(HTTP 503\)/);
		assert.match(messages[1]!, /server responded \(HTTP 200\) after 1 patient retry/);
	} finally {
		store.notify = original;
	}
});

// ── makePatientFetch (real HTTP, real undici) ──────────────────────────────

test("real HTTP: recovers from llama.cpp-style 503 'Loading model'", async () => {
	let hits = 0;
	const server = createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			hits += 1;
			if (hits <= 2) {
				res.writeHead(503, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ message: "Loading model", type: "unavailable_error", code: 503 }));
			} else {
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
			}
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const port = (server.address() as AddressInfo).port;
	try {
		const wrapped = makePatientFetch(REAL_FETCH, 10_000, 5);
		const res = await wrapped(`http://127.0.0.1:${port}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "{}",
		});
		assert.equal(res.status, 200);
		assert.match(await res.text(), /data: /);
		assert.equal(hits, 3);
	} finally {
		server.close();
	}
});

test("real network: ECONNREFUSED while the server is down, recovers when it comes up", async () => {
	// Grab a free port, release it, then bring a server up slightly later.
	const probe = createServer();
	probe.listen(0, "127.0.0.1");
	await once(probe, "listening");
	const port = (probe.address() as AddressInfo).port;
	probe.close();
	await once(probe, "close");

	let serverHits = 0;
	const lateServer = createServer((req, res) => {
		serverHits += 1;
		req.resume();
		req.on("end", () => {
			res.writeHead(200);
			res.end("ok");
		});
	});
	const bringUp = setTimeout(() => {
		lateServer.listen(port, "127.0.0.1");
	}, 25);
	try {
		const wrapped = makePatientFetch(REAL_FETCH, 10_000, 10);
		const res = await wrapped(`http://127.0.0.1:${port}/`, { method: "POST", body: "{}" });
		assert.equal(res.status, 200);
		assert.ok(serverHits >= 1);
	} finally {
		clearTimeout(bringUp);
		lateServer.close();
	}
});

test("real network: mid-flight socket termination is retried", async () => {
	let hits = 0;
	const server = createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			hits += 1;
			if (hits <= 2) {
				// Real connection-level failure ("other side closed" / ECONNRESET).
				res.destroy();
				return;
			}
			res.writeHead(200);
			res.end("ok");
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const port = (server.address() as AddressInfo).port;
	try {
		const wrapped = makePatientFetch(REAL_FETCH, 10_000, 5);
		const res = await wrapped(`http://127.0.0.1:${port}/`, { method: "POST", body: "{}" });
		assert.equal(res.status, 200);
		assert.equal(hits, 3);
	} finally {
		server.close();
	}
});

test("real network: abort during a slow response rejects without retrying", async () => {
	let hits = 0;
	let slowTimer: ReturnType<typeof setTimeout> | undefined;
	const server = createServer((req, res) => {
		hits += 1;
		req.resume();
		req.on("end", () => {
			slowTimer = setTimeout(() => {
				try {
					res.writeHead(200);
					res.end("late");
				} catch {
					// Connection already gone.
				}
			}, 2_000);
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const port = (server.address() as AddressInfo).port;
	const controller = new AbortController();
	try {
		const wrapped = makePatientFetch(REAL_FETCH, 10_000, 5);
		const pending = wrapped(`http://127.0.0.1:${port}/`, { method: "POST", body: "{}", signal: controller.signal });
		setTimeout(() => controller.abort(), 20);
		await assert.rejects(pending);
		assert.equal(hits, 1);
	} finally {
		if (slowTimer) clearTimeout(slowTimer);
		server.close();
		server.closeAllConnections?.();
	}
});

// ── session_start: fetch wrapper installation ──────────────────────────────

test("session_start: installs the wrapper once and survives /reload re-registration", async () => {
	const originalFetch = globalThis.fetch;
	try {
		const instance1 = createFakePi();
		turnbreakfix(instance1.pi);
		await firstHandler(instance1, "session_start")({}, { ui: { notify: () => {} } });

		const patched = globalThis.fetch;
		assert.notEqual(patched, originalFetch);
		assert.equal((patched as unknown as Record<string, unknown>)[PATCH_MARKER], true);
		assert.equal(typeof getStore().notify, "function");

		// /reload: a fresh extension instance re-runs session_start; the marker
		// guard must prevent double-wrapping.
		const instance2 = createFakePi();
		turnbreakfix(instance2.pi);
		await firstHandler(instance2, "session_start")({}, { ui: { notify: () => {} } });
		assert.equal(globalThis.fetch, patched);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("session_start: PI_TURNBREAKFIX_DISABLE=1 leaves fetch untouched", async () => {
	const originalFetch = globalThis.fetch;
	const savedEnv = process.env.PI_TURNBREAKFIX_DISABLE;
	process.env.PI_TURNBREAKFIX_DISABLE = "1";
	try {
		const instance = createFakePi();
		turnbreakfix(instance.pi);
		await firstHandler(instance, "session_start")({}, { ui: { notify: () => {} } });
		assert.equal(globalThis.fetch, originalFetch);
	} finally {
		if (savedEnv === undefined) delete process.env.PI_TURNBREAKFIX_DISABLE;
		else process.env.PI_TURNBREAKFIX_DISABLE = savedEnv;
		globalThis.fetch = originalFetch;
	}
});