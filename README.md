<div align="center">
  <h1>@cyanheads/met-museum-mcp-server</h1>
  <p><b>Search the Metropolitan Museum of Art collection, browse it by department or update date, fetch full artwork records and open-access images via MCP. STDIO or Streamable HTTP.</b>
  <div>5 Tools • 1 Resource</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.11.3-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/met-museum-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/met-museum-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/met-museum-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0%2B-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/met-museum-mcp-server/releases/latest/download/met-museum-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22met-museum-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fmet-museum-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://met-museum.caseyjhand.com/mcp](https://met-museum.caseyjhand.com/mcp)

</div>

---

## Overview

The Metropolitan Museum of Art's collection of 500,000+ works spanning 5,000 years. Search by keyword, filters, or both, browse by department, and fetch full object records with provenance and CC0 open-access images. In clients that support MCP Apps, open a gallery to compare works and share a selected record with the model.

### Tools

| Tool | Description |
|:---|:---|
| `met_list_departments` | Return all 19 curatorial departments with their numeric IDs and display names |
| `met_search_collections` | Search the collection by keyword, filters, or both, optionally matching keywords in titles, tags, or artists and cultures only, with filters for department, date range, object type, geography, image availability, on-view status, and highlight designation |
| `met_list_objects` | List every object ID in a department, every object created or revised since a date, or both, without a keyword |
| `met_get_object` | Fetch full records for one or more object IDs — metadata, provenance, artist info, CC0 image URLs, tags, and Wikidata links — optionally with up to 3 CC0 images as image content |
| `met_open_explorer` | Open a gallery for the whole collection, a department, or a filtered search |

### Resources

| Resource | Description |
|:---|:---|
| `ui://met-open-explorer/app.html` | Gallery and object details for `met_open_explorer` |

## Capability reference

### `met_list_departments` <sub>tool</sub>

- No input; returns all 19 curatorial departments, each a numeric `departmentId` with its `displayName` (e.g., "Egyptian Art")
- `departmentId` values are the valid input for the `departmentId` filter on `met_search_collections` and `met_list_objects`
- Typed errors: `upstream_blocked`, `upstream_unavailable` (the Met answered 500/502/503/504 through every retry), `upstream_rate_limited` (the Met answered 429), and `retry_deadline_exceeded` (the call's time budget ran out)

---

### `met_search_collections` <sub>tool</sub>

- Keyword `q` (optional when at least one filter other than `matchField` is set, defaulting to `"*"` and echoed as `q="*"` in `effectiveQuery`; pass a keyword, or `"*"` for the whole collection, when no active filter is set), matched across all text fields unless `matchField` narrows it to `"title"`, `"tags"`, or `"artistOrCulture"` (the attributed artist or the culture). Filters: `departmentId`, `medium` (one object type, case-sensitive, e.g. `"Paintings"`; one object can match several, so counts split by `medium` can overlap), `dateBegin`/`dateEnd` (integer years, negative = BCE, set together; an object matches only when its whole date span lies inside the window), one `geoLocation` (a whole place, case-sensitive, e.g. `"Greece"`), `hasImages`, `isOnView`, and `isHighlight` (`true` only)
- For an accession lookup, use the full number including part letters, such as `17.87.3a, b`. A base number can put nearby works first. Retry with a known suffix or compare `accessionNumber` on candidates from `met_get_object`.
- Search checks the year pair and its order, then clamps each bound to −2,147,483,648 through 2,147,483,647. The `notice` lists each adjustment and `effectiveQuery` shows the years sent to the Met.
- Up to 500 IDs per page (default 20), paged by `offset` / `nextOffset` through the first 10,000 matches; `total` reports the full count. `departmentId` 7 (The Cloisters) and 17 (Medieval Art) share one result set at the Met, so a page can hold fewer than `limit` IDs, which a `notice` flags
- When a local Open Access CSV mirror is configured (`MET_MIRROR_PATH`), `rows` and `rowsAsOf` accompany returned `objectIDs` with zero extra Met API requests; any ID missing from the export is reported in `notice`
- Zero matches is a result with a `notice`, not an error; every result echoes the applied query as `effectiveQuery`. Typed errors: `invalid_date_range`, `invalid_filter` (whitespace-only `q`, `medium`, or `geoLocation` is always rejected; form blanks `""`, `[]`, and `[""]` on optional filters normalize to unset under default `MET_BLANK_FILTERS_AS_UNSET=true` and reject when `false`, while `q: ""` is always rejected), `missing_query` (when `q` is omitted and no active filter other than `matchField` is set, including after form blanks normalize to unset), `invalid_department`, `upstream_blocked`, `upstream_unavailable`, `upstream_rate_limited`, `retry_deadline_exceeded`

---

### `met_list_objects` <sub>tool</sub>

- Filters `departmentId` (from `met_list_departments`) and `updatedSince` (`YYYY-MM-DD`, records created or revised on or after that day; `""` follows `MET_BLANK_FILTERS_AS_UNSET`), alone or together; with neither, the whole collection (over 500,000 IDs). Up to 500 IDs per page (default 20) in ascending order, paged by `offset` / `nextOffset` with no depth limit
- When a local Open Access CSV mirror is configured (`MET_MIRROR_PATH`), `rows` and `rowsAsOf` accompany returned `objectIDs` with zero extra Met API requests; any ID missing from the export is reported in `notice`
- An empty list is a result with a `notice`, not an error; every result echoes the applied filters as `effectiveQuery`. Typed errors: `invalid_department`, `invalid_date` (an impossible date such as `2026-02-30`), `upstream_blocked`, `upstream_unavailable`, `upstream_rate_limited`, `retry_deadline_exceeded`
- Lists are cached for up to an hour, so a record revised in the last hour may not appear yet

---

### `met_get_object` <sub>tool</sub>

- Fetches 20 distinct IDs per call, from `met_search_collections` or `met_list_objects`; a list of up to 500 is accepted, and the IDs past the first 20 come back in `remainingIDs`. The index can list IDs the Met no longer serves, so drop an ID that 404s
- Partial success: per-ID errors land in `failed[]`, and the call fails only when every ID does (`all_not_found`, `upstream_blocked`, `upstream_rate_limited`, `retry_deadline_exceeded`, `upstream_unavailable`, or `all_failed`)
- Non-public-domain objects (`isPublicDomain` / `hasCC0Image`) return empty `primaryImage`, `primaryImageSmall`, and `additionalImages`. `includeImages: true` attaches the CC0 image (about 600 px) of the first 3 records that have one as image content in `content[]` only, with each record's outcome in `images[]`
- Attachments can follow one redirect within the two Met image origins listed below. A failed image leaves the record available.
- `measurements[].elementMeasurements` keeps numeric values. Text labels known spatial measurements in cm and `Weight` in kg. Unrecognized axes keep their values with the label “unit unknown”.
- Catalog prose preserves embedded line breaks across both surfaces, decodes XML, HTML Latin-1 letter, and numeric character references, and strips exact `<i>`/`<em>` tags.

---

### `met_open_explorer` <sub>tool</sub>

- Omit all inputs to browse the collection or pass just `departmentId` to browse a department. Supply `q` or any other search filter to search. Filters alone use `q: "*"`. Under default `MET_BLANK_FILTERS_AS_UNSET=true`, form-blank optional fields (`""`, `[]`, `[""]`) normalize to unset, so an all-blank or `departmentId`-only form browses via `met_list_objects`.
- The tool returns the starting tool and its arguments as `tool` and `seed`. On a text-only host, call that tool with the seed, then pass the returned IDs to `met_get_object`.

---

### `ui://met-open-explorer/app.html` <sub>resource</sub>

- MCP Apps hosts load this view for `met_open_explorer`. The gallery requests up to four records per page and follows `nextOffset` even on short or empty department pages.
- Select a work to inspect it, including records without images. Sharing sends the selected record to the model without fetching it again.
- Previous and Next reopen the 20 most recently viewed pages without calling the tools again. After a load or retry finishes, buttons that need fresh data show a one-minute countdown. On a partial page, Retry fetches only the missing records.
- The view allows previews from `https://images.metmuseum.org` and `https://images2.metmuseum.org`. If the preview fails, you can still inspect and share the record.

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

Met Museum-specific:

- 500K+ artworks spanning 5,000 years from the Met's public collection API
- CC0 open-access data from [The Metropolitan Museum of Art](https://www.metmuseum.org/) — free to use without permission or attribution
- Parallel batch fetching with configurable concurrency for `met_get_object`
- Linked data on every object — Getty ULAN and AAT URLs, Wikidata entity URLs for artists, tags, and works
- Met API failures surface on calls to the Met as typed errors (`upstream_blocked` for a 403 firewall block, `upstream_unavailable` for 5xx, `upstream_rate_limited` for 429), never as the Met's raw error page
- `met_get_object` stops requesting the rest of a batch once the Met is blocking, down, or throttling, so a bad batch costs only a few requests

Agent-friendly output:

- Provenance on every record: `isPublicDomain` and `hasCC0Image` flags show which images can be displayed
- Partial failure reporting: `met_get_object` returns `objects` and `failed` arrays, so successes arrive alongside per-ID errors
- Truncation signaling: `met_search_collections` and `met_list_objects` return `total`, `returned`, `truncated`, `remaining`, `nextOffset`, and the resolved `offset`
- Published agent skill: `met-museum-guide` (`skill://met-museum-guide/SKILL.md`) carries the checks for fetch budgets, attributions, date windows, searches past 10,000 matches, and `geoLocation` matches

## Getting started

### Public Hosted Instance

A public instance is available at `https://met-museum.caseyjhand.com/mcp` — no installation required. Point any MCP client at it via Streamable HTTP:

```json
{
  "mcpServers": {
    "met-museum-mcp-server": {
      "type": "streamable-http",
      "url": "https://met-museum.caseyjhand.com/mcp"
    }
  }
}
```

### Self-Hosted / Local

Add the following to your MCP client configuration file.

```json
{
  "mcpServers": {
    "met-museum-mcp-server": {
      "type": "stdio",
      "command": "bunx",
      "args": ["@cyanheads/met-museum-mcp-server@latest"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio",
        "MCP_LOG_LEVEL": "info"
      }
    }
  }
}
```

Or with npx (no Bun required):

```json
{
  "mcpServers": {
    "met-museum-mcp-server": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@cyanheads/met-museum-mcp-server@latest"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio",
        "MCP_LOG_LEVEL": "info"
      }
    }
  }
}
```

Or with Docker:

```json
{
  "mcpServers": {
    "met-museum-mcp-server": {
      "type": "stdio",
      "command": "docker",
      "args": [
        "run", "-i", "--rm",
        "-e", "MCP_TRANSPORT_TYPE=stdio",
        "ghcr.io/cyanheads/met-museum-mcp-server:latest"
      ]
    }
  }
}
```

For Streamable HTTP, set the transport and start the server:

```sh
MCP_TRANSPORT_TYPE=http MCP_HTTP_PORT=3010 bun run start:http
# Server listens at http://localhost:3010/mcp
```

### Prerequisites

- [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).
- No API key required — the Met Collection API is public and unauthenticated.

### Installation

1. **Clone the repository:**

```sh
git clone https://github.com/cyanheads/met-museum-mcp-server.git
```

2. **Navigate into the directory:**

```sh
cd met-museum-mcp-server
```

3. **Install dependencies:**

```sh
bun install
```

4. **Configure environment:**

```sh
cp .env.example .env
# edit .env as needed (all vars are optional)
```

## Configuration

All configuration is validated at startup via Zod schemas in `src/config/server-config.ts`.

| Variable | Description | Default |
|:---|:---|:---|
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http` | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port | `3010` |
| `MCP_SESSION_MODE` | HTTP session mode: `auto`, `stateful`, or `stateless` | `stateless` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth` | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`) | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only) | `<project-root>/logs` |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log each failed tool call's arguments and result, redacted by key name and capped at `LOG_TOOL_FAILURE_PAYLOAD_MAX_BYTES` (default `16384`). A secret inside a free-form value is not redacted. | `false` |
| `OTEL_ENABLED` | Enable OpenTelemetry instrumentation | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |
| `MET_BASE_URL` | Met Collection API root; override for local stubs | `https://collectionapi.metmuseum.org/public/collection` |
| `MET_REQUEST_TIMEOUT_MS` | Per-request HTTP timeout in milliseconds | `10000` |
| `MET_CALL_DEADLINE_MS` | Time budget in milliseconds for one tool call, retries included; exceeding it fails with `retry_deadline_exceeded` | `30000` |
| `MET_BATCH_CONCURRENCY` | Max parallel fetches in `met_get_object` (1–20) | `5` |
| `MET_CLAMP_LIMITS` | Read a `limit` above 500 on `met_search_collections` and `met_list_objects` as a 500-ID page, with a notice, instead of rejecting it; `false` makes 500 the schema maximum | `true` |
| `MET_BLANK_FILTERS_AS_UNSET` | Read form-submitted blank optional filters (`""`, `[]`, `[""]`) as unset on read-only tools instead of rejecting them; `false` rejects blank optional filters. Whitespace-only values are always rejected. | `true` |
| `MET_MIRROR_PATH` | Filesystem path to the opt-in local SQLite mirror of the Met Open Access CSV; unset disables the mirror and opens no SQLite file | unset (disabled) |
| `MET_MIRROR_REFRESH_CRON` | Cron expression, in the host's time zone (UTC in the Docker image), for weekly background refreshes in HTTP mode when `MET_MIRROR_PATH` is set (ignored on stdio); set to `off`, `false`, or `disabled` to disable scheduled refresh | `0 15 * * 1` |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Local Open Access CSV mirror

Set `MET_MIRROR_PATH` to enable an opt-in local SQLite mirror of the Met's [Open Access CSV](https://github.com/metmuseum/openaccess) (CC0, The Metropolitan Museum of Art). When initialized, `met_search_collections` and `met_list_objects` attach normalized summary `rows` (`title`, `objectName`, `artistPrefix`, `artistDisplayName`, `artistSuffix`, `artistRole`, `objectDate`, `accessionNumber`, `creditLine`, `GalleryNumber`, and `isPublicDomain`) and the export commit date (`rowsAsOf`) for every returned ID present in the export with zero extra Met API requests.

During ingest, the mirror modifies source text from the CSV as follows: decodes XML, HTML Latin-1 letter, and numeric character references; removes exact `<i>`/`<em>` tags; selects the first `|`-delimited artist slot whose `Artist Role` is not a non-maker role (`Former Attribution`, `Sitter`, `Subject`, `Dedicatee`, `Person in Photograph`, `Subject of book`, `Organization in Photograph`), falling back to slot 0 when all slots are excluded, to populate `artistPrefix`, `artistDisplayName`, `artistSuffix`, and `artistRole` (because the export lists contributors in cross-reference order rather than the Met's display order, multi-contributor works can name a different lead in mirror `rows` than `met_get_object` — for example, object `345205` leads with editor Lucy Audubon in `rows` and author Robert Williams Buchanan on `met_get_object` — so call `met_get_object` to settle attribution); extracts the trimmed final `|`-delimited English segment on `Asian Art` titles (keeping `|` verbatim in other departments) and maps blank titles (common on Asian Art works) to `null` (rendered in `content[]` as `(title not in export — use met_get_object)`); and normalizes CRLF/CR breaks and trims trailing newlines. Existing mirrors upgraded from schema v1 to v2 clear stale rows and reset sync state so the next `mirror:refresh` re-ingests cleanly even when the upstream LFS digest is unchanged.

Initialize, refresh, and verify the mirror from a local repository checkout or inside the Docker image (a bare `npx` install ships no `@/*` path mapping for these `.ts` scripts):

```sh
MET_MIRROR_PATH=./data/met-mirror.sqlite bun run mirror:init
MET_MIRROR_PATH=./data/met-mirror.sqlite bun run mirror:refresh
MET_MIRROR_PATH=./data/met-mirror.sqlite bun run mirror:verify
```

Completed `init` and `refresh` runs execute a best-effort `PRAGMA wal_checkpoint(TRUNCATE)` so `<path>-wal` returns to 0 bytes whenever other connections are idle. When replacing `MET_MIRROR_PATH` manually (for example, swapping in a freshly built file), remove any `<path>-wal` and `<path>-shm` sidecars alongside the replacement, or stop writers and ensure `<path>-wal` is empty first. A running server that already opened the prior file refuses to open the replacement while a non-empty `-wal` from the prior file remains (never writing to the replacement) and recovers automatically once `-wal` is removed, emptied to 0 bytes, or replaced; a brand-new server process opening a replaced file beside an uncheckpointed orphaned `-wal` cannot distinguish it from valid WAL recovery frames because SQLite's WAL header carries no database identity.

In HTTP mode, when `MET_MIRROR_PATH` is set and `MET_MIRROR_REFRESH_CRON` is active, the server runs weekly refreshes in a separate child process so SQLite writes never block tool requests or `/healthz`. Hosted and default deployments leave `MET_MIRROR_PATH` unset.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker build -t met-museum-mcp-server .
docker run --rm -p 3010:3010 met-museum-mcp-server
```

The Dockerfile defaults to HTTP transport, stateless session mode, and logs to `/var/log/met-museum-mcp-server`. OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | Registers the tools, gallery resource and published skill, and initializes the Met service. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `src/mcp-server/tools` | Department, search, list, object and explorer tools. |
| `src/mcp-server/resources` | Gallery UI resource. |
| `src/services/met` | Met Collection API client — HTTP, call deadline, response normalization, cached object-ID lists — and the opt-in Open Access CSV SQLite mirror. |
| `tests/` | Unit and integration tests mirroring `src/`. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging, `ctx.state` for tenant-scoped storage
- Register new tools via the arrays in `createApp()` in `src/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## Data attribution

Data from [The Metropolitan Museum of Art Collection API](https://metmuseum.github.io/) and (when the local mirror is enabled) [The Metropolitan Museum of Art Open Access CSV](https://github.com/metmuseum/openaccess) (CC0).

## License

Apache-2.0 — see [LICENSE](LICENSE) for details.
