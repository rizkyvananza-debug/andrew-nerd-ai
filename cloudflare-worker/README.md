# NERD Scraper Free Worker (v5.1)

This Worker performs bounded HTTP crawling and static JavaScript inspection. It stores crawl results and job metadata in the existing Upstash Redis database through its REST API. **No Cloudflare R2 bucket is required.**

## Required secrets
Set these Worker secrets:
- `WORKER_SECRET`: long random shared secret; must match `SCRAPER_WORKER_SECRET` in Vercel.
- `UPSTASH_REDIS_REST_URL`: Upstash Redis REST URL.
- `UPSTASH_REDIS_REST_TOKEN`: Upstash Redis REST token.

## Deploy
1. Install Wrangler and authenticate with Cloudflare.
2. From this directory, run `npx wrangler secret put WORKER_SECRET`.
3. Repeat for `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`.
4. Run `npx wrangler deploy`.
5. Copy the Worker URL into Vercel `SCRAPER_WORKER_URL`.
6. Set the same shared secret in Vercel `SCRAPER_WORKER_SECRET`.

## Endpoints
- `GET /health` health check.
- `POST /crawl` with `X-Worker-Secret` and JSON `{ "url": "https://example.com", "maxPages": 5 }`.
- `GET /job/:id` returns job metadata and stored result.

## Free-tier and safety notes
- Storage uses the Upstash database you already configured; there is no R2 bucket setup.
- Results expire after 30 days. Keep within your Upstash Free storage and command quotas; the Worker rejects a single result larger than 900 KB.
- Per-page HTML is capped at 30 KB to keep stored results modest.
- This is HTTP/static analysis, not a headless browser. JavaScript-rendered SPA pages may be incomplete.
- Only analyze public pages you are allowed to access. This version does not bypass login, CAPTCHA, paywalls, DRM, or access controls.
- The URL guard blocks common local/private IPv4 targets, but this is not a complete DNS-rebinding or IPv6 SSRF defense; do not expose this endpoint publicly beyond the authenticated Vercel proxy.
