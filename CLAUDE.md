# transit-mcp-worker

Remote MCP server for Israeli public transit on Cloudflare Workers (free plan).
Tools: `geocode` (OpenStreetMap Nominatim) and `directions` (Bus Nearby API, compacted, Israel time).
Port of Shmuelmb/busnearby-mcp plus the patches from castroi/transit-mcp (the old Render/Docker version).

## Live

- `https://transit-mcp.foondy.uk/mcp` (custom domain, set in `wrangler.jsonc` `routes`)
- `https://transit-mcp-worker.idan-castro.workers.dev/mcp`
- Used by the Claude connector and by the web apps `https://kid-llm.vercel.app` and
  `https://paia-umber.vercel.app`.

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
- CORS: only origins in `ALLOWED_ORIGINS` (currently `https://kid-llm.vercel.app` and `https://paia-umber.vercel.app`). Other browser
  origins get 403. Requests without an `Origin` header (server-side clients such as Claude
  connectors) always pass. Add new app domains to `ALLOWED_ORIGINS`.
- No authentication (public transit data). Anyone may call it, so protect upstream identities:
  max 10 messages per batch, max 2 `geocode` calls per batch.
- `geocode` follows the Nominatim policy (https://operations.osmfoundation.org/policies/nominatim/):
  identifying `User-Agent`; calls spaced about 1 s apart per isolate; OSM attribution in every
  result; off switch via the `GEOCODE_DISABLED` variable (dashboard, no deploy); queries max 200 chars.
- `geocode` cache: memory (max 500 entries) plus Cache API `geocode-v3` (works on the custom domain
  only, not workers.dev; per data center). Key = SHA-256 of version|locale|normalized query, never the
  raw text. TTL 1 day, empty results 1 hour, errors never. Queries containing digits (street
  addresses) are never cached, so the cache cannot reveal that an address was searched.
- `geocode` ranks train stations, then bus stations/terminals, then bus stops, then other places
  (`kind` field). `src/stations.js` lists the 68 rail stations' official names (from
  lirantal/railil, Apache-2.0). If the query has station words and matches a station, or matches
  exactly one station, the Worker searches Nominatim for the official name ("כפר ברוך" ->
  "מגדל העמק - כפר ברוך"), because a town crowds out its station. Otherwise it runs two searches:
  normal and `layer=poi`. Duplicate places (same name and point) are merged. Matching drops the
  Hebrew article "ה" ("האוניברסיטה" = "אוניברסיטה"). Words like "תחנת רכבת"/"train station" are removed first (they stop
  Nominatim from matching); "תחנה מרכזית", "bus station" and "רכבת קלה" are kept (part of names).
- Bus Nearby's own `/geocode` (station database) is behind an anti-bot challenge and refuses
  server-side requests, so it cannot be used.
- The tool list never holds a date: it is the same text on every call. The `date` description used to give
  today and the next 6 days, but clients keep the list (kid-llm until a parent loads it again), so the date
  went stale, and kid-llm, which turns off a tool whose definition changed, would do so every day. The client
  gives the model the date (kid-llm sends today and the next 6 days with weekdays: with only today, the eval
  of 21 Dec 2026 saw "on Thursday" sent as Friday's date).
- `directions` results start with `now` (current Israel weekday, date and time) and, when the requested
  date and time is more than 10 minutes past, a `warning` telling the model to call again without them: a
  model asked "in the next two hours" at 17:15 sent 15:15 (models have no clock; tool lists may be cached,
  so the time can't go in a description).
- `directions` description tells models to pass the user's time exactly: requesting 13:55 for a
  13:54 train made Bus Nearby return a route 30 minutes slower than requesting 13:50.
- Limits (the server is open to anyone, and Bus Nearby may block it): a request 32 000 bytes (no more is read), a batch 2
  `directions` calls, a place 400 characters (a geocode name is up to 300) with coordinates that exist, other
  texts 200. `numItineraries` and `maxWalkDistance` are brought into 1-10 and at most 10 000 m, not refused.
  Lengths are checked before `PLACE_RE`, which is quadratic on long digit runs. At most 10 routes of 30 legs go
  back, each name one line, cut to 200 characters (geocode names 300), without hidden characters. A route with a broken or missing part is left out whole, never shown with a leg missing. None of this is a rate limit.
- Bus Nearby answers a date or time it can't read as if none was given, with no error (seen live 23 Dec 2026:
  "3pm" gave routes from now, "24/12/2026" gave today's). So `date` must be a real YYYY-MM-DD, and clear times
  ("3 p.m.", "15:00:00") are turned into HH:MM; anything else is refused. In `directions`, null and "" count as not
  given: kid-llm tells the model only that a tool failed, so a call refused without need costs an answer. It answers lower-case modes with 404, so
  they are sent in upper case.
- These rules are not in the tool descriptions: a changed definition turns the tool off in kid-llm until a
  parent approves it.
- Tests: `node --test` (upstream APIs mocked); `.github/workflows/test.yml` runs them on every pull request
  and on `main`. Cloudflare deploys `main` without waiting for them. Add tests with every change.
- Eval (`eval/`): cases (public places only, never a user's real chat), code checks, and a plain
  OpenAI-compatible client for Venice (`include_venice_system_prompt: false`, no
  skill; the only system text is the date line and, unless the run's `clock` is off, the time line: `dateLine` and `timeLine` in `eval/checks.js`, word for word as kid-llm sends them in its tools mode; change them together). Tool descriptions come from the checkout; tools run on the live Worker (GitHub Actions
  can't reach Bus Nearby directly). Started by hand from Actions (`eval.yml`). The `VENICE_API_KEY`
  secret lives in the `eval` environment (main only, owner approval), so code on another branch
  can't read it. Spending limits: max 3 models per run, 1-10 repeats, 4000 output tokens per reply,
  4 tool calls per round and 12 per conversation; geocode answers are reused within a run. Actions
  are pinned to commit IDs. The summary lists, for each failed check, what the model sent or wrote
  (made plain: no markdown characters, short). A relative time ("in two hours", `inMinutes` in a
  case) is graded by `relative_time`: any directions call within 10 minutes of it, so a model that asks for now first and
  reads the time there passes. Time, `arriveBy` and date are graded on the first
  directions call (later calls may explore other times). Answers may state tool times, trip
  durations (`durationMin` as H:MM) and the user's own times (also as 12-hour twins). Answer times are read
  with AM/PM ("8:36 PM" = 20:36, e.g. the `now` time). Cases with a
  date use weekdays, never "tomorrow" (it can land on Shabbat); run the eval Sunday to Thursday, the
  summary warns otherwise. Description variants (`eval/variants/<name>.json`, `append` or
  `description` per tool, with a `why`) are chosen in the Run form and change descriptions for that
  run only: measure a wording there, then move the winner into `src/index.js` (main deploys). The
  summary lists plumbing failures and why a reply ended (e.g. `length` = max_tokens reached). Clock
  times in an answer that no tool returned fail, slack advice too (owner's choice, Dec 2026). Failures outside the model (HTTP errors, timeouts) are "plumbing", reported apart. Not
  the kid-llm `llm-providers` package: its limits, crypto and sharing rules don't belong here.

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
- Live geocode on 18 Dec 2026 found nothing for "רכבת קלה אלנבי" (while "אלנבי תל אביב" finds the
  light rail station) or for "בית החולים רמב"ם חיפה" (English "Rambam Hospital Haifa" works). Both
  are eval cases.
