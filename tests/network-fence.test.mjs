import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const oxlint = path.join(repoRoot, "node_modules", ".bin", "oxlint");
const fence = path.join(repoRoot, "scripts", "network-fence.mjs");

const SPELLINGS = [
  'import a1 from "http2";',
  'import a2 from "tls";',
  'import a3 from "net";',
  'import a4 from "node:net";',
  'import a5 from "dgram";',
  'import a6 from "node:dgram";',
  'import a7 from "node:https";',
  'const a8 = await import("node:net");',
  'const a9 = createRequire(import.meta.url)("node:https");',
  'const a10 = load("https") ?? require("https");',
  'const load = createRequire(import.meta.url); const a11 = load("node:https");',
  'const a12 = createRequire(new URL(import.meta.url))("node:https");',
  "const a13 = await import(`node:https`);",
  'const a14 = process.getBuiltinModule("node:https");',
];

function flaggedLines(file, root) {
  const lint = spawnSync(oxlint, ["-c", ".oxlintrc.json", "-f", "json", "scripts"], {
    cwd: root,
    encoding: "utf8",
  });
  const lines = new Set(
    JSON.parse(lint.stdout)
      .diagnostics.filter((d) => d.code === "eslint(no-restricted-imports)")
      .flatMap((d) => d.labels.map((l) => l.span.line))
  );
  const fenced = spawnSync(process.execPath, [fence, path.join(root, "scripts")], {
    encoding: "utf8",
  });
  for (const [, line] of fenced.stderr.matchAll(new RegExp(`${file}:(\\d+):`, "g")))
    lines.add(Number(line));
  return lines;
}

function tree(relative, lines) {
  const root = mkdtempSync(path.join(tmpdir(), "network-fence-"));
  const config = JSON.parse(readFileSync(path.join(repoRoot, ".oxlintrc.json"), "utf8"));
  delete config.$schema;
  writeFileSync(path.join(root, ".oxlintrc.json"), JSON.stringify(config));
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, lines.join("\n"));
  return { root, file };
}

// regression: #624
test("every spelling of a network module under scripts/ trips the lint fence", () => {
  const { root, file } = tree("scripts/lib/probe.mjs", SPELLINGS);
  const flagged = flaggedLines(file, root);
  const missed = SPELLINGS.filter((_, i) => !flagged.has(i + 1));
  assert.deepEqual(missed, []);
});

// regression: #624
test("the daemon and its client may use a unix socket and nothing else", () => {
  for (const relative of ["scripts/daemon.mjs", "scripts/lib/daemon-client.mjs"]) {
    const { root, file } = tree(relative, ['import a from "node:net";', 'import b from "tls";']);
    assert.deepEqual([...flaggedLines(file, root)], [2], relative);
  }
});
