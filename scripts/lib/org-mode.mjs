import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { ensurePrivateDir, writePrivateFile } from "./fs-store.mjs";

const ORG_MODES = new Set(["shadow", "enforce"]);

const modeFile = (dataDir) => path.join(dataDir, "org-mode.json");
const missFile = (dataDir) => path.join(dataDir, "org-mode-miss.json");
const MODE_RETRY_MS = 60_000;

function savedOrg(dataDir) {
  try {
    return JSON.parse(readFileSync(modeFile(dataDir), "utf8"));
  } catch {
    return {};
  }
}

function cachedOrg(dataDir, login) {
  const saved = savedOrg(dataDir);
  if (saved.login && login !== undefined && saved.login !== login)
    return { mode: null, notices: false };
  return { mode: ORG_MODES.has(saved.mode) ? saved.mode : null, notices: saved.notices === true };
}

const cachedOrgMode = (dataDir, login) => cachedOrg(dataDir, login).mode;

export function orgModeCachedFor(dataDir, login) {
  const saved = savedOrg(dataDir);
  return Boolean(login) && saved.login === login && ORG_MODES.has(saved.mode);
}

export const orgModeForced = (env = process.env) => env.ARMORIQ_ORG_MODE?.trim() === "enforce";

export function orgMonitorFor(dataDir, env = process.env, login) {
  if (orgModeForced(env)) return false;
  return cachedOrgMode(dataDir, login) === "shadow";
}

export const orgModeUnknownFor = (dataDir, env = process.env, login) =>
  !orgModeForced(env) && cachedOrgMode(dataDir, login) === null;

/** Monitor that also tells the user in the chat what Enforce would have done. */
export const orgMonitorNoticesFor = (dataDir, env = process.env, login) =>
  orgMonitorFor(dataDir, env, login) && cachedOrg(dataDir, login).notices;

/** A session start fetches the org's mode after its config was read, and applies it at once. */
export function monitorAfterFetch(config) {
  const fetched = cachedOrgMode(config.dataDir, config.orgModeLogin);
  if (config.unconfigured || config.orgModeForced || !fetched) return Boolean(config.orgMonitor);
  return fetched !== "enforce";
}

/** The last failed pull of this login's mode: when, and whether ArmorIQ could not be reached. */
export function orgModeMissFor(dataDir, login) {
  try {
    const miss = JSON.parse(readFileSync(missFile(dataDir), "utf8"));
    return miss.login === login
      ? { at: Date.parse(miss.at), unreached: miss.unreached === true }
      : null;
  } catch {
    return null;
  }
}

export function orgModeRetryDue(miss, now = Date.now()) {
  const age = now - (miss?.at ?? Number.NaN);
  return !(age >= 0 && age < MODE_RETRY_MS);
}

export const saveOrgModeMiss = (dataDir, login, unreached) =>
  writePrivateFile(
    missFile(dataDir),
    JSON.stringify({ login, unreached: unreached === true, at: new Date().toISOString() })
  );

export async function saveOrgMode(dataDir, mode, notices = false, login) {
  if (!ORG_MODES.has(mode)) return;
  const at = new Date().toISOString();
  await writePrivateFile(
    modeFile(dataDir),
    JSON.stringify({ mode, notices: notices === true, ...(login ? { login } : {}), at })
  );
}

const hash = (value) => createHash("sha256").update(String(value)).digest("hex").slice(0, 32);
const sessionDir = (dataDir, sessionId) => path.join(dataDir, "would-be", hash(sessionId));

function callKey(input) {
  if (typeof input.tool_use_id === "string" && input.tool_use_id) return input.tool_use_id;
  return `${input.tool_name ?? ""}`;
}

const verdictFile = (dataDir, input) =>
  path.join(sessionDir(dataDir, input.session_id ?? ""), `${hash(callKey(input))}.json`);

export async function rememberWouldBe(dataDir, input, verdict) {
  await ensurePrivateDir(sessionDir(dataDir, input.session_id ?? ""));
  await writePrivateFile(verdictFile(dataDir, input), JSON.stringify(verdict));
}

export async function takeWouldBe(dataDir, input) {
  const file = verdictFile(dataDir, input);
  try {
    const verdict = JSON.parse(await readFile(file, "utf8"));
    await rm(file, { force: true });
    return verdict;
  } catch {
    return null;
  }
}

/** A call the user refused in Claude Code's own prompt never reaches PostToolUse. */
export async function dropWouldBe(dataDir, sessionId) {
  await rm(sessionDir(dataDir, sessionId), { recursive: true, force: true });
}
