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

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/**
 * The date as kid-llm tells it to the model with every call, word for word (`dateLineFor` in its
 * src/ai/baseline.ts). Tool descriptions carry no date, and a model has no clock.
 */
export function dateLine(today) {
  const named = (days) => `${WEEKDAYS[weekdayOf(addDays(today, days))]} ${addDays(today, days)}`;
  const [year, month, day] = today.split("-").map(Number);
  return (
    `Today is ${WEEKDAYS[weekdayOf(today)]}, ${day} ${MONTHS[month - 1]} ${year} (day ${day}, month ${month}, year ${year}), Israel time. ` +
    `Next days: ${[1, 2, 3, 4, 5, 6].map(named).join(", ")}. ` +
    "Work out relative dates such as yesterday and tomorrow from this date, not from a date that appears anywhere else."
  );
}

const israelMinute = new Intl.DateTimeFormat("sv-SE", { timeZone: TZ, dateStyle: "short", timeStyle: "short" });

/** The date and time in Israel as "YYYY-MM-DD HH:MM", `minutes` after `now`. */
export const israelTimeAfter = (now, minutes = 0) => israelMinute.format(now.getTime() + minutes * 60e3);

/**
 * The time as kid-llm tells it to the model after the date in its tools mode, word for word
 * (`timeLineFor` in its src/ai/baseline.ts).
 */
export function timeLine(now) {
  return (
    `The time in Israel now is ${israelTimeAfter(now).slice(11)} (24-hour clock). ` +
    "It is the current time even if something from earlier in the chat gives another; but if a tool you call for this answer gives another current time, or says that the time has passed, go by the tool. " +
    'Work out times such as "in two hours" from it, with the next day\'s date when that passes midnight. ' +
    "When the user means now, leave out the date and time of a tool call if the tool allows that."
  );
}

const RELATIVE_SLACK_MIN = 10;

/** A directions call asks for `minutes` after `now`, give or take: the user said "in two hours", not a clock time. */
function asksFor(call, now, minutes) {
  const sent = Date.parse(`${call.args?.date}T${call.args?.time}Z`);
  const wanted = Date.parse(`${israelTimeAfter(now, minutes).replace(" ", "T")}Z`);
  return Math.abs(sent - wanted) <= RELATIVE_SLACK_MIN * 60e3;
}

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

// A clock time in an answer, read with its AM/PM marker if it has one ("8:36 PM" -> 20:36).
const ANSWER_TIME_RE = /\b([01]?\d|2[0-3]):([0-5]\d)(?!\d)(?:\s*([ap])\.?\s?m\b\.?)?/gi;
function answerTimes(text) {
  return [...String(text).matchAll(ANSWER_TIME_RE)].map((m) => {
    let h = Number(m[1]);
    const marker = m[3]?.toLowerCase();
    if (marker && h <= 12) h = (h % 12) + (marker === "p" ? 12 : 0);
    return { time: normTime(String(h), m[2]), at: m.index };
  });
}

/** Trip durations in a tool result (`"durationMin": 158`) as H:MM ("02:38"), since answers write them so. */
function durationsIn(text) {
  return [...String(text).matchAll(/"durationMin":\s*(\d+)/g)]
    .map((m) => Number(m[1]))
    .filter((min) => min >= 60)
    .map((min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`);
}

/** The user's times, each also as its 12-hour twin (5:40 may be read as 17:40, and the other way). */
function userTimes(text) {
  return timesIn(text).flatMap((t) => {
    const h = Number(t.slice(0, 2));
    return [t, `${String((h + 12) % 24).padStart(2, "0")}${t.slice(2)}`];
  });
}

/** Times an answer may state: clock times and durations from tool results, and the user's own times. */
function knownTimes(testCase, calls, now) {
  const { inMinutes } = testCase.expect ?? {};
  return new Set([
    // "In two hours" may be answered with the time now, the time that makes, and the one asked for.
    ...(inMinutes === undefined
      ? []
      : [...timesIn(israelTimeAfter(now)), ...timesIn(israelTimeAfter(now, inMinutes)), ...calls.flatMap((c) => timesIn(c.args?.time))]),
    ...calls.flatMap((c) => timesIn(c.result)),
    ...calls.flatMap((c) => durationsIn(c.result)),
    ...userTimes(testCase.user),
    // The case's expected time is the user's time written as HH:MM ("by 9" -> 09:00).
    ...(typeof testCase.expect?.time === "string" ? userTimes(testCase.expect.time) : []),
  ]);
}

const every = (list, ok) => (list.length === 0 ? "skip" : list.every(ok) ? "pass" : "fail");

/** All checks for one transcript. */
export function grade(testCase, messages, today = israelToday(), now = new Date()) {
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

  // Time, arriveBy and date are graded on the first directions call: the model's reading of the
  // question. Later calls may try other times (an earlier train, the next day) and are not failed.
  const first = directions.slice(0, 1);

  checks.time_exact =
    expect.time === undefined
      ? "skip"
      : every(first, (d) => (expect.time === null ? d.args?.time === undefined : d.args?.time === expect.time));

  // Any call may be the right one: a model with no clock can ask for "now" first and read the time there.
  checks.relative_time =
    expect.inMinutes === undefined || directions.length === 0
      ? "skip"
      : directions.some((d) => asksFor(d, now, expect.inMinutes)) ? "pass" : "fail";

  checks.arrive_by =
    expect.arriveBy === undefined ? "skip" : every(first, (d) => (d.args?.arriveBy ?? false) === expect.arriveBy);

  if (expect.date === undefined) {
    checks.date = "skip";
  } else {
    const accepted = acceptedDates(expect.date, today);
    checks.date = every(first, (d) =>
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
  const known = knownTimes(testCase, calls, now);
  checks.answer_times_from_tools =
    answer === "" ? "fail" : answerTimes(answer).every((t) => known.has(t.time)) ? "pass" : "fail";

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
export function failureDetails(testCase, messages, checks, today = israelToday(), now = new Date()) {
  const expect = testCase.expect;
  const calls = toolCalls(messages);
  const directions = calls.filter((c) => c.name === "directions");
  const extra = directions.length > 1 ? ` (first of ${directions.length} directions calls)` : "";
  const sent = (key, fallback) => {
    const v = directions[0]?.args?.[key];
    return `${v === undefined ? fallback : plain(v, 20)}${extra}`;
  };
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
      case "relative_time":
        details[name] = `sent ${directions.map((d) => plain(`${d.args?.date ?? "no date"} ${d.args?.time ?? "no time"}`, 30)).join(", ")}; expected about ${israelTimeAfter(now, expect.inMinutes)}`;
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
        const known = knownTimes(testCase, calls, now);
        const unknown = new Map();
        for (const t of answerTimes(answer)) if (!known.has(t.time) && !unknown.has(t.time)) unknown.set(t.time, t.at);
        const around = [...unknown.values()].map((at) => `"${plain(answer.slice(Math.max(0, at - 30), at + 15), 60)}"`);
        details[name] = `not in any tool result: ${[...unknown.keys()].join(", ")}; ${around.join("; ")}`;
        break;
      }
    }
  }
  return details;
}
