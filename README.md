# SearXNG Search for LearnHarness

A no-build community plugin for LearnHarness 0.9.0 (plugin API v1) that adds SearXNG web search to the teacher, prober, and practice agents, plus a plugin-owned deep-research worker available to the teacher as a background tool.

## What it provides

- `searxng_search`: JSON web search through the user-configured SearXNG instance.
- `searxng_research`: a teacher-only background tool that dispatches the plugin's `research` worker. The worker runs its own bounded tool loop with plugin search and a public-address-only `web_fetch` tool, then submits a structured brief.
- A dedicated settings page under **Settings → Community plugins → SearXNG** for the SearXNG endpoint.
- Transcript rendering for `searxng_search` results in teaching and practice sessions.
- Additive instructions telling the agents when to prefer the plugin's search and research tools and to cite source URLs.

## Installation

1. Copy or clone this project folder into the LearnHarness plugins directory as `searxng`, so the layout is `<plugins-directory>/searxng/dist/{manifest.json,main.js,backend.cjs,styles.css}`.
2. In LearnHarness, open **Settings → Community plugins**, refresh the installed-plugin list, and enable **SearXNG Search**.
3. Restart LearnHarness after changing already-loaded plugin code; Refresh discovers packages, it does not hot-reload JavaScript.

The plugin has no build step and no npm dependencies. Both entries use plain JavaScript with Node built-ins only (`fetch`, `node:http`, `node:https`, `node:dns`, `node:net`, `node:fs`, `node:path`, `node:crypto`). Sibling `data/` is created at runtime for plugin records and must be preserved across updates; it is never part of the distributed `dist/` tree.

## Settings and behavior

The settings page stores one value in `<ctx.dataDirectory>/config.json`:

```json
{ "endpoint": "https://searxng.example.org" }
```

The host does not persist plugin settings, so the frontend calls backend operations through `ctx.call`/`ctx.handle`:

- `getConfig` reads the file fresh and returns `{ endpoint }`.
- `saveConfig` validates and normalizes the endpoint, writes atomically through a temporary file plus rename, and returns the normalized value. An empty string clears the endpoint.
- `testConnection` reads the stored endpoint and runs a tiny query through the same SearXNG adapter, returning `{ ok: true }` or `{ ok: false, error }` without throwing into the route.

Endpoint normalization follows the retired native SearXNG rules: trim; require a URL that parses; allow only `http:` and `https:`; reject credentials, query strings, and fragments; strip trailing slashes from the path; store `${origin}${pathname}`. Private, LAN, and tailnet hosts are intentionally allowed because the endpoint is explicit administrator configuration, not model-chosen input.

Search result rendering is DOM-only with no HTML injection. Successful results appear as a compact ordered list with clickable sources and collapsed snippets; only `http:`/`https:` URLs become links, while other URL shapes fall back to plain text. Pending calls show the query with a searching status, failures show the sanitized error, and missing configuration points back to the plugin settings page.

The adapter requests `GET <endpoint>/search?q=<query>&format=json&pageno=1` with `accept: application/json` and `redirect: "manual"`. It deliberately sends no `safesearch` parameter, so the instance's own policy remains authoritative. Results are bounded to 20 rows, titles are clipped to 300 characters, overlong URLs (over 2048 characters) and non-HTTP(S) URLs are dropped, snippets are compacted, and the aggregate mapped text is capped at 32 KiB. Requests time out after 30 seconds and are combined with the caller's cancellation signal.

## Research worker design

The native researcher is an isolated agent that only receives host built-in tools; it cannot see plugin tools. Replacing or extending it from a plugin is not supported. This plugin therefore owns a `research` worker registered with `ctx.workers.register` and exposes it to the teacher through `ctx.createBackgroundTool` as `searxng_research`.

The background tool's pure `prepare` step awaits the model catalog and selects an explicit model in this order:

1. `catalog.rolePins.researcher`
2. `catalog.slots.strong`
3. `catalog.slots.cheap`

It builds a `PluginModelSpec` containing `provider`, `id`, and an optional `thinkingLevel`, starts the worker with `maxTurns: 16` and `timeoutMs: 300000`, and fails with a clear setup error if none of those choices is configured. Its `format` step embeds the submitted brief on success and reports the terminal status plus safe error message on failure.

The worker instructions ask for 2–4 searchable facets, varied-angle searches, fetching the most promising sources, and a standalone brief with Summary, numbered Findings with inline links, Sources kept/dropped, and Gaps. The worker must finish by calling the host-owned `submit_result` tool with `{ "brief": "..." }`; plain final text is not a completed result. The result schema limits the brief to 30,000 characters, and `validateResult` rejects whitespace-only briefs.

The worker's tools are created fresh for each accepted task and honor both the worker lifetime signal and the activation signal:

- `searxng_search` uses the same SearXNG adapter and reads configuration fresh on every call.
- `web_fetch` fetches model-chosen public URLs and converts HTML or plain text into readable output.

Both return sanitized error text to the model instead of throwing out of the tool loop.

## Security bounds

- **Endpoint validation:** only HTTP(S) base URLs without credentials, query strings, or fragments are accepted. The saved record is re-validated when read; corrupt files and files carrying a newer format version are refused rather than silently overwritten.
- **Sanitized errors:** SearXNG failures use a dedicated safe error class. Response bodies, the configured endpoint URL, credentials, and raw fetch/stream exceptions are never echoed into tool results or route errors. Redirect responses are not followed and their bodies are cancelled.
- **Bounded SearXNG reads:** declared `content-length` over 2 MiB is rejected, streamed reads stop at a hard 2 MiB cap and cancel the reader, invalid JSON or non-array `results` fail safely, and mapped output is bounded per row and in aggregate.
- **Public-only model fetch guard:** `web_fetch` accepts only HTTP(S) URLs and refuses non-public addresses using the same IPv4/IPv6 non-public block list as the native safe-fetch guard. Every DNS answer is validated before connecting, a custom lookup returns a pre-validated address, and the connected socket's remote address is checked again after connection. Up to five redirects are followed manually, with URL validation, DNS validation, and socket validation repeated for each hop. Request bodies are capped at 5 MiB with both declared-length and streamed checks, binary media and PDFs are refused without downloading the body, and output is capped at 40,000 characters with a truncation marker.
- **Administrator endpoint scope:** the public-only rule applies to model-chosen fetch URLs. SearXNG itself may be a private, LAN, or tailnet service because the user explicitly configures it.

## Model requirement for `searxng_research`

The background research tool requires an explicitly configured model. At least one of the following must be available in the host catalog: a model pinned for the `researcher` role, a configured `strong` slot, or a configured `cheap` slot. No implicit provider, API-key, or factory model fallback is invented.

## Limitations

- The built-in `web_search` and built-in researcher remain unchanged. The plugin cannot replace built-in tools or remove the built-in research tool; its instructions only advise preferring the plugin tools when SearXNG is configured.
- The plugin never overrides `safesearch`; the SearXNG instance default applies.
- The plugin's `web_fetch` does not parse PDFs. PDF URLs and PDF responses return a short unsupported message instead of being downloaded. There is no OCR or binary document extraction.
- HTML conversion is intentionally lightweight: it strips non-content elements, decodes common entities, collapses whitespace, preserves the page title, and emits readable text rather than full-fidelity Markdown.
- Search and fetch operations are bounded by the stated caps and are cooperative with cancellation; they do not run in a separate process.

## Testing

Run the Node built-in test suite (no dependencies) from the project root:

```sh
npm test
```

or directly:

```sh
node --test tests/*.test.mjs
```

The tests use a fake plugin context and an ephemeral local HTTP server on `127.0.0.1`; they do not contact the public internet.
