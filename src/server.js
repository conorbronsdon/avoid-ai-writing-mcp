import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createRequire } from "node:module";
import AIDetector from "avoid-ai-writing-detector";
import * as z from "zod/v4";
import { mapHighlightsToOriginalText } from "./highlights.js";

const require = createRequire(import.meta.url);
const { version } = require("../package.json");
// The preservation validator ships in the same pinned detector package.
const { validate } = require("avoid-ai-writing-detector/detector/validate.js");

const CONTEXT_MODES = ["general", "technical", "marketing", "personal"];
const MAX_ISSUES = 100;
const MAX_HIGHLIGHTS = 100;
// validate() reports at most one finding per code (about 26 codes), so this cap
// is a safeguard for the output schema rather than a limit hit in practice.
const MAX_FINDINGS = 100;

const inputSchema = {
  text: z.string().min(1).max(100_000).describe(
    "Text to evaluate locally. The text is not sent to any network service.",
  ),
  context: z.enum(CONTEXT_MODES).default("general").describe(
    "Writing context. Technical mode suppresses patterns common in code-adjacent prose; defaults to general.",
  ),
};

const probabilitiesSchema = z.object({
  human: z.number().min(0).max(1),
  mixed: z.number().min(0).max(1),
  ai: z.number().min(0).max(1),
});

const classificationSchema = z.enum(["UNSCORED", "HUMAN_ONLY", "MIXED", "AI_ONLY"]);
const confidenceSchema = z.enum(["low", "medium", "high"]);
const reasonSchema = z.enum(["empty", "too_short", "too_long"]).nullable();

const scoreOutputSchema = {
  score: z.number().int().min(0).max(100),
  label: z.string(),
  scorable: z.boolean(),
  unscored_reason: reasonSchema,
  classification: classificationSchema,
  confidence: confidenceSchema,
  probabilities: probabilitiesSchema,
  word_count: z.number().int().nonnegative(),
  issue_count: z.number().int().nonnegative(),
  context: z.enum(CONTEXT_MODES),
};

const issueSchema = z.object({
  type: z.string(),
  text: z.string(),
  severity: z.string(),
  suggestion: z.string().nullable(),
});

const highlightSchema = z.object({
  start_sentence: z.number().int().nonnegative(),
  end_sentence: z.number().int().nonnegative(),
  start: z.number().int().nonnegative().describe(
    "Inclusive UTF-16 code-unit start offset into the caller's original input text.",
  ),
  end: z.number().int().nonnegative().describe(
    "Exclusive UTF-16 code-unit end offset into the caller's original input text.",
  ),
  hit_count: z.number().int().nonnegative(),
  score: z.number().min(0).max(1),
});

const auditOutputSchema = {
  ...scoreOutputSchema,
  issues: z.array(issueSchema).max(MAX_ISSUES),
  statistics: z.object({
    tier1_count: z.number().int().nonnegative(),
    tier2_count: z.number().int().nonnegative(),
    tier3_count: z.number().int().nonnegative(),
    other_pattern_count: z.number().int().nonnegative(),
    quoted_lines_ignored: z.number().int().nonnegative(),
    normalization: z.object({
      zero_width: z.number().int().nonnegative(),
      homoglyph: z.number().int().nonnegative(),
      roleplay: z.number().int().nonnegative(),
    }),
  }),
  highlights: z.array(highlightSchema).max(MAX_HIGHLIGHTS),
  truncated: z.object({
    issues: z.number().int().nonnegative(),
    highlights: z.number().int().nonnegative(),
  }),
};

const rewriteInputSchema = {
  original: z.string().min(1).max(100_000).describe(
    "The text as the writer supplied it. Checked locally; not sent to any network service.",
  ),
  rewritten: z.string().min(1).max(100_000).describe(
    "The rewritten or edited version of the same text. Checked locally; not sent to any network service.",
  ),
  context: z.enum(CONTEXT_MODES).default("general").describe(
    "Writing context used for the before and after pattern scores; defaults to general.",
  ),
};

const findingSchema = z.object({
  code: z.string(),
  message: z.string(),
});

const sideSchema = z.object({
  score: z.number().int().min(0).max(100),
  scorable: z.boolean(),
  classification: classificationSchema,
  issue_count: z.number().int().nonnegative(),
  word_count: z.number().int().nonnegative(),
});

const rewriteOutputSchema = {
  ok: z.boolean(),
  errors: z.array(findingSchema).max(MAX_FINDINGS),
  warnings: z.array(findingSchema).max(MAX_FINDINGS),
  before: sideSchema,
  after: sideSchema,
  context: z.enum(CONTEXT_MODES),
  truncated: z.object({
    errors: z.number().int().nonnegative(),
    warnings: z.number().int().nonnegative(),
  }),
};

const readOnlyAnnotations = {
  title: "Local writing-pattern analysis",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

function unscoredReason(result) {
  if (result.label === "Empty") return "empty";
  if (result.tooLong || result.label === "Text too long") return "too_long";
  if (result.tooShort || result.label === "Too short") return "too_short";
  return null;
}

function scoreResult(result, requestedContext) {
  const reason = unscoredReason(result);
  return {
    score: result.score,
    label: result.label,
    scorable: reason === null,
    unscored_reason: reason,
    classification: result.document_classification,
    confidence: result.confidence_category,
    probabilities: result.class_probabilities,
    word_count: result.stats.wordCount ?? 0,
    issue_count: result.issues.length,
    context: result.stats.contextMode ?? requestedContext,
  };
}

// Detector 3.22.1 looked up suggestions with plain object indexing, so a token
// such as "constructor" or "__proto__" resolved to an Object.prototype member
// (a function or object) instead of a string. Only strings are valid
// suggestions in the output schema, so anything else is still reported as null.
function suggestionText(suggestion) {
  return typeof suggestion === "string" ? suggestion : null;
}

function auditResult(result, requestedContext, originalText) {
  const score = scoreResult(result, requestedContext);
  const normalization = result.stats.normalization ?? {};
  const mappedHighlights = mapHighlightsToOriginalText(
    result.highlight_sentence_for_ai.slice(0, MAX_HIGHLIGHTS),
    originalText,
  );

  return {
    ...score,
    issues: result.issues.slice(0, MAX_ISSUES).map((issue) => ({
      type: issue.type,
      text: issue.text,
      severity: issue.severity,
      suggestion: suggestionText(issue.suggestion),
    })),
    statistics: {
      tier1_count: result.stats.tier1Count ?? 0,
      tier2_count: result.stats.tier2Count ?? 0,
      tier3_count: result.stats.tier3Count ?? 0,
      other_pattern_count: result.stats.patternCount ?? 0,
      quoted_lines_ignored: result.stats.quotedLines ?? 0,
      normalization: {
        zero_width: normalization.zeroWidth ?? 0,
        homoglyph: normalization.homoglyph ?? 0,
        roleplay: normalization.roleplay ?? 0,
      },
    },
    highlights: mappedHighlights.map((highlight) => ({
      start_sentence: highlight.startSentence,
      end_sentence: highlight.endSentence,
      start: highlight.start,
      end: highlight.end,
      hit_count: highlight.hitCount,
      score: highlight.score,
    })),
    truncated: {
      issues: Math.max(0, result.issues.length - MAX_ISSUES),
      highlights: Math.max(
        0,
        result.highlight_sentence_for_ai.length - MAX_HIGHLIGHTS,
      ),
    },
  };
}

function sideResult(result) {
  return {
    score: result.score,
    scorable: unscoredReason(result) === null,
    classification: result.document_classification,
    issue_count: result.issues.length,
    word_count: result.stats.wordCount ?? 0,
  };
}

function findings(list) {
  return list.slice(0, MAX_FINDINGS).map(({ code, message }) => ({ code, message }));
}

// Pattern scores are computed here, in the requested context, so residual
// analysis inside validate() is skipped. Preservation errors and claim warnings
// do not depend on it.
function rewriteResult(original, rewritten, context) {
  const check = validate(original, rewritten, { skipResidual: true });
  const before = AIDetector.analyzeText(original, { contextMode: context });
  const after = AIDetector.analyzeText(rewritten, { contextMode: context });
  return {
    ok: check.errors.length === 0,
    errors: findings(check.errors),
    warnings: findings(check.warnings),
    before: sideResult(before),
    after: sideResult(after),
    context: after.stats.contextMode ?? context,
    truncated: {
      errors: Math.max(0, check.errors.length - MAX_FINDINGS),
      warnings: Math.max(0, check.warnings.length - MAX_FINDINGS),
    },
  };
}

function asToolResult(structuredContent) {
  return {
    content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
    structuredContent,
  };
}

/**
 * @param {{ beforeRegistration?: (server: McpServer) => void }} [options]
 *   beforeRegistration: opt-in local agent feedback (stdio only). It runs before
 *   any tool registers; see agent-feedback.js. This module never imports it.
 */
export function createServer(options = {}) {
  const server = new McpServer({
    name: "avoid-ai-writing-mcp",
    version,
  });

  // Before any registration, so every tool gains `intent` when feedback is on.
  options.beforeRegistration?.(server);

  server.registerTool(
    "score_text",
    {
      title: "Score text for AI-writing patterns",
      description:
        "Score text locally with the deterministic Avoid AI Writing detector. Returns a compact 0-100 pattern score, classification, confidence, and counts. This is a heuristic signal, not proof of authorship; use audit_text when individual findings are needed.",
      inputSchema,
      outputSchema: scoreOutputSchema,
      annotations: { ...readOnlyAnnotations, title: "Score text for AI-writing patterns" },
    },
    async ({ text, context }) => {
      const result = AIDetector.analyzeText(text, { contextMode: context });
      return asToolResult(scoreResult(result, context));
    },
  );

  server.registerTool(
    "audit_text",
    {
      title: "Audit text for AI-writing patterns",
      description:
        "Audit text locally with the deterministic Avoid AI Writing detector. Returns the score plus up to 100 flagged patterns and 100 highlighted sentence regions, with truncation counts. This is a heuristic writing audit, not proof of authorship; use score_text for a compact result.",
      inputSchema,
      outputSchema: auditOutputSchema,
      annotations: { ...readOnlyAnnotations, title: "Audit text for AI-writing patterns" },
    },
    async ({ text, context }) => {
      const result = AIDetector.analyzeText(text, { contextMode: context });
      return asToolResult(auditResult(result, context, text));
    },
  );

  server.registerTool(
    "check_rewrite",
    {
      title: "Check a rewrite against the original",
      description:
        "Compare a rewrite with its original locally, using the deterministic Avoid AI Writing preservation validator. errors list mechanical damage: changed or missing code blocks, inline code, URLs, file paths, headings, tables, blockquotes, or front matter (ok is false when there are any). warnings list possible changes to verify against the source, such as a dropped negation or hedge, an approximate figure made exact, swapped figures, changed units, limits, conditions, or attributions, an added promise or first-person experience, 'can' turned into 'will', planned or ongoing work rewritten as finished, changed heading text, or a large drop in length. Also returns pattern scores before and after. This tool does not rewrite text, and passing it does not prove the meaning was kept.",
      inputSchema: rewriteInputSchema,
      outputSchema: rewriteOutputSchema,
      annotations: { ...readOnlyAnnotations, title: "Check a rewrite against the original" },
    },
    async ({ original, rewritten, context }) => asToolResult(rewriteResult(original, rewritten, context)),
  );

  return server;
}
