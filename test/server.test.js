import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import AIDetector from "avoid-ai-writing-detector";
import { mapHighlightsToOriginalText } from "../src/highlights.js";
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

test("advertises exactly the two local, read-only tools", async (t) => {
  const { client, server } = await connectedPair();
  t.after(async () => Promise.all([client.close(), server.close()]));

  const { tools } = await client.listTools();
  assert.equal(client.getServerVersion().version, version);
  assert.deepEqual(tools.map(({ name }) => name).sort(), ["audit_text", "score_text"]);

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
