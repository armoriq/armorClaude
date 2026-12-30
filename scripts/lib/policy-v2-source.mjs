export const SYNC_POLICY_NAME = "armorclaude-sync";
export const SYNC_AGENT = "claude-code";

const VERDICTS = { permit: "allow", forbid: "block", require_approval: "hold" };
const DEFAULT_VERDICTS = { allow: "allow", deny: "block", hold: "hold" };
const RANK = { block: 0, hold: 1, allow: 2 };
const BASH_FIELDS = {
  "bash.program": "program",
  "bash.raw": "command",
  "bash.hasWriteRedirection": "writeRedirection",
};
const OPS = {
  eq: "eq",
  in: "in",
  not_in: "notIn",
  matches: "matches",
  not_matches: "notMatches",
  starts_with: "startsWith",
};

function toolKeys(statement) {
  const { action, resource } = statement;
  if (action?.type !== "tool") return null;
  if (resource && (resource.type !== "workspace" || resource.scope !== "current")) return null;
  if (typeof action.eq === "string") return [action.eq];
  return Array.isArray(action.in) && action.in.length ? action.in : null;
}

function variantFor(statement, tool) {
  const conditions = statement.conditions ?? [];
  const action = VERDICTS[statement.effect];
  if (!action) return null;
  if (!conditions.length) return { action };
  if (tool !== "Bash") return null;
  const when = {};
  for (const { field, op, value } of conditions) {
    const key = BASH_FIELDS[field];
    if (!key || !OPS[op] || key in when) return null;
    when[key] = { [OPS[op]]: value };
  }
  return { action: action === "allow" ? "hold" : action, when };
}

function ordered(variants) {
  const sorted = [...variants].sort((a, b) => RANK[a.action] - RANK[b.action]);
  const end = sorted.findIndex((variant) => !variant.when);
  return end === -1 ? sorted : sorted.slice(0, end + 1);
}

export function policyToV2Source(policy) {
  const wildcard = [];
  const rules = new Map();
  for (const statement of policy?.statements ?? []) {
    const keys = toolKeys(statement);
    if (!keys) return null;
    for (const tool of keys) {
      const variant = variantFor(statement, tool);
      if (!variant) return null;
      if (tool === "*") wildcard.push(variant);
      else rules.set(tool, [...(rules.get(tool) ?? []), variant]);
    }
  }
  const fallback =
    ordered(wildcard)[0]?.action ?? DEFAULT_VERDICTS[policy?.defaults?.decision] ?? "block";
  const spec = {
    tools: {
      default: fallback,
      rules: Object.fromEntries(
        [...rules].map(([tool, variants]) => [tool, ordered([...variants, ...wildcard])])
      ),
    },
  };
  const verdicts = [
    fallback,
    ...Object.values(spec.tools.rules)
      .flat()
      .map((v) => v.action),
  ];
  if (verdicts.includes("hold")) spec.approvalDefaults = { approvers: 1, roles: ["admin"] };
  return {
    apiVersion: "armor.io/v2",
    kind: "Policy",
    metadata: { name: SYNC_POLICY_NAME },
    target: { agent: SYNC_AGENT },
    spec,
  };
}

export async function policyToV2Yaml(policy) {
  const source = policyToV2Source(policy);
  if (!source) return null;
  const document = await import("@armoriq/policy-ir/document").catch(() => null);
  if (!document) return null;
  const parsed = document.parseDocument(source);
  if (!parsed.source || parsed.diagnostics.hasErrors) return null;
  if (document.validate(parsed.source).hasErrors) return null;
  return document.serialize(parsed.source);
}
