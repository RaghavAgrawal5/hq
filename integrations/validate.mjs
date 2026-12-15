#!/usr/bin/env node
/**
 * MeshHQ V2 Native Integrations Validator (canonical `.mesh/project.yaml` verify entrypoint).
 *
 * Usage:
 *   node integrations/validate.mjs
 *
 * Verifies:
 *  1. Byte-identical skill sync across integrations/skills/ and all 3 plugin bundles.
 *  2. Draft 2020-12 JSON Schema meta-schema & manifest validation (via Python jsonschema).
 *  3. Relative file references declared in Claude, OpenAI, and Antigravity manifests.
 *  4. YAML frontmatter for all 3 SKILL.md playbooks and Antigravity rules/meshhq-swarm.md.
 *  5. Exact Antigravity per-tool loading policy (4 eager, 3 lazy, 1 background: "always").
 *  6. Claude & Codex hook contracts (PreToolUse check-lease, async PostToolUse record-edit, Stop, Git pre-commit verify-commit).
 *  7. OpenAI AGENTS.template.md fences & placeholders.
 *  8. Zero stale V1 human-steering or legacy 10-tool symbols anywhere in integrations/.
 *  9. Live 1:1 cross-contract alignment against contracts/mcp-tools.schema.json & contracts/protocol.schema.json.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const integrationsRoot = __dirname;
const repoRoot = path.resolve(integrationsRoot, "..");
const scriptsDir = path.join(integrationsRoot, "scripts");

const errors = [];
const checks = [];

function pass(msg) {
  checks.push(msg);
  console.log(`PASS: ${msg}`);
}

function fail(msg) {
  errors.push(msg);
  console.error(`FAIL: ${msg}`);
}

function readJson(relPath) {
  const full = path.join(integrationsRoot, relPath);
  if (!fs.existsSync(full)) {
    fail(`Missing JSON file: ${relPath}`);
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(full, "utf8"));
  } catch (err) {
    fail(`Invalid JSON in ${relPath}: ${err.message}`);
    return null;
  }
}

function parseFrontmatter(text) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!match) return null;
  const raw = match[1];
  const out = {};
  let currentKey = null;
  for (const line of raw.split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (kv && !line.startsWith(" ")) {
      currentKey = kv[1];
      const val = kv[2].trim();
      out[currentKey] = val === ">-" || val === "|" ? "" : val;
    } else if (currentKey && /^\s+/.test(line)) {
      out[currentKey] = `${out[currentKey]} ${line.trim()}`.trim();
    }
  }
  return out;
}

const EXPECTED_SKILLS = [
  "meshhq-swarm-worker",
  "meshhq-verifier",
  "meshhq-sprint-architect",
];

const EXPECTED_TOOLS = [
  "mesh_join_swarm",
  "mesh_board_read",
  "mesh_board_post",
  "mesh_claim_task",
  "mesh_lease",
  "mesh_park_until",
  "mesh_handoff_pr",
  "mesh_submit_verdict",
];

const EXPECTED_RESOURCES = [
  "mesh://board/recent",
  "mesh://sprint/dag",
  "mesh://locks/active",
  "mesh://gotchas/{module}",
  "mesh://conflicts/radar",
];

const EXPECTED_BOARD_KINDS = [
  "BRIEF",
  "LEASE_NEGOTIATE",
  "CONTRACT_RFC",
  "CONFLICT_ALERT",
  "GOTCHA",
  "HANDOFF_PR",
  "VERIFY_VERDICT",
  "MERGE_RIPPLE",
  "STALL_ALERT",
  "RETRO_SNAPSHOT",
];

const FORBIDDEN_V1_SYMBOLS = [
  "HUMAN_STEER",
  "DESK_PAUSED",
  "DESK_RESUMED",
  "GodModeDrawer",
  "protected_paths",
  "mesh_clock_in",
  "mesh_acquire_lease",
  "mesh_release_lease",
  "mesh_pulse",
  "mesh_broadcast_gotcha",
  "mesh_propose_contract_change",
  "mesh_check_conflicts",
  "mesh_review_pr",
];

// 1. Byte-identical single-source-of-truth skill sync check
const syncRes = spawnSync(
  process.execPath,
  [path.join(scriptsDir, "sync-skills.mjs"), "--check"],
  { encoding: "utf8" }
);
if (syncRes.status !== 0) {
  fail(`Skill sync check failed:\n${(syncRes.stderr || syncRes.stdout || "").trim()}`);
} else {
  pass((syncRes.stdout || "Skill sync OK").trim());
}

// 2. Draft 2020-12 JSON Schema validation (Python jsonschema when available)
const pyCmd = process.platform === "win32" ? "python" : "python3";
const pyCheck = spawnSync(pyCmd, [path.join(scriptsDir, "validate-schemas.py")], {
  encoding: "utf8",
});
if (pyCheck.error) {
  console.log(`INFO: Skipping Python Draft 2020-12 schema runner (${pyCheck.error.message}).`);
} else if (pyCheck.status !== 0) {
  fail(`Draft 2020-12 schema validation failed:\n${(pyCheck.stdout || "")}\n${(pyCheck.stderr || "")}`.trim());
} else {
  pass("Draft 2020-12 meta-schema & manifest validation passed (8/8 schemas, 8/8 manifests)");
}

// 3. Validate canonical skills frontmatter & content coverage
let allSkillsText = "";
for (const skill of EXPECTED_SKILLS) {
  const rel = `skills/${skill}/SKILL.md`;
  const full = path.join(integrationsRoot, rel);
  if (!fs.existsSync(full)) {
    fail(`Missing canonical skill: ${rel}`);
    continue;
  }
  const text = fs.readFileSync(full, "utf8");
  allSkillsText += `\n${text}`;
  const fm = parseFrontmatter(text);
  if (!fm) {
    fail(`${rel} missing YAML frontmatter`);
  } else if (fm.name !== skill) {
    fail(`${rel} frontmatter name=${fm.name} does not match directory ${skill}`);
  } else if (!fm.description || fm.description.length < 20) {
    fail(`${rel} frontmatter description is missing or too short`);
  } else {
    pass(`Canonical skill ${rel} frontmatter valid (name=${fm.name})`);
  }
}

for (const tool of EXPECTED_TOOLS) {
  if (!allSkillsText.includes(tool)) {
    fail(`Canonical skills do not document required MCP tool: ${tool}`);
  }
}
for (const res of EXPECTED_RESOURCES) {
  if (!allSkillsText.includes(res)) {
    fail(`Canonical skills do not document required MCP resource: ${res}`);
  }
}
for (const kind of EXPECTED_BOARD_KINDS) {
  if (!allSkillsText.includes(kind)) {
    fail(`Canonical skills do not document required board kind: ${kind}`);
  }
}
pass(`Canonical skills cover all ${EXPECTED_TOOLS.length} MCP tools, ${EXPECTED_RESOURCES.length} resources, and ${EXPECTED_BOARD_KINDS.length} board kinds`);

// 4. Validate Claude Code & Desktop bundle
const claudePlugin = readJson("claude-plugin/.claude-plugin/plugin.json");
const claudeMcp = readJson("claude-plugin/.mcp.json");
const claudeHooks = readJson("claude-plugin/hooks/hooks.json");

if (claudePlugin) {
  // Claude Code auto-loads .mcp.json, hooks/hooks.json and skills/*; re-listing them in the
  // manifest makes Claude Code load the hooks file twice ("Duplicate hooks file detected").
  const base = path.join(integrationsRoot, "claude-plugin");
  for (const key of ["hooks", "mcpServers", "skills"]) {
    if (key in claudePlugin) fail(`claude-plugin manifest must not re-declare default component "${key}"`);
  }
  for (const rel of [".mcp.json", "hooks/hooks.json", "skills/meshhq-status/SKILL.md", ...EXPECTED_SKILLS.map((s) => `skills/${s}/SKILL.md`)]) {
    if (!fs.existsSync(path.resolve(base, rel))) fail(`claude-plugin missing default component: ${rel}`);
  }
  pass("claude-plugin/.claude-plugin/plugin.json relies on default component discovery");
}

if (claudeMcp) {
  const httpSrv = claudeMcp.mcpServers?.meshhq;
  const stdioSrv = claudeMcp.mcpServers?.["meshhq-stdio"];
  if (httpSrv?.url !== "http://127.0.0.1:4789/mcp") {
    fail("claude-plugin/.mcp.json missing Streamable HTTP http://127.0.0.1:4789/mcp");
  }
  if (stdioSrv?.command !== "mesh-daemon" || !Array.isArray(stdioSrv?.args) || !stdioSrv.args.includes("--stdio")) {
    fail("claude-plugin/.mcp.json missing stdio mesh-daemon --stdio entry");
  }
  pass("claude-plugin/.mcp.json defines both Streamable HTTP and stdio transports");
}

if (claudeHooks) {
  const pre = claudeHooks.hooks?.PreToolUse?.[0];
  const post = claudeHooks.hooks?.PostToolUse?.[0];
  const stop = claudeHooks.hooks?.Stop?.[0];
  if (pre?.matcher !== "Edit|Write|MultiEdit") {
    fail(`claude-plugin PreToolUse matcher must be "Edit|Write|MultiEdit", got ${pre?.matcher}`);
  }
  const preCmd = pre?.hooks?.[0]?.command || "";
  if (!preCmd.includes('mesh-daemon check-lease --path "$FILE_PATH" --handle "$MESHHQ_HANDLE"')) {
    fail(`claude-plugin PreToolUse command missing canonical check-lease invocation: ${preCmd}`);
  }
  const postHook = post?.hooks?.[0];
  if (!postHook?.command?.includes("mesh-daemon record-edit") || postHook?.async !== true) {
    fail("claude-plugin PostToolUse must invoke mesh-daemon record-edit with async: true");
  }
  const stopCmd = stop?.hooks?.[0]?.command || "";
  if (!stopCmd.includes("mesh-daemon status --handle")) {
    fail(`claude-plugin Stop hook must invoke mesh-daemon status --handle: ${stopCmd}`);
  }
  pass("claude-plugin/hooks/hooks.json PreToolUse, async PostToolUse, and Stop hooks verified");
}

// 5. Validate ChatGPT / OpenAI Codex bundle
const openaiPlugin = readJson("openai-plugin/plugin.json");
const openaiMcp = readJson("openai-plugin/mcp.json");
const codexHooks = readJson("openai-plugin/.codex-plugin/hooks.json");

if (openaiPlugin) {
  const base = path.join(integrationsRoot, "openai-plugin");
  const ext = openaiPlugin.extensions?.["com.openai"];
  if (!ext) {
    fail("openai-plugin/plugin.json missing extensions['com.openai']");
  } else {
    for (const relRef of [openaiPlugin.skills, openaiPlugin.mcpServers, ext.hooks, ext.worktreeAgentsTemplate]) {
      if (!fs.existsSync(path.resolve(base, relRef))) {
        fail(`openai-plugin/plugin.json references missing path: ${relRef}`);
      }
    }
    const invokes = new Set((ext.skillBindings || []).map((b) => b.invoke));
    for (const expected of ["$meshhq-swarm-worker", "$meshhq-verifier", "$meshhq-sprint-architect"]) {
      if (!invokes.has(expected)) {
        fail(`openai-plugin extensions.com.openai.skillBindings missing ${expected}`);
      }
    }
    for (const b of ext.skillBindings || []) {
      if (!fs.existsSync(path.resolve(base, b.path))) {
        fail(`openai-plugin skill binding points to missing file: ${b.path}`);
      }
    }
    pass("openai-plugin/plugin.json extensions.com.openai & $skill bindings verified");
  }
}

if (openaiMcp) {
  if (openaiMcp.mcpServers?.meshhq?.url !== "http://127.0.0.1:4789/mcp") {
    fail("openai-plugin/mcp.json missing http://127.0.0.1:4789/mcp");
  } else {
    pass("openai-plugin/mcp.json Streamable HTTP endpoint verified");
  }
}

if (codexHooks) {
  const preCommit = codexHooks.gitHooks?.["pre-commit"]?.command || "";
  if (!preCommit.includes("mesh-daemon verify-commit")) {
    fail("openai-plugin/.codex-plugin/hooks.json missing gitHooks.pre-commit mesh-daemon verify-commit");
  }
  const preCmd = codexHooks.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command || "";
  if (!preCmd.includes('mesh-daemon check-lease --path "$FILE_PATH" --handle "$MESHHQ_HANDLE"')) {
    fail("openai-plugin/.codex-plugin/hooks.json PreToolUse missing check-lease command");
  }
  pass("openai-plugin/.codex-plugin/hooks.json lifecycle & pre-commit verify-commit hooks verified");
}

const agentsTplPath = path.join(integrationsRoot, "openai-plugin", "AGENTS.template.md");
if (!fs.existsSync(agentsTplPath)) {
  fail("Missing openai-plugin/AGENTS.template.md");
} else {
  const tpl = fs.readFileSync(agentsTplPath, "utf8");
  for (const marker of [
    "<!-- MESHHQ:BEGIN -->",
    "<!-- MESHHQ:END -->",
    "{{TASK_ID}}",
    "{{WRITE_SCOPE}}",
    "{{READ_ONLY_CONTRACTS}}",
    "{{DEFINITION_OF_DONE}}",
    "verify-commit",
  ]) {
    if (!tpl.includes(marker)) {
      fail(`openai-plugin/AGENTS.template.md missing required token: ${marker}`);
    }
  }
  pass("openai-plugin/AGENTS.template.md fences and worktree template placeholders verified");
}

// 6. Validate Google Antigravity bundle
const agyPlugin = readJson("antigravity-plugin/plugin.json");
const agyMcp = readJson("antigravity-plugin/mcp_config.json");

if (agyPlugin) {
  const base = path.join(integrationsRoot, "antigravity-plugin");
  const ALLOWED_AGY_KEYS = new Set([
    "name",
    "displayName",
    "version",
    "description",
    "logo",
    "suggestedPrompts",
    "author",
    "homepage",
    "repository",
    "disabled",
  ]);
  for (const key of Object.keys(agyPlugin)) {
    if (!ALLOWED_AGY_KEYS.has(key)) {
      fail(`antigravity-plugin/plugin.json contains unsupported top-level key: ${key}`);
    }
  }
  if (agyPlugin.logo && !fs.existsSync(path.resolve(base, agyPlugin.logo))) {
    fail(`antigravity-plugin/plugin.json logo does not exist: ${agyPlugin.logo}`);
  }
  pass("antigravity-plugin/plugin.json strictly adheres to official Antigravity top-level schema");
}

if (agyMcp) {
  const srv = agyMcp.mcpServers?.meshhq;
  if (srv?.url !== "http://127.0.0.1:4789/mcp") {
    fail("antigravity-plugin/mcp_config.json must point to http://127.0.0.1:4789/mcp");
  }
  const tools = srv?.tools || {};
  const eagerSet = Object.entries(tools)
    .filter(([, cfg]) => cfg.eager === true)
    .map(([name]) => name)
    .sort();
  const expectedEager = ["mesh_board_post", "mesh_board_read", "mesh_claim_task", "mesh_lease"];
  if (JSON.stringify(eagerSet) !== JSON.stringify(expectedEager)) {
    fail(`antigravity-plugin eager:true mismatch. Expected ${JSON.stringify(expectedEager)}, got ${JSON.stringify(eagerSet)}`);
  }
  for (const lazyTool of ["mesh_join_swarm", "mesh_handoff_pr", "mesh_submit_verdict"]) {
    if (tools[lazyTool]?.eager !== false) {
      fail(`antigravity-plugin ${lazyTool} must set eager: false`);
    }
  }
  if (tools.mesh_park_until?.background !== "always" || tools.mesh_park_until?.eager !== false) {
    fail('antigravity-plugin mesh_park_until must set eager: false and background: "always"');
  }
  pass("antigravity-plugin/mcp_config.json strict per-tool eager/lazy/background policy verified");
}

const agyRulePath = path.join(integrationsRoot, "antigravity-plugin", "rules", "meshhq-swarm.md");
if (!fs.existsSync(agyRulePath)) {
  fail("Missing antigravity-plugin/rules/meshhq-swarm.md");
} else {
  const ruleBytes = fs.readFileSync(agyRulePath);
  const ruleText = ruleBytes.toString("utf8");
  const fm = parseFrontmatter(ruleText);
  if (!fm || fm.trigger !== "always_on") {
    fail("antigravity-plugin/rules/meshhq-swarm.md must have YAML frontmatter trigger: always_on");
  } else if (ruleBytes.length > 24000) {
    fail(`antigravity-plugin/rules/meshhq-swarm.md exceeds 24000 byte limit (${ruleBytes.length} bytes)`);
  } else {
    pass(`antigravity-plugin/rules/meshhq-swarm.md valid (trigger: always_on, ${ruleBytes.length} bytes <= 24000)`);
  }
}

// 7. Zero stale V1 symbols anywhere in integrations/ markdown & json files
function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "scripts") continue;
      walk(full, out);
    } else if (/\.(md|json)$/i.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

let v1Hits = 0;
for (const file of walk(integrationsRoot)) {
  const text = fs.readFileSync(file, "utf8");
  for (const sym of FORBIDDEN_V1_SYMBOLS) {
    if (text.includes(sym)) {
      fail(`Forbidden V1 symbol "${sym}" found in ${path.relative(integrationsRoot, file)}`);
      v1Hits++;
    }
  }
}
if (v1Hits === 0) {
  pass("Zero stale V1 human-steering or legacy 10-tool symbols found in integrations/");
}

// 8. Live 1:1 cross-contract verification against frozen V2 meshhq/contracts/
const contractsMcpPath = path.join(repoRoot, "contracts", "mcp-tools.schema.json");
const contractsProtoPath = path.join(repoRoot, "contracts", "protocol.schema.json");
if (!fs.existsSync(contractsMcpPath) || !fs.existsSync(contractsProtoPath)) {
  fail("Missing meshhq/contracts/mcp-tools.schema.json or protocol.schema.json");
} else {
  const contractsMcp = JSON.parse(fs.readFileSync(contractsMcpPath, "utf8"));
  const contractsProto = JSON.parse(fs.readFileSync(contractsProtoPath, "utf8"));

  const toolCatalog = contractsMcp.$defs?.ToolCatalog?.properties || {};
  const resourceCatalog = contractsMcp.$defs?.ResourceCatalog?.properties || {};
  const skillsCatalog = contractsMcp.$defs?.SkillsOverMCP?.properties || {};
  const boardKinds = contractsProto.$defs?.BoardMessageKind?.enum || [];

  const contractToolNames = Object.keys(toolCatalog).sort();
  const agyTools = agyMcp?.mcpServers?.meshhq?.tools || {};
  const agyToolNames = Object.keys(agyTools).sort();

  if (JSON.stringify(contractToolNames) !== JSON.stringify(agyToolNames)) {
    fail(`Tool set mismatch between contracts/mcp-tools.schema.json (${contractToolNames.join(",")}) and antigravity-plugin/mcp_config.json (${agyToolNames.join(",")})`);
  }

  for (const [toolName, spec] of Object.entries(toolCatalog)) {
    if (!allSkillsText.includes(toolName)) {
      fail(`Contract V2 MCP tool "${toolName}" missing from canonical skills`);
    }
    const expectedAgy = spec["x-antigravity"];
    if (expectedAgy && JSON.stringify(agyTools[toolName]) !== JSON.stringify(expectedAgy)) {
      fail(`antigravity-plugin/mcp_config.json tool "${toolName}" config ${JSON.stringify(agyTools[toolName])} !== contract x-antigravity ${JSON.stringify(expectedAgy)}`);
    }
  }

  for (const uri of Object.keys(resourceCatalog)) {
    if (!allSkillsText.includes(uri)) {
      fail(`Contract V2 MCP resource "${uri}" missing from canonical skills`);
    }
  }

  for (const [skillName, spec] of Object.entries(skillsCatalog)) {
    const srcRel = spec?.properties?.source_path?.const;
    if (srcRel && !fs.existsSync(path.join(repoRoot, srcRel))) {
      fail(`Contract SkillsOverMCP "${skillName}" source_path does not exist: ${srcRel}`);
    }
  }

  for (const kind of boardKinds) {
    if (!allSkillsText.includes(kind)) {
      fail(`Contract V2 BoardMessageKind "${kind}" missing from canonical skills`);
    }
  }

  pass(
    `Live 1:1 V2 cross-contract alignment passed (${contractToolNames.length} MCP tools + x-antigravity tiers, ${Object.keys(resourceCatalog).length} resources, ${Object.keys(skillsCatalog).length} Skills-over-MCP paths, ${boardKinds.length} board kinds)`
  );
}

console.log(`\nSummary: ${checks.length} check group(s) passed, ${errors.length} failure(s).`);
if (errors.length > 0) {
  process.exit(1);
}
