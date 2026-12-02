import { createRequire } from "node:module";
import { homedir } from "node:os";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { claudeConfigDir } from "./claude-paths.mjs";
import { parseBoolean } from "./common.mjs";
import { signedOut } from "./backend-posture.mjs";
import {
  orgModeForced,
  orgModeUnknownFor,
  orgMonitorFor,
  orgMonitorNoticesFor,
} from "./org-mode.mjs";
import { sdkModule } from "./sdk.mjs";
import { pingEnabled, reminderEnabled } from "./reach.mjs";

const PRODUCT = "armorclaude";
const DEV_PLUGIN_DATA = `${PRODUCT}-dev-armoriq`;
const STAGING_BACKEND = "https://staging-api.armoriq.ai";
// The dev installer signs in to staging with the armoriq-dev CLI from @armoriq/sdk-dev.
const DEV_CLI = "armoriq-dev";
const PLUGIN_VERSION = createRequire(import.meta.url)("../../package.json").version;

function clientIdentity(dataDir) {
  const product = path.basename(dataDir) === DEV_PLUGIN_DATA ? `${PRODUCT}-dev` : PRODUCT;
  return { product, version: PLUGIN_VERSION };
}

let cachedLoginCommand;

export function declaredCli({ name, bin }) {
  const clis = bin !== null && typeof bin === "object" ? Object.keys(bin) : [];
  if (clis.length !== 1)
    throw new Error(`${name} must declare exactly one CLI in its package.json bin`);
  return clis[0];
}

// Name the backend this plugin reads its key from, so the login lands where
// the plugin looks for it.
export function loginCommand(backend) {
  if (!cachedLoginCommand) {
    const sdkPackage = createRequire(import.meta.url)("@armoriq/sdk/package.json");
    cachedLoginCommand = `${declaredCli(sdkPackage)} login --product ${PRODUCT}`;
  }
  if (!backend) return cachedLoginCommand;
  const command =
    backend === STAGING_BACKEND ? cachedLoginCommand.replace(/^\S+/, DEV_CLI) : cachedLoginCommand;
  return `${command} --backend ${backend}`;
}

export function statusCommand() {
  return `${loginCommand().split(" ")[0]} status`;
}

export const notSignedIn = (backend) =>
  `No ArmorClaude login for ${backend}. Run: ${loginCommand(backend)}`;

/**
 * Read a config value from CLAUDE_PLUGIN_OPTION_* (injected by Claude Code
 * plugin userConfig), falling back to the legacy ARMORCLAUDE_* env var.
 */
function pluginOpt(env, pluginKey, legacyKey) {
  const pluginVal = env[`CLAUDE_PLUGIN_OPTION_${pluginKey}`]?.trim();
  if (pluginVal) return pluginVal;
  if (legacyKey) return env[legacyKey]?.trim() || "";
  return "";
}

export const REQUEST_CONFIG_KEYS = [
  "armoriqEnv",
  "apiKey",
  "orgId",
  "userId",
  "loggedInAt",
  "loginHistory",
  "hadUnusableKey",
  "backendEndpoint",
  "observabilityEnabled",
  "observabilityEndpoint",
  "observabilityProduct",
  "usageSyncEnabled",
  "auditEnabled",
  "csrgVerifyEnabled",
  "cryptoPolicyEnabled",
  "signedOut",
  "orgMonitor",
  "orgMonitorNotices",
  "orgModeForced",
  "orgModeUnknown",
];

const USABLE_KEY = /^ak_(test|live|claw)_/;

export function loginEnforcement(apiKey, localMock, orgMonitor = false, orgModeUnknown = false) {
  const connected = localMock || USABLE_KEY.test(apiKey);
  return {
    mode: connected ? "enforce" : "monitor",
    intentRequired: connected && !orgMonitor,
    unconfigured: !connected,
    orgMonitor: connected && orgMonitor,
    orgModeUnknown: connected && orgModeUnknown,
  };
}

function normalizeArmoriqEnv(value) {
  const normalized = String(value || "")
    .trim()
    .toLowerCase();
  if (["production", "prod"].includes(normalized)) return "production";
  if (["staging", "stage"].includes(normalized)) return "staging";
  if (["development", "dev", "local", "test"].includes(normalized)) return "local";
  return "";
}

/**
 * The key and org come only from the armorclaude profile `armoriq login` saved for
 * the backend. ARMORIQ_ENV picks the backend: production/prod, staging/stage, or
 * development/local/test; unset, armorclaude-dev uses staging and armorclaude production.
 */
export function loadConfig(env = process.env) {
  // ── Paths ──
  const dataDir =
    env.CLAUDE_PLUGIN_DATA?.trim() ||
    env.ARMORCLAUDE_DATA_DIR?.trim() ||
    path.join(claudeConfigDir(env), "armorclaude");
  const policyFile = env.ARMORCLAUDE_POLICY_FILE?.trim() || path.join(dataDir, "policy.json");
  const runtimeFile = env.ARMORCLAUDE_RUNTIME_FILE?.trim() || path.join(dataDir, "runtime.json");

  // ── Endpoints ──
  // Local mock mode: enabled by env var OR presence of ~/.armoriq/local-mode file.
  // File-based flag avoids shell env var gymnastics on Windows.
  // Delete ~/.armoriq/local-mode to restore production mode.
  const localModeFile = path.join(homedir(), ".armoriq", "local-mode");
  const requestedEnv =
    normalizeArmoriqEnv(env.ARMORIQ_ENV) ||
    (path.basename(dataDir) === DEV_PLUGIN_DATA ? "staging" : "production");
  const localMock =
    parseBoolean(env.ARMORIQ_LOCAL_MOCK, false) ||
    existsSync(localModeFile) ||
    requestedEnv === "local";
  const activeEnv = localMock ? "local" : requestedEnv;
  const backendEndpoint =
    activeEnv === "local"
      ? env.ARMORIQ_BACKEND_URL?.trim() || "http://localhost:8000"
      : activeEnv === "production"
        ? "https://api.armoriq.ai"
        : STAGING_BACKEND;
  const csrgEndpoint =
    activeEnv === "local"
      ? env.ARMORIQ_CSRG_URL?.trim() || "http://localhost:8000"
      : activeEnv === "production"
        ? "https://iap.armoriq.ai"
        : "https://iap-staging.armoriq.ai";

  const login = sdkModule("credentials").loadLoginContext({
    backend: backendEndpoint,
    product: PRODUCT,
  });
  const profile = login?.profile;
  let apiKey = profile?.apiKey ?? "";
  const orgId = profile?.orgId ?? "";
  // Optional default policy template applied (staged for confirm) on first run.
  const defaultTemplate = pluginOpt(env, "DEFAULT_TEMPLATE");

  // Observability is ON by default. Users can opt out via the
  // `disable_observability` plugin option or the ARMORIQ_OBSERVABILITY_DISABLED
  // env var (accepts true/1/yes).
  const observabilityDisabled = parseBoolean(
    pluginOpt(env, "DISABLE_OBSERVABILITY", "ARMORIQ_OBSERVABILITY_DISABLED"),
    false
  );
  const usageSyncDisabled = parseBoolean(
    pluginOpt(env, "DISABLE_USAGE_SYNC", "ARMORIQ_USAGE_SYNC_DISABLED"),
    false
  );
  const usagePingDisabled = parseBoolean(pluginOpt(env, "DISABLE_USAGE_PING"), false);
  // A credential file that cannot be parsed hides the sign in reminder, which would be wrong.
  let credentialReadFailed = false;
  try {
    JSON.parse(readFileSync(path.join(homedir(), ".armoriq", "credentials.json"), "utf-8"));
  } catch (error) {
    credentialReadFailed = error.code !== "ENOENT";
  }

  // A key outside the SDK format (ak_test_/ak_live_/ak_claw_) makes
  // new ArmorIQClient throw, crashing the policy MCP server, and enforcing without
  // a working key blocks every tool. Treat it as not connected: monitor mode.
  const keyLooksUsable = USABLE_KEY.test(apiKey);
  const hadUnusableKey = Boolean(apiKey) && !keyLooksUsable;
  if (hadUnusableKey) apiKey = "";
  // Effective key handed to the SDK. In local mock use a placeholder the SDK's
  // key-format check accepts (the mock server ignores auth). Everything that
  // keys off "do we have a working credential" uses this.
  const effectiveApiKey = apiKey || (localMock ? "ak_test_localmock000000000000" : "");

  const config = {
    // Paths / endpoints
    dataDir,
    client: clientIdentity(dataDir),
    policyFile,
    runtimeFile,
    armoriqEnv: activeEnv,
    backendEndpoint,
    csrgEndpoint,
    verifyStepEndpoint: `${backendEndpoint}/iap/verify-step`,

    // ── Observability: ON by default (opt out via `disable_observability`
    //    plugin option / ARMORIQ_OBSERVABILITY_DISABLED). Additive + no-op
    //    unless a key or local mock gives us somewhere to ship spans. ──
    observabilityEnabled: !observabilityDisabled && Boolean(effectiveApiKey),
    observabilityEndpoint: backendEndpoint,
    observabilityProduct: "armorclaude",
    usageSyncEnabled: !observabilityDisabled && !usageSyncDisabled && Boolean(effectiveApiKey),
    signInReminderEnabled:
      !credentialReadFailed &&
      reminderEnabled({
        env,
        home: homedir(),
        pluginDisabled: parseBoolean(pluginOpt(env, "DISABLE_SIGNIN_REMINDER"), false),
      }),
    usagePingDisabled,
    usagePingEnabled: pingEnabled({ env, home: homedir(), pluginDisabled: usagePingDisabled }),

    // The login profile's key (see effectiveApiKey above: a bad-format key is
    // dropped, and local mock substitutes an SDK-accepted placeholder).
    apiKey: effectiveApiKey,
    orgId,
    auditEnabled: Boolean(effectiveApiKey),
    defaultTemplate,

    ...loginEnforcement(
      effectiveApiKey,
      localMock,
      orgMonitorFor(dataDir, env),
      orgModeUnknownFor(dataDir, env)
    ),
    orgModeForced: orgModeForced(env),
    orgMonitorNotices: orgMonitorNoticesFor(dataDir, env),
    hadUnusableKey,
    auditWal: true,
    autoReanchor: true,
    autoRevokeOnEnd: true,
    daemonEnabled: true,
    // Off in production: the api.armoriq.io org policy blocks verify-step for
    // gmail.com, so enabling it would block every tool.
    csrgVerifyEnabled: localMock,
    requireCsrgProofs: false,
    // Crypto policy requires a caller-owned credential. The local-mock
    // placeholder only satisfies the SDK constructor; it is not a real key.
    cryptoPolicyEnabled: Boolean(apiKey),
    strictParamCheck: false, // advisory — LLM params are predictions
    policyUpdateEnabled: true,
    policyUpdateAllowList: ["*"],
    mcpDenyByDefault: true,
    enforcementEngine: env.ARMORCLAUDE_ENFORCEMENT_ENGINE?.trim() || "local",
    opaPdpUrl: env.ARMORCLAUDE_OPA_PDP_URL?.trim() || "",
    opaCacheTtlMs: 10000,
    opaTimeoutMs: 3000,
    opaCircuitBreakerThreshold: 15,
    opaCircuitResetMs: 10000,

    // Identity — backend derives real identity from API key.
    // productSlug is sent explicitly on dashboard telemetry (token usage) so
    // per-product attribution works even if the API key has product=NULL.
    productSlug: "armorclaude",
    llmId: "claude-code",
    mcpName: "claude-code",
    userId: profile?.userId ?? "",
    userEmail: profile?.email ?? "",
    loggedInAt: profile?.loggedInAt ?? "",
    loginHistory: login?.loginHistory ?? null,
    agentId: "claude-code",
    policyAgentId: "armorclaude",
    legacyPolicyAgentId: "claude-code",
    contextId: "default",

    // Tuning — sane defaults nobody tunes.
    validitySeconds: 3600,
    refreshThresholdSeconds: 30,
    timeoutMs: 8000,
    maxRetries: 1,
    verifySsl: true,
    sanitize: { maxChars: 2000, maxDepth: 4, maxKeys: 50, maxItems: 50 },

    // Always-on legacy flags (kept for downstream call-site compatibility).
    useSdkIntent: true,
    planningEnabled: true,

    debug: parseBoolean(env.ARMORCLAUDE_DEBUG, false),
  };
  return withBackendPosture(config);
}

/** Signed out: what a session without a login gets, so nothing is sent with a rejected key. */
export function localOnly(config) {
  return {
    ...config,
    apiKey: "",
    auditEnabled: false,
    observabilityEnabled: false,
    usageSyncEnabled: false,
    cryptoPolicyEnabled: false,
    signedOut: true,
    ...loginEnforcement("", false),
  };
}

export function withBackendPosture(config) {
  return signedOut(config) ? localOnly(config) : config;
}
