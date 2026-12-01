const { scrapeUrl, formatScrapeResult, scrapeToPromptText, extractFirstUrl } = require("../../../api/scraper");

async function run(ctx) {
  const url = ctx.url || extractFirstUrl(ctx.args || ctx.text || "");
  if (!url) {
    return {
      ok: false,
      error: "URL tidak ditemukan. Contoh: /scrape https://contoh.com csv"
    };
  }
  const result = await scrapeUrl(url, { timeoutMs: ctx.timeoutMs || 8000 });
  if (ctx.asFile) {
    const ext = ctx.ext || "txt";
    const formatted = formatScrapeResult(result, ext);
    let host = "web";
    try {
      host = new URL(result.finalUrl).hostname.replace(/^www\./, "").replace(/[^a-z0-9]+/gi, "-").toLowerCase() || "web";
    } catch {}
    return {
      ok: true,
      data: result,
      file: {
        data: formatted.content,
        filename: ctx.filename || `scrape-${host}.${formatted.ext}`,
        mimeType: formatted.mimeType
      },
      caption: `Hasil scrape ${host}: ${result.tables.length} tabel, ${result.headings.length} heading.`
    };
  }
  return {
    ok: true,
    data: result,
    promptContext: scrapeToPromptText(result)
  };
}

module.exports = { run };
