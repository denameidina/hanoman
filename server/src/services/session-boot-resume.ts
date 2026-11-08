// ADR-0169 · auto-resume sesi backlog yang tadinya berjalan lalu terputus paksa (reboot OS,
// tmux/proses crash, tmux dibunuh manual). Dipanggil SEKALI saat boot, sesudah reconcileHistory()
// menutup baris yang panenya lenyap. Jalur peluncurannya PERSIS startSpecSession (ADR-0084,
// keadaan `resume`) — tak ada mekanisme baru, hanya pemicunya yang jadi otomatis.
import { existsSync } from "node:fs";
import type { Spec } from "@prisma/client";
import { flowForSource } from "@hanoman/shared";
import { prisma } from "../db";
import {
  reconciledFreeSessionsSince, reconciledRuntimesSince, reconciledSpecIdsSince,
  type FreeSessionCandidate, type SessionRuntime,
} from "./session-history";
import { startSpecSession, type StartSpecResult } from "./session-launch";
import { createOperatorSession } from "./session-launch-gate";
import { LaunchAdmissionError } from "./session-admission";
import { recordFailure, recordFreeResumeIssue } from "./notifications";
import { accountExists } from "./runtime-accounts/registry";
import { resolveRepoDir } from "./local-binding";
import { phaseFilePath, decisionFilePath } from "./session-phases";
import { shellBin } from "./pty";

export type ResumeDeps = {
  // S4c · `runtime` = agen/model/effort sesi asal (SessionHistory); absen → default Setting global.
  startSpec: (spec: Spec, runtime?: SessionRuntime) => Promise<StartSpecResult>;
  recordFail: (specId: string, title: string, projectId: string | null, reason: string) => Promise<void>;
  // ADR-0170 · amandemen ADR-0169 keputusan #4: kandidat yang ditolak gerbang kapasitas/beban
  // host dicatat TERPISAH dari kegagalan sungguhan (worktree rusak dst) — operator melanjutkannya
  // manual lewat tombol "Lanjutkan" yang sudah ada (ADR-0084), bukan retry otomatis.
  recordDeferred: (specId: string, title: string, projectId: string | null, reason: string) => Promise<void>;
  // ADR-0235 · sesi BEBAS (tanpa backlog). Opsional supaya pemanggil/test lama yang hanya mengurus
  // backlog tak berubah; `prodDeps` mengisinya.
  startFree?: (c: FreeSessionCandidate) => Promise<void>;
  recordFreeIssue?: (sessionId: string, title: string, projectId: string | null, reason: string) => Promise<void>;
};

// ADR-0235 · membuka lagi sesi bebas dengan id, cwd, agen/model/effort/akun yang SAMA. claude memulihkan
// percakapannya (`--resume <uuid>`); codex/antigravity tak punya padanan terverifikasi → agen baru di
// cwd yang sama. Shell mentah dibuka kosong di cwd-nya. Sesi project-level dilanjutkan HANYA bila
// percakapan claude-nya tercatat (prompt aslinya tak disimpan, jadi tanpa `--resume` ia agen kosong).
export const prodFreeStart = async (c: FreeSessionCandidate): Promise<void> => {
  if (!existsSync(c.cwd)) throw new Error(`direktori ${c.cwd} sudah tidak ada`);
  if (c.kind === "shell") {
    await createOperatorSession(c.projectId, c.cwd, { id: c.sessionId, command: [shellBin()] });
    return;
  }
  if (c.accountId && !accountExists(c.accountId))
    throw new Error(`akun runtime ${c.accountId} sudah dihapus — buka sesi baru dan pilih akun lain`);
  const base = {
    id: c.sessionId, agent: c.agent, model: c.model, effort: c.effort, accountId: c.accountId,
    ...(c.branch ? { branch: c.branch } : {}),
    ...(c.agentSessionId ? { agentSessionId: c.agentSessionId, resumeAgentSession: true } : {}),
  };
  if (c.kind === "terminal" || c.kind === "worktree") {
    await createOperatorSession(c.projectId, c.cwd, base, { exempt: false });
    return;
  }
  // reverse / prd / scaffold / breakdown
  if (c.agent !== "claude" || !c.agentSessionId)
    throw new Error("percakapan agennya tak tercatat — mulai ulang dari layar project");
  const repoDir = await resolveRepoDir(c.projectId);
  if (!repoDir) throw new Error("project belum di-bind ke checkout lokal");
  await createOperatorSession(c.projectId, c.cwd, {
    ...base, flow: c.flow as "reverse" | "prd" | "scaffold" | "breakdown",
    phaseFile: phaseFilePath(repoDir, c.sessionId), decisionFile: decisionFilePath(repoDir, c.sessionId),
  }, { exempt: false });
};

// ADR-0234 · resume memakai akun yang SAMA dengan saat sesi lahir. Akun itu sudah dihapus → gagal dengan
// alasan (operator melanjutkan manual & memilih akun), bukan diam-diam pindah ke akun lain.
export const prodResumeStart: ResumeDeps["startSpec"] = async (spec, runtime) => {
  if (runtime?.accountId && !accountExists(runtime.accountId))
    throw new Error(`akun runtime ${runtime.accountId} sudah dihapus — lanjutkan manual dan pilih akun lain`);
  return startSpecSession(spec, { flow: flowForSource(spec.source), ...(runtime ?? {}) });
};

const prodDeps: ResumeDeps = {
  // ADR-0170 · mengamandemen ADR-0169 keputusan #4: `bypassCapacity` DICABUT. Auto-resume kini
  // tunduk cap/beban host seperti "Lanjutkan" manual — mesin 8 GB operator sudah dua kali kernel
  // panic akibat batch sesi paralel tepat SAAT boot (memori mac-mini-8gb-panic-agen-paralel),
  // titik waktu paling rawan menumpuk kandidat resume. Gerbang dependency ADR-0093 tak berubah.
  startSpec: prodResumeStart,
  recordFail: recordFailure,
  recordDeferred: recordFailure,
  startFree: prodFreeStart,
  recordFreeIssue: recordFreeResumeIssue,
};

export type ResumeReport = { resumed: string[]; failed: string[]; deferred: string[] };

export async function resumeReconciledSessions(cutoff: Date, deps: ResumeDeps = prodDeps): Promise<ResumeReport> {
  const report: ResumeReport = { resumed: [], failed: [], deferred: [] };
  await resumeSpecs(cutoff, deps, report);
  await resumeFree(cutoff, deps, report);
  return report;
}

async function resumeFree(cutoff: Date, deps: ResumeDeps, report: ResumeReport): Promise<void> {
  if (!deps.startFree) return;
  const candidates = await reconciledFreeSessionsSince(cutoff);
  const note = deps.recordFreeIssue ?? (async () => {});
  // Berurutan, alasan sama dengan backlog (ADR-0169 #3): worktree/git & cap dibaca item berikutnya.
  for (const c of candidates) {
    const title = `sesi ${c.sessionId}`;
    try {
      await deps.startFree(c);
      report.resumed.push(c.sessionId);
    } catch (e) {
      if (e instanceof LaunchAdmissionError) {
        await note(c.sessionId, title, c.projectId,
          `ditunda — cap/beban host penuh saat boot (${e.kind}). Buka lagi manual saat slot kosong.`);
        report.deferred.push(c.sessionId);
        continue;
      }
      await note(c.sessionId, title, c.projectId,
        `gagal dilanjutkan otomatis — ${e instanceof Error ? e.message : String(e)}`);
      report.failed.push(c.sessionId);
    }
  }
}

async function resumeSpecs(cutoff: Date, deps: ResumeDeps, report: ResumeReport): Promise<void> {
  const specIds = await reconciledSpecIdsSince(cutoff);
  if (!specIds.length) return;
  // stage "done" · item sudah selesai sebelum reboot, tak perlu dilanjutkan meski baris
  // riwayatnya kena reconcile (mis. sesi ditutup tepat saat mesin mati).
  const specs = await prisma.spec.findMany({ where: { id: { in: specIds }, stage: { not: "done" } } });
  const runtimes = await reconciledRuntimesSince(cutoff);
  // Berurutan — bukan Promise.all: operasi worktree/git antar item tak boleh saling tabrak
  // (rebuild worktree dari headSha, dsb), dan setiap item yang berhasil lahir mengisi cap yang
  // dibaca item berikutnya — urutan itulah yang membuat resume "bertahap" tanpa antrean baru.
  for (const spec of specs) {
    try {
      await deps.startSpec(spec, runtimes.get(spec.id));
      report.resumed.push(spec.id);
    } catch (e) {
      if (e instanceof LaunchAdmissionError) {
        await deps.recordDeferred(spec.id, spec.title, spec.projectId,
          `ditunda — cap/beban host penuh saat boot (${e.kind}). Lanjutkan manual saat slot kosong.`);
        report.deferred.push(spec.id);
        continue;
      }
      const reason = e instanceof Error ? e.message : String(e);
      await deps.recordFail(spec.id, spec.title, spec.projectId, `gagal dilanjutkan otomatis — ${reason}`);
      report.failed.push(spec.id);
    }
  }
}
