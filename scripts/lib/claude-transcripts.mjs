// Claude Code transcript readers, moved in from @armoriq/sdk 0.8.24 (session_transcripts.ts,
// session_snapshot.ts, token_usage.ts, session_title.ts, turn_latency.ts). SDK 1.x carries only
// what every plugin shares; these read Claude Code's own files.
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
} from "node:fs";
import path from "node:path";

export function jsonLines(file) {
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return raw.split("\n").flatMap((line) => {
    try {
      return line.trim() ? [JSON.parse(line)] : [];
    } catch {
      return [];
    }
  });
}

/** The main transcript, then its subagent transcripts in name order; workflow journals are not transcripts. */
export function sessionTranscriptPaths(mainTranscriptPath) {
  const sessionDir = path.join(
    path.dirname(mainTranscriptPath),
    path.basename(mainTranscriptPath, ".jsonl"),
    "subagents"
  );
  const nested = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".jsonl") && !isWorkflowJournal(path.relative(sessionDir, full)))
        nested.push(full);
    }
  };
  walk(sessionDir);
  return [mainTranscriptPath, ...nested];
}

function isWorkflowJournal(relativePath) {
  const parts = relativePath.split(path.sep);
  return parts[0] === "workflows" && parts.at(-1) === "journal.jsonl";
}

// A timestamp with no offset is UTC, so every machine files a message under the same hour.
function utcMs(timestamp) {
  if (typeof timestamp !== "string" || !timestamp) return undefined;
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(timestamp.trim());
  const ms = Date.parse(hasZone || !timestamp.includes("T") ? timestamp : `${timestamp}Z`);
  return Number.isNaN(ms) ? undefined : ms;
}

const hourKey = (d) => d.toISOString().slice(0, 13);

function tokenCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

const firstObject = (...values) =>
  values.find((v) => v !== null && typeof v === "object" && Object.keys(v).length > 0);

const emptyEntry = (model) => ({
  model,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
});

function addToModels(models, line) {
  const entry = models.get(line.model) ?? emptyEntry(line.model);
  entry.inputTokens += line.inputTokens;
  entry.outputTokens += line.outputTokens;
  entry.cacheReadTokens += line.cacheReadTokens;
  entry.cacheWriteTokens += line.cacheWriteTokens;
  models.set(line.model, entry);
}

function noteTime(acc, ms) {
  if (ms !== undefined) acc.earliestMs = Math.min(acc.earliestMs ?? ms, ms);
  return ms;
}

const rejected = (acc, lineMs) => lineMs !== undefined && acc.include?.(lineMs) === false;
const heldUndated = (acc, lineMs) => acc.include !== undefined && lineMs === undefined;

// A rejected line never reaches `seen`. A line with no time yet in its file is judged at the end,
// by the session's earliest time.
function admit(acc, key, lineMs) {
  if (rejected(acc, lineMs)) return false;
  if (!key) return true;
  if (acc.seen.has(key)) return false;
  if (heldUndated(acc, lineMs)) return !acc.undated?.has(key);
  acc.seen.add(key);
  return true;
}

function record(acc, key, lineMs, hour, line) {
  if (key && heldUndated(acc, lineMs)) {
    (acc.undated ??= new Map()).set(key, line);
    return;
  }
  if (key) acc.calls?.set(key, { ...line, key, timestampMs: lineMs });
  const bucket = hour ?? "";
  const models = acc.byHour.get(bucket) ?? new Map();
  addToModels(models, line);
  acc.byHour.set(bucket, models);
}

function accumulateText(raw, acc) {
  let lastMs;
  for (const text of raw.split("\n")) {
    const trimmed = text.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (acc.skipLine?.(obj)) continue;
    if (!acc.repo && typeof obj?.cwd === "string" && obj.cwd) acc.repo = obj.cwd;
    lastMs = noteTime(acc, utcMs(obj?.timestamp)) ?? lastMs;
    const hour = lastMs === undefined ? undefined : hourKey(new Date(lastMs));
    const msg = firstObject(obj?.message, obj?.payload) ?? obj;
    const usage = msg?.usage ?? obj?.usage;
    const model =
      typeof msg?.model === "string" ? msg.model : typeof obj?.model === "string" ? obj.model : "";
    if (!usage || !model || model === "<synthetic>") continue;
    // Claude Code writes one line per content block, each repeating the message's usage, and a
    // forked session copies earlier messages into its own file. Count each message once.
    const messageId = typeof msg?.id === "string" ? msg.id : "";
    const key = messageId
      ? `${messageId}:${typeof obj?.requestId === "string" ? obj.requestId : ""}`
      : null;
    if (!admit(acc, key, lastMs)) continue;
    const line = {
      model,
      inputTokens: tokenCount(usage.input_tokens ?? usage.prompt_tokens),
      outputTokens: tokenCount(usage.output_tokens ?? usage.completion_tokens),
      cacheReadTokens: tokenCount(
        usage.cache_read_input_tokens ?? usage.prompt_tokens_details?.cached_tokens
      ),
      cacheWriteTokens: tokenCount(usage.cache_creation_input_tokens),
    };
    if (line.inputTokens + line.outputTokens + line.cacheReadTokens + line.cacheWriteTokens === 0)
      continue;
    record(acc, key, lastMs, hour, line);
  }
}

function takeUndated(acc) {
  const undated = acc.byHour.get("") ?? new Map();
  acc.byHour.delete("");
  if (acc.include?.(acc.earliestMs ?? Date.now()) === false) return undefined;
  for (const [key, line] of acc.undated ?? []) {
    if (acc.seen.has(key)) continue;
    acc.seen.add(key);
    addToModels(undated, line);
    acc.calls?.set(key, { ...line, key, timestampMs: acc.earliestMs });
  }
  return undated.size ? undated : undefined;
}

function finishUsage(acc) {
  // Lines before the first timestamp belong to the first dated hour.
  const undated = takeUndated(acc);
  const keys = [...acc.byHour.keys()].sort();
  if (undated) {
    const target = keys[0] ?? hourKey(new Date());
    const models = acc.byHour.get(target) ?? new Map();
    for (const e of undated.values()) addToModels(models, e);
    acc.byHour.set(target, models);
  }
  const hours = [...acc.byHour.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, models]) => ({
      usageDate: key.slice(0, 10),
      usageHour: Number(key.slice(11, 13)),
      entries: [...models.values()],
    }));
  return acc.repo ? { hours, repo: acc.repo } : { hours };
}

const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const NEWLINE = 0x0a;

const isCopiedLine = (line, sessionId) =>
  Boolean(line?.forkedFrom) ||
  (typeof line?.sessionId === "string" && line.sessionId !== sessionId);

function openProblem(file, code) {
  const reason = code === "ENOENT" ? "missing" : code === "ELOOP" ? "not_regular" : "unreadable";
  return { path: file, reason };
}

// Reads up to the last complete line, so a line Claude Code is still writing is left for later.
function readComplete(fd, size) {
  const buf = Buffer.alloc(size);
  let read = 0;
  while (read < size) {
    const n = readSync(fd, buf, read, size - read, read);
    if (n === 0) break;
    read += n;
  }
  const bytes = buf.lastIndexOf(NEWLINE, read - 1) + 1;
  return { text: buf.toString("utf8", 0, bytes), bytes };
}

function readBounded(file) {
  let fd;
  try {
    fd = openSync(file, OPEN_FLAGS);
  } catch (e) {
    return { problem: openProblem(file, e?.code) };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { problem: { path: file, reason: "not_regular" } };
    const { text, bytes } = readComplete(fd, stat.size);
    return { text, source: { path: file, bytes, size: stat.size, mtimeMs: stat.mtimeMs } };
  } catch {
    return { problem: { path: file, reason: "unreadable" } };
  } finally {
    closeSync(fd);
  }
}

/**
 * A session's usage by UTC hour across its main and subagent transcripts, with the files read
 * and any that could not be. `seen` (filled in place) counts a message copied between sessions
 * once; `include` keeps only the lines whose time it accepts.
 */
export function snapshotSessionUsage(mainTranscriptPath, { sessionId, seen, include }) {
  const acc = { byHour: new Map(), seen: seen ?? new Set(), include };
  const sources = [];
  const problems = [];
  sessionTranscriptPaths(mainTranscriptPath).forEach((file, index) => {
    const read = readBounded(file);
    if ("problem" in read) {
      problems.push(read.problem);
      return;
    }
    sources.push(read.source);
    acc.skipLine = index === 0 ? (line) => isCopiedLine(line, sessionId) : undefined;
    accumulateText(read.text, acc);
  });
  return { ...finishUsage(acc), sources, problems };
}

/** A session's usage per assistant message, main and subagent transcripts together, in time order. */
export function sessionUsageCalls(mainTranscriptPath, { seen, include } = {}) {
  const acc = { byHour: new Map(), seen: seen ?? new Set(), include, calls: new Map() };
  for (const file of sessionTranscriptPaths(mainTranscriptPath)) {
    let raw;
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    accumulateText(raw, acc);
  }
  finishUsage(acc);
  return [...acc.calls.values()]
    .map((call) => ({ ...call, timestampMs: call.timestampMs ?? acc.earliestMs }))
    .sort((a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0));
}

const nonEmpty = (value) => typeof value === "string" && value.trim() !== "";

/** The session's last /rename title. */
export function claudeSessionTitle(transcriptPath) {
  const line = jsonLines(transcriptPath)
    .filter((l) => l?.type === "custom-title" && nonEmpty(l.customTitle))
    .pop();
  if (!line) return undefined;
  return {
    title: line.customTitle.trim(),
    titleSource: "claude-custom-title",
    ...(nonEmpty(line.timestamp) ? { titleUpdatedAt: line.timestamp } : {}),
  };
}

const nonNegative = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Turn durations Claude Code wrote itself (`system`/`turn_duration` lines), main thread only. */
export function claudeTurnLatencies(transcriptPath) {
  const samples = [];
  for (const line of jsonLines(transcriptPath)) {
    if (line?.type !== "system" || line.subtype !== "turn_duration" || line.isSidechain) continue;
    const endMs = Date.parse(line.timestamp);
    if (!nonNegative(line.durationMs) || !Number.isFinite(endMs)) continue;
    samples.push({
      turnId: typeof line.uuid === "string" ? line.uuid : String(endMs),
      startedAtMs: endMs - line.durationMs,
      durationMs: Math.round(line.durationMs),
    });
  }
  return samples;
}
