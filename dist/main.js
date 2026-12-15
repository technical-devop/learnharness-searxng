let nextFieldId = 0;

function makeAbortError() {
	const error = new Error("Aborted");
	error.name = "AbortError";
	return error;
}

function messageOf(error) {
	if (error instanceof Error && error.message && error.message.trim()) {
		return error.message;
	}
	if (typeof error === "string" && error.trim()) return error;
	return "Request failed.";
}

function mountSettings(ctx, container, signal) {
	if (signal && signal.aborted) return () => {};
	const doc = container.ownerDocument;
	let disposed = false;
	let cleaned = false;
	let busy = false;
	const work = new AbortController();
	const fieldId = `searxng-endpoint-${++nextFieldId}`;

	container.classList.add("searxng-settings");

	const create = (tag, className, text) => {
		const element = doc.createElement(tag);
		if (className) element.className = className;
		if (text !== undefined) element.textContent = text;
		return element;
	};

	const heading = create("h2", "searxng-settings-title", "SearXNG search");
	const description = create(
		"p",
		"searxng-settings-description",
		"The SearXNG endpoint is the base URL of your SearXNG instance (for example http://127.0.0.1:8888). It must not include credentials, a query string, or a fragment.",
	);

	const field = create("div", "searxng-settings-field");
	const label = create("label", "searxng-settings-label", "SearXNG endpoint URL");
	label.htmlFor = fieldId;
	const input = create("input", "searxng-settings-input");
	input.id = fieldId;
	input.name = "endpoint";
	input.type = "url";
	input.inputMode = "url";
	input.placeholder = "http://127.0.0.1:8888";
	input.autocomplete = "off";
	input.spellcheck = false;
	field.append(label, input);

	const actions = create("div", "searxng-settings-actions");
	const saveButton = create("button", "searxng-settings-button searxng-settings-button-primary", "Save");
	saveButton.type = "button";
	const testButton = create("button", "searxng-settings-button", "Test connection");
	testButton.type = "button";
	actions.append(saveButton, testButton);

	const status = create("p", "searxng-settings-status");
	status.setAttribute("role", "status");
	status.setAttribute("aria-live", "polite");
	status.setAttribute("aria-atomic", "true");

	container.append(heading, description, field, actions, status);

	const updateControls = () => {
		input.disabled = busy;
		saveButton.disabled = busy;
		testButton.disabled = busy;
		status.setAttribute("aria-busy", busy ? "true" : "false");
	};

	const setStatus = (text, tone) => {
		if (disposed) return;
		status.textContent = text;
		status.className =
			"searxng-settings-status" +
			(tone ? ` searxng-settings-status-${tone}` : "");
	};

	const isCancelled = (error) =>
		disposed || work.signal.aborted || (error && error.name === "AbortError");

	const callAbortable = (operation, input) => {
		if (disposed || work.signal.aborted) {
			return Promise.reject(makeAbortError());
		}
		return new Promise((resolve, reject) => {
			const onAbort = () => reject(makeAbortError());
			work.signal.addEventListener("abort", onAbort, { once: true });
			let request;
			try {
				request = input === undefined ? ctx.call(operation) : ctx.call(operation, input);
			} catch (error) {
				work.signal.removeEventListener("abort", onAbort);
				reject(error);
				return;
			}
			Promise.resolve(request).then(
				(value) => {
					work.signal.removeEventListener("abort", onAbort);
					resolve(value);
				},
				(error) => {
					work.signal.removeEventListener("abort", onAbort);
					reject(error);
				},
			);
		});
	};

	const loadConfig = async () => {
		busy = true;
		updateControls();
		setStatus("Loading saved endpoint…");
		try {
			const result = await callAbortable("getConfig");
			if (disposed) return;
			const endpoint =
				result &&
				typeof result === "object" &&
				typeof result.endpoint === "string"
					? result.endpoint
					: "";
			input.value = endpoint;
			setStatus(endpoint ? "Loaded saved endpoint." : "No endpoint saved yet.");
		} catch (error) {
			if (isCancelled(error)) return;
			setStatus(
				`Could not load plugin settings: ${messageOf(error)}`,
				"error",
			);
		} finally {
			if (!disposed) {
				busy = false;
				updateControls();
			}
		}
	};

	const saveConfig = async () => {
		if (busy || disposed) return;
		busy = true;
		updateControls();
		setStatus("Saving…");
		try {
			const result = await callAbortable("saveConfig", {
				endpoint: input.value,
			});
			if (disposed) return;
			if (
				!result ||
				typeof result !== "object" ||
				typeof result.endpoint !== "string"
			) {
				throw new Error("The backend returned an invalid response.");
			}
			input.value = result.endpoint;
			setStatus(
				result.endpoint
					? `Saved endpoint: ${result.endpoint}`
					: "Saved. The endpoint is cleared.",
				"success",
			);
		} catch (error) {
			if (isCancelled(error)) return;
			setStatus(`Save failed: ${messageOf(error)}`, "error");
		} finally {
			if (!disposed) {
				busy = false;
				updateControls();
			}
		}
	};

	const testConnection = async () => {
		if (busy || disposed) return;
		busy = true;
		updateControls();
		setStatus("Testing connection…");
		try {
			const result = await callAbortable("testConnection");
			if (disposed) return;
			if (result && result.ok === true) {
				setStatus("Connection successful.", "success");
				return;
			}
			const message =
				result &&
				typeof result === "object" &&
				typeof result.error === "string" &&
				result.error
					? result.error
					: "Connection test did not succeed.";
			setStatus(`Connection failed: ${message}`, "error");
		} catch (error) {
			if (isCancelled(error)) return;
			setStatus(`Connection test failed: ${messageOf(error)}`, "error");
		} finally {
			if (!disposed) {
				busy = false;
				updateControls();
			}
		}
	};

	const onSaveClick = () => {
		void saveConfig();
	};
	const onTestClick = () => {
		void testConnection();
	};
	const onAbort = () => {
		dispose();
	};

	saveButton.addEventListener("click", onSaveClick);
	testButton.addEventListener("click", onTestClick);
	if (signal) signal.addEventListener("abort", onAbort, { once: true });

	function dispose() {
		if (cleaned) return;
		cleaned = true;
		disposed = true;
		if (signal) signal.removeEventListener("abort", onAbort);
		saveButton.removeEventListener("click", onSaveClick);
		testButton.removeEventListener("click", onTestClick);
		work.abort();
		container.replaceChildren();
		container.classList.remove("searxng-settings");
	}

	updateControls();
	void loadConfig();
	return dispose;
}

function clipForDisplay(value, maxLength) {
	if (typeof value !== "string") return "";
	if (value.length <= maxLength) return value;
	return `${value.slice(0, maxLength)}…`;
}

function collapseWhitespace(value) {
	return value.replace(/\s+/g, " ").trim();
}

function readResultText(tool) {
	const content = tool && tool.result && tool.result.content;
	if (!Array.isArray(content)) return "";
	const parts = [];
	for (const entry of content) {
		if (
			entry &&
			typeof entry === "object" &&
			entry.type === "text" &&
			typeof entry.text === "string" &&
			entry.text.trim()
		) {
			parts.push(entry.text);
		}
	}
	return parts.join("\n").trim();
}

function isSafeHttpUrl(value) {
	if (typeof value !== "string" || !value) return false;
	try {
		const parsed = new URL(value);
		return parsed.protocol === "http:" || parsed.protocol === "https:";
	} catch {
		return false;
	}
}

function mountSearxngTool(container, tool) {
	const cleanup = () => container.replaceChildren();
	if (tool && tool.signal && tool.signal.aborted) return cleanup;
	const doc = container.ownerDocument;
	const create = (tag, className, text) => {
		const element = doc.createElement(tag);
		if (className) element.className = className;
		if (text !== undefined) element.textContent = text;
		return element;
	};

	const root = create("div", "searxng-tool");
	const header = create("div", "searxng-tool-header");
	const label = create("span", "searxng-tool-label", "SearXNG search");
	header.append(label);
	const rawQuery =
		tool && tool.input && typeof tool.input === "object" && typeof tool.input.query === "string"
			? tool.input.query
			: "";
	if (rawQuery.length > 0) {
		const query = create("span", "searxng-tool-query", clipForDisplay(rawQuery, 200));
		header.append(query);
	}
	root.append(header);

	const state = tool ? tool.state : undefined;
	if (state === "input-streaming" || state === "input-available") {
		root.append(create("p", "searxng-tool-status", "Searching…"));
	} else if (state === "output-error") {
		const message =
			tool && typeof tool.errorText === "string" && tool.errorText.trim()
				? tool.errorText
				: "Search failed.";
		root.append(create("p", "searxng-tool-error", message));
	} else if (state === "output-available") {
		const output = tool ? tool.output : undefined;
		const details =
			output && typeof output === "object" && !Array.isArray(output) ? output : null;
		const listSource =
			details && Array.isArray(details.results)
				? details.results
				: details && Array.isArray(details.hits)
					? details.hits
					: null;
		if (listSource) {
			const rows = [];
			for (const row of listSource) {
				if (rows.length >= 20) break;
				if (!row || typeof row !== "object" || Array.isArray(row)) continue;
				rows.push(row);
			}
			if (rows.length === 0) {
				root.append(create("p", "searxng-tool-empty", "No results."));
			} else {
				const list = create("ol", "searxng-tool-list");
				for (const row of rows) {
					const item = create("li", "searxng-tool-item");
					const rawTitle = typeof row.title === "string" && row.title.trim() ? row.title : "";
					const rawUrl = typeof row.url === "string" ? row.url : "";
					const title = rawTitle || rawUrl || "Untitled";
					if (rawUrl && isSafeHttpUrl(rawUrl)) {
						const link = create("a", "searxng-tool-link", title);
						link.setAttribute("href", rawUrl);
						link.setAttribute("target", "_blank");
						link.setAttribute("rel", "noopener noreferrer");
						item.append(link);
					} else {
						item.append(create("span", "searxng-tool-title", title));
					}
					if (typeof row.snippet === "string") {
						const collapsed = collapseWhitespace(row.snippet);
						if (collapsed) {
							item.append(create("p", "searxng-tool-snippet", clipForDisplay(collapsed, 300)));
						}
					}
					list.append(item);
				}
				root.append(list);
			}
		} else if (details && details.configured === false) {
			const honest = readResultText(tool);
			root.append(
				create(
					"p",
					"searxng-tool-error",
					honest ||
						"SearXNG is not configured. Set the endpoint in Settings → Community plugins → SearXNG.",
				),
			);
		} else if (details && typeof details.error === "string" && details.error.trim()) {
			root.append(create("p", "searxng-tool-error", details.error));
		} else {
			const fallbackText = readResultText(tool);
			if (fallbackText && fallbackText.length <= 2000) {
				root.append(create("p", "searxng-tool-result", fallbackText));
			} else if (typeof output === "string") {
				const trimmed = output.trim();
				if (trimmed && trimmed.length <= 2000) {
					root.append(create("p", "searxng-tool-result", trimmed));
				} else {
					root.append(create("p", "searxng-tool-empty", "No results."));
				}
			} else {
				root.append(create("p", "searxng-tool-empty", "No results."));
			}
		}
	} else {
		root.append(create("p", "searxng-tool-status", "Searching…"));
	}

	container.append(root);
	return cleanup;
}

export function activate(ctx) {
	ctx.registerSettings((container, signal) =>
		mountSettings(ctx, container, signal),
	);
	ctx.registerToolRenderer({
		toolName: "searxng_search",
		mount: mountSearxngTool,
	});
}
