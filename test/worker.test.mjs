// Local tests with mocked upstream APIs. Run: node --test
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

let calls;
beforeEach(() => {
  calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).startsWith("https://nominatim.openstreetmap.org/")) {
      return Response.json([
        { place_id: 42, lat: "32.8130", lon: "34.9900", display_name: "Horev 2, Haifa" },
      ]);
    }
    if (String(url).startsWith("https://api.busnearby.co.il/directions")) {
      const t = Date.UTC(2026, 11, 2, 8, 0); // 10:00 Israel time
      return Response.json({
        plan: {
          itineraries: [
            { startTime: t, endTime: t + 90 * 60e3, duration: 5400, transfers: 1, walkDistance: 300.4,
              legs: [{ mode: "BUS", startTime: t, endTime: t + 90 * 60e3, duration: 5400,
                from: { name: "A", stopCode: "17046", platformCode: "2" }, to: { name: "B", stopCode: "1687" },
                routeShortName: "480", agencyName: "Egged", headsign: "Jerusalem",
                legGeometry: { points: "x".repeat(1000) } }] },
            { startTime: t, endTime: t + 60 * 60e3, duration: 3600, transfers: 0, walkDistance: 100,
              legs: [{ mode: "WALK", startTime: t, endTime: t + 60 * 60e3, duration: 3600, from: { name: "A" }, to: { name: "B" } }] },
          ],
        },
      });
    }
    throw new Error("unexpected fetch " + url);
  };
});

const post = (body) =>
  worker.fetch(
    new Request("https://x/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify(body),
    })
  );
const rpc = async (method, params, id = 1) => (await post({ jsonrpc: "2.0", id, method, params })).json();
const toolText = (r) => r.result.content[0].text;

test("initialize negotiates protocol version", async () => {
  const r = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  assert.equal(r.result.protocolVersion, "2025-03-26");
  assert.deepEqual(r.result.serverInfo, { name: "BusNearby", version: "1.0.0" });
  const r2 = await rpc("initialize", { protocolVersion: "1999-01-01" });
  assert.equal(r2.result.protocolVersion, "2025-06-18");
});

test("notification returns 202 with no body", async () => {
  const res = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(res.status, 202);
  assert.equal(await res.text(), "");
});

test("tools/list returns both tools", async () => {
  const r = await rpc("tools/list");
  assert.deepEqual(r.result.tools.map((t) => t.name), ["geocode", "directions"]);
});

test("geocode calls Nominatim with User-Agent and maps result", async () => {
  const r = await rpc("tools/call", { name: "geocode", arguments: { locale: "he", query: "חורב 2 חיפה" } });
  assert.equal(r.result.isError, undefined);
  assert.deepEqual(JSON.parse(toolText(r)), [
    { description: "Horev 2, Haifa", lat: 32.813, lng: 34.99, place_id: "42" },
  ]);
  assert.match(calls[0].init.headers["User-Agent"], /^transit-mcp\//);
  assert.match(calls[0].url, /countrycodes=il/);
});

test("directions builds upstream query and returns compact, sorted output", async () => {
  const r = await rpc("tools/call", {
    name: "directions",
    arguments: { fromPlace: "Tel Aviv::32.0853,34.7818", toPlace: "Jerusalem::31.7683,35.2137", locale: "en" },
  });
  const out = JSON.parse(toolText(r));
  assert.equal(out.count, 2);
  assert.equal(out.itineraries[0].arrive, "11:00"); // earliest arrival first
  assert.equal(out.itineraries[1].arrive, "11:30");
  assert.equal(out.itineraries[1].legs[0].line, "480");
  // Platform and stop number for transit legs; missing values are left out.
  assert.equal(out.itineraries[1].legs[0].fromPlatform, "2");
  assert.equal(out.itineraries[1].legs[0].fromStopCode, "17046");
  assert.equal(out.itineraries[1].legs[0].toStopCode, "1687");
  assert.ok(!("toPlatform" in JSON.parse(JSON.stringify(out.itineraries[1].legs[0]))));
  assert.equal(out.itineraries[0].legs[0].fromPlatform, undefined); // WALK leg
  assert.equal(out.itineraries[1].departLocal, "2026-12-02 10:00 (Asia/Jerusalem)");
  assert.ok(!toolText(r).includes("legGeometry"));
  const u = new URL(calls[0].url);
  assert.equal(u.searchParams.get("optimize"), "QUICK");
  assert.equal(u.searchParams.get("numItineraries"), "3");
  assert.equal(u.searchParams.get("maxWalkDistance"), "1207");
});

test("directions rejects bad input as tool error", async () => {
  const bad = await rpc("tools/call", { name: "directions", arguments: { fromPlace: "nowhere", toPlace: "Jerusalem::31.7,35.2" } });
  assert.equal(bad.result.isError, true);
  const half = await rpc("tools/call", {
    name: "directions",
    arguments: { fromPlace: "A::32,34", toPlace: "B::31,35", date: "2026-12-03" },
  });
  assert.equal(half.result.isError, true);
  assert.match(toolText(half), /time must also be provided/);
  assert.equal(calls.length, 0);
});

test("upstream 403 surfaces as tool error", async () => {
  globalThis.fetch = async () => new Response("blocked", { status: 403, statusText: "Forbidden" });
  const r = await rpc("tools/call", { name: "directions", arguments: { fromPlace: "A::32,34", toPlace: "B::31,35" } });
  assert.equal(r.result.isError, true);
  assert.match(toolText(r), /403/);
});

test("protocol errors", async () => {
  assert.equal((await rpc("nope")).error.code, -32601);
  assert.equal((await rpc("tools/call", { name: "constructor" })).error.code, -32602);
  const parse = await worker.fetch(new Request("https://x/mcp", { method: "POST", body: "{" }));
  assert.equal(parse.status, 400);
  const get = await worker.fetch(new Request("https://x/mcp"));
  assert.equal(get.status, 405);
  assert.equal((await worker.fetch(new Request("https://x/other"))).status, 404);
});

test("CORS: allowed origin gets preflight and headers", async () => {
  const app = "https://kid-llm.vercel.app";
  const pre = await worker.fetch(
    new Request("https://x/mcp", {
      method: "OPTIONS",
      headers: {
        Origin: app,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type,mcp-protocol-version",
      },
    })
  );
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("Access-Control-Allow-Origin"), app);
  assert.match(pre.headers.get("Access-Control-Allow-Headers"), /Mcp-Protocol-Version/);

  const res = await worker.fetch(
    new Request("https://x/mcp", {
      method: "POST",
      headers: { Origin: app, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    })
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), app);
  assert.deepEqual(await res.json(), { jsonrpc: "2.0", id: 1, result: {} });
});

test("CORS: other origins are refused, no-Origin clients still work", async () => {
  const evil = await worker.fetch(
    new Request("https://x/mcp", {
      method: "POST",
      headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    })
  );
  assert.equal(evil.status, 403);
  assert.equal(evil.headers.get("Access-Control-Allow-Origin"), null);

  const server = await rpc("ping");
  assert.deepEqual(server, { jsonrpc: "2.0", id: 1, result: {} });
});

test("batch request", async () => {
  const res = await post([
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 7, method: "ping" },
  ]);
  assert.deepEqual(await res.json(), [{ jsonrpc: "2.0", id: 7, result: {} }]);
});
