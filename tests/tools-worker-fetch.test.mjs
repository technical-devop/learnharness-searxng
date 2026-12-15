import test from "node:test";
import assert from "node:assert/strict";
import {
	backend,
	internals,
	makeCtx,
	removeDir,
	startServer,
	tempDataDir,
} from "./helpers.mjs";

function emptyCatalog() {
	return { models: [], defaults: null, rolePins: {}, slots: {}, providers: [] };
}

function activateHarness(options = {}) {
	const dataDirectory = options.dataDirectory ?? tempDataDir();
	const harness = makeCtx({
		dataDirectory,
		catalog: options.catalog ?? emptyCatalog(),
		signal: options.signal,
	});
	backend.activate(harness.ctx);
	return { ...harness, dataDirectory };
}

function toolText(result) {
	assert.ok(result && Array.isArray(result.content));
	const part = result.content.find((entry) => entry.type === "text");
	assert.ok(part, "expected text content");
	return part.text;
}

test("registerTools targets exactly prober, teacher, and practice with teacher-only background tool", () => {
	const harness = activateHarness();
	try {
		assert.equal(harness.registrations.tools.length, 1);
		const contribution = harness.registrations.tools[0];
		assert.deepEqual(contribution.agents, ["prober", "teacher", "practice"]);

		for (const agent of ["prober", "practice"]) {
			const tools = contribution.create({ chatId: "c1", agent });
			assert.deepEqual(
				tools.map((tool) => tool.name),
				["searxng_search"],
			);
		}
		const teacherTools = contribution.create({ chatId: "c1", agent: "teacher" });
		assert.deepEqual(
			teacherTools.map((tool) => tool.name),
			["searxng_search", "searxng_research"],
		);
		const background = teacherTools[1];
		assert.equal(background.workerId, "research");
		assert.equal(background.parameters.required[0], "question");
		assert.equal(background.parameters.properties.question.minLength, 1);
		assert.equal(background.parameters.properties.question.maxLength, 2000);
		assert.equal(background.parameters.properties.context.maxLength, 4000);
		assert.equal(typeof background.prepare, "function");
		assert.equal(typeof background.format, "function");
		assert.equal(harness.registrations.backgroundTools.length >= 1, true);
	} finally {
		removeDir(harness.dataDirectory);
	}
});

test("registerInstructions targets all three agents with honest additive guidance", () => {
	const harness = activateHarness();
	try {
		assert.equal(harness.registrations.instructions.length, 1);
		const contribution = harness.registrations.instructions[0];
		assert.deepEqual(contribution.agents, ["teacher", "prober", "practice"]);
		assert.match(contribution.text, /searxng_search/);
		assert.match(contribution.text, /searxng_research/);
		assert.match(contribution.text, /built-in researcher cannot use SearXNG/i);
		assert.match(contribution.text, /cite their source URLs/i);
		assert.match(contribution.text, /not configured/i);
	} finally {
		removeDir(harness.dataDirectory);
	}
});

test("searxng_search returns not-configured text without throwing", async () => {
	const harness = activateHarness();
	try {
		const [tool] = harness.registrations.tools[0].create({
			chatId: "c1",
			agent: "teacher",
		});
		const result = await tool.execute(
			"call-1",
			{ query: "photosynthesis" },
			new AbortController().signal,
		);
		const text = toolText(result);
		assert.match(text, /not configured/i);
		assert.match(text, /Settings → Community plugins → SearXNG/);
		assert.equal(result.details.configured, false);
	} finally {
		removeDir(harness.dataDirectory);
	}
});

test("searxng_search returns JSON hits and structured details on success", async () => {
	const server = await startServer((req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				results: [
					{ title: "One", url: "https://example.com/1", content: "First snippet" },
					{ title: "Two", url: "https://example.com/2", content: "Second snippet" },
					{ title: "Three", url: "https://example.com/3", content: "Third snippet" },
				],
			}),
		);
	});
	const harness = activateHarness();
	try {
		harness.call("saveConfig", { endpoint: server.url });
		const [tool] = harness.registrations.tools[0].create({
			chatId: "c1",
			agent: "teacher",
		});
		const result = await tool.execute(
			"call-1",
			{ query: "web search", count: 2 },
			new AbortController().signal,
		);
		const parsed = JSON.parse(toolText(result));
		assert.deepEqual(parsed, [
			{ title: "One", url: "https://example.com/1", snippet: "First snippet" },
			{ title: "Two", url: "https://example.com/2", snippet: "Second snippet" },
		]);
		assert.deepEqual(result.details.results, parsed);
		assert.equal(result.details.hits.length, 2);
		assert.equal(result.details.query, "web search");
		const requestUrl = new URL(server.requests[0].url, server.url);
		assert.equal(requestUrl.searchParams.get("q"), "web search");
		assert.equal(requestUrl.searchParams.has("safesearch"), false);
	} finally {
		await server.close();
		removeDir(harness.dataDirectory);
	}
});

test("searxng_search returns sanitized failure text and honors aborted signals", async () => {
	const server = await startServer((req, res) => {
		res.writeHead(500, { "content-type": "text/plain" });
		res.end(`BODY-SECRET ${server.url}`);
	});
	const harness = activateHarness();
	try {
		harness.call("saveConfig", { endpoint: server.url });
		const [tool] = harness.registrations.tools[0].create({
			chatId: "c1",
			agent: "practice",
		});
		const result = await tool.execute(
			"call-1",
			{ query: "failure" },
			new AbortController().signal,
		);
		const text = toolText(result);
		assert.equal(text, "SearXNG search API 500");
		assert.equal(text.includes("BODY-SECRET"), false);
		assert.equal(text.includes("127.0.0.1"), false);
		assert.equal(result.details.error, text);

		const controller = new AbortController();
		controller.abort();
		const before = server.requests.length;
		const cancelled = await tool.execute(
			"call-2",
			{ query: "cancelled" },
			controller.signal,
		);
		assert.match(toolText(cancelled), /cancelled/i);
		assert.equal(server.requests.length, before);
	} finally {
		await server.close();
		removeDir(harness.dataDirectory);
	}
});

test("background research prepare prefers researcher role, then strong, then cheap, and validates options", async () => {
	const catalogState = {
		value: {
			...emptyCatalog(),
			rolePins: {
				researcher: {
					model: { provider: "p-research", id: "r-model" },
					thinkingLevel: "high",
				},
			},
			slots: {
				strong: { model: { provider: "p-strong", id: "s-model" } },
				cheap: { model: { provider: "p-cheap", id: "c-model" }, thinkingLevel: "low" },
			},
		},
	};
	const harness = activateHarness({ catalog: () => catalogState.value });
	try {
		const teacherTools = harness.registrations.tools[0].create({
			chatId: "c1",
			agent: "teacher",
		});
		const background = teacherTools[1];
		const context = { chatId: "c1", agent: "teacher" };

		let prepared = await background.prepare(
			{ question: "Why is the sky blue?", context: "Grade 8 science" },
			context,
		);
		assert.deepEqual(Object.keys(prepared).sort(), [
			"input",
			"maxTurns",
			"model",
			"prompt",
			"timeoutMs",
		]);
		assert.deepEqual(prepared.input, {
			question: "Why is the sky blue?",
			context: "Grade 8 science",
		});
		assert.match(prepared.prompt, /Why is the sky blue\?/);
		assert.match(prepared.prompt, /Grade 8 science/);
		assert.deepEqual(prepared.model, {
			provider: "p-research",
			id: "r-model",
			thinkingLevel: "high",
		});
		assert.equal(prepared.maxTurns, 16);
		assert.equal(prepared.timeoutMs, 300_000);
		assert.equal(Object.prototype.hasOwnProperty.call(prepared, "options"), false);
		assert.equal(
			Object.prototype.hasOwnProperty.call(prepared.model, "cacheRetention"),
			false,
		);

		catalogState.value = {
			...emptyCatalog(),
			rolePins: { researcher: null },
			slots: {
				strong: { model: { provider: "p-strong", id: "s-model" } },
				cheap: { model: { provider: "p-cheap", id: "c-model" }, thinkingLevel: "low" },
			},
		};
		prepared = await background.prepare({ question: "Strong fallback" }, context);
		assert.deepEqual(prepared.model, { provider: "p-strong", id: "s-model" });
		assert.deepEqual(prepared.input, { question: "Strong fallback" });

		catalogState.value = {
			...emptyCatalog(),
			rolePins: { researcher: null },
			slots: {
				strong: null,
				cheap: { model: { provider: "p-cheap", id: "c-model" }, thinkingLevel: "low" },
			},
		};
		prepared = await background.prepare({ question: "Cheap fallback" }, context);
		assert.deepEqual(prepared.model, {
			provider: "p-cheap",
			id: "c-model",
			thinkingLevel: "low",
		});

		catalogState.value = {
			...emptyCatalog(),
			rolePins: { researcher: null },
			slots: { strong: null, cheap: null },
		};
		await assert.rejects(
			() => background.prepare({ question: "No model" }, context),
			(error) => {
				assert.match(error.message, /researcher role/i);
				assert.match(error.message, /strong/i);
				assert.match(error.message, /cheap/i);
				return true;
			},
		);
	} finally {
		removeDir(harness.dataDirectory);
	}
});

test("background research format embeds success briefs and names failure status/error", async () => {
	const harness = activateHarness();
	try {
		const teacherTools = harness.registrations.tools[0].create({
			chatId: "c1",
			agent: "teacher",
		});
		const background = teacherTools[1];
		const context = { chatId: "c1", agent: "teacher" };

		const success = await background.format(
			{ id: "task-1", status: "succeeded", result: { brief: "A complete brief." } },
			context,
		);
		assert.match(success.text, /A complete brief\./);
		assert.deepEqual(success.data, { brief: "A complete brief." });

		const failure = await background.format(
			{
				id: "task-2",
				status: "failed",
				error: { code: "timeout", message: "Research timed out." },
			},
			context,
		);
		assert.match(failure.text, /failed/i);
		assert.match(failure.text, /Research timed out\./);
		assert.equal(failure.data.status, "failed");
		assert.equal(failure.data.error, "Research timed out.");

		const cancelled = await background.format(
			{
				id: "task-3",
				status: "cancelled",
				error: { code: "cancelled", message: "Cancelled by user." },
			},
			context,
		);
		assert.match(cancelled.text, /cancelled/i);
		assert.match(cancelled.text, /Cancelled by user\./);
	} finally {
		removeDir(harness.dataDirectory);
	}
});

test("research worker registers id, schema, validation, and fresh search+fetch tools", async () => {
	const server = await startServer((req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				results: [{ title: "Hit", url: "https://example.com/hit", content: "snippet" }],
			}),
		);
	});
	const harness = activateHarness();
	try {
		assert.equal(harness.registrations.workers.length, 1);
		const worker = harness.registrations.workers[0];
		assert.equal(worker.id, "research");
		assert.match(worker.instructions, /submit_result/);
		assert.match(worker.instructions, /\{"brief": "\.\.\."\}/);
		assert.match(worker.instructions, /Plain final text is not task completion/i);
		assert.match(worker.instructions, /Summary/);
		assert.match(worker.instructions, /Findings/);
		assert.match(worker.instructions, /Sources/);
		assert.match(worker.instructions, /Gaps/);
		assert.deepEqual(worker.resultSchema, {
			type: "object",
			properties: {
				brief: { type: "string", minLength: 1, maxLength: 30000 },
			},
			required: ["brief"],
			additionalProperties: false,
		});
		assert.doesNotThrow(() => worker.validateResult({ brief: "ok" }, {}));
		assert.throws(
			() => worker.validateResult({ brief: "   \n\t " }, {}),
			/non-whitespace/i,
		);
		assert.throws(() => worker.validateResult({}, {}), /non-whitespace/i);

		const workerContext = {
			taskId: "task-1",
			input: {},
			signal: new AbortController().signal,
		};
		const first = worker.tools(workerContext);
		const second = worker.tools(workerContext);
		assert.deepEqual(
			first.map((tool) => tool.name),
			["searxng_search", "web_fetch"],
		);
		assert.notEqual(first, second);
		assert.notEqual(first[0], second[0]);
		assert.notEqual(first[1], second[1]);

		// Reads config fresh: saved after the tools were created.
		harness.call("saveConfig", { endpoint: server.url });
		const searchTool = first[0];
		const result = await searchTool.execute(
			"call-1",
			{ query: "worker search" },
			new AbortController().signal,
		);
		const hits = JSON.parse(toolText(result));
		assert.equal(hits.length, 1);
		assert.equal(hits[0].url, "https://example.com/hit");
	} finally {
		await server.close();
		removeDir(harness.dataDirectory);
	}
});

test("worker search tool returns not-configured and failure text without throwing", async () => {
	const server = await startServer((req, res) => {
		res.writeHead(502, { "content-type": "text/plain" });
		res.end("WORKER-SECRET");
	});
	const harness = activateHarness();
	try {
		const worker = harness.registrations.workers[0];
		const workerContext = {
			taskId: "task-1",
			input: {},
			signal: new AbortController().signal,
		};
		const [searchTool] = worker.tools(workerContext);
		const notConfigured = await searchTool.execute(
			"call-1",
			{ query: "nothing" },
			new AbortController().signal,
		);
		assert.match(toolText(notConfigured), /not configured/i);

		harness.call("saveConfig", { endpoint: server.url });
		const failed = await searchTool.execute(
			"call-2",
			{ query: "failure" },
			new AbortController().signal,
		);
		const text = toolText(failed);
		assert.equal(text, "SearXNG search API 502");
		assert.equal(text.includes("WORKER-SECRET"), false);
	} finally {
		await server.close();
		removeDir(harness.dataDirectory);
	}
});

test("isPublicAddress classifies public and non-public IPv4/IPv6 addresses", () => {
	for (const address of [
		"8.8.8.8",
		"1.1.1.1",
		"93.184.216.34",
		"2606:4700:4700::1111",
		"2001:4860:4860::8888",
		"::ffff:8.8.8.8",
	]) {
		assert.equal(internals.isPublicAddress(address), true, `${address} should be public`);
	}
	for (const address of [
		"0.0.0.0",
		"10.0.0.1",
		"100.64.0.1",
		"127.0.0.1",
		"127.10.20.30",
		"169.254.169.254",
		"172.16.0.1",
		"172.31.255.255",
		"192.0.2.1",
		"192.168.1.1",
		"198.18.0.1",
		"198.51.100.1",
		"203.0.113.1",
		"224.0.0.1",
		"240.0.0.1",
		"255.255.255.255",
		"::",
		"::1",
		"fc00::1",
		"fd12:3456::1",
		"fe80::1",
		"ff02::1",
		"2001:db8::1",
		"::ffff:127.0.0.1",
		"::ffff:10.0.0.1",
		"[::1]",
		"not-an-ip",
		"",
	]) {
		assert.equal(internals.isPublicAddress(address), false, `${address} should be blocked`);
	}
});

test("validateFetchUrl accepts only http(s) URLs without credentials", () => {
	for (const url of ["http://example.com/page", "https://example.com/a?b=1"]) {
		const parsed = internals.validateFetchUrl(url);
		assert.equal(parsed instanceof URL, true);
	}
	for (const url of [
		"",
		"not a url",
		"file:///etc/passwd",
		"ftp://example.com/file",
		"data:text/plain,hello",
		"javascript:alert(1)",
		"http://user:pass@example.com/",
		42,
	]) {
		assert.throws(() => internals.validateFetchUrl(url));
	}
});

test("web_fetch tool blocks loopback and private literal URLs without connecting", async () => {
	const server = await startServer((req, res) => res.end("secret"));
	const harness = activateHarness();
	try {
		const worker = harness.registrations.workers[0];
		const workerContext = {
			taskId: "task-1",
			input: {},
			signal: new AbortController().signal,
		};
		const [, fetchTool] = worker.tools(workerContext);
		assert.equal(fetchTool.name, "web_fetch");
		for (const url of [
			`http://127.0.0.1:${server.port}/`,
			"http://10.0.0.1/",
			"http://172.16.0.1/",
			"http://192.168.1.1/",
			"http://169.254.169.254/latest/meta-data/",
			"http://100.64.0.1/",
			"http://[::1]/",
			"http://[::ffff:127.0.0.1]/",
			"file:///etc/passwd",
			"http://user:pass@example.com/",
		]) {
			const result = await fetchTool.execute(
				"call-1",
				{ url },
				new AbortController().signal,
			);
			const text = toolText(result);
			assert.ok(text.length > 0);
			assert.equal(result.details.error, text);
			if (url.startsWith("http://127.0.0.1") || url.startsWith("http://10.")) {
				assert.match(text, /private or local|Only http|valid/i);
			}
		}
		assert.equal(server.requests.length, 0);
	} finally {
		await server.close();
		removeDir(harness.dataDirectory);
	}
});

test("fetchPublicPage validates every resolved address and blocks redirects to private hosts", async () => {
	const server = await startServer((req, res) => {
		if (req.url === "/start") {
			res.writeHead(302, { location: "http://private.test/secret" });
			res.end("redirecting");
			return;
		}
		res.writeHead(200, { "content-type": "text/plain" });
		res.end("PUBLIC-SECRET");
	});
	try {
		let lookups = 0;
		await assert.rejects(
			() =>
				internals.fetchPublicPage(`http://public.test:${server.port}/start`, {
					timeoutMs: 2000,
					resolveHost: async (hostname) => {
						lookups += 1;
						if (hostname === "public.test") {
							return [{ address: "127.0.0.1", family: 4 }];
						}
						return [{ address: "10.0.0.1", family: 4 }];
					},
					isAllowedAddress: (address) => address !== "10.0.0.1",
				}),
			(error) => {
				assert.ok(error instanceof internals.FetchError);
				assert.match(error.message, /private or local/i);
				return true;
			},
		);
		assert.equal(lookups, 2);
		assert.equal(server.requests.length, 1);
		assert.equal(server.requests[0].url, "/start");

		// All resolved addresses are checked, not only the one selected for connection.
		await assert.rejects(
			() =>
				internals.fetchPublicPage(`http://multi.test:${server.port}/start`, {
					timeoutMs: 2000,
					resolveHost: async () => [
						{ address: "127.0.0.1", family: 4 },
						{ address: "10.0.0.1", family: 4 },
					],
					isAllowedAddress: (address) => address !== "10.0.0.1",
				}),
			/private or local/i,
		);
		assert.equal(server.requests.length, 1);
	} finally {
		await server.close();
	}
});

test("fetchPublicPage converts HTML, preserves title, and strips non-content elements", async () => {
	const server = await startServer((req, res) => {
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		res.end(
			[
				"<!doctype html><html><head>",
				"<title>Page &amp; Title</title>",
				"<style>.hidden{display:none}</style>",
				"<script>window.secret='SCRIPT-SECRET'</script>",
				"</head><body>",
				"<header>HEADER-SECRET</header>",
				"<nav>NAV-SECRET</nav>",
				"<main><h1>Hello &lt;World&gt;</h1>",
				"<p>Body&nbsp; text &amp; more</p>",
				"<ul><li>First</li><li>Second</li></ul>",
				"</main>",
				"<aside>ASIDE-SECRET</aside>",
				"<footer>FOOTER-SECRET</footer>",
				"</body></html>",
			].join(""),
		);
	});
	try {
		const result = await internals.fetchPublicPage(
			`http://example.test:${server.port}/article`,
			{
				timeoutMs: 2000,
				resolveHost: async () => [{ address: "127.0.0.1", family: 4 }],
				isAllowedAddress: () => true,
			},
		);
		assert.match(result.text, /^Title: Page & Title/);
		assert.match(result.text, /# Hello <World>/);
		assert.match(result.text, /Body text & more/);
		assert.match(result.text, /- First/);
		assert.match(result.text, /- Second/);
		for (const secret of [
			"SCRIPT-SECRET",
			"HEADER-SECRET",
			"NAV-SECRET",
			"ASIDE-SECRET",
			"FOOTER-SECRET",
			"display:none",
		]) {
			assert.equal(result.text.includes(secret), false, `leaked ${secret}`);
		}
		assert.equal(result.contentType, "text/html");
		assert.equal(result.truncated, false);
	} finally {
		await server.close();
	}
});

test("fetchPublicPage rejects PDFs and binary media without downloading, and caps output", async () => {
	const server = await startServer((req, res) => {
		res.writeHead(200, { "content-type": "text/plain" });
		res.end("x".repeat(50_000));
	});
	const fetchWithSeams = (url) =>
		internals.fetchPublicPage(url, {
			timeoutMs: 2000,
			resolveHost: async () => [{ address: "127.0.0.1", family: 4 }],
			isAllowedAddress: () => true,
		});
	try {
		// PDF path is refused before any request is made.
		await assert.rejects(
			() => fetchWithSeams(`http://example.test:${server.port}/document.pdf`),
			/PDF pages are not supported/i,
		);
		assert.equal(server.requests.length, 0);

		for (const contentType of [
			"application/pdf",
			"image/png",
			"audio/mpeg",
			"video/mp4",
			"application/zip",
			"application/octet-stream",
		]) {
			server.setHandler((req, res) => {
				res.writeHead(200, { "content-type": contentType });
				res.end("BINARY-SECRET");
			});
			await assert.rejects(
				() => fetchWithSeams(`http://example.test:${server.port}/file`),
				(error) => {
					assert.ok(error instanceof internals.FetchError);
					assert.match(error.message, /PDF pages are not supported|Unsupported content type/i);
					assert.equal(error.message.includes("BINARY-SECRET"), false);
					return true;
				},
			);
		}

		server.setHandler((req, res) => {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("x".repeat(50_000));
		});
		const result = await fetchWithSeams(`http://example.test:${server.port}/long`);
		assert.equal(result.truncated, true);
		assert.ok(result.text.length <= 40_000);
		assert.match(result.text, /\[Content truncated\]$/);

		const tool = internals.createWebFetchTool(
			{
				signal: new AbortController().signal,
			},
			{ signal: new AbortController().signal },
			{
				timeoutMs: 2000,
				resolveHost: async () => [{ address: "127.0.0.1", family: 4 }],
				isAllowedAddress: () => true,
			},
		);
		server.setHandler((req, res) => {
			res.writeHead(200, { "content-type": "text/html" });
			res.end("<html><head><title>Fetched</title></head><body><p>Tool body</p></body></html>");
		});
		const toolResult = await tool.execute(
			"call-1",
			{ url: `http://example.test:${server.port}/page` },
			new AbortController().signal,
		);
		assert.match(toolText(toolResult), /Title: Fetched/);
		assert.match(toolText(toolResult), /Tool body/);
		assert.equal(toolResult.details.status, 200);
	} finally {
		await server.close();
	}
});

test("fetchPublicPage times out stalled responses with a sanitized message", async () => {
	const server = await startServer((req, res) => {
		res.writeHead(200, { "content-type": "text/plain" });
		res.write("partial");
	});
	try {
		await assert.rejects(
			() =>
				internals.fetchPublicPage(
					`http://example.test:${server.port}/stall`,
					{
						timeoutMs: 80,
						resolveHost: async () => [{ address: "127.0.0.1", family: 4 }],
						isAllowedAddress: () => true,
					},
				),
			(error) => {
				assert.ok(error instanceof internals.FetchError);
				assert.match(error.message, /timed out/i);
				assert.doesNotMatch(error.message, /127\.0\.0\.1/);
				return true;
			},
		);
	} finally {
		await server.close();
	}
});
