# AGENTS.md

Guidance for AI coding agents working on **Mandara Talenta** (repo folder: `ipc-system`).

Mandara Talenta (*Manajemen dan Pengembangan Karakter Talenta*) is a school character/achievement system for **SMK Negeri Bali Mandara**. It tracks student achievements, organizations, events, violations, and behavior, and rolls them into an **IPT** score (*Individual Point Talent*).

Read this file first. When in doubt, prefer the existing code's patterns over introducing new ones. UI copy is Indonesian; code, comments, and identifiers are English (keep it that way).

---

## 1. Stack & Architecture

**Single deployed Node process serves both API and the built React app.**

- **Backend**: Node.js + Express 4, PostgreSQL via `pg` (node-postgres), JWT auth, bcrypt, multer, helmet, express-rate-limit, web-push, Prometheus metrics.
- **Frontend**: React 18 (Create React App via `react-scripts`), React Router 6, axios, recharts, lucide-react, react-select, jspdf/xlsx for exports.
- **DB**: PostgreSQL (`ipt_school` by default). **The DB layer is a MySQL-compatibility shim over `pg`** - see section 2, this is the most important thing to understand.
- **Deploy**: PM2 (`ecosystem.config.js`) on a Windows server behind a Cloudflare Tunnel. GitHub Actions (`.github/workflows/deploy.yml`) deploys on push to `main`: pull -> install -> run web-push migration -> build frontend -> `pm2 restart` -> smoke test.

### Directory layout

```
backend/
  server.js              # entry point; mounts all /api/* routes, serves ../frontend/build
  config/database.js     # pg pool + MySQL-compat wrapper (see section 2)
  middleware/
    auth.js              # JWT verify, RBAC, permission/approval/input-access gates
    security.js          # helmet CSP, rate limiters, error handler, request redaction
  routes/                # one router per domain, mounted as /api/<name> in server.js
  utils/                 # ipt.js, iptConfig.js, points in constants/, paths.js, etc.
  constants/points.js    # IPT point tables + calculators
  services/webPush.js    # push worker
  database/              # skema.sql (fresh install) + migrate_*.sql (incremental)
  scripts/               # setupDb.js, runMigration.js, data utilities
  tests/                 # node --test specs
  uploads/               # evidence/avatars (local storage; NOT in git)
frontend/
  src/
    App.js               # routing + ProtectedRoute (role gating + first-login enforcement)
    components/          # one component per page/feature
    utils/               # api.js (axios instance), helpers
  public/                # PWA manifest, service-worker.js
  patches/               # patch-package patches (react-scripts, http-proxy)
docs/                    # ACADEMIC_YEAR_SYSTEM.md etc.
```

---

## 2. The MySQL-compat DB layer (read before writing any SQL)

`backend/config/database.js` wraps `pg` so the codebase still writes **MySQL-style SQL**. You must follow these rules:

- Use **`?` placeholders**, not `$1`. The wrapper converts them to Postgres params and expands arrays (so `IN (?)` with an array param works). `?` inside string literals is ignored.
- `db.query(sql, params)` returns **`[rows, fields]`** for SELECT-like queries, and **`[mockResult, fields]`** for writes, where `mockResult = { affectedRows, insertId }` (MySQL shape).
- **Bare `INSERT`s get `RETURNING id` auto-appended**, and `insertId` is populated from it. If you insert into a table **without an `id` column** (e.g. link tables like `prestasi_pembina`), you **must** add your own `RETURNING <col>` or the auto-append breaks - see `setPembinaLinks` in `backend/utils/ipt.js`.
- Transactions: `const conn = await db.getConnection()`, then `conn.beginTransaction() / query() / commit() / rollback() / release()` (MySQL-style API). Always `release()`.
- `DATE` columns come back as `'YYYY-MM-DD'` strings (custom type parser), not JS Dates. Keep them as strings.
- `COUNT(*)`/`total*` aliases are coerced to numbers when safe.

> Don't reach for raw `pool.query` with `$1` unless you're deliberately using the `getClient`/`getPool` escape hatches. Follow the wrapper.

---

## 3. IPT scoring model (core domain logic)

IPT is a points total per student. **Starting value** is per-grade (`ipt_awal_X/XI/XII`, default **80**) stored in `ipt_config` (category `pengaturan`). There is **no 0-100 clamp** - IPT may go negative; per-grade minimums live in Konfigurasi IPT.

- **Point tables** live in `backend/constants/points.js` (`PRESTASI_POINTS`, `EVENT_POINTS`, `ORGANISASI_POINTS`, `KEPANITIAAN_POINTS`, `PELANGGARAN_POINTS`, `PERILAKU_POINTS`).
- **Config overrides**: `backend/utils/iptConfig.js` loads active rows from `ipt_config` (5-min cache; call `clearConfigCache()` after edits) and merges with hardcoded fallbacks. Calculators are `async` and prefer DB config, then fall back to constants. Sync `*Sync` variants use constants only.
- **Behavior (`perilaku`)** is multi-trait (7 character fields in `PERILAKU_CHARACTER_FIELDS`). Points are the sum across traits; only the **latest approved** perilaku row counts.
- **IPT is RECOMPUTED, not incremented.** `recomputeAndStoreIpt()` in `backend/utils/ipt.js` rebuilds the total from approved records via `buildIptCardBreakdown()` and writes `ipt_history` only when the value changes. **Never add/subtract points manually** - always call `applyIptChange` / `recomputeAndStoreIpt`. This heals drift and makes double-apply harmless.
- **History text**: always build `ipt_history.keterangan` via `buildKeterangan(type, data)` so it reads identically across profile, wali-kelas, and reports.
- When deleting a record, purge its history with `purgeRecordHistory()` + `recordLifecycleKeterangans()`.

If you touch scoring, run the relevant tests (see section 7) and `backend/scripts/syncIpt.js` recompute logic must stay consistent.

---

## 4. Auth, roles & approval workflow

Roles: **`superadmin`, `guru`, `pegawai`, `siswa`**.

- **JWT** is read from the `token` httpOnly cookie first, then `Authorization: Bearer`. Verify against `process.env.JWT_SECRET`.
- **`enforceCredentialsChanged`** runs globally before API routes. Users flagged `must_change_credentials` may only hit login/logout + `/api/profile/change-password|username|check-username`. It also **refreshes `role`/`nama` from the DB every request** so demotions take effect immediately (not after 24h JWT expiry). `auth()` reuses that when `req.authFresh`.
- **RBAC gates** in `middleware/auth.js`: `superAdminOnly`, `teacherOrSuperAdmin`, `teacherOnly`, `approverOnly` (holds >=1 approval scope), `approverFor(type)` (scope for a specific type), `checkPermission`, `checkInputAccess(jenis)`.
- **Input access** resolution priority: **individual permission -> role control -> global control** (`input_access_control` + `permissions` tables). Perilaku is guru/pegawai-only; pelanggaran for students requires an **explicit** individual grant (no fall-through).
- **Approvals**: guru/siswa submissions go to `approvals` and need superadmin (or a scoped approver) action. **Superadmin direct input auto-approves** (no queue). Rejections require a reason and notify the user. Approval types: `prestasi, organisasi, kepanitiaan, event, pelanggaran`.
- **Login** is gated by hCaptcha (mandatory; fails closed in production if keys missing). Rate limiters: per-IP, per-username, and an outage-only IP valve (`middleware/security.js`). `DISABLE_CAPTCHA` is honored **only** when `NODE_ENV=development`.
- **First-login**: fresh DB has `ADMIN001` with a placeholder password; first login uses `SUPERADMIN_SETUP_PASSWORD`, auto-hashed, then must be changed.

Frontend route gating is in `App.js` (`ProtectedRoute allowedRoles=[...]` + `must_change_credentials` redirect to `/setup-akun`).

---

## 5. File uploads & paths

- Uploads live under **`backend/uploads/`**, resolved **absolutely** via `backend/utils/paths.js` (`UPLOAD_DIR`, anchored on `__dirname`, overridable by `UPLOAD_DIR` env). **Never** rely on `process.cwd()` or relative paths for uploads - always use `ensureUploadSubdir()` / `resolveUploadPath()`.
- DB stores paths like `uploads/prestasi/xyz.jpg` (sometimes leading `/`). Keep that format.
- `/uploads/*` is served behind `authForUploads` (valid session required).
- Evidence: up to 5 files per record, <=10MB each (JPG/PNG/GIF/WebP/PDF), stored in `record_evidence`.

---

## 6. Database schema & migrations

- **Fresh install**: `backend/database/skema.sql` (import via `npm run db:setup` in `backend/`).
- **Incremental changes**: add a new `backend/database/migrate_<thing>.sql` and run it with `node scripts/runMigration.js database/migrate_<thing>.sql` from `backend/`. Migrations must be **idempotent**.
- **Never** rewrite `skema.sql` for an already-deployed change; add a migration instead. (New installs get the base schema; migrations layer on top.)
- Key tables: `users` (incl. `ipt_total`, `ipt_awal`, `tahun_pelajaran`, `is_graduated`, `must_change_credentials`), `prestasi`, `organisasi`, `kepanitiaan`, `event`, `pelanggaran`, `perilaku`, `ipt_history`, `ipt_config`, `ipt_pelanggaran_level/detail`, `approvals` + per-type `*_approvals`, `permissions`, `approval_scopes`, `input_access_control`, `record_evidence`, `push_*`, `notifications`, `activity_logs`, `school_config`.
- **Academic year** logic (`docs/ACADEMIC_YEAR_SYSTEM.md`): `tahun_pelajaran` = `YYYY-YYYY` (July-June). Class auto-derived: year 0->X, 1->XI, 2->XII, 3+->graduated (`is_graduated=1`). `backend/utils/academicYear.js` + `routes/academicYear.js` (`update-all-classes`, graduate/reactivate).

---

## 7. Commands

Run from the paths shown. **Windows server** - scripts use `cd /d` and `call`, but npm scripts below are cross-platform.

### Root (`/`)
```bash
npm run install-deps     # install root + backend + frontend
npm run build-frontend   # cd frontend && npm run build
npm start                # node backend/server.js (serves built frontend)
npm run dev              # build frontend then start server
npm run dev-backend      # nodemon backend
npm run dev-frontend     # react-scripts start (port 3000, proxies to :5000)
npm run pm2:start|stop|restart|delete
```

### Backend (`backend/`)
```bash
npm start                       # node server.js
npm run dev                     # nodemon
npm run db:setup                # create DB + import skema.sql (fresh install)
node scripts/runMigration.js database/migrate_x.sql   # one-off migration
node scripts/syncIpt.js         # recompute IPT totals from approved records
npm run test:ipt                # node --test tests/ipt.test.js
npm run test:academic-year      # node --test tests/academicYear.spec.js
npm run test:graduation-metrics
npm run test:hcaptcha-config
npm run test:web-push
# data utilities: reset-records, seed-test, migrate:usernames, passwords:reset-staff, etc.
```

### Frontend (`frontend/`)
```bash
npm start     # dev server (3000)
npm run build # production build -> frontend/build
npm test      # react-scripts test
```

### Environment
Copy `backend/.env.example` to `backend/.env` and `frontend/.env.example` to `frontend/.env`. **Never commit `.env`.** Required backend vars: `DB_*` or `DATABASE_URL`, `JWT_SECRET`, `HCAPTCHA_SITE_KEY`/`HCAPTCHA_SECRET_KEY`, `SUPERADMIN_SETUP_PASSWORD` (first login), `PORT`, `HOST`, `TRUST_PROXY`, `ALLOWED_ORIGINS` (prod). Frontend needs `REACT_APP_HCAPTCHA_SITE_KEY` at build. Push needs `WEB_PUSH_*`. Metrics token: `METRICS_TOKEN`.

---

## 8. Conventions & expectations

- **Tests**: prefer `node --test` (`node:test` + `node:assert`) like the existing specs; add a spec under `backend/tests/` and a `test:*` script. Frontend uses CRA's Jest if needed.
- **Comments explain WHY**, not WHAT - match the existing style (e.g. the `@pm2/io` network-meter note in `server.js`, the DATE parser note, the `RETURNING` note). Keep non-obvious decisions documented.
- **Security**: don't reintroduce HTML-escaping input filters (escaping breaks passwords; encode at render). Don't expose stack traces in prod (see `errorHandler`). Redact secrets in logs (see `securityLogger`). Keep CORS exact-origin in prod. Never log/commit VAPID keys, captcha secrets, or JWTs.
- **API responses** under `/api` are `Cache-Control: no-store`; built frontend static assets are hashed+immutable, everything else `no-cache`.
- **Deprecated aliases** exist (`/api/ipc-config`->iptConfig, `/konfigurasi-ipc`->KonfigurasiIPT). Keep back-compat when rebranding terms (IPC -> IPT).
- **PWA**: `frontend/public/service-worker.js` + `manifest.json`; push requires HTTPS (localhost ok for dev).
- **Do not** commit `uploads/`, `logs/`, `frontend/build/`, `.env`, or `*.tmp`. `.gitignore` governs; respect it.
- **Broad/destructive changes**: confirm scope before mass edits, deletes, or schema rewrites. Prefer targeted `apply_patch`-style edits.

---

## 9. Key files to read before a task

| Task | Read first |
|------|-----------|
| Any DB work | `backend/config/database.js` (section 2) |
| Scoring / IPT | `backend/constants/points.js`, `backend/utils/ipt.js`, `backend/utils/iptConfig.js`, `backend/utils/iptCardBreakdown.js` |
| Auth / permissions | `backend/middleware/auth.js`, `frontend/src/App.js` |
| A new API route | an existing `backend/routes/*.js` + how it's mounted in `server.js` |
| A new page | a similar `frontend/src/components/*.js` + `App.js` routing |
| Uploads/evidence | `backend/utils/paths.js`, `backend/utils/evidenceStore.js`, `evidenceUpload.js` |
| Approvals | `backend/routes/approvals.js`, `backend/utils/approvalSchema.js` |
| Academic year | `docs/ACADEMIC_YEAR_SYSTEM.md`, `backend/utils/academicYear.js` |
| Deploy | `.github/workflows/deploy.yml`, `ecosystem.config.js` |
| Docs index | `DOCS_INDEX.txt`, `README.md`, `DOCUMENTATION.md` |

---

*Keep this file current: if you add a subsystem, a migration convention, or a non-obvious gotcha, update AGENTS.md in the same change.*
