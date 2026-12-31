import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import AIDetector from "avoid-ai-writing-detector";
import { MIRRORED_DETECTOR_VERSION, mapHighlightsToOriginalText } from "../src/highlights.js";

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

test("text in an unsupported script is unscored, not a clean zero", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const text = "人工智能正在改变我们的世界，这是一个非常重要的时刻。".repeat(20);
  for (const name of ["score_text", "audit_text"]) {
    const { structuredContent } = await client.callTool({ name, arguments: { text } });
    assert.equal(structuredContent.scorable, false, name);
    assert.equal(structuredContent.unscored_reason, "unsupported_script", name);
    assert.equal(structuredContent.classification, "UNSCORED", name);
  }
  const checked = await client.callTool({ name: "check_rewrite", arguments: { original: text, rewritten: text } });
  assert.equal(checked.structuredContent.before.scorable, false);
  assert.equal(checked.structuredContent.after.unscored_reason, "unsupported_script");
});

// The input description and the README state this limit; the detector owns it.
test("the documented 10,000-word limit is the detector's", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const score = async (words) =>
    (await client.callTool({ name: "score_text", arguments: { text: "word ".repeat(words) } })).structuredContent;
  assert.equal((await score(10_000)).scorable, true);
  assert.equal((await score(10_001)).unscored_reason, "too_long");
});

test("the server sends usage instructions that name only real tools and values", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const instructions = client.getInstructions();
  const { tools } = await client.listTools();
  assert.deepEqual(
    [...new Set(instructions.match(/\b(?:audit|score|check)_\w+/g))].sort(),
    tools.map(({ name }) => name).sort(),
  );
  assert.match(instructions, /source_mode to rendered-markdown/);
  for (const tool of tools) {
    assert.deepEqual(tool.inputSchema.properties.source_mode.enum, ["plain", "rendered-markdown"], tool.name);
  }
});

test("the GHSA-f5h9-xg5c-f3qp input returns in bounded time from every tool", () => {
  // Detectors 3.41.0 to 3.44.2 took about twice as long for each extra "v.".
  // The detector is synchronous, so a hang would block a timer in this process.
  // Each tool runs in a child process that is killed at the deadline.
  const text = `The team met on Monday to review the plan. It is not simply ${"v.".repeat(40)}`;
  const calls = {
    score_text: { text },
    audit_text: { text },
    check_rewrite: { original: text, rewritten: text },
  };
  const script = `
    import { Client } from "@modelcontextprotocol/sdk/client/index.js";
    import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
    import { createServer } from "./src/server.js";
    const [name, args] = process.argv.slice(1);
    const client = new Client({ name: "bounded-time-test", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const server = createServer();
    await Promise.all([server.connect(b), client.connect(a)]);
    const result = await client.callTool({ name, arguments: JSON.parse(args) });
    await Promise.all([client.close(), server.close()]);
    process.stdout.write(result.isError ? "error" : "ok");
  `;
  for (const [name, args] of Object.entries(calls)) {
    const run = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", script, name, JSON.stringify(args)],
      { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL" },
    );
    assert.equal(run.error?.code, undefined, `${name} did not return within 15 s`);
    assert.equal(run.stdout, "ok", `${name}: ${run.stderr}`);
  }
});

test("rendered-markdown leaves front matter and comments out of every score", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const prose = "The cat sat on the mat and we leverage the dog for a while before going back to sleep.";
  const text = `---\ntitle: A robust, seamless, vibrant tapestry\n---\n<!-- delve into the landscape -->\n\n${prose}\n`;
  const call = async (name, args) => (await client.callTool({ name, arguments: args })).structuredContent;

  const plain = await call("audit_text", { text });
  const rendered = await call("audit_text", { text, source_mode: "rendered-markdown" });
  assert.equal(plain.source_mode, "plain");
  assert.ok(plain.issues.some((issue) => issue.text === "tapestry"));
  assert.equal(rendered.source_mode, "rendered-markdown");
  assert.deepEqual(rendered.issues.map((issue) => issue.text), ["leverage"]);
  assert.deepEqual(rendered.highlights.map(({ start, end }) => text.slice(start, end)), [prose]);

  const scored = await call("score_text", { text, source_mode: "rendered-markdown" });
  assert.equal(scored.score, rendered.score);
  const checked = await call("check_rewrite", { original: text, rewritten: text, source_mode: "rendered-markdown" });
  assert.equal(checked.source_mode, "rendered-markdown");
  assert.equal(checked.before.score, rendered.score);
  assert.equal(checked.after.score, rendered.score);
});

test("audit_text gives phrase findings an offset into the original text", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const text = "> A quoted line.\r\n\r\nThe market is robust this year. Moreover, experts believe that it will keep growing for some time.";
  const { structuredContent } = await client.callTool({ name: "audit_text", arguments: { text } });
  const starts = Object.fromEntries(structuredContent.issues.map((issue) => [issue.text, issue.start]));
  assert.equal(starts.Moreover, text.indexOf("Moreover"));
  assert.equal(starts["experts believe"], text.indexOf("experts believe"));
  assert.equal(starts.robust, null);
});

test("audit_text counts the quoted spans and ignore regions it skipped", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const text = [
    "The memo called the plan \"a robust tapestry\" and then moved on to the budget for next year.",
    "",
    "<!-- avoid-ai-writing:ignore-start -->",
    "We delve into the vibrant landscape.",
    "<!-- avoid-ai-writing:ignore-end -->",
  ].join("\n");
  const { structuredContent } = await client.callTool({ name: "audit_text", arguments: { text } });
  assert.deepEqual(structuredContent.issues, []);
  assert.equal(structuredContent.statistics.quoted_spans_ignored, 1);
  assert.equal(structuredContent.statistics.ignored_regions, 1);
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
      start: null,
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

test("check_rewrite warns when a rewrite adds or strengthens a claim", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const cases = [
    [
      "commitment-added",
      "The store accepts returns within 30 days.",
      "The store accepts returns within 30 days. We will refund anyone who is unhappy.",
    ],
    [
      "history-added",
      "The tool sorts invoices by date.",
      "The tool sorts invoices by date. I spent ten years building tools like this.",
    ],
    ["modal-changed", "The cache can cut build times.", "The cache will cut build times."],
    ["progress-changed", "We are testing the new importer.", "We tested the new importer."],
  ];
  for (const [code, original, rewritten] of cases) {
    const result = await client.callTool({ name: "check_rewrite", arguments: { original, rewritten } });
    assert.equal(result.structuredContent.ok, true, code);
    assert.deepEqual(result.structuredContent.warnings.map((warning) => warning.code), [code]);
  }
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
      unscored_reason: scored.structuredContent.unscored_reason,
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
  assert.equal(checked.structuredContent.after.unscored_reason, "too_short");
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

// avoid-ai-writing-mcp#16: highlights[].start/end must index the caller's
// original input rather than preprocessed text or boundary whitespace/markers.
const FLAGGED_SENTENCE =
  "This comprehensive and robust solution will seamlessly leverage a holistic ecosystem to facilitate impactful outcomes.";

test("audit_text output schema documents highlight start/end as original-input offsets", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const { tools } = await client.listTools();
  const auditTool = tools.find(({ name }) => name === "audit_text");
  const highlightProps = auditTool.outputSchema.properties.highlights.items.properties;

  assert.match(highlightProps.start.description ?? "", /original input/i);
  assert.match(highlightProps.end.description ?? "", /original input/i);
});

test("audit_text highlight offsets map back to original input across preprocessing changes", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const flaggedWithInternalZwsp =
    "This com\u200Bprehensive and rob\u200Bust solution will seam\u200Blessly leverage a holistic ecosystem to facilitate impactful outcomes.";
  const flaggedWrappedCrlf =
    "This comprehensive and robust solution\r\nwill seamlessly leverage a holistic ecosystem to facilitate impactful outcomes.";
  const flaggedNoPeriod =
    "This comprehensive and robust solution will seamlessly leverage a holistic ecosystem to facilitate impactful outcomes";
  const flaggedWithSmartQuoteEnd =
    "This comprehensive and robust solution will seamlessly leverage a holistic ecosystem, saying “hello.”";
  const flaggedWithBareCrQuoteEnd =
    "This comprehensive and robust solution will seamlessly leverage a holistic ecosystem, saying \"hello\rworld.\"";
  const flaggedWithInnerSmartQuotes =
    "This comprehensive and robust solution uses “smart quotes” to seamlessly leverage a holistic ecosystem.";
  const flaggedWithHomoglyphs =
    "This c\u043Emprehensive and r\u043Ebust solution will se\u0430mlessly leverage a h\u043Elistic ec\u043Esystem.";
  const flaggedEndingWithEmoji = `${flaggedNoPeriod} 😀`;

  const cases = [
    {
      name: "blockquotes and blank line before flagged sentence",
      text: `> First quoted line here.\n> Second quoted line here.\n\n${FLAGGED_SENTENCE}`,
      expected: FLAGGED_SENTENCE,
      quotedLines: 2,
    },
    {
      name: "blockquotes between unflagged and flagged sentences",
      text: `Here is a plain opening sentence.\n> First quoted line here.\n> Second quoted line here.\n${FLAGGED_SENTENCE}`,
      expected: FLAGGED_SENTENCE,
      quotedLines: 2,
    },
    {
      name: "bare-CR blockquotes before flagged sentence",
      text: `> First quoted line here.\r> Second quoted line here.\r${FLAGGED_SENTENCE}`,
      expected: FLAGGED_SENTENCE,
      quotedLines: 2,
    },
    {
      name: "mixed CRLF and LF blockquotes before flagged sentence",
      text: `> First quoted line here.\r\n> Second quoted line here.\n${FLAGGED_SENTENCE}`,
      expected: FLAGGED_SENTENCE,
      quotedLines: 2,
    },
    {
      name: "mixed bare-CR and LF blockquotes before flagged sentence",
      text: `> First quoted line here.\r> Second quoted line here.\n${FLAGGED_SENTENCE}`,
      expected: FLAGGED_SENTENCE,
      quotedLines: 2,
    },
    {
      name: "mixed CRLF and bare-CR blockquotes before flagged sentence",
      text: `> First quoted line here.\r\n> Second quoted line here.\r${FLAGGED_SENTENCE}`,
      expected: FLAGGED_SENTENCE,
      quotedLines: 2,
    },
    {
      name: "extra leading and trailing whitespace",
      text: `   \n\n  ${FLAGGED_SENTENCE}   \n`,
      expected: FLAGGED_SENTENCE,
    },
    {
      name: "extra leading and trailing whitespace without terminal punctuation",
      text: `   \t ${flaggedNoPeriod}   \n`,
      expected: flaggedNoPeriod,
    },
    {
      name: "CRLF line endings between sentences",
      text: `Plain opening sentence.\r\n${FLAGGED_SENTENCE}\r\nPlain closing sentence.`,
      expected: FLAGGED_SENTENCE,
    },
    {
      name: "CRLF line endings inside a wrapped flagged sentence",
      text: `Plain opening sentence.\r\n${flaggedWrappedCrlf}\r\nPlain closing sentence.`,
      expected: flaggedWrappedCrlf,
    },
    {
      name: "smart-quoted sentence before flagged sentence",
      text: `“This is a quoted sentence.” ${FLAGGED_SENTENCE}`,
      expected: FLAGGED_SENTENCE,
    },
    {
      name: "smart quotes with CRLF and extra whitespace before flagged sentence",
      text: `  “First quoted sentence.”  \r\n\r\n  ${FLAGGED_SENTENCE}  `,
      expected: FLAGGED_SENTENCE,
    },
    {
      name: "flagged sentence ending with smart-quoted phrase",
      text: `${flaggedWithSmartQuoteEnd} Another plain sentence follows.`,
      expected: flaggedWithSmartQuoteEnd,
    },
    {
      name: "smart quotes inside flagged sentence",
      text: `Plain opening sentence. ${flaggedWithInnerSmartQuotes}`,
      expected: flaggedWithInnerSmartQuotes,
    },
    {
      name: "leading zero-width characters at document start",
      text: `\u200B\u200B\u200B${FLAGGED_SENTENCE}`,
      expected: FLAGGED_SENTENCE,
    },
    {
      name: "zero-width characters between sentences",
      text: `Plain opening sentence. \u200B\u200B\u200B${FLAGGED_SENTENCE}`,
      expected: FLAGGED_SENTENCE,
    },
    {
      name: "internal zero-width characters inside flagged sentence",
      text: `Plain opening sentence. ${flaggedWithInternalZwsp}`,
      expected: flaggedWithInternalZwsp,
    },
    {
      name: "roleplay marker between sentences",
      text: `Plain opening sentence. *smiles warmly* ${FLAGGED_SENTENCE}`,
      expected: FLAGGED_SENTENCE,
    },
    {
      name: "roleplay marker at document start",
      text: `*nods slowly* ${FLAGGED_SENTENCE}`,
      expected: FLAGGED_SENTENCE,
    },
    {
      name: "bare-CR inside roleplay marker before flagged sentence",
      text: `Plain opening sentence. *smiles\rwarmly* ${FLAGGED_SENTENCE}`,
      expected: FLAGGED_SENTENCE,
    },
    {
      name: "bare-CR inside straight-quoted phrase at end of flagged sentence",
      text: `${flaggedWithBareCrQuoteEnd} Another plain sentence follows.`,
      expected: flaggedWithBareCrQuoteEnd,
    },
    {
      name: "ignore region before flagged sentence",
      text: `<!-- avoid-ai-writing:ignore-start -->\nIgnored comprehensive ecosystem.\n<!-- avoid-ai-writing:ignore-end -->\n${FLAGGED_SENTENCE}`,
      expected: FLAGGED_SENTENCE,
    },
    {
      name: "ignore region after terminator-less flagged sentence",
      text: `${flaggedNoPeriod}\n<!-- avoid-ai-writing:ignore-start -->\nIgnored text without punctuation\n<!-- avoid-ai-writing:ignore-end -->`,
      expected: flaggedNoPeriod,
    },
    {
      name: "homoglyphs and surrogate-pair emoji before flagged sentence",
      text: `Plain 😀 opening sentence.\r\n${flaggedWithHomoglyphs}`,
      expected: flaggedWithHomoglyphs,
    },
    {
      name: "flagged sentence ending with surrogate-pair emoji",
      text: `  ${flaggedEndingWithEmoji}   \n`,
      expected: flaggedEndingWithEmoji,
    },
    {
      name: "combined ignore region, blockquotes, smart quotes, CRLF, roleplay, and zero-width chars",
      text:
        "<!-- avoid-ai-writing:ignore-start -->\r\n" +
        "Ignored comprehensive ecosystem.\r\n" +
        "<!-- avoid-ai-writing:ignore-end -->\r\n" +
        "> Quoted line one.\r\n" +
        "> Quoted line two.\r\n\r\n" +
        "  “Quoted opening sentence.”  \r\n" +
        `*smiles warmly* \u200B\u200B\u200B  ${flaggedWithInternalZwsp}  \r\n` +
        "Plain closing sentence.",
      expected: flaggedWithInternalZwsp,
      quotedLines: 2,
    },
  ];

  for (const { name, text, expected, quotedLines } of cases) {
    const result = await client.callTool({
      name: "audit_text",
      arguments: { text, context: "general" },
    });

    assert.equal(result.isError, undefined, name);
    const { highlights, statistics } = result.structuredContent;
    assert.equal(highlights.length, 1, `${name}: expected 1 highlight`);
    const [highlight] = highlights;
    assert.equal(
      text.slice(highlight.start, highlight.end),
      expected,
      `${name}: slice [${highlight.start}, ${highlight.end}) did not match original sentence`,
    );
    assert.ok(highlight.end <= text.length, `${name}: highlight.end exceeded input length`);
    if (quotedLines !== undefined) {
      assert.equal(statistics.quoted_lines_ignored, quotedLines, `${name}: quoted_lines_ignored`);
    }
  }
});

test("audit_text maps multiple separate highlight regions back to original input", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const firstFlagged =
    "This comprehensive and robust solution will seamlessly leverage a holistic ecosystem.";
  const secondFlagged =
    "Our transformative paradigm will facilitate impactful outcomes across every workflow.";
  const text =
    "> Quoted preface line one.\r\n" +
    "> Quoted preface line two.\r\n\r\n" +
    `  ${firstFlagged}\r\n` +
    "The team shipped the patch on Tuesday. " +
    "The build stayed green all week.\r\n" +
    "> Quoted middle line.\r\n" +
    `“Short quoted note.” *nods* \u200B\u200B${secondFlagged}  `;

  const result = await client.callTool({
    name: "audit_text",
    arguments: { text, context: "general" },
  });

  assert.equal(result.isError, undefined);
  const { highlights } = result.structuredContent;
  assert.equal(highlights.length, 2);
  assert.deepEqual(
    highlights.map(({ start, end }) => text.slice(start, end)),
    [firstFlagged, secondFlagged],
  );
});

test("audit_text reports quoted_lines_ignored even when the remaining text is too short", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const result = await client.callTool({
    name: "audit_text",
    arguments: {
      text: "> Quoted line one.\n> Quoted line two.\nToo short.",
      context: "general",
    },
  });

  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.scorable, false);
  assert.equal(result.structuredContent.unscored_reason, "too_short");
  assert.equal(result.structuredContent.statistics.quoted_lines_ignored, 2);
  assert.deepEqual(result.structuredContent.highlights, []);
});

test("mapHighlightsToOriginalText does not gate ignore or quote masking on detector stats", () => {
  const withIgnoreRegion =
    "<!-- avoid-ai-writing:ignore-start -->\n" +
    "Ignored comprehensive ecosystem.\n" +
    "<!-- avoid-ai-writing:ignore-end -->\n" +
    FLAGGED_SENTENCE;
  const ignoreResult = AIDetector.analyzeText(withIgnoreRegion, { contextMode: "general" });
  const mappedIgnore = mapHighlightsToOriginalText(
    ignoreResult.highlight_sentence_for_ai,
    withIgnoreRegion,
    { ignoredRegions: 0, maskedQuotes: 0 },
  );
  assert.equal(mappedIgnore.length, 1);
  assert.equal(
    withIgnoreRegion.slice(mappedIgnore[0].start, mappedIgnore[0].end),
    FLAGGED_SENTENCE,
  );

  const flaggedWithStraightQuoteEnd =
    'This comprehensive and robust solution will seamlessly leverage a holistic ecosystem, saying "hello."';
  const withStraightQuoteEnd = `${flaggedWithStraightQuoteEnd} Another plain sentence follows.`;
  const quoteResult = AIDetector.analyzeText(withStraightQuoteEnd, { contextMode: "general" });
  const mappedQuote = mapHighlightsToOriginalText(
    quoteResult.highlight_sentence_for_ai,
    withStraightQuoteEnd,
    { ignoredRegions: 0, maskedQuotes: 0 },
  );
  assert.equal(mappedQuote.length, 1);
  assert.equal(
    withStraightQuoteEnd.slice(mappedQuote[0].start, mappedQuote[0].end),
    flaggedWithStraightQuoteEnd,
  );
});

// Plain source mode scores YAML front matter, HTML comments and fenced code as
// prose (detector 3.43.0 masks front matter and comments only in
// rendered-markdown mode, and code only inside individual checks), so a
// highlight may cover them. It must not start or end partway through their
// delimiters, though, or start on the closer of a construct that opened in an
// earlier, unflagged sentence.
const MARKUP_FIRST =
  "This comprehensive and robust solution will seamlessly leverage a holistic ecosystem to facilitate impactful outcomes for everyone involved.";
const MARKUP_SECOND =
  "We must delve into the intricate tapestry of synergy to unlock transformative potential across the vibrant landscape.";

test("audit_text highlights do not split front matter, HTML comment or code fence delimiters", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const frontMatter = "---\ntitle: Delve deeper. Leverage synergy.\nauthor: x\n---\n";
  const leadingComment = "<!-- Delve into synergy. Leverage tapestry. -->\n";
  const fence = "```\nconst x = 1. y = 2.\n```\n";
  const cases = [
    {
      // The title line is scored and flagged ("Delve", "Leverage"), so the
      // highlight starts at the opening front matter fence.
      name: "front matter",
      text: `${frontMatter}${MARKUP_FIRST} ${MARKUP_SECOND}`,
      expected: [{ start: 0, end: 315, slice: `${frontMatter}${MARKUP_FIRST} ${MARKUP_SECOND}` }],
    },
    {
      // The detector splits "<!" off as its own sentence and starts the
      // region at 2; the highlight snaps back to the "<!--" opener.
      name: "leading HTML comment",
      text: `${leadingComment}${MARKUP_FIRST} ${MARKUP_SECOND}`,
      expected: [{ start: 0, end: 306, slice: `${leadingComment}${MARKUP_FIRST} ${MARKUP_SECOND}` }],
    },
    {
      name: "HTML comment between flagged sentences",
      text: `${MARKUP_FIRST} <!-- note. other note. --> ${MARKUP_SECOND}`,
      expected: [
        { start: 0, end: 140, slice: MARKUP_FIRST },
        { start: 168, end: 285, slice: MARKUP_SECOND },
      ],
    },
    {
      name: "fenced code block before flagged sentences",
      text: `${fence}${MARKUP_FIRST} ${MARKUP_SECOND}`,
      expected: [{ start: 28, end: 286, slice: `${MARKUP_FIRST} ${MARKUP_SECOND}` }],
    },
  ];

  for (const context of ["general", "technical"]) {
    for (const { name, text, expected } of cases) {
      const result = await client.callTool({ name: "audit_text", arguments: { text, context } });
      assert.equal(result.isError, undefined, `${context} ${name}`);
      assert.deepEqual(
        result.structuredContent.highlights.map(({ start, end }) => ({
          start,
          end,
          slice: text.slice(start, end),
        })),
        expected,
        `${context} ${name}`,
      );
    }
  }
});

test("mapHighlightsToOriginalText skips ignore markers inside list-item fences as the detector does", () => {
  // The detector reads both markers as code inside list-item fences (#481),
  // so it ignores nothing and scores the first flagged sentence. A mirror
  // without list-item fences would pair the markers, blank that sentence, and
  // start the highlight at the second fence's closer.
  const text =
    "Plain opening sentence here.\n\n" +
    "- ```\n  <!-- avoid-ai-writing:ignore-start -->\n    ```\n\n" +
    `${MARKUP_FIRST}\n\n` +
    "- ```\n  <!-- avoid-ai-writing:ignore-end -->\n    ```\n\n" +
    MARKUP_SECOND;
  const result = AIDetector.analyzeText(text, { contextMode: "general" });
  assert.equal(result.stats.ignoredRegions, 0);
  assert.deepEqual(
    result.highlight_sentence_for_ai.map(({ start, end }) => [start, end]),
    [[40, 399]],
  );
  const mapped = mapHighlightsToOriginalText(result.highlight_sentence_for_ai, text);
  assert.deepEqual(
    mapped.map(({ start, end }) => [start, end]),
    [[38, 399]],
  );
  assert.equal(text.slice(38, 399), text.slice(text.indexOf("<!--")));
});

test("mapHighlightsToOriginalText reads list-item fences after a heading and with CRLF line endings", () => {
  // Detector 3.43.0 accepts both shapes, so the ignore markers inside the
  // fences are code and the first flagged sentence is scored. A mirror that
  // refuses either shape would blank that sentence and start the highlight late.
  const fenced = (kind) => `- \`\`\`\n  <!-- avoid-ai-writing:ignore-${kind} -->\n    \`\`\`\n\n`;
  const afterHeading =
    `Plain opening sentence here.\n\n# Example\n${fenced("start")}${MARKUP_FIRST}\n\n` +
    `# Example\n${fenced("end")}${MARKUP_SECOND}`;
  const crlf = (
    `Plain opening sentence here.\n\n${fenced("start")}${MARKUP_FIRST}\n\n` +
    `${fenced("end")}${MARKUP_SECOND}`
  ).replaceAll("\n", "\r\n");
  for (const text of [afterHeading, crlf]) {
    const result = AIDetector.analyzeText(text, { contextMode: "general" });
    assert.equal(result.stats.ignoredRegions, 0);
    const mapped = mapHighlightsToOriginalText(result.highlight_sentence_for_ai, text);
    assert.deepEqual(
      mapped.map(({ start, end }) => text.slice(start, end)),
      [text.slice(text.indexOf("<!--"))],
    );
  }
});

test("the highlight mirror was checked against the installed detector version", () => {
  // src/highlights.js mirrors part of the detector's plain-mode preprocessing.
  // When the detector pin moves, re-check that mirror against the new
  // release's analyzeText pipeline, then update MIRRORED_DETECTOR_VERSION.
  // Read by path: a detector `exports` map need not expose package.json.
  const installed = require("../node_modules/avoid-ai-writing-detector/package.json").version;
  assert.equal(installed, "3.44.3");
  assert.equal(MIRRORED_DETECTOR_VERSION, installed);
});
