#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const SKILLS_DIR = path.join(ROOT, "skills");
const VERCEL_MANIFEST_PATH = path.join(ROOT, "api", "_skills-manifest.js");
const WORKER_MANIFEST_PATH = path.join(ROOT, "cloudflare-worker", "src", "_skills-manifest.js");

const REQUIRED_FIELDS = ["name", "description", "triggers", "command", "enabled", "output_type"];

function parseScalar(rawVal) {
  const val = String(rawVal || "").trim();
  if (val === "true") return true;
  if (val === "false") return false;
  if (val === "null" || val === "~" || val === "") return "";
  if (/^-?\d+(\.\d+)?$/.test(val)) return Number(val);
  if (val.startsWith("[") && val.endsWith("]")) {
    return val
      .slice(1, -1)
      .split(",")
      .map(s => s.trim().replace(/^["']|["']$/g, ""))
      .filter(Boolean);
  }
  return val.replace(/^["']|["']$/g, "");
}

function parseFrontmatter(raw) {
  const text = String(raw || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) {
    return { valid: false, error: "Header YAML frontmatter (---) tidak ditemukan.", meta: {}, body: text.trim() };
  }
  const endIdx = text.indexOf("\n---\n", 4);
  if (endIdx === -1) {
    return { valid: false, error: "Penutup YAML frontmatter (---) tidak valid.", meta: {}, body: text.trim() };
  }
  const yamlBlock = text.slice(4, endIdx);
  const body = text.slice(endIdx + 5).trim();
  const meta = {};
  const lines = yamlBlock.split("\n");
  let currentKey = null;
  let multiline = false;
  let buffer = [];

  for (const line of lines) {
    if (multiline) {
      if (/^\s+/.test(line)) {
        buffer.push(line.trim());
        continue;
      } else {
        meta[currentKey] = buffer.join(" ").trim();
        multiline = false;
        buffer = [];
      }
    }
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (kv) {
      currentKey = kv[1];
      const val = kv[2].trim();
      if (val === ">-" || val === "|" || val === ">") {
        multiline = true;
        buffer = [];
      } else {
        meta[currentKey] = parseScalar(val);
      }
    }
  }
  if (multiline && currentKey) {
    meta[currentKey] = buffer.join(" ").trim();
  }

  const missing = REQUIRED_FIELDS.filter(k => !(k in meta));
  if (missing.length) {
    return { valid: false, error: `Field wajib hilang: ${missing.join(", ")}`, meta, body };
  }
  if (typeof meta.enabled !== "boolean") {
    return { valid: false, error: "Field 'enabled' harus boolean (true/false).", meta, body };
  }
  return { valid: true, error: null, meta, body };
}

function scanSkills() {
  const skills = [];
  const errors = [];
  if (!fs.existsSync(SKILLS_DIR)) return { skills, errors };

  const entries = fs.readdirSync(SKILLS_DIR, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith("_") || entry.name.startsWith(".")) continue;
    const folder = entry.name;
    const dir = path.join(SKILLS_DIR, folder);
    const mdPath = path.join(dir, "SKILL.md");

    if (!fs.existsSync(mdPath)) {
      errors.push({ folder, name: folder, error: "SKILL.md tidak ditemukan." });
      continue;
    }

    const rawMd = fs.readFileSync(mdPath, "utf8");
    const parsed = parseFrontmatter(rawMd);
    if (!parsed.valid) {
      errors.push({ folder, name: parsed.meta?.name || folder, error: parsed.error });
      continue;
    }

    const meta = parsed.meta;
    const assetsDir = path.join(dir, "assets");
    const assets = {};
    if (fs.existsSync(assetsDir) && fs.statSync(assetsDir).isDirectory()) {
      for (const f of fs.readdirSync(assetsDir).sort()) {
        const full = path.join(assetsDir, f);
        if (fs.statSync(full).isFile()) {
          const content = fs.readFileSync(full, "utf8");
          if (f.endsWith(".json")) {
            try { assets[f] = JSON.parse(content); } catch { assets[f] = content; }
          } else {
            assets[f] = content;
          }
        }
      }
    }

    const scriptsDir = path.join(dir, "scripts");
    const scripts = {};
    let entryScript = null;
    if (fs.existsSync(scriptsDir) && fs.statSync(scriptsDir).isDirectory()) {
      for (const f of fs.readdirSync(scriptsDir).sort()) {
        const full = path.join(scriptsDir, f);
        if (fs.statSync(full).isFile() && f.endsWith(".js")) {
          scripts[f] = fs.readFileSync(full, "utf8");
          if (!entryScript) entryScript = f;
        }
      }
    }

    const command = String(meta.command || "").trim().toLowerCase().replace(/^\//, "");
    const triggers = Array.isArray(meta.triggers)
      ? meta.triggers.map(t => String(t).trim().toLowerCase()).filter(Boolean)
      : [];

    skills.push({
      name: String(meta.name).trim(),
      folder,
      description: String(meta.description).trim(),
      triggers,
      command,
      enabled: meta.enabled,
      output_type: String(meta.output_type || "text").trim().toLowerCase(),
      builtin: true,
      hasScript: Boolean(entryScript),
      entryScript,
      instructions: parsed.body,
      assets,
      scripts
    });
  }

  return { skills, errors };
}

function build() {
  const { skills, errors } = scanSkills();
  const builtAt = new Date().toISOString();

  // 1. CommonJS manifest untuk Vercel Serverless (api/_skills-manifest.js)
  const scriptRequires = skills
    .filter(s => s.hasScript && s.entryScript)
    .map(s => `  ${JSON.stringify(s.name)}: require("../skills/${s.folder}/scripts/${s.entryScript}")`)
    .join(",\n");

  const cjsOutput = `// AUTO-GENERATED BY scripts/build-skills.js — DO NOT EDIT MANUALLY
// Built at: ${builtAt}

const BUILTIN_SKILLS = ${JSON.stringify(skills, null, 2)};

const BUILD_ERRORS = ${JSON.stringify(errors, null, 2)};

const SCRIPT_MODULES = {
${scriptRequires}
};

module.exports = {
  BUILT_AT: ${JSON.stringify(builtAt)},
  BUILTIN_SKILLS,
  BUILD_ERRORS,
  SCRIPT_MODULES
};
`;

  // 2. ES Module manifest untuk Cloudflare Worker (cloudflare-worker/src/_skills-manifest.js)
  const esmOutput = `// AUTO-GENERATED BY scripts/build-skills.js — DO NOT EDIT MANUALLY
// Built at: ${builtAt}

export const BUILT_AT = ${JSON.stringify(builtAt)};

export const BUILTIN_SKILLS = ${JSON.stringify(skills, null, 2)};

export const BUILD_ERRORS = ${JSON.stringify(errors, null, 2)};
`;

  fs.mkdirSync(path.dirname(VERCEL_MANIFEST_PATH), { recursive: true });
  fs.mkdirSync(path.dirname(WORKER_MANIFEST_PATH), { recursive: true });
  fs.writeFileSync(VERCEL_MANIFEST_PATH, cjsOutput, "utf8");
  fs.writeFileSync(WORKER_MANIFEST_PATH, esmOutput, "utf8");

  console.log(`[build-skills] Compiled ${skills.length} skill(s), ${errors.length} error(s) at ${builtAt}`);
}

build();
