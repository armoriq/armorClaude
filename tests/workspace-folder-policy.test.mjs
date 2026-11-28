import assert from "node:assert/strict";
import test from "node:test";
import { evaluatePolicyIr } from "../scripts/lib/policy-ir.mjs";

function check(effect, toolName, toolParams, decision = "allow") {
  return evaluatePolicyIr({
    toolName,
    toolParams,
    policy: {
      schemaVersion: "armor.policy.v1",
      defaults: { decision },
      statements: [
        {
          id: "workspace-folder",
          effect,
          principal: { type: "agent", id: "fixture" },
          action: { type: "tool", in: ["Read", "Bash"] },
          resource: { type: "workspace", scope: "current" },
          conditions: [{ field: "file.path", op: "starts_with", value: "fixtures/private/" }],
        },
      ],
    },
  });
}

for (const effect of ["forbid", "require_approval"]) {
  test(`folder rule with effect ${effect} matches file and shell reads`, () => {
    const direct = check(effect, "Read", { file_path: "fixtures/private/a note.txt" });
    const shell = check(effect, "Bash", { command: 'cat "fixtures/private/a note.txt"' });
    const redirect = check(effect, "Bash", { command: 'head < "fixtures/private/a note.txt"' });
    assert.equal(direct.allowed, false);
    assert.equal(shell.reason, direct.reason);
    assert.equal(redirect.reason, direct.reason);
    assert.equal(check(effect, "Bash", { command: "cat fixtures/public/note.txt" }).allowed, true);
  });
}

test("folder permit does not grant shell-wide access", () => {
  assert.equal(
    check("permit", "Read", { file_path: "fixtures/private/note.txt" }, "deny").allowed,
    true
  );
  assert.equal(
    check("permit", "Bash", { command: "cat fixtures/private/note.txt" }, "deny").allowed,
    false
  );
});
