# NERD PROJECT AUTO AI — Vercel Edition

Dashboard personal bergaya iOS glass untuk menghubungkan **satu bot Telegram** ke Gemini, Groq, OpenRouter, dan Ollama Cloud dengan fallback otomatis.

## Arsitektur

- `public/index.html`: dashboard glassmorphism responsif.
- `api/admin.js`: endpoint dashboard, menyimpan konfigurasi terenkripsi, memasang/menghapus webhook.
- `api/telegram.js`: Telegram webhook dan router AI.
- `api/_lib.js`: Redis Upstash, enkripsi AES-256-GCM, autentikasi admin.
- Upstash Redis menyimpan konfigurasi terenkripsi dan riwayat chat singkat (TTL 24 jam).

## Prasyarat

1. Akun Vercel.
2. Repository GitHub untuk deploy.
3. Bot Telegram yang dibuat melalui [@BotFather](https://t.me/BotFather).
4. Database Redis dari [Upstash](https://upstash.com/) (free tier sesuai kuota).
5. API key dari provider AI yang ingin dipakai.

## Deploy

1. Upload seluruh isi folder project ini ke repository GitHub.
2. Di Vercel, pilih **Add New → Project**, lalu import repository tersebut.
3. Framework preset: **Other**. Build command dan output directory bisa dikosongkan.
4. Tambahkan Environment Variables berikut di Vercel:

| Variable | Isi |
|---|---|
| `ADMIN_PASSWORD` | Password dashboard yang panjang dan unik |
| `CONFIG_ENCRYPTION_KEY` | 64 karakter hex (32 byte) |
| `UPSTASH_REDIS_REST_URL` | REST URL dari Upstash |
| `UPSTASH_REDIS_REST_TOKEN` | REST token dari Upstash |

Buat encryption key 32 byte secara lokal dengan:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

5. Redeploy setelah menambahkan environment variables.
6. Buka domain Vercel, login dengan `ADMIN_PASSWORD`.
7. Isi Telegram token dan minimal satu API key AI, lalu tekan **Hubungkan bot**.

## Mendapatkan API key

- Gemini: https://aistudio.google.com/apikey
- Groq: https://console.groq.com/keys
- OpenRouter: https://openrouter.ai/keys
- Ollama: https://ollama.com/

Ollama di project ini memakai endpoint Ollama Cloud (`https://ollama.com/api/chat`), bukan menjalankan model lokal di Vercel. Isi model ID yang tersedia di akun Ollama-mu.

## Catatan penting

- API key dan token Telegram dikirim ke endpoint server dan disimpan terenkripsi menggunakan AES-256-GCM di Upstash Redis.
- Jangan commit `.env`, token, atau API key ke GitHub.
- Dashboard memakai password admin di header request; gunakan HTTPS (domain Vercel) dan password unik.
- Fitur AI membutuhkan API key dan kuota provider. Deploy Vercel gratis tidak membuat penggunaan API AI otomatis gratis.
- Vercel Functions bukan server Node.js yang selalu hidup; bot menerima update melalui Telegram webhook.
- Memori percakapan disimpan di Redis List tanpa TTL otomatis; seluruh transkrip tetap tersimpan sampai kamu menghapusnya atau batas/retensi database berlaku. AI memakai 24 pesan terakhir sebagai konteks aktif. `/memory` melihat status, `/remember <catatan>` menyimpan catatan penting permanen, dan `/forget` menghapus seluruh memori chat. `/clear` tetap menjadi alias `/forget`.
- Versi ini fokus pada teks. Belum ada analisis gambar, file, audio, atau eksekusi kode.
- Untuk membatasi bot hanya untuk pemilik, isi `TELEGRAM_OWNER_ID` di Vercel dengan ID numerik akun Telegram-mu. Untuk production, tambahkan rate limit dan pemantauan penggunaan API.
- Model ID dan ketersediaan model bisa berubah; sesuaikan dengan model yang tersedia pada masing-masing provider.


## Memori permanen

Riwayat chat disimpan sebagai Redis List tanpa perintah EX/TTL. Model menerima 24 pesan terbaru sebagai konteks aktif; transkrip lama tetap ada di Redis, tetapi tidak seluruhnya dikirim ke model pada setiap request. Catatan yang kamu simpan dengan `/remember ...` akan ditambahkan ke system prompt di percakapan berikutnya. Gunakan `/forget` untuk menghapus riwayat dan catatan. Memori tetap bergantung pada ketersediaan, batas penyimpanan, dan kebijakan retensi database Upstash.


## Memori otomatis (v4.2)

- Riwayat percakapan disimpan di Redis tanpa TTL otomatis.
- Setiap 6 pertukaran pesan, model merangkum fakta jangka panjang yang berguna (preferensi, proyek, tujuan, pilihan teknis).
- Ringkasan otomatis disimpan terpisah dan disertakan pada percakapan berikutnya.
- `/remember` tetap tersedia untuk catatan manual.
- `/memory` menampilkan status; `/forget` menghapus transkrip, ringkasan otomatis, dan catatan manual.
- Pembaruan ringkasan menambah satu panggilan AI setiap 6 pertukaran, sehingga memakai kuota tambahan.
- Jangan meminta bot menyimpan password, token, API key, atau data sensitif.

## Membaca lampiran Telegram (v4.3)

Webhook dapat mengunduh dan mengekstrak teks dari lampiran Telegram hingga 18 MB: TXT/MD/CSV/JSON/XML, HTML/CSS/JS/TS/Python dan beberapa bahasa sumber, PDF, DOCX, XLSX/XLS/ODS, serta ZIP (maksimum 30 entri teks yang dipilih dan batas ekstraksi). Foto JPG/PNG/WebP dikirim sebagai input multimodal ke Gemini; pastikan Gemini API key aktif untuk analisis gambar. Format audio/video dan format biner lain belum ditranskripsikan/dianalisis. PDF hasil scan yang hanya berisi gambar mungkin tidak menghasilkan teks tanpa OCR.

Paket tambahan yang dipasang saat deployment: `pdf-parse`, `mammoth`, `xlsx`, dan `adm-zip`. Batas file 18 MB dibuat untuk menghindari penggunaan memori berlebihan pada fungsi serverless. File ZIP diproses tanpa mengekstrak ke disk dan dengan batas ukuran isi.


## v5.1 storage change (no R2)
This package stores crawl results and metadata in the existing Upstash Redis REST database. Cloudflare R2 is not required, so skip R2 bucket creation/activation. Add the three Upstash/worker secrets described in `cloudflare-worker/README.md`. Results expire after 30 days and remain subject to Upstash Free quotas. No paid upgrade or payment card is part of this setup.


## v5.2 Universal Analyzer (free-first)
- Dashboard file analyzer: source/text and ZIP-based APK/AAB/IPA container inspection; upload limit 2 MB per file.
- Telegram attachment analyzer: source/text, ZIP project, APK, AAB and IPA container listing plus bounded extraction of readable text assets. Existing Telegram attachment ceiling is 18 MB.
- Results are persisted in Upstash Redis for 30 days and displayed in the dashboard response; Telegram replies with the AI analysis.
- APK/AAB/IPA are ZIP-based containers, but compiled binaries are not equivalent to original source code. This release does not decompile protected binaries, bypass encryption/DRM, or execute uploaded code.
- 7z/RAR, full native decompilation, dynamic emulation, IPA signing, malware execution, and large-file streaming are not implemented.
- Dashboard upload endpoint is `/api/analyze` and requires the existing admin password header. Keep it private.


## v5.2.1 Telegram /start thumbnail
- Every `/start` command sends the supplied `public/nerd-start.jpg` image with a welcome caption.
- Includes a Dashboard URL button. Set `APP_BASE_URL` to your canonical deployed dashboard URL if using a custom domain; otherwise Vercel's `VERCEL_URL` is used.
- If Telegram cannot fetch the image, the webhook falls back to a text welcome message.


## v5.4 Modular Skills Architecture & `/to<ext>` Converter

Arsitektur bot kini menggunakan sistem **Modular Skills** berbasis folder `skills/`:

```text
skills/
├── _registry/
│   └── loader.js         # Pemindai otomatis SKILL.md, assets/, dan scripts/
├── file-converter/       # Konversi jawaban terakhir (jawaban.txt) ke .js, .ipa, .py, .zip, dll.
│   ├── SKILL.md
│   ├── assets/formats.json
│   └── scripts/worker.js
├── web-scraper/          # Scraper halaman web publik & ekspor file
│   ├── SKILL.md
│   ├── assets/config.json
│   └── scripts/worker.js
├── universal-analyzer/   # Pembaca lampiran dokumen, gambar, & kontainer ZIP/APK/AAB/IPA
│   ├── SKILL.md
│   ├── assets/supported-formats.json
│   └── scripts/worker.js
└── orb-lyric-video/      # Contoh skill eksternal berbasis SKILL.md + assets/ + scripts/
    ├── SKILL.md
    ├── assets/example-spec.json
    └── scripts/
```

### Fitur `/to<ext>` (Konversi Jawaban Terakhir ke Semua Format File)
- Setelah bot mengirim jawaban (baik pesan teks maupun `jawaban.txt`), kirim `/tojs`, `/toipa`, `/topy`, `/tojson`, `/tohtml`, `/tocsv`, `/tozip`, `/toapk`, atau `/to <ekstensi> [nama_file]` untuk langsung mengonversi jawaban terakhir menjadi file siap unduh.
- Gunakan `/skills` di Telegram untuk melihat daftar skill modular yang terdaftar.
