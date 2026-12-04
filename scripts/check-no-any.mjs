#!/usr/bin/env node
// TypeScript strict mode does not forbid an explicit `any`. This check does, without pulling in
// a full lint stack (decision D11 in docs/DECISIONS.md).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z", "--", "*.ts", "*.tsx"])
  .toString()
  .split("\0")
  .filter(Boolean);
const RE = /(:\s*any\b|\bas\s+any\b|<any>|\bany\[\]|Array<any>|Record<[^>]*,\s*any>)/;
let bad = 0;
for (const f of files) {
  readFileSync(f, "utf8")
    .split("\n")
    .forEach((line, i) => {
      if (RE.test(line.replace(/\/\/.*$/, ""))) {
        console.error(`check-no-any: ${f}:${i + 1}: ${line.trim()}`);
        bad++;
      }
    });
}
if (bad) {
  console.error(`check-no-any: FAIL - ${bad} explicit any`);
  process.exit(1);
}
console.log(`check-no-any: OK - ${files.length} TypeScript files`);
