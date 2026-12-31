# School Clubs Platform — White-Label Multi-Tenant Co-Curricular System

A white-label, multi-tenant school co-curricular platform for clubs discovery, attendance, holistic student portfolios (**NEP 2020 / PARAKH / SEWA / SUPW / CAS**), and school inspection reporting. Built with **Node.js, Express, PostgreSQL** (`@neondatabase/serverless` / embedded **PGlite**), and zero-build ES Modules.

Any school can be onboarded from a single neutral studio (`/onboard`) with its own **name, acronym, motto, logo, crest, 3-color + surface palette, venues, houses, clubs, and bulk student roster** — updating the entire UI, canvas animations, page transitions, portals, emails, AI advisor, and exports automatically.

## Key Surfaces

- **White-Label Onboarding Studio (`/onboard`):**
  - 5-step minimal setup wizard with a sticky live brand preview and WCAG AA/AAA contrast checks.
  - Update the active school **or** provision an isolated new tenant (`/?school=<slug>`).
  - Drag-and-drop logo & crest uploads (Cloudinary with offline inline data-URI fallback).
  - 3-color + surface/background pickers with 5 quick theme presets.
  - **Chunked CSV / JSON bulk student import** (75-row chunks with progress bar, retry, auto-column mapping, optional auto-creation of missing clubs, and formula-safe credential CSV exports).
  - **Backup & Restore:** Download full JSON tenant snapshots, restore from snapshot, or super-admin baseline restore.
- **Compliance & Inspection Readiness (India K–12 / CBSE / ICSE):**
  - **DPDP Act 2023 Minor Defaults:** Peer student chat defaults to `OFF` (`peer_chat_enabled = FALSE`); verifiable 6-digit CSPRNG OTP guardian consent (`POST /api/public/parent-consent/request-otp`) before enabling public portfolio links; template DPA in [`docs/DPDP-DPA-TEMPLATE.md`](docs/DPDP-DPA-TEMPLATE.md).
  - **Mumbai Compute Region:** `vercel.json` pinned to `bom1` (Mumbai, India).
  - **30-Second Quick Log:** Atomic single-transaction session + default-Present attendance roll call (`POST /api/mentor/attendance/quick-log`), roster search filter, incremental toggle, draft preservation, and optional 1-photo proof capture.
  - **Monthly Parent Progress Cards & Club Digest:** True month-filtered (`?month=YYYY-MM`) WhatsApp-ready cards (`wa.me` with phone pre-fill when stored) plus one-click batch club digest (`GET /api/mentor/progress-cards/batch`).
  - **Tamper-Evident Term-Locked Inspection Binder:** Persisted snapshots (`inspection_snapshots`) with **full 64-hex SHA-256 hash + HMAC-SHA256 signature** covering sessions, approved activities, SEWA logs, house standings, and mentor sign-offs, plus public verification endpoint (`GET /api/public/verify-dossier/:hash`).
  - **ERP CSV Import & Export Presets:** Entab, Edunext, and CBSE SARAS column mappings on import in `/onboard`, plus matching formatted CSV exports (`?format=entab|edunext|saras`) in `/admin`.
  - **Recommended Production Secrets:** Set a dedicated `DOSSIER_SIGNING_SECRET` alongside `JWT_SECRET` so rotating JWT secrets never invalidates historically locked inspection binders.

## Recommended Commercial Model
- **Direct to Schools:** Flat **₹75,000–₹1,25,000 / campus / year** (up to 1,200–1,500 students), sold as **NEP 2020 / PARAKH / SEWA Compliance & Inspection Readiness** — OTP/WhatsApp gateway usage billed as pass-through.
- **Channel / Multi-Campus Trusts:** **₹35–₹50 / student / year** wholesale via ERP partners (Entab/Edunext/SchoolPad) or multi-school chains.
- **Starter Pilot:** **₹50,000 / year introductory campus pack** (single campus, full suite, Mumbai hosting).
- **Public Discovery (`start.html`, `explore.html`, `club.html`):**
  - Diverging-road gateway (`Explore` / `Belong` / `Lead`) with dynamic orbital rings and school-tinted parabolic page transitions.
  - Scroll-driven `explore.html` showcase with dynamic canvas palette (`Object X` → `Parabolic Ribbons` → `Object Y`), spinning club wheel, Quick Summary modal, and split parabolic menu.
  - Standardized `club.html` pages with recent activity galleries, full activity descriptions, and join applications.
- **Student Hub (`student.html`):**
  - Branded login, `#studentClubSwitcher`, tasks, polls, attendance check-in, peer/mentor chat, reflections, badges, printable Digital Portfolio, and 9:16 shareable honor status cards.
- **Mentor Portal & Workspace (`backend/portal/mentor.html`, `backend/portal/dashboard.html`):**
  - Dynamic tenant-scoped club dropdown (loaded from `/api/clubs`), dial-key login animation, roll-call attendance, activity uploads, roster & leadership management, HPC remark drafting, and WhatsApp parent updates.
- **Admin Control Centre (`backend/portal/admin.html`):**
  - Approval queues, safeguarding moderation, facility booking review, multi-tenant school provisioning, HPC ERP CSV export (`${schoolId}-hpc-export-...csv`), and direct link to `/onboard`.

## Dynamic White-Label Engine

- [`js/shared/branding.js`](js/shared/branding.js) applies cached branding synchronously from `localStorage` for zero-flash first paint, injects CSS custom properties across every page and portal (`--brand-*`, `--rd-*`, `--ex-*`, `--navy*`, `--crimson*`, `--gold`, `--ccws-*`, `--s-*`, `--brand-logo-url`), updates `<title>`, `<meta>`, `<link rel="icon">`, and dispatches `ccws:branding-updated`.
- [`page-transitions.js`](page-transitions.js) renders the active school's short name, logo, and dynamic wave palette inside transition curtains.
- [`explore-scrolly.js`](explore-scrolly.js) reads `window.__ccSchoolBranding` live inside the canvas render loop and falls back cleanly to the school's logo (`object-fit: contain`) for clubs without custom photos.

## Local Development

```bash
npm install
node backend/server.js
```

Runs on `http://localhost:3001` using embedded in-memory PGlite PostgreSQL (or Neon/Postgres when `DATABASE_URL` / `POSTGRES_URL` is configured).

For persistent local admin sessions, set `JWT_SECRET` and `INITIAL_ADMIN_PASSWORD` in gitignored `backend/.env`.

## Verification

```bash
npm run test:smoke
```

See [ARCHITECTURE_SPEC.md](ARCHITECTURE_SPEC.md) for API routes, auth invariants, and architecture details.
