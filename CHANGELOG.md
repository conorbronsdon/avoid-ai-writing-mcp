# Changelog

All notable changes to this project are documented here.

## [Unreleased]

## [0.4.0] - 2026-12-31

### Security

- Crafted text could make 0.3.0 run for a very long time, because it pinned a
  detector release with an exponential-time regular expression. This release
  pins the fixed detector, 3.44.3. Update if the server reads text you don't
  control ([GHSA-f5h9-xg5c-f3qp](https://github.com/conorbronsdon/avoid-ai-writing/security/advisories/GHSA-f5h9-xg5c-f3qp)).

### Fixed

- Text in a script the detector cannot segment (mostly Chinese or Japanese) is
  now `scorable: false` with `unscored_reason: "unsupported_script"`. It was
  reported as scorable with a score of 0, which reads as clean.
- The text copy of each result no longer spends tokens on indentation (25-31%
  of the audit results measured). `structuredContent` is not affected.

### Added

- `source_mode` on all three tools. `rendered-markdown` leaves YAML front matter
  and HTML comments out of the score; the default, `plain`, is unchanged.
- `audit_text` issues carry `start`, an offset into the original text, when the
  detector reports a position. `statistics` also counts skipped quoted spans
  and ignore regions.
- `check_rewrite` reports `unscored_reason` for each side.
- Server instructions that tell the host how the tools fit together.
- The detector's 10-word minimum and 10,000-word maximum are documented.

### Changed

- Pin `avoid-ai-writing-detector` 3.44.3 (was 3.42.0). Scores and findings
  follow that detector release, so they can differ from 0.3.0 on the same text.
  `audit_text` highlights follow its updated reading of code fences in list
  items, code spans that wrap across lines, and ignore markers near them.
- `check_rewrite` can return four new warnings from that release: an added
  first-person promise, added first-person experience, "can" turned into "will",
  and planned or ongoing work rewritten as finished. None of them sets `ok` to
  false.
- A table of contents and Markdown links such as
  `[add a language](https://github.com/...)` no longer count as hashtag stuffing
  or unfilled placeholders.
- "Comprehensive income" is no longer flagged as AI vocabulary, and neither is
  `leverage` in common noun phrases such as "the covenant leverage ratio". A
  noun with unusual words around it can still be flagged.
- Chatbot openers such as "Certainly!" are now flagged before a space or at the
  end of the text.
- `check_rewrite` reads inline code that wraps onto the next line or holds a
  backtick.

## [0.3.0] - 2026-12-14

### Added

- `check_rewrite` compares a rewrite with its original using the detector's
  preservation validator, locally and deterministically. Errors report
  mechanical damage (code blocks, inline code, URLs, paths, headings, tables,
  blockquotes, front matter); warnings report possible claim changes to verify
  (a dropped negation or hedge, an approximate figure made exact, swapped
  figures, changed units, limits, conditions or attributions), plus changed
  heading text and a large drop in length. It also returns
  pattern scores before and after, in the requested context. It does not
  rewrite text.

### Changed

- Pin `avoid-ai-writing-detector` 3.42.0 (was 3.40.0). The claim warnings
  first shipped in 3.42.0. Scores and findings follow that detector release, so
  they can differ from 0.2.0 on the same text.
- README: drop the "Maintenance mode" banner; this server is actively maintained alongside the avoid-ai-writing detector.

## [0.2.0] - 2026-12-13

### Added

- Opt-in agent feedback, off by default. With
  `AVOID_AI_WRITING_AGENT_FEEDBACK=1` on the stdio server, a `send_feedback`
  tool lets the agent report false positives, false negatives and other
  problems, and every tool except `send_feedback` accepts an optional `intent`
  that is removed before the tool runs. Reports and a call log (tool, intent,
  outcome, duration; never the text or results, though an agent-written intent
  or report can still contain user content) go to
  `~/.avoid-ai-writing-mcp/feedback/`, owner-only on macOS and Linux.
  `send_feedback` gets no call-log line. Nothing touches the network. See
  `docs/agent-feedback.md`.

### Changed

- Pin `avoid-ai-writing-detector` 3.40.0 (was 3.39.1). Scores and findings
  follow that detector release, so they can differ from 0.1.2 on the same text.

## [0.1.2] - 2026-11-24

### Security

- Pin `avoid-ai-writing-detector` 3.39.1 (was 3.22.1). It fixes the quadratic
  line-start whitespace scan behind #15: `"w ".repeat(10)` followed by 99,000
  U+2028 characters, within the 100,000-character input limit, blocked the
  server for about 28 seconds and now takes under 100 ms. A test covers
  U+2028, U+2029, `\n`, `\r` and `" \n"` runs at that size.

### Changed

- Scores and findings follow the detector's 3.23 to 3.39 rule changes. In
  `technical` context, words that are normal in code-adjacent prose (for
  example "robust", "ecosystem", "comprehensive") are no longer flagged, and
  names such as `constructor` or `__proto__` are no longer findings.

## [0.1.1] - 2026-11-17

### Security

- Raise the `zod` runtime dependency from `^3.25.0` to `^4.6.7`, clearing the
  high-severity advisory GHSA-mrhx-c7xc-m3w5 (memory exhaustion while
  validating oversized constrained collections, zod `< 4.6.6`). The server
  already imported the `zod/v4` API, so tool validation and results are
  unchanged.

### Fixed

- `audit_text` no longer fails its own output schema when the text contains a
  token such as `constructor` or `__proto__`. The pinned detector resolves
  those to `Object.prototype` members; a non-string suggestion is now
  reported as `null`.

### Documentation

- The README says which detector version each release pins.

## [0.1.0] - 2026-08-23

### Added

- Local stdio MCP server consuming `avoid-ai-writing-detector@3.22.1`.
- Deterministic `score_text` and `audit_text` tools with structured output.
- Read-only, idempotent, closed-world tool annotations.
- Bounded audit findings and highlight regions with truncation counts.
