import test from "node:test";
import assert from "node:assert/strict";
import { extractPlanJsonBlock } from "../scripts/lib/planner.mjs";

test("extractPlanJsonBlock extracts fenced JSON from markdown", () => {
  const md = `# My plan
Some text here.

\`\`\`json
{
  "goal": "Read and summarize",
  "steps": [{ "action": "Read", "description": "Read the file" }]
}
\`\`\`

More text.`;
  const result = extractPlanJsonBlock(md);
  assert.ok(result);
  assert.equal(result.goal, "Read and summarize");
  assert.equal(result.steps.length, 1);
  assert.equal(result.steps[0].action, "Read");
});

test("extractPlanJsonBlock returns null when no JSON block", () => {
  assert.equal(extractPlanJsonBlock("just text"), null);
  assert.equal(extractPlanJsonBlock(""), null);
  assert.equal(extractPlanJsonBlock(null), null);
});

test("extractPlanJsonBlock returns null for invalid JSON", () => {
  const md = "```json\n{invalid json}\n```";
  assert.equal(extractPlanJsonBlock(md), null);
});

test("extractPlanJsonBlock prefers last valid JSON block with steps", () => {
  const md = `Intro
\`\`\`json
{"example": true}
\`\`\`
\`\`\`json
{"goal":"Real plan","steps":[{"action":"Read","description":"read"}]}
\`\`\``;
  const result = extractPlanJsonBlock(md);
  assert.ok(result);
  assert.equal(result.goal, "Real plan");
  assert.equal(result.steps.length, 1);
});

test("extractPlanJsonBlock returns null when no JSON block has steps", () => {
  const md = `\`\`\`json
{"example": true}
\`\`\`
\`\`\`json
{"another":"object"}
\`\`\``;
  assert.equal(extractPlanJsonBlock(md), null);
});
