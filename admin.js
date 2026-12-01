const crypto = require("node:crypto");
const { getConfig, saveConfig, authorized, send, publicConfig } = require("./_lib");
const { getSkillsReport, toggleSkillState, deleteDynamicSkill } = require("./skill-manager");

module.exports = async function handler(req, res) {
  if (!authorized(req)) return send(res, 401, { ok: false, error: "Password admin salah." });
  try {
    let config = await getConfig() || {
      telegramToken: "",
      webhookSecret: "",
      aiOrder: ["gemini", "groq", "openrouter", "ollama"],
      providers: {
        gemini: { apiKey: "", model: "gemini-2.5-flash" },
        groq: { apiKey: "", model: "llama-3.3-70b-versatile" },
        openrouter: { apiKey: "", model: "openrouter/free" },
        ollama: { apiKey: "", model: "", baseUrl: "https://ollama.com" }
      },
      systemPrompt: "Kamu adalah asisten AI di Telegram. Jawab singkat dan langsung ke inti dalam bahasa pengguna."
    };

    if (req.method === "GET") {
      let telegram = { connected: false, botName: "" };
      if (config.telegramToken) {
        try {
          const r = await fetch(`https://api.telegram.org/bot${config.telegramToken}/getMe`);
          const d = await r.json();
          telegram = { connected: Boolean(d.ok), botName: d.result?.username || "" };
        } catch {}
      }
      const skills = await getSkillsReport();
      return send(res, 200, { ok: true, config: publicConfig(config), telegram, skills });
    }

    if (req.method !== "POST") return send(res, 405, { ok: false, error: "Method tidak didukung." });
    const body = req.body || {};
    const action = body.action || "save";

    if (action === "skills") {
      const skills = await getSkillsReport();
      return send(res, 200, { ok: true, skills });
    }

    if (action === "toggle_skill") {
      const toggled = await toggleSkillState(body.name, typeof body.enabled === "boolean" ? body.enabled : null);
      if (!toggled.ok) return send(res, 400, { ok: false, error: toggled.error });
      const skills = await getSkillsReport();
      return send(res, 200, { ok: true, message: `Skill ${toggled.name} ${toggled.enabled ? "diaktifkan" : "dinonaktifkan"}.`, skills });
    }

    if (action === "delete_skill") {
      const deleted = await deleteDynamicSkill(body.name);
      if (!deleted.ok) return send(res, 400, { ok: false, error: deleted.error });
      const skills = await getSkillsReport();
      return send(res, 200, { ok: true, message: `Skill ${deleted.name} dihapus.`, skills });
    }

    if (action === "save") {
      if (typeof body.telegramToken === "string" && body.telegramToken.trim()) {
        config.telegramToken = body.telegramToken.trim();
      }
      if (body.providers && typeof body.providers === "object") {
        for (const name of ["gemini", "groq", "openrouter", "ollama"]) {
          const incoming = body.providers[name] || {};
          config.providers[name] = config.providers[name] || { apiKey: "", model: "" };
          if (typeof incoming.apiKey === "string" && incoming.apiKey.trim()) {
            config.providers[name].apiKey = incoming.apiKey.trim();
          }
          if (typeof incoming.model === "string") config.providers[name].model = incoming.model.trim();
          if (name === "ollama" && typeof incoming.baseUrl === "string" && incoming.baseUrl.trim()) {
            config.providers[name].baseUrl = incoming.baseUrl.trim().replace(/\/+$/, "");
          }
        }
      }
      if (Array.isArray(body.aiOrder)) {
        config.aiOrder = body.aiOrder.filter(x => ["gemini", "groq", "openrouter", "ollama"].includes(x));
      }
      if (typeof body.systemPrompt === "string" && body.systemPrompt.trim()) {
        config.systemPrompt = body.systemPrompt.trim().slice(0, 4000);
      }
      await saveConfig(config);
      return send(res, 200, { ok: true, message: "Pengaturan tersimpan.", config: publicConfig(config) });
    }

    if (action === "connect") {
      if (body.telegramToken && typeof body.telegramToken === "string") config.telegramToken = body.telegramToken.trim();
      if (!config.telegramToken) return send(res, 400, { ok: false, error: "Masukkan token Telegram terlebih dahulu." });
      const baseUrl = process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "";
      const origin = body.origin && /^https:\/\/[a-z0-9.-]+$/i.test(body.origin) ? body.origin : baseUrl;
      if (!origin) return send(res, 400, { ok: false, error: "Deploy ke Vercel terlebih dahulu agar URL webhook tersedia." });
      config.webhookSecret = config.webhookSecret || crypto.randomBytes(32).toString("hex");
      const webhookUrl = `${origin}/api/telegram`;
      const api = await fetch(`https://api.telegram.org/bot${config.telegramToken}/setWebhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: webhookUrl,
          secret_token: config.webhookSecret,
          allowed_updates: ["message", "callback_query"]
        })
      });
      const result = await api.json();
      if (!result.ok) return send(res, 400, { ok: false, error: result.description || "Telegram menolak webhook." });
      await saveConfig(config);
      return send(res, 200, { ok: true, message: "Webhook Telegram berhasil dipasang.", webhookUrl });
    }

    if (action === "disconnect") {
      if (config.telegramToken) {
        await fetch(`https://api.telegram.org/bot${config.telegramToken}/deleteWebhook`, { method: "POST" });
      }
      return send(res, 200, { ok: true, message: "Webhook dinonaktifkan." });
    }

    return send(res, 400, { ok: false, error: "Action tidak dikenal." });
  } catch (error) {
    return send(res, 500, { ok: false, error: error.message || "Terjadi kesalahan server." });
  }
};
