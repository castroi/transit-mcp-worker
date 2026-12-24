#!/usr/bin/env node
// Runs the transit tool eval: each case through a model on Venice, tools called on the live Worker.
// Usage: VENICE_API_KEY=... node eval/run.mjs --model <id>[,<id>...] [--repeats 3] [--cases id,id] [--clock on|off]
//        [--worker https://transit-mcp.foondy.uk/mcp] [--out eval/out]
// The tool descriptions come from this checkout (src/index.js), so a description change is measured
// before it is deployed; the tools themselves run on the live Worker, which reaches Bus Nearby.
import { readFile, mkdir, writeFile, appendFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import worker from "../src/index.js";
import { dateLine, failureDetails, grade, israelToday, timeLine, wilson } from "./checks.js";
import { PlumbingError, applyVariant, runConversation, toOpenAiTools, veniceChat, workerTools } from "./client.js";

const { values: opts } = parseArgs({
  options: {
    model: { type: "string" },
    repeats: { type: "string", default: "3" },
    cases: { type: "string", default: "" },
    variant: { type: "string", default: "" },
    // Whether the model is told the time after the date, as kid-llm does in its tools mode.
    clock: { type: "string", default: "on" },
    worker: { type: "string", default: "https://transit-mcp.foondy.uk/mcp" },
    out: { type: "string", default: new URL("./out", import.meta.url).pathname },
  },
});

const apiKey = process.env.VENICE_API_KEY;
if (!opts.model || !apiKey) {
  console.error("Needs --model and the VENICE_API_KEY environment variable.");
  process.exit(2);
}
const models = opts.model.split(",").map((m) => m.trim()).filter(Boolean);
if (models.length > 3) {
  console.error("At most 3 models per run.");
  process.exit(2);
}
const repeats = Number(opts.repeats);
if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10) {
  console.error("--repeats must be a whole number from 1 to 10.");
  process.exit(2);
}

if (!["on", "off"].includes(opts.clock)) {
  console.error("--clock must be on or off.");
  process.exit(2);
}

const allCases = JSON.parse(await readFile(new URL("./cases.json", import.meta.url), "utf8"));
const wanted = opts.cases.split(",").map((c) => c.trim()).filter(Boolean);
const cases = wanted.length ? allCases.filter((c) => wanted.includes(c.id)) : allCases;
if (cases.length === 0) {
  console.error("No case matches --cases.");
  process.exit(2);
}

// Tool definitions from this checkout, read in-process (tools/list needs no network).
const listed = await worker.fetch(
  new Request("https://local/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  })
);
// A variant changes tool descriptions for this run only, so a wording can be measured before it
// goes into src/index.js (the eval key runs from main only, and main deploys the Worker).
let variant = null;
if (opts.variant) {
  if (!/^[a-z0-9-]{1,40}$/.test(opts.variant)) {
    console.error("--variant must be a file name from eval/variants (letters, digits, dashes).");
    process.exit(2);
  }
  try {
    variant = JSON.parse(await readFile(new URL(`./variants/${opts.variant}.json`, import.meta.url), "utf8"));
  } catch {
    console.error(`No readable variant eval/variants/${opts.variant}.json.`);
    process.exit(2);
  }
}
const tools = applyVariant(toOpenAiTools((await listed.json()).result.tools), variant);

const callTool = workerTools({ url: opts.worker });
const today = israelToday();
await mkdir(`${opts.out}/transcripts`, { recursive: true });
const results = [];

for (const model of models) {
  const chat = veniceChat({ apiKey, model });
  for (const testCase of cases) {
    for (let run = 1; run <= repeats; run++) {
      const started = Date.now();
      const now = new Date(started);
      const row = { model, case: testCase.id, run };
      let transcript;
      try {
        transcript = await runConversation({ chat, callTool, tools, user: testCase.user, system: opts.clock === "on" ? `${dateLine(today)} ${timeLine(now)}` : dateLine(today) });
        row.checks = grade(testCase, transcript.messages, today, now);
        row.details = failureDetails(testCase, transcript.messages, row.checks, today, now);
        if (transcript.stoppedAtLimit) row.stoppedAtLimit = true;
        const lastFinish = transcript.finishReasons.at(-1);
        if (lastFinish && lastFinish !== "stop") row.finishReason = lastFinish;
      } catch (e) {
        if (!(e instanceof PlumbingError)) throw e;
        row.plumbing = e.message;
      }
      row.ms = Date.now() - started;
      results.push(row);
      const name = `${model.replace(/[^\w.-]/g, "_")}__${testCase.id}__${run}.json`;
      await writeFile(`${opts.out}/transcripts/${name}`, JSON.stringify({ ...row, user: testCase.user, messages: transcript?.messages ?? [] }, null, 2));
      const failed = row.checks ? Object.entries(row.checks).filter(([, v]) => v === "fail").map(([k]) => k) : [];
      console.log(`${model} ${testCase.id} #${run}: ${row.plumbing ? `PLUMBING ${row.plumbing}` : failed.length ? `fail ${failed.join(", ")}` : "pass"}`);
    }
  }
}

await writeFile(`${opts.out}/results.jsonl`, results.map((r) => JSON.stringify(r)).join("\n") + "\n");
const summary = summarize(results);
await writeFile(`${opts.out}/summary.md`, summary);
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
console.log("\n" + summary);

function summarize(rows) {
  const pct = (x) => `${(x * 100).toFixed(2)}%`;
  const lines = [`# Transit tool eval (${today}, ${repeats} run(s) per case, variant: ${opts.variant || "none"}, clock: ${opts.clock})`, ""];
  // Cases without a date mean "today": on Friday or Saturday Shabbat changes the routes and answers.
  if ([5, 6].includes(new Date(`${today}T12:00:00Z`).getUTCDay())) {
    lines.push("Warning: run on Friday or Saturday. Cases without a date get Shabbat routes; compare only with runs from Sunday to Thursday.", "");
  }
  for (const model of models) {
    const mine = rows.filter((r) => r.model === model);
    const graded = mine.filter((r) => r.checks);
    lines.push(`## ${model}`, "", `Runs: ${mine.length}, plumbing failures (not graded): ${mine.length - graded.length}`, "");
    lines.push("| Check | Pass | Rate | 95% interval |", "|---|---|---|---|");
    const names = [...new Set(graded.flatMap((r) => Object.keys(r.checks)))];
    for (const name of names) {
      const applied = graded.filter((r) => r.checks[name] !== "skip");
      const passed = applied.filter((r) => r.checks[name] === "pass").length;
      const [lo, hi] = wilson(passed, applied.length);
      lines.push(`| ${name} | ${passed}/${applied.length} | ${applied.length ? pct(passed / applied.length) : "-"} | ${pct(lo)}–${pct(hi)} |`);
    }
    const failures = graded.filter((r) => Object.values(r.checks).includes("fail"));
    if (failures.length) {
      lines.push("", "Failed runs:", "");
      for (const r of failures) {
        const failed = Object.entries(r.checks).filter(([, v]) => v === "fail").map(([k]) => k);
        const ended = [r.stoppedAtLimit ? "stopped at the round limit" : "", r.finishReason ? `last reply ended: ${r.finishReason}` : ""].filter(Boolean).join(", ");
        lines.push(`- ${r.case} #${r.run}: ${failed.join(", ")}${ended ? ` (${ended})` : ""}`);
        for (const name of failed) if (r.details?.[name]) lines.push(`  - ${name}: ${r.details[name]}`);
      }
    }
    const plumbing = mine.filter((r) => r.plumbing);
    if (plumbing.length) {
      lines.push("", "Plumbing failures:", "");
      for (const r of plumbing) lines.push(`- ${r.case} #${r.run}: ${r.plumbing}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}
