import { spawn, type IPty } from "node-pty";
import { execFile, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, resolve as resolvePath } from "node:path";
import { tmpdir } from "node:os";
import {
  goalOneLine, goalChunks, agentFlags, agentEnvironment, ANTIGRAVITY_ENV_KEYS, codexGoalScript, ensureSpawnHelper, spawnWithHelperRecovery,
  renderAgentsJson, agentDelegationClause, textAsk, materializeCodexAgents, materializeAntigravityAgents, cleanupAntigravityAgents, writeReadOnlyHook, withPhaseDelegation,
  writeSubagentStatusline, agentContractOf, type AgentContractFile, type AgentDef, type Flow, type Agent, type AskVia,
} from "@hanoman/runner";
import {
  BUILTIN_AGENTS, SESSION_NAME_MAX, coerceCodexEffort, isPhaseAgentName, isTerminalResponse, resolveChoices, type SessionKind,
} from "@hanoman/shared";
import {
  enrichPhases, readPhases, readPhasesAsync, sessionComplete, sessionCompleteAsync, trackDoneSeen, type Phase, type PhaseInvocation,
} from "./session-phases";
import { sessionIdForSpec } from "./session-id";
import { claudeConversationExists } from "./claude-conversation";
import { createAntigravityEnvBootstrap, cleanupAntigravityEnvBootstrap } from "./antigravity-env-bootstrap";
import { antigravityBin } from "./antigravity-runtime";
import { cleanupInjectedSkills, injectGlobalSkills } from "./skill-inject";
import { ensureAntigravityTrust } from "./antigravity-trust";
import { skillsHome } from "./skill-library";
import { dropSessionUploads } from "./uploads";
import {
  answerChoiceDialog, answerMultiSelectDialog, answerNotesDialog, readDialogScreen, submitReview,
  type PaneIO,
} from "./tui-dialog";
import { effectiveStr, suppressedInheritKeys } from "../config";
import { controlHost, loadIngressPolicy } from "./ingress-policy";
import { sessionEventToken } from "./session-event-token";
import { assertAntigravityLaunch, RuntimeLaunchError, sandboxCommand } from "./session-sandbox";
import { sessionEventDir } from "./session-event-spool";
import { noteHumanInput } from "./lead/human-input";
import { agentDefinitionHash, resolveDbUrl } from "@hanoman/runner";
export { sessionEventDir } from "./session-event-spool";

// Sesi hidup di dalam tmux server, bukan di proses API (ADR-0016). Restart `pnpm dev`
// tidak lagi membunuh claude yang sedang bekerja, dan refresh browser hanya menyambung
// ulang klien. Yang dipegang proses ini cuma klien `tmux attach` di atas node-pty.
//
// Socket sendiri (`-L`) memisahkan hanoman dari tmux milik pengguna — `killAll` di test
// tidak boleh menyentuh sesi kerja siapa pun. `-f /dev/null` membuang ~/.tmux.conf yang
// bisa menyalakan status bar atau mengubah prefix, dan merusak TUI claude.
const socket = () => effectiveStr("HANOMAN_TMUX_SOCKET") ?? "hanoman";
const PREFIX = "hanoman-";

// Cukup untuk mengembalikan satu layar penuh plus riwayat, tanpa menahan memori tak
// terbatas untuk sesi yang menyala berhari-hari.
export const MAX_SCROLLBACK = 256 * 1024;
// SPEC-812 · `(scrollback + d).slice(-MAX)` meratakan cons-string, jadi memotong tiap chunk
// membayar salinan ±512 KB per chunk 1 KB — terukur 178 µs/chunk = 210 ms CPU per 10 dtk per pane,
// dan justru saat keluaran deras. Slack membuat pemotongan itu satu kali per slack, bukan per
// chunk; yang dibeli batas atas memori sedikit lebih longgar, dan itu tetap BERBATAS.
export const SCROLLBACK_SLACK = 64 * 1024;
const POLL_MS = 500;

// SPEC-196 · marker keputusan (.worktrees/.decisions/<id>) yang terisi = sesi PERNAH minta masukan
// manusia. SPEC-903 · ADR-0143 · itu sinyal masuk, bukan keadaan: `listSessions` menambahkan gerbang
// `paneQuiet` di atasnya, dan `scanDecisions` memakai fungsi ini hanya untuk MENDEDUP episode —
// yang memutuskan kapan menotifikasi adalah bit turunan yang sama dengan pil terminal.
// statSync gagal (berkas belum ada) → false.
export const markerFilled = (f: string): boolean => {
  try { return statSync(f).size > 0; } catch { return false; }
};
// SPEC-1267 · kembaran asinkron untuk jalur periodik (scan keputusan tiap 3 dtk).
export const markerFilledAsync = async (f: string): Promise<boolean> => {
  try { return (await stat(f)).size > 0; } catch { return false; }
};

// SPEC-903 · ADR-0143 · dua penulis marker dari sisi server, dan hanya dua: rantai lead yang tuntas
// (SPEC-452) dan jawaban dialog yang mendarat lewat route (SPEC-899). Keduanya bukti POSITIF manusia
// sudah menjawab — kembaran `UserPromptSubmit` untuk jalur yang tak pernah dilihat hook agen.
// Gerbang `paneQuiet` di bawah TIDAK boleh memanggilnya: hook Notification claude mengisi marker
// sekali per dialog dan tak pernah menembak lagi (terukur 0 B selama 120 dtk dengan dialog masih
// terbuka), jadi menghapusnya karena pane kebetulan berisik menghilangkan pertanyaan itu permanen.
export const clearMarker = (f: string): void => {
  try { writeFileSync(f, ""); } catch { /* marker lenyap = sudah kosong */ }
};

// SPEC-903 · ADR-0143 · "menunggu manusia" adalah keadaan TURUNAN, bukan latch. Marker tetap sinyal
// masuk yang durable, tapi membacanya digerbangi: pane yang masih mengeluarkan sesuatu berarti agen
// sedang bekerja, bukan menunggu. Sumbernya `#{window_activity}` yang ikut di FMT, jadi nol invokasi
// tmux tambahan (pola `#{alternate_on}`, SPEC-863).
//
// Ambangnya diukur (audit SPEC-903 §3.1): pane claude yang bekerja punya `window_activity == now`
// pada 22/22 sampel 1 Hz — timer giliran berdetak tiap detik — sementara pane yang diam di prompt
// beku 317 dtk. 3 dtk = 3× margin di atas jeda keluaran terukur (≤ 1 dtk) dan di atas lag
// pembulatan detik tmux (≤ 1 dtk).
export const PANE_QUIET_MS = 3_000;

// `activityAt` = detik epoch `#{window_activity}`. Nol/NaN = tmux tak menjawabnya (versi lama,
// format kosong) → dibaca sebagai diam: ragu selalu berarti pil TETAP menyala, karena pil yang
// padam saat ada pertanyaan sungguhan membuat manusia kehilangan pertanyaannya.
export const paneQuiet = (activityAt: number, now: number = Date.now()): boolean =>
  !(activityAt > 0) || now - activityAt * 1000 >= PANE_QUIET_MS;

// Keluaran pane yang melewati onset marker lebih dari ini (detik) = agen sudah lanjut bekerja sesudah
// episode itu; Notification berikutnya mencap ulang onset (hook), jadi episode baru tetap terbaca.
export const MARKER_STALE_SLACK_S = 10;

// SPEC-898 · ADR-0141 · isi marker = detik epoch ONSET episode menunggu (ditulis sekali oleh hook,
// lihat runner/src/settings.ts). Marker sesi yang lahir sebelum ADR-0141 berisi "waiting" — tak bisa
// diparse, dan 0 di sana adalah jawaban yang benar: markernya sendiri tak tahu sejak kapan.
// Berkasnya dibaca HANYA untuk marker yang sudah terbukti terisi, jadi sesi yang tak menunggu
// membayar nol I/O tambahan.
const markerOnset = (f: string): number => {
  let raw: string;
  try { raw = readFileSync(f, "utf8"); } catch { return 0; }
  const secs = Number(raw.trim());
  return Number.isInteger(secs) && secs > 0 ? secs : 0;
};

// SPEC-903 · ADR-0143 · awal episode menunggu yang SEDANG berlangsung. Dengan `decision` menjadi
// turunan, satu episode marker bisa memuat beberapa episode menunggu (dijawab di TUI → agen bekerja
// 20 menit → diam lagi); onset di marker hanya menandai yang pertama, dan `decisionAt` yang tetap
// menunjuk ke sana melaporkan "menunggu 20 menit" untuk tunggu yang baru berumur semenit —
// PET_URGENT_MS menjerit palsu. Detik terakhir pane mengeluarkan sesuatu ADALAH awal episode yang
// sekarang. `max`, bukan "pakai aktivitas saja", supaya kasus langka hook-menembak-sesudah-keluaran-
// terakhir tetap memberi angka yang lebih benar.
// Marker usang = onset jauh lebih tua dari keluaran terakhir pane: agen menjawab-lalu-bekerja-lagi dan
// diamnya pane kini berarti idle/selesai. Tanpa ini pil menyala saat agen selesai. Onset tak terbaca
// (0 / "waiting" pra-ADR-0141) atau activityAt tak diketahui → true (fail-open, ADR-0143 §3.4).
export const markerCurrent = (f: string, activityAt: number): boolean => {
  const onset = markerOnset(f);
  return onset === 0 || !(activityAt > 0) || activityAt <= onset + MARKER_STALE_SLACK_S;
};

export const decisionOnset = (f: string, activityAt: number): string | undefined => {
  const secs = Math.max(markerOnset(f), activityAt > 0 ? Math.floor(activityAt) : 0);
  return secs > 0 ? new Date(secs * 1000).toISOString() : undefined;
};

export type Frame =
  | { t: "data"; d: string }
  | { t: "exit"; code: number }
  // SPEC-433 · `complete` = verdict, bukan daftar nama: seluruh fase pipeline sudah tercatat DAN
  // plan spec-nya tak menyisakan `- [ ]` (ADR-0029). Terminal tak punya sumber lain untuk
  // "selesai" — `exited` hanya berarti prosesnya mati, dan TUI agen tak pernah mati sendiri.
  | { t: "phase"; phases: Phase[]; complete: boolean }
  // SPEC-863 · ADR-0133 · alternate screen PANE. Ia tak bisa diturunkan dari aliran byte: tmux
  // mengemulasi terminal pane, jadi `\x1b[?1049h/l` milik program di dalamnya tak pernah
  // diteruskan ke klien luar — yang sampai ke sana hanya `smcup` milik klien tmux sendiri, di
  // byte pertama dan tanpa pasangan `l` selama sambungan hidup. Satu-satunya yang tahu adalah
  // tmux, lewat `#{alternate_on}`.
  | { t: "alt"; on: boolean };
// Sengaja bukan `WebSocket`: service ini tidak boleh tahu soal transport, dan test
// menyuntikkan perekam frame biasa.
export type Client = { send(msg: string): void; close(): void };

export type SessionInfo = {
  id: string; projectId: string; specId?: string; flow?: Flow; cwd: string; exited: boolean;
  // SPEC-402 · kode keluar pane MATI (`#{pane_dead_status}`); undefined selama pane hidup. Tanpa ini
  // UI cuma punya `exited` dan melabeli agen yang dihentikan di tengah kerja (mis. di-SIGTERM
  // `pkill -f` sesi tetangga → 143) sebagai "Selesai" hijau — persis keluhan SPEC-402.
  exitCode?: number;
  branch?: string; decision: boolean;
  // SPEC-898 · ADR-0141 · ISO onset episode "menunggu manusia". SPEC-903 · ADR-0143 · onsetnya kini
  // yang lebih baru antara stempel di marker dan keluaran terakhir pane — awal episode yang SEDANG
  // berlangsung, bukan episode marker yang bisa jauh lebih tua. Ada HANYA saat `decision` true.
  decisionAt?: string;
  // SPEC-338 · ADR-0074 · mesin sesi. Sesi lama (tanpa opsi tmux ini) dibaca sebagai "claude".
  agent: Agent;
  // ADR-0164 · model/effort orchestrator (argv saat lahir) + penanda sesi diorkestrasi. Absen untuk
  // sesi lama; `orchestrated` hanya ikut DTO bila true.
  model?: string; effort?: string; orchestrated?: boolean;
  /** Nama kustom yang diberi operator (rename). Absen = UI memakai label turunan (spec/flow/project). */
  name?: string;
  /** ADR-0234 · akun runtime sesi. Absen = akun bawaan (atau sesi lama). */
  accountId?: string;
};
export type Pane = SessionInfo & {
  // ADR-0161: metadata tmux internal; klasifikasi tidak mengubah hitungan semua pane hidup.
  launchClass?: "agent" | "terminal";
  code: number; phaseFile?: string; decisionFile?: string;
  // SPEC-863 · `#{alternate_on}` pane — TUI layar penuh (vim) 1, shell dan TUI agen 0.
  altScreen: boolean;
  // SPEC-903 · `#{window_activity}` — detik epoch keluaran TERAKHIR pane. Setiap sesi hanoman satu
  // window satu pane, jadi ini aktivitas pane. NaN bila tmux tak menjawabnya (versi lama).
  activityAt: number;
  // SPEC-919 · `#{session_created}` — detik epoch saat sesi tmux dibuat, yaitu awal sesi hanoman
  // ini. Nol bila tmux tak menjawabnya. SENGAJA di luar `SessionInfo`, cermin `activityAt`/
  // `eventHook`: ia bahan presence, bukan bagian DTO yang disiarkan ke dashboard.
  startedAt: number;
  // SPEC-909 · `@hanoman_event_hook` — sesi ini lahir dengan hook pengirim event. Sesi tanpa
  // penanda ini lahir sebelum pembaruan dan tak akan dijawab lead (engine menotifikasinya sekali).
  // SENGAJA di luar `SessionInfo`: ia detail internal, bukan bagian DTO yang disiarkan/disync.
  eventHook: boolean;
  agentRoster?: SessionAgentMeta[];
  // M-2 · ADR-0164 · nama fase yang SUDAH `done`/`skipped` saat sesi LAHIR (dicatat createSession
  // dari berkas fase) — dipakai `enrichPhases` supaya fase itu tak pernah dilabeli ⚠ "missing"
  // hanya karena tak ada invocation SESUDAH lahir. Opsi tmux, bukan memori proses: bertahan lintas
  // restart server sama seperti opsi lain (pola @hanoman_agent, SPEC-338), pty tetap nol dependensi DB.
  doneAtBirth?: string[];
  // SPEC-1218 · AC-C2 · `#{pane_width}`/`#{pane_height}` — geometri untuk frame `geometry` stream
  // relay (`paneGeometry`). Undefined bila tmux tak menjawabnya (versi lama).
  width?: number;
  height?: number;
};
// ADR-0234 · akun runtime yang dipakai sebuah sesi (diisi resolver layanan akun).
export type SessionAccount = { id: string; env: Record<string, string>; unset: string[] };
export type SessionAgentMeta = {
  id?: string; name: string; model?: string; timeoutSeconds?: number; definitionHash?: string;
  // ADR-0164 · agen fase membawa nama fasenya; effort = nilai efektif saat lahir (sudah dikoersi).
  phase?: string; effort?: string;
};

// Satu attachment per sesi: satu klien tmux melayani semua WebSocket yang menonton.
// `lastPhases` menahan JSON fase terakhir yang disiarkan — frame lahir hanya saat berubah.
// `lastAlt` melakukan hal yang sama untuk alternate screen pane (SPEC-863).
// `pending` menahan keluaran yang belum disiarkan (SPEC-812) — lihat flushOutput.
type Attachment = {
  pty: IPty; scrollback: string; clients: Set<Client>; lastPhases: string;
  lastAlt?: boolean;
  pending: string; flushTimer?: NodeJS.Timeout;
};
const attached = new Map<string, Attachment>();

// ADR-0164 · status live agen fase per sesi. Diisi route session-events & route WS terminal (yang
// membaca DB); pty sendiri tak pernah menyentuh DB (ADR-0094 §7).
const phaseInvocations = new Map<string, PhaseInvocation[]>();

// ADR-0164 · kapan server PERTAMA melihat tiap fase `done` — bahan tenggang bukti `enrichPhases`.
// Audit R3: dulu disimpan per ATTACHMENT, jadi reconnect dashboard dan restart server memulai ulang
// tenggang 60 dtk. Kini satu peta per SESI di level modul, dicerminkan ke opsi tmux sesi (pola
// `@hanoman_done_at_birth`) supaya tahan restart — pty tetap nol dependensi DB. Opsi mati bersama
// sesi tmux-nya; peta modul dibuang di `killSession`/`end` dan saat sesi dilahirkan ulang.
const PHASE_DONE_SEEN_OPT = "@hanoman_phase_done_seen";
const phaseDoneSeen = new Map<string, Map<string, number>>();

function doneSeenOf(id: string): Map<string, number> {
  const known = phaseDoneSeen.get(id);
  if (known) return known;
  const seen = new Map<string, number>();
  try {
    const raw = tmux("show-options", "-v", "-q", "-t", name(id), PHASE_DONE_SEEN_OPT).trim();
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      for (const [phase, at] of Object.entries(parsed))
        if (typeof at === "number" && Number.isFinite(at)) seen.set(phase, at);
  } catch { /* opsi tak terbaca = belum pernah terlihat; paling buruk tenggangnya mulai sekarang */ }
  phaseDoneSeen.set(id, seen);
  return seen;
}

/** Catat fase `done` yang baru terlihat untuk sesi `id`; cerminkan ke tmux hanya bila berubah. */
export function trackPhaseDoneSeen(id: string, phases: Phase[], now: number): Map<string, number> {
  const seen = doneSeenOf(id);
  const before = JSON.stringify([...seen]);
  trackDoneSeen(phases, seen, now);
  if (JSON.stringify([...seen]) !== before) {
    // Asinkron: dipanggil dari loop poll 500 ms (lihat `tmuxAsync`). Gagal = hanya tak tahan restart.
    void tmuxAsync("set-option", "-t", name(id), PHASE_DONE_SEEN_OPT, JSON.stringify(Object.fromEntries(seen)))
      .catch(() => {});
  }
  return seen;
}

/** Test: simulasikan restart server (peta modul hilang, opsi tmux tetap). */
export const _forgetPhaseDoneSeen = (id: string): void => { phaseDoneSeen.delete(id); };

/** Frame fase satu pane: berkas fase diperkaya roster agen fase + invocation. Tanpa agen fase → apa adanya. */
function phaseView(p: Pane, phases: Phase[]): Phase[] {
  const roster = (p.agentRoster ?? []).flatMap((r) =>
    r.phase ? [{ name: r.name, phase: r.phase, model: r.model, effort: r.effort }] : []);
  if (!roster.length) return phases;
  const now = Date.now();
  // I-1/M-2 · ADR-0164 · `startedAt` tmux dalam detik epoch; `enrichPhases` menerima ms.
  return enrichPhases(
    phases, roster, phaseInvocations.get(p.id) ?? [], trackPhaseDoneSeen(p.id, phases, now), now,
    p.startedAt * 1000, new Set(p.doneAtBirth ?? []), p.agent,
  );
}

// Variabel yang sama yang dipakai runner/src/claude-cli.ts.
const claudeBin = () => effectiveStr("HANOMAN_CLAUDE_BIN") ?? "claude";
// SPEC-236 · shell untuk "terminal biasa" non-claude. HANOMAN_SHELL menang (dipakai test),
// lalu $SHELL operator, lalu /bin/bash. Diserahkan ke createSession({command:[shellBin()]}) —
// cabang argv mentah yang sama dipakai Console VPS (ADR-0042).
export const shellBin = (): string => effectiveStr("HANOMAN_SHELL") ?? process.env.SHELL ?? "/bin/bash";
// SPEC-338 · ADR-0074 · cermin HANOMAN_CLAUDE_BIN untuk Codex CLI.
const codexBin = () => effectiveStr("HANOMAN_CODEX_BIN") ?? "codex";
// ADR-0234 · diekspor: perintah login & probe status akun memakai biner yang sama dengan sesi.
export const agentBin = (agent: Agent): string => {
  if (agent === "antigravity") return antigravityBin();
  return agent === "codex" ? codexBin() : claudeBin();
};

// Claude CLI menolak `--dangerously-skip-permissions` saat uid 0 ("cannot be used with root/sudo
// privileges for security reasons") dan langsung `process.exit(1)` — sesi lahir lalu MATI seketika.
// Ini tersisa untuk local/test legacy; production sejak SPEC-761 menolak service uid 0.
// Gerbangnya di CLI punya jalan keluar resmi: `IS_SANDBOX=1`. Kita memasangnya hanya bila memang
// uid 0 — di mesin non-root env ini tak perlu dan tak boleh mengubah perilaku claude apa pun.
// Permission bypass production berada di dalam rootless sandbox ADR-0117, bukan di host.
export const rootBypassEnv = (uid = process.getuid?.()): Record<string, string> =>
  uid === 0 ? { IS_SANDBOX: "1" } : {};

const frame = (f: Frame): string => JSON.stringify(f);
const name = (id: string): string => PREFIX + id;

// SPEC-223 · berkas prompt awal sesi, dibaca `"$(cat …)"` saat sesi lahir (lihat createSession).
// Di tmpdir: ephemeral, always-writable, tak bergantung cwd sesi. id sudah tersanitasi ([a-z0-9_-]).
export const promptFilePath = (id: string): string => `${tmpdir()}/hanoman-prompts/${id}`;

// SPEC-338 · skrip gate mode goal sesi codex. Sekamar dengan berkas prompt: ephemeral, di tmpdir,
// tak bergantung cwd sesi (worktree bisa lenyap saat sesi ditutup). id sudah tersanitasi.
export const goalGatePath = (id: string): string => `${tmpdir()}/hanoman-goal-gates/${id}.sh`;
// Berkas penghitung penolakan gate (pagar anti-loop) — bersebelahan dengan skripnya.
const goalStatePath = (id: string): string => `${tmpdir()}/hanoman-goal-gates/${id}.count`;

// SPEC-450 · ADR-0094 · berkas JSON `claude --agents`. Sekamar dengan berkas prompt & alasannya
// sama persis (SPEC-223): instruksi agen adalah PROSA, dan tmux membatasi SATU command ±16 KB —
// JSON inline akan menembusnya dan sesi mati dengan `command too long`. Di tmpdir, bukan turunan
// cwd: cwd bisa homedir (sesi VPS) yang tak boleh dikotori, dan worktree bisa lenyap.
export const agentTempDir = (id: string): string => `${tmpdir()}/hanoman-agents/${id}`;
export const agentsFilePath = (id: string): string => `${agentTempDir(id)}/claude.json`;
// ADR-0164 amandemen 2026-09-23 (T2) · konteks bersama agen fase claude, ditulis SEKALI dan dirujuk
// path-nya dari tiap agen fase. Sekamar dengan `claude.json`: temp dir ini sudah di-mount sandbox
// (ADR-0117) sebagai `agentConfigDir` read-only di path yang sama, jadi terbaca dari dalam container.
export const phaseContextFilePath = (id: string): string => `${agentTempDir(id)}/phase-context.md`;
// T2 · `--agents "$(cat …)"` menjadi SATU argumen exec. Linux menolak satu argumen > 128 KiB
// (MAX_ARG_STRLEN = 32 halaman) dengan E2BIG "Argument list too long": pane mati seketika dan
// all-or-nothing tak pernah melihatnya. Ambang ini menyisakan ruang di bawah batas itu; JSON agen
// fase yang tetap melewatinya diperlakukan sebagai kegagalan materialisasi (fallback mode tunggal).
export const AGENTS_ARG_SAFE_BYTES = 100 * 1024;
// Audit custom agent P1-11 · kontrak bersama custom agent (policy + serah-terima + gaya kode) per
// policy, ditulis SEKALI dan dirujuk path-nya dari tiap prompt — alasan & mount sama dengan
// `phaseContextFilePath`. Nama berkas memuat policy karena isinya berbeda per policy.
export const agentContractFilePath = (id: string, policy: AgentContractFile["policy"]): string =>
  `${agentTempDir(id)}/agent-contract-${policy}.md`;

/**
 * Audit P1-11 · anggaran argv untuk custom agent. `render` merakit JSON `--agents` dari subset
 * custom agent; bila melewati `limit`, agen dibuang satu per satu — OPT-IN (bukan `enabledByDefault`
 * katalog bawaan, termasuk agen buatan operator) paling akhir lebih dulu, baru agen default paling
 * akhir. Murni: pemanggil yang mencatat peringatan untuk `dropped`.
 */
export function fitCustomAgentsToArgBudget(
  customDefs: AgentDef[], render: (defs: AgentDef[]) => string, limit: number = AGENTS_ARG_SAFE_BYTES,
): { kept: AgentDef[]; dropped: AgentDef[]; json: string } {
  const byDefault = new Set(BUILTIN_AGENTS.filter((a) => a.enabledByDefault).map((a) => a.name));
  const kept = [...customDefs];
  const dropped: AgentDef[] = [];
  let json = render(kept);
  while (Buffer.byteLength(json) > limit && kept.length > 0) {
    let at = kept.length - 1;
    for (let i = kept.length - 1; i >= 0; i--) if (!byDefault.has(kept[i]!.name)) { at = i; break; }
    dropped.push(...kept.splice(at, 1));
    json = render(kept);
  }
  return { kept, dropped, json };
}

// SPEC-862 · skrip askpass milik hanoman. Sekamar dengan berkas prompt (SPEC-223) dan sengaja
// TIDAK ber-id sesi: isinya sama untuk semua sesi dan tak memuat apa pun yang khas satu sesi.
export const askpassDenyPath = (): string => `${tmpdir()}/hanoman-askpass/deny.sh`;

// Tak sebaris pun boleh ke stdout: apa pun yang dicetak di sana dibaca ssh SEBAGAI passphrase.
const ASKPASS_DENY = `#!/bin/sh
echo "hanoman: tak ada manusia di pane ini — permintaan ketikan ditolak: $1" >&2
echo "hanoman: buka kuncinya di luar sesi (mis. ssh-add ~/.ssh/id_rsa), lalu ulangi." >&2
exit 1
`;

/**
 * SPEC-862 · pane sesi agen tak punya manusia, tapi `ssh` tak tahu itu: `read_passphrase()`
 * membuka **`/dev/tty` langsung**, bukan stdin, jadi ia merebut tty dari widget Ink milik agen
 * yang sedang memegangnya dalam raw mode (SPEC-452). Keduanya lalu menjadi pembaca atas satu tty.
 * Terukur di tmux nyata: urutan escape panah operator tak pernah sampai utuh — pembelahannya tak
 * deterministik, dan salah satu bentuknya membuat `Enter` mengirim pilihan **pertama** ke agen
 * sebagai jawaban yang tak dipilih siapa pun. Redraw TUI lalu menghapus prompt ssh dari layar,
 * jadi sesi macet dengan tampilan yang terlihat sehat.
 *
 * Penalarannya dipakai ulang dari `vps-ssh.ts` (SPEC-165): tanpa password, ssh tak boleh punya
 * prompt sama sekali. Bedanya di sini hanoman tak memanggil ssh sendiri — yang memanggilnya agen,
 * lewat `git`, dengan argv yang bukan milik kita. Maka gerbangnya di env sesi, satu-satunya kanal
 * yang kita pegang; `BatchMode` gugur karena ia hanya ada sebagai opsi `-o`/config.
 * `SSH_ASKPASS_REQUIRE=force` membuat askpass dipakai untuk SELURUH input passphrase tanpa peduli
 * `DISPLAY`, dan ssh **tidak** jatuh balik ke tty saat askpass gagal.
 *
 * `GIT_TERMINAL_PROMPT=0` menyertainya karena menyetel `SSH_ASKPASS` saja justru setengah jalan:
 * git mencari askpass `GIT_ASKPASS` → `core.askPass` → **`SSH_ASKPASS`**, lalu tetap bertanya di
 * terminal bila semuanya gagal — pesan kita, lalu menggantung sama saja.
 *
 * Di dalam sandbox ADR-0117 berkas ini tak ter-mount, jadi `exec` askpass gagal — dan itu tetap
 * menghasilkan `Permission denied` seketika tanpa menyentuh tty (terverifikasi). Yang hilang di
 * sana hanya pesannya, bukan perlindungannya.
 */
export function noTtyPromptEnv(): Record<string, string> {
  const path = askpassDenyPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, ASKPASS_DENY, { mode: 0o700 });
  return { SSH_ASKPASS: path, SSH_ASKPASS_REQUIRE: "force", GIT_TERMINAL_PROMPT: "0" };
}

/**
 * Audit custom agent 2026-09-25 · P0-5 · `db.ts` menulis URL DB operasional hanoman ke
 * `process.env.DATABASE_URL`, dan pane sesi mewarisinya dari tmux server (yang lahir dengan env
 * server ini). Di dalam pane nilai itu bukan konfigurasi siapa pun: test hanoman di worktree
 * (DATABASE_URL ambient mengalahkan HANOMAN_HOME) dan `migrate`/`db push` project lain lalu menulis
 * DB operasional. Dilepas (`env -u`) HANYA bila nilainya memang DB hanoman menurut `resolveDbUrl`
 * — DATABASE_URL milik project lain dibiarkan, dan `opts.env` pemanggil tetap menang.
 */
export function hanomanDbInheritUnsets(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.DATABASE_URL?.trim();
  if (!raw?.startsWith("file:")) return [];
  let own: string;
  try { own = resolveDbUrl(env, process.cwd()); } catch { return []; }
  const file = (u: string) => resolvePath(u.slice("file:".length));
  return file(raw) === file(own) ? ["DATABASE_URL"] : [];
}

/**
 * ADR-0170 · subagent FOREGROUND untuk sesi ber-fase claude. Di sesi interaktif claude menjalankan
 * setiap `Agent` di latar (ADR-0164 T1): giliran pemanggil berakhir selagi subagent bekerja, dan
 * agen fase bisa melapor sebelum subagent-nya sendiri selesai. Terukur 2026-09-25 (claude 2.1.282,
 * parent → 2 anak paralel): env ini saja membuat SEMUA lapis `requestShape: foreground`, anak tetap
 * paralel, Stop tak menembak di tengah fase, dan Bash latar tetap jalan. Hook PreToolUse
 * `updatedInput.run_in_background=false` terukur TANPA efek, jadi tak dipasang.
 * Batas konkurensi: default claude 20 subagent per sesi — terlalu banyak untuk mesin 8 GB.
 */
export const SUBAGENT_CONCURRENCY_CAP = 3;
export function phaseSessionAgentEnv(agent: Agent, phaseFile?: string): Record<string, string> {
  if (agent !== "claude" || !phaseFile) return {};
  return {
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
    CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: String(SUBAGENT_CONCURRENCY_CAP),
  };
}

// SPEC-402 · "tmux gagal" BUKAN "tak ada sesi". Hanya dua sinyal di bawah yang benar-benar berarti
// belum/tak ada tmux server di socket ini; sisanya (fork gagal saat mesin penuh proses, socket knob
// salah, server kedip) adalah keadaan TAK DIKETAHUI. Membacanya sebagai daftar kosong sama dengan
// memberi tahu setiap terminal yang terbuka bahwa sesinya berakhir `exit 0` — padahal agennya masih
// bekerja. SPEC-1109: `error connecting to` juga memuat EACCES/EMFILE; hanya socket yang
// hilang atau menolak koneksi yang membuktikan tak ada server, bukan semua kegagalan koneksi.
const NO_SERVER = /^(?:no server running on .+|error connecting to .+ \((?:No such file or directory|Connection refused)\))$/i;
export class TmuxError extends Error {
  constructor(message: string, readonly noServer: boolean) { super(message); }
}

function tmux(...args: string[]): string {
  try {
    // stderr di-pipe, bukan diwariskan: `list-panes` pada tmux server yang belum jalan
    // adalah keadaan normal (belum ada sesi), bukan sesuatu yang layak dicetak ke log.
    return execFileSync("tmux", ["-L", socket(), "-f", "/dev/null", ...args], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: agentEnvironment(null, process.env),
    });
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { stderr?: string };
    // tmux hilang dari PATH adalah salah-konfigurasi, bukan "belum ada sesi" — jangan pernah
    // ditelan sebagai daftar kosong.
    if (err.code === "ENOENT") {
      throw new TmuxError("tmux tidak ada di PATH — sesi terminal hanoman hidup di dalam tmux (ADR-0016). Pasang: brew install tmux", false);
    }
    const detail = (err.stderr ?? err.message).trim();
    throw new TmuxError(`tmux ${args[0]} gagal: ${detail}`, NO_SERVER.test(detail));
  }
}

// Kembaran asinkron `tmux()` untuk pemanggil yang berjalan TERUS-MENERUS (loop poll 500 ms dan
// siar events 1 dtk). `execFileSync` memblokir seluruh event loop selama spawn: terukur 7–9 ms
// saat mesin tenang, tapi avg 80–256 ms dan maks 916 ms saat mesin sibuk (load 28) — dan selama
// itu tak satu pun frame ketikan terminal dibaca maupun echo-nya ditulis. Pemetaan error identik
// dengan `tmux()`; pemanggil sekali-jalan (route, launch) tetap memakai yang sinkron.
function tmuxAsync(...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("tmux", ["-L", socket(), "-f", "/dev/null", ...args], { encoding: "utf8", env: agentEnvironment(null, process.env) },
      (e, stdout, stderr) => {
        if (!e) { resolve(stdout); return; }
        const err = e as NodeJS.ErrnoException;
        if (err.code === "ENOENT") {
          reject(new TmuxError("tmux tidak ada di PATH — sesi terminal hanoman hidup di dalam tmux (ADR-0016). Pasang: brew install tmux", false));
          return;
        }
        const detail = (stderr || err.message).trim();
        reject(new TmuxError(`tmux ${args[0]} gagal: ${detail}`, NO_SERVER.test(detail)));
      });
  });
}

// tmux menyatukan sisa argv-nya jadi satu string lalu menyerahkannya ke shell. Tanpa
// kutip, JSON `--settings` pecah di setiap spasi dan claude mati sebelum lahir.
const sq = (s: string): string => `'${s.split("'").join("'\\''")}'`;

// SPEC-475 · definisinya pindah ke `./session-id` supaya `spec-deps.ts` bisa memakainya tanpa
// ikut memuat `node-pty`; di-re-export di sini agar seluruh pemakai lama tak berubah.
export { sessionIdForSpec };
const idFor = (specId?: string) =>
  specId ? sessionIdForSpec(specId) : randomUUID().slice(0, 8);

export const FMT = [
  "#{session_name}", "#{@hanoman_project}", "#{@hanoman_spec}", "#{@hanoman_flow}",
  "#{@hanoman_phase_file}", "#{@hanoman_cwd}", "#{pane_dead}", "#{pane_dead_status}",
  "#{@hanoman_decision_file}", "#{@hanoman_branch}", "#{@hanoman_agent}", "#{alternate_on}",
  // SPEC-919 · field baru ditambahkan di UJUNG: posisi kolom lama tak bergeser, dan
  // `pty-parse.test.ts` mengunci panjang FMT terhadap destructuring `parsePanes`.
  "#{window_activity}", "#{@hanoman_event_hook}", "#{session_created}",
  "#{@hanoman_agent_roster}", "#{@hanoman_launch_class}",
  // ADR-0164 · di UJUNG juga, alasan yang sama dengan SPEC-919.
  "#{@hanoman_model}", "#{@hanoman_effort}", "#{@hanoman_orchestrated}",
  // M-2 · ADR-0164 · nama fase done|skipped SAAT LAHIR, dipisah koma — di UJUNG juga.
  "#{@hanoman_done_at_birth}",
  // SPEC-1218 · AC-C2 · geometri pane untuk frame `geometry` stream relay — di UJUNG juga.
  "#{pane_width}", "#{pane_height}",
  // Nama kustom sesi (rename dari UI/MCP) — di UJUNG juga. Opsi tmux, jadi selamat dari restart API.
  "#{@hanoman_name}",
  // ADR-0234 · akun runtime sesi (`RuntimeAccount.id` / `default:<runtime>`) — di UJUNG juga.
  "#{@hanoman_account}",
].join("\t");

// Satu-satunya sumber kebenaran soal sesi adalah tmux server. Tidak ada map yang perlu
// dihidrasi ulang saat API restart: daftar ini selalu apa adanya.
function listPanes(): Pane[] {
  let out: string;
  try { out = tmux("list-panes", "-a", "-F", FMT); }
  catch (e) {
    // tmux server belum jalan — belum ada sesi sama sekali. SPEC-402 · kegagalan LAIN dilempar:
    // pemanggilnya harus memutuskan sendiri, dan "tak diketahui" tak boleh menjadi "semua berakhir".
    if (e instanceof TmuxError && e.noServer) return [];
    throw e;
  }
  return parsePanes(out);
}

// Kembaran asinkron `listPanes()` — semantik kegagalan SAMA PERSIS (server belum jalan → [],
// kegagalan lain dilempar), hanya tak menahan event loop selama tmux menjawab.
/** SPEC-1218 · AC-C2 · geometri pane untuk frame `geometry` stream relay — murni dari `listPanes()`. */
export function paneGeometry(id: string): { cols: number; rows: number } | null {
  const p = listPanes().find((x) => x.id === id);
  if (p?.width === undefined || p?.height === undefined) return null;
  return { cols: p.width, rows: p.height };
}

export async function listPanesAsync(): Promise<Pane[]> {
  let out: string;
  try { out = await tmuxAsync("list-panes", "-a", "-F", FMT); }
  catch (e) {
    if (e instanceof TmuxError && e.noServer) return [];
    throw e;
  }
  return parsePanes(out);
}

export function parsePanes(out: string): Pane[] {
  return out.split("\n").filter(Boolean).flatMap((line) => {
    const [n, projectId, specId, flow, phaseFile, cwd, dead, code, decisionFile, branch, agent,
      alternate, activity, eventHook, created, agentRoster, launchClass, model, effort,
      orchestrated, doneAtBirth, paneWidth, paneHeight, customName, accountRaw] = line.split("\t");
    if (!n?.startsWith(PREFIX)) return [];
    const exited = dead === "1";
    const activityAt = Number(activity);
    return [{
      id: n.slice(PREFIX.length), projectId: projectId ?? "", specId: specId || undefined,
      flow: (flow || undefined) as Flow | undefined, phaseFile: phaseFile || undefined,
      cwd: cwd ?? "", exited, code: Number(code) || 0,
      decisionFile: decisionFile || undefined,
      // SPEC-230 · branch integrasi sesi project-level (PRD: prd/<slug>). Kosong = tak ada.
      branch: branch || undefined,
      // SPEC-196 · sesi hidup dengan marker keputusan terisi = pernah minta masukan manusia.
      // SPEC-903 · ADR-0143 · itu sinyal MASUK, bukan keadaan: marker hanya dilepas
      // `UserPromptSubmit`, jadi ia tetap terisi sepanjang agen bekerja sesudah pertanyaannya
      // dijawab lewat jalur lain (dialog di TUI, route SPEC-899, Esc, codex yang melanjutkan
      // sendiri). Pane yang masih mengeluarkan sesuatu berarti agen sudah lanjut bekerja.
      decision: !exited && !!decisionFile && markerFilled(decisionFile) && paneQuiet(activityAt)
        && markerCurrent(decisionFile, activityAt),
      // SPEC-338 · sesi yang lahir sebelum ADR-0074 tak punya opsi ini → claude.
      agent: agent === "antigravity" ? "antigravity" : agent === "codex" ? "codex" : "claude",
      altScreen: alternate === "1",
      activityAt,
      // SPEC-919 · sesi yang lahir di tmux yang tak menjawab field ini → 0 (epoch).
      startedAt: Number(created) || 0,
      // SPEC-909 · ADR-0146 · sesi yang lahir sebelum pembaruan tak punya opsi ini → false.
      eventHook: eventHook === "1",
      agentRoster: parseAgentRoster(agentRoster),
      launchClass: launchClass === "agent" || launchClass === "terminal" ? launchClass : undefined,
      model: model || undefined,
      effort: effort || undefined,
      orchestrated: orchestrated === "1",
      // M-2 · ADR-0164 · daftar kosong/tak ada opsi → undefined, bukan [] (sesi lama atau sesi
      // tanpa satu pun fase done saat lahir tak perlu membawa array kosong di DTO internal).
      doneAtBirth: doneAtBirth ? doneAtBirth.split(",").filter(Boolean) : undefined,
      // SPEC-1218 · AC-C2 · kosong (tmux lama tanpa kolom ini) → undefined, bukan NaN.
      width: paneWidth ? Number(paneWidth) : undefined,
      height: paneHeight ? Number(paneHeight) : undefined,
      // ADR-0234 · sesi lama / akun bawaan tanpa opsi ini → undefined.
      accountId: accountRaw || undefined,
      name: customName?.trim() || undefined,
    }];
  });
}

function parseAgentRoster(value: string | undefined): SessionAgentMeta[] {
  try {
    const parsed: unknown = JSON.parse(value || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry): SessionAgentMeta[] => {
      if (!entry || typeof entry !== "object") return [];
      const row = entry as Record<string, unknown>;
      if (typeof row.name !== "string") return [];
      return [{
        name: row.name,
        ...(typeof row.id === "string" ? { id: row.id } : {}),
        ...(typeof row.model === "string" ? { model: row.model } : {}),
        ...(typeof row.definitionHash === "string" && /^[a-f0-9]{64}$/.test(row.definitionHash)
          ? { definitionHash: row.definitionHash } : {}),
        ...(typeof row.timeoutSeconds === "number" ? { timeoutSeconds: row.timeoutSeconds } : {}),
        ...(typeof row.phase === "string" ? { phase: row.phase } : {}),
        ...(typeof row.effort === "string" ? { effort: row.effort } : {}),
      }];
    });
  } catch { return []; }
}

const toSessionInfo = ({ id, projectId, specId, flow, cwd, exited, code, branch, decision, agent,
  decisionFile, activityAt, model, effort, orchestrated, name, accountId }: Pane): SessionInfo => ({
  id, projectId, specId, flow, cwd, exited, branch, decision, agent,
  // Hanya untuk pane mati: `pane_dead_status` kosong pada pane hidup, dan `exitCode: 0` di sana
  // akan terbaca sebagai "sudah berakhir sukses".
  ...(exited ? { exitCode: code } : {}),
  ...(decision && decisionFile ? { decisionAt: decisionOnset(decisionFile, activityAt) } : {}),
  ...(model ? { model } : {}),
  ...(effort ? { effort } : {}),
  ...(orchestrated ? { orchestrated: true } : {}),
  ...(name ? { name } : {}),
  ...(accountId ? { accountId } : {}),
});

export const listSessions = (): SessionInfo[] => listPanes().map(toSessionInfo);

// Untuk siar events (tiap detik): daftar yang sama, tanpa memblokir event loop — lihat `tmuxAsync`.
export const listSessionsAsync = async (): Promise<SessionInfo[]> => (await listPanesAsync()).map(toSessionInfo);

// SPEC-184 · sesi hidup yang punya marker keputusan — masukan scanDecisions().
// SPEC-903 · ADR-0143 · `waiting` adalah bit turunan yang SAMA dengan `SessionInfo.decision`, supaya
// notifikasi dan panel lead tak punya rumus sendiri yang bisa berselisih dengan pil di layar.
export type LiveDecision = {
  id: string; specId?: string; projectId: string; decisionFile: string; waiting: boolean;
  eventHook: boolean;
};

export const decisionsOf = (panes: Pane[]): LiveDecision[] =>
  panes
    .filter((p) => !p.exited && p.decisionFile)
    .map((p) => ({
      id: p.id, specId: p.specId, projectId: p.projectId, decisionFile: p.decisionFile!,
      waiting: p.decision,
      // SPEC-909 · ADR-0146 · sesi hidup TANPA penanda ini lahir sebelum pembaruan dan tak akan
      // dijawab lead. Tick rumah tangga lead menotifikasinya sekali; pembaca lain mengabaikannya.
      eventHook: p.eventHook,
    }));

export const liveDecisions = (): LiveDecision[] => decisionsOf(listPanes());

export const getSession = (id: string): Pane | undefined => listPanes().find((p) => p.id === id);

// SPEC-909 · ADR-0146 · kembaran asinkron `getSession`. Jalur event hook WAJIB memakai ini:
// `listPanes()` memakai `execFileSync` dan memblokir event loop sampai 916 ms saat mesin sibuk
// (terukur SPEC-878), dan constraint SPEC-909 melarang jalur itu menahan loop.
export const getSessionAsync = async (id: string): Promise<Pane | undefined> =>
  (await listPanesAsync()).find((p) => p.id === id);

/**
 * SPEC-909 · ADR-0146 · env yang membuat hook sesi bisa mengirim event ke server.
 *
 * Lewat env, bukan lewat argv `--settings`: settings claude adalah JSON inline di argv, dan token
 * di sana ikut ke `ps` milik proses agennya sendiri. Env tetap terbaca uid yang sama lewat `sh -c`
 * yang melahirkan pane — batas ADR-0037, dinyatakan di ADR-0146, tidak dilebarkan di sini.
 *
 * Preseden bentuknya `HANOMAN_API_BASE` gateway Telegram (services/telegram/session.ts).
 */
export function sessionEventEnv(
  sessionId: string, env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const port = Number(env.PORT ?? 8787);
  const host = controlHost(loadIngressPolicy(env));
  return {
    HANOMAN_SESSION_ID: sessionId,
    HANOMAN_EVENT_URL: `http://127.0.0.1:${port}/api/session-events`,
    HANOMAN_EVENT_TOKEN: sessionEventToken(sessionId),
    HANOMAN_EVENT_DIR: sessionEventDir(sessionId, env),
    ...(host ? { HANOMAN_EVENT_HOST: host } : {}),
  };
}

// SPEC-362 · ADR-0079 · riwayat sesi. pty.ts sengaja TETAP nol dependensi DB: ia hanya menembakkan
// dua peristiwa, dan services/session-history.ts yang mendaftarkan diri lewat server.ts (pola
// registerSchedulerSource, SPEC-294). createSession & killSession adalah SATU-SATUNYA pintu lahir
// & mati sesi — seluruh pemanggil (routes/terminal, session-launch, specs, ide, vps) lewat sini,
// jadi dua titik ini menangkap semuanya tanpa menyentuh 12 call site.
export type SessionBirth = {
  sessionId: string; projectId: string; specId?: string; flow?: string; kind: SessionKind;
  agent: Agent; model?: string; effort?: string; branch?: string; cwd: string;
  accountId?: string;   // ADR-0234
  agentSessionId?: string;   // ADR-0235 · UUID percakapan claude, dasar `--resume` saat auto-resume
};
export type SessionDeath = { sessionId: string; exitCode: number | null; transcript: string | null };
type SessionHooks = { onBirth?: (b: SessionBirth) => void; onDeath?: (d: SessionDeath) => void };
// SPEC-1215 · ADR-0166 · dulu SATU slot (`hooks = h`): pendaftar kedua — tap log event — MENGGANTI
// riwayat sesi tanpa satu pun error. Kini himpunan; pendaftar mencabut dirinya lewat fungsi yang
// dikembalikan, bukan dengan mendaftarkan `{}` (yang kini hanya menambah pendaftar kosong).
const hooks = new Set<SessionHooks>();
export function registerSessionHooks(h: SessionHooks): () => void {
  hooks.add(h);
  return () => { hooks.delete(h); };
}
// ADR-0234 · akun runtime per sesi. pty tetap NOL dependensi DB: layanan akun mendaftarkan resolver
// SINKRON (snapshot memori) saat boot — cermin registerSessionHooks. Tanpa pendaftar → akun bawaan.
type AccountResolver = (agent: Agent, requested?: string) => SessionAccount | null;
let accountResolver: AccountResolver = () => null;
export function registerAccountResolver(r: AccountResolver): () => void {
  accountResolver = r;
  return () => { if (accountResolver === r) accountResolver = () => null; };
}
// Fire-and-forget: riwayat/log tak boleh memblokir atau menggagalkan kelahiran/penutupan sesi, dan
// pendaftar yang melempar tak boleh membungkam pendaftar sesudahnya.
const emitBirth = (b: SessionBirth): void => {
  for (const h of hooks) { try { h.onBirth?.(b); } catch { /* opsional */ } }
};
const emitDeath = (d: SessionDeath): void => {
  for (const h of hooks) { try { h.onDeath?.(d); } catch { /* opsional */ } }
};
/** Test-only: tembakkan hook tanpa tmux. */
export const __emitSessionHooks = { birth: emitBirth, death: emitDeath };

// SPEC-450 · ADR-0094 keputusan 7 · katalog custom agent. `pty.ts` tetap NOL DEPENDENSI DB — ia
// hanya memanggil sumber yang mendaftarkan diri (services/custom-agents.ts, dipasang dari
// server.ts), persis pola registerSessionHooks di atas & registerSchedulerSource. Karena ia dibaca
// di `createSession` — pintu SATU-SATUNYA semua kelahiran sesi — tak ada call site yang perlu
// diubah dan tak ada yang bisa lupa memasangnya (kelas bug SPEC-431/ADR-0093).
//
// Sumbernya SINKRON, bukan Promise: definisi agen harus sudah ada saat argv dirakit, bukan sesaat
// sesudahnya. Yang menjembatani Prisma yang async adalah cache di sisi service (pola effectiveStr,
// ADR-0049).
//
// SPEC-484 · ADR-0101 · sumber kini menerima AGEN SESI: `runtime` di definisi agen adalah
// PENYARING, dan yang dipakai wajib agen sesi yang sebenarnya (`agentForDefs` di `createSession`),
// bukan `Setting.agent` — sesi bisa lahir dengan override per-request, dan membaca yang salah
// mengulang bug SPEC-377 dalam bentuk baru.
export type AgentSelectionContext = {
  projectId: string; runtime: Agent; flow?: Flow; cwd: string; baseSha?: string;
  prompt?: string; changedFiles: string[];
};
type CustomAgentSource = (context: AgentSelectionContext) => AgentDef[];
let customAgentSource: CustomAgentSource = () => [];
export function registerCustomAgentSource(fn: CustomAgentSource): void { customAgentSource = fn; }
type CodexNativeAgentSupport = () => { version: string | null; ok: boolean };
let codexNativeAgentSupport: CodexNativeAgentSupport = () => ({ version: "0.151.0", ok: true });
export function registerCodexNativeAgentSupport(fn: CodexNativeAgentSupport): void {
  codexNativeAgentSupport = fn;
}
/** ADR-0164/0221 · Antigravity uses the verified workspace registry; Codex needs client >= 0.151. */
export const nativeAgentsAvailable = (agent: Agent): boolean =>
  agent === "claude" || agent === "antigravity" || (agent === "codex" && codexNativeAgentSupport().ok);
// Gagal baca → daftar KOSONG. Katalog agen tak pernah boleh menggagalkan kelahiran sesi.
const customAgentsFor = (context: AgentSelectionContext): AgentDef[] => {
  try { return customAgentSource(context); } catch { return []; }
};

type GitDiffRunner = (cwd: string, args: string[]) => string;
const runGitDiff: GitDiffRunner = (cwd, args) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  });

/** Snapshot kecil untuk smart activation; kegagalan git sengaja menjadi roster minimal. */
export function collectChangedFiles(
  cwd: string,
  baseSha?: string,
  run: GitDiffRunner = runGitDiff,
): string[] {
  try {
    const files = new Set<string>();
    const add = (args: string[]): void => {
      for (const path of run(cwd, args).split("\0")) if (path) files.add(path);
    };
    if (baseSha) add(["diff", "--name-only", "-z", `${baseSha}...HEAD`]);
    add(["diff", "--name-only", "-z"]);
    add(["diff", "--cached", "--name-only", "-z"]);
    add(["ls-files", "--others", "--exclude-standard", "-z"]);
    return [...files].sort();
  } catch {
    return [];
  }
}

// Jenis sesi diturunkan saat LAHIR, saat opsinya masih di tangan — sesudah itu tmux hanya menyimpan
// sebagian (tak ada jejak `command` maupun `prompt`). Fungsi murni supaya bisa diuji tanpa tmux.
export function sessionKind(
  o: { id: string; specId?: string; flow?: string; command?: string[] }, projectId: string, cwd: string,
): SessionKind {
  if (o.specId) return "spec";
  if (o.id.startsWith("lead-")) return "lead";            // ADR-0228 · pane hanoman-lead per proyek
  if (o.flow === "reverse" || o.flow === "prd" || o.flow === "scaffold" || o.flow === "breakdown") return o.flow;
  if (projectId.startsWith("telegram:")) return "telegram";
  if (projectId.startsWith("vps")) return "vps";           // routes/vps.ts: "vps:<id>" & "vps-console:<id>"
  if (o.command) return "shell";
  if (/[\\/]\.worktrees[\\/]/.test(cwd)) return "worktree";     // sesi konflik merge/integrate
  return "terminal";
}

// Scrollback lenyap bersama pane: ini WAJIB dipanggil sebelum `tmux kill-session`. Tanpa `-e`
// (kebalikan attach() untuk pane mati) — arsip disimpan sebagai teks polos: bisa dicari, aman
// dirender di <pre>, tak menyuntikkan ANSI ke DOM.
function captureTranscript(id: string): string | null {
  try {
    const out = tmux("capture-pane", "-p", "-J", "-S", "-50000", "-t", name(id));
    return out.trim() ? out : null;
  } catch { return null; }
}


export type CreateOpts = {
  id?: string; specId?: string; flow?: Flow; branch?: string; prompt?: string; phaseFile?: string;
  decisionFile?: string; model?: string; effort?: string; command?: string[];
  // SPEC-332 · ADR-0073 · kondisi mode goal; kosong = mode goal mati untuk sesi ini.
  goal?: string;
  // SPEC-338 · ADR-0074 · mesin sesi; kosong = claude (default historis).
  agent?: Agent;
  // SPEC-843 · ADR-0124 · direktori lampiran backlog yang dimaterialisasi server.
  attachmentsDir?: string;
  // Env tambahan di depan argv sesi (mis. HANOMAN_BASE_SHA / HANOMAN_VERIFY_SCOPE).
  env?: Record<string, string>;
  // ADR-0164 · orkestrasi. `phaseAgents` terisi = minta sesi orchestrator; `legacyPrompt` = prompt
  // mode tunggal dari input yang SAMA, dipakai bila satu agen fase gagal dimaterialisasi.
  phaseAgents?: AgentDef[];
  legacyPrompt?: string;
  // S3 · SPEC-172 · fase yang DIKERJAKAN ULANG sesi ini (continue: Execute) — dikecualikan dari
  // `@hanoman_done_at_birth` walau berkas fase masih memuat barisnya dari run lama.
  rerunPhases?: string[];
  // ADR-0231 · cara bertanya sesi claude, dikunci saat lahir oleh pemanggil (`askViaFor`): `text` =
  // rute-tanya AskUserQuestion di prompt/agen ditukar teks (`textAsk`) dan hook Stop ikut ke jalur
  // event; absen/`tool` = seperti sebelumnya. Runtime lain mengabaikannya.
  askVia?: AskVia;
  // ADR-0234 · akun runtime pilihan pemanggil (sudah divalidasi). Kosong = default runtime.
  accountId?: string;
  // ADR-0235 · percakapan claude. `agentSessionId` memasang UUID percakapan (`--session-id`, atau
  // `--resume` bila `resumeAgentSession`) supaya auto-resume pasca-reboot memulihkan percakapan yang
  // SAMA. Tanpa ini sesi claude non-backlog dapat UUID baru. Runtime lain mengabaikannya.
  agentSessionId?: string; resumeAgentSession?: boolean;
};

export function createSession(projectId: string, cwd: string, opts: CreateOpts = {}): SessionInfo {
  // Sesi project-level (reverse) tak punya spec: id-nya dipasok route agar tetap
  // deterministik — Start kedua harus menyambung, bukan melahirkan sesi baru (SPEC-166).
  const id = opts.id ?? idFor(opts.specId);
  // Sesi sebuah backlog item itu tunggal: menekan Start lagi harus menyambung ke `claude`
  // yang sudah jalan, bukan menyalakan yang kedua di atas worktree yang sama (ADR-0015).
  // SPEC-394 · ADR-0084 · tapi hanya pane HIDUP yang berarti "sudah jalan". Pane MATI ditahan
  // `remain-on-exit` semata agar layar terakhirnya masih terbaca; mengembalikannya sebagai sesi
  // membuat setiap tombol yang melahirkannya kembali (Start backlog, Console VPS, sesi konflik,
  // "Mulai lagi") DIAM. Ini titik cekik semua kelahiran sesi, jadi satu gerbang di sini menutup
  // juga jalur yang tak punya gerbang sendiri: `merge-<spec>` (routes/specs), `finishGraphOp`
  // (routes/ide), `vpsc-<id>` (routes/vps). `attach()` pada pane mati TETAP sah — itu justru cara
  // membaca layar terakhir sesi yang sudah selesai.
  const existing = getSession(id);
  if (existing && !existing.exited) return existing;
  if (!opts.command) {
    assertAntigravityLaunch(opts.agent ?? "claude", opts.goal);
    if (opts.agent === "antigravity") {
      try { ensureAntigravityTrust(cwd); }
      catch { throw new RuntimeLaunchError(500, "antigravity-config-failed", "Persiapan konfigurasi Antigravity CLI gagal; periksa konfigurasi lokal."); }
    }
  }
  if (existing) killSession(id);
  phaseDoneSeen.delete(id);   // R3 · id sesi dipakai ulang: tenggang sesi lama tak diwarisi
  const eventDir = opts.command ? undefined : sessionEventDir(id);
  if (eventDir) {
    mkdirSync(eventDir, { recursive: true, mode: 0o700 });
    chmodSync(eventDir, 0o700);
  }

  // `--dangerously-skip-permissions` melewati prompt izin, bukan sistem hook. Sejak ADR-0037
  // tak ada lagi hook deny — `--settings` di sini hanya memasang marker keputusan (SPEC-184),
  // digabung dengan settings pengguna. Agen dipercaya penuh; isolasi murni lewat worktree.
  // Console VPS (SPEC-211) memasok argv sendiri (mis. `ssh -t …`): shell mentah, bukan
  // claude — `--dangerously-skip-permissions`/`--settings` hanya relevan untuk claude.
  // SPEC-223 · prompt bisa BESAR: scaffold/reverse memuat STANDAR DOCS (~7KB) dan ide/objective
  // bisa panjang. tmux membatasi panjang SATU command (~16KB) — prompt inline menembusnya dan
  // `new-session` mati dengan `command too long` (dilaporkan sebagai `tmux set-option gagal` karena
  // set-option adalah args[0] invokasi gabungan). Tulis prompt ke file lalu serahkan lewat
  // `"$(cat <file>)"`: sh -c yang menjalankan sesi meng-expand-nya saat lahir, jadi claude
  // menerima prompt penuh via ARG_MAX (jauh > 16KB) sementara command tmux tetap pendek. Isi file
  // TIDAK dipindai ulang oleh shell (hasil command-substitution dikutip ganda) → aman dari injeksi.
  // Ditulis ke tmpdir (bukan turunan cwd): cwd bisa homedir (sesi VPS) yang tak boleh dikotori dan
  // parent-nya tak selalu writable. Dibaca sekali saat lahir; OS yang membersihkan tmpdir.
  // SPEC-450/950 · ADR-0094/0159 · custom agent. Dihitung SEBELUM berkas prompt ditulis karena
  // kedua runtime menempelkan klausa delegasi ringkas ke prompt parent. Sesi ber-
  // `opts.command` (shell mentah ADR-0056, konsol VPS) tak menerima apa pun — tak ada agen di sana.
  const agentForDefs: Agent = opts.agent ?? "claude";
  // SPEC-339 · titik cekik tunggal: effort codex yang tak didukung model diturunkan ke fallback DI
  // SINI, bukan di route — SEMUA kelahiran sesi bermuara ke createSession, termasuk jalur ber-
  // AgentToken yang tak lewat picker UI. Argv, roster (warisan def tanpa effort sendiri), dan opsi
  // tmux semua memakai `sessionEffort` ini — TAPI (ADR-0164) agen fase di `attempt()` di bawah
  // TIDAK: tiap AgentDef fase membawa effort-nya SENDIRI, sudah dikoersi resolver `resolvePhasePlan`
  // saat rencana fase disusun. Hanya dikoersi bila keduanya ada: tanpa effort, `agentFlags` memang
  // tak memasang flag apa pun.
  const sessionEffort = agentForDefs === "codex" && opts.model && opts.effort
    ? coerceCodexEffort(opts.model, opts.effort) : opts.effort;
  // ADR-0231 · satu titik untuk prompt sesi, agen fase, dan blok roster custom agent.
  const askText = !opts.command && agentForDefs === "claude" && opts.askVia === "text";
  const asked = (s: string): string => askText ? textAsk(s) : s;
  const requestedPhaseDefs = opts.command ? [] : (opts.phaseAgents ?? [])
    .map((d) => askText ? { ...d, instructions: textAsk(d.instructions) } : d);
  // R7 · smart activation melihat prompt yang BENAR-BENAR lahir: prompt orchestrator bila agen fase
  // diminta, `legacyPrompt` bila tidak — dan dipilih ulang dengan `legacyPrompt` saat fallback.
  const bornPrompt = (orch: boolean): string | undefined => {
    const p = orch ? opts.prompt : (opts.legacyPrompt ?? opts.prompt);
    return p === undefined ? p : asked(p);
  };
  const selectionContext: AgentSelectionContext = {
    projectId, runtime: agentForDefs, flow: opts.flow, cwd,
    baseSha: opts.env?.HANOMAN_BASE_SHA, prompt: bornPrompt(requestedPhaseDefs.length > 0),
    changedFiles: opts.command ? [] : collectChangedFiles(cwd, opts.env?.HANOMAN_BASE_SHA),
  };
  // M-1 · ADR-0164 · awalan `hanoman-fase-` dicadangkan untuk agen fase; skema `CustomAgent`
  // menolaknya di ENTRY BARU, tapi baris LAMA bisa nyasar lewat sync dari peer yang belum
  // ber-gerbang itu. Dibuang di TITIK TUNGGAL kelahiran sesi: `attempt()` di bawah merakit
  // `[...phaseDefs, ...customDefs]` dan claude JSON last-key-wins — tanpa saringan ini custom
  // agent bernama sama MENIMPA definisi/instruksi agen fase asli, senyap.
  const selectCustomDefs = (context: AgentSelectionContext, warn: boolean): AgentDef[] => {
    const raw = opts.command ? [] : customAgentsFor(context);
    for (const def of raw) {
      if (warn && isPhaseAgentName(def.name)) {
        process.stderr.write(
          `hanoman: custom agent ${def.name} diabaikan — awalan hanoman-fase- dicadangkan (ADR-0164)\n`,
        );
      }
    }
    return raw.filter((def) => !isPhaseAgentName(def.name));
  };
  let customDefs = selectCustomDefs(selectionContext, true);
  let rosterBlock = "";
  let codexAgentArgs: string[] = [];
  let agentsFile: string | undefined;
  let agentConfigDir: string | undefined;
  let liveAgentDefs: AgentDef[] = [];
  let renderedDefs: AgentDef[] = [];
  let orchestrated = false;
  let statusLineCommand: string | undefined;
  if (customDefs.length > 0 || requestedPhaseDefs.length > 0) {
    const tempDir = agentTempDir(id);
    agentConfigDir = tempDir;
    mkdirSync(tempDir, { recursive: true, mode: 0o700 });
    // Lazy: set custom agent bisa dipilih ulang saat fallback (R7).
    let hook: ReturnType<typeof writeReadOnlyHook> | undefined;
    const readOnlyHookFor = () => customDefs.some((def) => def.workspacePolicy === "read-only")
      ? (hook ??= writeReadOnlyHook(tempDir))
      : undefined;
    // ADR-0164 · satu lintasan renderer untuk agen fase + custom agent. Array kosong = sukses;
    // sebaliknya berisi ALASAN tiap agen fase yang gagal (bukan boolean polos — review Task 7:
    // fallback yang membisu tentang penyebabnya tak bisa didiagnosis dari luar). Pemanggil lalu
    // mencoba lagi TANPA agen fase (all-or-nothing): orchestrator yang lahir tanpa salah satu agen
    // fasenya akan terpaksa mengerjakan fase itu sendiri.
    const attempt = (requested: AgentDef[]): string[] => {
      // ADR-0170 P2 · klausa delegasi agen fase disusun DI SINI: roster custom agent yang benar-benar
      // hidup di sesi ini baru pasti sesudah `selectCustomDefs`, dan ikut terpilih ulang saat fallback.
      const phaseDefs = withPhaseDelegation(requested, customDefs, agentForDefs);
      let defs = [...phaseDefs, ...customDefs];
      if (defs.length === 0) return [];
      const readOnlyHook = agentForDefs === "antigravity" ? undefined : readOnlyHookFor();
      if (agentForDefs === "claude") {
        const file = agentsFilePath(id);
        try {
          // T2 · konteks bersama (brief/payload/PRD) SEKALI ke berkas, bukan disalin ke tiap agen fase
          // di dalam satu argumen `--agents` (payload 25 KB dulu memberi argumen 168 KB).
          const shared = phaseDefs.find((d) => d.context !== undefined)?.context;
          let phaseContextFile: { context: string; path: string } | undefined;
          if (shared !== undefined) {
            const path = phaseContextFilePath(id);
            writeFileSync(path, shared, { mode: 0o600 });
            chmodSync(path, 0o600);
            phaseContextFile = { context: shared, path };
          }
          // Audit P1-11 · kontrak bersama custom agent SEKALI per policy ke berkas, dirujuk path-nya.
          const agentContractFiles: AgentContractFile[] = [];
          for (const policy of new Set(customDefs.map((d) => d.workspacePolicy ?? "inherit"))) {
            const path = agentContractFilePath(id, policy);
            const content = agentContractOf(policy);
            writeFileSync(path, content, { mode: 0o600 });
            chmodSync(path, 0o600);
            agentContractFiles.push({ policy, content, path });
          }
          // Audit P1-11 · ambang yang sama untuk sesi DENGAN maupun TANPA agen fase: custom agent
          // opt-in dibuang lebih dulu (klausa delegasi fase dirakit ulang dari roster yang tersisa).
          // Agen fase sendiri tak pernah dibuang — bila ia saja sudah melewati ambang, all-or-nothing.
          const fit = fitCustomAgentsToArgBudget(customDefs, (kept) => renderAgentsJson(
            [...withPhaseDelegation(requested, kept, agentForDefs), ...kept], {
              readOnlyHookCommand: readOnlyHook?.command, agentContractFiles,
              ...(phaseContextFile ? { phaseContextFile } : {}),
            }));
          const bytes = Buffer.byteLength(fit.json);
          if (phaseDefs.length > 0 && bytes > AGENTS_ARG_SAFE_BYTES) {
            return [`argumen --agents ${bytes} B melewati ambang aman ${AGENTS_ARG_SAFE_BYTES} B `
              + "(batas satu argumen exec Linux 128 KiB)"];
          }
          for (const def of fit.dropped) {
            process.stderr.write(`hanoman: custom agent ${def.name} dibuang dari sesi ${id} — argumen --agents `
              + `melewati ambang aman ${AGENTS_ARG_SAFE_BYTES} B (agen opt-in paling akhir dibuang lebih dulu)\n`);
          }
          customDefs = fit.kept;
          defs = [...withPhaseDelegation(requested, customDefs, agentForDefs), ...customDefs];
          if (defs.length === 0) return [];
          writeFileSync(file, fit.json, { mode: 0o600 });
        } catch (error) {
          if (phaseDefs.length === 0) throw error;
          return [error instanceof Error ? error.message : String(error)];
        }
        agentsFile = file;
        rosterBlock = asked(agentDelegationClause(customDefs, "claude"));
        liveAgentDefs = defs;
        renderedDefs = defs;
        return [];
      }
      if (agentForDefs === "antigravity") {
        try {
          const materialized = materializeAntigravityAgents({ cwd, sessionId: id, defs });
          const phaseFailures = materialized.warnings.filter(w => phaseDefs.some(d => d.name === w.agentName));
          if (phaseFailures.length) return phaseFailures.map(w => `${w.agentName}: ${w.reason}`);
          rosterBlock = agentDelegationClause(materialized.liveDefs, "antigravity");
          liveAgentDefs = materialized.liveDefs;
          renderedDefs = materialized.liveDefs;
          for (const warning of materialized.warnings) {
            process.stderr.write(`hanoman: custom agent ${warning.agentName} tidak dimaterialisasi: ${warning.reason}\n`);
          }
          return [];
        } catch {
          if (phaseDefs.length) return ["native Antigravity registry preparation failed"];
          process.stderr.write("hanoman: native Antigravity registry preparation failed; custom agents unavailable\n");
          return [];
        }
      }
      const materialized = materializeCodexAgents(defs, tempDir, {
        readOnlyHookCommand: readOnlyHook?.command,
        clientVersion: codexNativeAgentSupport().version,
        ...(phaseDefs.length > 0 ? { maxDepth: 3 } : {}),
      });
      const phaseFailures = materialized.warnings.filter((w) => phaseDefs.some((d) => d.name === w.agentName));
      if (phaseFailures.length > 0) return phaseFailures.map((w) => `${w.agentName}: ${w.reason}`);
      codexAgentArgs = materialized.args;
      rosterBlock = materialized.delegationClause;
      liveAgentDefs = materialized.liveDefs;
      renderedDefs = defs;
      for (const warning of materialized.warnings) {
        process.stderr.write(
          `hanoman: custom agent ${warning.agentName} tidak dimaterialisasi: ${warning.reason}\n`,
        );
      }
      return [];
    };
    let phaseFailReasons: string[] = [];
    if (requestedPhaseDefs.length > 0) {
      phaseFailReasons = attempt(requestedPhaseDefs);
      orchestrated = phaseFailReasons.length === 0;
    }
    if (!orchestrated) {
      if (requestedPhaseDefs.length > 0) {
        process.stderr.write(
          `hanoman: agen fase sesi ${id} gagal dimaterialisasi — sesi lahir mode tunggal: ${phaseFailReasons.join("; ")}\n`,
        );
        customDefs = selectCustomDefs({ ...selectionContext, prompt: bornPrompt(false) }, false);
      }
      attempt([]);
    }
    if (orchestrated && agentForDefs === "claude") {
      // M-7 · ADR-0164 · skrip statusline TUI subagent adalah kosmetik dan fail-open di dalam
      // dirinya sendiri saat runtime (lihat subagent-statusline.ts) — gagal MENULISNYA saat lahir
      // (disk penuh, permission) tak boleh menggagalkan kelahiran sesi orchestrator; efeknya cuma
      // baris statusline hilang, claude memakai baris bawaannya.
      try { statusLineCommand = writeSubagentStatusline(tempDir); }
      catch (error) {
        process.stderr.write(
          `hanoman: gagal menulis subagentStatusline sesi ${id}: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    }
  }

  let promptArg = "";
  let promptFile: string | undefined;
  const sessionPrompt = bornPrompt(orchestrated);
  if (!opts.command && sessionPrompt) {
    promptFile = promptFilePath(id);
    mkdirSync(dirname(promptFile), { recursive: true, mode: 0o700 });
    writeFileSync(promptFile, sessionPrompt + rosterBlock, { mode: 0o600 });
    promptArg = `"$(cat ${sq(promptFile)})"`;
  }
  // SPEC-338 · ADR-0074 · perbedaan CLI antar agen dirakit `agentFlags`; di sini tinggal
  // mengutip & merangkai, persis seperti sebelumnya untuk claude.
  const agent: Agent = opts.agent ?? "claude";
  // ADR-0234 · hanya sesi AGEN; shell/console tak membawa akun. Resolver boleh melempar (agy sibuk) —
  // itu terjadi sebelum tmux menyentuh apa pun.
  const account = opts.command ? null : accountResolver(agent, opts.accountId);
  // ADR-0235 · hanya claude non-backlog: sesi backlog melanjutkan lewat prompt (ADR-0084), bukan `--resume`.
  const convId = !opts.command && agent === "claude" && !opts.specId ? (opts.agentSessionId ?? randomUUID()) : undefined;
  const canResumeConv = !!convId && !!opts.agentSessionId && !!opts.resumeAgentSession
    && claudeConversationExists(convId, account?.env?.CLAUDE_CONFIG_DIR);
  const convArg = convId ? `${canResumeConv ? "--resume" : "--session-id"} ${sq(convId)}` : "";
  let argv: string;
  if (opts.command) {
    argv = opts.command.map(sq).join(" ");
  } else {
    // SPEC-338 · mode goal codex = gate deterministik (hook codex hanya dukung type="command").
    // Skripnya ditulis sekarang supaya sudah ada saat hook pertama menembak.
    let goalGate: string | undefined;
    if (agent === "codex" && opts.goal && opts.flow && opts.specId) {
      goalGate = goalGatePath(id);
      mkdirSync(dirname(goalGate), { recursive: true, mode: 0o700 });
      writeFileSync(goalGate, codexGoalScript({
        flow: opts.flow, specId: opts.specId, condition: opts.goal,
        phaseFile: opts.phaseFile ?? "", worktree: cwd, stateFile: goalStatePath(id),
      }), { mode: 0o700 });
    }
    // SPEC-450 · ADR-0094 gotcha 4 · JSON `--agents` lewat BERKAS, bukan inline: instruksi agen
    // adalah prosa dan tmux membatasi SATU command ±16 KB — kelas kegagalan SPEC-223, dibayar
    // sekali dan dipakai ulang. Hasil command-substitution dikutip ganda, jadi isinya tak dipindai
    // ulang shell (aman dari injeksi) dan batasnya ARG_MAX, bukan 16 KB.
    // Prompt (bila ada) = argumen positional pertama agen, TANPA sq (sudah dikutip ganda).
    const flags = agentFlags({
      agent, model: opts.model, effort: sessionEffort,
      decisionFile: opts.decisionFile, goal: opts.goal, goalGate,
      // SPEC-909 · ADR-0146 · sesi ber-`opts.command` tak pernah sampai ke sini (cabang shell
      // mentah di atas), jadi hook event hanya pernah terpasang di sesi agen.
      eventHook: true,
      subagentStatusLine: statusLineCommand,
      askText,
    }).map(sq).join(" ");
    // GOTCHA ADR-0094 #4: `--agents` TIDAK boleh ikut `.map(sq)` seperti flag lain — ia harus tetap
    // berbentuk `"$(cat …)"` supaya `sh -c` yang melahirkan sesi meng-expand-nya. Di-`sq` sekali
    // saja, claude menerima literal `$(cat /tmp/…)` sebagai definisi agen — dan itu tepat
    // kegagalan-senyapnya: JSON tak sah DIABAIKAN tanpa pesan, exit 0, NOL agen.
    const agentsArg = agentsFile ? `--agents "$(cat ${sq(agentsFile)})"` : "";
    const nativeAgentArgs = agent === "codex" ? codexAgentArgs.map(sq).join(" ") : "";
    // Skills library · skill global hanoman ke sesi agen (claude: `--add-dir`, codex/antigravity: symlink +
    // exclude — lihat skill-inject.ts). Fail-open: peringatan stderr saja, sesi tetap lahir.
    // `--add-dir` variadik, jadi ia HARUS argumen terakhir supaya tak menelan argumen lain.
    let skillsArg = "";
    try {
      const inj = injectGlobalSkills({ agent, cwd, tempDir: agentTempDir(id), hanomanHome: skillsHome() });
      for (const w of inj.warnings) process.stderr.write(`hanoman: ${w}\n`);
      if (agent === "claude" && inj.addDir) skillsArg = `--add-dir ${sq(inj.addDir)}`;
    } catch (e) {
      process.stderr.write(`hanoman: penyuntikan skill global gagal: ${(e as Error).message}\n`);
    }
    argv = (agent === "antigravity"
      ? [sq(agentBin(agent)), flags, ...(promptArg ? ["--prompt-interactive", promptArg] : [])]
      : [sq(agentBin(agent)), promptArg, flags, convArg, agentsArg, nativeAgentArgs, skillsArg])
      .filter(Boolean).join(" ");
  }

  // Env di depan perintah, bukan `new-session -e`: tmux menyerahkan sisa argv-nya ke shell,
  // jadi penugasan env bekerja di semua versi tmux sementara `-e` baru ada sejak 3.0.
  // Direktorinya dibuat di sini — `echo >> berkas` milik agen tak membuat direktori induk.
  const envPairs: string[] = [];
  // Hanya untuk agen claude: Console VPS / terminal biasa (`opts.command`) adalah shell mentah,
  // dan codex tak punya gerbang root ini. Dipasang sebelum env pemanggil supaya tetap bisa ditimpa.
  if (!opts.command && agent === "claude") {
    for (const [k, v] of Object.entries(rootBypassEnv())) envPairs.push(`${k}=${sq(v)}`);
  }
  // SPEC-862 · kedua agen, karena pembedanya bukan mesin sesinya melainkan siapa yang memegang tty.
  // Console VPS (ADR-0042) & terminal biasa (SPEC-236) sengaja di luar: di sana manusia MEMANG
  // mengetik, dan memaksa ssh gagal akan mematikan fiturnya.
  if (!opts.command) {
    for (const [k, v] of Object.entries(noTtyPromptEnv())) envPairs.push(`${k}=${sq(v)}`);
  }
  // SPEC-909 · ADR-0146 · kredensial & alamat pengirim event, hanya untuk sesi AGEN. Console VPS &
  // terminal biasa (`opts.command`) adalah shell mentah: tak ada hook di sana, jadi tak ada gunanya
  // membawa kredensialnya. Dipasang sebelum env pemanggil supaya tetap bisa ditimpa.
  if (!opts.command) {
    for (const [k, v] of Object.entries(sessionEventEnv(id))) envPairs.push(`${k}=${sq(v)}`);
  }
  if (opts.phaseFile) {
    mkdirSync(dirname(opts.phaseFile), { recursive: true });
    envPairs.push(`HANOMAN_PHASE_FILE=${sq(opts.phaseFile)}`);
  }
  if (!opts.command) {
    for (const [k, v] of Object.entries(phaseSessionAgentEnv(agent, opts.phaseFile))) envPairs.push(`${k}=${sq(v)}`);
  }
  if (opts.attachmentsDir) envPairs.push(`HANOMAN_ATTACHMENTS_DIR=${sq(opts.attachmentsDir)}`);
  // Env tambahan dari pemanggil lewat jalur yang sama.
  const runtime = opts.command ? null : agent;
  for (const [k, v] of Object.entries(agentEnvironment(runtime, opts.env ?? {}))) {
    if (v !== undefined && !(runtime === "antigravity" && ANTIGRAVITY_ENV_KEYS.some(key => key === k))) envPairs.push(`${k}=${sq(v)}`);
  }
  // ADR-0234 · env akun runtime (CLAUDE_CONFIG_DIR / CODEX_HOME).
  for (const [k, v] of Object.entries(account?.env ?? {})) envPairs.push(`${k}=${sq(v)}`);
  // Kredensial warisan yang dikosongkan operator: `claude` mewarisi env dari tmux server (lahir
  // dengan env server ini), jadi hanya `env -u` yang benar-benar melepasnya dari sesi baru.
  const unsets = [...(runtime === "antigravity" ? [] : ANTIGRAVITY_ENV_KEYS),
    ...(runtime === "antigravity" ? ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"] : []),
    ...(!opts.command ? [...suppressedInheritKeys(), ...hanomanDbInheritUnsets()] : []),
    // ADR-0234 · kredensial env yang mengalahkan login akun (CLAUDE_CODE_OAUTH_TOKEN dst).
    ...(account?.unset ?? []),
  ].flatMap((key) => ["-u", key]);
  let cmd = unsets.length ? ["env", ...unsets, ...envPairs, argv].join(" ")
    : envPairs.length ? `${envPairs.join(" ")} ${argv}` : argv;
  if (!opts.command) {
    const wrapped = sandboxCommand({
      command: cmd, worktree: cwd, phaseFile: opts.phaseFile, promptFile,
      agentConfigDir, eventDir, attachmentsDir: opts.attachmentsDir,
    });
    cmd = wrapped;
  }
  // SPEC-184 · direktori marker keputusan; hook Notification menulis absolute path di dalamnya.
  if (opts.decisionFile) mkdirSync(dirname(opts.decisionFile), { recursive: true });
  const bootstrap = runtime === "antigravity"
    ? createAntigravityEnvBootstrap(cmd, agentEnvironment(runtime, { ...process.env, ...opts.env })) : undefined;
  if (bootstrap) cmd = bootstrap.command;

  // Opsi global mendahului `new-session` dalam satu invokasi: window lahir sudah membawa
  // `remain-on-exit`, jadi proses yang mati seketika pun meninggalkan pane mati yang masih
  // bisa dibaca. Menyetelnya setelah new-session akan balapan dengan proses yang cepat mati.
  try {
    tmux(
    // tmux menyerahkan argumen perintah `new-session` ke `default-shell`, dan defaultnya adalah
    // shell login pemanggil di /etc/passwd. Saat hanoman jalan sebagai user service ber-shell
    // `/usr/sbin/nologin`, SETIAP pane lahir langsung mati ("Attempted login by UNKNOWN") dan tak
    // satu pun sesi terminal bisa hidup. Dipatok eksplisit — dan wajib mendahului `new-session`,
    // sama seperti remain-on-exit di bawah.
    "set-option", "-g", "default-shell", shellBin(), ";",
    "set-option", "-g", "remain-on-exit", "on", ";",
    "set-option", "-g", "status", "off", ";",
    // Prefix mati: tmux di sini adalah detail implementasi, dan C-b harus sampai ke claude.
    "set-option", "-g", "prefix", "None", ";",
    // SPEC-209 · riwayat claude hidup di scrollback pane tmux; klien hanya menerima layar
    // yang terlihat (ADR-0016). `mouse on` membuat tmux mengaktifkan mouse-reporting di terminal
    // klien, jadi wheel di xterm.js diteruskan → tmux → copy-mode → scroll riwayat ke atas/bawah.
    // history-limit dinaikkan dari default 2000 agar run panjang tak terpotong (capture pane mati
    // sudah baca -2000). ponytail: 50000 baris/pane; turunkan bila memori sesi berhari-hari mepet.
    "set-option", "-g", "mouse", "on", ";",
    "set-option", "-g", "history-limit", "50000", ";",
    "set-option", "-g", "default-terminal", "screen-256color", ";",
    "new-session", "-d", "-s", name(id), "-c", cwd, cmd, ";",
    "set-option", "-t", name(id), "@hanoman_project", projectId, ";",
    "set-option", "-t", name(id), "@hanoman_cwd", cwd,
    ...(bootstrap ? [";", "set-option", "-t", name(id), "@hanoman_env_bootstrap", JSON.stringify(bootstrap.receipt)] : []),
    );
  } catch (error) {
    if (bootstrap) cleanupAntigravityEnvBootstrap(bootstrap.receipt);
    throw error;
  }
  if (opts.specId) tmux("set-option", "-t", name(id), "@hanoman_spec", opts.specId);
  if (opts.flow) tmux("set-option", "-t", name(id), "@hanoman_flow", opts.flow);
  // SPEC-230 · branch integrasi sesi (mis. PRD prd/<slug>) → dipakai review/integrate ber-skop sesi.
  if (opts.branch) tmux("set-option", "-t", name(id), "@hanoman_branch", opts.branch);
  // SPEC-338 · mesin sesi ikut tersimpan di tmux — sumber kebenaran sesi tetap tmux, bukan DB.
  tmux("set-option", "-t", name(id), "@hanoman_agent", agent);
  if (account) tmux("set-option", "-t", name(id), "@hanoman_account", account.id);   // ADR-0234
  const kind = sessionKind({ ...opts, id }, projectId, cwd);
  // ADR-0228 · pane lead bukan pekerjaan backlog: kelas `terminal` supaya tak memakan slot cap agen.
  tmux("set-option", "-t", name(id), "@hanoman_launch_class",
    opts.command || kind === "terminal" || kind === "lead" ? "terminal" : "agent");
  // ADR-0164 · model/effort orchestrator + penanda orkestrasi → chip header sel terminal.
  if (!opts.command && opts.model) tmux("set-option", "-t", name(id), "@hanoman_model", opts.model);
  if (!opts.command && sessionEffort) tmux("set-option", "-t", name(id), "@hanoman_effort", sessionEffort);
  if (orchestrated) tmux("set-option", "-t", name(id), "@hanoman_orchestrated", "1");
  if (liveAgentDefs.length > 0) {
    const inherited = agent === "antigravity" ? { model: "inherit", effort: undefined } : { model: opts.model, effort: sessionEffort };
    const roster: SessionAgentMeta[] = liveAgentDefs.map((def) => ({
      ...(def.id ? { id: def.id } : {}), name: def.name,
      ...(def.model ?? inherited.model ? { model: def.model ?? inherited.model } : {}),
      ...(def.phase ? { phase: def.phase } : {}),
      ...(def.effort ?? inherited.effort ? { effort: def.effort ?? inherited.effort } : {}),
      // Berkas native dirender dengan `renderedDefs`, walau satu berkas Codex lain gagal ditulis.
      definitionHash: agentDefinitionHash(def, renderedDefs, agent, inherited),
      ...(def.timeoutSeconds ? { timeoutSeconds: def.timeoutSeconds } : {}),
    }));
    tmux("set-option", "-t", name(id), "@hanoman_agent_roster", JSON.stringify(roster));
  }
  if (opts.phaseFile) tmux("set-option", "-t", name(id), "@hanoman_phase_file", opts.phaseFile);
  // M-2 · ADR-0164 · fase yang SUDAH `done`/`skipped` SAAT SESI LAHIR (mis. sesi lama mode tunggal
  // tanpa invocation, diteruskan sebagai orchestrator baru) dicatat di sini, sebagai OPSI TMUX —
  // bukan variabel proses — supaya bertahan lintas restart server (pola @hanoman_agent, SPEC-338;
  // pty.ts tetap nol dependensi DB). `enrichPhases` memakainya supaya fase ini tak pernah dilabeli
  // ⚠ "missing" hanya karena tak ada invocation SESUDAH lahir.
  if (opts.phaseFile && opts.flow) {
    const rerun = new Set(opts.rerunPhases ?? []);
    const doneAtBirth = readPhases(opts.phaseFile, opts.flow)
      .filter((p) => (p.state === "done" || p.state === "skipped") && !rerun.has(p.name))
      .map((p) => p.name);
    if (doneAtBirth.length > 0)
      tmux("set-option", "-t", name(id), "@hanoman_done_at_birth", doneAtBirth.join(","));
  }
  if (opts.decisionFile) tmux("set-option", "-t", name(id), "@hanoman_decision_file", opts.decisionFile);
  // SPEC-909 · ADR-0146 · penanda "sesi ini bisa mengirim event". Sesi hidup TANPA penanda ini tak
  // akan dijawab lead — engine menotifikasinya sekali. Opsi window, bukan berkas: sumber kebenaran
  // sesi tetap tmux (pola @hanoman_agent, SPEC-338), jadi ia selamat dari restart server tanpa
  // registry apa pun. Sandbox menulis ke spool rw sempit yang direlay server ke route yang sama.
  if (!opts.command) tmux("set-option", "-t", name(id), "@hanoman_event_hook", "1");
  // SPEC-332 · fire-and-forget: respons HTTP tak boleh menunggu TUI siap. Gagal = diam, karena
  // jaminan mode goal sudah dipegang hook Stop di argv di atas.
  // SPEC-397 · ADR-0085 · kedua agen: codex-cli ≥ 0.146 punya mode goal native yang di-arm lewat
  // `/goal` yang sama. Tak ada gerbang versi CLI — pada codex lama `/goal` cuma jadi pesan chat yang
  // tak dipahami, verifikasi melaporkan gagal, dan gate sh tetap memegang jaminannya.
  if (opts.goal && !opts.command) void armGoalInTui(id, opts.goal, { agent }).catch(() => { /* best-effort */ });
  // SPEC-362 · sesi benar-benar BARU (cabang `existing` di atas sudah return lebih dulu — re-attach
  // ADR-0015 bukan sesi baru dan tak boleh melahirkan baris riwayat kedua).
  emitBirth({
    sessionId: id, projectId, specId: opts.specId, flow: opts.flow,
    kind,
    agent, model: opts.model, effort: opts.effort, branch: opts.branch, cwd, accountId: account?.id,
    ...(convId ? { agentSessionId: convId } : {}),
  });
  return { id, projectId, specId: opts.specId, flow: opts.flow, cwd, branch: opts.branch, exited: false, decision: false, agent,
    ...(account ? { accountId: account.id } : {}) };
}

// SPEC-332 · ADR-0073 — jalur KEDUA mode goal. Hook Stop (claude: `--settings`; codex: gate sh di
// `-c hooks.Stop`) adalah JAMINANNYA; ini jalur yang memasang mekanisme goal milik agen sendiri.
//
// claude: mengetik `/goal <kondisi>` membuat Claude Code men-set `activeGoal` miliknya, jadi `/goal`
// menampilkan status dan goal ikut dipulihkan saat sesi di-resume. Keduanya tak saling menghapus:
// sumber yang dibaca `/goal` saat mencari goal lama hanya session hooks registry, sementara hook
// kita hidup di settings.
//
// SPEC-397 · ADR-0085 — codex JUGA lewat sini. codex-cli 0.146.0 punya mode goal native (feature
// `goals`, tabel `thread_goals`, status line `Pursuing goal`/`Goal achieved`) yang MELANJUTKAN
// SENDIRI sesudah turn berakhir sampai objektif tercapai. Premis ADR-0074 ("codex tak punya padanan
// terverifikasi") benar di 0.142.5, salah di 0.146.0. Gate sh tetap terpasang — ia satu-satunya yang
// benar-benar membaca berkas fase & kotak `- [ ]`; konsekuensinya satu percobaan berhenti dievaluasi
// dua kali, dan itu diterima sadar (sudah begitu di claude sejak ADR-0073).
export type GoalArmOpts = {
  pollMs?: number; readyTries?: number; settleMs?: number; verifyTries?: number;
  // SPEC-397 · agen sesi: menentukan penanda apa yang dihitung sebagai "goal terpasang".
  agent?: Agent;
  // SPEC-397 · jeda antar potongan keystroke, dan berapa kali arming diulang bila tak terverifikasi.
  chunkMs?: number; sendTries?: number;
};

const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });
const paneText = (id: string): string => {
  try { return tmux("capture-pane", "-p", "-t", name(id)); } catch { return ""; }
};

/**
 * SPEC-409 · ADR-0091 · baca layar sebuah pane. Dipakai pintu deteksi otomatis hanoman-lead untuk
 * menurunkan pertanyaan sesi yang menunggu. Tanpa `-e` (cermin captureTranscript): lead menalar
 * atas teks polos, dan ANSI hanya jadi derau di prompt-nya. Pane mati pun boleh dibaca — itu
 * justru cara melihat layar terakhirnya (lihat `attach`).
 */
export function capturePane(id: string, lines = 200): string {
  try { return tmux("capture-pane", "-p", "-J", "-S", `-${lines}`, "-t", name(id)); }
  catch { return ""; }
}

/**
 * SPEC-409 · ADR-0091 · AC-8 · ketikkan jawaban ke pane sesi, lalu Enter. Sesi melanjutkan
 * pekerjaannya tanpa perubahan apa pun pada prompt maupun kontraknya — ia tak tahu siapa yang
 * menjawab.
 *
 * Dipotong ber-jeda dengan `goalChunks` yang sama seperti arming goal, karena jebakannya sama
 * (ADR-0085): TUI codex mengubah masukan yang datang dalam SATU burst ≥ 1024 karakter menjadi
 * `[Pasted Content N chars]`. Jawaban lead gampang melewati batas itu, dan degradasinya SENYAP —
 * pane tetap terlihat menerima teks.
 *
 * Baris baru diratakan jadi spasi: Enter di tengah teks akan mengirim jawaban setengah jadi.
 *
 * SPEC-452 · pane TIDAK selalu berupa kolom teks. Saat agen menampilkan dialog pilihan
 * (`AskUserQuestion`) layarnya widget daftar: burst apa pun yang lebih dari SATU karakter ditelan
 * tanpa jejak, dan `Enter` memilih baris yang sedang disorot — jadi jalur di bawah menjawab
 * "opsi 1" untuk setiap pertanyaan, apa pun isi keputusannya, tanpa satu pun sinyal gagal. Dialog
 * ber-kolom-jawaban-bebas karena itu dijawab lewat `answerChoiceDialog`; selain itu perilakunya
 * tak berubah satu byte pun.
 */
export async function sendToPane(id: string, text: string, chunkMs = 50, choices: string[] = []): Promise<boolean> {
  const p = getSession(id);
  if (!p || p.exited) return false;          // AC-10 · pane mati bukan sesi yang menunggu
  const line = text.replace(/\s*\r?\n\s*/g, " ").trim();
  if (!line) return false;
  try {
    const io = paneIO(id);
    const screen = readDialogScreen(io.capture());
    // SPEC-474 · layar rekap dialog berantai: tak ada yang perlu diketik, ia tinggal ditutup.
    // Prosa di sini ditelan tanpa jejak dan `Enter` kebetulan juga men-submit — menekan
    // tombolnya secara eksplisit adalah satu-satunya bentuk yang tak bergantung baris mana
    // yang sedang tersorot.
    if (screen?.kind === "review") return await submitReview(io, screen.submitRow);
    if (screen?.kind === "question") {
      // SPEC-485 · ADR-0102 · dialog multiSelect dijawab dengan MENCENTANG. Labelnya dipetakan ke
      // nomor baris lewat `resolveChoices` terhadap opsi LAYAR ITU SENDIRI, jadi kecocokannya
      // persis. Tanpa satu pun pilihan yang cocok, prosanya tetap disampaikan lewat kolom bebas —
      // dialognya tetap maju, hanya tanpa kotak tercentang.
      if (screen.multi && screen.submit.present) {
        const pick = resolveChoices(choices, screen.options).choices.map((c) => c.index);
        return await answerMultiSelectDialog(io, { pick, line, freeIndex: screen.freeIndex }, chunkMs);
      }
      if (screen.freeIndex !== null) return await answerChoiceDialog(io, screen.freeIndex, line, chunkMs);
      // SPEC-474 · varian ber-`preview` tak punya kolom bebas; catatannya dibuka tombol `n`.
      if (screen.notes) return await answerNotesDialog(io, line, chunkMs);
      // Dialog TANPA kolom bebas dan tanpa catatan (trust, prompt izin) sengaja tak disentuh:
      // di sana `Enter` memilih baris 1 yang memang berarti "ya", dan mengubahnya menukar bug
      // ini dengan regresi.
    }
    for (const chunk of goalChunks(line)) {
      io.literal(chunk);
      await sleep(chunkMs);
    }
    io.enter();
    return true;
  } catch { return false; }                   // sesi lenyap di tengah pengetikan
}

/** Beri nama kustom pada sesi (hidup ATAU sudah berakhir tapi panenya masih ada). Nama kosong = hapus nama
 * kustom. `false` = sesi tak ditemukan. Disimpan sebagai opsi tmux (pola @hanoman_agent). */
export function renameSession(id: string, rawName: string): boolean {
  if (!getSession(id)) return false;
  // Satu baris saja: FMT dipisah tab/newline, jadi karakter kontrol akan merusak parsing daftar sesi.
  const clean = rawName.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, SESSION_NAME_MAX);
  try {
    if (clean) tmux("set-option", "-t", name(id), "@hanoman_name", clean);
    else tmux("set-option", "-u", "-t", name(id), "@hanoman_name");
    return true;
  } catch {
    return false;
  }
}

/** Interrupt satu pane agen tanpa menyentuh proses/sesi tetangga. Escape adalah kontrak TUI
 * Claude/Codex untuk menghentikan giliran yang sedang berjalan; target tmux selalu id eksak. */
export function interruptPane(id: string): boolean {
  const pane = getSession(id);
  if (!pane || pane.exited) return false;
  try {
    tmux("send-keys", "-t", name(id), "Escape");
    return true;
  } catch {
    return false;
  }
}

/**
 * SPEC-474 · tutup dialog berantai yang SELURUH pertanyaannya sudah dijawab.
 *
 * Dipakai pintu deteksi lead sebagai langkah MEKANIS — tak ada yang perlu dipertimbangkan untuk
 * menekan `Submit answers`, jadi tak ada agen yang dipanggil untuknya. `false` bila layarnya
 * bukan layar rekap (fail-closed: jangan menekan apa pun di layar yang belum tentu itu).
 */
export async function submitPaneDialog(id: string): Promise<boolean> {
  const p = getSession(id);
  if (!p || p.exited) return false;
  try {
    const io = paneIO(id);
    const screen = readDialogScreen(io.capture());
    if (screen?.kind !== "review") return false;
    return await submitReview(io, screen.submitRow);
  } catch { return false; }
}

// Primitif pane untuk SELURUH interaksi dialog. Satu tempat supaya `sendToPane`,
// `submitPaneDialog`, dan (SPEC-899) jalur jawaban manusia tak bisa berselisih soal cara mengetik
// — dua titik tulis yang tak sepakat adalah pola kegagalan SPEC-431/448.
export const paneIO = (id: string): PaneIO => ({
  capture: () => capturePane(id, DIALOG_CAPTURE_LINES),
  literal: (s) => { tmux("send-keys", "-t", name(id), "-l", s); },
  enter: () => { tmux("send-keys", "-t", name(id), "Enter"); },
  // SPEC-485 · SATU panah per pemanggilan: terukur, empat `Down` dalam satu `send-keys` memindahkan
  // fokus satu baris saja (jebakan burst ADR-0085, kali ini pada tombol kendali).
  down: () => { tmux("send-keys", "-t", name(id), "Down"); },
  sleep,
});

// Cukup untuk satu layar dialog penuh (pertanyaan + opsi + keterangan + footer) tanpa menyeret
// scrollback panjang ke dalam setiap pengetikan.
const DIALOG_CAPTURE_LINES = 60;

// SPEC-397 · penanda "goal BENAR-BENAR terpasang", per agen.
//
// codex TIDAK boleh diverifikasi dengan substring `/goal`: saat kondisi terkirim sebagai burst
// ≥ 1024 karakter, TUI mengubahnya jadi `[Pasted Content N chars]`, slash-dispatch tak jalan, dan
// kondisinya masuk sebagai PESAN CHAT — yang pane-nya tetap menampilkan sebagai `/goal …`. Assertion
// substring karena itu lulus palsu persis untuk kegagalan yang paling mungkin terjadi. Penanda di
// bawah adalah teks yang hanya dipancarkan runtime goal codex sendiri.
//
// claude sengaja tetap memakai penanda lamanya: tak ada bukti terukur soal penanda mana yang
// dipancarkan Claude Code saat goal terpasang, dan menggantinya dengan tebakan hanya memindahkan
// risiko ke agen yang hari ini bekerja.
const GOAL_ARMED_MARKERS: Record<Agent, string[]> = {
  claude: ["/goal"],
  codex: ["Goal active", "Pursuing goal", "Goal achieved"],
  antigravity: [],
};

const goalArmed = (id: string, agent: Agent): boolean => {
  const text = paneText(id);
  return GOAL_ARMED_MARKERS[agent].some((m) => text.includes(m));
};

export async function armGoalInTui(id: string, condition: string, o: GoalArmOpts = {}): Promise<boolean> {
  const pollMs = o.pollMs ?? 500, readyTries = o.readyTries ?? 20;
  const settleMs = o.settleMs ?? 1200, verifyTries = o.verifyTries ?? 12;
  const chunkMs = o.chunkMs ?? 50, sendTries = o.sendTries ?? 3;
  const agent: Agent = o.agent ?? "claude";
  assertAntigravityLaunch(agent, condition);
  const line = goalOneLine(condition);
  if (!line) return false;
  // Tunggu pane menggambar sesuatu (TUI sudah hidup). Habis percobaan → kirim saja: yang hilang
  // hanyalah jalur kedua, sementara jaminan sudah dipegang hook Stop.
  for (let i = 0; i < readyTries; i++) {
    const p = getSession(id);
    if (!p || p.exited) return false;
    if (paneText(id).trim()) break;
    await sleep(pollMs);
  }
  await sleep(settleMs);
  // SPEC-397 · kirim → verifikasi → kirim ulang. Aman JUSTRU karena verifikasinya akurat: retry
  // hanya terjadi bila tak ada goal yang terpasang, jadi ia tak pernah menimpa goal yang hidup.
  // (Larangan "SEKALI kirim" yang lama lahir dari verifikasi yang tak bisa membedakan berhasil dari
  // gagal — dengan penanda per-agen, larangan itu tak lagi diperlukan.)
  for (let attempt = 0; attempt < sendTries; attempt++) {
    const p = getSession(id);
    if (!p || p.exited) return false;
    try {
      // `-l` = literal: tmux tak menafsirkan isi kondisi sebagai nama tombol. Dikirim TERPOTONG
      // ber-jeda karena deteksi paste codex bekerja per-burst PTY (ADR-0085).
      tmux("send-keys", "-t", name(id), "-l", "/goal ");
      for (const chunk of goalChunks(line)) {
        tmux("send-keys", "-t", name(id), "-l", chunk);
        await sleep(chunkMs);
      }
      tmux("send-keys", "-t", name(id), "Enter");
    } catch { return false; }   // sesi lenyap di tengah jalan
    for (let i = 0; i < verifyTries; i++) {
      if (goalArmed(id, agent)) return true;
      await sleep(pollMs);
    }
  }
  return false;
}

// Fase dibaca dari berkasnya, tidak disimpan: sesi yang selamat dari restart API tetap
// melaporkan fase yang benar tanpa map yang perlu dihidrasi ulang.
export function sessionPhases(id: string): Phase[] | null {
  const p = getSession(id);
  if (!p?.flow || !p.phaseFile) return null;
  return readPhases(p.phaseFile, p.flow);
}

function broadcast(a: Attachment, f: Frame): void {
  const msg = frame(f);
  for (const c of a.clients) c.send(msg);
}

// SPEC-812 · node-pty membaca dengan buffer tetap 1024 byte, jadi satu frame per chunk berarti
// ±128 frame/detik ≈ 966 kbit/detik per pane saat sesi ramai keluaran — untuk aliran yang terukur
// 26× kompresibel. Di localhost itu tak terasa; lewat tunnel ke ponsel ia terus mengisi antrean
// kirim, dan echo ketikan lahir di belakangnya. Jendela satu frame animasi menggabungkan tiap
// redraw menjadi satu frame (terukur 128 → 20 frame/detik) tanpa menambah latensi yang terasa
// untuk ketikan tunggal saat sesi diam.
const COALESCE_MS = 16;
// Burst yang lebih besar dari ini tak perlu menunggu jendelanya habis — ia sudah cukup besar untuk
// membayar ongkos framing-nya sendiri.
const COALESCE_MAX_BYTES = 64 * 1024;

export const trimScrollback = (s: string): string =>
  s.length > MAX_SCROLLBACK + SCROLLBACK_SLACK ? s.slice(-MAX_SCROLLBACK) : s;

// `pending` masuk ke `scrollback` HANYA di sini. Itu yang membuat replay scrollback ke klien baru
// tak pernah bisa menduplikasi byte yang masih menunggu siaran: scrollback selalu berakhir persis
// di tempat `pending` mulai.
function flushOutput(a: Attachment): void {
  if (a.flushTimer) { clearTimeout(a.flushTimer); a.flushTimer = undefined; }
  if (!a.pending) return;
  const d = a.pending;
  a.pending = "";
  a.scrollback = trimScrollback(a.scrollback + d);
  broadcast(a, { t: "data", d });
}

// Klien tmux mati bukan berarti sesi berakhir: kita bisa di-detach paksa, atau server API
// ditutup. Yang menentukan akhir adalah pane-nya — itulah yang di-poll di bawah.
function open(id: string): Attachment {
  const pty = spawnPty("attach-session", "-d", "-t", name(id));
  const a: Attachment = {
    pty, scrollback: "", clients: new Set(), lastPhases: "", pending: "",
  };
  pty.onData((d) => {
    a.pending += d;
    if (a.pending.length >= COALESCE_MAX_BYTES) flushOutput(a);
    else if (!a.flushTimer) a.flushTimer = setTimeout(() => flushOutput(a), COALESCE_MS);
  });
  pty.onExit(() => { if (attached.get(id) === a) drop(id); });
  attached.set(id, a);
  startPoll();
  return a;
}

// Lepas klien tmux; sesi tmux-nya jalan terus.
function drop(id: string): void {
  const a = attached.get(id);
  if (!a) return;
  // Byte terakhir sebuah sesi lahir tepat sebelum kliennya dilepas; menutup socket dengan
  // `pending` masih terisi berarti membuangnya.
  flushOutput(a);
  attached.delete(id);
  // ADR-0164 · review Task 9: `drop` adalah SATU-SATUNYA titik yang menghapus entri `attached`
  // (dipanggil `pty.onExit` untuk pane yang mati sendiri, `end()` untuk pane yang ditemukan mati
  // lewat poll, dan `killAll`/`detachAll`) — cache invocation fase sesi ini ikut dibuang di sini,
  // bukan hanya di `killSession`. Tanpa ini sesi yang berakhir tanpa lewat `killSession` (pane
  // yang mati sendiri, atau klien yang sekadar detach) meninggalkan entrinya menumpuk selamanya.
  phaseInvocations.delete(id);
  a.pty.kill();
  for (const c of a.clients) c.close();
  a.clients.clear();
}

// Pane-nya benar-benar mati: kabari penonton sebelum melepas klien.
function end(id: string, code: number): void {
  const a = attached.get(id);
  if (!a) return;
  // `exit` tak boleh mendahului keluaran yang mendahuluinya.
  flushOutput(a);
  broadcast(a, { t: "exit", code });
  drop(id);
  phaseDoneSeen.delete(id);   // R3 · pane mati; opsi tmux tetap membawanya bila pane mati dibaca lagi
}

// Fase yang dilaporkan agen (SPEC-162). Frame hanya lahir saat isinya berubah — kalau tidak,
// tiap tick poll akan membanjiri klien dengan daftar fase yang sama persis.
// Terima Pane yang sudah dipegang loop poll (punya flow+phaseFile): baca berkas fase langsung
// tanpa sessionPhases→getSession→listPanes lagi. SPEC-197: menghindari 1+K spawn `tmux list-panes`
// sinkron per tick 500ms saat K terminal terbuka.
// SPEC-433 · kunci dedup WAJIB memuat `complete`, bukan hanya `phases`. `complete` bisa berubah
// tanpa satu baris fase pun berubah: agen menulis `Execute done` (frame terkirim, complete=false
// karena plan masih `- [ ]`) lalu mencentang kotak terakhir. Dedup berkunci `phases` saja akan
// menelan frame itu dan pil "Selesai" tak pernah muncul — persis bentuk dedup lengket
// services/events.ts yang membuat pil palsu SPEC-402 tak bisa dikoreksi.
const phaseKey = (phases: Phase[], complete: boolean): string => JSON.stringify({ phases, complete });

// SPEC-433 · verdict "pekerjaan sesi ini sudah selesai", diturunkan dari sebuah Pane yang sudah di
// tangan. `sessionComplete` menyentuh disk hanya sesudah cek fase murni lolos — biayanya di ekor
// sesi, bukan sepanjang hidupnya.
const paneComplete = (p: Pane): boolean =>
  !!p.flow && !!p.phaseFile && sessionComplete(readPhases(p.phaseFile, p.flow), p.cwd, p.specId);

/**
 * SPEC-451 · verdict yang sama untuk pembaca DI LUAR jembatan WebSocket — denyut hanoman-lead
 * memutuskan nasib backlog yang sudah selesai dan tak punya klien terpasang. Sengaja satu fungsi
 * bersama `pollPhases`/`attach`: predikat yang disalin ke pemakai kedua adalah kelas bug SPEC-431
 * (`baseSha IS NULL`) dan SPEC-448 (`rootBypassEnv` yang tak menyeberang ke titik spawn kedua).
 *
 * `exited` sengaja TIDAK ikut ditanya: itulah seluruh isi SPEC-433 — di jalur sukses pane tak
 * pernah mati sendiri, jadi keduanya adalah fakta yang berdiri sendiri-sendiri.
 *
 * Ia BUKAN field di `SessionInfo`: `listSessions()` dipanggil governor tiap 10 dtk dan oleh siaran
 * events, dan verdict ini akan membayar `readdir` + `readFile` sepanjang hidup setiap sesi.
 */
export const sessionFinished = (id: string): boolean => {
  const p = getSession(id);
  return !!p && paneComplete(p);
};

// SPEC-1267 · varian asinkron untuk denyut lead (60 dtk): tak ada spawn tmux/baca berkas sinkron.
export const sessionFinishedAsync = async (id: string): Promise<boolean> => {
  const p = await getSessionAsync(id);
  return !!p && !!p.flow && !!p.phaseFile
    && sessionCompleteAsync(await readPhasesAsync(p.phaseFile, p.flow), p.cwd, p.specId);
};

// Berkas fase dibaca SEKALI per tick (memo mtime) dan dipakai untuk tampilan maupun verdict `complete`
// — dulu dibaca dua kali per pane tiap 500 ms (`phaseView` dan `paneComplete`).
async function pollPhases(p: Pane, a: Attachment): Promise<void> {
  if (!p.flow || !p.phaseFile) return;
  const raw = await readPhasesAsync(p.phaseFile, p.flow);
  const complete = await sessionCompleteAsync(raw, p.cwd, p.specId);
  if (attached.get(p.id) !== a) return;   // dilepas selagi berkas dibaca
  const phases = phaseView(p, raw);
  const json = phaseKey(phases, complete);
  if (json === a.lastPhases) return;
  a.lastPhases = json;
  broadcast(a, { t: "phase", phases, complete });
}

/**
 * ADR-0164 · review Task 9: HANYA menyimpan cache — tak lagi memanggil `getSession`/`pollPhases`.
 * Ini jalur HOOK (dipanggil dari route session-events dan route WS terminal): `getSession` sinkron
 * memaksa `execFileSync` tmux dan memblokir event loop sampai 916 ms saat mesin sibuk (SPEC-878,
 * lihat komentar `getSessionAsync`). Memanggilnya di sini tak perlu — tick poll async (≤ 500 ms,
 * `startPoll`) sudah membaca cache ini lewat `phaseView` pada pane segar, dan `phaseKey` memuat
 * `agent` sehingga siaran otomatis terjadi begitu isinya berubah, tanpa satu pun tmux tambahan.
 *
 * Sesi yang tak ditonton (`attached` kosong untuknya) tak disimpan sama sekali: `attach()` selalu
 * menghidrasi ulang lewat `refreshPhaseInvocations` sesudah WS tersambung, jadi cache untuk sesi
 * tanpa penonton hanya akan menumpuk tanpa pernah dibaca — dibuang di `drop()`/`killSession()`.
 */
export function setPhaseInvocations(sessionId: string, rows: PhaseInvocation[]): void {
  if (attached.has(sessionId)) phaseInvocations.set(sessionId, rows);
}

/** Test-only: intip cache tanpa tmux. */
export const __phaseInvocationsFor = (id: string): PhaseInvocation[] | undefined => phaseInvocations.get(id);

// SPEC-863 · cermin pollPhases: frame lahir hanya saat berubah, dan sumbernya `Pane` yang sudah
// dipegang loop poll — tak ada invokasi tmux tambahan, `#{alternate_on}` ikut di `FMT`.
function pollAlt(p: Pane, a: Attachment): void {
  if (p.altScreen === a.lastAlt) return;
  a.lastAlt = p.altScreen;
  broadcast(a, { t: "alt", on: p.altScreen });
}

let poll: NodeJS.Timeout | undefined;
// ponytail: satu `tmux list-panes` + satu bacaan berkas fase per 500ms untuk semua sesi
// terbuka. Ganti dengan hook `pane-died` + `wait-for` kalau terminal yang terbuka bersamaan
// pernah sampai puluhan.
let polling = false;
function startPoll(): void {
  if (poll) return;
  poll = setInterval(() => {
    // Tick yang masih menunggu jawaban tmux tak ditumpuk: saat mesin sibuk satu jawaban terukur
    // sampai 916 ms, dan tick berikutnya hanya akan menanyakan hal yang sama.
    if (polling) return;
    polling = true;
    // Snapshot attachment diambil SEBELUM tmux ditanya: attachment yang lahir atau diganti selagi
    // jawaban dalam perjalanan tak boleh dinilai dengan daftar pane yang lebih tua darinya — sesi
    // yang baru dilahirkan ulang dengan id yang sama akan terbaca "sudah mati".
    const snapshot = [...attached.entries()];
    // SPEC-402 · tick yang tak bisa bertanya ke tmux DILEWATI. Sebelumnya kegagalan invokasi
    // dibaca sebagai daftar kosong → `end(id, 0)` untuk setiap sesi yang sedang ditonton, yaitu
    // "— sesi berakhir (exit 0) —" pada agen yang masih bekerja. Diperparah dedup siaran di
    // services/events.ts: kebenaran (`exited:false`) tak pernah dikirim ulang, jadi pil "Selesai"
    // palsu itu LENGKET. Keadaan tak diketahui bukan bukti kematian.
    listPanesAsync().then(async (panes) => {
      const live = new Map(panes.map((p) => [p.id, p]));
      for (const [id, a] of snapshot) {
        if (attached.get(id) !== a) continue;   // dilepas atau diganti selagi tmux ditanya
        const p = live.get(id);
        if (!p) end(id, 0);            // sesinya dibunuh dari luar
        else if (p.exited) end(id, p.code);
        else {
          await pollPhases(p, a).catch(() => { /* berkas fase tak terbaca: tick berikutnya */ });
          pollAlt(p, a);
        }
      }
    }, () => { /* tak bisa bertanya ke tmux: tick dilewati (SPEC-402) */ }).finally(() => {
      polling = false;
      if (attached.size === 0 && poll) { clearInterval(poll); poll = undefined; }
    });
  }, POLL_MS);
  poll.unref();
}

// SPEC-860 · Replay adalah GAMBAR, bukan percakapan. Aliran pty memuat PERTANYAAN terminal —
// handshake attach tmux (`\x1b[c`, `\x1b[>c`, `\x1b[>q`, `\x1b[?996n`, `\x1b]10;?`, `\x1b]11;?`)
// dan pertanyaan program yang diteruskan tmux (`\x1b]4;n;?`, laporan ukuran XTWINOPS). Memutar
// ulangnya apa adanya membuat setiap klien baru MENJAWAB pertanyaan lama; tmux sudah lewat
// handshake DA-nya (`TTY_HAVEDA`) sehingga jawaban itu diteruskan ke pane sebagai KETIKAN —
// satu salinan `[?1;2c[>0;276;0c` di baris prompt agen per attach, menumpuk tiap reconnect.
// Tak satu pun bentuk di bawah ini menggambar apa pun, jadi membuangnya dari replay tak
// mengubah satu sel pun. Aliran HIDUP sengaja tak disentuh: di sana tmux memang menunggu
// jawabannya, dan attach pertama terukur bersih.
const TERMINAL_QUERY = new RegExp([
  "\\x1b\\[[?>=]?[0-9;]*c",                 // Device Attributes 1/2/3
  "\\x1b\\[>[0-9;]*q",                      // XTVERSION — `>` wajib, DECSCUSR `\\x1b[2 q` bukan ini
  "\\x1b\\[\\??[0-9;]*n",                   // DSR/DECDSR, termasuk `?996n` (skema warna)
  "\\x1b\\[\\??[0-9;]*\\$[py]",             // DECRQM & balasannya
  "\\x1b\\][0-9][0-9;]*\\?(?:\\x07|\\x1b\\\\)",   // OSC 4/10/11/12 `…;?`
  "\\x1bP[0-9]*[$+][a-z][^\\x1b]*\\x1b\\\\",      // DECRQSS & XTGETTCAP
  "\\x1b\\[(?:11|13|14|15|16|18|19|20|21)t",      // XTWINOPS laporan — berparameter TUNGGAL
].join("|"), "g");

export const stripTerminalQueries = (s: string): string => s.replace(TERMINAL_QUERY, "");

// SPEC-878 · definisinya pindah ke `@hanoman/shared` karena klien memakainya juga (balasan
// handshake milik sambungan yang sudah mati tak boleh ikut mengantre di klien). Diekspor
// ulang di sini supaya call site server dan test SPEC-860 tak bergeser.
export { isTerminalResponse };

// Pane mati tidak butuh klien tmux — attach ke sana tidak menggambar ulang apa pun.
// Putar ulang layarnya lalu tutup, persis seperti membuka kembali tab sesi yang berakhir.
function replayExited(c: Client, p: Pane, screen: string): void {
  if (screen.trim()) c.send(frame({ t: "data", d: stripTerminalQueries(screen.replace(/\n/g, "\r\n")) }));
  c.send(frame({ t: "exit", code: p.code }));
  c.close();
}

// SPEC-1267 · layar penuh sebagai frame reset: dikirim ke klien yang frame `data`-nya dibuang
// backpressure. Hanya layar yang terlihat (tanpa riwayat) — cukup untuk menyamakan kembali tampilan.
export async function screenResyncFrame(id: string): Promise<string | null> {
  try {
    const screen = await tmuxAsync("capture-pane", "-p", "-e", "-J", "-t", name(id));
    return frame({ t: "data", d: `\x1b[2J\x1b[H${stripTerminalQueries(screen.replace(/\n/g, "\r\n"))}` });
  } catch { return null; }
}

const CAPTURE_ARGS = (id: string) => ["capture-pane", "-p", "-e", "-J", "-S", "-2000", "-t", name(id)];

export function attach(id: string, c: Client): void {
  const p = getSession(id);
  if (!p) { c.close(); return; }
  if (p.exited) { replayExited(c, p, tmux(...CAPTURE_ARGS(id))); return; }
  attachLive(id, c, p);
}

// SPEC-1267 · jalur route WS terminal: pencarian pane dan capture-pane (pane mati) tak memblokir
// event loop yang sama dengan frame PTY sesi lain.
export async function attachAsync(id: string, c: Client): Promise<void> {
  const p = await getSessionAsync(id);
  if (!p) { c.close(); return; }
  if (p.exited) { replayExited(c, p, await tmuxAsync(...CAPTURE_ARGS(id))); return; }
  attachLive(id, c, p);
}

function attachLive(id: string, c: Client, p: Pane): void {
  const a = attached.get(id) ?? open(id);
  a.clients.add(c);
  // Scrollback lebih dulu untuk klien kedua; klien pertama digambar ulang oleh tmux sendiri.
  if (a.scrollback) c.send(frame({ t: "data", d: stripTerminalQueries(a.scrollback) }));
  // SPEC-863 · alasan yang sama dengan `phase` di bawah: siaran hanya lahir saat BERUBAH, jadi
  // klien yang mendarat di tengah alternate screen tak akan pernah mendapatnya. Prediksi klien
  // default `false`, dan tanpa baris ini ia akan meramal di dalam TUI layar penuh.
  a.lastAlt = p.altScreen;
  c.send(frame({ t: "alt", on: p.altScreen }));
  // Fase dikirim ke klien ini saja: `lastPhases` milik attachment sudah terisi kalau klien
  // pertama menerimanya, dan siaran ulang tak akan pernah sampai ke klien kedua.
  // SPEC-433 · dibaca dari `p` yang sudah di tangan, bukan `sessionPhases(id)` yang memanggil
  // getSession→listPanes lagi — dan verdict `complete` memang butuh cwd+specId milik pane itu.
  // Lewat sinilah pil "Selesai" selamat dari refresh & pindah sel: klien baru langsung diberi
  // verdict-nya, tak perlu menunggu berkas fase berubah lagi (yang takkan pernah terjadi).
  if (p.flow && p.phaseFile) {
    const raw = readPhases(p.phaseFile, p.flow);
    const phases = phaseView(p, raw);
    const complete = sessionComplete(raw, p.cwd, p.specId);
    a.lastPhases = phaseKey(phases, complete);
    c.send(frame({ t: "phase", phases, complete }));
  }
}

export const detach = (id: string, c: Client): void => { attached.get(id)?.clients.delete(c); };

// SPEC-860 · satu attachment menyiarkan ke SEMUA klien, jadi setiap penonton menjawab pertanyaan
// terminal yang sama; program hanya membaca satu, sisanya mendarat sebagai ketikan. Penjawabnya
// klien pertama attachment — ia pergi, penerusnya yang menjawab. `from` opsional: pemanggil
// internal (dialog TUI, papan tombol) bukan terminal dan tak pernah membalas apa pun.
export function writeTo(id: string, d: string, from?: Client): void {
  const a = attached.get(id);
  if (!a) return;
  // ADR-0228 · manusia mengetik di pane lead → kurir menahan suntikan event. Hanya ketikan dari
  // klien terminal (`from`), bukan pemanggil internal.
  if (from && id.startsWith("lead-") && !isTerminalResponse(d)) noteHumanInput(id);
  if (from && isTerminalResponse(d) && a.clients.values().next().value !== from) return;
  a.pty.write(d);
}

export function resize(id: string, cols: number, rows: number): void {
  attached.get(id)?.pty.resize(cols, rows);
}

export function killSession(id: string): boolean {
  phaseInvocations.delete(id);
  phaseDoneSeen.delete(id);
  const p = getSession(id);
  if (!p) return false;
  // SPEC-362 · capture SEBELUM kill: sesudah `kill-session` scrollback-nya tak ada lagi.
  const transcript = captureTranscript(id);
  drop(id);
  const bootstrapReceipt = p.agent === "antigravity"
    ? tmux("show-option", "-qv", "-t", name(id), "@hanoman_env_bootstrap").trim() : "";
  tmux("kill-session", "-t", name(id));
  if (bootstrapReceipt) { try { cleanupAntigravityEnvBootstrap(JSON.parse(bootstrapReceipt)); } catch { /* Invalid operator metadata is preserved. */ } }
  // Direktori ini eksklusif milik id sesi yang sudah di-resolve, berisi beberapa config/hook kecil.
  // Hapus sinkron agar return `killSession` juga menjadi batas lifecycle kredensial/instruksinya.
  cleanupAntigravityAgents({ cwd: p.cwd, sessionId: id });
  cleanupInjectedSkills(agentTempDir(id));
  try { rmSync(agentTempDir(id), { recursive: true, force: true }); } catch { /* temp opsional */ }
  try { rmSync(sessionEventDir(id), { recursive: true, force: true }); } catch { /* spool opsional */ }
  emitDeath({ sessionId: id, exitCode: p.exited ? p.code : null, transcript });
  // SPEC-816 · lampiran gambar sesi ini ikut mati. Fire-and-forget: `rm` async (rmSync memblokir
  // event loop, SPEC-742/ADR-0116) dan kegagalannya tak boleh menahan penutupan sesi.
  void dropSessionUploads(id).catch(() => { /* berkas sisa tak fatal */ });
  return true;
}

// Untuk test: buang tmux server hanoman seluruhnya.
export function killAll(): void {
  for (const id of [...attached.keys()]) drop(id);
  try { tmux("kill-server"); } catch { /* belum jalan */ }
}

// Untuk shutdown API: lepaskan klien tmux, biarkan sesinya jalan terus.
export function detachAll(): void {
  for (const id of [...attached.keys()]) drop(id);
}

// node-pty mem-publish prebuilds/*/spawn-helper dengan mode 0644. Tanpa exec bit setiap
// fork mati dengan "posix_spawnp failed", pesan yang tidak menyebut node-pty sama sekali.
// `postinstall` di package.json memperbaikinya, tapi pnpm melewati script itu saat tree
// sudah up-to-date — jadi terjemahkan errornya alih-alih membiarkan orang menebak.
//
// SPEC-403 (lanjutan, 2026-08-14) · penawarnya dipasang DI SINI, bukan di jalur boot mana pun.
// `ensureSpawnHelper` sebelumnya hanya dipanggil `hanoman start`; deployment yang menjalankan
// `node dist/server.js` langsung melewatinya, jadi setiap `npm i -g hanoman` mengembalikan
// terminal ke blank hitam sementara REST, tmux, dan WebSocket-nya semua sehat. `spawnPty` adalah
// satu-satunya tempat proses ini meng-exec node-pty: memasangnya di sini berarti tak ada jalur
// masuk yang bisa terlewat.
//
// Diperiksa ULANG pada setiap spawn (bukan sekali per proses): server berumur panjang yang dibiarkan
// hidup melewati `npm i -g hanoman` melihat `spawn-helper` kembali 0644 di bawah kakinya. Biayanya
// beberapa `stat` per sesi lahir; lihat `runner/src/spawn-helper.ts`. Bila spawn tetap gagal dengan
// `posix_spawnp`, perbaiki sekali lagi dan ulangi sebelum menyerah.
function spawnPty(...args: string[]): IPty {
  const resolve = createRequire(import.meta.url).resolve;
  const repair = () => ensureSpawnHelper(resolve, (m) => process.stdout.write(m));
  try {
    return spawnWithHelperRecovery(() => spawn("tmux", ["-L", socket(), "-f", "/dev/null", ...args], {
      name: "xterm-256color", cols: 80, rows: 24,
      env: agentEnvironment(null, process.env) as Record<string, string>,
    }), repair);
  } catch (e) {
    const msg = (e as Error).message;
    if (!msg.includes("posix_spawnp")) throw e;
    throw new Error(
      `${msg} — spawn-helper node-pty kemungkinan kehilangan exec bit. ` +
      `Jalankan: pnpm --filter ./server run postinstall`,
    );
  }
}
