const vm = require("node:vm");
const { BUILTIN_SKILLS, BUILD_ERRORS, SCRIPT_MODULES } = require("./_skills-manifest");
const {
  redis,
  callAIRouter,
  sendDocument,
  telegramCall,
  redactSecrets,
  clip,
  formatBytes,
  sanitizeFileName
} = require("./_lib");

const DYNAMIC_SKILLS_KEY = "nerd:autoai:dynamic-skills";
const PENDING_INSTALL_PREFIX = "nerd:autoai:pending-skill:";
const REQUIRED_FIELDS = ["name", "description", "triggers", "command", "enabled", "output_type"];

// Modul & pola terlarang di lingkungan serverless/edge
const FORBIDDEN_PATTERNS = [
  { re: /\brequire\s*\(\s*["'](?:node:)?child_process["']\s*\)/, reason: "Dilarang menggunakan child_process di lingkungan serverless/edge." },
  { re: /\brequire\s*\(\s*["'](?:node:)?fs(?:\/promises)?["']\s*\)/, reason: "Dilarang mengakses filesystem lokal (fs) saat runtime serverless/edge." },
  { re: /\bfrom\s+["'](?:node:)?(?:child_process|fs(?:\/promises)?)["']/, reason: "Dilarang mengimpor fs/child_process di lingkungan serverless/edge." },
  { re: /\b(?:eval|Function)\s*\(/, reason: "Dilarang menggunakan eval() atau new Function() dinamis." },
  { re: /\bprocess\.env\.(?:ADMIN_PASSWORD|CONFIG_ENCRYPTION_KEY|UPSTASH_REDIS_REST_TOKEN|GITHUB_TOKEN)\b/, reason: "Dilarang membaca rahasia sistem dari process.env." },
  { re: /\b(?:rm\s+-rf|mkfs|dd\s+if=|shutdown|reboot)\b/i, reason: "Terdeteksi perintah sistem destruktif." }
];

/* ------------------------------------------------------------------ */
/* Timeout Guard & Error Fallback                                      */
/* ------------------------------------------------------------------ */

async function runWithTimeoutGuard(fn, timeoutMs = 15000, skillName = "skill") {
  const safeTimeout = Math.max(1000, Number(timeoutMs) || 15000);
  const controller = new AbortController();
  let timer = null;

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      const err = new Error(`Skill '${skillName}' melebihi batas waktu (${Math.round(safeTimeout / 1000)} detik).`);
      err.code = "SKILL_TIMEOUT";
      err.userMessage = `Timeout saat menjalankan skill ${skillName}.`;
      reject(err);
    }, safeTimeout);
  });

  try {
    return await Promise.race([
      Promise.resolve().then(() => fn(controller.signal)),
      timeoutPromise
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ */
/* Frontmatter YAML Parser & Serializer                                */
/* ------------------------------------------------------------------ */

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

function parseSkillMarkdown(raw) {
  const text = String(raw || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) {
    return { valid: false, error: "Header metadata YAML (---) tidak ditemukan di bagian paling atas SKILL.md.", meta: {}, body: text.trim() };
  }
  const endIdx = text.indexOf("\n---\n", 4);
  if (endIdx === -1) {
    return { valid: false, error: "Penutup metadata YAML (---) tidak ditemukan.", meta: {}, body: text.trim() };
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

  return { valid: true, error: null, meta, body };
}

function normalizeSkillSlug(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

/* ------------------------------------------------------------------ */
/* Dynamic Skill Storage Layer (Upstash Redis + Optional GitHub Sync)  */
/* ------------------------------------------------------------------ */

async function getDynamicSkillsMap() {
  try {
    const raw = await redis("GET", DYNAMIC_SKILLS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

async function saveDynamicSkillsMap(map) {
  await redis("SET", DYNAMIC_SKILLS_KEY, JSON.stringify(map));
}

async function syncSkillToGitHub(skillObj) {
  const token = process.env.GITHUB_TOKEN || "";
  const repo = process.env.GITHUB_REPO || "";
  const branch = process.env.GITHUB_BRANCH || "main";
  if (!token || !repo || !repo.includes("/")) return { synced: false, reason: "GitHub sync tidak dikonfigurasi." };

  const filesToCommit = [
    { path: `skills/${skillObj.name}/SKILL.md`, content: skillObj.skillMd }
  ];
  for (const [fn, content] of Object.entries(skillObj.assets || {})) {
    const serialized = typeof content === "string" ? content : JSON.stringify(content, null, 2);
    filesToCommit.push({ path: `skills/${skillObj.name}/assets/${fn}`, content: serialized });
  }
  for (const [fn, content] of Object.entries(skillObj.scripts || {})) {
    filesToCommit.push({ path: `skills/${skillObj.name}/scripts/${fn}`, content: String(content) });
  }

  for (const file of filesToCommit) {
    const apiUrl = `https://api.github.com/repos/${repo}/contents/${file.path}`;
    let sha = undefined;
    try {
      const check = await fetch(`${apiUrl}?ref=${encodeURIComponent(branch)}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "NerdProjectBot/6.0"
        }
      });
      if (check.ok) {
        const existing = await check.json();
        sha = existing.sha;
      }
    } catch { /* abaikan */ }

    const putRes = await fetch(apiUrl, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "NerdProjectBot/6.0"
      },
      body: JSON.stringify({
        message: `chore(skill): auto-install skill ${skillObj.name}`,
        content: Buffer.from(file.content, "utf8").toString("base64"),
        branch,
        ...(sha ? { sha } : {})
      })
    });
    if (!putRes.ok) {
      return { synced: false, reason: `GitHub HTTP ${putRes.status}` };
    }
  }
  return { synced: true };
}

/* ------------------------------------------------------------------ */
/* Gabungan Registry: Manifest Statis (Builtin) + Storage Dinamis      */
/* ------------------------------------------------------------------ */

async function getAllSkills(includeDisabled = false) {
  const dynamicMap = await getDynamicSkillsMap();
  const merged = new Map();

  for (const b of BUILTIN_SKILLS) {
    const override = dynamicMap[b.name];
    merged.set(b.name, {
      ...b,
      enabled: override && typeof override.enabled === "boolean" ? override.enabled : b.enabled,
      builtin: true,
      dynamic: false
    });
  }

  for (const [name, dyn] of Object.entries(dynamicMap)) {
    if (dyn._overrideOnly) continue;
    merged.set(name, {
      ...dyn,
      builtin: false,
      dynamic: true
    });
  }

  const list = [...merged.values()];
  return includeDisabled ? list : list.filter(s => s.enabled !== false);
}

async function getSkillsReport() {
  const all = await getAllSkills(true);
  const active = all.filter(s => s.enabled);
  const disabled = all.filter(s => !s.enabled);
  return {
    total: all.length,
    loadedCount: active.length,
    disabledCount: disabled.length,
    failedCount: BUILD_ERRORS.length,
    loaded: active.map(s => ({
      name: s.name,
      description: s.description,
      command: s.command ? `/${s.command}` : "",
      triggers: s.triggers || [],
      enabled: true,
      output_type: s.output_type || "text",
      builtin: Boolean(s.builtin),
      hasScript: Boolean(s.hasScript),
      status: "loaded"
    })),
    disabled: disabled.map(s => ({
      name: s.name,
      description: s.description,
      command: s.command ? `/${s.command}` : "",
      enabled: false,
      output_type: s.output_type || "text",
      builtin: Boolean(s.builtin),
      status: "disabled"
    })),
    failed: BUILD_ERRORS
  };
}

async function buildSkillCatalogPrompt() {
  const active = await getAllSkills(false);
  if (!active.length) return "";
  const lines = active.map(s => {
    const cmd = s.command ? ` (/${s.command})` : "";
    const mode = s.hasScript ? "script+AI" : "prompt-only";
    return `- ${s.name}${cmd} [${mode}, output:${s.output_type}]: ${s.description}`;
  });
  return `MODULAR SKILLS AKTIF:\n${lines.join("\n")}`;
}

async function matchSkillForInput(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return null;
  const active = await getAllSkills(false);

  const cmdMatch = /^\/([a-z0-9_-]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text);
  if (cmdMatch) {
    const cmd = cmdMatch[1].toLowerCase();
    const args = (cmdMatch[2] || "").trim();

    if (/^to[a-z0-9]{1,12}$/i.test(cmd) && cmd !== "to") {
      const sender = active.find(s => s.name === "file-sender");
      if (sender) return { skill: sender, command: cmd, args, matchType: "command" };
    }

    for (const s of active) {
      if (s.command === cmd || s.name.toLowerCase() === cmd) {
        return { skill: s, command: cmd, args, matchType: "command" };
      }
    }
  }

  const lower = text.toLowerCase();
  for (const s of active) {
    if (Array.isArray(s.triggers) && s.triggers.some(t => t && lower.includes(t))) {
      return { skill: s, command: null, args: text, matchType: "trigger" };
    }
  }

  return null;
}

/* ------------------------------------------------------------------ */
/* Eksekutor Script Skill (Builtin Module + Dynamic Sandbox Runner)    */
/* ------------------------------------------------------------------ */

async function executeSkillScript(skill, ctx, timeoutMs = 15000) {
  if (!skill.hasScript) return null;

  return await runWithTimeoutGuard(async signal => {
    const runCtx = { ...ctx, signal };

    // 1. Builtin pre-compiled module
    if (skill.builtin && SCRIPT_MODULES[skill.name]) {
      const mod = SCRIPT_MODULES[skill.name];
      if (typeof mod.run === "function") return await mod.run(runCtx);
      if (typeof mod === "function") return await mod(runCtx);
      throw new Error(`Module skill '${skill.name}' tidak mengekspor fungsi run(ctx).`);
    }

    // 2. Dynamic skill script (dijalankan dalam VM terisolasi dengan Web Standard API)
    const entryName = skill.entryScript || Object.keys(skill.scripts || {})[0];
    const code = skill.scripts?.[entryName];
    if (!code) throw new Error(`File script '${entryName || "index.js"}' kosong.`);

    const sandboxModule = { exports: {} };
    const safeRequire = modName => {
      if (modName === "node:url" || modName === "url") return require("node:url");
      if (modName === "node:crypto" || modName === "crypto") return require("node:crypto");
      throw new Error(`Module '${modName}' tidak diizinkan pada dynamic skill.`);
    };

    const sandbox = {
      module: sandboxModule,
      exports: sandboxModule.exports,
      require: safeRequire,
      fetch,
      URL,
      URLSearchParams,
      Headers,
      Request,
      Response,
      FormData,
      Blob,
      TextEncoder,
      TextDecoder,
      AbortController,
      setTimeout,
      clearTimeout,
      console: { log() {}, warn() {}, error() {} }
    };

    const context = vm.createContext(sandbox);
    const wrapped = `(function(module, exports, require) {\n${code}\n})`;
    const fn = vm.runInContext(wrapped, context, { timeout: 2000 });
    fn(sandboxModule, sandboxModule.exports, safeRequire);

    const exported = sandboxModule.exports;
    if (typeof exported?.run === "function") return await exported.run(runCtx);
    if (typeof exported === "function") return await exported(runCtx);
    throw new Error("Script skill wajib mengekspor `module.exports = { run }` atau fungsi default.");
  }, timeoutMs, skill.name);
}

/* ------------------------------------------------------------------ */
/* Ekstraksi Paket Skill (.zip atau .md)                               */
/* ------------------------------------------------------------------ */

function extractPackageFromBuffer(fileName, bytes) {
  const lower = String(fileName || "").toLowerCase();
  const files = {};

  if (lower.endsWith(".zip")) {
    const AdmZip = require("adm-zip");
    const zip = new AdmZip(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    const entries = zip.getEntries().filter(e => !e.isDirectory && !e.entryName.startsWith("__MACOSX/"));
    if (!entries.length) throw new Error("Arsip ZIP kosong.");

    // Deteksi apakah file dibungkus dalam satu root folder (mis. my-skill/SKILL.md)
    const firstParts = entries.map(e => e.entryName.split("/")[0]);
    const hasSingleRoot = entries.every(e => e.entryName.includes("/")) && new Set(firstParts).size === 1;

    for (const entry of entries.slice(0, 40)) {
      const rel = hasSingleRoot ? entry.entryName.split("/").slice(1).join("/") : entry.entryName;
      if (!rel) continue;
      files[rel] = entry.getData().toString("utf8");
    }
  } else if (lower.endsWith(".md")) {
    files["SKILL.md"] = new TextDecoder("utf-8").decode(bytes);
  } else {
    throw new Error("Format paket skill harus .zip atau SKILL.md (.md).");
  }

  return files;
}

/* ------------------------------------------------------------------ */
/* Strict Validation Gate                                              */
/* ------------------------------------------------------------------ */

async function validateSkillPackage(filesMap, options = {}) {
  const issues = [];
  const skillMdKey = Object.keys(filesMap).find(k => k.toLowerCase() === "skill.md");
  if (!skillMdKey || !filesMap[skillMdKey]) {
    return {
      ok: false,
      issues: ["File SKILL.md tidak ditemukan di root paket skill."],
      parsed: null
    };
  }

  const skillMd = String(filesMap[skillMdKey]);
  const parsed = parseSkillMarkdown(skillMd);
  if (!parsed.valid) {
    return {
      ok: false,
      issues: [parsed.error],
      parsed: null
    };
  }

  const meta = parsed.meta;
  for (const field of REQUIRED_FIELDS) {
    if (!(field in meta) || meta[field] === undefined || meta[field] === null || (["name", "description"].includes(field) && !String(meta[field]).trim())) {
      issues.push(`Field frontmatter YAML wajib '${field}' tidak ada atau kosong.`);
    }
  }

  if (typeof meta.enabled !== "boolean") {
    issues.push("Field 'enabled' pada YAML harus berupa boolean (true atau false).");
  }

  const validOutputs = ["text", "file", "json", "csv", "html", "md"];
  const outputType = String(meta.output_type || "").toLowerCase();
  if (!validOutputs.includes(outputType)) {
    issues.push(`Field 'output_type' tidak valid ('${meta.output_type}'). Gunakan salah satu: ${validOutputs.join(", ")}.`);
  }

  if (!Array.isArray(meta.triggers)) {
    issues.push("Field 'triggers' harus berupa array YAML, contoh: [kata1, kata2].");
  }

  const slug = normalizeSkillSlug(meta.name);
  if (!slug || slug.length < 2) {
    issues.push("Field 'name' harus berupa slug huruf/angka/tanda hubung minimal 2 karakter.");
  }

  const cmd = String(meta.command || "").trim().toLowerCase().replace(/^\//, "");
  const reservedCommands = new Set(["start", "help", "status", "memory", "remember", "forget", "clear", "skills", "install_skill", "confirm_install", "create_skill", "toggle_skill", "delete_skill", "to"]);
  if (cmd && reservedCommands.has(cmd)) {
    issues.push(`Command '/${cmd}' bentrok dengan perintah sistem inti bot.`);
  }

  // Cek bentrok nama atau command dengan skill bawaan (kecuali jika explicitly allowOverwrite untuk dynamic skill)
  const existingSkills = await getAllSkills(true);
  for (const ex of existingSkills) {
    if (ex.name === slug && ex.builtin) {
      issues.push(`Nama skill '${slug}' bentrok dengan skill bawaan (built-in) sistem.`);
    }
    if (cmd && ex.command === cmd && ex.name !== slug) {
      issues.push(`Command '/${cmd}' sudah digunakan oleh skill '${ex.name}'.`);
    }
  }

  // Validasi file dalam scripts/ (jika ada; skill prompt-only tanpa scripts/ tetap lolos)
  const assets = {};
  const scripts = {};
  let entryScript = null;

  for (const [relPath, content] of Object.entries(filesMap)) {
    if (relPath === skillMdKey) continue;
    if (relPath.startsWith("assets/")) {
      const fn = relPath.slice("assets/".length);
      if (fn) {
        if (fn.endsWith(".json")) {
          try {
            assets[fn] = JSON.parse(content);
          } catch (e) {
            issues.push(`Asset JSON '${relPath}' tidak valid: ${e.message}`);
          }
        } else {
          assets[fn] = content;
        }
      }
    } else if (relPath.startsWith("scripts/")) {
      const fn = relPath.slice("scripts/".length);
      if (!fn) continue;
      if (!fn.endsWith(".js")) {
        issues.push(`Script '${relPath}' harus berekstensi .js agar kompatibel dengan runtime Node/Worker.`);
        continue;
      }

      // 1. Cek pola API berbahaya / Node-only terlarang
      for (const rule of FORBIDDEN_PATTERNS) {
        if (rule.re.test(content)) {
          issues.push(`[${relPath}] ${rule.reason}`);
        }
      }

      // 2. Cek syntax error menggunakan vm.Script tanpa mengeksekusi kode
      try {
        new vm.Script(`(function(module, exports, require) {\n${content}\n})`, { filename: relPath });
      } catch (syntaxErr) {
        issues.push(`[${relPath}] Syntax error: ${syntaxErr.message}`);
      }

      // 3. Pastikan script mengekspor fungsi run atau module.exports
      if (!/module\.exports\s*=|exports\.run\s*=/.test(content)) {
        issues.push(`[${relPath}] Script wajib mengekspor fungsi standar (contoh: module.exports = { run }).`);
      }

      scripts[fn] = content;
      if (!entryScript) entryScript = fn;
    }
  }

  if (!parsed.body || parsed.body.length < 10) {
    issues.push("Isi instruksi markdown di bawah frontmatter SKILL.md terlalu pendek/kosong.");
  }

  return {
    ok: issues.length === 0,
    issues,
    skillPackage: {
      name: slug,
      description: String(meta.description || "").trim(),
      triggers: Array.isArray(meta.triggers) ? meta.triggers.map(t => String(t).trim().toLowerCase()).filter(Boolean) : [],
      command: cmd,
      enabled: Boolean(meta.enabled),
      output_type: outputType || "text",
      hasScript: Boolean(entryScript),
      entryScript,
      instructions: parsed.body,
      skillMd,
      assets,
      scripts
    }
  };
}

/* ------------------------------------------------------------------ */
/* Auto-Adaptation (Auto-Fix) via AI & Packaging ZIP                   */
/* ------------------------------------------------------------------ */

function buildSkillZipBuffer(skillPkg) {
  const AdmZip = require("adm-zip");
  const zip = new AdmZip();
  const root = skillPkg.name || "custom-skill";
  zip.addFile(`${root}/SKILL.md`, Buffer.from(skillPkg.skillMd, "utf8"));
  for (const [fn, val] of Object.entries(skillPkg.assets || {})) {
    const str = typeof val === "string" ? val : JSON.stringify(val, null, 2);
    zip.addFile(`${root}/assets/${fn}`, Buffer.from(str, "utf8"));
  }
  for (const [fn, code] of Object.entries(skillPkg.scripts || {})) {
    zip.addFile(`${root}/scripts/${fn}`, Buffer.from(String(code), "utf8"));
  }
  return zip.toBuffer();
}

async function autoAdaptSkillPackage(config, rawFilesMap, validationIssues) {
  const existingSkills = await getAllSkills(true);
  const takenNames = existingSkills.map(s => s.name).join(", ");
  const takenCommands = existingSkills.map(s => s.command).filter(Boolean).join(", ");

  const systemPrompt = `Kamu adalah arsitek plugin modular NERD-PROJECT-AUTO-AI.
Tugasmu memperbaiki paket skill yang gagal validasi agar 100% lolos Strict Validation Gate.
Aturan wajib:
1. Balas HANYA dengan objek JSON valid tanpa markdown code fence dan tanpa teks pengantar/penutup.
2. Format JSON wajib:
{
  "skillMd": "---\\nname: slug-unik\\ndescription: ...\\ntriggers: [kata1, kata2]\\ncommand: cmdunik\\nenabled: true\\noutput_type: text\\n---\\n\\n# Judul\\nInstruksi...",
  "assets": { "config.json": "{}" },
  "scripts": { "index.js": "async function run(ctx) { ... }\\nmodule.exports = { run };" }
}
3. Jika skill tidak butuh kode eksternal, kosongkan objek "scripts": {}.
4. Jika ada script di "scripts", DILARANG menggunakan require('fs'), require('child_process'), eval(), atau process.env sensitif. Gunakan hanya Web Standard fetch(), URL, JSON, dan module.exports = { run }.
5. Nama skill TIDAK BOLEH bentrok dengan: [${takenNames}].
6. Command TIDAK BOLEH bentrok dengan: [${takenCommands}, start, help, status, memory, remember, forget, skills, install_skill, confirm_install, create_skill, toggle_skill, delete_skill, to].`;

  const userPrompt = `MASALAH VALIDASI YANG HARUS DIPERBAIKI:
${validationIssues.map((x, i) => `${i + 1}. ${x}`).join("\n")}

ISI FILE PAKET ASLI:
${JSON.stringify(rawFilesMap, null, 2).slice(0, 25000)}

Perbaiki paket skill di atas agar valid dan siap dipasang.`;

  const aiRes = await callAIRouter(config, [{ role: "user", content: userPrompt }], systemPrompt, {
    maxTokens: 4500,
    temperature: 0.2,
    budgetMs: 18000
  });

  const cleaned = aiRes.text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const parsedJson = JSON.parse(cleaned);
  const adaptedFiles = {
    "SKILL.md": String(parsedJson.skillMd || "")
  };
  if (parsedJson.assets && typeof parsedJson.assets === "object") {
    for (const [k, v] of Object.entries(parsedJson.assets)) {
      adaptedFiles[`assets/${k.replace(/^assets\//, "")}`] = typeof v === "string" ? v : JSON.stringify(v, null, 2);
    }
  }
  if (parsedJson.scripts && typeof parsedJson.scripts === "object") {
    for (const [k, v] of Object.entries(parsedJson.scripts)) {
      adaptedFiles[`scripts/${k.replace(/^scripts\//, "")}`] = String(v);
    }
  }
  return adaptedFiles;
}

/* ------------------------------------------------------------------ */
/* Pemasangan Skill ke Storage Dinamis                                 */
/* ------------------------------------------------------------------ */

async function commitSkillInstall(skillPkg) {
  const dynamicMap = await getDynamicSkillsMap();
  dynamicMap[skillPkg.name] = {
    ...skillPkg,
    installedAt: new Date().toISOString()
  };
  await saveDynamicSkillsMap(dynamicMap);
  const gh = await syncSkillToGitHub(skillPkg);
  return { installed: true, githubSynced: gh.synced };
}

/* ------------------------------------------------------------------ */
/* Handler /install_skill & /confirm_install                           */
/* ------------------------------------------------------------------ */

async function handleInstallSkill({ config, token, chatId, message, fileName, fileBytes }) {
  let rawFiles;
  try {
    rawFiles = extractPackageFromBuffer(fileName, fileBytes);
  } catch (err) {
    await telegramCall(token, "sendMessage", {
      chat_id: chatId,
      text: `❌ Gagal membaca paket skill: ${err.message}`,
      reply_to_message_id: message.message_id
    });
    return { ok: false };
  }

  const check = await validateSkillPackage(rawFiles);
  if (check.ok) {
    const resInstall = await commitSkillInstall(check.skillPackage);
    const cmdInfo = check.skillPackage.command ? ` (/${check.skillPackage.command})` : "";
    await telegramCall(token, "sendMessage", {
      chat_id: chatId,
      text: `✅ Skill *${check.skillPackage.name}*${cmdInfo} lolos validasi ketat dan berhasil dipasang.${resInstall.githubSynced ? "\n📦 Tersinkronisasi ke repository GitHub." : ""}`,
      parse_mode: "Markdown",
      reply_to_message_id: message.message_id
    });
    return { ok: true, skill: check.skillPackage.name };
  }

  // TIDAK LOLOS: Tolak pemasangan utama + Auto-Adapt via AI
  const reportText = check.issues.map((it, idx) => `${idx + 1}. ${it}`).join("\n");
  await telegramCall(token, "sendMessage", {
    chat_id: chatId,
    text: `⛔ *Pemasangan ditolak (Strict Validation Gate):*\n${clip(reportText, 1200)}\n\n⚙️ Menjalankan auto-adaptasi struktur & kode agar kompatibel...`,
    parse_mode: "Markdown",
    reply_to_message_id: message.message_id
  });

  try {
    const adaptedFiles = await autoAdaptSkillPackage(config, rawFiles, check.issues);
    const recheck = await validateSkillPackage(adaptedFiles);
    if (!recheck.ok) {
      await telegramCall(token, "sendMessage", {
        chat_id: chatId,
        text: `⚠️ Auto-adaptasi belum sepenuhnya lolos:\n${recheck.issues.join("\n")}\nPerbaiki manual lalu kirim ulang paketnya.`
      });
      return { ok: false };
    }

    const adaptedPkg = recheck.skillPackage;
    const pendingToken = Math.random().toString(36).slice(2, 10);
    await redis("SET", `${PENDING_INSTALL_PREFIX}${chatId}`, JSON.stringify({
      token: pendingToken,
      skillPackage: adaptedPkg,
      createdAt: new Date().toISOString()
    }), "EX", "3600");

    const zipBuf = buildSkillZipBuffer(adaptedPkg);
    const zipName = `${adaptedPkg.name}-adapted.zip`;

    await sendDocument(token, chatId, {
      data: zipBuf,
      filename: zipName,
      mimeType: "application/zip"
    }, {
      caption: `🛠 Paket skill hasil auto-adaptasi siap pasang (${adaptedPkg.name} · ${formatBytes(zipBuf.length)}).`,
      replyTo: message.message_id
    });

    await telegramCall(token, "sendMessage", {
      chat_id: chatId,
      text: `Klik tombol di bawah atau kirim /confirm_install untuk memasang *${adaptedPkg.name}* ke sistem aktif.`,
      parse_mode: "Markdown",
      reply_markup: {
        inline_keyboard: [[
          { text: "✅ Pasang Versi Perbaikan", callback_data: `confirm_install:${pendingToken}` }
        ]]
      }
    });
    return { ok: true, pending: adaptedPkg.name };
  } catch (adaptErr) {
    await telegramCall(token, "sendMessage", {
      chat_id: chatId,
      text: `⚠️ Auto-adaptasi gagal: ${clip(redactSecrets(adaptErr.message), 250)}`
    });
    return { ok: false };
  }
}

async function handleConfirmInstall({ token, chatId, callbackToken = null, replyTo = null }) {
  const key = `${PENDING_INSTALL_PREFIX}${chatId}`;
  const raw = await redis("GET", key);
  if (!raw) {
    await telegramCall(token, "sendMessage", {
      chat_id: chatId,
      text: "Tidak ada paket skill hasil perbaikan yang menunggu konfirmasi (atau sudah kedaluwarsa)."
    });
    return { ok: false };
  }

  let pending;
  try {
    pending = JSON.parse(raw);
  } catch {
    await redis("DEL", key);
    return { ok: false };
  }

  if (callbackToken && pending.token !== callbackToken) {
    await telegramCall(token, "sendMessage", {
      chat_id: chatId,
      text: "Token konfirmasi tidak cocok dengan sesi terbaru."
    });
    return { ok: false };
  }

  // Validasi ulang sebelum commit final
  const filesToVerify = { "SKILL.md": pending.skillPackage.skillMd };
  for (const [k, v] of Object.entries(pending.skillPackage.assets || {})) {
    filesToVerify[`assets/${k}`] = typeof v === "string" ? v : JSON.stringify(v, null, 2);
  }
  for (const [k, v] of Object.entries(pending.skillPackage.scripts || {})) {
    filesToVerify[`scripts/${k}`] = String(v);
  }

  const recheck = await validateSkillPackage(filesToVerify);
  if (!recheck.ok) {
    await telegramCall(token, "sendMessage", {
      chat_id: chatId,
      text: `❌ Gagal validasi ulang:\n${recheck.issues.join("\n")}`
    });
    return { ok: false };
  }

  await redis("DEL", key);
  const resInstall = await commitSkillInstall(recheck.skillPackage);
  const cmdInfo = recheck.skillPackage.command ? ` (/${recheck.skillPackage.command})` : "";

  await telegramCall(token, "sendMessage", {
    chat_id: chatId,
    text: `✅ Skill *${recheck.skillPackage.name}*${cmdInfo} berhasil dipasang dan langsung aktif.${resInstall.githubSynced ? "\n📦 Tersinkronisasi ke repository GitHub." : ""}`,
    parse_mode: "Markdown",
    ...(replyTo ? { reply_to_message_id: replyTo } : {})
  });
  return { ok: true, skill: recheck.skillPackage.name };
}

/* ------------------------------------------------------------------ */
/* Handler /create_skill <deskripsi>                                   */
/* ------------------------------------------------------------------ */

async function handleCreateSkill({ config, token, chatId, message, description }) {
  const desc = String(description || "").trim();
  if (!desc) {
    await telegramCall(token, "sendMessage", {
      chat_id: chatId,
      text: "Format: /create_skill <deskripsi fitur skill>\nContoh: /create_skill cek kurs mata uang IDR ke USD dari API publik dan kirim JSON"
    });
    return { ok: false };
  }

  const existingSkills = await getAllSkills(true);
  const takenNames = existingSkills.map(s => s.name).join(", ");
  const takenCommands = existingSkills.map(s => s.command).filter(Boolean).join(", ");

  const systemPrompt = `Kamu adalah arsitek skill modular NERD-PROJECT-AUTO-AI.
Buat paket skill baru yang langsung siap pakai berdasarkan permintaan pengguna.
Aturan wajib:
1. Balas HANYA dengan JSON valid tanpa markdown code fence dan tanpa teks pengantar/penutup.
2. Struktur JSON:
{
  "skillMd": "---\\nname: slug-skill\\ndescription: Deskripsi singkat\\ntriggers: [trigger1, trigger2]\\ncommand: namacmd\\nenabled: true\\noutput_type: text\\n---\\n\\n# Judul Skill\\nInstruksi ringkas untuk AI...",
  "assets": {},
  "scripts": {
    "index.js": "async function run(ctx) {\\n  // Gunakan fetch() Web Standard jika ambil data publik\\n  return { ok: true, promptContext: 'hasil' };\\n}\\nmodule.exports = { run };"
  }
}
3. Jika skill hanya berupa instruksi AI (tanpa perlu HTTP request/kalkulasi kode), isi "scripts": {}.
4. Jika menggunakan script di "scripts", DILARANG memakai require('fs'), require('child_process'), atau eval(). Gunakan hanya fetch() Web Standard dan module.exports = { run }.
5. Nama skill TIDAK BOLEH sama dengan: [${takenNames}].
6. Command TIDAK BOLEH sama dengan: [${takenCommands}, start, help, status, memory, remember, forget, skills, install_skill, confirm_install, create_skill, toggle_skill, delete_skill, to].
7. Parameter ctx yang diterima run(ctx): { args, text, url, chatId, signal }. Return dari run(ctx) dapat berupa { ok: true, promptContext: "..." } atau { ok: true, file: { data, filename, mimeType }, caption: "..." }.`;

  try {
    const aiRes = await callAIRouter(config, [{ role: "user", content: `Buatkan skill untuk: ${desc}` }], systemPrompt, {
      maxTokens: 4500,
      temperature: 0.25,
      budgetMs: 18000
    });

    const cleaned = aiRes.text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
    const generated = JSON.parse(cleaned);
    const filesMap = { "SKILL.md": String(generated.skillMd || "") };

    if (generated.assets && typeof generated.assets === "object") {
      for (const [k, v] of Object.entries(generated.assets)) {
        filesMap[`assets/${k.replace(/^assets\//, "")}`] = typeof v === "string" ? v : JSON.stringify(v, null, 2);
      }
    }
    if (generated.scripts && typeof generated.scripts === "object") {
      for (const [k, v] of Object.entries(generated.scripts)) {
        filesMap[`scripts/${k.replace(/^scripts\//, "")}`] = String(v);
      }
    }

    let check = await validateSkillPackage(filesMap);
    if (!check.ok) {
      const adapted = await autoAdaptSkillPackage(config, filesMap, check.issues);
      check = await validateSkillPackage(adapted);
    }

    if (!check.ok) {
      await telegramCall(token, "sendMessage", {
        chat_id: chatId,
        text: `❌ Skill gagal melewati validasi ketat:\n${check.issues.join("\n")}`
      });
      return { ok: false };
    }

    const pkg = check.skillPackage;
    const resInstall = await commitSkillInstall(pkg);
    const zipBuf = buildSkillZipBuffer(pkg);
    const zipName = `${pkg.name}.zip`;

    await sendDocument(token, chatId, {
      data: zipBuf,
      filename: zipName,
      mimeType: "application/zip"
    }, {
      caption: `✅ Skill baru '${pkg.name}'${pkg.command ? ` (/${pkg.command})` : ""} berhasil dibuat, lolos validasi, dan langsung aktif${resInstall.githubSynced ? " + tersinkron ke GitHub" : ""}.`,
      replyTo: message.message_id
    });

    return { ok: true, skill: pkg.name };
  } catch (err) {
    await telegramCall(token, "sendMessage", {
      chat_id: chatId,
      text: `⚠️ Gagal membuat skill otomatis: ${clip(redactSecrets(err.message), 260)}`,
      reply_to_message_id: message.message_id
    });
    return { ok: false };
  }
}

/* ------------------------------------------------------------------ */
/* Manajemen Toggle & Delete Skill                                     */
/* ------------------------------------------------------------------ */

async function toggleSkillState(skillName, desiredState = null) {
  const slug = normalizeSkillSlug(skillName);
  const all = await getAllSkills(true);
  const target = all.find(s => s.name === slug);
  if (!target) return { ok: false, error: `Skill '${skillName}' tidak ditemukan.` };

  const nextEnabled = typeof desiredState === "boolean" ? desiredState : !target.enabled;
  const dynamicMap = await getDynamicSkillsMap();

  if (target.builtin) {
    dynamicMap[slug] = { _overrideOnly: true, name: slug, enabled: nextEnabled };
  } else {
    dynamicMap[slug] = { ...dynamicMap[slug], enabled: nextEnabled };
  }
  await saveDynamicSkillsMap(dynamicMap);
  return { ok: true, name: slug, enabled: nextEnabled };
}

async function deleteDynamicSkill(skillName) {
  const slug = normalizeSkillSlug(skillName);
  const all = await getAllSkills(true);
  const target = all.find(s => s.name === slug);
  if (!target) return { ok: false, error: `Skill '${skillName}' tidak ditemukan.` };
  if (target.builtin) {
    return { ok: false, error: `Skill '${slug}' adalah skill bawaan (built-in). Gunakan /toggle_skill ${slug} untuk menonaktifkannya.` };
  }

  const dynamicMap = await getDynamicSkillsMap();
  delete dynamicMap[slug];
  await saveDynamicSkillsMap(dynamicMap);
  return { ok: true, name: slug };
}

module.exports = {
  getAllSkills,
  getSkillsReport,
  buildSkillCatalogPrompt,
  matchSkillForInput,
  executeSkillScript,
  runWithTimeoutGuard,
  validateSkillPackage,
  handleInstallSkill,
  handleConfirmInstall,
  handleCreateSkill,
  toggleSkillState,
  deleteDynamicSkill
};
