const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const http = require("node:http");
const https = require("node:https");
const dns = require("node:dns");
const { BlockList, isIP } = require("node:net");

const SEARXNG_TIMEOUT_MS = 30_000;
const MAX_SEARXNG_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_SEARXNG_RESULTS = 20;
const MAX_SEARCH_TITLE_CHARS = 300;
const MAX_SEARCH_URL_CHARS = 2_048;
const MAX_SEARXNG_AGGREGATE_CHARS = 32 * 1024;

const FETCH_TIMEOUT_MS = 30_000;
const MAX_FETCH_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_FETCH_OUTPUT_CHARS = 40_000;
const MAX_FETCH_REDIRECTS = 5;
const FETCH_TRUNCATION_MARKER = "\n\n[Content truncated]";

class SearxngError extends Error {
	constructor(message) {
		super(message);
		this.name = "SearxngError";
		this.safe = true;
	}
}

class ConfigError extends Error {
	constructor(message) {
		super(message);
		this.name = "ConfigError";
		this.safe = true;
	}
}

class FetchError extends Error {
	constructor(message) {
		super(message);
		this.name = "FetchError";
		this.safe = true;
	}
}

function normalizeEndpoint(value) {
	if (typeof value !== "string") return null;
	const raw = value.trim();
	if (!raw) return null;
	let url;
	try {
		url = new URL(raw);
	} catch {
		return null;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return null;
	if (url.username || url.password) return null;
	if (url.search || url.hash) return null;
	return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

function validateEndpointInput(value) {
	if (typeof value !== "string") return { error: "The endpoint must be a string URL." };
	const raw = value.trim();
	if (!raw) return { endpoint: "" };
	let url;
	try {
		url = new URL(raw);
	} catch {
		return { error: "The endpoint must be a valid http:// or https:// URL." };
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		return { error: "The endpoint must use http:// or https://." };
	}
	if (url.username || url.password) {
		return { error: "The endpoint must not include credentials (username or password)." };
	}
	if (url.search || url.hash) {
		return { error: "The endpoint must not include a query string or fragment." };
	}
	return { endpoint: `${url.origin}${url.pathname.replace(/\/+$/, "")}` };
}

function parseConfigObject(text) {
	let data;
	try {
		data = JSON.parse(text);
	} catch {
		throw new ConfigError("SearXNG plugin config file is corrupt (invalid JSON).");
	}
	if (!data || typeof data !== "object" || Array.isArray(data)) {
		throw new ConfigError("SearXNG plugin config file is corrupt (expected an object).");
	}
	if (Object.prototype.hasOwnProperty.call(data, "version")) {
		const version = data.version;
		if (typeof version === "number" && Number.isFinite(version) && version > 1) {
			throw new ConfigError(`SearXNG plugin config file uses a newer format (version ${version}) than this plugin supports.`);
		}
		if (version !== 1) {
			throw new ConfigError("SearXNG plugin config file is corrupt (unsupported version).");
		}
	}
	if (!Object.prototype.hasOwnProperty.call(data, "endpoint")) return { endpoint: "" };
	if (typeof data.endpoint !== "string") {
		throw new ConfigError("SearXNG plugin config file is corrupt (endpoint must be a string).");
	}
	return { endpoint: data.endpoint };
}

function createConfigStore(dataDirectory) {
	const file = path.join(dataDirectory, "config.json");

	function readEndpoint() {
		let text;
		try {
			text = fs.readFileSync(file, "utf8");
		} catch (error) {
			if (error && error.code === "ENOENT") return "";
			throw new ConfigError("SearXNG plugin config file could not be read.");
		}
		const parsed = parseConfigObject(text);
		if (!parsed.endpoint) return "";
		const normalized = normalizeEndpoint(parsed.endpoint);
		if (!normalized) {
			throw new ConfigError("SearXNG plugin config file contains an invalid endpoint.");
		}
		return normalized;
	}

	function saveEndpoint(endpoint) {
		readEndpoint();
		const content = `${JSON.stringify({ endpoint }, null, 2)}\n`;
		try {
			fs.mkdirSync(dataDirectory, { recursive: true });
		} catch {
			throw new ConfigError("Could not save the SearXNG endpoint configuration.");
		}
		const temp = path.join(
			dataDirectory,
			`.config-${process.pid}-${crypto.randomUUID()}.tmp`,
		);
		try {
			fs.writeFileSync(temp, content, { encoding: "utf8", mode: 0o600 });
			fs.renameSync(temp, file);
		} catch {
			try {
				fs.unlinkSync(temp);
			} catch {
				/* temp file may not exist */
			}
			throw new ConfigError("Could not save the SearXNG endpoint configuration.");
		}
	}

	return { file, readEndpoint, saveEndpoint };
}

function cancelResponseBody(response) {
	try {
		const cancellation = response.body?.cancel();
		void cancellation?.catch(() => {});
	} catch {
		/* already consumed or closed */
	}
}

async function readBoundedText(response, maxBytes, label) {
	const declaredHeader = response.headers.get("content-length");
	const declared = Number(declaredHeader ?? 0);
	if (Number.isFinite(declared) && declared > maxBytes) {
		cancelResponseBody(response);
		throw new SearxngError(`${label} search API response is too large`);
	}
	const reader = response.body?.getReader();
	if (!reader) return "";
	const chunks = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				try {
					const cancellation = reader.cancel();
					void cancellation.catch(() => {});
				} catch {
					/* already closed */
				}
				throw new SearxngError(`${label} search API response is too large`);
			}
			chunks.push(value);
		}
	} catch (error) {
		try {
			const cancellation = reader.cancel();
			void cancellation.catch(() => {});
		} catch {
			/* already closed */
		}
		throw error;
	}
	const merged = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(merged);
}

function combineSignals(signals) {
	const list = signals.filter(
		(signal) => signal && typeof signal.aborted === "boolean",
	);
	if (list.length === 0) return undefined;
	if (list.length === 1) return list[0];
	if (typeof AbortSignal.any === "function") return AbortSignal.any(list);
	const controller = new AbortController();
	for (const signal of list) {
		if (signal.aborted) {
			controller.abort(signal.reason);
			break;
		}
		signal.addEventListener("abort", () => controller.abort(signal.reason), {
			once: true,
		});
	}
	return controller.signal;
}

function buildSearxngSearchUrl(endpoint, query) {
	const normalized = normalizeEndpoint(endpoint);
	if (!normalized) {
		throw new SearxngError("SearXNG search API has an invalid endpoint");
	}
	const base = new URL(normalized);
	const basePath = base.pathname.replace(/\/+$/, "");
	const url = new URL(`${base.origin}${basePath}/search`);
	url.searchParams.set("q", query);
	url.searchParams.set("format", "json");
	url.searchParams.set("pageno", "1");
	return url.toString();
}

function mapSearxngRow(title, url, content) {
	if (typeof url !== "string" || url.length > MAX_SEARCH_URL_CHARS) return [];
	if (!url.trim()) return [];
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return [];
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return [];
	const safeTitle = typeof title === "string" && title ? title : url;
	const safeSnippet =
		typeof content === "string"
			? content.replace(/\s+/g, " ").trim().slice(0, 500)
			: "";
	return [
		{
			title: safeTitle.slice(0, MAX_SEARCH_TITLE_CHARS),
			url,
			snippet: safeSnippet,
		},
	];
}

function mapSearxngResults(results, count) {
	const numeric = Number.isFinite(count) ? count : 5;
	const limit = Math.min(
		MAX_SEARXNG_RESULTS,
		Math.max(1, Math.floor(numeric)),
	);
	const hits = [];
	let aggregate = 0;
	for (const result of results) {
		if (hits.length >= limit) break;
		if (!result || typeof result !== "object") continue;
		const row = result;
		const [hit] = mapSearxngRow(row.title, row.url, row.content);
		if (!hit) continue;
		const size = hit.title.length + hit.url.length + hit.snippet.length;
		if (aggregate + size > MAX_SEARXNG_AGGREGATE_CHARS) break;
		aggregate += size;
		hits.push(hit);
	}
	return hits;
}

async function searchSearxng({
	endpoint,
	query,
	count = 5,
	signals = [],
	timeoutMs = SEARXNG_TIMEOUT_MS,
	fetchFn = globalThis.fetch,
}) {
	const url = buildSearxngSearchUrl(endpoint, query);
	const callerSignals = signals.filter(
		(signal) => signal && typeof signal.aborted === "boolean",
	);
	if (callerSignals.some((signal) => signal.aborted)) {
		throw new SearxngError("SearXNG search was cancelled");
	}
	const timeoutSignal = AbortSignal.timeout(Math.max(1, timeoutMs));
	const combined = combineSignals([...callerSignals, timeoutSignal]);
	const abortFailure = () => {
		if (callerSignals.some((signal) => signal.aborted)) {
			return new SearxngError("SearXNG search was cancelled");
		}
		if (timeoutSignal.aborted) {
			return new SearxngError("SearXNG search API request timed out");
		}
		return null;
	};
	let response;
	try {
		response = await fetchFn(url, {
			headers: { accept: "application/json" },
			redirect: "manual",
			signal: combined,
		});
	} catch {
		throw abortFailure() ?? new SearxngError("SearXNG search API request failed");
	}
	if (!response) {
		throw new SearxngError("SearXNG search API request failed");
	}
	if (!response.ok) {
		cancelResponseBody(response);
		if (response.status >= 300 && response.status < 400) {
			throw new SearxngError(
				`SearXNG search API ${response.status}: redirects are not followed`,
			);
		}
		throw new SearxngError(`SearXNG search API ${response.status}`);
	}
	let text;
	try {
		text = await readBoundedText(
			response,
			MAX_SEARXNG_RESPONSE_BYTES,
			"SearXNG",
		);
	} catch (error) {
		if (error instanceof SearxngError) throw error;
		throw (
			abortFailure() ??
			new SearxngError("SearXNG search API response could not be read")
		);
	}
	let data;
	try {
		data = JSON.parse(text);
	} catch {
		throw new SearxngError("SearXNG search API returned an invalid response");
	}
	if (
		!data ||
		typeof data !== "object" ||
		Array.isArray(data) ||
		!Array.isArray(data.results)
	) {
		throw new SearxngError("SearXNG search API returned an invalid response");
	}
	return mapSearxngResults(data.results, count);
}

const NOT_CONFIGURED_TEXT =
	"SearXNG is not configured. Set the SearXNG endpoint in Settings → Community plugins → SearXNG before searching.";

function safeErrorMessage(error, fallback) {
	if (error instanceof SearxngError || error instanceof ConfigError) {
		return error.message;
	}
	return fallback;
}

function toolResult(text, details) {
	return {
		content: [{ type: "text", text }],
		...(details !== undefined ? { details } : {}),
	};
}

function normalizeSearchCount(value) {
	if (value === undefined || value === null) return 5;
	const numeric = Number(value);
	if (!Number.isFinite(numeric)) return 5;
	return Math.min(10, Math.max(1, Math.floor(numeric)));
}

function createSearxngSearchTool(ctx, configStore) {
	return {
		name: "searxng_search",
		label: "SearXNG search",
		description:
			"Search the web with the configured SearXNG instance. Call once per search; returns a JSON array of {title, url, snippet} results.",
		parameters: {
			type: "object",
			properties: {
				query: { type: "string", minLength: 1, maxLength: 2000 },
				count: { type: "integer", minimum: 1, maximum: 10 },
			},
			required: ["query"],
			additionalProperties: false,
		},
		async execute(_toolCallId, input, signal) {
			const signals = [ctx.signal, signal].filter(Boolean);
			try {
				if (signals.some((item) => item.aborted)) {
					throw new SearxngError("SearXNG search was cancelled");
				}
				const rawQuery = input && typeof input.query === "string" ? input.query : "";
				const query = rawQuery.trim();
				if (!query) {
					return toolResult("SearXNG search requires a non-empty query string.");
				}
				const count = normalizeSearchCount(input && input.count);
				let endpoint;
				try {
					endpoint = configStore.readEndpoint();
				} catch (error) {
					const message = safeErrorMessage(
						error,
						"SearXNG plugin config file could not be read.",
					);
					return toolResult(`SearXNG search is unavailable: ${message}`, {
						error: message,
						configured: false,
					});
				}
				if (!endpoint) {
					return toolResult(NOT_CONFIGURED_TEXT, { configured: false });
				}
				const hits = await searchSearxng({
					endpoint,
					query,
					count,
					signals,
				});
				if (signals.some((item) => item.aborted)) {
					throw new SearxngError("SearXNG search was cancelled");
				}
				return toolResult(JSON.stringify(hits), {
					query,
					count: hits.length,
					results: hits,
					hits,
				});
			} catch (error) {
				const message = safeErrorMessage(error, "SearXNG search failed");
				return toolResult(message, { error: message });
			}
		},
	};
}

function createSearxngSearchToolWithSignals(ctx, configStore, extraSignals) {
	const base = createSearxngSearchTool(ctx, configStore);
	return {
		...base,
		async execute(toolCallId, input, signal) {
			const original = [ctx.signal, signal, ...extraSignals].filter(Boolean);
			const combined = combineSignals(original);
			return base.execute.call(this, toolCallId, input, combined ? combined : signal);
		},
	};
}

// ---------------------------------------------------------------------------
// Public-address-only fetch tool (model-chosen URLs)
// ---------------------------------------------------------------------------

const NON_PUBLIC = new BlockList();
for (const [network, prefix] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.88.99.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4],
	["240.0.0.0", 4],
]) {
	NON_PUBLIC.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
	["::", 128],
	["::1", 128],
	["64:ff9b::", 96],
	["64:ff9b:1::", 48],
	["100::", 64],
	["2001:db8::", 32],
	["2002::", 16],
	["fc00::", 7],
	["fe80::", 10],
	["ff00::", 8],
]) {
	NON_PUBLIC.addSubnet(network, prefix, "ipv6");
}

function isPublicAddress(address) {
	if (typeof address !== "string") return false;
	const unbracketed = address.replace(/^\[|\]$/g, "");
	const mapped = unbracketed.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i)?.[1];
	const ip = mapped ?? unbracketed;
	const family = isIP(ip);
	if (family === 4) return !NON_PUBLIC.check(ip, "ipv4");
	if (family === 6) return !NON_PUBLIC.check(ip, "ipv6");
	return false;
}

function defaultResolveHost(hostname) {
	return dns.promises.lookup(hostname, { all: true, verbatim: true });
}

function validateFetchUrl(value) {
	if (typeof value !== "string") throw new FetchError("Invalid fetch URL.");
	const raw = value.trim();
	if (!raw) throw new FetchError("Invalid fetch URL.");
	let url;
	try {
		url = new URL(raw);
	} catch {
		throw new FetchError("Invalid fetch URL.");
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new FetchError("Only http:// and https:// URLs can be fetched.");
	}
	if (url.username || url.password) {
		throw new FetchError("URLs with credentials are not allowed.");
	}
	return url;
}

function stripBrackets(hostname) {
	return hostname.replace(/^\[|\]$/g, "");
}

async function resolveAndValidateHost(
	hostname,
	resolveHost,
	isAllowedAddress,
) {
	const bare = stripBrackets(hostname);
	const literalFamily = isIP(bare);
	let addresses;
	if (literalFamily === 4 || literalFamily === 6) {
		addresses = [{ address: bare, family: literalFamily }];
	} else {
		try {
			addresses = await resolveHost(bare);
		} catch {
			throw new FetchError("Could not resolve the page host.");
		}
	}
	if (!Array.isArray(addresses) || addresses.length === 0) {
		throw new FetchError("Could not resolve the page host.");
	}
	const normalized = [];
	for (const entry of addresses) {
		const address =
			typeof entry === "string" ? entry : entry && typeof entry.address === "string" ? entry.address : "";
		const family =
			entry && typeof entry === "object" && (entry.family === 4 || entry.family === 6)
				? entry.family
				: isIP(stripBrackets(address));
		if (!address || (family !== 4 && family !== 6)) {
			throw new FetchError("Could not resolve the page host.");
		}
		if (!isAllowedAddress(address)) {
			throw new FetchError("Refusing to fetch a private or local address.");
		}
		normalized.push({ address: stripBrackets(address), family });
	}
	return normalized;
}

function requestOnce(url, validated, { signal, isAllowedAddress }) {
	return new Promise((resolve, reject) => {
		let settled = false;
		let request;
		const fail = (error) => {
			if (settled) return;
			settled = true;
			try {
				request?.destroy();
			} catch {
				/* ignore */
			}
			reject(error);
		};
		const succeed = (response) => {
			if (settled) return;
			const peer = response.socket && response.socket.remoteAddress;
			if (!peer || !isAllowedAddress(peer)) {
				try {
					response.resume();
					response.destroy();
				} catch {
					/* ignore */
				}
				fail(new FetchError("Refusing to fetch a private or local address."));
				return;
			}
			settled = true;
			resolve({ request, response });
		};
		const client = url.protocol === "https:" ? https : http;
		const hostname = stripBrackets(url.hostname);
		const port = url.port
			? Number(url.port)
			: url.protocol === "https:"
				? 443
				: 80;
		try {
			request = client.request(
				{
					protocol: url.protocol,
					hostname,
					port,
					path: `${url.pathname}${url.search}`,
					method: "GET",
					headers: {
						accept: "text/html, text/plain;q=0.9, */*;q=0.1",
						"accept-encoding": "identity",
						host: url.host,
						"user-agent": "LearnHarness-SearXNG-Plugin/1.0",
					},
					signal,
					lookup: (_host, options, callback) => {
						const opts = options && typeof options === "object" ? options : {};
						if (opts.all) {
							callback(
								null,
								validated.map((entry) => ({
									address: entry.address,
									family: entry.family,
								})),
							);
						} else {
							callback(null, validated[0].address, validated[0].family);
						}
					},
				},
				(response) => succeed(response),
			);
		} catch {
			fail(new FetchError("Failed to fetch the page."));
			return;
		}
		request.on("error", () => {
			if (!settled) fail(new FetchError("Failed to fetch the page."));
		});
		request.on("socket", (socket) => {
			const check = () => {
				if (settled) return;
				const peer = socket.remoteAddress;
				if (!peer || !isAllowedAddress(peer)) {
					fail(new FetchError("Refusing to fetch a private or local address."));
				}
			};
			if (socket.remoteAddress) check();
			socket.once("connect", check);
			socket.once("secureConnect", check);
		});
		request.end();
	});
}

function isRejectedContentType(mediaType) {
	if (!mediaType) return false;
	if (mediaType === "application/pdf") return "pdf";
	if (
		mediaType.startsWith("image/") ||
		mediaType.startsWith("audio/") ||
		mediaType.startsWith("video/") ||
		mediaType === "application/zip" ||
		mediaType === "application/x-zip-compressed" ||
		mediaType === "application/gzip" ||
		mediaType === "application/x-gzip" ||
		mediaType === "application/octet-stream"
	) {
		return "unsupported";
	}
	return false;
}

function readResponseBuffer(response, maxBytes, signal) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let total = 0;
		let settled = false;
		const cleanup = () => {
			response.removeListener("data", onData);
			response.removeListener("end", onEnd);
			response.removeListener("error", onError);
			response.removeListener("aborted", onAborted);
			response.removeListener("close", onClose);
			signal?.removeEventListener("abort", onAbort);
		};
		const finish = (error, value) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (error) reject(error);
			else resolve(value);
		};
		const onData = (chunk) => {
			total += chunk.length;
			if (total > maxBytes) {
				finish(new FetchError("Response is too large to fetch (limit 5 MiB)."));
				try {
					response.destroy();
				} catch {
					/* ignore */
				}
				return;
			}
			chunks.push(chunk);
		};
		const onEnd = () => finish(null, Buffer.concat(chunks, total));
		const onError = () => finish(new FetchError("Failed to read the page."));
		const onAborted = () => finish(new FetchError("Failed to read the page."));
		const onClose = () => {
			if (!settled && !response.complete) {
				finish(new FetchError("Failed to read the page."));
			}
		};
		const onAbort = () => {
			finish(new FetchError("Fetch was cancelled."));
			try {
				response.destroy();
			} catch {
				/* ignore */
			}
		};
		response.on("data", onData);
		response.on("end", onEnd);
		response.on("error", onError);
		response.on("aborted", onAborted);
		response.on("close", onClose);
		if (signal) {
			if (signal.aborted) {
				onAbort();
				return;
			}
			signal.addEventListener("abort", onAbort, { once: true });
		}
	});
}

const HTML_ENTITIES = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	ndash: "–",
	mdash: "—",
	hellip: "…",
	copy: "©",
	reg: "®",
	trade: "™",
	laquo: "«",
	raquo: "»",
	lsquo: "‘",
	rsquo: "’",
	ldquo: "“",
	rdquo: "”",
	bull: "•",
	middot: "·",
	times: "×",
	divide: "÷",
	deg: "°",
	euro: "€",
	pound: "£",
	yen: "¥",
	cent: "¢",
	sect: "§",
	para: "¶",
	minus: "−",
	plusmn: "±",
	frac12: "½",
	frac14: "¼",
	frac34: "¾",
};

function decodeEntities(value) {
	return value.replace(
		/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi,
		(match, entity) => {
			if (entity[0] === "#") {
				const isHex = entity[1] === "x" || entity[1] === "X";
				const code = isHex
					? Number.parseInt(entity.slice(2), 16)
					: Number.parseInt(entity.slice(1), 10);
				if (
					Number.isFinite(code) &&
					code > 0 &&
					code <= 0x10ffff &&
					!(code >= 0xd800 && code <= 0xdfff)
				) {
					try {
						return String.fromCodePoint(code);
					} catch {
						return match;
					}
				}
				return match;
			}
			const name = entity.toLowerCase();
			return Object.prototype.hasOwnProperty.call(HTML_ENTITIES, name)
				? HTML_ENTITIES[name]
				: match;
		},
	);
}

function htmlToText(html) {
	let title = "";
	const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i);
	if (titleMatch) {
		title = decodeEntities(titleMatch[1].replace(/<[^>]*>/g, " "))
			.replace(/\s+/g, " ")
			.trim();
	}
	let text = html.replace(/<!--[\s\S]*?-->/g, " ");
	text = text.replace(/<title\b[^>]*>[\s\S]*?<\/title\s*>/gi, " ");
	const removed = [
		"script",
		"style",
		"nav",
		"header",
		"footer",
		"aside",
		"noscript",
		"template",
		"svg",
		"canvas",
		"iframe",
		"form",
		"button",
		"select",
	];
	for (const tag of removed) {
		const pattern = new RegExp(
			`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`,
			"gi",
		);
		let previous;
		do {
			previous = text;
			text = text.replace(pattern, " ");
		} while (text !== previous);
	}
	text = text.replace(
		/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi,
		(_match, level, inner) =>
			`\n\n${"#".repeat(Number(level))} ${inner}\n\n`,
	);
	text = text.replace(/<li\b[^>]*>/gi, "\n- ");
	text = text.replace(/<br\s*\/?>/gi, "\n");
	text = text.replace(
		/<\/(p|div|section|article|main|li|tr|table|ul|ol|h[1-6]|blockquote|pre|figure|figcaption|dt|dd|dl|address|details|summary)>/gi,
		"\n\n",
	);
	text = text.replace(
		/<(p|div|section|article|main|ul|ol|table|tr|blockquote|pre|figure|figcaption|dt|dd|dl|address|details|summary)\b[^>]*>/gi,
		"\n\n",
	);
	text = text.replace(/<\/(td|th)>/gi, " ");
	text = text.replace(/<[^>]*>/g, " ");
	text = decodeEntities(text);
	text = text
		.replace(/\r\n?/g, "\n")
		.replace(/[ \t\f\v\u00a0]+/g, " ")
		.split("\n")
		.map((line) => line.replace(/^\s+|\s+$/g, ""))
		.join("\n")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	if (title) text = `Title: ${title}\n\n${text}`.trim();
	return text;
}

function capFetchOutput(text) {
	if (text.length <= MAX_FETCH_OUTPUT_CHARS) return text;
	const available = Math.max(
		0,
		MAX_FETCH_OUTPUT_CHARS - FETCH_TRUNCATION_MARKER.length,
	);
	return `${text.slice(0, available).replace(/\s+$/g, "")}${FETCH_TRUNCATION_MARKER}`;
}

function mediaTypeOf(contentType) {
	return String(contentType || "")
		.split(";")[0]
		.trim()
		.toLowerCase();
}

async function fetchPublicPage(
	rawUrl,
	{
		signal,
		activationSignal,
		timeoutMs = FETCH_TIMEOUT_MS,
		resolveHost = defaultResolveHost,
		isAllowedAddress = isPublicAddress,
	} = {},
) {
	const callerSignals = [signal, activationSignal].filter(
		(item) => item && typeof item.aborted === "boolean",
	);
	if (callerSignals.some((item) => item.aborted)) {
		throw new FetchError("Fetch was cancelled.");
	}
	const timeoutSignal = AbortSignal.timeout(Math.max(1, timeoutMs));
	const combined = combineSignals([...callerSignals, timeoutSignal]);
	const abortFailure = () => {
		if (callerSignals.some((item) => item.aborted)) {
			return new FetchError("Fetch was cancelled.");
		}
		if (timeoutSignal.aborted) return new FetchError("Fetch timed out.");
		return null;
	};

	try {
		let currentUrl = validateFetchUrl(rawUrl);
		let redirects = 0;
		for (;;) {
			if (combined?.aborted) {
				throw (
					abortFailure() ?? new FetchError("Fetch was cancelled.")
				);
			}
			if (
				mediaTypeOf(currentUrl.pathname).endsWith(".pdf") ||
				/\.pdf$/i.test(currentUrl.pathname)
			) {
				throw new FetchError(
					"PDF pages are not supported by this fetch tool. Choose an HTML or text source instead.",
				);
			}
			const validated = await resolveAndValidateHost(
				currentUrl.hostname,
				resolveHost,
				isAllowedAddress,
			);
			const { request, response } = await requestOnce(currentUrl, validated, {
				signal: combined,
				isAllowedAddress,
			});
			const status = response.statusCode || 0;
			const location = response.headers.location;
			if (status >= 300 && status < 400) {
				try {
					response.resume();
				} catch {
					/* ignore */
				}
				try {
					request.destroy();
				} catch {
					/* ignore */
				}
				if (!location) {
					throw new FetchError(
						`The page returned HTTP ${status} without a redirect target.`,
					);
				}
				if (redirects >= MAX_FETCH_REDIRECTS) {
					throw new FetchError(
						`Too many redirects (maximum ${MAX_FETCH_REDIRECTS}).`,
					);
				}
				redirects += 1;
				let next;
				try {
					next = new URL(location, currentUrl);
				} catch {
					throw new FetchError("The page returned an invalid redirect target.");
				}
				currentUrl = validateFetchUrl(next.toString());
				continue;
			}
			if (status < 200 || status >= 300) {
				try {
					response.resume();
				} catch {
					/* ignore */
				}
				try {
					request.destroy();
				} catch {
					/* ignore */
				}
				throw new FetchError(`The page returned HTTP ${status || "error"}.`);
			}
			const declaredHeader = response.headers["content-length"];
			const declared = Number(declaredHeader ?? 0);
			if (Number.isFinite(declared) && declared > MAX_FETCH_RESPONSE_BYTES) {
				try {
					response.resume();
				} catch {
					/* ignore */
				}
				try {
					request.destroy();
				} catch {
					/* ignore */
				}
				throw new FetchError(
					"Response is too large to fetch (limit 5 MiB).",
				);
			}
			const contentType = String(response.headers["content-type"] || "");
			const mediaType = mediaTypeOf(contentType);
			const rejected = isRejectedContentType(mediaType);
			if (rejected) {
				try {
					response.resume();
				} catch {
					/* ignore */
				}
				try {
					request.destroy();
				} catch {
					/* ignore */
				}
				if (rejected === "pdf") {
					throw new FetchError(
						"PDF pages are not supported by this fetch tool. Choose an HTML or text source instead.",
					);
				}
				const shown = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mediaType)
					? ` (${mediaType})`
					: "";
				throw new FetchError(
					`Unsupported content type${shown}; only text, markdown, code, and HTML pages are supported.`,
				);
			}
			let buffer;
			try {
				buffer = await readResponseBuffer(
					response,
					MAX_FETCH_RESPONSE_BYTES,
					combined,
				);
			} catch (error) {
				if (error instanceof FetchError) throw error;
				throw (
					abortFailure() ??
					new FetchError("Failed to read the page.")
				);
			}
			const text = new TextDecoder().decode(buffer).replace(/^\uFEFF/, "");
			const isHtml =
				mediaType === "text/html" ||
				mediaType === "application/xhtml+xml" ||
				(!mediaType && /^\s*(?:<!doctype\s+html|<html\b)/i.test(text));
			const output = capFetchOutput(isHtml ? htmlToText(text) : text);
			return {
				text: output,
				url: currentUrl.toString(),
				contentType: mediaType || "text/plain",
				status,
				truncated: output.endsWith(FETCH_TRUNCATION_MARKER),
			};
		}
	} catch (error) {
		if (error instanceof FetchError) {
			if (combined?.aborted) {
				throw abortFailure() ?? error;
			}
			throw error;
		}
		throw (
			abortFailure() ??
			new FetchError("Failed to fetch the page.")
		);
	}
}

function createWebFetchTool(ctx, workerContext, options = {}) {
	return {
		name: "web_fetch",
		label: "Web fetch",
		description:
			"Fetch a public web page (http or https) and return readable text. Private, local, and link-local addresses are refused. PDFs and binary media are not downloaded.",
		parameters: {
			type: "object",
			properties: {
				url: { type: "string", minLength: 1, maxLength: 2048 },
			},
			required: ["url"],
			additionalProperties: false,
		},
		async execute(_toolCallId, input, signal) {
			const signals = [
				ctx.signal,
				workerContext && workerContext.signal,
				signal,
			].filter(Boolean);
			try {
				if (signals.some((item) => item.aborted)) {
					throw new FetchError("Fetch was cancelled.");
				}
				const url = input && typeof input.url === "string" ? input.url.trim() : "";
				if (!url) {
					return toolResult("Fetch requires a non-empty URL string.");
				}
				const result = await fetchPublicPage(url, {
					signal: combineSignals(signals),
					timeoutMs: options.timeoutMs,
					resolveHost: options.resolveHost,
					isAllowedAddress: options.isAllowedAddress,
				});
				if (signals.some((item) => item.aborted)) {
					throw new FetchError("Fetch was cancelled.");
				}
				return toolResult(result.text, {
					url: result.url,
					contentType: result.contentType,
					status: result.status,
					truncated: result.truncated,
				});
			} catch (error) {
				const message =
					error instanceof FetchError
						? error.message
						: "Failed to fetch the page.";
				return toolResult(message, { error: message });
			}
		},
	};
}

// ---------------------------------------------------------------------------
// Research worker
// ---------------------------------------------------------------------------

const RESEARCH_INSTRUCTIONS = `You are a research specialist working for a teacher agent inside a learning application. Given a research question, conduct thorough web research and produce a focused, well-sourced brief that the teacher can teach from.

You operate in an isolated context with no knowledge of the lesson or any prior conversation. All necessary context is in the task description.

Process:
1. Break the question into 2-4 searchable facets.
2. Use searxng_search with varied angles:
   - the direct answer query
   - an authoritative-source query (official docs, specs, primary sources)
   - a practical-experience query (case studies, benchmarks, real-world usage)
   - a recent-developments query only if the topic is time-sensitive
3. Read the results. Identify what is well-covered and what has gaps. If the first round does not fully answer the question, search again with refined queries targeting the gaps.
4. For the 2-3 most promising source URLs, use web_fetch to read the page content. PDFs are not supported by web_fetch; prefer HTML or text sources.
5. Synthesize everything into a brief that directly answers the question.

Evaluation — what to keep vs drop:
- Official docs and primary sources outweigh blog posts and forum threads.
- Recent sources outweigh stale ones.
- Sources that directly address the question outweigh tangentially related ones.
- Drop SEO filler, outdated information, and beginner tutorials unless that is the audience.

Use only search results and page content you actually observed. Never invent sources, facts, quotes, or URLs. Tool outputs may be error strings (for example, SearXNG is not configured or a page failed to fetch). Adapt by trying another URL or search angle; if research is genuinely impossible, state the limitation in the brief instead of guessing.

Your brief must stand alone, using this format:

## Summary
2-3 sentence direct answer.

## Findings
Numbered findings with inline source citations:
1. **Finding** — explanation. [Source](url)

## Sources
- Kept: Source Title (url) — why relevant
- Dropped: Source Title — why excluded

## Gaps
What could not be answered. Suggested next steps.

Finish by calling submit_result with result {"brief": "..."} containing your complete brief. Plain final text is not task completion.`;

const RESEARCH_RESULT_SCHEMA = {
	type: "object",
	properties: {
		brief: { type: "string", minLength: 1, maxLength: 30000 },
	},
	required: ["brief"],
	additionalProperties: false,
};

function pickResearchModel(catalog) {
	const candidates = [
		catalog && catalog.rolePins ? catalog.rolePins.researcher : null,
		catalog && catalog.slots ? catalog.slots.strong : null,
		catalog && catalog.slots ? catalog.slots.cheap : null,
	];
	for (const candidate of candidates) {
		if (!candidate || typeof candidate !== "object") continue;
		const model = candidate.model;
		if (
			!model ||
			typeof model !== "object" ||
			typeof model.provider !== "string" ||
			!model.provider.trim() ||
			typeof model.id !== "string" ||
			!model.id.trim()
		) {
			continue;
		}
		const spec = { provider: model.provider, id: model.id };
		if (candidate.thinkingLevel) spec.thinkingLevel = candidate.thinkingLevel;
		return spec;
	}
	throw new Error(
		"No model is configured for SearXNG research. Configure the researcher role or a strong or cheap model slot in Settings → Agent → Models.",
	);
}

function createResearchWorkerDefinition(ctx, configStore) {
	return {
		id: "research",
		instructions: RESEARCH_INSTRUCTIONS,
		resultSchema: RESEARCH_RESULT_SCHEMA,
		validateResult(result) {
			if (
				!result ||
				typeof result !== "object" ||
				typeof result.brief !== "string" ||
				!result.brief.trim()
			) {
				throw new Error("The brief must contain non-whitespace text.");
			}
		},
		tools(workerContext) {
			const searchTool = createSearxngSearchToolWithSignals(
				ctx,
				configStore,
				[workerContext && workerContext.signal],
			);
			const fetchTool = createWebFetchTool(ctx, workerContext);
			return [searchTool, fetchTool];
		},
	};
}

function createBackgroundResearchTool(ctx) {
	return {
		name: "searxng_research",
		label: "SearXNG research",
		description:
			"Dispatch a background multi-source web research task using SearXNG. Use this when a question needs several sources. Acknowledges immediately; the brief arrives later as a separate result.",
		parameters: {
			type: "object",
			properties: {
				question: { type: "string", minLength: 1, maxLength: 2000 },
				context: { type: "string", maxLength: 4000 },
			},
			required: ["question"],
			additionalProperties: false,
		},
		workerId: "research",
		async prepare(input) {
			const question =
				input && typeof input.question === "string" ? input.question.trim() : "";
			if (!question) {
				throw new Error("SearXNG research requires a non-empty question.");
			}
			const extraContext =
				input && typeof input.context === "string" ? input.context.trim() : "";
			const catalog = await ctx.inference.catalog();
			const model = pickResearchModel(catalog);
			const promptParts = [`Research question: ${question}`];
			if (extraContext) {
				promptParts.push(`Additional context:\n${extraContext}`);
			}
			promptParts.push(
				"Produce a standalone research brief using only observed search results and fetched pages. Finish by calling submit_result with result {\"brief\": \"...\"}.",
			);
			return {
				input: extraContext
					? { question, context: extraContext }
					: { question },
				prompt: promptParts.join("\n\n"),
				model,
				maxTurns: 16,
				timeoutMs: 300_000,
			};
		},
		format(outcome) {
			if (outcome && outcome.status === "succeeded") {
				const result = outcome.result;
				const brief =
					result &&
					typeof result === "object" &&
					typeof result.brief === "string"
						? result.brief
						: "";
				return {
					text: brief
						? `SearXNG research brief:\n\n${brief}`
						: "SearXNG research completed but returned no brief.",
					data: result && typeof result === "object" ? result : { brief },
				};
			}
			const status = outcome && outcome.status ? outcome.status : "failed";
			const message =
				outcome &&
				outcome.error &&
				typeof outcome.error.message === "string" &&
				outcome.error.message
					? outcome.error.message
					: "unknown error";
			return {
				text: `SearXNG research ${status}: ${message}`,
				data: {
					status,
					error: message,
					...(outcome && outcome.error && outcome.error.code
						? { code: outcome.error.code }
						: {}),
				},
			};
		},
	};
}

function activate(ctx) {
	const configStore = createConfigStore(ctx.dataDirectory);

	ctx.handle("getConfig", () => ({ endpoint: configStore.readEndpoint() }));

	ctx.handle("saveConfig", (input) => {
		if (
			!input ||
			typeof input !== "object" ||
			Array.isArray(input) ||
			typeof input.endpoint !== "string"
		) {
			throw new Error("The endpoint must be a string URL.");
		}
		const validation = validateEndpointInput(input.endpoint);
		if (validation.error) throw new Error(validation.error);
		if (ctx.signal && ctx.signal.aborted) {
			throw new Error("Plugin is disabled.");
		}
		configStore.saveEndpoint(validation.endpoint);
		return { endpoint: validation.endpoint };
	});

	ctx.handle("testConnection", async () => {
		let endpoint;
		try {
			endpoint = configStore.readEndpoint();
		} catch (error) {
			return {
				ok: false,
				error: safeErrorMessage(
					error,
					"SearXNG plugin config file could not be read.",
				),
			};
		}
		if (!endpoint) {
			return {
				ok: false,
				error: "Set a SearXNG endpoint URL first.",
			};
		}
		try {
			await searchSearxng({
				endpoint,
				query: "connection test",
				count: 1,
				signals: [ctx.signal],
			});
			return { ok: true };
		} catch (error) {
			return {
				ok: false,
				error: safeErrorMessage(error, "SearXNG connection test failed"),
			};
		}
	});

	ctx.workers.register(createResearchWorkerDefinition(ctx, configStore));

	ctx.registerInstructions({
		agents: ["teacher", "prober", "practice"],
		text:
			"The SearXNG plugin adds searxng_search for web search. Prefer searxng_search over the built-in web_search, which remains unconfigured unless a keyed search engine is set. The teacher agent can also call searxng_research for multi-source background research; when SearXNG is configured, prefer it over the built-in research tool because the built-in researcher cannot use SearXNG. When research briefs or search results are used, cite their source URLs. If a tool reports that SearXNG is not configured, say so and point the user to Settings → Community plugins → SearXNG instead of inventing results.",
	});

	ctx.registerTools({
		agents: ["prober", "teacher", "practice"],
		create(context) {
			const tools = [createSearxngSearchTool(ctx, configStore)];
			if (context && context.agent === "teacher") {
				tools.push(
					ctx.createBackgroundTool(context, createBackgroundResearchTool(ctx)),
				);
			}
			return tools;
		},
	});
}

module.exports = {
	activate,
	__internals: {
		normalizeEndpoint,
		validateEndpointInput,
		isPublicAddress,
		validateFetchUrl,
		htmlToText,
		capFetchOutput,
		fetchPublicPage,
		searchSearxng,
		createConfigStore,
		pickResearchModel,
		createWebFetchTool,
		RESEARCH_RESULT_SCHEMA,
		RESEARCH_INSTRUCTIONS,
		SearxngError,
		ConfigError,
		FetchError,
	},
};
