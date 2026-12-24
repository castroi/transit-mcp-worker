// Local tests with mocked upstream APIs. Run: node --test
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import worker, { _test } from "../src/index.js";

_test.setNominatimSpacing(0);

let calls;
beforeEach(() => {
  calls = [];
  _test.geoMemory.clear();
  delete globalThis.caches;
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
  const out = JSON.parse(toolText(r));
  assert.deepEqual(out.results, [
    { description: "Horev 2, Haifa", kind: "place", lat: 32.813, lng: 34.99, place_id: "42" },
  ]);
  assert.match(out.attribution, /OpenStreetMap contributors/);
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

for (const app of ["https://kid-llm.vercel.app", "https://paia-umber.vercel.app"]) test(`CORS: ${app} gets preflight and headers`, async () => {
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

// ---------------------------------------------------------------- geocode cache, limits, ranking ----

const nominatimReturns = (rows) => {
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return Response.json(rows);
  };
};
const geocode = async (query, extra = {}) => {
  const r = await rpc("tools/call", { name: "geocode", arguments: { locale: "he", query, ...extra } });
  return { r, isError: r.result.isError === true, text: toolText(r) };
};

test("geocode ranks train and bus stations first", async () => {
  nominatimReturns([
    { place_id: 1, lat: "32.80", lon: "35.00", display_name: "רחוב השמונה, חיפה", category: "highway", type: "residential" },
    { place_id: 2, lat: "32.81", lon: "35.01", display_name: "תחנת אוטובוס השמונה", category: "highway", type: "bus_stop" },
    { place_id: 3, lat: "32.82", lon: "35.02", display_name: "חיפה מרכז השמונה", category: "railway", type: "station" },
    { place_id: 4, lat: "32.83", lon: "35.03", display_name: "מסוף השמונה", category: "amenity", type: "bus_station" },
  ]);
  const { text } = await geocode("השמונה");
  const res = JSON.parse(text).results;
  assert.deepEqual(res.map((x) => x.place_id), ["3", "4", "2", "1"]);
  assert.deepEqual(res.map((x) => x.kind), ["train_station", "station", "bus_stop", "place"]);
  assert.match(calls[0].url, /limit=10/);
});

test("geocode caches name queries but not address-like ones", async () => {
  await geocode("עין גדי");
  assert.equal(calls.length, 2, "name search + POI search");
  await geocode("  עין גדי ");
  assert.equal(calls.length, 2, "second identical query served from cache");
  await geocode("חורב 2 חיפה");
  await geocode("חורב 2 חיפה");
  assert.equal(calls.length, 4, "addresses: one search each, never cached");
});

test("geocode does not cache errors and caches empty results", async () => {
  globalThis.fetch = async (url) => (calls.push({ url: String(url) }), new Response("<html>", { status: 429, statusText: "Too Many" }));
  assert.equal((await geocode("עפולה")).isError, true);
  assert.equal((await geocode("עפולה")).isError, true);
  assert.equal(calls.length, 2, "errors are not cached");
  nominatimReturns([]);
  await geocode("xyzzy");
  await geocode("xyzzy");
  assert.equal(calls.length, 4, "empty result cached");
});

test("geocode uses a hashed key in the shared cache", async () => {
  const store = new Map();
  globalThis.caches = {
    open: async () => ({
      match: async (req) => store.get(req.url)?.clone(),
      put: async (req, res) => void store.set(req.url, res),
    }),
  };
  await geocode("השמונה#evil?x=a");
  const [key] = store.keys();
  assert.match(key, /^https:\/\/geocode-cache\.internal\/[0-9a-f]{64}$/);
  _test.geoMemory.clear(); // new isolate: served from the shared cache
  calls = [];
  await geocode("השמונה#evil?x=a");
  assert.equal(calls.length, 0);
});

test("geocode limits and off switch", async () => {
  assert.equal((await geocode("א".repeat(201))).isError, true);
  assert.equal((await geocode("   ")).isError, true);
  const res = await worker.fetch(
    new Request("https://x/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "geocode", arguments: { locale: "he", query: "חיפה" } } }) }),
    { GEOCODE_DISABLED: "true" }
  );
  const body = await res.json();
  assert.equal(body.result.isError, true);
  assert.match(body.result.content[0].text, /turned off/);
  assert.equal(calls.length, 0);
});

test("batch limits", async () => {
  const many = Array.from({ length: 11 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "ping" }));
  assert.equal((await post(many)).status, 400);
  const geo = (id) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "geocode", arguments: { locale: "he", query: "חיפה" } } });
  assert.equal((await post([geo(1), geo(2), geo(3)])).status, 400);
  assert.equal((await post([geo(1), geo(2)])).status, 200);
});

test("Nominatim calls are spaced out", async () => {
  _test.setNominatimSpacing(150);
  try {
    const start = Date.now();
    await Promise.all([geocode("רחוב 1"), geocode("רחוב 2"), geocode("רחוב 3")]);
    assert.equal(calls.length, 3);
    assert.ok(Date.now() - start >= 300, "three calls need at least two gaps");
  } finally {
    _test.setNominatimSpacing(0);
  }
});

test("a station name finds the station, not the town (station list)", async () => {
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const q = new URL(String(url)).searchParams.get("q");
    if (q === "מגדל העמק כפר ברוך") {
      return Response.json([
        { place_id: 7, lat: "32.647", lon: "35.209", display_name: "מגדל העמק - כפר ברוך", category: "railway", type: "station" },
      ]);
    }
    return Response.json([
      { place_id: 5, lat: "32.646", lon: "35.193", display_name: "כפר ברוך, מועצה אזורית עמק יזרעאל", category: "place", type: "village" },
    ]);
  };
  const { text } = await geocode("תחנת רכבת כפר ברוך");
  const out = JSON.parse(text);
  assert.equal(out.results[0].place_id, "7");
  assert.equal(out.results[0].kind, "train_station");
  assert.equal(out.results[1].place_id, "5");
  assert.deepEqual(calls.map((c) => new URL(c.url).searchParams.get("q")), ["מגדל העמק כפר ברוך", "כפר ברוך"]);
});

test("names that are not stations use the POI layer too", async () => {
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const poi = new URL(String(url)).searchParams.get("layer") === "poi";
    return Response.json(poi
      ? [{ place_id: 9, lat: "31.46", lon: "35.39", display_name: "עין גדי, תחנה", category: "highway", type: "bus_stop" }]
      : [{ place_id: 8, lat: "31.46", lon: "35.38", display_name: "עין גדי", category: "place", type: "village" }]);
  };
  const out = JSON.parse((await geocode("עין גדי")).text);
  assert.deepEqual(out.results.map((r) => r.place_id), ["9", "8"]);
  assert.deepEqual(calls.map((c) => new URL(c.url).searchParams.get("layer")), [null, "poi"]);
});

test("station matching", () => {
  const ids = (q) => _test.matchStations(q).map((s) => s.id);
  assert.deepEqual(ids("כפר ברוך"), ["1250"]);
  assert.deepEqual(ids("תל אביב האוניברסיטה"), ["3600"]);
  assert.deepEqual(ids("השמונה"), ["2100"]);
  assert.deepEqual(ids("kfar barukh"), ["1250"]);
  assert.ok(ids("תל אביב").length > 1, "ambiguous: no automatic station lookup");
  assert.deepEqual(ids("עין גדי"), []);
});

test("duplicate places are merged", async () => {
  nominatimReturns([
    { place_id: 1, lat: "32.8223", lon: "34.9973", display_name: "חיפה מרכז השמונה", category: "railway", type: "station" },
    { place_id: 2, lat: "32.8223", lon: "34.9973", display_name: "חיפה מרכז השמונה", category: "railway", type: "station" },
  ]);
  const out = JSON.parse((await geocode("עין גדי")).text);
  assert.equal(out.results.length, 1);
});

test("station word stripping", async () => {
  const qs = [];
  globalThis.fetch = async (url) => (qs.push(new URL(String(url)).searchParams.get("q")), Response.json([]));
  for (const q of ["תחנת הרכבת תל אביב האוניברסיטה", "רכבת השמונה", "Kfar Baruch train station",
    "תחנה מרכזית חיפה", "רכבת קלה אלנבי", "Central bus station"]) {
    await geocode(q);
  }
  for (const q of ["תל אביב האוניברסיטה", "השמונה", "Kfar Baruch", "תחנה מרכזית חיפה", "רכבת קלה אלנבי",
    "Central bus station"]) {
    assert.ok(qs.includes(q), q);
  }
  assert.ok(!qs.some((q) => /תחנת|train station/i.test(q)));
});

test("directions description tells models to keep the user's time", async () => {
  const r = await rpc("tools/list");
  const d = r.result.tools.find((t) => t.name === "directions").description;
  assert.match(d, /exactly as they said/);
});

test("the tool list is the same on every day and at every hour: clients keep it, and watch it for changes", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 17, 12, 0) });
  const before = await rpc("tools/list");
  t.mock.timers.setTime(Date.UTC(2027, 0, 5, 21, 37));
  assert.deepEqual((await rpc("tools/list")).result, before.result);
});

test("directions results carry the current Israel time and warn about a past requested time", () => {
  // 15:15 UTC on Monday 21 Dec 2026 is 17:15 in Israel.
  const now = Date.UTC(2026, 11, 21, 15, 15);
  assert.deepEqual(_test.timeContext(undefined, undefined, now), { now: "Monday 2026-12-21 17:15 (Asia/Jerusalem)" });
  // The reported case: asked at 17:15 for "the next two hours", the model sent 15:15.
  const past = _test.timeContext("2026-12-21", "15:15", now);
  assert.match(past.warning, /^The requested time 2026-12-21 15:15 is before now \(2026-12-21 17:15 Israel time\)/);
  assert.match(_test.timeContext("2026-12-20", "9:00", now).warning, /2026-12-20 09:00/);
  // Within 10 minutes, later today and other days: no warning.
  assert.equal(_test.timeContext("2026-12-21", "17:06", now).warning, undefined);
  assert.equal(_test.timeContext("2026-12-21", "18:00", now).warning, undefined);
  assert.equal(_test.timeContext("2026-12-22", "06:00", now).warning, undefined);
  // Odd formats are left to Bus Nearby, without a warning.
  assert.equal(_test.timeContext("21/12/2026", "15:15", now).warning, undefined);
  assert.equal(_test.timeContext("2026-12-21", "3pm", now).warning, undefined);
});

test("directions output starts with now, and warns for a past date", async () => {
  const r = await rpc("tools/call", {
    name: "directions",
    arguments: { fromPlace: "A::32,34", toPlace: "B::31,35", date: "2020-01-01", time: "10:00" },
  });
  const out = JSON.parse(toolText(r));
  assert.equal(Object.keys(out)[0], "now");
  assert.match(out.now, /^(Sun|Mon|Tues|Wednes|Thurs|Fri|Satur)day \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(Asia\/Jerusalem\)$/);
  assert.match(out.warning, /2020-01-01 10:00 is before now/);
  const future = JSON.parse(toolText(await rpc("tools/call", {
    name: "directions",
    arguments: { fromPlace: "A::32,34", toPlace: "B::31,35", date: "2099-01-01", time: "10:00" },
  })));
  assert.equal(future.warning, undefined);
});

const direct = async (extra = {}) => {
  const r = await rpc("tools/call", { name: "directions", arguments: { fromPlace: "A::32,34", toPlace: "B::31,35", ...extra } });
  return { isError: r.result.isError === true, text: toolText(r), sent: calls.length ? new URL(calls.at(-1).url).searchParams : undefined };
};

test("directions sends a clear time as HH:MM: Bus Nearby takes one it can't read as now", async () => {
  for (const [given, sent] of [["15:00", "15:00"], ["9:05", "09:05"], ["15:00:00", "15:00"], ["3pm", "15:00"], ["3:30 PM", "15:30"], ["12am", "00:00"], ["12:15 pm", "12:15"],
    ["3 p.m.", "15:00"], ["3:00  P.M.", "15:00"], ["3:00\u202fPM", "15:00"], ["15:00:00.000", "15:00"]]) {
    assert.equal((await direct({ date: "2099-01-01", time: given })).sent.get("time"), sent, given);
  }
  for (const given of ["2099-01-05", " 2099-01-05 ", "2099-1-5", "2099-01-05T00:00:00"]) {
    assert.equal((await direct({ date: given, time: "10:00" })).sent.get("date"), "2099-01-05", given);
  }
});

test("directions refuses what it can't pass on safely, before calling Bus Nearby", async () => {
  const bad = [
    ...["15", "24:00", "10:60", "13pm", "0am", "noon", "15:00 or 16:00"].map((time) => ({ date: "2099-01-01", time })),
    ...["24/12/2099", "12-24-2099", "2099-02-30", "2099-01-01T15:00", "tomorrow"].map((date) => ({ date, time: "10:00" })),
    { fromPlace: "A".repeat(400) + "::32,34" },
    { fromPlace: "1".repeat(20000) },
    { toPlace: "B::999,34" },
    { toPlace: "B::32,-181" },
    { mode: "WALK;DROP" },
    { mode: " , " },
    { mode: "A".repeat(201) },
    { maxWalkDistance: "-1" },
    { maxWalkDistance: "far" },
  ];
  for (const args of bad) assert.equal((await direct(args)).isError, true, JSON.stringify(args).slice(0, 80));
  assert.equal(calls.length, 0);
});

test("directions brings the number of routes and the walk into its limits, and modes into upper case", async () => {
  const wild = (await direct({ numItineraries: 1e9, maxWalkDistance: "9999999", mode: "bus, walk" })).sent;
  assert.deepEqual([wild.get("numItineraries"), wild.get("maxWalkDistance"), wild.get("mode")], ["10", "10000", "BUS,WALK"]);
  assert.equal((await direct({ numItineraries: -4 })).sent.get("numItineraries"), "1");
  const usual = (await direct({ numItineraries: 5, maxWalkDistance: "500" })).sent;
  assert.deepEqual([usual.get("numItineraries"), usual.get("maxWalkDistance"), usual.get("mode")], ["5", "500", "WALK,TRANSIT"]);
  assert.equal((await direct({ mode: "WALK , TRANSIT," })).sent.get("mode"), "WALK,TRANSIT");
  assert.equal((await direct({ maxWalkDistance: " 500m" })).sent.get("maxWalkDistance"), "500");
  assert.equal((await direct({ maxWalkDistance: 500 })).sent.get("maxWalkDistance"), "500");
  // null and "" are not given.
  const empty = (await direct({ mode: "", maxWalkDistance: null, date: "", time: "", numItineraries: null, locale: "" })).sent;
  assert.deepEqual([empty.get("mode"), empty.get("maxWalkDistance"), empty.get("numItineraries"), empty.get("locale"), empty.has("date")], ["WALK,TRANSIT", "1207", "3", "he", false]);
  // The longest name geocode gives still fits.
  assert.equal((await direct({ fromPlace: "א".repeat(300) + "::32.1234567,34.1234567" })).isError, false);
});

test("names from Bus Nearby are cut and cleaned, and there are no more routes and legs than the limits", async () => {
  const leg = { mode: "BUS", from: { name: "x".repeat(5000), stopCode: 17046 }, to: { name: "תל\u200b אביב\n\u2028שורה" }, headsign: "\u202eevil", routeShortName: "480" };
  globalThis.fetch = async () => Response.json({ plan: { itineraries: Array(50).fill({ startTime: 0, endTime: 1, legs: Array(30).fill(leg) }) } });
  const out = JSON.parse((await direct()).text);
  assert.equal(out.count, 10);
  assert.equal(out.itineraries[0].legs.length, 30);
  const { from, to, headsign, line, fromStopCode } = out.itineraries[0].legs[0];
  assert.deepEqual([from.length, to, headsign, line, fromStopCode], [200, "תל אביב שורה", "evil", "480", 17046]);
  // A broken route is left out whole (never shown with a leg missing), and the good one still answers.
  const good = { startTime: 0, endTime: 1, transfers: 2, legs: [leg] };
  const broken = [null, [], {}, { ...good, legs: "x" }, { ...good, legs: [] }, { ...good, legs: [leg, null, leg] }, { ...good, endTime: 1e99 }, { ...good, startTime: undefined }, { ...good, legs: Array(31).fill(leg) }];
  globalThis.fetch = async () => Response.json({ plan: { itineraries: [...broken, good, { ...good, transfers: "y".repeat(9999) }] } });
  const mixed = JSON.parse((await direct()).text);
  assert.deepEqual(mixed.itineraries.map((it) => [it.transfers, it.legs.length]), [[2, 1], [undefined, 1]]);
  // All broken is an error, not "no routes".
  globalThis.fetch = async () => Response.json({ plan: { itineraries: broken } });
  assert.equal((await direct()).isError, true);
  globalThis.fetch = async () => Response.json({ plan: { itineraries: "none" } });
  assert.equal(JSON.parse((await direct()).text).count, 0);
});

test("a request that is too large, and too many directions in one batch, are refused", async () => {
  const large = await post({ jsonrpc: "2.0", id: 1, method: "ping", params: { x: "x".repeat(40000) } });
  assert.equal(large.status, 413);
  const dir = (id) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "directions", arguments: { fromPlace: "A::32,34", toPlace: "B::31,35" } } });
  assert.equal((await post([1, 2, 3].map(dir))).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await post([1, 2].map(dir))).status, 200);
  // A name in an array finds no tool, so it can't pass the limits uncounted.
  calls = [];
  const odd = await (await post([1, 2, 3].map((id) => ({ ...dir(id), params: { ...dir(id).params, name: ["directions"] } })))).json();
  assert.deepEqual(odd.map((r) => r.error.code), [-32602, -32602, -32602]);
  assert.equal(calls.length, 0);
});

test("a body with no length is read no further than the limit", async () => {
  let read = 0;
  const body = new ReadableStream({ pull: (c) => (read++ > 1000 ? c.close() : c.enqueue(new Uint8Array(10000).fill(120))) });
  const res = await worker.fetch(new Request("https://x/mcp", { method: "POST", body, duplex: "half" }));
  assert.equal(res.status, 413);
  assert.ok(read < 10, `${read} chunks read`);
  // Hebrew split between chunks is read whole.
  const bytes = new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: "חיפה", method: "ping" }));
  const split = new ReadableStream({ start: (c) => (bytes.forEach((b) => c.enqueue(new Uint8Array([b]))), c.close()) });
  assert.deepEqual(await (await worker.fetch(new Request("https://x/mcp", { method: "POST", body: split, duplex: "half" }))).json(), { jsonrpc: "2.0", id: "חיפה", result: {} });
});

test("geocode names are one line without hidden characters", async () => {
  nominatimReturns([{ place_id: "9".repeat(5000), lat: "32.8", lon: "35.0", display_name: "רמב\"ם\u200b\u202e,\nחיפה\u{e0041}" }]);
  const [place] = JSON.parse((await geocode("עין גדי")).text).results;
  assert.equal(place.description, 'רמב"ם, חיפה');
  assert.equal(place.place_id.length, 50);
});
