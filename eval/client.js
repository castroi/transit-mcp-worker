// A plain OpenAI-compatible chat client (Venice) with a tool loop that calls the transit Worker.
// No dependencies. Docs: https://docs.venice.ai/guides/features/function-calling

export const VENICE_BASE_URL = "https://api.venice.ai/api/v1";
const CHAT_TIMEOUT_MS = 120_000;
const TOOL_TIMEOUT_MS = 30_000;
// Spending limits: every reply is capped, and so are tool calls, per round and per conversation.
export const MAX_OUTPUT_TOKENS = 4000;
export const MAX_CALLS_PER_ROUND = 4;
export const MAX_CALLS_PER_CONVERSATION = 12;
export const TOOL_LIMIT_TEXT = "Error: too many tool calls. Answer with what you have.";

/** Thrown for failures outside the model's control (HTTP errors, timeouts): reported apart from grades. */
export class PlumbingError extends Error {}

/**
 * Applies a description variant (eval/variants/<name>.json) to the tools: for each tool named in
 * `variant.tools`, `description` replaces its description and `append` adds text after it.
 */
export function applyVariant(tools, variant) {
  const changes = variant?.tools ?? {};
  for (const name of Object.keys(changes)) {
    if (!tools.some((t) => t.function.name === name)) throw new Error(`variant names an unknown tool: ${name}`);
  }
  return tools.map((t) => {
    const change = changes[t.function.name];
    if (!change) return t;
    const base = typeof change.description === "string" ? change.description : t.function.description;
    const description = typeof change.append === "string" ? `${base} ${change.append}` : base;
    return { ...t, function: { ...t.function, description } };
  });
}

/** MCP tool definitions in the OpenAI `tools` format. */
export function toOpenAiTools(mcpTools) {
  return mcpTools.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.inputSchema },
  }));
}

/** One chat completion. Venice's own system prompt is turned off, so the model sees only the messages (the date line first) and the tools. */
export function veniceChat({ apiKey, model, baseUrl = VENICE_BASE_URL, fetchFn = fetch }) {
  return async (messages, tools) => {
    let res;
    try {
      res = await fetchFn(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          messages,
          tools,
          max_tokens: MAX_OUTPUT_TOKENS,
          venice_parameters: { include_venice_system_prompt: false },
        }),
        signal: AbortSignal.timeout(CHAT_TIMEOUT_MS),
      });
    } catch (e) {
      throw new PlumbingError(`chat request failed: ${e.name}`);
    }
    if (!res.ok) throw new PlumbingError(`chat HTTP ${res.status}`);
    const body = await res.json();
    const choice = body?.choices?.[0];
    if (!choice?.message) throw new PlumbingError("chat answer has no message");
    // Why the reply ended ("stop", "tool_calls", "length" when max_tokens cut it), kept apart from
    // the message: it is recorded, never sent back to the model.
    return { ...choice.message, finishReason: choice.finish_reason };
  };
}

/**
 * Calls one tool on the Worker over MCP (stateless JSON-RPC) and returns its text. A geocode answer
 * is kept for the rest of the run, so repeated queries don't reach Nominatim again.
 */
export function workerTools({ url, fetchFn = fetch, geocodeSpacingMs = 1100 }) {
  let lastGeocode = 0;
  let id = 0;
  const geocodeCache = new Map();
  return async (name, args) => {
    const cacheKey = name === "geocode" ? JSON.stringify([args.locale, args.query]) : null;
    if (cacheKey && geocodeCache.has(cacheKey)) return geocodeCache.get(cacheKey);
    // Nominatim allows about one request a second: never send geocode calls faster than that.
    if (cacheKey) {
      const wait = lastGeocode + geocodeSpacingMs - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      lastGeocode = Date.now();
    }
    let res;
    try {
      res = await fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }),
        signal: AbortSignal.timeout(TOOL_TIMEOUT_MS),
      });
    } catch (e) {
      throw new PlumbingError(`tool request failed: ${e.name}`);
    }
    if (!res.ok) throw new PlumbingError(`tool HTTP ${res.status}`);
    const body = await res.json();
    // A JSON-RPC error (unknown tool, bad arguments) is the model's doing: it gets the message back.
    if (body.error) return `Error: ${body.error.message}`;
    const text = body.result?.content?.map((c) => c.text).join("\n") ?? "";
    if (cacheKey && !body.result?.isError) geocodeCache.set(cacheKey, text);
    return text;
  };
}

/**
 * Runs one conversation: the `system` text if any, the user's message, then tool rounds until the model answers in text
 * or `maxRounds` is reached. Returns every message, in the OpenAI format.
 */
export async function runConversation({ chat, callTool, tools, user, system = "", maxRounds = 6 }) {
  const messages = [...(system ? [{ role: "system", content: system }] : []), { role: "user", content: user }];
  const finishReasons = [];
  let callsMade = 0;
  for (let round = 0; round <= maxRounds; round++) {
    const reply = await chat(messages, tools);
    finishReasons.push(reply.finishReason ?? null);
    const calls = Array.isArray(reply.tool_calls) ? reply.tool_calls : [];
    const assistant = { role: "assistant", content: reply.content ?? "" };
    if (calls.length > 0) assistant.tool_calls = calls;
    // Some thinking models want their reasoning sent back with the tool results.
    if (typeof reply.reasoning_content === "string") assistant.reasoning_content = reply.reasoning_content;
    messages.push(assistant);
    if (calls.length === 0) return { messages, rounds: round, finishReasons };
    if (round === maxRounds) return { messages, rounds: round, finishReasons, stoppedAtLimit: true };
    for (const [index, call] of calls.entries()) {
      // Every call gets an answer (the API requires one per call id); past a limit it is a refusal.
      if (index >= MAX_CALLS_PER_ROUND || callsMade >= MAX_CALLS_PER_CONVERSATION) {
        messages.push({ role: "tool", tool_call_id: call.id, content: TOOL_LIMIT_TEXT });
        continue;
      }
      callsMade++;
      let args;
      try {
        args = JSON.parse(call.function?.arguments || "{}");
      } catch {
        args = undefined;
      }
      const content = args === undefined
        ? "Error: the arguments are not valid JSON"
        : await callTool(call.function?.name, args);
      messages.push({ role: "tool", tool_call_id: call.id, content });
    }
  }
}
