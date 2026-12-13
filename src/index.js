#!/usr/bin/env node

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server.js";

let beforeRegistration;
if (process.env.AVOID_AI_WRITING_AGENT_FEEDBACK === "1") {
  // Opt-in, local only: send_feedback plus an optional intent on every tool.
  const { enableAgentFeedback, FeedbackLog, feedbackDir } = await import("./agent-feedback.js");
  const log = new FeedbackLog(feedbackDir());
  beforeRegistration = (server) => enableAgentFeedback(server, log);
}

const server = createServer({ beforeRegistration });
const transport = new StdioServerTransport();

await server.connect(transport);
