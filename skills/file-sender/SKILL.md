---
name: file-sender
description: Mengonversi teks, jawaban terakhir bot, atau hasil skill lain menjadi file dalam format apa pun (.txt, .csv, .json, .html, .md, .js, .py, .zip, .ipa, .apk, dll.) dan mengirimkannya via Telegram sendDocument.
triggers: [jadikan file, ekspor ke, export ke, kirim file, ubah jadi file, buat file]
command: file
enabled: true
output_type: file
---

# File Sender Skill

Mengemas konten teks, kode, data terstruktur, atau arsip ZIP/IPA/APK dan mengirimkannya melalui Telegram Bot API `/sendDocument` menggunakan Web Standard `FormData` dan `Blob`.

## Aturan Perilaku AI
- Saat diminta membuat isi file, balas HANYA dengan konten file mentah yang lengkap dan valid tanpa penjelasan tambahan maupun markdown code fence.
