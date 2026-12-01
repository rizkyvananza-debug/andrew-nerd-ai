const { readTelegramAttachment, extractAttachment } = require("../../../api/analyze");

async function run(ctx) {
  if (!ctx.token || !ctx.message) {
    return { ok: false, error: "Konteks pesan Telegram tidak tersedia." };
  }
  const downloaded = await readTelegramAttachment(ctx.token, ctx.message);
  if (!downloaded) {
    return { ok: false, error: "Tidak ada lampiran yang ditemukan pada pesan." };
  }
  if (downloaded.kind === "unsupported") {
    return {
      ok: false,
      unsupported: true,
      error: `Format ${downloaded.mimeType || downloaded.name} belum didukung.`
    };
  }
  const extracted = await extractAttachment(downloaded);
  return {
    ok: true,
    attachment: extracted
  };
}

module.exports = { run };
