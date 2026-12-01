const {
  redis, getConfig, send, telegramCall, sendDocument,
  withBriefRules, fileModeRule, parseFileRequest, postProcessFileContent,
  mimeFromName, sanitizeFileName, formatBytes, clip, redactSecrets,
  callAIRouter, isTelegramOwner, extFromName
} = require("./_lib");
const {
  getAllSkills,
  getSkillsReport,
  buildSkillCatalogPrompt,
  matchSkillForInput,
  executeSkillScript,
  runWithTimeoutGuard,
  handleInstallSkill,
  handleConfirmInstall,
  handleCreateSkill,
  toggleSkillState,
  deleteDynamicSkill
} = require("./skill-manager");
const { scrapeUrl, formatScrapeResult, scrapeToPromptText, extractFirstUrl } = require("./scraper");
const { readTelegramAttachment, extractAttachment } = require("./analyze");

const HANDLER_BUDGET_MS = 26000;
const SKILL_TIMEOUT_MS = 15000;
const REPLY_LIMIT = 3900;
const DEFAULT_MAX_TOKENS = 1800;
const FILE_MAX_TOKENS = 6000;
const SHORT_MEMORY_LIMIT = 8;

const USAGE_FILE = "Format: /file [txt|csv|json|html|md|js|py|ipa|zip|nama.ext] <perintah>\nContoh: /file js buat fungsi fibonacci sederhana";

function shortError(error) {
  return clip(redactSecrets(error?.userMessage || error?.message || "Terjadi kesalahan."), 300);
}

async function saveLastAnswer(chatId, text, filename = null) {
  if (!text) return;
  await redis("SET", `nerd:autoai:last-answer:${chatId}`, JSON.stringify({
    text: String(text).slice(0, 120000),
    filename,
    at: new Date().toISOString()
  }));
}

async function downloadRawTelegramFile(token, documentObj) {
  if (!documentObj?.file_id) throw new Error("Lampiran tidak memiliki file_id.");
  if (documentObj.file_size && documentObj.file_size > 10 * 1024 * 1024) {
    throw new Error("Ukuran paket skill maksimal 10 MB.");
  }
  const meta = await telegramCall(token, "getFile", { file_id: documentObj.file_id }, 10000);
  if (!meta?.ok || !meta?.result?.file_path) {
    throw new Error(meta?.description || "Gagal mengambil metadata file dari Telegram.");
  }
  const url = `https://api.telegram.org/file/bot${token}/${meta.result.file_path}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Gagal mengunduh file dari Telegram (HTTP ${res.status}).`);
  const buf = new Uint8Array(await res.arrayBuffer());
  return {
    fileName: documentObj.file_name || "SKILL.md",
    bytes: buf
  };
}

async function generateReply(config, history, userText, memoryNotes, userContent = null, opts = {}) {
  const recentHistory = history.slice(-SHORT_MEMORY_LIMIT);
  const messages = [...recentHistory, { role: "user", content: userContent || userText }];
  const promptParts = [withBriefRules(config.systemPrompt)];

  const skillCatalog = await buildSkillCatalogPrompt();
  if (skillCatalog) promptParts.push(skillCatalog);

  if (opts.activeSkill?.instructions) {
    promptParts.push(`[SKILL AKTIF: ${opts.activeSkill.name}]\n${opts.activeSkill.instructions}`);
  }
  if (memoryNotes) {
    promptParts.push(`Catatan memori pengguna (gunakan jika relevan):\n${memoryNotes}`);
  }
  if (opts.fileExt) {
    promptParts.push(fileModeRule(opts.fileExt));
  }

  const systemPrompt = promptParts.join("\n\n");
  const res = await callAIRouter(config, messages, systemPrompt, {
    maxTokens: opts.maxTokens || DEFAULT_MAX_TOKENS,
    budgetMs: opts.budgetMs || 20000,
    temperature: opts.fileExt ? 0.25 : 0.4
  });
  return { text: res.text, provider: res.provider };
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") return send(res, 405, { ok: false, error: "Method tidak didukung." });
  const startedAt = Date.now();
  let errorTarget = null;
  // true sampai update lolos dedup. Kegagalan di fase ini (config/Redis/enkripsi) dijawab 500
  // supaya muncul di getWebhookInfo -> last_error_message dan Telegram mengulang update tersebut,
  // bukan 200 yang membuat bot terlihat diam.
  let early = true;

  try {
    const config = await getConfig();
    if (!config?.telegramToken) return send(res, 503, { ok: false, error: "Bot belum dikonfigurasi." });

    const suppliedSecret = req.headers["x-telegram-bot-api-secret-token"] || "";
    if (!config.webhookSecret || suppliedSecret !== config.webhookSecret) {
      return send(res, 401, { ok: false, error: "Webhook secret tidak valid." });
    }

    const token = config.telegramToken;
    const update = req.body || {};

    // Deduplikasi update_id agar retry webhook Telegram tidak memicu eksekusi ganda
    if (update.update_id !== undefined && update.update_id !== null) {
      const dedupKey = `nerd:autoai:dedup:${update.update_id}`;
      const acquired = await redis("SET", dedupKey, "1", "NX", "EX", "300");
      if (!acquired) {
        return send(res, 200, { ok: true, duplicate: true });
      }
    }
    early = false;

    // ------------------------------------------------------------------
    // Handler Inline Button Callback (mis. "Pasang Versi Perbaikan")
    // ------------------------------------------------------------------
    if (update.callback_query) {
      const cq = update.callback_query;
      const chatId = cq.message?.chat?.id;
      const data = String(cq.data || "");
      await telegramCall(token, "answerCallbackQuery", { callback_query_id: cq.id });

      if (!chatId) return send(res, 200, { ok: true });
      if (!isTelegramOwner({ from: cq.from })) {
        await telegramCall(token, "sendMessage", { chat_id: chatId, text: "Akses ditolak: khusus pemilik/admin bot." });
        return send(res, 200, { ok: true });
      }

      if (data.startsWith("confirm_install:")) {
        const cbToken = data.slice("confirm_install:".length).trim();
        await handleConfirmInstall({
          token,
          chatId,
          callbackToken: cbToken,
          replyTo: cq.message?.message_id
        });
      }
      return send(res, 200, { ok: true });
    }

    const message = update.message;
    if (!message?.chat?.id) return send(res, 200, { ok: true });
    if (!message.text && !message.caption && !message.document && !message.photo && !message.video && !message.audio && !message.voice) {
      return send(res, 200, { ok: true });
    }

    if (!isTelegramOwner(message)) {
      await telegramCall(token, "sendMessage", { chat_id: message.chat.id, text: "Maaf, bot ini khusus pemilik." });
      return send(res, 200, { ok: true });
    }

    const chatId = message.chat.id;
    errorTarget = { token, chatId };
    const rawCaptionOrText = String(message.text || message.caption || "").trim();
    const text = rawCaptionOrText || "Analisis file yang saya kirim.";

    const memoryKey = `nerd:autoai:memory:${chatId}`;
    const notesKey = `nerd:autoai:notes:${chatId}`;
    const autoMemoryKey = `nerd:autoai:auto-memory:${chatId}`;
    const lastAnswerKey = `nerd:autoai:last-answer:${chatId}`;

    // ------------------------------------------------------------------
    // 1. Perintah Sistem & Manajemen Skill (Admin/Owner)
    // ------------------------------------------------------------------

    if (text === "/start" || text.startsWith("/start ")) {
      const baseUrl = (process.env.APP_BASE_URL
        ? process.env.APP_BASE_URL
        : process.env.VERCEL_URL
          ? `https://${process.env.VERCEL_URL}`
          : `https://${req.headers.host || ""}`).replace(/\/$/, "");
      const photoUrl = `${baseUrl}/nerd-start.jpg`;
      const caption = [
        "⚡ NERD PROJECT AUTO AI",
        "",
        "Self-Evolving Modular Skill-Based AI Bot.",
        "",
        "Perintah utama:",
        "/skills — daftar skill aktif & statusnya",
        "/create_skill <deskripsi> — buat skill baru otomatis",
        "/install_skill — pasang paket skill (.zip / SKILL.md)",
        "/toggle_skill <nama> — aktif/nonaktifkan skill",
        "/delete_skill <nama> — hapus skill dinamis",
        "/to<ext> — konversi jawaban terakhir jadi file (.js, .json, .csv, .ipa, .zip)",
        "/scrape <url> [format] — scrape web publik",
        "/file [format] <perintah> — hasil AI jadi file",
        "/status · /memory · /remember · /forget"
      ].join("\n");
      const keyboard = {
        inline_keyboard: [[{ text: "🚀 Buka Dashboard", url: baseUrl }]]
      };
      const photoResult = await telegramCall(token, "sendPhoto", {
        chat_id: chatId,
        photo: photoUrl,
        caption,
        reply_markup: keyboard
      });
      if (!photoResult.ok) {
        await telegramCall(token, "sendMessage", { chat_id: chatId, text: caption, reply_markup: keyboard });
      }
      return send(res, 200, { ok: true });
    }

    if (text === "/skills" || text.startsWith("/skills@")) {
      const report = await getSkillsReport();
      const activeLines = report.loaded.length
        ? report.loaded.map(s => {
            const cmd = s.command ? ` (${s.command})` : "";
            const badge = s.hasScript ? "⚙️ Script+AI" : "🧠 Prompt-Only";
            const origin = s.builtin ? "builtin" : "dinamis";
            return `• *${s.name}*${cmd} [${badge} · ${origin} · out:${s.output_type}]\n  ${clip(s.description, 110)}`;
          }).join("\n\n")
        : "Belum ada skill aktif.";

      const disabledLines = report.disabled.length
        ? `\n\n⏸ *Nonaktif (${report.disabled.length}):* ` + report.disabled.map(s => s.name).join(", ")
        : "";
      const failedLines = report.failed.length
        ? `\n\n⚠️ *Gagal dimuat (${report.failed.length}):*\n` + report.failed.map(f => `- ${f.folder}: ${f.error}`).join("\n")
        : "";

      await telegramCall(token, "sendMessage", {
        chat_id: chatId,
        text: `🧩 *MODULAR SKILLS (${report.loadedCount} aktif)*\n\n${activeLines}${disabledLines}${failedLines}`,
        parse_mode: "Markdown"
      });
      return send(res, 200, { ok: true });
    }

    if (text.startsWith("/create_skill")) {
      await telegramCall(token, "sendChatAction", { chat_id: chatId, action: "typing" });
      const desc = text.replace(/^\/create_skill(?:@\w+)?\s*/i, "").trim();
      await handleCreateSkill({ config, token, chatId, message, description: desc });
      return send(res, 200, { ok: true });
    }

    if (text === "/confirm_install" || text.startsWith("/confirm_install@")) {
      await telegramCall(token, "sendChatAction", { chat_id: chatId, action: "typing" });
      await handleConfirmInstall({ token, chatId, replyTo: message.message_id });
      return send(res, 200, { ok: true });
    }

    // Deteksi pemasangan skill via perintah /install_skill (lampiran langsung atau reply ke pesan berisi file)
    // ATAU user mengirim file bernama SKILL.md / *-skill.zip secara langsung
    const docObj = message.document || message.reply_to_message?.document || null;
    const isInstallCmd = /^\/install_skill(?:@\w+)?(?:\s|$)/i.test(rawCaptionOrText);
    const isDirectSkillFile = Boolean(
      message.document &&
      /^skill\.md$|skill.*\.zip$/i.test(String(message.document.file_name || ""))
    );

    if (isInstallCmd || isDirectSkillFile) {
      if (!docObj) {
        await telegramCall(token, "sendMessage", {
          chat_id: chatId,
          text: "Kirim file paket skill (.zip berisi SKILL.md atau file SKILL.md) dengan caption /install_skill, atau balas pesan berisi file skill dengan /install_skill."
        });
        return send(res, 200, { ok: true });
      }
      await telegramCall(token, "sendChatAction", { chat_id: chatId, action: "typing" });
      const downloaded = await downloadRawTelegramFile(token, docObj);
      await handleInstallSkill({
        config,
        token,
        chatId,
        message,
        fileName: downloaded.fileName,
        fileBytes: downloaded.bytes
      });
      return send(res, 200, { ok: true });
    }

    if (text.startsWith("/toggle_skill")) {
      const targetName = text.replace(/^\/toggle_skill(?:@\w+)?\s*/i, "").trim();
      if (!targetName) {
        await telegramCall(token, "sendMessage", { chat_id: chatId, text: "Format: /toggle_skill <nama-skill>" });
        return send(res, 200, { ok: true });
      }
      const toggled = await toggleSkillState(targetName);
      await telegramCall(token, "sendMessage", {
        chat_id: chatId,
        text: toggled.ok
          ? `✅ Skill *${toggled.name}* sekarang *${toggled.enabled ? "AKTIF" : "NONAKTIF"}*.`
          : `❌ ${toggled.error}`,
        parse_mode: "Markdown"
      });
      return send(res, 200, { ok: true });
    }

    if (text.startsWith("/delete_skill")) {
      const targetName = text.replace(/^\/delete_skill(?:@\w+)?\s*/i, "").trim();
      if (!targetName) {
        await telegramCall(token, "sendMessage", { chat_id: chatId, text: "Format: /delete_skill <nama-skill>" });
        return send(res, 200, { ok: true });
      }
      const deleted = await deleteDynamicSkill(targetName);
      await telegramCall(token, "sendMessage", {
        chat_id: chatId,
        text: deleted.ok ? `🗑 Skill dinamis *${deleted.name}* berhasil dihapus.` : `❌ ${deleted.error}`,
        parse_mode: "Markdown"
      });
      return send(res, 200, { ok: true });
    }

    if (text === "/forget" || text === "/clear") {
      await redis("DEL", memoryKey, notesKey, autoMemoryKey, lastAnswerKey);
      await telegramCall(token, "sendMessage", { chat_id: chatId, text: "Memori percakapan, jawaban terakhir, dan catatan permanen telah dihapus." });
      return send(res, 200, { ok: true });
    }

    if (text.startsWith("/remember ")) {
      const note = text.slice(10).trim();
      if (!note) {
        await telegramCall(token, "sendMessage", { chat_id: chatId, text: "Format: /remember catatan penting" });
      } else {
        await redis("APPEND", notesKey, `${new Date().toISOString()} — ${note}\n`);
        await telegramCall(token, "sendMessage", { chat_id: chatId, text: "Catatan disimpan ke memori permanen." });
      }
      return send(res, 200, { ok: true });
    }

    if (text === "/memory") {
      const count = Number(await redis("LLEN", memoryKey) || 0);
      const notes = await redis("GET", notesKey) || "";
      const autoMemory = await redis("GET", autoMemoryKey) || "";
      await telegramCall(token, "sendMessage", {
        chat_id: chatId,
        text: `Memori aktif.\nPesan tersimpan: ${count}\nRingkasan otomatis: ${autoMemory.trim() ? "Ada" : "Belum ada"}\nCatatan manual: ${notes.trim() ? "Ada" : "Belum ada"}`
      });
      return send(res, 200, { ok: true });
    }

    if (text === "/status") {
      const ready = (config.aiOrder || []).filter(n => config.providers?.[n]?.apiKey);
      const report = await getSkillsReport();
      await telegramCall(token, "sendMessage", {
        chat_id: chatId,
        text: `NERD PROJECT AUTO AI\nProvider AI: ${ready.length ? ready.join(" → ") : "Belum ada"}\nSkills aktif: ${report.loadedCount} (nonaktif: ${report.disabledCount}, gagal: ${report.failedCount})`
      });
      return send(res, 200, { ok: true });
    }

    // ------------------------------------------------------------------
    // 2. Routing Modular Skills & Multi-Skill Chaining
    // ------------------------------------------------------------------
    const matched = await matchSkillForInput(rawCaptionOrText);
    const skillBudgetMs = Math.max(4000, Math.min(SKILL_TIMEOUT_MS, HANDLER_BUDGET_MS - (Date.now() - startedAt) - 3500));
    const hasAttachment = Boolean(message.document || message.photo || message.video || message.audio || message.voice);
    const fileReq = parseFileRequest(rawCaptionOrText);

    if (/^\/to(?:@\w+)?\s*$/i.test(rawCaptionOrText)) {
      await telegramCall(token, "sendMessage", {
        chat_id: chatId,
        text: "Format: /to<ext> [nama]\nContoh: /tojs · /topy · /tojson · /tocsv · /toipa · /tozip\nKonversi jawaban terakhir bot, atau balas pesan bot dengan perintah ini."
      });
      return send(res, 200, { ok: true });
    }

    // A. Perintah langsung /to<ext> (konversi jawaban terakhir bot via file-sender)
    const toCmdMatch = /^\/to([a-z0-9]{1,12})(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(rawCaptionOrText);
    if (toCmdMatch) {
      const targetExt = toCmdMatch[1].toLowerCase();
      const customName = (toCmdMatch[2] || "").trim();
      await telegramCall(token, "sendChatAction", { chat_id: chatId, action: "upload_document" });

      let sourceText = "";
      let baseName = "jawaban";
      if (message.reply_to_message?.text || message.reply_to_message?.caption) {
        sourceText = String(message.reply_to_message.text || message.reply_to_message.caption).trim();
      } else {
        const lastRaw = await redis("GET", lastAnswerKey);
        if (lastRaw) {
          try {
            const parsedLast = JSON.parse(lastRaw);
            sourceText = parsedLast.text || "";
            if (parsedLast.filename) baseName = parsedLast.filename.replace(/\.[^.]+$/, "");
          } catch {}
        }
      }

      if (!sourceText) {
        await telegramCall(token, "sendMessage", {
          chat_id: chatId,
          text: `Belum ada jawaban terakhir untuk dikonversi ke .${targetExt}. Balas pesan bot atau kirim pertanyaan lebih dulu.`,
          reply_to_message_id: message.message_id
        });
        return send(res, 200, { ok: true });
      }

      const senderSkill = (await getAllSkills(false)).find(s => s.name === "file-sender");
      const outFilename = sanitizeFileName(customName || `${baseName}.${targetExt}`, `${baseName}.${targetExt}`);
      try {
        const sent = senderSkill
          ? await executeSkillScript(senderSkill, {
              token,
              chatId,
              data: sourceText,
              ext: targetExt,
              filename: outFilename,
              caption: `📄 Hasil konversi: ${outFilename}`,
              replyTo: message.message_id
            }, skillBudgetMs)
          : await sendDocument(token, chatId, {
              data: postProcessFileContent(sourceText, targetExt),
              filename: outFilename,
              mimeType: mimeFromName(outFilename)
            }, { caption: `📄 ${outFilename}`, replyTo: message.message_id });

        return send(res, 200, { ok: true, skill: "file-sender", filename: sent?.filename || outFilename });
      } catch (err) {
        await telegramCall(token, "sendMessage", {
          chat_id: chatId,
          text: `⚠️ Gagal mengonversi ke .${targetExt}: ${shortError(err)}`,
          reply_to_message_id: message.message_id
        });
        return send(res, 200, { ok: true });
      }
    }

    // B. Perintah langsung /scrape <url> [format] (web-scraper -> file-sender chaining)
    if (fileReq?.command === "scrape") {
      await telegramCall(token, "sendChatAction", { chat_id: chatId, action: "upload_document" });
      const scraperSkill = (await getAllSkills(false)).find(s => s.name === "web-scraper");
      const senderSkill = (await getAllSkills(false)).find(s => s.name === "file-sender");
      try {
        const scrapeOut = scraperSkill
          ? await executeSkillScript(scraperSkill, {
              url: fileReq.url,
              asFile: true,
              ext: fileReq.ext,
              filename: fileReq.filename,
              timeoutMs: skillBudgetMs
            }, skillBudgetMs)
          : null;

        if (!scrapeOut?.ok) {
          await telegramCall(token, "sendMessage", {
            chat_id: chatId,
            text: scrapeOut?.error || "Format: /scrape https://contoh.com [txt|csv|json|html|md]"
          });
          return send(res, 200, { ok: true });
        }

        if (senderSkill) {
          await executeSkillScript(senderSkill, {
            token,
            chatId,
            data: scrapeOut.file.data,
            ext: fileReq.ext,
            filename: scrapeOut.file.filename,
            mimeType: scrapeOut.file.mimeType,
            caption: scrapeOut.caption,
            replyTo: message.message_id
          }, skillBudgetMs);
        } else {
          await sendDocument(token, chatId, scrapeOut.file, { caption: scrapeOut.caption, replyTo: message.message_id });
        }
        await saveLastAnswer(chatId, String(scrapeOut.file.data), scrapeOut.file.filename);
        return send(res, 200, { ok: true, chain: ["web-scraper", "file-sender"] });
      } catch (err) {
        await telegramCall(token, "sendMessage", {
          chat_id: chatId,
          text: `⚠️ Gagal scrape URL: ${shortError(err)}`
        });
        return send(res, 200, { ok: true });
      }
    }

    // C. Penanganan skill khusus (builtin maupun dynamic) yang dipanggil via /<command> atau trigger
    let customSkillContext = "";
    let pureCommandArgs = "";
    let isMatchedCommand = Boolean(matched && matched.matchType === "command");

    if (matched?.skill && !["web-scraper", "file-analyzer", "file-sender"].includes(matched.skill.name)) {
      if (isMatchedCommand) pureCommandArgs = matched.args;

      if (matched.skill.hasScript) {
        await telegramCall(token, "sendChatAction", {
          chat_id: chatId,
          action: matched.skill.output_type === "file" ? "upload_document" : "typing"
        });
        try {
          const scriptRes = await executeSkillScript(matched.skill, {
            args: matched.args,
            text,
            url: extractFirstUrl(text),
            chatId,
            token
          }, skillBudgetMs);

          if (scriptRes?.file) {
            const senderSkill = (await getAllSkills(false)).find(s => s.name === "file-sender");
            const outExt = extFromName(scriptRes.file.filename) || "txt";
            if (senderSkill) {
              await executeSkillScript(senderSkill, {
                token,
                chatId,
                data: scriptRes.file.data,
                ext: outExt,
                filename: scriptRes.file.filename,
                mimeType: scriptRes.file.mimeType,
                caption: scriptRes.caption || `📄 ${scriptRes.file.filename}`,
                replyTo: message.message_id
              }, skillBudgetMs);
            } else {
              await sendDocument(token, chatId, scriptRes.file, {
                caption: scriptRes.caption || `📄 ${scriptRes.file.filename}`,
                replyTo: message.message_id
              });
            }
            return send(res, 200, { ok: true, skill: matched.skill.name });
          }

          if (scriptRes?.promptContext) {
            customSkillContext = String(scriptRes.promptContext);
          } else if (scriptRes?.data) {
            customSkillContext = typeof scriptRes.data === "string"
              ? scriptRes.data
              : JSON.stringify(scriptRes.data, null, 2);
          }
        } catch (skillErr) {
          await telegramCall(token, "sendMessage", {
            chat_id: chatId,
            text: `⚠️ Skill *${matched.skill.name}* gagal/timeout: ${shortError(skillErr)}`,
            parse_mode: "Markdown"
          });
          return send(res, 200, { ok: true });
        }
      } else if (isMatchedCommand && !pureCommandArgs && !hasAttachment) {
        await telegramCall(token, "sendMessage", {
          chat_id: chatId,
          text: `Format: /${matched.command} <input atau lampiran>\n${matched.skill.description}`
        });
        return send(res, 200, { ok: true });
      }
    }

    // Validasi /file atau /export kosong
    const fileMode = Boolean(fileReq) || Boolean(matched?.skill?.output_type === "file" && isMatchedCommand);
    if (fileReq && fileReq.command && !fileReq.prompt && !hasAttachment) {
      await telegramCall(token, "sendMessage", { chat_id: chatId, text: USAGE_FILE });
      return send(res, 200, { ok: true });
    }

    const userText = isMatchedCommand && pureCommandArgs
      ? pureCommandArgs
      : (fileReq && fileReq.command
          ? (fileReq.prompt || "Ubah isi lampiran menjadi file sesuai format yang diminta.")
          : text);

    await telegramCall(token, "sendChatAction", { chat_id: chatId, action: fileMode ? "upload_document" : "typing" });

    // D. Chaining 1: File Analyzer (jika ada lampiran)
    let attachment = null;
    if (hasAttachment) {
      const analyzerSkill = (await getAllSkills(false)).find(s => s.name === "file-analyzer");
      try {
        if (analyzerSkill?.hasScript) {
          const resAna = await executeSkillScript(analyzerSkill, { token, message }, skillBudgetMs);
          if (!resAna.ok) {
            await telegramCall(token, "sendMessage", { chat_id: chatId, text: `⚠️ ${resAna.error}` });
            return send(res, 200, { ok: true });
          }
          attachment = resAna.attachment;
        } else {
          const downloaded = await readTelegramAttachment(token, message);
          attachment = downloaded && downloaded.kind === "unsupported" ? downloaded : await extractAttachment(downloaded);
        }
      } catch (fileErr) {
        await telegramCall(token, "sendMessage", { chat_id: chatId, text: `⚠️ Gagal membaca file: ${shortError(fileErr)}` });
        return send(res, 200, { ok: true });
      }
      if (attachment?.kind === "unsupported") {
        await telegramCall(token, "sendMessage", {
          chat_id: chatId,
          text: `Format ${attachment.mimeType || attachment.name} belum didukung.`
        });
        return send(res, 200, { ok: true });
      }
    }

    // E. Chaining 2: Web Scraper otomatis (jika pesan berisi URL dan tidak ada lampiran)
    let web = null;
    const urlInText = attachment ? null : extractFirstUrl(userText);
    if (urlInText) {
      const scraperSkill = (await getAllSkills(false)).find(s => s.name === "web-scraper");
      try {
        if (scraperSkill?.hasScript) {
          const resScr = await executeSkillScript(scraperSkill, { url: urlInText, asFile: false, timeoutMs: skillBudgetMs }, skillBudgetMs);
          if (resScr?.ok) web = resScr.data;
        } else {
          web = await scrapeUrl(urlInText, { timeoutMs: skillBudgetMs });
        }
      } catch (scrapeErr) {
        await telegramCall(token, "sendMessage", { chat_id: chatId, text: `⚠️ ${shortError(scrapeErr)}` });
        const remainder = userText.split(urlInText).join("").trim();
        if (remainder.length < 8) return send(res, 200, { ok: true });
      }
    }

    // F. Ambil Short-Term Memory Context (8 pesan terakhir) + Catatan Permanen
    const rawHistory = await redis("LRANGE", memoryKey, `-${SHORT_MEMORY_LIMIT}`, "-1");
    const history = Array.isArray(rawHistory) ? rawHistory.map(item => {
      try { return JSON.parse(item); } catch { return null; }
    }).filter(Boolean) : [];
    const manualNotes = await redis("GET", notesKey) || "";
    const autoMemory = await redis("GET", autoMemoryKey) || "";
    const memoryNotes = [autoMemory && `Ringkasan otomatis:\n${autoMemory}`, manualNotes && `Catatan manual:\n${manualNotes}`].filter(Boolean).join("\n\n");

    let userPrompt = userText;
    if (attachment?.kind === "text") {
      userPrompt = `${userText}\n\n[ISI FILE: ${attachment.name}]\n${attachment.text}\n[/ISI FILE]`;
    } else if (attachment?.kind === "image") {
      userPrompt = `${userText}\n\nGambar terlampir: ${attachment.name}.`;
    } else if (web) {
      userPrompt = `${userText}\n\n[ISI WEB: ${web.finalUrl}]\n${scrapeToPromptText(web)}\n[/ISI WEB]`;
    }
    if (customSkillContext) {
      userPrompt += `\n\n[DATA SKILL (${matched.skill.name})]\n${clip(customSkillContext, 25000)}\n[/DATA SKILL]`;
    }

    const imageContent = attachment?.kind === "image"
      ? [{ text: userPrompt }, { inlineData: { mimeType: attachment.mimeType, data: attachment.base64 } }]
      : null;

    const ext = fileMode ? (fileReq?.ext || "txt") : null;
    const result = await generateReply(config, history, userPrompt, memoryNotes, imageContent, {
      fileExt: ext,
      activeSkill: matched?.skill || null,
      maxTokens: fileMode ? FILE_MAX_TOKENS : DEFAULT_MAX_TOKENS,
      budgetMs: Math.max(8000, HANDLER_BUDGET_MS - (Date.now() - startedAt))
    });

    const userStored = attachment?.kind === "text"
      ? `${userText} [File: ${attachment.name}]\n${attachment.text.slice(0, 4000)}`
      : web ? `${userText} [URL: ${web.finalUrl}]` : userText;
    const userMessage = { role: "user", content: userStored, at: new Date().toISOString() };

    let assistantStored = result.text;
    const replyTo = message.message_id;

    // G. Chaining 3: File Sender (jika user meminta output file) atau kirim teks singkat
    if (fileMode) {
      const senderSkill = (await getAllSkills(false)).find(s => s.name === "file-sender");
      const infraSkills = ["file-sender", "web-scraper", "file-analyzer"];
      const nameBase = matched?.skill && !infraSkills.includes(matched.skill.name) ? matched.skill.name : "hasil";
      const filename = sanitizeFileName(fileReq?.filename || `${nameBase}.${ext}`, `hasil.${ext}`);
      try {
        if (senderSkill?.hasScript) {
          await executeSkillScript(senderSkill, {
            token,
            chatId,
            data: result.text,
            ext,
            filename,
            caption: `📄 ${filename}${userText ? `\n${clip(userText.replace(/\s+/g, " "), 120)}` : ""}`,
            replyTo
          }, skillBudgetMs);
        } else {
          await sendDocument(token, chatId, {
            data: postProcessFileContent(result.text, ext),
            filename,
            mimeType: mimeFromName(filename)
          }, { caption: `📄 ${filename}`, replyTo });
        }
        await saveLastAnswer(chatId, result.text, filename);
        assistantStored = `[File ${filename} terkirim]\n${clip(result.text, 1500)}`;
      } catch (sendErr) {
        await telegramCall(token, "sendMessage", { chat_id: chatId, text: `⚠️ Gagal mengirim file: ${shortError(sendErr)}` });
        assistantStored = `[Gagal mengirim file ${filename}]`;
      }
    } else if (result.text.length > REPLY_LIMIT) {
      await saveLastAnswer(chatId, result.text, "jawaban.txt");
      try {
        await sendDocument(token, chatId, { data: result.text, filename: "jawaban.txt", mimeType: "text/plain" }, {
          caption: "Jawaban panjang dikirim sebagai jawaban.txt. Gunakan /to<ext> untuk mengubah formatnya.",
          replyTo
        });
      } catch {
        await telegramCall(token, "sendMessage", { chat_id: chatId, text: result.text.slice(0, REPLY_LIMIT - 10) + "\n\n[Dipotong]", reply_to_message_id: replyTo });
      }
    } else {
      await saveLastAnswer(chatId, result.text, null);
      await telegramCall(token, "sendMessage", { chat_id: chatId, text: result.text, reply_to_message_id: replyTo });
    }

    const assistantMessage = { role: "assistant", content: assistantStored, at: new Date().toISOString() };
    await redis("RPUSH", memoryKey, JSON.stringify(userMessage), JSON.stringify(assistantMessage));
    // Jaga daftar histori tetap ringan (maks 40 item terakhir)
    await redis("LTRIM", memoryKey, "-40", "-1");

    return send(res, 200, { ok: true, provider: result.provider, skill: matched?.skill?.name || null });
  } catch (error) {
    console.error("telegram webhook:", error);
    if (early) {
      return send(res, 500, { ok: false, error: `Inisialisasi gagal: ${shortError(error)}` });
    }
    if (errorTarget) {
      try {
        await telegramCall(errorTarget.token, "sendMessage", { chat_id: errorTarget.chatId, text: `⚠️ ${shortError(error)}` }, 5000);
      } catch {}
    }
    return send(res, 200, { ok: true, warning: error.message });
  }
};