"use strict";

const { neon } = require("@neondatabase/serverless");
const bcrypt = require("bcryptjs");
const fs = require("fs");
const path = require("path");
const { v4: uuidv4 } = require("uuid");

const DATA_DIR = path.join(__dirname, "data");

// ─── Unified Postgres Driver (Neon Serverless in Prod, Embedded PGlite Locally) ──
let _sql = null;
let _pglite = null;
let _pgReady = false;
let _pgSchemaInitialized = false;
let _connectPromise = null;
let _seedPromise = null;
let _seeded = false;
let _mode = "unconfigured";
let _lastError = "";

function getPostgresUrl() {
  return process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.NEON_DATABASE_URL || "";
}

function createPgliteTag(pgInstance) {
  return async function sqlTag(strings, ...values) {
    let query = strings[0];
    for (let i = 0; i < values.length; i++) {
      query += "$" + (i + 1) + strings[i + 1];
    }
    const result = await pgInstance.query(query, values);
    return result.rows || [];
  };
}

function getSql() {
  if (!_sql) throw new Error("Postgres connection not initialized");
  return _sql;
}

async function ensurePostgresSchema(sql) {
  if (_pgSchemaInitialized) return;

  await sql`
    CREATE TABLE IF NOT EXISTS activities (
      id TEXT PRIMARY KEY,
      club_id TEXT NOT NULL,
      data JSONB NOT NULL,
      created_seq BIGSERIAL
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_activities_club ON activities (club_id)`;

  await sql`
    CREATE TABLE IF NOT EXISTS club_settings (
      club_id TEXT PRIMARY KEY,
      member_password_hash TEXT,
      updated_at TEXT
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS club_members (
      id TEXT PRIMARY KEY,
      club_id TEXT NOT NULL,
      enrollment_no TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      grade TEXT NOT NULL DEFAULT '',
      section TEXT NOT NULL DEFAULT '',
      password_hash TEXT,
      role TEXT NOT NULL DEFAULT 'member',
      status TEXT NOT NULL DEFAULT 'active',
      added_by TEXT NOT NULL DEFAULT 'seed',
      added_at TEXT,
      last_login_at TEXT,
      UNIQUE (club_id, enrollment_no)
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_members_club ON club_members (club_id)`;

  await sql`
    CREATE TABLE IF NOT EXISTS club_tasks (
      id TEXT PRIMARY KEY,
      club_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      assigned_to TEXT NOT NULL DEFAULT 'all',
      assigned_to_name TEXT NOT NULL DEFAULT 'All Members',
      due_date TEXT NOT NULL DEFAULT '',
      priority TEXT NOT NULL DEFAULT 'normal',
      status TEXT NOT NULL DEFAULT 'todo',
      completed_by JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_by_label TEXT NOT NULL DEFAULT 'Mentor',
      created_at TEXT NOT NULL
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_tasks_club ON club_tasks (club_id, created_at DESC)`;

  await sql`
    CREATE TABLE IF NOT EXISTS club_messages (
      id TEXT PRIMARY KEY,
      club_id TEXT NOT NULL,
      channel TEXT NOT NULL DEFAULT 'group',
      thread_enrollment_no TEXT NOT NULL DEFAULT '',
      sender_role TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      sender_name TEXT NOT NULL,
      sender_badge TEXT NOT NULL DEFAULT 'Member',
      recipient_id TEXT NOT NULL DEFAULT '',
      recipient_name TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      attachment JSONB,
      pinned BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TEXT NOT NULL
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_msgs_club_chan ON club_messages (club_id, channel, created_at ASC)`;

  await sql`
    CREATE TABLE IF NOT EXISTS club_polls (
      id TEXT PRIMARY KEY,
      club_id TEXT NOT NULL,
      question TEXT NOT NULL,
      options JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_by TEXT NOT NULL DEFAULT 'Mentor',
      closed BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TEXT NOT NULL
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_polls_club ON club_polls (club_id, created_at DESC)`;

  await sql`
    CREATE TABLE IF NOT EXISTS club_chat_files (
      id TEXT PRIMARY KEY,
      club_id TEXT NOT NULL,
      name TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
      size INTEGER NOT NULL DEFAULT 0,
      data_base64 TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS club_attendance_sessions (
      id TEXT PRIMARY KEY,
      club_id TEXT NOT NULL,
      title TEXT NOT NULL,
      session_date TEXT NOT NULL,
      start_time TEXT NOT NULL DEFAULT '',
      check_in_code TEXT NOT NULL DEFAULT '',
      code_expires_at TEXT NOT NULL DEFAULT '',
      records_json TEXT NOT NULL DEFAULT '[]',
      created_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_att_club ON club_attendance_sessions (club_id, session_date DESC)`;

  await sql`
    CREATE TABLE IF NOT EXISTS club_join_requests (
      id TEXT PRIMARY KEY,
      club_id TEXT NOT NULL,
      enrollment_no TEXT NOT NULL,
      student_name TEXT NOT NULL,
      grade_section TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL DEFAULT '',
      interest_note TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      claim_code TEXT NOT NULL DEFAULT '',
      initial_password TEXT NOT NULL DEFAULT '',
      claimed_at TEXT NOT NULL DEFAULT '',
      reviewed_by TEXT NOT NULL DEFAULT '',
      reviewed_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    )
  `;
  await sql`ALTER TABLE club_join_requests ADD COLUMN IF NOT EXISTS claim_code TEXT NOT NULL DEFAULT ''`;
  await sql`ALTER TABLE club_join_requests ADD COLUMN IF NOT EXISTS initial_password TEXT NOT NULL DEFAULT ''`;
  await sql`ALTER TABLE club_join_requests ADD COLUMN IF NOT EXISTS claimed_at TEXT NOT NULL DEFAULT ''`;
  await sql`CREATE INDEX IF NOT EXISTS idx_join_club ON club_join_requests (club_id, status, created_at DESC)`;

  await sql`
    CREATE TABLE IF NOT EXISTS club_resources (
      id TEXT PRIMARY KEY,
      club_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'Guide',
      kind TEXT NOT NULL DEFAULT 'link',
      url TEXT NOT NULL DEFAULT '',
      file_id TEXT NOT NULL DEFAULT '',
      file_name TEXT NOT NULL DEFAULT '',
      mime_type TEXT NOT NULL DEFAULT '',
      size INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_res_club ON club_resources (club_id, created_at DESC)`;

  await sql`
    CREATE TABLE IF NOT EXISTS club_events (
      id TEXT PRIMARY KEY,
      club_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      event_date TEXT NOT NULL,
      start_time TEXT NOT NULL DEFAULT '',
      location TEXT NOT NULL DEFAULT '',
      rsvps_json TEXT NOT NULL DEFAULT '[]',
      created_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_events_club ON club_events (club_id, event_date ASC)`;

  await sql`
    CREATE TABLE IF NOT EXISTS club_badges (
      id TEXT PRIMARY KEY,
      club_id TEXT NOT NULL,
      enrollment_no TEXT NOT NULL,
      student_name TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      icon TEXT NOT NULL DEFAULT 'award',
      note TEXT NOT NULL DEFAULT '',
      awarded_by TEXT NOT NULL DEFAULT '',
      awarded_at TEXT NOT NULL
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_badges_club ON club_badges (club_id, enrollment_no, awarded_at DESC)`;

  await sql`
    CREATE TABLE IF NOT EXISTS login_attempts (
      attempt_key TEXT PRIMARY KEY,
      target_key TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      reset_at BIGINT NOT NULL DEFAULT 0,
      lock_until BIGINT NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )
  `;

  await sql`
    CREATE TABLE IF NOT EXISTS api_rate_limits (
      rate_key TEXT PRIMARY KEY,
      count INTEGER NOT NULL DEFAULT 0,
      window_start BIGINT NOT NULL DEFAULT 0
    )
  `;

  _pgSchemaInitialized = true;
}

function generateReadableStudentPassword(clubId) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let suffix = "";
  for (let i = 0; i < 4; i++) suffix += chars[Math.floor(Math.random() * chars.length)];
  return (clubId || "CCW").slice(0, 3).toUpperCase() + "-" + suffix;
}

async function seedIfEmpty(resolveClubMeta) {
  if (_seeded) return;
  if (_seedPromise) return _seedPromise;

  _seedPromise = (async () => {
    const samplePath = path.join(DATA_DIR, "sample_members.json");
    if (!fs.existsSync(samplePath)) {
      _seeded = true;
      return;
    }
    const sample = JSON.parse(fs.readFileSync(samplePath, "utf8"));
    const now = new Date().toISOString();
    const allClubIds = Array.from(new Set((sample.members || []).map(m => m.clubId.toLowerCase())));

    for (const cid of allClubIds) {
      const existingCount = await members.countByClub(cid);
      if (existingCount === 0) {
        const clubMembers = (sample.members || []).filter(m => m.clubId.toLowerCase() === cid);
        if (clubMembers.length) {
          const docs = clubMembers.map(m => {
            const pwd = m.password || generateReadableStudentPassword(cid);
            return {
              clubId: cid,
              enrollmentNo: m.enrollmentNo.toUpperCase(),
              name: m.name || "",
              grade: m.grade || "",
              section: m.section || "",
              passwordHash: bcrypt.hashSync(pwd, 10),
              role: m.role || "member",
              status: "active",
              addedBy: "seed",
              addedAt: now
            };
          });
          await members.insertMany(docs);
        }
      }

      const meta = resolveClubMeta ? resolveClubMeta(cid) : { name: cid, mentorName: "Club Mentor" };
      if ((await messages.countByClub(cid)) === 0) {
        await messages.create({
          clubId: cid,
          channel: "group",
          threadEnrollmentNo: "",
          senderRole: "mentor",
          senderId: "MENTOR",
          senderName: meta.mentorName || "Club Mentor",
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
          createdByLabel: meta.mentorName || "Mentor",
          createdAt: now
        });
      }
    }
    _seeded = true;
    console.log("✅ Sample student IDs & individual passwords seeded (where empty)");
  })().catch(err => {
    console.warn("Sample member seed warning:", err.message);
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
    if (pgUrl) {
      try {
        _sql = neon(pgUrl);
        await ensurePostgresSchema(_sql);
        _pgReady = true;
        _mode = "neon-postgres";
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
      await ensurePostgresSchema(_sql);
      _pgReady = true;
      _mode = "pglite-postgres";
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
    clubId: r.club_id,
    enrollmentNo: r.enrollment_no,
    name: r.name || "",
    grade: r.grade || "",
    section: r.section || "",
    passwordHash: r.password_hash,
    role: r.role || "member",
    status: r.status || "active",
    addedBy: r.added_by || "seed",
    addedAt: r.added_at,
    lastLoginAt: r.last_login_at
  };
}

function mapTaskRow(r) {
  if (!r) return null;
  return {
    _id: r.id,
    clubId: r.club_id,
    title: r.title,
    description: r.description || "",
    assignedTo: r.assigned_to || "all",
    assignedToName: r.assigned_to_name || "All Members",
    dueDate: r.due_date || "",
    priority: r.priority || "normal",
    status: r.status || "todo",
    completedBy: Array.isArray(r.completed_by) ? r.completed_by : parseJsonArray(r.completed_by),
    createdByLabel: r.created_by_label || "Mentor",
    createdAt: r.created_at
  };
}

function mapMessageRow(r) {
  if (!r) return null;
  return {
    _id: r.id,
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
    createdAt: r.created_at
  };
}

function mapPollRow(r) {
  if (!r) return null;
  return {
    _id: r.id,
    clubId: r.club_id,
    question: r.question,
    options: Array.isArray(r.options) ? r.options : parseJsonArray(r.options),
    createdBy: r.created_by || "Mentor",
    closed: Boolean(r.closed),
    createdAt: r.created_at
  };
}

function mapAttendanceRow(r) {
  if (!r) return null;
  return {
    _id: r.id,
    clubId: r.club_id,
    title: r.title,
    sessionDate: r.session_date,
    startTime: r.start_time || "",
    checkInCode: r.check_in_code || "",
    codeExpiresAt: r.code_expires_at || "",
    records: parseJsonArray(r.records_json),
    createdBy: r.created_by || "",
    createdAt: r.created_at
  };
}

function mapJoinRequestRow(r) {
  if (!r) return null;
  return {
    _id: r.id,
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
    clubId: r.club_id,
    title: r.title,
    description: r.description || "",
    eventDate: r.event_date,
    startTime: r.start_time || "",
    location: r.location || "",
    rsvps: parseJsonArray(r.rsvps_json),
    createdBy: r.created_by || "",
    createdAt: r.created_at
  };
}

function mapBadgeRow(r) {
  if (!r) return null;
  return {
    _id: r.id,
    clubId: r.club_id,
    enrollmentNo: r.enrollment_no,
    studentName: r.student_name || "",
    title: r.title,
    icon: r.icon || "award",
    note: r.note || "",
    awardedBy: r.awarded_by || "",
    awardedAt: r.awarded_at
  };
}

// ─── Repositories (Single Unified PostgreSQL SQL Implementation) ─────────────
const activities = {
  async findPending() {
    const sql = getSql();
    const rows = await sql`
      SELECT data FROM activities
      WHERE COALESCE((data->>'approved')::boolean, false) = false
         OR COALESCE((data->>'deleteRequested')::boolean, false) = true
      ORDER BY created_seq DESC
    `;
    return rows.map(r => r.data);
  },

  async findByClub(normalizedId, showAll) {
    const sql = getSql();
    const rows = showAll
      ? await sql`SELECT data FROM activities WHERE LOWER(club_id) = ${normalizedId} ORDER BY created_seq DESC`
      : await sql`
          SELECT data FROM activities
          WHERE LOWER(club_id) = ${normalizedId}
            AND COALESCE((data->>'approved')::boolean, false) = true
          ORDER BY created_seq DESC
        `;
    return rows.map(r => r.data);
  },

  async create(obj) {
    const sql = getSql();
    const id = obj.id || uuidv4();
    const clubId = (obj.clubId || "").toLowerCase();
    await sql`
      INSERT INTO activities (id, club_id, data)
      VALUES (${id}, ${clubId}, ${JSON.stringify(obj)}::jsonb)
      ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data
    `;
    return obj;
  },

  async approveById(id, now) {
    const sql = getSql();
    const rows = await sql`
      UPDATE activities
      SET data = data || ${JSON.stringify({ approved: true, approvedAt: now })}::jsonb
      WHERE id = ${id}
      RETURNING data
    `;
    return rows[0] ? rows[0].data : null;
  },

  async deleteById(id) {
    const sql = getSql();
    const rows = await sql`DELETE FROM activities WHERE id = ${id} RETURNING data`;
    return rows[0] ? rows[0].data : null;
  },

  async cancelDeleteById(id) {
    const sql = getSql();
    await sql`
      UPDATE activities
      SET data = (data - 'deleteRequestedAt') || '{"deleteRequested": false}'::jsonb
      WHERE id = ${id}
    `;
  },

  async requestDeleteById(id, now) {
    const sql = getSql();
    await sql`
      UPDATE activities
      SET data = data || ${JSON.stringify({ deleteRequested: true, deleteRequestedAt: now })}::jsonb
      WHERE id = ${id}
    `;
  }
};

const settings = {
  async findByClub(clubId) {
    const sql = getSql();
    const rows = await sql`SELECT * FROM club_settings WHERE club_id = ${clubId}`;
    if (!rows[0]) return null;
    return {
      clubId: rows[0].club_id,
      memberPasswordHash: rows[0].member_password_hash,
      updatedAt: rows[0].updated_at
    };
  },

  async upsertPassword(clubId, hash, updatedAt) {
    const sql = getSql();
    await sql`
      INSERT INTO club_settings (club_id, member_password_hash, updated_at)
      VALUES (${clubId}, ${hash}, ${updatedAt})
      ON CONFLICT (club_id) DO UPDATE SET
        member_password_hash = EXCLUDED.member_password_hash,
        updated_at = EXCLUDED.updated_at
    `;
  }
};

const members = {
  async countByClub(clubId, onlyActive = false) {
    const sql = getSql();
    const rows = onlyActive
      ? await sql`SELECT COUNT(*)::int AS cnt FROM club_members WHERE club_id = ${clubId} AND status = 'active'`
      : await sql`SELECT COUNT(*)::int AS cnt FROM club_members WHERE club_id = ${clubId}`;
    return rows[0]?.cnt || 0;
  },

  async insertMany(docs) {
    if (!docs.length) return;
    const sql = getSql();
    for (const m of docs) {
      const id = uuidv4();
      await sql`
        INSERT INTO club_members (
          id, club_id, enrollment_no, name, grade, section, password_hash, role, status, added_by, added_at
        ) VALUES (
          ${id}, ${m.clubId}, ${m.enrollmentNo}, ${m.name || ""}, ${m.grade || ""}, ${m.section || ""},
          ${m.passwordHash || null}, ${m.role || "member"}, ${m.status || "active"}, ${m.addedBy || "seed"}, ${m.addedAt || new Date().toISOString()}
        )
        ON CONFLICT (club_id, enrollment_no) DO NOTHING
      `;
    }
  },

  async findOne(clubId, enrollmentNo) {
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_members WHERE club_id = ${clubId} AND enrollment_no = ${enrollmentNo}
    `;
    return mapMemberRow(rows[0]);
  },

  async findActiveByClub(clubId) {
    const sql = getSql();
    const rows = await sql`SELECT * FROM club_members WHERE club_id = ${clubId} AND status = 'active'`;
    return rows.map(mapMemberRow);
  },

  async findNonRevokedByClub(clubId) {
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_members
      WHERE club_id = ${clubId} AND status != 'revoked'
      ORDER BY name ASC, enrollment_no ASC
    `;
    return rows.map(mapMemberRow);
  },

  async findAllWithoutHash(clubId) {
    const sql = getSql();
    const rows = await sql`
      SELECT id, club_id, enrollment_no, name, grade, section, role, status, added_by, added_at, last_login_at
      FROM club_members WHERE club_id = ${clubId}
    `;
    return rows.map(mapMemberRow);
  },

  async updateLastLogin(clubId, enrollmentNo, iso) {
    const sql = getSql();
    await sql`
      UPDATE club_members SET last_login_at = ${iso}
      WHERE club_id = ${clubId} AND enrollment_no = ${enrollmentNo}
    `;
  },

  async demoteRole(clubId, role, exceptEnrollmentNo = null) {
    const sql = getSql();
    if (exceptEnrollmentNo) {
      await sql`
        UPDATE club_members SET role = 'member'
        WHERE club_id = ${clubId} AND role = ${role} AND enrollment_no != ${exceptEnrollmentNo}
      `;
    } else {
      await sql`
        UPDATE club_members SET role = 'member'
        WHERE club_id = ${clubId} AND role = ${role}
      `;
    }
  },

  async upsertMember({ clubId, enrollmentNo, name, grade, section, passwordHash, role, addedBy, addedAt }) {
    const sql = getSql();
    const existing = await this.findOne(clubId, enrollmentNo);
    if (role === "president" || role === "vice_president") {
      await this.demoteRole(clubId, role, enrollmentNo);
    }
    const id = uuidv4();
    const rows = await sql`
      INSERT INTO club_members (
        id, club_id, enrollment_no, name, grade, section, password_hash, role, status, added_by, added_at
      ) VALUES (
        ${id}, ${clubId}, ${enrollmentNo}, ${name || ""}, ${grade || ""}, ${section || ""},
        ${passwordHash}, ${role}, 'active', ${addedBy || "mentor"}, ${addedAt}
      )
      ON CONFLICT (club_id, enrollment_no) DO UPDATE SET
        status = 'active',
        role = EXCLUDED.role,
        name = CASE WHEN EXCLUDED.name != '' THEN EXCLUDED.name ELSE club_members.name END,
        grade = CASE WHEN EXCLUDED.grade != '' THEN EXCLUDED.grade ELSE club_members.grade END,
        section = CASE WHEN EXCLUDED.section != '' THEN EXCLUDED.section ELSE club_members.section END,
        password_hash = EXCLUDED.password_hash
      RETURNING *
    `;
    return { existed: Boolean(existing), member: mapMemberRow(rows[0]) };
  },

  async resetPassword(clubId, enrollmentNo, passwordHash) {
    const sql = getSql();
    const rows = await sql`
      UPDATE club_members SET password_hash = ${passwordHash}, status = 'active'
      WHERE club_id = ${clubId} AND enrollment_no = ${enrollmentNo}
      RETURNING *
    `;
    return mapMemberRow(rows[0]);
  },

  async updatePassword(clubId, enrollmentNo, passwordHash) {
    const sql = getSql();
    const rows = await sql`
      UPDATE club_members SET password_hash = ${passwordHash}
      WHERE club_id = ${clubId} AND enrollment_no = ${enrollmentNo}
      RETURNING *
    `;
    return mapMemberRow(rows[0]);
  },

  async updateRole(clubId, enrollmentNo, role) {
    const sql = getSql();
    if (role === "president" || role === "vice_president") {
      const rows = await sql`
        WITH demoted AS (
          UPDATE club_members SET role = 'member'
          WHERE club_id = ${clubId} AND role = ${role} AND enrollment_no != ${enrollmentNo}
        )
        UPDATE club_members SET role = ${role}, status = 'active'
        WHERE club_id = ${clubId} AND enrollment_no = ${enrollmentNo}
        RETURNING *
      `;
      return mapMemberRow(rows[0]);
    }
    const rows = await sql`
      UPDATE club_members SET role = ${role}, status = 'active'
      WHERE club_id = ${clubId} AND enrollment_no = ${enrollmentNo}
      RETURNING *
    `;
    return mapMemberRow(rows[0]);
  },

  async deleteOne(clubId, enrollmentNo) {
    const sql = getSql();
    const rows = await sql`
      DELETE FROM club_members WHERE club_id = ${clubId} AND enrollment_no = ${enrollmentNo} RETURNING id
    `;
    return rows.length > 0;
  }
};

const tasks = {
  async countByClub(clubId) {
    const sql = getSql();
    const rows = await sql`SELECT COUNT(*)::int AS cnt FROM club_tasks WHERE club_id = ${clubId}`;
    return rows[0]?.cnt || 0;
  },

  async findForParticipant(clubId, kind, enrollmentNo) {
    const sql = getSql();
    const rows = kind === "mentor"
      ? await sql`SELECT * FROM club_tasks WHERE club_id = ${clubId} ORDER BY created_at DESC`
      : await sql`
          SELECT * FROM club_tasks
          WHERE club_id = ${clubId} AND (assigned_to = 'all' OR assigned_to = ${enrollmentNo})
          ORDER BY created_at DESC
        `;
    return rows.map(mapTaskRow);
  },

  async create(obj) {
    const sql = getSql();
    const id = uuidv4();
    const rows = await sql`
      INSERT INTO club_tasks (
        id, club_id, title, description, assigned_to, assigned_to_name, due_date, priority, status, completed_by, created_by_label, created_at
      ) VALUES (
        ${id}, ${obj.clubId}, ${obj.title}, ${obj.description || ""}, ${obj.assignedTo || "all"},
        ${obj.assignedToName || "All Members"}, ${obj.dueDate || ""}, ${obj.priority || "normal"},
        ${obj.status || "todo"}, ${JSON.stringify(obj.completedBy || [])}::jsonb,
        ${obj.createdByLabel || "Mentor"}, ${obj.createdAt}
      )
      RETURNING *
    `;
    return mapTaskRow(rows[0]);
  },

  async findOneByIdAndClub(id, clubId) {
    const sql = getSql();
    const rows = await sql`SELECT * FROM club_tasks WHERE id = ${id} AND club_id = ${clubId}`;
    return mapTaskRow(rows[0]);
  },

  async updateProgress(id, clubId, { status, completedBy }) {
    const sql = getSql();
    const rows = await sql`
      UPDATE club_tasks
      SET status = ${status}, completed_by = ${JSON.stringify(completedBy || [])}::jsonb
      WHERE id = ${id} AND club_id = ${clubId}
      RETURNING *
    `;
    return mapTaskRow(rows[0]);
  },

  async deleteOne(id, clubId) {
    const sql = getSql();
    const rows = await sql`DELETE FROM club_tasks WHERE id = ${id} AND club_id = ${clubId} RETURNING id`;
    return rows.length > 0;
  }
};

const messages = {
  async countByClub(clubId) {
    const sql = getSql();
    const rows = await sql`SELECT COUNT(*)::int AS cnt FROM club_messages WHERE club_id = ${clubId}`;
    return rows[0]?.cnt || 0;
  },

  async findByChannelDesc(clubId, channel) {
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_messages WHERE club_id = ${clubId} AND channel = ${channel} ORDER BY created_at DESC
    `;
    return rows.map(mapMessageRow);
  },

  async findThreadMessages(clubId, channel, threadEnrollmentNo, limit = 150) {
    const sql = getSql();
    let rows;
    if (channel === "group") {
      rows = await sql`
        SELECT * FROM club_messages WHERE club_id = ${clubId} AND channel = 'group'
        ORDER BY created_at ASC LIMIT ${limit}
      `;
    } else if (threadEnrollmentNo) {
      rows = await sql`
        SELECT * FROM club_messages
        WHERE club_id = ${clubId} AND channel = ${channel} AND thread_enrollment_no = ${threadEnrollmentNo}
        ORDER BY created_at ASC LIMIT ${limit}
      `;
    } else {
      rows = await sql`
        SELECT * FROM club_messages
        WHERE club_id = ${clubId} AND channel = ${channel}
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
        id, club_id, channel, thread_enrollment_no, sender_role, sender_id, sender_name, sender_badge,
        recipient_id, recipient_name, body, attachment, pinned, created_at
      ) VALUES (
        ${id}, ${obj.clubId}, ${obj.channel || "group"}, ${obj.threadEnrollmentNo || ""},
        ${obj.senderRole}, ${obj.senderId}, ${obj.senderName}, ${obj.senderBadge || "Member"},
        ${obj.recipientId || ""}, ${obj.recipientName || ""}, ${obj.body || ""},
        ${attJson}::jsonb, ${Boolean(obj.pinned)}, ${obj.createdAt}
      )
      RETURNING *
    `;
    return mapMessageRow(rows[0]);
  },

  async togglePin(id, clubId) {
    const sql = getSql();
    const rows = await sql`
      UPDATE club_messages SET pinned = NOT pinned
      WHERE id = ${id} AND club_id = ${clubId} AND channel = 'group'
      RETURNING *
    `;
    return mapMessageRow(rows[0]);
  },

  async deleteOne(id, clubId) {
    const sql = getSql();
    const rows = await sql`DELETE FROM club_messages WHERE id = ${id} AND club_id = ${clubId} RETURNING id`;
    return rows.length > 0;
  },

  async findGroupAttachments(clubId) {
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_messages
      WHERE club_id = ${clubId} AND channel = 'group' AND attachment IS NOT NULL
      ORDER BY created_at DESC
      LIMIT 120
    `;
    return rows.map(mapMessageRow).filter(m => m && m.attachment && (m.attachment.url || m.attachment.name));
  }
};

const polls = {
  async findByClub(clubId) {
    const sql = getSql();
    const rows = await sql`SELECT * FROM club_polls WHERE club_id = ${clubId} ORDER BY created_at DESC`;
    return rows.map(mapPollRow);
  },

  async create(obj) {
    const sql = getSql();
    const id = uuidv4();
    const rows = await sql`
      INSERT INTO club_polls (id, club_id, question, options, created_by, closed, created_at)
      VALUES (
        ${id}, ${obj.clubId}, ${obj.question}, ${JSON.stringify(obj.options || [])}::jsonb,
        ${obj.createdBy || "Mentor"}, ${Boolean(obj.closed)}, ${obj.createdAt}
      )
      RETURNING *
    `;
    return mapPollRow(rows[0]);
  },

  async vote(id, clubId, enrollmentNo, optionId) {
    const sql = getSql();
    const rows = await sql`SELECT * FROM club_polls WHERE id = ${id} AND club_id = ${clubId}`;
    const poll = mapPollRow(rows[0]);
    if (!poll) return { status: "not_found" };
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
    await sql`
      UPDATE club_polls SET options = ${JSON.stringify(nextOpts)}::jsonb
      WHERE id = ${id} AND club_id = ${clubId}
    `;
    return { status: "ok" };
  },

  async deleteOne(id, clubId) {
    const sql = getSql();
    const rows = await sql`DELETE FROM club_polls WHERE id = ${id} AND club_id = ${clubId} RETURNING id`;
    return rows.length > 0;
  }
};

const chatFiles = {
  async create({ clubId, name, mimeType, size, dataBuffer, createdAt }) {
    const sql = getSql();
    const id = uuidv4();
    const b64 = Buffer.from(dataBuffer || []).toString("base64");
    await sql`
      INSERT INTO club_chat_files (id, club_id, name, mime_type, size, data_base64, created_at)
      VALUES (${id}, ${clubId}, ${name}, ${mimeType}, ${size}, ${b64}, ${createdAt})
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
      name: r.name,
      mimeType: r.mime_type || "application/octet-stream",
      size: r.size || 0,
      data: Buffer.from(r.data_base64 || "", "base64")
    };
  }
};

const attendance = {
  async listByClub(clubId) {
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_attendance_sessions
      WHERE club_id = ${clubId}
      ORDER BY session_date DESC, created_at DESC
    `;
    return rows.map(mapAttendanceRow);
  },

  async findById(id, clubId) {
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_attendance_sessions
      WHERE id = ${id} AND club_id = ${clubId}
      LIMIT 1
    `;
    return mapAttendanceRow(rows[0]);
  },

  async create(obj) {
    const sql = getSql();
    const id = uuidv4();
    const rows = await sql`
      INSERT INTO club_attendance_sessions (
        id, club_id, title, session_date, start_time, check_in_code, code_expires_at, records_json, created_by, created_at
      ) VALUES (
        ${id}, ${obj.clubId}, ${obj.title}, ${obj.sessionDate}, ${obj.startTime || ""},
        ${obj.checkInCode || ""}, ${obj.codeExpiresAt || ""}, ${JSON.stringify(obj.records || [])},
        ${obj.createdBy || "Mentor"}, ${obj.createdAt}
      )
      RETURNING *
    `;
    return mapAttendanceRow(rows[0]);
  },

  async updateRecords(id, clubId, records) {
    const sql = getSql();
    const rows = await sql`
      UPDATE club_attendance_sessions
      SET records_json = ${JSON.stringify(records || [])}
      WHERE id = ${id} AND club_id = ${clubId}
      RETURNING *
    `;
    return mapAttendanceRow(rows[0]);
  },

  async deleteOne(id, clubId) {
    const sql = getSql();
    const rows = await sql`
      DELETE FROM club_attendance_sessions WHERE id = ${id} AND club_id = ${clubId} RETURNING id
    `;
    return rows.length > 0;
  }
};

const joinRequests = {
  async listByClub(clubId) {
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_join_requests
      WHERE club_id = ${clubId}
      ORDER BY created_at DESC
    `;
    return rows.map(mapJoinRequestRow);
  },

  async findById(id, clubId) {
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_join_requests WHERE id = ${id} AND club_id = ${clubId} LIMIT 1
    `;
    return mapJoinRequestRow(rows[0]);
  },

  async findPendingByEnrollment(clubId, enrollmentNo) {
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_join_requests
      WHERE club_id = ${clubId} AND enrollment_no = ${enrollmentNo} AND status = 'pending'
      LIMIT 1
    `;
    return mapJoinRequestRow(rows[0]);
  },

  async findByEnrollmentAndClaimCode(clubId, enrollmentNo, claimCode) {
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_join_requests
      WHERE club_id = ${clubId} AND enrollment_no = ${enrollmentNo} AND claim_code = ${claimCode}
      ORDER BY created_at DESC
      LIMIT 1
    `;
    return mapJoinRequestRow(rows[0]);
  },

  async create(obj) {
    const sql = getSql();
    const id = uuidv4();
    const rows = await sql`
      INSERT INTO club_join_requests (
        id, club_id, enrollment_no, student_name, grade_section, email, interest_note,
        status, claim_code, initial_password, claimed_at, reviewed_by, reviewed_at, created_at
      ) VALUES (
        ${id}, ${obj.clubId}, ${obj.enrollmentNo}, ${obj.studentName},
        ${obj.gradeSection || ""}, ${obj.email || ""}, ${obj.interestNote || ""},
        ${obj.status || "pending"}, ${obj.claimCode || ""}, ${obj.initialPassword || ""},
        ${obj.claimedAt || ""}, ${obj.reviewedBy || ""}, ${obj.reviewedAt || ""}, ${obj.createdAt}
      )
      RETURNING *
    `;
    return mapJoinRequestRow(rows[0]);
  },

  async updateDecision(id, clubId, { status, initialPassword, reviewedBy, reviewedAt }) {
    const sql = getSql();
    const rows = await sql`
      UPDATE club_join_requests
      SET status = ${status},
          initial_password = ${initialPassword || ""},
          reviewed_by = ${reviewedBy || ""},
          reviewed_at = ${reviewedAt || ""}
      WHERE id = ${id} AND club_id = ${clubId}
      RETURNING *
    `;
    return mapJoinRequestRow(rows[0]);
  },

  async markClaimed(id, clubId, claimedAt) {
    const sql = getSql();
    await sql`
      UPDATE club_join_requests
      SET initial_password = '', claimed_at = ${claimedAt}
      WHERE id = ${id} AND club_id = ${clubId}
    `;
  }
};

const resources = {
  async listByClub(clubId) {
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_resources WHERE club_id = ${clubId} ORDER BY created_at DESC
    `;
    return rows.map(mapResourceRow);
  },

  async findById(id, clubId) {
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_resources WHERE id = ${id} AND club_id = ${clubId} LIMIT 1
    `;
    return mapResourceRow(rows[0]);
  },

  async create(obj) {
    const sql = getSql();
    const id = uuidv4();
    const rows = await sql`
      INSERT INTO club_resources (
        id, club_id, title, description, category, kind, url, file_id, file_name, mime_type, size, created_by, created_at
      ) VALUES (
        ${id}, ${obj.clubId}, ${obj.title}, ${obj.description || ""}, ${obj.category || "Guide"},
        ${obj.kind || "link"}, ${obj.url || ""}, ${obj.fileId || ""}, ${obj.fileName || ""},
        ${obj.mimeType || ""}, ${Number(obj.size || 0)}, ${obj.createdBy || "Mentor"}, ${obj.createdAt}
      )
      RETURNING *
    `;
    return mapResourceRow(rows[0]);
  },

  async deleteOne(id, clubId) {
    const sql = getSql();
    const rows = await sql`DELETE FROM club_resources WHERE id = ${id} AND club_id = ${clubId} RETURNING id`;
    return rows.length > 0;
  }
};

const events = {
  async listByClub(clubId) {
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_events WHERE club_id = ${clubId} ORDER BY event_date ASC, created_at DESC
    `;
    return rows.map(mapEventRow);
  },

  async findById(id, clubId) {
    const sql = getSql();
    const rows = await sql`
      SELECT * FROM club_events WHERE id = ${id} AND club_id = ${clubId} LIMIT 1
    `;
    return mapEventRow(rows[0]);
  },

  async create(obj) {
    const sql = getSql();
    const id = uuidv4();
    const rows = await sql`
      INSERT INTO club_events (
        id, club_id, title, description, event_date, start_time, location, rsvps_json, created_by, created_at
      ) VALUES (
        ${id}, ${obj.clubId}, ${obj.title}, ${obj.description || ""}, ${obj.eventDate},
        ${obj.startTime || ""}, ${obj.location || ""}, ${JSON.stringify(obj.rsvps || [])},
        ${obj.createdBy || "Mentor"}, ${obj.createdAt}
      )
      RETURNING *
    `;
    return mapEventRow(rows[0]);
  },

  async upsertRsvp(id, clubId, { enrollmentNo, studentName, status, updatedAt }) {
    const sql = getSql();
    const rows = await sql`SELECT * FROM club_events WHERE id = ${id} AND club_id = ${clubId} LIMIT 1`;
    const ev = mapEventRow(rows[0]);
    if (!ev) return null;
    const next = (ev.rsvps || []).filter(r => r.enrollmentNo !== enrollmentNo);
    next.push({ enrollmentNo, studentName: studentName || enrollmentNo, status, updatedAt });
    const updated = await sql`
      UPDATE club_events SET rsvps_json = ${JSON.stringify(next)}
      WHERE id = ${id} AND club_id = ${clubId}
      RETURNING *
    `;
    return mapEventRow(updated[0]);
  },

  async deleteOne(id, clubId) {
    const sql = getSql();
    const rows = await sql`DELETE FROM club_events WHERE id = ${id} AND club_id = ${clubId} RETURNING id`;
    return rows.length > 0;
  }
};

const badges = {
  async listByClub(clubId, enrollmentNo) {
    const sql = getSql();
    const rows = enrollmentNo
      ? await sql`
          SELECT * FROM club_badges WHERE club_id = ${clubId} AND enrollment_no = ${enrollmentNo}
          ORDER BY awarded_at DESC
        `
      : await sql`
          SELECT * FROM club_badges WHERE club_id = ${clubId}
          ORDER BY awarded_at DESC
        `;
    return rows.map(mapBadgeRow);
  },

  async create(obj) {
    const sql = getSql();
    const id = uuidv4();
    const rows = await sql`
      INSERT INTO club_badges (
        id, club_id, enrollment_no, student_name, title, icon, note, awarded_by, awarded_at
      ) VALUES (
        ${id}, ${obj.clubId}, ${obj.enrollmentNo}, ${obj.studentName || ""},
        ${obj.title}, ${obj.icon || "award"}, ${obj.note || ""}, ${obj.awardedBy || "Mentor"}, ${obj.awardedAt}
      )
      RETURNING *
    `;
    return mapBadgeRow(rows[0]);
  },

  async deleteOne(id, clubId) {
    const sql = getSql();
    const rows = await sql`DELETE FROM club_badges WHERE id = ${id} AND club_id = ${clubId} RETURNING id`;
    return rows.length > 0;
  }
};

// ─── Persistent Cross-Instance Rate Limits & Brute-Force Lockouts ────────────
const rateLimits = {
  async checkLogin(attemptKey) {
    const sql = getSql();
    const now = Date.now();
    const rows = await sql`SELECT * FROM login_attempts WHERE attempt_key = ${attemptKey} LIMIT 1`;
    const r = rows[0];
    if (!r) return { isLocked: false, count: 0 };
    const lockUntil = Number(r.lock_until || 0);
    const resetAt = Number(r.reset_at || 0);
    if (lockUntil && now < lockUntil) {
      return {
        isLocked: true,
        minutesLeft: Math.ceil((lockUntil - now) / 60000),
        secondsLeft: Math.ceil((lockUntil - now) / 1000),
        count: Number(r.count || 0)
      };
    }
    if (resetAt && now > resetAt && (!lockUntil || now >= lockUntil)) {
      await sql`DELETE FROM login_attempts WHERE attempt_key = ${attemptKey}`;
      return { isLocked: false, count: 0 };
    }
    return { isLocked: false, count: Number(r.count || 0) };
  },

  async recordFailedLogin(attemptKey, targetKey, maxAttempts, windowMs, lockoutMs) {
    const sql = getSql();
    const now = Date.now();
    const existingRows = await sql`SELECT * FROM login_attempts WHERE attempt_key = ${attemptKey} LIMIT 1`;
    const existing = existingRows[0];
    const expired = !existing || (Number(existing.reset_at || 0) < now && (!existing.lock_until || now >= Number(existing.lock_until)));
    const nextCount = expired ? 1 : Number(existing.count || 0) + 1;
    const nextResetAt = expired ? now + windowMs : Number(existing.reset_at || now + windowMs);
    const nextLockUntil = nextCount >= maxAttempts ? now + lockoutMs : Number(existing?.lock_until || 0);
    const isoNow = new Date(now).toISOString();

    await sql`
      INSERT INTO login_attempts (attempt_key, target_key, count, reset_at, lock_until, updated_at)
      VALUES (${attemptKey}, ${targetKey}, ${nextCount}, ${nextResetAt}, ${nextLockUntil}, ${isoNow})
      ON CONFLICT (attempt_key) DO UPDATE SET
        target_key = EXCLUDED.target_key,
        count = EXCLUDED.count,
        reset_at = EXCLUDED.reset_at,
        lock_until = EXCLUDED.lock_until,
        updated_at = EXCLUDED.updated_at
    `;
    return { count: nextCount, lockUntil: nextLockUntil, resetTime: nextResetAt };
  },

  async clearLogin(attemptKey, targetKey) {
    const sql = getSql();
    await sql`DELETE FROM login_attempts WHERE attempt_key = ${attemptKey} OR target_key = ${targetKey}`;
  },

  async clearAllLogins() {
    const sql = getSql();
    await sql`DELETE FROM login_attempts`;
  },

  async consumeWindowLimit(rateKey, maxRequests, windowMs) {
    const sql = getSql();
    const now = Date.now();
    const rows = await sql`SELECT * FROM api_rate_limits WHERE rate_key = ${rateKey} LIMIT 1`;
    const r = rows[0];
    if (!r || now - Number(r.window_start || 0) > windowMs) {
      await sql`
        INSERT INTO api_rate_limits (rate_key, count, window_start)
        VALUES (${rateKey}, 1, ${now})
        ON CONFLICT (rate_key) DO UPDATE SET count = 1, window_start = ${now}
      `;
      return { allowed: true, count: 1, secondsLeft: Math.ceil(windowMs / 1000) };
    }
    const nextCount = Number(r.count || 0) + 1;
    await sql`UPDATE api_rate_limits SET count = ${nextCount} WHERE rate_key = ${rateKey}`;
    const secondsLeft = Math.max(1, Math.ceil((windowMs - (now - Number(r.window_start || 0))) / 1000));
    return { allowed: nextCount <= maxRequests, count: nextCount, secondsLeft };
  }
};

async function getAdminStats(clubIds) {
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
  const [memberRows, taskRows, attRows, eventRows, joinRows, actRows, resRows, badgeRows] = await Promise.all([
    sql`SELECT club_id, status FROM club_members`,
    sql`SELECT club_id, status FROM club_tasks`,
    sql`SELECT club_id FROM club_attendance_sessions`,
    sql`SELECT club_id FROM club_events`,
    sql`SELECT club_id, status FROM club_join_requests`,
    sql`SELECT club_id, data FROM activities`,
    sql`SELECT club_id FROM club_resources`,
    sql`SELECT club_id FROM club_badges`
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
  const totals = clubs.reduce((acc, c) => {
    Object.keys(acc).forEach(k => { acc[k] += c[k]; });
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
    badgesCount: 0
  });

  return { totals, clubs };
}

module.exports = {
  connect,
  isReady,
  getStatus,
  activities,
  settings,
  members,
  tasks,
  messages,
  polls,
  chatFiles,
  attendance,
  joinRequests,
  resources,
  events,
  badges,
  rateLimits,
  getAdminStats
};
