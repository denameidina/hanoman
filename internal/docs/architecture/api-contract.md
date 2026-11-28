# API contract

REST + **WebSocket (terminal + events)** + HTTP GET (initial load). Semua di bawah `/api`. Tidak
ada SSE, tidak ada `/runs`, `/triggers`, maupun `/webhooks` — dicabut bersama runner headless
(ADR-0024). Data real-time dashboard (backlog/sesi/notifikasi/limits/vps) **didorong** lewat satu
WebSocket siar `GET /events/ws` (SPEC-199, ADR-0039) — bukan lagi polling. Terminal PTY punya
WebSocket per-sesi tersendiri. Endpoint HTTP GET tiap sumber tetap ada untuk paint pertama.
Kanal sync `GET /api/sync/ws` juga tak lagi satu arah sejak SPEC-919/ADR-0147: klien menaikkan
snapshot sesi hidupnya di atas socket yang sama.

> **MCP adalah KLIEN kontrak ini, bukan permukaan kedua** (SPEC-482 · ADR-0099). `hanoman mcp`
> memanggil endpoint di dokumen ini lewat HTTP dengan agent token yang sama, jadi tak ada satu pun
> endpoint yang lahir untuknya dan gate `onRequest` tetap satu-satunya otorisasi. Katalog toolnya
> ada di `shared/src/mcp-catalog.ts`, dan `server/test/mcp-capability.test.ts` mengikat capability
> yang dijanjikan tiap tool ke `capabilityForRoute` — kalau peta route→capability berubah dan
> katalognya tidak, testnya merah. Tool yang **mengeksekusi** (`POST /terminal/sessions`, seluruh
> `/vps*`) berikut `integrate`, `DELETE /specs/:id`, dan `PATCH /specs/:id {stage}` sengaja **tak
> punya tool**. SPEC-804/ADR-0120 menambah `POST /specs/:id/done` (memindahkan stage) — ia **juga
> tak punya tool MCP**, alasan yang sama; agen memakainya lewat REST dengan `backlog:write`.
> ADR-0218 · `POST /specs/:id/reviewed` **punya** tool `hanoman_backlog_mark_reviewed` (mode `write`).

> **Host matrix (SPEC-761, ADR-0117):** host di `HANOMAN_PUBLIC_ORIGINS` hanya melayani static UI,
> `GET /health`, dan `/help/**`; request API lain ditolak sebelum auth. Host di
> `HANOMAN_CONTROL_ORIGINS` menolak `/help/**` dan berada di belakang SSO/MFA/VPN/access proxy.
> Host tak dikenal ditolak. Di dalam host control, gate auth membalas **401** tanpa cookie
> `hn_session`, kecuali `GET /auth/status`, `POST /auth/login`, `POST /auth/setup`, dan
> `GET /agent-integration.md`. Origin app tetap bind loopback; forwarded IP hanya dipercaya dari
> hop/CIDR `HANOMAN_TRUST_PROXY`.
>
> **Agent token (SPEC-257 · ADR-0065):** jalur auth **kedua** untuk AI agent eksternal —
> `Authorization: Bearer <token>` digerbang gate yang sama,
> lalu ditegakkan **capability per-domain read/write** (write⊇read). Cookie sesi berperan `admin` =
> akses penuh; agen tanpa capability → **403** `{ need }`; master switch `Setting.agentAccessEnabled` off →
> **401**. Lihat `## Agent tokens` di bawah.
>
> **Peran `client` (SPEC-617 · [ADR-0110](../adr/0110-portal-klien-read-only.md)):** sesi cookie tak
> lagi setara. `User.role === "client"` ditolak **403** `{ error: "portal klien: baca-saja" }` di
> **seluruh** `/api` kecuali allowlist `services/client-access.ts` — `GET|HEAD /portal/**`,
> `POST /portal/projects/:id/tickets` (SPEC-626 · [ADR-0111](../adr/0111-portal-klien-kirim-tiket.md) —
> satu-satunya tulis, dibuka sebagai **bentuk path**, bukan sebagai method), apa pun di
> `/help/**`, `POST /auth/logout`, `POST /auth/change-password`. **Deny-by-default:** endpoint baru
> tertutup bagi klien sampai sengaja ditaruh di allowlist itu; tak ada daftar larangan yang harus
> dirawat. Gerbangnya duduk **sebelum** bypass `/sync` & `/help` sehingga allowlist adalah pernyataan
> lengkapnya, dan berlaku juga untuk upgrade WebSocket (`/terminal/**/ws`, `/events/ws`).

## Auth
```
GET  /auth/status         -> { needsSetup: bool, user: {id,email,role,createdAt}|null }   # control host
POST /auth/setup          { email, password, setupToken? } # control host; 403 proof salah/expired;
#   HANYA saat 0 user; tepat satu create atomik menang; set cookie; token one-use 15 mnt; 409 sesudah tertutup
#   SPEC-884 · `setupToken` WAJIB hanya saat hardening menyala; /auth/status membawa setupTokenRequired
#   ADR-0204 · /auth/status membawa `setupTokenPath` (lokasi berkas setup.token di HANOMAN_HOME) HANYA saat
#   hardening menyala DAN belum ada akun; berkasnya hilang bersama token yang sudah dikonsumsi. Yang terbuka
#   lokasinya, bukan isinya. AuthScreen memakainya untuk menunjukkan di mana token dibaca.

# SPEC-884 · ADR-0139 · wizard setup awal. Publik BERSYARAT: hanya selama 0 user; sesudah itu cookie.
GET  /setup/status        -> { needed, deployment: "local"|"public", hardening, hardeningLocked,
#                              supervised, setupTokenRequired, prerequisites: [{id,label,ok,detail}] }
POST /setup               { deployment, hardening, acknowledgedUnhardened? }
#   -> { restart: "self"|"manual" }   # "self" hanya bila HANOMAN_SUPERVISOR=1
#   400 prerequisites-missing + missing[] bila hardening diminta tapi prasyarat merah (tak menulis apa pun)
#   409 hardening-locked  bila hardening dipasang di luar config.env (systemd/shell)
#   429 too many attempts (limiter sama dengan /auth/setup)
POST /auth/login          { email, password }   # set cookie; 401 generic; 429 throttled; 400 body cacat
POST /auth/logout         # 204; hapus sesi + clear cookie
GET  /auth/users          -> UserView[]                          # sesi
POST /auth/users          { email, password }   -> UserView      # invite OPERATOR (role=admin); 409 email dipakai
DELETE /auth/users/:id    # 204; 400 bila admin TERAKHIR (SPEC-617 — bukan "user terakhir")
POST /auth/change-password { currentPassword, newPassword }  # 200 + cookie baru (cabut sesi lain); 400 password lama salah
#   UserView = { id, email, role, createdAt } — tak pernah membawa passwordHash. password min 8 saat setup/invite/ganti.
#   role: "admin" (operator) | "client" (portal baca-saja). Akun klien dibuat lewat /client-accounts,
#   BUKAN /auth/users — memisahkannya menutup jalan memutar mengubah kredensial admin lewat pintu klien.
```

## Portal klien (SPEC-617 · [ADR-0110](../adr/0110-portal-klien-read-only.md) · SPEC-626 · [ADR-0111](../adr/0111-portal-klien-kirim-tiket.md)) — sesi cookie klien; BACA terbuka bagi agen lewat `portal:read` (ADR-0195)

Permukaan untuk `User.role === "client"`. Sumber datanya **sama** dengan dashboard operator
(`liveSpecs()` + `prisma.ticket`) — tak ada pipeline data kedua; yang berbeda hanya proyeksinya.
`capabilityForRoute` memetakan **GET** `portal/**` ke `portal:read` dan **semua tulis** ke COOKIE_ONLY
([ADR-0195](../adr/0195-portal-klien-dilihat-agen-atas-nama-klien.md)). Agent token tak punya `req.user`, jadi handler
mensyaratkan `?asClient=<id akun klien>` eksplisit untuk principal agen (`services/portal-principal.ts`):
tanpa itu **400**, bukan akun ber-role klien **404**, dan sesi cookie klien **selalu menang** atas parameter itu
(tanpa prioritas itu `?asClient` jadi IDOR antar-klien). Kirim tiket dan chat (mulai sesi, kirim pesan) tetap
cookie-only: itu bertindak SEBAGAI klien.

```
GET /portal/projects[?page=&limit=]         -> { items: [{ id, name, chatEnabled }], total, page, pageSize }   # HANYA project yang ditugaskan
#   chatEnabled (ADR-0211) = gerbang chat (master switch ∧ akses), SAMA dengan route chat di bawah. Boolean saja:
#   model, effort, batas, dan kuota TIDAK ikut. Klien memakainya untuk menampilkan tab chat tanpa probe.
GET /portal/projects/:id/backlog?page=&limit=  -> { items: PortalSpec[], total, page, pageSize }
GET /portal/projects/:id/backlog/:specId    -> PortalSpec
GET /portal/projects/:id/tickets?page=&limit=  -> { items: PortalTicket[], total, page, pageSize }
GET /portal/projects/:id/tickets/:ticketId  -> PortalTicket & { detail }
#   PortalSpec   = { id, title, priority, stage, objective, createdAt, startedAt, doneAt }
#   PortalTicket = { id, number, category, title, status, createdAt }   status = publicStatus() (SPEC-293)
#   Proyeksi = allowlist field EKSPLISIT di shared/src/portal.ts (bukan Omit<> — kolom Prisma baru
#   tak boleh ikut senyap). payload/author/baseSha/headSha/branchFrom/dependsOn/sourceHistory dan
#   reporterEmail/shareToken/accessKeyHash TIDAK pernah menyeberang.
#   SPEC-647 · ADR-0107 · ketiga daftar portal beramplop `Paginated` dan menerima page+limit. UI
#   portal mengirim KEDUANYA untuk backlog & tiket (limit tanpa page = plafon, bukan halaman —
#   jebakan terukur SPEC-523); pemilih project sengaja meminta daftar penuh, karena project
#   terpilih yang jatuh dari halaman mematahkan "perpindahan halaman mempertahankan konteks".
#   404 untuk project yang bukan miliknya — TAK TERBEDAKAN dari project yang tak ada (preseden Help
#   Center ADR-0062: kalau beda, portal jadi alat enumerasi nama project). Id item juga bukan jalan
#   pintas: …/p1/backlog/SPEC-2 milik project lain tetap 404.
#   TEPAT SATU route tulis di namespace ini (di bawah) — dijaga test terhadap tabel route Fastify.

POST /portal/projects/:id/tickets           -> 201 PortalTicket        # multipart/form-data
#   field: category (bug|fitur|pertanyaan|lainnya) · title ≤200 · detail ≤10 000 · files (≤3, ≤5 MB,
#   image/png|jpeg|webp — berkas yang ditolak DI-SKIP tanpa membatalkan submit).
#   reporterEmail diambil dari AKUN (req.user.email), tak pernah dari body. Tak ada honeypot
#   (`hc_trap` hanya milik jalur publik) dan rate-limit berbasis AKUN, bukan IP:
#   HANOMAN_PORTAL_TICKET_RATE_PER_MIN (default 5/mnt) lalu bucket per-project yang SAMA dengan
#   jalur publik → 429 { error }.
#   `project.helpEnabled` TIDAK berlaku di sini (ADR-0111 §3): knob itu menggerbangi permukaan
#   ANONIM; portal punya akun + ClientProjectAccess. Jalur publik tetap bergantung padanya.
#   404 generik untuk project bukan haknya / tak ada. 400 field cacat atau bukan multipart.
#   Respons memakai proyeksi baca yang sama — kunci opaque pelapor sengaja TIDAK dikembalikan.
#   Pipeline pembuatan tiketnya SATU dengan jalur publik (services/ticket-intake.ts): notifikasi
#   operator, feed sync ticket + ticketAttachment, dan retensi identik.
#   Allowlist klien membukanya sebagai BENTUK PATH (POST + portal/projects/<id>/tickets), bukan
#   sebagai method — route portal berikutnya tetap tertutup secara default.
```

## Obrolan portal klien (SPEC-854 · [ADR-0129](../adr/0129-mesin-chat-portal-klien.md) · [ADR-0130](../adr/0130-kuota-chat-portal-klien.md)) — sesi cookie klien; tiga GET terbuka via `portal:read` + `?asClient=` (ADR-0195), POST tetap cookie-only

Percakapan yang dijawab hanoman sendiri — beda dari Help Center, yang antrean tiket ke manusia.
Tiap giliran memanggil satu proses agen berumur pendek di **workspace dokumen** ber-tool baca-saja;
klien tak pernah menyentuh runtime. Opt-in lewat `Setting.portalChat.enabled`: selama mati, kelima
route di bawah membalas **404 yang sama** dengan project tak ditugaskan (permukaan ini tak boleh
jadi alat enumerasi).

```
GET  /portal/projects/:id/chat                        -> PortalChatQuotaView
#   { enabled, brainstorm: { terpakai, jatah, sisa }, tanya: {…}, resetPada }
GET  /portal/projects/:id/chat/sessions?page=&limit=  -> { items: PortalChatSessionView[], total, page, pageSize }
#   HANYA sesi milik akun yang login — bukan seluruh sesi project.
POST /portal/projects/:id/chat/sessions               <- { type: "brainstorm" | "tanya" }   # TULIS #2
#   201 -> PortalChatSessionView
#   400 tipe tak dikenal · 404 project bukan haknya / chat mati
#   409 -> { pesan, kuota } — jatah bulan ini habis. `pesan` KALIMAT BIASA (TEKS_TETAP), bukan
#         pesan galat: klien membaca sisa jatah & tanggal resetnya, bukan kode kesalahan.
GET  /portal/projects/:id/chat/sessions/:sid?page=&limit=
#   -> { session: PortalChatSessionView, messages: { items: PortalChatMessageView[], … } }
#   404 kalau sesinya milik project lain ATAU akun klien lain.
POST /portal/projects/:id/chat/sessions/:sid/messages <- { text }                            # TULIS #3
#   201 -> PortalChatMessageView (giliran hanoman). Giliran klien disimpan LEBIH DULU, jadi
#   pesannya tetap ada meski panggilan agen gagal/timeout.
#   Balasan yang tertolak gerbang keluaran tetap 201 — isinya kalimat karangan server, dan teks
#   mentah agen tersimpan di `rawText` untuk operator.
```

Allowlist klien (`clientRouteAllowed`) membuka **dua bentuk path** baru dan hanya itu — bukan
"portal boleh POST" (idiom ADR-0111). `POST …/sessions/:id/prd` sengaja TIDAK ada di sana.

## Obrolan portal — permukaan operator (SPEC-854 · ADR-0129) — **COOKIE_ONLY, admin**

```
GET  /portal-chat/sessions?project=&page=&limit=  -> { items: […, clientEmail, prdSiap], total, …, kuota }
GET  /portal-chat/sessions/:id                    -> { …sesi, prdMarkdown, messages[] }
POST /portal-chat/sessions/:id/prd                <- { slug }  -> 201 { path }
#   Materialisasi PRD draft jadi docs/prd/<slug>.md. TIDAK melahirkan backlog dan tidak memicu
#   pekerjaan apa pun — eskalasi adalah keputusan manusia pemilik project (SPEC-854 huruf B).
#   400 slug tak aman · 409 project tanpa checkout
GET  /portal-chat/export?project=&from=&to=       -> application/x-ndjson (transkrip untuk training)
#   from/to cacat -> 400 (ADR-0189; dulu 500).
#   Gerbang agent token (ADR-0189): GET = `portal-chat:read`, POST = `portal-chat:write`. Tool MCP:
#   hanoman_portal_admin_chat_{sessions,session_get,export,prd_write}; export & prd_write bermode `danger`.
```

Tak satu pun route ini ada di `clientRouteAllowed`, jadi gerbang `app.ts` membalasnya **403** untuk
akun klien.

## Kelola akun klien (SPEC-617 · ADR-0110 · [ADR-0194](../adr/0194-webhook-dan-akun-klien-terjangkau-agen.md)) — admin cookie, atau agen ber-`clients:read|write`

```
GET    /client-accounts        -> { items: ClientAccountView[] }
POST   /client-accounts        { email, password, projects: string[] } -> 201 ClientAccountView
                               # 409 email dipakai; 400 project tak dikenal (akun tak tertinggal separuh jadi)
PATCH  /client-accounts/:id    { projects?, disabled?, password? } -> ClientAccountView
                               # disabled/password → sesi akun itu DIHAPUS seketika (cookie hidup 7 hari)
DELETE /client-accounts/:id    # 204; sesi & baris akses ikut cascade
#   ClientAccountView = { id, email, disabled, createdAt, projects: string[] } — tanpa passwordHash.
#   Keempatnya HANYA melihat baris role="client"; id akun admin → 404.
```

## Projects
```
GET  /projects?q=&handledBy=&sort=&attention=&page=&limit=   # -> { items: ProjectView[], total, page, pageSize } (SPEC-198)
#   q menyaring name+desc+stack; tanpa page/limit → seluruh item. coverage/docStatus tetap live-scan tiap panggil.
#   SPEC-880 · ADR-0135 · `handledBy=<deviceId>` menyaring ke project yang penandanya memuat device
#   itu — "apa saja yang dipegang mesin X" dalam satu klik. Bergabung dengan `q`, bukan menggantikannya.
#   ADR-0212 · `sort=attention` mengurutkan SELURUH hasil sebelum dipotong: rusak → drift → sisanya, lalu nama
#   (huruf kecil), lalu id. Urutan total: paginasi lintas halaman konsisten. `attention=1|true` menyaring ke
#   project dengan docStatus ≠ ok (`0|false`/kosong = tanpa penyaring). Urutan: q → handledBy → attention → sort → paginasi.
#   Nilai `sort` selain `attention`, dan `attention` selain 0/1/true/false → 400 `{ error }`. Tanpa kedua param = perilaku lama.
#   MCP: `hanoman_projects_list` menerima `sort` dan `attention` (param aditif, `projects:read`, tanpa tool baru).
POST /projects            { name, kind, repoDir?, desc, gitRemote?, handledBy? }   # repoDir OPSIONAL (SPEC-217)
#   SPEC-222 · kind "from-scratch" + repoDir → hanoman `git init` + commit awal (siap scaffold); gagal init → 400
GET  /projects/:id        # view memuat `repoDir` (default project) + `binding` (override per-mesin | null)
PATCH /projects/:id       { name?, desc?, gitRemote?, handledBy?, repoDir?, schedulerOptIn?, leadOptIn?, autoMerge? }   # 200 view; 400 name kosong; 404 tak ada.
#   `id` tak tersentuh oleh PATCH — rename lewat endpoint khusus di bawah (SPEC-255/ADR-0064).
#   SPEC-217 · `repoDir` (path default/server) kini editable; `null` mengosongkan.
#   SPEC-880 · ADR-0135 · `handledBy` = penanda "ditangani oleh", `[{deviceId,name}]` — DISYNC
#   (beda dari repoDir/binding/schedulerOptIn/leadOptIn/autoMerge yang lokal per-instance).
#   `null` maupun `[]` mengosongkan. 400 bila deviceId duplikat, > 32 entri, atau tak dikenal
#   SEMENTARA instance ini punya katalog device; instance tanpa satu pun DeviceToken (client)
#   menerima apa adanya. Device DICABUT tetap sah — revoke tak pernah menghapus penanda.
#   View memulangkan `[{deviceId,name,revoked}]`: nama HIDUP bila barisnya ada di sini, snapshot
#   bila tidak. Picker memakai `GET /device-tokens` yang sudah ada — tak ada endpoint baru.
#   SPEC-486 · ADR-0103 · `autoMerge` = kebijakan auto-merge saat backlog selesai
#   ({mode:"off"|"default-branch"|"branch", dest:"local"|"origin", branch, deleteBranch}); `null`
#   mengosongkan → tanpa auto-merge. Digerbangi `checkAutoMerge` terhadap repo EFEKTIF:
#   409 bila mode≠off sementara project belum punya repoDir; 400 bila mode "branch" tanpa branch,
#   branch tak ada di daftar `dest`-nya (daftar yang memasok dropdown = daftar yang menjaga gerbang,
#   SPEC-143/ADR-0032), atau mode "default-branch" sementara default branch tak bisa diresolve.
#   Mematikan (mode "off" / null) SELALU boleh — jangan kunci pintu keluar.
POST /projects/:id/rename { newId }   # 200 { id, helpUrl?, affected } · rename slug (SPEC-255/ADR-0064).
#   Transaksional: Project.id + cascade FK OTOMATIS (spec/ticket sudah ON UPDATE CASCADE) + update manual ref longgar
#   (notification/sessionResult/ticketAttachment) + pindah LocalBinding + naikkan version. Merambat ke
#   hub sync (penanda renamedFrom) → Help /help/<id> ikut ganti. `affected` = jumlah record
#   tersentuh per tabel. 400 slug invalid (^[a-z0-9][a-z0-9-]*$); 404 project; 409 id terpakai / ada sesi aktif.
GET  /projects/:id/branches  -> { branches: string[], remotes: string[], defaultBranch: string|null }   # dari path EFEKTIF (resolveRepoDir). [] bila tanpa repo. 404 project tak ada. remotes memasok target rebase/merge (SPEC-175).
#   SPEC-486 · ADR-0103 · `defaultBranch` = origin/HEAD → main → master → null (JANGAN hardcode
#   "main", SPEC-227/ADR-0077). Memasok label opsi "default branch repo" di kartu auto-merge;
#   nilai sebenarnya tetap diresolve ULANG saat sweep berjalan, bukan dibekukan ke setting.
DELETE /projects/:id      # 409 bila ada sesi tmux aktif milik project; cascade ke spec.
#   Worktree on-disk di <repoDir>/.worktrees/ tidak ikut dibersihkan.

# SPEC-213/217 · path per-mesin (LocalBinding, LOCAL-ONLY — TAK PERNAH disync). Menang atas Project.repoDir.
GET    /projects/:id/binding  -> { repoDir: string | null }   # nilai override mesin ini
PUT    /projects/:id/binding  { repoDir }   # 200 { repoDir }; set override; 400 kosong; 404 project.
DELETE /projects/:id/binding  # 204 · kosongkan override → path efektif jatuh ke Project.repoDir (SPEC-217). 404 project.
POST   /projects/:id/clone    { dir }   # 201 { repoDir } · git clone gitRemote→dir lalu set binding; 409 tanpa gitRemote / clone gagal.
#   ADR-0203 · jalur yang sama dengan auto-clone saat launch: asinkron, memakai GITHUB_TOKEN (atau token hub), satu
#   clone per project, folder berisi repo dengan remote sama dipakai ulang (201), folder berisi hal lain → 409 (tak ditimpa).
#   409 clone gagal membawa `detail` = stderr git — satu-satunya keterangan yang bisa ditindaklanjuti.
#   SPEC-867 · bukan hanya jalur pembuatan project: kartu "Belum ada checkout di mesin ini" di detail
#   project memanggil endpoint yang SAMA untuk project yang sudah ada (dari sync hub, atau yang
#   clone-nya gagal saat dibuat). Binding ditulis endpoint ini, bukan oleh klien sesudahnya.

# SPEC-253 · ADR-0062 · Help Center per project (opt-in). Link publik terikat Project.id (slug).
GET    /projects/:id/help-center  -> { enabled, publicUrl }   # 404 project.
POST   /projects/:id/help-center  -> 200 { enabled:true, publicUrl }   # aktifkan. 404.
DELETE /projects/:id/help-center  # 200-ish 204 · nonaktifkan (tak hapus tiket yang sudah ada). 404.

```

> **Path efektif** project = `resolveRepoDir(projectId)` = **binding per-mesin ?? `Project.repoDir`** (null-safe).
> Dipakai SELURUH jalur baca — spawn/terminal, IDE, coverage/docStatus, branches, buat/review/integrate spec,
> docs, PRD, spec-docs, stage-artifacts (SPEC-217). `Project.repoDir` & `LocalBinding` sama-sama **tak disync**.
> Coverage/docStatus di-scan **live** tiap `GET /projects` (ADR-0018) — tak ada cache, tak ada `POST /scan`.

## Backlog / specs
```
GET  /specs?project=&source=&q=&stage=&priority=&startable=&dateField=&from=&to=&page=&limit=
#   -> { items: SpecListItem[], total, page, pageSize }. SELALU envelope (SPEC-198).
#   SPEC-1267 · `SpecListItem` = `Spec` TANPA `payload` dan `sourceHistory` (dua kolom terbesar; tak dibaca
#   dari DB sama sekali). `objective` tetap ada — filter `q` mencocokkannya dan grid/list menampilkannya.
#   Filter/paginasi tetap berjalan sebelum keluar sebagai `SpecListItem`. Detail penuh: `GET /specs/:id`.
#   Overlay stage-live dari phase-file + write-through CAS + notifikasi `done` jalan atas SET PENUH
#   (scope project/source). Search/filter (q atas id+title+objective, stage, priority, startable=live≠done)
#   & paginasi diterapkan DI MEMORI SETELAH overlay — filter stage cocok ke stage LIVE, bukan DB.
#   Tanpa page/limit → seluruh item terfilter (page 1, pageSize=total). Lihat ADR-0038.
#   SPEC-521 · `source` beda LAPIS dari filter lain: ia disaring di DB (`liveSpecs` where) SEBELUM
#   overlay, jadi ia yang menentukan scope overlay/write-through/notifikasi — sementara sisanya
#   disaring di memori sesudahnya. Nilai sah = `zSpecSource` (brief|qa|audit|help|goal|no_effort);
#   nilai tak dikenal → himpunan KOSONG (bukan 400, dan bukan "diabaikan" seperti stage/priority/dateField).
#   Pemakainya: deret tab sumber daftar backlog — Semua spec · Dari brief · Dari QA · Audit · Goal ·
#   Help Center · Tanpa effort (SPEC-825).
#   SPEC-408 · ADR-0090 · rentang tanggal: `dateField` = created (default) | started — sumbu
#   `Spec.createdAt` atau `Spec.startedAt`; `from`/`to` = `YYYY-MM-DD` INKLUSIF (boleh sendirian),
#   di-parse di zona waktu LOKAL SERVER (`from` 00:00:00.000, `to` 23:59:59.999) — `new Date("…")`
#   polos akan menaruh batasnya di tengah malam UTC dan membuang hampir seluruh hari `to` di WIB.
#   String bukan-tanggal DIABAIKAN (filter mati), bukan 400 — konsisten dgn stage/priority; tanggal
#   yang tak ada (2026-02-30) juga null, tidak digulirkan. `dateField=started` MEMBUANG item
#   ber-`startedAt` null (belum pernah dikerjakan — pakai `startable` untuk itu). Filternya sebidang
#   dengan yang lain di layer response, jadi `total` di envelope ikut menyusut.
#   SPEC-447 · ADR-0093 · tiap Spec membawa `dependsOn: string[]` (kolom, dinormalkan dari `Json?`)
#   dan `blockedBy: {id, reason:"missing"|"unfinished"|"unmerged"}[]` — TURUNAN (bukan kolom),
#   dihitung `liveSpecs()` dari stage dependency + `git merge-base --is-ancestor` (memo 15 dtk).
#   Dihias di `liveSpecs` supaya endpoint ini dan grup siar WS `specs` tak pernah drift (SPEC-199).
#   `blockedBy` kosong = boleh diluncurkan. Backlog tanpa dependency: nol query & nol git tambahan.
#   SPEC-475 · "ujung kerja" dependency = `headSha` ?? tip branch sesinya (`hanoman/<sessionId>`,
#   memo 15 dtk) — kolom `headSha` sendirian kosong pada ~76 % item `done` ber-worktree, sehingga
#   membacanya begitu saja membuat `unmerged` tak pernah muncul. Tak ada jejak sama sekali = siap.
GET  /specs/:id            -> 200 Spec PENUH (payload, objective, sourceHistory) | 404 { error: "spec tak ditemukan" }
#   SPEC-1267 · overlay stage-live BACA-SAJA (stage maju di respons; tak menulis DB dan tak membuat
#   notifikasi — persist tetap milik tick siar & GET /specs). Capability `backlog:read` (prefix /specs per method).
POST /specs               { project, source, ...payload, branchFrom? }  -> SPEC-n
POST /specs/batch         { project, items:[BreakdownItem], branchFrom?, prdPath? } -> {created:[Spec]}
#   SPEC-273 · ADR-0069 · materialize breakdown: N spec `source:"brief"` independen (id berurutan via
#   nextSpecId+retry), provenance PRD di teks Konteks. 400 items kosong / branch tak dikenal; 404 project.
#   BreakdownItem = { title, context, outcome, priority:"tinggi"|"sedang"|"rendah" }.
#   source ∈ brief|qa|audit|help|goal|no_effort (SPEC-237/253/407/825). audit = audit-only (payload
#   brief-shaped, author `Audit ·`); qa payload ber-severity (superRefine mengikat source↔bentuk payload,
#   TIGA-arah sejak SPEC-407).
#   SPEC-826 · ADR-0122 · payload qa = { severity, steps, expected, actual, env, constraints } —
#   `constraints` OPSIONAL (`.default("")`), jadi payload qa lama tanpa field itu tetap diterima dan
#   ternormalkan ke string kosong. Ia SENGAJA di luar `SHAPE_REQUIRED.qa` (kosong = keadaan normal),
#   dan `priority` tetap TIDAK ada di payload qa: ia diturunkan dari `severity` (ADR-0109). audit → flow `audit` (Audit → Laporan, dokumen SoT tanpa Execute; ADR-0057).
#   SPEC-407 · ADR-0089 · source `goal` → flow `goal` (Goal → Verifikasi): payload bentuk KETIGA
#   { goal, done, constraints, priority } — `goal` WAJIB, `Spec.objective` diturunkan darinya (`done`
#   sebagai cadangan), author `Goal ·`. Payload brief/qa untuk source goal (atau sebaliknya) → 400.
#   Client memetakan source→flow via flowForSource.
#   SPEC-825 · ADR-0123 · source `no_effort` → flow `no_effort` (Kerjakan, SATU fase): payload memakai
#   bentuk `goal` yang SAMA — `{ goal, done, constraints, priority }`, tak ada bentuk keempat — jadi
#   `goal` tetap WAJIB dan `Spec.objective` diturunkan darinya. Author `No effort ·`.
#   SPEC-340 · ADR-0076 · eskalasi audit → backlog: payload boleh membawa `fromAudit:"SPEC-n"` untuk
#   source `qa` (ADR-0059, lewati fase Audit) MAUPUN `brief` (baca dokumen audit sbg bahan Brainstorm/
#   Objective, tanpa `skipped`). Pasangannya branchFrom `hanoman/<audit-id>` agar dokumen audit ada di worktree.
#   404 bila project tak dikenal; 400 bila branchFrom tak ada di refs/heads repo project.
#   SPEC-447 · ADR-0093 · `dependsOn?: string[]` — backlog yang harus selesai & ter-merge lebih dulu.
#   Divalidasi di boundary (tak ada FK untuk kolom Json): id harus ADA, berada di PROJECT YANG SAMA,
#   bukan diri sendiri → 400 dengan alasannya. Siklus mustahil di POST (spec baru belum bisa dirujuk).
#   SPEC-761 · launchApprovedAt/By hanya diisi bila principal adalah cookie admin atau AgentToken
#   dengan `sessions:write`; capability backlog/settings/projects sendiri membuat Spec TIDAK approved.
PATCH /specs/:id          { branchFrom?: string|null, stage?, confirmDelete?, dependsOn?, autoMerge?, projectId? }   -> Spec
#   `projectId` = pindah backlog ke project lain. Ikut gerbang edit konten (SPEC-186): hanya selagi
#   stage `brainstorming` & belum dimulai, else 409. Project tujuan tak ada → 400. Branch asal & dependency
#   dikosongkan (terikat repo project asal); 409 bila backlog lain bergantung padanya (akan jadi dependency
#   lintas project, ditolak ADR-0093). `SpecAttachment.projectId` (denormal) ikut pindah, satu transaksi.
#   Tool MCP: `hanoman_backlog_update.projectId`.
#   branchFrom null = kembali ke default project (main); menentukan basis sesi BERIKUTNYA. Lihat ADR-0032.
#   stage = revert backward-only atas perintah human (SPEC-167/ADR-0027): 422 bila maju/sama,
#   400 bila stage tak dikenal. Bila mundur menghapus artefak docs & confirmDelete≠true →
#   200 { pending:true, stage, wouldDelete:string[] } (dry-run, tak mengubah apa pun);
#   confirmDelete:true → hapus artefak + set stage. Sesi tetap forward-only (ADR-0008/0024).
#   SPEC-447 · ADR-0093 · `dependsOn?: string[]` (`[]` mengosongkan). Validasi POST + **deteksi
#   siklus** (reachability atas graf project sesudah perubahan) → 400. SENGAJA DI LUAR gerbang edit
#   SPEC-186 (`stage=brainstorming ∧ baseSha=null`): ia menggerbangi peluncuran BERIKUTNYA, bukan
#   konten sesi berjalan — menguncinya membuat item yang terlanjur terblokir salah tulis hanya bisa
#   dibebaskan dengan menghapusnya.
#   SPEC-486 · ADR-0103 · `autoMerge?` = override kebijakan auto-merge item ini; `null` mengembalikan
#   ke WARISAN PROJECT, sedangkan `{mode:"off"}` MEMATIKANNYA untuk item ini saja — dua keadaan
#   berbeda. Gerbang & kode galat sama persis dengan PATCH /projects/:id. Juga di luar gerbang edit
#   SPEC-186, alasan yang sama dengan dependsOn.
POST /specs/:id/source    { source: "brief"|"qa"|"audit"|"help"|"goal"|"no_effort", payload? }   -> Spec
#   SPEC-825 · `no_effort` punya flow sendiri, jadi item yang SUDAH dimulai selalu ditolak 409
#   ke/dari sana — konsekuensi gerbang flow di bawah, bukan aturan tambahan.
#   SPEC-546 · ADR-0109 · ubah type/source item IN-PLACE: id SPEC-nnn, createdAt, dependsOn,
#   branchFrom, dan dokumen sesi TAK DISENTUH; tak ada baris baru (bukan clone+delete).
#   Operasi khusus, BUKAN field PATCH: gerbangnya berbeda dari `editingContent` (SPEC-186), dan
#   ADR-0064 (rename Project.id) sudah menetapkan bentuk ini untuk perubahan sejenis.
#   `payload` OPSIONAL — tak dikirim berarti server memakai peta `convertPayload` (@hanoman/shared),
#   fungsi MURNI yang sama yang dipakai dialog UI untuk prefill, jadi jalur agen lewat REST tetap
#   menghasilkan baris sah alih-alih 400. Bila dikirim, bentuknya divalidasi dengan skema yang SAMA
#   dengan POST /specs (`payloadMatchesSource`) — tak ada jalur validasi kedua.
#   200 = Spec sesudah konversi (`source`, `payload`, `priority`, `objective`, `sourceHistory`
#         diperbarui; `priority`/`objective` diturunkan ulang oleh deriveSpecFields terhadap bentuk
#         yang BERLAKU — konversi ke qa memindahkan kendali prioritas ke `severity`).
#   400 = source tak dikenal · source sama dengan yang sekarang · bentuk payload tak cocok source tujuan
#   404 = spec tak ada
#   409 = item sudah dimulai & tujuannya BEDA FLOW · item sudah dimulai tapi `payload` disertakan
#   Gerbang "sudah dimulai" = `stage !== "brainstorming" || baseSha !== null` dan mengunci **FLOW,
#   bukan label**: item yang sudah dikerjakan tetap boleh brief ↔ help (flowForSource sama), sebab
#   berkas fase sesi berisi nama fase PIPELINES[flow lama] yang tak akan pernah memuaskan
#   phasesComplete flow baru (kelas SPEC-433).
#   Efek samping: satu Notification (`type:"spec-source"`, key `source:<specId>:<n>`), satu entri
#   `sourceHistory` berisi payload bentuk LAMA UTUH, webhook `spec.source_changed`, dan notifySynced.
#   `author` (`QA ·`/`Audit ·`/`Goal ·`) SENGAJA tak disentuh — fakta historis, cermin createdAt.
POST /specs/:id/done      { reason?: string(≤280), confirm?: boolean }   -> Spec
#   SPEC-804 · ADR-0120 · tandai item selesai MANUAL — untuk pekerjaan yang beres DI LUAR sesi
#   (dikerjakan langsung, sudah ter-merge lewat PR, atau sudah tercakup item lain). Operasi khusus,
#   BUKAN field PATCH: `stage` di PATCH backward-only by construction (SPEC-167), dan melonggarkannya
#   meruntuhkan premis "kemajuan hanya berasal dari fase sesi" (ADR-0008) berikut ketiga guard CAS
#   persist stage. Capability `backlog:write` (turunan prefix /specs per method — tanpa peta baru).
#   200 = Spec sesudah ditandai (`stage:"done"`, `manualDone:{at,by,reason?}`, `doneAt` terstempel).
#   400 = alasan > 280 karakter.
#   404 = spec tak ada.
#   409 { error:"backlog item sudah selesai" } = stage sudah done (juga saat CAS kalah balapan
#         dengan sesi/overlay yang menyelesaikannya lebih dulu — no-op tak pernah menulis jejak).
#   409 { error:"confirm-required", session:{id,agent} } = ada sesi tmux HIDUP untuk item ini
#         (pane ber-`specId` sama, `exited=false`); kirim ulang dengan confirm:true. Sesinya TIDAK
#         dibunuh — penutupan sesi punya konsekuensi worktree sendiri (ADR-0116) dan tombolnya
#         sudah ada di Terminal.
#   Efek sampingnya IDENTIK dengan selesai lewat sesi (satu titik cekik services/spec-complete.ts):
#   `recordCompletion` (doneAt tulis-sekali + notifikasi `done:<specId>`), `recordSessionResult`
#   (activity log ADR-0047, author = pemanggil), `notifySynced`, webhook `spec.stage_changed`.
#   Sweep auto-merge (ADR-0103) MELEWATI item ber-`manualDone`: "beres di luar sesi" berarti tak ada
#   yang perlu di-merge, dan branch sesi lama yang ditinggalkan tak boleh ter-merge setengah jadi.
POST /specs/:id/reviewed  { reviewed?: boolean(default true) }   -> Spec
#   ADR-0218 · tandai/batalkan "sudah ditinjau" pada item SELESAI (penanda untuk filter "Perlu ditinjau",
#   tombol "Tandai ditinjau" di Review dan menu item Backlog). Operasi khusus, bukan field PATCH: tak
#   mengubah stage, baseSha/headSha, diff, atau berkas. Capability `backlog:write` (turunan prefix /specs
#   per method). Tool MCP `hanoman_backlog_mark_reviewed` (mode write, bukan danger: bisa dibalik).
#   IDEMPOTEN: menandai ulang tak menggeser `reviewedAt` (tinjauan pertama yang dicatat); membatalkan
#   yang sudah kosong tak menulis apa-apa.
#   200 = Spec sesudah penulisan (`reviewedAt` ISO atau null).
#   400 = `reviewed` bukan boolean.
#   404 = spec tak ada.
#   409 { error:"backlog item belum selesai" } = menandai item yang stage-nya bukan `done`. Membatalkan
#         (`reviewed:false`) tak pernah 409.
#   Efek samping: `notifySynced` (antre sync). TIDAK memancarkan webhook (`reviewedAt` tak ada di allowlist
#   `WEBHOOK_ENTITIES`). `reviewedAt` di-reset ke null oleh PATCH stage mundur dan POST /specs/:id/source
#   yang mereset ke brainstorming (ADR-0218 keputusan 5); TIDAK oleh integrasi, dan TIDAK oleh
#   `recordCompletion` (reconcile memanggilnya ulang untuk item selesai).
DELETE /specs/:id
#   SPEC-447 · ADR-0093 · id yang dihapus juga DICABUT dari `dependsOn` seluruh spec lain di project
#   yang sama (+ antre sync per baris yang berubah). Tanpa itu, dependent-nya terkunci selamanya
#   dengan alasan `missing` yang tak bisa diperbaiki dari UI.
#   SPEC-843 · ADR-0124 · baris SpecAttachment ikut cascade DB, BYTE-nya tidak — jadi berkas di
#   HANOMAN_UPLOAD_DIR + direktori materialisasi dihapus eksplisit SEBELUM barisnya lenyap.

# --- Lampiran backlog item (SPEC-843 · ADR-0124) -------------------------------------------------
#   Capability jatuh dari prefix `specs` → domain `backlog`, read/write diturunkan dari METHOD
#   (tanpa peta capability baru); 403 tetap membawa field `need`. Batas multipart dipasang
#   PER-REQUEST (10 MB/berkas, 10 lampiran/backlog, 40 MB/backlog) — registrasi global
#   (5 MB/12 berkas, app.ts) milik lampiran gambar SPEC-816 TIDAK ikut naik.
#   Tipe: image/png|jpeg|webp, application/pdf, text/markdown, text/plain, application/json,
#   text/csv — gerbangnya PASANGAN mimeType ↔ ekstensi. LOCAL-only: tak menyeberang sync.
#   TIDAK dipajang di katalog MCP (unggah lampiran = tindakan manusia; byte biner tak punya
#   representasi JSON) — REST-nya tetap terjangkau agent token ber-capability.
GET    /specs/:id/attachments             # 200 { attachments:[{id,filename,mimeType,size,createdAt}] }
#                                         #   urut createdAt naik | 404 spec tak ada
POST   /specs/:id/attachments             # multipart/form-data, N berkas per request ->
#   201 { saved:[{id,filename,mimeType,size,createdAt}], rejected:[{filename,reason}] }
#   reason = type|size|count|quota|scan. Berkas yang ditolak TIDAK menggagalkan yang lain
#   (pola intakeTicket) — penolakan senyap adalah kelas kegagalan tersendiri.
#   400 = bukan multipart / unggahan tak terbaca / tak ada berkas · 404 = spec tak ada
#   Efek samping: direktori materialisasi <repoDir>/.worktrees/.attachments/<sessionId>/
#   direkonsiliasi PENUH, jadi sesi yang SEDANG berjalan melihatnya di fase berikutnya.
GET    /specs/:id/attachments/:attId      # 200 byte (Content-Type mime, Content-Disposition
#   attachment, X-Content-Type-Options nosniff, CSP `sandbox; default-src 'none'`)
#   404 = lampiran bukan milik spec ini / berkasnya hilang dari upload dir
DELETE /specs/:id/attachments/:attId      # 200 { ok:true } | 404. Byte ikut dihapus + materialisasi
#   direkonsiliasi, supaya "hapus" tak hanya berarti "hilang dari dashboard" sementara agen
#   masih membacanya.
# --- Mockup UI backlog (ADR-0233) ------------------------------------------------------------------
#   Hasil fase Mockup: `docs/mockups/<spec-id huruf kecil>/` di worktree sesi
#   (`.worktrees/<sessionIdForSpec>`), jatuh ke checkout project sesudah worktree dibersihkan. Tanpa
#   salinan di server. Capability jatuh dari prefix `specs` (GET → backlog:read). MCP:
#   `hanoman_backlog_mockups_list` (read) + `hanoman_backlog_mockup_download` (transfer, ADR-0183).
GET    /specs/:id/mockups                 # 200 { source:"worktree"|"repo"|null, dir:string|null,
#   items:[{name,size,modifiedAt}] } — hanya png/jpg/jpeg/webp, urut nama | 404 spec tak ada
GET    /specs/:id/mockups/:name           # 200 byte (Content-Type dari ekstensi, Content-Disposition
#   inline, X-Content-Type-Options nosniff, CSP `sandbox; default-src 'none'`, Cache-Control no-cache —
#   revisi menimpa nama yang sama). 404 untuk SEMUA penolakan: nama di luar
#   `^[A-Za-z0-9][A-Za-z0-9._-]*\.(png|jpe?g|webp)$`, traversal, symlink yang keluar folder, bukan berkas.
GET  /specs/:id/docs                   # daftar dokumen superpowers backlog ini (audit/spec/plan/objective/brainstorm) — SPEC-170
#   kind audit = `*-audit.md` ATAU `…/research/audit-…` (SPEC-237/ADR-0057) — dokumen audit SoT ikut tampil sbg audit
GET  /specs/:id/docs/*path             # isi satu dokumen superpowers (raw)
GET  /specs/:id/escalation             # SPEC-340 · ADR-0076 · { escalation, docPath, live } — rekomendasi
#   tindak lanjut audit, DITURUNKAN dari blok ```json di dokumen audit (bukan kolom DB; ADR-0018/0011).
#   escalation = { target:"none"|"qa"|"brief"|"prd", reason, alternatives:[target], prefill:{title,
#   context,outcome,constraints,severity,steps} }. Dokumen dibaca freshest-wins (cwd sesi hidup >
#   repoDir) lewat listSpecDocs kind `audit`; live=true saat dari worktree sesi. Tanpa dokumen / tanpa
#   blok / json rusak / target tak dikenal → 200 { escalation:null } (keadaan normal, bukan error).
#   404 hanya bila spec tak ada.
GET  /specs/:id/review                 # { base, files:string[], changed:{path,add,del,status,binary}[] }  (SPEC-171)
#   worktree hidup <repoDir>/.worktrees/<specid> → diff working tree, base = merge-base(branchFrom‖main, HEAD).
#   worktree lenyap (done) → diff baseSha..headSha tersimpan (SPEC-176, ADR-0030), fallback grep (spec-N) utk spec lama.
#   files = git ls-files (tracked ∪ untracked-tak-ignored, minus --deleted).
#   ADR-0213 · tak ada sumber apa pun → 200 { base:"", files:[], changed:[], empty:true, reason }, BUKAN 409.
#   reason: `no-worktree` (item belum pernah dimulai, tanpa baseSha) | `no-commit` (baseSha tercatat, worktree
#   lenyap, tak ada commit). Field aditif: klien lama tetap jalan (membaca daftar kosong, tak crash), dan
#   klien yang mengenal `empty` menampilkan keadaan kosong. Bentuk tervalidasi: `zSpecReview` (shared).
#   409 pada route ini tinggal untuk `project belum punya repoDir`.
GET  /specs/:id/review/*path           # { path, status, binary, truncated, diff, content }  isi 1 file (256 KB)
#   404 bila path di luar (files ∪ changed) — sekaligus gerbang path traversal. ADR-0213: tanpa sumber sama
#   sekali tetap 409 (tak ada berkas untuk dibaca; layar Review tak pernah memanggilnya dalam keadaan kosong).
DELETE /specs/:id/worktree             # { name, ok, cleanup|null, closedSession?, error? }  (ADR-0213)
#   Hapus worktree SATU backlog item. Service sama dengan `POST /projects/:id/worktrees/delete`
#   (services/worktree-delete.ts), capability `ide:git` (danger), tool MCP `hanoman_backlog_worktree_delete`.
#   Cabang & commit tetap (tak ada deleteBranch). Sesi hidup di worktree ditutup lebih dulu. 200 bila spec
#   ada — `ok:false` + `error` ("worktree tak ditemukan", "tak bisa dihapus: …") ada di balasan, cermin
#   worktrees/delete. 404 bila spec tak ada; 409 `project belum punya repoDir`.
POST /specs/:id/integrate     { op:"merge"|"rebase", target:"local:<b>"|"origin:<b>" }  (SPEC-175 · ADR-0031)
#   Rebase/merge branch hasil done spec `hanoman/<id>`. Hanya stage `done` (else 409). Server jalankan git
#   di worktree isolasi <repoDir>/.worktrees/merge-<id>, TAK menyentuh working tree utama.
#   merge → target: base tip target, `git merge` branch spec; bersih → target lokal: `git branch -f` bila branch
#     tak di-checkout, else fast-forward `git merge --ff-only` di worktree pemiliknya (409 bila working tree
#     kotor/bukan-ff — commit/stash lalu ulangi atau pilih origin); target origin `git push` (409 non-ff). rebase → replay branch
#     spec di atas target, bersih → `git push --force-with-lease` ke hanoman/<id>.
#   Bersih → 200 { status:"clean", detail }. Conflict → 200 { status:"conflict", sessionId } — sesi agen di
#     worktree konflik itu menyelesaikannya (dibuka di Terminal). 400 op/target invalid; 409 non-done/source hilang.
#   SPEC-377 · sesi konflik itu lahir dari Setting.agent + model/effort blok agen itu (codex →
#     ensureCodexTrust dulu), sama seperti POST /terminal/sessions/:id/integrate. Body tak menerima
#     agent/model/effort — pilihan agen hidup di Settings, bukan per-request.
```

## Docs (project SoT)
```
GET    /projects/:id/docs               # index + coverage + tree kategori, live-scanned dari repoDir
GET    /projects/:id/docs/*path         # isi file .md asli (raw, dari disk)
PUT    /projects/:id/docs/*path         { content }   # tulis file .md asli; 400 kalau path keluar repo / bukan .md
DELETE /projects/:id/docs/*path         # hapus file .md asli di disk; 204 sukses, 404 tak ada, 400 guard
GET    /prds                            # SPEC-210 · { items:[PrdDoc] } daftar PRD LINTAS-project (filter "Semua project")
GET    /projects/:id/prds               # SPEC-210 · { items:[PrdDoc] } dokumen docs/prd/*.md project itu
#   SPEC-520 · PrdDoc membawa status TURUNAN dari backlog yang lahir dari PRD itu (ADR-0018/0019):
#   status: "draft" (nol turunan) | "dieskalasi" (ada, belum semua done) | "terwujud" (semua done),
#   + specCount/doneCount. Bukan kolom — dihitung prdStatusOf() atas Spec project yang sama.
GET    /projects/:id/prds/*path         # SPEC-210 · isi PRD; 404 bila path bukan docs/prd/*.md
GET    /projects/:id/breakdown?prd=<path> # SPEC-273 · ADR-0069 · { items:[BreakdownItem], live } dari
#   manifest docs/prd/<slug>.breakdown.md (freshest-wins). Manifest belum ada / prd non-PRD → { items:[] }.
#   Manifest bukan PRD → dikecualikan dari daftar/isi PRD di atas.
```

### Unduh dokumen (SPEC-361 · ADR-0078 · diperluas SPEC-385)

Sembilan endpoint menerima query **opsional** `?download=md|pdf`. Tak ada endpoint ekspor
terpisah — pola sama dengan `GET /projects/:id/archive` (SPEC-233).

**Endpoint dokumen** (SPEC-361) — badan respons normalnya `{path, content}`:

| Endpoint | Prefix nama berkas |
|---|---|
| `GET /specs/:id/docs/*path` | `<specId>` |
| `GET /projects/:id/prds/*path` | `<projectId>` |
| `GET /projects/:id/docs/*path` | `<projectId>` |
| `GET /projects/:id/file?path=&ref=` | `<projectId>` (+`-<ref>` bila melihat ref tertentu) |

**Endpoint review & diff** (SPEC-385) — badan respons normalnya `ReviewFile`; yang diunduh adalah
`ReviewFile.content`, yaitu isi **sesudah** perubahan, persis yang dirender pratinjaunya:

| Endpoint | Prefix nama berkas |
|---|---|
| `GET /specs/:id/review/*path` | `<specId>` |
| `GET /terminal/sessions/:id/review/*path` | `<sessionId>` |
| `GET /projects/:id/file-diff?path=[&staged=1]` | `<projectId>` |
| `GET /projects/:id/commit/:sha/file?path=` | `<projectId>-<sha8>` |
| `GET /projects/:id/compare/file?from=&to=&path=` | `<projectId>-<to8>` |

- `download=md` → `200 text/markdown; charset=utf-8`, badan = sumber Markdown mentah.
- `download=pdf` → `200 application/pdf`, dirender server-side dari token `marked` (parser yang
  sama dengan preview) lewat `services/doc-export.ts`.
- Keduanya menyetel `content-disposition: attachment; filename="<prefix>-<basename>.<ext>"`.
- Nilai lain **atau query absen** → respons JSON lama (`{path, content}` untuk endpoint dokumen,
  `ReviewFile` untuk endpoint review/diff) **persis seperti sebelumnya**.
- 404 tetap 404. Berkas biner tak ditawari unduhan; di endpoint dokumen ia jatuh ke respons JSON
  biasa, di endpoint review/diff `sendReviewDownload` membalas **404** — begitu pula berkas yang
  **dihapus** (`content === null`), karena tak ada dokumen untuk dicetak dan string kosong akan
  menghasilkan PDF menyesatkan.
- Auth tak berubah: cookie sesi same-origin (ADR-0028); UI memakai `<a download>`, bukan `fetch`.

> **PRD (SPEC-210 · ADR-0041):** PRD = dokumen `docs/prd/<slug>.md` (bukan entitas DB). `PrdDoc` =
> `{slug,name,path,title,live,projectId,projectName}` (`projectId`/`projectName` menyertai tiap item agar
> view lintas-project mengelompokkan & membuka PRD ke project asalnya). List/baca **freshest-wins**:
> worktree sesi `prd` hidup untuk project ini > `repoDir` (pola SPEC-170). `GET /prds` mengiterasi semua
> project (project tanpa `repoDir` menyumbang `[]`). Dibuat lewat sesi `flow:"prd"` (lihat Terminal),
> di-take ke backlog lewat `POST /specs` (tautan PRD di teks Konteks brief).

> Docs dibaca/ditulis **live dari `Project.repoDir`** (tanpa salinan DB — ADR-0011). Korpus **browse** =
> semua `**/*.md` via `git ls-files`. `GET /docs` re-scan tiap panggilan, begitu pula `GET /projects`
> yang menurunkan `coverage`/`docStatus` per project (ADR-0018 — tak ada cache).
> Korpus **skor** = hanya file di bawah `docsDir` (default `internal/docs`) dikurangi index root;
> kategori di luarnya bertanda `scored: false`. SoT coverage = % kategori berskor yang seluruh
> Markdown-nya **transitif reachable** dari `docsDir/README.md` (ADR-0013).

## IDE Visual (SPEC-182 · ADR-0034)
```
GET    /projects/:id/tree?ref=&hidden=&under=  # { ref, files:string[], dirs:string[], ignored:string[] }  ref kosong=working tree (ls-files), isi=ls-tree <ref>; 404 project tak ada
#   ADR-0156 · hidden=1 ikut mendaftar entri .gitignore (working tree saja — sebuah commit tak
#   memuatnya, jadi bersama ref flag-nya diabaikan). Direktori yang SELURUHNYA diabaikan
#   diruntuhkan jadi satu nama di `dirs` (`--directory --no-empty-directory`): di repo ini 22 686
#   berkas / 2,0 MB path menjadi 8 entri / 111 KB. `ignored` menamai entri terabaikan supaya UI
#   bisa meredupkannya. `under=<dir>` menjawab SATU tingkat isi sebuah direktori (readdir, bukan
#   git — isi direktori terabaikan juga terabaikan) dengan penjaga path yang sama: 400 keluar
#   repo/.git. Itulah cara membuka direktori yang diruntuhkan, satu tingkat per klik.
GET    /projects/:id/file?path=&ref=    # { path, content, binary, truncated }  disk / git show <ref>:<path>; 400 path keluar repo/.git; 404 file tak ada
GET    /projects/:id/working-status      # (SPEC-234) { branch, staged:ChangedFile[], unstaged:ChangedFile[] }  staged=index vs HEAD, unstaged=working tree vs index+untracked (temp-index); read-only, TAK digerbang sesi; repoDir kosong → {branch:"",staged:[],unstaged:[]}; 404 project tak ada. Path /working-status dibedakan dari /status milik SPEC-233 (repoStatus, baris di bawah) yang beda bentuk respons.
GET    /projects/:id/file-diff?path=&staged=  # (SPEC-234) ReviewFile diff satu file working tree; staged=1 → index vs HEAD, else working tree vs index; 400 path buruk/kosong; 404 file tak dalam changeset
PUT    /projects/:id/file               { path, content }   # tulis file ke working tree; 400 guard path. TAK digerbang sesi.
#   ADR-0121 · operasi berkas Explorer. Capability ide:write (diturunkan dari METHOD, bukan prefix).
#   Keempatnya TAK digerbang sesi aktif — alasan sama dengan PUT /file: bukan operasi git, tak
#   memindahkan HEAD, sesi hidup di .worktrees/<id> terpisah. Yang menjaga hapus/rename = konfirmasi UI.
POST   /projects/:id/entry              { path, kind:"file"|"dir" }  # 201 { path }; 409 sudah ada
#   kind="dir" menulis <folder>/.gitkeep — git tak melacak folder kosong & pohon dibangun dari ls-files,
#   jadi tanpa itu folder baru adalah folder hantu yang hilang saat muat ulang.
PATCH  /projects/:id/entry              { from, to }        # 200 { from, to }; 404 from; 409 to; 400 to di dalam from
DELETE /projects/:id/entry?path=<rel>                       # 200 { path, kind }; 404 tak ada; folder → rekursif
POST   /projects/:id/upload             multipart/form-data # 200 { written:string[], skipped:{path,reason}[] }
#   URUTAN part ADALAH kontrak: dir → overwrite → manifest → N×file. `manifest` = JSON array path
#   relatif, urut sama dengan part berkas; dialah yang membawa struktur folder (webkitRelativePath).
#   Nama multipart ber-`/` tak punya jaminan lintas implementasi, karena itu bukan filename yang dipakai.
#   Tanpa manifest → jatuh ke part.filename (unggah berkas tunggal). Jumlah tak cocok → 400.
#   reason ∈ exists (tanpa overwrite) · too-large (>100 MB) · budget (total >2 GB) · denied (guard path).
#   Status TETAP 200 selama badan sah — kegagalan per-berkas hidup di `skipped` (pola /branches/delete).
#   Batas PER-REQUEST: fileSize 100 MB, files 1000, fields 10, fieldSize 1 MB, total 2 GB. Registrasi
#   multipart global (app.ts, 5 MB/12 berkas milik lampiran gambar SPEC-816) TIDAK ikut naik.
#   Part di-stream ke .tmp lalu di-rename; berkas ter-truncate tak pernah mendarat.
#   Keempatnya: 400 bila path absolut/kosong/ber-`..`/memuat komponen .git/menembus symlink;
#   404 project tak ada; 400 project tanpa repoDir.
GET    /projects/:id/graph?limit=200    # { commits:{sha,parents,author,at,subject,refs[],tags[]}[], current, total }  git log --date-order
#   SPEC-233: tag dipisah dari refs (tags[]). Filter opsional ?branches=a,b (bukan --all) & showRemote=/showTags=false.
#   SPEC-351: limit = HALAMAN, bukan plafon. Tak ada cap server; client menaikkannya kelipatan 200 saat
#   operator menggulir ke kaki daftar. commits.length < limit = history habis (satu-satunya penanda akhir).
#   SPEC-523 · ADR-0107: graph SENGAJA TETAP jendela tumbuh, BUKAN halaman page/limit — lane dihitung dari
#   commit KONTIGU, jadi halaman diskrit memutus tautan induk–anak di batas halaman. `total` =
#   `git rev-list --count` dengan ref selector YANG SAMA dengan `git log`-nya (kalau berbeda, angkanya
#   menghitung ref yang tak digambar) → UI menuliskan "N dari T commit". Repo tak ada/galat → total 0.
GET    /projects/:id/commit/:sha        # { sha,parents,author,at,subject,body,changed[], signed,committer,committedAt,authorEmail }  404 sha bukan hex / tak ada (SPEC-233)
POST   /projects/:id/git                { op, ...args, force? }   # { ok, stdout, stderr, current }
#   op ∈ checkout|branch|merge|cherry-pick|revert|delete-branch (+ SPEC-233 di blok Git graph parity). 400 op/field cacat; 400 tanpa repoDir.
#   merge menerima ff opsional (SPEC-193): absen=default git (ff bila bisa); "no-ff"=selalu merge commit; "ff-only"=ff saja (409 bila tak bisa). ff lain → 400.
#   merge menerima deleteBranch opsional (SPEC-193): setelah merge sukses, hapus branch itu lokal (-D) lalu origin bila remote-tracking-nya ada (git push origin --delete). "" → 400. Gagal salah satu langkah → 409 (merge tetap terjadi).
#   delete-branch menerima local?(default true)/remote? opsional (SPEC-206): local → git branch -d/-D; remote → git push origin --delete. local:false+remote → hapus origin saja (ref origin/<b> tanpa branch lokal). Gagal salah satu langkah → 409 (langkah sebelumnya sudah terjadi).
#   409 bila ada sesi aktif project (force melewatinya) ATAU git exit≠0 (stderr diteruskan). force → -f/-D.
```

> Semua bekerja pada **`Project.repoDir` (working tree utama)** — read diturunkan dari git tiap request
> (tanpa cache, cermin ADR-0018). Mutasi git digerbang sesi-aktif + tree-bersih dengan escape `force`
> (ADR-0034). Read-di-`ref` memungkinkan **melihat** branch local/origin tanpa checkout.

### Git graph parity (SPEC-233 · ADR-0055)
```
# Merge isolasi (SPEC-229/ADR-0053) — bentuk { status:"clean",detail } | { status:"conflict",sessionId }
POST   /projects/:id/git/merge          { source, ff?, deleteBranch? }   # merge → branch current, worktree isolasi
POST   /projects/:id/git/rebase         { onto }                         # rebase branch current → onto (isolasi + sesi agen)
POST   /projects/:id/git/pull           { source, ff? }                  # pull remote branch → current (isolasi + sesi agen)
POST   /projects/:id/git/drop           { sha }                          # buang satu commit dari branch current (isolasi + sesi agen)
#   SPEC-377 · sesi penyelesai konflik keempatnya lahir dari Setting.agent + model/effort blok agen itu
#   (codex → ensureCodexTrust dulu). Tak ada override per-request: pilihan agen hidup di Settings.
# Read live (ADR-0018) — tanpa cache/kolom DB
GET    /projects/:id/status             # { branch, ahead, behind, staged[], unstaged[], untracked[], clean }
GET    /projects/:id/stashes            # [{ ref, message, at }]
GET    /projects/:id/remotes            # [{ name, fetch, push }]
GET    /projects/:id/commit/:sha/file?path=       # { path,status,binary,truncated,diff,content }  diff commit vs parent
GET    /projects/:id/compare?from=&to=            # { from, to, changed:{path,add,del,status,binary}[] }
GET    /projects/:id/compare/file?from=&to=&path= # { path,status,binary,truncated,diff,content }
GET    /projects/:id/graph/search?q=&by=          # { shas:string[] }  by ∈ all|message|author|hash
GET    /projects/:id/archive?ref=&format=         # stream (download) git archive  format ∈ zip|tar; 400 ref tak valid
GET    /projects/:id/pr-url?branch=&base=         # { url:string|null }  URL "Create PR" dari origin (github/gitlab/bitbucket) atau null
POST   /projects/:id/remotes  {name,url} · PATCH /projects/:id/remotes/:name {url} · DELETE /projects/:id/remotes/:name   # → Remote[]; 400 field cacat; 409 git gagal
# Daftar & bersihkan branch (SPEC-360 · ADR-0077 · SPEC-859) — nilai turunan git, tanpa kolom DB
GET  /projects/:id/branches/unused?base=&include=
#   { base, baseRemote, current, branches:[{name,local,remote,merged,mergedLocal,mergedRemote,lastCommit:{sha,at,subject}|null,locks[],worktree?}] }
#   include ∈ merged (DEFAULT) | all. `all` = SELURUH ref (refs/heads ∪ refs/remotes/origin), ter-merge
#   maupun belum (SPEC-859). Tanpa parameter itu himpunan barisnya = HANYA yang ter-merge, seperti sebelumnya.
#   local/remote = ref itu ADA (bukan "ref itu ter-merge"). merged = TIAP sisi yang ada sudah ter-merge
#   ke base-nya (local → base, origin → origin/<base>); mergedLocal/mergedRemote memberi per-sisinya.
#   base: ?base= → main → master → branch aktif → "HEAD". TAK PERNAH hardcode "main" (SPEC-227).
#   base di-resolve ke SHA sebelum diberikan ke --merged: `--end-of-options` TAK bisa dipakai di sana
#   (git menelannya sebagai nilai --merged, lalu --format jadi argumen posisi). Hex tak pernah jadi flag (ADR-0032).
#   locks ∈ current|base|worktree|spec-open|session — kosong = boleh dihapus. base & current ikut tampil (terkunci).
#   `session` terpisah dari `worktree` karena sesi lahir --detach (ADR-0002) → tak muncul di `git worktree list`.
#   SPEC-861 · `worktree` (path) ada hanya saat kunci `worktree` menyala → UI menautkannya ke barisnya di tab Worktrees.
#   Disaring: baris `(no branch)` (dipancarkan saat dijalankan di worktree detached) & `origin/HEAD` (git memendekkannya jadi bare `origin`).
#   Urutan deterministik (urut nama); daftar TAK dipotong server — klien yang membatasi render.
#   404 project tak ada; tanpa repoDir/bukan repo → { base:"", baseRemote:null, current:"", branches:[] }.
POST /projects/:id/branches/delete  { names:string[], scope?, base?, allowUnmerged? }
#   { base, results:[{name,ok,scope,forced?,error?}] }
#   scope ∈ local|remote|both (default both); menyempit per branch mengikuti ref yang benar-benar ada.
#   Menurunkan ulang daftar (include:"all") lalu memvalidasi tiap nama: bukan branch nyata / terkunci → ok:false.
#   allowUnmerged (SPEC-859, amandemen ADR-0077): tanpa itu baris belum-ter-merge ditolak dengan alasan yang
#   menyebut risiko kehilangan commit. Dengan itu `-D` dipakai HANYA untuk sisi lokal yang !mergedLocal, dan
#   barisnya balas forced:true. Kunci proteksi MENANG atas allowUnmerged. `push origin --delete` tak butuh flag.
#   Selalu 200 bila body sah — kegagalan hidup di baris results, bukan status HTTP.
#   TAK digerbang sesi aktif global (op ref-only, ADR-0055); pagarnya per-branch.
#   400 names/scope cacat, allowUnmerged bukan boolean, tanpa repoDir.
#   Capability agent: keduanya di domain `projects` (projects:read/write), BUKAN `ide` — cermin GET /branches lama.
# Worktree yang masih HIDUP (SPEC-861 · ADR-0132) — nilai turunan git, tanpa kolom DB, tanpa cache
GET  /projects/:id/worktrees          # { repoDir, worktrees:[{path,name,head,branch|null,prunable,locked,deletable,blocked|null,spec:{id,stage}|null,session:{id,specId}|null,createdAt,orphan?:{historyId,sessionId}}] }
#   Turunan `git worktree list --porcelain` TIAP request. Entri `.worktrees/.trash/**` DIKECUALIKAN —
#   itu wilayah reaper & sudah punya permukaannya sendiri (GET /terminal/cleanups, ADR-0116).
#   branch null = detached HEAD → pakai `head` (sesi hanoman SELALU detached, ADR-0002).
#   spec dipetakan dari `basename(path)` == sessionIdForSpec(specId) (ADR-0015); merge-*/cron-* → null.
#   deletable = path !== repoDir && path !== mainPath (baris pertama porcelain = working tree
#   utama git yang sesungguhnya, ADR-0163/SPEC-1150) — bukan lagi ownsWorktree container-based;
#   worktree di luar .worktrees kini deletable. ownsWorktree tetap gerbang SPEC-362 terpisah,
#   dipakai session-close/spec-reset untuk pelepasan OTOMATIS (lihat DELETE /terminal/sessions/:id).
#   Checkout utama ikut tampil dengan deletable:false + blocked:"checkout project".
#   Path git selalu FISIK (macOS: /var/folders → /private/**) → dinormalkan lewat realpath.
#   orphan (SPEC-1109/ADR-0162) = history TERBARU per cwd fisik terbuka/reconciled dan tmux tidak
#   memiliki pane dengan id sama atau cwd di checkout itu. Pane exited tetap melindungi checkout.
#   History closed terbaru membatalkan klaim lama; history nihil bukan yatim. Tanpa kolom/cache.
#   404 project tak ada; tanpa repoDir/bukan repo → daftar kosong. Tmux gagal → galat, BUKAN nol sesi.
GET  /projects/:id/worktrees/stats?name=   # { name, sizeBytes:number|null, dirtyFiles:number|null, orphanCommits:number|null }
#   Sinyal MAHAL (du -sk + git status) sengaja terpisah supaya daftar tak menunggunya; UI memuat per baris.
#   orphanCommits = commit yang HANYA hidup di worktree ini (branch yang ter-checkout di sini ikut
#   dikecualikan, karena 'hapus branch juga' akan ikut menghapusnya) = kerja yang benar-benar hilang.
#   Gagal membaca status/rev-list → null, bukan nol. Dialog mengakui dampak tidak diketahui dan
#   selalu menyebut hilangnya seluruh isi termasuk ignored; nol bukan jaminan aman dihapus.
#   `name` divalidasi terhadap daftar TURUNAN → klien tak pernah mengirim path. 404 nama di luar daftar.
POST /projects/:id/worktrees/delete  { names:string[], deleteBranch?, orphanOnly? }  # { results:[{name,ok,cleanup|null,closedSession?,branch?:{name,ok,error?},error?}] }
#   orphanOnly:true = pemungutan setelah konfirmasi operator (ADR-0162), BUKAN penutupan sesi.
#   Daftar + history dibaca ulang per baris; nama ambigu/non-kanonik/checkout project/bukan yatim
#   ditolak. Tmux dibaca ulang tepat sebelum rename: pane yang kembali hidup tidak ditutup.
#   releaseWorktreeToTrash melempar bila rename gagal, mempertahankan path asal TANPA fallback
#   remove sinkron. Byte sesudah rename milik reaper .trash/**. Branch tidak ikut dihapus.
#   400 orphanOnly bukan boolean atau orphanOnly:true + deleteBranch:true.
#   Gateway Telegram wajib confirmation inline untuk route ini, termasuk mode orphanOnly.
#   Tanpa orphanOnly:true, kontrak penghapusan normal berikut tetap berlaku.
#   Urutan mengikat: turunkan ulang daftar → gerbang deletable → [sesi hidup? closeSession()] →
#   releaseWorktree() (rename ke .trash, SPEC-742 — event loop tak terblokir) → git worktree prune →
#   [deleteBranch? deleteBranches() BESERTA pagar kunci ADR-0077, bukan jalur kedua].
#   prune dijalankan SEKARANG: di situlah kunci BranchLock "worktree" lepas (itu inti SPEC-861), dan
#   itu pula yang membereskan baris `prunable` (registrasi tanpa direktori).
#   Tak ada baris terkunci permanen: sesi hidup / backlog belum done / isi kotor = PERINGATAN yang
#   dinamai dialog konfirmasi (useConfirm + impact[], ADR-0127), bukan penolakan. Yang menolak hanya
#   checkout utama repo (ADR-0163). Penghapusan BRANCH tetap bisa gagal & alasannya dilaporkan di
#   baris `branch`.
#   Selalu 200 bila body sah — kegagalan hidup di baris results. 400 names cacat, tanpa repoDir.
#   Capability agent: read = ide:read, delete = ide:git (akses danger, ADR-0155); diturunkan DARI METHOD.
# Isolasi (merge/rebase/pull/drop): { status:"clean",detail } | { status:"conflict",sessionId } | 400 body/target · 409 detached/source hilang/working-tree kotor
# Read (status/stashes/remotes/compare/search): 404 project tak ada; commit-file/compare-file: 400 path keluar repo · 404 tak ada
# GET /projects/:id/graph menerima filter opsional: ?branches=a,b&showRemote=&showTags= (default = --all lama)
# POST /projects/:id/git op += reset|reset-worktree|clean|tag|delete-tag|push-tag|stash|stash-apply|
#   stash-pop|stash-drop|stash-branch|rename-branch|push-branch|fetch. Gate sesi hanya untuk op yang
#   menyentuh working tree (touchesTree); tag/rename/push/fetch/stash-drop lolos gate (ADR-0055).
```

## Settings / notifications / limits
```
GET/PUT  /settings                      # Setting blob (zSetting): model, effort, autoDefault, autoScaffold,
#                                         notifyFail, notifyDone (bool), notifySound — SPEC-180. Tanpa dailyBudget/maxConcurrent.
#                                         notifyDecisionTelegram (bool, default true) — ADR-0226: sesi menunggu keputusan juga
#                                           dikirim ke tiap user id allowlist Telegram (bot token + allowlist saja; gateway
#                                           percakapan tak perlu jalan). Tanpa route baru; tool MCP settings_get/set sudah cukup.
#                                         autoResumeSessions (bool, default false) — ADR-0235: auto-resume SEMUA sesi
#                                           (backlog + bebas) yang terputus saat reboot/crash. Tanpa route baru.
#                                         model/effort = DEFAULT GLOBAL sesi baru (Claude Sonnet 5/medium;
#                                           Codex GPT-5.6 Terra/medium) (SPEC-252/ADR-0061); per sesi di-override saat Start.
#                                         phaseModels DICABUT (SPEC-252/ADR-0061) — baris lama yang masih memuatnya tetap parse (diabaikan).
#                                         goal { enabled:false, condition:"" } (SPEC-332/ADR-0073) — default global mode goal
#                                           sesi backlog; condition kosong = pakai default DoD bawaan. Blok selalu ADA di response
#                                           (zod .default()), jadi baris Setting lama tetap parse tanpa migration.
#                                         agent: "claude"|"codex"|"antigravity" (default "claude") + codex { model:"gpt-5.6-terra",
#                                           effort:"medium" } (SPEC-338/ADR-0074) — mesin sesi default + katalog
#                                           model/effort codex. model/effort di akar TETAP milik claude.
#                                         conflict { enabled:false, agent:"claude", model:"claude-opus-5",
#                                           effort:"xhigh" } — SPEC-383/ADR-0081 · default KHUSUS sesi
#                                           penyelesai konflik rebase/merge (3 pintu: POST /specs/:id/integrate,
#                                           POST /projects/:id/git/{merge,rebase,pull,drop}, POST
#                                           /terminal/sessions/:id/integrate). OPT-IN: enabled:false →
#                                           mewarisi default global (agent + model/effort agen itu) persis
#                                           seperti sebelum SPEC-383. Satu triple (bukan blok per-agen):
#                                           menukar `agent` menukar model/effort sekalian. Effort codex
#                                           dikoersi saat dibaca (coerceCodexEffort). Blok selalu ADA di
#                                           response (zod .default()) → baris Setting lama tetap parse,
#                                           TANPA migration. Tak ada override per-request di body integrate.
#                                         verifyScope: "changed"|"full"|"none" (default "changed") — SPEC-376/ADR-0080, none ADR-0229 ·
#                                           scope verifikasi default sesi backlog; per sesi di-override saat Start.
#                                           Kunci selalu ADA di response (zod .default()), jadi baris Setting lama
#                                           tetap parse tanpa migration.
#                                           Keduanya .default() → baris lama tetap parse, TANPA migration.
#                                         SPEC-339 · blok codex dinormalkan saat DIBACA: model pensiun
#                                           (gpt-5.4, gpt-5.4-mini, gpt-5.3-codex-spark) → gpt-5.5, lalu effort
#                                           dikoreksi ke yang didukung model itu (mis. luna+ultra → xhigh).
#                                           Server tetap lenient (z.string()); PUT nilai apa pun diterima,
#                                           tapi yang dibaca kembali sudah pasangan yang sah.
#                                         telegram { enabled:false, progress:true,
#                                           engine:{ enabled:false, agent:"claude",
#                                                    model:"claude-opus-5", effort:"xhigh" } }
#                                           SPEC-476/ADR-0096 + SPEC-492 · `engine` = runtime/model/effort
#                                           KHUSUS sesi operator Telegram (beban kanal ini beda jauh dari
#                                           sesi kerja: baca API lalu rangkum, bukan tulis kode). OPT-IN:
#                                           enabled:false → mewarisi default global persis
#                                           (sessionAgentDefaults). Bentuknya SAMA dengan lead.engine —
#                                           satu definisi `zAgentEngine` di shared/src/agent-engine.ts,
#                                           yang WAJIB duduk di modul daun karena entities.ts sudah
#                                           meng-import ./telegram (siklus → TDZ saat boot). Effort codex
#                                           dikoersi saat dibaca (coerceCodexEffort). Blok selalu ADA di
#                                           response (zod .default()) → baris Setting lama tetap parse,
#                                           TANPA migration. Dibaca ULANG tiap sesi operator LAHIR (bukan
#                                           tiap chat lahir — TelegramChat.agent/model/effort MEMBEKUKAN
#                                           nilai saat chat pertama menyapa dan tak punya penulis lain),
#                                           jadi ia berlaku untuk sesi BERIKUTNYA; sesi yang sedang jalan
#                                           tak pernah di-restart diam-diam.
#                                           Perubahan `engine` SAJA TIDAK memicu reloadTelegramGateway()
#                                           (telegramReloadNeeded) — reload memanggil getMe() dan bisa
#                                           menjatuhkan readiness ke `error` gara-gara satu dropdown.
#                                         PUT ganti seluruh blob (full replace).
GET      /antigravity/version           # { version: string|null, error: string|null } (SPEC-1442/ADR-0221)
GET      /codex/version                 # { version: string|null, minRequired: "0.144.0", ok: boolean }  (SPEC-339)
#   Baca-global (ADR-0187): agent token mana pun, tanpa capability. Tool MCP: `hanoman_codex_version`.
GET      /session-results?projectId&limit  # SessionResultView[] terbaru dulu · limit default 200, maks 1000 (SPEC-213/ADR-0047)
DELETE   /session-results?projectId&before # { purged } · 400 tanpa keduanya / `before` cacat · tiap baris dihapus lewat
#   `deleteSynced` -> tombstone menyeberang ke SEMUA mesin (ADR-0119). Agent token (ADR-0188): GET =
#   `activity:read`, DELETE = `activity:write`. Tool MCP: hanoman_activity_{list,purge}; purge bermode `danger`.
#   Versi codex CLI pada konteks sesi efektif (host: `<HANOMAN_CODEX_BIN> --version`; sandbox:
#   probe biner yang sama di `HANOMAN_SESSION_IMAGE`, cache 5 menit). `version: null` = tak
#   terdeteksi (biner/image tak ada / keluaran tak dikenal) dan itu TIDAK dianggap gagal → `ok: true`.
#   Murni observabilitas untuk catatan lunak di Settings & picker Start; TIDAK pernah memblokir Start
#   (ADR-0037 — agen dipercaya, isolasi lewat worktree).
GET      /methods/status               # { agents[], methods[] }  (SPEC-739/ADR-0114)
#   Kesiapan skill tiap METODE × tiap AGEN di MESIN ini. Diturunkan LIVE dari disk tiap request —
#   nol tabel, nol kolom, nol entri `FIELDS` sync (properti mesin, cermin LocalBinding/repoDir):
#   kolom status instalasi akan basi persis saat ia paling menyesatkan, yakni sesudah operator
#   memasang skill yang kurang (ADR-0011/0018).
#     agents[]  { agent, home, roots[], skills }        — akar yang dipindai + jumlah skill
#     methods[] { method, label, agent, ready,          — |METHOD_IDS| × 2 agen
#                 missingPackages[], missingSkills[], install[] }
#   DUA daftar terpisah dan keduanya wajib: `missingPackages` dari `MethodDef.requires` (nama PAKET),
#   `missingSkills` dari `phaseSkills ∪ exitSkills` (id SKILL yang benar-benar dipanggil prompt).
#   `install[]` = perintah dari katalog untuk agen itu. Pencocokan KETAT & id persis — skill polos
#   `brainstorming` TIDAK memuaskan `superpowers:brainstorming`. Murni observabilitas: metode belum
#   siap ditandai, TIDAK pernah memblokir Start (ADR-0037), cermin GET /codex/version.
#   Baca-global (ADR-0187, mengamandemen ADR-0114 §4): `GET` terbuka untuk agent token mana pun tanpa
#   capability, method tulis tetap cookie-only. Tool MCP: `hanoman_methods_status`.
GET      /limits/codex                  # CodexLimitsDTO { status, windows[], fetchedAt, plan }  (SPEC-338/ADR-0074)
#   Limit langganan CODEX. Sumbernya BUKAN jaringan: codex menulis `rate_limits` (used_percent,
#   window_minutes, resets_at, plan_type, rate_limit_reached_type) ke rollout sesinya di
#   $CODEX_HOME/sessions/<Y>/<M>/<D>/*.jsonl; server membaca ekor rollout terbaru (≤512KB, ≤8 berkas,
#   cache 30s). Tak ada token codex yang disentuh.
#   `windows[]` memakai LimitWindow yang sama dengan /limits. Label diturunkan dari `window_minutes`
#   (300 → "Sesi 5 jam", 10080 → "Mingguan"), TIDAK dari nama kunci: `primary` terbukti bisa berupa
#   window mingguan maupun 5-jam tergantung akun/waktu. `resets_at` codex = epoch DETIK → ISO.
#   `isActive` hanya true untuk window yang disebut `rate_limit_reached_type` (codex tak punya is_active).
#   status: ok = snapshot ≤12 jam; stale = lebih tua (tetap ditampilkan, ditandai); unavailable = belum
#   pernah ada sesi codex yang melaporkan kuota → badge disembunyikan di UI.
GET      /limits/accounts               # AccountLimitsDTO[] — limit per akun runtime (bawaan + terdaftar)  (ADR-0234)
#   SENGAJA tanpa email (prefix /limits = GLOBAL_READ). Sumber sama dengan limit bawaan, diarahkan ke kredensial/
#   home akun; tanpa refresh token → akun menganggur `stale`/`unavailable`. Akun bawaan = service lama apa adanya.
GET      /runtime-accounts              # RuntimeAccountsListDTO { accounts[], sandbox }   settings:read (ADR-0234)
POST     /runtime-accounts              # {runtime,label} → 201 RuntimeAccountDTO · 409 account-label-taken   COOKIE_ONLY
PATCH    /runtime-accounts/:id          # {label} → RuntimeAccountDTO · akun bawaan → 400   COOKIE_ONLY
DELETE   /runtime-accounts/:id          # 204 · 409 account-in-use · akun bawaan → 400      COOKIE_ONLY
PUT      /runtime-accounts/default      # {runtime,accountId} → RuntimeAccountsListDTO     settings:write
#   409 account-runtime-mismatch | account-sandbox-unsupported; `default:<runtime>` = kembali ke akun bawaan.
POST     /runtime-accounts/:id/login    # {deviceAuth?} → 201 {id} sesi terminal login (perintah dirakit server)  COOKIE_ONLY
POST     /runtime-accounts/:id/check    # → RuntimeAccountDTO (status login terbaru)       COOKIE_ONLY
#   POST /terminal/sessions (backlog & terminal agen) menerima `account?`: 404 account-not-found,
#   409 account-runtime-mismatch | account-not-logged-in | account-sandbox-unsupported | antigravity-account-busy.
#   Body error akun: { error: <kode>, message }.
GET      /limits/antigravity            # AntigravityLimitsDTO { status, windows[], fetchedAt }  (ADR-0224)
#   Limit langganan ANTIGRAVITY CLI (`agy`). agy tak menulis kuota ke disk, jadi server membaca token
#   OAuth agy dari Keychain macOS (go-keyring: service `gemini`, akun `antigravity`) dan memanggil
#   POST https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary
#   dengan UA `antigravity/cli/<versi terpasang> (hanoman)`, sesuai sumber agy 1.5.19.
#   Bila versi tak terbaca atau sumber utama gagal, fallback ke host cloudcode-pa dengan UA
#   `antigravity (hanoman)`. Token TAK PERNAH di-refresh; token kedaluwarsa = nol request kuota.
#   Cache 60s, anggaran request kuota 5s. Tool MCP tetap `hanoman_limits_antigravity` (read).
#   `windows[]` = satu per (grup model × bucket): label "Gemini · Mingguan", "Claude/GPT · Sesi 5 jam";
#   usedPct = round((1 − remainingFraction) × 100); `isActive` true hanya untuk bucket yang habis.
#   status: ok = fetch sukses; stale = token kedaluwarsa/fetch gagal sesudah pernah sukses (data
#   terakhir); unavailable = belum pernah terbaca, bukan macOS, atau knob
#   `HANOMAN_ANTIGRAVITY_LIMITS_FETCH=0` → badge disembunyikan. Siar: grup `antigravityLimits` (30 dtk).
#   `fetchedAt` = waktu SNAPSHOT (bukan waktu baca) — beda semantik dari /limits milik claude.
GET      /notifications  ?page&limit    # { items:Notification[], unread:int, total:int, page:int, pageSize:int }
#                                         SPEC-180 · SPEC-523/ADR-0107. TANPA `limit` → 50 teratas persis
#                                         seperti sebelum SPEC-523: fungsi yang sama memberi makan frame siar
#                                         WebSocket `notifications` tiap 3 dtk (ADR-0039), dan menyiarkan
#                                         seluruh riwayat tiap 3 dtk adalah regresi biaya. Yang ditambahkan
#                                         `total` — supaya 50 berhenti berpura-pura jadi semuanya.
#                                         `unread` SELALU dari seluruh baris, tak pernah dari halaman diminta.
#                                         Arsip berhalaman ada di modal "Semua notifikasi" (bell tetap live).
#   Notification dibuat server-side saat backlog masuk `done` (advanceStage + write-through GET /specs).
#   type ∈ done|decision|drift|error|ticket|fail|lead|webhook|automerge (fail SPEC-298 = sesi scheduler gagal/limit,
#   rekonsil akhir sesi). SPEC-486 · ADR-0103 · `automerge` (key `automerge:<specId>`) merangkap DUA peran:
#   laporan hasil auto-merge (bersih / konflik / galat / dilewati, berikut alasannya) DAN penanda
#   idempotensi durable — `key` unik itulah yang membuat sweep tak pernah mencoba item yang sama dua kali,
#   lintas restart sekalipun. Ber-`specId`, jadi `notifTarget` mengarahkannya ke Backlog tanpa perubahan UI.
POST     /notifications/read            # 204; tandai semua unread jadi terbaca
POST     /notifications/:id/read        # 204; ADR-0204 · tandai SATU notifikasi terbaca. Idempoten (readAt pertama
#                                         dipertahankan). 404 { error } bila id tak ada. Read-state global: tak ada
#                                         pemeriksaan kepemilikan. MCP: hanoman_notification_mark_read (notifications:write).
DELETE   /notifications                 # 204; clear semua
GET      /limits                        # { …usage } dari OAuth usage API Anthropic (cache 30s, stale/unavailable fallback) — SPEC-181/ADR-0024
GET      /update                        # UpdateStatus — status update dari registry npm. SPEC-214/398/405
#   UpdateStatus = { currentVersion, latestVersion|null, registry:{status:"ok"|"unavailable",checkedAt},
#                    updateAvailable, command, canApply }
#   updateAvailable = compareSemver(latest, current) > 0, sesudah GET <registry>/hanoman/latest (ter-gate HANOMAN_UPDATE_FETCH=1, TTL 5 mnt)
#   canApply        = proses server ini anak dari `hanoman start` (env HANOMAN_SUPERVISOR=1) — SPEC-405/ADR-0088
#   command         = "npm i -g hanoman@latest --prefer-online" saat updateAvailable, "" bila tidak. `--prefer-online`
#                     memaksa revalidasi packument: tanpa itu `@latest` bisa diselesaikan dari metadata cache yang
#                     basi dan tombol update memasang ulang versi yang sama. Cermin INSTALL_ARGS (cli/commands/update.ts).
POST     /update/apply                  # { confirm?: boolean } — SPEC-405 · ADR-0088. Server TAK memasang apa pun:
#   ia keluar dengan UPDATE_RESTART_EXIT=75 dan supervisor `hanoman start` yang `npm i -g … --prefer-online` lalu menjalankan ulang.
#   400 { error:"bad-body" }                                 — confirm bukan boolean
#   409 { error:"unsupervised" }                             — canApply false
#   409 { error:"up-to-date", current }                      — tak ada versi lebih baru
#   409 { error:"confirm-required", liveSessions, from, to }  — dry-run; sesi hidup dihitung SAAT ITU, tak memblokir
#   202 { accepted:true, from, to, liveSessions }             — lalu proses keluar
#   agent token DITOLAK (403): prefix status hanya GLOBAL_READ untuk method baca
GET      /fs/browse?path=               # directory picker sisi server; menopang `FolderPicker` di modal
#   Project baru (repoDir/folder clone), modal Edit project (path per-mesin, SPEC-858), DAN kartu
#   "Belum ada checkout di mesin ini" di detail project (SPEC-867 — folder yang dipilih di sana
#   adalah INDUK folder clone). Hanya melist DIREKTORI, jadi ia tak bisa menjawab "folder ini kosong?".
GET      /health                        # publik; liveness
```

### Runtime config sensitif (SPEC-215/477/761)

`GET /config` tidak pernah memulangkan secret utuh. `PUT`/`DELETE /config` untuk kategori
`credential`, termasuk `SYNC_SERVER_URL`, adalah cookie-admin-only. Mengganti sync URL menormalkan
exact origin dan, dalam transaksi yang sama, menulis tombstone `SYNC_DEVICE_TOKEN`; client aktif
berhenti dan respons menyatakan token baru diperlukan. Record pull/push dibatasi ukuran dan schema
entity/field/type/date sebelum apply; field LOCAL-only seperti launch approval ditolak/dibuang.

Transport sync dan attachment fetch memakai Bearer header, address-pinned DNS, timeout/response cap,
dan no-redirect. Query credential ditolak. `GET /sync/ws` adalah machine-to-machine Bearer, bukan
browser ticket.

## Dokumentasi AI Agent (SPEC-489) — **PUBLIC**

```
GET /agent-integration.md   -> 200 text/markdown; charset=utf-8   # isi docs/agent-integration.md apa adanya
#   404 { error } bila naskahnya tak ada di instalasi (pesan menyebut berkasnya, BUKAN 500)
#   Tak ada method tulis. Tak ada varian JSON/PDF.
```

> **Tanpa auth**, masuk daftar `PUBLIC` di `app.ts` sejajar `GET /health`. Alasannya bukan kelalaian:
> byte-nya sudah publik di repo GitHub (paket MIT), dan menggerbanginya berarti agen yang
> capability-nya kurang menerima **403 pada dokumen yang justru menjelaskan arti 403 itu** — persis
> kelas "401 telanjang tak bisa dibedakan" yang sudah dibayar ADR-0099. Ia juga yang membuat
> janji fitur ini ("cukup diberi tautan + token") benar-benar berlaku: tautannya terbaca **sebelum**
> token disetel.
>
> **Satu naskah, tiga permukaan, nol salinan:** berkas `docs/agent-integration.md` di repo →
> endpoint ini → kartu "Dokumentasi AI Agent" di Settings (yang me-render respons endpoint ini,
> bukan salinannya). Berkasnya dicari `pickGuideFile()` (`server/src/guide-file.ts`) di dua layout —
> `<pkg>/docs/…` untuk paket npm, `<repo>/docs/…` untuk checkout (`server/dist` **dan** `server/src`
> sama dalamnya) — dengan override `HANOMAN_AGENT_DOC` yang **melempar** bila di-set tapi tak ada
> (cermin `HANOMAN_WEB_DIR`). Resolusinya duduk di `app.ts`, bukan di route-nya: `import.meta.url`
> sebuah route sedalam `server/src/routes` saat tsx tapi `server/dist` sesudah dibundel esbuild.
> Naskahnya ikut `copyPlan`/`files`/`REQUIRED_ARTIFACTS` paket npm — tanpa itu setiap instalasi npm
> menjawab 404 sementara checkout dev terlihat sehat.
>
> Kelengkapan isinya diikat ke katalog oleh `server/test/agent-doc-contract.test.ts`
> (`CAPABILITY_DOMAINS`, daftar `COOKIE_ONLY`, `zSpecSource`, plus larangan token nyata) — pengganti
> render-dari-katalog ADR-0100 yang tak mungkin di sini karena kendalanya satu berkas markdown.

## Agent tokens (SPEC-257 · ADR-0065)

> Panduan berhadapan-agen (cara AI agent eksternal terhubung, langkah demi langkah + contoh `curl`): [`docs/agent-integration.md`](../../../docs/agent-integration.md) — **naskah yang sama** disajikan runtime di `GET /api/agent-integration.md` (publik, markdown mentah) dan dirender di panel "Akses AI Agent" di UI (SPEC-265/489).

```
# Kelola kredensial AI agent — sesi cookie (manusia, tak dibatasi) ATAU agent token ber-`tokens:read|write`
# (ADR-0196: pagar tak-eskalasi-diri di handler — token hasil cetak/ubahan ⊆ capability pemanggil, target
# tak boleh lebih berkuasa dari pemanggil, token sendiri tak bisa diubah/dicabut → 403 `{ exceeds | self }`).
GET    /agent-tokens/capabilities   -> { capabilities: CapabilityInfo[] }   # katalog 48 (23 domain; 7 punya akses ke-3 `danger`) untuk UI
GET    /agent-tokens                 -> { items: AgentTokenView[] }          # tanpa hash/plaintext
POST   /agent-tokens { name, capabilities[] }  -> 201 { ...AgentTokenView, token }   # plaintext hnm_agt_… SEKALI
#   400 nama kosong / capability asing (divalidasi vs CAPABILITY_IDS). createdBy = user pemanggil.
PATCH  /agent-tokens/:id { name?, capabilities?, enabled? }  -> 200 AgentTokenView   # 400 body cacat; 404 tak ada
DELETE /agent-tokens/:id             # 204 · revoke (set revokedAt); 404 tak ada
#   AgentTokenView = { id, name, tokenPrefix, capabilities[], enabled, createdBy|null, createdAt, lastUsedAt|null, revokedAt|null }
```

> **Capability** = `"<domain>:<access>"`, `access ∈ {read,write,danger}`, **write⊇read** dan `danger`
> tak diimplikasikan apa pun (ADR-0155). 23 domain (15 inti + 8 admin ADR-0196..0198 di bawah): `projects`,
> `backlog`, `sessions` (spawn agen = RCE), `docs`, `ide`, `vps` (remote exec), `settings` (+`/scheduler`),
> `support` (tickets + issue GitHub), `notifications`, `lead` (ADR-0091), `agents` (ADR-0094),
> `telegram` (ADR-0096), `team` (papan Tim: `/tasks*` + `/members*`, ADR-0157). Peta route→capability di `server/src/services/agent-capabilities.ts`:
> GET/HEAD → `:read`, selainnya → `:write`; sub-path `/projects/:id/{docs,prds}` → `docs`,
> `/projects/:id/{tree,file,git,status,graph,commit,compare,remotes,…}` → `ide`; WS terminal → `sessions:write`.
> **Read-only global** (`/limits`,`/limits/codex`,`/limits/antigravity`,`/limits/accounts`,`/update`,`/events/ws`,`/fs/browse`,`/health`) → token
> ber-capability apa pun — bahkan token TANPA satu pun capability — **hanya untuk method baca**
> (SPEC-405 · ADR-0088). Keempat yang bukan WS/health punya tool MCP ber-`capability: null` (ADR-0157). **Tak-boleh-didelegasikan** (agent → 403):
> `/auth`, `/agent-tokens`, `/device-tokens`, `/sync`, tulis `/portal` (ADR-0195; baca = `portal:read`),
> `/session-events` (ADR-0146), `/presence` (ADR-0147),
> `/remote-control` (SPEC-1215 · ADR-0165), `/devices/:deviceId/relay/*` (SPEC-1216 · ADR-0165 §6 —
> menjalankan aksi sesi di mesin lain atas nama pemanggil), dan
> route tak dikenal peta → cookie-only. **Dibuka oleh capability BARU opt-in** (membalik ADR-0097/0100/0110, lewat
> ADR-0193/0194/0195): `/telegram/{settings,test,credentials}` → `telegram:admin` (danger), `/webhooks` → `webhooks:read|write`,
> `/client-accounts` → `clients:read|write`, baca `/portal` → `portal:read`. Master switch
> (SPEC-405 · ADR-0088). Keempat yang bukan WS/health punya tool MCP ber-`capability: null` (ADR-0157).
> **Permukaan admin yang DIBUKA opt-in (ADR-0196..0198, mengamandemen ADR-0065/0165/0166/0147)** — domain
> `tokens` (`/agent-tokens*`), `devices` (`/device-tokens*`), `access` (`/auth/users*`,
> `/auth/change-password`; `access:admin` = danger), `remote` (`/remote-control`; `remote:control` = danger),
> `relay` (`/devices/:deviceId/relay/*`; `relay:exec` = danger, semua method), `logs` (`/logs*`),
> `presence` (`GET /presence`), `metrics` (`/custom-agents/{metrics,invocations/:id}`). **Tak-boleh-didelegasikan**
> (agent → 403): `/auth/{status,setup,login,logout}`, `/sync`, `/webhooks` (ADR-0100), `/portal` &
> `/client-accounts` (ADR-0110), `/session-events` (ADR-0146; agent token → 401 HMAC), `/terminal/workspace`
> (tata letak browser per akun), dan `/telegram/{settings,test,credentials}` (ADR-0097); route tak dikenal
> peta → cookie-only. Master switch
> `Setting.agentAccessEnabled` (PUT /settings) mematikan semua. **Kecuali** endpoint `PUBLIC`
> (`/health`, `/auth/status`, `/auth/login`, `/auth/setup`, `/agent-integration.md`) yang tak pernah
> menyentuh gate ini sama sekali.

> **Sync mesin-ke-mesin** (SPEC-213/761 · ADR-0043/0117): surface `/api/sync/{pull,push,ws}` diotorisasi
> **device token Bearer header**, di-**bypass** gate cookie. Credential query selalu 401.

> **Arah NAIK di `/api/sync/ws`** (SPEC-919 · ADR-0147, **mengamandemen ADR-0046**): klien mengirim
> satu jenis frame ke atas socket sync yang sudah dipegangnya —
> `{ t:"presence", v:1, sessions:[{ sessionId, projectId, specId?, flow?, phase?, agent,
> status:"working"|"waiting"|"exited", startedAt }] }`, semantik **ganti-penuh**, zod `.strict()`
> (kunci asing DITOLAK — itulah yang menegakkan "tak ada isi terminal"), `sessions` ≤ 100.
> `deviceId` **selalu** dari token terverifikasi (`req.wsPrincipal.id`), tak pernah dari payload.
> Frame rusak / di atas jatah laju (60/menit) **DIBUANG tanpa menutup socket** — berbeda sadar dari
> `/events/ws` yang menutup 1008/1009, karena socket ini mengangkut changefeed sync. Hub versi lama
> tak memasang `socket.on("message")` sama sekali, jadi ia mengabaikan frame ini tanpa satu pun
> error dan sync tetap normal. Keadaannya disimpan **di memori** dan tak pernah masuk `SyncLog`
> (ADR-0148); ia punah sendiri saat socket putus atau denyut berhenti > 90 dtk.
>
> **`GET /api/presence`** (**cookie-only**, non-delegatable ke agent token — ia memaparkan peta
> pekerjaan lintas mesin) → `{ enabled, devices }`, bentuk yang sama dengan frame siar `presence`.
> **Muat awal + fallback saja**, tak ada yang men-poll-nya selama WS sehat; dipanggil dari layar
> Klien, bukan dari muat awal App.
> **Byte lampiran** (SPEC-272 · ADR-0068): `GET /api/sync/attachments/:storageKey` — **device-token**
> (bukan cookie), stream byte biner lampiran (`Content-Type` mime) untuk fetch-through client → `200` |
> `404` (storageKey bukan milik `TicketAttachment`/file hilang) | `401` (tanpa device token). Metadata
> lampiran sendiri menyeberang via feed `pull` (entitas `ticketAttachment`); byte **tidak** masuk feed.
> **KECUALI `POST /api/sync/now`**
> (SPEC-268 · ADR-0066) — pemicu **manual** dari tombol UI (Backlog/Errors/Triase): **cookie-authed**
> (dikecualikan dari bypass di `app.ts`), tetap **non-delegatable** ke agent (`/sync` cookie-only → 403).
> Menjalankan satu siklus `syncOnce` (pull-before-push) → `200 { ok:true, full:false, pulled, pushed, conflicts, deleted, dropped }`;
> instance non-client (hub) → `200 { ok:false, reason:"not-configured" }`. Tombol muncul hanya di client
> (`GET /config`.`sync.running`).
> **Tarik ulang penuh** (SPEC-382 · ADR-0082): body opsional `{ full: true }` → kursor `SyncState`
> dikembalikan ke `0`. **SPEC-885 · ADR-0138:** sesudah itu client mencoba `/api/sync/bootstrap` lebih
> dulu — ia membaca TABEL hub dan karena itu lebih lengkap daripada replay feed (feed lossy melewati
> rename project, terukur 727 vs 698 spec). Bootstrap dilewati bila **outbox berisi** (suntingan lokal
> tak boleh ditimpa) atau hub menjawab `404`; di kedua hal itu feed di-drain sampai habis dari kursor 0 →
> `200 { ok:true, full:true, pulled, pushed, conflicts, deleted, dropped }`. Satu-satunya jalan pulang
> bagi baris feed yang terlanjur **dilompati** kursor sebelum kontrak apply ADR-0082; aman diulang
> karena pull server-authoritative & `upsertLocal` idempoten. Body absen/`{ full:false }` = perilaku lama.

> **Halaman `pull` dipotong per BYTE, dan `hasMore` yang mengakhiri drain** (SPEC-885 · ADR-0138):
> `GET /api/sync/pull?since=<cursor>` → `{ cursor, records, hasMore }`. `limit` baris (500) tetap ada,
> tetapi halaman juga dipangkas di **1 MB** (`PULL_MAX_BYTES`) — dulu ia dipotong per jumlah baris saja
> sementara client memotong per byte, dan halaman 2,51 MB di hub produksi membuat setiap client baru
> mandek selamanya di situ. **`cursor` menunjuk baris terakhir yang BENAR-BENAR dikirim**, tak pernah
> lebih jauh; minimal satu baris selalu dikirim supaya satu record raksasa tak membekukan feed.
> `hasMore` aditif — client versi lama mengabaikannya dan memperlakukan halaman tak kosong sebagai
> "mungkin masih ada". `syncOnce` kini menguras seluruh feed dalam satu panggilan, bukan satu halaman
> per tick.
>
> **`GET /api/sync/bootstrap?after=<entity>:<id>`** (**device-token**, sama seperti `/sync/pull`) →
> `{ cursor, records, hasMore, next }`. Mengirim **keadaan tabel** dalam urutan dependensi
> (`project` → `spec`/`ticket`/`customAgent`/`githubIssue` → `ticketAttachment` → `member` → `task`
> → `sessionResult`; `member` WAJIB mendahului `task`, SPEC-945),
> bukan sejarah feed — di hub produksi 3.637 baris/7,9 MB menyusut jadi 889 record/~2,5 MB, dan urutan
> FK benar *by construction*. `cursor` = puncak `SyncLog` yang diambil **sebelum** tabel dibaca (urutan
> sebaliknya membuat tulisan di sela pembacaan hilang permanen). `next` = `"<entity>:<id>"` record
> terakhir yang dikirim; halaman berikutnya melanjutkan tepat sesudahnya. Tombstone **tidak** ikut.
> Dipakai client hanya bila kursornya `0` **dan** outbox kosong; hub lama menjawab `404` → client
> jatuh ke drain feed biasa.
>
> **gzip** pada kedua endpoint itu: kirim `accept-encoding: gzip` → balasan `content-encoding: gzip`.
> `vary: accept-encoding` disetel pada **semua** balasan keduanya, termasuk yang polos.

> **Tombstone di feed** (SPEC-799 · ADR-0119): tiap record `pull` membawa `op: "upsert" | "delete"`
> (**top-level**, absen = `"upsert"` → hub versi lama tetap dipahami). Baris `op:"delete"` tetap
> membawa `data` = snapshot terakhir yang **sah** supaya client versi lama memvalidasinya dan sekadar
> menerapkannya sebagai upsert — bentuk apa pun yang gagal `validateSyncData` di sana menyalakan
> `feedHole` dan menahan kursornya selamanya. `POST /api/sync/push` menerima `op?: "upsert"|"delete"`
> per record: `"delete"` diterima **tanpa** cek `baseVersion` (delete menang tanpa syarat) dan
> **idempoten**; upsert atas id yang sudah bertombstone dijawab
> `{ ok:false, conflict:true, deleted:true, deletedVersion, server:null }` — dua field aditif yang
> diabaikan client versi lama. `op` yang tak dikenal **dilewati** penerima, tak pernah melempar.
> `GET /api/sync/pending` (**cookie-only**, dikecualikan dari bypass `/api/sync` seperti `/sync/now`
> & `/sync/conflicts`) → `{ deletes: { entity, recordId, deletedAt }[], total }`: penghapusan lokal
> yang tombstone-nya sudah tercatat tapi belum sempat ter-push (client offline). Dirender `SyncButton`
> sebagai lencana **"N hapus menunggu"**.

> **Hasil push dinilai PER RECORD** (SPEC-880 · ADR-0135): record yang ditolak — umumnya karena
> membawa field dari instance yang lebih baru, dan `validateSyncData` melempar untuk field tak
> dikenal — memulangkan `{ id, ok:false, error }` dan record lain di batch yang sama **tetap
> diterima**. Sebelumnya lemparan itu keluar dari loop dan menjadikan **seluruh** batch `500`,
> sehingga client membaca seluruh push-nya gagal dan mengulanginya tanpa ujung tanpa satu baris log.
> Ini **tidak** membuat hub versi lama menerima kolom baru: `snapshot()` menyusun `data` dari
> **seluruh** `FIELDS`, jadi menambah kolom ke whitelist tetap menuntut urutan rilis **HUB DULU**.

> **Rekonsil konflik** (SPEC-270 · ADR-0067) — **cookie-only** (dikecualikan dari bypass `/api/sync`,
> non-delegatable ke agent):
> - `GET /api/sync/conflicts` → `{ conflicts: SyncConflictView[] }` (divergensi dua-sisi pending;
>   tiap item punya `localData`/`serverData` + `localVersion`/`serverVersion` + `localUpdatedAt`/`serverUpdatedAt`).
> - `POST /api/sync/conflicts/:entity/:recordId/resolve` `{ choice: "local" | "server" }` →
>   `{ ok:true }` | `{ ok:false, reason }`. `local` = force-push data lokal ke hub (`baseVersion=serverVersion`);
>   `server` = adopsi data hub secara lokal. Modal `ReconcileModal` (dipicu saat `conflicts>0`) menyajikan
>   side-by-side; default = sisi `updatedAt` terbaru (LWW). Keputusan per-record.

## Terminal
```
GET    /terminal/workspace
#   COOKIE_ONLY, admin; identitas selalu req.user.id.
#   → { workspace: TerminalWorkspaceV1|null, revision: number, updatedAt: string|null }
PUT    /terminal/workspace  { baseRevision, workspace: TerminalWorkspaceV1 }
#   COOKIE_ONLY, admin. Sukses → snapshot dengan revision +1; payload salah → 400.
#   baseRevision stale → 409 { code:"revision-conflict", current:<snapshot> } tanpa mengubah row.
#   JSON tersimpan non-null yang gagal schema → 422 { error:"stored terminal workspace is invalid" }.
#   TerminalWorkspaceV1 = {version:1,groups:[{id,name,layout:{rows,cols,cells}}]}; groups berurutan,
#   cells row-major, sessionId string|null dan unik lintas seluruh grup. `active`/fullscreen/viewport
#   tidak masuk payload. Route ini dipetakan COOKIE_ONLY sebelum capability `sessions` generik;
#   AgentToken selalu 403. State LOCAL-only per User, bukan device sync ADR-0043/0045.
POST   /ws-tickets { target:"events"|"terminal:<sessionId>" } -> { ticket }
#   Cookie user atau AgentToken yang sudah lolos gate; tiket 192-bit base64url, target-specific,
#   one-use, 30 detik, bounded 2048. Browser mengirimnya sebagai subprotocol, bukan URL.
GET    /terminal/sessions            # [{ id, projectId, specId?, flow?, cwd, branch?, exited, exitCode?, decision, agent, model?, effort?, orchestrated? }]
#   branch? (SPEC-230): branch integrasi sesi project-level (PRD = prd/<slug>) — menyalakan review+merge di sel
#   agent (SPEC-338/ADR-0074): "claude" | "codex" | "antigravity" — mesin sesi, dibaca dari opsi tmux @hanoman_agent.
#     Sesi yang lahir sebelum ADR-0074 (tanpa opsi itu) dilaporkan sebagai "claude".
#   decision (SPEC-196 · SPEC-903/ADR-0143): KEADAAN TURUNAN, bukan isi marker apa adanya —
#     marker .worktrees/.decisions/<id> terisi DAN pane tak mengeluarkan apa pun selama >= 3 dtk
#     (PANE_QUIET_MS, dari #{window_activity} yang menumpang FMT list-panes; nol invokasi tmux
#     tambahan). Marker dipasang hook agen dan hanya dilepas UserPromptSubmit, jadi tanpa gerbang
#     ini ia tetap menyala sepanjang agen bekerja sesudah pertanyaannya dijawab lewat dialog TUI,
#     lewat POST /terminal/sessions/:id/dialog/answer, lewat Esc, atau saat codex melanjutkan
#     sendiri. Aktivitas pane tak terbaca => dibaca "diam" (fail-open, perilaku pra-ADR-0143).
#   decisionAt? (SPEC-898/ADR-0141 · SPEC-903/ADR-0143): ISO awal episode menunggu yang SEDANG
#     berlangsung = max(onset di isi marker, #{window_activity}). Ada HANYA saat decision true.
#     Isi marker sendiri tetap "detik epoch onset, ditulis sekali" — ADR-0141 tak diubah.
#   exitCode? (SPEC-402): kode keluar pane MATI (#{pane_dead_status}); ABSEN selama pane hidup.
#     ≠ 0 = pekerjaan TERPUTUS (mis. 143 = agen di-SIGTERM), bukan tuntas → UI memberi pil
#     "Gagal · exit <n>", bukan "Selesai". Endpoint ini & frame siar `sessions` membawa nilai yang sama.
#   CATATAN: kegagalan invokasi tmux TIDAK lagi dilaporkan sebagai daftar kosong (SPEC-402) —
#     hanya "no server running" atau koneksi socket ENOENT/ECONNREFUSED berarti nol sesi;
#     Permission denied/Too many open files dan kegagalan lain → 500 (SPEC-1109),
#     karena daftar kosong palsu membuat setiap terminal terbuka mengumumkan `exit 0`.
POST   /terminal/sessions  {project, flow?} # 201 { id } · 404 project · 400 tanpa repoDir
#   {project, shell:true} (SPEC-236, ADR-0056): terminal biasa NON-agen — shell mentah
#     (HANOMAN_SHELL ?? $SHELL ?? /bin/bash) di repoDir project, tanpa flow (tak menggerakkan stage,
#     tak buat worktree). 201 { id } · 404 project · 400 tanpa repoDir (needsBind).
#   {project, shell:true, install:{method, agent}} (SPEC-739, ADR-0114): shell yang SAMA, tapi
#     menjalankan perintah pemasangan skill metode lebih dulu lalu menyerahkan pane ke operator.
#     Klien mengirim METODE + AGEN, bukan teks perintah — server menurunkannya dari `METHODS`
#     (`MethodDef.install`), jadi endpoint ini tak pernah menjadi "jalankan shell arbitrer" dan
#     metode ketiga tak menuntut sunting di server/web. Server TIDAK memasang apa pun sendiri:
#     yang menjalankan adalah shell di dalam pane tmux, ditonton operator (ADR-0087/0088 —
#     nol executor baru, ADR-0037 utuh). Metode tak dikenal → 400, sengaja TIDAK lenient seperti
#     `resolveMethod`: resolusi longgar benar untuk MEMBACA, ini TINDAKAN.
#   {project, agent?, model?, effort?} (SPEC-517): TERMINAL AGEN BIASA dengan runtime PER SESI —
#     form "Sesi baru" di halaman Terminal. Kosong → default global (Setting), jadi body {project}
#     polos berperilaku persis seperti sebelum SPEC-517. `agent` memilih BLOK Setting yang dibaca
#     (claude → model/effort, codex → codex.model/codex.effort, antigravity → antigravity.model/effort), bukan sekadar menukar biner —
#     membaca blok yang salah melahirkan `codex -m claude-opus-5` (SPEC-377). Effort codex dikoersi
#     ke katalog modelnya (SPEC-339, `terminalAgentDefaults` di services/settings.ts), dan
#     `ensureCodexTrust` diturunkan dari agen HASIL resolusi — bukan Setting.agent, karena di jalur
#     ini keduanya kini bisa berbeda. agent di luar claude|codex|antigravity → 400.
#     ADR-0232 · `worktree?: boolean`, `branchFrom?: string` (1–255): worktree:true → sesi lahir di
#     `.worktrees/term-<8hex>` pada branch BARU `term/<8hex>` dari branchFrom (kosong → HEAD; lokal
#     lalu origin/<rev>), id `term-<8hex>`, `branch` terisi → review/integrate SPEC-230 berlaku.
#     Dibuat di dalam gerbang admission. Ref tak dikenal → 422 (worktree setengah jadi dilepas);
#     branchFrom tanpa worktree:true → 400. Tanpa keduanya: cwd = repoDir seperti sebelumnya.
#     Varian ini dijaga `flow: z.undefined()` di zod: ia permisif dan duduk SESUDAH semua varian
#     ber-flow, jadi tanpa gerbang itu body flow yang CACAT (mis. {project, flow:"prd"} tanpa
#     brief) akan lolos ke sini dan membuka terminal biasa secara SENYAP alih-alih dijawab 400.
#   {spec, flow, model?, effort?, goal?, goalCondition?, agent?, verifyScope?, force?} (SPEC-162; model/effort SPEC-252/ADR-0061;
#     goal SPEC-332/ADR-0073; agent SPEC-338/ADR-0074; verifyScope SPEC-376/ADR-0080; force SPEC-447/ADR-0093):
#     sesi backlog di worktree .worktrees/<spec>, prompt pipeline penuh.
#     201 { id } · 201 { id, resumed: true } bila peluncuran MELANJUTKAN sesi yang sudah berjalan
#       (SPEC-394/ADR-0084). TIGA keadaan: pane tmux HIDUP → re-attach (ADR-0015), tak menyentuh
#       apa pun. Pane MATI (`remain-on-exit on` menahannya) → dibunuh dulu lalu sesi dilahirkan
#       ulang — pane mati BUKAN sesi. Resume bila stage ≠ done DAN baseSha ada DAN artefaknya masih
#       ada: worktree .worktrees/<id> yang masih sah dipakai APA ADANYA (tak dihapus), atau — bila
#       hilang — dibangun ulang `--detach` di tip origin/hanoman/<id> → hanoman/<id> → Spec.headSha
#       (urutan mengikat: origin/… adalah ref yang push di akhir sesi harus fast-forward). baseSha &
#       headSha TIDAK ditulis ulang saat resume (rentang review ADR-0030 tetap dari basis asli), dan
#       prompt = resumePrompt yang menyebut baris fase yang sudah tercatat + fase berikutnya.
#       Selain itu → fresh: persis perilaku sebelum SPEC-394. stage = done tetap jalur SPEC-172
#       (continuePrompt, worktree dari branchFrom). Server tak pernah menulis $HANOMAN_PHASE_FILE.
#     409 { error, blocked: true, blockers: [{id, reason:"missing"|"unfinished"|"unmerged"}] } bila
#       backlog ini punya `dependsOn` yang belum SELESAI & TER-MERGE (SPEC-447/ADR-0093). Gerbangnya
#       berdiri SESUDAH cek pane hidup — re-attach ke sesi yang sedang berjalan tak pernah ditolak —
#       dan SEBELUM kill/worktree, jadi penolakan tak meninggalkan efek (baseSha/startedAt tak
#       tersentuh). `force: true` MELEWATI gerbang ini: hanya jalur manusia yang memilikinya;
#       governor scheduler & denyut lead tak punya jalan paksa (governor melewati item terblokir,
#       barisnya tetap `queued` + `note`, slot tak terpakai).
#     SPEC-1108 / ADR-0161: 409 { error, kind:"capacity"|"host-load", admission:{enabled,
#       liveCount,liveAgentCount,maxConcurrent,loadPerCore,maxLoadPerCore,loadStatus} } bila
#       cap penuh atau load/core > ambang. liveCount SEMUA pane hidup; liveAgentCount agen
#       terstruktur. Pane exited tidak dihitung. loadStatus available|unsupported|unavailable,
#       loadPerCore null bila metrik tidak tersedia (Windows unsupported, bukan nol).
#       Gerbang tetap aktif saat scheduler/source mati; re-attach tetap lulus. Force manual
#       menembus dependency, cap, dan load; approval tetap wajib. UI menampilkan angka lalu
#       menawarkan Mulai tetap. Bearer AgentToken dengan force:true ditolak 403 sebelum
#       stempel approval atau persiapan; force hanya untuk operator cookie. Tidak ada antrean manual kedua.
#       Kebijakan yang sama menggerbangi reverse/scaffold/prd/breakdown (menerima force?),
#       cron, agen konflik, hardening VPS, dan Telegram. Terminal biasa (termasuk agen TUI
#       tanpa flow), shell, dan konsol SSH bebas penolakan, tetap mengurangi slot.
#       Penolakan spawn agen konflik mempertahankan worktree Git yang sudah berkonflik.
#     403 { error:"launch approval required" } bila Spec belum punya approval LOCAL-only. Gerbang
#       final berada di `startSpecSession` sebelum kill/worktree/tmux, jadi semua jalur scheduler,
#       governor, lead, dan route backlog manual tunduk pada pemeriksaan yang sama. Start manual oleh
#       cookie admin atau AgentToken `sessions:write` memberi approval atomik terlebih dahulu.
#     verifyScope?: "changed"|"full"|"none" — scope verifikasi PER SESI (none = tanpa run test, ADR-0229); kosong → Setting.verifyScope
#       (default "changed"). "changed" menyisipkan klausa scope ke prompt (uji berkas yang berubah
#       saja: `vitest --changed "$HANOMAN_BASE_SHA"`/`vitest related`, typecheck per paket, lint per
#       berkas, build & smoke server hanya bila relevan) dan HANYA untuk flow ber-fase Execute —
#       flow dokumen (audit) tak menulis kode jadi tak membawanya. "full" = prompt
#       persis seperti sebelum SPEC-376. Sesi juga lahir membawa env HANOMAN_BASE_SHA (= commit
#       tempat worktree lahir, wajib karena worktree `--detach` tak punya `main`) dan
#       HANOMAN_VERIFY_SCOPE. BUKAN gerbang: tak ada hook yang menolak perintah (ADR-0037 utuh).
#       Nilai di luar "changed"|"full" → 400 (ditolak zod SEBELUM lookup spec).
#     agent?: "claude"|"codex"|"antigravity" — override PER SESI; kosong → Setting.agent. Agen menentukan katalog
#       model/effort default (claude → Setting.model/effort, codex → Setting.codex.model/effort) dan
#       bentuk argv: claude `--model/--effort/--settings`, codex `-m / -c model_reasoning_effort / -c hooks.*`;
#       antigravity `--model/--effort/--prompt-interactive` memakai blok Setting.antigravity, host/lab saja.
#       Sesi project-level (reverse/prd/scaffold/breakdown) & sesi konflik TAK punya override — ikut
#       Setting.agent (konflik: blok Setting.conflict bila dinyalakan, ADR-0081). Terminal agen biasa
#       DIKECUALIKAN sejak SPEC-517: ia punya form pemilih runtime sendiri (lihat varian di atas).
#     model/effort opsional = override PER SESI (kosong → default global);
#     phaseOverrides?: { [fase]: { model?: string|null; effort?: string|null } } = override PER SESI untuk
#       subagent fase (kosong → rekomendasi/matriks Settings → orchestrator); tidak disimpan ke Setting.
#       S6: berbatas — model 1..200, effort 1..64, nama fase 1..64, ≤32 fase (400 bila lebih);
#       dinormalisasi seperti sel Setting (id pensiun dipetakan, effort codex dikoersi).
#     jadi argv --model/--effort saat sesi lahir (andal, tak bergantung agen).
#     goal?: boolean — mode goal PER SESI. undefined → ikut Setting.goal.enabled; false → MATI walau
#       global menyala; true → nyala. goalCondition?: string ≤4000 — kondisi khusus sesi ini.
#       Presedens kondisi: goalCondition → Setting.goal.condition → default DoD bawaan runner
#       (semua fase tercatat di $HANOMAN_PHASE_FILE, plan tak menyisakan `- [ ]`, push sukses).
#       claude: argv --settings membawa hooks.Stop=[{type:"prompt",prompt:<kondisi>}] (sesi menolak
#       berhenti sampai kondisi terbukti di transkrip) + keystroke `/goal` best-effort ke pane.
#       codex (SPEC-338/ADR-0074): codex MENDIAMKAN hook type:"prompt", jadi gate-nya skrip sh
#       DETERMINISTIK sebagai Stop hook `command` — cek phase file lengkap + plan tak menyisakan
#       `- [ ]`; belum terpenuhi → exit 2 (stderr jadi continuation prompt, codex dipaksa lanjut).
#       Kondisi prosa ikut sebagai teks alasan, bukan yang menggerbang. Pagar anti-loop: 25 penolakan.
#     flow ∈ feature|qa|audit|goal|no_effort (dari source; flowForSource).
#     goal (SPEC-407/ADR-0089) = pipeline Goal → Verifikasi, tanpa fase perencanaan: prompt-nya
#     startGoalPrompt (mengeja Goal/Selesai bila/Batasan dari payload, tanpa skill Brainstorm/Plan),
#     stage Goal→executing & Verifikasi→done, dan mode goal DIPAKSA menyala — `goal:false` diabaikan,
#     template global Setting.goal.condition DILEWATI (kondisi diturunkan dari item), `goalCondition`
#     per-request tetap menang. Klausa scope verifikasi ikut (flow ini menulis kode meski tanpa Execute).
#     no_effort (SPEC-825/ADR-0123) = pipeline Kerjakan (SATU fase), dirakit builder yang SAMA
#     (startGoalPrompt berparameter flow); stage Kerjakan→executing saat aktif dan →done saat tercatat;
#     ketiga aturan mode goal di atas berlaku identik (predikat bersama isGoalShapedFlow). Klausa scope
#     verifikasi & gaya kode ikut — gerbangnya writesCode yang sama, kini atas daftar WORK_PHASES.
#     audit (SPEC-237/ADR-0057) = pipeline
#     Audit → Laporan: investigasi + dokumen SoT (research/audit-<spec>-<slug>.md), TANPA Execute; stage done via Laporan.
#   SPEC-172: bila Spec.stage === "done", sesi baru dibuka dengan prompt LANJUTAN (fase Execute
#     saja, continuePrompt) alih-alih pipeline penuh — reopen backlog yang keburu selesai.
#   SPEC-394/ADR-0084 · SEMUA sesi ber-id deterministik (project-level reverse|scaffold|prd|
#     breakdown, sesi konflik merge-<spec> & finishGraphOp, konsol VPS vpsc-<id>):
#     pane tmux yang MATI bukan sesi — ia dibunuh lalu sesi dilahirkan ulang; hanya pane HIDUP yang
#     di-re-attach (ADR-0015). Gerbangnya di titik cekik createSession() + di kelima gerbang route
#     project-level. Untuk kelima flow project-level itu, worktree .worktrees/<id> yang MASIH SAH
#     tidak dibangun ulang (ensureWorktree melewati addWorktree yang selalu `remove --force`), dan
#     prompt-nya diberi satu kalimat RESUMED_WORKTREE_NOTE. Flow dokumen TIDAK memakai resumePrompt.
#     GET /terminal/sessions/:id/ws pada pane mati tetap sah (membaca layar terakhir).
#   flow "reverse" (SPEC-166, ADR-0026): sesi project-level di worktree .worktrees/reverse-<project>
#   dengan prompt standar docs; 422 bila repoDir kosong atau worktree gagal dibuat
#   flow "scaffold" (SPEC-222, ADR-0052): sesi project-level di worktree .worktrees/scaffold-<project>,
#     menyusun SoT penuh dari ide (Project.desc), pipeline Brainstorm→Objective→Doc index; 422 bila repoDir kosong/worktree gagal
#   {project, flow:"prd", brief, branchFrom?, fromAudit?} (SPEC-210, ADR-0041): sesi project-level di
#     .worktrees/prd-<slug>; brainstorm interaktif → dokumen docs/prd/<slug>.md, push branch prd/<slug>;
#     400 judul kosong, 422 worktree.
#     SPEC-340 · ADR-0076 · eskalasi audit → PRD: branchFrom = branch audit (hanoman/<audit-id>) →
#     worktree lahir dari sana (resolveCommit + fallback origin/<rev>, SPEC-244) alih-alih HEAD;
#     fromAudit = id spec audit → isi dokumen auditnya (freshest-wins) DISEMATKAN ke prompt PRD
#     sebagai blok `=== DOKUMEN AUDIT <id> ===`. Keduanya opsional & independen; tanpa keduanya
#     perilaku lama utuh (worktree dari HEAD, prompt polos). 422 bila branchFrom tak resolve.
#   {project, flow:"breakdown", prdPath} (SPEC-273, ADR-0069): sesi project-level di .worktrees/breakdown-<slug>;
#     baca PRD (tersemat, freshest-wins) → manifest docs/prd/<slug>.breakdown.md, push branch breakdown/<slug>;
#     400 PRD tak terbaca / path tak valid, 422 worktree gagal
GET    /terminal/sessions/:id/phases # fase yang sudah dilaporkan sesi (dari $HANOMAN_PHASE_FILE) → stage live
GET    /terminal/sessions/:id/dialog        # (SPEC-899, ADR-0142) 200 { dialog, screenHash } · 204 · 404
#   Inbox keputusan: dialog `AskUserQuestion` yang sedang tampil di pane, dibaca `tui-dialog.ts`
#   (SPEC-452/474/485). dialog = { title, multi, freeIndex, notes, options:[{n,label,checked}], tabs }.
#   `title` ikut karena `ChoiceDialog` tak memuat pertanyaannya — panel yang hanya punya `options`
#   menampilkan tombol tanpa satu kalimat yang menjelaskan sedang menjawab apa; `tabs` supaya panel
#   bisa berkata "pertanyaan 2 dari 3".
#   `screenHash` = sha256(dialogKey(paneText)).slice(0,16), gerbang kesegaran POST di bawah. Sengaja
#   BUKAN hash teks pane mentah: pane memuat kursor berkedip & spinner, jadi hash atasnya berbeda
#   antar dua capture berturut-turut dan setiap jawaban akan ditolak. `dialogKey` sudah membuang
#   label kolom bebas (SPEC-474) dan `☐/☒` tab strip layar multi (gotcha ADR-0102 #1).
#   204 = pane mati, layar bukan dialog, layar rekap rantai, ATAU dialog tanpa kolom bebas & tanpa
#     kolom catatan. Yang terakhir itu dialog trust & prompt izin: `sendToPane` sengaja tak
#     menyentuhnya, dan tombol dashboard yang menjawab prompt izin adalah kebalikan ADR-0037.
#   Capability `sessions:decide` (ADR-0190; dulu `sessions:read` dari `rw("sessions")`) untuk SEMUA method
#   di sub-pohon `/dialog`. Agent token yang meluncurkan sesinya atau memanggil dari dalam sesi (header
#   `x-hanoman-session`) → 403 `reason: launcher|self|in-session` (ADR-0192), SEBELUM 409 deciding/answering.
POST   /terminal/sessions/:id/dialog/answer { screenHash, choice?, choices?[], text? }
#   (SPEC-899, ADR-0142) 202 { accepted:true }. `choice`/`choices` = NOMOR BARIS yang dipancarkan
#   GET (`options[].n`), bukan indeks array; keduanya saling eksklusif; salah satu dari ketiganya
#   wajib ada. Dispatch-nya CERMIN `sendToPane`, tanpa cabang baru: multi+Submit →
#   `answerMultiSelectDialog`, freeIndex → `answerChoiceDialog`, notes → `answerNotesDialog`.
#   Jawaban single-select disampaikan lewat KOLOM BEBAS berisi label opsi, bukan dengan menekan
#   digitnya: jalur itu membuktikan teksnya mendarat sebelum menekan Enter, digit tak punya titik
#   pembatalan sama sekali. Konsekuensinya jawaban tiba di agen sebagai teks kolom bebas.
#   400 body tak valid · 404 sesi tak ada / pane mati
#   409 { reason } — "deciding" (hanoman-lead memegang sesi ini, ADR-0091 ditegakkan apa adanya),
#     "answering" (jawaban lain untuk sesi yang sama sedang berjalan; kunci in-memory, cermin
#     lead/deciding.ts — dua POST berbarengan menyilangkan keystroke jadi sampah), "stale" (layar
#     bukan lagi dialog yang bisa dijawab, atau screenHash tak cocok), "shape" (bentuk jawaban tak
#     cocok layar), "not-landed" (primitif tui-dialog gagal membuktikan jawabannya mendarat — sesi
#     TIDAK digerakkan). `reason` ada supaya klien tak perlu mem-parsing prosa.
POST   /terminal/sessions/:id/dialog/takeover
#   (SPEC-909, ADR-0146) AC-6 · operator merebut sesi dari hanoman-lead SEBELUM lead mengetik ke
#   pane. Prefix `terminal` dengan sengaja: capability-nya turun dari peta yang sudah ada
#   (`rw("sessions")` → sessions:write, SAMA dengan menjawab dialog) — siapa yang boleh menjawab,
#   boleh mengambil alih. 202 { accepted:true } · 404 tak ada pertanyaan hidup untuk sesi itu ·
#   409 { reason:"answering" } lead sudah mengirim jawabannya ke pane.
#   Pemenang perebutannya ditentukan `beginAnswer()` — Set sinkron yang SAMA yang mencegah dua POST
#   manusia menyilangkan keystroke, dan yang sejak SPEC-909 juga dilewati jalur lead. Jadi tak
#   pernah ada dua jawaban terketik ke pane yang sama.
#   Sesudah 202, gerbang 409 `deciding` di POST …/dialog/answer LEPAS untuk sesi itu: menolak
#   operator di sana berarti tak ada satu pun pihak yang bisa menjawab pertanyaannya.
#   EFEK SAMPING (SPEC-903, ADR-0143): 202 MENGOSONGKAN marker keputusan sesi
#     (.worktrees/.decisions/<id>) — jawaban dialog adalah tool result, bukan prompt, jadi hook
#     `UserPromptSubmit` yang biasanya mengosongkannya tak pernah menembak untuk jalur ini. Ini satu
#     dari HANYA DUA penulis marker dari sisi server (yang lain: rantai hanoman-lead yang tuntas,
#     SPEC-452); keduanya bukti POSITIF manusia sudah menjawab. Penulis ketiga tak boleh lahir —
#     khususnya bukan heuristik: hook Notification claude mengisi marker sekali per dialog dan tak
#     pernah menembak lagi, jadi pengosongan yang salah menghilangkan pertanyaannya permanen.
#     409 tak menyentuh marker.
#   Capability `sessions:write`. SENGAJA DI LUAR katalog MCP (shared/src/mcp-catalog.ts): agen yang
#     bisa memanggilnya bisa menjawab pertanyaannya sendiri, dan gerbang "manusia terakhir yang
#     memutuskan" runtuh lewat pintu itu (memperluas ADR-0099 & SPEC-646/ADR-0112).
GET    /terminal/sessions/:id/review        # (SPEC-230, ADR-0054, ADR-0215) diff worktree HIDUP sesi project-level (PRD);
#   bentuk = /specs/:id/review (`zSpecReview`); kunci worktree = id sesi.
#   ADR-0215 (amandemen ADR-0213) · sesi tanpa worktree / worktree lenyap → 200 { base:"", files:[], changed:[], empty:true, reason }
#   (`no-worktree`: cwd bukan `.worktrees/…`; `no-commit`: cwd worktree tercatat tetapi direktorinya lenyap), BUKAN 409.
#   409 hanya `project belum punya repoDir` (galat konfigurasi); 404 bila sesi tak ada.
GET    /terminal/sessions/:id/review/*path  # { path, status, binary, truncated, diff, content } · 404 · 409
#   ADR-0215: tanpa sumber (no-worktree/no-commit) tetap 409 — tak ada berkas untuk dibaca. Layar Review tak memanggilnya dalam keadaan kosong.
POST   /terminal/sessions/:id/attachments   # multipart/form-data, field `file` → 200 { path }
#   (SPEC-816) lampiran gambar sesi. `path` = path ABSOLUT berkas di server; pane mengetikkannya ke
#   prompt (+ satu spasi, TANPA Enter) dan agen membacanya sendiri dengan Read. Berkas + path,
#   bukan gambar inline: yang bisa dikirim ke PTY hanyalah teks — CLI-lah yang menyusun blok image
#   dari berkas yang dibacanya. Itu pula yang melepasnya dari clipboard mesin server, sehingga umur
#   sesi berhenti menjadi variabel dan pane di HP/tablet memakai jalur yang sama.
#   Tersimpan di HANOMAN_UPLOAD_DIR/terminal/<sessionId>/<uuid>.<ext> (0700/0600); direktori itulah
#   yang mencatat kepemilikan — tanpa tabel, tanpa migration. Disapu `killSession()`, TIDAK oleh
#   `detachAll()` (restart server membiarkan sesi hidup, ADR-0016 — lampirannya ikut selamat).
#   404 sesi tak dikenal (gerbang `getSession` berdiri SEBELUM disk tersentuh, jadi id yang mencoba
#     traversal jatuh di 404 yang sama) · 400 bukan multipart / tanpa berkas
#   415 mime di luar { image/png, image/jpeg, image/webp } — cermin kunci `EXT` di services/uploads.ts;
#     image/gif SENGAJA di luar karena `extFor` memetakannya ke `.bin`
#   413 berkas > 5 MB. WAJIB diperiksa lewat `part.file.truncated`: multipart terdaftar
#     `throwFileSizeLimit:false`, jadi berkas oversize datang TER-TRUNCATE, bukan sebagai error —
#     tanpa gerbang ini kita menyimpan gambar rusak yang gagal dibaca agen tanpa satu tanda pun.
POST   /terminal/sessions/:id/integrate  { op:"merge"|"rebase", target:"local:<b>"|"origin:<b>" }
#   (SPEC-230, ADR-0054) rebase/merge branch sesi (PRD prd/<slug>); { status:"clean", detail } |
#   { status:"conflict", sessionId } (spawn sesi claude di worktree merge-<id>) | 400 op/target · 409 branch/sesi tanpa branch
DELETE /terminal/sessions/:id        # 202 { cleanup: string|null } · 404; menutup sesi
#   Worktree HANYA dilepas bila cwd sesi benar-benar berada DI DALAM <repoDir>/.worktrees/
#   (`ownsWorktree`, services/session-worktree.ts). Bentuk path saja bukan bukti kepemilikan:
#   project yang di-bind ke checkout di bawah .worktrees/ (dogfooding hanoman di worktree sendiri)
#   punya `cwd === repoDir` untuk terminal biasa, dan gerbang lama menghapus checkout itu sendiri.
#   SPEC-742 · ADR-0116 · ASINKRON. Di dalam request hanya yang murah & wajib-urut: advanceStage()
#   → recordHeadSha() (keduanya membaca berkas fase/plan/HEAD dari DALAM worktree — memindahkannya
#   ke latar = stage tak maju & headSha hilang) → killSession() → `rename` worktree ke
#   <repoDir>/.worktrees/.trash/<sesi>.<stempel> (terukur 1 ms). Byte-nya dihapus penyapu latar
#   (services/worktree-reaper.ts, fs.promises.rm) — `rmSync` lama memblokir event loop 1 364 ms.
#   202, bukan 204: pembersihan memang belum tuntas. `cleanup` = nama entri trash, null bila sesi
#   itu tak punya worktree (terminal biasa/shell). Path aslinya SUDAH bebas saat respons kembali,
#   jadi sesi baru untuk backlog yang sama langsung bisa lahir.
GET    /terminal/cleanups            # { items: [{ sessionId, projectId, entry, since, state, error? }] }
#   SPEC-742 · ADR-0116 · pembersihan worktree yang masih tertunda. Sesinya sudah lenyap saat baris
#   ini lahir — yang diamati pembersihannya: muncul = `closing`, hilang = `closed`, `state:"failed"`
#   = percobaan terakhir gagal (entri tetap ada & dicoba lagi; notifikasi `type:"cleanup"` lahir
#   sekali per entri). Ikut capability `sessions` yang sudah ada, tanpa perubahan gerbang.
#   Disiarkan juga sebagai frame `{ t:"cleanups", cleanups }` di /events/ws.
GET    /terminal/sessions/:id/ws     # WebSocket; close 4004 bila sesi tak ada
#   ADR-0164 · frame {t:"phase", phases, complete}: tiap fase MAY membawa `agent` =
#   { name, model?, effort?, status?, startedAt?, durationMs?, attempts, inputTokens?, outputTokens?,
#     cachedTokens?, resultExcerpt?, evidence: "ok"|"pending"|"missing"|"unknown" } untuk sesi orchestrator.
#   Frame disiarkan ulang tiap SubagentStart/Stop agen fase dan sesudah hidrasi saat attach.
#   Review whole-branch (I-1/M-2) · seluruh field agen (kecuali `evidence` untuk fase yang sudah
#   done/skipped SAAT SESI LAHIR) dihitung dari invocation SEJAK SESI LAHIR — baris `running`/lama
#   dari run yang dilanjutkan (id sesi sama) tak lagi mewarnai chip sesi baru.
#   server->klien: { t:"data", d } · { t:"phase", phases, complete } · { t:"exit", code }
#   klien->server: { t:"in", d } · { t:"resize", cols, rows }
#   Browser lebih dulu POST /ws-tickets {target:"terminal:<id>"} lalu mengirim subprotocol
#   `hanoman-ticket.<token>`. Exact Origin scheme/host/port wajib cocok control allowlist; tiket
#   target-specific, one-use, hidup 30 dtk, store bounded. `/events/ws` memakai target `events`.
#   Payload maksimum 64 KiB dan 8 koneksi/principal. Guard default = 120 pesan/menit, sedangkan
#   terminal = 6.000 frame/menit karena tiap ketikan xterm adalah satu frame. Principal diverifikasi
#   ulang tiap 60 dtk dan, selama frame berdatangan, paling banyak 1×/dtk — DI LATAR, tanpa menahan
#   frame: `in`/`resize` diterapkan sinkron dalam urutan kedatangan (ack `{t:"ack",seq}` menyusul
#   writeTo), revoke menutup 1008 pada verdict berikutnya, dan query yang gagal (pool/P1008) bukan
#   verdict. Sebelumnya tiap frame menunggu satu query Prisma sebelum writeTo: dua frame beruntun
#   berlomba dan mendarat terbalik di pty (terukur), dan P1008 milik sync menutup socket yang sah.
#   Klien menahan input yang lahir selama ticket/upgrade masih CONNECTING, lalu mengirim gabungannya
#   secara berurutan saat open; ketikan awal tidak boleh hilang hanya karena tunnel belum siap.
#   SPEC-433 · `complete` = seluruh fase pipeline tercatat (done|skipped) DAN plan spec-nya tak
#   menyisakan `- [ ]` (gerbang ADR-0029 yang sama dengan stageForRun). Ia BUKAN turunan
#   `exited`: agen adalah TUI interaktif yang kembali ke prompt-nya sesudah fase terakhir, jadi
#   di jalur sukses pane TAK PERNAH mati dan `exited` tak bisa menjadi kabar "selesai".
#   Frame lahir saat `phases` ATAU `complete` berubah — kotak `- [ ]` terakhir dicentang tanpa
#   menyentuh berkas fase, dan dedup berkunci `phases` saja akan menelannya.

# --- riwayat sesi (SPEC-362, ADR-0079) — LOCAL-only, tak disync -------------------------------
GET    /terminal/history?projectId&specId&kind&q&page&limit
#   → { items: SessionHistoryView[], total, page, pageSize } · urut startedAt desc
#   q mencocokkan sessionId/specId/title/branch (insensitive). Tanpa `limit` → seluruh riwayat
#   terfilter dalam satu halaman. `limit` di-clamp 1..200. `endedAt: null` = sesi masih berjalan.
#   `endedReason` = cara baris ditutup: "closed" (hanoman menutupnya — `exitCode` berlaku, dan null
#   di sana berarti agen MASIH HIDUP saat ditutup) | "reconciled" (pane lenyap saat boot — hasil TAK
#   DIKETAHUI, `exitCode` selalu null, `endedAt` batas BAWAH, `reconciledAt` batas atasnya) | null
#   (baris sebelum SPEC-844, dibaca seperti "closed"). Kelas hasilnya diturunkan `sessionOutcome()`
#   (@hanoman/shared), tak disimpan — SPEC-844/ADR-0125.
#   skip/take dilakukan di query DB — SAH di sini, tak seperti larangan ADR-0038 untuk GET /specs
#   (riwayat adalah baris mati; tak ada overlay stage live / write-through yang butuh set penuh).
GET    /terminal/history/:id         # SessionHistoryView + { hasTranscript } · 404
GET    /terminal/history/:id/transcript  # { text, bytes } · 404 bila baris/transkrip tak ada
#   Teks POLOS (capture-pane tanpa -e), di-capture sebelum pane dibunuh, cap 1 MiB menyimpan ekor.
DELETE /terminal/history?projectId&before
#   → { purged, transcriptsDeleted, transcriptsFailed } · 400 tanpa parameter (purge WAJIB
#   ber-scope) · 400 `before` bukan tanggal valid. Cermin DELETE /session-results.
#   SPEC-845 · ADR-0126 · berkas transkrip dihapus SESUDAH baris-barisnya commit, per potongan atas
#   himpunan id EKSPLISIT. `transcriptsFailed > 0` = sukses SEBAGIAN (tetap 200: barisnya memang
#   terhapus); berkas yang tertinggal jadi yatim dan dipungut `reconcileTranscripts()` di sweep
#   retensi berikutnya, yang juga mengosongkan `transcriptKey` yang menunjuk berkas hilang sehingga
#   `hasTranscript` tak bisa lagi berbohong terhadap 404 endpoint transkrip.
```

> Riwayat sesi sengaja hidup di bawah prefix `/terminal` supaya mewarisi capability `sessions`
> (`capabilityForRoute()`, ADR-0065) tanpa menambah domain baru.

> PTY menjalankan `claude --dangerously-skip-permissions` di worktree/`repoDir`, di dalam **tmux**
> (socket `-L hanoman`) sehingga sesi hidup melewati restart API (ADR-0016); scrollback 256 KB terakhir
> di-replay saat klien reconnect. RCE by design — server bind `127.0.0.1` secara default, lihat ADR-0014.

## Events (SPEC-199 · ADR-0039 · SPEC-908/ADR-0145)

Katalog model runtime: `GET /api/models` (cookie ATAU agent token tanpa capability — `GLOBAL_READ`, ADR-0187;
tanpa query/body) mengembalikan
`{claude: [{id,label,efforts?}], codex: [{id,label,efforts,fallback,minClient}],
antigravity: [{id,label,efforts}], providers: {claude,codex,antigravity}}`. Status provider = `{source:"bundled"|"cache"|"cli",
checkedAt:string|null, updatedAt:string|null, error:string|null}`.
Frame cookie-only `{t:"models",catalog}` membawa snapshot yang sama; discovery server 5 menit,
distribusi perubahan setiap 3 detik, tanpa polling browser. Antigravity additive (SPEC-1442):
katalog parent berbeda dari tier child; cache/klien lama tanpa provider ini menggunakan fallback
minimal. Keputusan MCP ADR-0202: perluasan snapshot tool baca existing `hanoman_models` (filter
antigravity), tanpa route/capability baru; WS tetap cookie-only. Lihat [kontrak katalog](model-catalog.md).

```
GET    /events/ws                    # WebSocket siar dashboard (global). Auth = gate /api (cookie).
#   server->klien, GRUP GLOBAL (per-grup, saat berubah; snapshot penuh saat connect):
#     { t:"specs", specs: SpecSlim[] } (SPEC-1267 · tanpa payload/objective/sourceHistory; lahir hanya bila
#       `specsDigest` berubah — detail lewat GET /specs/:id) · { t:"sessions", sessions } · { t:"notifications", items, unread }
#     { t:"limits", limits } · { t:"codexLimits", limits } (SPEC-338, tiap 30s, grup TERPISAH dari
#       `limits` karena sumber & semantik kesegarannya beda) · { t:"vps", vps } ·
#       { t:"cleanups", cleanups } (SPEC-742, tiap 3s — dibangun dari peta memori, nol I/O) ·
#       { t:"update", update } (SPEC-214, tiap 300s) ·
#       { t:"leadAsks", asks } (SPEC-909/ADR-0146, tiap 1s — pertanyaan sesi HIDUP langsung dari
#         payload hook agennya, dibangun dari peta memori `lead/ask.ts`: nol I/O, nol tmux, nol DB.
#         Grup SENDIRI, bukan hiasan di `sessions`: frame itu sudah yang terbesar di dashboard.
#         `asks[] = { sessionId, agent, source:"ask-tool"|"turn-end", askId, askedAt, questions[],
#         message, at, total, state:"queued"|"deciding"|"answered"|"taken-over"|"failed",
#         flowId, step }`. `state` diturunkan dari `queuedIds()`/`decidingIds()` yang sudah ada —
#         "mengantre" & "menyusun" tak pernah punya dua definisi. `questions` KOSONG untuk codex,
#         yang tak punya `AskUserQuestion`; di sana `message` = teks giliran terakhirnya.) ·
#       { t:"presence", enabled, devices } (SPEC-919/ADR-0147, tiap 3s — sesi hidup di SELURUH
#         device yang tersambung ke hub ini, termasuk mesin hub sendiri. Grup GLOBAL, bukan topik
#         berlangganan: muatannya tak berparameter. `devices[] = { deviceId, name, local, online,
#         lastSeenAt, sessions[] }`, `sessions[] = { sessionId, projectId, specId?, flow?, phase?,
#         agent, status:"working"|"waiting"|"exited", startedAt, statusAt }`. `enabled` = hub ini
#         punya >=1 DeviceToken belum dicabut; false → dashboard tak menampilkan apa pun soal ini.
#         Nol isi terminal, nol `cwd`: lihat ADR-0147 §3.) ·
#       { t:"pending", counts } (SPEC-961, tiap 5s — berapa yang masih menunggu PENGAJUAN operator,
#         untuk badge angka di sidebar. `counts = { triage, backlog, prd, lead }`, keempatnya
#         NILAI TURUNAN penuh (nol kolom, nol tabel): triage = Ticket + GithubIssue berstatus
#         `new`; backlog = Spec `startedAt: null` yang belum `done` (ADR-0090/ADR-0120);
#         prd = PRD berstatus `draft` (prd-status.ts — belum melahirkan backlog); lead = LeadFlow
#         `menunggu`/`sebagian`. Definisi & helper render ada di `shared/src/pending.ts` supaya
#         "belum diputuskan" tak berarti dua hal di server dan di tampilan. Angka PRD di-cache
#         60 dtk di server: PRD bukan entitas DB (ADR-0041), menghitungnya = walk repoDir +
#         baca berkas per project, SINKRON, di event loop yang sama dengan PTY terminal.
#         Tanpa muat awal HTTP — `attach()` mengirim grup ini seperti grup global lain.)
#
#   SPEC-908 · ADR-0145 · LANGGANAN BERPARAMETER (mengamandemen ADR-0039: kanal tak lagi read-only)
#   klien->server, SATU jenis frame, semantik GANTI-PENUH (mengganti seluruh himpunan langganan):
#     { t:"sub", subs:[{ topic, params }] }        # subs <= 16; frame > 64 KiB → close 1009;
#                                                  # params zod .strict(); topik tak dikenal
#                                                  # DILEWATI per-entri (ADR-0087), frame tak jatuh.
#                                                  # HANYA principal cookie (kind:"user") dilayani —
#                                                  # /events/ws = GLOBAL_READ bagi agent token,
#                                                  # sedangkan topik menyentuh support/lead/ide.
#   server->klien, saat connect + per topik (cadence per-topik, dedup signature per KUNCI):
#     { t:"hello", topics[] }                                        # advertensi kemampuan
#     { t:"schedulerState",  key, state }                            # params {}                 2s
#     { t:"schedulerQueue",  key, data }                             # {status,page,limit}       3s
#     { t:"tickets",         key, data }                             # {project?,status?,q?,     3s
#                                                                    #  page,limit}
#     { t:"lead",  key, status, decisions, flows }                   # {projectId?,decPage,      4s
#                                                                    #  flowPage,limit}
#     { t:"git",   key, graph, status, stashes }                     # {projectId,limit,branch,  4s
#                                                                    #  showRemote,showTags}
#   `key` = subKey(topic, params) — fungsi murni di @hanoman/shared, dihitung KEDUA sisi. Klien
#   membuang frame yang kuncinya bukan miliknya, jadi halaman/filter aktif tak bisa ditimpa.
```

> Satu loop server (cadence per-grup, dedup signature) menggantikan N-klien × poll. Endpoint HTTP
> GET tiap sumber **tetap ada** untuk paint pertama — dan sejak SPEC-908 juga sebagai jalur fallback
> saat server belum punya topiknya (tak mengirim `hello`) atau WS terhalang proxy.

> Biaya per-tick dipagari: entri hanya lahir untuk parameter yang benar-benar ada pelanggannya dan
> mati saat pelanggan terakhirnya lepas; N klien berparameter identik berbagi satu build; maksimum
> **4 build serentak** di seluruh hub dan **30 build di luar jadwal per menit per klien** (terukur:
> tanpa keduanya, satu socket memaksa 1 920 build/menit dan 32 build serentak menahan event loop
> 505 ms — event loop yang sama yang melayani PTY terminal).

## Event hook sesi (SPEC-909 · [ADR-0146](../adr/0146-lead-dipicu-event-hook.md)) — **DI LUAR jangkauan agent token**
```
POST   /session-events               # dipanggil HOOK sesi, bukan manusia dan bukan agen ber-token.
#   Body = payload hook agen APA ADANYA (`--data-binary @-`); server yang memarsenya, karena
#   bentuknya kontrak AGEN yang bertambah field tiap rilis. Dua bentuk yang dilayani:
#     PreToolUse + tool_name="AskUserQuestion" → questions[] dari tool_input, askId = tool_use_id
#     Stop (codex, stop_hook_active falsy)     → message = last_assistant_message, askId = turn_id
#   Header WAJIB: `authorization: Bearer <token>` + `x-hanoman-session: <id sesi hanoman>`.
#   Identitas datang dari HEADER, bukan dari body: `session_id` di dalam payload adalah id internal
#   AGEN dan tak pernah berarti sesi hanoman.
#   Token = base64url(HMAC(HMAC(secretKey(),"hanoman:session-event:v1"), sessionId)) — turunan, jadi
#   verifikasinya stateless dan selamat dari restart server. **Id sesi saja tak pernah cukup.**
#   202 { accepted:true } · 202 { ignored:true } event yang bukan pertanyaan ·
#   202 { duplicate:true } askId sudah dikenal · 202 { rejected:true, reason } pagar lead menolak ·
#   401 token salah/absen · 404 sesi tak hidup · 429 batas laju
#   Batas laju: ember per sesi 5 @ 1/10 dtk (≤ 6/menit), ember global 20 @ 2/dtk. Ditolak batas laju
#   TIDAK dihitung sebagai kegagalan lead — ia hilang dengan menunggu (alasan yang sama SPEC-479).
#   `capabilityForRoute` memetakan prefix ini ke COOKIE_ONLY: agen yang bisa memalsukan "sesi X
#   bertanya Y" bisa menggerakkan lead atas nama sesi mana pun — itu peniruan identitas, bukan
#   capability. Gate cookie mem-bypass path-nya (pola /api/sync device token, /api/help kunci tiket).
#   Ingress: `classifyIngress` TAK disentuh. Hook memanggil loopback (`http://127.0.0.1:<port>`) dan
#   mengirim header `Host` = host control pertama saat origin dipisah (`HANOMAN_EVENT_HOST`).
#   SubagentStart/SubagentStop (ADR-0159/0164) → AgentInvocation unik (sesi, agent_id). Header
#   opsional `x-hanoman-event-at: <ms epoch>` = waktu KEJADIAN event, dikirim relay spool dari nama
#   berkas hook (diabaikan bila > 7 hari lalu / > 1 menit ke depan → waktu terima). S1 · ADR-0167:
#   Start KEMBAR saat baris running = replay → { duplicate:true }; Start SESUDAH Stop dengan waktu
#   event > endedAt = LANJUTAN relay `SendMessage` ke subagent yang sama → baris dibuka ulang
#   (running, endedAt/durasi null, startedAt pertama tetap) dan Stop berikutnya menulis bukti
#   terbaru; Start yang tak lebih baru dari endedAt (replay/terlambat) tetap duplikat. Stop pada
#   baris yang sudah ended selalu duplikat. Relay mengirim berkas urut nama (kronologis).
```

## Kendali jarak jauh & log terpusat (SPEC-1215 · [ADR-0165](../adr/0165-kendali-jarak-jauh-hub-lewat-socket-relay.md) · [ADR-0166](../adr/0166-log-terpusat-ingest-satu-arah.md)) — **mendarat penuh (turunan A + B + C + D)**

> **Status:** kontrak dikunci fase Spec 2026-09-15; turunan B (orkestrasi hub lewat relay) mendarat
> SPEC-1216, turunan C (tampilan identik — stream/resize/backpressure) mendarat SPEC-1217, turunan D
> (log terpusat: ingest, pencarian, retensi, shipper klien) mendarat SPEC-1217.
> **Dilayani sejak turunan A (SPEC-1215):** `GET /sync/relay/ws` (hub; `welcome`/`req`/`cancel` ↔
> `hello`/`res`; klien A menjawab `open` dengan `close 4502`), frame naik `capacity` +
> `devices[].control|capacity` di `GET /presence`, `DELETE /device-tokens/:id` yang menutup socket sebelum
> 204, `GET|PUT /remote-control`, gate principal `remote`, dan `PUT /settings` yang mempertahankan tiga
> kunci baru.
> **Dilayani sejak turunan B (SPEC-1216):** `GET|POST|PUT|PATCH|DELETE /devices/:deviceId/relay/*`
> (COOKIE_ONLY, diteruskan ke `/api/<*>` di klien via `app.inject`, galat hub `{ error, relay }`),
> `GET /devices/:deviceId/relay/{terminal/sessions/:id/ws | events/ws}` + `POST /ws-tickets` untuk
> tiket `relay:<deviceId>:…`, `POST /terminal/sessions` & `POST /specs/:id/done` dengan `force` dari
> `remote` → 403, `409 { error:"remote-session"|"confirm-required", remoteSession }` (gerbang presence
> lintas instance), dan retry klien `syncOnce` pada `409 spec-404`.
> **Dilayani sejak turunan C (SPEC-1218):** rute GET yang sama (`/devices/:deviceId/relay/*`) kini
> JUGA mendeklarasikan `wsHandler` — request non-`/ws` tetap HTTP pass-through (di atas), tapi
> request yang mengakhiri path dengan `/ws` di-upgrade ke WebSocket sesudah tiket dikonsumsi di
> `preValidation` (`admitBrowserWs(req, "relay:<deviceId>:events"|"relay:<deviceId>:terminal:<id>", …)`,
> hanya `req.user` — device/agent/remote ditolak). Sesudah upgrade: `openStream`/`closeStream`
> memetakan browser socket ke satu `sid` di `relay/hub.ts` (plafon `RELAY_MAX_STREAMS=6`
> stream/device, 4409 di koneksi ke-7), lalu meneruskan frame `data`/`geometry`/`close` dari device
> apa adanya dan menegakkan kredit (`RELAY_CREDIT_INITIAL=256 KiB`, isi ulang di bawah
> `RELAY_CREDIT_REFILL_BELOW=64 KiB`, `bufferedAmount` ≤ `RELAY_SOCKET_MAX_BUFFERED=1 MiB`) —
> lihat §10 ADR-0165 untuk plafon lengkap dan status pengukurannya.
> **Dilayani sejak turunan D (SPEC-1217):** `POST /sync/logs` (ingest batch Bearer device),
> `GET /logs`, `GET /logs/:id/transcript`, `GET|PUT /logs/retention` (semua COOKIE_ONLY), dan
> `GET|PUT /remote-control` kini membawa `logs:{event,server,transcript}` (toggle lajur pengiriman
> shipper klien, dipasang/dicabut tanpa restart — D4/AC-S3).
> **Dilayani sejak ADR-0217 (opsi C dari ADR-0216):** permintaan tingkat akses. Hub hanya MEMINTA
> tingkat lewat relay (`POST /remote-control/access-requests`, allowlist diperluas dua entri); grant
> baru berlaku bila operator LOKAL perangkat itu menyetujui (`…/approve`, COOKIE_ONLY). Tanpa skema,
> tanpa perubahan frame hello. Antrean di memori: 1 tertunda, 3 per 10 menit, kedaluwarsa 10 menit.

```
# ── HUB ──────────────────────────────────────────────────────────────────────────────────────────
GET    /sync/git-credential              # ADR-0203 · Bearer device token → 200 { token: string | null } (GITHUB_TOKEN hub),
                                         # cache-control: no-store. Tanpa token / agent token → 401. Dipakai KLIEN saat clone/
                                         # fetch dan token lokal kosong; tak disimpan ulang. UNWRAPPED di MCP (membawa rahasia).
GET    /sync/relay/ws                    # Bearer device token (query → 401). Dibuka KLIEN hanya bila grant lokal
                                         # menyala; satu per device (baru menggantikan lama: 4000). Frame .strict():
                                         # hub→klien welcome|req|cancel|open|data|credit|close,
                                         # klien→hub hello|res|opened|geometry|data|close. Muatan per frame ≤32 KiB.
                                         # Gagal di sini TAK PERNAH menutup /sync/ws.
GET|POST|PUT|PATCH|DELETE /devices/:deviceId/relay/*    # COOKIE_ONLY. Diteruskan ke /api/<*> di klien (app.inject);
                                         # status/body klien apa adanya + `x-hanoman-device`. Galat hub { error, relay }:
                                         # 404 unknown-device · 503 offline · 409 protocol-mismatch · 413 too-large
                                         # (body >32 KiB / respons >1 MiB) · 415 unsupported-media · 429 busy (>4 inflight)
                                         # · 502 protocol · 504 timeout (30 dtk; 120 dtk POST …/terminal/sessions)
GET    /devices/:deviceId/relay/{terminal/sessions/:id/ws | events/ws}   # WS, tiket relay:<deviceId>:<target>
POST   /ws-tickets { target:"relay:<deviceId>:events" | "relay:<deviceId>:terminal:<id>" }  # hanya cookie
POST   /devices/:deviceId/access-requests   # ADR-0217 · { tier:"lihat"|"kerja"|"tulis" } (.strict()) → diteruskan lewat relay ke
                                         # /api/remote-control/access-requests perangkat itu. Principal cookie atau agen ber-relay:exec
                                         # (danger; tool hanoman_device_access_request). 201 { request } · 400 tingkat asing ·
                                         # 409 relay "unsupported-message" (perangkat belum memuat ADR-0217) · 409 "pending" dari perangkat
                                         # (tanpa `request` bila milik hub lain) · 409 kendali mati di perangkat → lihat 403 di bawah ·
                                         # 502 "device-unauthorized" bila perangkat menjawab 401 (dulu diteruskan dan dibaca klien sebagai sesi habis) ·
                                         # 429 · 404 unknown-device · 503 offline · 504 timeout. Hanya PERMINTAAN: tak mengubah grant.
GET    /devices/:deviceId/access-requests   # ADR-0217 · status: GET relay ke perangkat itu → { items: AccessRequestView[] }
                                         # status pending|approved|rejected|expired. Galat sama seperti POST. Tool hanoman_device_access_requests (danger).
GET    /presence                         # + devices[].control {state,protocol,version,capabilities,since}|null
                                         #   + devices[].capacity LaunchStatus|null (frame naik `capacity` di /sync/ws)
POST   /sync/logs                        # Bearer device. { lane:"event"|"server"|"transcript",
                                         #   entries:[{seq,ts,level,kind,msg,projectId?,specId?,sessionId?,data?,transcript?}] }
                                         # ≤500 entri/batch (LOG_BATCH_MAX_ENTRIES); body ≤1 MiB (LOG_BODY_MAX_BYTES),
                                         # content-encoding:gzip opsional, terdekompresi ≤2 MiB (LOG_DECODED_MAX_BYTES).
                                         # Transkrip per-entri ditulis tmp+rename SEBELUM ingest (berkas yatim disapu retensi).
                                         # → 200 { lane, accepted, duplicate, lastSeq } · 400 body/entri cacat · 401 · 413 · 415
                                         #   content-encoding tak didukung · 429 kuota LOG_INGEST_MAX_PER_HOUR terlampaui
GET    /logs?from&to&device&project&spec&session&lane&level&kind&q&cursor&limit   # COOKIE_ONLY; from/to wajib ≤31 hari
                                         # → { items: LogEntryView[], nextCursor, limit } — kursor, TANPA total
GET    /logs/:id/transcript              # COOKIE_ONLY · text/plain
GET|PUT /logs/retention                  # COOKIE_ONLY · { eventDays, serverDays, transcriptDays, maxBytes }
DELETE /device-tokens/:id                # BERUBAH: socket sync + relay device itu ditutup 1008 SEBELUM 204

# ── KLIEN ────────────────────────────────────────────────────────────────────────────────────────
GET|PUT /remote-control                  # GET remote:read · PUT remote:control (danger), ADR-0197. { control:{enabled,capabilities⊆REMOTE_CAPABILITIES},
                                         #   logs:{event,server,transcript} } + status relay/pengiriman + audit 50 terbaru.
                                         # PUT /settings TAK menulis remoteControl/logShipping/logRetention.
                                         # Grant hanya untuk mesin INI. Tak ada `PUT /remote-control/devices/:id` — grant per
                                         #   perangkat remote lewat PUT tak ada; permintaan tingkat lewat POST /remote-control/access-requests
                                         #   (ADR-0217, opsi C dari ADR-0216). Relay PUT ini tetap ditolak (ADR-0165 §4).
GET    /remote-control/access-requests   # ADR-0217 · cookie lokal → { items: AccessRequestView[] } (semua, terbaru dulu, ≤10).
                                         # Relay (principal remote) → hanya permintaan dari hub-nya. Agen → 403 (COOKIE_ONLY).
POST   /remote-control/access-requests   # ADR-0217 · HANYA dari relay (principal remote, rute di allowlist). { tier } .strict().
                                         # 201 { request } · 400 · 403 bila bukan relay · 409 masih ada yang menunggu (`request` hanya bila milik
                                         # hub ini) · 429 + retry-after (>3 per 10 menit) · 403 "kendali jarak jauh mati" bila master mati (BUKAN 401:
                                         # hub meneruskan 401 dan klien mengiranya sesi habis). TIDAK memeriksa grant: tak mengubah apa pun.
POST   /remote-control/access-requests/:id/approve   # ADR-0217 · COOKIE_ONLY (sesi cookie lokal; relay & agen ditolak). Body WAJIB
                                         #   { tier, from } (.strict()) = tingkat & hub yang dilihat operator di kartu; tanpa body/field lain → 400.
                                         # Id acak (randomUUID). Menerapkan tingkat lewat updateRemoteControl (validasi zod PUT yang sama) → 200 { request }.
                                         # 409 "Permintaan berubah, periksa lagi" bila id/tingkat/hub tak cocok dengan permintaan tertunda
                                         #   (mis. kartu basi setelah restart) — grant tak disentuh. 409 sudah diputuskan / kedaluwarsa /
                                         #   kendali jarak jauh mati (permintaan kembali pending). 404 tak dipakai untuk approve.
POST   /remote-control/access-requests/:id/reject    # ADR-0217 · COOKIE_ONLY · 200 { request }; tak mengubah grant. 404 · 409.
POST   /terminal/sessions                # BERUBAH: `force` dari principal remote → 403; body +confirmRemote?;
                                         # 409 { error:"remote-session"|"confirm-required", remoteSession } (gerbang presence di hub)
POST   /specs/:id/done                   # BERUBAH: 409 confirm-required juga saat presence menunjukkan sesi di device lain
```

> **Principal `remote`** (klien). Lahir hanya dari dispatcher relay in-process: header
> `x-hanoman-relay` = rahasia proses **dan** `req.raw.socket` bukan `net.Socket`. Request jaringan
> yang membawa header itu → 401, bahkan dengan rahasia yang benar (terukur di spike S0a).
> Capability = grant `Setting.data.remoteControl`, dinilai `checkAgentCapability`, **plus** allowlist
> `relayRouteAllowed`: sesi baca/steer/interrupt/dialog/start-spec, dokumen & review sesi, IDE baca,
> `POST /specs/:id/done`, WS terminal & events. WS terminal `mode:"read"` menuntut `sessions:read`;
> `resize` dari hub selalu dibuang. Top `devices`, `remote-control`, `logs` → COOKIE_ONLY.

## VPS (SPEC-164 · ADR-0025 · SPEC-211/ADR-0042)
```
GET    /vps                          # [{ id, name, host, port, user, keyPath, lastSeenAt,
                                     #    health, lastAuditAt, audit, hardened, scoreTotal }]
#   scoreTotal (ADR-0211) = skor kepatuhan dari snapshot audit TERSIMPAN terbaru + keputusan N/A/attest
#   terkini (hitungan yang sama dengan checklist). null = belum pernah diaudit di mesin ini. Listing
#   TIDAK menjalankan audit atau SSH. Field ini turunan: tak disimpan, tak ikut sync. Siaran grup `vps`
#   memakai bentuk yang sama.
POST   /vps  {name,host,user,port?,keyPath?,password?}  # 201 · 400 host/user cacat
                                     # password (SPEC-165) = bootstrap key sekali pakai:
                                     # dipasang ke authorized_keys, diverifikasi key-only,
                                     # lalu dibuang. Gagal → 502 dan TIDAK ada baris lahir.
PATCH  /vps/:id                      # parsial · 200 · 400 body cacat · 404
                                     # `password` = bootstrap ulang → 502 bila gagal
DELETE /vps/:id                      # 204 · 404 (registrasi saja; server-nya tak disentuh)
POST   /vps/:id/audit                # 200 { audit, hardened, scoreTotal, scoreBySection, drift[] } · 404 · 502
                                     # drift (SPEC-221) = item pass→fail/warn sejak snapshot lalu → Notification
POST   /vps/:id/harden               # 200 { transcript, audit, hardened } · 404
                                     # 502 { error, transcript[, verify] } bila ssh gagal
                                     # atau verifikasi koneksi pasca-harden gagal
POST   /vps/:id/session              # 201 { id } — sesi claude tmux berkonteks VPS (cwd $HOME) · 404
POST   /vps/:id/test                  # 200 { ok, out } — ssh `true` key-only, transien · 404
POST   /vps/:id/console               # 201 { id } — shell ssh MENTAH di tmux hanoman (ADR-0042) · 404
# --- Kepatuhan / checklist 232 item (SPEC-220 · ADR-0050) ---
GET    /vps/:id/checklist            # 200 { vpsId, scoreTotal, scoreBySection, lastAuditAt,
                                     #   sections:[{ id,title,icon,score, suggestion?, items:[CatalogItem +
                                     #   status,na,attested,drifted,actorEmail,naReason,attestNote] }] } · 404
                                     # drifted (SPEC-221) = regresi sejak snapshot lalu; suggestion = saran N/A app-layer
POST   /vps/:id/items/:itemId/na     # 200 { ok } {na,reason?} — tandai/lepas N/A + jejak pelaku · 404 itemId asing
POST   /vps/:id/items/:itemId/attest # 200 { ok } {note?} — attest item INFO + jejak pelaku · 404
POST   /vps/:id/items/na-bulk        # 200 { ok, count } {itemIds[],na,reason?} — tandai N/A banyak item · 400 id asing (SPEC-221)
POST   /vps/:id/remediate/preview    # 200 { steps:[{item,status:would,detail}] } {items[]} — dry-run · 404 · 502
POST   /vps/:id/remediate            # 200 { steps, audit, scoreTotal, scoreBySection } {items[]}
                                     #   — apply item AUTO idempoten → verifikasi koneksi → re-audit · 404 · 502

# SPEC-883 · ADR-0137 · provisioning berbasis katalog. Capability turun dari prefix `vps` per
# METHOD — tak ada peta capability baru (kelas jebakan ADR-0088).
GET    /vps/components               # 200 { components:[{id,label,section,requires:{lab,production},
                                     #   profiles,interactiveLogin,needsDomain}] } — katalog, statis
POST   /vps/:id/probe                # 200 { components:[{id,status:ok|partial|absent,detail}], checkedAt }
                                     #   — SATU-SATUNYA penulis Vps.components. Keluaran tanpa satu pun
                                     #   baris COMP = 502, BUKAN "semua absent" · 404 · 409 keyMissing
POST   /vps/:id/provision/preview    # 200 { steps:[{item,status:would|skip,detail}] } — dry-run, nol tulis
                                     #   {items[],profile,domain?} · 400 id asing / di luar profil /
                                     #   domain absen untuk komponen ingress · 404 · 409 keyMissing · 502
POST   /vps/:id/provision            # {items[],profile,domain?,confirm?,force?}
                                     #   409 { error:"confirm-required", steps } bila `confirm` absen
                                     #   409 { error:"profile-mismatch", current } bila hanoman sudah ok
                                     #     dengan profil lain — kecuali `force`
                                     #   200 { steps, components, checkedAt, setup }
                                     #     setup = { url, expiresAt } | null. `url` memuat setup token
                                     #     TRANSIEN: tak pernah masuk DB, log, maupun endpoint lain.
                                     #   400 · 404 · 409 keyMissing · 502 { transcript, steps }
```

> Audit/healthcheck/harden = script bash deterministik (`server/scripts/vps/*.sh`) dikirim
> lewat `ssh … 'sudo -n bash -s'`. `hardened` = semua check kritis `pass` pada audit terakhir.
> Harden TIDAK PERNAH terjadwal; healthcheck (5 mnt) dan audit (24 jam) berjalan lewat
> `setInterval` di `server.ts`. Endpoint ini eksekusi remote — tergerbang sesi auth (seperti seluruh
> `/api`), dan tetap direkomendasikan bind `127.0.0.1` di belakang reverse proxy TLS.
>
> Password tak pernah disimpan, di-log, atau dikembalikan; ia diserahkan ke ssh lewat
> SSH_ASKPASS (bukan argv) dan hidup beberapa detik di env proses anak (ADR-0025, SPEC-165).

## Help Center (SPEC-253 · ADR-0062)
```
# PUBLIK ber-scope-project — pengecualian sah gate /api (bypass cookie, otorisasi non-cookie sendiri).
# Same-origin (SPA + API satu host) → tanpa CORS/OPTIONS.
GET     /api/help/:slug                  -> { projectName, categories }
#   Info halaman publik. Otorisasi = helpEnabled. 404 generik bila project tak ada / helpEnabled=false.
POST    /api/help/:slug/tickets          # multipart/form-data
#   Field: category, title, detail, email, hc_trap + files[] (≤3 gambar, ≤5 MiB/file, ≤10 MiB/tiket).
#   Otorisasi = helpEnabled. 201 { number, key, statusPath } (key+link ditampilkan SEKALI di layar).
#   400 field wajib kosong/kategori invalid (tak buat tiket). 404 helpEnabled=false. 429 rate-limit
#   per IP & per project memakai limiter bounded. Honeypot terisi → 200 { ok:true } palsu.
#   File wajib magic-byte cocok MIME png/jpeg/webp, decode+re-encode ≤12k dimensi/40M pixel,
#   quota 250 MiB/project dan 1 GiB/global, lalu quarantine+scanner. Production tanpa scanner atau
#   scanner gagal/timeout = file ditolak tertutup; submit tiket tetap berhasil dengan file sah lain.
#   SPEC-352 · honeypot bernama `hc_trap`, BUKAN lagi `hp` — `hp` (= "handphone") diisi autofill
#   browser untuk pelapor sungguhan; kini `hp` field biasa yang diabaikan (bundle basi tetap jadi
#   tiket). Klien WAJIB memvalidasi bentuk respons: 200 { ok:true } bukan sukses.
GET     /api/help/:slug/tickets/:key     -> { number, category, title, status, createdAt }
#   Cek status publik by kunci opaque; status terpetakan otomatis (publicStatus), tanpa jargon internal.
#   404 bila kunci tak dikenal (tak membocorkan).
#   SPEC-293 · `:key` boleh kunci pelapor (accessKeyHash) ATAU shareToken bagikan operator (hnm_shr_…).
#   SPEC-805 · lihat-status TIDAK digerbangi helpEnabled dan TIDAK ber-scope `:slug` — otorisasinya
#   kunci opaque itu sendiri. helpEnabled=false menutup keluhan BARU (dua route di atas), bukan status
#   tiket yang sudah masuk; dan Project.id dapat di-rename (SPEC-255) sehingga slug link lama basi.
#   `:slug` tetap ada di path demi kompatibilitas link yang tersebar, tetapi tak lagi menyaring.

# TRIASE — di belakang gate cookie. Query selalu ber-scope projectId (isolasi antar-project).
GET   /tickets?project=&status=&q=&page=&limit=  -> { items: TicketView[], total, page, pageSize, unreviewed }
#   urut createdAt desc; q atas title+reporterEmail; paginasi response-layer (ADR-0038); unreviewed = jumlah status new.
GET   /tickets/:id            -> TicketDetail { ...ticket, detail, attachments:[{id,filename,mimeType,size}], spec, publicStatusUrl } · 404
#   SPEC-293 · spec = backlog tertaut (stage → badge status turunan di detail triase). publicStatusUrl =
#   ${base}/help/<projectId>/status/<shareToken> (link publik dibagikan ke pelapor); shareToken di-generate
#   SPEC-805 · ${base} = origin publik pertama (HANOMAN_PUBLIC_ORIGINS) bila split dikonfigurasi, BUKAN Host
#   request — route ini hanya hidup di host control, yang justru menolak /api/help. Host control me-redirect
#   302 path SPA /help/* ke origin publik agar link lama tetap hidup. Tanpa split, fallback ke Host request.
#   lazily bila tiket lama belum punya (idempoten, tanpa sync). Deep-link backlog UI = ${origin}/backlog/<id>
#   (router ADR-0160; bentuk hash lama `#spec=<id>` ADR-0071 tetap dialihkan ke sana saat mount).
GET   /tickets/:id/attachments/:attId    # attachment ber-auth · 404; Content-Disposition: attachment,
#   X-Content-Type-Options:nosniff, Content-Security-Policy:sandbox (active content tak inline di admin origin)
      # SPEC-272 · di CLIENT byte ditarik lazy dari hub (readUploadOrFetch → /sync/attachments) bila absen lokal, lalu di-cache
POST  /tickets/:id/accept  { priority? }  # 201 { spec } — buat Spec source help prefilled + tandai tiket
#   accepted + specId (tautan dua arah). Idempoten: sudah promoted → 200 { alreadyPromoted:true, spec }. 404.
#   SPEC-761: hanya aksi review manusia menerima tiket. Source triase scheduler tidak auto-accept,
#   tidak membuat Spec/queue/session; ia hanya membuat notifikasi review dedup. Payload accept
#   membingkai title/detail/lampiran di `UNTRUSTED_TICKET_DATA_BEGIN/END` dan melarang agen mengikuti
#   instruksi di dalam blok. Path lampiran tidak memberi path host bebas.
POST  /tickets/:id/unlink                 # 200 { id, status:"new", specId:null } — lepas tautan backlog (kebalikan accept).
#   Non-destruktif: Spec dibiarkan (hapus manual). Reset status→new → bisa diterima lagi (Spec baru). Idempoten. 404. (SPEC-271)
POST  /tickets/:id/reject                 # 200 { id, status:"rejected" } — tutup tanpa Spec · 404
PATCH /tickets/:id  { title?, detail?, category?, status? }  # 200 TicketDetail — edit isi tiket; field opsional,
#   minimal satu (zTicketEditInput). category ∈ bug|fitur|pertanyaan|lainnya, status ∈ new|accepted|rejected.
#   400 body kosong/enum invalid. 404. (SPEC-269)
DELETE /tickets/:id                       # 200 { ok:true } — hapus tiket; TicketAttachment cascade (DB) +
#   file fisik di HANOMAN_UPLOAD_DIR dibersihkan best-effort (deleteUpload). 404. (SPEC-269)
```

> **Status publik** `publicStatus(ticket.status, spec.stage?)`: new→"Sedang ditinjau", rejected→"Ditutup",
> accepted+executing→"Sedang dikerjakan", done→"Selesai", selainnya→"Diterima". **Notifikasi** tiket baru →
> `Notification { type:"ticket", key:"ticket:<id>" }` (dedup), tersiar lewat grup `notifications` WS existing.
> **Sync (SPEC-268/ADR-0066):** **metadata** `Ticket` kini **tersync** (kolom `version`, entitas `ticket`
> di `SYNCED`; publish asal-hub pada create/accept/reject; `accessKeyHash` ikut snapshot, kunci plaintext
> tak menyeberang). **Lampiran** di `HANOMAN_UPLOAD_DIR` (server-local, **tetap tak disync** — file biner),
> disajikan **hanya ber-auth** ke triase —
> halaman status publik tak menampilkannya balik. **Halaman publik** `/help/*` di-mount SPA (routing baru,
> `main.tsx`) tanpa auth; fallback `index.html` existing → nol perubahan server untuk menyajikan halaman.
> Realtime area Triase = topik langganan `tickets` di kanal `/events/ws` yang SUDAH ADA
> (SPEC-908/ADR-0145) — tetap **tanpa kanal WS baru**. HTTP `GET /tickets` tetap jalur muat awal
> dan fallback. `q` yang menyuapi kunci langganan di-debounce 400 ms (tiap huruf = kunci baru =
> satu scan tabel yang langsung dibuang).

## Issue GitHub (SPEC-471 · ADR-0095)
```
# Di belakang gate cookie; agent-token → domain `support` (satu domain dengan /tickets — keduanya
# permukaan triase masuk), dipetakan MENURUT METHOD lewat rw(), bukan prefix (kelas bug SPEC-405).
# hanoman HANYA MEMBACA GitHub — tak ada endpoint komentar/close di sini, dan itu keputusan (ADR-0095 §7).
POST /api/projects/:id/github/pull  { state?:"open"|"all", limit?:1..1000 }
#   -> 200 { repo, pulled, created, updated, via:"gh"|"rest", skippedPullRequests }
#   Repo diturunkan `Project.gitRemote ?? origin(repoDir)`; TIDAK mensyaratkan repoDir ada.
#   Ambil: `gh issue list --json …` dulu (env GH_TOKEN = GITHUB_TOKEN bila diisi), fallback HTTPS
#   ke api.github.com HANYA bila gh tak bisa dieksekusi / tak terautentikasi — kegagalan gh yang lain
#   adalah jawaban OTORITATIF (ADR-0095 §3). Jalur REST membuang tiap item ber-`pull_request` dan
#   memeriksa has_issues lebih dulu; `skippedPullRequests` melaporkan berapa yang dibuang.
#   Upsert id deterministik "<projectId>:<slug>#<n>"; update TAK PERNAH menyentuh status/specId.
#   400 no-remote | not-github (pesan menyebut hostnya) | issues-disabled · 404 project/repo tak ada
#   401 kredensial ditolak · 502 GitHub menjawab lain-lain.
GET  /api/projects/:id/github/issues?status=&page&limit -> Paginated<GithubIssueView>   # urut number desc · 404
#   SPEC-523 · ADR-0107 · amplop { items, total, page, pageSize }; tanpa `limit` → seluruh item.
POST /api/github-issues/accept  { ids:[…≤100], priority?, source? }
#   -> 201 { created: Spec[], failed:[{id,error}] } — SATU Spec per issue (ADR-0015). Satu issue gagal
#   tak menghentikan sisanya (cermin checkTriase).
POST /api/github-issues/:id/accept  { priority?, source? }
#   -> 201 { spec } — buat Spec + tandai issue accepted + specId (tautan dua arah).
#   source default dari label: bug-ish→qa, fitur-ish→brief, tanya/docs→audit, TANPA LABEL→qa
#   (sengaja beda dari SPEC-291 yang default brief — lihat ADR-0095). Idempoten: sudah promoted →
#   200 { alreadyPromoted:true, spec }. 404.
POST /api/github-issues/:id/reject  -> 200 { id, status:"rejected" } · 404
POST /api/github-issues/:id/unlink  -> 200 { id, status:"new", specId:null } · 404   # kebalikan accept
```
> **`:id` WAJIB `encodeURIComponent` penuh.** Id-nya deterministik `"<projectId>:<owner>/<repo>#<n>"`
> dan **memuat `/`** — terukur di smoke lokal: `%2F` diteruskan utuh oleh Fastify dan cocok, sedangkan
> `/` telanjang di segmen path menjawab **404 "Route not found"**. Konsekuensi deployment: reverse
> proxy yang **men-dekode `%2F` jadi `/`** akan membuat ketiga endpoint per-issue 404 di produksi
> sementara lolos di test (`app.inject` tak melewati proxy). Endpoint massal
> `POST /github-issues/accept` membawa id di **body** sehingga kebal — itulah yang dipakai UI untuk
> menerima. Bila suatu saat hanoman dipasang di belakang proxy yang menormalkan `%2F`, pindahkan
> ketiganya ke body, jangan ubah bentuk id (ia kunci changefeed).
> **Sync:** `githubIssue` masuk `SYNCED` (ADR-0045) dengan **seluruh** kolom bermakna di `FIELDS`,
> termasuk `status` & `specId` — keputusan triase harus terlihat sama di semua mesin, dan kolom yang
> terlewat mendarat sebagai default palsu tanpa satu pun error. **Config:** `GITHUB_TOKEN`
> (`kind: secret`, melayani jalur `gh` **dan** REST) + `HANOMAN_GH_BIN` (default `gh`); `hanoman doctor`
> melaporkan `gh` sebagai probe **non-fatal**. **UI:** tab kedua di layar Triase, bukan layar baru.

## Papan tim (SPEC-945 · [ADR-0150](../adr/0150-fondasi-papan-tim-task-member.md), dibuka untuk agen oleh [ADR-0157](../adr/0157-mcp-papan-tim-dan-global-read.md)) — **`team:read` / `team:write`**
```
# Kerja MANUSIA di sekitar pekerjaan agen. `Task.status` milik manusia dan bebas dipindah, beda
# dari `Spec.stage` yang diturunkan dari fase sesi (ADR-0008/0024). Tak satu kolom pun ditambahkan
# ke `Spec` — larangan estimasi/tenggat SPEC-162 utuh.
#
# ADR-0157 · seluruh route di bawah dipetakan ke domain `team` (`GET`/`HEAD` → `team:read`, method
# lain → `team:write`) dan punya sepuluh tool MCP. Domain TERSENDIRI dari `backlog`: satu centang
# "Backlog — tulis" tak boleh diam-diam membuka papan orang, dan sebaliknya. `tasks` & `members`
# BERBAGI domain — kartu tanpa nama penanggung jawab hanyalah judul.
#
# Yang TETAP tertutup: role `client` (portal). Tak ada entri di `clientRouteAllowed`, dan daftar itu
# deny-by-default (ADR-0110), jadi tak ada baris yang perlu ditulis untuk mempertahankannya.

GET    /api/members?active&page&limit   -> Paginated<MemberView>
#   Urutan: aktif dulu, lalu nama asc. Nonaktif TETAP terlihat — kartu lama yang ditugaskan
#   padanya harus tetap punya nama, dan menyembunyikannya membuat assignee terbaca sebagai id.
#   Beramplop `Paginated` seperti daftar lain (ADR-0107); tanpa `limit` ia satu halaman berisi
#   semuanya (pageSize = total), jadi pemilih assignee tetap dapat daftar penuh.
#   MemberView = { id, name, email, role, active, createdAt, updatedAt }
POST   /api/members       { name, email, role? }  -> 201 MemberView
#   `id` DITURUNKAN dari email ternormalisasi (lowercase+trim), bukan dikirim klien — pola
#   CustomAgent (ADR-0094). 409 { error, id } bila email itu sudah terdaftar, TERMASUK bila
#   ejaannya beda kapitalisasi: dua baris untuk satu orang adalah persis yang dicegah id ini.
#   400 email cacat / nama kosong.
PATCH  /api/members/:id   { name?, role?, active? }  -> MemberView
#   `email` DITOLAK 400 secara eksplisit, bukan diabaikan: id diturunkan darinya dan changefeed
#   tak punya operasi rename, jadi id yang berubah meninggalkan baris yatim di setiap mesin lain
#   (ADR-0094 keputusan 2). "Diterima lalu tak terjadi apa-apa" adalah bug yang tak terlihat
#   operator — itu sebabnya penolakannya lapis kedua di ATAS `.omit()` skemanya. 404 id tak ada.
DELETE /api/members/:id   -> 204
#   Task-nya JATUH ke memberId: null (onDelete: SetNull), tidak ikut terhapus. 404 id tak ada.
#   Tool MCP-nya bermode `danger` (hilang dari tingkat default) sambil tetap menuntut `team:write`:
#   domain ini tak punya pecahan `danger`, jadi modenya ergonomi — bukan gerbang (ADR-0155/0157).

GET    /api/tasks?projectId&status&memberId&q&page&limit  -> Paginated<TaskView>
#   Urut `order` menaik, seri dipecah `id`. Berhalaman (ADR-0107).
#   `q` (SPEC-946 · ADR-0151) = substring CASE-INSENSITIVE atas `title + detail`, disaring SEBELUM
#   paginasi sehingga pencarian menjangkau seluruh tabel dan plafon halaman berlaku pada HASIL-nya.
#   Di memori, bukan `contains` Prisma: SQLite peka huruf besar-kecil untuk non-ASCII dan
#   `mode: "insensitive"` tak didukung provider ini (cermin buildTicketsPage).
#   TaskView = { id, projectId, title, detail, status, priority, memberId,
#                startDate, dueDate, order, specId, spec, createdAt, updatedAt }
#   status = backlog|doing|review|done · priority = tinggi|sedang|rendah (kosakata zPriority)
#   `spec` = { id, stage, priority } | null — hasil join `specId`, BACA-SAJA, tak pernah ditulis
#   balik ke Task. Stage backlog tak disimpan di Task (ADR-0090): kolom kedua hanya menciptakan
#   dua kebenaran yang bisa drift. `specId` TANPA FK, jadi join-nya satu query terpisah untuk
#   SELURUH halaman — bukan satu per kartu.
#   `specId` terisi DENGAN `spec: null` = TAUTAN PUTUS (Spec-nya dihapus). Keadaan itu jujur dan
#   murah untuk ditampilkan; ia sengaja tidak disamarkan jadi "tak pernah dieskalasi" (specId null).
POST   /api/tasks   { title, projectId?, detail?, status?, priority?, memberId?, startDate?, dueDate?, order? }
#   -> 201 TaskView. Hanya `title` yang wajib; status default "backlog", priority default "sedang".
#   projectId null/absen = tugas internal tim, tanpa project. Tanggal ISO 8601 ("besok" ditolak).
#   400 { error, memberId } / { error, projectId } bila rujukannya tak ada — FK memang ada, tapi
#   P2003 Prisma menyebut nama constraint, bukan nilai yang salah. 400 status di luar empat kolom.
PATCH  /api/tasks/:id  { …semua field di atas, semuanya opsional }  -> TaskView
#   Termasuk { status, order } untuk drop kanban. Field yang TIDAK dikirim tak tersentuh; `null`
#   eksplisit mengosongkan (memberId/tanggal) — keduanya harus tetap berbeda supaya PATCH {status}
#   tak diam-diam menghapus tanggal yang sudah diisi. 404 id tak ada.
#   SPEC-947 · ADR-0152 keputusan 13 · kartu yang TERTAUT ke backlog menolak 400 { error, specId,
#   projectId } untuk `projectId` yang berbeda — TERMASUK null. Invariant "kartu tertaut hidup di
#   project Spec-nya" ditegakkan route escalate, dan PATCH adalah pintu tulis KEDUA ke kolom yang
#   sama: tanpa pagar ini papan project lain merender lencana SPEC milik project asal (join
#   `specId` tak berpredikat project), 200 dan nol error — kelas dua-jalur-tulis ADR-0151.
#   Pagarnya LEPAS sesudah DELETE …/escalate; kartu tak tertaut bebas pindah project seperti biasa.
DELETE /api/tasks/:id  -> 204   # menulis tombstone sync (ADR-0119). 404 id tak ada.

POST   /api/tasks/:id/escalate   { source, priority, projectId? }   # SPEC-947 · ADR-0152
#   -> 201 { created: true,  spec, task }   kartu belum tertaut
#   -> 200 { created: false, spec, task }   sudah tertaut → Spec yang SAMA, tak pernah yang kedua
#   `task` = TaskView penuh berikut cermin `spec`-nya, jadi papan tak perlu menunggu frame WS.
#   `source` EKSPLISIT tiga: brief (default) | qa | audit. `goal`/`no_effort` butuh bentuk payload
#   `goal` (goal + done) yang hanya operator bisa tulis; `help` menjanjikan asal-usul Help Center.
#   Enum sendiri (ESCALATE_SOURCES), bukan zSpecSource yang disaring: source ketujuh yang kelak
#   ditambahkan tak boleh diam-diam jadi tujuan eskalasi.
#   `priority` = kosakata zPriority, default "sedang"; UI mem-prefill dari `task.priority`.
#   `projectId` dipakai HANYA saat kartunya belum punya project — dan kartu itu IKUT pindah ke
#   sana (`task.projectId` diisi). 400 { error, projectId } bila body menyebut project LAIN:
#   kartu tak boleh berpindah project sebagai efek samping yang tak diminta. Project yang SAMA
#   diterima. 400 { error, projectId } bila project itu tak ada.
#   400 kartu tanpa project & tanpa projectId — SEBABNYA disebut, tak ditolak dengan diam
#   (nextSpecId butuh repo, repoDir milik project). repoDir yang null TIDAK ditolak: itu keadaan
#   sah project from-scratch, dan nextSpecId(null) punya lantai-140-nya sendiri.
#   Spec lahir stage "brainstorming", author "Tim · <email>", objective = judul kartu + backlink.
#   Bentuk payload mengikuti source (zCreateSpec.superRefine): qa → severity DITURUNKAN dari
#   prioritas (severityFromPriority, ADR-0109), bukan hardcode "major" seperti acceptTicket/
#   acceptGithubIssue yang memang tak punya nilai itu di tangan. brief/audit →
#   { context, outcome, constraints, priority } — `priority` WAJIB di zBriefPayload.
#   Teks kartu TIDAK dibungkus UNTRUSTED_*: pembungkus itu ada karena tiket datang dari PUBLIK,
#   sementara kartu ditulis anggota tim di dashboard ber-auth atau oleh agen ber-`team:write`
#   (ADR-0157) — keduanya di dalam gerbang, tak satu pun anonim.
#   Yang ikut: detail, kolom papan, prioritas kartu, assignee (NAMANYA), rentang tanggal.
#   `launchApprovedBy` = launchPrincipal(req) (SPEC-761); tanpa principal ia null & author jatuh
#   ke "Tim · system" — stempel yang tak ada tak dikarang. Retry P2002 ≤3× (SPEC-197).
#   ADR-0157 · agen punya NAMA: author "Tim · agent:<id token>" bila pemanggilnya agent token, dan
#   `launchApprovedBy` "agent:<id>" HANYA bila token itu juga memegang `sessions:write` — capability
#   `team:write` sendirian melahirkan Spec yang TAK disetujui untuk diluncurkan.
#   `specId` menunjuk Spec TERHAPUS → membuat Spec BARU (cermin acceptGithubIssue; `spec!` milik
#   acceptTicket akan mengembalikan undefined): API tak boleh punya keadaan buntu. 404 id tak ada.
#   Stage TIDAK pernah ditulis balik ke Task (ADR-0090 · ADR-0150 keputusan 4).
DELETE /api/tasks/:id/escalate   -> 200 TaskView (specId: null)
#   Lepas tautan untuk salah-eskalasi. NON-DESTRUKTIF: Spec dibiarkan (dihapus manual dari
#   Backlog). IDEMPOTEN: kartu yang belum tertaut menjawab 200, bukan 404 — "tak ada yang perlu
#   dilepas" bukan galat, dan klien papan bisa mengirim dua kali. Melepas tautan PUTUS juga.
#   Kartu TETAP di papan — eskalasi tak pernah memindahkannya keluar. 404 id kartu tak ada.

# `specId` TIDAK ada di body create maupun patch: tautan ke backlog lahir dari eskalasi, bukan dari
# ketikan. CRUD yang bisa mengarangnya berarti kartu bisa mengaku tertaut pada Spec yang tak pernah
# menyetujuinya. Field itu DIBUANG senyap oleh zod (mode strip), bukan ditolak 400.

# Realtime: topik BERPARAMETER `tasks` di /events/ws (ADR-0145), everyTicks 3 — bukan grup global
# ke-11 di GROUPS. `GROUPS` di-recompute untuk SETIAP klien tiap N detik; papan tim punya sedikit
# penonton dan banyak parameter, jadi biayanya harus lahir hanya untuk yang benar-benar ditonton.
# params: { projectId?, status?, memberId?, q?, page, limit } — sama dengan query GET /tasks.
# Papan Tim memasang EMPAT langganan, satu per KOLOM (SPEC-946 · ADR-0151): `limit` dijepit
# `zSubLimit` ke 200 dan `order` bermakna DI DALAM kolom, jadi satu langganan untuk seluruh papan
# memotong himpunan gabungan empat kolom di titik yang sewenang-wenang. Tiap kolom karena itu punya
# `total`-nya sendiri, dan UI merender plafonnya ("menampilkan N dari M") alih-alih memotong senyap.
# `buildTasksPage` (services/tasks-list.ts) dipakai BERSAMA route & topik: satu serializer.
```

> **Sync:** `member` & `task` masuk `SYNCED` (ADR-0045) dengan **seluruh** kolom bermakna di
> `FIELDS`; `task:order` di **`FLOAT_FIELDS`** (BUKAN `NUMBER_FIELDS`: yang itu divalidasi
> `Number.isSafeInteger` dan pecahan `order` justru alasan keberadaannya — ADR-0150 keputusan 13), `member:active` di `BOOLEAN_FIELDS`, `PARENTS.task`
> menunjuk dua induk, dan `BOOTSTRAP_ORDER` menaruh `member` **sebelum** `task`.
> **Webhook:** sengaja TIDAK didaftarkan — lihat ADR-0150 keputusan 11 berikut konsekuensinya pada
> `data.cascade` milik `project.deleted`.
> **Eskalasi (SPEC-947 · [ADR-0152](../adr/0152-eskalasi-kartu-tim-ke-backlog.md)):** nol kolom,
> nol migration, **nol entri sync/capability baru**. `Task.specId` sudah ada sejak ADR-0150 dan
> sengaja absen dari `zCreateTask`/`zPatchTask`; jalur ini satu-satunya yang mengisinya. Satu
> operasi mengubah dua baris, jadi ia memanggil `notifySynced("spec", …)` **dan**
> `notifySynced("task", …)` — keduanya.

## Workspace QA ([ADR-0174](../adr/0174-workspace-qa.md) · [ADR-0175](../adr/0175-qa-sync-lampiran-biner.md)) — **`qa:read` / `qa:write`**, disync
```
# Laporan QA manusia per project. Capability dipetakan MENURUT METHOD (GET/HEAD → qa:read, selain itu
# qa:write) untuk `/projects/:id/qa/**` dan `/qa/**`; tool MCP `hanoman_qa_*` (11 tool). Setiap tulisan
# memanggil `notifySynced`/`deleteSynced` (hub → SyncLog, client → outbox, hapus → tombstone); lihat bagian
# "Sync byte lampiran" di bawah. Role `client` tertutup (deny-by-default, ADR-0110).
#
# Nomor tampil QA-007/F-01/TC-03 DIHITUNG saat render dari urutan createdAt (seri → id); respons memuat
# `code`, tetapi id (cuid) yang dipakai untuk memanggil route lain. Setiap mutasi ANAK (case/temuan)
# menjawab QaReportDetail terbaru, jadi klien tak menghitung ulang nomor/statistik.

GET    /api/projects/:id/qa/reports                         -> { items: QaReportView[], total }   (terbaru-diubah dulu)
POST   /api/projects/:id/qa/reports   { title, buildVersion?, environment?, scope?, tester?, summary?, verdict? } -> 201 QaReportDetail
GET    /api/projects/:id/qa/reports/:rid                    -> QaReportDetail { …QaReportView, cases[], findings[], attachments[] }
PATCH  /api/projects/:id/qa/reports/:rid  { …field laporan, status? } -> QaReportDetail
#   status: draft → submitted → closed. `submitted`/`closed` tanpa `verdict` → 400.
#   Laporan `closed` read-only: SEMUA tulisan (termasuk anak & lampiran) → 409; satu-satunya ubahan
#   yang lolos adalah PATCH {status: draft|submitted} untuk membukanya kembali.
DELETE /api/projects/:id/qa/reports/:rid                    -> { ok: true }  (409 bila closed; byte lampiran ikut dibuang)
POST   /api/projects/:id/qa/reports/:rid/cases      { title, steps?, expected?, actual?, status?, order? } -> 201 QaReportDetail
PATCH  /api/projects/:id/qa/reports/:rid/cases/:cid                -> QaReportDetail
DELETE /api/projects/:id/qa/reports/:rid/cases/:cid                -> QaReportDetail  (temuan yang menunjuknya dilepas, bukan dihapus)
POST   /api/projects/:id/qa/reports/:rid/findings   { title, caseId?, severity?, priority?, area?, steps?: string[], expected?, actual?, status? } -> 201 QaReportDetail
PATCH  /api/projects/:id/qa/reports/:rid/findings/:fid             -> QaReportDetail
DELETE /api/projects/:id/qa/reports/:rid/findings/:fid             -> QaReportDetail
#   severity: blocker|critical|major|minor|trivial (dampak teknis); priority: P0–P3 (urutan perbaikan,
#   TERPISAH). status input: open|wontfix — `sent` hanya ditulis server (bagian 2). `caseId` harus milik
#   laporan yang sama → 400 { error, caseId } (soft-link tanpa FK).
#   Galat umum: 400 validasi `{ error: zodFlatten }` · 404 lintas-project/tak ada · 409 closed.

POST   /api/projects/:id/qa/reports/:rid/attachments?ownerType=report|case|finding&ownerId=…   (multipart, field `files`)
                                                            -> 201 { saved: QaAttachmentView[], rejected: [{ filename, reason }] }
#   Memakai ulang pipeline unggahan (magic bytes, normalisasi gambar, pemindaian). Tipe: png/jpeg/webp,
#   pdf, md, txt, log, json, csv. Maks 10 MB/berkas, 30 berkas & 100 MB per laporan. reason ∈
#   type|size|count|quota|scan — berkas bermasalah ditolak sendiri tanpa menggagalkan yang lain.
#   400 owner tak valid / bukan multipart · 409 closed.
GET    /api/projects/:id/qa/reports/:rid/attachments/:aid   -> byte (gambar inline, lainnya attachment; `?download=1` memaksa unduh)
#   nosniff + CSP sandbox. QaAttachmentView = { id, reportId, ownerType, ownerId, filename, mimeType, size, sha256, syncState: "local-only", createdAt }
DELETE /api/projects/:id/qa/reports/:rid/attachments/:aid   -> { ok: true }

POST   /api/projects/:id/qa/reports/:rid/findings/:fid/session  {} -> 201 { id, reused: false } | 200 { id, reused: true }
#   qa:write + sessions:write (atau cookie admin) wajib. Tanpa Spec baru; id sesi deterministik lokal,
#   worktree/branch QA sendiri, admission dan sandbox tetap berlaku. Closed boleh; wontfix atau sudah
#   terkait backlog aktif -> 409. Repo belum terikat -> 400 needsBind; scope salah -> 404;
#   lampiran konteks belum tersedia -> 409; worktree gagal -> 422; body tak dikenal -> 400.
#   Prompt berisi laporan, repro, langkah uji terkait dan lampiran laporan/case/finding.
#   Status temuan tidak diubah sebelum retest. Riwayat sesi LOCAL-only, integrasi melalui Terminal.

POST   /api/projects/:id/qa/reports/:rid/findings/:fid/backlog   { priority?: tinggi|sedang|rendah }
                                                            -> 201|200 { findingId, code, created, spec:{id,stage,priority}, attachments:{saved,rejected[]}, report: QaReportDetail }
#   Temuan → backlog item `source: qa` (bagian 2). Cermin POST /tasks/:id/escalate (ADR-0152): IDEMPOTEN lewat
#   `QaFinding.backlogId` (200 created:false), tautan putus (Spec dihapus) dibuat ulang, retry P2002 di
#   nextSpecId, `launchApprovedAt` hanya bila principal punya `sessions:write` (launchPrincipal). Payload:
#   severity blocker|critical→critical · major→major · minor|trivial→minor (LOSSY); prioritas P0|P1→tinggi ·
#   P2→sedang · P3→rendah (atau `priority`); steps bernomor; `actual` memuat asal-usul (kode temuan/laporan,
#   severity & prioritas QA asli, area, test case); `env` = build + lingkungan laporan. Lampiran TEMUAN
#   (bukan milik laporan/test case) DISALIN ke SpecAttachment (storageKey baru) mematuhi SPEC_ATTACHMENT_LIMITS —
#   yang ditolak dilaporkan per berkas dan tak menggagalkan backlog. Temuan jadi status `sent` + `backlogId`;
#   QaFindingView.spec = cermin {id,stage,priority} dihitung saat baca (null dengan backlogId terisi = tautan putus).
#   PENGECUALIAN read-only: laporan `closed` TETAP boleh (hanya tautan yang berubah). 404 temuan/laporan · 400 priority.
POST   /api/projects/:id/qa/reports/:rid/backlog            -> { results: [QaBacklogResult], sent, report }
#   Semua temuan `open` sekaligus (`wontfix`/`sent` dilewati); satu gagal → `results[].error`, yang lain lanjut.
GET    /api/qa/template.xlsx                                -> application/vnd.openxmlformats-officedocument.spreadsheetml.sheet (attachment; qa-template.xlsx)
GET    /api/qa/template.md                                  -> text/markdown (attachment; qa-template.md)

# Client mengunggah dan mengunduh byte maksimal lima per arah setiap syncOnce; unduh remote
# memakai cursor bergilir agar berkas hilang tidak menghalangi lampiran berikutnya. Lazy-fetch tetap fallback.
# ── Sync byte lampiran QA (ADR-0175) — DEVICE-TOKEN (bukan cookie, bukan agent token: `sync` COOKIE_ONLY bagi agen) ──
GET    /api/sync/qa-attachments/:id   -> byte (content-type = mime baris; header x-qa-sha256)   hub → client
#   404 baris tak ada / byte belum ada di hub · 400 storageKey baris tak sah.
PUT    /api/sync/qa-attachments/:id   (application/octet-stream, maks 10 MB)                    client → hub
                                      -> { ok: true, state: "available" }
#   Hub memverifikasi: panjang == `size` baris (400 "size"), sha256 == `sha256` baris (400 "sha256"), isi sesuai tipe
#   (415 "type": magic bytes untuk png/jpeg/webp/pdf, UTF-8 tanpa NUL untuk teks), lalu menulis atomik (tmp+rename)
#   ke `storageKey` BARIS itu — tak pernah ke path dari body. 404 bila metadata belum sampai (push record lebih dulu).
#   415 juga untuk content-type selain octet-stream; 413 > 10 MB (dipasang di parser). Idempoten: byte sudah ada = 200.
#   Record lampiran yang menyeberang lewat feed divalidasi di `validateSyncData`: storageKey `^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$`,
#   mime daftar-putih (paritas dengan pipeline unggahan), ownerType, sha256 64 hex, size 0–10 MB.
GET    /api/projects/:id/qa/reports/:rid/export[?format=zip|md|docx|pdf|xlsx|csv]
#   zip (default) = report.xlsx + report.md + attachments/ (dibaca-balik impor) · md = hanya Markdown · docx/pdf = untuk dibaca &
#   diserahkan, screenshot TERTANAM (webp→png; satu gambar rusak dilewati, tak menggagalkan ekspor) · xlsx = sheet
#   Panduan, Ringkasan (Ref laporan), "Test case" (matriks dengan kolom Ref), Temuan dan Lampiran · csv = matriks test case (UTF-8 BOM, CRLF).
#   Tanpa dependensi dokumen: OOXML ditulis sendiri di atas zip.ts. Format lain → 400 { error, formats }. 404 project lain.
POST   /api/projects/:id/qa/reports/:rid/cases/import       (multipart, satu berkas .xlsx atau .csv; maks 8 MB)
                                                            -> { updated, created, unchanged }
#   Impor matriks test case. UPSERT berbasis kolom `Ref` (= id test case): ber-Ref yang ada di laporan ini →
#   diperbarui; selain itu → test case BARU (Ref asing tanpa judul → 400). Header dikenali tak peka huruf/spasi
#   (alias Indonesia/Inggris, urutan kolom bebas, baris judul di atas tabel diabaikan); XLSX memakai sheet
#   bernama "Test case" (tak ada → sheet pertama); CSV mendeteksi `,` atau `;` (Excel berlokal Indonesia).
#   Kolom yang TAK ADA di lembar dibiarkan; sel kosong pada kolom yang ADA mengosongkan nilai. Status:
#   pass|fail|blocked|skipped|todo + alias (lulus, gagal, terblokir, dilewati, belum); sel kosong = biarkan
#   (baris baru: todo). Semua-atau-tidak-sama-sekali (transaksi): galat "baris N: …" → 400 dan tak ada yang tertulis.
#   404 laporan/project · 409 closed · 400 bukan multipart/berkas rusak · 413 > 8 MB.
POST   /api/projects/:id/qa/import    (multipart: file .xlsx/.zip/.md + attachments[] opsional, maks 31 berkas/≈105 MB total)
                                                            -> 201|200 { reportId, created, cases, findings, attachments: { saved, rejected } }
#   Excel: sheet Ringkasan, Test case, Temuan, Lampiran wajib. Panduan diabaikan. Validasi schema/enum,
#   Kode/Ref unik, relasi TC, path relatif dan pemilik lampiran sebelum transaksi. Error sheet/baris → 400.
#   Ringkasan Ref = reportId. ZIP berisi satu XLSX diutamakan atas Markdown; lampiran dari folder ZIP
#   atau multipart field attachments dicocokkan dengan Berkas di sheet Lampiran. Pemilik Laporan/TC-nn/F-nn.
#   Pipeline lampiran yang sama: tipe, ukuran, scanner, kuota; gagal/kurang → attachments.rejected per berkas.
#   Impor = UPSERT berbasis id: `reportId` di berkas yang cocok dengan laporan project ini → diperbarui
#   (case/temuan dicocokkan lewat id; yang tak ada di berkas dibiarkan; lampiran bernama sama pada
#   pemilik yang sama dilewati) → 200 created:false. Selain itu laporan BARU dengan id baru, `caseId`
#   di-remap → 201. 400 berbaris untuk Markdown salah ("baris N: …") / ZIP tak valid (zip-slip,
#   zip-bomb, tanpa XLSX/report.md) / submitted-closed tanpa verdict · 404 project · 409 target closed ·
#   413 berkas terlalu besar.
```

## Scheduler (SPEC-294 · ADR-0072) — LOCAL per-instance
```
# Fondasi scheduler otonom (cookie; agent-token → domain settings). Otomasi default mati, launchGuard default aktif.
GET  /api/scheduler/config   -> Scheduler & { serverTimeZone }   # ADR-0204 · + zona waktu server (aditif); PUT tetap polos
PUT  /api/scheduler/config   { Scheduler }  -> Scheduler   # ganti blok penuh (pola PUT /settings). Pause = { paused:true }. 400 invalid.
GET  /api/scheduler/state    -> { config, cap, liveCount, sources:[{id,enabled,everyMin,minCount?,lastRunAt,nextRunAt}],
#                                  queueCounts:{queued,launched,done,failed,canceled}, sessions:[sesi live ber-item 'launched'],
#                                  admission:{enabled,liveCount,liveAgentCount,maxConcurrent,loadPerCore,maxLoadPerCore,loadStatus},
#                                  serverTimeZone }
# ADR-0204 · `serverTimeZone` = Intl resolvedOptions().timeZone server, zona tempat cron dihitung.
# ADR-0212 · Preview cron di UI kini memakai zona ini (`nextRunFor(expr, now, serverTimeZone)`), tanpa batasan zona browser.
# SPEC-1108: launchGuard={enabled:true,maxLoadPerCore:2.5}, angka finite positif. Baris lama diisi default.
# Switch baru mematikan kedua check peluncuran; batching governor tetap memakai maxConcurrent.
# State admission juga dikirim melalui topik schedulerState; metrik Windows null/unsupported.
# SPEC-523 · ADR-0107 · `queue` DICABUT dari state (daftar tanpa batas); state membawa hitungannya saja.
GET  /api/scheduler/queue    ?status=queued|launched|done|failed|canceled&page&limit
#                            -> Paginated<SchedulerQueueItemView>   # { items, total, page, pageSize }
#                               `status` disaring di query DB, bukan di klien. Tanpa `limit` → seluruh item.
POST /api/scheduler/queue/:id/cancel  { reason? } -> SchedulerQueueItem   # SPEC-522 · queued→canceled (CAS). 404 baris tak ada;
#                                     409 { error, status } bila statusnya bukan `queued` (launched → "tutup dari Terminal"); 400 reason >200 char.
POST /api/scheduler/queue/:id/requeue            -> SchedulerQueueItem   # canceled|failed→queued; note, sessionId, launchedAt dikosongkan.
#                                     ADR-0204 (memperluas SPEC-522/ADR-0106): `failed` ikut. Baris `failed` juga menuntut
#                                     `sessions:spawn` bagi token agen (403 { need:"sessions:spawn", reason:"requeue-executes" }),
#                                     karena peluncuran ulangnya membuka sesi agen. Status lain 409 { error, status } dengan
#                                     pesan yang menyebut yang bisa dikembalikan; requeue ulang atas `queued` = 409, tanpa efek.
```
> Engine in-process (di-start dari `server.ts`, timer `.unref`; `app.ts` bebas-timer — **membalik sebagian
> ADR-0024**): per source enable+cadence → checker terdaftar (`registerSchedulerSource`) enqueue kandidat;
> governor drain antrean durable (`SchedulerQueueItem`, `specId @unique` idempoten) di bawah
> `cap=maxConcurrent` (pane hidup dibaca asinkron dari tmux), urut prioritas, tahan saat cap penuh; **Pause**
> blokir drain ≤1 tick. Peluncuran lewat `startSpecSession` (jalur bersama Start manual); `flow` diturunkan
> `flowForSource(spec.source)` server-side. **Opt-in per project:** `PATCH /api/projects/:id { schedulerOptIn }`
> (lokal — tak masuk `FIELDS` sync). Semua knob & state **LOCAL per-instance** (tak disync).
>
> **Gerbang bersama (SPEC-1108 / ADR-0161):** check→spawn diserialkan satu proses di
> session-admission; startSpecSession tetap pintu backlog manual/scheduler/lead. Cap dan
> load berlaku meski otomasi mati. Penolakan sementara menyimpan note pada item antrean
> spec/cron yang sudah ada dan membiarkannya queued untuk tick berikutnya. Otomasi tidak
> mengirim force. Snapshot status mengekspos load yang tidak tersedia secara eksplisit.
>
> **Source-checker konkret pertama (SPEC-295):** `backlog` — saat cadence backlog jatuh-tempo, meng-enqueue
> semua `Spec` belum-mulai (`baseSha===null`) dari project `schedulerOptIn` urut prioritas `tinggi→sedang→rendah`
> (queue item `source:"backlog"`, idempoten via `specId @unique`). Project non-opt-in tak tersentuh.
> Terdaftar di `server.ts` (`registerBacklogSource()`) sebelum `startScheduler()`.
>
> **Source-checker konkret kedua (SPEC-297):** `triase` — saat cadence triase jatuh-tempo, untuk tiap `Ticket`
> eligible (`status:"new"` ∧ `category ∈ {bug,fitur}` ∧ `specId=null` ∧ project `schedulerOptIn`) memakai ulang
> `acceptTicket` (`services/ticket-accept.ts`, pemetaan kategori→source SPEC-291: bug→`qa`, fitur→`brief`) → Spec
> prioritas `sedang`, lalu enqueue (queue item `source:"triase"`). Kategori `pertanyaan`/`lainnya` **tak pernah**
> auto-accept (tetap manual). Idempoten (tiket accepted/rejected/ber-specId tersaring di query); banyak tiket satu
> window, satu tiket = satu backlog. Terdaftar di `server.ts` (`registerTriaseSource()`) sebelum `startScheduler()`.
>
> **Autonomy + akhir sesi (SPEC-298, daun #5):** governor menyuntik **klausa prompt per mode** dari
> `scheduler.autonomy` saat meluncurkan sesi — `full-control` = tembus sampai `done` tanpa checkpoint
> review/approval, tetapi keputusan ambigu **tetap ditanyakan** (ADR-0167: lead bila aktif, selain itu manusia); `butuh-keputusan` = berhenti di titik keputusan (marker SPEC-184 → `Notification`
> `decision`, sesi tetap **memegang slot**). `engine.tick` (sebelum drain) menjalankan **rekonsiliasi akhir sesi**
> (`services/scheduler/reconcile.ts`) + `scanDecisions`: item `launched` yang mencapai `done` → `Notification`
> `done` + `SessionResult` ringkasan (diff review diturunkan `GET /api/specs/:id/review`, `baseSha..headSha`),
> **tanpa auto-merge** (merge tetap manual lewat git graph, ADR-0031); sesi mati sebelum `done` (gagal/limit) →
> `Notification` **`fail`** (tipe baru) + `markFailed(note)`, **tanpa retry**. Item `done`/`failed` tampil di
> `GET /api/scheduler/state.queue`; ringkasan di `GET /api/session-results`.
>
> **SPEC-523 · ADR-0107 ·** ketiga daftar antrean (antrean/selesai/gagal) tak lagi diturunkan dari
> `state.queue` dengan `filter()` di klien: masing-masing memuat halamannya sendiri lewat
> `GET /api/scheduler/queue?status=…&page&limit` dan memakai `Pager` design system. Hitungan judulnya
> datang dari `state.queueCounts`.
>
> ### Cronjob per project (SPEC-646 · [ADR-0112](../adr/0112-cronjob-per-project-scheduler.md))
>
> Jadwal jam tertentu (HH:MM) yang ditunda ADR-0072, di atas engine yang SAMA — tanpa timer kedua.
> Capability (ADR-0191, membalik "COOKIE_ONLY" ADR-0112): `scheduler:read` (GET) / `scheduler:write`
> (lainnya) — BUKAN `settings:*`. Sebuah cron adalah `POST /terminal/sessions` yang DITUNDA, jadi agent
> token juga wajib `sessions:spawn` untuk `POST /crons`, `POST /crons/:id/run`, dan `PATCH` yang
> menyentuh `prompt`/`agent`/`model`/`effort`/`expr` atau `enabled:true` → 403
> `{ need: "sessions:spawn", reason: "cron-executes" }` (ditegakkan di handler; cookie tak dinilai).
>
> | Method | Path | Keterangan |
> |---|---|---|
> | GET | `/api/scheduler/crons?projectId=&page=&limit=` | `Paginated<SchedulerCronView>` (ADR-0107) |
> | POST | `/api/scheduler/crons` | `{project,name,expr,prompt,agent?,model?,effort?,enabled?}` → **201**; **400** expr tak sah, **404** project. `enabled` default **false** |
> | PATCH | `/api/scheduler/crons/:id` | partial; `expr` berubah (atau `nextRunAt` kosong) → `nextRunAt` dihitung ulang. `agent`/`model`/`effort` `null` = kembali ke warisan |
> | DELETE | `/api/scheduler/crons/:id` | **204**; riwayat run ikut terhapus (tak ada FK) |
> | POST | `/api/scheduler/crons/:id/run` | uji coba → baris run `manual`; **409** saat scheduler mati/dijeda atau sudah ada run `queued` |
> | GET | `/api/scheduler/crons/:id/runs?page=&limit=` | `Paginated<SchedulerCronRunView>`, urut `dueAt` turun |
> | GET | `/api/scheduler/reports?projectId=&cronId=&page=&limit=` | `Paginated<CronReportView>` (ADR-0222), urut `dueAt` turun, **tanpa** `body`. Cron tak dikenal → **200** kosong (cron milik mesin lain tak ada di DB ini) |
> | GET | `/api/scheduler/reports/latest?projectId=&cronId=` | `CronReportDetail` (dengan `body` markdown + `filename`); **404** bila belum ada |
> | GET | `/api/scheduler/reports/:id` | `CronReportDetail`; **404** bila tak ada. Laporan ditulis hook `Stop` sesi `cron-*`, tersync (`cronReport`), retensi 90/cron |
>
> `expr` divalidasi lewat `parseCron` — parser yang SAMA yang menghitung jadwalnya, jadi expr yang
> diterima pasti punya jatuh tempo. "Jalankan sekarang" **tidak** men-spawn sesi: ia membuat baris
> `SchedulerCronRun` ber-`manual:true`, dan tick berikutnya (≤10 dtk) yang meluncurkannya lewat
> governor — satu-satunya cara ia tetap tunduk cap, Pause, dan master switch tanpa menyalin gerbangnya.
>
> **Panel Scheduler (SPEC-299, daun #6):** screen mandiri `SchedulerScreen.tsx` + nav item `ds/shell.tsx`
> (`key:"scheduler"`), **murni konsumen read-only** — tak menambah endpoint/skema/ADR. Sejak SPEC-908/ADR-0145 ia
> **berlangganan** topik `schedulerState` (2 dtk) dan `schedulerQueue` per seksi (3 dtk) di
> `/api/events/ws`, bukan lagi self-poll `GET /api/scheduler/state` 5 dtk; endpoint HTTP-nya tetap
> ada sebagai muat awal + fallback. Yang dirender: status per source (enable/last-run/next-run),
> antrean (`status:"queued"`), sesi berjalan (`state.sessions`, indikator `decision`=menunggu keputusan),
> selesai (`status:"done"`, tombol **Buka review** deep-link `/backlog/<id>` (ADR-0160) → diff/ringkasan di Review yang ada),
> gagal (`status:"failed"` + `note` alasan). Panel setelan menulis semua knob via `PUT /api/scheduler/config`
> (enable+cadence per source, cap, autonomy, ambang errors); **rem darurat** Pause (`{paused:true}`) / Stop
> (`{enabled:false}`) via endpoint yang sama; **opt-in per project** (pola helpEnabled) via `PATCH
> /api/projects/:id { schedulerOptIn }`. Judul spec di baris antrean/sesi di-resolve dari daftar backlog klien.
>
> **Pembatalan antrean (SPEC-522 · [ADR-0106](../adr/0106-batalkan-antrean-scheduler.md)):** `status`
> mendapat nilai kelima **`canceled`** (kolom `String` → **tanpa migration**), dan barisnya adalah
> **tombstone**: `enqueue()` memakai `upsert` ber-`update:{}`, jadi checker `backlog` tak bisa
> menghidupkannya lagi — menghapus barisnya justru akan membuat pembatalan membatalkan dirinya sendiri
> dalam ≤1 cadence (spec-nya masih cocok `UNSTARTED_SPEC_WHERE`). Kedua transisi **CAS** (`updateMany`
> ber-`where` status), bukan baca-lalu-tulis: di antara dua pernyataan itu governor bisa meluncurkan
> barisnya, dan kendala "item bersesi aktif tak dibunuh diam-diam" akan jadi sekadar niat baik. Alasan
> penolakan disusun **sesudah** CAS gagal. Capability **turunan peta yang sudah ada** (`scheduler` →
> `settings` menurut method) — tak ada baris peta baru. Governor mendapat **dua gerbang**: `isQueued`
> dibaca ulang dari DB di puncak badan loop `drain` (snapshot `queued()` bisa berumur puluhan detik
> karena tiap spawn hitungan detik; ditaruh paling atas supaya gerbang SPEC-431 & cabang `isLive` tak
> menimpa baris `canceled`) dan `markLaunched` yang jadi CAS (sisa jendela = durasi satu spawn). Sesi
> yang telanjur lahir **tidak dibunuh** — id-nya dicatat di `note` dan slot tetap terpakai. UI: tombol
> **Batalkan** per baris antrean (tanpa konfirmasi — reversibel) + seksi **Dibatalkan** ber-tombol
> **Antre lagi**.

## hanoman-lead (SPEC-409 · ADR-0091) — LOCAL per-instance
```
# Semua HTTP. TAK ADA kanal WebSocket baru: sejak SPEC-908/ADR-0145 panel lead disegarkan lewat
# topik langganan `lead` di kanal `/events/ws` yang sudah ada (ADR-0039 diamandemen pada bentuk
# frame, bukan pada jumlah kanal). HTTP di bawah tetap jalur muat awal + fallback. Default MATI.
# Capability agent-token: domain `lead`, dipetakan MENURUT METHOD (baca → lead:read, tulis → lead:write).
GET  /api/lead/config      -> Lead (zLead: enabled, paused, pausedProjects[], everyMin, maxAutoAnswers,
#                                    flowTtlMin, requireGreenBeforeIntegrate (tak lagi melonggarkan jalur lead),
#                                    deliverTimeoutSec, approvalTtlMin, rotateAfterEvents,
#                                    projects{<id>: {authority{<aksi>: auto|ask|off}, targetBranch, verifyCommand,
#                                                    quotaStopPct, rampStep, rampProbeMin, failStreak, answerSlaSec}},
#                                    engine{enabled,agent,model,effort})
#                          # ADR-0228 · timeoutSec/maxConcurrent/queueWaitSec DICABUT (baris lama tetap ter-parse)
PUT  /api/lead/config      { Lead } -> Lead          # ganti blok penuh (pola PUT /scheduler/config). Pause = { paused:true }. 400 invalid.
GET  /api/lead/status      -> { config, projects:[{projectId,name,optIn,paused,decisions24h,openSessions}],
#                               queue: SchedulerQueueItem[], deciding:[sessionId], queued:[sessionId],
#                               waiting:[sessionId], lastPulseAt, gate:{inFlight,queued,capacity=ASK_POOL},
#                               inbox: LeadEventView[], approvals: LeadApprovalView[],
#                               sessions: LeadSessionView[] }   # ADR-0228 · tiga terakhir default [] untuk klien lama
# ADR-0228 · SESI LEAD — inbox, izin, pane per proyek
GET  /api/lead/inbox?projectId&status&page&limit -> Paginated<LeadEventView>
#    LeadEventView: { id, projectId, kind: ask|session-ended|pulse|human|rejected|integrate-failed,
#                     status: open|delivered|done|late|human, priority, question, specId, sessionId,
#                     deadlineAt, deliveredAt, createdAt, decisionId }
POST /api/lead/inbox/:id/take        -> { ok:true }   # manusia mengambil event; 409 bila sudah tertutup
GET  /api/lead/approvals?projectId&status&page&limit -> Paginated<LeadApprovalView>
#    LeadApprovalView: { id, eventId, projectId, action, target, reason, evidence[], gateReport[],
#                        status: pending|approved|rejected|expired, decidedBy, decidedAt, note, createdAt }
POST /api/lead/approvals/:id/decide { approve: boolean, note? } -> LeadApprovalView
#                          # capability `lead:approve` (danger, TAK diimplikasikan lead:write) · 400 bentuk · 409 sudah diputuskan
POST /api/lead/sessions/:projectId/start  -> { id, started }   # 409 lead tak aktif/belum bind/backoff · 500 gagal lahir
POST /api/lead/sessions/:projectId/stop   -> { stopped }
POST /api/lead/sessions/:projectId/rotate -> { id, started }
# Permukaan PANE LEAD — token HMAC per sesi (x-hanoman-session + Bearer HANOMAN_EVENT_TOKEN), COOKIE_ONLY
GET  /api/lead-pane/brief  -> { text, data:{ budget{n,reasons[],tripped}, live[], ready[], inbox[], approvals[] } }
POST /api/lead-pane/act    { eventId, verdict: zLeadVerdict, evidence?[] }
#                          -> { outcome: lolos|butuh-izin|ditolak, code?, detail, approvalId? }
#                             401 token · 403 bukan pane lead · 404 pane mati · 400 bentuk
GET  /api/lead/decisions?projectId&specId&sessionId&flowId&status&page&limit (juga take&skip)
#                        -> Paginated<LeadDecisionView>   # { items, total, page, pageSize }
#    SPEC-523 · ADR-0107 · `page`/`limit` ADITIF; `take`/`skip` lama tetap diterima. Bila keduanya
#    dikirim, `page`/`limit` MENANG. `total` menghormati penyaring, bukan seluruh tabel.
#    LeadDecisionView: { id, projectId, specId, sessionId, gate, kind, question, answer, reason, refs[],
#                        confidence, action, choice, choiceIndex, options[], missing[],
#                        choices[{index,option}], select{mode,min,max}|null, flowId, step,
#                        status, weighty, supersededById, createdAt }   # answer/reason PENUH di sini (SPEC-480)
#    `?flowId=` = SATU rantai, urut NAIK (SPEC-485); tanpa itu daftar umum terbaru-dulu (AC-24).
POST /api/lead/decisions   { projectId, specId?, sessionId?, question, options?[], context?,
#                            select?{mode:"single"|"multi", min, max|null}, chain?, flowId? }   # SPEC-485
#                          -> 201 { id, decision, reason, refs[], confidence, action,
#                                   choice: { index (1-basis), option } | null, choices[{index,option}],
#                                   missing: string[], flowId, flowStatus }   # PINTU #1
#                             409 lead tak aktif / project tak opt-in · 409 flowId sudah tertutup (SPEC-485)
#                             404 project · 504 sesi lead tak menjawab dalam `answerSlaSec` / gagal (AC-4, ADR-0228)
#                             400 bentuk `select` mustahil dipenuhi daftar opsi yang dikirim (SPEC-485)
#                             (503 "gerbang penuh" SPEC-479 DICABUT — ADR-0228)
POST /api/lead/decisions/:id/override { answer, reason?, choices?[] } -> { old, next, delivered }
POST /api/lead/decisions/:id/cancel                       -> LeadDecisionView
# SPEC-485 · ADR-0102 · RANTAI keputusan
GET  /api/lead/flows?projectId&status&page&limit (juga take&skip) -> Paginated<LeadFlowView>   # SPEC-523
#    LeadFlowView: { id, projectId, specId, sessionId, gate, status, title, steps, closeReason,
#                    openedAt, closedAt, expiresAt }   # status: menunggu|sebagian|selesai|dibatalkan
POST /api/lead/flows/:id/submit -> LeadFlowView   # 409 bila tak ada / sudah tertutup
POST /api/lead/flows/:id/cancel -> LeadFlowView   # idem; closeReason = "operator"
```
> **Tiga pintu, satu otak** (`services/lead/decide.ts`) — urutan wajibnya bukti → putusan → saring
> rujukan → gerbang tindakan → **TULIS JEJAK** → notifikasi. Jejak ditulis SEBELUM jawaban dikirim ke
> peminta (AC-2), dan itulah alasan tak ada jalur kedua.
>
> **ADR-0228 · otak = sesi lead.** `DecideDeps.think` = `thinkViaSession`: prompt `leadPrompt` menjadi
> `LeadEvent` di inbox, kurir (`lead/courier.ts`) menulis batch ke `$HANOMAN_HOME/lead-batches/<proyek>/`
> dan mengetik satu baris penunjuk ke pane `lead-<proyek>` saat diam (hook Stop) dan manusia tak
> mengetik 120 dtk; pane memeriksa lewat `/lead-pane/brief` lalu menjawab lewat `/lead-pane/act`.
> Pintu #1/#2 MENUNGGU jawaban (tenggat `answerSlaSec`); pintu #3 membuka event **tanpa penunggu**
> (`lead/post.ts`) yang dieksekusi saat `act` lolos atau izinnya disetujui. Setiap `act` lewat
> `lead/guard.ts` (allowlist → aturan objektif → wewenang per proyek; teks sensitif → izin) dan
> `lead/budget.ts` (jatah = min(slot, host, kuota < `quotaStopPct`, ramp); pemutus beruntun menjeda
> proyek). Tindakan `butuh-izin` menjadi `LeadApproval` (UI + Telegram `tgla:<id>:approve|deny`).
>
> **Pintu #1 — kontrak eksplisit** (`POST /api/lead/decisions`), dipakai sesi internal **dan** agen
> eksternal ber-`AgentToken`. Ia **endpoint TULIS**: capability `lead:read` tak pernah cukup (403
> `{need:"lead:write"}`). `capabilityForRoute` memetakan prefix `lead` menurut method — bukan
> memetakan prefix ke izin baca lalu menambah endpoint tulis di bawahnya (kelas bug SPEC-405).
>
> **Balasannya terbaca mesin** (SPEC-480 · ADR-0098): saat `options` dikirim, `choice` memuat opsi
> yang dipilih **sebagai field** — divalidasi server terhadap daftar yang dikirim peminta, dan
> pilihan di luar daftar **ditolak** (`choice: null`, alasannya dicatat di jejak, operator
> dinotifikasi). `missing` berisi apa yang kurang bila lead menyatakan konteksnya tak cukup untuk
> memutuskan; terisi ⇒ `confidence: "ragu"`. **`decision`/`reason` di balasan ini TERPANGKAS**
> (≤ 240 / ≤ 480 karakter, dipotong di batas kalimat) — prosa penuhnya ada di jejak, lewat
> `GET /api/lead/decisions`. Pemanggil lama yang hanya membaca `decision` tetap menerima kalimat
> yang bermakna: itu kompatibilitas mundur yang disengaja.
>
> **Pilihan JAMAK & rantai** (SPEC-485 · ADR-0102). `select` menyatakan bentuk pilihannya; default
> `{mode:"single",min:0,max:null}` = perilaku sebelum ADR ini, jadi permintaan lama tak berubah satu
> bit pun. Validasinya **dua lapis dan keduanya di server**: bentuk yang mustahil dipenuhi ditolak
> **400** di pintu masuk (`multi` tanpa `options`, `min > max`, `max`/`min` melebihi jumlah opsi),
> sementara jumlah pilihan lead di luar `min`/`max` **membatalkan seluruh pilihan** — bukan
> memangkasnya: memilih 3 dari maksimum 2 adalah pertanda lead salah membaca soal, dan mengambil dua
> di antaranya secara sewenang-wenang persis tebakan yang ADR-0098 hapus. `choices` adalah bentuk
> yang berlaku (**selalu daftar**); `choice` tinggal `choices[0]`, dan baris pra-migrasi diturunkan
> balik saat dibaca. **`chain: true`** membiarkan alurnya terbuka untuk pertanyaan lanjutan;
> `flowId` melanjutkannya, dan alur yang sudah di-submit menolak dengan **409**. Alur yang
> ditinggalkan ditutup penyapu (`Setting.lead.flowTtlMin`, default 60 menit) yang menumpang tick
> lead — tanpa timer baru (ADR-0024 utuh).
>
> **Pintu #2 — deteksi otomatis.** Sejak SPEC-909/[ADR-0146](../adr/0146-lead-dipicu-event-hook.md)
> ia punya endpoint: **`POST /api/session-events`** (lihat §Event hook sesi di atas), dipanggil hook
> sesi. Sebelumnya "tanpa endpoint" — lead memindai sesi hidup ber-marker terisi tiap 5 detik,
> `capture-pane`, lalu MENYIMPULKAN pertanyaannya; kini pertanyaan & opsinya datang TERSTRUKTUR dari
> payload tool `AskUserQuestion` (codex: `last_assistant_message` dari hook `Stop`). Yang tak
> berubah: jawabannya tetap **diketik ke pane** (`pty.sendToPane`, dipotong `goalChunks` — burst
> ≥1024 char jadi `[Pasted Content]` secara senyap, ADR-0085); pane MATI tak pernah dijawab; giliran
> **codex** yang sebenarnya selesai wajar (ADR-0074) juga tidak; batasnya `maxAutoAnswers` jawaban
> berturut-turut untuk **pertanyaan yang sama** → sesudah itu lead menyerahkan pertanyaan itu ke
> operator & menotifikasi (ADR-0223; pertanyaan berbeda tak dihitung). Tanya yang tiba selagi sesi
> dikerjakan **mengantre urut kedatangan** (maks 8/sesi), dan lead hanya memutuskan/mengetik bila
> dialog di pane memang pertanyaan payload itu — dialog milik tanya lain membuat tanya berikutnya di
> antrean didahulukan (ADR-0223). Event yang ditolak batas laju (429) kini tercatat di log server.
>
> **Pintu #3 — denyut proaktif** (`setInterval` in-process, cermin engine scheduler — tanpa queue/
> worker/cron, ADR-0024 utuh): **memilih paling banyak N backlog** siap-kerja (N = jatah server,
> ADR-0228; hanya pilihan lead yang lolos guard yang diantrekan ke antrean & governor yang sudah
> ada), mendeteksi dua sesi yang menyentuh area kerja sama (diff worktree lewat `specReview`),
> menindaklanjuti sesi yang berakhir dengan kode keluar ≠ 0 atau plan bersisa `- [ ]`, dan
> memutuskan nasib sesi yang SELESAI (integrasi ke `targetBranch` dengan `verifyCommand` yang
> dijalankan server, lanjutkan, hentikan, biarkan). Integrasi yang gagal → event `integrate-failed`.
>
> **Permukaan tindakan lead adalah allowlist tertutup** (`shared/src/lead.ts`, konstanta modul —
> bukan konfigurasi): deploy, perintah/konsol VPS, data produksi, dan penghapusan apa pun TERKUNCI
> dan ditegakkan **di server** (`services/lead/apply.ts`), bukan lewat hook penolak perintah pada
> sesi pekerja — ADR-0037 tetap utuh. Menghentikan sesi memakai `killSession()` langsung sehingga
> **worktree-nya dibiarkan utuh** (berbeda dari `DELETE /api/terminal/sessions/:id`).
>
> **[DICABUT · ADR-0228]** paragraf di bawah ini sejarah: `lead/gate.ts`, `maxConcurrent`,
> `queueWaitSec`, dan 503 sudah tak ada. Yang tersisa kolam pekerja tanya `ASK_POOL` (8) di
> `lead/ask.ts` beserta ember token per sesi & global; antreannya kini inbox sesi lead (DB).
>
> **Gerbang konkurensi** (SPEC-479 · QA, `services/lead/gate.ts`): ketiga pintu berbagi SATU gerbang
> penerimaan **FIFO** berkapasitas `maxConcurrent` (default 2), dipasang di choke point yang sudah
> tunggal — `decide()` — bukan disalin ke tiap pintu. Sebelumnya batas itu tak pernah dinyatakan di
> mana pun, jadi ia jatuh ke bentuk kode masing-masing pintu: **1** di pintu deteksi (`for`+`await`,
> terukur `maxInFlight = 1` dengan tangga tunggu linier untuk 6 sesi) dan **tak hingga** di pintu
> kontrak (Fastify konkuren, terukur 12 permintaan → 12 proses `claude -p`). FIFO bukan gaya: urutan
> `tmux list-panes -a` stabil, jadi gerbang "siapa cepat" melaparkan ekor daftar persis seperti loop
> serial yang digantikannya. Slot yang tak didapat dalam `queueWaitSec` (default 120) → penolakan
> **eksplisit yang bisa diulang**: `503 { retryable:true }` + `Retry-After` di pintu kontrak, lewati-
> dan-coba-lagi di pintu deteksi & denyut. **SPEC-909:** loop `for`+`await` pintu deteksi sudah tak
> ada — batasnya kini kolam pekerja di `lead/ask.ts` dengan angka yang SAMA (`maxConcurrent`; ADR-0228: `ASK_POOL`), plus
> ember token per sesi (5 @ 1/10 dtk) & global (20 @ 2/dtk) di depan gerbang itu. Penuh **bukan** kegagalan lead — ia tak menulis baris
> jejak dan tak menambah penghitung `maxAutoAnswers`, sebab pagar itu (SPEC-472) dibuat untuk sebab
> yang tak hilang dengan mengulang sementara penuh hilang begitu slot bebas.
>
> **Opt-in per project:** `PATCH /api/projects/:id { leadOptIn }` (lokal — tak masuk `FIELDS` sync).
> **Panel Lead** (`LeadScreen.tsx` + nav `key:"lead"`) self-poll `GET /api/lead/status` +
> `GET /api/lead/decisions` (5 dtk, pola SchedulerScreen): jejak (pertanyaan → jawaban → alasan →
> rujukan), sesi menunggu vs **sedang diputuskan** vs **antre** (SPEC-479 — ketiganya terlihat sama
> di pane, hanya yang pertama butuh manusia), Pause global & per project, Timpa & Batalkan.
> ADR-0228 menambah: **Menunggu izinmu** (Setujui/Tolak + catatan), **Inbox sesi lead** (Ambil alih),
> **Sesi lead** per project (Buka terminal/Mulai/Rotasi/Hentikan), dan **Wewenang & jatah** per
> project. MCP: `hanoman_lead_inbox[_take]`, `hanoman_lead_approvals_list`,
> `hanoman_lead_approval_decide` (danger, `lead:approve`), `hanoman_lead_session_{start,stop,rotate}`
> (danger); `/lead-pane/*` sengaja tak dibungkus (UNWRAPPED beralasan).

## Custom agent (SPEC-450 · ADR-0094)
```
# Katalog persona yang dipakai SETIAP sesi baru. Capability agent-token: domain `agents`,
# dipetakan MENURUT METHOD (baca → agents:read, tulis → agents:write) — bukan per prefix,
# karena menulis definisi agen mengubah apa yang dilihat semua sesi berikutnya (kelas bug SPEC-405).
# SPEC-881 · ADR-0136 · setiap CustomAgentView membawa dua field TURUNAN (dihitung di lapis
# response, BUKAN kolom — kolom baru menyeberang changefeed dan hub versi lama menolak seluruh
# push yang membawanya, kelas SPEC-880):
#   builtin       : true bila baris GLOBAL dan namanya dikenal BUILTIN_AGENTS
#   builtinEdited : true bila isi baris tak lagi cocok sidik jari yang terakhir ditulis seed DI
#                   MESIN INI (stempel hidup di Setting.data, lokal, tak disync). Sidik jari yang
#                   tak tercatat dibaca sebagai "disunting" — menandai berlebih lebih baik daripada
#                   menjanjikan "asli bawaan" untuk isi yang tak bisa dibuktikan.
GET    /api/custom-agents[?runtime=claude|codex|antigravity] -> CustomAgentView[] # agen GLOBAL saja
GET    /api/custom-agents?projectId=<id>[&runtime=claude|codex|antigravity] -> CustomAgentView[] # himpunan EFEKTIF,
#                                            baris global bertanda `inherited: true`; nama yang ditimpa
#                                            project muncul SEKALI (versi project yang menang)
#      runtime opsional menurunkan `available`/`availabilityReason`; tidak menyaring baris supaya
#      operator tetap dapat memperbaiki atau menghidupkan/mematikan definisi yang unavailable.
#      `selectionReason` menjelaskan availability; smart berarti delegasi sesuai pekerjaan terkini.
GET    /api/custom-agents/catalog[?projectId=<id>] -> AgentCatalogView
#      { tools: {id,label,group:"shortcut"|"builtin"|"mcp"}[], models: {id,label,runtime}[],
#        runtimes: {id,label}[] }   # SPEC-484 · ADR-0101 · sumber daftar untuk form.
#      tools = pintasan `*` + DEFAULT_AGENT_TOOLS + satu entri `mcp__<server>__*` per server MCP
#      yang ditemukan di ~/.claude.json (global + projects[<repoDir>]), <repoDir>/.mcp.json, dan
#      ~/.codex/config.toml — semuanya GAGAL-TERBUKA (berkas hilang/rusak → sumber dilewati).
#      Daftar MENTION sengaja TIDAK di sini: ia sudah hidup di `GET /custom-agents?projectId=`
#      lengkap dengan aturan project-menimpa-global.
POST   /api/custom-agents { projectId?, name, description, instructions, tools?, model?, mentions?, runtime?,
#                            activation?, effort?, workspacePolicy?, maxTurns?, timeoutSeconds?, enabled? }
#      -> 201 CustomAgentView
#         400 slug nama tak sah · projectId tak ada · mention tak dikenal { unknown: string[] }
#         400 tool tak dikenal { unknownTools: string[] } · `*` bercampur nama lain
#         400 model tak dikenal untuk runtime-nya { model, runtime } · runtime di luar {claude,codex,antigravity}
#         400 effort tak didukung pasangan efektif { effort, model, runtime }
#         409 nama sudah dipakai di scope itu · mention membentuk siklus { scope, cycle: string[] }
PATCH  /api/custom-agents/:id { description?, instructions?, tools?, model?, mentions?, runtime?,
#                               activation?, effort?, workspacePolicy?, maxTurns?, timeoutSeconds?, enabled? }
#      -> 200 CustomAgentView · 400 (termasuk upaya mengubah `name`/`projectId`) · 404 · 409 siklus
DELETE /api/custom-agents/:id -> 204     # mencabut nama itu dari `mentions` agen lain (tanpa rujukan yatim)

# SPEC-950 · ADR-0159 · COOKIE_ONLY admin: excerpt bisa memuat detail internal dan disposition
# adalah putusan manusia, bukan capability agent.
GET    /api/custom-agents/metrics?projectId=&from=&to=
#      -> { agents: AgentMetricView[], variants: AgentMetricVariantView[], recent: AgentInvocationView[], samples: AgentInvocationView[], telemetry }
#      recent maksimal 100. variants dipisah agentName/runtime/model/definitionHash (nullable historis).
#      samples max 2 per-agent per kelompok pending/dinilai/rework, deduplikasi id.
#      MetricView membawa evaluatedCount dan rework {required,notRequired,unknown}; agregat lama tetap.
#      telemetry: state unobserved|observed, lastEventAt nullable, incompleteCount,
#        relay {state:unobserved|ready|degraded, checkedAt,lastDeliveryAt,lastIssueAt,
#               retryPending,retryAttempts,droppedEvents}; waktu berupa string ISO atau null.
#      relay adalah keadaan transport server sejak boot, bukan jaminan seluruh hook runtime sehat.
PATCH  /api/custom-agents/invocations/:id { disposition, note?, reworkRequired? }
#      disposition = accepted|partial|rejected|false-positive · note null/≤500 · 404 bila tak ada
#      reworkRequired true|false|null; absen mempertahankan nilai lama, null menghapus penilaian.
#      InvocationView membawa definitionHash nullable dan reworkRequired nullable.
```
> **`id` deterministik `"<projectId|global>:<name>"`** (titik dua sah di segmen path RFC 3986) dan
> **`name` immutable** — baris ini menyeberang changefeed yang tak punya operasi hapus; rename yang
> mengubah id akan meninggalkan baris yatim di setiap mesin lain (ADR-0094).
>
> **Materialisasi Claude/Codex native memakai berkas temp di luar worktree.** Sesi **claude**
> lahir dengan `--agents "$(cat <file>)"` (mekanisme native; JSON di berkas tmpdir seperti prompt
> SPEC-223, karena tmux membatasi SATU command ±16 KB). Sesi **codex** menerima
> `agents.enabled=true` + satu `agents."name".config_file` TOML temp per child. Prompt parent kedua
> runtime hanya membawa nama/deskripsi/klausa delegasi, bukan full instructions. Semua string TOML
> (berkas dan nilai `-c`) ditulis `tomlBasicString` (TOML 1.0), bukan `JSON.stringify`: kontrol
> U+0000–U+001F dan U+007F di-escape, surrogate tunggal diganti U+FFFD — instruksi agen fase membawa
> teks pengguna, dan DEL mentah membuat codex gagal mem-parse berkas.
> Codex native agent memerlukan client terdeteksi `>=0.151.0`; selain itu Hanoman memperingatkan,
> tidak memasang registry, dan tidak menghidupkan kembali roster inline. Probe mengikuti konteks
> eksekusi sesi (host atau image Podman), berjalan sesudah config DB dimuat, refresh langsung saat
> `HANOMAN_CODEX_BIN` berubah, dan refresh berkala lima menit untuk upgrade in-place.
> Antigravity memakai registry `.agents/agents` worktree yang excluded Git dan hash/inode-owned;
> discovery/invoke/follow-up native terverifikasi, dengan cleanup preserving operator (ADR-0221).
> Ketiganya dirakit di titik cekik `createSession` lewat `registerCustomAgentSource`, jadi tak ada
> route yang perlu diubah dan tak ada yang bisa lupa memasangnya.
>
> **Execution profile (SPEC-950):** `activation` = `always|smart`; `workspacePolicy` =
> `inherit|read-only|isolated-worktree`; `maxTurns` 1–200; `timeoutSeconds` 30–3600. Kombinasi
> isolated dengan runtime selain Claude ditolak. `available`/`availabilityReason` pada view adalah
> turunan. Effort berasal dari katalog runtime/model (bukan teks bebas); kombinasi warisan memakai
> irisan aman. Read-only dipagari validator + hook `PreToolUse`; parent sandbox hanya defense in
> depth. Di Podman, config/hook temp di-mount `ro`, sedangkan spool event per sesi saja yang `rw`;
> root spool berada di `<HANOMAN_HOME>/session-events`, bukan tmpdir bersama antar-instalasi;
> hook memublikasikan `.json` lewat rename atomik. Worker me-replay ke endpoint event bertoken yang
> sama; `429`/5xx/exception dipertahankan untuk retry, payload invalid dan 4xx permanen dibuang.
> Replay membawa header `Host` = host control pertama (`HANOMAN_CONTROL_ORIGINS`) bila gerbang
> ingress menyala — kembaran `HANOMAN_EVENT_HOST` jalur curl dan `defaultHost` dispatcher relay hub.
> Tanpanya `inject` membawa `localhost:80`, `classifyIngress` menjawab 404, dan setiap event spool
> terbuang: sejak spool jadi jalur tunggal (2026-08-31) sampai perbaikan ini, instance ber-origin
> terpisah tak punya satu pun `AgentInvocation` dan pertanyaan sesi tak pernah sampai ke lead.
> 4xx yang dibuang kini dicatat satu baris `console.warn` per drain (bukan per event).
>
> Metrics nullable tidak diubah menjadi nol. Operational precision = `(accepted+partial) / semua
> disposition non-pending`; bila belum ada disposition hasilnya null. Eval recall dari fixture
> adalah ukuran terpisah dan tidak digabung menjadi quality score.
>
> **Anti-loop tiga lapis**, dan yang menjamin adalah dua lapis pertama: (1) graf mention wajib
> **asiklik** — divalidasi atas scope global **dan setiap project** (agen project bisa menimpa nama
> global, jadi `g→h` yang aman secara global bisa jadi `g→h(project)→g`); (2) alat delegasi (`Task`)
> **diturunkan dari `mentions`, bukan dari ketikan operator** — agen daun tak punya alat memanggil
> siapa pun, dan `Task` yang diketik operator **dicabut**; (3) anggaran hop `MENTION_MAX_HOPS = 3`
> di prosa instruksi. `DEFAULT_AGENT_TOOLS` & `MENTION_MAX_HOPS` adalah **konstanta modul, bukan
> konfigurasi** (pola `LEAD_ACTIONS`).
>
> **Verifikasi wajib menanyai agen apa yang benar-benar ia miliki, bukan exit code:** `--agents`
> ber-JSON rusak keluar **exit 0 dengan nol agen tanpa satu pun pesan**, dan nama tool tak dikenal
> dibuang senyap.
>
> **Validasi katalog KERAS, tapi hanya atas field yang ADA di payload** (SPEC-484 · ADR-0101
> keputusan 5). Nilai di luar katalog ditolak `400` yang **menyebut nilainya**; `PATCH { enabled }`
> pada baris warisan ber-`model`/`tools` asing **tetap 200**, sebab field itu tak ada di payload —
> tanpa klausa ini gerbangnya mengunci saklar aktif/nonaktif setiap baris lama. Satu pengecualian
> yang justru menegakkannya: `model` divalidasi **juga** saat hanya `runtime` yang berubah, memakai
> **runtime efektif** (`payload.runtime` bila ada, selain itu nilai baris) — `?? null` membuat setiap
> `PATCH { model }` pada agen codex divalidasi terhadap gabungan katalog dan lolos untuk model claude.
>
> **`runtime` adalah PENYARING**, bukan pemilih proses: ia menyaring apa yang masuk roster sesi.
> `null` = ikut sesi induk (dipakai **kedua** mesin), jadi baris yang lahir sebelum SPEC-484
> berperilaku persis seperti sebelumnya. Penyaringnya di `agentDefsFor(projectId, agent)`, dan
> `agent` yang dipakai wajib **agen sesi yang sebenarnya** (`agentForDefs` di `createSession`),
> bukan `Setting.agent` — sesi bisa lahir dengan override per-request (kelas bug SPEC-377).

## Telegram gateway (SPEC-476 · ADR-0096)

```text
GET    /api/telegram/status
GET    /api/telegram/chats/:chatId/context
PATCH  /api/telegram/chats/:chatId/context { activeProjectId?, activeSessionId?, personalityAgentId?, summary? }
POST   /api/telegram/chats/:chatId/memories { content }
DELETE /api/telegram/chats/:chatId/memories/:id
DELETE /api/telegram/chats/:chatId/memories
POST   /api/telegram/replies { chatId, updateId, kind, text, summary?, remember[]?, confirmation? }
GET    /api/telegram/audit?chatId&updateId&take&skip

POST   /api/terminal/sessions/:id/steer { text }
POST   /api/terminal/sessions/:id/interrupt
PATCH  /api/terminal/sessions/:id { name }   # rename sesi: nama kustom (maks 80 char, satu baris) di opsi tmux
                                              #   @hanoman_name → muncul sebagai `name` di GET /terminal/sessions
                                              #   dan siar `sessions`. name "" menghapusnya (respons `name: null`).
                                              #   400 body cacat · 404 sesi tak ada. Capability sessions:write;
                                              #   MCP: hanoman_session_rename (ADR-0202).
```

### Command runtime — dicegat server (SPEC-492)

Enam bentuk command di bawah **tidak pernah** sampai ke pane sesi operator: coordinator mencegatnya
di `dispatch()` lalu menjawab lewat outbox (`kind: "gateway-control"` — sengaja di luar
`TELEGRAM_REPLY_KINDS` karena `dedupeKey` outbox adalah `chat:update:kind`), dan gateway melewati
balasan progress generiknya (audit `outcome: "control"`). Alasannya: ia soal transport, bukan isi
hanoman; agen tak bisa mengubah model proses yang menjalankan dirinya sendiri; giliran agen terukur
14–95 detik; dan ia harus bekerja justru saat agennya macet. Presedennya update `callback`
konfirmasi, yang juga dicegat sebelum `dispatch`.

| Command | Arti |
|---|---|
| `/engine` | Tampilkan sumber nilai, runtime · model · effort, dan keadaan sesi operator |
| `/engine off` | `enabled:false` → kembali mewarisi default global sesi kerja |
| `/engine restart` | Tutup sesi operator; pesan berikutnya lahir dengan setelan baru |
| `/runtime claude\|codex\|antigravity` | Tukar runtime — model & effort ikut ke default agen itu |
| `/model <id>` | Tukar model (divalidasi katalog agen aktif; effort dikoersi bila codex) |
| `/effort <nilai>` | Tukar effort (divalidasi `codexEfforts(model)` / `EFFORTS`) |

Ketiganya yang menulis (`/runtime`, `/model`, `/effort`) **menyalakan `enabled` secara implisit** —
menyetel nilai lalu tak terjadi apa-apa adalah jebakan yang justru diperbaiki SPEC-492. Setelannya
**global untuk semua chat**, bukan per-chat. Nilai di luar katalog **ditolak** dengan balasan yang
menyebut daftar yang sah; setelan tersimpan tak berubah. Model milik agen seberang dijawab dengan
jalan keluarnya (`/runtime codex` dulu), bukan sekadar "tidak valid".

Yang **tidak** dilakukan: mengetik `/model`/`/effort` ke pane yang sedang hidup. ADR-0061 mencabut
matrix per-fase karena mekanisme itu tak andal, dan SPEC-487 mengukur kelasnya (ketikan ke pane yang
sedang menjalankan giliran mendarat sebagai **pesan liar**). Jalur yang dijanjikan `/engine restart`
— deterministik, dan konteks selamat lewat ringkasan + curated memory yang memang hidup di DB.

### Kredensial dari Settings (SPEC-477 · ADR-0097 · [ADR-0193](../adr/0193-kredensial-telegram-terjangkau-agen.md)) — cookie, atau agen ber-`telegram:admin`

> `telegram:admin` (akses danger) TIDAK diimplikasikan `telegram:write` maupun `settings:write` — token gateway sendiri
> tetap tak menjangkaunya. `PUT` dari agent token menolak **403** bila token gateway efektif memegang capability yang
> tak dimiliki pemanggil (`gatewayEscalation`, anti-eskalasi diri). Respons tetap tersamar (`masked`).

```text
GET    /api/telegram/settings      → { fields: [{ key, label, help?, kind, source, hasValue, masked?, value? }] }
PUT    /api/telegram/settings      { HANOMAN_TELEGRAM_BOT_TOKEN?, HANOMAN_TELEGRAM_AGENT_TOKEN?,
                                     HANOMAN_TELEGRAM_ALLOWED_USER_IDS?, HANOMAN_TELEGRAM_TARGET_CHAT_ID? }
POST   /api/telegram/test          → { ok, botUsername?, chatId?, error?,
                                       inbound: { ok, reason, missingCapabilities[], polling } }
DELETE /api/telegram/credentials   → { cleared: string[], envFallback: string[] }
```

Keempat nilai adalah entri `CONFIG_REGISTRY` grup `telegram`, jadi resolvernya tetap **DB → env →
default** (ADR-0049) dan `source` per field memberi tahu mana yang masih datang dari `.env`
(deprecated). Nilai `kind: "secret"` disimpan **terenkripsi** di `RuntimeConfig` dan **tak pernah**
dikembalikan utuh — hanya `masked` + `hasValue`. `PUT` menerima subset; secret bernilai string
kosong = **pertahankan nilai lama**, dan seluruh patch divalidasi sebelum satu pun ditulis.

**SPEC-491** menambahkan satu langkah validasi ke `PUT`: bila patch memuat
`HANOMAN_TELEGRAM_AGENT_TOKEN`, nilainya **diadu ke tabel `AgentToken`** (`verifyAgentToken` +
`TELEGRAM_REQUIRED_CAPABILITIES`) sebelum apa pun ditulis; token tak dikenal/dicabut atau
capability kurang → **400** yang menyebut sebabnya. Pola `^\S{20,}$` saja pernah menerima digest
`sha256` 64-hex sebagai kredensial sah, dan nilai seperti itu membuat `installTelegramGateway`
berhenti di gerbang readiness — nol `getUpdates`, nol pesan galat, **diam total**.

`POST /telegram/test` memakai klien sekali pakai ber-timeout **10 detik** (tujuan = target chat id,
atau satu-satunya id di allowlist) dan pesan galatnya sudah lewat redaksi token. Sejak SPEC-491 ia
**selalu** membawa `inbound` — gerbang yang sama dengan `installTelegramGateway`, dibaca segar:
AgentToken sah? capability lengkap? master switch akses agent hidup? gateway sedang polling?
Tanpa itu uji koneksi hanya menguji jalur **keluar** (bot token), dan hijau-nya bisa berdampingan
dengan jalur masuk yang mati total. `DELETE` hanya menghapus
baris DB; bila `.env` lama masih terisi, resolver memakainya lagi — itu isi `envFallback`. Ketiga
sub-path ini `COOKIE_ONLY`: agent token mana pun ditolak **403**, termasuk AgentToken gateway
Telegram sendiri yang wajib memegang `settings:write`. Sama halnya, `PUT`/`DELETE /config` untuk
entri berkategori `credential` menolak identitas agent token.

Prefix `telegram` selebihnya memakai capability `telegram:read|write` menurut method. Request dari identitas
`HANOMAN_TELEGRAM_AGENT_TOKEN` wajib membawa `x-hanoman-telegram-update`; reply body wajib cocok
header dan update/chat binding. Aksi sulit dibatalkan juga wajib
`x-hanoman-telegram-confirmation` approved yang cocok method/path dan dikonsumsi single-use.
Untuk route IDE yang memilih operasi lewat body, pagar membaca operasi aktual: `POST
/projects/:id/git` memeriksa `body.op`, sedangkan revert stage baru destruktif saat
`confirmDelete:true`; request preview tetap non-destruktif.

`POST /telegram/replies` idempoten per chat/update/kind dan hanya menerima output user-facing
`progress|final|decision|failure|confirmation`. Raw PTY tidak punya endpoint ekspor ke Telegram.
Gateway sendiri **hanya** mengantre satu jenis amplop sejak SPEC-493 ·
[ADR-0104](../adr/0104-telegram-typing-indicator-long-poll-adaptif.md): `gateway-failure` saat
dispatch gagal — **tak** digerbangi `Setting.telegram.progress`, karena kegagalan bukan progress dan
harus terbaca. `kind`-nya di luar enum reply karena `dedupeKey` outbox adalah `chat:update:kind`:
memakai `"progress"` akan membuat baris gateway menelan reply session operator untuk update yang
sama. Kind `gateway-progress` **dihapus** — kehadiran gateway sekarang berupa indikator
`sendChatAction` "typing…" yang **sesaat** (tak meninggalkan jejak di chat), dinyalakan saat update
di-dispatch, di-arm ulang sesudah tiap chunk, dan **tidak** sesudah balasan final.
`Setting.telegram.progress` menggerbangi indikator itu: mati = nol panggilan `sendChatAction`.
Denyutnya adalah long-poll `getUpdates` yang **adaptif** (4 detik saat ada update `dispatched` tanpa
balasan final, 25 detik saat idle) — nol timer baru, ADR-0024 utuh.
Endpoint context/memory tidak pernah mengembalikan token atau teks inbound. Audit hanya metadata
correlation/method/path/status, tanpa body/header.

## Webhook keluar (SPEC-481 · [ADR-0100](../adr/0100-webhook-keluar-peristiwa.md) · [ADR-0194](../adr/0194-webhook-dan-akun-klien-terjangkau-agen.md)) — cookie, atau agen ber-`webhooks:read|write`

`capabilityForRoute` memetakan prefix `webhooks` MENURUT METHOD ke `webhooks:read|write` (dulu `COOKIE_ONLY`, ADR-0100).
Permukaan ini memegang **secret penandatanganan** dan menentukan ke mana data workspace mengalir keluar; karena itu
`allowPrivate` (mematikan pagar SSRF) tetap keputusan manusia: agent token yang menyalakannya, atau memindahkan URL
endpoint yang sudah ber-`allowPrivate`, ditolak **403** di handler.

| Method | Path | Keterangan |
| --- | --- | --- |
| `GET` | `/api/webhooks` | `{ endpoints: WebhookEndpointView[], eventTypes: string[] }`. Secret **tak pernah** ikut — hanya `secretHint` (4 karakter terakhir). |
| `POST` | `/api/webhooks` | Body `zCreateWebhookEndpoint` (`name`, `url`, `events[]`, `projectIds?`, `enabled?`, `allowPrivate?`, `maxPerMinute?`, `secret?`). **201** membawa `secret` plaintext **sekali seumur hidup** (pola AgentToken). `400` untuk URL non-http(s), URL ber-kredensial, alamat internal tanpa `allowPrivate`, atau jenis peristiwa di luar katalog (respons menyebut `unknown`). |
| `PATCH` | `/api/webhooks/:id` | `zUpdateWebhookEndpoint` (semua field opsional) + `rotateSecret?`. `rotateSecret: true` mengembalikan secret baru **sekali**. Mengaktifkan ulang endpoint yang dinonaktifkan otomatis membersihkan `disabledAt`/`disabledReason`/`failureStreak`. `404` bila tak ada. |
| `DELETE` | `/api/webhooks/:id` | `204`. Riwayat pengirimannya ikut cascade. |
| `POST` | `/api/webhooks/:id/test` | Ping **sinkron** (`webhook.ping`, timeout 10 dtk) → `{ ok, httpStatus, durationMs, error }`. Tetap mencatat baris riwayat; ping yang gagal **tidak** diulang. `409` bila secret tak bisa didekripsi. |
| `GET` | `/api/webhooks/:id/deliveries?limit=` | Riwayat pengiriman, terbaru dulu (`limit` 1…200, default 50). |
| `POST` | `/api/webhooks/deliveries/:id/retry` | Kembalikan satu baris `failed`/`dropped` ke antrean (`attempt` direset). `409` bila masih `pending`/`sending`. |

Perubahan konfigurasi **berlaku tanpa restart**: setiap mutasi menyegarkan cache endpoint yang
menggerbangi tap.

### Bentuk kiriman keluar

`POST` ke URL endpoint, `Content-Type: application/json`, badan = amplop `hanoman.webhook/1`.
Header: `X-Hanoman-Event`, `X-Hanoman-Event-Id`, `X-Hanoman-Delivery`, `X-Hanoman-Attempt`,
`X-Hanoman-Timestamp`, `X-Hanoman-Signature` (`v1=` + HMAC-SHA256 heksadesimal atas
`<timestamp>.<raw body>`). Setiap pengiriman resolve seluruh A/AAAA, menolak alamat privat/metadata,
mem-pin koneksi ke address yang tervalidasi, dan mempertahankan Host/TLS SNI. Semua 301/302/303/
307/308 gagal terminal: body, auth, dan signature tidak pernah mengikuti redirect. Sukses = 2xx.
`410 Gone` menonaktifkan endpoint seketika. Retry
berbackoff tabel (6 percobaan: 0 · 30 dtk · 2 mnt · 10 mnt · 30 mnt · 2 jam); 5 kegagalan beruntun
menonaktifkan endpoint otomatis + satu `Notification` bertipe `webhook`. Katalog jenis peristiwa
hidup di `shared/src/webhook.ts` (`WEBHOOK_ENTITIES`) dan dirender apa adanya oleh halaman
dokumentasi in-app.

## Fitur yang dihapus (ADR-0182)

Memori project dan changelog dihapus pada 2026-10-10. `/api/memories*` dan
`/api/projects/:id/changelog*` tidak terdaftar (404). Capability `memory:*`,
allowlist `AgentToken.projectIds`, topik `memory`, `pending.counts.memory`, dan
`Setting.changelog` dihapus. Tool MCP `hanoman_memory_*`/`hanoman_changelog_*`
dihapus; skema tool versi 2. Model dan data dihapus oleh migration ADR-0182.

Kontrak generik entitas sync opsional tetap tersedia: `entities=` pada pull/bootstrap/WS,
`bootstrap?only=…` untuk catch-up, iklan `entities`, dan toleransi entitas tak dikenal.
Saat ini tidak ada entitas memori yang diregistrasikan atau disinkron.

## Kontrak tambahan SPEC-1442 — Antigravity

Rujukan: [ADR-0221](../adr/0221-antigravity-cli-runtime-interaktif-native.md) ·
[runtime](antigravity-runtime.md) ·
[spec/AC](../../../docs/superpowers/specs/2026-10-14-spec-1442-antigravity-cli-design.md).

`Agent` menerima `antigravity` pada launch/Settings/lead/history/presence serta filter Custom Agent.
Setting JSON additive `antigravity:{model,effort}` dan marker seeded/user; parent default
`gemini-3.8-flash-high`/`high`. Child Antigravity menggunakan tier publik `inherit|flash|pro`,
tidak menerima explicit effort independen; legacy incompatible ditampilkan unavailable beralasan.
Tidak ada perubahan skema DB atau principal/capability launch existing.

Custom Agent `GET /api/custom-agents?runtime=antigravity` mempertahankan profil tersimpan,
termasuk slug warisan, dan menurunkan `available:false`/`availabilityReason` untuk policy
`read-only`/`isolated-worktree`, model selain tier `inherit|flash|pro`, effort independen, atau
allowlist tool eksplisit (termasuk `[]` dan `["*"]`). `tools:null` tidak mengklaim pembatasan
native. Definisi kompatibel masuk roster native; profil incompatible tidak diremap. Pembacaan
Claude/Codex tidak berubah. Pada respons berkonteks Antigravity, `executionLimits:"instructional"`
menjelaskan `maxTurns`/`timeoutSeconds` sebagai instruksi, bukan enforcement runtime.
Create/update explicit Antigravity memvalidasi model/effort; PATCH memeriksa pasangan efektif
hasil gabungan dengan baris lama saat runtime/model/effort berubah. PATCH konten atau enabled
pada profil warisan tetap diperbolehkan. Awalan `hanoman-fase-` tetap reserved; field `kind`
dari custom API tidak masuk definisi runner, sehingga tak bisa mendapatkan pengecualian reviewer
generated. Global builtin tidak mengarang recommendation model Antigravity dari kolom Claude/Codex.

Relay manusia Plan Q1 **B**: `/api/methods/status` menambah status Antigravity unavailable
beralasan sampai installer upstream terverifikasi, tanpa mengklaim readiness/install command.
Tool baca existing `hanoman_methods_status`/otorisasi `GLOBAL_READ` dipertahankan; response
menambah `available:false`, `availabilityReason`, `ready:false` dan `install:[]`. Skill native yang sudah ada tetap dipindai/disuntik dan Start fail-open.
Terminal shell install Antigravity ditolak sebelum spawn lewat shape validation 400 `{error:string}`
existing; schema/tool/otorisasi Terminal yang ada diperluas, tidak ada endpoint installer baru.

Endpoint baru `GET /api/antigravity/version`: authenticated admin atau agent-token `GLOBAL_READ`,
200 `{version:string|null,error:string|null}`, error aman tanpa raw output/token/path home.
Cache keyed bin efektif/boundary 5 menit, timeout 10 dtk, stdout/stderr masing-masing maksimal
16 KiB; bin/boundary change invalidasi segera. Refresh satu key di-coalesce; completion probe
lama dibuang termasuk error, dan tidak dapat menghapus refresh key baru. Parser menerima hanya
semver utuh keluaran `agy --version`, bukan angka di diagnostic. Sandbox aktif/hardening
menghasilkan version null + alasan aman tanpa probe host. Observasi gagal tetap 200 dan tidak
menjadi penghalang sendiri bagi launch host; tidak ada minimum client atau installer otomatis.
Tool baru `hanoman_antigravity_version`, mode read, capability null (`GLOBAL_READ`), test katalog/
coverage dan docs/agent-integration wajib bersama implementasi. Endpoint Codex tetap sama.

Launch sandbox aktif/required → 409 `antigravity-sandbox-unsupported`, native goal gate → 409
`antigravity-goal-unsupported`, config/trust gagal → 500 `antigravity-config-failed` (pesan teredaksi).
Tidak spawn/fallback host/runtime lain pada unsupported. Validation child tier/effort → 400 dalam
shape validation existing; 401/403/principal/approval/capacity existing tetap mengikat.

Keputusan MCP: schema tool Settings/launch/lead/Custom Agent/models existing additive;
Terminal/events WebSocket tetap dikecualikan sebagai streaming, session-events sebagai HMAC sesi.
Tidak menambah endpoint tulis config lokal Antigravity. Keputusan pengecualian streaming/HMAC
existing tetap tercatat pada UNWRAPPED/COOKIE_ONLY (ADR-0202), tanpa auth baru.


SPEC-1442 Task 7: phase override transient Antigravity menggunakan model tier
`inherit|flash|pro` (null berarti inherit) dan effort null. Validasi memakai runtime efektif,
termasuk default Settings saat body menghilangkan `agent`; slug model parent dan effort
independen ditolak 400 sebelum perubahan worktree/backlog, termasuk saat orkestrasi mati.
Reviewer fase generated tetap read-only instruksional; null effort bukan enforcement atau
jaminan model exact. Katalog MCP existing Settings dan session phases membawa penjelasan ini,
tanpa route baru; keputusan streaming/auth exception tetap berlaku.


SPEC-1442 Task 8: galat launch terstruktur memakai body `{error:code,message:string}` dengan
409 `antigravity-sandbox-unsupported` / `antigravity-goal-unsupported`, atau 500
`antigravity-config-failed` teredaksi. Validator phase override memakai 400 `{error:string}`
existing; runtime efektif dari Settings dinilai walau request tanpa agent atau orkestrasi mati,
sebelum approval tersimpan. Auth/not-found/capacity/reuse existing tetap mengikat. Final launcher
menolak unsupported sebelum trust/roster/spawn/history. Hardening aktif tidak dapat diturunkan
ke host lewat sandbox off. Frame fase Terminal Antigravity memberi `attempts:null`,
`effort:null`, duration/tokens/result null dan `evidence:"unknown"`; status invocation tidak
dikarang. Claude/Codex tetap memakai kontrak numeric/evidence sebelumnya. MCP existing
session-create/cron/models diperluas additive; session-create menerima record phaseOverrides
nullable dengan batas shared yang sama, mode danger/capability sessions:spawn tetap. Model filter
Antigravity membatasi response ke model/provider runtime itu. Terminal/events WS serta HMAC
session-events mempertahankan keputusan pengecualian ADR-0202, tanpa endpoint baru.


SPEC-1442 Task 13 memperluas enum komponen VPS existing dengan `antigravity` opsional profil lab.
Dependency `base`; production preview/apply menolak dengan alasan sandbox unsupported. Catalog/probe/
provision memakai route dan tool VPS existing, tanpa endpoint/config installer baru. Binary probe
hanya version bounded, status installed `partial auth-manual`, tidak mengklaim login. Telegram
`/runtime antigravity` membaca blok Setting ketiga, model/effort memakai katalog parent. Semua
perubahan ini memakai auth/capability tool Settings/Telegram/VPS existing.
