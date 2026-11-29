// Guards the detector pin and the Dependabot config that bumps it. Dependabot
// opens a pull request that moves the pin to the newest detector release
// (.github/dependabot.yml); these tests make that pull request fail if the pin
// stops being exact or the lockfile disagrees, and fail any change that would
// let the config widen the pin, filter security updates, or give another
// dependency version updates.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { parse } from "yaml";

const readJson = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const pkg = readJson("../package.json");
const lock = readJson("../package-lock.json");
// `parse` rejects duplicate keys, so a second `ignore:` or `allow:` cannot hide.
const config = parse(readFileSync(new URL("../.github/dependabot.yml", import.meta.url), "utf8"));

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

function npmEntry() {
  assert.equal(config.version, 2);
  const entries = config.updates.filter((entry) => entry["package-ecosystem"] === "npm");
  assert.equal(entries.length, 1, "expected exactly one npm entry in dependabot.yml");
  const [entry] = entries;
  assert.equal(entry.directory, "/", "the npm entry must cover the root package.json");
  assert.equal(entry.directories, undefined);
  assert.equal(entry["target-branch"], undefined, "a target-branch entry does not drive security updates");
  // A multi-ecosystem group would run this entry on the group's schedule.
  assert.equal(entry["multi-ecosystem-group"], undefined);
  return entry;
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
  // Read by path: a detector `exports` map need not expose package.json.
  const installed = readJson(`../node_modules/${DETECTOR}/package.json`).version;
  assert.equal(installed, pkg.dependencies[DETECTOR]);
});

test("Dependabot checks daily, keeps the pin exact and skips the detector cooldown", () => {
  const entry = npmEntry();
  assert.deepEqual(entry.schedule, { interval: "cron", cronjob: "0 12 * * *" });
  assert.equal(entry["versioning-strategy"], "increase-if-necessary");
  assert.ok(Number.isInteger(entry["open-pull-requests-limit"]) && entry["open-pull-requests-limit"] > 0);
  assert.deepEqual(entry.cooldown, { exclude: [DETECTOR] });
  // `allow` also filters security updates, so a detector-only allow list would
  // stop security pull requests for every other package.
  assert.equal(entry.allow, undefined);
  // Excluding package.json or the lockfile would hide every dependency.
  assert.equal(entry["exclude-paths"], undefined);
  assert.deepEqual(entry.groups, {
    "npm-security": {
      "applies-to": "security-updates",
      patterns: ["*"],
      "update-types": ["minor", "patch"],
    },
  });
});

test("every other direct dependency is limited to security updates", () => {
  const ignores = npmEntry().ignore;
  const names = ignores.map((rule) => rule["dependency-name"]);
  assert.equal(names.includes(DETECTOR), false, `${DETECTOR} must not be ignored`);
  assert.deepEqual(
    names.sort(),
    directDependencyNames().filter((name) => name !== DETECTOR),
  );
  for (const rule of ignores) {
    // Only update-types: Dependabot drops those in security-update jobs. A bare
    // name or a `versions` range would block security updates as well.
    assert.deepEqual(Object.keys(rule).sort(), ["dependency-name", "update-types"]);
    assert.deepEqual([...rule["update-types"]].sort(), ALL_UPDATE_TYPES);
  }
});
