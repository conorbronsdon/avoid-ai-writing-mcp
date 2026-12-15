import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createServer } from "../src/server.js";

const require = createRequire(import.meta.url);
const { version } = require("../package.json");

async function connectedPair() {
  const server = createServer();
  const client = new Client({ name: "avoid-ai-writing-mcp-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server };
}

test("advertises exactly the three local, read-only tools", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const { tools } = await client.listTools();
  assert.equal(client.getServerVersion().version, version);
  assert.deepEqual(tools.map(({ name }) => name).sort(), ["audit_text", "check_rewrite", "score_text"]);

  for (const tool of tools) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
    assert.equal(tool.annotations.idempotentHint, true);
    assert.equal(tool.annotations.openWorldHint, false);
    assert.ok(tool.outputSchema);
  }
});

test("score_text returns a compact deterministic score", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const args = {
    text: "This comprehensive and robust solution will seamlessly leverage a holistic ecosystem to facilitate impactful outcomes for everyone involved.",
    context: "general",
  };
  const first = await client.callTool({ name: "score_text", arguments: args });
  const second = await client.callTool({ name: "score_text", arguments: args });

  assert.equal(first.isError, undefined);
  assert.deepEqual(first.structuredContent, second.structuredContent);
  assert.equal(first.structuredContent.score, 36);
  assert.equal(first.structuredContent.issue_count, 8);
  assert.equal(first.structuredContent.context, "general");
  assert.equal("issues" in first.structuredContent, false);
});

test("audit_text returns findings and typed highlights", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const result = await client.callTool({
    name: "audit_text",
    arguments: {
      text: "This comprehensive and robust solution will seamlessly leverage a holistic ecosystem to facilitate impactful outcomes for everyone involved.",
      context: "general",
    },
  });

  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.context, "general");
  assert.equal(result.structuredContent.issues.length, 8);
  assert.equal(result.structuredContent.issues[0].type, "tier1");
  assert.equal(result.structuredContent.highlights.length, 1);
  assert.equal(result.structuredContent.statistics.tier1_count, 6);
  assert.deepEqual(result.structuredContent.truncated, { issues: 0, highlights: 0 });
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
});

test("technical context suppresses words that are normal in code-adjacent prose", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const result = await client.callTool({
    name: "audit_text",
    arguments: {
      text: "This comprehensive and robust solution will seamlessly leverage a holistic ecosystem to facilitate impactful outcomes for everyone involved.",
      context: "technical",
    },
  });

  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.context, "technical");
  assert.deepEqual(
    result.structuredContent.issues.map(({ text }) => text),
    ["holistic", "impactful"],
  );
});

test("audit_text caps highlighted regions and reports truncation", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const text = Array.from(
    { length: 120 },
    () =>
      "Comprehensive systems improve workflows. Teams review the details carefully. People record the result clearly.",
  ).join(" ");
  const result = await client.callTool({
    name: "audit_text",
    arguments: { text, context: "general" },
  });

  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.highlights.length, 100);
  assert.equal(result.structuredContent.truncated.highlights, 20);
});

test("short text is returned as unscored rather than a transport error", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const result = await client.callTool({
    name: "score_text",
    arguments: { text: "Too short.", context: "general" },
  });

  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.scorable, false);
  assert.equal(result.structuredContent.unscored_reason, "too_short");
  assert.equal(result.structuredContent.classification, "UNSCORED");
});

test("Object.prototype names are not findings and keep the output schema valid", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  // Detector 3.22.1 resolved "constructor" and "__proto__" against
  // Object.prototype and returned a function or object as the suggestion,
  // which the server reports as null. The pinned detector no longer flags them.
  for (const word of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    const result = await client.callTool({
      name: "audit_text",
      arguments: {
        text: `We set ${word} on the object here so that the lookup works for all of the callers.`,
        context: "technical",
      },
    });

    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent.issues, []);
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  }
});

test("audit_text preserves string suggestions from the detector", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const result = await client.callTool({
    name: "audit_text",
    arguments: {
      text: "We set robust defaults on the object here so that the lookup works for all of the callers.",
      context: "general",
    },
  });

  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent.issues, [
    {
      type: "tier1",
      text: "robust",
      severity: "high",
      suggestion: "strong, reliable, solid",
    },
  ]);
});

// avoid-ai-writing-mcp#15: line-start whitespace runs made the detector's
// line-anchored regexes quadratic. "w ".repeat(10) + U+2028 x 99,000 blocked
// the server for about 28 s on detector 3.22.1.
test("near-limit whitespace runs finish in bounded time", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  for (const run of ["\u2028", "\u2029", "\n", "\r", " \n"]) {
    const text = "w ".repeat(10) + run.repeat(Math.floor(99_000 / run.length));
    const started = performance.now();
    const result = await client.callTool({ name: "score_text", arguments: { text, context: "general" } });
    const elapsed = performance.now() - started;

    assert.equal(result.isError, undefined);
    assert.ok(elapsed < 3_000, `${JSON.stringify(run)} run took ${Math.round(elapsed)} ms`);
  }
});

const DAMAGED = {
  original: "The patch does not fix the leak. It may reduce latency by about 40 ms. See https://example.com/docs for details.",
  rewritten: "The patch fixes the leak. It reduces latency by 40 ms. See the docs for details.",
};

test("check_rewrite reports mechanical damage as errors and claim changes as warnings", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const first = await client.callTool({ name: "check_rewrite", arguments: { ...DAMAGED, context: "general" } });
  const second = await client.callTool({ name: "check_rewrite", arguments: { ...DAMAGED, context: "general" } });

  assert.equal(first.isError, undefined);
  assert.deepEqual(first.structuredContent, second.structuredContent);
  assert.deepEqual(JSON.parse(first.content[0].text), first.structuredContent);
  assert.equal(first.structuredContent.ok, false);
  assert.deepEqual(first.structuredContent.errors.map(({ code }) => code), ["url-missing"]);
  assert.deepEqual(
    first.structuredContent.warnings.map(({ code }) => code),
    ["negation-flipped", "hedge-dropped", "approximation-dropped"],
  );
  for (const finding of [...first.structuredContent.errors, ...first.structuredContent.warnings]) {
    assert.equal(typeof finding.message, "string");
    assert.ok(finding.message.length > 0);
  }
  assert.deepEqual(first.structuredContent.truncated, { errors: 0, warnings: 0 });
});

test("check_rewrite passes a clean rewrite and scores both sides in the requested context", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const original = "This comprehensive and robust platform will seamlessly leverage a holistic ecosystem. It cuts build times by 30% for teams that use the cache.";
  const rewritten = "This platform uses a shared cache. It cuts build times by 30% for teams that use the cache.";
  const result = await client.callTool({ name: "check_rewrite", arguments: { original, rewritten } });

  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.ok, true);
  assert.deepEqual(result.structuredContent.errors, []);
  assert.deepEqual(result.structuredContent.warnings, []);
  assert.equal(result.structuredContent.context, "general");
  assert.ok(result.structuredContent.before.issue_count > result.structuredContent.after.issue_count);
  assert.ok(result.structuredContent.before.score > result.structuredContent.after.score);

  // The before and after scores match what score_text reports for each side.
  for (const [side, text] of [["before", original], ["after", rewritten]]) {
    const scored = await client.callTool({ name: "score_text", arguments: { text, context: "technical" } });
    const checked = await client.callTool({
      name: "check_rewrite", arguments: { original, rewritten, context: "technical" },
    });
    assert.equal(checked.structuredContent.context, "technical");
    assert.deepEqual(checked.structuredContent[side], {
      score: scored.structuredContent.score,
      scorable: scored.structuredContent.scorable,
      classification: scored.structuredContent.classification,
      issue_count: scored.structuredContent.issue_count,
      word_count: scored.structuredContent.word_count,
    });
  }
});

test("check_rewrite reports a too-short side as unscored, matching score_text", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const original = "This comprehensive and robust platform will seamlessly leverage a holistic ecosystem. It cuts build times by 30% for teams that use the cache.";
  const rewritten = "It cuts build times by 30%.";
  const checked = await client.callTool({ name: "check_rewrite", arguments: { original, rewritten } });
  const scored = await client.callTool({ name: "score_text", arguments: { text: rewritten } });

  assert.equal(checked.isError, undefined);
  assert.equal(scored.structuredContent.scorable, false);
  assert.equal(checked.structuredContent.after.scorable, false);
  assert.equal(checked.structuredContent.after.classification, scored.structuredContent.classification);
  assert.equal(checked.structuredContent.after.score, scored.structuredContent.score);
  assert.ok(checked.structuredContent.warnings.some(({ code }) => code === "large-shrink"));
});

test("check_rewrite reports a changed code block and missing inline code as errors", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const result = await client.callTool({
    name: "check_rewrite",
    arguments: {
      original: "Run `npm test` before you push.\n\n```sh\nnpm test\n```\n",
      rewritten: "Run the tests before you push.\n\n```sh\nnpm run test\n```\n",
    },
  });

  assert.equal(result.structuredContent.ok, false);
  assert.deepEqual(
    result.structuredContent.errors.map(({ code }) => code).sort(),
    ["code-block-modified", "inline-code-missing"],
  );
});

test("check_rewrite treats a CRLF-to-LF change as no damage", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const original = "Line one has a fact.\r\nLine two has 40 items.\r\n";
  const result = await client.callTool({
    name: "check_rewrite",
    arguments: { original, rewritten: original.replace(/\r\n/g, "\n") },
  });

  assert.equal(result.structuredContent.ok, true);
  assert.deepEqual(result.structuredContent.errors, []);
  assert.deepEqual(result.structuredContent.warnings, []);
});

test("check_rewrite rejects empty or oversized input on either side", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  for (const args of [
    { original: "x".repeat(100_001), rewritten: "short" },
    { original: "short", rewritten: "x".repeat(100_001) },
    { original: "", rewritten: "short" },
    { original: "short", rewritten: "" },
  ]) {
    const result = await client.callTool({ name: "check_rewrite", arguments: args });
    assert.equal(result.isError, true, JSON.stringify(Object.fromEntries(Object.entries(args).map(([k, v]) => [k, v.length]))));
  }
  // Both sides at the limit are accepted.
  const atLimit = await client.callTool({
    name: "check_rewrite",
    arguments: { original: "x".repeat(100_000), rewritten: "y".repeat(100_000) },
  });
  assert.equal(atLimit.isError, undefined);
});

test("check_rewrite finishes near-limit inputs in bounded time", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  for (const [original, rewritten] of [
    ["word ".repeat(19_999) + "end.", "word ".repeat(19_999) + "stop."],
    [" ".repeat(99_990) + "x.", " ".repeat(99_990) + "x. y"],
    ["- item\n".repeat(14_000), "- item\n".repeat(13_999)],
  ]) {
    const started = performance.now();
    const result = await client.callTool({ name: "check_rewrite", arguments: { original, rewritten } });
    const elapsed = performance.now() - started;

    assert.equal(result.isError, undefined);
    assert.ok(elapsed < 5_000, `check took ${Math.round(elapsed)} ms`);
  }
});
