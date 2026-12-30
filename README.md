# avoid-ai-writing-mcp

A local, deterministic MCP server for auditing prose with the published
[`avoid-ai-writing-detector`](https://www.npmjs.com/package/avoid-ai-writing-detector).
Each release pins one exact detector version (the
`avoid-ai-writing-detector` entry in `package.json` `dependencies`), so scores
can differ from the newest detector CLI on the same text. Dependabot checks
daily and opens a pull request that moves the pin to the newest detector; the
new detector reaches npm with the next release of this package.

It exposes three read-only tools:

- `score_text` returns a compact score, classification, confidence, and counts.
- `audit_text` adds a bounded set of flagged patterns, suggested alternatives,
  statistics, and highlighted sentence regions.
- `check_rewrite` compares a rewrite with its original using the detector's
  preservation validator. It reports mechanical damage (code, URLs, paths,
  headings, tables, blockquotes, front matter) as errors and possible claim
  changes (a dropped negation or hedge, an approximate figure made exact,
  swapped figures, changed units, limits, conditions, or attributions, an added
  promise or first-person experience, "can" turned into "will", planned or
  ongoing work rewritten as finished) as warnings, along with changed heading
  text and a large drop in length, with pattern scores before and after.

The server makes no network calls and uses no language model. Text stays inside
the local MCP process. Scores are heuristic writing-pattern signals, not proof
that a person or model wrote the text. The server writes nothing to disk unless
you turn on [agent feedback](#agent-feedback), which keeps a local log of tool
names, outcomes and the agent's stated intent, never the text you audit. An
intent or report is written by the agent, so it can still contain user content.

<a href="https://glama.ai/mcp/servers/conorbronsdon/avoid-ai-writing-mcp">
  <img width="380" height="200" src="https://glama.ai/mcp/servers/conorbronsdon/avoid-ai-writing-mcp/badge" alt="avoid-ai-writing-mcp MCP server" />
</a>

## Requirements

- Node.js 20 or newer
- An MCP host that supports local stdio servers

## Install

Add this server to Claude Code:

```bash
claude mcp add avoid-ai-writing -- npx -y avoid-ai-writing-mcp
```

For Claude Desktop, add it to `claude_desktop_config.json` (Settings >
Developer > Edit Config), then restart Claude Desktop. For Cursor, use the same
block in `~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one
project). Other hosts that read an `mcpServers` map take the same block:

```json
{
  "mcpServers": {
    "avoid-ai-writing": {
      "command": "npx",
      "args": ["-y", "avoid-ai-writing-mcp"]
    }
  }
}
```

To run the current source directly from GitHub instead, use
`github:conorbronsdon/avoid-ai-writing-mcp` as the package spec.

The package uses stdio for protocol messages. It does not open a port or send
input to an API.

## Tool inputs

`score_text` and `audit_text` accept:

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `text` | string | yes | English text to evaluate locally (maximum 100,000 characters). |
| `context` | enum | no | `general` (default), `technical`, `marketing`, or `personal`. |
| `source_mode` | enum | no | `plain` (default) or `rendered-markdown`. |

`technical` mode reduces noise from patterns that are normal in code-adjacent
writing. The other modes preserve the detector's context-specific behavior.

Use `rendered-markdown` for Markdown files. It leaves initial YAML front matter
and HTML comments out of the score; `plain` scores them as prose.

Some text is accepted but not scored: under 10 words, over 10,000 words, or
mostly Chinese or Japanese script. `scorable` is then false, `unscored_reason`
says why, and the score of 0 does not mean the text is clean.

`audit_text` returns at most 100 issues and 100 highlighted regions. Its
`truncated` field reports how many additional items the detector produced. An
issue's `start` is its offset in your text when the detector reports one, and
null for vocabulary and whole-document findings. `statistics` also counts what
was skipped: blockquote lines, quoted spans, and passages between
`avoid-ai-writing:ignore-start` and `ignore-end` comments.

`check_rewrite` accepts:

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `original` | string | yes | The text as the writer supplied it (maximum 100,000 characters). |
| `rewritten` | string | yes | The rewritten or edited version (maximum 100,000 characters). |
| `context` | enum | no | Context for the before and after scores; same values as above. |
| `source_mode` | enum | no | Source mode for the before and after scores; same values as above. It does not change errors or warnings. |

`ok` is false when there is any error. Warnings are possible changes to verify
against the source, not findings of fact, and a clean result does not prove the
rewrite kept the meaning. The validator reports at most one finding per kind,
so the caps of 100 errors and 100 warnings (with the rest counted in
`truncated`) are a safeguard.

## Agent feedback

Off by default. Set `AVOID_AI_WRITING_AGENT_FEEDBACK=1` in the server's
environment to let the agent report false positives, false negatives and other
problems:

- A `send_feedback` tool is added. It writes only the feedback file and gets
  no call-log line.
- Every tool except `send_feedback` accepts an optional `intent`, which never
  changes a result.
- Each call to those tools is logged locally as tool name, intent, outcome and
  duration. Calls to an unknown tool name, or with invalid arguments, are not
  logged.

Everything goes to owner-only files in `~/.avoid-ai-writing-mcp/feedback/`
(enforced on macOS and Linux; on Windows the files inherit the folder's access
rules). Nothing is sent anywhere, and the text you audit is never logged, but
an agent-written intent or report can still contain user content, so review
the files before sharing them. See
[docs/agent-feedback.md](https://github.com/conorbronsdon/avoid-ai-writing-mcp/blob/main/docs/agent-feedback.md)
for the fields and how to read the files.

## Development

```bash
npm install
npm test
npm run inspect
```

`npm run inspect` launches the official MCP Inspector against the local stdio
entry point.

## Scope

This package intentionally does not expose a rewrite tool. Rewriting requires
editorial judgment and a language model; adding that would undermine this
server's deterministic, local, privacy-preserving contract. The agent that
calls this server can do the rewrite itself, then pass the original and the
result to `check_rewrite`.

## Related

[avoid-ai-writing](https://github.com/conorbronsdon/avoid-ai-writing) is the
writing skill this server's detector comes from.

## License

MIT
