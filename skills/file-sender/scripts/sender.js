const {
  sendDocument,
  postProcessFileContent,
  sanitizeFileName,
  mimeFromName,
  formatBytes,
  clip
} = require("../../../api/_lib");

function buildArchiveBuffer(ext, content, customBaseName) {
  const AdmZip = require("adm-zip");
  const zip = new AdmZip();
  const baseName = (customBaseName || "output").replace(/\.[^.]+$/, "");
  const cleanText = String(content || "");

  if (ext === "ipa") {
    const appDir = `Payload/${baseName || "NerdApp"}.app`;
    const plist = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict>',
      `<key>CFBundleName</key><string>${baseName || "NerdApp"}</string>`,
      `<key>CFBundleIdentifier</key><string>com.nerdproject.generated.${(baseName || "app").toLowerCase().replace(/[^a-z0-9]/g, "")}</string>`,
      '<key>CFBundleVersion</key><string>1.0</string>',
      '<key>CFBundlePackageType</key><string>APPL</string>',
      '</dict></plist>'
    ].join("\n");
    zip.addFile(`${appDir}/Info.plist`, Buffer.from(plist, "utf8"));
    zip.addFile(`${appDir}/content.txt`, Buffer.from(cleanText, "utf8"));
  } else if (ext === "apk" || ext === "aab") {
    const manifest = `<?xml version="1.0" encoding="utf-8"?><manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.nerdproject.generated.${(baseName || "app").toLowerCase().replace(/[^a-z0-9]/g, "")}"><application android:label="${baseName || "NerdApp"}" /></manifest>`;
    zip.addFile("AndroidManifest.xml", Buffer.from(manifest, "utf8"));
    zip.addFile("assets/content.txt", Buffer.from(cleanText, "utf8"));
  } else {
    const innerExt = /^\s*[\[{]/.test(cleanText) ? "json" : "txt";
    zip.addFile(`${baseName || "hasil"}.${innerExt}`, Buffer.from(cleanText, "utf8"));
  }
  return zip.toBuffer();
}

async function run(ctx) {
  const ext = String(ctx.ext || "txt").toLowerCase().replace(/^\./, "");
  const filename = sanitizeFileName(ctx.filename || `hasil.${ext}`, `hasil.${ext}`);
  const archiveExts = new Set(["zip", "ipa", "apk", "aab", "jar"]);

  let payloadData = ctx.data;
  if (!(payloadData instanceof Uint8Array) && !Buffer.isBuffer(payloadData)) {
    const cleaned = postProcessFileContent(String(payloadData || ""), ext);
    if (archiveExts.has(ext)) {
      payloadData = buildArchiveBuffer(ext, cleaned, filename);
    } else {
      payloadData = cleaned;
    }
  }

  const byteLen = payloadData instanceof Uint8Array
    ? payloadData.byteLength
    : new TextEncoder().encode(String(payloadData)).byteLength;

  const caption = clip(
    ctx.caption || `📄 ${filename} (${formatBytes(byteLen)})`,
    1020
  );

  const sent = await sendDocument(
    ctx.token,
    ctx.chatId,
    {
      data: payloadData,
      filename,
      mimeType: ctx.mimeType || mimeFromName(filename)
    },
    {
      caption,
      replyTo: ctx.replyTo
    }
  );

  return { ok: true, filename, bytes: byteLen, telegramResult: sent };
}

module.exports = { run, buildArchiveBuffer };
