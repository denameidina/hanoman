import { buildApp } from "./app";
import { createShutdown } from "./services/graceful-shutdown";
import { startModelDiscovery } from "./services/model-catalog";
import { prisma } from "./db";
import { startVpsMonitor } from "./services/vps-monitor";
import { startScheduler } from "./services/scheduler/engine";
import { startLead } from "./services/lead/engine";
import { registerBacklogSource } from "./services/scheduler/sources/backlog";
import { registerTriaseSource } from "./services/scheduler/sources/triase";
import { installSessionHistory, reconcileHistory } from "./services/session-history";
import { resumeReconciledSessions } from "./services/session-boot-resume";
import { installRuntimeAccounts } from "./services/runtime-accounts/install";
import { installEventTap } from "./services/logs/event-log";
import { installConsoleTap } from "./services/logs/console-tap";
import { getSetting } from "./services/settings";
import { detectOrphanWorktrees } from "./services/worktree-project";
import { installCustomAgents } from "./services/custom-agents";
import { seedBundledSkills } from "./services/bundled-skills";
import { reconcileAgentInvocations } from "./services/agent-invocations";
import { listSessions } from "./services/pty";
import { installTelegramGateway } from "./services/telegram/bootstrap";
import { installWebhooks } from "./services/webhooks/install";
import { startWebhookEngine } from "./services/webhooks/engine";
import { startAutoMerge } from "./services/auto-merge";
import { startWorktreeReaper } from "./services/worktree-reaper";
import type { AddressInfo } from "node:net";
import { assertRuntimeBoundary } from "./services/session-sandbox";
import { dbFilePath, resolveHardening, resolveHome } from "@hanoman/runner";
import { ensureSetupToken } from "./services/bootstrap";
import { secureHanomanHome } from "./services/secure-home";
import { startRetentionSweep } from "./services/retention";
import { startOverviewRecorder } from "./services/overview-recorder";
import { uploadDir } from "./services/uploads";
import { transcriptDir } from "./services/transcript-store";
import { startSessionEventRelay } from "./services/session-event-relay";
import { installRelayClient } from "./services/relay/client";
import { injectableFrom } from "./services/relay/dispatcher";
import { installSafeGlobalFetch } from "./services/safe-outbound-request";
import { exitGuarded } from "./services/exit-guard";

// Insiden 2026-09-25: `fetch()` global resolve hostname lewat `dns.lookup()` (threadpool) secara
// default. Satu lookup yang macet (jaringan sibuk/DNS lambat) meninggalkan thread OS yang TAK BISA
// dibatalkan, dan `process.exit()` (dipanggil `requestRestartForUpdate` saat tombol update ditekan)
// wajib `pthread_join` semua thread threadpool dulu sebelum keluar → satu lookup macet membekukan
// SELURUH proses selamanya (port tetap terikat, tak ada request yang pernah dibalas). Dipasang
// SEBELUM apa pun (config boot, katalog custom agent, dll) sempat memanggil fetch().
installSafeGlobalFetch();

// SPEC-215 · deteksi update default ON (registry HANOMAN_UPDATE_FETCH="1"), dibaca via resolver
// di services/update.ts. Test memuat buildApp dari app.ts (tak pernah server.ts) dan vitest.config
// memaksa "0" → tak pernah menyentuh jaringan.
const app = buildApp();
const port = Number(process.env.PORT ?? 8787);
// Localhost secara default. Sejak SPEC-169 hanoman punya auth (gate 401 di semua /api,
// termasuk upgrade WebSocket /api/terminal), tapi cookie `Secure` butuh TLS — jadi pola
// deploy yang direkomendasikan tetap: bind 127.0.0.1 di belakang reverse proxy (Caddy/nginx)
// yang menerminasi TLS. Production fail-closed bila bind bukan loopback (SPEC-761/ADR-0117).
const host = process.env.HOST ?? "127.0.0.1";
assertRuntimeBoundary(process.env, { uid: process.getuid?.(), host });
// Hook onClose wajib didaftarkan sebelum Fastify listen/ready. Relay memakai app.inject agar
// autentikasi dan parsing event tetap satu jalur, termasuk ketika event datang dari sandbox.
startSessionEventRelay(app);
// SPEC-1215 · ADR-0165 · dispatcher relay menjalankan request hub lewat `app.inject` pada app INI,
// jadi gate & handler-nya identik dengan request lokal. Dipasang sebelum config boot memulai sync.
installRelayClient(injectableFrom(app));
let stopModelDiscovery: (() => void) | undefined;
app.addHook("onClose", async () => { stopModelDiscovery?.(); });

// Jangan biarkan satu promise yatim (mis. sweep monitor saat DB kedip) menjatuhkan orchestrator
// tanpa jejak (SPEC-197). Log, jangan crash.
process.on("unhandledRejection", (err) => console.error("unhandledRejection:", err));
process.on("uncaughtException", (err) => console.error("uncaughtException:", err));

// Tutup rapi: onClose (app.ts) melepas klien tmux; sesi claude selamat — hidup di tmux server,
// bukan proses ini (ADR-0016). Lalu putus Prisma agar koneksi tak menggantung saat restart.
// Batas waktu wajib: tanpanya `app.close()` yang menggantung meninggalkan server yatim (lihat
// services/graceful-shutdown.ts).
const shutdown = createShutdown({
  close: async () => { await app.close(); await prisma.$disconnect(); },
  exit: (code) => exitGuarded(code),
});
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

const home = resolveHome();
const bootstrapReady = secureHanomanHome({
  home,
  files: [dbFilePath(process.env.DATABASE_URL!), `${home}/secret.key`, `${home}/setup.token`],
  directories: [uploadDir(), transcriptDir()],
}).then(() => prisma.user.count()).then(async (count) => {
  await secureHanomanHome({ home, files: [dbFilePath(process.env.DATABASE_URL!)] });
  if (count > 0) return;
  // SPEC-884 · ADR-0139 · token hanya lahir bila memang akan diminta. Sebelum ini ia dibuat dan
  // diumumkan tanpa syarat, jadi instalasi tanpa hardening menyuruh operator mencari berkas yang
  // tak pernah ditanyakan siapa pun — dan berkas rahasia itu tetap ditulis ke home tanpa guna.
  if (!resolveHardening(process.env)) {
    console.log("setup awal: buka dashboard dan ikuti wizard — tanpa hardening, akun pertama tak butuh token");
    return;
  }
  const proof = await ensureSetupToken(resolveHome());
  console.log(`setup admin memerlukan token di ${proof.path}; kedaluwarsa ${new Date(proof.expiresAt).toISOString()}`);
});

bootstrapReady.then(async () => {
  // Config DB harus menang SEBELUM katalog custom agent mem-probe runtime. Jika dibalik, gate
  // native agent dapat membaca `codex` dari env sementara PTY kemudian meluncurkan override DB.
  // Degradasinya tetap env/default bila DB/config side-effect sedang gagal.
  try {
    const { loadConfig } = await import("./config");
    const { applyConfigOnBoot } = await import("./services/config-apply");
    await loadConfig();
    await applyConfigOnBoot();
  } catch (e) {
    console.error("config runtime gagal dimuat — memakai env/default:", e);
  }
  // SPEC-450 · ADR-0094 · muat katalog custom agent & daftarkan sumbernya SEBELUM sesi pertama
  // bisa lahir — governor scheduler & denyut lead sama-sama bisa meluncurkan sesi pada tick
  // pertama. Ditunggu (bukan fire-and-forget): sesi yang lahir sebelum cache terisi akan lahir
  // TANPA custom agent, dan itu gejala senyap — argv-nya sah, agennya cuma tak ada.
  await installCustomAgents();
  // ADR-0233 · skill bundel paket (codex-image) masuk lapis global $HANOMAN_HOME/skills sebelum sesi
  // pertama lahir, supaya penyuntikan skill-inject sudah melihatnya. Fail-open di dalam.
  const skills = seedBundledSkills(home);
  if (skills.seeded.length || skills.updated.length)
    console.log(`skill bundel: di-seed ${skills.seeded.join(", ") || "-"} · diperbarui ${skills.updated.join(", ") || "-"}`);
  // Route HTTP juga dapat melahirkan sesi. Karena itu listen baru dibuka sesudah config dan
  // katalog siap; "sebelum scheduler tick" saja masih menyisakan race untuk request Start.
  return app.listen({ port, host });
}).then(async () => {
  console.log(`hanoman api ${host}:${port}`);
  // SPEC-481 · ADR-0100 · daftarkan tap webhook SEBELUM apa pun bisa menulis baris. Sebelum ini
  // tap diam, jadi peristiwa yang lahir di antara boot dan pemasangan hilang — dan itu senyap.
  await installWebhooks();
  // SPEC-362 · ADR-0079 · pasang hook riwayat SEBELUM apa pun bisa melahirkan sesi, lalu tutup
  // baris "berjalan" yang panenya sudah lenyap (tmux mati di luar hanoman: kill-server, reboot).
  installSessionHistory();
  // ADR-0234 · resolver akun runtime + snapshot SEBELUM sesi apa pun lahir dan sebelum auto-resume.
  await installRuntimeAccounts();
  // SPEC-1215 · ADR-0166 · tap event lokal (lahir/tutup sesi). Hook sesi kini aditif, jadi ia berdiri
  // di samping riwayat sesi, bukan menggantikannya.
  installEventTap({ transcriptEnabled: async () => (await getSetting()).logShipping.transcript });
  // SPEC-1217 · D4/AC-S3 · sadapan console dipasang di boot bila lajur `server` sudah menyala dari
  // Setting tersimpan — toggle setelahnya dilayani `updateRemoteControl()` tanpa restart.
  const bootSetting = await getSetting();
  if (bootSetting.logShipping.server) installConsoleTap();
  // SPEC-402 · `listSessions()` boleh MELEMPAR (kegagalan tmux ≠ tak ada sesi). Rekonsiliasi yang
  // berjalan atas daftar kosong palsu akan menutup baris riwayat sesi yang justru masih berjalan —
  // "selesai padahal belum" versi tabel. Lewati saja: barisnya tetap terbuka sampai boot berikutnya.
  try {
    const liveIds = listSessions().map((s) => s.id);
    // ADR-0169 · cutoff diambil SEBELUM reconcileHistory() menulis — reconcileHistory menstempel
    // SATU `reconciledAt` untuk seluruh sapuannya, jadi reconciledSpecIdsSince(cutoff) di dalam
    // resumeReconciledSessions() menangkap TEPAT sapuan boot ini, bukan reconcile lama.
    const reconcileCutoff = new Date();
    void reconcileHistory(liveIds)
      .then(async (n) => {
        if (n) console.log(`riwayat sesi: ${n} baris berjalan direkonsiliasi`);
        for (const row of await detectOrphanWorktrees()) {
          console.log(`worktree yatim: ${row.projectId} — ${row.count} menunggu konfirmasi di tab Worktrees`);
        }
        // ADR-0169 · begitu baris ditutup, backlog yang tadinya berjalan langsung dicoba
        // dilanjutkan otomatis — TANPA menunggu klik "Lanjutkan" manusia.
        // ADR-0235 · saklar `autoResumeSessions` (default MATI) mengatur SEMUA sesi — backlog & bebas.
        if (n && (await getSetting()).autoResumeSessions) {
          const { resumed, failed, deferred } = await resumeReconciledSessions(reconcileCutoff);
          if (resumed.length)
            console.log(`auto-resume: ${resumed.length} sesi dilanjutkan otomatis (${resumed.join(", ")})`);
          if (failed.length)
            console.log(`auto-resume: ${failed.length} sesi gagal dilanjutkan otomatis, lihat notifikasi (${failed.join(", ")})`);
          // ADR-0170 · tunduk cap/beban host: kandidat yang tak muat ditunda, bukan gagal —
          // notifikasi sudah tercatat per item, operator melanjutkan manual saat slot kosong.
          if (deferred.length)
            console.log(`auto-resume: ${deferred.length} sesi ditunda (cap/beban host penuh), lihat notifikasi (${deferred.join(", ")})`);
        }
      })
      .catch((e) => console.error("rekonsiliasi riwayat sesi:", e));
    void reconcileAgentInvocations(liveIds)
      .then((n) => { if (n) console.log(`custom agent: ${n} invocation ditandai abandoned`); })
      .catch((e) => console.error("rekonsiliasi invocation custom agent:", e));
  } catch (e) {
    console.error("rekonsiliasi riwayat sesi dilewati — tmux tak terbaca:", e);
  }
  // SPEC-476 · ADR-0096 · gateway baru boleh polling sesudah server menerima request, katalog
  // custom agent terpasang, dan hook history siap. API base selalu loopback: session operator
  // berjalan di proses lokal walau HTTP publik bind ke alamat lain.
  // SPEC-477 · config sudah dimuat sebelum installCustomAgents; gateway membaca resolver yang sama.
  const boundPort = (app.server.address() as AddressInfo).port;
  await installTelegramGateway(app, { apiBase: `http://127.0.0.1:${boundPort}` });
  startVpsMonitor(); // healthcheck 5 menit + audit harian (SPEC-164)
  stopModelDiscovery = startModelDiscovery();
  registerBacklogSource(); // SPEC-295 · daftarkan checker backlog sebelum engine tick pertama
  registerTriaseSource(); // SPEC-297 · daftarkan checker triase sebelum engine tick pertama
  startScheduler(); // SPEC-294 · ADR-0072 · engine scheduler in-process (timer .unref, app.ts bebas-timer)
  // SPEC-409 · ADR-0091 · denyut hanoman-lead (in-process, cermin scheduler). Master switch default
  // MATI: tick pertama membaca Setting dan langsung kembali bila lead tak dinyalakan operator (AC-30).
  startLead();
  // SPEC-481 · ADR-0100 · worker antrean webhook (in-process, cermin scheduler). Idle penuh saat
  // tak ada baris `pending` — biayanya satu query ringan tiap 2 detik.
  startWebhookEngine();
  // SPEC-486 · ADR-0103 · sweep auto-merge (in-process, cermin scheduler). Idle penuh saat tak
  // ada backlog selesai dalam 24 jam terakhir: biayanya satu query ringan tiap menit, dan nol
  // sentuhan git selama tak ada project/spec yang meng-opt-in.
  startAutoMerge();
  // SPEC-742 · ADR-0116 · penyapu worktree yang sudah dilepas ke `.worktrees/.trash` (in-process,
  // cermin scheduler). Sapuan pertamanya jalan SEKARANG dan itulah pemulihan crash-nya: entri yang
  // tertinggal karena proses mati di tengah penghapusan dibereskan di sini, bukan menunggu operator
  // menutup sesi berikutnya.
  startWorktreeReaper();
  startRetentionSweep();
  // ADR-0220 · perekam menit menunggu & sampel limit untuk Overview (in-process, timer .unref).
  startOverviewRecorder();
}).catch((err) => { console.error("listen gagal:", err); exitGuarded(1); });
