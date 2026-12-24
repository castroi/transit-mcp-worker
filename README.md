# transit-mcp-worker

Remote MCP server for Israeli public transit, running on Cloudflare Workers.

- Endpoint: `https://<worker-host>/mcp` (Streamable HTTP, stateless, JSON responses)
- Tools:
  - `geocode` – place name to coordinates (OpenStreetMap Nominatim)
  - `directions` – transit routes between two points (Bus Nearby API), compacted, times in Israel local time

Port of [Shmuelmb/busnearby-mcp](https://github.com/Shmuelmb/busnearby-mcp) with the patches from
[castroi/transit-mcp](https://github.com/castroi/transit-mcp). No runtime dependencies.

## Deploy

Connected to Cloudflare Workers Builds: every push to `main` runs `npx wrangler deploy`.

## Test

```
node --test
```

Tests mock the upstream APIs; they check the MCP protocol handling and tool output. GitHub runs them on
every pull request and on `main`.

## Eval

`eval/` measures whether a model, given only the two tool descriptions and today's date with the next 6 days and the time (no other system text, no
skill), uses the tools correctly: geocode before directions, coordinates taken from geocode, the
user's time sent exactly, `arriveBy`, the date, the places, and no clock time in the answer that no
tool returned. Cases are public places only (`eval/cases.json`); the checks are code (`eval/checks.js`).

Run it from GitHub: Actions → "Transit tool eval" → Run workflow, with Venice model ids. It needs
the `VENICE_API_KEY` secret in a GitHub environment named `eval` (deployment branches: `main`
only; required reviewer: the owner), and costs tokens on that key. Each run is capped: at most 3
models, 10 repeats, 4000 output tokens per reply and 12 tool calls per conversation. Tool descriptions come from the
checked-out code; the tools run on the live Worker. Locally:

```
VENICE_API_KEY=... node eval/run.mjs --model <id> --repeats 3 [--variant only-tool-times]
```

`--clock off` (the "clock" field in the Run form) leaves out the time line that kid-llm sends in its tools mode, so a
run with it and one without show whether it helps; the cases with a relative time ("in two hours") are
graded by `relative_time`.

To try a new tool description without deploying it, add `eval/variants/<name>.json` and choose it
in the Run form; compare with a run without a variant on the same day.
