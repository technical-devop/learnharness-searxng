import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
export const backend = require("../dist/backend.cjs");
export const internals = backend.__internals;

export function tempDataDir() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "searxng-plugin-test-"));
}

export function removeDir(dir) {
	fs.rmSync(dir, { recursive: true, force: true });
}

export function makeCtx({
	dataDirectory,
	catalog = { models: [], defaults: null, rolePins: {}, slots: {}, providers: [] },
	signal,
} = {}) {
	const controller = new AbortController();
	const effectiveSignal = signal ?? controller.signal;
	const handlers = new Map();
	const registrations = {
		instructions: [],
		tools: [],
		workers: [],
		backgroundTools: [],
	};
	const cleanups = [];
	const ctx = {
		manifest: {
			apiVersion: 1,
			id: "searxng",
			name: "SearXNG Search",
			version: "1.0.0",
			minAppVersion: "0.9.0",
		},
		directory: path.resolve("dist"),
		dataDirectory,
		signal: effectiveSignal,
		cleanup(dispose) {
			cleanups.push(dispose);
		},
		learning: {
			directory: dataDirectory,
			listSessions: () => [],
			getSession: () => null,
			graph: () => ({}),
			readGraphFile: () => null,
		},
		inference: {
			async catalog() {
				return typeof catalog === "function" ? catalog() : catalog;
			},
		},
		agents: {},
		workers: {
			register(definition) {
				registrations.workers.push(definition);
				return () => {};
			},
		},
		createBackgroundTool(context, definition) {
			registrations.backgroundTools.push({ context, definition });
			return { ...definition };
		},
		registerInstructions(contribution) {
			registrations.instructions.push(contribution);
			return () => {};
		},
		registerTools(contribution) {
			registrations.tools.push(contribution);
			return () => {};
		},
		handle(name, handler) {
			if (handlers.has(name)) throw new Error(`Duplicate handler ${name}`);
			handlers.set(name, handler);
			return () => handlers.delete(name);
		},
		events: {
			on: () => () => {},
			emit: () => {},
		},
	};
	return {
		ctx,
		handlers,
		registrations,
		cleanups,
		controller,
		call(name, input) {
			const handler = handlers.get(name);
			if (!handler) throw new Error(`Missing handler ${name}`);
			return handler(input);
		},
	};
}

export async function startServer(handler) {
	const requests = [];
	let currentHandler = handler;
	const server = http.createServer((req, res) => {
		requests.push({
			method: req.method,
			url: req.url,
			headers: req.headers,
		});
		Promise.resolve(currentHandler(req, res)).catch(() => {
			try {
				res.statusCode = 500;
				res.end("mock server error");
			} catch {
				/* ignore */
			}
		});
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	const port = address.port;
	return {
		port,
		url: `http://127.0.0.1:${port}`,
		requests,
		setHandler(next) {
			currentHandler = next;
		},
		async close() {
			if (typeof server.closeAllConnections === "function") {
				server.closeAllConnections();
			}
			await new Promise((resolve) => server.close(() => resolve()));
		},
	};
}

export async function activateWithMockServer(handler, options = {}) {
	const dataDirectory = options.dataDirectory ?? tempDataDir();
	const server = await startServer(handler);
	const harness = makeCtx({
		dataDirectory,
		catalog: options.catalog,
		signal: options.signal,
	});
	backend.activate(harness.ctx);
	if (options.saveEndpoint !== false) {
		harness.call("saveConfig", { endpoint: server.url });
	}
	return {
		...harness,
		dataDirectory,
		server,
		async cleanup() {
			await server.close();
			removeDir(dataDirectory);
		},
	};
}
