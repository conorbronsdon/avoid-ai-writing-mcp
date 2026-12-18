// Keeps server.json (the MCP Registry entry) in step with package.json. The
// registry checks that the published npm package's mcpName equals the
// server.json name, so a release that bumps package.json without server.json,
// or the other way round, fails here instead of at publish time.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

const readJson = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const pkg = readJson("../package.json");
const server = readJson("../server.json");

const NAME = "io.github.conorbronsdon/avoid-ai-writing-mcp";
const SCHEMA = "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json";

test("server.json name and package.json mcpName are the same registry name", () => {
  assert.equal(pkg.mcpName, NAME);
  assert.equal(server.name, NAME);
});

test("server.json versions equal the package.json version", () => {
  assert.equal(server.version, pkg.version);
  assert.equal(server.packages.length, 1);
  assert.equal(server.packages[0].version, pkg.version);
});

test("server.json points at this npm package over stdio", () => {
  assert.equal(server.$schema, SCHEMA);
  assert.deepEqual(server.packages[0].transport, { type: "stdio" });
  assert.equal(server.packages[0].registryType, "npm");
  assert.equal(server.packages[0].registryBaseUrl, "https://registry.npmjs.org");
  assert.equal(server.packages[0].identifier, pkg.name);
  assert.equal(server.packages[0].runtimeHint, "npx");
});

test("server.json description and repository match package.json", () => {
  // The registry caps description at 100 characters.
  assert.equal(server.description, pkg.description);
  assert.ok(server.description.length <= 100);
  assert.equal(
    `git+${server.repository.url}.git`,
    pkg.repository.url,
  );
  assert.equal(server.repository.source, "github");
});

test("server.json documents the only environment variable the server reads", () => {
  const names = server.packages[0].environmentVariables.map(({ name }) => name);
  assert.deepEqual(names, ["AVOID_AI_WRITING_AGENT_FEEDBACK"]);
  const srcDir = new URL("../src/", import.meta.url);
  const read = readdirSync(srcDir)
    .filter((file) => file.endsWith(".js"))
    .flatMap((file) => [...readFileSync(new URL(file, srcDir), "utf8").matchAll(/process\.env\.([A-Z0-9_]+)/g)])
    .map((match) => match[1]);
  assert.deepEqual([...new Set(read)], ["AVOID_AI_WRITING_AGENT_FEEDBACK"]);
});
