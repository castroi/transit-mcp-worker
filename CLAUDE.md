# transit-mcp-worker

Remote MCP server for Israeli public transit on Cloudflare Workers (free plan).
Tools: `geocode` (OpenStreetMap Nominatim) and `directions` (Bus Nearby API, compacted, Israel time).
Port of Shmuelmb/busnearby-mcp plus the patches from castroi/transit-mcp (the old Render/Docker version).

## Live

- `https://transit-mcp.foondy.uk/mcp` (custom domain, set in `wrangler.jsonc` `routes`)
- `https://transit-mcp-worker.idan-castro.workers.dev/mcp`
- Used by the Claude connector and by the web app `https://kid-llm.vercel.app`.

## Deploy

- Cloudflare Workers Builds deploys every push to `main` (`npx wrangler deploy`). No local Node.js
  is needed; the owner works from an iPhone.
- `name` in `wrangler.jsonc` must equal the Worker's name in Cloudflare (`transit-mcp-worker`), or
  the build fails.
- Custom domain: Cloudflare creates the DNS record and certificate from `routes`. Deploy fails if a
  DNS record with that name already exists.

## Code

- `src/index.js`, plain JS, no dependencies, no build step. The MCP JSON-RPC layer (Streamable HTTP,
  stateless, JSON replies; GET returns 405) is hand-written on purpose: CPU budget (10 ms per request
  on the free plan) and no npm install. Cloudflare's `createMcpHandler` options such as
  `allowedHostnames`/`corsOptions` do not exist here; do not suggest them.
- CORS: only origins in `ALLOWED_ORIGINS` (currently `https://kid-llm.vercel.app`). Other browser
  origins get 403. Requests without an `Origin` header (server-side clients such as Claude
  connectors) always pass. Add new app domains to `ALLOWED_ORIGINS`.
- No authentication (public transit data). Anyone may call it, so protect upstream identities:
  max 10 messages per batch, max 2 `geocode` calls per batch.
- `geocode` follows the Nominatim policy (https://operations.osmfoundation.org/policies/nominatim/):
  identifying `User-Agent`; calls spaced about 1 s apart per isolate; OSM attribution in every
  result; off switch via the `GEOCODE_DISABLED` variable (dashboard, no deploy); queries max 200 chars.
- `geocode` cache: memory (max 500 entries) plus Cache API `geocode-v1` (works on the custom domain
  only, not workers.dev; per data center). Key = SHA-256 of version|locale|normalized query, never the
  raw text. TTL 1 day, empty results 1 hour, errors never. Queries containing digits (street
  addresses) are never cached, so the cache cannot reveal that an address was searched.
- `geocode` ranks train stations, then bus stations/terminals, then bus stops, then other places
  (`kind` field), from Nominatim's top 10.
- Tests: `node --test` (upstream APIs mocked). Add tests with every change.

## Known facts and lessons

- Bus Nearby returns 403 to GitHub Actions IPs but accepts Cloudflare (tested from AMS and LAX).
  Before moving hosts, test reachability with a throwaway probe Worker.
- Bus Nearby leg `from`/`to` objects carry `platformCode` (trains and some bus stops, often absent)
  and `stopCode` (the stop number on signs). The Worker returns them as `fromPlatform`/`toPlatform`
  and `fromStopCode`/`toStopCode` on transit legs.
- Measured CPU: 2-5 ms per call. Watch Metrics → CPU time; limit is 10 ms.
- A `TypeError`/"Load failed" in Safari can be a VPN or DNS problem on the phone, not CORS: first
  open the root URL in Safari on the same device.
- Never put Cloudflare Access ("Enable Access") in front of the domain: MCP clients cannot log in.
