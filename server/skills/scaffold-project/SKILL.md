---
name: scaffold-project
description: Use when starting a brand-new project from an idea, before any code exists, and its docs-driven Source of Truth must be set up — "scaffold project", "scaffold docs", "bikin project baru dari ide", "siapkan docs project from-scratch", an empty folder or empty repo plus an idea. Not for repos that already contain code, and not for adding a feature to an existing project.
---

# Scaffold project dari ide

Ubah satu ide menjadi Source of Truth lengkap di `internal/docs/**`, sama seperti flow **Scaffold docs**
hanoman. Keluarannya dokumen dan konfigurasi agent; kode aplikasi dikerjakan sesudah manusia me-merge hasilnya.
Skill ini berdiri sendiri: hanoman tak perlu terpasang.

**Bila `$HANOMAN_PHASE_FILE` terisi**, kamu berada di sesi hanoman: prompt sesi itu yang berlaku (worktree,
marker fase, push). Lewati bagian Persiapan.

## Persiapan

Masukan: folder target, nama project, ide awal, stack (boleh kosong). Folder belum disebut → tanya.

Periksa folder target sebelum mengubah apa pun:

| Keadaan | Tindakan |
|---|---|
| Sudah berisi kode aplikasi | Berhenti dan beri tahu manusia: ini project existing, docs-nya diturunkan dari kode |
| Berada di dalam repo git lain (`git rev-parse --show-toplevel` bukan folder target) | Tanya: repo sendiri atau bagian dari repo induk |
| Bukan repo | `git init -b main`, lalu commit kosong dan branch (perintah di bawah) |
| Repo tanpa commit | Commit kosong dan branch (perintah di bawah) |
| Repo punya commit, tanpa kode aplikasi | `git switch -c scaffold-docs` |
| Branch `scaffold-docs` sudah ada | Pindah ke sana dan lanjutkan dari fase yang belum ada commit-nya |

```bash
git -c user.name=scaffold -c user.email=scaffold@local commit -qm "init: scaffold" --allow-empty
git switch -c scaffold-docs
```

Bila `git config user.email` kosong, pakai opsi `-c user.name=… -c user.email=…` yang sama di setiap commit fase.

Semua hasil masuk ke branch `scaffold-docs`. Manusia yang me-review dan merge ke `main`.

## Fase

Kerjakan berurutan: **Brainstorm → Objective → Doc index**.

1. **Brainstorm.** Perdalam ide menjadi masalah, pengguna, scope, dan metrik sukses. Ajukan SATU pertanyaan
   per giliran dan tunggu jawabannya. Bila jawaban sudah diberikan di depan dan manusia tak bisa dihubungi,
   jawaban itu menggantikan wawancara. Pakai skill `superpowers:brainstorming` bila tersedia, tetapi simpan
   hasilnya di `internal/docs/product/brainstorm.md`. Topik yang belum dijawab dicatat sebagai open question.
2. **Objective.** Kunci SATU MVP objective yang terukur dan tulis ringkas di
   `internal/docs/product/objective.md`.
3. **Doc index.** Baca [references/docs-standard.md](references/docs-standard.md) sampai habis, lalu tulis
   seluruh dokumen menurut standar itu, spesifik terhadap ide ini:
   - `entrypoints/`, `product/`, `business/`, `requirements/` (acceptance criteria EARS), `research/`,
     `architecture/` (stack, data-model, api-contract, nfr), `adr/` (mulai 0001, Status accepted),
     `operations/`, `security/`; `design-system/` dan `frontend/` bila ada UI. `brand/` dan `qa/` menyusul
     saat ada isinya
   - `internal/docs/README.md`: Reading Order bernomor yang menautkan setiap dokumen
   - `CLAUDE.md` dan `AGENTS.md` di root
   - `.claude/settings.json` dan `.claude/hooks/ensure-docs-updated.py` (executable). Standar menyebut
     "hasil fase Scan" untuk `IMPLEMENTATION_PREFIXES`; di sini isinya folder implementasi yang kamu
     rencanakan di `architecture/stack.md`

Fakta yang tak datang dari manusia (angka pasar, harga, kompetitor, kebutuhan) ditulis sebagai open question;
dokumen `business/` dan `research/` yang isinya sebagian besar open question itu sah. Keputusan teknis yang
kamu ambil sendiri ditandai sebagai usulan beserta alasannya. ADR-nya tetap `Status: accepted`, dengan catatan
"usulan agen, dikonfirmasi saat merge" di Decision.

**Setiap fase ditutup satu commit**, lalu `git push origin HEAD:refs/heads/scaffold-docs`. Tanpa remote
`origin`, lewati push dan sebutkan itu di laporan akhir.

## Periksa sebelum melapor

Jalankan dari root project; keluarannya harus kosong. Baris `BELUM TERTAUT` berarti dokumen itu belum masuk
Reading Order.

```bash
(cd internal/docs && find . -name '*.md' ! -path ./README.md | sed 's|^\./||' | while read -r f; do
  grep -qF "($f)" README.md || grep -qF "(./$f)" README.md || echo "BELUM TERTAUT $f"; done)
for f in CLAUDE.md AGENTS.md .claude/settings.json; do [ -f "$f" ] || echo "HILANG $f"; done
[ -x .claude/hooks/ensure-docs-updated.py ] || echo "HOOK TIDAK EXECUTABLE"
git status --porcelain
```

Laporan akhir memuat: MVP objective, daftar open question, keputusan yang kamu usulkan sendiri, status push,
dan ajakan me-review branch `scaffold-docs`.
