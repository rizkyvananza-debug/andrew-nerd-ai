const { redis, authorized, send, redactSecrets, telegramCall } = require("./_lib");
const { parseHtmlPage, tableToCsv } = require("./scraper");

/*
 * Pembacaan/parsing file untuk fitur bot (lampiran Telegram) dan upload dashboard.
 * - Hanya mengekstrak isi untuk konteks AI; tidak mengeksekusi file apa pun.
 * - Teks hasil ekstraksi disamarkan dari pola token/kredensial; nilai file .env selalu disamarkan.
 * Library berat (pdf-parse, mammoth, xlsx, adm-zip) dimuat saat dibutuhkan saja.
 */

const MAX_BYTES = 2 * 1024 * 1024;
const TEXT_EXT = new Set(["txt","md","csv","json","xml","html","htm","css","js","mjs","cjs","ts","tsx","jsx","py","java","kt","swift","c","cpp","h","go","rs","php","sql","yaml","yml","toml","ini","sh","bat","env","gradle","plist","smali"]);

const MAX_FILE_BYTES = 18 * 1024 * 1024;
const MAX_EXTRACTED_CHARS = 60000;
const DOWNLOAD_TIMEOUT_MS = 15000;

const ATTACHMENT_TEXT_EXT = new Set([
  "txt", "md", "markdown", "csv", "tsv", "json", "xml", "html", "htm", "css", "js", "mjs", "cjs", "ts", "tsx", "jsx",
  "py", "java", "c", "cpp", "h", "go", "rs", "php", "sql", "yaml", "yml", "toml", "ini", "log", "sh", "bat", "env", "svg", "rtf"
]);
const ZIP_TEXT_EXT = new Set(["txt", "md", "csv", "json", "xml", "html", "htm", "css", "js", "ts", "py", "java", "kt", "swift", "plist", "properties", "yml", "yaml", "log", "gradle", "smali"]);

class FileError extends Error {
  constructor(message) {
    super(message);
    this.name = "FileError";
    this.userMessage = message;
  }
}

/* ------------------------------ Unduh lampiran Telegram ------------------------------ */

async function readTelegramAttachment(token, message) {
  let fileId, fileName, mimeType;
  if (message.document) {
    fileId = message.document.file_id;
    fileName = message.document.file_name || "dokumen";
    mimeType = message.document.mime_type || "application/octet-stream";
  } else if (Array.isArray(message.photo) && message.photo.length) {
    const photo = message.photo[message.photo.length - 1];
    fileId = photo.file_id;
    fileName = "gambar.jpg";
    mimeType = "image/jpeg";
  } else if (message.video) {
    fileId = message.video.file_id; fileName = message.video.file_name || "video";
    mimeType = message.video.mime_type || "video/mp4";
  } else if (message.audio || message.voice) {
    const audio = message.audio || message.voice;
    fileId = audio.file_id; fileName = audio.file_name || "audio";
    mimeType = audio.mime_type || "audio/ogg";
  } else return null;

  // Audio/video belum didukung: jangan buang waktu mengunduh.
  if (/^(audio|video)\//i.test(mimeType)) return { kind: "unsupported", name: fileName, mimeType };

  const meta = await telegramCall(token, "getFile", { file_id: fileId });
  if (!meta.ok || !meta.result?.file_path) throw new FileError(meta.description || "Telegram gagal memberikan file.");
  if (Number(meta.result.file_size || 0) > MAX_FILE_BYTES) throw new FileError("Ukuran file melebihi batas 18 MB.");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const download = await fetch(`https://api.telegram.org/file/bot${token}/${meta.result.file_path}`, { signal: controller.signal });
    if (!download.ok) throw new FileError(`Gagal mengunduh file dari Telegram (HTTP ${download.status}).`);
    if (Number(download.headers.get("content-length") || 0) > MAX_FILE_BYTES) throw new FileError("Ukuran file melebihi batas 18 MB.");
    const buffer = new Uint8Array(await download.arrayBuffer());
    if (buffer.length > MAX_FILE_BYTES) throw new FileError("Ukuran file melebihi batas 18 MB.");
    return { buffer, fileName, mimeType, fileSize: buffer.length };
  } catch (error) {
    if (error instanceof FileError) throw error;
    if (error && error.name === "AbortError") throw new FileError("Timeout saat mengunduh file dari Telegram.");
    throw new FileError("Gagal mengunduh file dari Telegram.");
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------ Ekstraksi isi file ------------------------------ */

function toBase64(bytes) {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function decodeText(bytes) {
  let encoding = "utf-8";
  let start = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) start = 3;
  else if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) { encoding = "utf-16le"; start = 2; }
  else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) { encoding = "utf-16be"; start = 2; }
  else {
    const sample = bytes.subarray(0, Math.min(bytes.length, 4096));
    for (let i = 0; i < sample.length; i++) {
      if (sample[i] === 0) throw new FileError("Format tidak terbaca: file berisi data biner, bukan teks.");
    }
  }
  return new TextDecoder(encoding).decode(bytes.subarray(start));
}

function maskEnvValues(text) {
  return text.replace(/^(\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*=)[^\r\n]*$/gm, "$1[REDACTED]");
}

function describeCsv(text) {
  const lines = text.split(/\r?\n/).filter(l => l.trim());
  if (!lines.length) return "";
  const header = lines[0];
  const counts = { ",": 0, ";": 0, "\t": 0 };
  for (const d of Object.keys(counts)) counts[d] = header.split(d).length;
  const delimiter = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0];
  return `[CSV: ${Math.max(0, lines.length - 1)} baris data, ${counts[delimiter]} kolom]\n`;
}

function describeJson(text) {
  try {
    const parsed = JSON.parse(text);
    const pretty = JSON.stringify(parsed, null, 2);
    const shape = Array.isArray(parsed) ? `array, ${parsed.length} item` : (parsed && typeof parsed === "object" ? `objek, ${Object.keys(parsed).length} key` : typeof parsed);
    return { prefix: `[JSON valid: ${shape}]\n`, text: pretty };
  } catch (error) {
    return { prefix: `[JSON tidak valid: ${String(error.message).slice(0, 120)}]\n`, text };
  }
}

async function extractZip(buf, ext) {
  const AdmZip = require("adm-zip");
  let zip;
  try { zip = new AdmZip(Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)); }
  catch { throw new FileError("Arsip rusak atau tidak bisa dibaca."); }
  // APK/AAB/IPA adalah kontainer ZIP. Hanya daftar isi dan file teks yang dibaca;
  // tidak ada klaim memulihkan source asli maupun membuka enkripsi/DRM.
  const entries = zip.getEntries().filter(e => !e.isDirectory && !e.entryName.startsWith("__MACOSX/")).slice(0, 120);
  const names = entries.map(e => e.entryName);
  const chunks = [];
  let expandedBytes = 0;
  for (const entry of entries) {
    const name = entry.entryName;
    const childExt = name.split(".").pop().toLowerCase();
    const entrySize = Number(entry.header?.size || 0);
    expandedBytes += entrySize;
    if (expandedBytes > 10 * 1024 * 1024) break;
    if (entrySize <= 512 * 1024 && ZIP_TEXT_EXT.has(childExt)) {
      try { chunks.push(`FILE: ${name}\n${redactSecrets(entry.getData().toString("utf8").slice(0, 5000))}`); } catch { /* lewati entri rusak */ }
    }
  }
  const kind = ext === "apk" ? "Android APK" : ext === "aab" ? "Android App Bundle" : ext === "ipa" ? "Apple iOS IPA" : "ZIP project";
  return `PACKAGE TYPE: ${kind}\nENTRY COUNT (bounded listing): ${names.length}\nFILE PATHS:\n${names.slice(0, 100).join("\n")}\n\nREADABLE FILES:\n${chunks.join("\n\n---\n\n") || "Tidak ditemukan file teks yang dapat dibaca."}\n\nCATATAN: Ini inspeksi container dan metadata. Binary/DEX/Mach-O tidak otomatis menjadi source code asli; file terenkripsi atau terlindungi tidak dibongkar.`;
}

async function extractAttachment(file) {
  const name = file.fileName || "file";
  const mimeType = file.mimeType || "application/octet-stream";
  const ext = (name.split(".").pop() || "").toLowerCase();
  const buf = file.buffer;
  const isEnvFile = ext === "env" || /(^|\/)\.env(\.|$)/i.test(name);

  if (["jpg", "jpeg", "png", "webp"].includes(ext) || mimeType.startsWith("image/")) {
    return { kind: "image", name, mimeType, base64: toBase64(buf) };
  }

  let text = "";
  let prefix = "";
  let skipRedact = false;

  if (ATTACHMENT_TEXT_EXT.has(ext)) {
    text = decodeText(buf);
    if (isEnvFile) {
      text = maskEnvValues(text);
      skipRedact = true;
    } else if (ext === "json") {
      const j = describeJson(text);
      prefix = j.prefix;
      text = j.text;
    } else if (ext === "csv" || ext === "tsv") {
      prefix = describeCsv(text);
    } else if (ext === "html" || ext === "htm") {
      const parsed = parseHtmlPage(text, "https://file.invalid/");
      const parts = [];
      if (parsed.meta.title) parts.push(`Judul: ${parsed.meta.title}`);
      if (parsed.meta.description) parts.push(`Deskripsi: ${parsed.meta.description}`);
      parts.push(parsed.text);
      parsed.tables.slice(0, 3).forEach((t, i) => parts.push(`Tabel ${i + 1} (CSV):\n${tableToCsv(t.rows)}`));
      text = parts.filter(Boolean).join("\n\n");
    }
  } else if (ext === "pdf" || mimeType === "application/pdf") {
    try {
      const pdfParse = require("pdf-parse");
      const parsed = await pdfParse(Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength));
      text = parsed.text || "";
    } catch {
      throw new FileError("PDF tidak bisa dibaca (rusak atau terproteksi).");
    }
    if (!text.trim()) throw new FileError("PDF tidak memuat teks (kemungkinan hasil scan; OCR belum tersedia).");
  } else if (ext === "docx") {
    try {
      const mammoth = require("mammoth");
      const parsed = await mammoth.extractRawText({ buffer: Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength) });
      text = parsed.value || "";
    } catch {
      throw new FileError("DOCX tidak bisa dibaca (rusak atau terproteksi).");
    }
  } else if (["xlsx", "xls", "ods"].includes(ext)) {
    try {
      const XLSX = require("xlsx");
      const workbook = XLSX.read(Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength), { type: "buffer" });
      text = workbook.SheetNames.slice(0, 10)
        .map(sheet => `SHEET: ${sheet}\n${XLSX.utils.sheet_to_csv(workbook.Sheets[sheet]).slice(0, 15000)}`)
        .join("\n\n");
    } catch {
      throw new FileError("Spreadsheet tidak bisa dibaca (rusak atau terproteksi).");
    }
  } else if (["zip", "apk", "aab", "ipa"].includes(ext)) {
    text = await extractZip(buf, ext);
    skipRedact = true;
  } else {
    return { kind: "unsupported", name, mimeType };
  }

  if (!String(text).trim()) throw new FileError("File kosong atau tidak berisi teks yang bisa dibaca.");
  let finalText = skipRedact ? String(text) : redactSecrets(String(text));
  const truncated = finalText.length > MAX_EXTRACTED_CHARS;
  finalText = prefix + finalText.slice(0, MAX_EXTRACTED_CHARS);
  return { kind: "text", name, text: finalText, truncated };
}

/* ------------------------------ Endpoint dashboard (tidak diubah) ------------------------------ */

async function handler(req,res) {
  if (!authorized(req)) return send(res,401,{ok:false,error:"Password admin salah."});
  if (req.method !== "POST") return send(res,405,{ok:false,error:"Method tidak didukung."});
  try {
    const {name,base64} = req.body || {};
    if (!name || !base64) return send(res,400,{ok:false,error:"name dan base64 wajib diisi."});
    const buffer=Buffer.from(String(base64),"base64");
    if (!buffer.length || buffer.length>MAX_BYTES) return send(res,413,{ok:false,error:"Batas upload dashboard 2 MB per file."});
    const ext=String(name).split(".").pop().toLowerCase();
    let result={name,bytes:buffer.length,extension:ext,kind:"binary",notes:[]};
    if (["zip","apk","aab","ipa"].includes(ext)) {
      const AdmZip=require("adm-zip");
      const zip=new AdmZip(buffer);
      const entries=zip.getEntries().filter(e=>!e.isDirectory&&!e.entryName.startsWith("__MACOSX/")).slice(0,100);
      let total=0; const readable=[];
      for(const e of entries) {
        const size=Number(e.header?.size||0); total+=size;
        if(total>8*1024*1024) break;
        const child=e.entryName.split(".").pop().toLowerCase();
        if(TEXT_EXT.has(child)&&size<=256*1024) {
          try { readable.push({path:e.entryName,text:e.getData().toString("utf8").slice(0,3500)}); } catch {}
        }
      }
      result.kind=ext==="apk"?"Android APK":ext==="aab"?"Android App Bundle":ext==="ipa"?"Apple iOS IPA":"ZIP project";
      result.entries=entries.map(e=>e.entryName);
      result.readableFiles=readable;
      result.notes.push("Container diperiksa secara statis. Binary tidak otomatis dipulihkan menjadi source code asli.");
    } else if(TEXT_EXT.has(ext)) {
      result.kind="source/text";
      result.text=buffer.toString("utf8").slice(0,45000);
    } else {
      result.notes.push("Format dikenali sebagai binary/format lain; ekstraksi khusus belum tersedia.");
    }
    const id=crypto.randomUUID();
    const saved={id,createdAt:new Date().toISOString(),result};
    await redis("SET",`nerd:autoai:analysis:${id}`,JSON.stringify(saved),"EX","2592000");
    return send(res,200,{ok:true,...saved});
  } catch(e) { return send(res,400,{ok:false,error:e.message||"File gagal dianalisis."}); }
}

module.exports = handler;
module.exports.readTelegramAttachment = readTelegramAttachment;
module.exports.extractAttachment = extractAttachment;
module.exports.FileError = FileError;
