import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const installed = ["@armoriq/sdk", "@armoriq/policy-ir", "zod", "@modelcontextprotocol/sdk"];

function pluginDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "bootstrap-deps-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "scripts"));
  cpSync(path.join(repo, "scripts", "bootstrap.mjs"), path.join(dir, "scripts", "bootstrap.mjs"));
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "armorclaude", version: "0.2.25" })
  );
  writeFileSync(
    path.join(dir, "package-lock.json"),
    JSON.stringify({ packages: { "node_modules/@armoriq/sdk": { version: "0.8.24" } } })
  );
  for (const name of installed) {
    mkdirSync(path.join(dir, "node_modules", name), { recursive: true });
    writeFileSync(path.join(dir, "node_modules", name, "package.json"), "{}");
  }
  writeFileSync(path.join(dir, "node_modules", ".armorclaude-installed"), "0.2.25");
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, "npm"),
    `#!/bin/sh\necho "$@" >> "${path.join(dir, "npm-calls.log")}"\n`
  );
  chmodSync(path.join(bin, "npm"), 0o755);
  const warm = () =>
    execFileSync(process.execPath, [path.join(dir, "scripts", "bootstrap.mjs"), "warm"], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      stdio: "ignore",
    });
  const npmCalls = () => {
    try {
      return readFileSync(path.join(dir, "npm-calls.log"), "utf8").trim().split("\n").length;
    } catch {
      return 0;
    }
  };
  return { dir, warm, npmCalls };
}

// regression: #422
test("bootstrap reinstalls when the lockfile changes at the same plugin version, and only then", (t) => {
  const { dir, warm, npmCalls } = pluginDir(t);
  warm();
  assert.equal(npmCalls(), 1, "an install marked only with the version reinstalls once");
  warm();
  assert.equal(npmCalls(), 1, "an unchanged lockfile does not reinstall");
  writeFileSync(
    path.join(dir, "package-lock.json"),
    JSON.stringify({ packages: { "node_modules/@armoriq/sdk": { version: "1.1.1" } } })
  );
  warm();
  assert.equal(npmCalls(), 2, "a new lockfile at the same version reinstalls");
});
