import test from "node:test";
import assert from "node:assert/strict";
import { activate } from "../dist/main.js";

class FakeElement {
	constructor(tagName, ownerDocument) {
		this.tagName = String(tagName).toUpperCase();
		this.ownerDocument = ownerDocument;
		this.children = [];
		this.attributes = Object.create(null);
		this.className = "";
		this._ownText = "";
	}

	get textContent() {
		let out = this._ownText;
		for (const child of this.children) {
			if (typeof child === "string") out += child;
			else if (child && typeof child.textContent === "string") out += child.textContent;
		}
		return out;
	}

	set textContent(value) {
		this._ownText = value == null ? "" : String(value);
		this.children = [];
	}

	setAttribute(name, value) {
		this.attributes[String(name)] = String(value);
	}

	getAttribute(name) {
		const key = String(name);
		return Object.hasOwn(this.attributes, key) ? this.attributes[key] : null;
	}

	append(...nodes) {
		for (const node of nodes) {
			if (node !== undefined && node !== null) this.children.push(node);
		}
		return this;
	}

	replaceChildren() {
		this.children = [];
		this._ownText = "";
	}
}

class FakeDocument {
	createElement(tagName) {
		return new FakeElement(tagName, this);
	}
}

function makeContainer() {
	const doc = new FakeDocument();
	const container = new FakeElement("div", doc);
	container.ownerDocument = doc;
	return container;
}

function walk(node, out = []) {
	out.push(node);
	for (const child of node.children ?? []) {
		if (typeof child !== "string" && child) walk(child, out);
	}
	return out;
}

function byTag(root, tag) {
	const upper = String(tag).toUpperCase();
	return walk(root).filter((node) => node.tagName === upper);
}

function byClass(root, className) {
	return walk(root).filter((node) =>
		String(node.className ?? "")
			.split(/\s+/)
			.includes(className),
	);
}

function makeCtx() {
	const registrations = { settings: [], toolRenderers: [] };
	return {
		registrations,
		ctx: {
			registerSettings(mount) {
				registrations.settings.push(mount);
				return () => {};
			},
			registerToolRenderer(renderer) {
				registrations.toolRenderers.push(renderer);
				return () => {};
			},
		},
	};
}

function liveSignal() {
	return new AbortController().signal;
}

function abortedSignal() {
	const controller = new AbortController();
	controller.abort();
	return controller.signal;
}

test("activate registers a tool renderer for searxng_search", () => {
	const { ctx, registrations } = makeCtx();
	activate(ctx);
	assert.equal(registrations.settings.length, 1);
	assert.equal(registrations.toolRenderers.length, 1);
	assert.equal(registrations.toolRenderers[0].toolName, "searxng_search");
	assert.equal(typeof registrations.toolRenderers[0].mount, "function");
});

test("pending state renders the query and Searching…", () => {
	const { ctx, registrations } = makeCtx();
	activate(ctx);
	const mount = registrations.toolRenderers[0].mount;
	for (const state of ["input-streaming", "input-available"]) {
		const container = makeContainer();
		const cleanup = mount(container, {
			state,
			input: { query: "  black holes  " },
			signal: liveSignal(),
		});
		assert.match(container.textContent, /SearXNG search/);
		assert.match(container.textContent, /black holes/);
		assert.match(container.textContent, /Searching…/);
		assert.equal(typeof cleanup, "function");
		cleanup();
		assert.equal(container.children.length, 0);
	}
});

test("success details render an ordered list with titles, snippets, and safe anchors", () => {
	const { ctx, registrations } = makeCtx();
	activate(ctx);
	const mount = registrations.toolRenderers[0].mount;
	const container = makeContainer();
	mount(container, {
		state: "output-available",
		input: { query: "mars" },
		output: {
			query: "mars",
			count: 2,
			results: [
				{ title: "Mars overview", url: "https://example.com/mars", snippet: "The   red\nplanet" },
				{ title: "Mars photos", url: "https://example.com/photos", snippet: "See photos here" },
			],
			hits: [],
		},
		result: { content: [{ type: "text", text: "[]" }] },
		signal: liveSignal(),
	});
	const lists = byTag(container, "ol");
	assert.equal(lists.length, 1);
	const anchors = byTag(container, "a");
	assert.equal(anchors.length, 2);
	assert.equal(anchors[0].getAttribute("href"), "https://example.com/mars");
	assert.equal(anchors[0].getAttribute("target"), "_blank");
	assert.equal(anchors[0].getAttribute("rel"), "noopener noreferrer");
	assert.match(anchors[0].textContent, /Mars overview/);
	assert.match(container.textContent, /red planet/);
	assert.match(container.textContent, /See photos here/);
});

test("unsafe URLs render as plain text with no anchor", () => {
	const { ctx, registrations } = makeCtx();
	activate(ctx);
	const mount = registrations.toolRenderers[0].mount;
	const container = makeContainer();
	mount(container, {
		state: "output-available",
		input: { query: "xss" },
		output: {
			query: "xss",
			results: [{ title: "Click me", url: "javascript:alert(1)", snippet: "evil" }],
		},
		signal: liveSignal(),
	});
	assert.equal(byTag(container, "a").length, 0);
	assert.match(container.textContent, /Click me/);
	assert.match(container.textContent, /evil/);
});

test("configured:false and error details render their messages", () => {
	const { ctx, registrations } = makeCtx();
	activate(ctx);
	const mount = registrations.toolRenderers[0].mount;

	const notConfigured = makeContainer();
	mount(notConfigured, {
		state: "output-available",
		input: { query: "mars" },
		output: { configured: false },
		result: {
			content: [
				{
					type: "text",
					text: "SearXNG is not configured. Set the endpoint in Settings → Community plugins → SearXNG before searching.",
				},
			],
		},
		signal: liveSignal(),
	});
	assert.match(notConfigured.textContent, /not configured/i);

	const fallbackConfigured = makeContainer();
	mount(fallbackConfigured, {
		state: "output-available",
		input: { query: "mars" },
		output: { configured: false },
		signal: liveSignal(),
	});
	assert.match(fallbackConfigured.textContent, /Settings → Community plugins → SearXNG/);

	const failed = makeContainer();
	mount(failed, {
		state: "output-available",
		input: { query: "mars" },
		output: { error: "SearXNG search API 500" },
		signal: liveSignal(),
	});
	assert.match(failed.textContent, /SearXNG search API 500/);
});

test("output-error renders errorText with a fallback", () => {
	const { ctx, registrations } = makeCtx();
	activate(ctx);
	const mount = registrations.toolRenderers[0].mount;

	const withText = makeContainer();
	mount(withText, {
		state: "output-error",
		input: { query: "mars" },
		errorText: "SearXNG search was cancelled",
		signal: liveSignal(),
	});
	assert.match(withText.textContent, /cancelled/);

	const withoutText = makeContainer();
	mount(withoutText, {
		state: "output-error",
		input: { query: "mars" },
		signal: liveSignal(),
	});
	assert.match(withoutText.textContent, /Search failed\./);
});

test("cleanup empties the container and an aborted signal paints nothing", () => {
	const { ctx, registrations } = makeCtx();
	activate(ctx);
	const mount = registrations.toolRenderers[0].mount;

	const container = makeContainer();
	const cleanup = mount(container, {
		state: "input-available",
		input: { query: "mars" },
		signal: liveSignal(),
	});
	assert.ok(container.children.length > 0);
	cleanup();
	assert.equal(container.children.length, 0);
	assert.equal(container.textContent, "");

	const aborted = makeContainer();
	const abortCleanup = mount(aborted, {
		state: "input-available",
		input: { query: "mars" },
		signal: abortedSignal(),
	});
	assert.equal(aborted.children.length, 0);
	assert.equal(aborted.textContent, "");
	assert.equal(typeof abortCleanup, "function");
	abortCleanup();
});

test("string output and unknown shapes fall back to safe text", () => {
	const { ctx, registrations } = makeCtx();
	activate(ctx);
	const mount = registrations.toolRenderers[0].mount;

	const fromResult = makeContainer();
	mount(fromResult, {
		state: "output-available",
		input: { query: "mars" },
		output: { unexpected: true },
		result: { content: [{ type: "text", text: "SearXNG search API 500" }] },
		signal: liveSignal(),
	});
	assert.match(fromResult.textContent, /SearXNG search API 500/);

	const empty = makeContainer();
	mount(empty, {
		state: "output-available",
		input: { query: "mars" },
		output: { unexpected: true },
		signal: liveSignal(),
	});
	assert.match(empty.textContent, /No results\./);
});
