"use strict";

const { neon, Pool: NeonPool } = require("@neondatabase/serverless");
const { Pool: PgPool } = require("pg");
const bcrypt = require("bcryptjs");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { v4: uuidv4 } = require("uuid");

const DATA_DIR = path.join(__dirname, "data");
const SCHEMA_SQL_PATH = path.join(__dirname, "schema.sql");

const PARAKH_COMPETENCIES = [
  "Leadership",
  "Collaboration",
  "Critical Thinking",
  "Communication",
  "Creativity",
  "Environmental Stewardship",
  "Problem Solving",
  "Responsibility"
];

const PEER_NOMINATION_CATEGORIES = [
  "Best Collaborator",
  "Most Helpful Team Member",
  "Creative Problem Solver",
  "Outstanding Leadership"
];

function normalizeCompetencyTags(raw) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("[")) {
      try { list = JSON.parse(trimmed); } catch { list = []; }
    } else if (trimmed) {
      list = trimmed.split(",");
    }
  }
  const byLower = new Map(PARAKH_COMPETENCIES.map(c => [c.toLowerCase(), c]));
  const seen = new Set();
  const out = [];
  for (const item of (Array.isArray(list) ? list : [])) {
    const key = String(item || "").trim().toLowerCase();
    const canonical = byLower.get(key);
    if (canonical && !seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  return out;
}

function parseSewaHours(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(Math.min(500, num) * 100) / 100;
}

// ─── Unified Postgres Driver (Neon Serverless, Local pg Pool, or Embedded PGlite) ──
let _sql = null;
let _pgPool = null;
let _neonPool = null;
let _pglite = null;
let _pgReady = false;
let _pgSchemaInitialized = false;
let _connectPromise = null;
let _seedPromise = null;
let _seeded = false;
let _mode = "unconfigured";
let _lastError = "";

function getPostgresUrl() {
  return process.env.LOCAL_DATABASE_URL
    || process.env.DATABASE_URL
    || process.env.POSTGRES_URL
    || process.env.NEON_DATABASE_URL
    || "";
}

function isLocalPostgresConfig(url) {
  if (process.env.LOCAL_DATABASE_URL) return true;
  if (!url && (process.env.PGHOST || process.env.PGDATABASE)) return true;
  if (!url) return false;
  return /^postgres(?:ql)?:\/\/[^/]*?(localhost|127\.0\.0\.1|0\.0\.0\.0|::1)(?:[:/]|$)/i.test(url);
}

function buildParameterizedSql(strings, values) {
  let query = strings[0];
  for (let i = 0; i < values.length; i++) {
    query += "$" + (i + 1) + strings[i + 1];
  }
  return query;
}

function createPgClientTag(queryable) {
  return async function sqlTag(strings, ...values) {
    const query = buildParameterizedSql(strings, values);
    const result = await queryable.query(query, values);
    return result.rows || [];
  };
}

function createPgliteTag(pgInstance) {
  const fn = async function sqlTag(strings, ...values) {
    const query = buildParameterizedSql(strings, values);
    const result = await pgInstance.query(query, values);
    return result.rows || [];
  };
  fn.unsafe = async (rawSql) => pgInstance.exec(rawSql);
  return fn;
}

function getSql() {
  if (!_sql) throw new Error("Postgres connection not initialized");
  return _sql;
}

function splitSqlStatements(sqlText) {
  const cleaned = String(sqlText || "")
    .replace(/--[^\n\r]*/g, "");
  const statements = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let inDollar = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    const next = cleaned[i + 1];
    if (!inSingle && !inDouble && ch === "$" && next === "$") {
      current += "$$";
      inDollar = !inDollar;
      i++;
      continue;
    }
    if (!inDollar && ch === "'" && !inDouble) {
      if (inSingle && next === "'") {
        current += "''";
        i++;
        continue;
      }
      inSingle = !inSingle;
    } else if (!inDollar && ch === '"' && !inSingle) {
      inDouble = !inDouble;
    }
    if (ch === ";" && !inSingle && !inDouble && !inDollar) {
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = "";
    } else {
      current += ch;
    }
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

async function ensurePostgresSchema() {
  if (_pgSchemaInitialized) return;

  // Fast-path on Neon/serverless cold starts: skip 40+ sequential DDL statements if core schema already exists
  if (_mode === "neon-postgres" && _sql) {
    try {
      const checkRows = await _sql`
        SELECT
          to_regclass('public.school_config') AS cfg,
          to_regclass('public.inspection_snapshots') AS snap,
          to_regclass('public.guardian_otp_challenges') AS otp,
          to_regclass('public.attendance_records') AS att
      `;
      const row = checkRows?.[0] || {};
      if (row.cfg && row.snap && row.otp && row.att) {
        const { runMigrations } = require("./migrate");
        await runMigrations(getSql());
        _pgSchemaInitialized = true;
        return;
      }
    } catch {
      // Fall through to full idempotent schema initialization
    }
  }

  const schemaSql = fs.readFileSync(SCHEMA_SQL_PATH, "utf8");

  if (_mode === "pg-postgres" && _pgPool) {
    await _pgPool.query(schemaSql);
  } else if (_mode === "pglite-postgres" && _pglite) {
    await _pglite.exec(schemaSql);
  } else if (_sql) {
    const statements = splitSqlStatements(schemaSql);
    for (const stmt of statements) {
      if (typeof _sql.query === "function") {
        await _sql.query(stmt, []);
      } else if (typeof _sql.unsafe === "function") {
        await _sql.unsafe(stmt);
      }
    }
  }

  const { runMigrations } = require("./migrate");
  await runMigrations(getSql());

  _pgSchemaInitialized = true;
}

async function withTransaction(fn, { schoolId = "" } = {}) {
  if (!_pgReady) throw new Error("Postgres connection not initialized");
  const cleanTenant = String(schoolId || "").trim().toLowerCase();

  if (_mode === "pglite-postgres" && _pglite) {
    return _pglite.transaction(async tx => {
      const txSql = createPgliteTag(tx);
      if (cleanTenant) {
        await txSql`SELECT set_config('app.current_school_id', ${cleanTenant}, true)`;
      }
      return fn(txSql);
    });
  }

  if (_mode === "pg-postgres" && _pgPool) {
    const client = await _pgPool.connect();
    try {
      await client.query("BEGIN");
      const txSql = createPgClientTag(client);
      if (cleanTenant) {
        await client.query("SELECT set_config('app.current_school_id', $1, true)", [cleanTenant]);
      }
      const result = await fn(txSql);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch {}
      throw err;
    } finally {
      client.release();
    }
  }

  if (_mode === "neon-postgres" && _neonPool) {
    const client = await _neonPool.connect();
    try {
      await client.query("BEGIN");
      const txSql = createPgClientTag(client);
      if (cleanTenant) {
        await client.query("SELECT set_config('app.current_school_id', $1, true)", [cleanTenant]);
      }
      const result = await fn(txSql);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch {}
      throw err;
    } finally {
      client.release();
    }
  }

  return fn(getSql());
}

function generateReadableStudentPassword(clubId) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let suffix = "";
  for (let i = 0; i < 8; i++) suffix += chars[crypto.randomInt(0, chars.length)];
  return (clubId || "CCW").slice(0, 3).toUpperCase() + "-" + suffix;
}

async function seedIfEmpty(resolveClubMeta) {
  if (_seeded) return;
  if (_seedPromise) return _seedPromise;

  _seedPromise = (async () => {
    const sql = getSql();
    const now = new Date().toISOString();

    const isProd = process.env.NODE_ENV === "production" || Boolean(process.env.VERCEL);
    const allowDemoSeed = !isProd && process.env.ALLOW_DEMO_SEED === "1";

    // 1. Seed clubs + mentors into PostgreSQL `clubs` table if empty
    const mentorsPath = path.join(DATA_DIR, "mentors.json");
    const mentorsList = (allowDemoSeed && fs.existsSync(mentorsPath))
      ? JSON.parse(fs.readFileSync(mentorsPath, "utf8"))
      : [];
    const mentorMap = new Map(mentorsList.map(m => [String(m.clubId || "").toLowerCase(), m]));

    const clubCountRows = await sql`SELECT COUNT(*)::int AS cnt FROM clubs WHERE school_id = 'ccws'`;
    if ((clubCountRows[0]?.cnt || 0) === 0) {
      const clubsPath = path.join(DATA_DIR, "clubs.json");
      const rawClubs = fs.existsSync(clubsPath) ? JSON.parse(fs.readFileSync(clubsPath, "utf8")) : [];
      const clubsMap = new Map(rawClubs.map((c, idx) => [String(c.clubId || "").toLowerCase(), { ...c, order: c.order ?? (idx + 1) }]));
      const unionIds = Array.from(new Set([...clubsMap.keys(), ...mentorMap.keys()].filter(Boolean)));

      for (let i = 0; i < unionIds.length; i++) {
        const cid = unionIds[i];
        const c = clubsMap.get(cid) || {};
        const m = mentorMap.get(cid) || {};
        const clubColor = c.color || "#1B2A3A";
        const isInDirectory = clubsMap.has(cid);
        await sql`
          INSERT INTO clubs (
            school_id, club_id, name, formatted_name, category, desc_text, color, bg, border,
            img, link, join_link, mentor_name, password_hash, timings, grades, day, sort_order, active
          ) VALUES (
            'ccws', ${cid}, ${String(c.name || m.name || cid)}, ${String(c.formattedName || c.name || m.name || cid)},
            ${String(c.category || "General")}, ${String(c.desc || "")}, ${clubColor},
            ${String(c.bg || `${clubColor}1a`)}, ${String(c.border || `${clubColor}33`)},
            ${String(c.img || "images/favicon.jpg")}, ${String(c.link || `club.html?club=${cid}`)},
            ${String(c.joinLink || "")}, ${String(c.mentorName || m.mentorName || "")},
            ${allowDemoSeed ? String(m.passwordHash || "") : ""}, ${String(c.timings || "")}, ${String(c.grades || "")},
            ${String(c.day || "")}, ${Number(c.order ?? (i + 1))}, ${isInDirectory}
          )
          ON CONFLICT (school_id, club_id) DO NOTHING
        `;
      }
    }

    // 1b. Seed school_config for 'ccws' (venues, active_term, and initial admin passwordHash)
    const initialAdminHash = process.env.INITIAL_ADMIN_PASSWORD
      ? await bcrypt.hash(String(process.env.INITIAL_ADMIN_PASSWORD), 10)
      : (allowDemoSeed && fs.existsSync(path.join(DATA_DIR, "admin.json"))
          ? String(JSON.parse(fs.readFileSync(path.join(DATA_DIR, "admin.json"), "utf8")).passwordHash || "")
          : "");
    const scRows = await sql`SELECT school_id, admin_password_hash FROM school_config WHERE school_id = 'ccws' LIMIT 1`;
    if (!scRows[0]) {
      const defaultVenues = ["Auditorium", "Robotics Lab", "Science Lab", "Computer Lab", "AV Room", "Sports Ground", "Library Hall"];
      await sql`
        INSERT INTO school_config (school_id, school_name, active_term, venues, admin_password_hash)
        VALUES ('ccws', 'Cambridge Court World School', '2026-27-T1', ${JSON.stringify(defaultVenues)}::jsonb, ${initialAdminHash})
        ON CONFLICT (school_id) DO NOTHING
      `;
    } else if (!scRows[0].admin_password_hash && initialAdminHash) {
      await sql`UPDATE school_config SET admin_password_hash = ${initialAdminHash} WHERE school_id = 'ccws'`;
    }

    // 2. Seed initial activities from activities.json if activities table is empty
    const actCountRows = await sql`SELECT COUNT(*)::int AS cnt FROM activities`;
    if ((actCountRows[0]?.cnt || 0) === 0) {
      const actPath = path.join(DATA_DIR, "activities.json");
      if (fs.existsSync(actPath)) {
        const localActs = JSON.parse(fs.readFileSync(actPath, "utf8"));
        if (Array.isArray(localActs) && localActs.length) {
          for (const act of localActs) {
            const id = String(act.id || uuidv4());
            const cid = String(act.clubId || "").toLowerCase();
            if (!cid) continue;
            await sql`
              INSERT INTO activities (id, school_id, club_id, data, competency_tags, sewa_hours)
              VALUES (
                ${id}, 'ccws', ${cid}, ${JSON.stringify(act)}::jsonb,
                ${JSON.stringify(Array.isArray(act.competencyTags) ? act.competencyTags : [])}::jsonb,
                ${Number(act.sewaHours || 0)}
              )
              ON CONFLICT (id) DO NOTHING
            `;
          }
        }
      }
    }


    // 3. Seed sample_members.json, pinned group welcome messages, and starter tasks per club (dev demo only)
    const samplePath = path.join(DATA_DIR, "sample_members.json");
    if (!allowDemoSeed || !fs.existsSync(samplePath)) {
      _seeded = true;
      return;
    }
    const sample = JSON.parse(fs.readFileSync(samplePath, "utf8"));
    const allClubIds = Array.from(new Set((sample.members || []).map(m => m.clubId.toLowerCase())));

    for (const cid of allClubIds) {
      const existingCount = await members.countByClub(cid);
      if (existingCount === 0) {
        const clubMembers = (sample.members || []).filter(m => m.clubId.toLowerCase() === cid);
        if (clubMembers.length) {
          const defaultHouses = ["Amber", "Emerald", "Ruby", "Sapphire"];
          const docs = await Promise.all(clubMembers.map(async (m, idx) => {
            const pwd = m.password || generateReadableStudentPassword(cid);
            return {
              clubId: cid,
              enrollmentNo: m.enrollmentNo.toUpperCase(),
              name: m.name || "",
              grade: m.grade || "",
              section: m.section || "",
              passwordHash: await bcrypt.hash(pwd, 10),
              role: m.role || "member",
              house: m.house || defaultHouses[idx % defaultHouses.length],
              status: "active",
              addedBy: "seed",
              addedAt: now
            };
          }));
          await members.insertMany(docs);
        }
      }

      const mFallback = mentorMap.get(cid);
      const meta = resolveClubMeta
        ? resolveClubMeta(cid)
        : { name: mFallback?.name || cid, mentorName: mFallback?.mentorName || "Club Mentor" };

      if ((await messages.countByClub(cid)) === 0) {
        await messages.create({
          clubId: cid,
          channel: "group",
          threadEnrollmentNo: "",
          senderRole: "mentor",
          senderId: "MENTOR",
          senderName: meta.mentorName || mFallback?.mentorName || "Club Mentor",
          senderBadge: "Mentor",
          body: `Welcome to the ${meta.name} Club group space! Check the Tasks tab for upcoming prep items and feel free to ask questions here or message me directly.`,
          pinned: true,
          createdAt: now
        });
      }

      if ((await tasks.countByClub(cid)) === 0) {
        await tasks.create({
          clubId: cid,
          title: `Prepare ideas for next ${meta.name} session`,
          description: "Bring notes or project updates to Monday/Tuesday club hour (2:00 – 2:50 PM).",
          assignedTo: "all",
          assignedToName: "All Members",
          dueDate: new Date(Date.now() + 5 * 86400000).toISOString().split("T")[0],
          priority: "normal",
          status: "todo",
          completedBy: [],
          createdByLabel: meta.mentorName || mFallback?.mentorName || "Mentor",
          createdAt: now
        });
      }
    }

    _seeded = true;
    // Migrate legacy JSONB attendance sessions into normalized relational tables if needed
    const backfillSql = getSql();
    const legacyRows = await backfillSql`
      SELECT l.* FROM club_attendance_sessions l
      LEFT JOIN attendance_sessions a ON a.id = l.id
      WHERE a.id IS NULL
    `;
    for (const lr of legacyRows) {
      const recs = parseJsonArray(lr.records_json);
      const hasCode = Boolean(lr.check_in_code);
      await backfillSql`
        INSERT INTO attendance_sessions (
          id, school_id, club_id, title, session_date, start_time, allow_self_checkin,
          check_in_code, code_expires_at, submitted, created_by, created_at
        ) VALUES (
          ${lr.id}, ${lr.school_id || "ccws"}, ${lr.club_id}, ${lr.title}, ${lr.session_date},
          ${lr.start_time || ""}, ${hasCode}, ${lr.check_in_code || ""}, ${lr.code_expires_at || ""},
          ${recs.length > 0}, ${lr.created_by || "Mentor"}, ${lr.created_at}
        ) ON CONFLICT (id) DO NOTHING
      `;
      for (const r of recs) {
        if (!r || !r.enrollmentNo) continue;
        const st = ["unmarked", "present", "absent", "excused", "late"].includes(r.status) ? r.status : "present";
        await backfillSql`
          INSERT INTO attendance_records (
            id, school_id, session_id, club_id, enrollment_no, status, source, marked_by, marked_at
          ) VALUES (
            ${uuidv4()}, ${lr.school_id || "ccws"}, ${lr.id}, ${lr.club_id}, ${r.enrollmentNo},
            ${st}, ${r.markedBy === "self-checkin" ? "student_self_checkin" : "mentor_roll_call"},
            ${r.markedBy || ""}, ${r.checkedInAt || lr.created_at}
          ) ON CONFLICT (session_id, enrollment_no) DO NOTHING
        `;
      }
    }

    console.log("✅ Seeded activities, mentors, and sample student members (where empty)");
  })().catch(err => {
    console.warn("Seed warning:", err.message);
  }).finally(() => {
    _seedPromise = null;
  });

  return _seedPromise;
}

async function connect(resolveClubMeta) {
  if (_pgReady && _sql) {
    await seedIfEmpty(resolveClubMeta);
    return;
  }
  if (_connectPromise) return _connectPromise;

  _connectPromise = (async () => {
    const pgUrl = getPostgresUrl();

    if (pgUrl && !isLocalPostgresConfig(pgUrl)) {
      try {
        _sql = neon(pgUrl);
        _neonPool = new NeonPool({ connectionString: pgUrl });
        _mode = "neon-postgres";
        await ensurePostgresSchema();
        _pgReady = true;
        _lastError = "";
        console.log("✅ Connected to Neon Postgres");
        await seedIfEmpty(resolveClubMeta);
        return;
      } catch (err) {
        _pgReady = false;
        _lastError = err.message || "Neon Postgres connection failed";
        console.error("Neon Postgres connection error:", err.message);
        throw new Error(`Database unavailable: could not connect to Postgres (${_lastError}).`);
      }
    }


    if (pgUrl || process.env.PGHOST || process.env.PGDATABASE) {
      try {
        _pgPool = new PgPool(pgUrl ? { connectionString: pgUrl } : undefined);
        await _pgPool.query("SELECT 1");
        _sql = createPgClientTag(_pgPool);
        _mode = "pg-postgres";
        await ensurePostgresSchema();
        _pgReady = true;
        _lastError = "";
        console.log("✅ Connected to local PostgreSQL (pg Pool)");
        await seedIfEmpty(resolveClubMeta);
        return;
      } catch (err) {
        if (process.env.LOCAL_DATABASE_URL || process.env.PGHOST) {
          _pgReady = false;
          _lastError = err.message || "Local PostgreSQL connection failed";
          throw new Error(`Database unavailable: could not connect to local Postgres (${_lastError}).`);
        }
        console.warn("Local pg Pool unavailable, trying embedded PGlite:", err.message);
      }
    }


    if (process.env.VERCEL) {
      _lastError = "DATABASE_URL / POSTGRES_URL is not configured";
      throw new Error(`Database unavailable: ${_lastError}.`);
    }

    try {
      const { PGlite } = require("@electric-sql/pglite");
      if (!_pglite) {
        const dataDir = process.env.PGLITE_DATA_DIR || undefined;
        _pglite = dataDir ? new PGlite(dataDir) : new PGlite();
      }
      _sql = createPgliteTag(_pglite);
      _mode = "pglite-postgres";
      await ensurePostgresSchema();
      _pgReady = true;
      _lastError = "";
      console.log("✅ Connected to embedded PGlite PostgreSQL");
      await seedIfEmpty(resolveClubMeta);
    } catch (err) {
      _pgReady = false;
      _lastError = err.message || "Embedded PGlite connection failed";
      console.error("PGlite error:", err.message);
      throw new Error(`Database unavailable: could not connect to Postgres (${_lastError}).`);
    }
  })();

  try {
    await _connectPromise;
  } finally {
    _connectPromise = null;
  }
}

function isReady() {
  return _pgReady && Boolean(_sql);
}

function getStatus() {
  const ready = isReady();
  return {
    ok: ready,
    readyState: ready ? 1 : 0,
    mode: _mode,
    error: ready ? null : (_lastError || "Database unavailable")
  };
}

// ─── Row Mappers ─────────────────────────────────────────────────────────────
function parseJsonArray(val) {
  if (Array.isArray(val)) return val;
  if (typeof val !== "string" || !val.trim()) return [];
  try {
    const parsed = JSON.parse(val);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function mapMemberRow(r) {
  if (!r) return null;
  return {
    _id: r.id,
    schoolId: r.school_id || "ccws",
    clubId: r.club_id,
    enrollmentNo: r.enrollment_no,
    name: r.name || "",
    grade: r.grade || "",
    section: r.section || "",
    passwordHash: r.password_hash,
    role: r.role || "member",
    status: r.status || "active",
    house: r.house || "",
    bio: r.bio || "",
    guardianConsent: Boolean(r.guardian_consent),
    portfolioPublic: Boolean(r.portfolio_public),
    parentPhone: r.parent_phone || "",
    guardianEmail: r.guardian_email || "",
    addedBy: r.added_by || "seed",
    addedAt: r.added_at,
    lastLoginAt: r.last_login_at
  };
}

function mapTaskRow(r) {
  if (!r) return null;
  return {
    _id: r.id,
    schoolId: r.school_id || "ccws",
    clubId: r.club_id,
    title: r.title,
    description: r.description || "",
    assignedTo: r.assigned_to || "all",
    assignedToName: r.assigned_to_name || "All Members",
    dueDate: r.due_date || "",
    priority: r.priority || "normal",
    status: r.status || "todo",
    completedBy: Array.isArray(r.completed_by) ? r.completed_by : parseJsonArray(r.completed_by),
    competencyTags: Array.isArray(r.competency_tags) ? r.competency_tags : parseJsonArray(r.competency_tags),
    sewaHours: Number(r.sewa_hours || 0),
    createdByLabel: r.created_by_label || "Mentor",
    createdAt: r.created_at
  };
}

function mapMessageRow(r) {
  if (!r) return null;
  return {
    _id: r.id,
    schoolId: r.school_id || "ccws",
    clubId: r.club_id,
    channel: r.channel || "group",
    threadEnrollmentNo: r.thread_enrollment_no || "",
    senderRole: r.sender_role,
    senderId: r.sender_id,
    senderName: r.sender_name,
    senderBadge: r.sender_badge || "Member",
    recipientId: r.recipient_id || "",
    recipientName: r.recipient_name || "",
    body: r.body || "",
    attachment: r.attachment || undefined,
    pinned: Boolean(r.pinned),
    reported: Boolean(r.reported),
    reportCount: Number(r.report_count || 0),
    createdAt: r.created_at
  };
}

function mapPollRow(r) {
  if (!r) return null;
  return {
    _id: r.id,
    schoolId: r.school_id || "ccws",
    clubId: r.club_id,
    question: r.question,
    options: Array.isArray(r.options) ? r.options : parseJsonArray(r.options),
    createdBy: r.created_by || "Mentor",
    closed: Boolean(r.closed),
    createdAt: r.created_at
  };
}

function mapAttendanceRow(r, records = [], corrections = []) {
  if (!r) return null;
  return {
    _id: r.id,
    schoolId: r.school_id || "ccws",
    clubId: r.club_id,
    title: r.title,
    description: r.description || "",
    location: r.location || "",
    sessionDate: r.session_date,
    startTime: r.start_time || "",
    allowSelfCheckin: Boolean(r.allow_self_checkin),
    checkInCode: r.check_in_code || "",
    codeExpiresAt: r.code_expires_at || "",
    submitted: Boolean(r.submitted),
    submittedAt: r.submitted_at || "",
    submittedBy: r.submitted_by || "",
    locked: Boolean(r.locked),
    records: Array.isArray(records) ? records : parseJsonArray(r.records_json),
    corrections: Array.isArray(corrections) ? corrections : [],
    createdBy: r.created_by || "",
    createdAt: r.created_at
  };
}

function mapBookingRow(r) {
  if (!r) return null;
  const rName = r.resource_name || r.facility_name || "";
  return {
    _id: r.id,
    schoolId: r.school_id || "ccws",
    clubId: r.club_id,
    resourceName: rName,
    facilityName: r.facility_name || rName,
    facilityType: r.facility_type || "room",
    bookingDate: r.booking_date,
    startTime: r.start_time,
    endTime: r.end_time,
    purpose: r.purpose || "",
    expectedHeadcount: Number(r.expected_headcount || 0),
    status: r.status || "pending",
    adminNote: r.admin_note || "",
    bookedBy: r.booked_by || "",
    approvedBy: r.approved_by || "",
    reviewedBy: r.reviewed_by || "",
    reviewedAt: r.reviewed_at || "",
    createdAt: r.created_at
  };
}

function mapJoinRequestRow(r) {
  if (!r) return null;
  return {
    _id: r.id,
    schoolId: r.school_id || "ccws",
    clubId: r.club_id,
    enrollmentNo: r.enrollment_no,
    studentName: r.student_name,
    gradeSection: r.grade_section || "",
    email: r.email || "",
    interestNote: r.interest_note || "",
    status: r.status || "pending",
    claimCode: r.claim_code || "",
    initialPassword: r.initial_password || "",
    claimedAt: r.claimed_at || "",
    reviewedBy: r.reviewed_by || "",
    reviewedAt: r.reviewed_at || "",
    createdAt: r.created_at
  };
}

function mapResourceRow(r) {
  if (!r) return null;
  return {
    _id: r.id,
    schoolId: r.school_id || "ccws",
    clubId: r.club_id,
    title: r.title,
    description: r.description || "",
    category: r.category || "Guide",
    kind: r.kind || "link",
    url: r.url || "",
    fileId: r.file_id || "",
    fileName: r.file_name || "",
    mimeType: r.mime_type || "",
    size: Number(r.size || 0),
    createdBy: r.created_by || "",
    createdAt: r.created_at
  };
}

function mapEventRow(r) {
  if (!r) return null;
  return {
    _id: r.id,
    schoolId: r.school_id || "ccws",
    clubId: r.club_id,
    title: r.title,
    description: r.description || "",
    eventDate: r.event_date,
    startTime: r.start_time || "",
    location: r.location || "",
    rsvps: parseJsonArray(r.rsvps_json),
    competencyTags: Array.isArray(r.competency_tags) ? r.competency_tags : parseJsonArray(r.competency_tags),
    sewaHours: Number(r.sewa_hours || 0),
    createdBy: r.created_by || "",
    createdAt: r.created_at
  };
}

function mapBadgeRow(r) {
  if (!r) return null;
  return {
    _id: r.id,
    schoolId: r.school_id || "ccws",
    clubId: r.club_id,
    enrollmentNo: r.enrollment_no,
    studentName: r.student_name || "",
    title: r.title,
    icon: r.icon || "award",
    note: r.note || "",
    competencyTags: Array.isArray(r.competency_tags) ? r.competency_tags : parseJsonArray(r.competency_tags),
    sewaHours: Number(r.sewa_hours || 0),
    awardedBy: r.awarded_by || "",
    awardedAt: r.awarded_at
  };
}

function mapClubFileRow(r) {
  if (!r) return null;
  return {
    _id: r.id,
    schoolId: r.school_id || "ccws",
    clubId: r.club_id,
    storageProvider: r.storage_provider || "cloudinary",
    storageKey: r.storage_key || "",
    url: r.url,
    fileName: r.file_name,
    mimeType: r.mime_type || "application/octet-stream",
    sizeBytes: Number(r.size_bytes || 0),
    entityType: r.entity_type || "chat",
    entityId: r.entity_id || "",
    uploadedByRole: r.uploaded_by_role || "mentor",
    uploadedById: r.uploaded_by_id || "",
    createdAt: r.created_at
  };
}

function mapAuditRow(r) {
  if (!r) return null;
  return {
    _id: r.id,
    seq: Number(r.seq || 0),
    schoolId: r.school_id || "ccws",
    clubId: r.club_id || "",
    actorRole: r.actor_role,
    actorId: r.actor_id,
    actorLabel: r.actor_label || "",
    action: r.action,
    targetType: r.target_type || "",
    targetId: r.target_id || "",
    details: r.details || {},
    ipAddress: r.ip_address || "",
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : ""
  };
}

// ─── Immutable Audit Log Helper ──────────────────────────────────────────────
async function logAuditEvent({
  schoolId = "ccws",
  clubId = "",
  actorRole,
  actorId,
  actorLabel = "",
  action,
  targetType = "",
  targetId = "",
  metadata = {},
  details,
  ipAddress = "",
  txSql = null
}) {
  try {
    if (!txSql && !isReady()) return null;
    const sql = txSql || getSql();
    const id = uuidv4();
    const payload = details !== undefined ? details : (metadata || {});
    const rows = await sql`
      INSERT INTO audit_logs (
        id, school_id, club_id, actor_role, actor_id, actor_label, action, target_type, target_id, details, ip_address
      ) VALUES (
        ${id}, ${schoolId || "ccws"}, ${String(clubId || "").toLowerCase()},
        ${String(actorRole || "system")}, ${String(actorId || "system")}, ${String(actorLabel || actorId || "")},
        ${String(action || "unknown")}, ${String(targetType || "")}, ${String(targetId || "")},
        ${JSON.stringify(payload)}::jsonb, ${String(ipAddress || "")}
      )
      RETURNING *
    `;
    return mapAuditRow(rows[0]);
  } catch (err) {
    console.warn("Audit log write warning:", err.message);
    return null;
  }
}

const auditLogs = {
  async list({ schoolId = "ccws", clubId = "", action = "", actorRole = "", page = 1, limit = 25 } = {}) {
    const sql = getSql();
    const cleanLimit = Math.max(1, Math.min(100, Number(limit) || 25));
    const cleanPage = Math.max(1, Number(page) || 1);
    const offset = (cleanPage - 1) * cleanLimit;
    const cid = clubId ? String(clubId).toLowerCase() : null;
    const act = action ? String(action) : null;
    const role = actorRole ? String(actorRole) : null;

    const countRows = await sql`
      SELECT COUNT(*)::int AS cnt
      FROM audit_logs
      WHERE school_id = ${schoolId}
        AND (${cid}::text IS NULL OR club_id = ${cid})
        AND (${act}::text IS NULL OR action = ${act})
        AND (${role}::text IS NULL OR actor_role = ${role})
    `;
    const total = countRows[0]?.cnt || 0;

    const rows = await sql`
      SELECT *
      FROM audit_logs
      WHERE school_id = ${schoolId}
        AND (${cid}::text IS NULL OR club_id = ${cid})
        AND (${act}::text IS NULL OR action = ${act})
        AND (${role}::text IS NULL OR actor_role = ${role})
      ORDER BY created_at DESC, seq DESC
      LIMIT ${cleanLimit} OFFSET ${offset}
    `;

    return {
      logs: rows.map(mapAuditRow),
      pagination: {
        page: cleanPage,
        limit: cleanLimit,
        total,
        totalPages: Math.max(1, Math.ceil(total / cleanLimit))
      }
    }
;
  }
};

// ─── Repositories (Single Unified PostgreSQL SQL Implementation) ─────────────
const activities = {
  async findPending(schoolId = "ccws") {
    const sql = getSql();
    const rows = await sql`
      SELECT data FROM activities
      WHERE school_id = ${schoolId}
        AND (
          COALESCE((data->>'approved')::boolean, false) = false
          OR COALESCE((data->>'deleteRequested')::boolean, false) = true
        )
      ORDER BY created_seq DESC
    `;
    return rows.map(r => r.data);
  },

  async findByClub(normalizedId, showAll, schoolId = "ccws") {
    const sql = getSql();
    const rows = showAll
      ? await sql`
          SELECT data, competency_tags, sewa_hours FROM activities
          WHERE school_id = ${schoolId} AND LOWER(club_id) = ${normalizedId}
          ORDER BY created_seq DESC
        `
      : await sql`
          SELECT data, competency_tags, sewa_hours FROM activities
          WHERE school_id = ${schoolId}
            AND LOWER(club_id) = ${normalizedId}
            AND COALESCE((data->>'approved')::boolean, false) = true
          ORDER BY created_seq DESC
        `;
    return rows.map(r => ({
      ...r.data,
      competencyTags: Array.isArray(r.competency_tags) ? r.competency_tags : (r.data?.competencyTags || parseJsonArray(r.competency_tags)),
      sewaHours: Number(r.sewa_hours ?? r.data?.sewaHours ?? 0)
    }));
  },

  async updateEntityMeta(id, clubId, { competencyTags, sewaHours }, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const cleanTags = normalizeCompetencyTags(competencyTags);
    const cleanSewa = parseSewaHours(sewaHours);
    const rows = await sql`
      UPDATE activities
      SET competency_tags = ${JSON.stringify(cleanTags)}::jsonb,
          sewa_hours = ${cleanSewa},
          data = data || ${JSON.stringify({ competencyTags: cleanTags, sewaHours: cleanSewa })}::jsonb
      WHERE id = ${id} AND LOWER(club_id) = LOWER(${clubId}) AND school_id = ${schoolId}
      RETURNING data, competency_tags, sewa_hours
    `;
    if (!rows.length) return null;
    return {
      ...rows[0].data,
      competencyTags: cleanTags,
      sewaHours: cleanSewa
    };
  },

  async create(obj) {
    const sql = getSql();
    const id = obj.id || uuidv4();
    const clubId = (obj.clubId || "").toLowerCase();
    const schoolId = obj.schoolId || "ccws";
    await sql`
      INSERT INTO activities (id, school_id, club_id, data, competency_tags, sewa_hours)
      VALUES (
        ${id}, ${schoolId}, ${clubId}, ${JSON.stringify(obj)}::jsonb,
        ${JSON.stringify(Array.isArray(obj.competencyTags) ? obj.competencyTags : [])}::jsonb,
        ${Number(obj.sewaHours || 0)}
      )
      ON CONFLICT (id) DO UPDATE SET
        data = EXCLUDED.data,
        competency_tags = EXCLUDED.competency_tags,
        sewa_hours = EXCLUDED.sewa_hours
    `;
    return obj;
  },

  async approveById(id, now, schoolId = "ccws") {
    const sql = getSql();
    const rows = await sql`
      UPDATE activities
      SET data = data || ${JSON.stringify({ approved: true, approvedAt: now })}::jsonb
      WHERE id = ${id} AND school_id = ${schoolId}
      RETURNING data
    `;
    return rows[0] ? rows[0].data : null;
  },

  async deleteById(id, schoolId = "ccws") {
    const sql = getSql();
    const rows = await sql`DELETE FROM activities WHERE id = ${id} AND school_id = ${schoolId} RETURNING data`;
    return rows[0] ? rows[0].data : null;
  },

  async cancelDeleteById(id, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    await sql`
      UPDATE activities
      SET data = (data - 'deleteRequestedAt') || '{"deleteRequested": false}'::jsonb
      WHERE id = ${id} AND school_id = ${schoolId}
    `;
  },

  async requestDeleteById(id, now, clubId = null, schoolId = null) {
    const sql = getSql();
    let rows;
    if (clubId && schoolId) {
      rows = await sql`
        UPDATE activities
        SET data = data || ${JSON.stringify({ deleteRequested: true, deleteRequestedAt: now })}::jsonb
        WHERE id = ${id} AND LOWER(club_id) = LOWER(${clubId}) AND school_id = ${schoolId}
        RETURNING data
      `;
    } else if (clubId) {
      rows = await sql`
        UPDATE activities
        SET data = data || ${JSON.stringify({ deleteRequested: true, deleteRequestedAt: now })}::jsonb
        WHERE id = ${id} AND LOWER(club_id) = LOWER(${clubId})
        RETURNING data
      `;
    } else {
      rows = await sql`
        UPDATE activities
        SET data = data || ${JSON.stringify({ deleteRequested: true, deleteRequestedAt: now })}::jsonb
        WHERE id = ${id}
        RETURNING data
      `;
    }
    return rows[0] ? rows[0].data : null;
  }
};

const DEFAULT_VENUES = ["Auditorium", "Robotics Lab", "Science Lab", "Computer Lab", "AV Room", "Sports Ground", "Library Hall"];

function sanitizeBrandUrl(raw, fallback) {
  const s = String(raw || "").trim();
  if (!s) return fallback;
  if (/^https?:\/\/\S+$/i.test(s) || /^\/(?!\/)\S+$/.test(s) || /^[a-z0-9_-]+\/\S+$/i.test(s)) {
    return s.slice(0, 500);
  }
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(s) && s.length <= 280000) {
    return s;
  }
  return fallback;
}

function sanitizeBrandJson(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const str = (v, max = 160) => String(v ?? "").trim().slice(0, max);
  const strArr = (v, maxItems = 12, maxLen = 80) => {
    const arr = Array.isArray(v)
      ? v
      : (typeof v === "string" ? v.split(",") : []);
    return arr.map(x => str(x, maxLen)).filter(Boolean).slice(0, maxItems);
  };
  const out = {};
  if (raw.aiName !== undefined) out.aiName = str(raw.aiName, 60);
  if (raw.aiEnabled !== undefined) out.aiEnabled = Boolean(raw.aiEnabled);
  if (raw.welcomeHeadline !== undefined) out.welcomeHeadline = str(raw.welcomeHeadline, 120);
  if (raw.welcomeSubhead !== undefined) out.welcomeSubhead = str(raw.welcomeSubhead, 200);
  if (raw.manifestoLine !== undefined) out.manifestoLine = str(raw.manifestoLine, 120);
  if (raw.gradeRange !== undefined) out.gradeRange = str(raw.gradeRange, 40);
  if (raw.contactEmail !== undefined) out.contactEmail = str(raw.contactEmail, 120);
  if (raw.websiteUrl !== undefined) {
    const w = str(raw.websiteUrl, 240);
    out.websiteUrl = /^https?:\/\//i.test(w) ? w : "";
  }
  if (raw.onboardingComplete !== undefined) out.onboardingComplete = Boolean(raw.onboardingComplete);
  if (raw.presetName !== undefined) out.presetName = str(raw.presetName, 40);
  // Start page (start.html) editable copy
  if (raw.startExploreLabel !== undefined) out.startExploreLabel = str(raw.startExploreLabel, 32);
  if (raw.startExploreRole !== undefined) out.startExploreRole = str(raw.startExploreRole, 40);
  if (raw.startBelongLabel !== undefined) out.startBelongLabel = str(raw.startBelongLabel, 32);
  if (raw.startBelongRole !== undefined) out.startBelongRole = str(raw.startBelongRole, 40);
  if (raw.startLeadLabel !== undefined) out.startLeadLabel = str(raw.startLeadLabel, 32);
  if (raw.startLeadRole !== undefined) out.startLeadRole = str(raw.startLeadRole, 40);
  // Explore page (explore.html) editable copy
  if (raw.menuIndexTitle !== undefined) out.menuIndexTitle = str(raw.menuIndexTitle, 60);
  if (raw.presentsVerb !== undefined) out.presentsVerb = str(raw.presentsVerb, 40);
  if (raw.purposeLine1 !== undefined) out.purposeLine1 = str(raw.purposeLine1, 60);
  if (raw.purposeLine2 !== undefined) out.purposeLine2 = str(raw.purposeLine2, 60);
  if (raw.manifestoLine1 !== undefined) out.manifestoLine1 = str(raw.manifestoLine1, 60);
  if (raw.manifestoLine2 !== undefined) out.manifestoLine2 = str(raw.manifestoLine2, 60);
  if (raw.focusWords !== undefined) out.focusWords = strArr(raw.focusWords, 12, 32);
  if (raw.scrollCueText !== undefined) out.scrollCueText = str(raw.scrollCueText, 40);
  if (raw.deckHeading1 !== undefined) out.deckHeading1 = str(raw.deckHeading1, 60);
  if (raw.deckHeadingAccent !== undefined) out.deckHeadingAccent = str(raw.deckHeadingAccent, 40);
  if (raw.deckHeading2 !== undefined) out.deckHeading2 = str(raw.deckHeading2, 60);
  if (raw.aiOutroTitle !== undefined) out.aiOutroTitle = str(raw.aiOutroTitle, 100);
  if (raw.aiOutroSub !== undefined) out.aiOutroSub = str(raw.aiOutroSub, 200);
  if (raw.aiOutroCta !== undefined) out.aiOutroCta = str(raw.aiOutroCta, 60);
  if (raw.aiGreeting !== undefined) out.aiGreeting = str(raw.aiGreeting, 240);
  if (raw.aiStarterChips !== undefined) out.aiStarterChips = strArr(raw.aiStarterChips, 6, 80);
  return out;
}

const schoolConfig = {
  _mapRow(r, fallbackId = "ccws") {
    if (!r) {
      return {
        schoolId: fallbackId,
        schoolName: "Cambridge Court World School",
        shortName: "CCWS",
        tagline: "Co-Curricular Excellence · NEP 2020 & PARAKH Portal",
        logoUrl: "/images/favicon.jpg",
        crestUrl: "/images/ccws_badge.png",
        surfaceColor: "#FFFFFF",
        groundColor: "#F8F7F3",
        primaryColor: "#0F1C29",
        accentColor: "#8B1D2C",
        goldColor: "#B88C28",
        customDomain: "",
        peerChatEnabled: false,
        frameworkLabel: "SEWA",
        activeTerm: "2026-27-T1",
        venues: [...DEFAULT_VENUES],
        brand: {},
        updatedAt: new Date().toISOString()
      };
    }
    const venues = Array.isArray(r.venues) && r.venues.length ? r.venues : [...DEFAULT_VENUES];
    const brand = (r.brand_json && typeof r.brand_json === "object" && !Array.isArray(r.brand_json))
      ? r.brand_json
      : {};
    return {
      schoolId: r.school_id || fallbackId,
      schoolName: r.school_name || "Cambridge Court World School",
      shortName: r.short_name || "CCWS",
      tagline: r.tagline || "Co-Curricular Excellence · NEP 2020 & PARAKH Portal",
      logoUrl: r.logo_url || "/images/favicon.jpg",
      crestUrl: r.crest_url || "/images/ccws_badge.png",
      surfaceColor: r.surface_color || "#FFFFFF",
      groundColor: r.ground_color || "#F8F7F3",
      primaryColor: r.primary_color || "#0F1C29",
      accentColor: r.accent_color || "#8B1D2C",
      goldColor: r.gold_color || "#B88C28",
      customDomain: r.custom_domain || "",
      peerChatEnabled: Boolean(r.peer_chat_enabled),
      frameworkLabel: r.framework_label || "SEWA",
      activeTerm: r.active_term || "2026-27-T1",
      venues,
      brand,
      updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : ""
    };
  },

  async get(schoolId = "ccws") {
    const sql = getSql();
    const rows = await sql`
      SELECT school_id, school_name, short_name, tagline, logo_url, crest_url,
             surface_color, ground_color, primary_color, accent_color, gold_color,
             custom_domain, peer_chat_enabled, framework_label, active_term,
             venues, brand_json, updated_at
      FROM school_config WHERE school_id = ${schoolId} LIMIT 1
    `;
    return this._mapRow(rows[0], schoolId);
  },

  async findByHost(hostname = "") {
    const cleanHost = String(hostname || "").split(":")[0].trim().toLowerCase();
    if (!cleanHost) return null;
    const sql = getSql();
    const exactRows = await sql`
      SELECT school_id FROM school_config
      WHERE LOWER(custom_domain) = ${cleanHost} AND custom_domain != ''
      LIMIT 1
    `;
    if (exactRows[0]?.school_id) return exactRows[0].school_id;
    const sub = cleanHost.split(".")[0];
    if (sub && sub !== "localhost" && sub !== "127" && sub !== "www") {
      const subRows = await sql`SELECT school_id FROM school_config WHERE LOWER(school_id) = ${sub} LIMIT 1`;
      if (subRows[0]?.school_id) return subRows[0].school_id;
    }
    return null;
  },

  async listSchools() {
    const sql = getSql();
    const rows = await sql`
      SELECT school_id, school_name, short_name, tagline, logo_url, crest_url,
             surface_color, ground_color, primary_color, accent_color, gold_color,
             custom_domain, peer_chat_enabled, framework_label, active_term,
             venues, brand_json, updated_at
      FROM school_config ORDER BY school_id ASC
    `;
    return rows.map(r => this._mapRow(r, r.school_id));
  },

  async getAdminAuth(schoolId = "ccws") {
    const sql = getSql();
    const rows = await sql`SELECT school_id, admin_password_hash FROM school_config WHERE school_id = ${schoolId} LIMIT 1`;
    return rows[0] ? { schoolId: rows[0].school_id, adminPasswordHash: rows[0].admin_password_hash || "" } : null;
  },

  async update(schoolId = "ccws", {
    schoolName, shortName, tagline, logoUrl, crestUrl,
    surfaceColor, groundColor, primaryColor, accentColor, goldColor, customDomain,
    peerChatEnabled, frameworkLabel, brand,
    activeTerm, venues, adminPasswordHash, actorId = "admin", ipAddress = ""
  } = {}) {
    const sql = getSql();
    const cur = await this.get(schoolId);
    const curAuth = await this.getAdminAuth(schoolId);
    const cleanHex = (v, fb) => /^#[0-9a-f]{3,8}$/i.test(String(v || "").trim()) ? String(v).trim() : fb;

    const nextName = schoolName !== undefined && String(schoolName).trim() ? String(schoolName).trim().slice(0, 140) : cur.schoolName;
    const nextShort = shortName !== undefined && String(shortName).trim() ? String(shortName).trim().slice(0, 24) : cur.shortName;
    const nextTag = tagline !== undefined ? String(tagline).trim().slice(0, 180) : cur.tagline;
    const nextLogo = logoUrl !== undefined ? sanitizeBrandUrl(logoUrl, cur.logoUrl) : cur.logoUrl;
    const nextCrest = crestUrl !== undefined ? sanitizeBrandUrl(crestUrl, cur.crestUrl) : cur.crestUrl;
    const nextSurface = surfaceColor !== undefined ? cleanHex(surfaceColor, cur.surfaceColor || "#FFFFFF") : (cur.surfaceColor || "#FFFFFF");
    const nextGround = groundColor !== undefined ? cleanHex(groundColor, cur.groundColor || "#F8F7F3") : (cur.groundColor || "#F8F7F3");
    const nextPrim = primaryColor !== undefined ? cleanHex(primaryColor, cur.primaryColor) : cur.primaryColor;
    const nextAcc = accentColor !== undefined ? cleanHex(accentColor, cur.accentColor) : cur.accentColor;
    const nextGold = goldColor !== undefined ? cleanHex(goldColor, cur.goldColor) : cur.goldColor;
    const nextDomain = customDomain !== undefined ? String(customDomain || "").trim().toLowerCase().slice(0, 120) : cur.customDomain;
    const nextTerm = activeTerm !== undefined && String(activeTerm).trim() ? String(activeTerm).trim().slice(0, 32) : cur.activeTerm;
    const nextVenues = Array.isArray(venues)
      ? Array.from(new Set(venues.map(v => String(v || "").trim()).filter(Boolean))).slice(0, 40)
      : cur.venues;
    if (!nextVenues.length) throw new Error("At least one school venue is required.");
    const nextHash = adminPasswordHash !== undefined ? String(adminPasswordHash) : (curAuth?.adminPasswordHash || "");
    const nextPeerChat = peerChatEnabled !== undefined ? Boolean(peerChatEnabled) : Boolean(cur.peerChatEnabled);
    const nextFramework = ["SEWA", "SUPW", "CAS"].includes(String(frameworkLabel || "").toUpperCase())
      ? String(frameworkLabel).toUpperCase()
      : (cur.frameworkLabel || "SEWA");
    const nextBrand = brand !== undefined
      ? { ...(cur.brand || {}), ...sanitizeBrandJson(brand) }
      : (cur.brand || {});

    await sql`
      INSERT INTO school_config (
        school_id, school_name, short_name, tagline, logo_url, crest_url,
        surface_color, ground_color, primary_color, accent_color, gold_color, custom_domain,
        peer_chat_enabled, framework_label, active_term, venues, brand_json, admin_password_hash, updated_at
      ) VALUES (
        ${schoolId}, ${nextName}, ${nextShort}, ${nextTag}, ${nextLogo}, ${nextCrest},
        ${nextSurface}, ${nextGround}, ${nextPrim}, ${nextAcc}, ${nextGold}, ${nextDomain},
        ${nextPeerChat}, ${nextFramework}, ${nextTerm}, ${JSON.stringify(nextVenues)}::jsonb,
        ${JSON.stringify(nextBrand)}::jsonb, ${nextHash}, NOW()
      )
      ON CONFLICT (school_id) DO UPDATE SET
        school_name = EXCLUDED.school_name,
        short_name = EXCLUDED.short_name,
        tagline = EXCLUDED.tagline,
        logo_url = EXCLUDED.logo_url,
        crest_url = EXCLUDED.crest_url,
        surface_color = EXCLUDED.surface_color,
        ground_color = EXCLUDED.ground_color,
        primary_color = EXCLUDED.primary_color,
        accent_color = EXCLUDED.accent_color,
        gold_color = EXCLUDED.gold_color,
        custom_domain = EXCLUDED.custom_domain,
        peer_chat_enabled = EXCLUDED.peer_chat_enabled,
        framework_label = EXCLUDED.framework_label,
        active_term = EXCLUDED.active_term,
        venues = EXCLUDED.venues,
        brand_json = EXCLUDED.brand_json,
        admin_password_hash = EXCLUDED.admin_password_hash,
        updated_at = NOW()
    `;

    await logAuditEvent({
      schoolId,
      actorRole: "admin",
      actorId,
      action: adminPasswordHash ? "admin.password_changed" : "school.config_updated",
      targetType: "school_config",
      targetId: schoolId,
      metadata: adminPasswordHash ? {} : { schoolName: nextName, activeTerm: nextTerm, venuesCount: nextVenues.length, customDomain: nextDomain },
      ipAddress
    });

    return this.get(schoolId);
  },

  async createTenant({
    schoolId,
    schoolName,
    shortName,
    tagline,
    logoUrl,
    crestUrl,
    surfaceColor,
    groundColor,
    primaryColor,
    accentColor,
    goldColor,
    customDomain,
    peerChatEnabled,
    frameworkLabel,
    brand,
    activeTerm = "2026-27-T1",
    venues = DEFAULT_VENUES,
    housesList = null,
    adminPasswordHash,
    actorId = "admin",
    ipAddress = ""
  }) {
    const cleanId = String(schoolId || "").toLowerCase().trim().replace(/[^a-z0-9_-]/g, "");
    if (!cleanId || cleanId.length < 2) throw new Error("Valid school ID slug (2+ chars) is required.");
    const sql = getSql();
    const exists = await sql`SELECT school_id FROM school_config WHERE school_id = ${cleanId} LIMIT 1`;
    if (exists.length) throw new Error(`School "${cleanId}" already exists.`);

    const created = await this.update(cleanId, {
      schoolName: schoolName || cleanId.toUpperCase(),
      shortName: shortName || cleanId.slice(0, 6).toUpperCase(),
      tagline,
      logoUrl,
      crestUrl,
      surfaceColor,
      groundColor,
      primaryColor,
      accentColor,
      goldColor,
      customDomain,
      peerChatEnabled,
      frameworkLabel,
      brand,
      activeTerm,
      venues,
      adminPasswordHash,
      actorId,
      ipAddress
    });

    await houses.saveConfig({
      schoolId: cleanId,
      housesList: Array.isArray(housesList) && housesList.length >= 2 ? housesList : DEFAULT_HOUSE_CONFIG.houses,
      pointRules: DEFAULT_HOUSE_CONFIG.pointRules,
      actorId,
      ipAddress
    });

    await logAuditEvent({
      schoolId: cleanId,
      actorRole: "admin",
      actorId,
      action: "school.tenant_provisioned",
      targetType: "school_config",
      targetId: cleanId,
      metadata: { schoolName: created.schoolName, customDomain: created.customDomain },
      ipAddress
    });

    return created;
  }
};

function sanitizeClubPageJson(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const str = (v, max = 140) => String(v ?? "").trim().slice(0, max);
  const allowedDiagrams = new Set(["bulb", "waveform", "stage", "circuit", "salon", "arc", "waves", "nib", "logic", "track", "knife", "flavor", "bowl", "plate", "press"]);
  const allowedIcons = new Set(["spark", "wrench", "compass", "trophy", "mic", "search", "globe", "cpu"]);
  const out = {};
  if (raw.happeningsHeading !== undefined) out.happeningsHeading = str(raw.happeningsHeading, 80);
  if (raw.reasonsNote !== undefined) out.reasonsNote = str(raw.reasonsNote, 100);
  if (Array.isArray(raw.steps)) {
    out.steps = raw.steps
      .slice(0, 4)
      .map((s, idx) => ({
        label: str(s?.label || `0${idx + 1}`, 32),
        title: str(s?.title, 48),
        note: str(s?.note, 90),
        diagram: allowedDiagrams.has(String(s?.diagram || "")) ? String(s.diagram) : ["bulb", "circuit", "salon", "stage"][idx % 4]
      }))
      .filter(s => s.title);
  }
  if (Array.isArray(raw.bestFor)) {
    out.bestFor = raw.bestFor
      .slice(0, 4)
      .map((r, idx) => ({
        title: str(r?.title, 48),
        desc: str(r?.desc, 160),
        icon: allowedIcons.has(String(r?.icon || "")) ? String(r.icon) : ["spark", "wrench", "compass", "trophy"][idx % 4]
      }))
      .filter(r => r.title);
  }
  return out;
}

const clubs = {
  _mapRow(r, includeSecret = false) {
    if (!r) return null;
    const obj = {
      schoolId: r.school_id || "ccws",
      clubId: r.club_id,
      name: r.name,
      formattedName: r.formatted_name || r.name,
      category: r.category || "General",
      desc: r.desc_text || "",
      color: r.color || "#1B2A3A",
      bg: r.bg || "rgba(27,42,58,0.1)",
      border: r.border || "rgba(27,42,58,0.2)",
      img: r.img || "images/favicon.jpg",
      link: r.link || `club.html?club=${r.club_id}`,
      joinLink: r.join_link || "",
      mentorName: r.mentor_name || "",
      timings: r.timings || "",
      grades: r.grades || "",
      day: r.day || "",
      order: Number(r.sort_order ?? 99),
      active: r.active !== false,
      pageContent: r.page_json && typeof r.page_json === "object" ? r.page_json : {}
    };
    if (includeSecret) {
      obj.passwordHash = r.password_hash || "";
    }
    return obj;
  },

  async findAll({ schoolId = "ccws", includeInactive = false } = {}) {
    const sql = getSql();
    const rows = includeInactive
      ? await sql`SELECT * FROM clubs WHERE school_id = ${schoolId} ORDER BY sort_order ASC, name ASC`
      : await sql`SELECT * FROM clubs WHERE school_id = ${schoolId} AND active = TRUE ORDER BY sort_order ASC, name ASC`;
    return rows.map(r => this._mapRow(r, false));
  },

  async findById(clubId, schoolId = "ccws") {
    const sql = getSql();
    const cid = String(clubId || "").toLowerCase().trim();
    const rows = await sql`
      SELECT * FROM clubs WHERE school_id = ${schoolId} AND LOWER(club_id) = ${cid} LIMIT 1
    `;
    return rows[0] ? this._mapRow(rows[0], false) : null;
  },

  async getMentorAuth(clubId, schoolId = "ccws") {
    const sql = getSql();
    const cid = String(clubId || "").toLowerCase().trim();
    const rows = await sql`
      SELECT * FROM clubs WHERE school_id = ${schoolId} AND LOWER(club_id) = ${cid} LIMIT 1
    `;
    return rows[0] ? this._mapRow(rows[0], true) : null;
  },

  async create(clubData, schoolId = "ccws") {
    const sql = getSql();
    const cid = String(clubData.clubId || "").toLowerCase().trim();
    const color = clubData.color || "#1B2A3A";
    const cntRows = await sql`SELECT COALESCE(MAX(sort_order), 0)::int AS m FROM clubs WHERE school_id = ${schoolId}`;
    const order = clubData.order !== undefined ? Number(clubData.order) : (Number(cntRows[0]?.m || 0) + 1);
    const pageJson = sanitizeClubPageJson(clubData.pageContent || clubData.pageJson);
    const rows = await sql`
      INSERT INTO clubs (
        school_id, club_id, name, formatted_name, category, desc_text, color, bg, border,
        img, link, join_link, mentor_name, password_hash, timings, grades, day, sort_order, active, page_json
      ) VALUES (
        ${schoolId}, ${cid}, ${String(clubData.name || cid)},
        ${String(clubData.formattedName || clubData.name || cid)},
        ${String(clubData.category || "General")}, ${String(clubData.desc || "")}, ${color},
        ${String(clubData.bg || `${color}1a`)}, ${String(clubData.border || `${color}33`)},
        ${String(clubData.img || "images/favicon.jpg")}, ${String(clubData.link || `club.html?club=${cid}`)},
        ${String(clubData.joinLink || "")}, ${String(clubData.mentorName || "")},
        ${String(clubData.passwordHash || "")}, ${String(clubData.timings || "")},
        ${String(clubData.grades || "")}, ${String(clubData.day || "")}, ${order}, TRUE,
        ${JSON.stringify(pageJson)}::jsonb
      )
      RETURNING *
    `;
    return this._mapRow(rows[0], false);
  },

  async update(clubId, patch, schoolId = "ccws") {
    const sql = getSql();
    const cid = String(clubId || "").toLowerCase().trim();
    const existing = await this.getMentorAuth(cid, schoolId);
    const color = patch.color || existing?.color || "#1B2A3A";
    const nextName = patch.name !== undefined ? String(patch.name).trim() : (existing?.name || cid);
    const pageJson = patch.pageContent !== undefined
      ? sanitizeClubPageJson(patch.pageContent)
      : (existing?.pageContent || {});
    const rows = await sql`
      INSERT INTO clubs (
        school_id, club_id, name, formatted_name, category, desc_text, color, bg, border,
        img, link, join_link, mentor_name, password_hash, timings, grades, day, sort_order, active, page_json, updated_at
      ) VALUES (
        ${schoolId}, ${cid}, ${nextName},
        ${String(patch.formattedName !== undefined ? patch.formattedName : (existing?.formattedName || nextName))},
        ${String(patch.category !== undefined ? patch.category : (existing?.category || "General"))},
        ${String(patch.desc !== undefined ? patch.desc : (existing?.desc || ""))},
        ${color},
        ${String(patch.bg || `${color}1a`)},
        ${String(patch.border || `${color}33`)},
        ${String(patch.img !== undefined ? patch.img : (existing?.img || "images/favicon.jpg"))},
        ${String(patch.link !== undefined ? patch.link : (existing?.link || `club.html?club=${cid}`))},
        ${String(patch.joinLink !== undefined ? patch.joinLink : (existing?.joinLink || ""))},
        ${String(patch.mentorName !== undefined ? patch.mentorName : (existing?.mentorName || ""))},
        ${String(patch.passwordHash || existing?.passwordHash || "")},
        ${String(patch.timings !== undefined ? patch.timings : (existing?.timings || ""))},
        ${String(patch.grades !== undefined ? patch.grades : (existing?.grades || ""))},
        ${String(patch.day !== undefined ? patch.day : (existing?.day || ""))},
        ${Number(patch.order !== undefined ? patch.order : (existing?.order ?? 99))},
        ${patch.active !== undefined ? Boolean(patch.active) : true},
        ${JSON.stringify(pageJson)}::jsonb,
        NOW()
      )
      ON CONFLICT (school_id, club_id) DO UPDATE SET
        name = EXCLUDED.name,
        formatted_name = EXCLUDED.formatted_name,
        category = EXCLUDED.category,
        desc_text = EXCLUDED.desc_text,
        color = EXCLUDED.color,
        bg = EXCLUDED.bg,
        border = EXCLUDED.border,
        img = EXCLUDED.img,
        link = EXCLUDED.link,
        join_link = EXCLUDED.join_link,
        mentor_name = EXCLUDED.mentor_name,
        password_hash = EXCLUDED.password_hash,
        timings = EXCLUDED.timings,
        grades = EXCLUDED.grades,
        day = EXCLUDED.day,
        sort_order = EXCLUDED.sort_order,
        active = EXCLUDED.active,
        page_json = EXCLUDED.page_json,
        updated_at = NOW()
      RETURNING *
    `;
    return this._mapRow(rows[0], false);
  },

  async deleteById(clubId, schoolId = "ccws") {
    const sql = getSql();
    const cid = String(clubId || "").toLowerCase().trim();
    const rows = await sql`
      DELETE FROM clubs WHERE school_id = ${schoolId} AND LOWER(club_id) = ${cid} RETURNING club_id
    `;
    return rows.length > 0;
  }
};

const settings = {
  async findByClub(clubId, schoolId = "ccws") {
    const sql = getSql();
    const rows = await sql`SELECT * FROM club_settings WHERE school_id = ${schoolId} AND club_id = ${clubId}`;
    if (!rows[0]) return null;
    return {
      schoolId: rows[0].school_id || schoolId,
      clubId: rows[0].club_id,
      memberPasswordHash: rows[0].member_password_hash,
      updatedAt: rows[0].updated_at
    };
  },

  async upsertPassword(clubId, hash, updatedAt, schoolId = "ccws") {
    const sql = getSql();
    await sql`
      INSERT INTO club_settings (club_id, school_id, member_password_hash, updated_at)
      VALUES (${clubId}, ${schoolId}, ${hash}, ${updatedAt})
      ON CONFLICT (school_id, club_id) DO UPDATE SET
        member_password_hash = EXCLUDED.member_password_hash,
        updated_at = EXCLUDED.updated_at
    `;
  }
};

const members = {
  async countByClub(clubId, onlyActive = false, schoolId = "ccws") {
    const sql = getSql();
    const rows = onlyActive
      ? await sql`SELECT COUNT(*)::int AS cnt FROM club_members WHERE school_id = ${schoolId} AND club_id = ${clubId} AND status = 'active'`
      : await sql`SELECT COUNT(*)::int AS cnt FROM club_members WHERE school_id = ${schoolId} AND club_id = ${clubId}`;
    return rows[0]?.cnt || 0;
  },

  async insertMany(docs) {
    if (!docs.length) return;
    const txSchoolId = String(docs[0]?.schoolId || "ccws").trim().toLowerCase();
    await withTransaction(async txSql => {
      for (const m of docs) {
        const id = uuidv4();
        await txSql`
          INSERT INTO club_members (
            id, school_id, club_id, enrollment_no, name, grade, section, password_hash, role, house, status, added_by, added_at
          ) VALUES (
            ${id}, ${m.schoolId || "ccws"}, ${m.clubId}, ${m.enrollmentNo}, ${m.name || ""}, ${m.grade || ""}, ${m.section || ""},
            ${m.passwordHash || null}, ${m.role || "member"}, ${m.house || ""}, ${m.status || "active"},
            ${m.addedBy || "seed"}, ${m.addedAt || new Date().toISOString()}
          )
          ON CONFLICT (school_id, club_id, enrollment_no) DO NOTHING
        `;
      }
    }, { schoolId: txSchoolId });
  },

  async findOne(clubId, enrollmentNo, schoolId = "ccws") {
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_members WHERE school_id = ${schoolId} AND club_id = ${clubId} AND enrollment_no = ${enrollmentNo}
    `;
    return mapMemberRow(rows[0]);
  },

  async findByEnrollmentAcrossSchool(enrollmentNo, schoolId = "ccws") {
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_members
      WHERE school_id = ${schoolId} AND enrollment_no = ${enrollmentNo}
      ORDER BY added_at ASC
    `;
    return rows.map(mapMemberRow);
  },

  async findActiveByClub(clubId, schoolId = "ccws") {
    const sql = getSql();
    const rows = await sql`SELECT * FROM club_members WHERE school_id = ${schoolId} AND club_id = ${clubId} AND status = 'active'`;
    return rows.map(mapMemberRow);
  },

  async findNonRevokedByClub(clubId, schoolId = "ccws") {
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_members
      WHERE school_id = ${schoolId} AND club_id = ${clubId} AND status != 'revoked'
      ORDER BY name ASC, enrollment_no ASC
    `;
    return rows.map(mapMemberRow);
  },

  async findAllWithoutHash(clubId, schoolId = "ccws") {
    const sql = getSql();
    const rows = await sql`
      SELECT id, school_id, club_id, enrollment_no, name, grade, section, role, status, house, bio, guardian_consent, portfolio_public, added_by, added_at, last_login_at
      FROM club_members WHERE school_id = ${schoolId} AND club_id = ${clubId}
    `;
    return rows.map(mapMemberRow);
  },

  async updateConsent({ schoolId = "ccws", clubId, enrollmentNo, guardianConsent, portfolioPublic }) {
    const sql = getSql();
    const existing = await this.findOne(clubId, enrollmentNo, schoolId);
    if (!existing || existing.status === "revoked") return null;
    const nextConsent = guardianConsent !== undefined ? Boolean(guardianConsent) : existing.guardianConsent;
    const nextPublic = portfolioPublic !== undefined ? (nextConsent ? Boolean(portfolioPublic) : false) : (nextConsent ? existing.portfolioPublic : false);
    const rows = await sql`
      UPDATE club_members
      SET guardian_consent = ${nextConsent}, portfolio_public = ${nextPublic}
      WHERE school_id = ${schoolId} AND club_id = ${clubId} AND enrollment_no = ${enrollmentNo}
      RETURNING *
    `;
    return mapMemberRow(rows[0]);
  },

  async updateContact({ schoolId = "ccws", clubId, enrollmentNo, parentPhone, guardianEmail }) {
    const sql = getSql();
    const existing = await this.findOne(clubId, enrollmentNo, schoolId);
    if (!existing || existing.status === "revoked") return null;
    const cleanPhone = parentPhone !== undefined
      ? String(parentPhone || "").replace(/[^0-9+]/g, "").slice(0, 20)
      : (existing.parentPhone || "");
    const cleanEmail = guardianEmail !== undefined
      ? String(guardianEmail || "").trim().slice(0, 140)
      : (existing.guardianEmail || "");
    const rows = await sql`
      UPDATE club_members
      SET parent_phone = ${cleanPhone}, guardian_email = ${cleanEmail}
      WHERE school_id = ${schoolId} AND club_id = ${clubId} AND enrollment_no = ${enrollmentNo}
      RETURNING *
    `;
    return mapMemberRow(rows[0]);
  },

  async updateLastLogin(clubId, enrollmentNo, iso, schoolId = "ccws") {
    const sql = getSql();
    await sql`
      UPDATE club_members SET last_login_at = ${iso}
      WHERE school_id = ${schoolId} AND club_id = ${clubId} AND enrollment_no = ${enrollmentNo}
    `;
  },

  async demoteRole(clubId, role, exceptEnrollmentNo = null, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    if (exceptEnrollmentNo) {
      await sql`
        UPDATE club_members SET role = 'member'
        WHERE school_id = ${schoolId} AND club_id = ${clubId} AND role = ${role} AND enrollment_no != ${exceptEnrollmentNo}
      `;
    } else {
      await sql`
        UPDATE club_members SET role = 'member'
        WHERE school_id = ${schoolId} AND club_id = ${clubId} AND role = ${role}
      `;
    }
  },

  async upsertMember({ schoolId, clubId, enrollmentNo, name, grade, section, passwordHash, role, house = "", parentPhone = "", guardianEmail = "", addedBy, addedAt }) {
    if (!schoolId) throw new Error("schoolId is required");
    const cleanPhone = String(parentPhone || "").replace(/[^0-9+]/g, "").slice(0, 20);
    const cleanEmail = String(guardianEmail || "").trim().slice(0, 140);
    return withTransaction(async txSql => {
      const existingRows = await txSql`
        SELECT id FROM club_members WHERE school_id = ${schoolId} AND club_id = ${clubId} AND enrollment_no = ${enrollmentNo} LIMIT 1
      `;
      const existed = existingRows.length > 0;

      if (role === "president" || role === "vice_president") {
        await txSql`
          UPDATE club_members SET role = 'member'
          WHERE school_id = ${schoolId} AND club_id = ${clubId} AND role = ${role} AND enrollment_no != ${enrollmentNo}
        `;
      }

      const id = uuidv4();
      const rows = await txSql`
        INSERT INTO club_members (
          id, school_id, club_id, enrollment_no, name, grade, section, password_hash, role, house, parent_phone, guardian_email, status, added_by, added_at
        ) VALUES (
          ${id}, ${schoolId}, ${clubId}, ${enrollmentNo}, ${name || ""}, ${grade || ""}, ${section || ""},
          ${passwordHash}, ${role}, ${house || ""}, ${cleanPhone}, ${cleanEmail}, 'active', ${addedBy || "mentor"}, ${addedAt}
        )
        ON CONFLICT (school_id, club_id, enrollment_no) DO UPDATE SET
          status = 'active',
          role = EXCLUDED.role,
          name = CASE WHEN EXCLUDED.name != '' THEN EXCLUDED.name ELSE club_members.name END,
          grade = CASE WHEN EXCLUDED.grade != '' THEN EXCLUDED.grade ELSE club_members.grade END,
          section = CASE WHEN EXCLUDED.section != '' THEN EXCLUDED.section ELSE club_members.section END,
          house = CASE WHEN EXCLUDED.house != '' THEN EXCLUDED.house ELSE club_members.house END,
          parent_phone = CASE WHEN EXCLUDED.parent_phone != '' THEN EXCLUDED.parent_phone ELSE club_members.parent_phone END,
          guardian_email = CASE WHEN EXCLUDED.guardian_email != '' THEN EXCLUDED.guardian_email ELSE club_members.guardian_email END,
          password_hash = EXCLUDED.password_hash
        RETURNING *
      `;
      return { existed, member: mapMemberRow(rows[0]) };
    }, { schoolId });
  },

  async resetPassword(clubId, enrollmentNo, passwordHash, schoolId = "ccws") {
    const sql = getSql();
    const rows = await sql`
      UPDATE club_members SET password_hash = ${passwordHash}, status = 'active'
      WHERE school_id = ${schoolId} AND club_id = ${clubId} AND enrollment_no = ${enrollmentNo}
      RETURNING *
    `;
    return mapMemberRow(rows[0]);
  },

  async updatePassword(clubId, enrollmentNo, passwordHash, schoolId = "ccws") {
    const sql = getSql();
    const rows = await sql`
      UPDATE club_members SET password_hash = ${passwordHash}
      WHERE school_id = ${schoolId} AND club_id = ${clubId} AND enrollment_no = ${enrollmentNo}
      RETURNING *
    `;
    return mapMemberRow(rows[0]);
  },

  async updateRole(clubId, enrollmentNo, role, schoolId = "ccws") {
    return withTransaction(async txSql => {
      if (role === "president" || role === "vice_president") {
        await txSql`
          UPDATE club_members SET role = 'member'
          WHERE school_id = ${schoolId} AND club_id = ${clubId} AND role = ${role} AND enrollment_no != ${enrollmentNo}
        `;
      }
      const rows = await txSql`
        UPDATE club_members SET role = ${role}, status = 'active'
        WHERE school_id = ${schoolId} AND club_id = ${clubId} AND enrollment_no = ${enrollmentNo}
        RETURNING *
      `;
      return mapMemberRow(rows[0]);
    }, { schoolId });
  },

  async updateHouse(clubId, enrollmentNo, house, schoolId = "ccws") {
    const sql = getSql();
    const cleanHouse = String(house || "").trim().slice(0, 32);
    const rows = await sql`
      UPDATE club_members SET house = ${cleanHouse}
      WHERE school_id = ${schoolId} AND club_id = ${clubId} AND enrollment_no = ${enrollmentNo}
      RETURNING *
    `;
    return mapMemberRow(rows[0]);
  },

  async bulkImport({
    schoolId = "ccws",
    defaultClubId = "",
    rows = [],
    addedBy = "coordinator",
    resetExisting = false,
    autoCreateClubs = false,
    passwordPrefix = "",
    resolveClubMetaFn = null
  }) {
    const housesCfg = await houses.getConfig(schoolId);
    const schoolCfgRow = autoCreateClubs ? await schoolConfig.get(schoolId) : null;
    const houseNames = (housesCfg.houses || []).map(h => h.name).filter(Boolean);
    const now = new Date().toISOString();
    const credentials = [];
    const createdClubs = [];
    const errors = [];
    let importedCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    const cleanPfx = String(passwordPrefix || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 4).toUpperCase();

    return withTransaction(async txSql => {
      // Pre-fetch existing members and clubs in 2 queries instead of N+1
      const [existingMembersRows, existingClubsRows] = await Promise.all([
        txSql`SELECT club_id, enrollment_no, status, last_login_at, password_hash FROM club_members WHERE school_id = ${schoolId}`,
        txSql`SELECT club_id, name, color FROM clubs WHERE school_id = ${schoolId}`
      ]);
      const existingMemberMap = new Map();
      for (const em of existingMembersRows) {
        existingMemberMap.set(`${String(em.club_id).toLowerCase()}::${String(em.enrollment_no).toUpperCase()}`, em);
      }
      const existingClubMap = new Map();
      for (const ec of existingClubsRows) {
        existingClubMap.set(String(ec.club_id).toLowerCase(), ec);
      }

      for (let i = 0; i < rows.length; i++) {
        const raw = rows[i] || {};
        const rawClub = String(raw.clubId || raw.club || raw.society || defaultClubId || "").trim();
        const cid = rawClub.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
        const enrollmentNo = String(raw.enrollmentNo || raw.enrollment_no || raw.admissionNo || raw.admission_no || raw.rollNo || raw.studentId || raw.id || "")
          .trim()
          .toUpperCase()
          .replace(/[^A-Z0-9\-\/]/g, "");
        const name = String(raw.name || raw.studentName || raw.student_name || raw.fullName || raw.full_name || "").trim().slice(0, 120);
        const grade = String(raw.grade || raw.class || "").trim().slice(0, 16);
        const section = String(raw.section || raw.div || "").trim().toUpperCase().slice(0, 12);
        const rawRole = String(raw.role || "member").toLowerCase().trim();
        const role = ["president", "vice_president", "member"].includes(rawRole) ? rawRole : "member";

        if (!cid) {
          skippedCount++;
          errors.push({ row: i + 1, enrollmentNo, reason: "Missing clubId" });
          continue;
        }
        if (!enrollmentNo || enrollmentNo.length < 3 || !name) {
          skippedCount++;
          errors.push({ row: i + 1, enrollmentNo, reason: "Valid enrollment number (min 3 chars) and student name required" });
          continue;
        }

        if (autoCreateClubs && !existingClubMap.has(cid)) {
          const prettyName = rawClub && !/^[a-z0-9_-]+$/.test(rawClub)
            ? rawClub.slice(0, 60)
            : cid.split(/[-_]/).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
          const mentorChars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
          let mentorSuffix = "";
          for (let k = 0; k < 8; k++) mentorSuffix += mentorChars[crypto.randomInt(0, mentorChars.length)];
          const mentorPassword = `${cleanPfx || "SCH"}-${mentorSuffix}`;
          const clubColor = schoolCfgRow?.accentColor || "#8B1D2C";
          const clubImg = schoolCfgRow?.logoUrl || schoolCfgRow?.crestUrl || "images/favicon.jpg";
          await txSql`
            INSERT INTO clubs (
              school_id, club_id, name, formatted_name, category, desc_text, color, bg, border,
              img, link, join_link, mentor_name, password_hash, timings, grades, day, sort_order, active
            ) VALUES (
              ${schoolId}, ${cid}, ${prettyName}, ${prettyName}, 'General',
              ${`Student-led ${prettyName} society.`}, ${clubColor}, ${`${clubColor}1a`}, ${`${clubColor}33`},
              ${clubImg}, ${`club.html?club=${encodeURIComponent(cid)}&school=${encodeURIComponent(schoolId)}`},
              '', 'Faculty Mentor', ${await bcrypt.hash(mentorPassword, 10)}, '', '', '', ${existingClubMap.size + 1}, TRUE
            )
            ON CONFLICT (school_id, club_id) DO NOTHING
          `;
          existingClubMap.set(cid, { club_id: cid, name: prettyName, color: clubColor });
          createdClubs.push({ clubId: cid, name: prettyName, mentorPassword });
        }

        let resolvedHouse = "";
        if (raw.house) {
          const rClean = String(raw.house).trim().toLowerCase();
          const matched = houseNames.find(h => h.toLowerCase() === rClean);
          resolvedHouse = matched || String(raw.house).trim().slice(0, 32);
        } else if (houseNames.length) {
          resolvedHouse = houseNames[i % houseNames.length];
        }

        if (role === "president" || role === "vice_president") {
          await txSql`
            UPDATE club_members SET role = 'member'
            WHERE school_id = ${schoolId} AND club_id = ${cid} AND role = ${role} AND enrollment_no != ${enrollmentNo}
          `;
        }

        const key = `${cid}::${enrollmentNo}`;
        const existingRec = existingMemberMap.get(key);
        const existed = Boolean(existingRec);
        const shouldIssuePassword = !existed || resetExisting || !existingRec?.last_login_at;
        const plainPassword = shouldIssuePassword ? generateReadableStudentPassword(cleanPfx || cid) : "";
        const pwdHash = shouldIssuePassword ? await bcrypt.hash(plainPassword, 10) : existingRec.password_hash;

        const parentPhone = String(raw.parentPhone || raw.parent_phone || raw.fatherMobile || raw.father_mobile || raw.motherMobile || raw.mother_mobile || raw.guardianPhone || raw.mobile_no || raw.phone || "")
          .replace(/[^0-9+]/g, "")
          .slice(0, 20);
        const guardianEmail = String(raw.guardianEmail || raw.guardian_email || raw.parentEmail || raw.parent_email || raw.email || "")
          .trim()
          .slice(0, 140);

        await txSql`
          INSERT INTO club_members (
            id, school_id, club_id, enrollment_no, name, grade, section, password_hash, role, house, parent_phone, guardian_email, status, added_by, added_at
          ) VALUES (
            ${uuidv4()}, ${schoolId}, ${cid}, ${enrollmentNo}, ${name}, ${grade}, ${section},
            ${pwdHash}, ${role}, ${resolvedHouse}, ${parentPhone}, ${guardianEmail}, 'active', ${addedBy}, ${now}
          )
          ON CONFLICT (school_id, club_id, enrollment_no) DO UPDATE SET
            status = 'active',
            name = CASE WHEN EXCLUDED.name != '' THEN EXCLUDED.name ELSE club_members.name END,
            grade = CASE WHEN EXCLUDED.grade != '' THEN EXCLUDED.grade ELSE club_members.grade END,
            section = CASE WHEN EXCLUDED.section != '' THEN EXCLUDED.section ELSE club_members.section END,
            house = CASE WHEN EXCLUDED.house != '' THEN EXCLUDED.house ELSE club_members.house END,
            parent_phone = CASE WHEN EXCLUDED.parent_phone != '' THEN EXCLUDED.parent_phone ELSE club_members.parent_phone END,
            guardian_email = CASE WHEN EXCLUDED.guardian_email != '' THEN EXCLUDED.guardian_email ELSE club_members.guardian_email END,
            role = CASE WHEN EXCLUDED.role != 'member' THEN EXCLUDED.role ELSE club_members.role END,
            password_hash = EXCLUDED.password_hash
        `;

        existingMemberMap.set(key, {
          club_id: cid,
          enrollment_no: enrollmentNo,
          status: "active",
          last_login_at: existingRec?.last_login_at || "",
          password_hash: pwdHash
        });

        if (existed) updatedCount++;
        else importedCount++;

        const knownClub = existingClubMap.get(cid);
        const meta = knownClub ? { name: knownClub.name } : (resolveClubMetaFn ? resolveClubMetaFn(cid, schoolId) : { name: cid });
        credentials.push({
          enrollmentNo,
          name,
          grade,
          section,
          house: resolvedHouse,
          role,
          clubId: cid,
          clubName: meta.name || cid,
          password: plainPassword || "(existing account — unchanged)",
          alreadyActivated: Boolean(existed && existingRec?.last_login_at && !resetExisting)
        });
      }

      return { importedCount, updatedCount, skippedCount, createdClubs, credentials, errors };
    }, { schoolId });
  },

  async issuePendingCredentialSlips({ schoolId = "ccws", clubId, resolveClubMetaFn = null }) {
    const sql = getSql();
    const cid = String(clubId || "").toLowerCase().trim();
    const rows = await sql`
      SELECT * FROM club_members
      WHERE school_id = ${schoolId} AND club_id = ${cid} AND status = 'active' AND (last_login_at IS NULL OR last_login_at = '')
      ORDER BY grade ASC, section ASC, name ASC
    `;
    const meta = resolveClubMetaFn ? resolveClubMetaFn(cid, schoolId) : { name: cid };
    const slips = [];
    for (const r of rows) {
      const pwd = generateReadableStudentPassword(cid);
      const hash = await bcrypt.hash(pwd, 10);
      await sql`UPDATE club_members SET password_hash = ${hash} WHERE id = ${r.id}`;
      slips.push({
        enrollmentNo: r.enrollment_no,
        name: r.name || r.enrollment_no,
        grade: r.grade || "",
        section: r.section || "",
        house: r.house || "",
        role: r.role || "member",
        clubId: cid,
        clubName: meta.name || cid,
        password: pwd,
        alreadyActivated: false
      });
    }
    return slips;
  },

  async deleteOne(clubId, enrollmentNo, schoolId = "ccws") {
    const sql = getSql();
    const rows = await sql`
      DELETE FROM club_members WHERE school_id = ${schoolId} AND club_id = ${clubId} AND enrollment_no = ${enrollmentNo} RETURNING id
    `;
    return rows.length > 0;
  }
};

const tasks = {
  async countByClub(clubId, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`SELECT COUNT(*)::int AS cnt FROM club_tasks WHERE school_id = ${schoolId} AND club_id = ${clubId}`;
    return rows[0]?.cnt || 0;
  },

  async findForParticipant(clubId, kind, enrollmentNo, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = kind === "mentor"
      ? await sql`SELECT * FROM club_tasks WHERE school_id = ${schoolId} AND club_id = ${clubId} ORDER BY created_at DESC`
      : await sql`
          SELECT * FROM club_tasks
          WHERE school_id = ${schoolId} AND club_id = ${clubId} AND (assigned_to = 'all' OR assigned_to = ${enrollmentNo})
          ORDER BY created_at DESC
        `;
    return rows.map(mapTaskRow);
  },

  async create(obj) {
    if (!obj.schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const id = uuidv4();
    const rows = await sql`
      INSERT INTO club_tasks (
        id, school_id, club_id, title, description, assigned_to, assigned_to_name, due_date, priority, status, completed_by, competency_tags, sewa_hours, created_by_label, created_at
      ) VALUES (
        ${id}, ${obj.schoolId}, ${obj.clubId}, ${obj.title}, ${obj.description || ""}, ${obj.assignedTo || "all"},
        ${obj.assignedToName || "All Members"}, ${obj.dueDate || ""}, ${obj.priority || "normal"},
        ${obj.status || "todo"}, ${JSON.stringify(obj.completedBy || [])}::jsonb,
        ${JSON.stringify(obj.competencyTags || [])}::jsonb, ${Number(obj.sewaHours || 0)},
        ${obj.createdByLabel || "Mentor"}, ${obj.createdAt}
      )
      RETURNING *
    `;
    return mapTaskRow(rows[0]);
  },

  async findOneByIdAndClub(id, clubId, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`SELECT * FROM club_tasks WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId}`;
    return mapTaskRow(rows[0]);
  },

  async updateProgress(id, clubId, { status, completedBy }, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`
      UPDATE club_tasks
      SET status = ${status}, completed_by = ${JSON.stringify(completedBy || [])}::jsonb
      WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId}
      RETURNING *
    `;
    return mapTaskRow(rows[0]);
  },

  async updateEntityMeta(id, clubId, { competencyTags, sewaHours }, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const cleanTags = normalizeCompetencyTags(competencyTags);
    const cleanSewa = parseSewaHours(sewaHours);
    const rows = await sql`
      UPDATE club_tasks
      SET competency_tags = ${JSON.stringify(cleanTags)}::jsonb, sewa_hours = ${cleanSewa}
      WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId}
      RETURNING *
    `;
    return mapTaskRow(rows[0]);
  },

  async deleteOne(id, clubId, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`DELETE FROM club_tasks WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId} RETURNING id`;
    return rows.length > 0;
  }
};

const messages = {
  async countByClub(clubId, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`SELECT COUNT(*)::int AS cnt FROM club_messages WHERE school_id = ${schoolId} AND club_id = ${clubId}`;
    return rows[0]?.cnt || 0;
  },

  async findByChannelDesc(clubId, channel, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_messages WHERE school_id = ${schoolId} AND club_id = ${clubId} AND channel = ${channel} ORDER BY created_at DESC
    `;
    return rows.map(mapMessageRow);
  },

  async findThreadMessages(clubId, channel, threadEnrollmentNo, limit = 150, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    let rows;
    if (channel === "group") {
      rows = await sql`
        SELECT * FROM club_messages WHERE school_id = ${schoolId} AND club_id = ${clubId} AND channel = 'group'
        ORDER BY created_at ASC LIMIT ${limit}
      `;
    } else if (threadEnrollmentNo) {
      rows = await sql`
        SELECT * FROM club_messages
        WHERE school_id = ${schoolId} AND club_id = ${clubId} AND channel = ${channel} AND thread_enrollment_no = ${threadEnrollmentNo}
        ORDER BY created_at ASC LIMIT ${limit}
      `;
    } else {
      rows = await sql`
        SELECT * FROM club_messages
        WHERE school_id = ${schoolId} AND club_id = ${clubId} AND channel = ${channel}
        ORDER BY created_at ASC LIMIT ${limit}
      `;
    }
    return rows.map(mapMessageRow);
  },

  async create(obj) {
    const sql = getSql();
    const id = uuidv4();
    const attJson = obj.attachment ? JSON.stringify(obj.attachment) : null;
    const rows = await sql`
      INSERT INTO club_messages (
        id, school_id, club_id, channel, thread_enrollment_no, sender_role, sender_id, sender_name, sender_badge,
        recipient_id, recipient_name, body, attachment, pinned, created_at
      ) VALUES (
        ${id}, ${obj.schoolId || "ccws"}, ${obj.clubId}, ${obj.channel || "group"}, ${obj.threadEnrollmentNo || ""},
        ${obj.senderRole}, ${obj.senderId}, ${obj.senderName}, ${obj.senderBadge || "Member"},
        ${obj.recipientId || ""}, ${obj.recipientName || ""}, ${obj.body || ""},
        ${attJson}::jsonb, ${Boolean(obj.pinned)}, ${obj.createdAt}
      )
      RETURNING *
    `;
    return mapMessageRow(rows[0]);
  },

  async togglePin(id, clubId, schoolId = "ccws") {
    const sql = getSql();
    const rows = await sql`
      UPDATE club_messages SET pinned = NOT pinned
      WHERE id = ${id} AND club_id = ${clubId} AND school_id = ${schoolId} AND channel = 'group'
      RETURNING *
    `;
    return mapMessageRow(rows[0]);
  },

  async deleteOne(id, clubId, schoolId = "ccws") {
    const sql = getSql();
    const rows = await sql`
      DELETE FROM club_messages WHERE id = ${id} AND club_id = ${clubId} AND school_id = ${schoolId} RETURNING id
    `;
    return rows.length > 0;
  },

  async findById(id, clubId, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = clubId
      ? await sql`SELECT * FROM club_messages WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId} LIMIT 1`
      : await sql`SELECT * FROM club_messages WHERE id = ${id} AND school_id = ${schoolId} LIMIT 1`;
    return mapMessageRow(rows[0]);
  },

  async reportMessage({
    schoolId,
    clubId,
    messageId,
    reportedByRole = "student",
    reportedById,
    reportedByName = "",
    reason = ""
  }) {
    if (!schoolId) throw new Error("schoolId is required");
    return withTransaction(async (txSql) => {
      const msgRows = await txSql`
        SELECT * FROM club_messages WHERE id = ${messageId} AND school_id = ${schoolId} AND club_id = ${clubId} LIMIT 1
      `;
      if (!msgRows.length) return null;
      const nowIso = new Date().toISOString();
      const id = uuidv4();
      const cleanReason = String(reason || "Reported for mentor/admin safeguarding review").trim().slice(0, 400);

      const repRows = await txSql`
        INSERT INTO message_reports (
          id, school_id, club_id, message_id, reported_by_role, reported_by_id, reported_by_name, reason, status, created_at
        ) VALUES (
          ${id}, ${schoolId}, ${clubId}, ${messageId}, ${reportedByRole}, ${reportedById}, ${reportedByName}, ${cleanReason}, 'open', ${nowIso}
        )
        ON CONFLICT (message_id, reported_by_id)
        DO UPDATE SET reason = EXCLUDED.reason, status = 'open', created_at = EXCLUDED.created_at
        RETURNING *
      `;

      const countRows = await txSql`
        SELECT COUNT(*)::int AS cnt FROM message_reports WHERE message_id = ${messageId}
      `;
      const cnt = countRows[0]?.cnt || 1;
      const updMsg = await txSql`
        UPDATE club_messages SET reported = TRUE, report_count = ${cnt}
        WHERE id = ${messageId}
        RETURNING *
      `;

      await logAuditEvent({
        schoolId,
        clubId,
        actorRole: reportedByRole,
        actorId: reportedById,
        actorLabel: reportedByName || reportedById,
        action: "message.reported",
        targetType: "club_message",
        targetId: messageId,
        details: { reportId: repRows[0]?.id, reason: cleanReason, channel: msgRows[0].channel },
        txSql
      });

      return {
        report: repRows[0],
        message: mapMessageRow(updMsg[0])
      };
    }, { schoolId });
  },

  async listReported({ schoolId = "ccws", clubId = "", status = "" } = {}) {
    const sql = getSql();
    const cid = clubId ? String(clubId).toLowerCase() : null;
    const st = status ? String(status).toLowerCase() : null;
    const rows = await sql`
      SELECT
        mr.*,
        m.channel AS msg_channel,
        m.thread_enrollment_no AS msg_thread,
        m.sender_role AS msg_sender_role,
        m.sender_id AS msg_sender_id,
        m.sender_name AS msg_sender_name,
        m.sender_badge AS msg_sender_badge,
        m.recipient_id AS msg_recipient_id,
        m.recipient_name AS msg_recipient_name,
        m.body AS msg_body,
        m.attachment AS msg_attachment,
        m.created_at AS msg_created_at
      FROM message_reports mr
      JOIN club_messages m ON m.id = mr.message_id
      WHERE mr.school_id = ${schoolId}
        AND (${cid}::text IS NULL OR mr.club_id = ${cid})
        AND (${st}::text IS NULL OR mr.status = ${st})
      ORDER BY CASE WHEN mr.status = 'open' THEN 0 ELSE 1 END, mr.created_at DESC
      LIMIT 200
    `;
    return rows.map(r => ({
      _id: r.id,
      reportId: r.id,
      schoolId: r.school_id || "ccws",
      clubId: r.club_id,
      messageId: r.message_id,
      channel: r.msg_channel || "peer",
      threadEnrollmentNo: r.msg_thread || "",
      senderRole: r.msg_sender_role,
      senderId: r.msg_sender_id,
      senderName: r.msg_sender_name,
      senderBadge: r.msg_sender_badge || "Member",
      recipientId: r.msg_recipient_id || "",
      recipientName: r.msg_recipient_name || "",
      messageBody: r.msg_body || "",
      attachment: r.msg_attachment || undefined,
      messageCreatedAt: r.msg_created_at,
      reportedByRole: r.reported_by_role,
      reportedById: r.reported_by_id,
      reportedByName: r.reported_by_name || r.reported_by_id,
      reason: r.reason || "",
      status: r.status || "open",
      reviewedBy: r.reviewed_by || "",
      reviewedAt: r.reviewed_at || "",
      createdAt: r.created_at
    }));
  },

  async resolveReport(reportId, { clubId = "", status = "reviewed", reviewedBy = "Admin", actorRole = "admin", deleteMessage = false, schoolId } = {}) {
    if (!schoolId) throw new Error("schoolId is required");
    return withTransaction(async (txSql) => {
      const rows = clubId
        ? await txSql`SELECT * FROM message_reports WHERE id = ${reportId} AND school_id = ${schoolId} AND club_id = ${clubId} LIMIT 1`
        : await txSql`SELECT * FROM message_reports WHERE id = ${reportId} AND school_id = ${schoolId} LIMIT 1`;
      if (!rows.length) return null;
      const rep = rows[0];
      const nowIso = new Date().toISOString();
      const nextStatus = deleteMessage ? "deleted" : (["reviewed", "dismissed", "open"].includes(status) ? status : "reviewed");

      await txSql`
        UPDATE message_reports SET status = ${nextStatus}, reviewed_by = ${reviewedBy}, reviewed_at = ${nowIso}
        WHERE id = ${reportId} AND school_id = ${schoolId}
      `;

      if (deleteMessage) {
        await txSql`DELETE FROM club_messages WHERE id = ${rep.message_id} AND school_id = ${schoolId}`;
      } else if (nextStatus === "dismissed") {
        const openLeft = await txSql`
          SELECT COUNT(*)::int AS cnt FROM message_reports WHERE message_id = ${rep.message_id} AND school_id = ${schoolId} AND status = 'open'
        `;
        if ((openLeft[0]?.cnt || 0) === 0) {
          await txSql`UPDATE club_messages SET reported = FALSE WHERE id = ${rep.message_id} AND school_id = ${schoolId}`;
        }
      }

      await logAuditEvent({
        schoolId: rep.school_id || schoolId,
        clubId: rep.club_id,
        actorRole,
        actorId: reviewedBy,
        action: deleteMessage ? "message.report_deleted" : `message.report_${nextStatus}`,
        targetType: "message_report",
        targetId: reportId,
        details: { messageId: rep.message_id, deletedMessage: Boolean(deleteMessage) },
        txSql
      });

      return { _id: reportId, status: nextStatus, deletedMessage: Boolean(deleteMessage) };
    }, { schoolId });
  },

  async findGroupAttachments(clubId, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_messages
      WHERE school_id = ${schoolId} AND club_id = ${clubId} AND channel = 'group' AND attachment IS NOT NULL
      ORDER BY created_at DESC
      LIMIT 120
    `;
    return rows.map(mapMessageRow).filter(m => m && m.attachment && (m.attachment.url || m.attachment.name));
  }
};

const polls = {
  async findByClub(clubId, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`SELECT * FROM club_polls WHERE school_id = ${schoolId} AND club_id = ${clubId} ORDER BY created_at DESC`;
    return rows.map(mapPollRow);
  },

  async create(obj) {
    if (!obj.schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const id = uuidv4();
    const rows = await sql`
      INSERT INTO club_polls (id, school_id, club_id, question, options, created_by, closed, created_at)
      VALUES (
        ${id}, ${obj.schoolId}, ${obj.clubId}, ${obj.question}, ${JSON.stringify(obj.options || [])}::jsonb,
        ${obj.createdBy || "Mentor"}, ${Boolean(obj.closed)}, ${obj.createdAt}
      )
      RETURNING *
    `;
    return mapPollRow(rows[0]);
  },

  async vote(id, clubId, enrollmentNo, optionId, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    return withTransaction(async txSql => {
      const rows = await txSql`
        SELECT * FROM club_polls WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId} FOR UPDATE
      `;
      const poll = mapPollRow(rows[0]);
      if (!poll) return { status: "not_found" };
      if (poll.closed) return { status: "closed" };
      let found = false;
      const nextOpts = (poll.options || []).map(opt => {
        const votes = (opt.votes || []).filter(v => v !== enrollmentNo);
        if (opt.id === optionId) {
          votes.push(enrollmentNo);
          found = true;
        }
        return { ...opt, votes };
      });
      if (!found) return { status: "invalid_option" };
      await txSql`
        UPDATE club_polls SET options = ${JSON.stringify(nextOpts)}::jsonb
        WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId}
      `;
      return { status: "ok" };
    }, { schoolId });
  },

  async deleteOne(id, clubId, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`DELETE FROM club_polls WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId} RETURNING id`;
    return rows.length > 0;
  }
};

// Metadata registry for Cloudinary/external objects + legacy binary fallback
const clubFiles = {
  async createMetadata({
    id,
    schoolId = "ccws",
    clubId,
    storageProvider = "cloudinary",
    storageKey = "",
    url,
    fileName,
    mimeType = "application/octet-stream",
    sizeBytes = 0,
    entityType = "chat",
    entityId = "",
    uploadedByRole = "mentor",
    uploadedById = "",
    createdAt
  }) {
    const sql = getSql();
    const fileId = id || uuidv4();
    const rows = await sql`
      INSERT INTO club_files (
        id, school_id, club_id, storage_provider, storage_key, url, file_name, mime_type, size_bytes,
        entity_type, entity_id, uploaded_by_role, uploaded_by_id, created_at
      ) VALUES (
        ${fileId}, ${schoolId}, ${clubId}, ${storageProvider}, ${storageKey}, ${url}, ${fileName},
        ${mimeType}, ${Math.max(0, Number(sizeBytes || 0))}, ${entityType}, ${entityId},
        ${uploadedByRole}, ${uploadedById}, ${createdAt || new Date().toISOString()}
      )
      RETURNING *
    `;
    return mapClubFileRow(rows[0]);
  },

  async findById(id) {
    const sql = getSql();
    const rows = await sql`SELECT * FROM club_files WHERE id = ${id} LIMIT 1`;
    return mapClubFileRow(rows[0]);
  }
};

const chatFiles = {
  async create({ schoolId = "ccws", clubId, name, mimeType, size, dataBuffer, createdAt }) {
    const sql = getSql();
    const id = uuidv4();
    const b64 = Buffer.from(dataBuffer || []).toString("base64");
    await sql`
      INSERT INTO club_chat_files (id, school_id, club_id, name, mime_type, size, data_base64, created_at)
      VALUES (${id}, ${schoolId}, ${clubId}, ${name}, ${mimeType}, ${size}, ${b64}, ${createdAt})
    `;
    return { _id: id, name, mimeType, size };
  },

  async findById(id) {
    const sql = getSql();
    const rows = await sql`SELECT * FROM club_chat_files WHERE id = ${id}`;
    const r = rows[0];
    if (!r) return null;
    return {
      _id: r.id,
      schoolId: r.school_id || "",
      clubId: r.club_id || "",
      name: r.name,
      mimeType: r.mime_type || "application/octet-stream",
      size: r.size || 0,
      data: Buffer.from(r.data_base64 || "", "base64")
    };
  }
};

const attendance = {
  async _hydrateSessions(sessionRows, clubId, sqlClient = null, schoolId = null) {
    if (!sessionRows.length) return [];
    const sql = sqlClient || getSql();
    const sid = schoolId || sessionRows[0]?.school_id;
    if (!sid) throw new Error("schoolId is required");
    const ids = sessionRows.map(s => s.id);
    const [recRows, corrRows, memberRows] = await Promise.all([
      sql`SELECT * FROM attendance_records WHERE school_id = ${sid} AND session_id = ANY(${ids})`,
      sql`SELECT * FROM attendance_corrections WHERE school_id = ${sid} AND session_id = ANY(${ids}) ORDER BY corrected_at DESC`,
      sql`SELECT enrollment_no, name FROM club_members WHERE school_id = ${sid} AND club_id = ${clubId}`
    ]);
    const nameMap = new Map(memberRows.map(m => [m.enrollment_no, m.name || ""]));
    const recBySession = new Map();
    const corrBySession = new Map();

    recRows.forEach(r => {
      if (!recBySession.has(r.session_id)) recBySession.set(r.session_id, []);
      recBySession.get(r.session_id).push({
        enrollmentNo: r.enrollment_no,
        studentName: nameMap.get(r.enrollment_no) || r.enrollment_no,
        status: r.status || "unmarked",
        source: r.source || "mentor_roll_call",
        markedBy: r.marked_by || "",
        markedAt: r.marked_at || "",
        checkedInAt: r.marked_at || ""
      });
    });

    corrRows.forEach(c => {
      if (!corrBySession.has(c.session_id)) corrBySession.set(c.session_id, []);
      corrBySession.get(c.session_id).push({
        _id: c.id,
        enrollmentNo: c.enrollment_no,
        studentName: nameMap.get(c.enrollment_no) || c.enrollment_no,
        previousStatus: c.previous_status,
        newStatus: c.new_status,
        reason: c.reason,
        correctedByRole: c.corrected_by_role,
        correctedBy: c.corrected_by,
        correctedAt: c.corrected_at
      });
    });

    return sessionRows.map(s =>
      mapAttendanceRow(s, recBySession.get(s.id) || [], corrBySession.get(s.id) || [])
    );
  },

  async listByClub(clubId, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM attendance_sessions
      WHERE school_id = ${schoolId} AND club_id = ${clubId}
      ORDER BY session_date DESC, created_at DESC
    `;
    return this._hydrateSessions(rows, clubId, sql, schoolId);
  },

  async findById(id, clubId, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM attendance_sessions
      WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId}
      LIMIT 1
    `;
    const list = await this._hydrateSessions(rows, clubId, sql, schoolId);
    return list[0] || null;
  },

  async create(obj) {
    if (!obj.schoolId) throw new Error("schoolId is required");
    const id = uuidv4();
    const schoolId = obj.schoolId;
    const createdAt = obj.createdAt || new Date().toISOString();
    const allowSelf = Boolean(obj.allowSelfCheckin);

    return withTransaction(async (txSql) => {
      const sRows = await txSql`
        INSERT INTO attendance_sessions (
          id, school_id, club_id, title, description, location, session_date, start_time,
          allow_self_checkin, check_in_code, code_expires_at, submitted, created_by, created_at
        ) VALUES (
          ${id}, ${schoolId}, ${obj.clubId}, ${obj.title}, ${obj.description || ""}, ${obj.location || ""},
          ${obj.sessionDate}, ${obj.startTime || ""}, ${allowSelf},
          ${allowSelf ? (obj.checkInCode || "") : ""}, ${allowSelf ? (obj.codeExpiresAt || "") : ""},
          FALSE, ${obj.createdBy || "Mentor"}, ${createdAt}
        )
        RETURNING *
      `;

      const activeMembers = await txSql`
        SELECT enrollment_no FROM club_members
        WHERE school_id = ${schoolId} AND club_id = ${obj.clubId} AND status <> 'revoked'
      `;
      const initialRecsMap = new Map((obj.records || []).map(r => [r.enrollmentNo, r]));
      for (const m of activeMembers) {
        const pre = initialRecsMap.get(m.enrollment_no);
        const st = pre && ["unmarked", "present", "absent", "excused", "late"].includes(pre.status) ? pre.status : "unmarked";
        await txSql`
          INSERT INTO attendance_records (
            id, school_id, session_id, club_id, enrollment_no, status, source, marked_by, marked_at
          ) VALUES (
            ${uuidv4()}, ${schoolId}, ${id}, ${obj.clubId}, ${m.enrollment_no},
            ${st}, ${pre?.source || "mentor_roll_call"}, ${pre?.markedBy || ""}, ${pre?.markedAt || createdAt}
          )
          ON CONFLICT (session_id, enrollment_no) DO NOTHING
        `;
      }

      const list = await this._hydrateSessions(sRows, obj.clubId, txSql, schoolId);
      return list[0];
    }, { schoolId });
  },

  async updateRecords(id, clubId, records, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    return withTransaction(async (txSql) => {
      const sRows = await txSql`
        SELECT * FROM attendance_sessions WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId} LIMIT 1
      `;
      if (!sRows.length) return null;
      const sess = sRows[0];
      const nowIso = new Date().toISOString();

      for (const r of (records || [])) {
        if (!r || !r.enrollmentNo) continue;
        const st = ["unmarked", "present", "absent", "excused", "late"].includes(r.status) ? r.status : "unmarked";
        const src = r.source || (r.markedBy === "self-checkin" ? "student_self_checkin" : "mentor_roll_call");
        const mkBy = st === "unmarked" ? "" : (r.markedBy || "Mentor");
        const mkAt = r.checkedInAt || r.markedAt || nowIso;
        await txSql`
          INSERT INTO attendance_records (
            id, school_id, session_id, club_id, enrollment_no, status, source, marked_by, marked_at
          ) VALUES (
            ${uuidv4()}, ${schoolId}, ${id}, ${clubId}, ${r.enrollmentNo},
            ${st}, ${src}, ${mkBy}, ${mkAt}
          )
          ON CONFLICT (session_id, enrollment_no)
          DO UPDATE SET
            status = EXCLUDED.status,
            source = EXCLUDED.source,
            marked_by = EXCLUDED.marked_by,
            marked_at = EXCLUDED.marked_at
        `;
      }

      const list = await this._hydrateSessions(sRows, clubId, txSql, schoolId);
      return list[0];
    }, { schoolId });
  },

  async submitRollCall(id, clubId, {
    records = [],
    isCorrection = false,
    correctionReason = "",
    actorId = "Mentor",
    actorName = "Mentor",
    actorRole = "mentor",
    schoolId,
    ipAddress = ""
  } = {}) {
    if (!schoolId) throw new Error("schoolId is required");
    return withTransaction(async (txSql) => {
      const sRows = await txSql`
        SELECT * FROM attendance_sessions WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId} LIMIT 1
      `;
      if (!sRows.length) return { notFound: true };
      const sess = sRows[0];
      const wasSubmitted = Boolean(sess.submitted);
      const effectiveCorrection = wasSubmitted || Boolean(isCorrection);

      const [existingRows, activeMembers] = await Promise.all([
        txSql`SELECT * FROM attendance_records WHERE school_id = ${schoolId} AND session_id = ${id}`,
        txSql`SELECT enrollment_no, name FROM club_members WHERE school_id = ${schoolId} AND club_id = ${clubId} AND status <> 'revoked'`
      ]);

      const memberNameMap = new Map(activeMembers.map(m => [m.enrollment_no, m.name || m.enrollment_no]));
      const prevStatusMap = new Map(existingRows.map(r => [r.enrollment_no, r.status || "unmarked"]));
      const targetMap = new Map();

      // Seed active members and existing session records
      activeMembers.forEach(m => targetMap.set(m.enrollment_no, prevStatusMap.get(m.enrollment_no) || "unmarked"));
      existingRows.forEach(r => targetMap.set(r.enrollment_no, r.status || "unmarked"));

      const validFinalStatuses = new Set(["present", "absent", "excused", "late"]);
      const incomingValid = new Set(["unmarked", "present", "absent", "excused", "late"]);

      for (const item of (records || [])) {
        const enr = String(item?.enrollmentNo || "").trim().toUpperCase();
        const st = String(item?.status || "").trim().toLowerCase();
        if (!enr || !incomingValid.has(st)) continue;
        targetMap.set(enr, st);
      }

      const unmarkedStudents = [];
      for (const [enr, st] of targetMap.entries()) {
        if (!validFinalStatuses.has(st)) {
          unmarkedStudents.push({ enrollmentNo: enr, name: memberNameMap.get(enr) || enr });
        }
      }
      if (unmarkedStudents.length > 0) {
        return { error: "unmarked_remaining", unmarkedStudents };
      }

      const cleanReason = String(correctionReason || "").trim().slice(0, 500);
      if (effectiveCorrection && !cleanReason) {
        return { error: "correction_reason_required" };
      }

      const nowIso = new Date().toISOString();
      const diffs = [];

      for (const [enr, newStatus] of targetMap.entries()) {
        const prevStatus = prevStatusMap.get(enr) || "unmarked";
        if (effectiveCorrection && prevStatus !== newStatus) {
          diffs.push({ enrollmentNo: enr, previousStatus: prevStatus, newStatus });
          await txSql`
            INSERT INTO attendance_corrections (
              id, school_id, session_id, club_id, enrollment_no, previous_status, new_status,
              reason, corrected_by_role, corrected_by, corrected_at
            ) VALUES (
              ${uuidv4()}, ${sess.school_id || schoolId}, ${id}, ${clubId}, ${enr},
              ${prevStatus}, ${newStatus}, ${cleanReason}, ${actorRole}, ${actorName}, ${nowIso}
            )
          `;
        }

        await txSql`
          INSERT INTO attendance_records (
            id, school_id, session_id, club_id, enrollment_no, status, source, marked_by, marked_at
          ) VALUES (
            ${uuidv4()}, ${sess.school_id || schoolId}, ${id}, ${clubId}, ${enr},
            ${newStatus}, 'mentor_roll_call', ${actorName}, ${nowIso}
          )
          ON CONFLICT (session_id, enrollment_no)
          DO UPDATE SET
            status = EXCLUDED.status,
            source = EXCLUDED.source,
            marked_by = EXCLUDED.marked_by,
            marked_at = EXCLUDED.marked_at
        `;
      }

      const updRows = await txSql`
        UPDATE attendance_sessions
        SET submitted = TRUE,
            submitted_at = CASE WHEN submitted_at = '' THEN ${nowIso} ELSE submitted_at END,
            submitted_by = CASE WHEN submitted_by = '' THEN ${actorName} ELSE submitted_by END
        WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId}
        RETURNING *
      `;

      await logAuditEvent({
        schoolId: sess.school_id || schoolId,
        clubId,
        actorRole,
        actorId,
        actorLabel: actorName,
        action: effectiveCorrection ? "attendance.corrected" : "attendance.submitted",
        targetType: "attendance_session",
        targetId: id,
        ipAddress,
        details: {
          title: sess.title,
          sessionDate: sess.session_date,
          totalMarked: targetMap.size,
          reason: cleanReason || undefined,
          diffs: effectiveCorrection ? diffs : undefined
        },
        txSql
      });

      const list = await this._hydrateSessions(updRows, clubId, txSql, schoolId);
      return {
        session: list[0],
        diffsCount: diffs.length,
        isCorrection: effectiveCorrection
      };
    }, { schoolId });
  },

  async createAndSubmitQuickLog({
    schoolId,
    clubId,
    title,
    description = "",
    location = "",
    sessionDate,
    startTime = "",
    records = [],
    actorId = "Mentor",
    actorName = "Mentor",
    ipAddress = ""
  }) {
    if (!schoolId) throw new Error("schoolId is required");
    const cleanTitle = String(title || "Weekly Club Session").trim().slice(0, 140);
    const cleanDate = String(sessionDate || new Date().toISOString().slice(0, 10)).trim();
    const nowIso = new Date().toISOString();
    const validStatuses = new Set(["present", "absent", "excused", "late"]);

    return withTransaction(async (txSql) => {
      // Idempotency guard: prevent accidental double-tap duplicates within 60 seconds
      const dupCutoff = new Date(Date.now() - 60 * 1000).toISOString();
      const dupRows = await txSql`
        SELECT * FROM attendance_sessions
        WHERE school_id = ${schoolId} AND club_id = ${clubId}
          AND LOWER(title) = LOWER(${cleanTitle})
          AND session_date = ${cleanDate}
          AND submitted = TRUE
          AND created_at >= ${dupCutoff}
        ORDER BY created_at DESC LIMIT 1
      `;
      if (dupRows.length) {
        const list = await this._hydrateSessions(dupRows, clubId, txSql, schoolId);
        return { session: list[0], deduplicated: true, autoFilledPresentCount: 0, totalMembers: (list[0]?.records || []).length };
      }

      const activeMembers = await txSql`
        SELECT enrollment_no, name FROM club_members
        WHERE school_id = ${schoolId} AND club_id = ${clubId} AND status <> 'revoked'
      `;

      const incomingMap = new Map();
      for (const r of (records || [])) {
        const enr = String(r?.enrollmentNo || "").trim().toUpperCase();
        const st = String(r?.status || "").trim().toLowerCase();
        if (enr && validStatuses.has(st)) incomingMap.set(enr, st);
      }

      const id = uuidv4();
      const sRows = await txSql`
        INSERT INTO attendance_sessions (
          id, school_id, club_id, title, description, location, session_date, start_time,
          allow_self_checkin, check_in_code, code_expires_at,
          submitted, submitted_at, submitted_by, locked,
          created_by, created_at
        ) VALUES (
          ${id}, ${schoolId}, ${clubId}, ${cleanTitle}, ${String(description || "").trim().slice(0, 500)},
          ${String(location || "").trim().slice(0, 120)}, ${cleanDate}, ${String(startTime || "").trim().slice(0, 30)},
          FALSE, '', '',
          TRUE, ${nowIso}, ${actorName}, TRUE,
          ${actorName}, ${nowIso}
        )
        RETURNING *
      `;

      let autoFilledPresentCount = 0;
      let presentCount = 0;
      for (const m of activeMembers) {
        const enr = String(m.enrollment_no).toUpperCase();
        const st = incomingMap.has(enr) ? incomingMap.get(enr) : (autoFilledPresentCount++, "present");
        if (st === "present" || st === "excused") presentCount += 1;
        await txSql`
          INSERT INTO attendance_records (
            id, school_id, session_id, club_id, enrollment_no, status, source, marked_by, marked_at
          ) VALUES (
            ${uuidv4()}, ${schoolId}, ${id}, ${clubId}, ${enr}, ${st}, 'mentor_quick_log', ${actorName}, ${nowIso}
          )
        `;
      }

      await logAuditEvent({
        schoolId,
        clubId,
        actorRole: "mentor",
        actorId,
        actorLabel: actorName,
        action: "attendance.quick_log_submitted",
        targetType: "attendance_session",
        targetId: id,
        metadata: {
          title: cleanTitle,
          sessionDate: cleanDate,
          totalMembers: activeMembers.length,
          presentCount,
          autoFilledPresentCount
        },
        ipAddress,
        txSql
      });

      const list = await this._hydrateSessions(sRows, clubId, txSql, schoolId);
      return {
        session: list[0],
        deduplicated: false,
        autoFilledPresentCount,
        totalMembers: activeMembers.length,
        presentCount
      };
    }, { schoolId });
  },

  async getStatsByClub(clubId, schoolId, { month = "" } = {}) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const cleanMonth = /^\d{4}-\d{2}$/.test(String(month || "")) ? String(month) : "";
    const [sessRows, recRows] = await Promise.all([
      sql`SELECT id, submitted, session_date FROM attendance_sessions WHERE school_id = ${schoolId} AND club_id = ${clubId}`,
      sql`SELECT session_id, enrollment_no, status FROM attendance_records WHERE school_id = ${schoolId} AND club_id = ${clubId}`
    ]);
    const filteredSessRows = cleanMonth
      ? sessRows.filter(s => String(s.session_date || "").startsWith(cleanMonth))
      : sessRows;
    const allowedSessionIds = cleanMonth ? new Set(filteredSessRows.map(s => s.id)) : null;
    const stats = new Map();
    recRows.forEach(r => {
      if (allowedSessionIds && !allowedSessionIds.has(r.session_id)) return;
      const enr = r.enrollment_no;
      if (!stats.has(enr)) {
        stats.set(enr, { present: 0, excused: 0, absent: 0, late: 0, unmarked: 0, recordedTotal: 0, percentage: null });
      }
      const b = stats.get(enr);
      const st = r.status || "unmarked";
      if (st === "present") b.present += 1;
      else if (st === "excused") b.excused += 1;
      else if (st === "absent") b.absent += 1;
      else if (st === "late") b.late += 1;
      else b.unmarked += 1;
      if (st !== "unmarked") b.recordedTotal += 1;
    });
    for (const b of stats.values()) {
      b.percentage = b.recordedTotal > 0
        ? Math.round(((b.present + b.excused) / b.recordedTotal) * 100)
        : null;
    }
    return {
      totalSessions: filteredSessRows.length,
      submittedSessions: filteredSessRows.filter(s => s.submitted).length,
      perStudent: stats
    };
  },

  async deleteOne(id, clubId, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`
      DELETE FROM attendance_sessions WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId} RETURNING id
    `;
    await sql`DELETE FROM club_attendance_sessions WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId}`;
    return rows.length > 0;
  }
};

const bookings = {
  async listVisible({ schoolId = "ccws", clubId = "", includeAll = false, status = "" } = {}) {
    const sql = getSql();
    const cid = clubId ? String(clubId).toLowerCase() : null;
    const st = status ? String(status).toLowerCase() : null;
    let rows;
    if (includeAll) {
      rows = await sql`
        SELECT * FROM facility_bookings
        WHERE school_id = ${schoolId}
          AND (${st}::text IS NULL OR status = ${st})
          AND (${cid}::text IS NULL OR club_id = ${cid})
        ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, booking_date ASC, start_time ASC
      `;
    } else {
      rows = await sql`
        SELECT * FROM facility_bookings
        WHERE school_id = ${schoolId}
          AND (status IN ('approved', 'confirmed') OR club_id = ${cid})
        ORDER BY booking_date ASC, start_time ASC
      `;
    }
    return rows.map(mapBookingRow);
  },

  async findById(id, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`SELECT * FROM facility_bookings WHERE id = ${id} AND school_id = ${schoolId} LIMIT 1`;
    return mapBookingRow(rows[0]);
  },

  async createPendingWithOverlapCheck({
    schoolId,
    clubId,
    resourceName,
    facilityType = "room",
    bookingDate,
    startTime,
    endTime,
    purpose = "",
    expectedHeadcount = 0,
    bookedBy = "Mentor"
  }) {
    if (!schoolId) throw new Error("schoolId is required");
    return withTransaction(async (txSql) => {
      const lockKey = `${schoolId}:${String(resourceName || "").toLowerCase()}:${bookingDate}`;
      await txSql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
      const conflicts = await txSql`
        SELECT * FROM facility_bookings
        WHERE school_id = ${schoolId}
          AND booking_date = ${bookingDate}
          AND status IN ('approved', 'confirmed')
          AND LOWER(COALESCE(NULLIF(resource_name, ''), facility_name)) = LOWER(${resourceName})
          AND start_time < ${endTime}
          AND end_time > ${startTime}
        LIMIT 1
      `;
      if (conflicts.length > 0) {
        return { conflict: mapBookingRow(conflicts[0]) };
      }

      const id = uuidv4();
      const nowIso = new Date().toISOString();
      const rows = await txSql`
        INSERT INTO facility_bookings (
          id, school_id, club_id, facility_name, resource_name, facility_type,
          booking_date, start_time, end_time, purpose, expected_headcount,
          status, booked_by, created_at
        ) VALUES (
          ${id}, ${schoolId}, ${clubId}, ${resourceName}, ${resourceName}, ${facilityType},
          ${bookingDate}, ${startTime}, ${endTime}, ${purpose}, ${Number(expectedHeadcount) || 0},
          'pending', ${bookedBy}, ${nowIso}
        )
        RETURNING *
      `;

      await logAuditEvent({
        schoolId,
        clubId,
        actorRole: "mentor",
        actorId: bookedBy,
        action: "booking.requested",
        targetType: "facility_booking",
        targetId: id,
        details: { resourceName, bookingDate, startTime, endTime, purpose },
        txSql
      });

      return { booking: mapBookingRow(rows[0]) };
    }, { schoolId });
  },

  async reviewByAdmin(id, { schoolId, status, adminNote = "", reviewedBy = "Admin" }) {
    if (!schoolId) throw new Error("schoolId is required");
    return withTransaction(async (txSql) => {
      const targetRows = await txSql`SELECT * FROM facility_bookings WHERE id = ${id} AND school_id = ${schoolId} LIMIT 1 FOR UPDATE`;
      if (!targetRows.length) return { notFound: true };
      const target = targetRows[0];
      const rName = target.resource_name || target.facility_name;
      const lockKey = `${schoolId}:${String(rName || "").toLowerCase()}:${target.booking_date}`;
      await txSql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;

      if (status === "approved") {
        const conflicts = await txSql`
          SELECT * FROM facility_bookings
          WHERE school_id = ${schoolId}
            AND id <> ${id}
            AND booking_date = ${target.booking_date}
            AND status IN ('approved', 'confirmed')
            AND LOWER(COALESCE(NULLIF(resource_name, ''), facility_name)) = LOWER(${rName})
            AND start_time < ${target.end_time}
            AND end_time > ${target.start_time}
          LIMIT 1
        `;
        if (conflicts.length > 0) {
          return { conflict: mapBookingRow(conflicts[0]) };
        }
      }

      const nowIso = new Date().toISOString();
      const updRows = await txSql`
        UPDATE facility_bookings
        SET status = ${status},
            admin_note = ${adminNote || ""},
            reviewed_by = ${reviewedBy},
            reviewed_at = ${nowIso},
            approved_by = ${status === "approved" ? reviewedBy : ""}
        WHERE id = ${id} AND school_id = ${schoolId}
        RETURNING *
      `;

      await logAuditEvent({
        schoolId,
        clubId: target.club_id,
        actorRole: "admin",
        actorId: reviewedBy,
        action: `booking.${status}`,
        targetType: "facility_booking",
        targetId: id,
        details: { resourceName: rName, bookingDate: target.booking_date, startTime: target.start_time, endTime: target.end_time, adminNote },
        txSql
      });

      return { booking: mapBookingRow(updRows[0]) };
    }, { schoolId });
  },

  async deleteByMentor(id, clubId, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`
      DELETE FROM facility_bookings WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId} RETURNING *
    `;
    if (!rows.length) return false;
    await logAuditEvent({
      schoolId: rows[0].school_id || "ccws",
      clubId,
      actorRole: "mentor",
      actorId: rows[0].booked_by || "Mentor",
      action: "booking.deleted",
      targetType: "facility_booking",
      targetId: id,
      details: { resourceName: rows[0].resource_name || rows[0].facility_name, bookingDate: rows[0].booking_date }
    });
    return true;
  }
};

const joinRequests = {
  async listByClub(clubId, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_join_requests
      WHERE school_id = ${schoolId} AND club_id = ${clubId}
      ORDER BY created_at DESC
    `;
    return rows.map(mapJoinRequestRow);
  },

  async findById(id, clubId, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_join_requests WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId} LIMIT 1
    `;
    return mapJoinRequestRow(rows[0]);
  },

  async findPendingByEnrollment(clubId, enrollmentNo, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_join_requests
      WHERE school_id = ${schoolId} AND club_id = ${clubId} AND enrollment_no = ${enrollmentNo} AND status = 'pending'
      LIMIT 1
    `;
    return mapJoinRequestRow(rows[0]);
  },

  async findByEnrollmentAndClaimCode(clubId, enrollmentNo, claimCode, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_join_requests
      WHERE school_id = ${schoolId} AND club_id = ${clubId} AND enrollment_no = ${enrollmentNo} AND claim_code = ${claimCode}
      ORDER BY created_at DESC
      LIMIT 1
    `;
    return mapJoinRequestRow(rows[0]);
  },

  async create(obj) {
    if (!obj.schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const id = uuidv4();
    const rows = await sql`
      INSERT INTO club_join_requests (
        id, school_id, club_id, enrollment_no, student_name, grade_section, email, interest_note,
        status, claim_code, initial_password, claimed_at, reviewed_by, reviewed_at, created_at
      ) VALUES (
        ${id}, ${obj.schoolId}, ${obj.clubId}, ${obj.enrollmentNo}, ${obj.studentName},
        ${obj.gradeSection || ""}, ${obj.email || ""}, ${obj.interestNote || ""},
        ${obj.status || "pending"}, ${obj.claimCode || ""}, ${obj.initialPassword || ""},
        ${obj.claimedAt || ""}, ${obj.reviewedBy || ""}, ${obj.reviewedAt || ""}, ${obj.createdAt}
      )
      RETURNING *
    `;
    return mapJoinRequestRow(rows[0]);
  },

  async updateDecision(id, clubId, { status, initialPassword, reviewedBy, reviewedAt }, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`
      UPDATE club_join_requests
      SET status = ${status},
          initial_password = ${initialPassword || ""},
          reviewed_by = ${reviewedBy || ""},
          reviewed_at = ${reviewedAt || ""}
      WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId}
      RETURNING *
    `;
    return mapJoinRequestRow(rows[0]);
  },

  async approveAndEnroll({
    requestId,
    clubId,
    schoolId = "ccws",
    grade = "",
    section = "",
    passwordHash,
    initialPassword,
    reviewer,
    reviewedById = "MENTOR",
    now,
    ipAddress = ""
  }) {
    return withTransaction(async txSql => {
      const reqRows = await txSql`
        SELECT * FROM club_join_requests WHERE id = ${requestId} AND club_id = ${clubId} AND school_id = ${schoolId} LIMIT 1
      `;
      const reqRow = reqRows[0];
      if (!reqRow) return { errorStatus: 404, error: "Join request not found." };
      if (reqRow.status !== "pending") {
        return { errorStatus: 400, error: `Request already ${reqRow.status}.` };
      }

      const memberId = uuidv4();
      const memberRows = await txSql`
        INSERT INTO club_members (
          id, school_id, club_id, enrollment_no, name, grade, section, password_hash, role, status, added_by, added_at
        ) VALUES (
          ${memberId}, ${schoolId}, ${clubId}, ${reqRow.enrollment_no}, ${reqRow.student_name || ""},
          ${grade}, ${section}, ${passwordHash}, 'member', 'active', 'join_request', ${now}
        )
        ON CONFLICT (school_id, club_id, enrollment_no) DO UPDATE SET
          status = 'active',
          role = 'member',
          name = CASE WHEN EXCLUDED.name != '' THEN EXCLUDED.name ELSE club_members.name END,
          grade = CASE WHEN EXCLUDED.grade != '' THEN EXCLUDED.grade ELSE club_members.grade END,
          section = CASE WHEN EXCLUDED.section != '' THEN EXCLUDED.section ELSE club_members.section END,
          password_hash = EXCLUDED.password_hash
        RETURNING *
      `;

      const updatedReqRows = await txSql`
        UPDATE club_join_requests
        SET status = 'approved',
            initial_password = ${initialPassword || ""},
            reviewed_by = ${reviewer || "Club Mentor"},
            reviewed_at = ${now}
        WHERE id = ${requestId} AND school_id = ${schoolId} AND club_id = ${clubId}
        RETURNING *
      `;

      await logAuditEvent({
        txSql,
        schoolId,
        clubId,
        actorRole: "mentor",
        actorId: reviewedById,
        actorLabel: reviewer || "Club Mentor",
        action: "join_request.approved",
        targetType: "club_member",
        targetId: reqRow.enrollment_no,
        metadata: {
          requestId,
          studentName: reqRow.student_name,
          grade,
          section
        },
        ipAddress
      });

      return {
        request: mapJoinRequestRow(updatedReqRows[0]),
        member: mapMemberRow(memberRows[0])
      };
    }, { schoolId });
  },

  async markClaimed(id, clubId, claimedAt, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    await sql`
      UPDATE club_join_requests
      SET initial_password = '', claimed_at = ${claimedAt}
      WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId}
    `;
  },

  async claimPasswordAtomic(id, clubId, claimedAt, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`
      UPDATE club_join_requests
      SET initial_password = '', claimed_at = ${claimedAt}
      WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId} AND initial_password <> ''
      RETURNING id
    `;
    return rows.length > 0;
  }
};

const resources = {
  async listByClub(clubId, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_resources WHERE school_id = ${schoolId} AND club_id = ${clubId} ORDER BY created_at DESC
    `;
    return rows.map(mapResourceRow);
  },

  async findById(id, clubId, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_resources WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId} LIMIT 1
    `;
    return mapResourceRow(rows[0]);
  },

  async create(obj) {
    if (!obj.schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const id = uuidv4();
    const rows = await sql`
      INSERT INTO club_resources (
        id, school_id, club_id, title, description, category, kind, url, file_id, file_name, mime_type, size, created_by, created_at
      ) VALUES (
        ${id}, ${obj.schoolId}, ${obj.clubId}, ${obj.title}, ${obj.description || ""}, ${obj.category || "Guide"},
        ${obj.kind || "link"}, ${obj.url || ""}, ${obj.fileId || ""}, ${obj.fileName || ""},
        ${obj.mimeType || ""}, ${Number(obj.size || 0)}, ${obj.createdBy || "Mentor"}, ${obj.createdAt}
      )
      RETURNING *
    `;
    return mapResourceRow(rows[0]);
  },

  async deleteOne(id, clubId, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`DELETE FROM club_resources WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId} RETURNING id`;
    return rows.length > 0;
  }
};

const events = {
  async listByClub(clubId, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_events WHERE school_id = ${schoolId} AND club_id = ${clubId} ORDER BY event_date ASC, created_at DESC
    `;
    return rows.map(mapEventRow);
  },

  async findById(id, clubId, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_events WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId} LIMIT 1
    `;
    return mapEventRow(rows[0]);
  },

  async create(obj) {
    if (!obj.schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const id = uuidv4();
    const rows = await sql`
      INSERT INTO club_events (
        id, school_id, club_id, title, description, event_date, start_time, location, rsvps_json, competency_tags, sewa_hours, created_by, created_at
      ) VALUES (
        ${id}, ${obj.schoolId}, ${obj.clubId}, ${obj.title}, ${obj.description || ""}, ${obj.eventDate},
        ${obj.startTime || ""}, ${obj.location || ""}, ${JSON.stringify(obj.rsvps || [])},
        ${JSON.stringify(obj.competencyTags || [])}::jsonb, ${Number(obj.sewaHours || 0)},
        ${obj.createdBy || "Mentor"}, ${obj.createdAt}
      )
      RETURNING *
    `;
    return mapEventRow(rows[0]);
  },

  async upsertRsvp(id, clubId, { enrollmentNo, studentName, status, updatedAt }, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    return withTransaction(async txSql => {
      const rows = await txSql`
        SELECT * FROM club_events WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId} LIMIT 1 FOR UPDATE
      `;
      const ev = mapEventRow(rows[0]);
      if (!ev) return null;
      const next = (ev.rsvps || []).filter(r => r.enrollmentNo !== enrollmentNo);
      next.push({ enrollmentNo, studentName: studentName || enrollmentNo, status, updatedAt });
      const updated = await txSql`
        UPDATE club_events SET rsvps_json = ${JSON.stringify(next)}
        WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId}
        RETURNING *
      `;
      return mapEventRow(updated[0]);
    }, { schoolId });
  },

  async deleteOne(id, clubId, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`DELETE FROM club_events WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId} RETURNING id`;
    return rows.length > 0;
  },

  async updateEntityMeta(id, clubId, { competencyTags, sewaHours }, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const cleanTags = normalizeCompetencyTags(competencyTags);
    const cleanSewa = parseSewaHours(sewaHours);
    const rows = await sql`
      UPDATE club_events
      SET competency_tags = ${JSON.stringify(cleanTags)}::jsonb, sewa_hours = ${cleanSewa}
      WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId}
      RETURNING *
    `;
    return mapEventRow(rows[0]);
  }
};

const badges = {
  async listByClub(clubId, enrollmentNo, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = enrollmentNo
      ? await sql`
          SELECT * FROM club_badges WHERE school_id = ${schoolId} AND club_id = ${clubId} AND enrollment_no = ${enrollmentNo}
          ORDER BY awarded_at DESC
        `
      : await sql`
          SELECT * FROM club_badges WHERE school_id = ${schoolId} AND club_id = ${clubId}
          ORDER BY awarded_at DESC
        `;
    return rows.map(mapBadgeRow);
  },

  async create(obj) {
    if (!obj.schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const id = uuidv4();
    const rows = await sql`
      INSERT INTO club_badges (
        id, school_id, club_id, enrollment_no, student_name, title, icon, note, competency_tags, sewa_hours, awarded_by, awarded_at
      ) VALUES (
        ${id}, ${obj.schoolId}, ${obj.clubId}, ${obj.enrollmentNo}, ${obj.studentName || ""},
        ${obj.title}, ${obj.icon || "award"}, ${obj.note || ""},
        ${JSON.stringify(normalizeCompetencyTags(obj.competencyTags || []))}::jsonb, ${parseSewaHours(obj.sewaHours)},
        ${obj.awardedBy || "Mentor"}, ${obj.awardedAt}
      )
      RETURNING *
    `;
    return mapBadgeRow(rows[0]);
  },

  async updateEntityMeta(id, clubId, { competencyTags, sewaHours }, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const cleanTags = normalizeCompetencyTags(competencyTags);
    const cleanSewa = parseSewaHours(sewaHours);
    const rows = await sql`
      UPDATE club_badges
      SET competency_tags = ${JSON.stringify(cleanTags)}::jsonb, sewa_hours = ${cleanSewa}
      WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId}
      RETURNING *
    `;
    return mapBadgeRow(rows[0]);
  },

  async deleteOne(id, clubId, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`DELETE FROM club_badges WHERE id = ${id} AND school_id = ${schoolId} AND club_id = ${clubId} RETURNING id`;
    return rows.length > 0;
  }
};

// ─── NEP 2020 / PARAKH Reflections, SEWA & Portfolio Aggregation ─────────────
function mapReflectionRow(r) {
  if (!r) return null;
  return {
    _id: r.id,
    schoolId: r.school_id || "ccws",
    clubId: r.club_id,
    enrollmentNo: r.enrollment_no,
    term: r.term || "2026-27-T1",
    selfRating: r.self_rating || 5,
    skillBuilt: r.skill_built || r.strengths_note || "",
    projectContribution: r.project_contribution || r.sewa_reflection || "",
    strengthsNote: r.strengths_note || r.skill_built || "",
    growthGoal: r.growth_goal || "",
    sewaReflection: r.sewa_reflection || r.project_contribution || "",
    competencySelfTags: Array.isArray(r.competency_self_tags) ? r.competency_self_tags : parseJsonArray(r.competency_self_tags),
    peerNominationEnrollmentNo: r.peer_nomination_enrollment_no || "",
    peerNominationCategory: r.peer_nomination_category || "",
    peerNominationReason: r.peer_nomination_reason || "",
    mentorObservation: r.mentor_observation || "",
    peerAppreciation: r.peer_appreciation || "",
    aiHpcRemark: r.ai_hpc_remark || "",
    mentorApprovedRemark: r.mentor_approved_remark || r.ai_hpc_remark || "",
    approvedForHpc: Boolean(r.approved_for_hpc),
    updatedByStudentAt: r.updated_by_student_at || "",
    reviewedByMentor: r.reviewed_by_mentor || "",
    reviewedAt: r.reviewed_at || "",
    createdAt: r.created_at || ""
  };
}

const reflections = {
  async findOne(clubId, enrollmentNo, term = "2026-27-T1", schoolId = "ccws") {
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM student_reflections
      WHERE school_id = ${schoolId} AND club_id = ${clubId} AND enrollment_no = ${enrollmentNo} AND term = ${term}
      LIMIT 1
    `;
    return mapReflectionRow(rows[0]);
  },

  async listByClub(clubId, term = "2026-27-T1", schoolId = "ccws") {
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM student_reflections
      WHERE school_id = ${schoolId} AND club_id = ${clubId} AND term = ${term}
      ORDER BY updated_by_student_at DESC, created_at DESC
    `;
    return rows.map(mapReflectionRow);
  },

  async upsertStudent({
    schoolId = "ccws",
    clubId,
    enrollmentNo,
    term = "2026-27-T1",
    skillBuilt = "",
    projectContribution = "",
    selfRating = 5,
    growthGoal = "",
    competencySelfTags = [],
    peerNominationEnrollmentNo = "",
    peerNominationCategory = "",
    peerNominationReason = ""
  }) {
    return withTransaction(async (txSql) => {
      const nowIso = new Date().toISOString();
      const id = uuidv4();
      const cleanSkill = String(skillBuilt || "").trim().slice(0, 800);
      const cleanProj = String(projectContribution || "").trim().slice(0, 800);
      const cleanGoal = String(growthGoal || "").trim().slice(0, 400);
      const cleanRating = Math.max(1, Math.min(5, Number(selfRating) || 5));
      const cleanTags = normalizeCompetencyTags(competencySelfTags);
      const cleanNomEnr = String(peerNominationEnrollmentNo || "").trim().toUpperCase();
      const cleanNomCat = PEER_NOMINATION_CATEGORIES.includes(peerNominationCategory)
        ? peerNominationCategory
        : (cleanNomEnr ? "Best Collaborator" : "");
      const cleanNomReason = String(peerNominationReason || "").trim().slice(0, 400);

      const rows = await txSql`
        INSERT INTO student_reflections (
          id, school_id, club_id, enrollment_no, term, self_rating,
          strengths_note, growth_goal, sewa_reflection, skill_built, project_contribution,
          peer_nomination_enrollment_no, peer_nomination_category, peer_nomination_reason,
          competency_self_tags, updated_by_student_at, created_at
        ) VALUES (
          ${id}, ${schoolId}, ${clubId}, ${enrollmentNo}, ${term}, ${cleanRating},
          ${cleanSkill}, ${cleanGoal}, ${cleanProj}, ${cleanSkill}, ${cleanProj},
          ${cleanNomEnr}, ${cleanNomCat}, ${cleanNomReason},
          ${JSON.stringify(cleanTags)}::jsonb, ${nowIso}, ${nowIso}
        )
        ON CONFLICT (school_id, club_id, enrollment_no, term) DO UPDATE SET
          self_rating = EXCLUDED.self_rating,
          strengths_note = EXCLUDED.strengths_note,
          growth_goal = CASE WHEN EXCLUDED.growth_goal <> '' THEN EXCLUDED.growth_goal ELSE student_reflections.growth_goal END,
          sewa_reflection = EXCLUDED.sewa_reflection,
          skill_built = EXCLUDED.skill_built,
          project_contribution = EXCLUDED.project_contribution,
          peer_nomination_enrollment_no = EXCLUDED.peer_nomination_enrollment_no,
          peer_nomination_category = EXCLUDED.peer_nomination_category,
          peer_nomination_reason = EXCLUDED.peer_nomination_reason,
          competency_self_tags = EXCLUDED.competency_self_tags,
          updated_by_student_at = EXCLUDED.updated_by_student_at
        RETURNING *
      `;

      await logAuditEvent({
        schoolId,
        clubId,
        actorRole: "student",
        actorId: enrollmentNo,
        action: "reflection.submitted",
        targetType: "student_reflection",
        targetId: rows[0]?.id || id,
        details: { term, nominatedPeer: cleanNomEnr || null, peerCategory: cleanNomCat || null },
        txSql
      });

      return mapReflectionRow(rows[0]);
    }, { schoolId });
  },

  async saveMentorHpc({
    schoolId = "ccws",
    clubId,
    enrollmentNo,
    term = "2026-27-T1",
    aiHpcRemark,
    mentorApprovedRemark,
    mentorObservation,
    approved,
    reviewedBy = "Mentor",
    ipAddress = ""
  }) {
    return withTransaction(async (txSql) => {
      const nowIso = new Date().toISOString();
      const existing = await txSql`
        SELECT * FROM student_reflections
        WHERE school_id = ${schoolId} AND club_id = ${clubId} AND enrollment_no = ${enrollmentNo} AND term = ${term}
        LIMIT 1
      `;
      const prev = existing[0] || null;
      const nextAi = aiHpcRemark !== undefined ? String(aiHpcRemark).trim().slice(0, 1200) : (prev?.ai_hpc_remark || "");
      const nextRemark = mentorApprovedRemark !== undefined
        ? String(mentorApprovedRemark).trim().slice(0, 1200)
        : (aiHpcRemark !== undefined && !prev?.mentor_approved_remark ? nextAi : (prev?.mentor_approved_remark || nextAi));
      const nextObs = mentorObservation !== undefined ? String(mentorObservation).trim().slice(0, 800) : (prev?.mentor_observation || "");
      const nextApproved = approved !== undefined ? Boolean(approved) : Boolean(prev?.approved_for_hpc);

      const id = prev?.id || uuidv4();
      const rows = await txSql`
        INSERT INTO student_reflections (
          id, school_id, club_id, enrollment_no, term,
          mentor_observation, ai_hpc_remark, mentor_approved_remark, approved_for_hpc,
          reviewed_by_mentor, reviewed_at, created_at
        ) VALUES (
          ${id}, ${schoolId}, ${clubId}, ${enrollmentNo}, ${term},
          ${nextObs}, ${nextAi}, ${nextRemark}, ${nextApproved},
          ${reviewedBy}, ${nowIso}, ${nowIso}
        )
        ON CONFLICT (school_id, club_id, enrollment_no, term) DO UPDATE SET
          mentor_observation = EXCLUDED.mentor_observation,
          ai_hpc_remark = EXCLUDED.ai_hpc_remark,
          mentor_approved_remark = EXCLUDED.mentor_approved_remark,
          approved_for_hpc = EXCLUDED.approved_for_hpc,
          reviewed_by_mentor = EXCLUDED.reviewed_by_mentor,
          reviewed_at = EXCLUDED.reviewed_at
        RETURNING *
      `;

      await logAuditEvent({
        schoolId,
        clubId,
        actorRole: "mentor",
        actorId: reviewedBy,
        action: nextApproved ? "hpc.approved" : "hpc.draft_saved",
        targetType: "student_reflection",
        targetId: rows[0]?.id || id,
        ipAddress,
        details: { enrollmentNo, term, approved: nextApproved },
        txSql
      });

      return mapReflectionRow(rows[0]);
    }, { schoolId });
  }
};

function accumulateCompetencyCounts(tagsList, targetMap) {
  (tagsList || []).forEach(t => {
    const canon = normalizeCompetencyTags([t])[0];
    if (canon) targetMap.set(canon, (targetMap.get(canon) || 0) + 1);
  });
}

async function computeClubStudentTelemetry(clubId, enrollmentNo, term = "2026-27-T1", schoolId = "ccws") {
  const rosterData = await buildClubHpcRoster(clubId, term, schoolId);
  return rosterData.find(r => r.enrollmentNo === enrollmentNo) || null;
}

async function buildClubHpcRoster(clubId, term = "2026-27-T1", schoolId = "ccws") {
  const sql = getSql();
  const [rawMembers, clubTasks, clubEvents, clubBadges, attStats, clubRefs, attSessions] = await Promise.all([
    members.findActiveByClub(clubId, schoolId),
    tasks.findForParticipant(clubId, "mentor", "", schoolId),
    events.listByClub(clubId, schoolId),
    badges.listByClub(clubId, undefined, schoolId),
    attendance.getStatsByClub(clubId, schoolId),
    reflections.listByClub(clubId, term, schoolId),
    attendance.listByClub(clubId, schoolId)
  ]);

  // Peer endorsements received across club reflections for this term
  const endorsementsByEnr = new Map();
  const nameByEnr = new Map(rawMembers.map(m => [m.enrollmentNo, m.name || m.enrollmentNo]));
  clubRefs.forEach(ref => {
    if (!ref.peerNominationEnrollmentNo || ref.peerNominationEnrollmentNo === ref.enrollmentNo) return;
    if (!endorsementsByEnr.has(ref.peerNominationEnrollmentNo)) endorsementsByEnr.set(ref.peerNominationEnrollmentNo, []);
    endorsementsByEnr.get(ref.peerNominationEnrollmentNo).push({
      fromEnrollmentNo: ref.enrollmentNo,
      fromName: nameByEnr.get(ref.enrollmentNo) || ref.enrollmentNo,
      category: ref.peerNominationCategory || "Best Collaborator",
      reason: ref.peerNominationReason || ""
    });
  });

  const refByEnr = new Map(clubRefs.map(r => [r.enrollmentNo, r]));

  return rawMembers.map(m => {
    const enr = m.enrollmentNo;
    const compMap = new Map(PARAKH_COMPETENCIES.map(c => [c, 0]));
    let sewaHours = 0;

    // 1. Completed tasks (individual or group completion entry)
    const completedTasks = [];
    clubTasks.forEach(t => {
      const done = t.assignedTo === enr
        ? t.status === "done"
        : (t.completedBy || []).some(c => c.enrollmentNo === enr);
      if (done) {
        const completionRec = (t.completedBy || []).find(c => c.enrollmentNo === enr);
        completedTasks.push({
          _id: t._id,
          title: t.title,
          competencyTags: t.competencyTags || [],
          sewaHours: Number(t.sewaHours || 0),
          completedAt: completionRec?.completedAt || t.createdAt,
          note: completionRec?.note || ""
        });
        sewaHours += Number(t.sewaHours || 0);
        accumulateCompetencyCounts(t.competencyTags, compMap);
      }
    }
);

    // 2. Earned badges
    const myBadges = clubBadges.filter(b => b.enrollmentNo === enr);
    myBadges.forEach(b => {
      sewaHours += Number(b.sewaHours || 0);
      accumulateCompetencyCounts(b.competencyTags, compMap);
    });

    // 3. Events RSVP'd going
    const attendedEvents = clubEvents.filter(ev =>
      (ev.rsvps || []).some(r => r.enrollmentNo === enr && r.status === "going")
    );
    attendedEvents.forEach(ev => {
      sewaHours += Number(ev.sewaHours || 0);
      accumulateCompetencyCounts(ev.competencyTags, compMap);
    });

    // 4. Attendance sessions present
    let sessionsPresent = 0;
    attSessions.forEach(ss => {
      const rec = (ss.records || []).find(r => r.enrollmentNo === enr);
      if (rec && rec.status === "present") {
        sessionsPresent += 1;
      }
    }
);

    const attStat = attStats.perStudent.get(enr);
    const attendancePct = attStat ? attStat.percentage : null;

    const ref = refByEnr.get(enr) || null;
    if (ref?.competencySelfTags?.length) {
      accumulateCompetencyCounts(ref.competencySelfTags, compMap);
    }

    const endorsements = endorsementsByEnr.get(enr) || [];
    const competencyCounts = Array.from(compMap.entries())
      .map(([competency, count]) => ({ competency, count }))
      .sort((a, b) => b.count - a.count || a.competency.localeCompare(b.competency));

    return {
      enrollmentNo: enr,
      name: m.name || enr,
      grade: m.grade || "",
      section: m.section || "",
      house: m.house || "",
      role: m.role || "member",
      clubId,
      term,
      attendancePct,
      sessionsPresent,
      sessionsMarked: attStat ? attStat.recordedTotal : 0,
      tasksCompleted: completedTasks.length,
      completedTasks,
      badgesCount: myBadges.length,
      badges: myBadges,
      attendedEvents,
      sewaHours: Math.round(sewaHours * 100) / 100,
      competencyCounts,
      topCompetencies: competencyCounts.filter(c => c.count > 0).map(c => `${c.competency} (${c.count})`),
      reflection: ref,
      peerEndorsementsCount: endorsements.length,
      peerEndorsements: endorsements
    };
  });
}

async function buildStudentPortfolio(enrollmentNo, primaryClubId, term = "2026-27-T1", schoolId = "ccws", resolveClubMeta) {
  const sql = getSql();
  const membershipRows = await sql`
    SELECT * FROM club_members
    WHERE school_id = ${schoolId} AND enrollment_no = ${enrollmentNo} AND status <> 'revoked'
    ORDER BY added_at ASC
  `;
  const list = membershipRows.map(mapMemberRow);
  const memberships = list.length ? list : [];

  const clubReports = await Promise.all(memberships.map(async m => {
    const cid = m.clubId;
    const telemetry = await computeClubStudentTelemetry(cid, enrollmentNo, term, schoolId);
    const meta = resolveClubMeta ? resolveClubMeta(cid, schoolId) : { name: cid, color: "#1B2A3A" };
    const clubActs = await activities.findByClub(cid, false, schoolId);
    return {
      clubId: cid,
      clubName: meta.name || cid,
      color: meta.color || "#1B2A3A",
      mentorName: meta.mentorName || "",
      role: m.role || "member",
      telemetry,
      approvedActivities: clubActs.slice(0, 6)
    };
  }));

  const primaryMember = memberships.find(m => m.clubId === primaryClubId) || memberships[0];
  const aggComp = new Map(PARAKH_COMPETENCIES.map(c => [c, 0]));
  let totalSewaHours = 0;
  let totalTasks = 0;
  let totalBadges = 0;
  let totalEndorsements = 0;
  let totalPresent = 0;
  let totalMarked = 0;
  const allBadges = [];
  const allTasks = [];
  const allEvents = [];
  const allApprovedHpc = [];
  const allReflections = [];
  const allActivities = [];

  clubReports.forEach(cr => {
    const t = cr.telemetry;
    if (!t) return;
    totalSewaHours += Number(t.sewaHours || 0);
    totalTasks += Number(t.tasksCompleted || 0);
    totalBadges += Number(t.badgesCount || 0);
    totalEndorsements += Number(t.peerEndorsementsCount || 0);
    totalPresent += Number(t.sessionsPresent || 0);
    totalMarked += Number(t.sessionsMarked || 0);

    (t.competencyCounts || []).forEach(c => {
      aggComp.set(c.competency, (aggComp.get(c.competency) || 0) + c.count);
    });
    (t.badges || []).forEach(b => allBadges.push({ ...b, clubName: cr.clubName }));
    (t.completedTasks || []).forEach(tk => allTasks.push({ ...tk, clubName: cr.clubName }));
    (t.attendedEvents || []).forEach(ev => allEvents.push({ ...ev, clubName: cr.clubName }));
    if (t.reflection) {
      allReflections.push({ ...t.reflection, clubName: cr.clubName });
      if (t.reflection.approvedForHpc) {
        allApprovedHpc.push({
          clubId: cr.clubId,
          clubName: cr.clubName,
          mentorName: cr.mentorName,
          term: t.reflection.term,
          remark: t.reflection.mentorApprovedRemark || t.reflection.aiHpcRemark,
          reviewedBy: t.reflection.reviewedByMentor,
          reviewedAt: t.reflection.reviewedAt
        });
      }
    }

    (cr.approvedActivities || []).forEach(a => allActivities.push({ ...a, clubName: cr.clubName }));
  });

  const overallAttendancePct = totalMarked > 0 ? Math.round((totalPresent / totalMarked) * 100) : null;
  const maxComp = Math.max(1, ...Array.from(aggComp.values()));
  const competencyBreakdown = PARAKH_COMPETENCIES.map(comp => {
    const count = aggComp.get(comp) || 0;
    return {
      competency: comp,
      count,
      pctOfMax: Math.round((count / maxComp) * 100)
    };
  });

  return {
    profile: {
      enrollmentNo,
      name: primaryMember?.name || enrollmentNo,
      grade: primaryMember?.grade || "",
      section: primaryMember?.section || "",
      house: primaryMember?.house || "",
      primaryClubId,
      primaryClubName: (resolveClubMeta ? resolveClubMeta(primaryClubId, schoolId)?.name : primaryClubId) || primaryClubId
    },
    memberships: clubReports.map(cr => ({
      clubId: cr.clubId,
      clubName: cr.clubName,
      color: cr.color,
      mentorName: cr.mentorName,
      role: cr.role,
      attendancePct: cr.telemetry?.attendancePct ?? null,
      sewaHours: cr.telemetry?.sewaHours ?? 0
    })),
    summary: {
      attendancePct: overallAttendancePct,
      sessionsAttended: totalPresent,
      tasksCompleted: totalTasks,
      badgesEarned: totalBadges,
      sewaHours: Math.round(totalSewaHours * 100) / 100,
      peerEndorsementsCount: totalEndorsements
    },
    competencyBreakdown,
    badges: allBadges,
    completedTasks: allTasks,
    attendedEvents: allEvents,
    approvedHpcRemarks: allApprovedHpc,
    reflections: allReflections,
    approvedActivities: allActivities.slice(0, 12)
  };
}

async function buildSchoolExportRows(term = "2026-27-T1", schoolId = "ccws", resolveClubMeta) {
  const sql = getSql();
  const clubRows = await sql`
    SELECT DISTINCT club_id FROM club_members WHERE school_id = ${schoolId} AND status <> 'revoked'
    ORDER BY club_id ASC
  `;
  const allRows = [];
  for (const cr of clubRows) {
    const cid = cr.club_id;
    const meta = resolveClubMeta ? resolveClubMeta(cid, schoolId) : { name: cid };
    const roster = await buildClubHpcRoster(cid, term, schoolId);
    roster.forEach(r => {
      allRows.push({
        enrollment_no: r.enrollmentNo,
        name: r.name,
        grade: r.grade,
        section: r.section,
        house: r.house,
        club_name: meta?.name || cid,
        role: r.role,
        attendance_rate: r.attendancePct !== null && r.attendancePct !== undefined ? `${r.attendancePct}%` : "",
        sewa_hours: r.sewaHours,
        competencies_summary: r.topCompetencies.join("; "),
        peer_endorsements_count: r.peerEndorsementsCount,
        mentor_approved_remark: r.reflection?.approvedForHpc ? (r.reflection.mentorApprovedRemark || r.reflection.aiHpcRemark || "") : ""
      });
    });
  }
  return allRows;
}

// ─── Persistent Serverless Security: auth_security_events + revoked_tokens ───
const security = {
  async checkLoginLockout(attemptKey, targetKey, windowMs = 15 * 60 * 1000, schoolId = "ccws") {
    const sql = getSql();
    const now = Date.now();
    const windowCutoff = new Date(now - windowMs).toISOString();

    // Find most recent reset boundary (global unlock, target unlock, or successful login for this key)
    const boundaryRows = await sql`
      SELECT COALESCE(MAX(created_at), TO_TIMESTAMP(0)) AS boundary
      FROM auth_security_events
      WHERE school_id = ${schoolId}
        AND (
          event_type = 'accounts_unlocked'
          OR (event_type = 'login_success' AND actor_key = ${attemptKey})
          OR (event_type = 'target_unlocked' AND metadata->>'targetKey' = ${targetKey})
        )
    `;
    const boundary = boundaryRows[0]?.boundary || new Date(0);
    const effectiveSince = new Date(Math.max(new Date(boundary).getTime(), new Date(windowCutoff).getTime())).toISOString();

    const failRows = await sql`
      SELECT event_type, metadata, created_at
      FROM auth_security_events
      WHERE school_id = ${schoolId}
        AND actor_key = ${attemptKey}
        AND event_type IN ('login_failed', 'login_lockout')
        AND created_at > ${effectiveSince}::timestamptz
      ORDER BY created_at DESC
    `;

    let failCount = 0;
    let lockUntil = 0;
    for (const r of failRows) {
      if (r.event_type === "login_failed") failCount += 1;
      const metaLock = Number(r.metadata?.lockUntil || 0);
      if (metaLock > lockUntil) lockUntil = metaLock;
    }

    if (lockUntil && now < lockUntil) {
      return {
        isLocked: true,
        minutesLeft: Math.ceil((lockUntil - now) / 60000),
        secondsLeft: Math.ceil((lockUntil - now) / 1000),
        count: failCount
      };
    }

    return { isLocked: false, count: failCount };
  },

  async recordFailedLogin({
    attemptKey,
    targetKey,
    actorRole = "",
    ipAddress = "",
    userAgent = "",
    maxAttempts = 5,
    windowMs = 15 * 60 * 1000,
    lockoutMs = 15 * 60 * 1000,
    schoolId = "ccws"
  }) {
    return withTransaction(async (txSql) => {
      await txSql`SELECT pg_advisory_xact_lock(hashtext(${`${schoolId}:${attemptKey}`}))`;
      const now = Date.now();
      const windowCutoff = new Date(now - windowMs).toISOString();
      const boundaryRows = await txSql`
        SELECT COALESCE(MAX(created_at), TO_TIMESTAMP(0)) AS boundary
        FROM auth_security_events
        WHERE school_id = ${schoolId}
          AND (
            event_type = 'accounts_unlocked'
            OR (event_type = 'login_success' AND actor_key = ${attemptKey})
            OR (event_type = 'target_unlocked' AND metadata->>'targetKey' = ${targetKey})
          )
      `;
      const boundary = boundaryRows[0]?.boundary || new Date(0);
      const effectiveSince = new Date(Math.max(new Date(boundary).getTime(), new Date(windowCutoff).getTime())).toISOString();
      const failRows = await txSql`
        SELECT event_type, metadata
        FROM auth_security_events
        WHERE school_id = ${schoolId}
          AND actor_key = ${attemptKey}
          AND event_type IN ('login_failed', 'login_lockout')
          AND created_at > ${effectiveSince}::timestamptz
      `;
      let failCount = 0;
      let prevLockUntil = 0;
      for (const r of failRows) {
        if (r.event_type === "login_failed") failCount += 1;
        const metaLock = Number(r.metadata?.lockUntil || 0);
        if (metaLock > prevLockUntil) prevLockUntil = metaLock;
      }
      const isAlreadyLocked = Boolean(prevLockUntil && now < prevLockUntil);
      const nextCount = isAlreadyLocked ? failCount : failCount + 1;
      const lockUntil = nextCount >= maxAttempts ? (isAlreadyLocked ? prevLockUntil : now + lockoutMs) : 0;

      await txSql`
        INSERT INTO auth_security_events (
          id, school_id, event_type, actor_role, actor_key, ip_address, user_agent, succeeded, metadata
        ) VALUES (
          ${uuidv4()}, ${schoolId}, 'login_failed', ${actorRole}, ${attemptKey}, ${ipAddress}, ${userAgent}, FALSE,
          ${JSON.stringify({ targetKey, count: nextCount, lockUntil })}::jsonb
        )
      `;

      if (lockUntil > 0 && !isAlreadyLocked) {
        await txSql`
          INSERT INTO auth_security_events (
            id, school_id, event_type, actor_role, actor_key, ip_address, user_agent, succeeded, metadata
          ) VALUES (
            ${uuidv4()}, ${schoolId}, 'login_lockout', ${actorRole}, ${attemptKey}, ${ipAddress}, ${userAgent}, FALSE,
            ${JSON.stringify({ targetKey, count: nextCount, lockUntil })}::jsonb
          )
        `;
      }

      return { count: nextCount, lockUntil, resetTime: now + windowMs };
    }, { schoolId });
  },

  async recordSuccessfulLogin({ attemptKey, targetKey, actorRole = "", ipAddress = "", userAgent = "", schoolId = "ccws" }) {
    const sql = getSql();
    await sql`
      INSERT INTO auth_security_events (
        id, school_id, event_type, actor_role, actor_key, ip_address, user_agent, succeeded, metadata
      ) VALUES (
        ${uuidv4()}, ${schoolId}, 'login_success', ${actorRole}, ${attemptKey}, ${ipAddress}, ${userAgent}, TRUE,
        ${JSON.stringify({ targetKey })}::jsonb
      )
    `;
  },

  async unlockAllLogins({ schoolId = "ccws", actorId = "admin", ipAddress = "" } = {}) {
    const sql = getSql();
    await sql`
      INSERT INTO auth_security_events (
        id, school_id, event_type, actor_role, actor_key, ip_address, succeeded, metadata
      ) VALUES (
        ${uuidv4()}, ${schoolId}, 'accounts_unlocked', 'admin', ${actorId}, ${ipAddress}, TRUE, '{}'::jsonb
      )
    `;
    await sql`DELETE FROM login_attempts WHERE school_id = ${schoolId}`;
  },

  async revokeToken({ jti, schoolId = "ccws", subject = "", role = "", reason = "logout", expiresAt }) {
    if (!jti) return false;
    const sql = getSql();
    const expIso = expiresAt ? new Date(expiresAt).toISOString() : new Date(Date.now() + 12 * 3600000).toISOString();
    await sql`
      INSERT INTO revoked_tokens (jti, school_id, subject, role, reason, expires_at)
      VALUES (${jti}, ${schoolId}, ${subject}, ${role}, ${reason}, ${expIso}::timestamptz)
      ON CONFLICT (jti) DO NOTHING
    `;
    return true;
  },

  async isTokenRevoked(jti) {
    if (!jti) return false;
    const sql = getSql();
    const rows = await sql`
      SELECT jti FROM revoked_tokens WHERE jti = ${jti} AND expires_at > NOW() LIMIT 1
    `;
    return rows.length > 0;
  },

  async invalidateTokensForSubject({ schoolId = "ccws", subjectKey, reason = "password_rotated" }) {
    if (!subjectKey) return 0;
    const sql = getSql();
    const rows = await sql`
      INSERT INTO auth_security_events (
        id, school_id, event_type, actor_role, actor_key, succeeded, metadata
      ) VALUES (
        ${uuidv4()}, ${schoolId}, 'tokens_invalidated', 'system', ${subjectKey}, TRUE,
        ${JSON.stringify({ reason })}::jsonb
      )
      RETURNING created_at
    `;
    return rows[0]?.created_at ? new Date(rows[0].created_at).getTime() : Date.now();
  },

  async isTokenIssuedBeforeInvalidation(schoolId = "ccws", subjectKey, iatSeconds, iatMs = 0) {
    if (!subjectKey || !iatSeconds) return false;
    const sql = getSql();
    const rows = await sql`
      SELECT created_at FROM auth_security_events
      WHERE school_id = ${schoolId} AND event_type = 'tokens_invalidated' AND actor_key = ${subjectKey}
      ORDER BY created_at DESC LIMIT 1
    `;
    if (!rows.length) return false;
    const invalidatedMs = new Date(rows[0].created_at).getTime();
    if (iatMs) return Number(iatMs) <= invalidatedMs;
    const invalidatedSec = Math.floor(invalidatedMs / 1000);
    return Number(iatSeconds) <= invalidatedSec;
  }
};

// Backwards-compatible rateLimits wrapper delegating login lockouts to auth_security_events
const rateLimits = {
  async checkLogin(attemptKey) {
    const targetKey = attemptKey.split(":").slice(1).join(":") || attemptKey;
    return security.checkLoginLockout(attemptKey, targetKey);
  },

  async recordFailedLogin(attemptKey, targetKey, maxAttempts, windowMs, lockoutMs) {
    const ipAddress = attemptKey.split(":")[0] || "unknown";
    const actorRole = targetKey.startsWith("admin") ? "admin" : targetKey.startsWith("mentor:") ? "mentor" : "student";
    return security.recordFailedLogin({
      attemptKey,
      targetKey,
      actorRole,
      ipAddress,
      maxAttempts,
      windowMs,
      lockoutMs
    });
  },

  async clearLogin(attemptKey, targetKey) {
    const ipAddress = attemptKey.split(":")[0] || "unknown";
    const actorRole = targetKey.startsWith("admin") ? "admin" : targetKey.startsWith("mentor:") ? "mentor" : "student";
    return security.recordSuccessfulLogin({ attemptKey, targetKey, actorRole, ipAddress });
  },

  async clearAllLogins() {
    return security.unlockAllLogins({});
  },

  async consumeWindowLimit(rateKey, maxRequests, windowMs, schoolId = "ccws") {
    const sql = getSql();
    const now = Date.now();
    const cleanSchool = String(schoolId || "ccws").trim().toLowerCase() || "ccws";
    const rows = await sql`
      INSERT INTO api_rate_limits (rate_key, school_id, count, window_start)
      VALUES (${rateKey}, ${cleanSchool}, 1, ${now})
      ON CONFLICT (rate_key) DO UPDATE SET
        count = CASE
          WHEN (${now} - api_rate_limits.window_start) > ${windowMs} THEN 1
          ELSE api_rate_limits.count + 1
        END,
        window_start = CASE
          WHEN (${now} - api_rate_limits.window_start) > ${windowMs} THEN ${now}
          ELSE api_rate_limits.window_start
        END
      RETURNING count, window_start
    `;
    const r = rows[0] || { count: 1, window_start: now };
    const count = Number(r.count || 1);
    const windowStart = Number(r.window_start || now);
    const secondsLeft = Math.max(1, Math.ceil((windowMs - (now - windowStart)) / 1000));
    return { allowed: count <= maxRequests, count, secondsLeft };
  }
};

async function getAdminStats(clubIds, schoolId = "ccws") {
  const perClub = {};
  const ensureBucket = cid => {
    const k = String(cid || "").toLowerCase();
    if (!k) return null;
    if (!perClub[k]) {
      perClub[k] = {
        clubId: k,
        activeMembers: 0,
        totalMembers: 0,
        tasksTotal: 0,
        tasksDone: 0,
        attendanceSessions: 0,
        eventsCount: 0,
        pendingJoinRequests: 0,
        pendingActivities: 0,
        approvedActivities: 0,
        resourcesCount: 0,
        badgesCount: 0
      };
    }
    return perClub[k];
  };

  (clubIds || []).forEach(ensureBucket);

  const sql = getSql();
  const [memberRows, taskRows, attRows, eventRows, joinRows, actRows, resRows, badgeRows, bookingRows, reportRows] = await Promise.all([
    sql`SELECT club_id, status FROM club_members WHERE school_id = ${schoolId}`,
    sql`SELECT club_id, status FROM club_tasks WHERE school_id = ${schoolId}`,
    sql`SELECT club_id FROM attendance_sessions WHERE school_id = ${schoolId}`,
    sql`SELECT club_id FROM club_events WHERE school_id = ${schoolId}`,
    sql`SELECT club_id, status FROM club_join_requests WHERE school_id = ${schoolId}`,
    sql`SELECT club_id, data FROM activities WHERE school_id = ${schoolId}`,
    sql`SELECT club_id FROM club_resources WHERE school_id = ${schoolId}`,
    sql`SELECT club_id FROM club_badges WHERE school_id = ${schoolId}`,
    sql`SELECT club_id, status FROM facility_bookings WHERE school_id = ${schoolId}`,
    sql`SELECT club_id, status FROM message_reports WHERE school_id = ${schoolId}`
  ]);

  memberRows.forEach(r => {
    const b = ensureBucket(r.club_id);
    if (!b) return;
    b.totalMembers += 1;
    if (r.status !== "revoked") b.activeMembers += 1;
  });
  taskRows.forEach(r => {
    const b = ensureBucket(r.club_id);
    if (!b) return;
    b.tasksTotal += 1;
    if (r.status === "done") b.tasksDone += 1;
  });
  attRows.forEach(r => { const b = ensureBucket(r.club_id); if (b) b.attendanceSessions += 1; });
  eventRows.forEach(r => { const b = ensureBucket(r.club_id); if (b) b.eventsCount += 1; });
  joinRows.forEach(r => {
    if (r.status !== "pending") return;
    const b = ensureBucket(r.club_id);
    if (b) b.pendingJoinRequests += 1;
  });
  actRows.forEach(r => {
    const d = r.data || {};
    const b = ensureBucket(r.club_id || d.clubId);
    if (!b) return;
    if (d.approved && !d.deleteRequested) b.approvedActivities += 1;
    else if (!d.approved || d.deleteRequested) b.pendingActivities += 1;
  });
  resRows.forEach(r => { const b = ensureBucket(r.club_id); if (b) b.resourcesCount += 1; });
  badgeRows.forEach(r => { const b = ensureBucket(r.club_id); if (b) b.badgesCount += 1; });

  const clubs = Object.values(perClub);
  const pendingBookings = (bookingRows || []).filter(r => r.status === "pending").length;
  const openReports = (reportRows || []).filter(r => r.status === "open").length;
  const totals = clubs.reduce((acc, c) => {
    Object.keys(acc).forEach(k => { if (typeof c[k] === "number") acc[k] += c[k]; });
    return acc;
  }, {
    activeMembers: 0,
    tasksTotal: 0,
    tasksDone: 0,
    attendanceSessions: 0,
    eventsCount: 0,
    pendingJoinRequests: 0,
    pendingActivities: 0,
    approvedActivities: 0,
    resourcesCount: 0,
    badgesCount: 0,
    pendingBookings,
    openReports
  });

  return { totals, clubs };
}

// ─── Inter-House Cup Config & Idempotent Ledger ──────────────────────────────
const DEFAULT_HOUSE_CONFIG = {
  houses: [
    { name: "Amber", color: "#D97706" },
    { name: "Emerald", color: "#16A34A" },
    { name: "Ruby", color: "#8B1D2C" },
    { name: "Sapphire", color: "#2563EB" }
  ],
  pointRules: {
    badgeAward: 15,
    activityApproval: 20,
    competitionWin: 30,
    taskMilestone: 10
  }
};

const houses = {
  async getConfig(schoolId = "ccws") {
    const sql = getSql();
    const rows = await sql`SELECT * FROM house_config WHERE school_id = ${schoolId} LIMIT 1`;
    if (!rows.length) {
      const nowIso = new Date().toISOString();
      await sql`
        INSERT INTO house_config (school_id, houses, point_rules, updated_at)
        VALUES (
          ${schoolId},
          ${JSON.stringify(DEFAULT_HOUSE_CONFIG.houses)}::jsonb,
          ${JSON.stringify(DEFAULT_HOUSE_CONFIG.pointRules)}::jsonb,
          ${nowIso}
        )
        ON CONFLICT (school_id) DO NOTHING
      `;
      return {
        schoolId,
        houses: DEFAULT_HOUSE_CONFIG.houses.map(h => ({ ...h })),
        pointRules: { ...DEFAULT_HOUSE_CONFIG.pointRules },
        updatedAt: nowIso
      };
    }
    const r = rows[0];
    const hList = Array.isArray(r.houses) && r.houses.length ? r.houses : DEFAULT_HOUSE_CONFIG.houses;
    const pr = r.point_rules && typeof r.point_rules === "object" ? { ...DEFAULT_HOUSE_CONFIG.pointRules, ...r.point_rules } : { ...DEFAULT_HOUSE_CONFIG.pointRules };
    return {
      schoolId,
      houses: hList,
      pointRules: pr,
      updatedAt: r.updated_at || ""
    };
  },

  async saveConfig({ schoolId = "ccws", housesList, pointRules, actorId = "admin", ipAddress = "" }) {
    const sql = getSql();
    const existing = await this.getConfig(schoolId);
    const cleanHouses = (Array.isArray(housesList) && housesList.length ? housesList : existing.houses)
      .slice(0, 8)
      .map(h => ({
        name: String(h?.name || "").trim().slice(0, 32),
        color: /^#[0-9a-fA-F]{6}$/.test(String(h?.color || "").trim()) ? String(h.color).trim() : "#1B2A3A"
      }))
      .filter(h => h.name);
    if (!cleanHouses.length) throw new Error("At least one school house is required.");

    const cleanRules = {
      badgeAward: Math.max(0, Math.min(500, Number(pointRules?.badgeAward ?? existing.pointRules.badgeAward) || 0)),
      activityApproval: Math.max(0, Math.min(500, Number(pointRules?.activityApproval ?? existing.pointRules.activityApproval) || 0)),
      competitionWin: Math.max(0, Math.min(500, Number(pointRules?.competitionWin ?? existing.pointRules.competitionWin) || 0)),
      taskMilestone: Math.max(0, Math.min(500, Number(pointRules?.taskMilestone ?? existing.pointRules.taskMilestone) || 0))
    };

    const nowIso = new Date().toISOString();
    await sql`
      INSERT INTO house_config (school_id, houses, point_rules, updated_at)
      VALUES (${schoolId}, ${JSON.stringify(cleanHouses)}::jsonb, ${JSON.stringify(cleanRules)}::jsonb, ${nowIso})
      ON CONFLICT (school_id) DO UPDATE SET
        houses = EXCLUDED.houses,
        point_rules = EXCLUDED.point_rules,
        updated_at = EXCLUDED.updated_at
    `;

    await logAuditEvent({
      schoolId,
      actorRole: "admin",
      actorId,
      action: "house.config_updated",
      targetType: "house_config",
      targetId: schoolId,
      ipAddress,
      details: { houses: cleanHouses, pointRules: cleanRules }
    });

    return { schoolId, houses: cleanHouses, pointRules: cleanRules, updatedAt: nowIso };
  },

  async resolveHouseName(rawHouse, schoolId = "ccws") {
    const target = String(rawHouse || "").trim();
    if (!target) return "";
    const cfg = await this.getConfig(schoolId);
    const match = cfg.houses.find(h => h.name.toLowerCase() === target.toLowerCase());
    return match ? match.name : target;
  },

  async awardPoints({
    schoolId = "ccws",
    house,
    clubId = "",
    enrollmentNo = "",
    studentName = "",
    points,
    sourceType,
    sourceId,
    reason = "",
    awardedByRole = "mentor",
    awardedBy = "",
    ipAddress = "",
    txSql = null
  }) {
    const cleanHouse = await this.resolveHouseName(house, schoolId);
    const pts = Math.round(Number(points));
    if (!cleanHouse) return { error: "House name is required." };
    if (!Number.isFinite(pts) || pts === 0) return { error: "Points must be a non-zero integer." };

    const sql = txSql || getSql();
    const id = uuidv4();
    const cleanSourceType = String(sourceType || "manual").trim().slice(0, 32);
    const cleanSourceId = String(sourceId || id).trim();
    const cleanEnr = String(enrollmentNo || "").trim().toUpperCase();

    const rows = await sql`
      INSERT INTO house_points_ledger (
        id, school_id, house, club_id, enrollment_no, student_name, points,
        source_type, source_id, reason, awarded_by_role, awarded_by
      ) VALUES (
        ${id}, ${schoolId}, ${cleanHouse}, ${String(clubId || "").toLowerCase()},
        ${cleanEnr}, ${String(studentName || "")}, ${pts},
        ${cleanSourceType}, ${cleanSourceId}, ${String(reason || "").slice(0, 300)},
        ${String(awardedByRole || "mentor")}, ${String(awardedBy || "")}
      )
      ON CONFLICT (school_id, source_type, source_id, enrollment_no) DO NOTHING
      RETURNING *
    `;

    if (!rows.length) {
      return { duplicate: true };
    }

    await logAuditEvent({
      schoolId,
      clubId: String(clubId || "").toLowerCase(),
      actorRole: awardedByRole,
      actorId: awardedBy || awardedByRole,
      action: awardedByRole === "admin" ? "house.points_adjusted" : "house.points_awarded",
      targetType: "house_points_ledger",
      targetId: rows[0].id,
      ipAddress,
      details: { house: cleanHouse, points: pts, sourceType: cleanSourceType, sourceId: cleanSourceId, enrollmentNo: cleanEnr, reason },
      txSql
    });

    return { entry: rows[0] };
  },

  async getStandings(schoolId = "ccws") {
    const sql = getSql();
    const [cfg, ledgerRows, memberRows] = await Promise.all([
      this.getConfig(schoolId),
      sql`
        SELECT house, club_id, points
        FROM house_points_ledger
        WHERE school_id = ${schoolId}
      `,
      sql`
        SELECT house, COUNT(DISTINCT enrollment_no)::int AS member_count
        FROM club_members
        WHERE school_id = ${schoolId} AND status <> 'revoked' AND house <> ''
        GROUP BY house
      `
    ]);

    const colorMap = new Map(cfg.houses.map(h => [h.name.toLowerCase(), { name: h.name, color: h.color }]));
    const totalsMap = new Map();
    cfg.houses.forEach(h => {
      totalsMap.set(h.name.toLowerCase(), {
        house: h.name,
        color: h.color,
        points: 0,
        awardsCount: 0,
        memberCount: 0
      });
    });

    memberRows.forEach(r => {
      const k = String(r.house || "").trim().toLowerCase();
      if (!k) return;
      if (!totalsMap.has(k)) {
        totalsMap.set(k, { house: r.house, color: "#1B2A3A", points: 0, awardsCount: 0, memberCount: 0 });
      }
      totalsMap.get(k).memberCount += Number(r.member_count || 0);
    });

    const byClubMap = new Map();
    ledgerRows.forEach(r => {
      const hk = String(r.house || "").trim().toLowerCase();
      const canonical = colorMap.get(hk)?.name || r.house;
      if (!totalsMap.has(hk)) {
        totalsMap.set(hk, { house: canonical, color: colorMap.get(hk)?.color || "#1B2A3A", points: 0, awardsCount: 0, memberCount: 0 });
      }
      const bucket = totalsMap.get(hk);
      bucket.points += Number(r.points || 0);
      bucket.awardsCount += 1;

      const cid = String(r.club_id || "general").toLowerCase();
      const ck = `${cid}::${hk}`;
      if (!byClubMap.has(ck)) {
        byClubMap.set(ck, { clubId: cid, house: canonical, color: bucket.color, points: 0 });
      }
      byClubMap.get(ck).points += Number(r.points || 0);
    });

    const standings = Array.from(totalsMap.values()).sort((a, b) => b.points - a.points || a.house.localeCompare(b.house));
    const byClub = Array.from(byClubMap.values()).sort((a, b) => b.points - a.points);
    const leader = standings[0] || null;

    return {
      schoolId,
      leader: leader ? { house: leader.house, color: leader.color, points: leader.points } : null,
      standings,
      byClub,
      housesConfig: cfg.houses,
      pointRules: cfg.pointRules
    };
  },

  async listLedger({ schoolId = "ccws", limit = 40 } = {}) {
    const sql = getSql();
    const rows = await sql`
      SELECT id, school_id, house, club_id, points, source_type, source_id, reason, awarded_by_role, awarded_by, awarded_at
      FROM house_points_ledger
      WHERE school_id = ${schoolId}
      ORDER BY awarded_at DESC
      LIMIT ${Math.max(1, Math.min(100, Number(limit) || 40))}
    `;
    return rows.map(r => ({
      _id: r.id,
      house: r.house,
      clubId: r.club_id,
      points: Number(r.points || 0),
      sourceType: r.source_type,
      reason: r.reason || "",
      awardedByRole: r.awarded_by_role,
      awardedBy: r.awarded_by,
      awardedAt: r.awarded_at
    }));
  }
};

// ─── Principal's Command Centre, Inspection Dossier & Admin AI Snapshot ──────

async function getCommandCentre({ schoolId = "ccws", term = "2026-27-T1", clubIds = [], resolveClubMeta } = {}) {
  const sql = getSql();
  const [baseStats, houseData, attSessions, attRecords, tasksRows, badgeRows, eventRows, bookingRows, reportRows, actRows, refRows, memberRows] = await Promise.all([
    getAdminStats(clubIds, schoolId),
    houses.getStandings(schoolId),
    sql`SELECT id, club_id, session_date, sewa_hours, submitted FROM attendance_sessions WHERE school_id = ${schoolId}`,
    sql`SELECT club_id, enrollment_no, status FROM attendance_records WHERE school_id = ${schoolId}`,
    sql`SELECT club_id, assigned_to, status, completed_by, competency_tags, sewa_hours FROM club_tasks WHERE school_id = ${schoolId}`,
    sql`SELECT club_id, competency_tags, sewa_hours FROM club_badges WHERE school_id = ${schoolId}`,
    sql`SELECT club_id, competency_tags, sewa_hours, rsvps_json FROM club_events WHERE school_id = ${schoolId}`,
    sql`SELECT club_id, status FROM facility_bookings WHERE school_id = ${schoolId}`,
    sql`SELECT club_id, status FROM message_reports WHERE school_id = ${schoolId}`,
    sql`SELECT club_id, data, competency_tags, sewa_hours FROM activities WHERE school_id = ${schoolId}`,
    sql`SELECT club_id, approved_for_hpc FROM student_reflections WHERE school_id = ${schoolId} AND term = ${term}`,
    sql`SELECT club_id, enrollment_no, status, last_login_at FROM club_members WHERE school_id = ${schoolId}`
  ]);

  const sevenDaysAgoIso = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  const compMap = new Map(PARAKH_COMPETENCIES.map(c => [c, 0]));

  const attPresentByClub = new Map();
  const attMarkedByClub = new Map();
  const participatingStudents = new Set();
  attRecords.forEach(r => {
    const cid = String(r.club_id || "").toLowerCase();
    const st = String(r.status || "unmarked");
    if (st !== "unmarked") {
      attMarkedByClub.set(cid, (attMarkedByClub.get(cid) || 0) + 1);
      if (st === "present" || st === "excused") {
        attPresentByClub.set(cid, (attPresentByClub.get(cid) || 0) + 1);
        participatingStudents.add(r.enrollment_no);
      }
    }

  });

  const lastSessByClub = new Map();
  const recentSessClubs = new Set();
  attSessions.forEach(s => {
    const cid = String(s.club_id || "").toLowerCase();
    const d = String(s.session_date || "");
    if (d && d >= sevenDaysAgoIso) recentSessClubs.add(cid);
    if (d && (!lastSessByClub.get(cid) || d > lastSessByClub.get(cid))) {
      lastSessByClub.set(cid, d);
    }
  });

  const sewaByClub = new Map();
  tasksRows.forEach(t => {
    const cid = String(t.club_id || "").toLowerCase();
    const tags = Array.isArray(t.competency_tags) ? t.competency_tags : parseJsonArray(t.competency_tags);
    accumulateCompetencyCounts(tags, compMap);
    const compArr = Array.isArray(t.completed_by) ? t.completed_by : parseJsonArray(t.completed_by);
    compArr.forEach(c => { if (c?.enrollmentNo) participatingStudents.add(c.enrollmentNo); });
    const doneCount = t.assigned_to === "all" ? compArr.length : (t.status === "done" ? 1 : 0);
    sewaByClub.set(cid, (sewaByClub.get(cid) || 0) + doneCount * Number(t.sewa_hours || 0));
  });
  badgeRows.forEach(b => {
    const cid = String(b.club_id || "").toLowerCase();
    const tags = Array.isArray(b.competency_tags) ? b.competency_tags : parseJsonArray(b.competency_tags);
    accumulateCompetencyCounts(tags, compMap);
    sewaByClub.set(cid, (sewaByClub.get(cid) || 0) + Number(b.sewa_hours || 0));
  });
  eventRows.forEach(ev => {
    const cid = String(ev.club_id || "").toLowerCase();
    const tags = Array.isArray(ev.competency_tags) ? ev.competency_tags : parseJsonArray(ev.competency_tags);
    accumulateCompetencyCounts(tags, compMap);
    const goingCount = parseJsonArray(ev.rsvps_json).filter(r => r.status === "going").length;
    sewaByClub.set(cid, (sewaByClub.get(cid) || 0) + goingCount * Number(ev.sewa_hours || 0));
  });
  actRows.forEach(a => {
    const tags = Array.isArray(a.competency_tags) ? a.competency_tags : parseJsonArray(a.competency_tags);
    accumulateCompetencyCounts(tags, compMap);
  });

  const activeEnrollments = new Set();
  memberRows.forEach(m => {
    if (m.status !== "revoked") {
      activeEnrollments.add(m.enrollment_no);
      if (m.last_login_at) participatingStudents.add(m.enrollment_no);
    }
  });

  let totalPresent = 0;
  let totalMarked = 0;
  attPresentByClub.forEach(v => { totalPresent += v; });
  attMarkedByClub.forEach(v => { totalMarked += v; });
  const overallAttendancePct = totalMarked > 0 ? Math.round((totalPresent / totalMarked) * 100) : 0;

  let totalSewaHours = 0;
  sewaByClub.forEach(v => { totalSewaHours += v; });
  totalSewaHours = Math.round(totalSewaHours * 100) / 100;

  const t = baseStats.totals;
  const taskCompletionPct = t.tasksTotal > 0 ? Math.round((t.tasksDone / t.tasksTotal) * 100) : 0;
  const activeParticipationPct = activeEnrollments.size > 0
    ? Math.round((participatingStudents.size / activeEnrollments.size) * 100)
    : 0;
  const hpcApprovedCount = refRows.filter(r => r.approved_for_hpc).length;
  const hpcCompletionPct = activeEnrollments.size > 0
    ? Math.min(100, Math.round((hpcApprovedCount / activeEnrollments.size) * 100))
    : 0;

  const enrichedClubs = baseStats.clubs.map(c => {
    const cid = c.clubId.toLowerCase();
    const meta = resolveClubMeta ? resolveClubMeta(cid, schoolId) : {};
    const mMarked = attMarkedByClub.get(cid) || 0;
    const mPresent = attPresentByClub.get(cid) || 0;
    const attPct = mMarked > 0 ? Math.round((mPresent / mMarked) * 100) : null;
    return {
      ...c,
      name: meta?.name || cid,
      mentorName: meta?.mentorName || "",
      category: meta?.category || "General",
      color: meta?.color || "#1B2A3A",
      attendancePct: attPct,
      sewaHours: Math.round((sewaByClub.get(cid) || 0) * 100) / 100,
      hasSessionThisWeek: recentSessClubs.has(cid),
      lastSessionDate: lastSessByClub.get(cid) || ""
    };
  });

  const clubsMissingAttendanceThisWeek = enrichedClubs
    .filter(c => !c.hasSessionThisWeek)
    .map(c => ({ clubId: c.clubId, name: c.name }));

  const pendingJoinClubs = enrichedClubs
    .filter(c => c.pendingJoinRequests > 0)
    .map(c => ({ clubId: c.clubId, name: c.name, count: c.pendingJoinRequests }));

  const pendingActivityClubs = enrichedClubs
    .filter(c => c.pendingActivities > 0)
    .map(c => ({ clubId: c.clubId, name: c.name, count: c.pendingActivities }));

  return {
    schoolId,
    term,
    generatedAt: new Date().toISOString(),
    kpis: {
      totalClubs: enrichedClubs.length,
      activeMembers: t.activeMembers,
      activeParticipationPct,
      overallAttendancePct,
      taskCompletionPct,
      totalSewaHours,
      hpcCompletionPct,
      pendingJoinRequests: t.pendingJoinRequests,
      pendingActivities: t.pendingActivities,
      pendingBookings: (bookingRows || []).filter(b => b.status === "pending").length,
      openReports: (reportRows || []).filter(r => r.status === "open").length,
      houseCupLeader: houseData.leader
    },
    alerts: {
      clubsMissingAttendanceThisWeek,
      pendingJoinApplicationsTotal: t.pendingJoinRequests,
      pendingJoinClubs,
      pendingActivityApprovalsTotal: t.pendingActivities,
      pendingActivityClubs,
      pendingBookings: (bookingRows || []).filter(b => b.status === "pending").length,
      openReports: (reportRows || []).filter(r => r.status === "open").length
    },
    competencyDistribution: Array.from(compMap.entries())
      .map(([competency, count]) => ({ competency, count }))
      .sort((a, b) => b.count - a.count),
    houseStandings: houseData.standings,
    totals: t,
    clubs: enrichedClubs
  };
}

async function getInspectionDossier({
  schoolId = "ccws",
  academicYear = "2026-27",
  fromDate = "",
  toDate = "",
  clubIds = [],
  resolveClubMeta
} = {}) {
  const cc = await getCommandCentre({ schoolId, term: `${academicYear}-T1`, clubIds, resolveClubMeta });
  const selectedIds = (Array.isArray(clubIds) && clubIds.length)
    ? new Set(clubIds.map(c => String(c).toLowerCase()))
    : null;

  const targetClubs = cc.clubs.filter(c => !selectedIds || selectedIds.has(c.clubId.toLowerCase()));
  const clubs = [];

  for (const club of targetClubs) {
    const cid = club.clubId.toLowerCase();
    const [sessions, acts, clubBadges, clubTasks] = await Promise.all([
      attendance.listByClub(cid, schoolId),
      activities.findByClub(cid, false, schoolId),
      badges.listByClub(cid, undefined, schoolId),
      tasks.findForParticipant(cid, "mentor", "", schoolId)
    ]);

    const inRange = (dtStr) => {
      const d = String(dtStr || "").slice(0, 10);
      if (!d) return !fromDate && !toDate;
      if (fromDate && d < fromDate) return false;
      if (toDate && d > toDate) return false;
      return true;
    };

    const filteredSessions = sessions.filter(s => inRange(s.sessionDate)).map(s => ({
      _id: s._id,
      title: s.title,
      sessionDate: s.sessionDate,
      startTime: s.startTime || "",
      submitted: Boolean(s.submitted),
      presentCount: (s.records || []).filter(r => r.status === "present").length,
      lateCount: (s.records || []).filter(r => r.status === "late").length,
      absentCount: (s.records || []).filter(r => r.status === "absent").length,
      excusedCount: (s.records || []).filter(r => r.status === "excused").length,
      totalRecords: (s.records || []).length
    }));

    const filteredActs = acts.filter(a => inRange(a.date)).map(a => ({
      id: a.id,
      title: a.title,
      date: a.date || "",
      tag: a.tag || "Activity",
      img: a.img || "",
      desc: a.desc || "",
      competencyTags: a.competencyTags || [],
      sewaHours: Number(a.sewaHours || 0),
      approvedAt: a.approvedAt || a.uploadedAt || ""
    }));

    const sewaLogs = [];
    clubTasks.forEach(t => {
      if (Number(t.sewaHours || 0) > 0 && inRange(t.createdAt)) {
        const completions = (t.completedBy || []).length || (t.status === "done" ? 1 : 0);
        if (completions > 0) {
          sewaLogs.push({
            kind: "Task",
            title: t.title,
            hoursPerParticipant: Number(t.sewaHours),
            participants: completions,
            totalHours: Math.round(completions * Number(t.sewaHours) * 100) / 100,
            competencyTags: t.competencyTags || []
          });
        }
      }
    }
);
    clubBadges.forEach(b => {
      if (Number(b.sewaHours || 0) > 0 && inRange(b.awardedAt)) {
        sewaLogs.push({
          kind: "Badge",
          title: `${b.title} (${b.studentName || b.enrollmentNo})`,
          hoursPerParticipant: Number(b.sewaHours),
          participants: 1,
          totalHours: Number(b.sewaHours),
          competencyTags: b.competencyTags || []
        });
      }
    }
);

    clubs.push({
      clubId: cid,
      name: club.name,
      mentorName: club.mentorName || "Assigned Faculty Mentor",
      activeMembers: club.activeMembers,
      attendancePct: club.attendancePct,
      totalSewaHours: club.sewaHours,
      sessions: filteredSessions,
      approvedActivities: filteredActs,
      sewaLogs,
      mentorSignOff: {
        mentorName: club.mentorName || "Club Mentor",
        verificationText: `Certified accurate co-curricular attendance, activity photography, and SEWA evidence log for ${club.name} Club (${academicYear}).`
      }
    }
);
  }

  const schoolCfg = await schoolConfig.get(schoolId);
  return {
    schoolName: schoolCfg?.schoolName || "Cambridge Court World School",
    schoolId,
    academicYear,
    fromDate: fromDate || "Term Start",
    toDate: toDate || new Date().toISOString().slice(0, 10),
    generatedAt: new Date().toISOString(),
    kpis: cc.kpis,
    houseStandings: cc.houseStandings,
    competencyDistribution: cc.competencyDistribution,
    clubs
  };
}

const backup = {
  async exportTenant(schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const [
      scRows, hRows, clubRows, memberRows, actRows, taskRows, eventRows,
      pollRows, badgeRows, resourceRows, joinRows, bookingRows, refRows, ledgerRows
    ] = await Promise.all([
      sql`SELECT school_id, school_name, short_name, tagline, logo_url, crest_url, surface_color, ground_color, primary_color, accent_color, gold_color, custom_domain, peer_chat_enabled, framework_label, active_term, venues, brand_json, updated_at FROM school_config WHERE school_id = ${schoolId} LIMIT 1`,
      houses.getConfig(schoolId),
      sql`SELECT club_id, name, formatted_name, category, desc_text, color, bg, border, img, link, join_link, mentor_name, timings, grades, day, sort_order, active FROM clubs WHERE school_id = ${schoolId} ORDER BY sort_order ASC, club_id ASC`,
      sql`SELECT club_id, enrollment_no, name, grade, section, role, house, status, bio, guardian_consent, portfolio_public, added_by, added_at, last_login_at FROM club_members WHERE school_id = ${schoolId} ORDER BY club_id ASC, enrollment_no ASC`,
      sql`SELECT id, club_id, data, competency_tags, sewa_hours FROM activities WHERE school_id = ${schoolId}`,
      sql`SELECT id, club_id, title, description, assigned_to, assigned_to_name, due_date, priority, status, completed_by, competency_tags, sewa_hours, created_by_label, created_at FROM club_tasks WHERE school_id = ${schoolId}`,
      sql`SELECT id, club_id, title, description, event_date, start_time, location, rsvps_json, competency_tags, sewa_hours, created_by, created_at FROM club_events WHERE school_id = ${schoolId}`,
      sql`SELECT id, club_id, question, options, created_by, closed, created_at FROM club_polls WHERE school_id = ${schoolId}`,
      sql`SELECT id, club_id, enrollment_no, student_name, title, icon, note, competency_tags, sewa_hours, awarded_by, awarded_at FROM club_badges WHERE school_id = ${schoolId}`,
      sql`SELECT id, club_id, title, description, category, kind, url, file_id, file_name, mime_type, size, created_by, created_at FROM club_resources WHERE school_id = ${schoolId}`,
      sql`SELECT id, club_id, enrollment_no, student_name, grade_section, email, interest_note, status, claim_code, claimed_at, reviewed_by, reviewed_at, created_at FROM club_join_requests WHERE school_id = ${schoolId}`,
      sql`SELECT id, club_id, facility_name, resource_name, facility_type, booking_date, start_time, end_time, purpose, expected_headcount, status, booked_by, admin_note, reviewed_by, reviewed_at, created_at FROM facility_bookings WHERE school_id = ${schoolId}`,
      sql`SELECT id, club_id, enrollment_no, term, skill_built, project_contribution, self_rating, growth_goal, competency_self_tags, peer_nomination_enrollment_no, peer_nomination_category, peer_nomination_reason, ai_hpc_remark, mentor_approved_remark, mentor_observation, approved_for_hpc, created_at FROM student_reflections WHERE school_id = ${schoolId}`,
      sql`SELECT id, club_id, house, enrollment_no, student_name, points, source_type, source_id, reason, awarded_by_role, awarded_by, awarded_at FROM house_points_ledger WHERE school_id = ${schoolId}`
    ]);
    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      schoolId,
      schoolConfig: schoolConfig._mapRow(scRows[0], schoolId),
      houseConfig: hRows,
      clubs: clubRows.map(c => ({
        clubId: c.club_id,
        name: c.name,
        formattedName: c.formatted_name,
        category: c.category,
        desc: c.desc_text,
        color: c.color,
        bg: c.bg,
        border: c.border,
        img: c.img,
        link: c.link,
        joinLink: c.join_link,
        mentorName: c.mentor_name,
        timings: c.timings,
        grades: c.grades,
        day: c.day,
        order: c.sort_order,
        active: c.active !== false
      })),
      members: memberRows.map(m => ({
        clubId: m.club_id,
        enrollmentNo: m.enrollment_no,
        name: m.name,
        grade: m.grade,
        section: m.section,
        role: m.role,
        house: m.house,
        status: m.status,
        bio: m.bio || "",
        guardianConsent: Boolean(m.guardian_consent),
        portfolioPublic: Boolean(m.portfolio_public),
        addedBy: m.added_by || "backup",
        addedAt: m.added_at || ""
      })),
      activities: actRows.map(a => ({ id: a.id, clubId: a.club_id, ...(a.data || {}), competencyTags: a.competency_tags || [], sewaHours: Number(a.sewa_hours || 0) })),
      tasks: taskRows,
      events: eventRows,
      polls: pollRows,
      badges: badgeRows,
      resources: resourceRows,
      joinRequests: joinRows,
      bookings: bookingRows,
      reflections: refRows,
      housePointsLedger: ledgerRows
    };
  },

  async restoreTenant(schoolId, snapshot, { actorId = "admin", ipAddress = "", replaceExisting = false } = {}) {
    if (!schoolId) throw new Error("schoolId is required");
    if (!snapshot || typeof snapshot !== "object") throw new Error("Invalid backup snapshot.");
    const cfg = snapshot.schoolConfig;
    if (cfg && typeof cfg === "object") {
      await schoolConfig.update(schoolId, {
        schoolName: cfg.schoolName,
        shortName: cfg.shortName,
        tagline: cfg.tagline,
        logoUrl: cfg.logoUrl,
        crestUrl: cfg.crestUrl,
        surfaceColor: cfg.surfaceColor,
        groundColor: cfg.groundColor,
        primaryColor: cfg.primaryColor,
        accentColor: cfg.accentColor,
        goldColor: cfg.goldColor,
        peerChatEnabled: cfg.peerChatEnabled,
        frameworkLabel: cfg.frameworkLabel,
        activeTerm: cfg.activeTerm,
        venues: Array.isArray(cfg.venues) && cfg.venues.length ? cfg.venues : undefined,
        brand: cfg.brand,
        actorId,
        ipAddress
      });
    }
    if (snapshot.houseConfig?.houses?.length) {
      await houses.saveConfig({
        schoolId,
        housesList: snapshot.houseConfig.houses,
        pointRules: snapshot.houseConfig.pointRules || DEFAULT_HOUSE_CONFIG.pointRules,
        actorId,
        ipAddress
      });
    }
    const restored = { clubs: 0, members: 0, activities: 0 };
    await withTransaction(async txSql => {
      if (replaceExisting) {
        if (Array.isArray(snapshot.clubs)) {
          const keepClubIds = snapshot.clubs.map(c => String(c.clubId || "").toLowerCase().trim()).filter(Boolean);
          if (keepClubIds.length) {
            await txSql`DELETE FROM clubs WHERE school_id = ${schoolId} AND NOT (club_id = ANY(${keepClubIds}::text[]))`;
          }
        }
        if (Array.isArray(snapshot.members)) {
          await txSql`DELETE FROM club_members WHERE school_id = ${schoolId}`;
        }
        if (Array.isArray(snapshot.activities)) {
          const keepActIds = snapshot.activities.map(a => String(a.id || "")).filter(Boolean);
          if (keepActIds.length) {
            await txSql`DELETE FROM activities WHERE school_id = ${schoolId} AND NOT (id = ANY(${keepActIds}::text[]))`;
          }
        }
      }
      if (Array.isArray(snapshot.clubs)) {
        for (let i = 0; i < snapshot.clubs.length; i++) {
          const c = snapshot.clubs[i];
          const cid = String(c.clubId || "").toLowerCase().trim();
          if (!cid) continue;
          const color = c.color || "#1B2A3A";
          await txSql`
            INSERT INTO clubs (
              school_id, club_id, name, formatted_name, category, desc_text, color, bg, border,
              img, link, join_link, mentor_name, password_hash, timings, grades, day, sort_order, active
            ) VALUES (
              ${schoolId}, ${cid}, ${String(c.name || cid)}, ${String(c.formattedName || c.name || cid)},
              ${String(c.category || "General")}, ${String(c.desc || "")}, ${color},
              ${String(c.bg || `${color}1a`)}, ${String(c.border || `${color}33`)},
              ${String(c.img || "images/favicon.jpg")}, ${String(c.link || `club.html?club=${cid}`)},
              ${String(c.joinLink || "")}, ${String(c.mentorName || "")}, '',
              ${String(c.timings || "")}, ${String(c.grades || "")}, ${String(c.day || "")},
              ${Number(c.order ?? (i + 1))}, ${c.active !== false}
            )
            ON CONFLICT (school_id, club_id) DO UPDATE SET
              name = EXCLUDED.name,
              formatted_name = EXCLUDED.formatted_name,
              category = EXCLUDED.category,
              desc_text = EXCLUDED.desc_text,
              color = EXCLUDED.color,
              bg = EXCLUDED.bg,
              border = EXCLUDED.border,
              img = EXCLUDED.img,
              link = EXCLUDED.link,
              join_link = EXCLUDED.join_link,
              mentor_name = EXCLUDED.mentor_name,
              timings = EXCLUDED.timings,
              grades = EXCLUDED.grades,
              day = EXCLUDED.day,
              sort_order = EXCLUDED.sort_order,
              active = EXCLUDED.active
          `;
          restored.clubs++;
        }
      }
      if (Array.isArray(snapshot.members)) {
        for (const m of snapshot.members) {
          const cid = String(m.clubId || "").toLowerCase().trim();
          const enr = String(m.enrollmentNo || "").toUpperCase().trim();
          if (!cid || !enr) continue;
          await txSql`
            INSERT INTO club_members (
              id, school_id, club_id, enrollment_no, name, grade, section, role, house, status, bio, added_by, added_at
            ) VALUES (
              ${uuidv4()}, ${schoolId}, ${cid}, ${enr}, ${String(m.name || "")}, ${String(m.grade || "")},
              ${String(m.section || "")}, ${String(m.role || "member")}, ${String(m.house || "")},
              ${String(m.status || "active")}, ${String(m.bio || "")}, 'backup_restore', ${String(m.addedAt || new Date().toISOString())}
            )
            ON CONFLICT (school_id, club_id, enrollment_no) DO UPDATE SET
              name = EXCLUDED.name,
              grade = EXCLUDED.grade,
              section = EXCLUDED.section,
              role = EXCLUDED.role,
              house = EXCLUDED.house,
              status = EXCLUDED.status
          `;
          restored.members++;
        }
      }
      if (Array.isArray(snapshot.activities)) {
        for (const a of snapshot.activities) {
          const id = String(a.id || uuidv4());
          const cid = String(a.clubId || "").toLowerCase().trim();
          if (!cid) continue;
          await txSql`
            INSERT INTO activities (id, school_id, club_id, data, competency_tags, sewa_hours)
            VALUES (
              ${id}, ${schoolId}, ${cid}, ${JSON.stringify(a)}::jsonb,
              ${JSON.stringify(Array.isArray(a.competencyTags) ? a.competencyTags : [])}::jsonb,
              ${Number(a.sewaHours || 0)}
            )
            ON CONFLICT (id) DO UPDATE SET
              data = EXCLUDED.data,
              competency_tags = EXCLUDED.competency_tags,
              sewa_hours = EXCLUDED.sewa_hours
            WHERE activities.school_id = ${schoolId}
          `;
          restored.activities++;
        }
      }
    }, { schoolId });
    await logAuditEvent({
      schoolId,
      actorRole: "admin",
      actorId,
      action: "school.backup_restored",
      targetType: "school_config",
      targetId: schoolId,
      metadata: restored,
      ipAddress
    });
    return { restored };
  }
};

const inspectionSnapshots = {
  async create({ schoolId, academicYear, termLabel = "", fromDate = "", toDate = "", payload, integrityHash, signatureHmac, lockedBy = "admin" }) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const id = uuidv4();
    const rows = await sql`
      INSERT INTO inspection_snapshots (
        id, school_id, academic_year, term_label, from_date, to_date,
        payload_json, integrity_hash, signature_hmac, locked_by, locked_at
      ) VALUES (
        ${id}, ${schoolId}, ${academicYear}, ${termLabel}, ${fromDate}, ${toDate},
        ${JSON.stringify(payload || {})}::jsonb, ${integrityHash}, ${signatureHmac}, ${lockedBy}, NOW()
      )
      ON CONFLICT (integrity_hash) DO UPDATE SET locked_by = inspection_snapshots.locked_by
      RETURNING id, school_id, academic_year, term_label, from_date, to_date, integrity_hash, signature_hmac, locked_by, locked_at
    `;
    return rows[0] ? {
      id: rows[0].id,
      schoolId: rows[0].school_id,
      academicYear: rows[0].academic_year,
      termLabel: rows[0].term_label || "",
      fromDate: rows[0].from_date || "",
      toDate: rows[0].to_date || "",
      integrityHash: rows[0].integrity_hash,
      signatureHmac: rows[0].signature_hmac,
      lockedBy: rows[0].locked_by,
      lockedAt: rows[0].locked_at ? new Date(rows[0].locked_at).toISOString() : ""
    } : null;
  },

  async list(schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`
      SELECT id, school_id, academic_year, term_label, from_date, to_date, integrity_hash, signature_hmac, locked_by, locked_at
      FROM inspection_snapshots
      WHERE school_id = ${schoolId}
      ORDER BY locked_at DESC
      LIMIT 30
    `;
    return rows.map(r => ({
      id: r.id,
      schoolId: r.school_id,
      academicYear: r.academic_year,
      termLabel: r.term_label || "",
      fromDate: r.from_date || "",
      toDate: r.to_date || "",
      integrityHash: r.integrity_hash,
      signatureHmac: r.signature_hmac,
      lockedBy: r.locked_by,
      lockedAt: r.locked_at ? new Date(r.locked_at).toISOString() : ""
    }));
  },

  async findById(id, schoolId) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const rows = await sql`
      SELECT s.id, s.school_id, s.academic_year, s.term_label, s.from_date, s.to_date,
             s.payload_json, s.integrity_hash, s.signature_hmac, s.locked_by, s.locked_at,
             c.school_name
      FROM inspection_snapshots s
      LEFT JOIN school_config c ON c.school_id = s.school_id
      WHERE s.id = ${id} AND s.school_id = ${schoolId}
      LIMIT 1
    `;
    if (!rows[0]) return null;
    const r = rows[0];
    return {
      id: r.id,
      schoolId: r.school_id,
      schoolName: r.school_name || r.school_id,
      academicYear: r.academic_year,
      termLabel: r.term_label || "",
      fromDate: r.from_date || "",
      toDate: r.to_date || "",
      payload: r.payload_json || {},
      integrityHash: r.integrity_hash,
      signatureHmac: r.signature_hmac,
      lockedBy: r.locked_by,
      lockedAt: r.locked_at ? new Date(r.locked_at).toISOString() : ""
    };
  },

  async findByHash(hash) {
    const clean = String(hash || "").trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(clean)) return null;
    const sql = getSql();
    const rows = await sql`
      SELECT s.id, s.school_id, s.academic_year, s.term_label, s.from_date, s.to_date,
             s.payload_json, s.integrity_hash, s.signature_hmac, s.locked_by, s.locked_at,
             c.school_name
      FROM inspection_snapshots s
      LEFT JOIN school_config c ON c.school_id = s.school_id
      WHERE LOWER(s.integrity_hash) = ${clean}
      LIMIT 1
    `;
    if (!rows[0]) return null;
    const r = rows[0];
    return {
      id: r.id,
      schoolId: r.school_id,
      schoolName: r.school_name || r.school_id,
      academicYear: r.academic_year,
      termLabel: r.term_label || "",
      fromDate: r.from_date || "",
      toDate: r.to_date || "",
      payload: r.payload_json || {},
      integrityHash: r.integrity_hash,
      signatureHmac: r.signature_hmac,
      lockedBy: r.locked_by,
      lockedAt: r.locked_at ? new Date(r.locked_at).toISOString() : ""
    };
  }
};

const guardianOtps = {
  async create({ schoolId, clubId, enrollmentNo, contactHint = "", otpHash, ttlMinutes = 10 }) {
    if (!schoolId) throw new Error("schoolId is required");
    const sql = getSql();
    const id = uuidv4();
    const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000).toISOString();
    await sql`
      INSERT INTO guardian_otp_challenges (
        id, school_id, club_id, enrollment_no, contact_hint, otp_hash, attempts, expires_at, created_at
      ) VALUES (
        ${id}, ${schoolId}, ${clubId}, ${enrollmentNo}, ${String(contactHint || "").slice(0, 120)}, ${otpHash}, 0, ${expiresAt}, NOW()
      )
    `;
    return { id, expiresAt };
  },

  async verifyAndConsume({ schoolId, clubId, enrollmentNo, otpCode, compareFn }) {
    if (!schoolId) throw new Error("schoolId is required");
    return withTransaction(async (txSql) => {
      const rows = await txSql`
        SELECT * FROM guardian_otp_challenges
        WHERE school_id = ${schoolId} AND club_id = ${clubId} AND enrollment_no = ${enrollmentNo}
          AND verified_at IS NULL
        ORDER BY created_at DESC LIMIT 1 FOR UPDATE
      `;
      const row = rows[0];
      if (!row) return { ok: false, error: "No active OTP request found. Please request an OTP first." };
      if (new Date(row.expires_at).getTime() < Date.now()) {
        return { ok: false, error: "OTP has expired. Please request a new code." };
      }
      if (Number(row.attempts || 0) >= 5) {
        return { ok: false, error: "Too many failed attempts. Please request a new OTP." };
      }
      const match = await compareFn(String(otpCode || "").trim(), row.otp_hash);
      if (!match) {
        await txSql`UPDATE guardian_otp_challenges SET attempts = attempts + 1 WHERE id = ${row.id}`;
        return { ok: false, error: "Incorrect OTP code. Please try again." };
      }
      await txSql`UPDATE guardian_otp_challenges SET verified_at = NOW() WHERE id = ${row.id}`;
      return { ok: true, id: row.id, contactHint: row.contact_hint || "" };
    }, { schoolId });
  }
};

module.exports = {
  PARAKH_COMPETENCIES,
  PEER_NOMINATION_CATEGORIES,
  normalizeCompetencyTags,
  parseSewaHours,
  connect,
  isReady,
  getStatus,
  getSql,
  withTransaction,
  logAuditEvent,
  auditLogs,
  security,
  schoolConfig,
  backup,
  clubs,
  activities,
  settings,
  members,
  tasks,
  messages,
  polls,
  clubFiles,
  chatFiles,
  attendance,
  bookings,
  joinRequests,
  resources,
  events,
  badges,
  reflections,
  houses,
  inspectionSnapshots,
  guardianOtps,
  buildClubHpcRoster,
  computeClubStudentTelemetry,
  buildStudentPortfolio,
  buildSchoolExportRows,
  rateLimits,
  getAdminStats,
  getCommandCentre,
  getInspectionDossier
};
