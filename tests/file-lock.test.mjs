import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { tryFileLock } from "../scripts/lib/fs-store.mjs";

const lockIn = () => path.join(mkdtempSync(path.join(tmpdir(), "file-lock-")), "runtime.json.lock");

// regression: #626
test("a lock file another process has created but not yet written is held, not stale", async () => {
  const lock = lockIn();
  writeFileSync(lock, "");
  assert.equal(await tryFileLock(lock), null);
});

// regression: #626
test("releasing a lock leaves alone a lock another process took after it", async () => {
  const lock = lockIn();
  const release = await tryFileLock(lock);
  unlinkSync(lock);
  writeFileSync(lock, String(process.ppid));
  await release();
  assert.equal(existsSync(lock) && readFileSync(lock, "utf8"), String(process.ppid));
});
