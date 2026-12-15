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

export function activate(ctx) {
	ctx.registerSettings((container, signal) =>
		mountSettings(ctx, container, signal),
	);
}
