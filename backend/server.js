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

// Cache invalidation hook (CDN Cache-Control is used instead of per-Lambda memory maps)
function invalidateCache() {}

// ─── Rate Limiter (Postgres-backed across serverless instances) ───────────────
const _chatHitsFallback = new Map();
async function chatRateLimit(req, res, next) {
  const ip = String(req.ip || req.headers["x-forwarded-for"] || "unknown").split(",")[0].trim();
  const windowMs = 60 * 1000;
  const maxRequests = 30;
  try {
    await connectDB();
    const resLimit = await db.rateLimits.consumeWindowLimit(`chat:${ip}`, maxRequests, windowMs);
    if (!resLimit.allowed) {
      console.warn(`⚠️ Rate limit hit by IP: ${ip} — resets in ${resLimit.secondsLeft}s`);
      res.setHeader("Retry-After", resLimit.secondsLeft);
      return res.status(429).json({
        response: `Too many messages! Give it ${resLimit.secondsLeft} second${resLimit.secondsLeft !== 1 ? "s" : ""} and try again 😅`
      });
    }
    return next();
  } catch {
    const now = Date.now();
    const entry = _chatHitsFallback.get(ip) || { count: 0, start: now };
    if (now - entry.start > windowMs) {
      _chatHitsFallback.set(ip, { count: 1, start: now });
      return next();
    }
    entry.count += 1;
    _chatHitsFallback.set(ip, entry);
    if (entry.count > maxRequests) {
      const secondsLeft = Math.ceil((windowMs - (now - entry.start)) / 1000);
      res.setHeader("Retry-After", secondsLeft);
      return res.status(429).json({
        response: `Too many messages! Give it ${secondsLeft} second${secondsLeft !== 1 ? "s" : ""} and try again 😅`
      });
    }
    return next();
  }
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

// Static assets (local dev only — Vercel serves static files via vercel.json rewrites)
if (!process.env.VERCEL) {
  app.get("/", (_req, res) => {
    res.sendFile(path.join(__dirname, "..", "start.html"));
  });
  app.get("/admin", (_req, res) => {
    res.sendFile(path.join(__dirname, "portal", "admin.html"));
  });
  app.get(["/portal", "/portal/", "/login"], (_req, res) => {
    res.sendFile(path.join(__dirname, "portal", "mentor.html"));
  });
  app.use("/uploads", express.static(UPLOAD_DIR));
  app.use("/portal", express.static(path.join(__dirname, "portal")));
  app.use("/", express.static(path.join(__dirname, "..")));
}

// ─── Unified Database Layer (Neon Postgres / MongoDB Atlas / Local Memory) ─
const db = require("./db");

function connectDB() {
  return db.connect(resolveClubMeta);
}

function generateReadableStudentPassword(clubId) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let suffix = "";
  for (let i = 0; i < 4; i++) suffix += chars[Math.floor(Math.random() * chars.length)];
  return (clubId || "CCW").slice(0, 3).toUpperCase() + "-" + suffix;
}

// ─── Auth Middleware ──────────────────────────────────────────────────────────
function requireAuth(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Missing or invalid Authorization header" });
  }
  try {
    const payload = jwt.verify(header.slice(7), JWT_SECRET);
    if (!payload || payload.role === "student" || payload.role === "admin" || !payload.clubId) {
      return res.status(403).json({ error: "Mentor access required" });
    }
    req.mentor = payload;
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
      const member = await db.members.findOne(payload.clubId.toLowerCase(), payload.enrollmentNo);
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

// ─── Multer Storage (Images Only — Cloudinary CDN primary via memory stream) ──
const upload = multer({
  storage: multer.memoryStorage(),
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

// ─── Shared Attachment Storage (Cloudinary CDN primary, DB fallback if offline) ──
function hasCloudinaryConfig() {
  return Boolean(
    process.env.CLOUDINARY_CLOUD_NAME &&
    process.env.CLOUDINARY_API_KEY &&
    process.env.CLOUDINARY_API_SECRET &&
    process.env.DISABLE_CLOUDINARY_ATTACHMENTS !== "1"
  );
}

async function storeUploadedAttachment(clubId, file) {
  const originalName = file.originalname || "attachment";
  const mimeType = file.mimetype || "application/octet-stream";
  const size = file.size || file.buffer?.length || 0;

  if (hasCloudinaryConfig()) {
    try {
      const uploaded = await new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(
          {
            folder: `cambridge_clubs/attachments/${clubId}`,
            resource_type: "auto",
            use_filename: true,
            unique_filename: true
          },
          (err, result) => {
            if (err) reject(err);
            else resolve(result);
          }
        );
        stream.end(file.buffer);
      });
      if (uploaded && uploaded.secure_url) {
        return {
          storage: "cloudinary",
          fileId: uploaded.public_id || "",
          url: uploaded.secure_url,
          name: originalName,
          size: uploaded.bytes || size,
          mimeType
        };
      }
    } catch (cloudErr) {
      console.warn("Cloudinary attachment upload failed, falling back to DB:", cloudErr.message);
    }
  }

  await connectDB();
  const doc = await db.chatFiles.create({
    clubId,
    name: originalName,
    mimeType,
    size,
    dataBuffer: file.buffer,
    createdAt: new Date().toISOString()
  });
  return {
    storage: "db",
    fileId: String(doc._id),
    url: `/api/club-space/files/${doc._id}`,
    name: doc.name,
    size: doc.size,
    mimeType: doc.mimeType
  };
}

// ─── Optional Transactional Email Delivery (Resend API) ───────────────────────
async function sendJoinWelcomeEmail({ toEmail, studentName, clubName, enrollmentNo, password }) {
  if (!process.env.RESEND_API_KEY || !toEmail) return false;
  try {
    const fromAddr = process.env.MAIL_FROM || "CambridgeClubs <onboarding@resend.dev>";
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`
      },
      body: JSON.stringify({
        from: fromAddr,
        to: [toEmail],
        subject: `Welcome to ${clubName} — Your CambridgeClubs Login`,
        text: `Hi ${studentName},\n\nYour application to join ${clubName} has been approved!\n\nClub: ${clubName}\nEnrollment ID: ${enrollmentNo}\nInitial Password: ${password}\n\nSign in via the Student Portal and change your password anytime from the Password button in the header.\n`
      })
    });
    return res.ok;
  } catch (err) {
    console.warn("Join welcome email failed:", err.message);
    return false;
  }
}

// ─── Login Rate Limiter & Lockout (Postgres-backed across Lambdas) ───────────
const _loginAttemptsFallback = new Map();
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000;
const WINDOW_DURATION_MS = 15 * 60 * 1000;

function normalizeClientIp(rawIp) {
  return String(rawIp || "unknown").split(",")[0].trim() || "unknown";
}

async function checkLoginRateLimit(ip, targetKey) {
  const key = `${normalizeClientIp(ip)}:${targetKey}`;
  try {
    await connectDB();
    return await db.rateLimits.checkLogin(key);
  } catch {
    const now = Date.now();
    const record = _loginAttemptsFallback.get(key);
    if (record) {
      if (record.lockUntil && now < record.lockUntil) {
        return {
          isLocked: true,
          minutesLeft: Math.ceil((record.lockUntil - now) / 60000),
          secondsLeft: Math.ceil((record.lockUntil - now) / 1000),
          count: record.count
        };
      }
      if (now > record.resetTime && (!record.lockUntil || now >= record.lockUntil)) {
        _loginAttemptsFallback.delete(key);
      }
    }
    return { isLocked: false, count: record ? record.count : 0 };
  }
}

async function recordFailedLogin(ip, targetKey) {
  const key = `${normalizeClientIp(ip)}:${targetKey}`;
  let record;
  try {
    await connectDB();
    record = await db.rateLimits.recordFailedLogin(key, targetKey, MAX_FAILED_ATTEMPTS, WINDOW_DURATION_MS, LOCKOUT_DURATION_MS);
  } catch {
    const now = Date.now();
    const existing = _loginAttemptsFallback.get(key);
    if (!existing || (existing.resetTime && now > existing.resetTime && (!existing.lockUntil || now >= existing.lockUntil))) {
      record = { count: 1, resetTime: now + WINDOW_DURATION_MS, lockUntil: 0 };
    } else {
      existing.count += 1;
      record = existing;
    }
    if (record.count >= MAX_FAILED_ATTEMPTS) record.lockUntil = now + LOCKOUT_DURATION_MS;
    _loginAttemptsFallback.set(key, record);
  }

  if (record.count >= MAX_FAILED_ATTEMPTS) {
    console.warn(`🔒 SECURITY LOCKOUT: ${key} locked out until ${new Date(record.lockUntil).toISOString()}`);
  }
  const delayMs = Math.min((record.count || 1) * 500, 2500);
  await new Promise(resolve => setTimeout(resolve, delayMs));
  return record;
}

async function clearFailedLogins(ip, targetKey) {
  const key = `${normalizeClientIp(ip)}:${targetKey}`;
  _loginAttemptsFallback.delete(key);
  for (const [k] of _loginAttemptsFallback.entries()) {
    if (k.endsWith(`:${targetKey}`)) _loginAttemptsFallback.delete(k);
  }
  try {
    await connectDB();
    await db.rateLimits.clearLogin(key, targetKey);
  } catch {}
}

// POST /api/admin/login
app.post("/api/admin/login", async (req, res) => {
  const ip = req.ip || req.headers["x-forwarded-for"] || "unknown";
  const targetKey = "admin";
  const preLockout = await checkLoginRateLimit(ip, targetKey);
  if (preLockout.isLocked) {
    res.setHeader("Retry-After", preLockout.secondsLeft || 900);
    return res.status(429).json({
      error: `Too many failed login attempts. Account locked out for ${preLockout.minutesLeft} minute${preLockout.minutesLeft > 1 ? "s" : ""}.`
    });
  }

  const { password } = req.body;
  const dummyHash = "$2a$10$e8wJ6QeP.1k8.ZqQ4oJ3.eXmU8hZ4V5C5E5e5e5e5e5e5e5e5e5e";

  let isValid = false;
  if (password && typeof password === "string") {
    isValid = bcrypt.compareSync(password, ADMIN_CREDS.passwordHash);
  } else {
    bcrypt.compareSync("dummy", dummyHash);
  }

  if (isValid) {
    await clearFailedLogins(ip, targetKey);
    const token = jwt.sign({ role: "admin", username: ADMIN_CREDS.username }, JWT_SECRET, { expiresIn: "8h" });
    return res.json({ token });
  }

  const failedRecord = await recordFailedLogin(ip, targetKey);
  const lockout = await checkLoginRateLimit(ip, targetKey);

  if (lockout.isLocked || failedRecord.count >= MAX_FAILED_ATTEMPTS) {
    const secondsLeft = lockout.secondsLeft || 900;
    const minutesLeft = lockout.minutesLeft || 15;
    res.setHeader("Retry-After", secondsLeft);
    return res.status(429).json({
      error: `Too many failed login attempts. Account locked out for ${minutesLeft} minute${minutesLeft > 1 ? "s" : ""}.`
    });
  }

  const attemptsLeft = Math.max(0, MAX_FAILED_ATTEMPTS - failedRecord.count);
  return res.status(401).json({
    error: `Invalid admin password. (${attemptsLeft} attempt${attemptsLeft !== 1 ? "s" : ""} remaining before temporary lockout)`
  });
});

// POST /api/admin/unlock-accounts
app.post("/api/admin/unlock-accounts", requireAdmin, async (_req, res) => {
  _loginAttemptsFallback.clear();
  try {
    await connectDB();
    await db.rateLimits.clearAllLogins();
  } catch {}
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
    if (db.isReady()) {
      dbPending = await db.activities.findPending();
    }
  } catch (err) {
    console.warn("Failed to fetch pending from DB:", err.message);
  }

  const dbIds = new Set(dbPending.map(p => p.id));
  const memPending = STORE.filter(a => (!a.approved || a.deleteRequested) && !dbIds.has(a.id));
  const allPending = [
    ...dbPending,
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
    if (db.isReady()) {
      dbAct = await db.activities.approveById(id, now);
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
    if (db.isReady()) {
      removedDb = await db.activities.deleteById(id);
      if (removedDb) invalidateCache(removedDb.clubId);
    }
  } catch (err) {
    console.warn("DB reject warning:", err.message);
  }

  if (!removedMem && !removedDb) {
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
    if (db.isReady()) {
      await db.activities.cancelDeleteById(id);
    }
  } catch (err) {
    console.warn("DB cancel delete error:", err.message);
  }

  res.json({ message: "Deletion request rejected, activity preserved", id });
});

// POST /api/auth/login
app.post("/api/auth/login", async (req, res) => {
  const ip = req.ip || req.headers["x-forwarded-for"] || "unknown";
  const { clubId, password } = req.body;
  if (!clubId || !password) {
    return res.status(400).json({ error: "clubId and password are required" });
  }

  const normalizedClubId = clubId.toLowerCase();
  const targetKey = `mentor:${normalizedClubId}`;
  const preLockout = await checkLoginRateLimit(ip, targetKey);
  if (preLockout.isLocked) {
    res.setHeader("Retry-After", preLockout.secondsLeft || 900);
    return res.status(429).json({
      error: `Too many failed login attempts. Account locked out for ${preLockout.minutesLeft} minute${preLockout.minutesLeft > 1 ? "s" : ""}.`
    });
  }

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
    await clearFailedLogins(ip, targetKey);
    const token = jwt.sign(
      { clubId: mentor.clubId, mentorName: mentor.mentorName, clubName: mentor.name },
      JWT_SECRET,
      { expiresIn: "8h" }
    );
    return res.json({ token, clubId: mentor.clubId, clubName: mentor.name, mentorName: mentor.mentorName });
  }

  // Password was incorrect: record failed attempt & enforce rate limit / lockout response
  const failedRecord = await recordFailedLogin(ip, targetKey);
  const lockout = await checkLoginRateLimit(ip, targetKey);

  if (lockout.isLocked || failedRecord.count >= MAX_FAILED_ATTEMPTS) {
    const secondsLeft = lockout.secondsLeft || 900;
    const minutesLeft = lockout.minutesLeft || 15;
    res.setHeader("Retry-After", secondsLeft);
    return res.status(429).json({
      error: `Too many failed login attempts. Account locked out for ${minutesLeft} minute${minutesLeft > 1 ? "s" : ""}.`
    });
  }

  const attemptsLeft = Math.max(0, MAX_FAILED_ATTEMPTS - failedRecord.count);
  return res.status(401).json({
    error: `Invalid club or password. (${attemptsLeft} attempt${attemptsLeft !== 1 ? "s" : ""} remaining before temporary lockout)`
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

// GET /api/activities/:clubId — public or mentor full list (edge CDN cached, backed by Postgres)
app.get("/api/activities/:clubId", async (req, res) => {
  const rawClubId = (req.params.clubId || "").toLowerCase();
  const showAll = req.query.all === "true" || req.query.includePending === "true";

  let normalizedId = rawClubId;
  if (rawClubId === "drama") normalizedId = "theatre";
  if (rawClubId === "technogrades" || rawClubId === "science") normalizedId = "technocrates";

  let dbActivities = [];
  try {
    await connectDB();
    if (db.isReady()) {
      dbActivities = await db.activities.findByClub(normalizedId, showAll);
    }
  } catch (err) {
    console.warn("Database fetch error, falling back to STORE:", err.message);
  }

  const memActivities = STORE.filter(a => {
    const clubMatch = (a.clubId || "").toLowerCase() === normalizedId || (a.clubId || "").toLowerCase() === rawClubId;
    return clubMatch && (showAll || a.approved);
  });

  const dbIds = new Set(dbActivities.map(a => a.id));
  const mergedRaw = [
    ...dbActivities,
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

  res.setHeader(
    "Cache-Control",
    showAll ? "no-store" : "public, max-age=0, s-maxage=30, stale-while-revalidate=60"
  );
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

    const uploadedImgs = await Promise.all(files.map(f => storeUploadedAttachment(clubId.toLowerCase(), f)));
    const imgUrls = uploadedImgs.map(u => u.url);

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

    // Also persist to DB if connected
    try {
      await connectDB();
      if (db.isReady()) {
        await db.activities.create(activityObj);
      }
    } catch (dbErr) {
      console.warn("Database save error (stored in memory fallback):", dbErr.message);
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
    if (db.isReady()) {
      await db.activities.requestDeleteById(id, new Date().toISOString());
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
    const lockout = await checkLoginRateLimit(ip, targetKey);
    if (lockout.isLocked) {
      res.setHeader("Retry-After", lockout.secondsLeft || 900);
      return res.status(429).json({
        error: `Too many failed attempts. Please try again in ${lockout.minutesLeft} minute${lockout.minutesLeft > 1 ? "s" : ""}.`
      });
    }

    const member = await db.members.findOne(clubId, enrollmentNo);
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

    const settings = await db.settings.findByClub(clubId);
    const hashToCheck = member.passwordHash || settings?.memberPasswordHash;
    if (!hashToCheck || !bcrypt.compareSync(String(password), hashToCheck)) {
      const failedRecord = await recordFailedLogin(ip, targetKey);
      const attemptsLeft = Math.max(0, MAX_FAILED_ATTEMPTS - failedRecord.count);
      return res.status(401).json({
        error: `Incorrect password. (${attemptsLeft} attempt${attemptsLeft !== 1 ? "s" : ""} remaining)`
      });
    }

    await clearFailedLogins(ip, targetKey);
    await db.members.updateLastLogin(clubId, enrollmentNo, new Date().toISOString());

    const allMembers = sortMembersByRole(await db.members.findActiveByClub(clubId));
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
    const member = await db.members.findOne(clubId.toLowerCase(), enrollmentNo);
    if (!member || member.status === "revoked") {
      return res.status(403).json({ error: "Membership is inactive or revoked." });
    }
    const allMembers = sortMembersByRole(await db.members.findActiveByClub(clubId.toLowerCase()));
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
    const settings = await db.settings.findByClub(clubId);
    const members = sortMembersByRole(await db.members.findAllWithoutHash(clubId));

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
    await db.settings.upsertPassword(clubId, hash, new Date().toISOString());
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
      await db.members.demoteRole(clubId, role);
    }

    const passwordHash = bcrypt.hashSync(finalPassword, 10);
    const { existed, member } = await db.members.upsertMember({
      clubId,
      enrollmentNo,
      name,
      grade,
      section,
      passwordHash,
      role,
      addedBy: "mentor",
      addedAt: new Date().toISOString()
    });
    res.status(existed ? 200 : 201).json({
      member: { enrollmentNo: member.enrollmentNo, name: member.name, grade: member.grade, section: member.section, role: member.role, status: member.status },
      generatedPassword: finalPassword,
      message: existed
        ? `${enrollmentNo} updated. Member password: ${finalPassword}`
        : `${enrollmentNo} added. Give them password: ${finalPassword}`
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

    const member = await db.members.resetPassword(clubId, enrollmentNo, bcrypt.hashSync(newPassword, 10));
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
      await db.members.demoteRole(clubId, role, enrollmentNo);
    }

    const member = await db.members.updateRole(clubId, enrollmentNo, role);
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
    const deleted = await db.members.deleteOne(clubId, enrollmentNo);
    if (!deleted) return res.status(404).json({ error: "Member not found." });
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
    const tasks = await db.tasks.findForParticipant(clubId, kind, enrollmentNo);
    const totalActiveMembers = await db.members.countByClub(clubId, true);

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
      const member = await db.members.findOne(clubId, enroll);
      if (!member) return res.status(404).json({ error: "Selected student not found in club roster." });
      assignedTo = member.enrollmentNo;
      assignedToName = member.name ? `${member.name} (${member.enrollmentNo})` : member.enrollmentNo;
    }

    const task = await db.tasks.create({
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
    const task = await db.tasks.findOneByIdAndClub(req.params.id, clubId);
    if (!task) return res.status(404).json({ error: "Task not found." });

    const nextStatus = req.body?.status;
    if (!["todo", "in_progress", "done"].includes(nextStatus)) {
      return res.status(400).json({ error: "Invalid task status." });
    }
    const submissionNote = String(req.body?.note || "").trim().slice(0, 500);

    if (kind === "mentor") {
      const updated = await db.tasks.updateProgress(req.params.id, clubId, {
        status: nextStatus,
        completedBy: task.completedBy || []
      });
      return res.json({ task: updated });
    }

    if (task.assignedTo !== "all" && task.assignedTo !== enrollmentNo) {
      return res.status(403).json({ error: "You can only update tasks assigned to you." });
    }

    let statusOut = task.status;
    let completedByOut = Array.isArray(task.completedBy) ? task.completedBy : [];
    if (task.assignedTo === "all") {
      completedByOut = completedByOut.filter(c => c.enrollmentNo !== enrollmentNo);
      if (nextStatus === "done") {
        completedByOut.push({ enrollmentNo, name, note: submissionNote, completedAt: new Date().toISOString() });
      }
    } else {
      statusOut = nextStatus;
      completedByOut = nextStatus === "done"
        ? [{ enrollmentNo, name, note: submissionNote, completedAt: new Date().toISOString() }]
        : [];
    }
    const updated = await db.tasks.updateProgress(req.params.id, clubId, {
      status: statusOut,
      completedBy: completedByOut
    });
    res.json({ task: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/mentor/tasks/:id — mentor removes a task
app.delete("/api/mentor/tasks/:id", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const deleted = await db.tasks.deleteOne(req.params.id, clubId);
    if (!deleted) return res.status(404).json({ error: "Task not found." });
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
    const members = await db.members.findNonRevokedByClub(clubId);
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
    const directMsgs = await db.messages.findByChannelDesc(clubId, "direct");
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
    const peerMsgs = await db.messages.findByChannelDesc(clubId, "peer");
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
      const messages = await db.messages.findThreadMessages(clubId, "group", "", 150);
      return res.json({ channel: "group", messages });
    }

    if (channel === "peer") {
      if (kind === "student") {
        const peerId = normalizeEnrollmentNo(req.query.peerEnrollmentNo || "");
        if (!peerId || peerId === enrollmentNo) {
          return res.json({ channel: "peer", threadId: "", messages: [] });
        }
        const pairKey = [enrollmentNo, peerId].sort().join("::");
        const messages = await db.messages.findThreadMessages(clubId, "peer", pairKey, 150);
        return res.json({ channel: "peer", threadId: pairKey, messages });
      }
      const threadId = String(req.query.threadId || "").trim();
      const messages = await db.messages.findThreadMessages(clubId, "peer", threadId, 200);
      return res.json({ channel: "peer", threadId, messages });
    }

    const threadId = kind === "student"
      ? enrollmentNo
      : normalizeEnrollmentNo(req.query.enrollmentNo || "");
    if (!threadId) return res.json({ channel: "direct", threadEnrollmentNo: "", messages: [] });

    const messages = await db.messages.findThreadMessages(clubId, "direct", threadId, 150);
    res.json({ channel: "direct", threadEnrollmentNo: threadId, messages });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/club-space/upload — upload a file attachment for club chat (Cloudinary CDN primary, DB fallback)
app.post("/api/club-space/upload", requireClubParticipant, (req, res) => {
  chatFileUpload.single("file")(req, res, async (err) => {
    if (err) {
      return res.status(400).json({ error: err.message || "File upload failed (max 15MB)." });
    }
    if (!req.file) {
      return res.status(400).json({ error: "No file attached." });
    }
    try {
      const stored = await storeUploadedAttachment(req.participant.clubId.toLowerCase(), req.file);
      res.status(201).json({
        attachment: {
          url: stored.url,
          name: stored.name,
          size: stored.size,
          mimeType: stored.mimeType
        }
      });
    } catch (upErr) {
      res.status(500).json({ error: upErr.message || "Could not store uploaded file." });
    }
  });
});

// GET /api/club-space/files/:id — serve chat file attachment
app.get("/api/club-space/files/:id", async (req, res) => {
  try {
    await connectDB();
    const doc = await db.chatFiles.findById(req.params.id);
    if (!doc) return res.status(404).send("File not found");
    res.setHeader("Content-Type", doc.mimeType || "application/octet-stream");
    res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(doc.name || "attachment")}"`);
    res.send(doc.data);
  } catch {
    res.status(404).send("File not found");
  }
});

// POST /api/club-space/messages — send a group, direct, or peer message (with optional file attachment)
app.post("/api/club-space/messages", requireClubParticipant, async (req, res) => {
  try {
    await connectDB();
    const { clubId, kind, enrollmentNo, name, badge } = req.participant;
    const rawChan = String(req.body?.channel || "group");
    const channel = rawChan === "direct" ? "direct" : rawChan === "peer" ? "peer" : "group";
    const body = String(req.body?.body || "").trim();
    const rawAtt = req.body?.attachment;
    const attUrl = String(rawAtt?.url || "");
    const validAttUrl = attUrl.startsWith("/uploads/chat_files/")
      || attUrl.startsWith("/api/club-space/files/")
      || attUrl.startsWith("https://res.cloudinary.com/");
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
      const peerDoc = await db.members.findOne(clubId, peerId);
      if (!peerDoc || peerDoc.status === "revoked") {
        return res.status(404).json({ error: "Selected club member not found." });
      }
      threadEnrollmentNo = [enrollmentNo, peerId].sort().join("::");
      recipientId = peerId;
      recipientName = peerDoc.name || peerId;
    }

    const msg = await db.messages.create({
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
    const msg = await db.messages.togglePin(req.params.id, clubId);
    if (!msg) return res.status(404).json({ error: "Message not found." });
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
    const deleted = await db.messages.deleteOne(req.params.id, clubId);
    if (!deleted) return res.status(404).json({ error: "Message not found." });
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
    const polls = await db.polls.findByClub(clubId);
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

    const poll = await db.polls.create({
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
    const outcome = await db.polls.vote(req.params.id, clubId.toLowerCase(), enrollmentNo, optionId);
    if (outcome.status === "not_found") return res.status(404).json({ error: "Poll not found." });
    if (outcome.status === "invalid_option") return res.status(400).json({ error: "Invalid poll option." });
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
    const deleted = await db.polls.deleteOne(req.params.id, clubId);
    if (!deleted) return res.status(404).json({ error: "Poll not found." });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Attendance & Session Check-In ─────────────────────────────────────────────

app.get("/api/club-space/attendance", requireClubParticipant, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.participant.clubId.toLowerCase();
    const isMentor = req.participant.kind === "mentor";
    const [sessions, activeMembers] = await Promise.all([
      db.attendance.listByClub(clubId),
      isMentor ? db.members.findActiveByClub(clubId) : Promise.resolve([])
    ]);

    const now = Date.now();
    const sanitized = sessions.map(s => {
      const codeActive = Boolean(s.checkInCode && (!s.codeExpiresAt || Date.parse(s.codeExpiresAt) > now));
      const base = {
        _id: s._id,
        clubId: s.clubId,
        title: s.title,
        sessionDate: s.sessionDate,
        startTime: s.startTime || "",
        codeExpiresAt: s.codeExpiresAt || "",
        hasCheckInCode: Boolean(s.checkInCode),
        codeActive,
        records: s.records || [],
        createdBy: s.createdBy || "",
        createdAt: s.createdAt
      };
      if (isMentor) base.checkInCode = s.checkInCode || "";
      return base;
    });

    if (!isMentor) {
      const enr = req.participant.enrollmentNo;
      const presentCount = sanitized.filter(s => {
        const rec = (s.records || []).find(r => r.enrollmentNo === enr);
        return rec && (rec.status === "present" || rec.status === "excused");
      }).length;
      const myAttendancePct = sanitized.length ? Math.round((presentCount / sanitized.length) * 100) : null;
      return res.json({ sessions: sanitized, myAttendancePct, totalSessions: sanitized.length, presentCount });
    }

    res.json({
      sessions: sanitized,
      roster: sortMembersByRole(activeMembers).map(m => ({
        enrollmentNo: m.enrollmentNo,
        name: m.name || "",
        grade: m.grade || "",
        section: m.section || "",
        role: m.role || "member"
      }))
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/mentor/attendance", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const title = String(req.body?.title || "").trim();
    const sessionDate = String(req.body?.sessionDate || new Date().toISOString().slice(0, 10)).trim();
    const startTime = String(req.body?.startTime || "").trim().slice(0, 30);
    const generateCode = req.body?.generateCode !== false;

    if (!title || title.length > 140) {
      return res.status(400).json({ error: "Session title is required (max 140 chars)." });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(sessionDate)) {
      return res.status(400).json({ error: "Session date must use YYYY-MM-DD format." });
    }

    const checkInCode = generateCode ? String(Math.floor(1000 + Math.random() * 9000)) : "";
    const codeExpiresAt = generateCode ? new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString() : "";

    const session = await db.attendance.create({
      clubId,
      title,
      sessionDate,
      startTime,
      checkInCode,
      codeExpiresAt,
      records: [],
      createdBy: req.mentor.mentorName || "Mentor",
      createdAt: new Date().toISOString()
    });
    res.status(201).json({ session });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch("/api/mentor/attendance/:id", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const session = await db.attendance.findById(req.params.id, clubId);
    if (!session) return res.status(404).json({ error: "Attendance session not found." });

    const validStatuses = new Set(["present", "absent", "excused", "unmarked"]);
    const updates = Array.isArray(req.body?.records)
      ? req.body.records
      : req.body?.enrollmentNo
        ? [{ enrollmentNo: req.body.enrollmentNo, status: req.body.status }]
        : [];

    if (!updates.length) {
      return res.status(400).json({ error: "Provide enrollmentNo/status or records array." });
    }

    const members = await db.members.findActiveByClub(clubId);
    const memberMap = new Map(members.map(m => [m.enrollmentNo, m.name || ""]));
    const nextMap = new Map((session.records || []).map(r => [r.enrollmentNo, { ...r }]));
    const now = new Date().toISOString();

    for (const u of updates) {
      const enr = normalizeEnrollmentNo(u.enrollmentNo);
      const st = String(u.status || "").toLowerCase();
      if (!enr || !validStatuses.has(st)) continue;
      if (st === "unmarked") {
        nextMap.delete(enr);
      } else {
        const prev = nextMap.get(enr) || {};
        nextMap.set(enr, {
          enrollmentNo: enr,
          studentName: memberMap.get(enr) || prev.studentName || "",
          status: st,
          checkedInAt: prev.checkedInAt || now,
          markedBy: req.mentor.mentorName || "Mentor"
        });
      }
    }

    const updated = await db.attendance.updateRecords(req.params.id, clubId, Array.from(nextMap.values()));
    res.json({ session: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/mentor/attendance/:id", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const deleted = await db.attendance.deleteOne(req.params.id, clubId);
    if (!deleted) return res.status(404).json({ error: "Attendance session not found." });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/student/attendance/checkin", requireStudentAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.student.clubId.toLowerCase();
    const enrollmentNo = req.student.enrollmentNo;
    const code = String(req.body?.code || "").trim();
    const sessionId = String(req.body?.sessionId || "").trim();

    if (!/^\d{4}$/.test(code)) {
      return res.status(400).json({ error: "Enter the 4-digit attendance check-in code." });
    }

    const sessions = await db.attendance.listByClub(clubId);
    const now = Date.now();
    const target = sessions.find(s => {
      if (sessionId && String(s._id) !== sessionId) return false;
      if (!s.checkInCode || s.checkInCode !== code) return false;
      if (s.codeExpiresAt && Date.parse(s.codeExpiresAt) <= now) return false;
      return true;
    });

    if (!target) {
      return res.status(400).json({ error: "Invalid or expired check-in code." });
    }

    const member = await db.members.findOne(clubId, enrollmentNo);
    const records = (target.records || []).filter(r => r.enrollmentNo !== enrollmentNo);
    records.push({
      enrollmentNo,
      studentName: member?.name || "",
      status: "present",
      checkedInAt: new Date().toISOString(),
      markedBy: "self-checkin"
    });

    const updated = await db.attendance.updateRecords(String(target._id), clubId, records);
    res.json({ ok: true, sessionTitle: updated.title, sessionDate: updated.sessionDate });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── In-App Club Join Applications ─────────────────────────────────────────────

function generateClaimCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

app.post("/api/clubs/:clubId/join-requests", async (req, res) => {
  try {
    await connectDB();
    const clubId = String(req.params.clubId || "").toLowerCase().trim();
    const validClub = getClubsList().some(c => (c.clubId || "").toLowerCase() === clubId)
      || getMentorsList().some(m => (m.clubId || "").toLowerCase() === clubId);
    if (!clubId || !validClub) {
      return res.status(404).json({ error: "Club not found." });
    }

    const enrollmentNo = normalizeEnrollmentNo(req.body?.enrollmentNo);
    const studentName = String(req.body?.studentName || "").trim();
    const gradeSection = String(req.body?.gradeSection || "").trim().slice(0, 40);
    const email = String(req.body?.email || "").trim().slice(0, 120);
    const interestNote = String(req.body?.interestNote || "").trim().slice(0, 600);

    if (!enrollmentNo || enrollmentNo.length < 3) {
      return res.status(400).json({ error: "Please enter your valid enrollment number (min 3 characters)." });
    }
    if (!studentName || studentName.length < 2) {
      return res.status(400).json({ error: "Please enter your full name." });
    }

    const existingMember = await db.members.findOne(clubId, enrollmentNo);
    if (existingMember && existingMember.status === "active") {
      return res.status(409).json({ error: "You are already an active member of this club. Sign in via Student Portal." });
    }

    const pendingReq = await db.joinRequests.findPendingByEnrollment(clubId, enrollmentNo);
    if (pendingReq) {
      return res.status(409).json({ error: "An application with this enrollment number is already pending mentor review." });
    }

    const claimCode = generateClaimCode();
    const created = await db.joinRequests.create({
      clubId,
      enrollmentNo,
      studentName,
      gradeSection,
      email,
      interestNote,
      status: "pending",
      claimCode,
      initialPassword: "",
      claimedAt: "",
      reviewedBy: "",
      reviewedAt: "",
      createdAt: new Date().toISOString()
    });

    res.status(201).json({
      request: {
        _id: created._id,
        clubId: created.clubId,
        enrollmentNo: created.enrollmentNo,
        studentName: created.studentName,
        status: created.status,
        claimCode,
        createdAt: created.createdAt
      },
      claimCode,
      message: `Application submitted to ${resolveClubMeta(clubId).name}. Save your claim code (${claimCode}) to pick up your login credentials once approved.`
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Public in-app credential pickup verified by enrollmentNo + claimCode
app.post("/api/clubs/:clubId/join-requests/status", async (req, res) => {
  try {
    await connectDB();
    const clubId = String(req.params.clubId || "").toLowerCase().trim();
    const enrollmentNo = normalizeEnrollmentNo(req.body?.enrollmentNo);
    const claimCode = String(req.body?.claimCode || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");

    if (!clubId || !enrollmentNo || !claimCode) {
      return res.status(400).json({ error: "Club, enrollment number, and claim code are required." });
    }

    const reqItem = await db.joinRequests.findByEnrollmentAndClaimCode(clubId, enrollmentNo, claimCode);
    if (!reqItem) {
      return res.status(404).json({ error: "No matching application found for that enrollment number and claim code." });
    }

    if (reqItem.status !== "approved") {
      return res.json({
        status: reqItem.status,
        studentName: reqItem.studentName,
        enrollmentNo: reqItem.enrollmentNo,
        clubId: reqItem.clubId
      });
    }

    const initialPassword = reqItem.initialPassword || null;
    if (initialPassword) {
      await db.joinRequests.markClaimed(String(reqItem._id), clubId, new Date().toISOString());
    }

    res.json({
      status: "approved",
      studentName: reqItem.studentName,
      enrollmentNo: reqItem.enrollmentNo,
      clubId: reqItem.clubId,
      initialPassword,
      alreadyClaimed: !initialPassword && Boolean(reqItem.claimedAt)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/mentor/join-requests", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const requests = await db.joinRequests.listByClub(clubId);
    res.json({
      requests: requests.map(r => ({
        _id: r._id,
        clubId: r.clubId,
        enrollmentNo: r.enrollmentNo,
        studentName: r.studentName,
        gradeSection: r.gradeSection,
        email: r.email,
        interestNote: r.interestNote,
        status: r.status,
        claimedAt: r.claimedAt,
        reviewedBy: r.reviewedBy,
        reviewedAt: r.reviewedAt,
        createdAt: r.createdAt
      }))
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/mentor/join-requests/:id/decision", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const decision = String(req.body?.decision || "").toLowerCase();
    if (!["approved", "rejected"].includes(decision)) {
      return res.status(400).json({ error: "Decision must be 'approved' or 'rejected'." });
    }

    const reqItem = await db.joinRequests.findById(req.params.id, clubId);
    if (!reqItem) return res.status(404).json({ error: "Join request not found." });
    if (reqItem.status !== "pending") {
      return res.status(400).json({ error: `Request already ${reqItem.status}.` });
    }

    const now = new Date().toISOString();
    const reviewer = req.mentor.mentorName || "Club Mentor";

    if (decision === "rejected") {
      const updated = await db.joinRequests.updateDecision(req.params.id, clubId, {
        status: "rejected",
        initialPassword: "",
        reviewedBy: reviewer,
        reviewedAt: now
      });
      return res.json({ request: updated });
    }

    let grade = reqItem.gradeSection || "";
    let section = "";
    const gsMatch = grade.match(/^(?:grade\s*)?(\d{1,2})\s*[-/\s]*([A-Za-z])?$/i);
    if (gsMatch) {
      grade = gsMatch[1];
      section = (gsMatch[2] || "").toUpperCase();
    }

    const generatedPassword = generateReadableStudentPassword(clubId);
    const passwordHash = bcrypt.hashSync(generatedPassword, 10);
    const { member } = await db.members.upsertMember({
      clubId,
      enrollmentNo: reqItem.enrollmentNo,
      name: reqItem.studentName,
      grade,
      section,
      passwordHash,
      role: "member",
      addedBy: "join_request",
      addedAt: now
    });

    const updated = await db.joinRequests.updateDecision(req.params.id, clubId, {
      status: "approved",
      initialPassword: generatedPassword,
      reviewedBy: reviewer,
      reviewedAt: now
    });

    const clubMeta = resolveClubMeta(clubId);
    const emailSent = await sendJoinWelcomeEmail({
      toEmail: reqItem.email,
      studentName: reqItem.studentName,
      clubName: `${clubMeta.name} Club`,
      enrollmentNo: reqItem.enrollmentNo,
      password: generatedPassword
    });

    res.json({
      request: { ...updated, initialPassword: undefined },
      member: {
        enrollmentNo: member.enrollmentNo,
        name: member.name,
        grade: member.grade,
        section: member.section,
        role: member.role,
        status: member.status
      },
      generatedPassword,
      emailSent,
      studentEmail: reqItem.email || "",
      message: `${reqItem.studentName} (${reqItem.enrollmentNo}) approved! Initial password: ${generatedPassword}${emailSent ? " (emailed automatically)" : " (available via student Claim Code lookup)"}`
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Shared Resources & Files Library ──────────────────────────────────────────

app.get("/api/club-space/resources", requireClubParticipant, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.participant.clubId.toLowerCase();
    const [pinned, chatMsgs] = await Promise.all([
      db.resources.listByClub(clubId),
      db.messages.findGroupAttachments(clubId)
    ]);

    const chatFiles = chatMsgs.map(m => ({
      messageId: String(m._id),
      name: m.attachment?.name || "Attachment",
      url: m.attachment?.url || "",
      size: Number(m.attachment?.size || 0),
      mimeType: m.attachment?.mimeType || "application/octet-stream",
      sharedBy: m.senderName || m.senderId || "Member",
      createdAt: m.createdAt
    }));

    res.json({ resources: pinned, chatFiles });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/mentor/resources", requireAuth, (req, res) => {
  const handleSave = async () => {
    try {
      await connectDB();
      const clubId = req.mentor.clubId.toLowerCase();
      const title = String(req.body?.title || req.file?.originalname || "").trim();
      const description = String(req.body?.description || "").trim().slice(0, 400);
      const category = String(req.body?.category || "Guide").trim().slice(0, 40) || "Guide";
      const createdAt = new Date().toISOString();

      if (!title || title.length > 140) {
        return res.status(400).json({ error: "Resource title is required (max 140 chars)." });
      }

      if (req.file) {
        const stored = await storeUploadedAttachment(clubId, req.file);
        const resource = await db.resources.create({
          clubId,
          title,
          description,
          category,
          kind: "file",
          url: stored.url,
          fileId: stored.fileId || "",
          fileName: stored.name,
          mimeType: stored.mimeType,
          size: stored.size,
          createdBy: req.mentor.mentorName || "Club Mentor",
          createdAt
        });
        return res.status(201).json({ resource });
      }

      const rawUrl = String(req.body?.url || "").trim();
      if (!/^https?:\/\/\S+$/i.test(rawUrl)) {
        return res.status(400).json({ error: "Provide a valid http/https URL or upload a file." });
      }

      const resource = await db.resources.create({
        clubId,
        title,
        description,
        category,
        kind: "link",
        url: rawUrl,
        fileId: "",
        fileName: "",
        mimeType: "",
        size: 0,
        createdBy: req.mentor.mentorName || "Club Mentor",
        createdAt
      });
      res.status(201).json({ resource });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };

  if (req.is("multipart/form-data")) {
    return chatFileUpload.single("file")(req, res, err => {
      if (err) return res.status(400).json({ error: err.message || "File upload failed (max 15MB)." });
      handleSave();
    });
  }
  handleSave();
});

app.delete("/api/mentor/resources/:id", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const deleted = await db.resources.deleteOne(req.params.id, clubId);
    if (!deleted) return res.status(404).json({ error: "Resource not found." });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Club Events & RSVPs ───────────────────────────────────────────────────────

function formatEventWithCounts(ev, viewerEnrollmentNo) {
  const rsvps = ev.rsvps || [];
  let going = 0;
  let maybe = 0;
  let declined = 0;
  let myRsvp = null;
  for (const r of rsvps) {
    if (r.status === "going") going += 1;
    else if (r.status === "maybe") maybe += 1;
    else if (r.status === "declined") declined += 1;
    if (viewerEnrollmentNo && r.enrollmentNo === viewerEnrollmentNo) myRsvp = r.status;
  }
  return { ...ev, counts: { going, maybe, declined }, myRsvp };
}

app.get("/api/club-space/events", requireClubParticipant, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.participant.clubId.toLowerCase();
    const viewerId = req.participant.kind === "student" ? req.participant.enrollmentNo : null;
    const list = await db.events.listByClub(clubId);
    res.json({ events: list.map(ev => formatEventWithCounts(ev, viewerId)) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/mentor/events", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const title = String(req.body?.title || "").trim();
    const description = String(req.body?.description || "").trim().slice(0, 600);
    const eventDate = String(req.body?.eventDate || "").trim();
    const startTime = String(req.body?.startTime || "").trim().slice(0, 30);
    const location = String(req.body?.location || "").trim().slice(0, 120);

    if (!title || title.length > 140) {
      return res.status(400).json({ error: "Event title is required (max 140 chars)." });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) {
      return res.status(400).json({ error: "Event date must use YYYY-MM-DD format." });
    }

    const created = await db.events.create({
      clubId,
      title,
      description,
      eventDate,
      startTime,
      location,
      rsvps: [],
      createdBy: req.mentor.mentorName || "Club Mentor",
      createdAt: new Date().toISOString()
    });
    res.status(201).json({ event: formatEventWithCounts(created, null) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/mentor/events/:id", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const deleted = await db.events.deleteOne(req.params.id, clubId);
    if (!deleted) return res.status(404).json({ error: "Event not found." });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/student/events/:id/rsvp", requireStudentAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.student.clubId.toLowerCase();
    const enrollmentNo = req.student.enrollmentNo;
    const status = String(req.body?.status || "").toLowerCase();
    if (!["going", "maybe", "declined"].includes(status)) {
      return res.status(400).json({ error: "RSVP status must be going, maybe, or declined." });
    }

    const member = await db.members.findOne(clubId, enrollmentNo);
    const updated = await db.events.upsertRsvp(req.params.id, clubId, {
      enrollmentNo,
      studentName: member?.name || enrollmentNo,
      status,
      updatedAt: new Date().toISOString()
    });
    if (!updated) return res.status(404).json({ error: "Event not found." });

    res.json({ event: formatEventWithCounts(updated, enrollmentNo) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Student Self-Service Password Change ──────────────────────────────────────

app.post("/api/student/change-password", requireStudentAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.student.clubId.toLowerCase();
    const enrollmentNo = req.student.enrollmentNo;
    const currentPassword = String(req.body?.currentPassword || "");
    const newPassword = String(req.body?.newPassword || "").trim();

    if (!currentPassword) {
      return res.status(400).json({ error: "Current password is required." });
    }
    if (newPassword.length < 4 || newPassword.length > 64) {
      return res.status(400).json({ error: "New password must be 4–64 characters long." });
    }

    const member = await db.members.findOne(clubId, enrollmentNo);
    if (!member || member.status === "revoked") {
      return res.status(403).json({ error: "Active membership not found." });
    }

    const settings = await db.settings.findByClub(clubId);
    const hashToCheck = member.passwordHash || settings?.memberPasswordHash;
    if (!hashToCheck || !bcrypt.compareSync(currentPassword, hashToCheck)) {
      return res.status(401).json({ error: "Current password is incorrect." });
    }

    const nextHash = bcrypt.hashSync(newPassword, 10);
    await db.members.updatePassword(clubId, enrollmentNo, nextHash);
    res.json({ ok: true, message: "Your personal club password has been updated." });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Achievement Badges & Honors ───────────────────────────────────────────────

app.get("/api/club-space/badges", requireClubParticipant, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.participant.clubId.toLowerCase();
    const enr = req.query.enrollmentNo ? normalizeEnrollmentNo(req.query.enrollmentNo) : undefined;
    const badges = await db.badges.listByClub(clubId, enr || undefined);
    res.json({ badges });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/mentor/badges", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const enrollmentNo = normalizeEnrollmentNo(req.body?.enrollmentNo);
    const title = String(req.body?.title || "").trim();
    const icon = String(req.body?.icon || "award").trim().slice(0, 32) || "award";
    const note = String(req.body?.note || "").trim().slice(0, 240);

    if (!enrollmentNo) return res.status(400).json({ error: "Select a member to award." });
    if (!title || title.length > 80) return res.status(400).json({ error: "Badge title is required (max 80 chars)." });

    const member = await db.members.findOne(clubId, enrollmentNo);
    if (!member) return res.status(404).json({ error: "Member not found in this club." });

    const badge = await db.badges.create({
      clubId,
      enrollmentNo,
      studentName: member.name || enrollmentNo,
      title,
      icon,
      note,
      awardedBy: req.mentor.mentorName || "Club Mentor",
      awardedAt: new Date().toISOString()
    });
    res.status(201).json({ badge });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/mentor/badges/:id", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const deleted = await db.badges.deleteOne(req.params.id, clubId);
    if (!deleted) return res.status(404).json({ error: "Badge not found." });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Admin Cross-Club Analytics Overview ───────────────────────────────────────

app.get("/api/admin/overview", requireAdmin, async (_req, res) => {
  try {
    await connectDB();
    const clubs = getClubsList();
    const mentors = getMentorsList();
    const clubMetaMap = new Map(clubs.map(c => [(c.clubId || "").toLowerCase(), c]));
    const mentorMap = new Map(mentors.map(m => [(m.clubId || "").toLowerCase(), m]));
    const allIds = Array.from(new Set([...clubMetaMap.keys(), ...mentorMap.keys()]));

    const stats = await db.getAdminStats(allIds);
    const enrichedClubs = stats.clubs.map(row => {
      const meta = clubMetaMap.get(row.clubId) || {};
      const m = mentorMap.get(row.clubId) || {};
      return {
        ...row,
        name: meta.name || m.name || row.clubId,
        formattedName: meta.formattedName || meta.name || m.name || row.clubId,
        mentorName: meta.mentorName || m.mentorName || "",
        category: meta.category || "General",
        color: meta.color || "#1B2A3A",
        order: meta.order || 99
      };
    }).sort((a, b) => (a.order || 99) - (b.order || 99));

    res.json({ totals: stats.totals, clubs: enrichedClubs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/health — database & service health check
app.get("/api/health", async (_req, res) => {
  try {
    await connectDB();
  } catch {}
  const status = db.getStatus();
  res.status(status.ok ? 200 : 503).json(status);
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
