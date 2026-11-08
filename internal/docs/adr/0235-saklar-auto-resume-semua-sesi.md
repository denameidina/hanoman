# ADR-0235 — Saklar auto-resume untuk SEMUA sesi (backlog + bebas)

- Status: Accepted · **mengamandemen [0169](0169-auto-resume-sesi-setelah-boot.md) keputusan #6** (tanpa toggle)
- Tanggal: 2026-11-08
- Terkait: [0084](0084-melanjutkan-sesi-backlog.md), [0125](0125-akhir-sesi-riwayat-tercatat.md),
  [0170](0170-orkestrasi-mutu-subagent-foreground-reviewer-beban.md), [0234](0234-multi-akun-runtime.md)

## Konteks

Reboot device mematikan daemon tmux. ADR-0169 hanya membangkitkan sesi **backlog** (kandidat dibaca dari
`SessionHistory.specId`); sesi bebas — terminal agen, terminal ber-worktree, shell, sesi project-level —
hilang tanpa jejak di dashboard. Operator juga ingin kendali: auto-resume backlog tadinya selalu nyala.

## Keputusan

1. **Satu saklar `Setting.autoResumeSessions`** (bool, default **false**, kunci blob JSON — nol migration
   Setting). Mengatur backlog DAN sesi bebas. Mati → baris tetap direkonsiliasi (`reconciled`) tetapi
   tak ada yang dibuka. UI: Settings → Sesi → "Perilaku sesi".
2. **Kandidat sesi bebas** = baris `reconciled` pada sapuan boot ini, `specId` null, kelas `terminal`,
   `shell`, `reverse|prd|scaffold|breakdown`, dan `worktree` ber-id `term-*`. Di luar: `lead`, `telegram`,
   `vps`, sesi konflik `merge-*`.
3. **Dibuka dengan id/cwd/agen/model/effort/akun yang sama**, berurutan, lewat gerbang cap/beban host
   (ADR-0170): ditolak → `deferred`; gagal → notifikasi `fail` per sesi (`recordFreeResumeIssue`).
4. **Percakapan claude dipulihkan**: sesi claude non-backlog lahir dengan `--session-id <uuid>`; UUID
   disimpan di kolom baru `SessionHistory.agentSessionId` (migration `20261108090000`). Resume memakai
   `--resume <uuid>` bila berkas percakapannya ada (`claudeConversationExists`), jika tidak turun ke
   `--session-id` yang sama. codex/antigravity: tak ada padanan terverifikasi → agen baru di cwd sama.
   Shell dibuka kosong di cwd-nya. Sesi project-level hanya dilanjutkan bila `agentSessionId` ada
   (prompt aslinya tak disimpan); selain itu dicatat gagal.
5. Sesi backlog tetap memakai jalur prompt ADR-0084 (tak memakai `--resume`).

## Konsekuensi

- **Perubahan perilaku:** backlog tak lagi auto-resume secara bawaan — operator harus menyalakan saklar.
- Tak ada endpoint baru → tak ada keputusan MCP baru; field masuk lewat `PUT /settings` yang ada.
- Resume tetap tunduk cap host; pada mesin 8 GB banyak sesi bebas bisa `deferred` dan dibuka manual.
