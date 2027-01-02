/** O_APPEND writes are atomic only up to PIPE_BUF (~4 KB), so appendLine caps rows at 4000 bytes or rows tear. */

import { createHash, randomUUID } from "node:crypto";
import { appendFile, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import {
  PRIVATE_FILE_MODE,
  ensurePrivateDir,
  tightenDirFilesOnce,
  writePrivateFile,
} from "./fs-store.mjs";

const MAX_LINE_BYTES = 4000;
const DEFAULT_ROTATE_BYTES = 10 * 1024 * 1024;
const DEFAULT_ROTATE_AGE_MS = 60 * 60 * 1000;
const ROW_BUDGET_BYTES =
  MAX_LINE_BYTES -
  Buffer.byteLength(
    JSON.stringify({
      client_row_id: "00000000-0000-4000-8000-000000000000",
      _seq: Number.MAX_SAFE_INTEGER,
      _enqueuedAt: Number.MAX_SAFE_INTEGER,
    })
  );

export const loginTag = (backend, apiKey) =>
  createHash("sha256").update(`${backend}\n${apiKey}`).digest("hex").slice(0, 16);

export const LOGIN_TAG = /^[0-9a-f]{16}$/;

const MAX_POLICY_BYTES = 1500;

const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");

// What a field that is too long becomes. The plugin's own records on the input stay whole.
const CUT = {
  input: ({ armoriq_policy, armoriq_plan }, originalBytes, preview) => ({
    truncated: true,
    originalBytes,
    preview,
    ...(armoriq_policy && jsonBytes(armoriq_policy) <= MAX_POLICY_BYTES && { armoriq_policy }),
    ...(armoriq_plan && { armoriq_plan }),
  }),
  output: (_output, originalBytes, preview) => ({ truncated: true, originalBytes, preview }),
  error_message: (_text, originalBytes, preview) => `${preview} [cut, ${originalBytes} bytes]`,
  would_be_reason: (_text, originalBytes, preview) => `${preview} [cut, ${originalBytes} bytes]`,
};

function truncateField(row, field) {
  const value = row[field];
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const originalBytes = Buffer.byteLength(text, "utf8");
  let keep = text.length;
  for (;;) {
    const preview = text.slice(0, keep).toWellFormed();
    const next = { ...row, [field]: CUT[field](value, originalBytes, preview) };
    const excess = jsonBytes(next) - ROW_BUDGET_BYTES;
    if (excess <= 0 || keep === 0) return next;
    const bytesPerCharacter = Buffer.byteLength(JSON.stringify(preview), "utf8") / keep;
    keep = Math.max(0, keep - Math.ceil(excess / bytesPerCharacter));
  }
}

export function fitAuditRow(row) {
  const largestFirst = Object.keys(CUT)
    .filter((field) => row[field] != null)
    .sort((a, b) => jsonBytes(row[b]) - jsonBytes(row[a]));
  let fitted = row;
  for (const field of largestFirst) {
    if (jsonBytes(fitted) <= ROW_BUDGET_BYTES) return fitted;
    const shrunk = truncateField(fitted, field);
    if (jsonBytes(shrunk) < jsonBytes(fitted)) fitted = shrunk;
  }
  const bytes = jsonBytes(fitted);
  if (bytes > ROW_BUDGET_BYTES) {
    throw new Error(`${row.tool} row is ${bytes} bytes after truncation, cap is ${MAX_LINE_BYTES}`);
  }
  return fitted;
}

export function createAuditWal(opts) {
  const dir = path.join(opts.dataDir, "audit", opts.login);
  const currentPath = path.join(dir, "current.jsonl");
  const offsetPath = path.join(dir, "shipped.offset");
  const archiveDir = path.join(dir, "archive");
  const rotateBytes = opts.rotateBytes ?? DEFAULT_ROTATE_BYTES;
  const rotateAgeMs = opts.rotateAgeMs ?? DEFAULT_ROTATE_AGE_MS;

  let ensured = false;
  async function ensureDirs() {
    if (ensured) return;
    await ensurePrivateDir(opts.dataDir);
    await ensurePrivateDir(path.dirname(dir));
    await ensurePrivateDir(dir);
    await ensurePrivateDir(archiveDir);
    await tightenDirFilesOnce(dir);
    await tightenDirFilesOnce(archiveDir);
    ensured = true;
  }

  let seqCounter = 0;

  async function appendLine(row) {
    // conmap drops a row whose client_row_id it already has, so a batch sent twice writes once.
    const enriched = {
      client_row_id: randomUUID(),
      ...row,
      _seq: ++seqCounter,
      _enqueuedAt: Date.now(),
    };
    await ensureDirs();
    const json = JSON.stringify(enriched);
    if (Buffer.byteLength(json, "utf8") > MAX_LINE_BYTES) {
      throw new Error(
        `audit row too large (${Buffer.byteLength(json, "utf8")} bytes); cap is ${MAX_LINE_BYTES}`
      );
    }
    await appendFile(currentPath, `${json}\n`, { encoding: "utf8", mode: PRIVATE_FILE_MODE });
  }

  async function readShippedOffset() {
    try {
      const raw = await readFile(offsetPath, "utf8");
      const n = Number.parseInt(raw.trim(), 10);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    } catch (err) {
      if (err && err.code === "ENOENT") return 0;
      throw err;
    }
  }

  async function writeShippedOffset(offset) {
    await ensureDirs();
    await writePrivateFile(offsetPath, String(offset));
  }

  async function readBatch(maxRows = 100) {
    await ensureDirs();
    if (!existsSync(currentPath)) return { rows: [], endOffset: 0 };

    const offset = await readShippedOffset();
    const fh = await open(currentPath, "r");
    try {
      const st = await fh.stat();
      if (offset >= st.size) return { rows: [], endOffset: offset };
      const length = st.size - offset;
      const buf = Buffer.alloc(length);
      await fh.read(buf, 0, length, offset);

      const rows = [];
      let pos = 0;
      let lineEnd;
      while (rows.length < maxRows && (lineEnd = buf.indexOf(0x0a, pos)) !== -1) {
        const line = buf.slice(pos, lineEnd).toString("utf8");
        if (line.length > 0) {
          try {
            rows.push(JSON.parse(line));
          } catch (err) {
            process.stderr.write(
              `[audit-wal] skipping malformed line at offset ${offset + pos}: ${err?.message ?? err}\n`
            );
          }
        }
        pos = lineEnd + 1;
      }

      rows.sort(compareForOrder);
      const stripped = rows.map((row) => {
        const rest = { ...row };
        delete rest._seq;
        delete rest._enqueuedAt;
        return rest;
      });
      return { rows: stripped, endOffset: offset + pos };
    } finally {
      await fh.close();
    }
  }

  function compareForOrder(a, b) {
    const aSeq = typeof a?._seq === "number" ? a._seq : null;
    const bSeq = typeof b?._seq === "number" ? b._seq : null;
    if (aSeq !== null && bSeq !== null) return aSeq - bSeq;
    const aTs = typeof a?._enqueuedAt === "number" ? a._enqueuedAt : 0;
    const bTs = typeof b?._enqueuedAt === "number" ? b._enqueuedAt : 0;
    if (aTs !== bTs) return aTs - bTs;
    const aEx = typeof a?.executed_at === "string" ? a.executed_at : "";
    const bEx = typeof b?.executed_at === "string" ? b.executed_at : "";
    if (aEx < bEx) return -1;
    if (aEx > bEx) return 1;
    return 0;
  }

  async function advanceOffset(newOffset) {
    if (typeof newOffset !== "number" || newOffset < 0) {
      throw new Error(`invalid offset: ${newOffset}`);
    }
    await writeShippedOffset(newOffset);
    await rotateIfNeeded();
  }

  async function rotateIfNeeded() {
    if (!existsSync(currentPath)) return;
    const st = await stat(currentPath);
    const offset = await readShippedOffset();
    const fullyShipped = offset >= st.size;
    const tooBig = st.size >= rotateBytes;
    const tooOld = Date.now() - st.mtimeMs >= rotateAgeMs;
    if (!fullyShipped) return;
    if (!tooBig && !tooOld) return;

    await ensureDirs();
    const ts = new Date().toISOString().slice(0, 10);
    let seq = 1;
    let archivePath;
    do {
      archivePath = path.join(archiveDir, `${ts}-${String(seq).padStart(3, "0")}.jsonl`);
      seq += 1;
    } while (existsSync(archivePath));
    await rename(currentPath, archivePath);
    await writeShippedOffset(0);
  }

  async function pruneArchive(keep = 5) {
    if (!existsSync(archiveDir)) return [];
    const entries = readdirSync(archiveDir)
      .filter((file) => file.endsWith(".jsonl"))
      .map((file) => ({ name: file, mtime: statSync(path.join(archiveDir, file)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    const deleted = [];
    for (const entry of entries.slice(keep)) {
      try {
        await unlink(path.join(archiveDir, entry.name));
        deleted.push(entry.name);
      } catch (err) {
        process.stderr.write(
          `[audit-wal] failed to delete ${entry.name}: ${err?.message ?? err}\n`
        );
      }
    }
    return deleted;
  }

  async function pendingBytes() {
    if (!existsSync(currentPath)) return 0;
    const st = await stat(currentPath);
    const offset = await readShippedOffset();
    return Math.max(0, st.size - offset);
  }

  return {
    appendLine,
    readBatch,
    advanceOffset,
    rotateIfNeeded,
    pruneArchive,
    pendingBytes,
    readShippedOffset,
    _paths: { currentPath, offsetPath, archiveDir },
  };
}
