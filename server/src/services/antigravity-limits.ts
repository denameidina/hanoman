import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AntigravityLimitsDTO, LimitWindow, LimitSeverity } from "@hanoman/shared";
import { effectiveStr } from "../config";
import { antigravityVersionInfo } from "./antigravity-version";

// ADR-0224 — limit langganan Antigravity CLI (`agy`).
//
// Antigravity TIDAK menulis kuotanya ke disk (beda dari codex, ADR-0074) dan tak punya subcommand
// usage. CLI-nya sendiri mengambil kuota dari Cloud Code API Google
// (`v1internal:retrieveUserQuotaSummary`, terbaca dari `quota_manager.go` di biner `agy` 1.4.2) lalu
// menyimpannya di memori. Pola yang dipakai karena itu cermin limit claude (`services/limits.ts`):
// baca token OAuth HIDUP milik agy, panggil endpoint yang sama dengan yang dipanggil agy, petakan.
//
//   { groups: [{ displayName: "Gemini Models", buckets: [
//       { bucketId: "gemini-weekly", window: "weekly", resetTime: "…Z", remainingFraction: 0.96 },
//       { bucketId: "gemini-5h",     window: "5h",     resetTime: "…Z", remainingFraction: 1 } ] },
//     { displayName: "Claude and GPT models", buckets: [ … ] }] }
//
// Batas yang dinyatakan apa adanya:
// - Endpoint `v1internal` TIDAK didokumentasikan. Bentuk yang tak dikenali → `unavailable`/`stale`,
//   tak pernah angka karangan.
// - Token TIDAK pernah di-refresh di sini: refresh token milik agy, dan memutarnya sendiri bisa
//   me-logout CLI yang sedang jalan (alasan yang sama dengan limit claude). Token akses agy berumur
//   ±1 jam; saat agy tak berjalan token kedaluwarsa dan hasilnya `stale` (data terakhir) atau
//   `unavailable` — tanpa satu pun panggilan jaringan dengan token basi.
// - Sumber token hanya Keychain macOS (go-keyring: service `gemini`, akun `antigravity`). Di platform
//   lain agy memakai secret-service/berkas yang lokasinya belum terverifikasi → `unavailable`.

const QUOTA_PATH = "/v1internal:retrieveUserQuotaSummary";
const AGY_QUOTA_URL = `https://daily-cloudcode-pa.googleapis.com${QUOTA_PATH}`;
const LEGACY_QUOTA_URL = `https://cloudcode-pa.googleapis.com${QUOTA_PATH}`;
const installedVersion = async () => (await antigravityVersionInfo()).version;
// Endpoint internal Google, bukan endpoint kita: lebih jarang dari claude (30 dtk) sudah cukup untuk
// angka yang bergerak per jam/minggu.
const TTL_MS = 60_000;
// Token yang tinggal sesingkat ini dianggap sudah kedaluwarsa — jangan kirim token yang mati di jalan.
export const EXPIRY_SKEW_MS = 30_000;

let lastOk: AntigravityLimitsDTO | null = null;
let freshUntil = 0;

const UNAVAILABLE: AntigravityLimitsDTO = { status: "unavailable", windows: [], fetchedAt: null };

export type AgyToken = { accessToken: string; expiry: number | null };
type SecurityRun = (args: string[]) => string;
const securityRun: SecurityRun = (args) =>
  execFileSync("security", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

/**
 * Token agy dari Keychain. go-keyring menyimpannya sebagai `go-keyring-base64:<base64(JSON)>`
 * dengan bentuk `{ token: { access_token, expiry, … }, … }` (terukur agy 1.4.2, 2026-10-18).
 */
/** ADR-0234 · parse isi Keychain/slot agy (`go-keyring-base64:` opsional) → token akses + kedaluwarsa. */
export function parseAgyToken(raw: string): AgyToken | null {
  try {
    let s = raw.trim();
    const prefix = "go-keyring-base64:";
    if (s.startsWith(prefix)) s = Buffer.from(s.slice(prefix.length), "base64").toString("utf8");
    const tok = (JSON.parse(s) as { token?: { access_token?: unknown; expiry?: unknown } })?.token;
    if (typeof tok?.access_token !== "string" || !tok.access_token) return null;
    const expiry = typeof tok.expiry === "string" ? Date.parse(tok.expiry) : NaN;
    return { accessToken: tok.access_token, expiry: Number.isFinite(expiry) ? expiry : null };
  } catch { return null; }
}

export function readAgyToken(run: SecurityRun = securityRun): AgyToken | null {
  try { return parseAgyToken(run(["find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"])); }
  catch { return null; }
}

const agyHome = (): string => join(homedir(), ".gemini", "antigravity-cli");

/** Project Cloud Code default agy — dikirim apa adanya bila ada; endpoint tetap menjawab tanpanya. */
export function defaultProject(): string | null {
  try { return readFileSync(join(agyHome(), "cache", "default_project_id.txt"), "utf8").trim() || null; }
  catch { return null; }
}

const severityOf = (pct: number): LimitSeverity =>
  pct >= 90 ? "critical" : pct >= 70 ? "warning" : "normal";

// Label dari `window` milik bucket, bukan dari `bucketId` — id adalah kunci internal Google.
function windowLabel(window: string): string {
  if (window === "5h") return "Sesi 5 jam";
  if (window === "weekly") return "Mingguan";
  return window;
}

// Nama grup dipendekkan supaya muat di popover; nama asli tetap dipakai bila tak dikenali.
function groupLabel(name: string): string {
  if (/^gemini/i.test(name)) return "Gemini";
  if (/claude/i.test(name) && /gpt/i.test(name)) return "Claude/GPT";
  return name;
}

type RawBucket = { bucketId?: string; window?: string; resetTime?: string; remainingFraction?: number };
type RawGroup = { displayName?: string; buckets?: RawBucket[] };

export function mapQuota(json: unknown): LimitWindow[] {
  const groups = (json as { groups?: unknown } | null)?.groups;
  if (!Array.isArray(groups)) return [];
  return (groups as RawGroup[]).flatMap((g) => {
    const group = groupLabel(g.displayName ?? "");
    return (Array.isArray(g.buckets) ? g.buckets : []).flatMap((b): LimitWindow[] => {
      if (typeof b.remainingFraction !== "number" || !b.bucketId) return [];
      const remaining = Math.max(0, Math.min(1, b.remainingFraction));
      const usedPct = Math.round((1 - remaining) * 100);
      const label = windowLabel(b.window ?? "");
      return [{
        key: `antigravity:${b.bucketId}`,
        label: group ? `${group} · ${label}` : label,
        usedPct,
        resetsAt: b.resetTime ?? null,
        severity: severityOf(usedPct),
        // API tak punya padanan `is_active` claude. Yang paling dekat: bucket yang HABIS.
        isActive: remaining === 0,
      }];
    });
  });
}

function fallback(): AntigravityLimitsDTO {
  return lastOk ? { ...lastOk, status: "stale" } : UNAVAILABLE;
}

export type AntigravityLimitsDeps = {
  platform: NodeJS.Platform;
  token: () => AgyToken | null;
  project: () => string | null;
  version: () => Promise<string | null>;
  fetch: typeof fetch;
  now: () => number;
};

const prodDeps: AntigravityLimitsDeps = {
  platform: process.platform,
  // `HANOMAN_ANTIGRAVITY_LIMITS_FETCH=0` mematikan sumbernya sama sekali (cermin
  // `HANOMAN_UPDATE_FETCH`): suite test server berjalan di macOS operator, dan route ini tak boleh
  // membaca Keychain asli lalu memanggil Google dari dalam test.
  token: () => (effectiveStr("HANOMAN_ANTIGRAVITY_LIMITS_FETCH") === "0" ? null : readAgyToken()),
  project: defaultProject,
  version: installedVersion,
  fetch: (...a) => fetch(...a),
  now: Date.now,
};

/** Sumber kuota bersama untuk akun bawaan dan akun runtime terdaftar (ADR-0224/0234). */
export async function fetchAgyWindows(
  tok: AgyToken, project: string | null, f: typeof fetch,
  readVersion: () => Promise<string | null> = installedVersion,
): Promise<LimitWindow[] | null> {
  const version = await readVersion();
  const body = JSON.stringify(project ? { project } : {});
  const signal = AbortSignal.timeout(5000);

  async function request(url: string, userAgent: string): Promise<LimitWindow[] | null> {
    try {
      const res = await f(url, {
        method: "POST",
        headers: { authorization: `Bearer ${tok.accessToken}`, "content-type": "application/json", "user-agent": userAgent },
        body,
        signal,
      });
      if (!res.ok) return null;
      const windows = mapQuota(await res.json());
      return windows.length ? windows : null;
    } catch { return null; }
  }

  if (version) {
    // agy 1.5.19: UA tanpa versi melewatkan Gemini. Host cloudcode-pa bisa menjawab 100%
    // sisa Gemini saat daily-cloudcode-pa sudah mencatat pemakaian, sesuai angka di /usage.
    const windows = await request(AGY_QUOTA_URL, `antigravity/cli/${version} (hanoman)`);
    if (windows || signal.aborted) return windows;
  }

  return request(LEGACY_QUOTA_URL, "antigravity (hanoman)");
}

async function fetchQuota(deps: AntigravityLimitsDeps): Promise<AntigravityLimitsDTO> {
  if (deps.platform !== "darwin") return fallback();
  const tok = deps.token();
  if (!tok) return fallback();
  if (tok.expiry !== null && tok.expiry - EXPIRY_SKEW_MS <= deps.now()) return fallback();
  const windows = await fetchAgyWindows(tok, deps.project(), deps.fetch, deps.version);
  if (!windows) return fallback();
  const dto: AntigravityLimitsDTO = { status: "ok", windows, fetchedAt: new Date(deps.now()).toISOString() };
  lastOk = dto;
  return dto;
}

export async function getAntigravityLimits(deps: AntigravityLimitsDeps = prodDeps): Promise<AntigravityLimitsDTO> {
  if (lastOk && deps.now() < freshUntil) return lastOk;
  const dto = await fetchQuota(deps);
  if (dto.status === "ok") freshUntil = deps.now() + TTL_MS;
  return dto;
}

// Untuk test: bersihkan cache & fallback antar kasus.
export function _resetAntigravityLimitsCache(): void { lastOk = null; freshUntil = 0; }
