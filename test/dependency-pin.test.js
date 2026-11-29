// Guards the detector pin and the Dependabot config that bumps it. Dependabot
// opens a pull request for each detector release (.github/dependabot.yml); these
// tests make that pull request fail if the pin stops being exact, the lockfile
// disagrees, or another direct dependency would start getting version updates.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const pkg = require("../package.json");
const lock = require("../package-lock.json");
const dependabot = readFileSync(new URL("../.github/dependabot.yml", import.meta.url), "utf8");

const DETECTOR = "avoid-ai-writing-detector";
const EXACT_SEMVER = /^\d+\.\d+\.\d+$/;
const ALL_UPDATE_TYPES = [
  "version-update:semver-major",
  "version-update:semver-minor",
  "version-update:semver-patch",
];

function directDependencyNames() {
  return Object.keys({
    ...pkg.dependencies,
    ...pkg.devDependencies,
    ...pkg.optionalDependencies,
    ...pkg.peerDependencies,
  }).sort();
}

// Reads the `ignore:` list of the single npm entry: dependency name -> the keys
// and update types under it. Line-based, matching the file's own layout.
function dependabotIgnores(text) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => /^ {4}ignore:\s*$/.test(line));
  assert.notEqual(start, -1, "dependabot.yml has no ignore: list");
  const ignores = new Map();
  let current = null;
  let key = null;
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    if (!/^ {6}/.test(line)) break; // next option at the entry's indent
    const name = /^ {6}- dependency-name:\s*"?([^"\s]+)"?\s*$/.exec(line);
    if (name) {
      current = { keys: [], updateTypes: [] };
      ignores.set(name[1], current);
      continue;
    }
    const option = /^ {8}([a-z-]+):/.exec(line);
    if (option) {
      key = option[1];
      current.keys.push(key);
      continue;
    }
    const item = /^ {10}- "?([^"\s]+)"?\s*$/.exec(line);
    if (item && key === "update-types") current.updateTypes.push(item[1]);
  }
  return ignores;
}

test("the detector is pinned to one exact version", () => {
  const spec = pkg.dependencies[DETECTOR];
  assert.match(spec, EXACT_SEMVER, `package.json pins ${DETECTOR} as "${spec}", not an exact x.y.z`);
});

test("package-lock.json records the same exact detector version", () => {
  const spec = pkg.dependencies[DETECTOR];
  assert.equal(lock.packages[""].dependencies[DETECTOR], spec);
  assert.equal(lock.packages[`node_modules/${DETECTOR}`].version, spec);
});

test("the installed detector is the pinned version", () => {
  const installed = require(`${DETECTOR}/package.json`).version;
  assert.equal(installed, pkg.dependencies[DETECTOR]);
});

test("Dependabot keeps the pin exact and skips the detector cooldown", () => {
  assert.match(dependabot, /^ {4}versioning-strategy: increase\s*$/m);
  assert.match(dependabot, /^ {4}cooldown:\s*\n {6}exclude:\s*\n {8}- avoid-ai-writing-detector\s*$/m);
  assert.match(dependabot, /^ {4}open-pull-requests-limit: [1-9]\d*\s*$/m);
  // `allow` also filters security updates, so a detector-only allow list would
  // stop security pull requests for every other package.
  assert.doesNotMatch(dependabot, /^\s*allow:/m);
});

test("every other direct dependency is limited to security updates", () => {
  const ignores = dependabotIgnores(dependabot);
  assert.equal(ignores.has(DETECTOR), false, `${DETECTOR} must not be ignored`);

  const others = directDependencyNames().filter((name) => name !== DETECTOR);
  assert.deepEqual([...ignores.keys()].sort(), others);
  for (const [name, { keys, updateTypes }] of ignores) {
    // Only update-types: Dependabot drops those in security-update jobs. A bare
    // name or a `versions` range would block security updates as well.
    assert.deepEqual(keys, ["update-types"], `${name}: ignore may only set update-types`);
    assert.deepEqual(updateTypes.sort(), ALL_UPDATE_TYPES, `${name}: ignore every version update type`);
  }
});
