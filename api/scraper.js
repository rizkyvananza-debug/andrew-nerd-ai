const { authorized, send, redactSecrets, formatBytes } = require("./_lib");

/*
 * Modul web scraping untuk fitur bot.
 * - Hanya mengambil konten publik (teks, metadata, tabel, tautan) dari URL http/https.
 * - Tidak membaca form/input, tidak mengikuti URL berisi kredensial, tidak menyentuh host lokal/privat.
 * - Teks hasil scrape disamarkan dari pola token/kredensial sebelum dipakai.
 * Hanya memakai Web Standard API (fetch, AbortController, TextDecoder, URL).
 */

const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 NerdProjectBot/5.3";
const FETCH_TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 4;
const MAX_BODY_BYTES = 1500000;
const MAX_TEXT_CHARS = 60000;
const MAX_TABLES = 5;
const MAX_TABLE_ROWS = 100;
const MAX_TABLE_COLS = 20;
const MAX_LINKS = 30;
const MAX_HEADINGS = 25;
const WORKER_TIMEOUT_MS = 25000;

class ScrapeError extends Error {
  constructor(message, code = "SCRAPE_ERROR") {
    super(message);
    this.name = "ScrapeError";
    this.code = code;
    this.userMessage = message;
  }
}

/* ------------------------------ URL & keamanan ------------------------------ */

function isPrivateIPv4(host) {
  const p = host.split(".").map(Number);
  return p.length !== 4 || p.some(x => !Number.isInteger(x) || x < 0 || x > 255) ||
    p[0] === 10 || p[0] === 127 || p[0] === 0 || p[0] >= 224 ||
    (p[0] === 169 && p[1] === 254) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
    (p[0] === 192 && p[1] === 168) || (p[0] === 100 && p[1] >= 64 && p[1] <= 127);
}

function isBlockedHost(hostname) {
  let h = String(hostname || "").toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h === "metadata.google.internal") return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return isPrivateIPv4(h);
  if (h.includes(":")) {
    if (h === "::1" || h === "::") return true;
    if (/^(fc|fd|fe[89ab])/.test(h)) return true;
    if (h.startsWith("::ffff:")) return true;
    return false;
  }
  return !h.includes(".");
}

function trimUrlTail(value) {
  let v = value.replace(/[.,;:!?]+$/, "");
  const pairs = { ")": "(", "]": "[", "}": "{", ">": "<" };
  while (v.length && pairs[v[v.length - 1]]) {
    const close = v[v.length - 1];
    const open = pairs[close];
    const opens = v.split(open).length - 1;
    const closes = v.split(close).length - 1;
    if (closes > opens) v = v.slice(0, -1).replace(/[.,;:!?]+$/, "");
    else break;
  }
  return v;
}

function extractFirstUrl(text) {
  const m = /\bhttps?:\/\/[^\s<>"'`]+/i.exec(String(text || ""));
  return m ? trimUrlTail(m[0]) : null;
}

function assertAllowedUrl(url) {
  if (!["http:", "https:"].includes(url.protocol)) throw new ScrapeError("URL tidak valid. Hanya http/https yang didukung.", "BAD_URL");
  if (url.username || url.password) throw new ScrapeError("URL berisi kredensial, ditolak.", "BAD_URL");
  if (isBlockedHost(url.hostname)) throw new ScrapeError("Host lokal/privat tidak diizinkan.", "BLOCKED_HOST");
}

function normalizeUrl(raw) {
  let value = trimUrlTail(String(raw || "").trim());
  if (!value) throw new ScrapeError("URL kosong. Contoh: /scrape https://contoh.com", "BAD_URL");
  if (value.length > 2048) throw new ScrapeError("URL terlalu panjang.", "BAD_URL");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    if (/^(javascript|data|file|ftp|mailto|tel|blob):/i.test(value)) throw new ScrapeError("URL tidak valid. Hanya http/https yang didukung.", "BAD_URL");
    value = `https://${value}`;
  }
  let url;
  try { url = new URL(value); } catch { throw new ScrapeError("URL tidak valid.", "BAD_URL"); }
  assertAllowedUrl(url);
  return url;
}

/* ------------------------------ Pengambilan halaman ------------------------------ */

function classifyMime(mime) {
  if (mime === "text/html" || mime === "application/xhtml+xml") return "html";
  if (mime === "application/json" || mime.endsWith("+json")) return "json";
  if (mime === "text/xml" || mime === "application/xml" || mime.endsWith("+xml")) return "xml";
  if (mime.startsWith("text/") || mime === "application/javascript" || mime === "application/x-javascript") return "text";
  return null;
}

function mapNetworkError(error, timeoutMs) {
  if (error instanceof ScrapeError) return error;
  const name = error && error.name;
  if (name === "AbortError" || name === "TimeoutError") {
    return new ScrapeError(`Timeout: situs tidak merespons dalam ${Math.round(timeoutMs / 1000)} detik.`, "TIMEOUT");
  }
  return new ScrapeError("Gagal terhubung ke situs (domain tidak ditemukan atau koneksi ditolak).", "NETWORK");
}

async function readBodyLimited(response, maxBytes) {
  if (!response.body || typeof response.body.getReader !== "function") {
    const all = new Uint8Array(await response.arrayBuffer());
    return { bytes: all.length > maxBytes ? all.subarray(0, maxBytes) : all, truncated: all.length > maxBytes };
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      chunks.push(value.subarray(0, value.length - (total - maxBytes)));
      truncated = true;
      try { await reader.cancel(); } catch { /* abaikan */ }
      break;
    }
    chunks.push(value);
  }
  const size = chunks.reduce((n, c) => n + c.length, 0);
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) { bytes.set(c, offset); offset += c.length; }
  return { bytes, truncated };
}

function decodeBytes(bytes, contentType) {
  let charset = (/charset=["']?([\w-]+)/i.exec(contentType || "") || [])[1];
  if (!charset) {
    const head = new TextDecoder("latin1").decode(bytes.subarray(0, 2048));
    charset = (/<meta[^>]+charset=["']?([\w-]+)/i.exec(head) || [])[1];
  }
  try { return new TextDecoder(charset || "utf-8").decode(bytes); }
  catch { return new TextDecoder("utf-8").decode(bytes); }
}

async function fetchPage(startUrl, { timeoutMs = FETCH_TIMEOUT_MS, maxBytes = MAX_BODY_BYTES } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let current = startUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      assertAllowedUrl(current);
      const response = await fetch(current.toString(), {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent": USER_AGENT,
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,text/plain;q=0.7,*/*;q=0.5",
          "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7"
        }
      });

      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        try { await response.body?.cancel(); } catch { /* abaikan */ }
        try { current = new URL(location, current); } catch { throw new ScrapeError("Redirect tidak valid.", "BAD_REDIRECT"); }
        continue;
      }

      if (response.headers.get("cf-mitigated") || response.status === 401 || response.status === 403) {
        throw new ScrapeError(`Situs memblokir akses otomatis (HTTP ${response.status}).`, "BLOCKED");
      }
      if (response.status === 404 || response.status === 410) throw new ScrapeError(`Halaman tidak ditemukan (HTTP ${response.status}).`, "NOT_FOUND");
      if (response.status === 429) throw new ScrapeError("Situs membatasi permintaan (HTTP 429). Coba lagi nanti.", "RATE_LIMIT");
      if (response.status >= 500) throw new ScrapeError(`Server situs bermasalah (HTTP ${response.status}).`, "UPSTREAM");
      if (!response.ok) throw new ScrapeError(`Situs menolak permintaan (HTTP ${response.status}).`, "HTTP");

      const contentType = response.headers.get("content-type") || "";
      const mime = contentType.split(";")[0].trim().toLowerCase();
      let kind = mime ? classifyMime(mime) : "text";
      if (!kind) {
        try { await response.body?.cancel(); } catch { /* abaikan */ }
        throw new ScrapeError(`Format tidak terbaca (${mime}). Hanya halaman teks, HTML, JSON, atau XML. Untuk dokumen, kirim file langsung ke bot.`, "UNSUPPORTED");
      }

      const { bytes, truncated } = await readBodyLimited(response, maxBytes);
      const text = decodeBytes(bytes, contentType);
      if (kind === "text" && /<(?:!doctype html|html|body)\b/i.test(text.slice(0, 1500))) kind = "html";
      return { finalUrl: current.toString(), status: response.status, mime: mime || "unknown", kind, text, bytes: bytes.length, truncated };
    }
    throw new ScrapeError("Terlalu banyak redirect.", "REDIRECT_LOOP");
  } catch (error) {
    throw mapNetworkError(error, timeoutMs);
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------ Parsing HTML ------------------------------ */

const ENTITY_MAP = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", copy: "©", reg: "®",
  hellip: "…", mdash: "—", ndash: "–", laquo: "«", raquo: "»", lsquo: "‘", rsquo: "’",
  ldquo: "“", rdquo: "”", bull: "•", middot: "·", euro: "€", trade: "™", times: "×", deg: "°"
};

function decodeEntities(str) {
  return String(str).replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const code = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
        try { return String.fromCodePoint(code); } catch { return " "; }
      }
      return " ";
    }
    const v = ENTITY_MAP[e.toLowerCase()];
    return v !== undefined ? v : m;
  });
}

function removeNoise(html) {
  return String(html)
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|template|svg|canvas|iframe|object|embed|select|textarea|button|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<(script|style)\b[^>]*>[\s\S]*$/i, " ");
}

function htmlToText(html) {
  let s = String(html);
  s = s.replace(/<br\s*\/?>/gi, "\n").replace(/<hr\s*\/?>/gi, "\n---\n");
  s = s.replace(/<li\b[^>]*>/gi, "\n- ");
  s = s.replace(/<\/(p|div|h[1-6]|li|tr|section|article|ul|ol|table|blockquote|pre|figure|figcaption|header|main|dd|dt|dl|form|details|summary)>/gi, "\n");
  s = s.replace(/<(h[1-6]|p|div|section|article|tr|blockquote|pre)\b[^>]*>/gi, "\n");
  s = s.replace(/<[^>]+>/g, " ");
  s = decodeEntities(s);
  return s.replace(/[ \t\r\f\v ]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function oneLine(html, max = 200) {
  const t = htmlToText(html).replace(/\s*\n\s*/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

function parseAttrs(tag) {
  const attrs = {};
  const body = String(tag).replace(/^<\s*[\w:-]+/, "").replace(/\/?>$/, "");
  const re = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(body)) !== null) {
    const key = m[1].toLowerCase();
    if (!(key in attrs)) attrs[key] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return attrs;
}

function resolveUrl(value, base) {
  try { return new URL(value, base).toString(); } catch { return value; }
}

// Hanya field publik yang diizinkan; meta lain (mis. csrf-token) sengaja diabaikan.
function extractMeta(rawHtml, baseUrl) {
  const head = String(rawHtml).slice(0, 300000);
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(head);
  const map = {};
  for (const m of head.matchAll(/<meta\b[^>]*>/gi)) {
    const a = parseAttrs(m[0]);
    const key = (a.name || a.property || "").toLowerCase();
    if (key && a.content && !(key in map)) map[key] = a.content.trim();
  }
  let canonical = "";
  for (const m of head.matchAll(/<link\b[^>]*>/gi)) {
    const a = parseAttrs(m[0]);
    if ((a.rel || "").toLowerCase().split(/\s+/).includes("canonical") && a.href) { canonical = resolveUrl(a.href, baseUrl); break; }
  }
  const lang = (/<html\b[^>]*\blang=["']?([\w-]+)/i.exec(head) || [])[1] || "";
  const meta = {
    title: titleMatch ? oneLine(titleMatch[1], 300) : (map["og:title"] || ""),
    description: map.description || map["og:description"] || "",
    siteName: map["og:site_name"] || "",
    image: map["og:image"] ? resolveUrl(map["og:image"], baseUrl) : "",
    canonical,
    lang,
    author: map.author || "",
    keywords: map.keywords || ""
  };
  for (const k of Object.keys(meta)) if (!meta[k]) delete meta[k];
  return meta;
}

function extractHeadings(cleanHtml) {
  const out = [];
  const re = /<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi;
  let m;
  while ((m = re.exec(cleanHtml)) !== null && out.length < MAX_HEADINGS) {
    const text = oneLine(m[2], 150);
    if (text) out.push({ level: Number(m[1]), text });
  }
  return out;
}

function extractLinks(cleanHtml, baseUrl) {
  const out = [];
  const seen = new Set();
  const re = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;
  let m;
  while ((m = re.exec(cleanHtml)) !== null && out.length < MAX_LINKS) {
    const href = parseAttrs(`<a ${m[1]}>`).href;
    if (!href || /^(#|javascript:|mailto:|tel:|data:)/i.test(href.trim())) continue;
    let u;
    try { u = new URL(href, baseUrl); } catch { continue; }
    if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) continue;
    u.hash = "";
    const url = u.toString();
    if (seen.has(url)) continue;
    seen.add(url);
    out.push({ text: oneLine(m[2], 80), url });
  }
  return out;
}

function parseTableRows(block) {
  const rows = [];
  const pieces = block.split(/<tr\b[^>]*>/i).slice(1);
  for (const piece of pieces) {
    const cells = [];
    const cellRe = /<t([hd])\b[^>]*>([\s\S]*?)(?=<t[hd]\b|<\/tr|<\/table|$)/gi;
    let c;
    while ((c = cellRe.exec(piece)) !== null && cells.length < MAX_TABLE_COLS) cells.push(oneLine(c[2], 200));
    if (cells.some(Boolean)) rows.push(cells);
    if (rows.length >= MAX_TABLE_ROWS) break;
  }
  return rows;
}

// Tabel dipindah ke daftar terpisah; di teks diganti penanda [Tabel n].
function extractTables(cleanHtml) {
  const tables = [];
  const html = cleanHtml.replace(/<table\b[\s\S]*?<\/table\s*>/gi, block => {
    if (tables.length >= MAX_TABLES) return "\n";
    const rows = parseTableRows(block);
    if (!rows.length) return "\n";
    const caption = /<caption\b[^>]*>([\s\S]*?)<\/caption\s*>/i.exec(block);
    tables.push({ caption: caption ? oneLine(caption[1], 150) : "", rows });
    return `\n[Tabel ${tables.length}]\n`;
  });
  return { tables, html };
}

function parseHtmlPage(rawHtml, baseUrl) {
  const meta = extractMeta(rawHtml, baseUrl);
  const clean = removeNoise(String(rawHtml).replace(/<head\b[\s\S]*?<\/head\s*>/i, " "));
  const links = extractLinks(clean, baseUrl);
  const headings = extractHeadings(clean);
  const { tables, html: withoutTables } = extractTables(clean);
  const body = withoutTables.replace(/<(nav|aside|footer)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  const main = /<main\b[^>]*>[\s\S]*?<\/main\s*>/i.exec(body) || /<article\b[^>]*>[\s\S]*?<\/article\s*>/i.exec(body);
  let text = "";
  if (main) {
    const mainText = htmlToText(main[0]);
    if (mainText.length >= 300) text = mainText;
  }
  if (!text) text = htmlToText(body);
  return { meta, headings, tables, links, text };
}

/* ------------------------------ Scrape utama ------------------------------ */

async function scrapeUrl(rawUrl, options = {}) {
  const start = normalizeUrl(rawUrl);
  const page = await fetchPage(start, options);
  const result = {
    url: start.toString(),
    finalUrl: page.finalUrl,
    status: page.status,
    contentType: page.mime,
    kind: page.kind,
    fetchedAt: new Date().toISOString(),
    bytes: page.bytes,
    downloadTruncated: page.truncated,
    meta: {},
    headings: [],
    tables: [],
    links: [],
    text: "",
    textTruncated: false
  };

  let text = "";
  if (page.kind === "html") {
    const parsed = parseHtmlPage(page.text, page.finalUrl);
    result.meta = parsed.meta;
    result.headings = parsed.headings;
    result.tables = parsed.tables;
    result.links = parsed.links;
    text = parsed.text;
  } else if (page.kind === "json") {
    try { text = JSON.stringify(JSON.parse(page.text), null, 2); } catch { text = page.text; }
  } else {
    text = page.text.trim();
  }

  text = redactSecrets(text);
  if (text.length > MAX_TEXT_CHARS) {
    text = text.slice(0, MAX_TEXT_CHARS);
    result.textTruncated = true;
  }
  result.text = text;

  if (!text && !result.tables.length) {
    throw new ScrapeError("Halaman tidak berisi teks yang bisa dibaca (kemungkinan dirender JavaScript atau kosong).", "EMPTY");
  }
  return result;
}

/* ------------------------------ Format keluaran ------------------------------ */

function csvEscape(value) {
  const s = String(value ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function tableToCsv(rows) {
  const width = Math.max(...rows.map(r => r.length));
  return rows.map(r => Array.from({ length: width }, (_, i) => csvEscape(r[i] ?? "")).join(",")).join("\n");
}

function tableToMarkdown(rows) {
  const width = Math.max(...rows.map(r => r.length));
  const cell = v => String(v ?? "").replace(/\|/g, "\\|");
  const line = r => `| ${Array.from({ length: width }, (_, i) => cell(r[i])).join(" | ")} |`;
  const sep = `| ${Array.from({ length: width }, () => "---").join(" | ")} |`;
  return [line(rows[0]), sep, ...rows.slice(1).map(line)].join("\n");
}

function escapeHtml(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function tableToHtml(rows) {
  const width = Math.max(...rows.map(r => r.length));
  const tr = (r, tag) => `<tr>${Array.from({ length: width }, (_, i) => `<${tag}>${escapeHtml(r[i] ?? "")}</${tag}>`).join("")}</tr>`;
  return `<table border="1" cellspacing="0" cellpadding="4">\n${tr(rows[0], "th")}\n${rows.slice(1).map(r => tr(r, "td")).join("\n")}\n</table>`;
}

function formatScrapeResult(result, ext = "txt") {
  const e = String(ext || "txt").toLowerCase();
  const info = {
    url: result.finalUrl,
    status: result.status,
    contentType: result.contentType,
    fetchedAt: result.fetchedAt,
    ...result.meta
  };

  if (e === "json") {
    return {
      ext: "json", mimeType: "application/json",
      content: JSON.stringify({
        ...info,
        headings: result.headings,
        text: result.text,
        tables: result.tables,
        links: result.links,
        truncated: result.textTruncated || result.downloadTruncated
      }, null, 2)
    };
  }

  if (e === "csv" || e === "tsv") {
    let content;
    if (result.tables.length) {
      content = result.tables.map((t, i) => `${result.tables.length > 1 || t.caption ? `# Tabel ${i + 1}${t.caption ? `: ${t.caption}` : ""}\n` : ""}${tableToCsv(t.rows)}`).join("\n\n");
    } else {
      const rows = [["field", "value"], ["url", result.finalUrl]];
      if (result.meta.title) rows.push(["title", result.meta.title]);
      if (result.meta.description) rows.push(["description", result.meta.description]);
      for (const h of result.headings) rows.push([`h${h.level}`, h.text]);
      for (const line of result.text.split("\n")) if (line.trim()) rows.push(["text", line.trim()]);
      content = rows.map(r => r.map(csvEscape).join(",")).join("\n");
    }
    if (e === "tsv") content = content.split("\n").map(l => l.replace(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/g, "\t")).join("\n");
    return { ext: e, mimeType: e === "csv" ? "text/csv" : "text/tab-separated-values", content };
  }

  if (e === "html") {
    const parts = [
      "<!doctype html>", '<html lang="id">',
      `<head><meta charset="utf-8"><title>${escapeHtml(result.meta.title || result.finalUrl)}</title></head>`,
      "<body>",
      `<h1>${escapeHtml(result.meta.title || result.finalUrl)}</h1>`,
      `<p><a href="${escapeHtml(result.finalUrl)}">${escapeHtml(result.finalUrl)}</a></p>`
    ];
    if (result.meta.description) parts.push(`<p><em>${escapeHtml(result.meta.description)}</em></p>`);
    if (result.headings.length) parts.push("<h2>Heading</h2>", `<ul>${result.headings.map(h => `<li>H${h.level}: ${escapeHtml(h.text)}</li>`).join("")}</ul>`);
    if (result.text) parts.push("<h2>Teks</h2>", ...result.text.split(/\n{2,}/).map(p => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`));
    result.tables.forEach((t, i) => parts.push(`<h2>Tabel ${i + 1}${t.caption ? `: ${escapeHtml(t.caption)}` : ""}</h2>`, tableToHtml(t.rows)));
    parts.push("</body>", "</html>");
    return { ext: "html", mimeType: "text/html", content: parts.join("\n") };
  }

  if (e === "md") {
    const parts = [`# ${result.meta.title || result.finalUrl}`, "", `Sumber: ${result.finalUrl}`];
    if (result.meta.description) parts.push("", `> ${result.meta.description}`);
    if (result.headings.length) parts.push("", "## Heading", ...result.headings.map(h => `- H${h.level}: ${h.text}`));
    if (result.text) parts.push("", "## Teks", "", result.text);
    result.tables.forEach((t, i) => parts.push("", `## Tabel ${i + 1}${t.caption ? `: ${t.caption}` : ""}`, "", tableToMarkdown(t.rows)));
    if (result.links.length) parts.push("", "## Tautan", ...result.links.map(l => `- [${l.text || l.url}](${l.url})`));
    return { ext: "md", mimeType: "text/markdown", content: parts.join("\n") };
  }

  const parts = [`URL: ${result.finalUrl}`];
  if (result.meta.title) parts.push(`Judul: ${result.meta.title}`);
  if (result.meta.description) parts.push(`Deskripsi: ${result.meta.description}`);
  parts.push(`Diambil: ${result.fetchedAt}`, `Status: ${result.status} (${result.contentType})`);
  if (result.headings.length) parts.push("", "== Heading ==", ...result.headings.map(h => `${"#".repeat(h.level)} ${h.text}`));
  if (result.text) parts.push("", "== Teks ==", result.text);
  result.tables.forEach((t, i) => parts.push("", `== Tabel ${i + 1}${t.caption ? `: ${t.caption}` : ""} ==`, ...t.rows.map(r => r.join(" | "))));
  if (result.links.length) parts.push("", "== Tautan ==", ...result.links.map(l => `- ${l.text ? `${l.text}: ` : ""}${l.url}`));
  return { ext: e, mimeType: "text/plain", content: parts.join("\n") };
}

// Ringkasan kompak untuk dijadikan konteks AI.
function scrapeToPromptText(result, maxChars = 20000) {
  const parts = [];
  if (result.meta.title) parts.push(`Judul: ${result.meta.title}`);
  if (result.meta.description) parts.push(`Deskripsi: ${result.meta.description}`);
  if (result.headings.length) parts.push("Heading:\n" + result.headings.slice(0, 10).map(h => `- ${h.text}`).join("\n"));
  if (result.text) parts.push(`Teks:\n${result.text}`);
  result.tables.slice(0, 2).forEach((t, i) => parts.push(`Tabel ${i + 1} (CSV):\n${tableToCsv(t.rows.slice(0, 30))}`));
  const text = parts.join("\n\n");
  return text.length > maxChars ? text.slice(0, maxChars) + "\n[dipotong]" : text;
}

/* ------------------------------ Endpoint admin ------------------------------ */

async function handler(req, res) {
  if (!authorized(req)) return send(res, 401, { ok: false, error: "Password admin salah." });
  if (req.method !== "POST") return send(res, 405, { ok: false, error: "Method tidak didukung." });
  const workerUrl = (process.env.SCRAPER_WORKER_URL || "").replace(/\/+$/, "");
  const secret = process.env.SCRAPER_WORKER_SECRET || "";
  const body = req.body || {};
  if (!body.url) return send(res, 400, { ok: false, error: "URL wajib diisi." });

  // Mode langsung (tanpa Worker) dipakai jika diminta atau jika Worker belum dikonfigurasi.
  if (body.mode === "direct" || !workerUrl || !secret) {
    try {
      const result = await scrapeUrl(body.url);
      return send(res, 200, { ok: true, mode: "direct", size: formatBytes(result.bytes), result });
    } catch (error) {
      return send(res, 400, { ok: false, error: error.userMessage || error.message || "Scrape gagal." });
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WORKER_TIMEOUT_MS);
  try {
    const response = await fetch(workerUrl + "/crawl", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Worker-Secret": secret },
      body: JSON.stringify({ url: body.url, maxPages: Math.min(Number(body.maxPages) || 5, 5), jobId: crypto.randomUUID() }),
      signal: controller.signal
    });
    const data = await response.json();
    return send(res, response.status, data);
  } catch (error) {
    const message = error && error.name === "AbortError" ? "Worker tidak merespons tepat waktu." : (error.message || "Worker tidak dapat dihubungi.");
    return send(res, 502, { ok: false, error: message });
  } finally {
    clearTimeout(timer);
  }
}

module.exports = handler;
module.exports.scrapeUrl = scrapeUrl;
module.exports.formatScrapeResult = formatScrapeResult;
module.exports.scrapeToPromptText = scrapeToPromptText;
module.exports.extractFirstUrl = extractFirstUrl;
module.exports.parseHtmlPage = parseHtmlPage;
module.exports.htmlToText = htmlToText;
module.exports.tableToCsv = tableToCsv;
module.exports.isBlockedHost = isBlockedHost;
module.exports.ScrapeError = ScrapeError;
