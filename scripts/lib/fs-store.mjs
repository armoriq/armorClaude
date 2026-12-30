import {
  chmod,
  link,
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  statSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export async function readJson(filePath, fallbackValue) {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return fallbackValue;
    }
    if (error instanceof SyntaxError) {
      return fallbackValue;
    }
    throw error;
  }
}

export const PRIVATE_FILE_MODE = 0o600;
const PRIVATE_DIR_MODE = 0o700;

const isOwnedAndShared = (st) => (st.mode & 0o077) !== 0 && st.uid === process.getuid?.();

export async function ensurePrivateDir(dir) {
  await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  if (isOwnedAndShared(await stat(dir))) await chmod(dir, PRIVATE_DIR_MODE);
}

export function ensurePrivateDirSync(dir) {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  if (isOwnedAndShared(statSync(dir))) chmodSync(dir, PRIVATE_DIR_MODE);
}

const tightenedDirs = new Set();

export async function tightenDirFilesOnce(dir) {
  if (tightenedDirs.has(dir)) return;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isFile() && isOwnedAndShared(await stat(file))) await chmod(file, PRIVATE_FILE_MODE);
  }
  tightenedDirs.add(dir);
}

// Atomic write: write to a sibling tmp file then rename into place. Prevents
// partial/torn JSON when two hooks (PreToolUse + PostToolUse) race or when the
// process is killed mid-write.
export async function writePrivateFile(filePath, text) {
  await mkdir(path.dirname(filePath), { recursive: true, mode: PRIVATE_DIR_MODE });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  try {
    await writeFile(tmpPath, text, { encoding: "utf8", mode: PRIVATE_FILE_MODE, flag: "wx" });
    await rename(tmpPath, filePath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

export async function writeJson(filePath, value) {
  await writePrivateFile(filePath, JSON.stringify(value, null, 2));
}

export function openPrivateSync(filePath, flags) {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: PRIVATE_DIR_MODE });
  const fd = openSync(filePath, flags, PRIVATE_FILE_MODE);
  try {
    if (isOwnedAndShared(fstatSync(fd))) fchmodSync(fd, PRIVATE_FILE_MODE);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  return fd;
}

function writeAllSync(filePath, flags, data) {
  const fd = openPrivateSync(filePath, flags);
  try {
    writeSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

export const writePrivateFileSync = (filePath, data) => writeAllSync(filePath, "w", data);

export const appendPrivateFileSync = (filePath, data) => writeAllSync(filePath, "a", data);

const LOCK_WAIT_MS = 5_000;

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function lockIdentity(filePath) {
  try {
    const [st, owner] = await Promise.all([stat(filePath), readFile(filePath, "utf8")]);
    return `${st.ino}:${owner.trim()}`;
  } catch {
    return null;
  }
}

const YOUNG_LOCK_MS = 1_000;

const NO_HARD_LINKS = new Set(["ENOTSUP", "EOPNOTSUPP", "EPERM", "ENOSYS", "EXDEV"]);

async function placeLock(draft, lockPath) {
  try {
    await link(draft, lockPath);
  } catch (err) {
    if (!NO_HARD_LINKS.has(err?.code)) throw err;
    await writeFile(lockPath, String(process.pid), { flag: "wx", mode: PRIVATE_FILE_MODE });
  }
}

export async function tryFileLock(lockPath) {
  await ensurePrivateDir(path.dirname(lockPath));
  const draft = `${lockPath}.${process.pid}.${randomUUID()}`;
  await writeFile(draft, String(process.pid), { flag: "wx", mode: PRIVATE_FILE_MODE });
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await placeLock(draft, lockPath);
        const ours = await lockIdentity(lockPath);
        return async () => {
          if (ours !== null && (await lockIdentity(lockPath)) === ours)
            await unlink(lockPath).catch(() => {});
        };
      } catch (err) {
        if (err?.code !== "EEXIST") throw err;
        const held = await stat(lockPath).catch(() => null);
        if (!held) continue;
        const raw = (await readFile(lockPath, "utf8").catch(() => "")).trim();
        const owner = Number(raw);
        if (owner ? isAlive(owner) : Date.now() - held.mtimeMs < YOUNG_LOCK_MS) return null;
        if ((await lockIdentity(lockPath)) === `${held.ino}:${raw}`)
          await unlink(lockPath).catch(() => {});
      }
    }
    return null;
  } finally {
    await unlink(draft).catch(() => {});
  }
}

export async function withFileLock(lockPath, fn, waitMs = LOCK_WAIT_MS) {
  const until = Date.now() + waitMs;
  let release = await tryFileLock(lockPath);
  while (!release) {
    if (Date.now() > until) throw new Error(`${lockPath} is held by another process`);
    await sleep(25);
    release = await tryFileLock(lockPath);
  }
  try {
    return await fn();
  } finally {
    await release();
  }
}
