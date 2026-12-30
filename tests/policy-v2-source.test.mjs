import test from "node:test";
import assert from "node:assert/strict";
import { policyToV2Yaml } from "../scripts/lib/policy-v2-source.mjs";

const tool = (effect, action, conditions = []) => ({
  id: `${effect}-${action.eq ?? action.in.join("-")}`,
  effect,
  action: { type: "tool", ...action },
  resource: { type: "workspace", scope: "current" },
  conditions,
});

const HEADER = [
  "apiVersion: armor.io/v2",
  "kind: Policy",
  "metadata:",
  "  name: armorclaude-sync",
  "target:",
  "  agent: claude-code",
  "spec:",
  "  tools:",
];

const cases = [
  {
    name: "maps effects and default, holds Bash program allows, puts block before allow",
    policy: {
      defaults: { decision: "deny" },
      statements: [
        tool("permit", { in: ["Read", "Grep"] }),
        tool("permit", { eq: "Bash" }, [
          { field: "bash.program", op: "in", value: ["git"] },
          { field: "bash.hasWriteRedirection", op: "eq", value: false },
        ]),
        tool("forbid", { eq: "Bash" }, [{ field: "bash.program", op: "in", value: ["psql"] }]),
        tool("require_approval", { eq: "WebFetch" }),
        tool("forbid", { eq: "Write" }),
      ],
    },
    yaml: [
      ...HEADER,
      "    default: block",
      "    rules:",
      "      Read: allow",
      "      Grep: allow",
      "      Bash:",
      "        - action: block",
      "          expiresAt: never",
      "          when:",
      "            program:",
      "              in:",
      "                - psql",
      "        - action: hold",
      "          expiresAt: never",
      "          when:",
      "            program:",
      "              in:",
      "                - git",
      "            writeRedirection:",
      "              eq: false",
      "      WebFetch: hold",
      "      Write: block",
      "  expiresAt: never",
      "  approvalDefaults:",
      "    approvers: 1",
      "    roles:",
      "      - admin",
      "",
    ].join("\n"),
  },
  {
    name: "a wildcard forbid becomes the default and overrides a tool permit",
    policy: {
      defaults: { decision: "allow" },
      statements: [tool("permit", { eq: "Read" }), tool("forbid", { eq: "*" })],
    },
    yaml: [
      ...HEADER,
      "    default: block",
      "    rules:",
      "      Read: block",
      "  expiresAt: never",
      "",
    ].join("\n"),
  },
  {
    name: "a condition v2 cannot express returns null",
    policy: {
      defaults: { decision: "allow" },
      statements: [
        tool("forbid", { eq: "Read" }, [{ field: "file.path", op: "starts_with", value: "/etc" }]),
      ],
    },
    yaml: null,
  },
];

for (const { name, policy, yaml } of cases) {
  test(`policyToV2Yaml ${name}`, async () => {
    assert.equal(await policyToV2Yaml(policy), yaml);
  });
}
