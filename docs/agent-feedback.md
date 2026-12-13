# Agent feedback

An opt-in way for the agents using this server to tell you what's broken,
especially false positives (text flagged that shouldn't be) and false negatives
(patterns the detector missed). It is off by default and works only on the
local stdio server. Nothing is sent anywhere; the server still makes no network
calls.

## Enable

Set `AVOID_AI_WRITING_AGENT_FEEDBACK=1` in the server's environment and restart
it. For example, in an MCP JSON configuration:

```json
{
  "mcpServers": {
    "avoid-ai-writing": {
      "command": "npx",
      "args": ["-y", "avoid-ai-writing-mcp"],
      "env": { "AVOID_AI_WRITING_AGENT_FEEDBACK": "1" }
    }
  }
}
```

When enabled:

- **`send_feedback`** is added. An agent calls it once per distinct problem: a
  false positive or false negative, a tool error, a missing capability, or
  confusing output or documentation. The report names what it expected, what
  happened and any workaround. Fields: `message` (required, at most 2,000
  characters), plus optional `tool_name`, `category` (`tool_error`,
  `missing_capability`, `confusing_output`, `documentation`, `other`) and
  `severity` (`blocked`, `worked_around`, `friction`). The `message` field's
  description asks for the issue type and context mode, with placeholders such
  as `<flagged phrase>` or `<text>` instead of the user's text. The tool's
  description says not to retry a failed report. The tool returns only
  `recorded: true` or an error.
  `send_feedback` is the one tool that isn't read-only: it writes only the
  feedback file described below, and to nothing else. It has no `intent` field
  and gets no line in the call log.
- **Every tool except `send_feedback` gains an optional `intent`.** It's a
  phrase of at most 200 characters naming the goal of the call. An empty or
  non-string value is ignored and a longer one is truncated, so it can never
  fail the call. The server removes it before the tool runs, so it never
  changes a score or a finding.
- **Each call to a tool other than `send_feedback` appends one line to a call
  log:** tool name, intent if given, outcome (`ok`, `tool_error` or `error`)
  and duration. A call rejected before any tool runs (an unknown tool name, or
  arguments that fail validation) is not logged. The text you audit, other
  arguments and results are never logged, but the agent writes the intent, so
  it can still contain user content (see below).

The default catalog (2 tools, `score_text` and `audit_text`) and its schemas
are unchanged when the setting is off.

## Read the feedback

The server has no subcommands, so read the files directly. Both live in
`~/.avoid-ai-writing-mcp/feedback/` (on Windows,
`%USERPROFILE%\.avoid-ai-writing-mcp\feedback\`), one JSON object per line:

- `feedback.jsonl`: `send_feedback` reports.
- `calls.jsonl`: calls to every tool except `send_feedback`, with intent and
  outcome.

```sh
tail -n 50 ~/.avoid-ai-writing-mcp/feedback/feedback.jsonl
tail -n 50 ~/.avoid-ai-writing-mcp/feedback/calls.jsonl
```

On macOS and Linux the directory is created 0700 and the files 0600, and the
server refuses to write if either is a symlink or readable by others; on
Windows they inherit the folder's access rules. Each file stops growing at
about 5 MiB (a concurrent append can overshoot by a line); once full,
`send_feedback` returns an error and the call log stops. Delete the folder to
reset.

Reports are written by a model and can be wrong. Reproduce a reported false
positive or false negative with `audit_text` before changing anything. A report
or an intent can still contain user content despite the instructions, so review
both files before sharing them.

## Why opt-in and local

Anthropic's Software Directory Policy says software "must not collect
extraneous conversation data, even for logging purposes". OpenAI's Apps SDK
guidance allows "a brief, task-specific user intent field only when it
meaningfully improves execution". A local log you turn on for your own
debugging meets both. Exporting the data to a tracing service would be a new
outbound flow and is not supported.

The pattern comes from Braintrust's MCP tracing guidance (a `send_feedback`
tool and an `intent` field) and from Granola's and Sanity's feedback tools.
