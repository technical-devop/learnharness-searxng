import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
	backend,
	internals,
	makeCtx,
	removeDir,
	startServer,
	tempDataDir,
} from "./helpers.mjs";

test("normalizeEndpoint accepts and normalizes valid HTTP(S) base URLs", () => {
	assert.equal(internals.normalizeEndpoint("  http://example.com  "), "http://example.com");
	assert.equal(internals.normalizeEndpoint("https://example.com/"), "https://example.com");
	assert.equal(
		internals.normalizeEndpoint("http://Example.COM:8080/searx///"),
		"http://example.com:8080/searx",
	);
	assert.equal(internals.normalizeEndpoint("https://example.com/a/b/"), "https://example.com/a/b");
	// Admin-configured private, LAN, and tailnet hosts are allowed.
	assert.equal(internals.normalizeEndpoint("http://127.0.0.1:8888"), "http://127.0.0.1:8888");
	assert.equal(internals.normalizeEndpoint("http://192.168.1.5:8080/searx/"), "http://192.168.1.5:8080/searx");
	assert.equal(internals.normalizeEndpoint("http://100.64.1.2/"), "http://100.64.1.2");
	assert.equal(internals.normalizeEndpoint("http://[::1]:8888/"), "http://[::1]:8888");
});

test("normalizeEndpoint rejects empty, non-HTTP, credentialed, query, and fragment inputs", () => {
	for (const value of [
		"",
		"   ",
		"not a url",
		"ftp://example.com/",
		"file:///etc/passwd",
		"http://user@example.com/",
		"http://user:pass@example.com/",
		"http://example.com/?q=1",
		"http://example.com/#frag",
		"/relative/path",
		null,
		42,
	]) {
		assert.equal(internals.normalizeEndpoint(value), null, `expected null for ${String(value)}`);
	}
});

test("validateEndpointInput explains endpoint rules", () => {
	assert.deepEqual(internals.validateEndpointInput("   "), { endpoint: "" });
	assert.equal(internals.validateEndpointInput("http://example.com/x/").endpoint, "http://example.com/x");
	const cases = [
		["ftp://example.com", /endpoint/i, /http/i],
		["http://user:pass@example.com", /endpoint/i, /credentials/i],
		["http://example.com/?a=1", /endpoint/i, /query string or fragment/i],
		["http://example.com/#x", /endpoint/i, /query string or fragment/i],
		["not a url", /endpoint/i, /valid/i],
	];
	for (const [value, ...patterns] of cases) {
		const result = internals.validateEndpointInput(value);
		assert.ok(result.error, `expected error for ${value}`);
		for (const pattern of patterns) assert.match(result.error, pattern);
	}
});

test("config get/save persists atomically, reads fresh, and clears on empty input", () => {
	const dataDirectory = tempDataDir();
	try {
		const harness = makeCtx({ dataDirectory });
		backend.activate(harness.ctx);
		assert.deepEqual(harness.call("getConfig"), { endpoint: "" });

		const saved = harness.call("saveConfig", {
			endpoint: "  http://127.0.0.1:8888/searx///  ",
		});
		assert.deepEqual(saved, { endpoint: "http://127.0.0.1:8888/searx" });
		const configPath = path.join(dataDirectory, "config.json");
		assert.equal(fs.existsSync(configPath), true);
		assert.deepEqual(JSON.parse(fs.readFileSync(configPath, "utf8")), {
			endpoint: "http://127.0.0.1:8888/searx",
		});
		assert.deepEqual(
			fs.readdirSync(dataDirectory).filter((name) => name.endsWith(".tmp")),
			[],
		);
		assert.deepEqual(harness.call("getConfig"), {
			endpoint: "http://127.0.0.1:8888/searx",
		});

		// A fresh read observes external edits.
		fs.writeFileSync(configPath, JSON.stringify({ endpoint: "http://localhost:9999/" }));
		assert.deepEqual(harness.call("getConfig"), {
			endpoint: "http://localhost:9999",
		});

		assert.deepEqual(harness.call("saveConfig", { endpoint: "" }), { endpoint: "" });
		assert.deepEqual(harness.call("getConfig"), { endpoint: "" });
		assert.deepEqual(JSON.parse(fs.readFileSync(configPath, "utf8")), { endpoint: "" });
	} finally {
		removeDir(dataDirectory);
	}
});

test("saveConfig rejects invalid input with endpoint error messages", () => {
	const dataDirectory = tempDataDir();
	try {
		const harness = makeCtx({ dataDirectory });
		backend.activate(harness.ctx);
		for (const input of [
			undefined,
			null,
			{},
			{ endpoint: 123 },
			{ endpoint: "ftp://example.com" },
			{ endpoint: "http://user:pass@example.com" },
			{ endpoint: "http://example.com/?a=1" },
			{ endpoint: "http://example.com/#frag" },
		]) {
			assert.throws(
				() => harness.call("saveConfig", input),
				(error) => /endpoint/i.test(error.message),
			);
		}
		assert.equal(fs.existsSync(path.join(dataDirectory, "config.json")), false);
	} finally {
		removeDir(dataDirectory);
	}
});

test("config refuses corrupt and newer-format files honestly", async () => {
	const dataDirectory = tempDataDir();
	try {
		const harness = makeCtx({ dataDirectory });
		backend.activate(harness.ctx);
		const configPath = path.join(dataDirectory, "config.json");

		fs.writeFileSync(configPath, "{not json");
		assert.throws(
			() => harness.call("getConfig"),
			/corrupt/i,
		);
		assert.throws(
			() => harness.call("saveConfig", { endpoint: "http://example.com" }),
			/corrupt/i,
		);
		const corruptTest = await harness.call("testConnection");
		assert.equal(corruptTest.ok, false);
		assert.match(corruptTest.error, /corrupt/i);

		fs.writeFileSync(
			configPath,
			JSON.stringify({ version: 2, endpoint: "http://example.com" }),
		);
		assert.throws(
			() => harness.call("getConfig"),
			/newer format/i,
		);
		assert.throws(
			() => harness.call("saveConfig", { endpoint: "http://example.com" }),
			/newer format/i,
		);
		const newerTest = await harness.call("testConnection");
		assert.equal(newerTest.ok, false);
		assert.match(newerTest.error, /newer format/i);
	} finally {
		removeDir(dataDirectory);
	}
});

test("testConnection reports missing endpoint, success, and sanitized failure", async () => {
	const dataDirectory = tempDataDir();
	try {
		const harness = makeCtx({ dataDirectory });
		backend.activate(harness.ctx);
		assert.deepEqual(await harness.call("testConnection"), {
			ok: false,
			error: "Set a SearXNG endpoint URL first.",
		});

		const server = await startServer((req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ results: [] }));
		});
		try {
			harness.call("saveConfig", { endpoint: `${server.url}/searx` });
			assert.deepEqual(await harness.call("testConnection"), { ok: true });
			assert.equal(server.requests.length, 1);
			const requestUrl = new URL(server.requests[0].url, server.url);
			assert.equal(requestUrl.pathname, "/searx/search");
			assert.equal(requestUrl.searchParams.get("q"), "connection test");
			assert.equal(requestUrl.searchParams.get("format"), "json");
			assert.equal(requestUrl.searchParams.get("pageno"), "1");
			assert.equal(requestUrl.searchParams.has("safesearch"), false);
			assert.match(server.requests[0].headers.accept, /application\/json/);

			server.setHandler((req, res) => {
				res.writeHead(500, { "content-type": "text/plain" });
				res.end(`SECRET-BODY endpoint=${server.url}`);
			});
			const failure = await harness.call("testConnection");
			assert.equal(failure.ok, false);
			assert.equal(failure.error, "SearXNG search API 500");
			assert.doesNotMatch(failure.error, /SECRET-BODY/);
			assert.doesNotMatch(failure.error, /127\.0\.0\.1/);
		} finally {
			await server.close();
		}

		// Closed port failure is sanitized.
		const temporary = await startServer((req, res) => res.end("{}"));
		const closedPort = temporary.port;
		await temporary.close();
		harness.call("saveConfig", { endpoint: `http://127.0.0.1:${closedPort}` });
		const unreachable = await harness.call("testConnection");
		assert.equal(unreachable.ok, false);
		assert.equal(unreachable.error, "SearXNG search API request failed");
		assert.doesNotMatch(unreachable.error, /127\.0\.0\.1/);
		assert.doesNotMatch(unreachable.error, new RegExp(String(closedPort)));
	} finally {
		removeDir(dataDirectory);
	}
});

test("SearXNG adapter maps bounded results and sends no safesearch parameter", async () => {
	const server = await startServer((req, res) => {
		const results = [];
		for (let i = 0; i < 25; i += 1) {
			results.push({
				title: `Result ${i}`,
				url: `https://example.com/page/${i}`,
				content: `Snippet   ${i}\nline`,
			});
		}
		results[0] = {
			title: "T".repeat(400),
			url: "https://example.com/long-title",
			content: "  spaced\n\nout\t snippet  ",
		};
		results[1] = {
			url: "https://example.com/no-title",
			content: 123,
		};
		results.push({
			title: "Too long URL",
			url: `https://example.com/${"a".repeat(2049)}`,
			content: "drop me",
		});
		results.push({ title: "No URL", content: "drop me" });
		results.push({ title: "JS URL", url: "javascript:alert(1)", content: "drop me" });
		results.push({ title: "FTP URL", url: "ftp://example.com/file", content: "drop me" });
		results.push({ title: "Bad URL", url: "not a url", content: "drop me" });
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ results }));
	});
	try {
		const endpoint = `${server.url}/searx/`;
		const hits = await internals.searchSearxng({
			endpoint,
			query: "test query",
			count: 50,
		});
		assert.equal(hits.length, 20);
		assert.equal(hits[0].title.length, 300);
		assert.equal(hits[0].snippet, "spaced out snippet");
		assert.equal(hits[1].title, "https://example.com/no-title");
		assert.equal(hits[1].snippet, "");
		assert.equal(
			hits.some((hit) => hit.url.includes("a".repeat(2049))),
			false,
		);
		assert.equal(
			hits.some((hit) => hit.url.startsWith("javascript:") || hit.url.startsWith("ftp:")),
			false,
		);

		const requestUrl = new URL(server.requests[0].url, server.url);
		assert.equal(requestUrl.pathname, "/searx/search");
		assert.equal(requestUrl.searchParams.get("q"), "test query");
		assert.equal(requestUrl.searchParams.get("format"), "json");
		assert.equal(requestUrl.searchParams.get("pageno"), "1");
		assert.equal(requestUrl.searchParams.has("safesearch"), false);
		assert.match(server.requests[0].headers.accept, /application\/json/);

		const limited = await internals.searchSearxng({
			endpoint,
			query: "limit",
			count: 3,
		});
		assert.equal(limited.length, 3);
	} finally {
		await server.close();
	}
});

test("SearXNG adapter respects per-call result limits and aggregate cap", async () => {
	const server = await startServer((req, res) => {
		const results = Array.from({ length: 25 }, (_, i) => ({
			title: "t".repeat(300),
			url: `https://example.com/${i}/${"u".repeat(2000)}`,
			content: "s".repeat(400),
		}));
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ results }));
	});
	try {
		const hits = await internals.searchSearxng({
			endpoint: server.url,
			query: "aggregate",
			count: 20,
		});
		const aggregate = hits.reduce(
			(sum, hit) => sum + hit.title.length + hit.url.length + hit.snippet.length,
			0,
		);
		assert.ok(aggregate <= 32 * 1024);
		assert.ok(hits.length < 20);
	} finally {
		await server.close();
	}
});

test("SearXNG adapter refuses redirects, non-OK status, oversized bodies, and bad JSON/shape", async () => {
	const server = await startServer((req, res) => res.end());
	try {
		const endpoint = `http://127.0.0.1:${server.port}/secret-base`;
		const expectSafeReject = async (setup, pattern, forbidden = []) => {
			server.setHandler(setup);
			await assert.rejects(
				() =>
					internals.searchSearxng({
						endpoint,
						query: "q",
						count: 1,
						timeoutMs: 2000,
					}),
				(error) => {
					assert.ok(error instanceof internals.SearxngError);
					assert.match(error.message, pattern);
					for (const text of forbidden) {
						assert.equal(error.message.includes(text), false, `leaked ${text}`);
					}
					return true;
				},
			);
		};

		await expectSafeReject(
			(req, res) => {
				res.writeHead(302, {
					location: "http://127.0.0.1/other",
					"content-type": "text/plain",
				});
				res.end("SECRET-REDIRECT-BODY");
			},
			/302.*redirects are not followed/,
			["SECRET-REDIRECT-BODY", endpoint, "127.0.0.1"],
		);

		await expectSafeReject(
			(req, res) => {
				res.writeHead(503, { "content-type": "text/plain" });
				res.end(`SECRET-STATUS-BODY ${endpoint}`);
			},
			/503/,
			["SECRET-STATUS-BODY", endpoint, "127.0.0.1"],
		);

		await expectSafeReject(
			(req, res) => {
				res.writeHead(200, {
					"content-type": "application/json",
					"content-length": String(3 * 1024 * 1024),
				});
				res.end("x".repeat(3 * 1024 * 1024));
			},
			/too large/,
			[server.url, "xxxx"],
		);

		await expectSafeReject(
			(req, res) => {
				res.writeHead(200, { "content-type": "application/json" });
				const chunk = "y".repeat(1024 * 1024);
				res.write(chunk);
				res.write(chunk);
				res.write(chunk);
				res.end();
			},
			/too large/,
			[server.url, "yyyy"],
		);

		await expectSafeReject(
			(req, res) => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end("not-json-SECRET");
			},
			/invalid response/,
			["SECRET", endpoint],
		);

		await expectSafeReject(
			(req, res) => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ results: "not-an-array" }));
			},
			/invalid response/,
			["not-an-array", endpoint],
		);
	} finally {
		await server.close();
	}
});

test("SearXNG adapter propagates cancellation and timeout with sanitized messages", async () => {
	const server = await startServer((req, res) => {
		// Hold the response open.
		res.writeHead(200, { "content-type": "application/json" });
		res.write('{"results":[');
	});
	try {
		const controller = new AbortController();
		const started = Date.now();
		const pending = internals.searchSearxng({
			endpoint: server.url,
			query: "slow",
			count: 1,
			signals: [controller.signal],
			timeoutMs: 5000,
		});
		setTimeout(() => controller.abort(), 40);
		await assert.rejects(pending, (error) => {
			assert.ok(error instanceof internals.SearxngError);
			assert.match(error.message, /cancelled/i);
			assert.doesNotMatch(error.message, /127\.0\.0\.1/);
			return true;
		});
		assert.ok(Date.now() - started < 2000);

		await assert.rejects(
			() =>
				internals.searchSearxng({
					endpoint: server.url,
					query: "timeout",
					count: 1,
					timeoutMs: 80,
				}),
			(error) => {
				assert.ok(error instanceof internals.SearxngError);
				assert.match(error.message, /timed out/i);
				return true;
			},
		);
	} finally {
		await server.close();
	}
});

test("SearXNG adapter rejects invalid endpoints without echoing them", async () => {
	await assert.rejects(
		() =>
			internals.searchSearxng({
				endpoint: "ftp://user:secret@example.com/?token=abc",
				query: "q",
				count: 1,
			}),
		(error) => {
			assert.ok(error instanceof internals.SearxngError);
			assert.equal(error.message, "SearXNG search API has an invalid endpoint");
			assert.doesNotMatch(error.message, /secret|token|example/);
			return true;
		},
	);
});
