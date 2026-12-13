import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as z from "zod/v4";

// Opt-in, stdio only: AVOID_AI_WRITING_AGENT_FEEDBACK=1. Nothing here touches the network.
// Ported from conorbronsdon/substack-mcp src/agent-feedback.ts (#234, #236).

/** @returns {string} The owner-only directory that holds feedback.jsonl and calls.jsonl. */
export const feedbackDir = () => join(homedir(), ".avoid-ai-writing-mcp", "feedback");

const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const FEEDBACK_FILE = "feedback.jsonl";
export const CALLS_FILE = "calls.jsonl";

// Deliberately lenient: an empty or long intent must never fail the call it rides on.
export const intentField = z.string().optional().catch(undefined)
  .describe("Optional. A short phrase (up to 200 characters) naming the high-level goal of this call, not the user's words, names or content. Stored only in this server's local log; it never changes what the tool does.");

/** @param {unknown} value */
const cleanIntent = (value) => (typeof value === "string" && value.trim() ? value.trim().slice(0, 200) : undefined);

export const feedbackInput = {
  message: z.string().trim().min(1).max(2000)
    .describe("What you expected, what happened, and any workaround. For a false positive (text flagged that shouldn't be) or a false negative (a pattern that wasn't flagged), give the issue type, the context mode and what you expected. Use placeholders such as <flagged phrase>, <text> or <person> instead of the user's text, names or IDs."),
  tool_name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).optional().describe("The tool the report is about, if any."),
  category: z.enum(["tool_error", "missing_capability", "confusing_output", "documentation", "other"]).default("other"),
  severity: z.enum(["blocked", "worked_around", "friction"]).default("friction"),
};

/** Owner-only JSONL files under one private directory, each capped in size. */
export class FeedbackLog {
  /** @param {string} dir */
  constructor(dir) {
    this.dir = dir;
  }

  /**
   * @param {string} name
   * @param {boolean} create
   * @returns {string | null}
   */
  #file(name, create) {
    if (create) mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (!existsSync(this.dir)) return null;
    const dir = lstatSync(this.dir);
    if (!dir.isDirectory() || (process.platform !== "win32" && (dir.mode & 0o077))) throw new Error("Private directory required");
    const path = join(this.dir, name);
    if (!existsSync(path)) {
      if (!create) return null;
      closeSync(openSync(path, "wx", 0o600));
    }
    const file = lstatSync(path);
    if (!file.isFile() || (process.platform !== "win32" && (file.mode & 0o077))) throw new Error("Private file required");
    return path;
  }

  /**
   * Returns false when the file is full; the caller decides whether that is an error.
   * @param {string} name
   * @param {object} record
   * @returns {boolean}
   */
  append(name, record) {
    const path = /** @type {string} */ (this.#file(name, true));
    const line = JSON.stringify({ ts: new Date().toISOString(), ...record }) + "\n";
    if (lstatSync(path).size + Buffer.byteLength(line) > MAX_FILE_BYTES) return false;
    appendFileSync(path, line, { mode: 0o600 });
    return true;
  }

  /**
   * The most recent `limit` records that parse.
   * @param {string} name
   * @param {number} limit
   * @returns {object[]}
   */
  read(name, limit) {
    const path = this.#file(name, false);
    if (!path) return [];
    // Skip a truncated or interleaved line instead of hiding every good record.
    return readFileSync(path, "utf8").split("\n").filter(Boolean).flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; }
    }).slice(-limit);
  }
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** @param {unknown} schema */
function withIntent(schema) {
  if (schema === undefined) return { intent: intentField };
  if (schema instanceof z.ZodObject) {
    try { return schema.extend({ intent: intentField }); } catch { return schema; } // Never block startup.
  }
  if (schema instanceof z.ZodType) return schema; // Not an object schema: leave it unchanged.
  return { .../** @type {Record<string, unknown>} */ (schema), intent: intentField };
}

/**
 * Wrap tool registration before any tool is registered. Every object-shaped input schema gains an
 * optional `intent`, and `intent` is stripped from every tool's arguments before the handler runs,
 * so it never changes a score or a finding. Each call appends tool, intent, outcome and duration to
 * calls.jsonl: never arguments or results. Then registers send_feedback.
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {FeedbackLog} log
 */
export function enableAgentFeedback(server, log) {
  const register = server.registerTool.bind(server);
  /** @type {any} */
  const wrapped = (/** @type {string} */ name, /** @type {any} */ config, /** @type {(...args: any[]) => any} */ callback) => {
    const hadInput = config.inputSchema !== undefined;
    const inputSchema = withIntent(config.inputSchema);
    const accepts = inputSchema !== config.inputSchema;
    return register(name, { ...config, inputSchema }, async (/** @type {any[]} */ ...args) => {
      let intent;
      let forward = args;
      if (accepts && !hadInput) {
        intent = cleanIntent(args[0]?.intent);
        forward = args.slice(1);
      } else if (isPlainObject(args[0]) && "intent" in args[0]) {
        // `intent` is reserved while this is on: strip it whatever the schema, so a handler never sees it.
        const { intent: given, ...clean } = args[0];
        intent = cleanIntent(given);
        forward = [clean, ...args.slice(1)];
      }
      const started = Date.now();
      let outcome = "error";
      try {
        const result = await callback(...forward);
        outcome = result?.isError ? "tool_error" : "ok";
        return result;
      } finally {
        try { log.append(CALLS_FILE, { tool: name, ...(intent ? { intent } : {}), outcome, ms: Date.now() - started }); }
        catch { /* Logging never changes a tool's result. */ }
      }
    });
  };
  server.registerTool = wrapped;

  register("send_feedback", {
    description: "Report a problem with this Avoid AI Writing MCP server: a false positive or false negative, a tool error, a missing capability, or confusing output or documentation. Call once per distinct problem, only when one occurred; if this call fails, do not retry. Saved to a local file on this computer for the server's operator; nothing is sent anywhere. Use placeholders instead of the user's text.",
    inputSchema: feedbackInput,
    outputSchema: { recorded: z.boolean() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (/** @type {{ message: string, tool_name?: string, category: string, severity: string }} */ input) => {
    let recorded = false;
    try { recorded = log.append(FEEDBACK_FILE, input); } catch { recorded = false; }
    const data = { recorded };
    return recorded
      ? { structuredContent: data, content: [{ type: "text", text: "Feedback recorded locally. Thank you." }] }
      : { isError: true, structuredContent: data, content: [{ type: "text", text: "Feedback could not be recorded (local log unavailable or full). Do not retry." }] };
  });
}
