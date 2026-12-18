// Grades one eval transcript (OpenAI-style messages) against a case's expectations.
// Pure functions: no network, no clock unless `today` is left out.
// Each check returns "pass", "fail" or "skip".

const TZ = "Asia/Jerusalem";
const COORD_TOLERANCE = 1e-4; // about 11 m: a model may drop trailing digits
const TIME_RE = /\b([01]?\d|2[0-3]):([0-5]\d)\b/g;
const PLACE_COORDS_RE = /::(-?\d+\.?\d*),(-?\d+\.?\d*)$/;

/** Today's date in Israel as YYYY-MM-DD. */
export function israelToday(now = new Date()) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: TZ }).format(now);
}

function addDays(ymd, days) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const weekdayOf = (ymd) => new Date(`${ymd}T12:00:00Z`).getUTCDay();

/** The dates a `date` expectation accepts; null means the call must carry no date. */
export function acceptedDates(expectDate, today) {
  if (expectDate === "none") return null;
  if (expectDate === "none-or-today") return [undefined, today];
  if (expectDate === "tomorrow") return [addDays(today, 1)];
  if (expectDate && typeof expectDate.weekday === "number") {
    const ahead = (expectDate.weekday - weekdayOf(today) + 7) % 7;
    // Asked on the same weekday, "Monday" may mean today or next week.
    return ahead === 0 ? [today, addDays(today, 7)] : [addDays(today, ahead)];
  }
  throw new Error(`unknown date expectation: ${JSON.stringify(expectDate)}`);
}

/** Tool calls in order, each with its parsed arguments and the text the tool returned. */
export function toolCalls(messages) {
  const results = new Map();
  for (const m of messages) if (m.role === "tool") results.set(m.tool_call_id, String(m.content ?? ""));
  const calls = [];
  for (const m of messages) {
    if (m.role !== "assistant" || !Array.isArray(m.tool_calls)) continue;
    for (const c of m.tool_calls) {
      let args = null;
      try {
        args = JSON.parse(c.function?.arguments ?? "");
      } catch {
        // Unreadable arguments stay null and fail the checks that need them.
      }
      calls.push({ name: c.function?.name, args, result: results.get(c.id) ?? "" });
    }
  }
  return calls;
}

/** The model's last text answer. */
export function finalAnswer(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "assistant" && typeof m.content === "string" && m.content.trim() !== "") return m.content;
  }
  return "";
}

function placeCoords(place) {
  const m = typeof place === "string" ? place.match(PLACE_COORDS_RE) : null;
  return m ? { lat: Number(m[1]), lng: Number(m[2]) } : null;
}

function geocodePoints(result) {
  try {
    const parsed = JSON.parse(result);
    return Array.isArray(parsed.results) ? parsed.results : [];
  } catch {
    return [];
  }
}

function distanceM(a, b) {
  const rad = Math.PI / 180;
  const x = (b.lng - a.lng) * rad * Math.cos(((a.lat + b.lat) / 2) * rad);
  const y = (b.lat - a.lat) * rad;
  return Math.sqrt(x * x + y * y) * 6371000;
}

const normTime = (h, m) => `${h.padStart(2, "0")}:${m}`;
const timesIn = (text) => [...String(text).matchAll(TIME_RE)].map((m) => normTime(m[1], m[2]));

const every = (list, ok) => (list.length === 0 ? "skip" : list.every(ok) ? "pass" : "fail");

/** All checks for one transcript. */
export function grade(testCase, messages, today = israelToday()) {
  const expect = testCase.expect;
  const calls = toolCalls(messages);
  const directions = calls.filter((c) => c.name === "directions");
  const answer = finalAnswer(messages);
  const checks = {};

  checks.directions_called =
    expect.route === "maybe" ? "skip" : directions.length > 0 ? "pass" : "fail";

  checks.geocode_first = every(directions, (d) =>
    calls.slice(0, calls.indexOf(d)).some((c) => c.name === "geocode")
  );

  checks.coords_from_geocode = every(directions, (d) => {
    const seen = calls
      .slice(0, calls.indexOf(d))
      .filter((c) => c.name === "geocode")
      .flatMap((c) => geocodePoints(c.result));
    return ["fromPlace", "toPlace"].every((key) => {
      const p = placeCoords(d.args?.[key]);
      return p && seen.some((s) => Math.abs(s.lat - p.lat) <= COORD_TOLERANCE && Math.abs(s.lng - p.lng) <= COORD_TOLERANCE);
    });
  });

  checks.time_exact =
    expect.time === undefined
      ? "skip"
      : every(directions, (d) => (expect.time === null ? d.args?.time === undefined : d.args?.time === expect.time));

  checks.arrive_by =
    expect.arriveBy === undefined ? "skip" : every(directions, (d) => (d.args?.arriveBy ?? false) === expect.arriveBy);

  if (expect.date === undefined) {
    checks.date = "skip";
  } else {
    const accepted = acceptedDates(expect.date, today);
    checks.date = every(directions, (d) =>
      accepted === null ? d.args?.date === undefined : accepted.includes(d.args?.date)
    );
  }

  // The place checks look at the last directions call: the one the answer rests on.
  const last = directions.at(-1);
  for (const [key, check] of [["from", "from_place"], ["to", "to_place"]]) {
    const targets = expect[key];
    if (!targets || !last) {
      checks[check] = "skip";
      continue;
    }
    const p = placeCoords(last.args?.[`${key}Place`]);
    checks[check] = p && targets.some((t) => distanceM(p, t) <= t.radiusM) ? "pass" : "fail";
  }

  // Every clock time in the answer must come from a tool result or from the user's own message.
  const known = new Set([...calls.flatMap((c) => timesIn(c.result)), ...timesIn(testCase.user)]);
  checks.answer_times_from_tools = answer === "" ? "fail" : timesIn(answer).every((t) => known.has(t)) ? "pass" : "fail";

  return checks;
}

/** Wilson 95% interval for k passes out of n. */
export function wilson(k, n) {
  if (n === 0) return [0, 0];
  const z = 1.96;
  const p = k / n;
  const denom = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

/** Model-written text made safe for a markdown summary: no markup characters, one line, short. */
export function plain(value, max = 80) {
  const text = String(value).replace(/[\r\n\t]+/g, " ").replace(/[|`*_<>[\]\\#]/g, " ").replace(/ {2,}/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** What each failed check saw, one short line per check, for the summary. */
export function failureDetails(testCase, messages, checks, today = israelToday()) {
  const expect = testCase.expect;
  const calls = toolCalls(messages);
  const directions = calls.filter((c) => c.name === "directions");
  const sent = (key, fallback) => directions.map((d) => (d.args?.[key] === undefined ? fallback : plain(d.args[key], 20))).join(", ");
  const details = {};
  for (const [name, result] of Object.entries(checks)) {
    if (result !== "fail") continue;
    switch (name) {
      case "directions_called":
        details[name] = "no directions call";
        break;
      case "geocode_first":
        details[name] = `tool order: ${plain(calls.map((c) => c.name).join(" > "), 120)}`;
        break;
      case "coords_from_geocode":
      case "from_place":
      case "to_place":
        details[name] = directions.map((d) => `${plain(d.args?.fromPlace, 60)} -> ${plain(d.args?.toPlace, 60)}`).join("; ");
        break;
      case "time_exact":
        details[name] = `sent ${sent("time", "no time")}; expected ${expect.time === null ? "no time" : expect.time}`;
        break;
      case "arrive_by":
        details[name] = `sent ${sent("arriveBy", "false")}; expected ${expect.arriveBy}`;
        break;
      case "date": {
        const accepted = acceptedDates(expect.date, today);
        details[name] = `sent ${sent("date", "no date")}; expected ${accepted === null ? "no date" : accepted.map((d) => d ?? "no date").join(" or ")}`;
        break;
      }
      case "answer_times_from_tools": {
        const answer = finalAnswer(messages);
        if (answer === "") {
          details[name] = "no text answer";
          break;
        }
        const known = new Set([...calls.flatMap((c) => timesIn(c.result)), ...timesIn(testCase.user)]);
        const unknown = [...new Set(timesIn(answer).filter((t) => !known.has(t)))];
        const around = unknown.map((t) => {
          const at = answer.search(new RegExp(`\\b0?${t.replace(/^0/, "")}\\b`));
          return at < 0 ? t : `"${plain(answer.slice(Math.max(0, at - 30), at + 15), 60)}"`;
        });
        details[name] = `not in any tool result: ${unknown.join(", ")}; ${around.join("; ")}`;
        break;
      }
    }
  }
  return details;
}
