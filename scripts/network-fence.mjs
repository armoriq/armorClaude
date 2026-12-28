import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const NETWORK = String.raw`(?:node:)?(?:https?|http2|tls|net|dgram)|axios|undici`;
const LOADS = [new RegExp(String.raw`\(\s*["'\`](${NETWORK})["'\`]`, "g")];
const SOCKET_FILES = new Set(["daemon.mjs", path.join("lib", "daemon-client.mjs")]);

function sources(target) {
  if (!statSync(target).isDirectory()) return [target];
  return readdirSync(target).flatMap((name) => sources(path.join(target, name)));
}

function networkLoads(root) {
  const found = [];
  for (const file of sources(root).filter((f) => /\.(m|c)?js$/.test(f))) {
    const socketFile = SOCKET_FILES.has(path.relative(root, file));
    readFileSync(file, "utf8")
      .split("\n")
      .forEach((line, index) => {
        for (const pattern of LOADS) {
          for (const [text, name] of line.matchAll(pattern)) {
            if (socketFile && /^(node:)?net$/.test(name)) continue;
            found.push({ file, line: index + 1, text });
          }
        }
      });
  }
  return found;
}

const found = networkLoads(path.resolve(process.argv[2] ?? "scripts"));
for (const { file, line, text } of found)
  console.error(`${file}:${line}: ${text}: ArmorIQ calls go through @armoriq/sdk`);
process.exit(found.length ? 1 : 0);
