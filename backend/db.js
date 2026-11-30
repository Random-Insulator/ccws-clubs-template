"use strict";

const { neon } = require("@neondatabase/serverless");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const fs = require("fs");
const path = require("path");
const { v4: uuidv4 } = require("uuid");

const DATA_DIR = path.join(__dirname, "data");

// ─── Mongoose Schemas (used when DATABASE_URL is absent & MongoDB/MemoryServer is active) ───
const ActivityModel = mongoose.models.Activity || mongoose.model("Activity", new mongoose.Schema({
  id: String,
  clubId: String,
  img: String,
  title: String,
  date: String,
  tag: String,
  desc: String,
  approved: Boolean,
  deleteRequested: Boolean,
  deleteRequestedAt: String,
  uploadedAt: String,
  approvedAt: String
}, { strict: false }));

const ClubSettingsModel = mongoose.models.ClubSettings || mongoose.model("ClubSettings", new mongoose.Schema({
  clubId: { type: String, required: true, unique: true },
  memberPasswordHash: String,
  updatedAt: String
}));

const ClubMemberModel = mongoose.models.ClubMember || mongoose.model("ClubMember", new mongoose.Schema({
  clubId: { type: String, required: true, index: true },
  enrollmentNo: { type: String, required: true },
  name: { type: String, default: "" },
  grade: { type: String, default: "" },
  section: { type: String, default: "" },
  passwordHash: String,
  role: { type: String, enum: ["member", "vice_president", "president"], default: "member" },
  status: { type: String, enum: ["active", "revoked"], default: "active" },
  addedBy: { type: String, default: "seed" },
  addedAt: String,
  lastLoginAt: String
}));

const ClubTaskModel = mongoose.models.ClubTask || mongoose.model("ClubTask", new mongoose.Schema({
  clubId: { type: String, required: true, index: true },
  title: { type: String, required: true },
  description: { type: String, default: "" },
  assignedTo: { type: String, default: "all" },
  assignedToName: { type: String, default: "All Members" },
  dueDate: { type: String, default: "" },
  priority: { type: String, enum: ["normal", "high"], default: "normal" },
  status: { type: String, enum: ["todo", "in_progress", "done"], default: "todo" },
  completedBy: [{
    enrollmentNo: String,
    name: String,
    note: { type: String, default: "" },
    completedAt: String
  }],
  createdByLabel: { type: String, default: "Mentor" },
  createdAt: String
}));

const ClubMessageModel = mongoose.models.ClubMessage || mongoose.model("ClubMessage", new mongoose.Schema({
  clubId: { type: String, required: true, index: true },
  channel: { type: String, enum: ["group", "direct", "peer"], default: "group", index: true },
  threadEnrollmentNo: { type: String, default: "", index: true },
  senderRole: { type: String, enum: ["mentor", "student"], required: true },
  senderId: { type: String, required: true },
  senderName: { type: String, required: true },
  senderBadge: { type: String, default: "Member" },
  recipientId: { type: String, default: "" },
  recipientName: { type: String, default: "" },
  body: { type: String, default: "" },
  attachment: {
    url: { type: String, default: "" },
    name: { type: String, default: "" },
    size: { type: Number, default: 0 },
    mimeType: { type: String, default: "" }
  },
  pinned: { type: Boolean, default: false },
  createdAt: String
}));

const ClubPollModel = mongoose.models.ClubPoll || mongoose.model("ClubPoll", new mongoose.Schema({
  clubId: { type: String, required: true, index: true },
  question: { type: String, required: true },
  options: [{
    id: String,
    label: String,
    votes: [String]
  }],
  createdBy: { type: String, default: "Mentor" },
  closed: { type: Boolean, default: false },
  createdAt: String
}));

const ClubChatFileModel = mongoose.models.ClubChatFile || mongoose.model("ClubChatFile", new mongoose.Schema({
  clubId: { type: String, required: true, index: true },
  name: { type: String, required: true },
  mimeType: { type: String, default: "application/octet-stream" },
  size: { type: Number, default: 0 },
  data: { type: Buffer, required: true },
  createdAt: String
}));

const ClubAttendanceModel = mongoose.models.ClubAttendance || mongoose.model("ClubAttendance", new mongoose.Schema({
  clubId: { type: String, required: true, index: true },
  title: { type: String, required: true },
  sessionDate: { type: String, required: true },
  startTime: { type: String, default: "" },
  checkInCode: { type: String, default: "" },
  codeExpiresAt: { type: String, default: "" },
  records: {
    type: [{
      enrollmentNo: String,
      studentName: String,
      status: String,
      checkedInAt: String,
      markedBy: String
    }],
    default: []
  },
  createdBy: { type: String, default: "" },
  createdAt: String
}));

const ClubJoinRequestModel = mongoose.models.ClubJoinRequest || mongoose.model("ClubJoinRequest", new mongoose.Schema({
  clubId: { type: String, required: true, index: true },
  enrollmentNo: { type: String, required: true },
  studentName: { type: String, required: true },
  gradeSection: { type: String, default: "" },
  email: { type: String, default: "" },
  interestNote: { type: String, default: "" },
  status: { type: String, default: "pending" },
  reviewedBy: { type: String, default: "" },
  reviewedAt: { type: String, default: "" },
  createdAt: String
}));

const ClubResourceModel = mongoose.models.ClubResource || mongoose.model("ClubResource", new mongoose.Schema({
  clubId: { type: String, required: true, index: true },
  title: { type: String, required: true },
  description: { type: String, default: "" },
  category: { type: String, default: "Guide" },
  kind: { type: String, default: "link" },
  url: { type: String, default: "" },
  fileId: { type: String, default: "" },
  fileName: { type: String, default: "" },
  mimeType: { type: String, default: "" },
  size: { type: Number, default: 0 },
  createdBy: { type: String, default: "" },
  createdAt: String
}));

const ClubEventModel = mongoose.models.ClubEvent || mongoose.model("ClubEvent", new mongoose.Schema({
  clubId: { type: String, required: true, index: true },
  title: { type: String, required: true },
  description: { type: String, default: "" },
  eventDate: { type: String, required: true },
  startTime: { type: String, default: "" },
  location: { type: String, default: "" },
  rsvps: {
    type: [{
      enrollmentNo: String,
      studentName: String,
      status: String,
      updatedAt: String
    }],
    default: []
  },
  createdBy: { type: String, default: "" },
  createdAt: String
}));

const ClubBadgeModel = mongoose.models.ClubBadge || mongoose.model("ClubBadge", new mongoose.Schema({
  clubId: { type: String, required: true, index: true },
  enrollmentNo: { type: String, required: true },
  studentName: { type: String, default: "" },
  title: { type: String, required: true },
  icon: { type: String, default: "award" },
  note: { type: String, default: "" },
  awardedBy: { type: String, default: "" },
  awardedAt: String
}));

// ─── Connection State ─────────────────────────────────────────────────────────
let _sql = null;
let _pgReady = false;
let _pgSchemaInitialized = false;
let _mongoServer = null;
let _connectPromise = null;
let _seedPromise = null;
let _seeded = false;
let _lastAtlasFailureAt = 0;
let _lastError = "";
const ATLAS_RETRY_COOLDOWN_MS = 15000;

function getPostgresUrl() {
  return process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.NEON_DATABASE_URL || "";
}

function getSql() {
  if (!_sql) {
    const url = getPostgresUrl();
    if (!url) throw new Error("Postgres URL not configured");
    _sql = neon(url);
  }
  return _sql;
}

function usingPostgres() {
  return Boolean(getPostgresUrl()) && _pgReady;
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
      reviewed_by TEXT NOT NULL DEFAULT '',
      reviewed_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    )
  `;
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
  if (usingPostgres()) {
    await seedIfEmpty(resolveClubMeta);
    return;
  }
  if (!getPostgresUrl() && mongoose.connection.readyState === 1) {
    await seedIfEmpty(resolveClubMeta);
    return;
  }
  if (_connectPromise) return _connectPromise;

  _connectPromise = (async () => {
    const pgUrl = getPostgresUrl();
    if (pgUrl) {
      try {
        const sql = getSql();
        await ensurePostgresSchema(sql);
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

    const canRetryAtlas = !_mongoServer && (Date.now() - _lastAtlasFailureAt > ATLAS_RETRY_COOLDOWN_MS);
    if (process.env.MONGODB_URI && canRetryAtlas) {
      try {
        await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 8000 });
        _lastError = "";
        console.log("✅ Connected to MongoDB Atlas");
      } catch (err) {
        _lastAtlasFailureAt = Date.now();
        _lastError = err.message || "MongoDB Atlas connection failed";
        console.error("MongoDB Atlas connection error:", err.message);
      }
    } else if (!process.env.MONGODB_URI) {
      _lastError = "Neither DATABASE_URL nor MONGODB_URI is configured";
    }

    if (mongoose.connection.readyState !== 1 && !process.env.VERCEL) {
      try {
        if (!_mongoServer) {
          const { MongoMemoryServer } = require("mongodb-memory-server");
          _mongoServer = await MongoMemoryServer.create();
          console.log("✅ Connected to MongoDB Memory Server");
        }
        await mongoose.connect(_mongoServer.getUri());
        _lastError = "";
      } catch (err) {
        _lastError = err.message || "MongoDB Memory Server failed";
        console.error("MongoDB Memory Server error:", err.message);
      }
    }

    if (mongoose.connection.readyState !== 1) {
      const reason = _lastError ? ` (${_lastError})` : "";
      throw new Error(`Database unavailable: could not connect to database${reason}.`);
    }
    await seedIfEmpty(resolveClubMeta);
  })();

  try {
    await _connectPromise;
  } finally {
    _connectPromise = null;
  }
}

function isReady() {
  return usingPostgres() || mongoose.connection.readyState === 1;
}

function getStatus() {
  const ready = isReady();
  let mode = "unconfigured";
  if (usingPostgres() || getPostgresUrl()) mode = "neon-postgres";
  else if (_mongoServer) mode = "memory";
  else if (process.env.MONGODB_URI) mode = "atlas";
  return {
    ok: ready,
    readyState: ready ? 1 : 0,
    mode,
    error: ready ? null : (_lastError || "Database unavailable")
  };
}

// ─── Row Mappers (Postgres -> plain Mongoose-shaped objects) ──────────────────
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
    completedBy: Array.isArray(r.completed_by) ? r.completed_by : [],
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
    options: Array.isArray(r.options) ? r.options : [],
    createdBy: r.created_by || "Mentor",
    closed: Boolean(r.closed),
    createdAt: r.created_at
  };
}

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

// ─── Repositories ─────────────────────────────────────────────────────────────
const activities = {
  async findPending() {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        SELECT data FROM activities
        WHERE COALESCE((data->>'approved')::boolean, false) = false
           OR COALESCE((data->>'deleteRequested')::boolean, false) = true
        ORDER BY created_seq DESC
      `;
      return rows.map(r => r.data);
    }
    const docs = await ActivityModel.find({ $or: [{ approved: false }, { deleteRequested: true }] }).sort({ _id: -1 });
    return docs.map(d => (d.toObject ? d.toObject() : d));
  },

  async findByClub(normalizedId, showAll) {
    if (usingPostgres()) {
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
    }
    const query = { clubId: { $regex: new RegExp(`^${normalizedId}$`, "i") } };
    if (!showAll) query.approved = true;
    const docs = await ActivityModel.find(query).sort({ _id: -1 });
    return docs.map(d => (d.toObject ? d.toObject() : d));
  },

  async create(obj) {
    if (usingPostgres()) {
      const sql = getSql();
      const id = obj.id || uuidv4();
      const clubId = (obj.clubId || "").toLowerCase();
      await sql`
        INSERT INTO activities (id, club_id, data)
        VALUES (${id}, ${clubId}, ${JSON.stringify(obj)}::jsonb)
        ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data
      `;
      return obj;
    }
    const doc = new ActivityModel(obj);
    await doc.save();
    return doc.toObject ? doc.toObject() : doc;
  },

  async approveById(id, now) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        UPDATE activities
        SET data = data || ${JSON.stringify({ approved: true, approvedAt: now })}::jsonb
        WHERE id = ${id}
        RETURNING data
      `;
      return rows[0] ? rows[0].data : null;
    }
    const doc = await ActivityModel.findOneAndUpdate({ id }, { approved: true, approvedAt: now }, { new: true });
    return doc ? (doc.toObject ? doc.toObject() : doc) : null;
  },

  async deleteById(id) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`DELETE FROM activities WHERE id = ${id} RETURNING data`;
      return rows[0] ? rows[0].data : null;
    }
    const doc = await ActivityModel.findOneAndDelete({ id });
    return doc ? (doc.toObject ? doc.toObject() : doc) : null;
  },

  async cancelDeleteById(id) {
    if (usingPostgres()) {
      const sql = getSql();
      await sql`
        UPDATE activities
        SET data = (data - 'deleteRequestedAt') || '{"deleteRequested": false}'::jsonb
        WHERE id = ${id}
      `;
      return;
    }
    await ActivityModel.findOneAndUpdate({ id }, { $set: { deleteRequested: false }, $unset: { deleteRequestedAt: 1 } });
  },

  async requestDeleteById(id, now) {
    if (usingPostgres()) {
      const sql = getSql();
      await sql`
        UPDATE activities
        SET data = data || ${JSON.stringify({ deleteRequested: true, deleteRequestedAt: now })}::jsonb
        WHERE id = ${id}
      `;
      return;
    }
    await ActivityModel.findOneAndUpdate({ id }, { $set: { deleteRequested: true, deleteRequestedAt: now } });
  }
};

const settings = {
  async findByClub(clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`SELECT * FROM club_settings WHERE club_id = ${clubId}`;
      if (!rows[0]) return null;
      return {
        clubId: rows[0].club_id,
        memberPasswordHash: rows[0].member_password_hash,
        updatedAt: rows[0].updated_at
      };
    }
    return ClubSettingsModel.findOne({ clubId }).lean();
  },

  async upsertPassword(clubId, hash, updatedAt) {
    if (usingPostgres()) {
      const sql = getSql();
      await sql`
        INSERT INTO club_settings (club_id, member_password_hash, updated_at)
        VALUES (${clubId}, ${hash}, ${updatedAt})
        ON CONFLICT (club_id) DO UPDATE SET
          member_password_hash = EXCLUDED.member_password_hash,
          updated_at = EXCLUDED.updated_at
      `;
      return;
    }
    await ClubSettingsModel.findOneAndUpdate(
      { clubId },
      { clubId, memberPasswordHash: hash, updatedAt },
      { upsert: true, new: true }
    );
  }
};

const members = {
  async countByClub(clubId, onlyActive = false) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = onlyActive
        ? await sql`SELECT COUNT(*)::int AS cnt FROM club_members WHERE club_id = ${clubId} AND status = 'active'`
        : await sql`SELECT COUNT(*)::int AS cnt FROM club_members WHERE club_id = ${clubId}`;
      return rows[0]?.cnt || 0;
    }
    const query = onlyActive ? { clubId, status: "active" } : { clubId };
    return ClubMemberModel.countDocuments(query);
  },

  async insertMany(docs) {
    if (!docs.length) return;
    if (usingPostgres()) {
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
      return;
    }
    await ClubMemberModel.insertMany(docs);
  },

  async findOne(clubId, enrollmentNo) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        SELECT * FROM club_members WHERE club_id = ${clubId} AND enrollment_no = ${enrollmentNo}
      `;
      return mapMemberRow(rows[0]);
    }
    return ClubMemberModel.findOne({ clubId, enrollmentNo }).lean();
  },

  async findActiveByClub(clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`SELECT * FROM club_members WHERE club_id = ${clubId} AND status = 'active'`;
      return rows.map(mapMemberRow);
    }
    return ClubMemberModel.find({ clubId, status: "active" }).lean();
  },

  async findNonRevokedByClub(clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        SELECT * FROM club_members
        WHERE club_id = ${clubId} AND status != 'revoked'
        ORDER BY name ASC, enrollment_no ASC
      `;
      return rows.map(mapMemberRow);
    }
    return ClubMemberModel.find({ clubId, status: { $ne: "revoked" } })
      .sort({ name: 1, enrollmentNo: 1 })
      .lean();
  },

  async findAllWithoutHash(clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        SELECT id, club_id, enrollment_no, name, grade, section, role, status, added_by, added_at, last_login_at
        FROM club_members WHERE club_id = ${clubId}
      `;
      return rows.map(mapMemberRow);
    }
    return ClubMemberModel.find({ clubId }).select("-passwordHash").lean();
  },

  async updateLastLogin(clubId, enrollmentNo, iso) {
    if (usingPostgres()) {
      const sql = getSql();
      await sql`
        UPDATE club_members SET last_login_at = ${iso}
        WHERE club_id = ${clubId} AND enrollment_no = ${enrollmentNo}
      `;
      return;
    }
    await ClubMemberModel.updateOne({ clubId, enrollmentNo }, { $set: { lastLoginAt: iso } });
  },

  async demoteRole(clubId, role, exceptEnrollmentNo = null) {
    if (usingPostgres()) {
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
      return;
    }
    const filter = exceptEnrollmentNo
      ? { clubId, role, enrollmentNo: { $ne: exceptEnrollmentNo } }
      : { clubId, role };
    await ClubMemberModel.updateMany(filter, { $set: { role: "member" } });
  },

  async upsertMember({ clubId, enrollmentNo, name, grade, section, passwordHash, role, addedBy, addedAt }) {
    if (usingPostgres()) {
      const sql = getSql();
      const existing = await this.findOne(clubId, enrollmentNo);
      if (existing) {
        const nextName = name || existing.name || "";
        const nextGrade = grade || existing.grade || "";
        const nextSection = section || existing.section || "";
        const rows = await sql`
          UPDATE club_members
          SET status = 'active', role = ${role}, name = ${nextName}, grade = ${nextGrade},
              section = ${nextSection}, password_hash = ${passwordHash}
          WHERE club_id = ${clubId} AND enrollment_no = ${enrollmentNo}
          RETURNING *
        `;
        return { existed: true, member: mapMemberRow(rows[0]) };
      }
      const id = uuidv4();
      const rows = await sql`
        INSERT INTO club_members (
          id, club_id, enrollment_no, name, grade, section, password_hash, role, status, added_by, added_at
        ) VALUES (
          ${id}, ${clubId}, ${enrollmentNo}, ${name || ""}, ${grade || ""}, ${section || ""},
          ${passwordHash}, ${role}, 'active', ${addedBy || "mentor"}, ${addedAt}
        )
        RETURNING *
      `;
      return { existed: false, member: mapMemberRow(rows[0]) };
    }

    const existing = await ClubMemberModel.findOne({ clubId, enrollmentNo });
    if (existing) {
      existing.status = "active";
      existing.role = role;
      if (name) existing.name = name;
      if (grade) existing.grade = grade;
      if (section) existing.section = section;
      existing.passwordHash = passwordHash;
      await existing.save();
      return { existed: true, member: existing.toObject() };
    }
    const created = await ClubMemberModel.create({
      clubId, enrollmentNo, name, grade, section, passwordHash, role,
      status: "active", addedBy: addedBy || "mentor", addedAt
    });
    return { existed: false, member: created.toObject() };
  },

  async resetPassword(clubId, enrollmentNo, passwordHash) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        UPDATE club_members SET password_hash = ${passwordHash}, status = 'active'
        WHERE club_id = ${clubId} AND enrollment_no = ${enrollmentNo}
        RETURNING *
      `;
      return mapMemberRow(rows[0]);
    }
    return ClubMemberModel.findOneAndUpdate(
      { clubId, enrollmentNo },
      { $set: { passwordHash, status: "active" } },
      { new: true }
    ).lean();
  },

  async updatePassword(clubId, enrollmentNo, passwordHash) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        UPDATE club_members SET password_hash = ${passwordHash}
        WHERE club_id = ${clubId} AND enrollment_no = ${enrollmentNo}
        RETURNING *
      `;
      return mapMemberRow(rows[0]);
    }
    return ClubMemberModel.findOneAndUpdate(
      { clubId, enrollmentNo },
      { $set: { passwordHash } },
      { new: true }
    ).lean();
  },

  async updateRole(clubId, enrollmentNo, role) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        UPDATE club_members SET role = ${role}, status = 'active'
        WHERE club_id = ${clubId} AND enrollment_no = ${enrollmentNo}
        RETURNING *
      `;
      return mapMemberRow(rows[0]);
    }
    return ClubMemberModel.findOneAndUpdate(
      { clubId, enrollmentNo },
      { $set: { role, status: "active" } },
      { new: true }
    ).lean();
  },

  async deleteOne(clubId, enrollmentNo) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        DELETE FROM club_members WHERE club_id = ${clubId} AND enrollment_no = ${enrollmentNo} RETURNING id
      `;
      return rows.length > 0;
    }
    const res = await ClubMemberModel.deleteOne({ clubId, enrollmentNo });
    return res.deletedCount > 0;
  }
};

const tasks = {
  async countByClub(clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`SELECT COUNT(*)::int AS cnt FROM club_tasks WHERE club_id = ${clubId}`;
      return rows[0]?.cnt || 0;
    }
    return ClubTaskModel.countDocuments({ clubId });
  },

  async findForParticipant(clubId, kind, enrollmentNo) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = kind === "mentor"
        ? await sql`SELECT * FROM club_tasks WHERE club_id = ${clubId} ORDER BY created_at DESC`
        : await sql`
            SELECT * FROM club_tasks
            WHERE club_id = ${clubId} AND (assigned_to = 'all' OR assigned_to = ${enrollmentNo})
            ORDER BY created_at DESC
          `;
      return rows.map(mapTaskRow);
    }
    const query = kind === "mentor"
      ? { clubId }
      : { clubId, $or: [{ assignedTo: "all" }, { assignedTo: enrollmentNo }] };
    return ClubTaskModel.find(query).sort({ createdAt: -1 }).lean();
  },

  async create(obj) {
    if (usingPostgres()) {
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
    }
    const created = await ClubTaskModel.create(obj);
    return created.toObject();
  },

  async findOneByIdAndClub(id, clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`SELECT * FROM club_tasks WHERE id = ${id} AND club_id = ${clubId}`;
      return mapTaskRow(rows[0]);
    }
    return ClubTaskModel.findOne({ _id: id, clubId }).lean();
  },

  async updateProgress(id, clubId, { status, completedBy }) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        UPDATE club_tasks
        SET status = ${status}, completed_by = ${JSON.stringify(completedBy || [])}::jsonb
        WHERE id = ${id} AND club_id = ${clubId}
        RETURNING *
      `;
      return mapTaskRow(rows[0]);
    }
    return ClubTaskModel.findOneAndUpdate(
      { _id: id, clubId },
      { $set: { status, completedBy } },
      { new: true }
    ).lean();
  },

  async deleteOne(id, clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`DELETE FROM club_tasks WHERE id = ${id} AND club_id = ${clubId} RETURNING id`;
      return rows.length > 0;
    }
    const res = await ClubTaskModel.deleteOne({ _id: id, clubId });
    return res.deletedCount > 0;
  }
};

const messages = {
  async countByClub(clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`SELECT COUNT(*)::int AS cnt FROM club_messages WHERE club_id = ${clubId}`;
      return rows[0]?.cnt || 0;
    }
    return ClubMessageModel.countDocuments({ clubId });
  },

  async findByChannelDesc(clubId, channel) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        SELECT * FROM club_messages WHERE club_id = ${clubId} AND channel = ${channel} ORDER BY created_at DESC
      `;
      return rows.map(mapMessageRow);
    }
    return ClubMessageModel.find({ clubId, channel }).sort({ createdAt: -1 }).lean();
  },

  async findThreadMessages(clubId, channel, threadEnrollmentNo, limit = 150) {
    if (usingPostgres()) {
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
    }

    const filter = threadEnrollmentNo ? { clubId, channel, threadEnrollmentNo } : { clubId, channel };
    return ClubMessageModel.find(filter).sort({ createdAt: 1 }).limit(limit).lean();
  },

  async create(obj) {
    if (usingPostgres()) {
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
    }
    const created = await ClubMessageModel.create(obj);
    return created.toObject();
  },

  async togglePin(id, clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        UPDATE club_messages SET pinned = NOT pinned
        WHERE id = ${id} AND club_id = ${clubId} AND channel = 'group'
        RETURNING *
      `;
      return mapMessageRow(rows[0]);
    }
    const msg = await ClubMessageModel.findOne({ _id: id, clubId, channel: "group" });
    if (!msg) return null;
    msg.pinned = !msg.pinned;
    await msg.save();
    return msg.toObject();
  },

  async deleteOne(id, clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`DELETE FROM club_messages WHERE id = ${id} AND club_id = ${clubId} RETURNING id`;
      return rows.length > 0;
    }
    const res = await ClubMessageModel.deleteOne({ _id: id, clubId });
    return res.deletedCount > 0;
  },

  async findGroupAttachments(clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        SELECT * FROM club_messages
        WHERE club_id = ${clubId} AND channel = 'group' AND attachment IS NOT NULL
        ORDER BY created_at DESC
        LIMIT 120
      `;
      return rows.map(mapMessageRow).filter(m => m && m.attachment && (m.attachment.url || m.attachment.name));
    }
    const docs = await ClubMessageModel.find({
      clubId,
      channel: "group",
      "attachment.url": { $exists: true, $ne: "" }
    }).sort({ createdAt: -1 }).limit(120).lean();
    return docs.filter(m => m && m.attachment && (m.attachment.url || m.attachment.name));
  }
};

const polls = {
  async findByClub(clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`SELECT * FROM club_polls WHERE club_id = ${clubId} ORDER BY created_at DESC`;
      return rows.map(mapPollRow);
    }
    return ClubPollModel.find({ clubId }).sort({ createdAt: -1 }).lean();
  },

  async create(obj) {
    if (usingPostgres()) {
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
    }
    const created = await ClubPollModel.create(obj);
    return created.toObject();
  },

  async vote(id, clubId, enrollmentNo, optionId) {
    if (usingPostgres()) {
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
    }

    const poll = await ClubPollModel.findOne({ _id: id, clubId });
    if (!poll) return { status: "not_found" };
    let found = false;
    poll.options.forEach(opt => {
      opt.votes = (opt.votes || []).filter(v => v !== enrollmentNo);
      if (opt.id === optionId) {
        opt.votes.push(enrollmentNo);
        found = true;
      }
    });
    if (!found) return { status: "invalid_option" };
    await poll.save();
    return { status: "ok" };
  },

  async deleteOne(id, clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`DELETE FROM club_polls WHERE id = ${id} AND club_id = ${clubId} RETURNING id`;
      return rows.length > 0;
    }
    const res = await ClubPollModel.deleteOne({ _id: id, clubId });
    return res.deletedCount > 0;
  }
};

const chatFiles = {
  async create({ clubId, name, mimeType, size, dataBuffer, createdAt }) {
    if (usingPostgres()) {
      const sql = getSql();
      const id = uuidv4();
      const b64 = Buffer.from(dataBuffer || []).toString("base64");
      await sql`
        INSERT INTO club_chat_files (id, club_id, name, mime_type, size, data_base64, created_at)
        VALUES (${id}, ${clubId}, ${name}, ${mimeType}, ${size}, ${b64}, ${createdAt})
      `;
      return { _id: id, name, mimeType, size };
    }
    const doc = await ClubChatFileModel.create({
      clubId, name, mimeType, size, data: dataBuffer, createdAt
    });
    return { _id: String(doc._id), name: doc.name, mimeType: doc.mimeType, size: doc.size };
  },

  async findById(id) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`SELECT * FROM club_chat_files WHERE id = ${id}`;
      if (!rows[0]) return null;
      return {
        _id: rows[0].id,
        name: rows[0].name,
        mimeType: rows[0].mime_type || "application/octet-stream",
        size: rows[0].size || 0,
        data: Buffer.from(rows[0].data_base64 || "", "base64")
      };
    }
    const doc = await ClubChatFileModel.findById(id);
    if (!doc) return null;
    return {
      _id: String(doc._id),
      name: doc.name,
      mimeType: doc.mimeType || "application/octet-stream",
      size: doc.size || 0,
      data: doc.data
    };
  }
};

function isValidMongoId(id) {
  return mongoose.Types.ObjectId.isValid(id);
}

const attendance = {
  async listByClub(clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        SELECT * FROM club_attendance_sessions
        WHERE club_id = ${clubId}
        ORDER BY session_date DESC, created_at DESC
      `;
      return rows.map(mapAttendanceRow);
    }
    return ClubAttendanceModel.find({ clubId }).sort({ sessionDate: -1, createdAt: -1 }).lean();
  },

  async findById(id, clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        SELECT * FROM club_attendance_sessions
        WHERE id = ${id} AND club_id = ${clubId}
        LIMIT 1
      `;
      return mapAttendanceRow(rows[0]);
    }
    if (!isValidMongoId(id)) return null;
    return ClubAttendanceModel.findOne({ _id: id, clubId }).lean();
  },

  async create(obj) {
    if (usingPostgres()) {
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
    }
    const created = await ClubAttendanceModel.create(obj);
    return created.toObject();
  },

  async updateRecords(id, clubId, records) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        UPDATE club_attendance_sessions
        SET records_json = ${JSON.stringify(records || [])}
        WHERE id = ${id} AND club_id = ${clubId}
        RETURNING *
      `;
      return mapAttendanceRow(rows[0]);
    }
    if (!isValidMongoId(id)) return null;
    return ClubAttendanceModel.findOneAndUpdate(
      { _id: id, clubId },
      { $set: { records: records || [] } },
      { new: true }
    ).lean();
  },

  async deleteOne(id, clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        DELETE FROM club_attendance_sessions WHERE id = ${id} AND club_id = ${clubId} RETURNING id
      `;
      return rows.length > 0;
    }
    if (!isValidMongoId(id)) return false;
    const res = await ClubAttendanceModel.deleteOne({ _id: id, clubId });
    return res.deletedCount > 0;
  }
};

const joinRequests = {
  async listByClub(clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        SELECT * FROM club_join_requests
        WHERE club_id = ${clubId}
        ORDER BY created_at DESC
      `;
      return rows.map(mapJoinRequestRow);
    }
    return ClubJoinRequestModel.find({ clubId }).sort({ createdAt: -1 }).lean();
  },

  async findById(id, clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        SELECT * FROM club_join_requests WHERE id = ${id} AND club_id = ${clubId} LIMIT 1
      `;
      return mapJoinRequestRow(rows[0]);
    }
    if (!isValidMongoId(id)) return null;
    return ClubJoinRequestModel.findOne({ _id: id, clubId }).lean();
  },

  async findPendingByEnrollment(clubId, enrollmentNo) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        SELECT * FROM club_join_requests
        WHERE club_id = ${clubId} AND enrollment_no = ${enrollmentNo} AND status = 'pending'
        LIMIT 1
      `;
      return mapJoinRequestRow(rows[0]);
    }
    return ClubJoinRequestModel.findOne({ clubId, enrollmentNo, status: "pending" }).lean();
  },

  async create(obj) {
    if (usingPostgres()) {
      const sql = getSql();
      const id = uuidv4();
      const rows = await sql`
        INSERT INTO club_join_requests (
          id, club_id, enrollment_no, student_name, grade_section, email, interest_note, status, reviewed_by, reviewed_at, created_at
        ) VALUES (
          ${id}, ${obj.clubId}, ${obj.enrollmentNo}, ${obj.studentName},
          ${obj.gradeSection || ""}, ${obj.email || ""}, ${obj.interestNote || ""},
          ${obj.status || "pending"}, ${obj.reviewedBy || ""}, ${obj.reviewedAt || ""}, ${obj.createdAt}
        )
        RETURNING *
      `;
      return mapJoinRequestRow(rows[0]);
    }
    const created = await ClubJoinRequestModel.create(obj);
    return created.toObject();
  },

  async updateDecision(id, clubId, { status, reviewedBy, reviewedAt }) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        UPDATE club_join_requests
        SET status = ${status}, reviewed_by = ${reviewedBy || ""}, reviewed_at = ${reviewedAt || ""}
        WHERE id = ${id} AND club_id = ${clubId}
        RETURNING *
      `;
      return mapJoinRequestRow(rows[0]);
    }
    if (!isValidMongoId(id)) return null;
    return ClubJoinRequestModel.findOneAndUpdate(
      { _id: id, clubId },
      { $set: { status, reviewedBy: reviewedBy || "", reviewedAt: reviewedAt || "" } },
      { new: true }
    ).lean();
  }
};

const resources = {
  async listByClub(clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        SELECT * FROM club_resources WHERE club_id = ${clubId} ORDER BY created_at DESC
      `;
      return rows.map(mapResourceRow);
    }
    return ClubResourceModel.find({ clubId }).sort({ createdAt: -1 }).lean();
  },

  async findById(id, clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        SELECT * FROM club_resources WHERE id = ${id} AND club_id = ${clubId} LIMIT 1
      `;
      return mapResourceRow(rows[0]);
    }
    if (!isValidMongoId(id)) return null;
    return ClubResourceModel.findOne({ _id: id, clubId }).lean();
  },

  async create(obj) {
    if (usingPostgres()) {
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
    }
    const created = await ClubResourceModel.create(obj);
    return created.toObject();
  },

  async deleteOne(id, clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`DELETE FROM club_resources WHERE id = ${id} AND club_id = ${clubId} RETURNING id`;
      return rows.length > 0;
    }
    if (!isValidMongoId(id)) return false;
    const res = await ClubResourceModel.deleteOne({ _id: id, clubId });
    return res.deletedCount > 0;
  }
};

const events = {
  async listByClub(clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        SELECT * FROM club_events WHERE club_id = ${clubId} ORDER BY event_date ASC, created_at DESC
      `;
      return rows.map(mapEventRow);
    }
    return ClubEventModel.find({ clubId }).sort({ eventDate: 1, createdAt: -1 }).lean();
  },

  async findById(id, clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`
        SELECT * FROM club_events WHERE id = ${id} AND club_id = ${clubId} LIMIT 1
      `;
      return mapEventRow(rows[0]);
    }
    if (!isValidMongoId(id)) return null;
    return ClubEventModel.findOne({ _id: id, clubId }).lean();
  },

  async create(obj) {
    if (usingPostgres()) {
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
    }
    const created = await ClubEventModel.create(obj);
    return created.toObject();
  },

  async upsertRsvp(id, clubId, { enrollmentNo, studentName, status, updatedAt }) {
    if (usingPostgres()) {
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
    }
    if (!isValidMongoId(id)) return null;
    const ev = await ClubEventModel.findOne({ _id: id, clubId });
    if (!ev) return null;
    const next = (ev.rsvps || []).filter(r => r.enrollmentNo !== enrollmentNo);
    next.push({ enrollmentNo, studentName: studentName || enrollmentNo, status, updatedAt });
    ev.rsvps = next;
    await ev.save();
    return ev.toObject();
  },

  async deleteOne(id, clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`DELETE FROM club_events WHERE id = ${id} AND club_id = ${clubId} RETURNING id`;
      return rows.length > 0;
    }
    if (!isValidMongoId(id)) return false;
    const res = await ClubEventModel.deleteOne({ _id: id, clubId });
    return res.deletedCount > 0;
  }
};

const badges = {
  async listByClub(clubId, enrollmentNo) {
    if (usingPostgres()) {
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
    }
    const query = enrollmentNo ? { clubId, enrollmentNo } : { clubId };
    return ClubBadgeModel.find(query).sort({ awardedAt: -1 }).lean();
  },

  async create(obj) {
    if (usingPostgres()) {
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
    }
    const created = await ClubBadgeModel.create(obj);
    return created.toObject();
  },

  async deleteOne(id, clubId) {
    if (usingPostgres()) {
      const sql = getSql();
      const rows = await sql`DELETE FROM club_badges WHERE id = ${id} AND club_id = ${clubId} RETURNING id`;
      return rows.length > 0;
    }
    if (!isValidMongoId(id)) return false;
    const res = await ClubBadgeModel.deleteOne({ _id: id, clubId });
    return res.deletedCount > 0;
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

  const isPg = usingPostgres();
  const [memberRows, taskRows, attRows, eventRows, joinRows, actRows, resRows, badgeRows] = isPg
    ? await (() => {
        const sql = getSql();
        return Promise.all([
          sql`SELECT club_id, status FROM club_members`,
          sql`SELECT club_id, status FROM club_tasks`,
          sql`SELECT club_id FROM club_attendance_sessions`,
          sql`SELECT club_id FROM club_events`,
          sql`SELECT club_id, status FROM club_join_requests`,
          sql`SELECT club_id, data FROM activities`,
          sql`SELECT club_id FROM club_resources`,
          sql`SELECT club_id FROM club_badges`
        ]);
      })()
    : await Promise.all([
        ClubMemberModel.find({}, { clubId: 1, status: 1 }).lean(),
        ClubTaskModel.find({}, { clubId: 1, status: 1 }).lean(),
        ClubAttendanceModel.find({}, { clubId: 1 }).lean(),
        ClubEventModel.find({}, { clubId: 1 }).lean(),
        ClubJoinRequestModel.find({}, { clubId: 1, status: 1 }).lean(),
        ActivityModel.find({}, { clubId: 1, approved: 1, deleteRequested: 1 }).lean(),
        ClubResourceModel.find({}, { clubId: 1 }).lean(),
        ClubBadgeModel.find({}, { clubId: 1 }).lean()
      ]);

  const cidOf = r => r.club_id || r.clubId;
  memberRows.forEach(r => {
    const b = ensureBucket(cidOf(r));
    if (!b) return;
    b.totalMembers += 1;
    if (r.status !== "revoked") b.activeMembers += 1;
  });
  taskRows.forEach(r => {
    const b = ensureBucket(cidOf(r));
    if (!b) return;
    b.tasksTotal += 1;
    if (r.status === "done") b.tasksDone += 1;
  });
  attRows.forEach(r => { const b = ensureBucket(cidOf(r)); if (b) b.attendanceSessions += 1; });
  eventRows.forEach(r => { const b = ensureBucket(cidOf(r)); if (b) b.eventsCount += 1; });
  joinRows.forEach(r => {
    if (r.status !== "pending") return;
    const b = ensureBucket(cidOf(r));
    if (b) b.pendingJoinRequests += 1;
  });
  actRows.forEach(r => {
    const d = r.data || r;
    const b = ensureBucket(cidOf(r) || d.clubId);
    if (!b) return;
    if (d.approved && !d.deleteRequested) b.approvedActivities += 1;
    else if (!d.approved || d.deleteRequested) b.pendingActivities += 1;
  });
  resRows.forEach(r => { const b = ensureBucket(cidOf(r)); if (b) b.resourcesCount += 1; });
  badgeRows.forEach(r => { const b = ensureBucket(cidOf(r)); if (b) b.badgesCount += 1; });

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
  getAdminStats
};
