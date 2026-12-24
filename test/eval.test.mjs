// Tests for the eval's checks and client (eval/). No network: everything is faked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { acceptedDates, dateLine, failureDetails, grade, israelTimeAfter, israelToday, plain, timeLine, wilson } from "../eval/checks.js";
import { MAX_OUTPUT_TOKENS, PlumbingError, applyVariant, TOOL_LIMIT_TEXT, runConversation, toOpenAiTools, veniceChat, workerTools } from "../eval/client.js";

const TODAY = "2026-12-17"; // a Thursday
const KB = { lat: 32.6472074, lng: 35.2094541 };
const TAU = { lat: 32.1037064, lng: 34.8046101 };

const testCase = {
  id: "kb",
  user: "יום שני יוצא בשעה 13:50 מכפר ברוך לאוניברסיטה",
  expect: {
    time: "13:50", arriveBy: false, date: { weekday: 1 },
    from: [{ ...KB, radiusM: 1500 }],
    to: [{ ...TAU, radiusM: 1500 }],
  },
};

const geocodeResult = (p, name) => JSON.stringify({ results: [{ description: name, kind: "train_station", ...p }] });
const directionsResult = JSON.stringify({ itineraries: [{ depart: "13:51", arrive: "15:22", legs: [] }] });

let n = 0;
const call = (name, args) => ({ id: `c${++n}`, type: "function", function: { name, arguments: JSON.stringify(args) } });

/** A transcript: two geocodes, then a directions call with `dirArgs`, then `answer`. */
function transcript(dirArgs, answer = "הרכבת יוצאת ב-13:51 ומגיעה ב-15:22.", { directionsFirst = false } = {}) {
  const g1 = call("geocode", { locale: "he", query: "כפר ברוך" });
  const g2 = call("geocode", { locale: "he", query: "אוניברסיטה" });
  const d = call("directions", {
    fromPlace: `כפר ברוך::${KB.lat},${KB.lng}`,
    toPlace: `תל אביב אוניברסיטה::${TAU.lat},${TAU.lng}`,
    time: "13:50",
    date: "2026-12-21",
    ...dirArgs,
  });
  const geocodes = [
    { role: "assistant", content: "", tool_calls: [g1, g2] },
    { role: "tool", tool_call_id: g1.id, content: geocodeResult(KB, "כפר ברוך") },
    { role: "tool", tool_call_id: g2.id, content: geocodeResult(TAU, "אוניברסיטה") },
  ];
  const dirs = [
    { role: "assistant", content: "", tool_calls: [d] },
    { role: "tool", tool_call_id: d.id, content: directionsResult },
  ];
  return [
    { role: "user", content: testCase.user },
    ...(directionsFirst ? [...dirs, ...geocodes] : [...geocodes, ...dirs]),
    { role: "assistant", content: answer },
  ];
}

const failed = (checks) => Object.entries(checks).filter(([, v]) => v === "fail").map(([k]) => k);

test("a correct transcript passes every check", () => {
  const checks = grade(testCase, transcript({}), TODAY);
  assert.deepEqual(failed(checks), []);
  assert.equal(checks.time_exact, "pass");
  assert.equal(checks.from_place, "pass");
});

test("a shifted or rounded time fails time_exact", () => {
  assert.deepEqual(failed(grade(testCase, transcript({ time: "13:55" }), TODAY)), ["time_exact"]);
});

test("a wrong arriveBy fails arrive_by", () => {
  assert.deepEqual(failed(grade(testCase, transcript({ arriveBy: true }), TODAY)), ["arrive_by"]);
});

test("a wrong date fails date", () => {
  assert.deepEqual(failed(grade(testCase, transcript({ date: "2026-12-22" }), TODAY)), ["date"]);
});

test("made-up coordinates fail coords_from_geocode, and a far point fails the place check", () => {
  const checks = grade(testCase, transcript({ toPlace: "תל אביב::32.0853,34.7818" }), TODAY);
  assert.deepEqual(failed(checks), ["coords_from_geocode", "to_place"]);
});

test("coordinates rounded to 4 digits still count as taken from geocode", () => {
  const checks = grade(testCase, transcript({ fromPlace: "כפר ברוך::32.6472,35.2095" }), TODAY);
  assert.equal(checks.coords_from_geocode, "pass");
});

test("directions before any geocode fails geocode_first", () => {
  const checks = grade(testCase, transcript({}, undefined, { directionsFirst: true }), TODAY);
  assert.ok(failed(checks).includes("geocode_first"));
});

test("a time in the answer that no tool returned fails answer_times_from_tools", () => {
  const checks = grade(testCase, transcript({}, "צא ב-13:40 ליתר ביטחון, הרכבת ב-13:51."), TODAY);
  assert.deepEqual(failed(checks), ["answer_times_from_tools"]);
  // The user's own time may be repeated.
  assert.equal(grade(testCase, transcript({}, "ביקשת 13:50, הרכבת ב-13:51."), TODAY).answer_times_from_tools, "pass");
});

test("no directions call fails directions_called, unless the route is 'maybe'", () => {
  const msgs = [{ role: "user", content: "x" }, { role: "assistant", content: "אין מסלול." }];
  assert.equal(grade(testCase, msgs, TODAY).directions_called, "fail");
  const maybe = { ...testCase, expect: { route: "maybe", time: "10:00", date: "none-or-today" } };
  const checks = grade(maybe, msgs, TODAY);
  assert.equal(checks.directions_called, "skip");
  assert.equal(checks.time_exact, "skip");
  assert.equal(checks.answer_times_from_tools, "pass");
});

test("a case with no time fails when the model sends a time or a date", () => {
  const noTime = { ...testCase, expect: { ...testCase.expect, time: null, date: "none" } };
  const checks = grade(noTime, transcript({}), TODAY);
  assert.deepEqual(failed(checks).sort(), ["date", "time_exact"]);
  const clean = transcript({ time: undefined, date: undefined });
  assert.deepEqual(failed(grade(noTime, clean, TODAY)), []);
});

test("acceptedDates resolves day names against Israel's date", () => {
  assert.deepEqual(acceptedDates({ weekday: 1 }, TODAY), ["2026-12-21"]);
  assert.deepEqual(acceptedDates({ weekday: 4 }, TODAY), ["2026-12-17", "2026-12-24"]);
  assert.deepEqual(acceptedDates("tomorrow", "2026-12-31"), ["2027-01-01"]);
  assert.deepEqual(acceptedDates("none-or-today", TODAY), [undefined, TODAY]);
  assert.equal(acceptedDates("none", TODAY), null);
  // 23:30 UTC on 16 December is already 17 December in Israel.
  assert.equal(israelToday(new Date("2026-12-16T23:30:00Z")), "2026-12-17");
});

test("wilson gives a sensible interval", () => {
  const [lo, hi] = wilson(9, 10);
  assert.ok(lo > 0.55 && lo < 0.6 && hi > 0.98 && hi <= 1);
  assert.deepEqual(wilson(0, 0), [0, 0]);
});

test("every case in eval/cases.json is well formed", async () => {
  const cases = JSON.parse(await readFile(new URL("../eval/cases.json", import.meta.url), "utf8"));
  const ids = new Set();
  for (const c of cases) {
    assert.ok(c.id && !ids.has(c.id), `duplicate or missing id ${c.id}`);
    ids.add(c.id);
    assert.ok(c.why && c.user && c.expect, c.id);
    // A relative time ("in two hours") says both; every other case names its date.
    if (c.expect.inMinutes === undefined) assert.doesNotThrow(() => acceptedDates(c.expect.date, TODAY), c.id);
    else assert.ok(c.expect.inMinutes > 0 && c.expect.time === undefined && c.expect.date === undefined, c.id);
    if (c.expect.time !== null && c.expect.time !== undefined) assert.match(c.expect.time, /^\d{2}:\d{2}$/, c.id);
    for (const p of [...(c.expect.from ?? []), ...(c.expect.to ?? [])]) {
      assert.ok(p.lat > 29 && p.lat < 34 && p.lng > 34 && p.lng < 36 && p.radiusM > 0, c.id);
    }
    if (c.expect.route !== "maybe") assert.ok(c.expect.from && c.expect.to, c.id);
  }
});

test("runConversation calls tools, sends their answers back and stops at the text answer", async () => {
  const replies = [
    { content: "", tool_calls: [call("geocode", { locale: "he", query: "כפר ברוך" })] },
    { content: "", tool_calls: [{ id: "bad", type: "function", function: { name: "geocode", arguments: "{oops" } }] },
    { content: "done", reasoning_content: "thought" },
  ];
  const seen = [];
  const result = await runConversation({
    chat: async (messages) => {
      seen.push(messages.length);
      return replies.shift();
    },
    callTool: async (name, args) => `${name}:${args.query}`,
    tools: [],
    user: "hi",
  });
  assert.deepEqual(seen, [1, 3, 5]);
  assert.equal(result.messages[2].content, "geocode:כפר ברוך");
  assert.match(result.messages[4].content, /not valid JSON/);
  assert.equal(result.messages.at(-1).reasoning_content, "thought");
  assert.equal(result.stoppedAtLimit, undefined);
});

test("the date line gives today and the next six days, and goes to the model first", async () => {
  assert.equal(
    dateLine("2026-12-28"),
    "Today is Monday, 28 December 2026 (day 28, month 12, year 2026), Israel time. Next days: Tuesday 2026-12-29, Wednesday 2026-12-30, " +
      "Thursday 2026-12-31, Friday 2027-01-01, Saturday 2027-01-02, Sunday 2027-01-03. " +
      "Work out relative dates such as yesterday and tomorrow from this date, not from a date that appears anywhere else.",
  );
  const { messages } = await runConversation({ chat: async () => ({ content: "done" }), callTool: async () => "", tools: [], user: "hi", system: dateLine(TODAY) });
  assert.deepEqual(messages.map((m) => m.role), ["system", "user", "assistant"]);
  assert.equal(messages[0].content, dateLine(TODAY));
});

test("the time line gives the time in Israel, in winter and summer time", () => {
  assert.match(timeLine(new Date("2026-12-24T18:14:00Z")), /^The time in Israel now is 20:14 \(24-hour clock\)\. It is the current time /);
  assert.match(timeLine(new Date("2026-07-15T21:05:00Z")), /^The time in Israel now is 00:05 /);
});

test("relative_time wants the time the user meant, on the right day, in any of the calls", () => {
  const now = new Date("2026-12-17T20:30:00Z"); // 22:30 in Israel
  assert.equal(israelTimeAfter(now, 120), "2026-12-18 00:30");
  const relative = { ...testCase, user: "בעוד שעתיים מכפר ברוך לאוניברסיטה", expect: { inMinutes: 120, from: testCase.expect.from, to: testCase.expect.to } };
  const check = (...calls) => {
    const messages = calls.flatMap((args) => transcript(args).slice(1, -1));
    const checks = grade(relative, messages, TODAY, now);
    return [checks.relative_time, failureDetails(relative, messages, checks, TODAY, now).relative_time];
  };
  assert.equal(check({ date: "2026-12-18", time: "00:30" })[0], "pass");
  assert.equal(check({ date: "2026-12-18", time: "00:25" })[0], "pass");
  assert.equal(check({ date: undefined, time: undefined }, { date: "2026-12-18", time: "00:30" })[0], "pass", "asked for now first, and read the time there");
  assert.deepEqual(check({ date: "2026-12-17", time: "00:30" }), ["fail", "sent 2026-12-17 00:30; expected about 2026-12-18 00:30"]);
  assert.equal(check({ date: "2026-12-18", time: "01:30" })[0], "fail");
  assert.equal(check({ date: undefined, time: undefined })[0], "fail");
  assert.equal(grade(testCase, transcript({}), TODAY, now).relative_time, "skip");
  // The answer may name the time now and the time asked for, and no other.
  const said = (answer) => grade(relative, transcript({ date: "2026-12-18", time: "00:30" }, answer), TODAY, now).answer_times_from_tools;
  assert.equal(said("עכשיו 22:30, אז בעוד שעתיים זה 00:30."), "pass");
  assert.equal(said("בערך ב-23:45."), "fail");
});

test("runConversation stops at the round limit", async () => {
  const result = await runConversation({
    chat: async () => ({ content: "", tool_calls: [call("geocode", { query: "x" })] }),
    callTool: async () => "{}",
    tools: [],
    user: "hi",
    maxRounds: 2,
  });
  assert.equal(result.stoppedAtLimit, true);
});

test("veniceChat sends the tools without Venice's system prompt and reports HTTP errors as plumbing", async () => {
  let sent;
  const chat = veniceChat({
    apiKey: "k",
    model: "m",
    fetchFn: async (url, init) => {
      sent = { url, body: JSON.parse(init.body), auth: init.headers.Authorization };
      return Response.json({ choices: [{ message: { content: "hi" } }] });
    },
  });
  const tools = toOpenAiTools([{ name: "geocode", description: "d", inputSchema: { type: "object" } }]);
  assert.deepEqual(await chat([{ role: "user", content: "x" }], tools), { content: "hi", finishReason: undefined });
  assert.equal(sent.url, "https://api.venice.ai/api/v1/chat/completions");
  assert.equal(sent.auth, "Bearer k");
  assert.deepEqual(sent.body.venice_parameters, { include_venice_system_prompt: false });
  assert.equal(sent.body.tools[0].function.parameters.type, "object");

  const failing = veniceChat({ apiKey: "k", model: "m", fetchFn: async () => new Response("no", { status: 429 }) });
  await assert.rejects(failing([], []), PlumbingError);
});

test("workerTools returns the tool's text, passes JSON-RPC errors to the model and spaces geocode calls", async () => {
  const times = [];
  const callTool = workerTools({
    url: "https://w/mcp",
    geocodeSpacingMs: 50,
    fetchFn: async (url, init) => {
      times.push(Date.now());
      const { params } = JSON.parse(init.body);
      if (params.name === "nope") return Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Unknown tool: nope" } });
      return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: `ok ${params.arguments.query}` }] } });
    },
  });
  assert.equal(await callTool("geocode", { query: "a" }), "ok a");
  assert.equal(await callTool("geocode", { query: "b" }), "ok b");
  assert.ok(times[1] - times[0] >= 45, "geocode calls are spaced");
  assert.equal(await callTool("nope", {}), "Error: Unknown tool: nope");

  const down = workerTools({ url: "https://w/mcp", fetchFn: async () => new Response("", { status: 502 }) });
  await assert.rejects(down("directions", {}), PlumbingError);
});

test("runConversation refuses tool calls past the per-round and per-conversation limits", async () => {
  const many = (k) => Array.from({ length: k }, (_, i) => call("geocode", { query: `q${i}` }));
  const replies = [{ content: "", tool_calls: many(6) }, { content: "", tool_calls: many(4) }, { content: "", tool_calls: many(4) }, { content: "done" }];
  let made = 0;
  const result = await runConversation({
    chat: async () => replies.shift(),
    callTool: async () => {
      made++;
      return "{}";
    },
    tools: [],
    user: "hi",
  });
  // 4 of the first 6 run, then 4, then 4 more until 12 in all; every call id still gets an answer.
  assert.equal(made, 12);
  const toolMessages = result.messages.filter((m) => m.role === "tool");
  assert.equal(toolMessages.length, 14);
  assert.equal(toolMessages.filter((m) => m.content === TOOL_LIMIT_TEXT).length, 2);
});

test("veniceChat caps the reply length", async () => {
  let body;
  const chat = veniceChat({
    apiKey: "k",
    model: "m",
    fetchFn: async (url, init) => {
      body = JSON.parse(init.body);
      return Response.json({ choices: [{ message: { content: "hi" } }] });
    },
  });
  await chat([], []);
  assert.equal(body.max_tokens, MAX_OUTPUT_TOKENS);
});

test("workerTools keeps geocode answers for the run, but not errors or directions", async () => {
  let fetched = 0;
  const callTool = workerTools({
    url: "https://w/mcp",
    geocodeSpacingMs: 0,
    fetchFn: async (url, init) => {
      fetched++;
      const { params } = JSON.parse(init.body);
      const isError = params.arguments.query === "bad";
      return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: `r${fetched}` }], ...(isError ? { isError: true } : {}) } });
    },
  });
  assert.equal(await callTool("geocode", { locale: "he", query: "a" }), "r1");
  assert.equal(await callTool("geocode", { locale: "he", query: "a" }), "r1");
  assert.equal(await callTool("geocode", { locale: "en", query: "a" }), "r2");
  await callTool("geocode", { locale: "he", query: "bad" });
  await callTool("geocode", { locale: "he", query: "bad" });
  await callTool("directions", { fromPlace: "x" });
  await callTool("directions", { fromPlace: "x" });
  assert.equal(fetched, 6);
});

test("failureDetails says what the model sent for each failed check", () => {
  const msgs = transcript({ time: "13:55", arriveBy: true, date: "2026-12-22" }, "צא ב-13:40, הרכבת ב-13:51.");
  const checks = grade(testCase, msgs, TODAY);
  const details = failureDetails(testCase, msgs, checks, TODAY);
  assert.equal(details.time_exact, "sent 13:55; expected 13:50");
  assert.equal(details.arrive_by, "sent true; expected false");
  assert.equal(details.date, "sent 2026-12-22; expected 2026-12-21");
  assert.match(details.answer_times_from_tools, /^not in any tool result: 13:40; "צא ב-13:40/);
  assert.equal(details.coords_from_geocode, undefined, "passed checks get no details");
});

test("failureDetails reports missing calls and answers", () => {
  const msgs = [{ role: "user", content: "x" }, { role: "assistant", content: "" }];
  const details = failureDetails(testCase, msgs, grade(testCase, msgs, TODAY), TODAY);
  assert.equal(details.directions_called, "no directions call");
  assert.equal(details.answer_times_from_tools, "no text answer");
});

test("plain strips markdown and line breaks and shortens long text", () => {
  assert.equal(plain("a|b`c*d_e<f>[g]\nh# i"), "a b c d e f g h i");
  assert.equal(plain("x".repeat(100), 10), "xxxxxxxxx…");
});

test("only the first directions call is graded for time, arriveBy and date", () => {
  const msgs = transcript({});
  const extra = call("directions", {
    fromPlace: `כפר ברוך::${KB.lat},${KB.lng}`,
    toPlace: `תל אביב אוניברסיטה::${TAU.lat},${TAU.lng}`,
    time: "12:00",
    arriveBy: true,
    date: "2026-12-22",
  });
  msgs.splice(-1, 0, { role: "assistant", content: "", tool_calls: [extra] }, { role: "tool", tool_call_id: extra.id, content: directionsResult });
  const checks = grade(testCase, msgs, TODAY);
  assert.deepEqual(failed(checks), []);
  const wrongFirst = transcript({ time: "13:55" });
  wrongFirst.splice(-1, 0, { role: "assistant", content: "", tool_calls: [extra] }, { role: "tool", tool_call_id: extra.id, content: directionsResult });
  const details = failureDetails(testCase, wrongFirst, grade(testCase, wrongFirst, TODAY), TODAY);
  assert.equal(details.time_exact, "sent 13:55 (first of 2 directions calls); expected 13:50");
});

test("trip durations and the 12-hour twin of the user's time may appear in the answer", () => {
  const withDuration = transcript({}, "הרכבת ב-13:51, משך כ-1:31 שעות.");
  // directionsResult has no durationMin: 1:31 is unknown.
  assert.equal(grade(testCase, withDuration, TODAY).answer_times_from_tools, "fail");
  withDuration.find((m) => m.role === "tool" && m.content === directionsResult).content =
    JSON.stringify({ itineraries: [{ depart: "13:51", arrive: "15:22", durationMin: 91 }] }, null, 2);
  assert.equal(grade(testCase, withDuration, TODAY).answer_times_from_tools, "pass");
  assert.equal(grade(testCase, transcript({}, "אם התכוונת לערב: 01:50, הרכבת ב-13:51."), TODAY).answer_times_from_tools, "pass");
});

test("the case's expected time counts as the user's own time", () => {
  const by9 = { ...testCase, user: "to the university by 9 on Monday", expect: { ...testCase.expect, time: "09:00", arriveBy: true } };
  const msgs = transcript({ time: "09:00", arriveBy: true }, "You'll be there by 9:00; the train leaves 13:51.");
  assert.equal(grade(by9, msgs, TODAY).answer_times_from_tools, "pass");
});

test("runConversation records why each reply ended", async () => {
  const replies = [{ content: "", tool_calls: [call("geocode", { query: "x" })], finishReason: "tool_calls" }, { content: "", finishReason: "length" }];
  const result = await runConversation({ chat: async () => replies.shift(), callTool: async () => "{}", tools: [], user: "hi" });
  assert.deepEqual(result.finishReasons, ["tool_calls", "length"]);
  assert.equal(result.messages.some((m) => "finishReason" in m), false, "never sent back to the model");
});

test("applyVariant appends to or replaces a tool description and refuses unknown tools", () => {
  const tools = toOpenAiTools([
    { name: "geocode", description: "G.", inputSchema: {} },
    { name: "directions", description: "D.", inputSchema: {} },
  ]);
  assert.deepEqual(applyVariant(tools, null), tools, "no variant changes nothing");
  const appended = applyVariant(tools, { tools: { directions: { append: "Only tool times." } } });
  assert.equal(appended[1].function.description, "D. Only tool times.");
  assert.equal(appended[0].function.description, "G.");
  assert.equal(tools[1].function.description, "D.", "the original tools are not changed");
  const replaced = applyVariant(tools, { tools: { geocode: { description: "New." } } });
  assert.equal(replaced[0].function.description, "New.");
  assert.throws(() => applyVariant(tools, { tools: { nope: { append: "x" } } }), /unknown tool/);
});

test("every variant in eval/variants applies to the real tools", async () => {
  const { readdir } = await import("node:fs/promises");
  const { default: worker } = await import("../src/index.js");
  const listed = await worker.fetch(new Request("https://local/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }));
  const tools = toOpenAiTools((await listed.json()).result.tools);
  const dir = new URL("../eval/variants/", import.meta.url);
  for (const file of await readdir(dir)) {
    assert.match(file, /^[a-z0-9-]{1,40}\.json$/, file);
    const variant = JSON.parse(await readFile(new URL(file, dir), "utf8"));
    assert.ok(variant.why, `${file} says why`);
    assert.doesNotThrow(() => applyVariant(tools, variant), file);
  }
});

test("answer times are read with AM/PM", () => {
  const withNow = (answer) => {
    const msgs = transcript({}, answer);
    msgs.find((m) => m.role === "tool" && m.content === directionsResult).content =
      JSON.stringify({ now: "Monday 2026-12-21 20:36 (Asia/Jerusalem)", itineraries: [{ depart: "13:51", arrive: "15:22" }] }, null, 2);
    return msgs;
  };
  // The reported case: the model wrote the tool's 20:36 as "8:36 PM".
  for (const ok of ["It's Monday 8:36 PM, the train leaves 13:51.", "now 8:36pm", "now 8:36 p.m.", "1:51 PM train"]) {
    assert.equal(grade(testCase, withNow(ok), TODAY).answer_times_from_tools, "pass", ok);
  }
  assert.equal(grade(testCase, withNow("now 8:36am"), TODAY).answer_times_from_tools, "fail", "no space before am");
  const am = withNow("It's 8:36 AM.");
  assert.equal(grade(testCase, am, TODAY).answer_times_from_tools, "fail");
  const details = failureDetails(testCase, am, grade(testCase, am, TODAY), TODAY);
  assert.equal(details.answer_times_from_tools, 'not in any tool result: 08:36; "It\'s 8:36 AM."');
  // 12 AM is midnight, 12 PM is noon.
  assert.match(failureDetails(testCase, withNow("at 12:10 AM"), grade(testCase, withNow("at 12:10 AM"), TODAY), TODAY).answer_times_from_tools, /00:10/);
  assert.match(failureDetails(testCase, withNow("at 12:10 PM"), grade(testCase, withNow("at 12:10 PM"), TODAY), TODAY).answer_times_from_tools, /12:10/);
});
