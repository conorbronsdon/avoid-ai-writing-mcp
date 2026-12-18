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
  assert.deepEqual(envVarsReadBySource(), ["AVOID_AI_WRITING_AGENT_FEEDBACK"]);
});

// Every `process.env` reference under src/ (recursively) must be a form this
// parser understands, so a new variable cannot slip past it unseen.
const ACCESS_FORMS = [
  /process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
  /process\.env\[\s*["'`]([A-Za-z_][A-Za-z0-9_]*)["'`]\s*\]/g,
];
const DESTRUCTURE = /\{([^}]*)\}\s*=\s*process\.env\b/g;

function envVarNames(source) {
  const names = [];
  let understood = 0;
  for (const form of ACCESS_FORMS) {
    for (const match of source.matchAll(form)) {
      names.push(match[1]);
      understood += 1;
    }
  }
  for (const match of source.matchAll(DESTRUCTURE)) {
    understood += 1;
    for (const part of match[1].split(",")) {
      const name = part.split(/[:=]/)[0].trim();
      if (name) names.push(name);
    }
  }
  const total = source.match(/process\.env\b/g)?.length ?? 0;
  return { names, unparsed: total - understood };
}

function envVarsReadBySource() {
  const srcDir = new URL("../src/", import.meta.url);
  const names = new Set();
  for (const file of readdirSync(srcDir, { recursive: true })) {
    if (!/\.[cm]?[jt]s$/.test(file)) continue;
    const result = envVarNames(readFileSync(new URL(file, srcDir), "utf8"));
    assert.equal(result.unparsed, 0, `src/${file} reads process.env in a form this test cannot parse`);
    result.names.forEach((name) => names.add(name));
  }
  return [...names].sort();
}

test("the process.env parser recognizes every access form it claims to", () => {
  assert.deepEqual(envVarNames('process.env.A; process.env["B"]; process.env[\'C\'];').names, ["A", "B", "C"]);
  assert.deepEqual(envVarNames("const { D, E: e, F = 1 } = process.env;").names, ["D", "E", "F"]);
  assert.equal(envVarNames("const env = process.env; env.G;").unparsed, 1);
  assert.equal(envVarNames("process.env[name]").unparsed, 1);
});
