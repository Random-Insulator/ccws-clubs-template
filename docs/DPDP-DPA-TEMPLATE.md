# Data Processing Agreement (DPA) & India DPDP Act 2023 Summary

> **Template Notice:** Ready for review by the School Trust's legal counsel before production rollout.

## 1. Roles & Scope
- **Data Fiduciary:** The onboarding School / Trust (`school_id`).
- **Data Processor:** Platform operator hosting co-curricular records, attendance logs, activity photos, badges, and SEWA/SUPW/CAS evidence binders.
- **Purpose:** Strictly co-curricular management, holistic progress cards (NEP 2020 / PARAKH), parent progress sharing, and CBSE/SARAS inspection readiness. Zero advertising, zero cross-school profiling, zero resale of student data.

## 2. Minor Protection Defaults (DPDP Act 2023, Sec. 9)
- **Peer-to-peer student chat:** `peer_chat_enabled = FALSE` by default (broadcast-only out of the box).
- **Verifiable Parental Consent:** Guardian consent requires a 6-digit CSPRNG OTP (`POST /api/public/parent-consent/request-otp`) hashed with `bcrypt`, capped at 5 attempts / 10-minute expiry, and audit-logged with masked contact hint, timestamp, and IP. Public student portfolio links remain disabled until consent is verified.
- **No Unauthenticated Chat Media:** Private chat files and unapproved activity drafts require authenticated, club- and tenant-scoped access.

## 3. Data Residency & Infrastructure
- **Compute Region:** Vercel Mumbai (`bom1`) configured in `vercel.json`.
- **Database Isolation:** Multi-tenant `school_id` scoping on every query + `set_config('app.current_school_id', ..., true)` executed inside every `withTransaction(..., { schoolId })` call across tenant tables.
- **Recommended Production DB & Media Pinning:** Provision Neon Postgres (`aws-ap-south-1`, Mumbai) and configure an Indian S3/Cloudinary regional bucket prior to onboarding Tier-1 paid schools.

## 4. Tamper-Evident Inspection Binders
- Admin-locked snapshots (`inspection_snapshots`) compute a **full 64-hex SHA-256 hash** and **HMAC-SHA256 signature** over canonical session logs, approved activities, SEWA logs, house standings, KPIs, and mentor sign-offs.
- Printed hashes can be verified independently via `GET /api/public/verify-dossier/:hash`.

## 5. Retention, Deletion & Breach SLA
- **Student Withdrawal / Deletion Request:** Deleted or anonymized within **15 calendar days** of written request from the School Admin.
- **Backup Purge:** Rotated out within **30 calendar days**.
- **Security Incident Notification:** Written notification to the School Principal / IT Coordinator within **72 hours** of confirmed breach.
