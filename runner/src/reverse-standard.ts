// Standar docs-driven yang ditiru dari termilo (SPEC-166), di-inline ke prompt sesi
// reverse. Konstanta TS, bukan berkas .md: ikut ter-compile tanpa langkah build tambahan,
// dan ter-version bersama kode yang memakainya.
export const REVERSE_STANDARD = `# Standar docs-driven (acuan: termilo)

## Prinsip
- Root repo hanya untuk konfigurasi agent + folder implementasi. SEMUA dokumen hidup di internal/docs/.
- internal/docs/README.md adalah index + registry Source of Truth: SETIAP doc terdaftar di sana dengan deskripsi satu baris, dalam urutan baca bernomor.
- Docs detail adalah kanonik; entrypoints/ hanya pintu masuk ringkas. Bila konflik, perbaiki doc detail dulu, lalu sinkronkan entrypoint-nya.
- Setiap perubahan perilaku ditulis dulu sebagai acceptance criteria EARS sebelum kode.
- Update docs yang tersentuh DALAM COMMIT YANG SAMA dengan kodenya.
- Isi doc harus lengkap dan spesifik terhadap repo ini — bukan kerangka, bukan lorem, bukan tebakan.

## Struktur kategori (subfolder internal/docs/)
- entrypoints/ — blueprint.md, brd.md, prd.md, frd.md, rd.md; ringkas, menunjuk doc detail.
- product/ — blueprint produk, prinsip scope, onboarding.
- business/ — brd.md: model bisnis, target pasar, pricing.
- requirements/ — prd.md, frd.md, rd-NN-<domain>.md per domain, standar EARS.
- research/ — riset pasar, kompetitor, sizing.
- brand/ — strategi brand, warna, logo, tone copywriting.
- architecture/ — stack.md, data-model.md, api-contract.md, nfr.md.
- adr/ — keputusan arsitektur, NNNN-judul.md (4 digit, mulai 0001).
- design-system/ — spec design system (bila ada UI).
- frontend/ — catatan implementasi frontend (bila ada).
- operations/ — runbook, roadmap, implementation-standard, agent-documentation-workflow.
- security/ — standar keamanan, audit bertanggal YYYY-MM-DD.
- qa/ — spec QA bertanggal YYYY-MM-DD-<slug>-spec.md; yang selesai pindah ke qa/done/.

## Format doc
Setiap doc dibuka header polos (BUKAN YAML frontmatter):

  # Judul
  Status: <draft | accepted | operating standard | ...>
  Date: YYYY-MM-DD

Format ADR (internal/docs/adr/NNNN-judul.md):

  # ADR-NNNN Judul
  Status: accepted
  Date: YYYY-MM-DD
  ## Context
  ## Decision
  ## Rationale
  ## Consequences
  ## Sources

ADR yang diturunkan dari kode saat reverse ditandai: Status: accepted (reverse-engineered).

## EARS — 5 pola acceptance criteria (semua terukur; tanpa "cepat/aman" tanpa angka)
- Ubiquitous: "The system shall <respons>"
- Event-driven: "When <trigger>, the system shall <respons>"
- State-driven: "While <keadaan>, the system shall <respons>"
- Optional: "Where <fitur ada>, the system shall <respons>"
- Unwanted: "If <kondisi tak diinginkan>, then the system shall <respons>"

## internal/docs/README.md (index, wajib)
- Bagian Reading Order: daftar bernomor, satu baris per doc: "N. [judul](path) - deskripsi satu baris".
- Bagian Canonical Files: doc mana yang kanonik untuk area apa.
- Bagian Naming Standard: glosarium istilah domain repo ini (agar sebutan konsisten).
- Bagian Source Discipline: aturan "perbaiki doc detail dulu, sinkronkan entrypoint".

## CLAUDE.md + AGENTS.md repo target (tulis KEDUANYA)
Isi minimal (sesuaikan dengan repo):
- Start here: baca AGENTS.md -> internal/docs/README.md -> hanya doc yang relevan dengan task. Jangan implement dari ingatan bila doc-nya ada.
- Documentation-First Rule: sebelum task, kenali doc pemilik area; perubahan perilaku -> tulis/ubah EARS dulu; keputusan arsitektural -> ADR baru; doc baru wajib ter-link dari README index.
- Update docs tersentuh dalam commit yang sama; bila perubahan murni mekanis, sebut eksplisit "no docs update needed".
- Definition of Done: implementasi sesuai docs; docs tersentuh terbarui; test jalan (atau diblokir dengan alasan eksplisit); tak ada path/istilah basi; laporan akhir menyebut docs yang berubah.

## Stop hook enforcement (pasang di repo target)
Tulis .claude/settings.json (gabungkan bila sudah ada):

  {
    "hooks": {
      "Stop": [
        { "matcher": "", "hooks": [
          { "type": "command",
            "command": "\\"$CLAUDE_PROJECT_DIR\\"/.claude/hooks/ensure-docs-updated.py" }
        ] }
      ]
    }
  }

Tulis .claude/hooks/ensure-docs-updated.py lalu chmod +x. Sesuaikan IMPLEMENTATION_PREFIXES
dengan folder implementasi nyata repo ini (hasil fase Scan):

  #!/usr/bin/env python3
  """Stop hook: blok SEKALI bila implementasi ter-stage tanpa update docs."""
  import json, subprocess, sys

  IMPLEMENTATION_PREFIXES = ("src/",)  # SESUAIKAN dengan repo ini
  DOC_PREFIXES = ("internal/docs/", "AGENTS.md", "CLAUDE.md")

  def staged():
      out = subprocess.run(["git", "diff", "--cached", "--name-only"],
                           text=True, capture_output=True).stdout
      return [l.strip() for l in out.splitlines() if l.strip()]

  def already_blocked():
      # true = agent sudah pernah ditahan hook ini dan sudah menjawab; menahan lagi = loop.
      try:
          return json.load(sys.stdin).get("stop_hook_active") is True
      except (ValueError, AttributeError):
          return False

  def main():
      if already_blocked():
          return 0
      paths = staged()
      impl = [p for p in paths if p.startswith(IMPLEMENTATION_PREFIXES)]
      docs = [p for p in paths if p.startswith(DOC_PREFIXES)]
      if impl and not docs:
          print(json.dumps({"decision": "block", "reason":
              "Implementasi ter-stage tanpa update internal/docs/**. Perbarui doc yang "
              "tersentuh + link di index, atau nyatakan 'no docs update needed'."}))
      return 0

  if __name__ == "__main__":
      sys.exit(main())
`;
