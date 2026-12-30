import path from "node:path";
import { claudeConfigDir } from "./claude-paths.mjs";

export function extractPlanJsonBlock(markdown) {
  if (!markdown) return null;
  const matches = Array.from(markdown.matchAll(/```json\s*([\s\S]*?)```/g));
  if (matches.length === 0) return null;
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const raw = matches[i][1]?.trim();
    if (!raw) continue;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (parsed && typeof parsed === "object" && Array.isArray(parsed.steps)) {
      return parsed;
    }
  }
  return null;
}

export function resolvePlanFilePath(input) {
  const transcriptPath = typeof input?.transcript_path === "string" ? input.transcript_path : "";

  const sessionMatch = transcriptPath.match(/sessions\/([^/]+?)(?:\.jsonl)?$/);
  const sessionName = sessionMatch ? sessionMatch[1] : null;

  if (sessionName) return path.join(claudeConfigDir(), "plans", `${sessionName}.md`);

  return null;
}
