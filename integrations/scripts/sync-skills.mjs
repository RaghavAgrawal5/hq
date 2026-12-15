#!/usr/bin/env node
/**
 * Synchronizes single-source-of-truth MeshHQ V2 skills from
 * integrations/skills/<name>/SKILL.md into all 3 native plugin bundles:
 *   - integrations/claude-plugin/skills/
 *   - integrations/openai-plugin/skills/
 *   - integrations/antigravity-plugin/skills/
 *
 * Usage:
 *   node integrations/scripts/sync-skills.mjs          # copy/sync
 *   node integrations/scripts/sync-skills.mjs --check  # fail if any drift
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const integrationsRoot = path.resolve(__dirname, "..");
const sourceSkillsDir = path.join(integrationsRoot, "skills");

const CANONICAL_SKILLS = [
  "meshhq-swarm-worker",
  "meshhq-verifier",
  "meshhq-sprint-architect",
];

const TARGET_PLUGINS = [
  "claude-plugin",
  "openai-plugin",
  "antigravity-plugin",
];

const checkOnly = process.argv.includes("--check");
let driftCount = 0;
let syncedCount = 0;

for (const skillName of CANONICAL_SKILLS) {
  const srcFile = path.join(sourceSkillsDir, skillName, "SKILL.md");
  if (!fs.existsSync(srcFile)) {
    console.error(`ERROR: Missing canonical skill: ${srcFile}`);
    process.exit(1);
  }
  const srcBytes = fs.readFileSync(srcFile);

  for (const plugin of TARGET_PLUGINS) {
    const destDir = path.join(integrationsRoot, plugin, "skills", skillName);
    const destFile = path.join(destDir, "SKILL.md");

    if (checkOnly) {
      if (!fs.existsSync(destFile)) {
        console.error(`DRIFT: Missing bundled skill ${path.relative(integrationsRoot, destFile)}`);
        driftCount++;
        continue;
      }
      const destBytes = fs.readFileSync(destFile);
      if (!srcBytes.equals(destBytes)) {
        console.error(`DRIFT: Content mismatch in ${path.relative(integrationsRoot, destFile)}`);
        driftCount++;
      } else {
        syncedCount++;
      }
    } else {
      fs.mkdirSync(destDir, { recursive: true });
      fs.writeFileSync(destFile, srcBytes);
      syncedCount++;
    }
  }
}

if (checkOnly) {
  if (driftCount > 0) {
    console.error(`FAIL: ${driftCount} skill bundle(s) out of sync. Run: node integrations/scripts/sync-skills.mjs`);
    process.exit(1);
  }
  console.log(`OK: All ${syncedCount} bundled SKILL.md copies match integrations/skills/ byte-for-byte.`);
} else {
  console.log(`OK: Synced ${syncedCount} bundled SKILL.md files from integrations/skills/.`);
}
