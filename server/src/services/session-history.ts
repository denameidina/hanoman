// SPEC-362 · ADR-0079 · riwayat sesi terminal. Satu-satunya tempat yang menyentuh tabel
// SessionHistory; pty.ts tetap bebas DB dan hanya menembakkan peristiwa ke sini.
import { randomUUID } from "node:crypto";
import type { Paginated, SessionEndReason, SessionHistoryView } from "@hanoman/shared";
import { prisma } from "../db";
import { registerSessionHooks, type SessionBirth, type SessionDeath } from "./pty";
import { saveTranscript, readTranscript, deleteTranscript, listTranscripts } from "./transcript-store";
import type { WorktreeHistory } from "./worktree-list";

export async function worktreeHistory(projectId: string): Promise<WorktreeHistory[]> {
  // Baris closed ikut dibaca: ia bisa membatalkan klaim yatim dari sesi lama di cwd yang sama.
  return prisma.sessionHistory.findMany({
    where: { projectId }, orderBy: { startedAt: "desc" },
    select: { id: true, sessionId: true, cwd: true, startedAt: true, endedAt: true, endedReason: true },
  });
}

type Row = {
  id: string; sessionId: string; projectId: string; specId: string | null; title: string | null;
  kind: string; flow: string | null; agent: string; model: string | null; effort: string | null;
  branch: string | null; cwd: string; startedAt: Date; endedAt: Date | null; exitCode: number | null;
  endedReason: string | null; reconciledAt: Date | null;
  transcriptKey: string | null; transcriptBytes: number | null;
  accountId: string | null;   // ADR-0234
};

// Kosakata `endedReason` hidup di @hanoman/shared bersama pembacanya (`sessionOutcome`): penulis
// dan pembaca yang tak sepakat adalah kelas bug SPEC-431/448.
const CLOSED: SessionEndReason = "closed";
const RECONCILED: SessionEndReason = "reconciled";

const view = (r: Row): SessionHistoryView => ({
  id: r.id, sessionId: r.sessionId, projectId: r.projectId, specId: r.specId, title: r.title,
  kind: r.kind, flow: r.flow, agent: r.agent, model: r.model, effort: r.effort, branch: r.branch,
  cwd: r.cwd, startedAt: r.startedAt.toISOString(), endedAt: r.endedAt?.toISOString() ?? null,
  endedReason: r.endedReason, reconciledAt: r.reconciledAt?.toISOString() ?? null,
  exitCode: r.exitCode, transcriptBytes: r.transcriptBytes, accountId: r.accountId,
});

// Judul spec ikut disalin sebagai SNAPSHOT: riwayat harus tetap terbaca setelah spec-nya dihapus,
// dan judul saat sesi berjalan itulah konteks yang benar — bukan judul hari ini.
async function titleFor(specId?: string): Promise<string | null> {
  if (!specId) return null;
  const s = await prisma.spec.findUnique({ where: { id: specId }, select: { title: true } });
  return s?.title ?? null;
}

export async function beginSession(b: SessionBirth): Promise<void> {
  await prisma.sessionHistory.create({
    data: {
      id: randomUUID(), sessionId: b.sessionId, projectId: b.projectId, specId: b.specId ?? null,
      title: await titleFor(b.specId), kind: b.kind, flow: b.flow ?? null, agent: b.agent,
      model: b.model ?? null, effort: b.effort ?? null, branch: b.branch ?? null, cwd: b.cwd,
      accountId: b.accountId ?? null,   // ADR-0234
      agentSessionId: b.agentSessionId ?? null,   // ADR-0235
    },
  });
}

export async function finishSession(d: SessionDeath): Promise<void> {
  // Baris BERJALAN terbaru untuk sessionId itu. Sesi spec memakai id deterministik yang berulang,
  // jadi mencocokkan hanya lewat sessionId akan menimpa riwayat lama.
  const open = await prisma.sessionHistory.findFirst({
    where: { sessionId: d.sessionId, endedAt: null }, orderBy: { startedAt: "desc" },
  });
  if (!open) return;  // sesi lahir sebelum fitur ini ada, atau sudah direkonsiliasi
  // SPEC-846 · transkrip adalah I/O OPSIONAL; `endedAt`/`exitCode` tidak. Disk penuh atau
  // `$HANOMAN_HOME` read-only tak boleh membatalkan penutupan baris — hook `onDeath` menelan
  // lemparan, jadi sesi mati akan terbaca "berjalan" sampai boot berikutnya. Cermin
  // `dropSessionUploads` yang best-effort karena alasan yang sama.
  let t = { key: "", bytes: 0 };
  if (d.transcript) {
    try { t = await saveTranscript(d.transcript); }
    catch (e) { console.error("riwayat sesi (transkrip tak tersimpan):", e); }
  }
  await prisma.sessionHistory.update({
    where: { id: open.id },
    data: {
      endedAt: new Date(), endedReason: CLOSED, exitCode: d.exitCode,
      transcriptKey: t.key || null, transcriptBytes: t.key ? t.bytes : null,
    },
  });
}

export async function listHistory(q: {
  projectId?: string; specId?: string; kind?: string; q?: string; page?: string; limit?: string;
}): Promise<Paginated<SessionHistoryView>> {
  const term = q.q?.trim();
  const where = {
    ...(q.projectId ? { projectId: q.projectId } : {}),
    ...(q.specId ? { specId: q.specId } : {}),
    ...(q.kind ? { kind: q.kind } : {}),
    ...(term
      ? {
        // SPEC-398 · ADR-0086 · SQLite tak punya `mode: "insensitive"`; `LIKE`-nya sudah
        // case-insensitive untuk ASCII, jadi pencarian ini tetap berperilaku sama.
        OR: [
          { sessionId: { contains: term } },
          { specId: { contains: term } },
          { title: { contains: term } },
          { branch: { contains: term } },
        ],
      }
      : {}),
  };
  const total = await prisma.sessionHistory.count({ where });
  // skip/take di query DB SAH di sini: berbeda dari GET /specs (ADR-0038) yang butuh set penuh untuk
  // overlay stage live + write-through, riwayat adalah baris mati tanpa overlay apa pun.
  const pageSize = q.limit ? Math.min(Math.max(Math.floor(+q.limit) || 1, 1), 200) : (total || 1);
  const page = Math.max(Math.floor(+(q.page ?? 1)) || 1, 1);
  const rows = await prisma.sessionHistory.findMany({
    where, orderBy: { startedAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize,
  });
  return { items: rows.map(view), total, page, pageSize };
}

export async function getHistory(id: string): Promise<(SessionHistoryView & { hasTranscript: boolean }) | null> {
  const r = await prisma.sessionHistory.findUnique({ where: { id } });
  return r ? { ...view(r), hasTranscript: !!r.transcriptKey } : null;
}

export async function transcriptOf(id: string): Promise<{ text: string; bytes: number } | null> {
  const r = await prisma.sessionHistory.findUnique({ where: { id }, select: { transcriptKey: true } });
  if (!r?.transcriptKey) return null;
  const text = await readTranscript(r.transcriptKey);
  return text === null ? null : { text, bytes: Buffer.byteLength(text, "utf8") };
}

export type PurgeReport = { purged: number; transcriptsDeleted: number; transcriptsFailed: number };

// Potongan sekaligus menjaga panjang klausa `IN` dan durasi kunci tulis SQLite tetap wajar.
const PURGE_BATCH = 200;

// SPEC-845 · ADR-0126 · berkas transkrip dihapus SESUDAH penghapusan barisnya commit. Dari dua
// urutan yang mungkin hanya urutan ini yang sisanya bisa dipulihkan: berkas yatim ditemukan kembali
// oleh reconcileTranscripts (selisih isi disk vs kolom transcriptKey), sedangkan byte yang telanjur
// di-unlink untuk baris yang penghapusannya GAGAL hilang selamanya. Urutan sebaliknya pun tak pernah
// benar-benar mencegah yatim: `deleteMany({ where })` menurunkan ulang himpunannya saat dieksekusi,
// jadi sesi yang ditutup di antara snapshot dan penghapusan tetap kehilangan berkasnya.
export async function purgeHistory(q: { projectId?: string; before?: Date }): Promise<PurgeReport> {
  const where = {
    ...(q.projectId ? { projectId: q.projectId } : {}),
    ...(q.before ? { startedAt: { lt: q.before } } : {}),
  };
  const doomed = await prisma.sessionHistory.findMany({ where, select: { id: true, transcriptKey: true } });
  const report: PurgeReport = { purged: 0, transcriptsDeleted: 0, transcriptsFailed: 0 };
  // Penghapusan menyebut himpunan id EKSPLISIT, bukan `where` lagi: tak ada baris yang boleh
  // terhapus tanpa kuncinya dikenal. Crash di tengah menyisakan potongan yang sudah selesai, satu
  // potongan berkas yatim, dan sisa baris yang tinggal di-purge ulang — purge idempoten.
  for (let i = 0; i < doomed.length; i += PURGE_BATCH) {
    const batch = doomed.slice(i, i + PURGE_BATCH);
    const { count } = await prisma.sessionHistory.deleteMany({ where: { id: { in: batch.map((d) => d.id) } } });
    report.purged += count;
    for (const d of batch) {
      if (!d.transcriptKey) continue;
      try { await deleteTranscript(d.transcriptKey); report.transcriptsDeleted++; }
      catch { report.transcriptsFailed++; }  // yatim yang dipungut reconcileTranscripts nanti
    }
  }
  return report;
}

// Tenggang sapuan. `saveTranscript` menulis berkas SEBELUM `finishSession` menulis
// `transcriptKey`-nya, jadi selalu ada jendela berisi berkas hidup yang belum dirujuk baris mana
// pun; menyapu tanpa tenggang akan menghancurkannya — cacat yang sama dengan yang ADR-0126
// perbaiki, dilahirkan kembali oleh perbaikannya sendiri. Satu jam jauh melampaui jendela nyata.
export const TRANSCRIPT_GC_GRACE_MS = 60 * 60_000;

// SPEC-845 · ADR-0126 · mark & sweep dua arah antara tabel dan direktori transkrip. Manifesnya
// kolom `transcriptKey` itu sendiri — tak ada tabel, kolom, atau direktori staging baru (cermin
// `.trash` worktree ADR-0116: isinya sampah menurut konstruksi). Dipanggil dari sweep retensi,
// bukan timer sendiri (ADR-0024).
export async function reconcileTranscripts(
  opts: { graceMs?: number; dryRun?: boolean } = {},
): Promise<{ orphans: number; dangling: number; failed: number }> {
  const rows = await prisma.sessionHistory.findMany({
    where: { transcriptKey: { not: null } }, select: { id: true, transcriptKey: true },
  });
  const referenced = new Set(rows.map((r) => r.transcriptKey!));
  const onDisk = await listTranscripts();
  const present = new Set(onDisk.map((f) => f.key));
  const cutoff = Date.now() - (opts.graceMs ?? TRANSCRIPT_GC_GRACE_MS);
  const report = { orphans: 0, dangling: 0, failed: 0 };

  for (const f of onDisk) {
    if (referenced.has(f.key) || f.mtimeMs > cutoff) continue;
    if (opts.dryRun) { report.orphans++; continue; }
    try { await deleteTranscript(f.key); report.orphans++; }
    catch { report.failed++; }
  }
  // Arah sebaliknya: baris yang menunjuk berkas hilang. Tanpa ini `hasTranscript` tetap `true`
  // sementara endpoint transkripnya 404 — persis gejala yang dilaporkan SPEC-845.
  for (const r of rows) {
    if (present.has(r.transcriptKey!)) continue;
    if (opts.dryRun) { report.dangling++; continue; }
    try {
      await prisma.sessionHistory.update({
        where: { id: r.id }, data: { transcriptKey: null, transcriptBytes: null },
      });
      report.dangling++;
    } catch { report.failed++; }
  }
  return report;
}

// tmux bisa mati di luar hanoman (kill-server, reboot). Tanpa ini, baris tanpa pane akan selamanya
// terbaca "berjalan". Dipanggil sekali saat boot — cermin backfillFeed saat hub boot (ADR-0067).
// SPEC-844 · ADR-0125 · barisnya ditandai `reconciled`: `exitCode` null DI SINI berarti "hasil tak
// diketahui", sementara `exitCode` null di jalur `finishSession` berarti "agen masih hidup saat
// ditutup" — dua keadaan yang dulu tak terbedakan dan sama-sama dirender hijau "selesai".
export async function reconcileHistory(liveSessionIds: string[]): Promise<number> {
  const open = await prisma.sessionHistory.findMany({
    where: { endedAt: null }, select: { id: true, sessionId: true, updatedAt: true },
  });
  const live = new Set(liveSessionIds);
  // Satu stempel untuk seluruh sapuan: semua baris yang ditemukan mati oleh boot yang sama memang
  // ditemukan pada saat yang sama.
  const at = new Date();
  let closed = 0;
  for (const r of open) {
    if (live.has(r.sessionId)) continue;
    // `updatedAt` = kapan baris ini TERAKHIR disentuh, dan service ini hanya menulis saat lahir &
    // tutup — jadi untuk baris berjalan ia sama dengan waktu lahirnya. Ia dipakai apa adanya
    // sebagai batas BAWAH ("terakhir diketahui hidup"), `reconciledAt` batas atasnya; memindahkan
    // `endedAt` ke `at` akan mengarang klaim bahwa sesinya hidup selama seluruh downtime. UI tak
    // merender durasi baris ini sama sekali (SPEC-844).
    await prisma.sessionHistory.update({
      where: { id: r.id },
      data: { endedAt: r.updatedAt, endedReason: RECONCILED, reconciledAt: at },
    });
    closed++;
  }
  return closed;
}

// ADR-0169 · specId dari baris yang baru saja direkonsiliasi PADA SAPUAN BOOT INI — himpunan
// kandidat auto-resume. `cutoff` = waktu tepat SEBELUM reconcileHistory() dipanggil;
// reconcileHistory menstempel SATU `reconciledAt` untuk seluruh sapuannya (lihat komentar di
// atas), jadi `reconciledAt >= cutoff` mengambil persis sapuan itu, bukan reconcile lama.
export async function reconciledSpecIdsSince(cutoff: Date): Promise<string[]> {
  const rows = await prisma.sessionHistory.findMany({
    where: { endedReason: RECONCILED, reconciledAt: { gte: cutoff }, specId: { not: null } },
    select: { specId: true },
    distinct: ["specId"],
  });
  return rows.map((r) => r.specId!);
}

// S4c · runtime SAAT LAHIR sesi yang direkonsiliasi, per spec (baris terbaru pada sapuan ini).
// Auto-resume (ADR-0169) melanjutkan sesi yang SAMA (ADR-0084): agen/model/effort-nya ikut, bukan
// Setting global — sesi codex tak boleh lanjut sebagai claude. Nilai null tak diteruskan.
// ADR-0234 · `accountId` ikut: resume melanjutkan sesi dengan akun runtime yang SAMA.
export type SessionRuntime = { agent: "claude" | "codex" | "antigravity"; model?: string; effort?: string; accountId?: string };
export async function reconciledRuntimesSince(cutoff: Date): Promise<Map<string, SessionRuntime>> {
  const rows = await prisma.sessionHistory.findMany({
    where: { endedReason: RECONCILED, reconciledAt: { gte: cutoff }, specId: { not: null } },
    select: { specId: true, agent: true, model: true, effort: true, accountId: true },
    orderBy: { startedAt: "desc" },
  });
  const out = new Map<string, SessionRuntime>();
  for (const r of rows) {
    if (out.has(r.specId!)) continue;
    out.set(r.specId!, {
      // `agent` kolom String — nilai asing jatuh ke claude, cermin pembacaan @hanoman_agent (pty.ts).
      agent: r.agent === "antigravity" ? "antigravity" : r.agent === "codex" ? "codex" : "claude",
      ...(r.model ? { model: r.model } : {}), ...(r.effort ? { effort: r.effort } : {}),
      ...(r.accountId ? { accountId: r.accountId } : {}),
    });
  }
  return out;
}

// ADR-0235 · sesi BEBAS (tanpa backlog) yang baru direkonsiliasi pada sapuan boot ini — kandidat
// auto-resume lewat saklar `autoResumeSessions`. Hanya kelas yang punya arti dibuka lagi:
// terminal agen, terminal agen ber-worktree (`term-*`), shell mentah, dan sesi project-level
// (reverse/prd/scaffold/breakdown). Sengaja DI LUAR: `lead` (mesin lead sendiri, ADR-0228), `telegram`
// (gateway), `vps` (sesi ssh), dan sesi `worktree` konflik (`merge-*`, dibuat dari aksi manusia).
// Baris terbaru per `sessionId` (id bebas bisa berulang pada flow deterministik).
const FREE_FLOW_KINDS = new Set(["reverse", "prd", "scaffold", "breakdown"]);
export type FreeSessionCandidate = {
  sessionId: string; projectId: string; kind: string; flow: string | null; agent: "claude" | "codex" | "antigravity";
  model?: string; effort?: string; accountId?: string; branch?: string; cwd: string; agentSessionId?: string;
};
export async function reconciledFreeSessionsSince(cutoff: Date): Promise<FreeSessionCandidate[]> {
  const rows = await prisma.sessionHistory.findMany({
    where: { endedReason: RECONCILED, reconciledAt: { gte: cutoff }, specId: null },
    orderBy: { startedAt: "desc" },
  });
  const seen = new Set<string>();
  const out: FreeSessionCandidate[] = [];
  for (const r of rows) {
    if (seen.has(r.sessionId)) continue;
    seen.add(r.sessionId);
    const eligible = r.kind === "terminal" || r.kind === "shell" || FREE_FLOW_KINDS.has(r.kind)
      || (r.kind === "worktree" && r.sessionId.startsWith("term-"));
    if (!eligible) continue;
    out.push({
      sessionId: r.sessionId, projectId: r.projectId, kind: r.kind, flow: r.flow,
      agent: r.agent === "antigravity" ? "antigravity" : r.agent === "codex" ? "codex" : "claude",
      ...(r.model ? { model: r.model } : {}), ...(r.effort ? { effort: r.effort } : {}),
      ...(r.accountId ? { accountId: r.accountId } : {}), ...(r.branch ? { branch: r.branch } : {}),
      cwd: r.cwd, ...(r.agentSessionId ? { agentSessionId: r.agentSessionId } : {}),
    });
  }
  return out.reverse();   // urutan lahir: yang tertua dibuka lebih dulu
}

// Dipanggil server.ts sebelum request pertama. Hook fire-and-forget di pty menelan error, jadi
// promise yang gagal di sini tak boleh menggantung sebagai unhandled rejection.
export function installSessionHistory(): void {
  registerSessionHooks({
    onBirth: (b) => { void beginSession(b).catch((e) => console.error("riwayat sesi (lahir):", e)); },
    onDeath: (d) => { void finishSession(d).catch((e) => console.error("riwayat sesi (tutup):", e)); },
  });
}
