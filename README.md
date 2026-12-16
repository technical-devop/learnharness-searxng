# SearXNG Search for LearnHarness

A community plugin for LearnHarness that adds SearXNG web search to the teacher, prober, and practice agents, plus a plugin-owned deep-research worker available to the teacher as a background tool.

## About

LearnHarness 0.9.0 ships with a built-in web search tool and a built-in researcher, neither of which can use SearXNG. This plugin adds a separate path: it gives agents a `searxng_search` tool that queries an administrator-configured SearXNG instance, and it gives the teacher a `searxng_research` background tool that runs a small research worker and returns a structured brief. The plugin also adds a settings page and transcript rendering for search results. It changes nothing about the built-in tools.

Plugin id `searxng`, name SearXNG Search, manifest version 1.0.0, plugin API v1. Requires LearnHarness 0.9.0 or later.

## Features

- `searxng_search` tool for the teacher, prober, and practice agents. Queries the configured SearXNG instance and returns a JSON array of title, URL, and snippet results.
- `searxng_research` background tool for the teacher only. Dispatches the plugin-owned `research` worker, which searches with its own instructions, reads promising pages with a public-address-only `web_fetch` tool, and submits a structured brief through the host background-job pipeline.
- Settings page under Settings → Community plugins → SearXNG for the SearXNG endpoint, with Save and Test connection actions.
- Transcript rendering for `searxng_search`: a compact ordered list of sources with clickable http(s) links and compact snippets, a searching state while the call runs, sanitized error text on failure, and a not-configured message that points to the settings page. URLs with unsafe schemes stay plain text.
- Additive agent instructions that prefer these tools when SearXNG is configured and ask agents to cite source URLs.

## Requirements

- LearnHarness 0.9.0 or later, on Windows, macOS, or Linux (desktop app or browser mode).
- A reachable SearXNG instance with the JSON search API available at `GET <endpoint>/search?q=...&format=json&pageno=1`.
- A configured model for `searxng_research`: the `prepare` step awaits the host model catalog and picks the `researcher` role pin first, then the `strong` slot, then the `cheap` slot. If none is configured, the tool returns a clear setup error.

## Installation

Use the public GitHub repo: [technical-devop/learnharness-searxng](https://github.com/technical-devop/learnharness-searxng)

Option 1: release zip.

1. Open the [v1.0.0 GitHub Release](https://github.com/technical-devop/learnharness-searxng/releases/tag/v1.0.0) and download the searxng-1.0.0.zip asset.
2. Extract it so the layout is `<plugins-directory>/searxng/dist/manifest.json` (alongside `main.js`, `backend.cjs`, and `styles.css`).

Option 2: clone from source.

```sh
git clone https://github.com/technical-devop/learnharness-searxng.git <plugins-directory>/searxng
```

The repo root already contains `dist/`, so there is nothing to build and no `npm install` step at runtime.

Then, in LearnHarness:

1. Open Settings → Community plugins. Use the folder button to open the plugins folder if needed. The default Windows path is `%APPDATA%\LearnHarness\data\plugins`; macOS and Linux use the analogous folder under the LearnHarness app data directory.
2. If restricted mode is shown, exit it first.
3. Refresh the plugin list, enable SearXNG Search, and restart LearnHarness.

## Configuration

Open Settings → Community plugins → SearXNG and enter the base URL of the SearXNG instance, for example `https://searxng.example.org`. Save validates and normalizes the value; Test connection runs one tiny query through the same adapter.

Endpoint rules:

- http or https only.
- No credentials, no query string, no fragment.
- A path is allowed, for example `https://example.com/searx`. Trailing slashes are stripped.
- Private, LAN, and tailnet endpoints are allowed, because the administrator sets the endpoint directly. The public-address restriction below applies to model-chosen fetch URLs, not to this field.

The setting is stored at `<learning-data>/plugins/searxng/data/config.json`. The host does not persist plugin settings, so the plugin reads and writes this file itself. Saves are atomic through a temporary file plus rename. Corrupt files and files carrying a newer format version are refused with an error rather than silently overwritten.

## Usage

Once the endpoint is saved, agents use the tools directly.

Search for recent sources from a lesson:

```text
query: "SearXNG search API json format pageno"
count: 5
```

The tool returns text containing a JSON array such as:

```json
[{ "title": "Example page", "url": "https://example.com/page", "snippet": "Short excerpt." }]
```

Start background research as the teacher:

```text
question: "How does SearXNG federate search results?"
```

The worker runs with `maxTurns: 16` and a 300000 ms timeout (5 minutes). It breaks the question into 2 to 4 facets, searches from several angles, fetches the most promising pages, and finishes with a standalone brief containing Summary, numbered Findings with inline links, Sources kept and dropped, and Gaps. The result schema limits the brief to 30,000 characters, and whitespace-only briefs are rejected.

## Security and limits

SearXNG requests:

- `accept: application/json`, redirect mode `manual`, so 3xx responses fail instead of being followed.
- 30 s timeout, combined with the caller cancellation signal.
- No `safesearch` parameter is sent. The instance policy stays authoritative.
- Declared content-length over 2 MiB is rejected; streamed reads stop at a hard 2 MiB cap with the reader cancelled.
- At most 20 results. Titles clip at 300 characters. Snippets are whitespace-collapsed. URLs longer than 2048 characters and non-http(s) URLs are dropped. Aggregate mapped text is capped at 32 KiB.
- Error messages are sanitized. Response bodies, the endpoint, credentials, and raw fetch exceptions are never echoed into tool results or route errors.

Model-chosen `web_fetch` in the research worker:

- Accepts only http and https URLs without credentials. PDF URLs are refused without downloading.
- Allows only public internet addresses. Every resolved DNS address, every redirect hop, and the connected socket address are checked against the IPv4 and IPv6 non-public block lists, which include loopback, private, link-local, and cloud metadata ranges.
- Follows up to 5 redirects manually, revalidating each hop.
- 30 s timeout and 5 MiB response cap, with declared-length and streamed checks.
- Refuses binary and media content types, including PDFs, without downloading the body. HTML is converted to readable text with the page title preserved; plain text and markdown pass through.
- Output is capped at 40,000 characters with a truncation marker.

Other bounds worth knowing: `searxng_search` accepts queries up to 2000 characters and a per-call count of 1 to 10. `searxng_research` accepts questions up to 2000 characters and optional context up to 4000 characters. The plugin does not parse PDFs, run OCR, or run a model loop beyond the research worker. Search and fetch calls honor cancellation and do not run in a separate process.

## Limitations

- The built-in `web_search` and the built-in researcher subagent are unchanged and cannot use SearXNG. The plugin adds separate tools and instructions instead.
- The plugin never overrides `safesearch`; the SearXNG instance default applies.
- The plugin `web_fetch` does not parse PDFs. PDF URLs and PDF responses return a short unsupported message.
- HTML conversion is intentionally lightweight: non-content elements are stripped, entities are decoded, whitespace is collapsed, and the page title is kept. The output is readable text, not full-fidelity Markdown.

## Development and testing

Layout:

- `dist/manifest.json`: plugin manifest.
- `dist/main.js`: browser ES module for settings and transcript rendering.
- `dist/backend.cjs`: CommonJS backend for tools, worker, fetch guard, and config store.
- `dist/styles.css`: plugin styles.
- `tests/`: Node built-in test runner, no dependencies.

Run the suite from the project root:

```sh
npm test
```

or directly:

```sh
node --test tests/*.test.mjs
```

Other checks:

```sh
node --check dist/backend.cjs
```

There is no build step. The code is plain JavaScript using Node 26 built-ins. Tests use a fake plugin context and an ephemeral local HTTP server on `127.0.0.1` and do not contact the public internet. The plugin runs as trusted local code in the LearnHarness server. It is not sandboxed, and the app warns about community plugins.

## Contributing

Issues and pull requests are welcome on GitHub at [technical-devop/learnharness-searxng](https://github.com/technical-devop/learnharness-searxng). Keep changes covered by tests and preserve the security bounds described above.

## License

This plugin is licensed under the MIT License. See [LICENSE](LICENSE).

Last reviewed: 2026-12-15
