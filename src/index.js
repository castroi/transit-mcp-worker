// transit-mcp on Cloudflare Workers.
//
// Remote MCP server (Streamable HTTP, stateless, JSON responses) exposing two
// tools for Israeli public transit:
//   geocode    - place name -> coordinates (OpenStreetMap Nominatim)
//   directions - transit routes between two points (Bus Nearby API)
//
// Port of github.com/Shmuelmb/busnearby-mcp with the patches from
// github.com/castroi/transit-mcp (Nominatim geocoder, compact directions).
// No dependencies: the MCP JSON-RPC layer is implemented here directly to
// keep CPU time per request well inside the Workers free plan (10 ms).

import { RAIL_STATIONS } from "./stations.js";

const SERVER_INFO = { name: "BusNearby", version: "1.0.0" };
const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

const MCP_PATH = "/mcp";
const MAX_BATCH = 10;
const MAX_GEOCODE_PER_BATCH = 2;
const MAX_DIRECTIONS_PER_BATCH = 2;
// A whole request, a batch included; a tool call takes a few hundred bytes.
const MAX_BODY_BYTES = 32_000;
// A geocode description (up to 300) with its coordinates.
const MAX_PLACE_CHARS = 400;
// Any other text argument, and one name in Bus Nearby's answer.
const MAX_TEXT_CHARS = 200;
const MAX_ITINERARIES = 10;
const MAX_WALK_METERS = 10_000;
const MAX_LEGS = 30;
const BUSNEARBY_URL = "https://api.busnearby.co.il";
const NOMINATIM_URL = "https://nominatim.openstreetmap.org/search";
// Nominatim's usage policy requires an identifying User-Agent.
const USER_AGENT =
  "transit-mcp/1.0 (busnearby-mcp geocoder; +https://github.com/castroi/transit-mcp-worker)";
const TZ = "Asia/Jerusalem";
const PLACE_RE = /^.+::-?\d+\.?\d*,-?\d+\.?\d*$/;
const OPTIMIZE_MODES = ["QUICK", "SAFE", "FLAT", "GREENWAYS", "TRIANGLE"];

// ---------------------------------------------------------------- tools ----

const israelWeekdayFmt = new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "long" });

// The same text on every call: clients keep this list (kid-llm until a parent loads it again), so a
// date in it goes stale, and a client that watches for changed tools would see one every day.
// Clients give the model today's date themselves; results carry `now`.
function toolDefinitions() {
  const place = (what) => ({
    type: "string",
    pattern: PLACE_RE.source,
    description: `${what} in format 'formatted_address::lat,lng' (e.g., 'תל אביב::31.7776,35.2357')`,
  });
  return [
    {
      name: "geocode",
      description:
        "Convert a place name or address in Israel to coordinates (OpenStreetMap). Train and bus stations " +
        "are listed first, marked by 'kind'. Use a result's description and lat,lng for directions.",
      inputSchema: {
        type: "object",
        properties: {
          locale: {
            type: "string",
            enum: ["he", "en"],
            description: "Locale for the search (he for Hebrew, en for English)",
          },
          query: {
            type: "string",
            maxLength: 200,
            description: "Place, station or address to geocode (e.g., 'תל אביב', 'השמונה', 'Tel Aviv')",
          },
        },
        required: ["locale", "query"],
        additionalProperties: false,
      },
    },
    {
      name: "directions",
      description:
        "Get public transit directions (bus, train, light rail) in Israel between two locations using the " +
        "Bus Nearby API. Pass the user's date and time exactly as they said them: do not round, shift or " +
        "add minutes, even to allow for walking. A time one minute after a departure can make the " +
        "planner choose a much slower route. If the user gave no time, omit date and time (now). " +
        "Results are sorted by arrival time; times are Israel local time.",
      inputSchema: {
        type: "object",
        properties: {
          fromPlace: place("Starting location"),
          toPlace: place("Destination location"),
          locale: {
            type: "string",
            enum: ["he", "en"],
            default: "he",
            description: "Locale for the response (he for Hebrew, en for English)",
          },
          arriveBy: {
            type: "boolean",
            default: false,
            description: "Whether to optimize for arrival time (false for departure time)",
          },
          wheelchair: {
            type: "boolean",
            default: false,
            description: "Whether route should be wheelchair accessible",
          },
          mode: {
            type: "string",
            default: "WALK,TRANSIT",
            description: "Transportation modes (e.g., 'WALK,TRANSIT')",
          },
          showIntermediateStops: {
            type: "boolean",
            default: true,
            description: "Whether to show intermediate stops",
          },
          numItineraries: {
            type: "number",
            default: 3,
            description: "Number of alternative routes to return",
          },
          maxWalkDistance: {
            type: "string",
            default: "1207",
            description: "Maximum walking distance in meters",
          },
          optimize: {
            type: "string",
            enum: OPTIMIZE_MODES,
            default: "QUICK",
            description: "Route optimization preference",
          },
          ignoreRealtimeUpdates: {
            type: "boolean",
            default: false,
            description: "Whether to ignore real-time updates",
          },
          date: {
            type: "string",
            description: "Date for the trip (optional) in this format YYYY-MM-DD (e.g., 2025-06-08): today or later, by the date in Israel. If you do not know today's date, take it from 'now' in a directions result",
          },
          time: {
            type: "string",
            description: "Time for the trip (optional) in this format HH:MM (e.g., 10:00)",
          },
        },
        required: ["fromPlace", "toPlace"],
        additionalProperties: false,
      },
    },
  ];
}

class ToolInputError extends Error {}

function requireString(args, key, { pattern, oneOf, optional, max = MAX_TEXT_CHARS } = {}) {
  const v = args[key];
  if (v === undefined && optional) return undefined;
  if (typeof v !== "string" || v === "") {
    throw new ToolInputError(`'${key}' must be a non-empty string`);
  }
  // Before the pattern, whose time grows with the square of the length.
  if (v.length > max) throw new ToolInputError(`'${key}' must be at most ${max} characters`);
  if (pattern && !pattern.test(v)) {
    throw new ToolInputError(
      `'${key}' must be in format 'formatted_address::lat,lng' (e.g., 'תל אביב::31.7776,35.2357')`
    );
  }
  if (oneOf && !oneOf.includes(v)) {
    throw new ToolInputError(`'${key}' must be one of: ${oneOf.join(", ")}`);
  }
  return v;
}

function optional(args, key, type, fallback) {
  const v = args[key];
  if (v === undefined) return fallback;
  if (typeof v !== type) throw new ToolInputError(`'${key}' must be a ${type}`);
  return v;
}

// ---- geocode: Nominatim with cache, limits and station ranking ----
// Nominatim usage policy: https://operations.osmfoundation.org/policies/nominatim/
// (identifying User-Agent, max 1 request/second, cache results, attribution, off switch).

const OSM_ATTRIBUTION = "Data © OpenStreetMap contributors, ODbL 1.0. https://www.openstreetmap.org/copyright";
const MAX_QUERY_CHARS = 200;
const GEOCODE_TTL = 86400; // 1 day
const GEOCODE_EMPTY_TTL = 3600; // "no results": 1 hour
const GEOCODE_CACHE_NAME = "geocode-v3";
const GEOCODE_KEY_VERSION = "geo4"; // bump when the Nominatim request or the stored results change
let nominatimSpacingMs = 1100;
const MEMORY_MAX = 500;

// Transit places first: lower rank = earlier.
function transitRank(r) {
  const c = r?.category;
  const t = r?.type;
  if (c === "railway" && (t === "station" || t === "halt")) return 0;
  if (c === "public_transport" && t === "station") return 1;
  if (c === "amenity" && t === "bus_station") return 1;
  if ((c === "highway" && t === "bus_stop") || (c === "public_transport" && (t === "platform" || t === "stop_position"))) {
    return 2;
  }
  return 3;
}

const KIND = ["train_station", "station", "bus_stop", "place"];

const geoMemory = new Map(); // key -> { value, expires }

function memoryGet(key) {
  const hit = geoMemory.get(key);
  if (!hit) return undefined;
  if (hit.expires <= Date.now()) {
    geoMemory.delete(key);
    return undefined;
  }
  return hit.value;
}

function memorySet(key, value, ttl) {
  geoMemory.delete(key);
  geoMemory.set(key, { value, expires: Date.now() + ttl * 1000 });
  while (geoMemory.size > MEMORY_MAX) geoMemory.delete(geoMemory.keys().next().value);
}

function normalizeQuery(q) {
  return q.normalize("NFC").replace(/\s+/g, " ").trim();
}

async function cacheKeyFor(locale, norm) {
  const data = new TextEncoder().encode(`${GEOCODE_KEY_VERSION}|${locale}|${norm.toLowerCase()}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Queries with digits look like street addresses (house numbers): never cached,
// so the cache cannot reveal that someone looked up a specific address.
const isAddressLike = (norm) => /\d/.test(norm);

// One Nominatim request at a time per isolate, spaced about 1 second apart.
let nominatimChain = Promise.resolve();
let lastNominatimAt = 0;
function throttled(fn) {
  const run = nominatimChain.then(async () => {
    const wait = lastNominatimAt + nominatimSpacingMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastNominatimAt = Date.now();
    return fn();
  });
  nominatimChain = run.catch(() => {});
  return run;
}

async function sharedCache() {
  try {
    return typeof caches !== "undefined" ? await caches.open(GEOCODE_CACHE_NAME) : null;
  } catch {
    return null;
  }
}

// Words like "train station" stop Nominatim from matching the station's own name
// (it is named e.g. "מגדל העמק – כפר ברוך"), so they are removed before searching.
const STATION_WORDS = [
  /תחנ(?:ת|ות) (?:ה)?רכבת(?! קלה)/g,
  /(?:^|\s)(?:ה)?רכבת(?=\s|$)(?! קלה)/g,
  /\b(?:train|railway|rail) stations?\b/gi,
];
// Not removed: "תחנה מרכזית", "bus station", "central station", "רכבת קלה": they are part of names.

function stripStationWords(norm) {
  let out = norm;
  for (const re of STATION_WORDS) out = out.replace(re, " ");
  out = out.replace(/\s+/g, " ").trim();
  return out || norm;
}

async function nominatimSearch(q, locale, layer) {
  const url = new URL(NOMINATIM_URL);
  url.searchParams.append("q", q);
  url.searchParams.append("format", "jsonv2");
  url.searchParams.append("limit", "10");
  url.searchParams.append("countrycodes", "il");
  url.searchParams.append("addressdetails", "0");
  if (layer) url.searchParams.append("layer", layer);

  const res = await throttled(() =>
    fetch(url.toString(), {
      headers: { "User-Agent": USER_AGENT, "Accept-Language": locale, Accept: "application/json" },
      signal: AbortSignal.timeout(15000),
    })
  );
  if (!res.ok) throw new Error(`Geocode API error: ${res.status}`);
  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error("Geocode API did not return JSON.");
  }
  if (!Array.isArray(data)) throw new Error("Geocode API returned an unexpected format.");
  return data.filter(
    (r) =>
      Number.isFinite(parseFloat(r?.lat)) && Number.isFinite(parseFloat(r?.lon)) && typeof r?.display_name === "string"
  );
}

// ---- rail station names: "כפר ברוך" -> "מגדל העמק - כפר ברוך" ----

// Comparable word forms: punctuation removed, Hebrew article "ה" dropped, so
// "האוניברסיטה" matches "אוניברסיטה" and "השמונה" matches "מרכז השמונה".
function stationWords(s) {
  return s
    .toLowerCase()
    .replace(/[-–'"`׳״().,/]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => (/^ה[\u05d0-\u05ea]{2,}/.test(w) ? w.slice(1) : w));
}

const STATION_INDEX = RAIL_STATIONS.map(([id, he, en]) => ({
  id,
  he: he.replace(/\s*\(.*?\)\s*/g, " ").replace(/\s+/g, " ").trim(),
  en: en.replace(/\s*\(.*?\)\s*/g, " ").replace(/\s+/g, " ").trim(),
  words: [...stationWords(he), ...stationWords(en)],
}));

// Stations whose name contains every word of the query (word prefixes allowed).
function matchStations(q) {
  const qw = stationWords(q);
  if (qw.length === 0) return [];
  return STATION_INDEX.filter((st) => qw.every((w) => st.words.some((sw) => sw.startsWith(w))));
}

async function findStationRows(station, locale) {
  const names = locale === "en" ? [station.en, station.he] : [station.he, station.en];
  for (const name of names) {
    const q = name.replace(/[-–]/g, " ").replace(/\s+/g, " ").trim();
    const rows = (await nominatimSearch(q, locale)).filter((r) => transitRank(r) === 0);
    if (rows.length) return rows;
  }
  return [];
}

function toResults(rows) {
  const seen = new Set();
  const out = [];
  rows
    .map((r, i) => ({ r, i, rank: transitRank(r) }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .forEach(({ r, rank }) => {
      const lat = parseFloat(r.lat);
      const lng = parseFloat(r.lon);
      const id = r.place_id !== undefined ? String(r.place_id).slice(0, 50) : "";
      // Same name at (almost) the same point is one place, even with two OSM ids.
      const description = nameOf(r.display_name, 300);
      const dup = `${description}|${lat.toFixed(3)}|${lng.toFixed(3)}`;
      if ((id && seen.has(id)) || seen.has(dup)) return;
      seen.add(id);
      seen.add(dup);
      out.push({
        description,
        kind: KIND[rank],
        lat,
        lng,
        place_id: id || undefined,
      });
    });
  return out.slice(0, 5);
}

// 1. If the query names a rail station (with words like "תחנת רכבת", or matching exactly one
//    station), search that station's official name, so "כפר ברוך" finds
//    "מגדל העמק - כפר ברוך" rather than the village.
// 2. Otherwise search the name as given and, for names (not addresses), also among points
//    of interest, where stations are not crowded out by a town of the same name.
// Transit places go first.
async function fetchNominatim(norm, locale) {
  const q = stripStationWords(norm);
  const stationIntent = q !== norm;
  const address = isAddressLike(q);

  if (!address) {
    const matches = matchStations(q);
    if (matches.length === 1 || (stationIntent && matches.length > 0)) {
      const stationRows = await findStationRows(matches[0], locale);
      if (stationRows.length) {
        const main = await nominatimSearch(q, locale).catch(() => []);
        return toResults([...stationRows, ...main]);
      }
    }
  }

  const main = await nominatimSearch(q, locale);
  const poi = address ? [] : await nominatimSearch(q, locale, "poi").catch(() => []);
  return toResults([...poi.filter((r) => transitRank(r) < 3), ...main, ...poi]);
}

async function geocode(args, env, ctx) {
  if (env?.GEOCODE_DISABLED && env.GEOCODE_DISABLED !== "false" && env.GEOCODE_DISABLED !== "0") {
    throw new Error("Geocoding is turned off on this server. Give coordinates instead.");
  }
  const locale = requireString(args, "locale", { oneOf: ["he", "en"] });
  // Extra spaces don't count for the limit below, within reason.
  const query = requireString(args, "query", { max: MAX_QUERY_CHARS * 5 });
  const norm = normalizeQuery(query);
  if (norm === "") throw new ToolInputError("'query' must be a non-empty string");
  if (norm.length > MAX_QUERY_CHARS) {
    throw new ToolInputError(`'query' must be at most ${MAX_QUERY_CHARS} characters`);
  }

  const wrap = (results) => ({ query: norm, results, attribution: OSM_ATTRIBUTION });
  const cacheable = !isAddressLike(norm);
  const key = await cacheKeyFor(locale, norm);
  const keyReq = new Request(`https://geocode-cache.internal/${key}`);

  if (cacheable) {
    const mem = memoryGet(key);
    if (mem) return wrap(mem);
    const cache = await sharedCache();
    const hit = cache && (await cache.match(keyReq).catch(() => undefined));
    if (hit) {
      try {
        const results = await hit.json();
        if (Array.isArray(results)) {
          memorySet(key, results, GEOCODE_EMPTY_TTL);
          return wrap(results);
        }
      } catch {
        // Unreadable cache entry: fetch again.
      }
    }
  }

  const results = await fetchNominatim(norm, locale);

  if (cacheable) {
    const ttl = results.length ? GEOCODE_TTL : GEOCODE_EMPTY_TTL;
    memorySet(key, results, ttl);
    const cache = await sharedCache();
    if (cache) {
      const put = cache
        .put(keyReq, new Response(JSON.stringify(results), { headers: { "Cache-Control": `max-age=${ttl}` } }))
        .catch(() => {});
      if (ctx?.waitUntil) ctx.waitUntil(put);
    }
  }
  return wrap(results);
}

const timeFmt = new Intl.DateTimeFormat("en-GB", {
  timeZone: TZ,
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
const dateTimeFmt = new Intl.DateTimeFormat("sv-SE", {
  timeZone: TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
const isTime = (ms) => typeof ms === "number" && !Number.isNaN(new Date(ms).getTime());
const hm = (ms) => (isTime(ms) ? timeFmt.format(new Date(ms)) : undefined);
const localDateTime = (ms) =>
  isTime(ms) ? `${dateTimeFmt.format(new Date(ms))} (${TZ})` : undefined;
const mins = (s) => (typeof s === "number" ? Math.round(s / 60) : undefined);
// How far before now a requested time may be (a user asking at 17:15 for 17:10) before the result warns.
const PAST_SLACK_MS = 10 * 60e3;

/**
 * The current Israel time for every result, and a warning when the requested date and time is
 * already past: models have no clock, and one asked "in the next two hours" at 17:15 sent 15:15.
 */
function timeContext(date, time, now = Date.now()) {
  const context = { now: `${israelWeekdayFmt.format(now)} ${dateTimeFmt.format(now)} (${TZ})` };
  const t = /^(\d{1,2}):(\d{2})$/.exec(time ?? "");
  if (/^\d{4}-\d{2}-\d{2}$/.test(date ?? "") && t) {
    const requested = `${date} ${t[1].padStart(2, "0")}:${t[2]}`;
    if (requested < dateTimeFmt.format(now - PAST_SLACK_MS)) {
      context.warning =
        `The requested time ${requested} is before now (${dateTimeFmt.format(now)} Israel time). ` +
        "For a trip from now, call again without date and time; for another day, work out its date from 'now'.";
    }
  }
  return context;
}

// 'address::lat,lng', with coordinates that exist.
function placeArg(args, key) {
  const v = requireString(args, key, { pattern: PLACE_RE, max: MAX_PLACE_CHARS });
  const [lat, lng] = v.slice(v.lastIndexOf("::") + 2).split(",").map(Number);
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new ToolInputError(`'${key}' has coordinates out of range`);
  return v;
}

// Bus Nearby answers a date it can't read with today's routes, and says nothing.
function dateArg(args) {
  const v = requireString(args, "date", { optional: true });
  if (v === undefined) return undefined;
  const d = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:T00:00(?::00)?)?$/.exec(v.trim());
  const ymd = d && `${d[1]}-${d[2].padStart(2, "0")}-${d[3].padStart(2, "0")}`;
  const day = new Date(`${ymd}T00:00:00Z`);
  if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== ymd) {
    throw new ToolInputError("'date' must be a real date in format YYYY-MM-DD (e.g., 2025-06-08)");
  }
  return ymd;
}

// HH:MM. Bus Nearby takes "3pm" as now, and says nothing, so other clear forms are turned into HH:MM.
function timeArg(args) {
  const v = requireString(args, "time", { optional: true });
  if (v === undefined) return undefined;
  const t = /^(\d{1,2})(?::(\d{2})(?::\d{2}(?:\.\d+)?)?)?\s*(?:([ap])\.?m\.?)?$/i.exec(v.trim());
  const half = t?.[3]?.toLowerCase();
  let hour = Number(t?.[1]);
  const minute = Number(t?.[2] ?? 0);
  const valid = t && minute < 60 && (half ? hour >= 1 && hour <= 12 : t[2] !== undefined && hour < 24);
  if (!valid) throw new ToolInputError("'time' must be in format HH:MM (e.g., 10:00)");
  if (half) hour = (hour % 12) + (half === "p" ? 12 : 0);
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

// Names between commas or spaces; Bus Nearby knows upper case only.
function modeArg(args) {
  const v = requireString({ mode: "WALK,TRANSIT", ...args }, "mode");
  const modes = v.toUpperCase().split(/[\s,]+/).filter(Boolean);
  if (modes.length === 0 || !modes.every((mode) => /^[A-Z_]+$/.test(mode))) {
    throw new ToolInputError("'mode' must be modes separated by commas (e.g., 'WALK,TRANSIT')");
  }
  return modes.join(",");
}

// Too many routes or too long a walk is brought into the limit, not refused: the answer is still the one asked for.
const itinerariesArg = (args) =>
  Math.min(Math.max(Math.round(optional(args, "numItineraries", "number", 3)), 1), MAX_ITINERARIES);

function walkArg(args) {
  const given = args.maxWalkDistance ?? "1207";
  const meters = /^(\d+(?:\.\d+)?) ?m?$/i.exec(String(given).slice(0, MAX_TEXT_CHARS).trim())?.[1];
  if (meters === undefined) throw new ToolInputError("'maxWalkDistance' must be a number of meters (e.g., '1207')");
  return Number(meters) > MAX_WALK_METERS ? String(MAX_WALK_METERS) : meters;
}

/** A name from outside as it may reach a model: one line of a sane length, without hidden characters. */
const nameOf = (v, max = MAX_TEXT_CHARS) =>
  typeof v === "string"
    ? v
        .slice(0, max * 2)
        .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
        .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
        .trim()
        .slice(0, max)
    : typeof v === "number"
      ? v
      : undefined;

const isObject = (v) => typeof v === "object" && v !== null;

const isRoute = (it) =>
  isObject(it) && isTime(it.startTime) && isTime(it.endTime) &&
  Array.isArray(it.legs) && it.legs.length > 0 && it.legs.length <= MAX_LEGS && it.legs.every(isObject);

async function directions(given) {
  // Models fill an optional argument they don't need with null or "": that is not given.
  const args = Object.fromEntries(Object.entries(given).filter(([, v]) => v !== null && v !== ""));
  const p = {
    fromPlace: placeArg(args, "fromPlace"),
    toPlace: placeArg(args, "toPlace"),
    arriveBy: optional(args, "arriveBy", "boolean", false),
    locale: args.locale === undefined ? "he" : requireString(args, "locale", { oneOf: ["he", "en"] }),
    wheelchair: optional(args, "wheelchair", "boolean", false),
    mode: modeArg(args),
    showIntermediateStops: optional(args, "showIntermediateStops", "boolean", true),
    numItineraries: itinerariesArg(args),
    maxWalkDistance: walkArg(args),
    optimize:
      args.optimize === undefined ? "QUICK" : requireString(args, "optimize", { oneOf: OPTIMIZE_MODES }),
    ignoreRealtimeUpdates: optional(args, "ignoreRealtimeUpdates", "boolean", false),
    date: dateArg(args),
    time: timeArg(args),
  };
  if ((p.date === undefined) !== (p.time === undefined)) {
    throw new ToolInputError("If date is provided, time must also be provided, and vice versa");
  }

  const url = new URL("/directions", BUSNEARBY_URL);
  for (const key of [
    "fromPlace",
    "toPlace",
    "arriveBy",
    "locale",
    "wheelchair",
    "mode",
    "showIntermediateStops",
    "numItineraries",
    "maxWalkDistance",
    "optimize",
    "ignoreRealtimeUpdates",
  ]) {
    url.searchParams.append(key, String(p[key]));
  }
  if (p.date) url.searchParams.append("date", p.date);
  if (p.time) url.searchParams.append("time", p.time);

  const res = await fetch(url.toString(), { signal: AbortSignal.timeout(20000) });
  if (!res.ok) {
    throw new Error(`Directions API error: ${res.status}`);
  }
  const data = await res.json();
  const found = Array.isArray(data?.plan?.itineraries) ? data.plan.itineraries : [];
  // A route with anything broken is left out whole: with a leg missing it would look like a real one.
  const itineraries = found.filter(isRoute);
  if (found.length > 0 && itineraries.length === 0) throw new Error("Directions API returned an unexpected format.");

  const compact = itineraries
    .slice()
    .sort((a, b) => (a.endTime ?? 0) - (b.endTime ?? 0))
    .slice(0, MAX_ITINERARIES)
    .map((it) => ({
      depart: hm(it.startTime),
      arrive: hm(it.endTime),
      departLocal: localDateTime(it.startTime),
      arriveLocal: localDateTime(it.endTime),
      durationMin: mins(it.duration),
      transfers: typeof it.transfers === "number" ? it.transfers : undefined,
      walkMeters: Math.round(it.walkDistance ?? 0),
      legs: it.legs.map((leg) => {
        const base = {
          mode: nameOf(leg.mode),
          depart: hm(leg.startTime),
          arrive: hm(leg.endTime),
          durationMin: mins(leg.duration),
          from: nameOf(leg.from?.name),
          to: nameOf(leg.to?.name),
        };
        if (leg.mode !== "WALK") {
          base.line = nameOf(leg.routeShortName || leg.routeLongName) || undefined;
          base.agency = nameOf(leg.agencyName) || undefined;
          base.headsign = nameOf(leg.headsign) || undefined;
          base.fromPlatform = nameOf(leg.from?.platformCode) || undefined;
          base.toPlatform = nameOf(leg.to?.platformCode) || undefined;
          base.fromStopCode = nameOf(leg.from?.stopCode) || undefined;
          base.toStopCode = nameOf(leg.to?.stopCode) || undefined;
        }
        return base;
      }),
    }));

  return {
    ...timeContext(p.date, p.time),
    timezone: TZ,
    note: "Times are Israel local time.",
    from: p.fromPlace,
    to: p.toPlace,
    count: compact.length,
    itineraries: compact,
  };
}

const TOOLS = { geocode, directions };

async function callTool(params, env, ctx) {
  const name = params?.name;
  // A string only: an array would find the tool too, and pass the batch limits uncounted.
  const handler = typeof name === "string" && Object.hasOwn(TOOLS, name) ? TOOLS[name] : undefined;
  if (!handler) {
    throw new RpcError(-32602, `Unknown tool: ${name}`);
  }
  const args = params.arguments ?? {};
  if (typeof args !== "object" || Array.isArray(args)) {
    throw new RpcError(-32602, "Tool arguments must be an object");
  }
  try {
    const result = await handler(args, env, ctx);
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  } catch (e) {
    const message = e instanceof Error ? e.message : "Unknown error occurred";
    return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
  }
}

// ------------------------------------------------------- MCP / JSON-RPC ----

class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

async function handleRpc(msg, env, ctx) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    // Responses from the client (no method) need no reply.
    if (msg && typeof msg === "object" && msg.method === undefined && "id" in msg) return null;
    return rpcError(msg?.id ?? null, -32600, "Invalid Request");
  }
  const isNotification = !("id" in msg);
  if (isNotification) return null;

  try {
    let result;
    switch (msg.method) {
      case "initialize": {
        const requested = msg.params?.protocolVersion;
        result = {
          protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : DEFAULT_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        };
        break;
      }
      case "ping":
        result = {};
        break;
      case "tools/list":
        result = { tools: toolDefinitions() };
        break;
      case "tools/call":
        result = await callTool(msg.params, env, ctx);
        break;
      default:
        throw new RpcError(-32601, `Method not found: ${msg.method}`);
    }
    return { jsonrpc: "2.0", id: msg.id, result };
  } catch (e) {
    if (e instanceof RpcError) return rpcError(msg.id, e.code, e.message);
    return rpcError(msg.id, -32603, "Internal error");
  }
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const tooLarge = () => json(rpcError(null, -32600, "Request too large"), 413);

/** The body as text, or null once it is over the limit: the rest is not read, whatever Content-Length says. */
async function readBody(request) {
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  // Leaving the loop early cancels the stream.
  for await (const chunk of request.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > MAX_BODY_BYTES) return null;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

async function handleMcp(request, env, ctx) {
  if (request.method !== "POST") {
    // Stateless server: no server-initiated SSE stream and no sessions.
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
  }
  let body;
  try {
    const text = await readBody(request);
    if (text === null) return tooLarge();
    body = JSON.parse(text);
  } catch {
    return json(rpcError(null, -32700, "Parse error"), 400);
  }

  if (Array.isArray(body)) {
    if (body.length === 0) return json(rpcError(null, -32600, "Invalid Request"), 400);
    if (body.length > MAX_BATCH) return json(rpcError(null, -32600, `Batch too large (max ${MAX_BATCH})`), 400);
    for (const [name, max] of [["geocode", MAX_GEOCODE_PER_BATCH], ["directions", MAX_DIRECTIONS_PER_BATCH]]) {
      const count = body.filter((m) => m?.method === "tools/call" && m?.params?.name === name).length;
      if (count > max) return json(rpcError(null, -32600, `At most ${max} ${name} calls per batch`), 400);
    }
    const replies = (await Promise.all(body.map((m) => handleRpc(m, env, ctx)))).filter(Boolean);
    return replies.length ? json(replies) : new Response(null, { status: 202 });
  }
  const reply = await handleRpc(body, env, ctx);
  return reply ? json(reply) : new Response(null, { status: 202 });
}

// Browser apps allowed to call /mcp. Requests without an Origin header
// (server-side clients such as Claude's connectors) are always allowed.
const ALLOWED_ORIGINS = ["https://kid-llm.vercel.app", "https://paia-umber.vercel.app"];

const CORS_HEADERS = {
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID",
  "Access-Control-Expose-Headers": "Mcp-Protocol-Version, Mcp-Session-Id",
  "Access-Control-Max-Age": "86400",
};

function withCors(response, origin) {
  const res = new Response(response.body, response);
  res.headers.append("Vary", "Origin");
  if (origin) {
    res.headers.set("Access-Control-Allow-Origin", origin);
    for (const [k, v] of Object.entries(CORS_HEADERS)) res.headers.set(k, v);
  }
  return res;
}

async function handleMcpWithCors(request, env, ctx) {
  const origin = request.headers.get("Origin");
  if (origin !== null && !ALLOWED_ORIGINS.includes(origin)) {
    return withCors(new Response("Forbidden origin", { status: 403 }), null);
  }
  if (request.method === "OPTIONS") {
    return withCors(new Response(null, { status: 204 }), origin);
  }
  return withCors(await handleMcp(request, env, ctx), origin);
}

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname === MCP_PATH) return handleMcpWithCors(request, env, ctx);
    if (pathname === "/" || pathname === "/health") {
      return new Response(`transit-mcp is running. MCP endpoint: ${MCP_PATH}\n`, {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not found", { status: 404 });
  },
};

// Exposed for tests.
export const _test = {
  geoMemory,
  matchStations,
  timeContext,
  setNominatimSpacing(ms) {
    nominatimSpacingMs = ms;
  },
};
