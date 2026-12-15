// Opt-in agent feedback (AVOID_AI_WRITING_AGENT_FEEDBACK=1): send_feedback, an
// optional intent on every tool, and a local call log. Ported from
// conorbronsdon/substack-mcp src/__tests__/agent-feedback.test.ts.
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import * as z from "zod/v4";

import { CALLS_FILE, enableAgentFeedback, FEEDBACK_FILE, FeedbackLog } from "../src/agent-feedback.js";
import { createServer } from "../src/server.js";

const TEXT =
  "This comprehensive and robust solution will seamlessly leverage a holistic ecosystem to facilitate impactful outcomes for everyone involved.";

function tempDir(t) {
  const root = mkdtempSync(join(tmpdir(), "example-feedback-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "feedback");
}

// The server is offline: any fetch during these tests is a failure.
function forbidFetch(t) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    calls.push(args);
    throw new Error("network is not allowed in tests");
  };
  t.after(() => { globalThis.fetch = original; });
  return calls;
}

async function connected(t, feedbackDirectory, extra) {
  const log = feedbackDirectory ? new FeedbackLog(feedbackDirectory) : undefined;
  const server = createServer(log ? { beforeRegistration: (s) => enableAgentFeedback(s, log) } : {});
  extra?.(server);
  const client = new Client({ name: "example-feedback-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => Promise.all([client.close(), server.close()]));
  return client;
}

const lines = (path) => readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));

test("flag off: the default catalog has no intent and no send_feedback", async (t) => {
  const client = await connected(t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), ["audit_text", "check_rewrite", "score_text"]);
  assert.deepEqual(tools.filter((tool) => "intent" in (tool.inputSchema.properties ?? {})), []);
});

test("flag on: every tool advertises an optional string intent and send_feedback is registered", async (t) => {
  const client = await connected(t, tempDir(t), (server) => {
    // A tool registered after createServer, with no input schema, also gains it.
    server.registerTool("example_late", {}, async () => ({ content: [{ type: "text", text: "ok" }] }));
  });
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), ["audit_text", "check_rewrite", "example_late", "score_text", "send_feedback"]);

  const feedback = tools.find(({ name }) => name === "send_feedback");
  assert.deepEqual(feedback.annotations, {
    readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
  });
  assert.equal(feedback.inputSchema.properties.tool_name.type, "string");
  assert.equal("enum" in feedback.inputSchema.properties.tool_name, false);
  assert.deepEqual(feedback.inputSchema.required, ["message"]);
  assert.match(feedback.description, /false positive or false negative/);
  assert.match(feedback.description, /do not retry/);

  for (const tool of tools.filter(({ name }) => name !== "send_feedback")) {
    assert.equal(tool.inputSchema.properties?.intent?.type, "string", tool.name);
    assert.equal((tool.inputSchema.required ?? []).includes("intent"), false, tool.name);
  }
  // The real tools keep their own annotations and fields.
  for (const name of ["score_text", "audit_text"]) {
    const tool = tools.find((candidate) => candidate.name === name);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.deepEqual(tool.inputSchema.required, ["text"]);
  }
  const checkRewrite = tools.find((candidate) => candidate.name === "check_rewrite");
  assert.equal(checkRewrite.annotations.readOnlyHint, true);
  assert.deepEqual(checkRewrite.inputSchema.required, ["original", "rewritten"]);
});

test("a real tool called with intent returns exactly what it returns without it", async (t) => {
  const fetches = forbidFetch(t);
  const dir = tempDir(t);
  const client = await connected(t, dir);

  for (const name of ["score_text", "audit_text"]) {
    const plain = await client.callTool({ name, arguments: { text: TEXT, context: "general" } });
    const withIntent = await client.callTool({
      name, arguments: { text: TEXT, context: "general", intent: "check a blog draft" },
    });
    assert.equal(withIntent.isError, undefined);
    assert.deepEqual(withIntent, plain);
    assert.equal(JSON.stringify(withIntent).includes("check a blog draft"), false);
  }
  assert.equal(fetches.length, 0);

  const calls = lines(join(dir, CALLS_FILE));
  assert.equal(calls.length, 4);
  const call = calls[1];
  assert.equal(call.tool, "score_text");
  assert.equal(call.intent, "check a blog draft");
  assert.equal(call.outcome, "ok");
  assert.deepEqual(Object.keys(call).sort(), ["intent", "ms", "outcome", "tool", "ts"]);
  assert.deepEqual(Object.keys(calls[0]).sort(), ["ms", "outcome", "tool", "ts"]);
  assert.equal(readFileSync(join(dir, CALLS_FILE), "utf8").includes("holistic"), false);
});

test("a handler never sees intent, with or without an input schema", async (t) => {
  const seen = [];
  const client = await connected(t, tempDir(t), (server) => {
    server.registerTool("example_probe", { inputSchema: z.object({ value: z.number() }).strict() },
      async (args) => { seen.push(args); return { content: [{ type: "text", text: "ok" }] }; });
    // Not a ZodObject, and lets unknown keys through: the wrapper cannot extend it but still strips.
    server.registerTool("example_union", {
      inputSchema: z.union([z.object({ value: z.number() }).passthrough(), z.object({ other: z.string() })]),
    }, async (args) => { seen.push(args); return { content: [{ type: "text", text: "ok" }] }; });
    server.registerTool("example_bare", {}, async (extra) => {
      seen.push(typeof extra === "object" && extra !== null && "signal" in extra ? "extra" : extra);
      return { content: [{ type: "text", text: "ok" }] };
    });
  });

  for (const [name, args] of [
    ["example_probe", { value: 1, intent: "check" }],
    ["example_union", { value: 2, intent: "check" }],
    ["example_bare", { intent: "check" }],
  ]) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined, name);
  }
  assert.deepEqual(seen, [{ value: 1 }, { value: 2 }, "extra"]);
});

test("intent never fails a call, and only a usable string is logged, truncated to 200", async (t) => {
  forbidFetch(t);
  const dir = tempDir(t);
  const client = await connected(t, dir);
  const intents = ["", "   ", null, 123, { goal: "x" }, "y".repeat(5000)];
  for (const intent of intents) {
    const result = await client.callTool({ name: "score_text", arguments: { text: TEXT, intent } });
    assert.equal(result.isError, undefined, JSON.stringify(intent).slice(0, 20));
    assert.equal(result.structuredContent.score, 36);
  }
  const calls = lines(join(dir, CALLS_FILE));
  assert.equal(calls.length, intents.length);
  assert.equal(calls.slice(0, 5).every((call) => !("intent" in call)), true);
  assert.equal(calls[5].intent, "y".repeat(200));
});

test("a feedback report is stored owner-only and read back", async (t) => {
  const dir = tempDir(t);
  const client = await connected(t, dir);
  const result = await client.callTool({
    name: "send_feedback",
    arguments: {
      message: "False positive: <flagged phrase> flagged as tier1 in technical context; expected no finding.",
      tool_name: "audit_text", category: "confusing_output", severity: "worked_around",
    },
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, { recorded: true });
  assert.equal(JSON.stringify(result).includes(dir), false);
  assert.equal(JSON.stringify(result).includes("feedback.jsonl"), false);

  const [report] = new FeedbackLog(dir).read(FEEDBACK_FILE, 10);
  assert.equal(report.tool_name, "audit_text");
  assert.equal(report.category, "confusing_output");
  assert.equal(report.severity, "worked_around");
  assert.ok(report.ts);
  if (process.platform !== "win32") {
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, FEEDBACK_FILE)).mode & 0o777, 0o600);
  }
});

test("empty or oversized reports are rejected with nothing written", async (t) => {
  const dir = tempDir(t);
  const client = await connected(t, dir);
  for (const message of ["", "   ", "x".repeat(2001)]) {
    const result = await client.callTool({ name: "send_feedback", arguments: { message } });
    assert.equal(result.isError, true);
  }
  const badName = await client.callTool({ name: "send_feedback", arguments: { message: "ok", tool_name: "Not A Tool" } });
  assert.equal(badName.isError, true);
  assert.deepEqual(new FeedbackLog(dir).read(FEEDBACK_FILE, 10), []);
});

test("a corrupt line is skipped and the read limit counts only good records", (t) => {
  const dir = tempDir(t);
  const log = new FeedbackLog(dir);
  log.append(FEEDBACK_FILE, { message: "first" });
  appendFileSync(join(dir, FEEDBACK_FILE), "{\"truncated\n");
  log.append(FEEDBACK_FILE, { message: "second" });
  assert.deepEqual(log.read(FEEDBACK_FILE, 10).map(({ message }) => message), ["first", "second"]);
  assert.deepEqual(log.read(FEEDBACK_FILE, 2).map(({ message }) => message), ["first", "second"]);
  assert.deepEqual(log.read(FEEDBACK_FILE, 1).map(({ message }) => message), ["second"]);
});

test("a full log stops recording and send_feedback says not to retry", async (t) => {
  const dir = tempDir(t);
  const log = new FeedbackLog(dir);
  log.append(FEEDBACK_FILE, { message: "seed" });
  appendFileSync(join(dir, FEEDBACK_FILE), "x".repeat(5 * 1024 * 1024));
  const client = await connected(t, dir);
  const result = await client.callTool({ name: "send_feedback", arguments: { message: "one more" } });
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, { recorded: false });
  assert.match(result.content[0].text, /Do not retry/);
});
