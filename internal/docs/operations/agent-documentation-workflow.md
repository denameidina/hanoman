# Agent documentation workflow

Kontrak operasional untuk hanoman + Claude Code.

- Docs di `internal/docs/**` adalah **Source of Truth**.
- Sebelum plan execute: **Update the index. Link every doc.**
- **Fitur:** spec → plan → execute. **QA:** audit → **keputusan** → (spec → plan)? → execute — temuan kecil langsung execute, Spec & Plan ditandai `skipped`; keputusan dielicit lewat prompt & diambil agen (SPEC-145/ADR-0020, mekanisme SPEC-204/ADR-0040).
- **Audit-only** (SPEC-237/[ADR-0057](../adr/0057-audit-only-source-flow.md)): source `audit` → flow `audit` = **audit → laporan**, berhenti. Hanya menghasilkan dokumen audit `internal/docs/research/audit-<spec-id>-<slug>.md` (Audit→systematic-debugging; Laporan→tulis dokumen + link index), **tanpa perbaikan kode**. Bila perlu diperbaiki, dinaikkan jadi Finding QA (qa → audit → spec → plan → execute) lewat "Jadikan Finding QA". Aksi Terminal (preview docs/review/merge/fullscreen) sama seperti brief/qa.
- **Dokumen audit berumur** (SPEC-386/[ADR-0083](../adr/0083-retensi-dokumen-audit.md)): laporan audit di atas hidup sampai eskalasinya diputuskan (ADR-0076) **dan** spec turunannya tuntas, lalu **dihapus berikut entri indexnya**. Tiga syarat sebelum menghapus: (1) temuannya sudah punya jejak permanen — ADR, baris di doc SoT, atau perbaikan kode ter-commit; (2) rujukan masuk dari doc permanen (`Rincian & bukti: [audit SPEC-nnn](…)`) dialihkan atau dilepas di commit yang sama, kalau tidak link-nya mati; (3) index `internal/docs/README.md` **tidak** menyimpan abstrak audit. ADR tidak ikut berumur (ADR-0021).
- Metode backlog dipilih di dialog Start atau **Settings → Sesi** melalui katalog
  `METHODS` (ADR-0113/0114): `superpowers` (default), `matt` (mattpocock), dan
  `agent-skills` (**Agent Skills — Addy Osmani**). Pemetaan fase, prasyarat, dan perintah
  pemasangan per agen berasal dari katalog; gerbang selesai memindai union direktori plan.
  Lihat [pemetaan dan cara penggunaan Agent Skills](../research/agent-skills-method.md).
- Untuk metode default, prompt memetakan fase → skill superpowers (SPEC-166): Brainstorm→brainstorming,
  Audit→systematic-debugging, Plan→writing-plans, Execute→executing-plans + TDD +
  verification-before-completion. Objective/Spec adalah keluaran brainstorming. Di mode orchestrator
  claude, Execute memakai subagent-driven-development sebagai ganti executing-plans (ADR-0170,
  `orchestratedPhaseSkills`); codex & sesi tunggal tetap executing-plans.
- Durasi sesi (ADR-0225): plan berisi rencana, bukan kode — aturan bentuk plan hanoman mengalahkan
  anjuran "kode lengkap" skill plan mana pun; Brainstorm (feature) / Audit (qa) mengumpulkan semua
  keputusan sampai Execute dalam satu putaran; berkas test yang sudah hijau tak diulang dan set
  lengkapnya dijalankan sekali di akhir; test/build di foreground, tanpa polling `sleep N`.
- **From-scratch:** pilih folder → hanoman `git init` repo → sesi **scaffold** interaktif: brainstorm
  (satu pertanyaan/giliran) → kunci objective → menyusun seluruh doc index dari ide, pakai STANDAR DOCS
  yang sama dengan reverse (SPEC-222, ADR-0052). Tombol "Scaffold docs" di layar project + `autoScaffold`
  (auto-start setelah buat project); hasil di branch `scaffold-docs`, manusia merge.
  Agen di luar dashboard memakai skill `scaffold-project` (`server/skills/scaffold-project`, ADR-0236).
- **Existing:** sesi interaktif menyusun docs dari codebase (SPEC-166, ADR-0026): Scan → Docs teknis → Wawancara → Konvensi & index → Serah terima, hasil di branch `reverse-docs`. Pemicu ganda seperti scaffold — CTA **Tambah/Clone → reverse-engineer docs** saat project dibuat memulainya langsung, tombol **Reverse docs** di layar project mengulanginya (SPEC-848).
- Guardrail Source of Truth dicabut (SPEC-160, ADR-0023) — lihat bagian di bawah.
- Setiap sesi di worktree terpisah; commit di worktree, lalu integrasi (rebase/merge) ke target dipicu manual dari dashboard (SPEC-175/ADR-0031); perbarui docs yang tersentuh dalam commit yang sama.

## Guardrail (SPEC-002, dicabut SPEC-160/ADR-0023)
`internal/docs/**` tetap Source of Truth secara **konvensi**: diperbarui dalam commit yang sama,
ter-link di index. Tapi tak ada lagi yang **menegakkannya** secara mekanis — Stop hook (`hanoman
hook stop`), gate Execute (`hanoman docs verify`), dan switch dashboard "Source of Truth" semuanya
dicabut. `hanoman docs scan` tetap ada sebagai laporan coverage read-only (tak memblokir apa pun).

## Eksekusi (sesi interaktif)
Eksekusi adalah **sesi runtime terpilih (`claude`, `codex`, atau `antigravity`) interaktif di tmux** (`server/src/services/pty.ts`), bukan runner
headless — Agent SDK dicabut (ADR-0010), spawn headless per-run dicabut (ADR-0024). Satu backlog =
**satu sesi** di `<repoDir>/.worktrees/<spec-id>` (ADR-0015), dengan fase sebagai giliran di dalam sesi
itu (`echo "<Fase> done" >> $HANOMAN_PHASE_FILE`). Fase Execute tidak lagi lewat gate docs — dicabut
SPEC-160/ADR-0023. Sesi di-steer/interupsi lewat terminal dashboard; commit terjadi di worktree, dan
integrasi ke branch lain dipicu manual (SPEC-175). Lihat ADR-0002 (isolasi) dan ADR-0016 (sesi tmux).

## Kredensial Claude
Sesi memakai auth Claude Code yang sama dengan sesi harian: `claude` membaca token dari Keychain macOS
atau `~/.claude/.credentials.json`, dengan alternatif env `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY`
(lihat `.env.example`). Tak ada lagi verifikasi kredensial saat boot worker — tak ada worker. Indikator
limit membaca token OAuth yang sama untuk memanggil usage API (`services/limits.ts`, ADR-0024).

## Evaluasi custom agent (SPEC-950 · ADR-0159)

Eval live selalu **opt-in** dan memakai kuota runtime:

```bash
pnpm agent:eval --runtime claude|codex [--agent name] [--output path]
```

Manifest `evals/custom-agents/manifest.ts` membawa satu kasus positif + satu kontrol untuk setiap
delapan builtin. Harness menyalin `base/` ke repo `mktemp`, membuat commit, menimpa `change/` untuk
membentuk diff, lalu memakai renderer produk Claude/Codex. Parent wajib memanggil target tepat satu
kali; hanya hasil dari pasangan hook `SubagentStart`/`SubagentStop` target yang dinilai. Stdout
parent diabaikan dan lifecycle hilang/duplikat menggagalkan kasus. Parent Claude restricted dan
hanya mendapat `Task` dalam mode plan; parent Codex memakai sandbox read-only, approval never,
tanpa user config/rules. `--ephemeral` tidak dipakai karena pada Codex 0.151 ia membuat thread parent
tak terdaftar ke daemon kolaborasi dan `spawn_agent` gagal. `PWD`, `OLDPWD`, dan `INIT_CWD` diarahkan ke repo temp, sementara environment
lain dibatasi ke auth/konektivitas runtime. Repo temp selalu dibuang di `finally`; report default
hidup di temp report terpisah dan output eksplisit **ditolak** bila menunjuk ke bagian
mana pun dari checkout git sumber (bukan hanya direktori eval), termasuk bila masuk lewat symlink.
Report ditulis `.tmp` lalu di-rename atomik. Harness membandingkan hash seluruh tracked + unignored
checkout sumber sebelum/sesudah, jadi perubahan di luar direktori eval juga menggagalkan run.
Setiap kasus punya wall-clock timeout 180 detik; timeout menghasilkan exit gagal dan tidak menahan
harness tanpa batas.
Jika Codex tetap membalas transient `no thread with id` setelah child dijadwalkan, parent tidak
melakukan spawn kedua: ia menunggu sekali melalui `wait_agent` dengan batas 30 detik.

Saat seluruh katalog dijalankan untuk Codex, kasus builtin berprofil `isolated-worktree` dilaporkan
sebagai `SKIP` karena profil itu belum didukung child Codex; memilih agen itu secara eksplisit
berakhir gagal dengan alasan yang sama. Skip kompatibilitas tidak dihitung sebagai lulus atau gagal.
Eval Codex memakai `HANOMAN_CODEX_BIN` (default `codex`), mem-probe `--version`, dan berhenti sebelum
memanggil model bila native custom agent tak terdeteksi atau versinya <`0.151.0`. Eval Claude memakai
`HANOMAN_CLAUDE_BIN` (default `claude`).

Test rutin tidak menjalankan model. Ia hanya menjalankan scorer terhadap `frozen-output`: semua
expected finding harus cocok (`recall=1`) dan forbidden hit harus nol. Exit live nonzero bila CLI
runtime gagal, expected hilang, atau forbidden muncul. Jangan memasukkan `agent:eval` ke install,
boot, build, test rutin, atau CI.

## Amandemen SPEC-1442 — runtime Antigravity

[ADR-0221](../adr/0221-antigravity-cli-runtime-interaktif-native.md) menetapkan parent TUI dan child
persistent native `invoke_subagent`, tanpa bridge/one-shot sesi kerja; lead brain internal existing
tetap boleh one-shot. Per-fase Antigravity adalah tier native/inherit, bukan slug model exact atau
effort independen. Relay keputusan/rework memakai ID child yang sama; orchestrator tetap penulis
marker tunggal dan menunggu laporan/review sebelum marker, meskipun runtime asynchronous.
Foreground runtime tidak dijamin. Reviewer generated phase boleh native inherit dengan batas
read-only instruksional sesuai relay manusia 1A/ADR-0170, tanpa klaim enforcement runtime;
Custom Agent read-only tetap unavailable sampai enforcement terbukti.

Status tmux/marker tidak membuktikan native telemetry/decision notification/goal gate bekerja.
Operator tetap dapat menjawab langsung di Terminal; payload token/model child unknown tetap null.
Sandbox dan goal gate native ditolak eksplisit, tanpa hardening downgrade. Kontrak/bukti wajib:
[runtime Antigravity](../architecture/antigravity-runtime.md) dan
[18 AC EARS SPEC-1442](../../../docs/superpowers/specs/2026-10-14-spec-1442-antigravity-cli-design.md).
Receipt native/helper produk dan batas yang belum didukung tercatat di runtime; review akhir
Execute tetap diperlukan sebelum penutupan fase.


Task 7 mengimplementasikan prompt per-runtime di kontrak tersebut: Antigravity menggunakan
`invoke_subagent` dan `send_message` ke conversation ID yang sama, bukan tool Agent/SendMessage
Claude atau spawn_agent/send_input Codex. Parent meneruskan seluruh keputusan dengan opsi,
rekomendasi dan alasan; rework Execute dan reviewer memakai masing-masing ID yang sudah tercatat.
`protocol wait` berarti parent menunggu laporan walau invoke native asynchronous. Fase Execute
mode inline mengerjakan task sendiri; roster delegasi hanya memasukkan Custom Agent kompatibel,
dan tidak menyebut Custom Agent auditor/isolated/model legacy sebagai tersedia. Reviewer generated
memuat larangan tulis instruksional, tanpa policy enforced. Gagal satu definisi fase membatalkan
roster fase dan metadata orchestrated sebelum fallback single-session berperingatan. Output prompt
Claude/Codex tetap byte-identik, dikunci dua hash parent dan dua hash definisi fase dalam test.


Task 8 memastikan launch backlog/Terminal/project-level/konflik mewarisi runtime Antigravity dari
Settings dengan parent defaults bloknya sendiri dan trust actual cwd final. Unsupported boundary
atau native goal ditolak sebelum persiapan/approval, tanpa downgrade ke host atau runtime lain.
Pekerjaan parent/child tetap TUI; pengecualian one-shot `-p` dengan envelope JSON native hanya advisor internal lead.
Telemetry phase native belum terhubung: attempts/effort/durasi/token unknown/null tidak boleh dibaca
sebagai nol penggunaan atau kegagalan delegasi. Marker serta checked plan tetap bukti completion,
bukan telemetry invocation. [Receipt final launcher Task 8](../architecture/antigravity-runtime.md#launch-admission-status-dan-receipt-task-8--2026-10-14).
