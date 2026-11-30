"use strict";
require("dotenv").config({ path: require("path").join(__dirname, ".env") });

const express       = require("express");
const cors          = require("cors");
const bcrypt        = require("bcryptjs");
const jwt           = require("jsonwebtoken");
const multer        = require("multer");
const path          = require("path");
const fs            = require("fs");
const { v4: uuidv4 } = require("uuid");
const cloudinary    = require("cloudinary").v2;
const { CloudinaryStorage } = require("multer-storage-cloudinary");

// ─── In-Memory Cache (for public activities endpoint) ────────────────────────
const _cache = new Map(); // key: clubId → { data, expiresAt }
const CACHE_TTL_MS = 60 * 1000; // 60 seconds
function getCached(key) {
  const entry = _cache.get(key);
  if (!entry || Date.now() > entry.expiresAt) return null;
  return entry.data;
}
function setCache(key, data) {
  _cache.set(key, { data, expiresAt: Date.now() + CACHE_TTL_MS });
}
function invalidateCache(clubId) {
  _cache.delete(clubId); // call this after approve/reject
}

// ─── Rate Limiter (for expensive AI chat endpoint) ────────────────────────────
const _chatHits = new Map();
function chatRateLimit(req, res, next) {
  const ip = req.ip;
  const now = Date.now();
  const windowMs = 60 * 1000;
  const maxRequests = 30;
  const entry = _chatHits.get(ip) || { count: 0, start: now };

  if (now - entry.start > windowMs) {
    _chatHits.set(ip, { count: 1, start: now });
    return next();
  }

  entry.count++;
  _chatHits.set(ip, entry);

  if (entry.count > maxRequests) {
    const secondsLeft = Math.ceil((windowMs - (now - entry.start)) / 1000);
    console.warn(`⚠️ Rate limit hit by IP: ${ip} — resets in ${secondsLeft}s`);
    res.setHeader('Retry-After', secondsLeft);
    return res.status(429).json({
      response: `Too many messages! Give it ${secondsLeft} second${secondsLeft !== 1 ? 's' : ''} and try again 😅`
    });
  }

  next();
}

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

// ─── Config & Data Files ──────────────────────────────────────────────────────
const PORT         = process.env.PORT || 3001;
const JWT_SECRET   = process.env.JWT_SECRET || "cambridge_clubs_secret_fallback_dev";
const DATA_DIR     = path.join(__dirname, "data");
const UPLOAD_DIR   = path.join(__dirname, "uploads");
const MENTORS      = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "mentors.json"), "utf8"));
const ADMIN_CREDS  = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "admin.json"), "utf8"));
const LOCAL_ACTIVITIES = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "activities.json"), "utf8"));

const CLUB_IDS = MENTORS.map(m => m.clubId);
try {
  CLUB_IDS.forEach(id => fs.mkdirSync(path.join(UPLOAD_DIR, id), { recursive: true }));
} catch (e) {
  console.warn("⚠️ Could not create uploads directory (expected in read-only environments like Vercel).");
}

// ─── App ──────────────────────────────────────────────────────────────────────
const app = express();
app.use(cors({
  origin: true,
  credentials: true
}));
app.use(express.json({ limit: "2mb" }));

// DB Connection Middleware for serverless API routes
app.use(async (req, res, next) => {
  if (req.path.startsWith("/api")) {
    try {
      await connectDB();
    } catch (e) {
      console.warn("DB connection warning:", e.message);
    }
  }
  next();
});

try {
  const compression = require("compression");
  app.use(compression());
} catch {}

// Static assets (local dev only — Vercel serves static files via routes config)
if (!process.env.VERCEL) {
  app.get("/", (_req, res) => {
    res.sendFile(path.join(__dirname, "..", "start.html"));
  });
  app.use("/uploads", express.static(UPLOAD_DIR));
  app.use("/portal", express.static(path.join(__dirname, "portal")));
  app.use("/", express.static(path.join(__dirname, "..")));
}

// ─── MongoDB / Mongoose Setup ───────────────────────────────────────────────
const mongoose = require("mongoose");
let mongoServer;
let dbConnectionPromise = null;
let _lastAtlasFailureAt = 0;
let _lastDbError = "";
const ATLAS_RETRY_COOLDOWN_MS = 15000;

async function connectDB() {
  if (mongoose.connection.readyState === 1) {
    await seedSampleMembersIfEmpty();
    return;
  }
  if (dbConnectionPromise) return dbConnectionPromise;

  dbConnectionPromise = (async () => {
    const canRetryAtlas = !mongoServer && (Date.now() - _lastAtlasFailureAt > ATLAS_RETRY_COOLDOWN_MS);
    if (process.env.MONGODB_URI && canRetryAtlas) {
      try {
        await mongoose.connect(process.env.MONGODB_URI, {
          serverSelectionTimeoutMS: 8000
        });
        _lastDbError = "";
        console.log('✅ Connected to MongoDB Atlas');
      } catch (err) {
        _lastAtlasFailureAt = Date.now();
        _lastDbError = err.message || "MongoDB Atlas connection failed";
        console.error('MongoDB Atlas connection error:', err.message);
      }
    } else if (!process.env.MONGODB_URI) {
      _lastDbError = "MONGODB_URI is not configured";
    }

    if (mongoose.connection.readyState !== 1 && !process.env.VERCEL) {
      try {
        if (!mongoServer) {
          const { MongoMemoryServer } = require("mongodb-memory-server");
          mongoServer = await MongoMemoryServer.create();
          console.log('✅ Connected to MongoDB Memory Server');
        }
        await mongoose.connect(mongoServer.getUri());
        _lastDbError = "";
      } catch (err) {
        _lastDbError = err.message || "MongoDB Memory Server failed";
        console.error('MongoDB Memory Server error:', err.message);
      }
    }

    if (mongoose.connection.readyState !== 1) {
      const reason = _lastDbError ? ` (${_lastDbError})` : "";
      throw new Error(`Database unavailable: could not connect to MongoDB${reason}.`);
    }
    await seedSampleMembersIfEmpty();
  })();

  try {
    await dbConnectionPromise;
  } finally {
    dbConnectionPromise = null;
  }
}

const Activity = mongoose.models.Activity || mongoose.model("Activity", new mongoose.Schema({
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

const ClubSettings = mongoose.models.ClubSettings || mongoose.model("ClubSettings", new mongoose.Schema({
  clubId: { type: String, required: true, unique: true },
  memberPasswordHash: String,
  updatedAt: String
}));

const ClubMember = mongoose.models.ClubMember || mongoose.model("ClubMember", new mongoose.Schema({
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

const ClubTask = mongoose.models.ClubTask || mongoose.model("ClubTask", new mongoose.Schema({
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

const ClubMessage = mongoose.models.ClubMessage || mongoose.model("ClubMessage", new mongoose.Schema({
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

const ClubPoll = mongoose.models.ClubPoll || mongoose.model("ClubPoll", new mongoose.Schema({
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

const ClubChatFile = mongoose.models.ClubChatFile || mongoose.model("ClubChatFile", new mongoose.Schema({
  clubId: { type: String, required: true, index: true },
  name: { type: String, required: true },
  mimeType: { type: String, default: "application/octet-stream" },
  size: { type: Number, default: 0 },
  data: { type: Buffer, required: true },
  createdAt: String
}));

function generateReadableStudentPassword(clubId) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let suffix = "";
  for (let i = 0; i < 4; i++) suffix += chars[Math.floor(Math.random() * chars.length)];
  return (clubId || "CCW").slice(0, 3).toUpperCase() + "-" + suffix;
}

let _sampleSeeded = false;
let _seedPromise = null;
async function seedSampleMembersIfEmpty() {
  if (_sampleSeeded || mongoose.connection.readyState !== 1) return;
  if (_seedPromise) return _seedPromise;

  _seedPromise = (async () => {
    const samplePath = path.join(DATA_DIR, "sample_members.json");
    if (!fs.existsSync(samplePath)) {
      _sampleSeeded = true;
      return;
    }
    const sample = JSON.parse(fs.readFileSync(samplePath, "utf8"));
    const now = new Date().toISOString();
    const allClubIds = Array.from(new Set((sample.members || []).map(m => m.clubId.toLowerCase())));

    for (const cid of allClubIds) {
      const existingCount = await ClubMember.countDocuments({ clubId: cid });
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
          await ClubMember.insertMany(docs);
        }
      }

      const meta = resolveClubMeta(cid);
      if ((await ClubMessage.countDocuments({ clubId: cid })) === 0) {
        await ClubMessage.create({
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

      if ((await ClubTask.countDocuments({ clubId: cid })) === 0) {
        await ClubTask.create({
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
    _sampleSeeded = true;
    console.log("✅ Sample student IDs & individual passwords seeded (where empty)");
  })().catch(err => {
    console.warn("Sample member seed warning:", err.message);
  }).finally(() => {
    _seedPromise = null;
  });

  return _seedPromise;
}

// ─── Auth Middleware ──────────────────────────────────────────────────────────
function requireAuth(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Missing or invalid Authorization header" });
  }
  try {
    req.mentor = jwt.verify(header.slice(7), JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

function requireAdmin(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Missing or invalid Authorization header" });
  }
  try {
    const payload = jwt.verify(header.slice(7), JWT_SECRET);
    if (payload.role !== "admin") return res.status(403).json({ error: "Admin access required" });
    req.admin = payload;
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

function requireStudentAuth(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Missing or invalid Authorization header" });
  }
  try {
    const payload = jwt.verify(header.slice(7), JWT_SECRET);
    if (payload.role !== "student") return res.status(403).json({ error: "Student access required" });
    req.student = payload;
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

async function requireClubParticipant(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Missing or invalid Authorization header" });
  }
  try {
    const payload = jwt.verify(header.slice(7), JWT_SECRET);
    if (payload.role === "student") {
      await connectDB();
      const member = await ClubMember.findOne({
        clubId: payload.clubId.toLowerCase(),
        enrollmentNo: payload.enrollmentNo
      }).lean();
      if (!member || member.status === "revoked") {
        return res.status(403).json({ error: "Membership is inactive or revoked." });
      }
      const badge = member.role === "president"
        ? "President"
        : member.role === "vice_president"
          ? "Vice President"
          : "Member";
      req.participant = {
        kind: "student",
        clubId: payload.clubId.toLowerCase(),
        enrollmentNo: member.enrollmentNo,
        name: member.name || member.enrollmentNo,
        badge
      };
      return next();
    }
    if (payload.clubId) {
      req.participant = {
        kind: "mentor",
        clubId: payload.clubId.toLowerCase(),
        enrollmentNo: "MENTOR",
        name: payload.mentorName || "Club Mentor",
        badge: "Mentor"
      };
      return next();
    }
    return res.status(403).json({ error: "Club member or mentor access required." });
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

// ─── Multer Storage (Images Only - Multiple Support) ──────────────────────────
const storage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: {
    folder: (req, file) => `cambridge_clubs/${req.params.clubId}`,
    allowed_formats: ['jpg', 'png', 'jpeg', 'webp']
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB per image
  fileFilter(_req, file, cb) {
    if (file.mimetype.startsWith("image/")) {
      cb(null, true);
    } else {
      cb(new Error("Only image files (JPG, PNG, JPEG, WEBP) are allowed"));
    }
  }
});

// ─── Multer Storage for Chat File Transfers (Memory -> MongoDB so Vercel & local both work) ───
const chatFileUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 } // 15MB per file
});

// ─── Routes ──────────────────────────────────────────────────────────────────

// ─── Login Rate Limiter & Lockout (Anti-Brute Force Protection) ─────────────
const _loginAttempts = new Map(); // key: `ip:targetKey` -> { count, resetTime, lockUntil }
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes lockout
const WINDOW_DURATION_MS  = 15 * 60 * 1000; // 15 minutes sliding window

function checkLoginRateLimit(ip, targetKey) {
  const now = Date.now();
  const key = `${ip}:${targetKey}`;
  const record = _loginAttempts.get(key);

  if (record) {
    if (record.lockUntil && now < record.lockUntil) {
      const minutesLeft = Math.ceil((record.lockUntil - now) / 60000);
      const secondsLeft = Math.ceil((record.lockUntil - now) / 1000);
      return { isLocked: true, minutesLeft, secondsLeft, count: record.count };
    }
    if (now > record.resetTime && (!record.lockUntil || now >= record.lockUntil)) {
      _loginAttempts.delete(key);
    }
  }
  return { isLocked: false, count: record ? record.count : 0 };
}

async function recordFailedLogin(ip, targetKey) {
  const now = Date.now();
  const key = `${ip}:${targetKey}`;
  let record = _loginAttempts.get(key);

  if (!record || (record.resetTime && now > record.resetTime && (!record.lockUntil || now >= record.lockUntil))) {
    record = { count: 1, resetTime: now + WINDOW_DURATION_MS, lockUntil: 0 };
  } else {
    record.count += 1;
  }

  if (record.count >= MAX_FAILED_ATTEMPTS) {
    record.lockUntil = now + LOCKOUT_DURATION_MS;
    console.warn(`🔒 SECURITY LOCKOUT: ${key} locked out until ${new Date(record.lockUntil).toISOString()}`);
  }

  _loginAttempts.set(key, record);

  // Progressive tarpitting delay to slow down automated brute force (600ms per attempt up to 3s)
  const delayMs = Math.min(record.count * 600, 3000);
  await new Promise(resolve => setTimeout(resolve, delayMs));

  return record;
}

function clearFailedLogins(ip, targetKey) {
  const key = `${ip}:${targetKey}`;
  _loginAttempts.delete(key);
  // Also clear general targetKey lock if present
  for (const [k] of _loginAttempts.entries()) {
    if (k.endsWith(`:${targetKey}`)) _loginAttempts.delete(k);
  }
}

// POST /api/admin/login
app.post("/api/admin/login", async (req, res) => {
  const ip = req.ip || req.headers['x-forwarded-for'] || 'unknown';
  const targetKey = 'admin';
  const { password } = req.body;
  const dummyHash = "$2a$10$e8wJ6QeP.1k8.ZqQ4oJ3.eXmU8hZ4V5C5E5e5e5e5e5e5e5e5e5e";

  let isValid = false;
  if (password && typeof password === "string") {
    isValid = bcrypt.compareSync(password, ADMIN_CREDS.passwordHash);
  } else {
    bcrypt.compareSync("dummy", dummyHash);
  }

  if (isValid) {
    clearFailedLogins(ip, targetKey);
    const token = jwt.sign({ role: "admin", username: ADMIN_CREDS.username }, JWT_SECRET, { expiresIn: "8h" });
    return res.json({ token });
  }

  // Password was incorrect: record failed attempt & enforce rate limit / lockout response
  const failedRecord = await recordFailedLogin(ip, targetKey);
  const lockout = checkLoginRateLimit(ip, targetKey);

  if (lockout.isLocked || failedRecord.count >= MAX_FAILED_ATTEMPTS) {
    const secondsLeft = lockout.secondsLeft || 900;
    const minutesLeft = lockout.minutesLeft || 15;
    res.setHeader('Retry-After', secondsLeft);
    return res.status(429).json({
      error: `Too many failed login attempts. Account locked out for ${minutesLeft} minute${minutesLeft > 1 ? 's' : ''}.`
    });
  }

  const attemptsLeft = Math.max(0, MAX_FAILED_ATTEMPTS - failedRecord.count);
  return res.status(401).json({
    error: `Invalid admin password. (${attemptsLeft} attempt${attemptsLeft !== 1 ? 's' : ''} remaining before temporary lockout)`
  });
});

// POST /api/admin/unlock-accounts
app.post("/api/admin/unlock-accounts", requireAdmin, (req, res) => {
  _loginAttempts.clear();
  res.json({ message: "All account lockouts have been reset successfully." });
});

// ─── File-backed /tmp persistence for Serverless & DB Fallback ───────────────
const TMP_FILE = path.join("/tmp", "cambridge_clubs_activities.json");

function getPersistedActivities() {
  try {
    if (fs.existsSync(TMP_FILE)) {
      const data = fs.readFileSync(TMP_FILE, "utf8");
      const parsed = JSON.parse(data);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch (err) {
    console.warn("Failed reading /tmp activities file:", err.message);
  }
  return JSON.parse(JSON.stringify(LOCAL_ACTIVITIES));
}

function savePersistedActivities(activities) {
  try {
    fs.writeFileSync(TMP_FILE, JSON.stringify(activities, null, 2), "utf8");
  } catch (err) {
    console.warn("Failed writing /tmp activities file:", err.message);
  }
}

// Global in-memory reference initialized with persisted activities
let STORE = getPersistedActivities();

// GET /api/admin/pending
app.get("/api/admin/pending", requireAdmin, async (_req, res) => {
  STORE = getPersistedActivities();
  let dbPending = [];
  try {
    await connectDB();
    if (mongoose.connection.readyState === 1) {
      dbPending = await Activity.find({ $or: [{ approved: false }, { deleteRequested: true }] }).sort({ _id: -1 });
    }
  } catch (err) {
    console.warn("Failed to fetch pending from DB:", err.message);
  }

  const dbIds = new Set(dbPending.map(p => p.id));
  const memPending = STORE.filter(a => (!a.approved || a.deleteRequested) && !dbIds.has(a.id));
  const allPending = [
    ...dbPending.map(p => p.toObject ? p.toObject() : p),
    ...memPending
  ].sort((a, b) => new Date(b.uploadedAt || 0) - new Date(a.uploadedAt || 0));

  res.json(allPending);
});

// POST /api/admin/approve/:id
app.post("/api/admin/approve/:id", requireAdmin, async (req, res) => {
  const { id } = req.params;
  const now = new Date().toISOString();
  STORE = getPersistedActivities();

  let memItem = STORE.find(a => a.id === id);
  if (memItem) {
    memItem.approved = true;
    memItem.approvedAt = now;
  } else {
    // If not found in current cold-start instance, use payload passed from Admin frontend!
    const bodyAct = req.body?.activity;
    if (bodyAct && (bodyAct.id === id || bodyAct.title)) {
      memItem = {
        ...bodyAct,
        id: bodyAct.id || id,
        approved: true,
        approvedAt: now
      };
      STORE.unshift(memItem);
    }
  }

  if (memItem) {
    savePersistedActivities(STORE);
    invalidateCache(memItem.clubId);
  }

  let dbAct = null;
  try {
    await connectDB();
    if (mongoose.connection.readyState === 1) {
      dbAct = await Activity.findOneAndUpdate(
        { id }, 
        { approved: true, approvedAt: now }, 
        { new: true }
      );
      if (dbAct) invalidateCache(dbAct.clubId);
    }
  } catch (err) {
    console.warn("DB approve warning:", err.message);
  }

  if (!memItem && !dbAct) return res.status(404).json({ error: "Activity not found" });

  res.json({ message: "Approved", activity: dbAct || memItem });
});

// DELETE /api/admin/reject/:id
app.delete("/api/admin/reject/:id", requireAdmin, async (req, res) => {
  const { id } = req.params;
  STORE = getPersistedActivities();

  const idx = STORE.findIndex(a => a.id === id);
  let removedMem = null;
  if (idx !== -1) {
    removedMem = STORE.splice(idx, 1)[0];
    savePersistedActivities(STORE);
    invalidateCache(removedMem.clubId);
  }

  let removedDb = null;
  try {
    await connectDB();
    if (mongoose.connection.readyState === 1) {
      removedDb = await Activity.findOneAndDelete({ id });
      if (removedDb) invalidateCache(removedDb.clubId);
    }
  } catch (err) {
    console.warn("DB reject warning:", err.message);
  }

  if (!removedMem && !removedDb) {
    // Graceful response for serverless cold starts
    return res.json({ message: "Rejected and deleted", id });
  }

  res.json({ message: "Rejected and deleted", id });
});

// POST /api/admin/cancel-delete/:id
app.post("/api/admin/cancel-delete/:id", requireAdmin, async (req, res) => {
  const { id } = req.params;
  STORE = getPersistedActivities();

  let memItem = STORE.find(a => a.id === id);
  if (memItem) {
    memItem.deleteRequested = false;
    delete memItem.deleteRequestedAt;
    savePersistedActivities(STORE);
    invalidateCache(memItem.clubId);
  }

  try {
    await connectDB();
    if (mongoose.connection.readyState === 1) {
      await Activity.findOneAndUpdate({ id }, { $set: { deleteRequested: false }, $unset: { deleteRequestedAt: 1 } });
    }
  } catch (err) {
    console.warn("DB cancel delete error:", err.message);
  }

  res.json({ message: "Deletion request rejected, activity preserved", id });
});

// POST /api/auth/login
app.post("/api/auth/login", async (req, res) => {
  const ip = req.ip || req.headers['x-forwarded-for'] || 'unknown';
  const { clubId, password } = req.body;
  if (!clubId || !password) {
    return res.status(400).json({ error: "clubId and password are required" });
  }

  const normalizedClubId = clubId.toLowerCase();
  const targetKey = `mentor:${normalizedClubId}`;

  const mentors = getMentorsList();
  const mentor = mentors.find(m => m.clubId.toLowerCase() === normalizedClubId);
  const dummyHash = "$2a$10$e8wJ6QeP.1k8.ZqQ4oJ3.eXmU8hZ4V5C5E5e5e5e5e5e5e5e5e5e";

  let isValid = false;
  if (mentor && password && typeof password === "string") {
    isValid = bcrypt.compareSync(password, mentor.passwordHash);
  } else {
    bcrypt.compareSync("dummy", dummyHash);
  }

  if (isValid) {
    clearFailedLogins(ip, targetKey);
    const token = jwt.sign(
      { clubId: mentor.clubId, mentorName: mentor.mentorName, clubName: mentor.name },
      JWT_SECRET,
      { expiresIn: "8h" }
    );
    return res.json({ token, clubId: mentor.clubId, clubName: mentor.name, mentorName: mentor.mentorName });
  }

  // Password was incorrect: record failed attempt & enforce rate limit / lockout response
  const failedRecord = await recordFailedLogin(ip, targetKey);
  const lockout = checkLoginRateLimit(ip, targetKey);

  if (lockout.isLocked || failedRecord.count >= MAX_FAILED_ATTEMPTS) {
    const secondsLeft = lockout.secondsLeft || 900;
    const minutesLeft = lockout.minutesLeft || 15;
    res.setHeader('Retry-After', secondsLeft);
    return res.status(429).json({
      error: `Too many failed login attempts. Account locked out for ${minutesLeft} minute${minutesLeft > 1 ? 's' : ''}.`
    });
  }

  const attemptsLeft = Math.max(0, MAX_FAILED_ATTEMPTS - failedRecord.count);
  return res.status(401).json({
    error: `Invalid club or password. (${attemptsLeft} attempt${attemptsLeft !== 1 ? 's' : ''} remaining before temporary lockout)`
  });
});

const GROQ_API_KEY = process.env.GROQ_API_KEY || "";
const Groq = require("groq-sdk");
const groq = new Groq({ apiKey: GROQ_API_KEY });

// Helper for detecting club recommendation in response
const CLUB_NAMES_LIST = ['robotics','science','technocrates','technogrades','eco','teded','ted ed','theatre','theater','drama','cookery','literary'];
const EXPLICIT_RECOMMEND_PHRASES = [
  'i recommend',
  'my recommendation',
  'top recommendation',
  'strongly recommend',
  'would recommend',
  'highly recommend',
  'perfect club for you',
  'ideal club for you',
  'best club for you',
  'club for you is',
  'you should join the',
  'i suggest you join',
  'the right club for you is',
  'greatest fit for you is'
];

function isRecommendationText(text) {
  if (!text) return false;
  const t = text.toLowerCase();
  const hasClub = CLUB_NAMES_LIST.some(c => t.includes(c));
  const hasExplicitPhrase = EXPLICIT_RECOMMEND_PHRASES.some(p => t.includes(p));
  return hasClub && hasExplicitPhrase;
}

// POST /api/chat — Chatbot endpoint
app.post("/api/chat", chatRateLimit, async (req, res) => {
  const { message, history } = req.body;
  if (!message) return res.status(400).json({ error: "Message is required" });
  if (!GROQ_API_KEY || GROQ_API_KEY === "") {
    return res.json({ response: "I'm in 'Demo Mode' (No Groq API key found). Use Groq for lightning speed and smart recommendations!" });
  }

  try {
    // 1. Strict English Language Enforcement (Script + Non-English rejection)
    const nonEnglishScriptRegex = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\u0900-\u097F\u0980-\u09FF\u0A00-\u0A7F\u0A80-\u0AFF\u0B00-\u0B7F\u0B80-\u0BFF\u0C00-\u0C7F\u0C80-\u0CFF\u0D00-\u0D7F\u0E00-\u0E7F\u1000-\u109F\u1100-\u11FF\u3040-\u309F\u30A0-\u30FF\u3130-\u318F\u4E00-\u9FFF\uAC00-\uD7AF\u0400-\u04FF]/;
    if (nonEnglishScriptRegex.test(message)) {
      return res.json({
        response: "I can only understand and respond in English! Please write your message in English. 🌐",
        isFinal: false
      });
    }

    const turnCount = Math.floor((history || []).length / 2) + 1;

    // 2. Check if recommendation was already provided in past turns (only after turn 1)
    if (turnCount > 1) {
      const alreadyRecommended = (history || []).some(h => h.role === 'assistant' && isRecommendationText(h.content));
      if (alreadyRecommended) {
        return res.json({
          response: "This chat session has ended because a club recommendation was already provided! Please explore the club pages above to join.",
          isFinal: true
        });
      }
    }

    const inappropriateKeywords = [
      "porn", "sex", "naked", "xxx", "fuck", "dick", "pussy", "nude", "hentai", "dih", "dihh",
      "shit", "bitch", "asshole", "bastard", "slut", "whore", "cunt", "faggot", "nigger", "nigga",
      "cock", "boobs", "tits", "vagina", "penis", "cum", "jerk", "wank", "rape", "blowjob", "handjob",
      "horny", "milf", "thot", "simp", "incel", "masturbate", "orgasm", "kink", "fetish", "smut",
      "erotica", "stripper", "prostitute", "bukkake", "douche", "twat", "chode", "schlong", "pecker",
      "motherfucker", "fucker", "shitty", "bullshit", "dumbass", "jackass", "fag", "dyke", "tranny",
      "retard", "skank", "hoe", "hooker", "clit", "anal", "dildo", "vibrator", "scrotum", "testicles",
      "ballsack", "nutting", "cameltoe", "shat", "crap", "piss", "wanker", "arsehole", "prick",
      "snatch", "coochie", "cooter", "kys", "suicide", "hitler", "nazi", "terrorist", "bomb",
      "bhenchod", "madarchod", "chutiya", "bhosdike", "randi", "gandu", "kamina", "saala", "harami", "muthi",
      "shag", "whoring", "pedophile", "pedo", "incest", "stepmom", "stepdad", "stepbro", "stepsis",
      "dickhead", "fucking", "fucks", "shithead", "shitting", "bitching", "assholes", "cunts", "sluts",
      "nudes", "nudez", "nudity", "booty", "ass", "arses", "arse", "boob", "titties", "titty", "foreskin",
      "smegma", "queer", "homo", "lesbo", "shite", "shitebag", "wankstain", "jerkoff", "toss", "tossing",
      "deepthroat", "gangbang", "threesome", "orgy", "squirt", "scat", "golden shower", "gooning"
    ];
    const lowerMessage = message.toLowerCase();
    if (inappropriateKeywords.some(word => lowerMessage.includes(word))) {
      return res.json({ response: "I'm sorry, I cannot respond to that. Please keep our conversation school-appropriate and focused on finding a club!" });
    }

    const isFinalRecommendation = turnCount >= 4;

    const systemInstruction = `You are the "Cambridge Clubs Bot". 
Role: Help students find ONE official club from this list: Robotics, Science, Eco, TedEd, Theatre, Cookery, Literary.

STRICT LANGUAGE RULE:
- You MUST ONLY communicate in English.
- If the user types in any language other than English (including Hindi, Spanish, French, German, Hinglish, or any other language), do NOT answer their question or recommend a club. Instead, respond ONLY with: "I can only understand and respond in English. Please ask your question in English!"

Phase Control:
- Turn 1: Ask a broad question to understand their area of interest.
- Turn 2: Ask a targeted follow-up.
- Turn 3: Ask ONE more narrowing question.
- Turn 4: RECOMMEND EXACTLY ONE CLUB. Never ask another question after recommending.

RECOMMENDATION RULE & MANDATORY REASONING FORMAT:
- When recommending a club, state the club clearly in bold (e.g. "**I recommend Science!**").
- You MUST ALWAYS provide a detailed, enthusiastic 2-3 sentence explanation of WHY this club is the ideal match for the student based on their specific interests, hobbies, and answers. NEVER output just the club name alone without explaining the reasons!
- STOP after giving the recommendation and reason. Do NOT ask any follow-up questions.

Rules:
- Keep the conversation friendly, interactive, and human.
- Never ask the user to 'propose' or 'create' a club.
- Use explicit mapping: Hardware/Robots -> Robotics; Science/Discovery -> Science; Environment/Gardening -> Eco; Public Speaking/Ideas -> TedEd; Acting/Drama -> Theatre; Cooking/Food -> Cookery; Writing/Reading -> Literary.
- CURRENT TURN: ${turnCount}/4. ${isFinalRecommendation ? "MUST RECOMMEND EXACTLY ONE CLUB NOW WITH A DETAILED REASON AND STOP." : ""}`;

    const groqHistory = (history || []).map(h => ({
      role: h.role === "assistant" ? "assistant" : "user",
      content: h.content,
    }));

    // Prioritize active & ultrafast Groq models
    const GROQ_MODELS = [
      "qwen/qwen3.8-27b",
      "openai/gpt-oss-120b",
      "openai/gpt-oss-20b",
      "canopylabs/orpheus-v1-english"
    ];

    let content = null;
    let lastError = null;

    for (const model of GROQ_MODELS) {
      try {
        const completion = await Promise.race([
          groq.chat.completions.create({
            messages: [
              { role: "system", content: systemInstruction },
              ...groqHistory,
              { role: "user", content: message }
            ],
            model,
            temperature: 0.7,
            max_tokens: 300,
            top_p: 1,
          }),
          new Promise((_, reject) => setTimeout(() => reject(new Error("Model request timeout")), 5000))
        ]);

        if (completion?.choices?.[0]?.message?.content) {
          content = completion.choices[0].message.content;
          break;
        }
      } catch (err) {
        lastError = err;
        console.warn(`Groq model '${model}' failed:`, err.message);
      }
    }

    if (content) {
      const isRec = isRecommendationText(content) || isFinalRecommendation;
      return res.json({ response: content, isFinal: isRec });
    }

    throw lastError || new Error("All Groq models failed");
  } catch (error) {
    console.error("Groq API Error details:", error);

    const isRateLimit = error?.status === 429 || error?.statusCode === 429 ||
                        (error?.message || "").toLowerCase().includes("rate limit");
    if (isRateLimit) {
      return res.json({
        response: "The chatbot is a little busy right now — lots of people exploring clubs at once! 😊 Give it 30 seconds and try again, or just browse the club pages directly above."
      });
    }

    const errMsg = error.message || "Unknown error";
    res.status(500).json({ error: `The Groq bot is having a high-speed nap (Reason: ${errMsg}). Please try again soon!` });
  }
});

const LEGACY_UPLOADS_MAP = {
  "/uploads/cybersonic/ai_chatbot.png": "https://res.cloudinary.com/dynno0f9q/image/upload/v1775085309/cambridge_clubs/cybersonic/onrgs2czacfmntx5f0jg.jpg",
  "/uploads/cybersonic/gen_ai_presentation.png": "https://res.cloudinary.com/dynno0f9q/image/upload/v1775085308/cambridge_clubs/cybersonic/fuu5stzeidvgrdafk9ev.jpg",
  "/uploads/cybersonic/python_screensaver.png": "https://res.cloudinary.com/dynno0f9q/image/upload/v1775085307/cambridge_clubs/cybersonic/kvgxoj6qnukyxkcfaxt8.jpg",
  "/uploads/finance/stock_market.jpg": "https://res.cloudinary.com/dynno0f9q/image/upload/v1775085313/cambridge_clubs/finance/syvim5ws7csz5umfdmu6.jpg",
  "/uploads/finance/personal_budgeting.jpg": "https://res.cloudinary.com/dynno0f9q/image/upload/v1775085314/cambridge_clubs/finance/att2vuwgu4ip6h0e08pw.jpg",
  "/uploads/finance/crypto_presentation.jpg": "https://res.cloudinary.com/dynno0f9q/image/upload/v1775085315/cambridge_clubs/finance/voiwgmsqj3dkw6vqqn3n.jpg",
  "/uploads/debate/roundtable_discussion.jpg": "https://res.cloudinary.com/dynno0f9q/image/upload/v1775085317/cambridge_clubs/debate/osrtyq140qmq2kvqxqa3.jpg",
  "/uploads/debate/script_writing.jpg": "https://res.cloudinary.com/dynno0f9q/image/upload/v1775085318/cambridge_clubs/debate/k7vbddutkw5lgbkshciy.jpg",
  "/uploads/debate/formal_debate.jpg": "https://res.cloudinary.com/dynno0f9q/image/upload/v1775085316/cambridge_clubs/debate/zjdqrtya80ghmidhjfpz.jpg",
  "/uploads/quizzaders/world_map.jpg": "https://res.cloudinary.com/dynno0f9q/image/upload/v1775085312/cambridge_clubs/quizzaders/zro9htf6fuuqdsqubag3.jpg",
  "/uploads/quizzaders/indian_heritage.jpg": "https://res.cloudinary.com/dynno0f9q/image/upload/v1775085311/cambridge_clubs/quizzaders/m1tbkyv86xfsasagxyoh.jpg",
  "/uploads/quizzaders/quiz_competition.jpg": "https://res.cloudinary.com/dynno0f9q/image/upload/v1775085310/cambridge_clubs/quizzaders/ygs7ijjmfqexd64e6vpn.jpg"
};

// GET /api/activities/:clubId — public or mentor full list (with 60-second cache & fallback)
app.get("/api/activities/:clubId", async (req, res) => {
  const rawClubId = (req.params.clubId || "").toLowerCase();
  const showAll = req.query.all === "true" || req.query.includePending === "true";

  let normalizedId = rawClubId;
  if (rawClubId === "drama") normalizedId = "theatre";
  if (rawClubId === "technogrades" || rawClubId === "science") normalizedId = "technocrates";

  if (!showAll) {
    const cached = getCached(normalizedId);
    if (cached && cached.length > 0) {
      res.setHeader("X-Cache", "HIT");
      return res.json(cached);
    }
  }

  let dbActivities = [];
  try {
    await connectDB();
    if (mongoose.connection.readyState === 1) {
      const query = { clubId: { $regex: new RegExp(`^${normalizedId}$`, 'i') } };
      if (!showAll) query.approved = true;
      dbActivities = await Activity.find(query).sort({ _id: -1 });
    }
  } catch (err) {
    console.warn("MongoDB fetch error, falling back to STORE:", err.message);
  }

  const memActivities = STORE.filter(a => {
    const clubMatch = (a.clubId || "").toLowerCase() === normalizedId || (a.clubId || "").toLowerCase() === rawClubId;
    return clubMatch && (showAll || a.approved);
  });

  const dbIds = new Set(dbActivities.map(a => a.id));
  const mergedRaw = [
    ...dbActivities.map(a => a.toObject ? a.toObject() : a),
    ...memActivities.filter(a => !dbIds.has(a.id))
  ];

  const seenTitles = new Set();
  const cleanList = [];

  for (const act of mergedRaw) {
    const item = { ...act };
    if (item.img && LEGACY_UPLOADS_MAP[item.img]) {
      item.img = LEGACY_UPLOADS_MAP[item.img];
    } else if (item.img && item.img.startsWith("/uploads/")) {
      const match = STORE.find(l => (l.title === item.title || l.desc === item.desc) && l.img && l.img.startsWith("http"));
      if (match) {
        item.img = match.img;
      } else {
        const fallback = STORE.find(l => (l.clubId || "").toLowerCase() === normalizedId && l.img && l.img.startsWith("http"));
        if (fallback) item.img = fallback.img;
      }
    }

    if (item.img && !item.img.startsWith("/uploads/")) {
      const key = `${(item.title || "").toLowerCase()}-${item.id || ""}`;
      if (!seenTitles.has(key)) {
        seenTitles.add(key);
        cleanList.push(item);
      }
    }
  }

  const finalActivities = cleanList.length > 0 ? cleanList : memActivities;

  if (!showAll) setCache(normalizedId, finalActivities);
  res.setHeader("X-Cache", showAll ? "BYPASS" : "MISS");
  res.json(finalActivities);
});

// POST /api/upload/:clubId — protected (supports single or multiple image uploads)
app.post("/api/upload/:clubId", requireAuth, (req, res, next) => {
  const { clubId } = req.params;
  const reqClub = (req.mentor.clubId || "").toLowerCase();
  if (reqClub !== clubId.toLowerCase()) return res.status(403).json({ error: "You can only upload photos to your own club" });
  
  upload.any()(req, res, async err => {
    if (err) {
      console.error("Upload processing error:", err.message);
      return res.status(400).json({ error: err.message || "Failed to process image uploads" });
    }
    const files = req.files || [];
    if (!files || files.length === 0) return res.status(400).json({ error: "No image files provided" });
    const { title, date, tag, desc } = req.body;
    if (!title) return res.status(400).json({ error: "title is required" });

    const imgUrls = files.map(f => f.path);

    const activityObj = {
      id:       uuidv4(),
      clubId:   clubId.toLowerCase(),
      img:      imgUrls[0], // primary thumbnail for single-image backwards compatibility
      images:   imgUrls,    // array of all uploaded images for this activity
      title:    title.trim(),
      date:     (date || new Date().toISOString().split("T")[0]).trim(),
      tag:      (tag  || "Activity").trim(),
      desc:     (desc || "").trim(),
      approved: false, // goes to admin approval queue
      uploadedAt: new Date().toISOString()
    };

    // Store in-memory and in file persistence immediately so it never vanishes!
    STORE = getPersistedActivities();
    STORE.unshift(activityObj);
    savePersistedActivities(STORE);
    invalidateCache(clubId.toLowerCase());

    // Also persist to MongoDB Atlas if connected
    try {
      await connectDB();
      if (mongoose.connection.readyState === 1) {
        const activity = new Activity(activityObj);
        await activity.save();
      }
    } catch (dbErr) {
      console.warn("MongoDB save error (stored in memory fallback):", dbErr.message);
    }

    res.status(201).json(activityObj);
  });
});

// DELETE /api/activities/:clubId/:id — protected (Submits deletion request for admin approval)
app.delete("/api/activities/:clubId/:id", requireAuth, async (req, res) => {
  const { clubId, id } = req.params;
  if (req.mentor.clubId.toLowerCase() !== clubId.toLowerCase()) {
    return res.status(403).json({ error: "You can only delete activities from your own club" });
  }

  STORE = getPersistedActivities();
  const memItem = STORE.find(a => a.id === id);
  if (memItem) {
    memItem.deleteRequested = true;
    memItem.deleteRequestedAt = new Date().toISOString();
    savePersistedActivities(STORE);
    invalidateCache(clubId.toLowerCase());
  }

  try {
    await connectDB();
    if (mongoose.connection.readyState === 1) {
      await Activity.findOneAndUpdate({ id }, { 
        $set: { 
          deleteRequested: true, 
          deleteRequestedAt: new Date().toISOString() 
        } 
      });
      invalidateCache(clubId.toLowerCase());
    }
  } catch (dbErr) {
    console.warn("DB delete request warning:", dbErr.message);
  }

  if (!memItem) return res.status(404).json({ error: "Activity not found" });

  res.json({ message: "Deletion request submitted. Pending admin approval.", deleteRequested: true, id });
});

// ─── Club & Mentor Data Helpers (with Serverless /tmp & DB fallback) ─────────
const TMP_MENTORS_FILE = path.join("/tmp", "cambridge_clubs_mentors.json");
const TMP_CLUBS_FILE = path.join("/tmp", "cambridge_clubs_config.json");

function getMentorsList() {
  try {
    if (fs.existsSync(TMP_MENTORS_FILE)) {
      const data = JSON.parse(fs.readFileSync(TMP_MENTORS_FILE, "utf8"));
      if (Array.isArray(data) && data.length > 0) return data;
    }
  } catch (e) {}
  try {
    const raw = fs.readFileSync(path.join(DATA_DIR, "mentors.json"), "utf8");
    return JSON.parse(raw);
  } catch (e) {
    return Array.isArray(MENTORS) ? JSON.parse(JSON.stringify(MENTORS)) : [];
  }
}

function saveMentorsList(data) {
  try {
    fs.writeFileSync(path.join(DATA_DIR, "mentors.json"), JSON.stringify(data, null, 2), "utf8");
  } catch (e) {
    console.warn("Could not write mentors.json to DATA_DIR (read-only filesystem on Vercel):", e.message);
  }
  try {
    fs.writeFileSync(TMP_MENTORS_FILE, JSON.stringify(data, null, 2), "utf8");
  } catch (e) {}
}

function getClubsList() {
  try {
    if (fs.existsSync(TMP_CLUBS_FILE)) {
      const data = JSON.parse(fs.readFileSync(TMP_CLUBS_FILE, "utf8"));
      if (Array.isArray(data) && data.length > 0) return data;
    }
  } catch (e) {}
  try {
    const clubsConfigPath = path.join(DATA_DIR, "clubs.json");
    if (fs.existsSync(clubsConfigPath)) {
      const raw = fs.readFileSync(clubsConfigPath, "utf8");
      return JSON.parse(raw);
    }
  } catch (e) {}
  return [];
}

function saveClubsList(data) {
  try {
    fs.writeFileSync(path.join(DATA_DIR, "clubs.json"), JSON.stringify(data, null, 2), "utf8");
  } catch (e) {
    console.warn("Could not write clubs.json to DATA_DIR (read-only filesystem on Vercel):", e.message);
  }
  try {
    fs.writeFileSync(TMP_CLUBS_FILE, JSON.stringify(data, null, 2), "utf8");
  } catch (e) {}
}

// ─── Public Clubs API ──────────────────────────────────────────────────────────

// GET /api/clubs — public list of all clubs for homepage and nav
app.get("/api/clubs", (_req, res) => {
  try {
    const mentors = getMentorsList();
    let clubs = getClubsList();

    // Ensure all mentors exist in clubs list
    const mentorsMap = new Map(mentors.map(m => [m.clubId.toLowerCase(), m]));
    
    // Merge mentorName and format
    const result = clubs.map((c, i) => {
      const m = mentorsMap.get((c.clubId || "").toLowerCase()) || {};
      return {
        ...c,
        mentorName: c.mentorName || m.mentorName || "",
        order: c.order !== undefined ? c.order : (i + 1)
      };
    }).sort((a, b) => (a.order || 99) - (b.order || 99));

    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/clubs/:clubId — public single club info
app.get("/api/clubs/:clubId", (req, res) => {
  try {
    const rawId = (req.params.clubId || "").toLowerCase();
    let targetId = rawId;
    if (rawId === "drama") targetId = "theatre";
    if (rawId === "technogrades") targetId = "technocrates";

    const clubs = getClubsList();
    const mentors = getMentorsList();
    const club = clubs.find(c => (c.clubId || "").toLowerCase() === targetId || (c.clubId || "").toLowerCase() === rawId);
    
    if (!club) {
      return res.status(404).json({ error: "Club not found" });
    }

    const mentor = mentors.find(m => (m.clubId || "").toLowerCase() === targetId || (m.clubId || "").toLowerCase() === rawId);
    res.json({
      ...club,
      mentorName: club.mentorName || (mentor ? mentor.mentorName : "")
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Admin: Clubs Management ───────────────────────────────────────────────────

// GET /api/admin/clubs — list all clubs with mentor info for Admin Portal
app.get("/api/admin/clubs", requireAdmin, (req, res) => {
  try {
    const mentors = getMentorsList();
    let clubs = getClubsList();

    // Map by clubId
    const clubsMap = new Map(clubs.map(c => [(c.clubId || "").toLowerCase(), c]));
    const mentorsMap = new Map(mentors.map(m => [(m.clubId || "").toLowerCase(), m]));

    // Union of clubIds
    const allIds = new Set([...clubsMap.keys(), ...mentorsMap.keys()]);
    const merged = Array.from(allIds).map(id => {
      const c = clubsMap.get(id) || {};
      const m = mentorsMap.get(id) || {};
      return {
        clubId: c.clubId || m.clubId || id,
        name: c.name || m.name || id,
        formattedName: c.formattedName || c.name || m.name || id,
        category: c.category || "General",
        desc: c.desc || "",
        color: c.color || "#5A390C",
        bg: c.bg || "rgba(90,57,12,0.1)",
        border: c.border || "rgba(90,57,12,0.2)",
        img: c.img || "images/favicon.jpg",
        link: c.link || "",
        joinLink: c.joinLink || "",
        mentorName: c.mentorName || m.mentorName || "",
        day: c.day || "",
        timings: c.timings || "",
        grades: c.grades || "",
        order: c.order || 99
      };
    }).sort((a, b) => (a.order || 99) - (b.order || 99));

    res.json(merged);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/clubs — add a new club
app.post("/api/admin/clubs", requireAdmin, (req, res) => {
  try {
    const { clubId, name, formattedName, mentorName, password, category, desc, color, link, joinLink, timings, grades, day, img } = req.body;
    if (!clubId || !name) return res.status(400).json({ error: "clubId and name are required" });

    const cleanId = clubId.toLowerCase().trim().replace(/[^a-z0-9_-]/g, "");
    const mentors = getMentorsList();
    let clubs = getClubsList();

    if (clubs.find(c => (c.clubId || "").toLowerCase() === cleanId) || mentors.find(m => (m.clubId || "").toLowerCase() === cleanId)) {
      return res.status(409).json({ error: "A club with this ID already exists" });
    }

    const passwordHash = password ? bcrypt.hashSync(password, 10) : bcrypt.hashSync("changeme123", 10);
    const newMentor = {
      clubId: cleanId,
      name: name.trim(),
      mentorName: (mentorName || "").trim(),
      passwordHash
    };
    mentors.push(newMentor);
    saveMentorsList(mentors);

    const clubColor = color || "#5A390C";
    const newClub = {
      clubId: cleanId,
      name: name.trim(),
      formattedName: formattedName || name.trim(),
      category: category || "General",
      desc: (desc || "").trim(),
      color: clubColor,
      bg: `${clubColor}1a`,
      border: `${clubColor}33`,
      img: img || "images/favicon.jpg",
      link: link || `${cleanId}/${cleanId}.html`,
      joinLink: (joinLink || "").trim(),
      mentorName: (mentorName || "").trim(),
      timings: (timings || "").trim(),
      grades: (grades || "").trim(),
      day: (day || "").trim(),
      order: clubs.length + 1
    };

    clubs.push(newClub);
    saveClubsList(clubs);

    res.status(201).json({ message: "Club created successfully", club: newClub });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/admin/clubs/:clubId — update any details about a club
app.put("/api/admin/clubs/:clubId", requireAdmin, (req, res) => {
  try {
    const { clubId } = req.params;
    const cleanId = clubId.toLowerCase().trim();
    const { name, formattedName, mentorName, password, category, desc, color, link, joinLink, timings, grades, day, img, order } = req.body;

    const mentors = getMentorsList();
    const mentorIdx = mentors.findIndex(m => (m.clubId || "").toLowerCase() === cleanId);

    if (mentorIdx !== -1) {
      if (name) mentors[mentorIdx].name = name.trim();
      if (mentorName !== undefined) mentors[mentorIdx].mentorName = mentorName.trim();
      if (password && password.trim()) {
        mentors[mentorIdx].passwordHash = bcrypt.hashSync(password.trim(), 10);
      }
      saveMentorsList(mentors);
    } else if (password && password.trim()) {
      mentors.push({
        clubId: cleanId,
        name: name || cleanId,
        mentorName: mentorName || "",
        passwordHash: bcrypt.hashSync(password.trim(), 10)
      });
      saveMentorsList(mentors);
    }

    let clubs = getClubsList();
    let clubIdx = clubs.findIndex(c => (c.clubId || "").toLowerCase() === cleanId);

    const clubColor = color || (clubIdx !== -1 ? clubs[clubIdx].color : "#5A390C");
    const updatedClub = {
      ...(clubIdx !== -1 ? clubs[clubIdx] : {}),
      clubId: cleanId,
      name: name !== undefined ? name.trim() : (clubs[clubIdx] ? clubs[clubIdx].name : cleanId),
      formattedName: formattedName !== undefined ? formattedName : (name || (clubs[clubIdx] ? clubs[clubIdx].name : cleanId)),
      category: category !== undefined ? category : (clubs[clubIdx] ? clubs[clubIdx].category : "General"),
      desc: desc !== undefined ? desc.trim() : (clubs[clubIdx] ? clubs[clubIdx].desc : ""),
      color: clubColor,
      bg: `${clubColor}1a`,
      border: `${clubColor}33`,
      img: img !== undefined ? img : (clubs[clubIdx] ? clubs[clubIdx].img : "images/favicon.jpg"),
      link: link !== undefined ? link.trim() : (clubs[clubIdx] ? clubs[clubIdx].link : ""),
      joinLink: joinLink !== undefined ? joinLink.trim() : (clubs[clubIdx] ? clubs[clubIdx].joinLink : ""),
      mentorName: mentorName !== undefined ? mentorName.trim() : (clubs[clubIdx] ? clubs[clubIdx].mentorName : ""),
      timings: timings !== undefined ? timings.trim() : (clubs[clubIdx] ? clubs[clubIdx].timings : ""),
      grades: grades !== undefined ? grades.trim() : (clubs[clubIdx] ? clubs[clubIdx].grades : ""),
      day: day !== undefined ? day.trim() : (clubs[clubIdx] ? clubs[clubIdx].day : ""),
      order: order !== undefined ? Number(order) : (clubs[clubIdx] ? clubs[clubIdx].order : 99)
    };

    if (clubIdx !== -1) {
      clubs[clubIdx] = updatedClub;
    } else {
      clubs.push(updatedClub);
    }
    saveClubsList(clubs);

    res.json({ message: "Club updated successfully", club: updatedClub });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/admin/clubs/:clubId — remove a club from website
app.delete("/api/admin/clubs/:clubId", requireAdmin, (req, res) => {
  try {
    const { clubId } = req.params;
    const cleanId = clubId.toLowerCase().trim();

    let mentors = getMentorsList();
    const mentorIdx = mentors.findIndex(m => (m.clubId || "").toLowerCase() === cleanId);
    if (mentorIdx !== -1) {
      mentors.splice(mentorIdx, 1);
      saveMentorsList(mentors);
    }

    let clubs = getClubsList();
    const clubIdx = clubs.findIndex(c => (c.clubId || "").toLowerCase() === cleanId);
    if (clubIdx !== -1) {
      clubs.splice(clubIdx, 1);
      saveClubsList(clubs);
    }

    res.json({ message: "Club removed from website successfully", clubId: cleanId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Student Auth & Mentor Member Roster Endpoints ────────────────────────────

function normalizeEnrollmentNo(raw) {
  if (!raw || typeof raw !== "string") return "";
  return raw.trim().toUpperCase().replace(/[^A-Z0-9\-\/]/g, "");
}

function resolveClubMeta(clubId) {
  const clean = (clubId || "").toLowerCase().trim();
  const clubs = getClubsList();
  const mentors = getMentorsList();
  const c = clubs.find(x => (x.clubId || "").toLowerCase() === clean) || {};
  const m = mentors.find(x => (x.clubId || "").toLowerCase() === clean) || {};
  return {
    clubId: m.clubId || c.clubId || clean,
    name: c.name || m.name || clean,
    mentorName: c.mentorName || m.mentorName || "",
    timings: c.timings || c.day || "",
    grades: c.grades || "",
    link: c.link || ""
  };
}

function sortMembersByRole(list) {
  const roleRank = { president: 0, vice_president: 1, member: 2 };
  return list.sort((a, b) => {
    if (a.status !== b.status) return a.status === "active" ? -1 : 1;
    const ra = roleRank[a.role] ?? 2;
    const rb = roleRank[b.role] ?? 2;
    if (ra !== rb) return ra - rb;
    return (a.enrollmentNo || "").localeCompare(b.enrollmentNo || "");
  });
}

// POST /api/student/login — enrollmentNo + clubId + individual or mentor password
app.post("/api/student/login", async (req, res) => {
  try {
    await connectDB();
    const ip = req.ip || req.headers["x-forwarded-for"] || "unknown";
    const enrollmentNo = normalizeEnrollmentNo(req.body?.enrollmentNo);
    const clubId = (req.body?.clubId || "").toLowerCase().trim();
    const password = req.body?.password;

    if (!enrollmentNo || enrollmentNo.length < 3 || !clubId || !password) {
      return res.status(400).json({ error: "Valid enrollment number, club, and password are required." });
    }

    const targetKey = `student:${clubId}`;
    const lockout = checkLoginRateLimit(ip, targetKey);
    if (lockout.isLocked) {
      res.setHeader("Retry-After", lockout.secondsLeft || 900);
      return res.status(429).json({
        error: `Too many failed attempts. Please try again in ${lockout.minutesLeft} minute${lockout.minutesLeft > 1 ? "s" : ""}.`
      });
    }

    const member = await ClubMember.findOne({ clubId, enrollmentNo });
    if (!member) {
      await recordFailedLogin(ip, targetKey);
      return res.status(401).json({
        error: "Enrollment number not found in this club. Speak with your club mentor during club hours."
      });
    }

    if (member.status === "revoked") {
      return res.status(403).json({
        error: "Your access for this club was revoked by the mentor. Please speak with your club mentor."
      });
    }

    const settings = await ClubSettings.findOne({ clubId });
    const hashToCheck = member.passwordHash || settings?.memberPasswordHash;
    if (!hashToCheck || !bcrypt.compareSync(String(password), hashToCheck)) {
      const failedRecord = await recordFailedLogin(ip, targetKey);
      const attemptsLeft = Math.max(0, MAX_FAILED_ATTEMPTS - failedRecord.count);
      return res.status(401).json({
        error: `Incorrect password. (${attemptsLeft} attempt${attemptsLeft !== 1 ? "s" : ""} remaining)`
      });
    }

    clearFailedLogins(ip, targetKey);
    member.lastLoginAt = new Date().toISOString();
    await member.save();

    const allMembers = sortMembersByRole(await ClubMember.find({ clubId, status: "active" }).lean());
    const presM = allMembers.find(m => m.role === "president");
    const vpM = allMembers.find(m => m.role === "vice_president");
    const president = presM ? (presM.name ? `${presM.name} (${presM.enrollmentNo})` : presM.enrollmentNo) : null;
    const vicePresident = vpM ? (vpM.name ? `${vpM.name} (${vpM.enrollmentNo})` : vpM.enrollmentNo) : null;
    const clubInfo = resolveClubMeta(clubId);

    const token = jwt.sign(
      { role: "student", clubId, enrollmentNo },
      JWT_SECRET,
      { expiresIn: "12h" }
    );

    res.json({
      token,
      enrollmentNo,
      studentName: member.name || "",
      grade: member.grade || "",
      section: member.section || "",
      memberRole: member.role,
      clubId,
      clubInfo,
      leadership: { president, vicePresident },
      memberCount: allMembers.length
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/student/me — refresh current student session & role
app.get("/api/student/me", requireStudentAuth, async (req, res) => {
  try {
    await connectDB();
    const { clubId, enrollmentNo } = req.student;
    const member = await ClubMember.findOne({ clubId, enrollmentNo }).lean();
    if (!member || member.status === "revoked") {
      return res.status(403).json({ error: "Membership is inactive or revoked." });
    }
    const allMembers = sortMembersByRole(await ClubMember.find({ clubId, status: "active" }).lean());
    const presM = allMembers.find(m => m.role === "president");
    const vpM = allMembers.find(m => m.role === "vice_president");
    const president = presM ? (presM.name ? `${presM.name} (${presM.enrollmentNo})` : presM.enrollmentNo) : null;
    const vicePresident = vpM ? (vpM.name ? `${vpM.name} (${vpM.enrollmentNo})` : vpM.enrollmentNo) : null;

    res.json({
      enrollmentNo,
      studentName: member.name || "",
      grade: member.grade || "",
      section: member.section || "",
      memberRole: member.role,
      clubId,
      clubInfo: resolveClubMeta(clubId),
      leadership: { president, vicePresident },
      memberCount: allMembers.length
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/mentor/members — fetch club member roster & password status
app.get("/api/mentor/members", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const settings = await ClubSettings.findOne({ clubId }).lean();
    const members = sortMembersByRole(await ClubMember.find({ clubId }).select("-passwordHash").lean());

    res.json({
      passwordConfigured: Boolean(settings?.memberPasswordHash),
      members
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/mentor/member-password — mentor sets optional fallback club password
app.post("/api/mentor/member-password", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const password = String(req.body?.password || "").trim();
    if (password.length < 4) {
      return res.status(400).json({ error: "Password must be at least 4 characters." });
    }
    const hash = bcrypt.hashSync(password, 10);
    await ClubSettings.findOneAndUpdate(
      { clubId },
      { clubId, memberPasswordHash: hash, updatedAt: new Date().toISOString() },
      { upsert: true, new: true }
    );
    res.json({ message: "Club fallback password updated." });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/mentor/members — mentor adds/restores a member with individual password
app.post("/api/mentor/members", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const enrollmentNo = normalizeEnrollmentNo(req.body?.enrollmentNo);
    const name = String(req.body?.name || "").trim();
    const grade = String(req.body?.grade || "").trim();
    const section = String(req.body?.section || "").trim().toUpperCase();
    const role = ["member", "president", "vice_president"].includes(req.body?.role) ? req.body.role : "member";
    const rawPassword = String(req.body?.password || "").trim();
    const finalPassword = rawPassword.length >= 4 ? rawPassword : generateReadableStudentPassword(clubId);

    if (!enrollmentNo || enrollmentNo.length < 3) {
      return res.status(400).json({ error: "Enter a valid enrollment number (min 3 characters)." });
    }

    if (role === "president" || role === "vice_president") {
      await ClubMember.updateMany({ clubId, role }, { $set: { role: "member" } });
    }

    const passwordHash = bcrypt.hashSync(finalPassword, 10);
    const existing = await ClubMember.findOne({ clubId, enrollmentNo });
    if (existing) {
      existing.status = "active";
      existing.role = role;
      if (name) existing.name = name;
      if (grade) existing.grade = grade;
      if (section) existing.section = section;
      existing.passwordHash = passwordHash;
      await existing.save();
      return res.json({
        member: { enrollmentNo: existing.enrollmentNo, name: existing.name, grade: existing.grade, section: existing.section, role: existing.role, status: existing.status },
        generatedPassword: finalPassword,
        message: `${enrollmentNo} updated. Member password: ${finalPassword}`
      });
    }

    const member = await ClubMember.create({
      clubId,
      enrollmentNo,
      name,
      grade,
      section,
      passwordHash,
      role,
      status: "active",
      addedBy: "mentor",
      addedAt: new Date().toISOString()
    });
    res.status(201).json({
      member: { enrollmentNo: member.enrollmentNo, name: member.name, grade: member.grade, section: member.section, role: member.role, status: member.status },
      generatedPassword: finalPassword,
      message: `${enrollmentNo} added. Give them password: ${finalPassword}`
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/mentor/members/:enrollmentNo/reset-password — generate fresh individual password
app.post("/api/mentor/members/:enrollmentNo/reset-password", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const enrollmentNo = normalizeEnrollmentNo(decodeURIComponent(req.params.enrollmentNo));
    const newPassword = generateReadableStudentPassword(clubId);

    const member = await ClubMember.findOneAndUpdate(
      { clubId, enrollmentNo },
      { $set: { passwordHash: bcrypt.hashSync(newPassword, 10), status: "active" } },
      { new: true }
    );
    if (!member) return res.status(404).json({ error: "Member not found." });

    res.json({
      enrollmentNo,
      generatedPassword: newPassword,
      message: `New password for ${enrollmentNo}: ${newPassword}`
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/mentor/members/:enrollmentNo/role — assign president, vice_president, or member
app.put("/api/mentor/members/:enrollmentNo/role", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const enrollmentNo = normalizeEnrollmentNo(decodeURIComponent(req.params.enrollmentNo));
    const role = req.body?.role;

    if (!["member", "president", "vice_president"].includes(role)) {
      return res.status(400).json({ error: "Invalid role." });
    }

    if (role === "president" || role === "vice_president") {
      await ClubMember.updateMany(
        { clubId, role, enrollmentNo: { $ne: enrollmentNo } },
        { $set: { role: "member" } }
      );
    }

    const member = await ClubMember.findOneAndUpdate(
      { clubId, enrollmentNo },
      { $set: { role, status: "active" } },
      { new: true }
    );
    if (!member) return res.status(404).json({ error: "Member not found." });

    res.json({ member, message: `Updated ${enrollmentNo} to ${role.replace("_", " ")}.` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/mentor/members/:enrollmentNo — remove student from club roster
app.delete("/api/mentor/members/:enrollmentNo", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const enrollmentNo = normalizeEnrollmentNo(decodeURIComponent(req.params.enrollmentNo));
    const result = await ClubMember.deleteOne({ clubId, enrollmentNo });
    if (!result.deletedCount) return res.status(404).json({ error: "Member not found." });
    res.json({ message: `Removed ${enrollmentNo} from the club roster.` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Club Communication: Tasks, Group/Direct Messages & Polls ─────────────────

// GET /api/club-space/tasks — fetch tasks visible to mentor or student
app.get("/api/club-space/tasks", requireClubParticipant, async (req, res) => {
  try {
    await connectDB();
    const { clubId, kind, enrollmentNo } = req.participant;
    const query = kind === "mentor"
      ? { clubId }
      : { clubId, $or: [{ assignedTo: "all" }, { assignedTo: enrollmentNo }] };
    const tasks = await ClubTask.find(query).sort({ createdAt: -1 }).lean();
    const totalActiveMembers = await ClubMember.countDocuments({ clubId, status: "active" });

    const enriched = tasks.map(t => {
      const doneList = Array.isArray(t.completedBy) ? t.completedBy : [];
      const studentDone = kind === "student"
        ? doneList.some(c => c.enrollmentNo === enrollmentNo)
        : false;
      return {
        ...t,
        studentDone,
        completedCount: doneList.length,
        totalActiveMembers
      };
    });
    res.json({ tasks: enriched });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/mentor/tasks — mentor assigns a task to whole club or one student
app.post("/api/mentor/tasks", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const title = String(req.body?.title || "").trim();
    const description = String(req.body?.description || "").trim();
    const rawTarget = String(req.body?.assignedTo || "all").trim();
    const dueDate = String(req.body?.dueDate || "").trim();
    const priority = req.body?.priority === "high" ? "high" : "normal";

    if (!title) return res.status(400).json({ error: "Task title is required." });

    let assignedTo = "all";
    let assignedToName = "All Members";
    if (rawTarget && rawTarget.toLowerCase() !== "all") {
      const enroll = normalizeEnrollmentNo(rawTarget);
      const member = await ClubMember.findOne({ clubId, enrollmentNo: enroll }).lean();
      if (!member) return res.status(404).json({ error: "Selected student not found in club roster." });
      assignedTo = member.enrollmentNo;
      assignedToName = member.name ? `${member.name} (${member.enrollmentNo})` : member.enrollmentNo;
    }

    const task = await ClubTask.create({
      clubId,
      title,
      description,
      assignedTo,
      assignedToName,
      dueDate,
      priority,
      status: "todo",
      completedBy: [],
      createdByLabel: req.mentor.mentorName || "Club Mentor",
      createdAt: new Date().toISOString()
    });
    res.status(201).json({ task, message: `Task assigned to ${assignedToName}.` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/club-space/tasks/:id — mentor updates status or student marks complete/in-progress
app.patch("/api/club-space/tasks/:id", requireClubParticipant, async (req, res) => {
  try {
    await connectDB();
    const { clubId, kind, enrollmentNo, name } = req.participant;
    const task = await ClubTask.findOne({ _id: req.params.id, clubId });
    if (!task) return res.status(404).json({ error: "Task not found." });

    const nextStatus = req.body?.status;
    if (!["todo", "in_progress", "done"].includes(nextStatus)) {
      return res.status(400).json({ error: "Invalid task status." });
    }
    const submissionNote = String(req.body?.note || "").trim().slice(0, 500);

    if (kind === "mentor") {
      task.status = nextStatus;
      await task.save();
      return res.json({ task });
    }

    if (task.assignedTo !== "all" && task.assignedTo !== enrollmentNo) {
      return res.status(403).json({ error: "You can only update tasks assigned to you." });
    }

    if (task.assignedTo === "all") {
      task.completedBy = (task.completedBy || []).filter(c => c.enrollmentNo !== enrollmentNo);
      if (nextStatus === "done") {
        task.completedBy.push({ enrollmentNo, name, note: submissionNote, completedAt: new Date().toISOString() });
      }
    } else {
      task.status = nextStatus;
      task.completedBy = nextStatus === "done"
        ? [{ enrollmentNo, name, note: submissionNote, completedAt: new Date().toISOString() }]
        : [];
    }
    await task.save();
    res.json({ task });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/mentor/tasks/:id — mentor removes a task
app.delete("/api/mentor/tasks/:id", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const resDel = await ClubTask.deleteOne({ _id: req.params.id, clubId });
    if (!resDel.deletedCount) return res.status(404).json({ error: "Task not found." });
    res.json({ message: "Task removed." });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/student/peers — active club members the student can message
app.get("/api/student/peers", requireStudentAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.student.clubId.toLowerCase();
    const myEnroll = normalizeEnrollmentNo(req.student.enrollmentNo);
    const members = await ClubMember.find({ clubId, status: { $ne: "revoked" } })
      .sort({ name: 1, enrollmentNo: 1 })
      .lean();
    const peers = members
      .filter(m => normalizeEnrollmentNo(m.enrollmentNo) !== myEnroll)
      .map(m => ({
        enrollmentNo: m.enrollmentNo,
        name: m.name || m.enrollmentNo,
        grade: m.grade || "",
        section: m.section || "",
        memberRole: m.role || "member"
      }));
    res.json({ peers });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/mentor/direct-threads — summary of direct student threads for mentor inbox
app.get("/api/mentor/direct-threads", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const directMsgs = await ClubMessage.find({ clubId, channel: "direct" }).sort({ createdAt: -1 }).lean();
    const threadMap = new Map();
    for (const m of directMsgs) {
      if (!threadMap.has(m.threadEnrollmentNo)) {
        const preview = m.body || (m.attachment?.name ? `📎 ${m.attachment.name}` : "");
        threadMap.set(m.threadEnrollmentNo, {
          enrollmentNo: m.threadEnrollmentNo,
          lastMessage: preview,
          lastSenderRole: m.senderRole,
          lastAt: m.createdAt,
          count: 0
        });
      }
      threadMap.get(m.threadEnrollmentNo).count += 1;
    }
    res.json({ threads: Array.from(threadMap.values()) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/mentor/peer-threads — summary of all student-to-student threads broadcasted to mentors
app.get("/api/mentor/peer-threads", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const peerMsgs = await ClubMessage.find({ clubId, channel: "peer" }).sort({ createdAt: -1 }).lean();
    const threadMap = new Map();
    for (const m of peerMsgs) {
      const key = m.threadEnrollmentNo;
      if (!key) continue;
      if (!threadMap.has(key)) {
        const names = [m.senderName || m.senderId, m.recipientName || m.recipientId].filter(Boolean);
        const preview = m.body || (m.attachment?.name ? `📎 ${m.attachment.name}` : "");
        threadMap.set(key, {
          threadId: key,
          label: Array.from(new Set(names)).join(" ↔ "),
          lastMessage: preview,
          lastSenderName: m.senderName,
          lastAt: m.createdAt,
          count: 0
        });
      }
      threadMap.get(key).count += 1;
    }
    res.json({ threads: Array.from(threadMap.values()) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/club-space/messages — group chat, direct 1-on-1, or broadcasted peer messages
app.get("/api/club-space/messages", requireClubParticipant, async (req, res) => {
  try {
    await connectDB();
    const { clubId, kind, enrollmentNo } = req.participant;
    const rawChan = String(req.query.channel || "group");
    const channel = rawChan === "direct" ? "direct" : rawChan === "peer" ? "peer" : "group";

    if (channel === "group") {
      const messages = await ClubMessage.find({ clubId, channel: "group" }).sort({ createdAt: 1 }).limit(150).lean();
      return res.json({ channel: "group", messages });
    }

    if (channel === "peer") {
      if (kind === "student") {
        const peerId = normalizeEnrollmentNo(req.query.peerEnrollmentNo || "");
        if (!peerId || peerId === enrollmentNo) {
          return res.json({ channel: "peer", threadId: "", messages: [] });
        }
        const pairKey = [enrollmentNo, peerId].sort().join("::");
        const messages = await ClubMessage.find({ clubId, channel: "peer", threadEnrollmentNo: pairKey })
          .sort({ createdAt: 1 })
          .limit(150)
          .lean();
        return res.json({ channel: "peer", threadId: pairKey, messages });
      }
      // Mentor oversight: view specific peer thread or all broadcasted peer messages
      const threadId = String(req.query.threadId || "").trim();
      const filter = threadId ? { clubId, channel: "peer", threadEnrollmentNo: threadId } : { clubId, channel: "peer" };
      const messages = await ClubMessage.find(filter).sort({ createdAt: 1 }).limit(200).lean();
      return res.json({ channel: "peer", threadId, messages });
    }

    const threadId = kind === "student"
      ? enrollmentNo
      : normalizeEnrollmentNo(req.query.enrollmentNo || "");
    if (!threadId) return res.json({ channel: "direct", threadEnrollmentNo: "", messages: [] });

    const messages = await ClubMessage.find({ clubId, channel: "direct", threadEnrollmentNo: threadId })
      .sort({ createdAt: 1 })
      .limit(150)
      .lean();
    res.json({ channel: "direct", threadEnrollmentNo: threadId, messages });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/club-space/upload — upload a file attachment for club chat (stored in MongoDB for Vercel & local parity)
app.post("/api/club-space/upload", requireClubParticipant, (req, res) => {
  chatFileUpload.single("file")(req, res, async (err) => {
    if (err) {
      return res.status(400).json({ error: err.message || "File upload failed (max 15MB)." });
    }
    if (!req.file) {
      return res.status(400).json({ error: "No file attached." });
    }
    try {
      await connectDB();
      const doc = await ClubChatFile.create({
        clubId: req.participant.clubId,
        name: req.file.originalname || "attachment",
        mimeType: req.file.mimetype || "application/octet-stream",
        size: req.file.size || req.file.buffer?.length || 0,
        data: req.file.buffer,
        createdAt: new Date().toISOString()
      });
      res.status(201).json({
        attachment: {
          url: `/api/club-space/files/${doc._id}`,
          name: doc.name,
          size: doc.size,
          mimeType: doc.mimeType
        }
      });
    } catch (dbErr) {
      res.status(500).json({ error: dbErr.message || "Could not store uploaded file." });
    }
  });
});

// GET /api/club-space/files/:id — serve chat file attachment stored in MongoDB
app.get("/api/club-space/files/:id", async (req, res) => {
  try {
    await connectDB();
    const doc = await ClubChatFile.findById(req.params.id);
    if (!doc) return res.status(404).send("File not found");
    res.setHeader("Content-Type", doc.mimeType || "application/octet-stream");
    res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(doc.name || "attachment")}"`);
    res.send(doc.data);
  } catch {
    res.status(404).send("File not found");
  }
});

// POST /api/club-space/messages — send a group, direct, or broadcasted peer message (with optional file attachment)
app.post("/api/club-space/messages", requireClubParticipant, async (req, res) => {
  try {
    await connectDB();
    const { clubId, kind, enrollmentNo, name, badge } = req.participant;
    const rawChan = String(req.body?.channel || "group");
    const channel = rawChan === "direct" ? "direct" : rawChan === "peer" ? "peer" : "group";
    const body = String(req.body?.body || "").trim();
    const rawAtt = req.body?.attachment;
    const attUrl = String(rawAtt?.url || "");
    const validAttUrl = attUrl.startsWith("/uploads/chat_files/") || attUrl.startsWith("/api/club-space/files/");
    const attachment = rawAtt && typeof rawAtt === "object" && validAttUrl
      ? {
          url: attUrl,
          name: String(rawAtt.name || "attachment").slice(0, 180),
          size: Number(rawAtt.size) || 0,
          mimeType: String(rawAtt.mimeType || "application/octet-stream").slice(0, 120)
        }
      : undefined;

    if (!body && !attachment) return res.status(400).json({ error: "Message or file attachment cannot be empty." });
    if (body.length > 1000) return res.status(400).json({ error: "Message is too long (max 1000 characters)." });

    let threadEnrollmentNo = "";
    let recipientId = "";
    let recipientName = "";

    if (channel === "direct") {
      threadEnrollmentNo = kind === "student"
        ? enrollmentNo
        : normalizeEnrollmentNo(req.body?.threadEnrollmentNo || "");
      if (!threadEnrollmentNo) {
        return res.status(400).json({ error: "Select a student to message." });
      }
    } else if (channel === "peer") {
      if (kind !== "student") {
        return res.status(403).json({ error: "Peer chat is for student-to-student messages (broadcasted to mentors)." });
      }
      const peerId = normalizeEnrollmentNo(req.body?.recipientEnrollmentNo || "");
      if (!peerId || peerId === enrollmentNo) {
        return res.status(400).json({ error: "Select another club member to message." });
      }
      const peerDoc = await ClubMember.findOne({ clubId, enrollmentNo: peerId, status: { $ne: "revoked" } }).lean();
      if (!peerDoc) {
        return res.status(404).json({ error: "Selected club member not found." });
      }
      threadEnrollmentNo = [enrollmentNo, peerId].sort().join("::");
      recipientId = peerId;
      recipientName = peerDoc.name || peerId;
    }

    const msg = await ClubMessage.create({
      clubId,
      channel,
      threadEnrollmentNo,
      senderRole: kind,
      senderId: enrollmentNo,
      senderName: name,
      senderBadge: badge,
      recipientId,
      recipientName,
      body,
      attachment,
      pinned: false,
      createdAt: new Date().toISOString()
    });
    res.status(201).json({ message: msg });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/mentor/messages/:id/pin — pin or unpin a group message
app.patch("/api/mentor/messages/:id/pin", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const msg = await ClubMessage.findOne({ _id: req.params.id, clubId, channel: "group" });
    if (!msg) return res.status(404).json({ error: "Message not found." });
    msg.pinned = !msg.pinned;
    await msg.save();
    res.json({ message: msg });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/mentor/messages/:id — mentor removes a message
app.delete("/api/mentor/messages/:id", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const del = await ClubMessage.deleteOne({ _id: req.params.id, clubId });
    if (!del.deletedCount) return res.status(404).json({ error: "Message not found." });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/club-space/polls — list active polls
app.get("/api/club-space/polls", requireClubParticipant, async (req, res) => {
  try {
    await connectDB();
    const { clubId, enrollmentNo } = req.participant;
    const polls = await ClubPoll.find({ clubId }).sort({ createdAt: -1 }).lean();
    const formatted = polls.map(p => {
      const totalVotes = (p.options || []).reduce((sum, o) => sum + (o.votes?.length || 0), 0);
      return {
        ...p,
        totalVotes,
        options: (p.options || []).map(o => ({
          id: o.id,
          label: o.label,
          voteCount: o.votes?.length || 0,
          votedByMe: (o.votes || []).includes(enrollmentNo)
        }))
      };
    });
    res.json({ polls: formatted });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/mentor/polls — mentor creates a quick club poll
app.post("/api/mentor/polls", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const question = String(req.body?.question || "").trim();
    const rawOptions = Array.isArray(req.body?.options) ? req.body.options : [];
    const cleanOptions = rawOptions.map(o => String(o || "").trim()).filter(Boolean).slice(0, 5);

    if (!question) return res.status(400).json({ error: "Poll question is required." });
    if (cleanOptions.length < 2) return res.status(400).json({ error: "Provide at least 2 poll options." });

    const poll = await ClubPoll.create({
      clubId,
      question,
      options: cleanOptions.map((label, idx) => ({ id: `opt_${idx + 1}`, label, votes: [] })),
      createdBy: req.mentor.mentorName || "Club Mentor",
      closed: false,
      createdAt: new Date().toISOString()
    });
    res.status(201).json({ poll });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/student/polls/:id/vote — student votes (or switches vote) on a poll
app.post("/api/student/polls/:id/vote", requireStudentAuth, async (req, res) => {
  try {
    await connectDB();
    const { clubId, enrollmentNo } = req.student;
    const optionId = String(req.body?.optionId || "");
    const poll = await ClubPoll.findOne({ _id: req.params.id, clubId: clubId.toLowerCase() });
    if (!poll) return res.status(404).json({ error: "Poll not found." });

    let found = false;
    poll.options.forEach(opt => {
      opt.votes = (opt.votes || []).filter(v => v !== enrollmentNo);
      if (opt.id === optionId) {
        opt.votes.push(enrollmentNo);
        found = true;
      }
    });
    if (!found) return res.status(400).json({ error: "Invalid poll option." });
    await poll.save();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/mentor/polls/:id — mentor deletes a poll
app.delete("/api/mentor/polls/:id", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const del = await ClubPoll.deleteOne({ _id: req.params.id, clubId });
    if (!del.deletedCount) return res.status(404).json({ error: "Poll not found." });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/health — database & service health check
app.get("/api/health", async (_req, res) => {
  try {
    await connectDB();
  } catch {}
  const ready = mongoose.connection.readyState === 1;
  res.status(ready ? 200 : 503).json({
    ok: ready,
    readyState: mongoose.connection.readyState,
    mode: mongoServer ? "memory" : (process.env.MONGODB_URI ? "atlas" : "unconfigured"),
    error: ready ? null : (_lastDbError || "Database unavailable")
  });
});

// ─── 404 Fallback ──────────────────────────────────────────────────────────────
app.use((_req, res) => {
  res.status(404).sendFile(path.join(__dirname, "..", "404.html"));
});

// ─── Error handler ────────────────────────────────────────────────────────────
app.use((err, _req, res, _next) => {
  console.error(err.message);
  res.status(400).json({ error: err.message });
});

// ─── Start ────────────────────────────────────────────────────────────────────
module.exports = app;

if (!process.env.VERCEL) {
  connectDB().catch(err => {
    console.error('Initial DB connection error:', err.message);
  }).finally(() => {
    app.listen(PORT, () => {
      console.log(`\n✅ Cambridge Clubs backend running on http://localhost:${PORT}`);
    });
  });
} else {
  connectDB().catch(console.error);
}
