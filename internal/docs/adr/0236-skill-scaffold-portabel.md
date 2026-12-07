# ADR-0236 — Skill `scaffold-project`: flow scaffold yang bisa dipakai agen di luar hanoman

**Status:** aktif (2026-12-07). **Memperluas** ADR-0052 (flow scaffold) dan ADR-0233 #7 (skill bundel paket).

## Konteks

Cara hanoman men-scaffold project from-scratch hanya hidup di prompt sesi (`startScaffoldPrompt` +
`REVERSE_STANDARD`). Agen yang tidak diluncurkan lewat dashboard tak bisa menghasilkan struktur yang sama.
Terukur pada ide yang sama tanpa skill: docs di `docs/` alih-alih `internal/docs/`, 9 berkas, tanpa Stop
hook, satu commit langsung ke `main`.

## Keputusan

1. **Skill bundel** `server/skills/scaffold-project`: ikut paket npm, di-seed ke `$HANOMAN_HOME/skills`, dan
   disuntik ke sesi claude, codex, dan antigravity lewat mekanisme ADR-0233. Foldernya mandiri, jadi bisa
   disalin ke direktori skill agen mana pun tanpa hanoman terpasang.
2. **Isi sama dengan flow scaffold**: fase Brainstorm → Objective → Doc index, commit dan push per fase ke
   `scaffold-docs`, manusia yang merge. `references/docs-standard.md` adalah salinan byte-identik
   `REVERSE_STANDARD`.
3. **Persiapan repo** yang di hanoman dikerjakan `initRepo` ditulis sebagai langkah skill. Di luar hanoman
   tak ada worktree; agen bekerja di branch `scaffold-docs` pada folder project.
4. **Sesi hanoman tetap dipimpin prompt-nya**: bila `$HANOMAN_PHASE_FILE` terisi, prompt sesi yang berlaku.
   `startScaffoldPrompt` tak berubah dan tak memuat skill ini.

## Konsekuensi

- Mengubah `REVERSE_STANDARD` atau `PIPELINES.scaffold` wajib memperbarui salinan di skill;
  `server/test/bundled-skills.test.ts` gagal bila keduanya menyimpang.
- Setiap sesi hanoman melihat satu deskripsi skill tambahan.
- Reverse, PRD, dan breakdown belum punya skill portabel.
- Tambahan skill di luar prompt flow: lokasi tetap `product/brainstorm.md` dan `product/objective.md`, jawaban
  yang diberikan di depan boleh menggantikan wawancara, catatan "usulan agen" di ADR, `brand/` dan `qa/`
  ditunda sampai ada isinya, dan blok pemeriksaan akhir.
