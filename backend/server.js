"use strict";
if (!process.env.VERCEL) {
  require("dotenv").config({ path: require("path").join(__dirname, ".env") });
}

const express       = require("express");
const cors          = require("cors");
const bcrypt        = require("bcryptjs");
const jwt           = require("jsonwebtoken");
const multer        = require("multer");
const path          = require("path");
const fs            = require("fs");
const crypto        = require("crypto");
const { v4: uuidv4 } = require("uuid");
const cloudinary    = require("cloudinary").v2;

// Cache invalidation hook (CDN Cache-Control is used instead of per-Lambda memory maps)
function invalidateCache() {}

// ─── Rate Limiter (Postgres-backed across serverless instances) ───────────────
const _chatHitsFallback = new Map();
function makeRateLimiter(prefix, maxRequests, windowMs = 60 * 1000, errorMsg = null) {
  return async (req, res, next) => {
    const ip = normalizeClientIp(req.ip);
    try {
      await connectDB();
      const resLimit = await db.rateLimits.consumeWindowLimit(`${prefix}:${ip}`, maxRequests, windowMs);
      if (!resLimit.allowed) {
        res.setHeader("Retry-After", resLimit.secondsLeft);
        return res.status(429).json({
          error: errorMsg || `Too many requests. Please wait ${resLimit.secondsLeft}s and try again.`,
          response: errorMsg || `Too many messages! Give it ${resLimit.secondsLeft} second${resLimit.secondsLeft !== 1 ? "s" : ""} and try again.`
        });
      }
      return next();
    } catch {
      const now = Date.now();
      const key = `${prefix}:${ip}`;
      const entry = _chatHitsFallback.get(key) || { count: 0, start: now };
      if (_chatHitsFallback.size > 5000) _chatHitsFallback.clear();
      if (now - entry.start > windowMs) {
        _chatHitsFallback.set(key, { count: 1, start: now });
        return next();
      }
      entry.count += 1;
      _chatHitsFallback.set(key, entry);
      if (entry.count > maxRequests) {
        const secondsLeft = Math.ceil((windowMs - (now - entry.start)) / 1000);
        res.setHeader("Retry-After", secondsLeft);
        return res.status(429).json({
          error: errorMsg || `Too many requests. Please wait ${secondsLeft}s and try again.`,
          response: errorMsg || `Too many messages! Give it ${secondsLeft} second${secondsLeft !== 1 ? "s" : ""} and try again.`
        });
      }
      return next();
    }
  };
}
const chatRateLimit = makeRateLimiter("chat", 30, 60 * 1000);
const aiRateLimit = makeRateLimiter("ai_gen", 15, 60 * 1000);
const joinRateLimit = makeRateLimiter("join", 10, 60 * 1000);
const claimRateLimit = makeRateLimiter("claim", 10, 5 * 60 * 1000);
const checkinRateLimit = makeRateLimiter("checkin", 10, 5 * 60 * 1000);

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

// ─── Config & Data Files ──────────────────────────────────────────────────────
const PORT         = process.env.PORT || 3001;
const IS_PROD      = process.env.NODE_ENV === "production" || Boolean(process.env.VERCEL);
const JWT_SECRET   = process.env.JWT_SECRET || (IS_PROD
  ? (() => { throw new Error("FATAL: JWT_SECRET environment variable must be set in production."); })()
  : crypto.randomBytes(32).toString("hex"));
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
app.disable("x-powered-by");
app.set("trust proxy", 1);

app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", req.path === "/parent.html" ? "no-referrer" : "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(self), microphone=(), geolocation=()");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https://res.cloudinary.com https://images.unsplash.com; connect-src 'self' https://res.cloudinary.com; object-src 'none'; base-uri 'self'; frame-ancestors 'self'"
  );
  if (IS_PROD) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
});

const EXPLICIT_ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map(s => s.trim())
  .filter(Boolean);

app.use(cors({
  origin(origin, callback) {
    if (!origin) return callback(null, true);
    if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return callback(null, true);
    if (EXPLICIT_ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
    if (process.env.VERCEL_URL && origin === `https://${process.env.VERCEL_URL}`) return callback(null, true);
    if (process.env.VERCEL_BRANCH_URL && origin === `https://${process.env.VERCEL_BRANCH_URL}`) return callback(null, true);
    if (process.env.VERCEL_PROJECT_PRODUCTION_URL) {
      if (origin === `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`) return callback(null, true);
      const prodSlug = String(process.env.VERCEL_PROJECT_PRODUCTION_URL).replace(/\.vercel\.app$/i, "");
      if (prodSlug && origin.startsWith(`https://${prodSlug}-`) && origin.endsWith(".vercel.app")) {
        return callback(null, true);
      }
    }
    return callback(null, false);
  },
  credentials: true
}));
app.use(express.json({ limit: "4mb" }));

// Block accidental static/HTTP reads of backend source, secrets, dotfiles, tests, or config
app.use((req, res, next) => {
  const p = String(req.path || "").toLowerCase();
  if (
    p === "/backend" ||
    p.startsWith("/backend/") ||
    p === "/api/index.js" ||
    p.includes("/.") ||
    p.startsWith("/node_modules/") ||
    p.startsWith("/tests/") ||
    p.startsWith("/test-results/") ||
    p.startsWith("/playwright-report/") ||
    p === "/package.json" ||
    p === "/package-lock.json" ||
    p === "/playwright.config.js" ||
    p === "/vercel.json" ||
    p === "/load_test.yml" ||
    p === "/serve_start.py" ||
    /\.(md|txt|yml|yaml|sql|py)$/i.test(p)
  ) {
    return res.status(404).end();
  }
  next();
});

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
  app.get(["/onboard", "/onboard/"], (_req, res) => {
    res.sendFile(path.join(__dirname, "..", "onboard.html"));
  });
  app.get(["/portal", "/portal/", "/login"], (_req, res) => {
    res.sendFile(path.join(__dirname, "portal", "mentor.html"));
  });
  const legacyClubMap = {
    teded: "teded",
    robotics: "robotics",
    cookery: "cookery",
    drama: "theatre",
    eco: "eco",
    technogrades: "technocrates",
    literary: "literary"
  };
  Object.entries(legacyClubMap).forEach(([folder, clubSlug]) => {
    app.get(`/${folder}/${folder}.html`, (req, res) => {
      const qs = new URLSearchParams(req.query);
      qs.set("club", clubSlug);
      res.redirect(302, `/club.html?${qs.toString()}`);
    });
  });
  app.use("/uploads", express.static(UPLOAD_DIR, {
    setHeaders(res, filePath) {
      res.setHeader("X-Content-Type-Options", "nosniff");
      if (!/\.(jpe?g|png|webp|gif)$/i.test(filePath)) {
        res.setHeader("Content-Disposition", "attachment");
      }
    }
  }));
  app.use("/portal", express.static(path.join(__dirname, "portal")));
  app.use("/", express.static(path.join(__dirname, "..")));
}

// ─── Unified Database Layer (Neon / Local Postgres / Embedded PGlite) ──────
const db = require("./db");

let _dbClubsCache = [];
const _dbClubsCacheBySchool = new Map();
const _clubsCacheFetchedAt = new Map();
const _clubsCacheInflight = new Map();
const CLUBS_CACHE_TTL_MS = 60 * 1000;
let _tenantDomainCache = [];
async function syncClubsCache(schoolId = "ccws", { force = true } = {}) {
  const cleanSchool = String(schoolId || "ccws").trim().toLowerCase() || "ccws";
  if (!db.isReady()) return _dbClubsCacheBySchool.get(cleanSchool) || _dbClubsCache;
  const lastAt = _clubsCacheFetchedAt.get(cleanSchool) || 0;
  if (!force && lastAt > 0 && (Date.now() - lastAt) < CLUBS_CACHE_TTL_MS) {
    return _dbClubsCacheBySchool.get(cleanSchool) || _dbClubsCache;
  }
  if (_clubsCacheInflight.has(cleanSchool)) {
    return _clubsCacheInflight.get(cleanSchool);
  }
  const promise = (async () => {
    try {
      const [clubsRows, schoolsRows] = await Promise.all([
        db.clubs.findAll({ schoolId: cleanSchool, includeInactive: true }),
        db.schoolConfig.listSchools().catch(() => [])
      ]);
      _dbClubsCacheBySchool.set(cleanSchool, clubsRows);
      if (cleanSchool === "ccws") _dbClubsCache = clubsRows;
      _tenantDomainCache = Array.isArray(schoolsRows) ? schoolsRows : [];
      _clubsCacheFetchedAt.set(cleanSchool, Date.now());
    } catch (err) {
      console.warn("syncClubsCache warning:", err.message);
    } finally {
      _clubsCacheInflight.delete(cleanSchool);
    }
    return _dbClubsCacheBySchool.get(cleanSchool) || [];
  })();
  _clubsCacheInflight.set(cleanSchool, promise);
  return promise;
}

function getDossierSigningKey() {
  return process.env.DOSSIER_SIGNING_SECRET || JWT_SECRET;
}

function stableStringify(val) {
  if (val === null || typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return "[" + val.map(v => v === undefined ? "null" : stableStringify(v)).join(",") + "]";
  const keys = Object.keys(val).filter(k => val[k] !== undefined).sort();
  return "{" + keys.map(k => JSON.stringify(k) + ":" + stableStringify(val[k])).join(",") + "}";
}

function resolveTenantSchoolId(req) {
  const fromJwt = req?.admin?.schoolId || req?.mentor?.schoolId || req?.student?.schoolId;
  if (fromJwt) return String(fromJwt).toLowerCase().trim();

  if (!IS_PROD && process.env.ALLOW_TENANT_QUERY_OVERRIDE === "1") {
    const rawExplicit = req?.query?.school || req?.query?.schoolId || req?.body?.schoolId || req?.headers?.["x-school-id"];
    if (rawExplicit && typeof rawExplicit === "string") {
      const clean = rawExplicit.toLowerCase().trim().replace(/[^a-z0-9_-]/g, "");
      if (clean.length >= 2) return clean;
    }
  }

  const host = String(req?.headers?.host || "")
    .split(":")[0]
    .trim()
    .toLowerCase();
  if (host && host !== "localhost" && host !== "127.0.0.1" && _tenantDomainCache.length) {
    const exact = _tenantDomainCache.find(s => s.customDomain && s.customDomain.toLowerCase() === host);
    if (exact?.schoolId) return exact.schoolId;
    if (!host.endsWith(".vercel.app")) {
      const sub = host.split(".")[0];
      const bySub = _tenantDomainCache.find(s => s.schoolId && s.schoolId.toLowerCase() === sub);
      if (bySub?.schoolId) return bySub.schoolId;
    }
  }
  return "ccws";
}

async function connectDB() {
  await db.connect(resolveClubMeta);
  await syncClubsCache("ccws", { force: false });
}

function generateReadableStudentPassword(clubId) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let suffix = "";
  for (let i = 0; i < 8; i++) suffix += chars[crypto.randomInt(0, chars.length)];
  return (clubId || "CCW").slice(0, 3).toUpperCase() + "-" + suffix;
}

function generateStrongMentorPassword(prefix = "SCH") {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789!@#";
  const clean = String(prefix || "SCH").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6) || "SCH";
  let out = `${clean}-`;
  for (let i = 0; i < 8; i++) out += chars[crypto.randomInt(0, chars.length)];
  return out;
}

async function runGroqWithBudget({
  groqClient,
  messages,
  models = ["qwen/qwen3.8-27b", "openai/gpt-oss-120b"],
  temperature = 0.4,
  maxTokens = 280,
  topP = 1,
  totalBudgetMs = 6000,
  label = "Groq"
}) {
  const startedAt = Date.now();
  let lastError = null;
  for (const model of models) {
    const elapsed = Date.now() - startedAt;
    const remaining = totalBudgetMs - elapsed;
    if (remaining < 800) break;
    const stepTimeout = Math.min(remaining, 3200);
    let timer = null;
    try {
      const completion = await Promise.race([
        groqClient.chat.completions.create({
          messages,
          model,
          temperature,
          max_tokens: maxTokens,
          top_p: topP
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${label} model timeout`)), stepTimeout);
        })
      ]);
      if (timer) clearTimeout(timer);
      const text = completion?.choices?.[0]?.message?.content?.trim();
      if (text) return { text, modelUsed: model, error: null };
    } catch (err) {
      if (timer) clearTimeout(timer);
      lastError = err;
      console.warn(`${label} model '${model}' failed:`, err.message);
    }
  }
  return { text: "", modelUsed: "", error: lastError };
}

// ─── Auth Middleware & JWT Lifecycle (jti + Postgres Revocation) ──────────────
function issueJwt(payload, expiresIn) {
  return jwt.sign(
    {
      ...payload,
      schoolId: payload.schoolId || "ccws",
      jti: uuidv4()
    },
    JWT_SECRET,
    { expiresIn }
  );
}

async function isJwtRevoked(payload) {
  if (!payload) return false;
  await connectDB();
  if (payload.jti && (await db.security.isTokenRevoked(payload.jti))) return true;
  if (payload.iat) {
    const schoolId = payload.schoolId || "ccws";
    let subjectKey = "";
    if (payload.role === "admin" || payload.role === "superadmin") subjectKey = "admin";
    else if ((!payload.role || payload.role === "mentor") && payload.clubId) subjectKey = `mentor:${String(payload.clubId).toLowerCase()}`;
    else if (payload.role === "student" && payload.clubId && payload.enrollmentNo) {
      subjectKey = `student:${String(payload.clubId).toLowerCase()}:${String(payload.enrollmentNo).toUpperCase()}`;
    }
    if (subjectKey && (await db.security.isTokenIssuedBeforeInvalidation(schoolId, subjectKey, payload.iat))) {
      return true;
    }
  }
  return false;
}

async function requireAuth(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Missing or invalid Authorization header" });
  }
  try {
    const payload = jwt.verify(header.slice(7), JWT_SECRET);
    if (!payload || !payload.clubId || (payload.role && payload.role !== "mentor")) {
      return res.status(403).json({ error: "Mentor access required" });
    }
    if (await isJwtRevoked(payload)) {
      return res.status(401).json({ error: "Session has been signed out or revoked" });
    }
    req.mentor = payload;
    next();
  } catch (err) {
    if (err?.name === "JsonWebTokenError" || err?.name === "TokenExpiredError" || err?.name === "NotBeforeError") {
      return res.status(401).json({ error: "Invalid or expired token" });
    }
    return res.status(503).json({ error: "Authentication service temporarily unavailable" });
  }
}

async function requireAdmin(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Missing or invalid Authorization header" });
  }
  try {
    const payload = jwt.verify(header.slice(7), JWT_SECRET);
    if (payload.role !== "admin" && payload.role !== "superadmin") return res.status(403).json({ error: "Admin access required" });
    if (!payload.schoolId || !String(payload.schoolId).trim()) {
      return res.status(401).json({ error: "Admin token missing school scope. Please sign in again." });
    }
    if (await isJwtRevoked(payload)) {
      return res.status(401).json({ error: "Session has been signed out or revoked" });
    }
    req.admin = payload;
    next();
  } catch (err) {
    if (err?.name === "JsonWebTokenError" || err?.name === "TokenExpiredError" || err?.name === "NotBeforeError") {
      return res.status(401).json({ error: "Invalid or expired token" });
    }
    return res.status(503).json({ error: "Authentication service temporarily unavailable" });
  }
}

async function requireStudentAuth(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Missing or invalid Authorization header" });
  }
  try {
    const payload = jwt.verify(header.slice(7), JWT_SECRET);
    if (payload.role !== "student" || !payload.clubId || !payload.enrollmentNo) {
      return res.status(403).json({ error: "Student access required" });
    }
    if (await isJwtRevoked(payload)) {
      return res.status(401).json({ error: "Session has been signed out or revoked" });
    }
    await connectDB();
    const schoolId = payload.schoolId || "ccws";
    const member = await db.members.findOne(payload.clubId.toLowerCase(), payload.enrollmentNo, schoolId);
    if (!member || member.status === "revoked") {
      return res.status(403).json({ error: "Membership is inactive or revoked." });
    }
    req.student = { ...payload, schoolId };
    next();
  } catch (err) {
    if (err?.name === "JsonWebTokenError" || err?.name === "TokenExpiredError" || err?.name === "NotBeforeError") {
      return res.status(401).json({ error: "Invalid or expired token" });
    }
    return res.status(503).json({ error: "Authentication service temporarily unavailable" });
  }
}

async function requireClubParticipant(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Missing or invalid Authorization header" });
  }
  try {
    const payload = jwt.verify(header.slice(7), JWT_SECRET);
    if (await isJwtRevoked(payload)) {
      return res.status(401).json({ error: "Session has been signed out or revoked" });
    }
    const schoolId = payload.schoolId || "ccws";
    if (payload.role === "student") {
      await connectDB();
      const member = await db.members.findOne(payload.clubId.toLowerCase(), payload.enrollmentNo, schoolId);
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
        schoolId,
        clubId: payload.clubId.toLowerCase(),
        enrollmentNo: member.enrollmentNo,
        name: member.name || member.enrollmentNo,
        badge
      };
      return next();
    }
    if (payload.clubId && (!payload.role || payload.role === "mentor")) {
      req.participant = {
        kind: "mentor",
        schoolId,
        clubId: payload.clubId.toLowerCase(),
        enrollmentNo: "MENTOR",
        name: payload.mentorName || "Club Mentor",
        badge: "Mentor"
      };
      return next();
    }
    return res.status(403).json({ error: "Club member or mentor access required." });
  } catch (err) {
    if (err?.name === "JsonWebTokenError" || err?.name === "TokenExpiredError" || err?.name === "NotBeforeError") {
      return res.status(401).json({ error: "Invalid or expired token" });
    }
    return res.status(503).json({ error: "Authentication service temporarily unavailable" });
  }
}

// ─── Multer Storage (Images Only — Cloudinary CDN primary via memory stream) ──
const ALLOWED_IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif"]);
const ALLOWED_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
function hasValidImageMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return true; // JPEG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return true; // PNG
  if (buf.subarray(0, 4).toString("ascii") === "GIF8") return true; // GIF
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return true; // WEBP
  return false;
}
function verifyUploadedFileMagic(file) {
  const ext = path.extname(file?.originalname || "").toLowerCase();
  const buf = file?.buffer;
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
  if (ALLOWED_IMAGE_EXTS.has(ext)) return hasValidImageMagic(buf);
  if (ext === ".pdf") return buf.subarray(0, 5).toString("ascii") === "%PDF-";
  if ([".zip", ".docx", ".xlsx", ".pptx", ".odt", ".ods", ".odp"].includes(ext)) {
    return buf[0] === 0x50 && buf[1] === 0x4B;
  }
  if ([".doc", ".xls", ".ppt"].includes(ext)) {
    return buf[0] === 0xD0 && buf[1] === 0xCF && buf[2] === 0x11 && buf[3] === 0xE0;
  }
  if ([".txt", ".csv", ".md"].includes(ext)) {
    return !buf.subarray(0, 512).includes(0x00);
  }
  return false;
}
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 12 }, // 10MB per image, max 12 files
  fileFilter(_req, file, cb) {
    const ext = path.extname(file.originalname || "").toLowerCase();
    if (ALLOWED_IMAGE_MIMES.has(file.mimetype) && ALLOWED_IMAGE_EXTS.has(ext)) {
      cb(null, true);
    } else {
      cb(new Error("Only raster image files (JPG, PNG, WEBP, GIF) are allowed"));
    }
  }
});

// ─── Multer Storage for Chat/Resource File Transfers (Strict Allowlist) ────────
const ALLOWED_FILE_EXTS = new Set([
  ".jpg", ".jpeg", ".png", ".webp", ".gif",
  ".pdf", ".txt", ".csv", ".md",
  ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".odt", ".ods", ".odp", ".zip"
]);
const BLOCKED_FILE_MIMES = new Set([
  "text/html", "application/xhtml+xml", "image/svg+xml",
  "text/javascript", "application/javascript", "application/x-javascript",
  "application/xml", "text/xml"
]);
const chatFileUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }, // 15MB per file
  fileFilter(_req, file, cb) {
    const ext = path.extname(file.originalname || "").toLowerCase();
    const mime = String(file.mimetype || "").toLowerCase();
    if (BLOCKED_FILE_MIMES.has(mime) || !ALLOWED_FILE_EXTS.has(ext)) {
      cb(new Error("File type not permitted. Upload images, PDFs, Office docs, TXT/CSV, or ZIP archives."));
    } else {
      cb(null, true);
    }
  }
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

async function storeUploadedAttachment(clubId, file, meta = {}) {
  const originalName = file.originalname || "attachment";
  const mimeType = file.mimetype || "application/octet-stream";
  const size = file.size || file.buffer?.length || 0;
  const schoolId = meta.schoolId || "ccws";

  if (hasCloudinaryConfig()) {
    const isPrivateEntity = !["activity", "brand"].includes(String(meta.entityType || "chat"));
    const uploaded = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        {
          folder: `school_clubs/${schoolId}/${clubId}/attachments`,
          resource_type: "auto",
          type: isPrivateEntity ? "authenticated" : "upload",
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
    if (!uploaded || !uploaded.secure_url) {
      throw new Error("Cloudinary upload succeeded without returning secure_url");
    }

    const deliveryUrl = isPrivateEntity
      ? cloudinary.url(uploaded.public_id, {
          resource_type: uploaded.resource_type || "image",
          type: "authenticated",
          sign_url: true,
          secure: true
        })
      : uploaded.secure_url;

    await connectDB();
    const record = await db.clubFiles.createMetadata({
      schoolId,
      clubId,
      storageProvider: "cloudinary",
      storageKey: uploaded.public_id || "",
      url: deliveryUrl,
      fileName: originalName,
      mimeType,
      sizeBytes: uploaded.bytes || size,
      entityType: meta.entityType || "chat",
      entityId: meta.entityId || "",
      uploadedByRole: meta.uploadedByRole || "mentor",
      uploadedById: meta.uploadedById || "",
      createdAt: new Date().toISOString()
    });

    return {
      storage: "cloudinary",
      fileId: record._id,
      storageKey: record.storageKey,
      url: record.url,
      name: record.fileName,
      size: record.sizeBytes,
      mimeType: record.mimeType
    };
  }

  if (process.env.VERCEL && process.env.DISABLE_CLOUDINARY_ATTACHMENTS !== "1") {
    throw new Error("Cloudinary attachment storage is not configured.");
  }

  await connectDB();
  const doc = await db.chatFiles.create({
    schoolId,
    clubId,
    name: originalName,
    mimeType,
    size,
    dataBuffer: file.buffer,
    createdAt: new Date().toISOString()
  });
  await db.clubFiles.createMetadata({
    id: String(doc._id),
    schoolId,
    clubId,
    storageProvider: "db_fallback",
    storageKey: String(doc._id),
    url: `/api/club-space/files/${doc._id}`,
    fileName: originalName,
    mimeType,
    sizeBytes: size,
    entityType: meta.entityType || "chat",
    entityId: meta.entityId || "",
    uploadedByRole: meta.uploadedByRole || "mentor",
    uploadedById: meta.uploadedById || "",
    createdAt: new Date().toISOString()
  });
  const baseUrl = `/api/club-space/files/${doc._id}`;
  const isActivity = (meta.entityType || "") === "activity";
  const pvExp = Math.floor(Date.now() / 1000) + 24 * 3600;
  const pvSig = isActivity
    ? crypto.createHmac("sha256", getDossierSigningKey()).update(`${schoolId}:${doc._id}:${pvExp}`).digest("hex").slice(0, 24)
    : "";
  const url = isActivity ? `${baseUrl}?pv=${pvExp}.${pvSig}` : baseUrl;
  return {
    storage: "db_fallback",
    fileId: String(doc._id),
    url,
    name: doc.name,
    size: doc.size,
    mimeType: doc.mimeType
  };
}

// ─── Optional Transactional Email Delivery (Resend API) ───────────────────────
async function sendJoinWelcomeEmail({ toEmail, studentName, clubName, enrollmentNo, password, brandLabel = "School Clubs" }) {
  if (!process.env.RESEND_API_KEY || !toEmail) return false;
  try {
    const safeBrand = String(brandLabel || "School Clubs").trim().slice(0, 60);
    const fromAddr = process.env.MAIL_FROM || `${safeBrand} <onboarding@resend.dev>`;
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`
      },
      body: JSON.stringify({
        from: fromAddr,
        to: [toEmail],
        subject: `Welcome to ${clubName} — Your ${safeBrand} Login`,
        text: `Hi ${studentName},\n\nYour application to join ${clubName} has been approved!\n\nClub: ${clubName}\nEnrollment ID: ${enrollmentNo}\nInitial Password: ${password}\n\nSign in via the Student Portal. If you ever need a password reset, ask your club mentor.\n`
      })
    });
    return res.ok;
  } catch (err) {
    console.warn("Join welcome email failed:", err.message);
    return false;
  }
}

// ─── Login Rate Limiter & Lockout (Postgres auth_security_events, Cross-Lambda) ──
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000;
const WINDOW_DURATION_MS = 15 * 60 * 1000;

function normalizeClientIp(rawIp) {
  return String(rawIp || "unknown").split(",")[0].trim() || "unknown";
}

function getActorRoleFromTarget(targetKey) {
  if (targetKey === "admin") return "admin";
  if (String(targetKey).startsWith("mentor:")) return "mentor";
  return "student";
}

async function checkLoginRateLimit(ip, targetKey, schoolId = "ccws") {
  const ipKey = `${normalizeClientIp(ip)}:${targetKey}`;
  const acctKey = `acct:${targetKey}`;
  await connectDB();
  const [ipRes, acctRes] = await Promise.all([
    db.security.checkLoginLockout(ipKey, targetKey, WINDOW_DURATION_MS, schoolId),
    db.security.checkLoginLockout(acctKey, targetKey, WINDOW_DURATION_MS, schoolId)
  ]);
  if (acctRes.isLocked && (!ipRes.isLocked || (acctRes.secondsLeft || 0) >= (ipRes.secondsLeft || 0))) {
    return acctRes;
  }
  return ipRes.isLocked ? ipRes : { isLocked: false, count: Math.max(ipRes.count || 0, acctRes.count || 0) };
}

async function recordFailedLogin(ip, targetKey, userAgent = "", schoolId = "ccws") {
  const cleanIp = normalizeClientIp(ip);
  const ipKey = `${cleanIp}:${targetKey}`;
  const acctKey = `acct:${targetKey}`;
  const actorRole = getActorRoleFromTarget(targetKey);
  await connectDB();
  const [ipRec, acctRec] = await Promise.all([
    db.security.recordFailedLogin({
      attemptKey: ipKey,
      targetKey,
      actorRole,
      ipAddress: cleanIp,
      userAgent,
      maxAttempts: MAX_FAILED_ATTEMPTS,
      windowMs: WINDOW_DURATION_MS,
      lockoutMs: LOCKOUT_DURATION_MS,
      schoolId
    }),
    db.security.recordFailedLogin({
      attemptKey: acctKey,
      targetKey,
      actorRole,
      ipAddress: cleanIp,
      userAgent,
      maxAttempts: MAX_FAILED_ATTEMPTS,
      windowMs: WINDOW_DURATION_MS,
      lockoutMs: LOCKOUT_DURATION_MS,
      schoolId
    })
  ]);
  const record = (acctRec.count || 0) >= (ipRec.count || 0) ? acctRec : ipRec;

  if (record.count >= MAX_FAILED_ATTEMPTS) {
    console.warn(`🔒 SECURITY LOCKOUT: ${schoolId}:${targetKey} locked out until ${new Date(record.lockUntil).toISOString()}`);
  }
  const delayMs = Math.min((record.count || 1) * 500, 2500);
  await new Promise(resolve => setTimeout(resolve, delayMs));
  return record;
}

async function clearFailedLogins(ip, targetKey, userAgent = "", schoolId = "ccws") {
  const cleanIp = normalizeClientIp(ip);
  const ipKey = `${cleanIp}:${targetKey}`;
  const acctKey = `acct:${targetKey}`;
  const actorRole = getActorRoleFromTarget(targetKey);
  await connectDB();
  await Promise.all([
    db.security.recordSuccessfulLogin({ attemptKey: ipKey, targetKey, actorRole, ipAddress: cleanIp, userAgent, schoolId }),
    db.security.recordSuccessfulLogin({ attemptKey: acctKey, targetKey, actorRole, ipAddress: cleanIp, userAgent, schoolId })
  ]);
}

function isPlatformSuperAdmin(admin) {
  return Boolean(admin && admin.role === "superadmin");
}

function safeTimingEqual(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (!bufA.length || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// POST /api/admin/login
app.post("/api/admin/login", async (req, res) => {
  try {
    await connectDB();
    const schoolId = resolveTenantSchoolId(req);
    const ip = req.ip || "unknown";
    const ua = req.headers["user-agent"] || "";
    const targetKey = "admin";
    const preLockout = await checkLoginRateLimit(ip, targetKey, schoolId);
    if (preLockout.isLocked) {
      res.setHeader("Retry-After", preLockout.secondsLeft || 900);
      return res.status(429).json({
        error: `Too many failed login attempts. Account locked out for ${preLockout.minutesLeft} minute${preLockout.minutesLeft > 1 ? "s" : ""}.`
      });
    }

    const { password } = req.body;
    const dummyHash = "$2a$10$e8wJ6QeP.1k8.ZqQ4oJ3.eXmU8hZ4V5C5E5e5e5e5e5e5e5e5e5e";

    let expectedHash = (!IS_PROD && process.env.ALLOW_DEMO_SEED === "1" && schoolId === "ccws") ? ADMIN_CREDS.passwordHash : "";
    if (db.isReady()) {
      const dbAdmin = await db.schoolConfig.getAdminAuth(schoolId);
      if (dbAdmin?.adminPasswordHash) expectedHash = dbAdmin.adminPasswordHash;
    }

    let isValid = false;
    if (password && typeof password === "string" && expectedHash) {
      isValid = await bcrypt.compare(password, expectedHash);
    } else {
      await bcrypt.compare("dummy", dummyHash);
    }

    if (isValid) {
      await clearFailedLogins(ip, targetKey, ua, schoolId);
      const isSuper = (schoolId === "ccws" && !IS_PROD) ||
        (Boolean(process.env.PLATFORM_ADMIN_KEY) && safeTimingEqual(req.body?.platformKey, process.env.PLATFORM_ADMIN_KEY));
      const token = issueJwt({ role: isSuper ? "superadmin" : "admin", username: ADMIN_CREDS.username, schoolId }, "8h");
      return res.json({ token, schoolId });
    }

    const failedRecord = await recordFailedLogin(ip, targetKey, ua, schoolId);
    const lockout = await checkLoginRateLimit(ip, targetKey, schoolId);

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
  } catch (err) {
    return res.status(503).json({ error: err.message || "Authentication service temporarily unavailable." });
  }
});

// POST /api/admin/unlock-accounts
app.post("/api/admin/unlock-accounts", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    await db.security.unlockAllLogins({
      schoolId: req.admin.schoolId || "ccws",
      actorId: req.admin.username || "admin",
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });
    await db.logAuditEvent({
      schoolId: req.admin.schoolId || "ccws",
      actorRole: "admin",
      actorId: req.admin.username || "admin",
      actorLabel: req.admin.username || "Site Admin",
      action: "security.accounts_unlocked",
      targetType: "auth_security_events",
      targetId: "all",
      metadata: {},
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });
    res.json({ message: "All account lockouts have been reset successfully." });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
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
app.get("/api/admin/pending", requireAdmin, async (req, res) => {
  STORE = getPersistedActivities();
  let dbPending = [];
  try {
    await connectDB();
    if (db.isReady()) {
      dbPending = await db.activities.findPending(req.admin.schoolId || "ccws");
    }
  } catch (err) {
    console.warn("Failed to fetch pending from DB:", err.message);
  }

  const dbIds = new Set(dbPending.map(p => p.id));
  const memPending = db.isReady()
    ? []
    : STORE.filter(a => (!a.approved || a.deleteRequested) && !dbIds.has(a.id));
  const allPending = [
    ...dbPending,
    ...memPending
  ].sort((a, b) => new Date(b.uploadedAt || 0) - new Date(a.uploadedAt || 0));

  res.json(allPending);
});

// POST /api/admin/approve/:id
app.post("/api/admin/approve/:id", requireAdmin, async (req, res) => {
  const { id } = req.params;
  const schoolId = req.admin.schoolId;
  const now = new Date().toISOString();

  let dbAct = null;
  await connectDB();
  if (db.isReady()) {
    dbAct = await db.activities.approveById(id, now, schoolId);
    if (!dbAct) return res.status(404).json({ error: "Activity not found in your school." });
    invalidateCache(dbAct.clubId);
  }

  STORE = getPersistedActivities();
  const memItem = STORE.find(a => a.id === id && (!a.schoolId || a.schoolId === schoolId));
  if (memItem) {
    memItem.approved = true;
    memItem.approvedAt = now;
    savePersistedActivities(STORE);
    invalidateCache(memItem.clubId);
  }

  if (!dbAct && !memItem) return res.status(404).json({ error: "Activity not found" });

  const approvedAct = dbAct || memItem;
  if (req.body?.house || approvedAct.house) {
    const hCfg = await db.houses.getConfig(schoolId);
    const isComp = String(approvedAct.tag || "").toLowerCase().includes("comp") || String(approvedAct.tag || "").toLowerCase().includes("milestone");
    const pts = isComp ? hCfg.pointRules.competitionWin : hCfg.pointRules.activityApproval;
    if (pts > 0) {
      await db.houses.awardPoints({
        schoolId,
        house: req.body?.house || approvedAct.house,
        clubId: approvedAct.clubId || "",
        enrollmentNo: String(req.body?.enrollmentNo || approvedAct.enrollmentNo || ""),
        points: pts,
        sourceType: isComp ? "competition_approval" : "activity_approval",
        sourceId: id,
        reason: `${approvedAct.tag || "Activity"} Approved: ${approvedAct.title || id}`,
        awardedByRole: "admin",
        awardedBy: req.admin.username || "admin",
        ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
      });
    }
  }
  await db.logAuditEvent({
    schoolId,
    clubId: approvedAct.clubId || "",
    actorRole: "admin",
    actorId: req.admin.username || "admin",
    actorLabel: req.admin.username || "Site Admin",
    action: "activity.approved",
    targetType: "activity",
    targetId: id,
    metadata: { title: approvedAct.title || "" },
    ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
  });

  res.json({ message: "Approved", activity: approvedAct });
});

// DELETE /api/admin/reject/:id
app.delete("/api/admin/reject/:id", requireAdmin, async (req, res) => {
  const { id } = req.params;
  const schoolId = req.admin.schoolId;

  let removedDb = null;
  await connectDB();
  if (db.isReady()) {
    removedDb = await db.activities.deleteById(id, schoolId);
    if (!removedDb) return res.status(404).json({ error: "Activity not found in your school." });
    invalidateCache(removedDb.clubId);
  }

  STORE = getPersistedActivities();
  const idx = STORE.findIndex(a => a.id === id && (!a.schoolId || a.schoolId === schoolId));
  let removedMem = null;
  if (idx !== -1) {
    removedMem = STORE.splice(idx, 1)[0];
    savePersistedActivities(STORE);
    invalidateCache(removedMem.clubId);
  }

  const target = removedDb || removedMem;
  if (target) {
    await db.logAuditEvent({
      schoolId: req.admin.schoolId || "ccws",
      clubId: target.clubId || "",
      actorRole: "admin",
      actorId: req.admin.username || "admin",
      actorLabel: req.admin.username || "Site Admin",
      action: target.deleteRequested ? "activity.deleted" : "activity.rejected",
      targetType: "activity",
      targetId: id,
      metadata: { title: target.title || "" },
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });
  }

  res.json({ message: "Rejected and deleted", id });
});

// POST /api/admin/cancel-delete/:id
app.post("/api/admin/cancel-delete/:id", requireAdmin, async (req, res) => {
  const { id } = req.params;
  STORE = getPersistedActivities();

  let memItem = STORE.find(a => a.id === id && (!a.schoolId || a.schoolId === (req.admin.schoolId || "ccws")));
  if (memItem) {
    memItem.deleteRequested = false;
    delete memItem.deleteRequestedAt;
    savePersistedActivities(STORE);
    invalidateCache(memItem.clubId);
  }

  try {
    await connectDB();
    if (db.isReady()) {
      await db.activities.cancelDeleteById(id, req.admin.schoolId || "ccws");
    }
  } catch (err) {
    console.warn("DB cancel delete error:", err.message);
  }

  await db.logAuditEvent({
    schoolId: req.admin.schoolId || "ccws",
    clubId: memItem?.clubId || "",
    actorRole: "admin",
    actorId: req.admin.username || "admin",
    actorLabel: req.admin.username || "Site Admin",
    action: "activity.delete_cancelled",
    targetType: "activity",
    targetId: id,
    metadata: { title: memItem?.title || "" },
    ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
  });

  res.json({ message: "Deletion request rejected, activity preserved", id });
});

// POST /api/auth/login
app.post("/api/auth/login", async (req, res) => {
  try {
    await connectDB();
    const schoolId = resolveTenantSchoolId(req);
    const ip = req.ip || "unknown";
    const ua = req.headers["user-agent"] || "";
    const { clubId, password } = req.body;
    if (!clubId || !password) {
      return res.status(400).json({ error: "clubId and password are required" });
    }

    const normalizedClubId = clubId.toLowerCase();
    const targetKey = `mentor:${normalizedClubId}`;
    const preLockout = await checkLoginRateLimit(ip, targetKey, schoolId);
    if (preLockout.isLocked) {
      res.setHeader("Retry-After", preLockout.secondsLeft || 900);
      return res.status(429).json({
        error: `Too many failed login attempts. Account locked out for ${preLockout.minutesLeft} minute${preLockout.minutesLeft > 1 ? "s" : ""}.`
      });
    }

    let mentor = null;
    if (db.isReady()) {
      mentor = await db.clubs.getMentorAuth(normalizedClubId, schoolId);
      if (!mentor && normalizedClubId === "drama") mentor = await db.clubs.getMentorAuth("theatre", schoolId);
      if (!mentor && normalizedClubId === "technogrades") mentor = await db.clubs.getMentorAuth("technocrates", schoolId);
    }
    if (!mentor && !IS_PROD && process.env.ALLOW_DEMO_SEED === "1" && schoolId === "ccws") {
      const mentors = getMentorsList();
      mentor = mentors.find(m => m.clubId.toLowerCase() === normalizedClubId);
    }
    const dummyHash = "$2a$10$e8wJ6QeP.1k8.ZqQ4oJ3.eXmU8hZ4V5C5E5e5e5e5e5e5e5e5e5e";

    let isValid = false;
    if (mentor && mentor.passwordHash && password && typeof password === "string") {
      isValid = await bcrypt.compare(password, mentor.passwordHash);
    } else {
      await bcrypt.compare("dummy", dummyHash);
    }

    if (isValid) {
      await clearFailedLogins(ip, targetKey, ua, schoolId);
      const token = issueJwt(
        { role: "mentor", clubId: mentor.clubId, mentorName: mentor.mentorName, clubName: mentor.name, schoolId },
        "8h"
      );
      return res.json({ token, clubId: mentor.clubId, clubName: mentor.name, mentorName: mentor.mentorName, schoolId });
    }

    // Password was incorrect: record failed attempt & enforce rate limit / lockout response
    const failedRecord = await recordFailedLogin(ip, targetKey, ua, schoolId);
    const lockout = await checkLoginRateLimit(ip, targetKey, schoolId);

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
  } catch (err) {
    return res.status(503).json({ error: err.message || "Authentication service temporarily unavailable." });
  }
});

// Shared JWT Logout / Revocation Handler (Mentor, Student, Admin)
async function handleTokenLogout(req, res) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Missing Authorization header" });
  }
  try {
    const payload = jwt.verify(header.slice(7), JWT_SECRET);
    await connectDB();
    const role = payload.role === "superadmin" ? "superadmin" : payload.role === "admin" ? "admin" : payload.role === "student" ? "student" : "mentor";
    const subject = payload.username || payload.enrollmentNo || payload.clubId || "unknown";
    if (payload.jti) {
      await db.security.revokeToken({
        jti: payload.jti,
        schoolId: payload.schoolId || "ccws",
        subject,
        role,
        reason: "logout",
        expiresAt: payload.exp ? payload.exp * 1000 : Date.now() + 12 * 3600000
      });
    }
    await db.logAuditEvent({
      schoolId: payload.schoolId || "ccws",
      clubId: payload.clubId || "",
      actorRole: role,
      actorId: subject,
      actorLabel: payload.mentorName || payload.username || payload.enrollmentNo || subject,
      action: "auth.logout",
      targetType: "jwt",
      targetId: payload.jti || subject,
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });
    return res.json({ ok: true, revoked: Boolean(payload.jti) });
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

app.post(["/api/auth/logout", "/api/student/logout", "/api/admin/logout"], handleTokenLogout);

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
  const rawMessage = req.body?.message;
  const message = typeof rawMessage === "string" ? rawMessage.trim().slice(0, 800) : "";
  const history = Array.isArray(req.body?.history)
    ? req.body.history.slice(-8).filter(h => h && typeof h.content === "string").map(h => ({
        role: h.role === "assistant" ? "assistant" : "user",
        content: h.content.slice(0, 800)
      }))
    : [];
  if (!message) return res.status(400).json({ error: "Message is required" });
  if (!GROQ_API_KEY || GROQ_API_KEY === "") {
    return res.json({ response: "I'm in 'Demo Mode' (No Groq API key found). Use Groq for lightning speed and smart recommendations!" });
  }

  try {
    // 1. Strict English Language Enforcement across current message & history
    const nonEnglishScriptRegex = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\u0900-\u097F\u0980-\u09FF\u0A00-\u0A7F\u0A80-\u0AFF\u0B00-\u0B7F\u0B80-\u0BFF\u0C00-\u0C7F\u0C80-\u0CFF\u0D00-\u0D7F\u0E00-\u0E7F\u1000-\u109F\u1100-\u11FF\u3040-\u309F\u30A0-\u30FF\u3130-\u318F\u4E00-\u9FFF\uAC00-\uD7AF\u0400-\u04FF]/;
    if (nonEnglishScriptRegex.test(message) || history.some(h => nonEnglishScriptRegex.test(h.content))) {
      return res.json({
        response: "I can only understand and respond in English! Please write your message in English. 🌐",
        isFinal: false
      });
    }

    const turnCount = Math.floor((history || []).length / 2) + 1;
    if (turnCount > 4) {
      return res.json({
        response: "This chat session has ended because the 4-turn limit was reached! Please explore the club pages above to join.",
        isFinal: true
      });
    }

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

    const swearWords = [
      "fuck", "fucking", "fucker", "fucks", "motherfucker",
      "shit", "shitty", "bullshit", "shithead", "shitting",
      "bitch", "bitching", "asshole", "assholes", "bastard",
      "cunt", "cunts", "slut", "sluts", "whore",
      "dick", "dickhead", "pussy", "cock", "wanker", "twat",
      "faggot", "nigger", "nigga",
      "bhenchod", "madarchod", "chutiya", "bhosdike", "randi", "gandu", "harami"
    ];
    const swearRegex = new RegExp(`\\b(${swearWords.join("|")})\\b`, "i");
    const combinedText = [message, ...history.map(h => h.content)].join(" ");
    if (swearRegex.test(combinedText)) {
      return res.json({ response: "I'm sorry, I cannot respond to that. Please avoid swear words and keep our conversation focused on finding a club!" });
    }
    try {
      await connectDB();
      const globalCap = await db.rateLimits.consumeWindowLimit("groq:global:day", Number(process.env.GROQ_DAILY_CAP || 1500), 24 * 60 * 60 * 1000);
      if (!globalCap.allowed) {
        return res.status(429).json({ response: "Our AI advisor is taking a short break due to high demand. Please explore the clubs directly!" });
      }
    } catch {}

    const isFinalRecommendation = turnCount >= 4;
    const schoolId = resolveTenantSchoolId(req);
    let tenantCfg = { schoolName: "Cambridge Court World School", shortName: "CCWS", brand: {} };
    let liveClubs = getClubsList().filter(c => c.active !== false);
    if (db.isReady()) {
      const [cfgRes, clubsRes] = await Promise.all([
        db.schoolConfig.get(schoolId).catch(() => null),
        db.clubs.findAll({ schoolId, includeInactive: false }).catch(() => [])
      ]);
      if (cfgRes) tenantCfg = cfgRes;
      if (Array.isArray(clubsRes) && clubsRes.length) liveClubs = clubsRes;
    }
    const aiName = tenantCfg.brand?.aiName || `${tenantCfg.shortName || "School"} Clubs Advisor`;
    const clubListNames = liveClubs.length
      ? liveClubs.map(c => `${c.name} (${c.category || "General"})`).join(", ")
      : "Robotics, Science, Eco, TedEd, Theatre, Cookery, Literary";
    const dynamicMappingHint = liveClubs.length
      ? liveClubs.map(c => `${c.category || "Interest"} -> ${c.name}`).join("; ")
      : "Hardware/Robots -> Robotics; Science/Discovery -> Science; Environment/Gardening -> Eco; Public Speaking/Ideas -> TedEd; Acting/Drama -> Theatre; Cooking/Food -> Cookery; Writing/Reading -> Literary";

    const systemInstruction = `You are "${aiName}" for ${tenantCfg.schoolName}. 
Role: Help students find ONE official club from this active school list: ${clubListNames}.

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
- Club interest mapping: ${dynamicMappingHint}.
- CURRENT TURN: ${turnCount}/4. ${isFinalRecommendation ? "MUST RECOMMEND EXACTLY ONE CLUB NOW WITH A DETAILED REASON AND STOP." : ""}`;

    const groqHistory = (history || []).map(h => ({
      role: h.role === "assistant" ? "assistant" : "user",
      content: h.content,
    }));

    const GROQ_MODELS = [
      "qwen/qwen3.8-27b",
      "openai/gpt-oss-120b",
      "openai/gpt-oss-20b"
    ];

    const chatOut = await runGroqWithBudget({
      groqClient: groq,
      messages: [
        { role: "system", content: systemInstruction },
        ...groqHistory,
        { role: "user", content: message }
      ],
      models: GROQ_MODELS,
      temperature: 0.7,
      maxTokens: 300,
      topP: 1,
      totalBudgetMs: 6500,
      label: "Groq Chat"
    });

    const content = chatOut.text;
    const lastError = chatOut.error;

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

// GET /api/activities/:clubId — public approved list; pending items require admin or matching mentor JWT
app.get("/api/activities/:clubId", async (req, res) => {
  const rawClubId = (req.params.clubId || "").toLowerCase();
  const wantsAll = req.query.all === "true" || req.query.includePending === "true";

  let normalizedId = rawClubId;
  if (rawClubId === "drama") normalizedId = "theatre";
  if (rawClubId === "technogrades" || rawClubId === "science") normalizedId = "technocrates";

  let showAll = false;
  if (wantsAll) {
    const authHeader = req.headers.authorization || "";
    if (authHeader.startsWith("Bearer ")) {
      try {
        const p = jwt.verify(authHeader.slice(7), JWT_SECRET);
        if (p && !(await isJwtRevoked(p))) {
          const pClub = String(p.clubId || "").toLowerCase();
          const pSchool = String(p.schoolId || "ccws").toLowerCase();
          const reqSchool = resolveTenantSchoolId(req);
          if (pSchool === reqSchool && (p.role === "admin" || ((!p.role || p.role === "mentor") && (pClub === rawClubId || pClub === normalizedId)))) {
            showAll = true;
          }
        }
      } catch {}
    }
  }

  let dbActivities = [];
  try {
    await connectDB();
    if (db.isReady()) {
      dbActivities = await db.activities.findByClub(normalizedId, showAll, resolveTenantSchoolId(req));
    }
  } catch (err) {
    console.warn("Database fetch error, falling back to STORE:", err.message);
  }

  const memActivities = STORE.filter(a => {
    const clubMatch = (a.clubId || "").toLowerCase() === normalizedId || (a.clubId || "").toLowerCase() === rawClubId;
    return clubMatch && (showAll || a.approved);
  });

  const dbIds = new Set(dbActivities.map(a => a.id));
  const mergedRaw = db.isReady()
    ? dbActivities
    : [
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

  const finalActivities = db.isReady()
    ? cleanList
    : (cleanList.length > 0 ? cleanList : memActivities);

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
    if (files.some(f => !hasValidImageMagic(f.buffer))) {
      return res.status(400).json({ error: "Uploaded file content does not match an allowed raster image format." });
    }
    const { title, date, tag, desc, description } = req.body;
    const competencyTags = db.normalizeCompetencyTags(req.body?.competency_tags ?? req.body?.competencyTags);
    const sewaHours = db.parseSewaHours(req.body?.sewa_hours ?? req.body?.sewaHours);
    const cleanTitle = String(title || "").trim().slice(0, 140);
    if (!cleanTitle) return res.status(400).json({ error: "title is required" });
    const cleanDate = String(date || "").trim();
    const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(cleanDate) ? cleanDate : new Date().toISOString().split("T")[0];
    const cleanTag = String(tag || "Activity").trim().slice(0, 40) || "Activity";
    const cleanDesc = String(desc || description || "").trim().slice(0, 1000);

    const uploadedImgs = await Promise.all(files.map(f => storeUploadedAttachment(clubId.toLowerCase(), f, {
      schoolId: req.mentor.schoolId || "ccws",
      entityType: "activity",
      uploadedByRole: "mentor",
      uploadedById: req.mentor.mentorName || clubId.toLowerCase()
    })));
    const imgUrls = uploadedImgs.map(u => u.url);

    const activityObj = {
      id:       uuidv4(),
      schoolId: req.mentor.schoolId || "ccws",
      clubId:   clubId.toLowerCase(),
      img:      imgUrls[0], // primary thumbnail for single-image backwards compatibility
      images:   imgUrls,    // array of all uploaded images for this activity
      title:    cleanTitle,
      date:     safeDate,
      tag:      cleanTag,
      desc:     cleanDesc,
      competencyTags,
      sewaHours,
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

  const schoolId = req.mentor.schoolId || "ccws";
  STORE = getPersistedActivities();
  const memItem = STORE.find(a => a.id === id && String(a.clubId || "").toLowerCase() === clubId.toLowerCase());
  if (memItem) {
    memItem.deleteRequested = true;
    memItem.deleteRequestedAt = new Date().toISOString();
    savePersistedActivities(STORE);
    invalidateCache(clubId.toLowerCase());
  }

  let dbAct = null;
  try {
    await connectDB();
    if (db.isReady()) {
      dbAct = await db.activities.requestDeleteById(id, new Date().toISOString(), clubId.toLowerCase(), schoolId);
      invalidateCache(clubId.toLowerCase());
    }
  } catch (dbErr) {
    console.warn("DB delete request warning:", dbErr.message);
  }

  if (!memItem && !dbAct) return res.status(404).json({ error: "Activity not found" });

  await db.logAuditEvent({
    schoolId: req.mentor.schoolId || "ccws",
    clubId: clubId.toLowerCase(),
    actorRole: "mentor",
    actorId: req.mentor.mentorName || clubId,
    actorLabel: req.mentor.mentorName || "Club Mentor",
    action: "activity.delete_requested",
    targetType: "activity",
    targetId: id,
    metadata: { title: (dbAct || memItem)?.title || "" },
    ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
  });

  res.json({ message: "Deletion request submitted. Pending admin approval.", deleteRequested: true, id });
});

// ─── Club & Mentor Data Helpers (PostgreSQL primary, static JSON fallback only if DB disconnected) ─
function getMentorsList() {
  if (_dbClubsCache.length > 0) {
    return _dbClubsCache.map(c => ({ clubId: c.clubId, name: c.name, mentorName: c.mentorName || "" }));
  }
  try {
    const raw = fs.readFileSync(path.join(DATA_DIR, "mentors.json"), "utf8");
    return JSON.parse(raw);
  } catch {
    return Array.isArray(MENTORS) ? JSON.parse(JSON.stringify(MENTORS)) : [];
  }
}

function getClubsList() {
  if (_dbClubsCache.length > 0) {
    return _dbClubsCache.filter(c => c.active !== false);
  }
  try {
    const clubsConfigPath = path.join(DATA_DIR, "clubs.json");
    if (fs.existsSync(clubsConfigPath)) {
      return JSON.parse(fs.readFileSync(clubsConfigPath, "utf8"));
    }
  } catch {}
  return [];
}

// ─── Public Clubs API ──────────────────────────────────────────────────────────

// GET /api/clubs — public list of all active clubs for homepage and portals
app.get("/api/clubs", async (req, res) => {
  try {
    await connectDB();
    const schoolId = resolveTenantSchoolId(req);
    if (db.isReady()) {
      const list = await db.clubs.findAll({ schoolId, includeInactive: false });
      res.setHeader("Cache-Control", "public, max-age=30, s-maxage=60, stale-while-revalidate=300");
      return res.json(list);
    }
    const mentors = getMentorsList();
    const clubs = getClubsList();
    const mentorsMap = new Map(mentors.map(m => [m.clubId.toLowerCase(), m]));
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
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// GET /api/clubs/:clubId — public single club info
app.get("/api/clubs/:clubId", async (req, res) => {
  try {
    await connectDB();
    const schoolId = resolveTenantSchoolId(req);
    const rawId = (req.params.clubId || "").toLowerCase();
    let targetId = rawId;
    if (rawId === "drama") targetId = "theatre";
    if (rawId === "technogrades") targetId = "technocrates";

    if (db.isReady()) {
      const club = (await db.clubs.findById(targetId, schoolId)) || (await db.clubs.findById(rawId, schoolId));
      if (!club) return res.status(404).json({ error: "Club not found" });
      return res.json(club);
    }

    const clubs = getClubsList();
    const mentors = getMentorsList();
    const club = clubs.find(c => (c.clubId || "").toLowerCase() === targetId || (c.clubId || "").toLowerCase() === rawId);
    if (!club) return res.status(404).json({ error: "Club not found" });

    const mentor = mentors.find(m => (m.clubId || "").toLowerCase() === targetId || (m.clubId || "").toLowerCase() === rawId);
    res.json({
      ...club,
      mentorName: club.mentorName || (mentor ? mentor.mentorName : "")
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── Admin: Clubs Management ───────────────────────────────────────────────────

// GET /api/admin/clubs — list all clubs with mentor info for Admin Portal
app.get("/api/admin/clubs", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.admin.schoolId || "ccws";
    const list = await db.clubs.findAll({ schoolId, includeInactive: true });
    res.json(list);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// POST /api/admin/clubs — add a new club
app.post("/api/admin/clubs", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.admin.schoolId || "ccws";
    const { clubId, name, formattedName, mentorName, password, category, desc, color, link, joinLink, timings, grades, day, img, pageContent } = req.body;
    if (!clubId || !name) return res.status(400).json({ error: "clubId and name are required" });

    const cleanId = clubId.toLowerCase().trim().replace(/[^a-z0-9_-]/g, "");
    if (!cleanId || cleanId.length < 2) {
      return res.status(400).json({ error: "Club ID must have at least 2 alphanumeric characters." });
    }

    const existing = await db.clubs.findById(cleanId, schoolId);
    if (existing) {
      return res.status(409).json({ error: "A club with this ID already exists" });
    }

    const trimmedPwd = String(password || "").trim();
    if (trimmedPwd && trimmedPwd.length < 10) {
      return res.status(400).json({ error: "Mentor password must be at least 10 characters." });
    }
    const schoolCfgForClub = await db.schoolConfig.get(schoolId).catch(() => null);
    const generatedPassword = trimmedPwd ? null : generateStrongMentorPassword(schoolCfgForClub?.shortName || schoolId);
    const passwordHash = await bcrypt.hash(trimmedPwd || generatedPassword, 10);

    const clubColor = color || schoolCfgForClub?.accentColor || "#1B2A3A";
    const defaultImg = schoolCfgForClub?.logoUrl || schoolCfgForClub?.crestUrl || "images/favicon.jpg";
    const created = await db.clubs.create({
      clubId: cleanId,
      name: name.trim(),
      formattedName: formattedName || name.trim(),
      category: category || "General",
      desc: (desc || "").trim(),
      color: clubColor,
      bg: `${clubColor}1a`,
      border: `${clubColor}33`,
      img: img || defaultImg,
      link: (link || "").trim() || `club.html?club=${cleanId}`,
      joinLink: (joinLink || "").trim(),
      mentorName: (mentorName || "").trim(),
      passwordHash,
      timings: (timings || "").trim(),
      grades: (grades || "").trim(),
      day: (day || "").trim(),
      pageContent: pageContent && typeof pageContent === "object" ? pageContent : {}
    }, schoolId);

    await syncClubsCache(schoolId);
    await db.logAuditEvent({
      schoolId,
      clubId: cleanId,
      actorRole: "admin",
      actorId: req.admin.username || "admin",
      actorLabel: req.admin.username || "Admin",
      action: "club.created",
      targetType: "club",
      targetId: cleanId,
      metadata: { name: created.name, link: created.link },
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });

    res.status(201).json({
      message: "Club created successfully",
      club: created,
      generatedPassword
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// PUT /api/admin/clubs/:clubId — update any details about a club
app.put("/api/admin/clubs/:clubId", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.admin.schoolId || "ccws";
    const cleanId = req.params.clubId.toLowerCase().trim();
    const { name, formattedName, mentorName, password, category, desc, color, link, joinLink, timings, grades, day, img, order, active, pageContent } = req.body;

    const patch = {
      name,
      formattedName,
      mentorName,
      category,
      desc,
      color,
      link,
      joinLink,
      timings,
      grades,
      day,
      img,
      order,
      active,
      pageContent
    };
    if (password && String(password).trim()) {
      const p = String(password).trim();
      if (p.length < 10) {
        return res.status(400).json({ error: "Mentor password must be at least 10 characters." });
      }
      patch.passwordHash = await bcrypt.hash(p, 10);
    }

    const updatedClub = await db.clubs.update(cleanId, patch, schoolId);
    if (patch.passwordHash) {
      await db.security.invalidateTokensForSubject({ schoolId, subjectKey: `mentor:${cleanId}`, reason: "admin_password_reset" });
    }
    await syncClubsCache(schoolId);
    await db.logAuditEvent({
      schoolId,
      clubId: cleanId,
      actorRole: "admin",
      actorId: req.admin.username || "admin",
      actorLabel: req.admin.username || "Admin",
      action: "club.updated",
      targetType: "club",
      targetId: cleanId,
      metadata: { name: updatedClub.name, passwordChanged: Boolean(patch.passwordHash) },
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });

    res.json({ message: "Club updated successfully", club: updatedClub });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// DELETE /api/admin/clubs/:clubId — remove a club from website
app.delete("/api/admin/clubs/:clubId", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.admin.schoolId || "ccws";
    const cleanId = req.params.clubId.toLowerCase().trim();
    const deleted = await db.clubs.deleteById(cleanId, schoolId);
    await syncClubsCache(schoolId);
    if (deleted) {
      await db.logAuditEvent({
        schoolId,
        clubId: cleanId,
        actorRole: "admin",
        actorId: req.admin.username || "admin",
        actorLabel: req.admin.username || "Admin",
        action: "club.deleted",
        targetType: "club",
        targetId: cleanId,
        metadata: {},
        ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
      });
    }
    res.json({ message: "Club removed from website successfully", clubId: cleanId });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── Student Auth & Mentor Member Roster Endpoints ────────────────────────────

function normalizeEnrollmentNo(raw) {
  if (!raw || typeof raw !== "string") return "";
  return raw.trim().toUpperCase().replace(/[^A-Z0-9\-\/]/g, "");
}

function resolveClubMeta(clubId, schoolId = "ccws") {
  const clean = (clubId || "").toLowerCase().trim();
  const cleanSchool = String(schoolId || "ccws").toLowerCase().trim() || "ccws";
  const scopedList = _dbClubsCacheBySchool.get(cleanSchool);
  const c = (Array.isArray(scopedList) && scopedList.find(x => (x.clubId || "").toLowerCase() === clean))
    || (cleanSchool === "ccws" ? getClubsList().find(x => (x.clubId || "").toLowerCase() === clean) : null)
    || {};
  const m = cleanSchool === "ccws"
    ? (getMentorsList().find(x => (x.clubId || "").toLowerCase() === clean) || {})
    : {};
  return {
    clubId: c.clubId || m.clubId || clean,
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

// POST /api/student/login — unified multi-club OR specific-club login
app.post("/api/student/login", async (req, res) => {
  try {
    await connectDB();
    const ip = req.ip || "unknown";
    const schoolId = resolveTenantSchoolId(req);
    const enrollmentNo = normalizeEnrollmentNo(req.body?.enrollmentNo);
    const requestedClubId = (req.body?.clubId || "").toLowerCase().trim();
    const password = req.body?.password;

    if (!enrollmentNo || enrollmentNo.length < 3 || !password) {
      return res.status(400).json({ error: "Valid enrollment number and password are required." });
    }

    const ua = req.headers["user-agent"] || "";
    const targetKey = `student:${enrollmentNo}`;
    const lockout = await checkLoginRateLimit(ip, targetKey, schoolId);
    if (lockout.isLocked) {
      res.setHeader("Retry-After", lockout.secondsLeft || 900);
      return res.status(429).json({
        error: `Too many failed attempts. Please try again in ${lockout.minutesLeft} minute${lockout.minutesLeft > 1 ? "s" : ""}.`
      });
    }

    const allSchoolMemberships = await db.members.findByEnrollmentAcrossSchool(enrollmentNo, schoolId);
    const activeMemberships = allSchoolMemberships.filter(m => m.status !== "revoked");
    const genericAuthError = "Invalid enrollment number, club, or password.";
    const dummyHash = "$2a$10$e8wJ6QeP.1k8.ZqQ4oJ3.eXmU8hZ4V5C5E5e5e5e5e5e5e5e5e5e";

    const failStudentLogin = async () => {
      const failedRecord = await recordFailedLogin(ip, targetKey, ua, schoolId);
      if (failedRecord.count >= MAX_FAILED_ATTEMPTS) {
        res.setHeader("Retry-After", Math.ceil((failedRecord.lockUntil - Date.now()) / 1000) || 900);
        return res.status(429).json({
          error: "Too many failed attempts. Please try again in 15 minutes."
        });
      }
      const attemptsLeft = Math.max(0, MAX_FAILED_ATTEMPTS - failedRecord.count);
      return res.status(401).json({
        error: `${genericAuthError} (${attemptsLeft} attempt${attemptsLeft !== 1 ? "s" : ""} remaining)`
      });
    };

    let member = null;
    if (requestedClubId) {
      member = allSchoolMemberships.find(m => m.clubId.toLowerCase() === requestedClubId) || null;
      if (!member || member.status === "revoked" || !member.passwordHash) {
        await bcrypt.compare("dummy", dummyHash);
        return failStudentLogin();
      }
      if (!await bcrypt.compare(String(password), member.passwordHash)) {
        return failStudentLogin();
      }
    } else {
      if (!activeMemberships.length) {
        await bcrypt.compare("dummy", dummyHash);
        return failStudentLogin();
      }
      for (const cand of activeMemberships) {
        if (cand.passwordHash && await bcrypt.compare(String(password), cand.passwordHash)) {
          member = cand;
          break;
        }
      }
      if (!member) {
        return failStudentLogin();
      }
    }

    const clubId = member.clubId.toLowerCase();
    await clearFailedLogins(ip, targetKey, ua, schoolId);
    await db.members.updateLastLogin(clubId, enrollmentNo, new Date().toISOString(), schoolId);

    const allMembers = sortMembersByRole(await db.members.findActiveByClub(clubId, schoolId));
    const presM = allMembers.find(m => m.role === "president");
    const vpM = allMembers.find(m => m.role === "vice_president");
    const president = presM ? (presM.name ? `${presM.name} (${presM.enrollmentNo})` : presM.enrollmentNo) : null;
    const vicePresident = vpM ? (vpM.name ? `${vpM.name} (${vpM.enrollmentNo})` : vpM.enrollmentNo) : null;
    const clubInfo = resolveClubMeta(clubId, schoolId);

    const membershipsPayload = activeMemberships.map(m => ({
      clubId: m.clubId,
      clubName: resolveClubMeta(m.clubId, schoolId).name || m.clubId,
      role: m.role,
      house: m.house || ""
    }));

    const token = issueJwt(
      { role: "student", clubId, enrollmentNo, schoolId },
      "12h"
    );

    res.json({
      token,
      schoolId,
      enrollmentNo,
      studentName: member.name || "",
      grade: member.grade || "",
      section: member.section || "",
      house: member.house || "",
      memberRole: member.role,
      clubId,
      clubInfo,
      memberships: membershipsPayload,
      leadership: { president, vicePresident },
      memberCount: allMembers.length
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// POST /api/student/switch-club — seamless single-click switch across a multi-club student's active memberships
app.post("/api/student/switch-club", requireStudentAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.student.schoolId || "ccws";
    const enrollmentNo = req.student.enrollmentNo;
    const targetClubId = String(req.body?.clubId || "").toLowerCase().trim();
    if (!targetClubId) return res.status(400).json({ error: "clubId is required." });

    const allSchoolMemberships = await db.members.findByEnrollmentAcrossSchool(enrollmentNo, schoolId);
    const activeMemberships = allSchoolMemberships.filter(m => m.status !== "revoked");
    const target = activeMemberships.find(m => m.clubId.toLowerCase() === targetClubId);
    if (!target) {
      return res.status(403).json({ error: "You do not have an active membership in this club." });
    }

    await db.members.updateLastLogin(targetClubId, enrollmentNo, new Date().toISOString(), schoolId);
    const allMembers = sortMembersByRole(await db.members.findActiveByClub(targetClubId, schoolId));
    const presM = allMembers.find(m => m.role === "president");
    const vpM = allMembers.find(m => m.role === "vice_president");
    const president = presM ? (presM.name ? `${presM.name} (${presM.enrollmentNo})` : presM.enrollmentNo) : null;
    const vicePresident = vpM ? (vpM.name ? `${vpM.name} (${vpM.enrollmentNo})` : vpM.enrollmentNo) : null;
    const clubInfo = resolveClubMeta(targetClubId, schoolId);

    const token = issueJwt(
      { role: "student", clubId: targetClubId, enrollmentNo, schoolId },
      "12h"
    );

    res.json({
      token,
      schoolId,
      enrollmentNo,
      studentName: target.name || "",
      grade: target.grade || "",
      section: target.section || "",
      house: target.house || "",
      memberRole: target.role,
      clubId: targetClubId,
      clubInfo,
      memberships: activeMemberships.map(m => ({
        clubId: m.clubId,
        clubName: resolveClubMeta(m.clubId, schoolId).name || m.clubId,
        role: m.role,
        house: m.house || ""
      })),
      leadership: { president, vicePresident },
      memberCount: allMembers.length
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// GET /api/student/me — refresh current student session & role
app.get("/api/student/me", requireStudentAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.student.schoolId || "ccws";
    const clubId = req.student.clubId.toLowerCase();
    const enrollmentNo = req.student.enrollmentNo;
    const [member, allMembersRaw, attStats, schoolMemberships] = await Promise.all([
      db.members.findOne(clubId, enrollmentNo, schoolId),
      db.members.findActiveByClub(clubId, schoolId),
      db.attendance.getStatsByClub(clubId, schoolId),
      db.members.findByEnrollmentAcrossSchool(enrollmentNo, schoolId)
    ]);
    if (!member || member.status === "revoked") {
      return res.status(403).json({ error: "Membership is inactive or revoked." });
    }
    const allMembers = sortMembersByRole(allMembersRaw);
    const presM = allMembers.find(m => m.role === "president");
    const vpM = allMembers.find(m => m.role === "vice_president");
    const president = presM ? (presM.name ? `${presM.name} (${presM.enrollmentNo})` : presM.enrollmentNo) : null;
    const vicePresident = vpM ? (vpM.name ? `${vpM.name} (${vpM.enrollmentNo})` : vpM.enrollmentNo) : null;
    const myStat = attStats.perStudent.get(enrollmentNo);

    res.json({
      schoolId,
      enrollmentNo,
      studentName: member.name || "",
      grade: member.grade || "",
      section: member.section || "",
      house: member.house || "",
      memberRole: member.role,
      clubId,
      clubInfo: resolveClubMeta(clubId, schoolId),
      memberships: schoolMemberships
        .filter(m => m.status !== "revoked")
        .map(m => ({
          clubId: m.clubId,
          clubName: resolveClubMeta(m.clubId, schoolId).name || m.clubId,
          role: m.role,
          house: m.house || ""
        })),
      leadership: { president, vicePresident },
      memberCount: allMembers.length,
      attendancePct: myStat ? myStat.percentage : null
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// GET /api/mentor/members — fetch club member roster & password status
app.get("/api/mentor/members", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.mentor.schoolId || "ccws";
    const clubId = req.mentor.clubId.toLowerCase();
    const [settings, rawMembers, attStats] = await Promise.all([
      db.settings.findByClub(clubId, schoolId),
      db.members.findAllWithoutHash(clubId, schoolId),
      db.attendance.getStatsByClub(clubId, schoolId)
    ]);
    const members = sortMembersByRole(rawMembers).map(m => {
      const st = attStats.perStudent.get(m.enrollmentNo);
      return {
        ...m,
        attendancePct: st ? st.percentage : null,
        attendancePresent: st ? (st.present + st.excused) : 0,
        attendanceMarked: st ? st.recordedTotal : 0
      };
    });

    res.json({
      passwordConfigured: Boolean(settings?.memberPasswordHash),
      totalSessions: attStats.totalSessions,
      members
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// POST /api/mentor/member-password — deprecated shared fallback password
app.post("/api/mentor/member-password", requireAuth, (_req, res) => {
  return res.status(410).json({ error: "Shared club fallback passwords are disabled. Issue individual student credentials instead." });
});

// POST /api/mentor/members — mentor adds/restores a member with individual password
// POST /api/admin/change-password — Admin updates their own login password cleanly in Postgres
app.post("/api/admin/change-password", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.admin.schoolId || "ccws";
    const currentPassword = String(req.body?.currentPassword || "");
    const newPassword = String(req.body?.newPassword || "").trim();
    if (!currentPassword || newPassword.length < 10) {
      return res.status(400).json({ error: "Current password and a new password (min 10 characters) are required." });
    }

    const dbAdmin = await db.schoolConfig.getAdminAuth(schoolId);
    const expectedHash = dbAdmin?.adminPasswordHash || ((!IS_PROD && process.env.ALLOW_DEMO_SEED === "1" && schoolId === "ccws") ? ADMIN_CREDS.passwordHash : "");
    if (!expectedHash || !await bcrypt.compare(currentPassword, expectedHash)) {
      return res.status(401).json({ error: "Current admin password is incorrect." });
    }

    const nextHash = await bcrypt.hash(newPassword, 10);
    await db.schoolConfig.update(schoolId, {
      adminPasswordHash: nextHash,
      actorId: req.admin.username || "admin",
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });
    await db.security.invalidateTokensForSubject({ schoolId, subjectKey: "admin", reason: "admin_password_changed" });
    res.json({ message: "Admin password updated successfully." });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// POST /api/mentor/change-password — Mentor updates their own club password cleanly in Postgres
app.post("/api/mentor/change-password", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.mentor.schoolId || "ccws";
    const clubId = req.mentor.clubId.toLowerCase();
    const currentPassword = String(req.body?.currentPassword || "");
    const newPassword = String(req.body?.newPassword || "").trim();
    if (!currentPassword || newPassword.length < 10) {
      return res.status(400).json({ error: "Current password and a new password (min 10 characters) are required." });
    }

    const mentor = await db.clubs.getMentorAuth(clubId, schoolId);
    if (!mentor || !mentor.passwordHash || !await bcrypt.compare(currentPassword, mentor.passwordHash)) {
      return res.status(401).json({ error: "Current password is incorrect." });
    }

    const nextHash = await bcrypt.hash(newPassword, 10);
    await db.clubs.update(clubId, { passwordHash: nextHash }, schoolId);
    await db.security.invalidateTokensForSubject({ schoolId, subjectKey: `mentor:${clubId}`, reason: "mentor_password_changed" });
    await syncClubsCache(schoolId);
    await db.logAuditEvent({
      schoolId,
      clubId,
      actorRole: "mentor",
      actorId: req.mentor.mentorName || clubId,
      actorLabel: req.mentor.mentorName || "Club Mentor",
      action: "mentor.password_changed",
      targetType: "club",
      targetId: clubId,
      metadata: {},
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });
    res.json({ message: "Mentor password updated successfully." });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

app.post("/api/mentor/members", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const enrollmentNo = normalizeEnrollmentNo(req.body?.enrollmentNo);
    const name = String(req.body?.name || "").trim();
    const grade = String(req.body?.grade || "").trim();
    const section = String(req.body?.section || "").trim().toUpperCase();
    const role = ["member", "president", "vice_president"].includes(req.body?.role) ? req.body.role : "member";
    const house = ""; // House assignment is managed by school administrators only.
    const rawPassword = String(req.body?.password || "").trim();
    const finalPassword = rawPassword.length >= 8 ? rawPassword : generateReadableStudentPassword(clubId);

    if (!enrollmentNo || enrollmentNo.length < 3) {
      return res.status(400).json({ error: "Enter a valid enrollment number (min 3 characters)." });
    }

    const passwordHash = await bcrypt.hash(finalPassword, 10);
    const { existed, member } = await db.members.upsertMember({
      schoolId: req.mentor.schoolId || "ccws",
      clubId,
      enrollmentNo,
      name,
      grade,
      section,
      passwordHash,
      role,
      parentPhone: req.body?.parentPhone || "",
      guardianEmail: req.body?.guardianEmail || "",
      house,
      addedBy: "mentor",
      addedAt: new Date().toISOString()
    });
    await db.logAuditEvent({
      schoolId: req.mentor.schoolId || "ccws",
      clubId,
      actorRole: "mentor",
      actorId: req.mentor.mentorName || clubId,
      actorLabel: req.mentor.mentorName || "Club Mentor",
      action: existed ? "member.updated" : "member.added",
      targetType: "club_member",
      targetId: enrollmentNo,
      metadata: { role, house, grade, section, name },
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });
    res.status(existed ? 200 : 201).json({
      member: { enrollmentNo: member.enrollmentNo, name: member.name, grade: member.grade, section: member.section, role: member.role, house: member.house || "", status: member.status },
      generatedPassword: finalPassword,
      message: existed
        ? `${enrollmentNo} updated. Member password: ${finalPassword}`
        : `${enrollmentNo} added. Give them password: ${finalPassword}`
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// POST /api/mentor/members/:enrollmentNo/reset-password — generate fresh individual password
app.post("/api/mentor/members/:enrollmentNo/reset-password", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.mentor.schoolId || "ccws";
    const clubId = req.mentor.clubId.toLowerCase();
    const enrollmentNo = normalizeEnrollmentNo(decodeURIComponent(req.params.enrollmentNo));
    const newPassword = generateReadableStudentPassword(clubId);

    const member = await db.members.resetPassword(clubId, enrollmentNo, await bcrypt.hash(newPassword, 10), schoolId);
    if (!member) return res.status(404).json({ error: "Member not found." });
    await db.security.invalidateTokensForSubject({ schoolId, subjectKey: `student:${clubId}:${enrollmentNo}`, reason: "student_password_reset" });

    await db.logAuditEvent({
      schoolId: req.mentor.schoolId || "ccws",
      clubId,
      actorRole: "mentor",
      actorId: req.mentor.mentorName || clubId,
      actorLabel: req.mentor.mentorName || "Club Mentor",
      action: "member.password_reset",
      targetType: "club_member",
      targetId: enrollmentNo,
      metadata: { studentName: member.name || "" },
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });

    res.json({
      enrollmentNo,
      generatedPassword: newPassword,
      message: `New password for ${enrollmentNo}: ${newPassword}`
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// PUT /api/mentor/members/:enrollmentNo/role — assign president, vice_president, or member
app.put("/api/mentor/members/:enrollmentNo/role", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.mentor.schoolId || "ccws";
    const clubId = req.mentor.clubId.toLowerCase();
    const enrollmentNo = normalizeEnrollmentNo(decodeURIComponent(req.params.enrollmentNo));
    const role = req.body?.role;

    if (!["member", "president", "vice_president"].includes(role)) {
      return res.status(400).json({ error: "Invalid role." });
    }

    const member = await db.members.updateRole(clubId, enrollmentNo, role, schoolId);
    if (!member) return res.status(404).json({ error: "Member not found." });

    await db.logAuditEvent({
      schoolId: req.mentor.schoolId || "ccws",
      clubId,
      actorRole: "mentor",
      actorId: req.mentor.mentorName || clubId,
      actorLabel: req.mentor.mentorName || "Club Mentor",
      action: "member.role_updated",
      targetType: "club_member",
      targetId: enrollmentNo,
      metadata: { role },
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });

    res.json({ member, message: `Updated ${enrollmentNo} to ${role.replace("_", " ")}.` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// PATCH /api/mentor/members/:enrollmentNo/contact — update guardian phone & email for direct WhatsApp/OTP
app.patch("/api/mentor/members/:enrollmentNo/contact", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.mentor.schoolId || "ccws";
    const clubId = req.mentor.clubId.toLowerCase();
    const enrollmentNo = normalizeEnrollmentNo(decodeURIComponent(req.params.enrollmentNo));
    const { parentPhone, guardianEmail } = req.body || {};
    const cleanPhone = parentPhone !== undefined ? String(parentPhone || "").replace(/[^0-9+]/g, "").slice(0, 20) : undefined;
    const cleanEmail = guardianEmail !== undefined ? String(guardianEmail || "").trim().slice(0, 140) : undefined;
    if (cleanPhone && cleanPhone.replace(/[^0-9]/g, "").length < 10) {
      return res.status(400).json({ error: "Please enter a valid 10-digit parent WhatsApp / phone number." });
    }
    if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: "Please enter a valid guardian email address." });
    }
    const updated = await db.members.updateContact({
      schoolId,
      clubId,
      enrollmentNo,
      parentPhone: cleanPhone,
      guardianEmail: cleanEmail
    });
    if (!updated) return res.status(404).json({ error: "Member not found." });
    await db.logAuditEvent({
      schoolId,
      clubId,
      actorRole: "mentor",
      actorId: req.mentor.mentorName || clubId,
      actorLabel: req.mentor.mentorName || "Club Mentor",
      action: "member.contact_updated",
      targetType: "club_member",
      targetId: enrollmentNo,
      metadata: { hasPhone: Boolean(updated.parentPhone), hasEmail: Boolean(updated.guardianEmail) },
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });
    res.json({ member: updated });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// PATCH /api/mentor/members/:enrollmentNo/consent — DPDP guardian consent & portfolio visibility
app.patch("/api/mentor/members/:enrollmentNo/consent", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.mentor.schoolId || "ccws";
    const clubId = req.mentor.clubId.toLowerCase();
    const enrollmentNo = normalizeEnrollmentNo(decodeURIComponent(req.params.enrollmentNo));
    const { guardianConsent, portfolioPublic } = req.body || {};
    const updated = await db.members.updateConsent({
      schoolId,
      clubId,
      enrollmentNo,
      guardianConsent,
      portfolioPublic
    });
    if (!updated) return res.status(404).json({ error: "Member not found." });
    await db.logAuditEvent({
      schoolId,
      clubId,
      actorRole: "mentor",
      actorId: req.mentor.mentorName || clubId,
      actorLabel: req.mentor.mentorName || "Club Mentor",
      action: "member.dpdp_consent_updated",
      targetType: "club_member",
      targetId: enrollmentNo,
      metadata: { guardianConsent: updated.guardianConsent, portfolioPublic: updated.portfolioPublic },
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });
    res.json({ member: updated });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// PATCH /api/student/portfolio-visibility — DPDP-gated student portfolio public opt-in
app.patch("/api/student/portfolio-visibility", requireStudentAuth, async (req, res) => {
  try {
    await connectDB();
    const { schoolId = "ccws", clubId, enrollmentNo } = req.student;
    const member = await db.members.findOne(clubId, enrollmentNo, schoolId);
    if (!member || member.status === "revoked") return res.status(404).json({ error: "Member not found." });
    const wantPublic = Boolean(req.body?.portfolioPublic);
    if (wantPublic && !member.guardianConsent) {
      return res.status(403).json({
        error: "Verifiable guardian consent is required under DPDP before making a student portfolio public."
      });
    }
    const updated = await db.members.updateConsent({
      schoolId,
      clubId,
      enrollmentNo,
      guardianConsent: member.guardianConsent,
      portfolioPublic: wantPublic
    });
    res.json({ portfolioPublic: updated.portfolioPublic, guardianConsent: updated.guardianConsent });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// PUT /api/mentor/members/:enrollmentNo/house — restricted to school administrators
app.put("/api/mentor/members/:enrollmentNo/house", requireAuth, (_req, res) => {
  return res.status(403).json({ error: "Only school administrators can assign or change student houses." });
});

// PUT /api/admin/members/:clubId/:enrollmentNo/house — admin assigns or updates school house
app.put("/api/admin/members/:clubId/:enrollmentNo/house", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const clubId = String(req.params.clubId || "").trim().toLowerCase();
    const schoolId = req.admin.schoolId || "ccws";
    const enrollmentNo = normalizeEnrollmentNo(decodeURIComponent(req.params.enrollmentNo));
    const rawHouse = String(req.body?.house || "").trim();
    const house = rawHouse ? await db.houses.resolveHouseName(rawHouse, schoolId) : "";

    const member = await db.members.updateHouse(clubId, enrollmentNo, house, schoolId);
    if (!member) return res.status(404).json({ error: "Member not found." });

    await db.logAuditEvent({
      schoolId,
      clubId,
      actorRole: "admin",
      actorId: req.admin.username || "admin",
      actorLabel: req.admin.username || "School Admin",
      action: "member.house_updated",
      targetType: "club_member",
      targetId: enrollmentNo,
      metadata: { house },
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });

    res.json({ member, message: house ? `Assigned ${enrollmentNo} to ${house} House.` : `Cleared house assignment for ${enrollmentNo}.` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// DELETE /api/mentor/members/:enrollmentNo — remove student from club roster
app.delete("/api/mentor/members/:enrollmentNo", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.mentor.schoolId || "ccws";
    const clubId = req.mentor.clubId.toLowerCase();
    const enrollmentNo = normalizeEnrollmentNo(decodeURIComponent(req.params.enrollmentNo));
    const deleted = await db.members.deleteOne(clubId, enrollmentNo, schoolId);
    if (!deleted) return res.status(404).json({ error: "Member not found." });

    await db.logAuditEvent({
      schoolId: req.mentor.schoolId || "ccws",
      clubId,
      actorRole: "mentor",
      actorId: req.mentor.mentorName || clubId,
      actorLabel: req.mentor.mentorName || "Club Mentor",
      action: "member.removed",
      targetType: "club_member",
      targetId: enrollmentNo,
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });

    res.json({ message: `Removed ${enrollmentNo} from the club roster.` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── Club Communication: Tasks, Group/Direct Messages & Polls ─────────────────

// GET /api/club-space/tasks — fetch tasks visible to mentor or student
app.get("/api/club-space/tasks", requireClubParticipant, async (req, res) => {
  try {
    await connectDB();
    const { schoolId = "ccws", clubId, kind, enrollmentNo } = req.participant;
    const tasks = await db.tasks.findForParticipant(clubId, kind, enrollmentNo, schoolId);
    const totalActiveMembers = await db.members.countByClub(clubId, true, schoolId);

    const enriched = tasks.map(t => {
      const doneList = Array.isArray(t.completedBy) ? t.completedBy : [];
      const studentDone = kind === "student"
        ? doneList.some(c => c.enrollmentNo === enrollmentNo)
        : false;
      const safeCompletedBy = kind === "student"
        ? doneList.filter(c => c.enrollmentNo === enrollmentNo)
        : doneList;
      return {
        ...t,
        completedBy: safeCompletedBy,
        studentDone,
        completedCount: doneList.length,
        totalActiveMembers
      };
    });
    res.json({ tasks: enriched });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// POST /api/mentor/tasks — mentor assigns a task to whole club or one student
app.post("/api/mentor/tasks", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.mentor.schoolId || "ccws";
    const clubId = req.mentor.clubId.toLowerCase();
    const title = String(req.body?.title || "").trim();
    const description = String(req.body?.description || "").trim();
    const rawTarget = String(req.body?.assignedTo || "all").trim();
    const dueDate = String(req.body?.dueDate || "").trim();
    const priority = req.body?.priority === "high" ? "high" : "normal";
    const competencyTags = db.normalizeCompetencyTags(req.body?.competency_tags ?? req.body?.competencyTags);
    const sewaHours = db.parseSewaHours(req.body?.sewa_hours ?? req.body?.sewaHours);

    if (!title) return res.status(400).json({ error: "Task title is required." });

    let assignedTo = "all";
    let assignedToName = "All Members";
    if (rawTarget && rawTarget.toLowerCase() !== "all") {
      const enroll = normalizeEnrollmentNo(rawTarget);
      const member = await db.members.findOne(clubId, enroll, schoolId);
      if (!member) return res.status(404).json({ error: "Selected student not found in club roster." });
      assignedTo = member.enrollmentNo;
      assignedToName = member.name ? `${member.name} (${member.enrollmentNo})` : member.enrollmentNo;
    }

    const task = await db.tasks.create({
      schoolId: req.mentor.schoolId || "ccws",
      clubId,
      title,
      description,
      assignedTo,
      assignedToName,
      dueDate,
      priority,
      status: "todo",
      completedBy: [],
      competencyTags,
      sewaHours,
      createdByLabel: req.mentor.mentorName || "Club Mentor",
      createdAt: new Date().toISOString()
    });
    res.status(201).json({ task, message: `Task assigned to ${assignedToName}.` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// PATCH /api/club-space/tasks/:id — mentor updates status or student marks complete/in-progress
app.patch("/api/club-space/tasks/:id", requireClubParticipant, async (req, res) => {
  try {
    await connectDB();
    const { schoolId = "ccws", clubId, kind, enrollmentNo, name } = req.participant;
    const task = await db.tasks.findOneByIdAndClub(req.params.id, clubId, schoolId);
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
      }, schoolId);
      if (nextStatus === "done" && task.assignedTo && task.assignedTo !== "all" && (task.priority === "high" || Number(task.sewaHours || 0) > 0)) {
        const stu = await db.members.findOne(clubId, task.assignedTo, schoolId);
        if (stu && stu.house) {
          const hCfg = await db.houses.getConfig(schoolId);
          const pts = task.priority === "high" ? hCfg.pointRules.competitionWin : hCfg.pointRules.taskMilestone;
          if (pts > 0) {
            await db.houses.awardPoints({
              schoolId,
              house: stu.house,
              clubId,
              enrollmentNo: stu.enrollmentNo,
              studentName: stu.name || "",
              points: pts,
              sourceType: task.priority === "high" ? "competition_milestone" : "task_milestone",
              sourceId: String(task._id),
              reason: `Milestone Approved: ${task.title}`,
              awardedByRole: "mentor",
              awardedBy: name
            });
          }
        }
      }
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
    }, schoolId);
    const safeTask = kind === "student"
      ? { ...updated, completedBy: (updated.completedBy || []).filter(c => c.enrollmentNo === enrollmentNo) }
      : updated;
    res.json({ task: safeTask });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// DELETE /api/mentor/tasks/:id — mentor removes a task
app.delete("/api/mentor/tasks/:id", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.mentor.schoolId || "ccws";
    const clubId = req.mentor.clubId.toLowerCase();
    const deleted = await db.tasks.deleteOne(req.params.id, clubId, schoolId);
    if (!deleted) return res.status(404).json({ error: "Task not found." });
    res.json({ message: "Task removed." });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// GET /api/student/peers — active club members the student can message
app.get("/api/student/peers", requireStudentAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.student.schoolId || "ccws";
    const cfg = await db.schoolConfig.get(schoolId);
    if (cfg && cfg.peerChatEnabled === false) {
      return res.json({ peers: [], peerChatDisabled: true });
    }
    const clubId = req.student.clubId.toLowerCase();
    const myEnroll = normalizeEnrollmentNo(req.student.enrollmentNo);
    const members = await db.members.findNonRevokedByClub(clubId, schoolId);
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
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// GET /api/mentor/direct-threads — summary of direct student threads for mentor inbox
app.get("/api/mentor/direct-threads", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.mentor.schoolId || "ccws";
    const clubId = req.mentor.clubId.toLowerCase();
    const directMsgs = await db.messages.findByChannelDesc(clubId, "direct", schoolId);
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
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// GET /api/mentor/peer-threads — summary of all student-to-student threads broadcasted to mentors
app.get("/api/mentor/peer-threads", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.mentor.schoolId || "ccws";
    const clubId = req.mentor.clubId.toLowerCase();
    const peerMsgs = await db.messages.findByChannelDesc(clubId, "peer", schoolId);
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
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// GET /api/club-space/messages — group chat, direct 1-on-1, or broadcasted peer messages
app.get("/api/club-space/messages", requireClubParticipant, async (req, res) => {
  try {
    await connectDB();
    const { schoolId = "ccws", clubId, kind, enrollmentNo } = req.participant;
    const rawChan = String(req.query.channel || "group");
    const channel = rawChan === "direct" ? "direct" : rawChan === "peer" ? "peer" : "group";

    if (channel === "group") {
      const messages = await db.messages.findThreadMessages(clubId, "group", "", 150, schoolId);
      return res.json({ channel: "group", messages });
    }

    if (channel === "peer") {
      if (kind === "student") {
        const peerId = normalizeEnrollmentNo(req.query.peerEnrollmentNo || "");
        if (!peerId || peerId === enrollmentNo) {
          return res.json({ channel: "peer", threadId: "", messages: [] });
        }
        const pairKey = [enrollmentNo, peerId].sort().join("::");
        const messages = await db.messages.findThreadMessages(clubId, "peer", pairKey, 150, schoolId);
        return res.json({ channel: "peer", threadId: pairKey, messages });
      }
      const threadId = String(req.query.threadId || "").trim();
      const messages = await db.messages.findThreadMessages(clubId, "peer", threadId, 200, schoolId);
      return res.json({ channel: "peer", threadId, messages });
    }

    const threadId = kind === "student"
      ? enrollmentNo
      : normalizeEnrollmentNo(req.query.enrollmentNo || "");
    if (!threadId) return res.json({ channel: "direct", threadEnrollmentNo: "", messages: [] });

    const messages = await db.messages.findThreadMessages(clubId, "direct", threadId, 150, schoolId);
    res.json({ channel: "direct", threadEnrollmentNo: threadId, messages });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// POST /api/club-space/upload — upload a file attachment for club chat (Cloudinary CDN + club_files metadata)
app.post("/api/club-space/upload", requireClubParticipant, (req, res) => {
  chatFileUpload.single("file")(req, res, async (err) => {
    if (err) {
      return res.status(400).json({ error: err.message || "File upload failed (max 15MB)." });
    }
    if (!req.file) {
      return res.status(400).json({ error: "No file attached." });
    }
    if (!verifyUploadedFileMagic(req.file)) {
      return res.status(400).json({ error: "Uploaded file content does not match its declared extension." });
    }
    try {
      const stored = await storeUploadedAttachment(req.participant.clubId.toLowerCase(), req.file, {
        schoolId: req.participant.schoolId || "ccws",
        entityType: "chat",
        uploadedByRole: req.participant.kind,
        uploadedById: req.participant.enrollmentNo
      });
      res.status(201).json({
        attachment: {
          fileId: stored.fileId,
          url: stored.url,
          storageUrl: stored.url,
          storage: stored.storage,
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

// GET /api/club-space/files/:id — public only for approved activity/brand images (or HMAC-signed pending preview); all other files strictly auth + club-scoped
app.get("/api/club-space/files/:id", async (req, res, next) => {
  try {
    await connectDB();
    const metaDoc = await db.clubFiles.findById(req.params.id);
    if (metaDoc && (metaDoc.entityType === "activity" || metaDoc.entityType === "brand") && metaDoc.schoolId) {
      if (metaDoc.entityType === "activity" && metaDoc.clubId) {
        const pvRaw = String(req.query.pv || "").trim();
        let hasValidPreviewSig = false;
        if (pvRaw.includes(".")) {
          const [expStr, sigStr] = pvRaw.split(".");
          const expNum = Number(expStr);
          if (Number.isFinite(expNum) && expNum >= Math.floor(Date.now() / 1000) && sigStr && sigStr.length === 24) {
            const expectedPv = crypto.createHmac("sha256", getDossierSigningKey()).update(`${metaDoc.schoolId}:${req.params.id}:${expNum}`).digest("hex").slice(0, 24);
            hasValidPreviewSig = safeTimingEqual(sigStr, expectedPv);
          }
        }
        if (!hasValidPreviewSig) {
          const clubActs = await db.activities.findByClub(metaDoc.clubId, false, metaDoc.schoolId);
          const refPath = `/api/club-space/files/${req.params.id}`;
          const matchesApproved = clubActs.some(a =>
            a.approved && (
              String(a.img || "").includes(refPath) ||
              (Array.isArray(a.images) && a.images.some(u => String(u || "").includes(refPath))) ||
              (Array.isArray(a.imgs) && a.imgs.some(u => String(u || "").includes(refPath)))
            )
          );
          if (!matchesApproved) return next();
        }
      }
      if (metaDoc.url && /^https?:\/\//i.test(metaDoc.url)) {
        return res.redirect(302, metaDoc.url);
      }
      const doc = await db.chatFiles.findById(req.params.id);
      if (doc && ALLOWED_IMAGE_MIMES.has(doc.mimeType) && (!doc.schoolId || doc.schoolId === metaDoc.schoolId)) {
        const safeName = String(doc.name || "image").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
        res.setHeader("Cache-Control", "public, max-age=300");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Content-Type", doc.mimeType);
        res.setHeader("Content-Disposition", `inline; filename="${safeName}"`);
        return res.send(doc.data);
      }
    }
    return next();
  } catch {
    return next();
  }
}, requireClubParticipant, async (req, res) => {
  try {
    await connectDB();
    const { clubId, schoolId } = req.participant;
    const metaDoc = await db.clubFiles.findById(req.params.id);
    if (metaDoc) {
      if (String(metaDoc.clubId || "").toLowerCase() !== clubId || (metaDoc.schoolId && metaDoc.schoolId !== schoolId)) {
        return res.status(403).send("Access denied");
      }
      if (metaDoc.url && /^https?:\/\//i.test(metaDoc.url)) {
        return res.redirect(302, metaDoc.url);
      }
    }
    const doc = await db.chatFiles.findById(req.params.id);
    if (!doc) return res.status(404).send("File not found");
    if (String(doc.clubId || "").toLowerCase() !== clubId || (doc.schoolId && doc.schoolId !== schoolId)) {
      return res.status(403).send("Access denied");
    }
    const safeMime = ALLOWED_IMAGE_MIMES.has(doc.mimeType) ? doc.mimeType : "application/octet-stream";
    const disp = ALLOWED_IMAGE_MIMES.has(doc.mimeType) ? "inline" : "attachment";
    const safeName = String(doc.name || "attachment").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Type", safeMime);
    res.setHeader("Content-Disposition", `${disp}; filename="${safeName}"`);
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
    const schoolId = req.participant.schoolId || "ccws";
    const rawChan = String(req.body?.channel || "group");
    const channel = rawChan === "direct" ? "direct" : rawChan === "peer" ? "peer" : "group";
    if (kind === "student" && channel === "peer") {
      const cfg = await db.schoolConfig.get(schoolId);
      if (cfg && cfg.peerChatEnabled === false) {
        return res.status(403).json({ error: "Peer student chat is disabled by your school administrator (Broadcast-Only mode)." });
      }
    }
    const body = String(req.body?.body || "").trim();
    const rawAtt = req.body?.attachment;
    const attUrl = String(rawAtt?.url || "");
    const cloudName = String(process.env.CLOUDINARY_CLOUD_NAME || "").trim();
    const validCloudinary = cloudName
      ? attUrl.startsWith(`https://res.cloudinary.com/${cloudName}/`)
      : false;
    const validAttUrl = attUrl.startsWith("/uploads/chat_files/")
      || attUrl.startsWith("/api/club-space/files/")
      || validCloudinary;
    let attachment = undefined;
    if (rawAtt && typeof rawAtt === "object" && (rawAtt.fileId || validAttUrl)) {
      if (rawAtt.fileId) {
        const metaDoc = await db.clubFiles.findById(String(rawAtt.fileId));
        if (metaDoc && String(metaDoc.clubId || "").toLowerCase() === clubId && (!metaDoc.schoolId || metaDoc.schoolId === schoolId)) {
          attachment = {
            fileId: String(rawAtt.fileId),
            url: metaDoc.url || `/api/club-space/files/${rawAtt.fileId}`,
            name: String(metaDoc.fileName || rawAtt.name || "attachment").slice(0, 180),
            size: Number(metaDoc.sizeBytes || rawAtt.size) || 0,
            mimeType: String(metaDoc.mimeType || "application/octet-stream").slice(0, 120)
          };
        }
      }
      if (!attachment && validAttUrl) {
        attachment = {
          url: attUrl,
          name: String(rawAtt.name || "attachment").slice(0, 180),
          size: Number(rawAtt.size) || 0,
          mimeType: String(rawAtt.mimeType || "application/octet-stream").slice(0, 120)
        };
      }
    }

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
      const peerDoc = await db.members.findOne(clubId, peerId, schoolId);
      if (!peerDoc || peerDoc.status === "revoked") {
        return res.status(404).json({ error: "Selected club member not found." });
      }
      threadEnrollmentNo = [enrollmentNo, peerId].sort().join("::");
      recipientId = peerId;
      recipientName = peerDoc.name || peerId;
    }

    const msg = await db.messages.create({
      schoolId,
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
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// POST /api/club-space/messages/:id/report — flag a chat message for safeguarding review
app.post("/api/club-space/messages/:id/report", requireClubParticipant, async (req, res) => {
  try {
    await connectDB();
    const { clubId, kind, enrollmentNo, name, schoolId } = req.participant;
    const reason = String(req.body?.reason || "").trim().slice(0, 400);
    const result = await db.messages.reportMessage({
      schoolId: schoolId || "ccws",
      clubId,
      messageId: req.params.id,
      reportedByRole: kind,
      reportedById: enrollmentNo,
      reportedByName: name,
      reason
    });
    if (!result) return res.status(404).json({ error: "Message not found." });
    res.status(201).json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// GET /api/mentor/reported-messages — mentor safeguarding moderation queue
app.get("/api/mentor/reported-messages", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const status = req.query.status ? String(req.query.status) : "";
    const reports = await db.messages.listReported({
      schoolId: req.mentor.schoolId || "ccws",
      clubId,
      status
    });
    res.json({ reports });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// PATCH /api/mentor/reported-messages/:id — mentor reviews, dismisses, or removes a reported message
app.patch("/api/mentor/reported-messages/:id", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const status = String(req.body?.status || "reviewed").toLowerCase();
    const deleteMessage = Boolean(req.body?.deleteMessage) || status === "deleted";
    const resolved = await db.messages.resolveReport(req.params.id, {
      clubId,
      status,
      reviewedBy: req.mentor.mentorName || "Club Mentor",
      actorRole: "mentor",
      deleteMessage,
      schoolId: req.mentor.schoolId || "ccws"
    });
    if (!resolved) return res.status(404).json({ error: "Report not found." });
    res.json({ report: resolved });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// PATCH /api/mentor/messages/:id/pin — pin or unpin a group message
app.patch("/api/mentor/messages/:id/pin", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const schoolId = req.mentor.schoolId || "ccws";
    const msg = await db.messages.togglePin(req.params.id, clubId, schoolId);
    if (!msg) return res.status(404).json({ error: "Message not found." });
    res.json({ message: msg });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// DELETE /api/mentor/messages/:id — mentor removes a message
app.delete("/api/mentor/messages/:id", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const schoolId = req.mentor.schoolId || "ccws";
    const deleted = await db.messages.deleteOne(req.params.id, clubId, schoolId);
    if (!deleted) return res.status(404).json({ error: "Message not found." });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// GET /api/club-space/polls — list active polls
app.get("/api/club-space/polls", requireClubParticipant, async (req, res) => {
  try {
    await connectDB();
    const { schoolId = "ccws", clubId, enrollmentNo } = req.participant;
    const polls = await db.polls.findByClub(clubId, schoolId);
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
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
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
      schoolId: req.mentor.schoolId || "ccws",
      clubId,
      question,
      options: cleanOptions.map((label, idx) => ({ id: `opt_${idx + 1}`, label, votes: [] })),
      createdBy: req.mentor.mentorName || "Club Mentor",
      closed: false,
      createdAt: new Date().toISOString()
    });
    res.status(201).json({ poll });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// POST /api/student/polls/:id/vote — student votes (or switches vote) on a poll
app.post("/api/student/polls/:id/vote", requireStudentAuth, async (req, res) => {
  try {
    await connectDB();
    const { schoolId = "ccws", clubId, enrollmentNo } = req.student;
    const optionId = String(req.body?.optionId || "");
    const outcome = await db.polls.vote(req.params.id, clubId.toLowerCase(), enrollmentNo, optionId, schoolId);
    if (outcome.status === "not_found") return res.status(404).json({ error: "Poll not found." });
    if (outcome.status === "closed") return res.status(409).json({ error: "This poll is closed." });
    if (outcome.status === "invalid_option") return res.status(400).json({ error: "Invalid poll option." });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// DELETE /api/mentor/polls/:id — mentor deletes a poll
app.delete("/api/mentor/polls/:id", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.mentor.schoolId || "ccws";
    const clubId = req.mentor.clubId.toLowerCase();
    const deleted = await db.polls.deleteOne(req.params.id, clubId, schoolId);
    if (!deleted) return res.status(404).json({ error: "Poll not found." });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── Attendance & Session Check-In ─────────────────────────────────────────────

app.get("/api/club-space/attendance", requireClubParticipant, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.participant.schoolId || "ccws";
    const clubId = req.participant.clubId.toLowerCase();
    const isMentor = req.participant.kind === "mentor";
    const [sessions, activeMembers, stats] = await Promise.all([
      db.attendance.listByClub(clubId, schoolId),
      isMentor ? db.members.findActiveByClub(clubId, schoolId) : Promise.resolve([]),
      db.attendance.getStatsByClub(clubId, schoolId)
    ]);

    const now = Date.now();
    const sanitized = sessions.map(s => {
      const codeActive = Boolean(
        s.allowSelfCheckin && s.checkInCode && (!s.codeExpiresAt || Date.parse(s.codeExpiresAt) > now)
      );
      const base = {
        _id: s._id,
        clubId: s.clubId,
        title: s.title,
        description: s.description || "",
        location: s.location || "",
        sessionDate: s.sessionDate,
        startTime: s.startTime || "",
        allowSelfCheckin: Boolean(s.allowSelfCheckin),
        codeExpiresAt: s.codeExpiresAt || "",
        hasCheckInCode: Boolean(s.allowSelfCheckin && s.checkInCode),
        codeActive,
        submitted: Boolean(s.submitted),
        submittedAt: s.submittedAt || "",
        submittedBy: s.submittedBy || "",
        records: isMentor
          ? (s.records || [])
          : (s.records || []).filter(r => r.enrollmentNo === req.participant.enrollmentNo),
        corrections: isMentor ? (s.corrections || []) : [],
        createdBy: s.createdBy || "",
        createdAt: s.createdAt
      };
      if (isMentor) base.checkInCode = s.checkInCode || "";
      return base;
    });

    if (!isMentor) {
      const enr = req.participant.enrollmentNo;
      const myStat = stats.perStudent.get(enr);
      const presentCount = myStat ? (myStat.present + myStat.excused) : 0;
      const myAttendancePct = myStat ? myStat.percentage : null;
      return res.json({
        sessions: sanitized,
        myAttendancePct,
        totalSessions: sanitized.length,
        markedSessions: myStat ? myStat.recordedTotal : 0,
        presentCount,
        hasActiveSelfCheckin: sanitized.some(s => s.codeActive)
      });
    }

    res.json({
      sessions: sanitized,
      roster: sortMembersByRole(activeMembers).map(m => {
        const st = stats.perStudent.get(m.enrollmentNo);
        return {
          enrollmentNo: m.enrollmentNo,
          name: m.name || "",
          grade: m.grade || "",
          section: m.section || "",
          role: m.role || "member",
          attendancePct: st ? st.percentage : null
        };
      })
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// POST /api/mentor/attendance/quick-log — atomic single-transaction session + full roll call
app.post("/api/mentor/attendance/quick-log", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.mentor.schoolId || "ccws";
    const clubId = req.mentor.clubId.toLowerCase();
    const title = String(req.body?.title || "Weekly Club Session").trim();
    const description = String(req.body?.description || "").trim().slice(0, 500);
    const location = String(req.body?.location || "").trim().slice(0, 120);
    const sessionDate = String(req.body?.sessionDate || new Date().toISOString().slice(0, 10)).trim();
    const startTime = String(req.body?.startTime || "").trim().slice(0, 30);
    const records = Array.isArray(req.body?.records) ? req.body.records : [];

    if (!title || title.length > 140) {
      return res.status(400).json({ error: "Session title is required (max 140 chars)." });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(sessionDate)) {
      return res.status(400).json({ error: "Session date must use YYYY-MM-DD format." });
    }

    const result = await db.attendance.createAndSubmitQuickLog({
      schoolId,
      clubId,
      title,
      description,
      location,
      sessionDate,
      startTime,
      records,
      actorId: req.mentor.mentorName || clubId,
      actorName: req.mentor.mentorName || "Mentor",
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });

    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (err) {
    console.error("Quick log error:", err);
    res.status(500).json({ error: "Could not save quick session log." });
  }
});

app.post("/api/mentor/attendance", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const title = String(req.body?.title || "").trim();
    const description = String(req.body?.description || "").trim().slice(0, 500);
    const location = String(req.body?.location || "").trim().slice(0, 120);
    const sessionDate = String(req.body?.sessionDate || new Date().toISOString().slice(0, 10)).trim();
    const startTime = String(req.body?.startTime || "").trim().slice(0, 30);
    // School Phone-Ban Default: allow_self_checkin defaults to false unless explicitly enabled
    const allowSelfCheckin = req.body?.allowSelfCheckin === true || req.body?.generateCode === true;

    if (!title || title.length > 140) {
      return res.status(400).json({ error: "Session title is required (max 140 chars)." });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(sessionDate)) {
      return res.status(400).json({ error: "Session date must use YYYY-MM-DD format." });
    }

    const checkInCode = allowSelfCheckin ? String(crypto.randomInt(1000, 10000)) : "";
    const codeExpiresAt = allowSelfCheckin ? new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString() : "";

    const session = await db.attendance.create({
      schoolId: req.mentor.schoolId || "ccws",
      clubId,
      title,
      description,
      location,
      sessionDate,
      startTime,
      allowSelfCheckin,
      checkInCode,
      codeExpiresAt,
      createdBy: req.mentor.mentorName || "Mentor",
      createdAt: new Date().toISOString()
    });
    res.status(201).json({ session });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

app.patch("/api/mentor/attendance/:id", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.mentor.schoolId || "ccws";
    const clubId = req.mentor.clubId.toLowerCase();
    const session = await db.attendance.findById(req.params.id, clubId, schoolId);
    if (!session) return res.status(404).json({ error: "Attendance session not found." });
    if (session.submitted) {
      return res.status(409).json({
        error: "Submitted attendance roll call cannot be patched directly. Use Submit Correction with a required reason so changes are audit-logged."
      });
    }

    const validStatuses = new Set(["present", "absent", "excused", "late", "unmarked"]);
    const updates = Array.isArray(req.body?.records)
      ? req.body.records
      : req.body?.enrollmentNo
        ? [{ enrollmentNo: req.body.enrollmentNo, status: req.body.status }]
        : [];

    if (!updates.length) {
      return res.status(400).json({ error: "Provide enrollmentNo/status or records array." });
    }

    const members = await db.members.findActiveByClub(clubId, schoolId);
    const memberMap = new Map(members.map(m => [m.enrollmentNo, m.name || ""]));
    const nextList = [];
    const now = new Date().toISOString();

    for (const u of updates) {
      const enr = normalizeEnrollmentNo(u.enrollmentNo);
      const st = String(u.status || "").toLowerCase();
      if (!enr || !validStatuses.has(st)) continue;
      nextList.push({
        enrollmentNo: enr,
        studentName: memberMap.get(enr) || "",
        status: st,
        source: "mentor_roll_call",
        checkedInAt: now,
        markedBy: st === "unmarked" ? "" : (req.mentor.mentorName || "Mentor")
      });
    }

    const updated = await db.attendance.updateRecords(req.params.id, clubId, nextList, schoolId);
    res.json({ session: updated });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

app.put("/api/mentor/attendance/:sessionId/submit", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const records = Array.isArray(req.body?.records) ? req.body.records : [];
    const isCorrection = Boolean(req.body?.isCorrection);
    const correctionReason = String(req.body?.correctionReason || "").trim();

    const result = await db.attendance.submitRollCall(req.params.sessionId, clubId, {
      records,
      isCorrection,
      correctionReason,
      actorId: req.mentor.mentorName || clubId,
      actorName: req.mentor.mentorName || "Mentor",
      actorRole: "mentor",
      schoolId: req.mentor.schoolId || "ccws",
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });

    if (result.notFound) {
      return res.status(404).json({ error: "Attendance session not found." });
    }
    if (result.error === "unmarked_remaining") {
      return res.status(400).json({
        error: `${result.unmarkedStudents.length} member(s) still Unmarked. Mark every member before submitting roll call.`,
        unmarkedStudents: result.unmarkedStudents
      });
    }
    if (result.error === "correction_reason_required") {
      return res.status(400).json({
        error: "Please enter a correction reason before updating an already-submitted roll call."
      });
    }

    res.json({
      session: result.session,
      isCorrection: result.isCorrection,
      correctionsLogged: result.diffsCount
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

app.delete("/api/mentor/attendance/:id", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.mentor.schoolId || "ccws";
    const clubId = req.mentor.clubId.toLowerCase();
    const deleted = await db.attendance.deleteOne(req.params.id, clubId, schoolId);
    if (!deleted) return res.status(404).json({ error: "Attendance session not found." });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

app.post("/api/student/attendance/checkin", checkinRateLimit, requireStudentAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.student.schoolId || "ccws";
    const clubId = req.student.clubId.toLowerCase();
    const enrollmentNo = req.student.enrollmentNo;
    const code = String(req.body?.code || "").trim();
    const sessionId = String(req.body?.sessionId || "").trim();

    if (!/^\d{4}$/.test(code)) {
      return res.status(400).json({ error: "Enter the 4-digit attendance check-in code." });
    }

    const sessions = await db.attendance.listByClub(clubId, schoolId);
    if (sessionId) {
      const explicit = sessions.find(s => String(s._id) === sessionId);
      if (explicit && !explicit.allowSelfCheckin) {
        return res.status(403).json({
          error: "Student self check-in is disabled for this session. Your mentor records attendance."
        });
      }
    }

    const now = Date.now();
    const target = sessions.find(s => {
      if (!s.allowSelfCheckin) return false;
      if (sessionId && String(s._id) !== sessionId) return false;
      if (!s.checkInCode || s.checkInCode !== code) return false;
      if (s.codeExpiresAt && Date.parse(s.codeExpiresAt) <= now) return false;
      return true;
    });

    if (!target) {
      const hasAnySelfCheckin = sessions.some(s => s.allowSelfCheckin && s.checkInCode);
      if (!hasAnySelfCheckin) {
        return res.status(403).json({
          error: "Student self check-in is disabled by school phone policy. Attendance is marked by your mentor."
        });
      }
      return res.status(400).json({ error: "Invalid or expired check-in code." });
    }

    const member = await db.members.findOne(clubId, enrollmentNo, schoolId);
    const updated = await db.attendance.updateRecords(String(target._id), clubId, [{
      enrollmentNo,
      studentName: member?.name || "",
      status: "present",
      source: "student_self_checkin",
      checkedInAt: new Date().toISOString(),
      markedBy: "self-checkin"
    }], schoolId);
    res.json({ ok: true, sessionTitle: updated.title, sessionDate: updated.sessionDate });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── In-App Club Join Applications ─────────────────────────────────────────────

function generateClaimCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 6; i++) code += chars[crypto.randomInt(0, chars.length)];
  return code;
}

app.post("/api/clubs/:clubId/join-requests", joinRateLimit, async (req, res) => {
  try {
    await connectDB();
    const clubId = String(req.params.clubId || "").toLowerCase().trim();
    const schoolId = resolveTenantSchoolId(req);
    const clubDoc = clubId ? await db.clubs.findById(clubId, schoolId).catch(() => null) : null;
    if (!clubId || !clubDoc || clubDoc.isActive === false) {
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

    const existingMember = await db.members.findOne(clubId, enrollmentNo, schoolId);
    const pendingReq = await db.joinRequests.findPendingByEnrollment(clubId, enrollmentNo, schoolId);
    if ((existingMember && existingMember.status === "active") || pendingReq) {
      return res.status(409).json({
        error: "An application or active membership already exists for this enrollment number. Check Status & Claim or sign in via the Student Portal."
      });
    }

    const claimCode = generateClaimCode();
    const created = await db.joinRequests.create({
      schoolId,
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
      message: `Application submitted to ${resolveClubMeta(clubId, schoolId).name}. Save your claim code (${claimCode}) to pick up your login credentials once approved.`
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// Public in-app credential pickup verified by enrollmentNo + claimCode
app.post("/api/clubs/:clubId/join-requests/status", claimRateLimit, async (req, res) => {
  try {
    await connectDB();
    const clubId = String(req.params.clubId || "").toLowerCase().trim();
    const enrollmentNo = normalizeEnrollmentNo(req.body?.enrollmentNo);
    const claimCode = String(req.body?.claimCode || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");

    if (!clubId || !enrollmentNo || !claimCode) {
      return res.status(400).json({ error: "Club, enrollment number, and claim code are required." });
    }

    const schoolId = resolveTenantSchoolId(req);
    const reqItem = await db.joinRequests.findByEnrollmentAndClaimCode(clubId, enrollmentNo, claimCode, schoolId);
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

    let initialPassword = null;
    if (reqItem.initialPassword) {
      const claimedNow = await db.joinRequests.claimPasswordAtomic(String(reqItem._id), clubId, new Date().toISOString(), schoolId);
      if (claimedNow) {
        initialPassword = reqItem.initialPassword;
      }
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
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

app.get("/api/mentor/join-requests", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.mentor.schoolId || "ccws";
    const clubId = req.mentor.clubId.toLowerCase();
    const requests = await db.joinRequests.listByClub(clubId, schoolId);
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
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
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

    const schoolId = req.mentor.schoolId || "ccws";
    const reqItem = await db.joinRequests.findById(req.params.id, clubId, schoolId);
    if (!reqItem) return res.status(404).json({ error: "Join request not found." });
    if (reqItem.status !== "pending") {
      return res.status(400).json({ error: `Request already ${reqItem.status}.` });
    }

    const now = new Date().toISOString();
    const reviewer = req.mentor.mentorName || "Club Mentor";
    const ipAddress = normalizeClientIp(req.ip || req.headers["x-forwarded-for"]);

    if (decision === "rejected") {
      const updated = await db.joinRequests.updateDecision(req.params.id, clubId, {
        status: "rejected",
        initialPassword: "",
        reviewedBy: reviewer,
        reviewedAt: now
      }, schoolId);
      await db.logAuditEvent({
        schoolId,
        clubId,
        actorRole: "mentor",
        actorId: reviewer,
        actorLabel: reviewer,
        action: "join_request.rejected",
        targetType: "club_join_request",
        targetId: req.params.id,
        metadata: { enrollmentNo: reqItem.enrollmentNo, studentName: reqItem.studentName },
        ipAddress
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
    const passwordHash = await bcrypt.hash(generatedPassword, 10);

    const txResult = await db.joinRequests.approveAndEnroll({
      requestId: req.params.id,
      clubId,
      schoolId,
      grade,
      section,
      passwordHash,
      initialPassword: generatedPassword,
      reviewer,
      reviewedById: reviewer,
      now,
      ipAddress
    });
    if (txResult.errorStatus) {
      return res.status(txResult.errorStatus).json({ error: txResult.error });
    }
    const { request: updated, member } = txResult;

    const clubMeta = resolveClubMeta(clubId, schoolId);
    const tenantCfg = await db.schoolConfig.get(schoolId).catch(() => null);
    const brandLabel = tenantCfg?.shortName ? `${tenantCfg.shortName} Clubs` : "School Clubs";
    const emailSent = await sendJoinWelcomeEmail({
      toEmail: reqItem.email,
      studentName: reqItem.studentName,
      clubName: `${clubMeta.name} Club`,
      enrollmentNo: reqItem.enrollmentNo,
      password: generatedPassword,
      brandLabel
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
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── Shared Resources & Files Library ──────────────────────────────────────────

app.get("/api/club-space/resources", requireClubParticipant, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.participant.schoolId || "ccws";
    const clubId = req.participant.clubId.toLowerCase();
    const [pinned, chatMsgs] = await Promise.all([
      db.resources.listByClub(clubId, schoolId),
      db.messages.findGroupAttachments(clubId, schoolId)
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
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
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
        if (!verifyUploadedFileMagic(req.file)) {
          return res.status(400).json({ error: "Uploaded file content does not match its declared extension." });
        }
        const stored = await storeUploadedAttachment(clubId, req.file, {
          schoolId: req.mentor.schoolId || "ccws",
          entityType: "resource",
          uploadedByRole: "mentor",
          uploadedById: req.mentor.mentorName || "Club Mentor"
        });
        const resource = await db.resources.create({
          schoolId: req.mentor.schoolId || "ccws",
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
        schoolId: req.mentor.schoolId || "ccws",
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
      console.error(err);
    res.status(500).json({ error: "Internal server error." });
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
    const schoolId = req.mentor.schoolId || "ccws";
    const clubId = req.mentor.clubId.toLowerCase();
    const deleted = await db.resources.deleteOne(req.params.id, clubId, schoolId);
    if (!deleted) return res.status(404).json({ error: "Resource not found." });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── Club Events & RSVPs ───────────────────────────────────────────────────────

function formatEventWithCounts(ev, viewerEnrollmentNo, includeRsvps = false) {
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
  const out = { ...ev, counts: { going, maybe, declined }, myRsvp };
  if (!includeRsvps) {
    delete out.rsvps;
  }
  return out;
}

app.get("/api/club-space/events", requireClubParticipant, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.participant.schoolId || "ccws";
    const clubId = req.participant.clubId.toLowerCase();
    const isMentor = req.participant.kind === "mentor";
    const viewerId = isMentor ? null : req.participant.enrollmentNo;
    const list = await db.events.listByClub(clubId, schoolId);
    res.json({ events: list.map(ev => formatEventWithCounts(ev, viewerId, isMentor)) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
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
    const competencyTags = db.normalizeCompetencyTags(req.body?.competency_tags ?? req.body?.competencyTags);
    const sewaHours = db.parseSewaHours(req.body?.sewa_hours ?? req.body?.sewaHours);

    if (!title || title.length > 140) {
      return res.status(400).json({ error: "Event title is required (max 140 chars)." });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) {
      return res.status(400).json({ error: "Event date must use YYYY-MM-DD format." });
    }

    const created = await db.events.create({
      schoolId: req.mentor.schoolId || "ccws",
      clubId,
      title,
      description,
      eventDate,
      startTime,
      location,
      rsvps: [],
      competencyTags,
      sewaHours,
      createdBy: req.mentor.mentorName || "Club Mentor",
      createdAt: new Date().toISOString()
    });
    res.status(201).json({ event: formatEventWithCounts(created, null) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

app.delete("/api/mentor/events/:id", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.mentor.schoolId || "ccws";
    const clubId = req.mentor.clubId.toLowerCase();
    const deleted = await db.events.deleteOne(req.params.id, clubId, schoolId);
    if (!deleted) return res.status(404).json({ error: "Event not found." });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

app.post("/api/student/events/:id/rsvp", requireStudentAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.student.schoolId || "ccws";
    const clubId = req.student.clubId.toLowerCase();
    const enrollmentNo = req.student.enrollmentNo;
    const status = String(req.body?.status || "").toLowerCase();
    if (!["going", "maybe", "declined"].includes(status)) {
      return res.status(400).json({ error: "RSVP status must be going, maybe, or declined." });
    }

    const member = await db.members.findOne(clubId, enrollmentNo, schoolId);
    const updated = await db.events.upsertRsvp(req.params.id, clubId, {
      enrollmentNo,
      studentName: member?.name || enrollmentNo,
      status,
      updatedAt: new Date().toISOString()
    }, schoolId);
    if (!updated) return res.status(404).json({ error: "Event not found." });

    res.json({ event: formatEventWithCounts(updated, enrollmentNo) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── Student Self-Service Password Change ──────────────────────────────────────

app.post("/api/student/change-password", requireStudentAuth, (_req, res) => {
  return res.status(403).json({ error: "Students cannot change their own passwords. Ask your club mentor to reset it." });
});

// ─── Achievement Badges & Honors ───────────────────────────────────────────────

app.get("/api/club-space/badges", requireClubParticipant, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.participant.schoolId || "ccws";
    const clubId = req.participant.clubId.toLowerCase();
    const enr = req.query.enrollmentNo ? normalizeEnrollmentNo(req.query.enrollmentNo) : undefined;
    const badges = await db.badges.listByClub(clubId, enr || undefined, schoolId);
    res.json({ badges });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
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
    const competencyTags = db.normalizeCompetencyTags(req.body?.competency_tags ?? req.body?.competencyTags);
    const sewaHours = db.parseSewaHours(req.body?.sewa_hours ?? req.body?.sewaHours);

    if (!enrollmentNo) return res.status(400).json({ error: "Select a member to award." });
    if (!title || title.length > 80) return res.status(400).json({ error: "Badge title is required (max 80 chars)." });

    const schoolId = req.mentor.schoolId || "ccws";
    const member = await db.members.findOne(clubId, enrollmentNo, schoolId);
    if (!member) return res.status(404).json({ error: "Member not found in this club." });

    const badge = await db.badges.create({
      schoolId: req.mentor.schoolId || "ccws",
      clubId,
      enrollmentNo,
      studentName: member.name || enrollmentNo,
      title,
      icon,
      note,
      competencyTags,
      sewaHours,
      awardedBy: req.mentor.mentorName || "Club Mentor",
      awardedAt: new Date().toISOString()
    });
    await db.logAuditEvent({
      schoolId: req.mentor.schoolId || "ccws",
      clubId,
      actorRole: "mentor",
      actorId: req.mentor.mentorName || clubId,
      actorLabel: req.mentor.mentorName || "Club Mentor",
      action: "badge.awarded",
      targetType: "club_badge",
      targetId: badge._id,
      metadata: { enrollmentNo, title },
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });
    let houseAward = null;
    const creditHouse = String(req.body?.house || member.house || "").trim();
    if (creditHouse) {
      const schoolId = req.mentor.schoolId || "ccws";
      const hCfg = await db.houses.getConfig(schoolId);
      const pts = Number(hCfg.pointRules.badgeAward || 0);
      if (pts > 0) {
        const resAward = await db.houses.awardPoints({
          schoolId,
          house: creditHouse,
          clubId,
          enrollmentNo,
          studentName: member.name || enrollmentNo,
          points: pts,
          sourceType: "badge",
          sourceId: String(badge._id),
          reason: `Badge Awarded: ${title}`,
          awardedByRole: "mentor",
          awardedBy: req.mentor.mentorName || "Club Mentor",
          ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
        });
        houseAward = resAward.entry || null;
      }
    }
    res.status(201).json({ badge, houseAward });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

app.delete("/api/mentor/badges/:id", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.mentor.schoolId || "ccws";
    const clubId = req.mentor.clubId.toLowerCase();
    const deleted = await db.badges.deleteOne(req.params.id, clubId, schoolId);
    if (!deleted) return res.status(404).json({ error: "Badge not found." });
    await db.logAuditEvent({
      schoolId: req.mentor.schoolId || "ccws",
      clubId,
      actorRole: "mentor",
      actorId: req.mentor.mentorName || clubId,
      actorLabel: req.mentor.mentorName || "Club Mentor",
      action: "badge.revoked",
      targetType: "club_badge",
      targetId: req.params.id,
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── School Facility & Resource Bookings ─────────────────────────────────────────

function normalizeHhMm(val) {
  const m = String(val || "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return "";
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return "";
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

app.get("/api/club-space/bookings", requireClubParticipant, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.participant.clubId.toLowerCase();
    const bookings = await db.bookings.listVisible({
      schoolId: req.participant.schoolId || "ccws",
      clubId
    });
    res.json({ bookings });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

app.post("/api/mentor/bookings", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const resourceName = String(
      req.body?.resource_name || req.body?.resourceName || req.body?.facilityName || ""
    ).trim().slice(0, 100);
    const bookingDate = String(req.body?.booking_date || req.body?.bookingDate || "").trim();
    const startTime = normalizeHhMm(req.body?.start_time || req.body?.startTime);
    const endTime = normalizeHhMm(req.body?.end_time || req.body?.endTime);
    const purpose = String(req.body?.purpose || "").trim().slice(0, 400);
    const expectedHeadcount = Math.max(0, Number(req.body?.expected_headcount || req.body?.expectedHeadcount || 0) || 0);

    if (!resourceName) {
      return res.status(400).json({ error: "Facility / resource name is required." });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(bookingDate)) {
      return res.status(400).json({ error: "Booking date must use YYYY-MM-DD format." });
    }
    if (!startTime || !endTime || endTime <= startTime) {
      return res.status(400).json({ error: "Valid start and end times (HH:MM, end after start) are required." });
    }

    const result = await db.bookings.createPendingWithOverlapCheck({
      schoolId: req.mentor.schoolId || "ccws",
      clubId,
      resourceName,
      bookingDate,
      startTime,
      endTime,
      purpose,
      expectedHeadcount,
      bookedBy: req.mentor.mentorName || clubId
    });

    if (result.conflict) {
      return res.status(409).json({
        error: `${resourceName} is already booked on ${bookingDate} (${result.conflict.startTime}–${result.conflict.endTime}).`,
        conflict: result.conflict
      });
    }

    res.status(201).json({ booking: result.booking });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

app.delete("/api/mentor/bookings/:id", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.mentor.schoolId || "ccws";
    const clubId = req.mentor.clubId.toLowerCase();
    const deleted = await db.bookings.deleteByMentor(req.params.id, clubId, schoolId);
    if (!deleted) return res.status(404).json({ error: "Booking not found." });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

app.get("/api/admin/bookings", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const bookings = await db.bookings.listVisible({
      schoolId: req.admin.schoolId || "ccws",
      clubId: req.query.clubId ? String(req.query.clubId).toLowerCase() : "",
      status: req.query.status ? String(req.query.status).toLowerCase() : "",
      includeAll: true
    });
    res.json({ bookings });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

app.patch("/api/admin/bookings/:id", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const status = String(req.body?.status || "").toLowerCase();
    const adminNote = String(req.body?.admin_note || req.body?.adminNote || "").trim().slice(0, 400);
    if (status !== "approved" && status !== "rejected") {
      return res.status(400).json({ error: "Status must be 'approved' or 'rejected'." });
    }
    const result = await db.bookings.reviewByAdmin(req.params.id, {
      schoolId: req.admin.schoolId || "ccws",
      status,
      adminNote,
      reviewedBy: req.admin.username || "Principal / Admin"
    });
    if (result.notFound) return res.status(404).json({ error: "Booking not found." });
    if (result.conflict) {
      return res.status(409).json({
        error: `Cannot approve: overlaps with approved booking (${result.conflict.startTime}–${result.conflict.endTime}).`,
        conflict: result.conflict
      });
    }
    res.json({ booking: result.booking });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── Admin Safeguarding / Reported Peer Messages ─────────────────────────────────

app.get("/api/admin/reported-messages", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const reports = await db.messages.listReported({
      schoolId: req.admin.schoolId || "ccws",
      clubId: req.query.clubId ? String(req.query.clubId).toLowerCase() : "",
      status: req.query.status ? String(req.query.status).toLowerCase() : ""
    });
    res.json({ reports });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

app.patch("/api/admin/reported-messages/:id", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const status = String(req.body?.status || "reviewed").toLowerCase();
    const deleteMessage = Boolean(req.body?.deleteMessage) || status === "deleted";
    const resolved = await db.messages.resolveReport(req.params.id, {
      status,
      reviewedBy: req.admin.username || "Principal / Admin",
      actorRole: "admin",
      deleteMessage,
      schoolId: req.admin.schoolId || "ccws"
    });
    if (!resolved) return res.status(404).json({ error: "Report not found." });
    res.json({ report: resolved });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// GET /api/admin/audit-logs — immutable security & operational audit feed
app.get("/api/admin/audit-logs", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.admin.schoolId || "ccws";
    const result = await db.auditLogs.list({
      schoolId,
      clubId: req.query.clubId ? String(req.query.clubId).toLowerCase() : "",
      action: req.query.action ? String(req.query.action) : "",
      actorRole: req.query.actorRole ? String(req.query.actorRole) : "",
      page: Number(req.query.page || 1),
      limit: Number(req.query.limit || 25)
    });
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── Admin Cross-Club Analytics Overview ───────────────────────────────────────

app.get("/api/admin/overview", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.admin.schoolId || "ccws";
    const schoolClubs = await db.clubs.findAll({ schoolId, includeInactive: true });
    const clubMetaMap = new Map(schoolClubs.map(c => [(c.clubId || "").toLowerCase(), c]));
    const allIds = Array.from(clubMetaMap.keys());

    const stats = await db.getAdminStats(allIds, schoolId);
    const enrichedClubs = stats.clubs.map(row => {
      const meta = clubMetaMap.get(row.clubId) || {};
      return {
        ...row,
        name: meta.name || row.clubId,
        formattedName: meta.formattedName || meta.name || row.clubId,
        mentorName: meta.mentorName || "",
        category: meta.category || "General",
        color: meta.color || "#1B2A3A",
        order: meta.order || 99
      };
    }).sort((a, b) => (a.order || 99) - (b.order || 99));

    res.json({ totals: stats.totals, clubs: enrichedClubs });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── NEP 2020 / PARAKH Competencies, SEWA Evidence, 360° Reflections & HPC ──────

app.put("/api/mentor/entities/:kind/:id/competencies", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.mentor.schoolId || "ccws";
    const kind = String(req.params.kind || "").toLowerCase();
    const clubId = req.mentor.clubId.toLowerCase();
    const competencyTags = db.normalizeCompetencyTags(req.body?.competency_tags ?? req.body?.competencyTags);
    const sewaHours = db.parseSewaHours(req.body?.sewa_hours ?? req.body?.sewaHours);

    let updated = null;
    if (kind === "task") {
      updated = await db.tasks.updateEntityMeta(req.params.id, clubId, { competencyTags, sewaHours }, schoolId);
    } else if (kind === "event") {
      updated = await db.events.updateEntityMeta(req.params.id, clubId, { competencyTags, sewaHours }, schoolId);
    } else if (kind === "badge") {
      updated = await db.badges.updateEntityMeta(req.params.id, clubId, { competencyTags, sewaHours }, schoolId);
    } else if (kind === "activity") {
      updated = await db.activities.updateEntityMeta(req.params.id, clubId, { competencyTags, sewaHours }, schoolId);
      if (updated) {
        STORE = getPersistedActivities();
        const mem = STORE.find(a => a.id === req.params.id);
        if (mem) {
          mem.competencyTags = competencyTags;
          mem.sewaHours = sewaHours;
          savePersistedActivities(STORE);
        }
        invalidateCache(clubId);
      }
    } else {
      return res.status(400).json({ error: "Invalid entity kind. Use task, event, activity, or badge." });
    }

    if (!updated) return res.status(404).json({ error: "Entity not found for this club." });
    res.json({ kind, id: req.params.id, competencyTags, sewaHours, entity: updated });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// GET /api/student/reflection — fetch student's own reflection + teammates for peer nomination
app.get("/api/student/reflection", requireStudentAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.student.clubId.toLowerCase();
    const enrollmentNo = req.student.enrollmentNo;
    const schoolId = req.student.schoolId || "ccws";
    const term = String(req.query.term || "2026-27-T1").trim().slice(0, 32) || "2026-27-T1";

    const [reflection, roster, allRefs] = await Promise.all([
      db.reflections.findOne(clubId, enrollmentNo, term, schoolId),
      db.members.findActiveByClub(clubId, schoolId),
      db.reflections.listByClub(clubId, term, schoolId)
    ]);

    const teammates = roster
      .filter(m => m.enrollmentNo !== enrollmentNo)
      .map(m => ({ enrollmentNo: m.enrollmentNo, name: m.name || m.enrollmentNo, role: m.role || "member" }));
    const endorsementsReceived = allRefs.filter(r => r.peerNominationEnrollmentNo === enrollmentNo).length;

    res.json({
      term,
      reflection,
      teammates,
      endorsementsReceived,
      peerCategories: db.PEER_NOMINATION_CATEGORIES,
      competencies: db.PARAKH_COMPETENCIES
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// POST /api/student/reflection — submit 360° self-reflection + teammate nomination
app.post("/api/student/reflection", requireStudentAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.student.clubId.toLowerCase();
    const enrollmentNo = req.student.enrollmentNo;
    const schoolId = req.student.schoolId || "ccws";
    const term = String(req.body?.term || "2026-27-T1").trim().slice(0, 32) || "2026-27-T1";

    const skillBuilt = String(req.body?.skill_built ?? req.body?.skillBuilt ?? req.body?.strengthsNote ?? "").trim();
    const projectContribution = String(req.body?.project_contribution ?? req.body?.projectContribution ?? req.body?.sewaReflection ?? "").trim();
    const growthGoal = String(req.body?.growth_goal ?? req.body?.growthGoal ?? "").trim();
    const selfRating = Number(req.body?.self_rating ?? req.body?.selfRating ?? 5);
    const competencySelfTags = req.body?.competency_self_tags ?? req.body?.competencySelfTags ?? [];

    const nomEnrRaw = String(req.body?.peer_nomination_enrollment_no ?? req.body?.peerNominationEnrollmentNo ?? "").trim();
    const nomEnr = nomEnrRaw ? normalizeEnrollmentNo(nomEnrRaw) : "";
    const nomCategory = String(req.body?.peer_nomination_category ?? req.body?.peerNominationCategory ?? "").trim();
    const nomReason = String(req.body?.peer_nomination_reason ?? req.body?.peerNominationReason ?? "").trim();

    if (!skillBuilt && !projectContribution) {
      return res.status(400).json({ error: "Please share your reflection on skills built and project contribution." });
    }
    if (nomEnr) {
      if (nomEnr === enrollmentNo) {
        return res.status(400).json({ error: "You cannot nominate yourself. Select a teammate from your club." });
      }
      const peerMember = await db.members.findOne(clubId, nomEnr, schoolId);
      if (!peerMember || peerMember.status === "revoked") {
        return res.status(404).json({ error: "Nominated teammate was not found in this club." });
      }
      if (nomCategory && !db.PEER_NOMINATION_CATEGORIES.includes(nomCategory)) {
        return res.status(400).json({ error: "Invalid peer nomination category." });
      }
    }

    const reflection = await db.reflections.upsertStudent({
      schoolId,
      clubId,
      enrollmentNo,
      term,
      skillBuilt,
      projectContribution,
      selfRating,
      growthGoal,
      competencySelfTags,
      peerNominationEnrollmentNo: nomEnr,
      peerNominationCategory: nomCategory,
      peerNominationReason: nomReason
    });

    res.json({ reflection });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// GET /api/student/portfolio — aggregated multi-club portfolio for Student Digital Portfolio
app.get("/api/student/portfolio", requireStudentAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.student.clubId.toLowerCase();
    const enrollmentNo = req.student.enrollmentNo;
    const schoolId = req.student.schoolId || "ccws";
    const term = String(req.query.term || "2026-27-T1").trim().slice(0, 32) || "2026-27-T1";

    const portfolio = await db.buildStudentPortfolio(enrollmentNo, clubId, term, schoolId, resolveClubMeta);
    res.json(portfolio);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// GET /api/mentor/hpc — mentor HPC workbench data for active club roster
app.get("/api/mentor/hpc", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const schoolId = req.mentor.schoolId || "ccws";
    const term = String(req.query.term || "2026-27-T1").trim().slice(0, 32) || "2026-27-T1";
    const students = await db.buildClubHpcRoster(clubId, term, schoolId);
    res.json({ term, clubId, competencies: db.PARAKH_COMPETENCIES, students });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

function buildDeterministicHpcRemark(telemetry, clubName) {
  const name = telemetry.name || telemetry.enrollmentNo;
  const attStr = telemetry.attendancePct !== null && telemetry.attendancePct !== undefined
    ? `${telemetry.attendancePct}% session attendance`
    : "active club participation";
  const topComps = (telemetry.competencyCounts || []).filter(c => c.count > 0).slice(0, 3).map(c => c.competency);
  const compPhrase = topComps.length ? topComps.join(", ") : "Collaboration and Responsibility";
  const sewaStr = `${Number(telemetry.sewaHours || 0)} verified SEWA hours`;
  const badgePart = telemetry.badgesCount > 0
    ? ` and earned ${telemetry.badgesCount} achievement badge${telemetry.badgesCount === 1 ? "" : "s"}`
    : "";
  const peerPart = telemetry.peerEndorsementsCount > 0
    ? ` Recognized by teammates (${telemetry.peerEndorsementsCount} peer endorsement${telemetry.peerEndorsementsCount === 1 ? "" : "s"}), ${name.split(" ")[0]} brings constructive energy to group initiatives.`
    : ` Across club activities, ${name.split(" ")[0]} brings thoughtful consistency to collaborative tasks.`;
  return `${name} demonstrated commendable engagement in the ${clubName} Club, maintaining ${attStr} while completing ${telemetry.tasksCompleted} club task${telemetry.tasksCompleted === 1 ? "" : "s"}${badgePart}. Evidence reflects growing strengths in ${compPhrase} alongside ${sewaStr}.${peerPart}`;
}

// POST /api/mentor/hpc/generate — Groq fallback chain HPC remark drafter (strictly grounded + DPDP safe)
app.post("/api/mentor/hpc/generate", aiRateLimit, requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const schoolId = req.mentor.schoolId || "ccws";
    const enrollmentNo = normalizeEnrollmentNo(req.body?.enrollmentNo);
    const term = String(req.body?.term || "2026-27-T1").trim().slice(0, 32) || "2026-27-T1";
    const saveDraft = req.body?.saveDraft !== false;

    if (!enrollmentNo) return res.status(400).json({ error: "enrollmentNo is required." });

    const [member, telemetry] = await Promise.all([
      db.members.findOne(clubId, enrollmentNo, schoolId),
      db.computeClubStudentTelemetry(clubId, enrollmentNo, term, schoolId)
    ]);
    if (!telemetry) return res.status(404).json({ error: "Student not found in active club roster." });

    const meta = resolveClubMeta(clubId, schoolId);
    const clubName = meta?.name || req.mentor.clubName || clubId;
    const telemetryPayload = {
      studentName: "[STUDENT]",
      clubName,
      role: telemetry.role,
      attendancePct: telemetry.attendancePct,
      sessionsPresent: telemetry.sessionsPresent,
      tasksCompleted: telemetry.tasksCompleted,
      completedTaskTitles: telemetry.completedTasks.slice(0, 8).map(t => t.title),
      sewaHours: telemetry.sewaHours,
      badgesCount: telemetry.badgesCount,
      badgeTitles: telemetry.badges.map(b => b.title),
      topCompetencies: telemetry.topCompetencies,
      studentSelfReflection: telemetry.reflection
        ? {
            skillBuilt: telemetry.reflection.skillBuilt,
            projectContribution: telemetry.reflection.projectContribution
          }
        : null,
      peerEndorsementsCount: telemetry.peerEndorsementsCount,
      peerEndorsementCategories: telemetry.peerEndorsements.map(p => p.category)
    };

    const HPC_SYSTEM_PROMPT =
      "You are an academic mentor drafting a CBSE PARAKH Holistic Progress Card (HPC) descriptive remark for a K-12 school student. " +
      "Write strictly between 60 and 80 words in clear, warm, professional third-person prose using '[STUDENT]' as the student's name. " +
      "GROUNDING RULE: Base every single claim EXCLUSIVELY on the verified telemetry JSON provided by the user. " +
      "NEVER invent exam marks, awards, competitions, dates, hours, or facts not present in the JSON. " +
      "Output only the remark paragraph with no heading or bullet points.";

    const HPC_MODELS = [
      "qwen/qwen3.8-27b",
      "openai/gpt-oss-120b",
      "openai/gpt-oss-20b"
    ];

    let remarkText = "";
    let modelUsed = "";
    let source = "fallback";

    if (GROQ_API_KEY && member?.guardianConsent) {
      const hpcOut = await runGroqWithBudget({
        groqClient: groq,
        messages: [
          { role: "system", content: HPC_SYSTEM_PROMPT },
          { role: "user", content: `Verified student telemetry JSON:\n${JSON.stringify(telemetryPayload)}` }
        ],
        models: HPC_MODELS,
        temperature: 0.35,
        maxTokens: 220,
        totalBudgetMs: 6000,
        label: "Groq HPC"
      });
      remarkText = hpcOut.text ? hpcOut.text.replace(/\[STUDENT\]/g, telemetry.name || "The student") : "";
      modelUsed = hpcOut.modelUsed;
      if (remarkText) source = "groq";
    }

    if (!remarkText) {
      remarkText = buildDeterministicHpcRemark(telemetry, clubName);
      modelUsed = member?.guardianConsent ? "deterministic-telemetry-fallback" : "deterministic-dpdp-consent-required";
      source = "fallback";
    }

    let reflection = telemetry.reflection;
    if (saveDraft) {
      reflection = await db.reflections.saveMentorHpc({
        schoolId,
        clubId,
        enrollmentNo,
        term,
        aiHpcRemark: remarkText,
        mentorApprovedRemark: reflection?.mentorApprovedRemark || "",
        reviewedBy: req.mentor.mentorName || "Club Mentor",
        ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
      });
    }

    res.json({
      enrollmentNo,
      term,
      remark: remarkText,
      aiHpcRemark: remarkText,
      modelUsed,
      source,
      reflection
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// PATCH /api/mentor/hpc/:enrollmentNo — edit & approve HPC remark for official report card
app.patch("/api/mentor/hpc/:enrollmentNo", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const clubId = req.mentor.clubId.toLowerCase();
    const schoolId = req.mentor.schoolId || "ccws";
    const enrollmentNo = normalizeEnrollmentNo(req.params.enrollmentNo);
    const term = String(req.body?.term || "2026-27-T1").trim().slice(0, 32) || "2026-27-T1";

    const member = await db.members.findOne(clubId, enrollmentNo, schoolId);
    if (!member || member.status === "revoked") {
      return res.status(404).json({ error: "Student not found in active club roster." });
    }

    const mentorApprovedRemark = req.body?.remark !== undefined
      ? req.body.remark
      : req.body?.mentorApprovedRemark;
    const approved = req.body?.approved !== undefined
      ? Boolean(req.body.approved)
      : req.body?.approvedForHpc !== undefined
        ? Boolean(req.body.approvedForHpc)
        : undefined;

    if (approved === true && !String(mentorApprovedRemark || "").trim()) {
      const existing = await db.reflections.findOne(clubId, enrollmentNo, term, schoolId);
      if (!existing?.mentorApprovedRemark && !existing?.aiHpcRemark) {
        return res.status(400).json({ error: "Please write or generate a remark before approving for report card." });
      }
    }

    const reflection = await db.reflections.saveMentorHpc({
      schoolId,
      clubId,
      enrollmentNo,
      term,
      mentorApprovedRemark,
      aiHpcRemark: req.body?.aiHpcRemark,
      mentorObservation: req.body?.mentorObservation,
      approved,
      reviewedBy: req.mentor.mentorName || "Club Mentor",
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });

    res.json({ reflection });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// GET /api/admin/hpc-export — school-wide NEP 2020 / SEWA / PARAKH CSV export for Admin ERP
function escapeCsvCell(val) {
  let str = String(val ?? "");
  // Prevent Excel CSV formula injection on leading = + - @
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

app.get("/api/admin/hpc-export", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.admin.schoolId || "ccws";
    const term = String(req.query.term || "2026-27-T1").trim().slice(0, 32) || "2026-27-T1";
    const format = String(req.query.format || "csv").toLowerCase();

    const rows = await db.buildSchoolExportRows(term, schoolId, resolveClubMeta);

    await db.logAuditEvent({
      schoolId,
      actorRole: "admin",
      actorId: req.admin.username || "admin",
      action: "hpc.csv_exported",
      targetType: "school_hpc",
      targetId: term,
      metadata: { rowCount: rows.length, format },
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });

    if (format === "json") {
      return res.json({ term, rows });
    }

    const formatMap = {
      entab: [
        ["Adm No", "enrollment_no"], ["Student Name", "name"], ["Class", "grade"], ["Div", "section"],
        ["House", "house"], ["CCA Club", "club_name"], ["Attendance %", "attendance_rate"],
        ["SEWA Hours", "sewa_hours"], ["Mentor Remark", "mentor_approved_remark"]
      ],
      edunext: [
        ["Admission No", "enrollment_no"], ["Student Name", "name"], ["Class Name", "grade"], ["Section Name", "section"],
        ["House Name", "house"], ["Club", "club_name"], ["Role", "role"],
        ["Attendance Rate", "attendance_rate"], ["SEWA Hours", "sewa_hours"], ["HPC Remark", "mentor_approved_remark"]
      ],
      saras: [
        ["Reg No", "enrollment_no"], ["Candidate Name", "name"], ["Class", "grade"], ["Section", "section"],
        ["Co-Curricular", "club_name"], ["Attendance %", "attendance_rate"],
        ["SEWA Hours", "sewa_hours"], ["PARAKH Competencies", "competencies_summary"],
        ["Peer Endorsements", "peer_endorsements_count"], ["Mentor Certified Remark", "mentor_approved_remark"]
      ]
    };
    const preset = formatMap[format] || [
      ["enrollment_no", "enrollment_no"], ["name", "name"], ["grade", "grade"], ["section", "section"],
      ["house", "house"], ["club_name", "club_name"], ["role", "role"], ["attendance_rate", "attendance_rate"],
      ["sewa_hours", "sewa_hours"], ["competencies_summary", "competencies_summary"],
      ["peer_endorsements_count", "peer_endorsements_count"], ["mentor_approved_remark", "mentor_approved_remark"]
    ];

    const lines = [preset.map(([label]) => escapeCsvCell(label)).join(",")];
    rows.forEach(r => {
      lines.push(preset.map(([, key]) => escapeCsvCell(r[key])).join(","));
    });

    const safeTermFile = term.replace(/[^a-zA-Z0-9_-]/g, "") || "export";
    const safeSchoolFile = schoolId.replace(/[^a-zA-Z0-9_-]/g, "") || "school";
    const fmtSuffix = formatMap[format] ? `-${format}` : "";
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${safeSchoolFile}-hpc-export${fmtSuffix}-${safeTermFile}.csv"`);
    res.send(lines.join("\r\n"));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── Inter-House Cup Standings, Rules & Point Adjustments ─────────────────────

app.get(["/api/public/house-standings", "/api/houses/standings"], async (req, res) => {
  try {
    await connectDB();
    const schoolId = resolveTenantSchoolId(req);
    const data = await db.houses.getStandings(schoolId);
    res.setHeader("Cache-Control", "public, max-age=10, stale-while-revalidate=20");
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

app.post("/api/mentor/house-points", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.mentor.schoolId || "ccws";
    const clubId = req.mentor.clubId.toLowerCase();
    const enrollmentNo = req.body?.enrollmentNo ? normalizeEnrollmentNo(req.body.enrollmentNo) : "";
    let house = String(req.body?.house || "").trim();
    let studentName = "";
    if (enrollmentNo) {
      const m = await db.members.findOne(clubId, enrollmentNo, schoolId);
      if (m) {
        studentName = m.name || "";
        if (!house) house = m.house || "";
      }
    }
    const points = Number(req.body?.points);
    const sourceType = String(req.body?.sourceType || "competition").trim().slice(0, 32);
    const sourceId = String(req.body?.sourceId || uuidv4()).trim();
    const reason = String(req.body?.reason || "Club milestone / competition award").trim();

    if (!house) return res.status(400).json({ error: "House is required." });
    if (!Number.isFinite(points) || points <= 0 || points > 500) {
      return res.status(400).json({ error: "Point value must be between 1 and 500." });
    }
    const hCfg = await db.houses.getConfig(schoolId);
    const validHouse = (hCfg.houses || []).find(h => String(h.name || "").toLowerCase() === house.toLowerCase());
    if (!validHouse) {
      return res.status(400).json({ error: "Selected house is not configured for this school." });
    }
    house = validHouse.name;

    const out = await db.houses.awardPoints({
      schoolId,
      house,
      clubId,
      enrollmentNo,
      studentName,
      points,
      sourceType,
      sourceId,
      reason,
      awardedByRole: "mentor",
      awardedBy: req.mentor.mentorName || "Club Mentor",
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });
    if (out.duplicate) {
      return res.status(409).json({ error: "House points already awarded for this source and student.", code: "DUPLICATE_HOUSE_AWARD" });
    }
    if (out.error) return res.status(400).json({ error: out.error });
    res.status(201).json({ entry: out.entry });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

app.get("/api/admin/houses", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.admin.schoolId || "ccws";
    const [standings, ledger] = await Promise.all([
      db.houses.getStandings(schoolId),
      db.houses.listLedger({ schoolId, limit: 40 })
    ]);
    res.json({ ...standings, recentLedger: ledger });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

app.put("/api/admin/houses", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.admin.schoolId || "ccws";
    const saved = await db.houses.saveConfig({
      schoolId,
      housesList: req.body?.houses,
      pointRules: req.body?.pointRules,
      actorId: req.admin.username || "admin",
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });
    res.json(saved);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/admin/house-points", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.admin.schoolId || "ccws";
    const house = String(req.body?.house || "").trim();
    const points = Number(req.body?.points);
    const reason = String(req.body?.reason || "").trim();
    const clubId = String(req.body?.clubId || "").trim().toLowerCase();
    const sourceId = String(req.body?.sourceId || uuidv4()).trim();

    if (!house) return res.status(400).json({ error: "House is required." });
    if (!Number.isFinite(points) || points === 0) return res.status(400).json({ error: "Enter a non-zero points adjustment." });
    if (!reason) return res.status(400).json({ error: "Provide an audit reason for this point adjustment." });

    const out = await db.houses.awardPoints({
      schoolId,
      house,
      clubId,
      enrollmentNo: "",
      studentName: "",
      points,
      sourceType: "admin_adjustment",
      sourceId,
      reason,
      awardedByRole: "admin",
      awardedBy: req.admin.username || "Principal / Admin",
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });
    if (out.duplicate) return res.status(409).json({ error: "Duplicate point adjustment ID." });
    res.status(201).json({ entry: out.entry });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// ─── Principal's Command Centre, SARAS Inspection Dossier & Admin AI Insights ───

app.get("/api/admin/command-centre", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.admin.schoolId;
    const term = String(req.query.term || "2026-27-T1").trim();
    const tenantClubs = await db.clubs.findAll({ schoolId, includeInactive: false });
    const allIds = Array.from(new Set(
      (tenantClubs || []).map(c => String(c.clubId || "").toLowerCase()).filter(Boolean)
    ));

    const data = await db.getCommandCentre({ schoolId, term, clubIds: allIds, resolveClubMeta });
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

function computeDossierIntegrity(dossier, schoolId, academicYear, fromDate, toDate, termLabel = "") {
  const canonical = {
    schoolId,
    academicYear,
    termLabel: termLabel || "",
    fromDate: fromDate || "",
    toDate: toDate || "",
    kpis: dossier.kpis || {},
    houseStandings: dossier.houseStandings || [],
    competencyDistribution: dossier.competencyDistribution || [],
    clubs: (dossier.clubs || []).map(c => ({
      clubId: c.clubId,
      name: c.name,
      mentorName: c.mentorName || "",
      activeMembers: c.activeMembers ?? 0,
      attendancePct: c.attendancePct ?? null,
      totalSewaHours: c.totalSewaHours ?? 0,
      sessions: (c.sessions || []).map(s => ({
        sessionDate: s.sessionDate,
        startTime: s.startTime || "",
        title: s.title,
        presentCount: s.presentCount ?? 0,
        lateCount: s.lateCount ?? 0,
        absentCount: s.absentCount ?? 0,
        excusedCount: s.excusedCount ?? 0,
        totalRecords: s.totalRecords ?? 0,
        submitted: Boolean(s.submitted)
      })),
      approvedActivities: (c.approvedActivities || []).map(a => ({
        id: a.id || a._id || "",
        title: a.title || "",
        date: a.date || "",
        sewaHours: Number(a.sewaHours || 0),
        img: a.img || ""
      })),
      sewaLogs: (c.sewaLogs || []).map(l => ({
        kind: l.kind || "",
        title: l.title || "",
        totalHours: Number(l.totalHours || 0),
        participants: Number(l.participants || 0)
      })),
      mentorSignOff: c.mentorSignOff || {}
    }))
  };
  const serialized = stableStringify(canonical);
  const hash = crypto.createHash("sha256").update(serialized).digest("hex");
  const signatureHmac = crypto.createHmac("sha256", getDossierSigningKey()).update(hash).digest("hex");
  return { canonical, hash, signatureHmac };
}

app.get("/api/admin/inspection-dossier", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.admin.schoolId;
    const academicYear = String(req.query.academicYear || "2026-27").trim().slice(0, 24);
    const fromDate = String(req.query.fromDate || "").trim().slice(0, 10);
    const toDate = String(req.query.toDate || "").trim().slice(0, 10);
    const rawClubs = String(req.query.clubs || "").trim();
    const clubIds = rawClubs ? rawClubs.split(",").map(s => s.trim().toLowerCase()).filter(Boolean) : [];

    const dossier = await db.getInspectionDossier({
      schoolId,
      academicYear,
      fromDate,
      toDate,
      clubIds,
      resolveClubMeta
    });

    const { hash, signatureHmac } = computeDossierIntegrity(dossier, schoolId, academicYear, fromDate, toDate);
    dossier.integrity = {
      hash,
      signatureHmac,
      algorithm: "SHA-256 + HMAC-SHA256",
      termLocked: false,
      generatedAt: new Date().toISOString()
    };

    await db.logAuditEvent({
      schoolId,
      actorRole: "admin",
      actorId: req.admin.username || "admin",
      action: "inspection.dossier_generated",
      targetType: "inspection_dossier",
      targetId: academicYear,
      metadata: { fromDate, toDate, clubsCount: dossier.clubs.length, integrityHash: hash },
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });

    res.json(dossier);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

app.post("/api/admin/inspection-dossier/lock", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.admin.schoolId;
    const academicYear = String(req.body?.academicYear || "2026-27").trim().slice(0, 24);
    const termLabel = String(req.body?.termLabel || `${academicYear} Locked Binder`).trim().slice(0, 48);
    const fromDate = String(req.body?.fromDate || "").trim().slice(0, 10);
    const toDate = String(req.body?.toDate || "").trim().slice(0, 10);
    const clubIds = Array.isArray(req.body?.clubs)
      ? req.body.clubs.map(s => String(s || "").trim().toLowerCase()).filter(Boolean)
      : [];

    const dossier = await db.getInspectionDossier({
      schoolId,
      academicYear,
      fromDate,
      toDate,
      clubIds,
      resolveClubMeta
    });
    const { canonical, hash, signatureHmac } = computeDossierIntegrity(dossier, schoolId, academicYear, fromDate, toDate, termLabel);
    if (!(dossier.clubs || []).length) {
      return res.status(400).json({ error: "Cannot lock an empty inspection binder with zero clubs." });
    }
    const snapshot = await db.inspectionSnapshots.create({
      schoolId,
      academicYear,
      termLabel,
      fromDate,
      toDate,
      payload: canonical,
      integrityHash: hash,
      signatureHmac,
      lockedBy: req.admin.username || "admin"
    });

    await db.logAuditEvent({
      schoolId,
      actorRole: "admin",
      actorId: req.admin.username || "admin",
      action: "inspection.dossier_locked",
      targetType: "inspection_snapshot",
      targetId: snapshot?.id || hash,
      metadata: { academicYear, termLabel, integrityHash: hash },
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });

    res.status(201).json({
      snapshot,
      integrity: {
        hash,
        signatureHmac,
        algorithm: "SHA-256 + HMAC-SHA256",
        termLocked: true,
        lockedAt: snapshot?.lockedAt || new Date().toISOString(),
        verifyUrl: `/api/public/verify-dossier/${hash}`
      }
    });
  } catch (err) {
    console.error("Lock dossier error:", err);
    res.status(500).json({ error: "Could not lock inspection snapshot." });
  }
});

app.get("/api/admin/inspection-dossier/snapshots", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const snapshots = await db.inspectionSnapshots.list(req.admin.schoolId);
    res.json({ snapshots });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

app.get("/api/admin/inspection-dossier/snapshots/:id", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const snap = await db.inspectionSnapshots.findById(req.params.id, req.admin.schoolId);
    if (!snap) return res.status(404).json({ error: "Snapshot not found." });
    res.json({ snapshot: snap });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

app.get("/api/public/verify-dossier/:hash", async (req, res) => {
  try {
    await connectDB();
    const ip = String(req.ip || "unknown").split(",")[0].trim() || "unknown";
    const lim = await db.rateLimits.consumeWindowLimit(`verify-dossier:${ip}`, 30, 60 * 1000, "public");
    if (!lim.allowed) {
      res.setHeader("Retry-After", lim.secondsLeft);
      return res.status(429).json({ valid: false, error: "Too many verification requests. Retry shortly." });
    }
    const found = await db.inspectionSnapshots.findByHash(req.params.hash);
    if (!found) {
      return res.status(404).json({ valid: false, error: "No locked inspection binder matches this hash." });
    }
    const recomputedHash = crypto.createHash("sha256").update(stableStringify(found.payload || {})).digest("hex");
    const hashValid = safeTimingEqual(recomputedHash, found.integrityHash);
    const expectedHmac = crypto.createHmac("sha256", getDossierSigningKey()).update(found.integrityHash).digest("hex");
    const hmacValid = safeTimingEqual(expectedHmac, found.signatureHmac);
    const valid = hashValid && hmacValid;

    if (req.query.format !== "json" && String(req.headers.accept || "").includes("text/html")) {
      const esc = s => String(s || "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
      return res.status(valid ? 200 : 409).type("html").send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Binder Verification — ${esc(found.schoolName)}</title>
<style>body{font-family:system-ui,sans-serif;background:#f8fafc;color:#0f172a;padding:32px 16px;margin:0}
.card{max-width:600px;margin:0 auto;background:#fff;border:1px solid #cbd5e1;border-radius:16px;padding:28px;box-shadow:0 8px 24px rgba(15,23,42,.08)}
.pill{display:inline-block;padding:5px 12px;border-radius:999px;font-weight:800;font-size:.82rem;background:${valid ? "#dcfce7;color:#166534" : "#fee2e2;color:#991b1b"}}
code{display:block;word-break:break-all;background:#f1f5f9;padding:10px;border-radius:8px;font-size:.78rem;margin-top:6px}</style></head>
<body><div class="card"><span class="pill">${valid ? "VERIFIED &amp; TAMPER-EVIDENT" : "INTEGRITY MISMATCH"}</span>
<h1 style="margin:14px 0 4px;font-size:1.5rem">${esc(found.schoolName)}</h1>
<p style="margin:0 0 16px;color:#475569">${esc(found.termLabel || found.academicYear)} · Academic Year ${esc(found.academicYear)}</p>
<p style="font-size:.9rem"><strong>Locked At:</strong> ${esc(new Date(found.lockedAt).toLocaleString("en-IN"))}<br>
<strong>Date Range:</strong> ${esc(found.fromDate || "Term Start")} to ${esc(found.toDate || "Lock Date")}<br>
<strong>Payload Re-Hash Check:</strong> ${hashValid ? "Passed" : "Failed"}<br>
<strong>HMAC Signature Check:</strong> ${hmacValid ? "Passed" : "Failed"}</p>
<strong style="font-size:.8rem">SHA-256 Digest</strong><code>${esc(found.integrityHash)}</code>
<p style="margin-top:16px;font-size:.78rem;color:#64748b"><a href="?format=json">View raw JSON proof</a></p></div></body></html>`);
    }

    res.status(valid ? 200 : 409).json({
      valid,
      hashRecomputedValid: hashValid,
      hmacValid,
      schoolName: found.schoolName,
      academicYear: found.academicYear,
      termLabel: found.termLabel,
      fromDate: found.fromDate,
      toDate: found.toDate,
      lockedAt: found.lockedAt,
      integrityHash: found.integrityHash
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ valid: false, error: "Verification temporarily unavailable." });
  }
});

function buildDeterministicAdminInsight(snapshot, question) {
  const k = snapshot.kpis || {};
  const al = snapshot.alerts || {};
  const missingNames = (al.clubsMissingAttendanceThisWeek || []).map(c => c.name).join(", ");
  const leaderStr = k.houseCupLeader ? `${k.houseCupLeader.house} (${k.houseCupLeader.points} pts)` : "no house points recorded yet";
  const topComp = (snapshot.competencyDistribution || []).slice(0, 3).filter(c => c.count > 0).map(c => `${c.competency} (${c.count})`).join(", ");
  return {
    answer:
      `Across ${k.totalClubs || 0} active clubs and ${k.activeMembers || 0} enrolled student memberships, overall session attendance is ${k.overallAttendancePct || 0}%, task completion is ${k.taskCompletionPct || 0}%, and verified SEWA hours stand at ${k.totalSewaHours || 0} hrs. ` +
      `Current Inter-House Cup leader: ${leaderStr}. ` +
      (missingNames ? `Clubs with no attendance register recorded in the past 7 days: ${missingNames}. ` : "All clubs have recorded attendance in the past 7 days. ") +
      `Operational backlog: ${k.pendingJoinRequests || 0} pending join applications and ${k.pendingActivities || 0} pending activity approvals.` +
      (topComp ? ` Top PARAKH competencies: ${topComp}.` : ""),
    highlights: [
      `Active participation: ${k.activeParticipationPct || 0}% · Overall attendance: ${k.overallAttendancePct || 0}%`,
      `Verified SEWA impact: ${k.totalSewaHours || 0} hours · House leader: ${leaderStr}`
    ],
    risks: [
      missingNames ? `Missing attendance this week: ${missingNames}` : "Attendance registers are up to date this week",
      `Pending queues: ${k.pendingJoinRequests || 0} joins, ${k.pendingActivities || 0} activities, ${k.openReports || 0} safeguarding reports`
    ],
    source: "fallback",
    modelUsed: "deterministic-metrics-summary"
  };
}

app.post("/api/admin/ai-insights", aiRateLimit, requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.admin.schoolId || "ccws";
    const term = String(req.body?.term || "2026-27-T1").trim();
    const question = String(req.body?.question || "Give an executive summary of school club health, attendance gaps, SEWA progress, and immediate mentor actions.").trim().slice(0, 600);
    const focusClubId = String(req.body?.focusClubId || "").trim().toLowerCase();

    const clubs = getClubsList();
    const mentors = getMentorsList();
    const allIds = Array.from(new Set([
      ...clubs.map(c => (c.clubId || "").toLowerCase()),
      ...mentors.map(m => (m.clubId || "").toLowerCase())
    ].filter(Boolean)));

    const cc = await db.getCommandCentre({ schoolId, term, clubIds: allIds, resolveClubMeta });
    const snapshot = {
      term: cc.term,
      kpis: cc.kpis,
      alerts: cc.alerts,
      houseStandings: cc.houseStandings,
      topCompetencies: cc.competencyDistribution,
      clubs: (focusClubId ? cc.clubs.filter(c => c.clubId === focusClubId) : cc.clubs).map(c => ({
        clubId: c.clubId,
        name: c.name,
        mentorName: c.mentorName,
        activeMembers: c.activeMembers,
        attendancePct: c.attendancePct,
        tasksDone: c.tasksDone,
        tasksTotal: c.tasksTotal,
        sewaHours: c.sewaHours,
        pendingJoinRequests: c.pendingJoinRequests,
        pendingActivities: c.pendingActivities,
        hasSessionThisWeek: c.hasSessionThisWeek
      }))
    };

    const tenantCfg = await db.schoolConfig.get(schoolId).catch(() => null);
    const aiSchoolName = tenantCfg?.schoolName || "the school";
    const aiBrandName = tenantCfg?.shortName ? `${tenantCfg.shortName} Clubs` : "Clubs Portal";
    const SYSTEM_PROMPT =
      `You are the Principal's Executive Analytics Assistant for ${aiSchoolName} (${aiBrandName}). ` +
      "Answer the Principal's question concisely in clear prose (80-130 words) plus brief actionable bullet highlights. " +
      "GROUNDING RULE: Cite ONLY the exact numbers, club names, house names, and metrics present in the verified PostgreSQL snapshot JSON provided. NEVER invent any figures.";

    const MODELS = ["qwen/qwen3.8-27b", "openai/gpt-oss-120b", "openai/gpt-oss-20b"];
    let aiText = "";
    let modelUsed = "";
    let source = "fallback";

    if (GROQ_API_KEY) {
      const aiOut = await runGroqWithBudget({
        groqClient: groq,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: `School Telemetry JSON:\n${JSON.stringify(snapshot)}\n\nPrincipal Question: ${question}` }
        ],
        models: MODELS,
        temperature: 0.25,
        maxTokens: 320,
        totalBudgetMs: 6000,
        label: "Groq Admin AI"
      });
      aiText = aiOut.text;
      modelUsed = aiOut.modelUsed;
      if (aiText) source = "groq";
    }

    const fallback = buildDeterministicAdminInsight(cc, question);
    res.json({
      question,
      answer: aiText || fallback.answer,
      highlights: fallback.highlights,
      risks: fallback.risks,
      source: aiText ? source : "fallback",
      modelUsed: aiText ? modelUsed : fallback.modelUsed,
      metricsSnapshot: snapshot.kpis
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// GET /api/public/school-config — white-label school branding, activeTerm, venues, houses
app.get("/api/public/school-config", async (req, res) => {
  try {
    await connectDB();
    const schoolId = resolveTenantSchoolId(req);
    const [cfg, housesCfg, clubsRows] = await Promise.all([
      db.schoolConfig.get(schoolId),
      db.houses.getConfig(schoolId),
      db.clubs.findAll({ schoolId, includeInactive: false }).catch(() => [])
    ]);
    res.setHeader("Cache-Control", "public, max-age=30, s-maxage=60, stale-while-revalidate=300");
    res.json({
      schoolId: cfg.schoolId,
      schoolName: cfg.schoolName,
      shortName: cfg.shortName,
      tagline: cfg.tagline,
      logoUrl: cfg.logoUrl,
      crestUrl: cfg.crestUrl,
      surfaceColor: cfg.surfaceColor || "#FFFFFF",
      groundColor: cfg.groundColor || "#F8F7F3",
      primaryColor: cfg.primaryColor,
      accentColor: cfg.accentColor,
      goldColor: cfg.goldColor,
      customDomain: cfg.customDomain,
      frameworkLabel: cfg.frameworkLabel,
      peerChatEnabled: cfg.peerChatEnabled,
      activeTerm: cfg.activeTerm,
      venues: cfg.venues,
      houses: housesCfg.houses,
      brand: cfg.brand || {},
      clubCount: Array.isArray(clubsRows) ? clubsRows.length : 0
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// POST /api/admin/upload-brand-asset — upload school logo or crest (Cloudinary or base64 data URI fallback)
app.post("/api/admin/upload-brand-asset", requireAdmin, (req, res) => {
  upload.single("file")(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message || "Invalid image file." });
    if (!req.file) return res.status(400).json({ error: "No image file provided." });
    if (req.file.size > 5 * 1024 * 1024) {
      return res.status(400).json({ error: "Logo/crest must be 5MB or smaller." });
    }
    if (!hasValidImageMagic(req.file.buffer)) {
      return res.status(400).json({ error: "Uploaded file is not a valid JPG, PNG, WEBP, or GIF image." });
    }
    try {
      const schoolId = req.admin.schoolId || "ccws";
      if (hasCloudinaryConfig()) {
        try {
          const stored = await storeUploadedAttachment(`brand_${schoolId}`, req.file, {
            schoolId,
            entityType: "brand",
            uploadedByRole: "admin",
            uploadedById: req.admin.username || "admin"
          });
          if (stored?.url && /^https?:\/\//i.test(stored.url)) {
            return res.status(201).json({ url: stored.url, storage: stored.storage });
          }
        } catch (cloudErr) {
          console.warn("Cloudinary brand upload unavailable, falling back to inline data URI:", cloudErr.message);
        }
      }
      if (req.file.buffer.length <= 200000) {
        const mime = ALLOWED_IMAGE_MIMES.has(req.file.mimetype) ? req.file.mimetype : "image/png";
        const dataUri = `data:${mime};base64,${req.file.buffer.toString("base64")}`;
        return res.status(201).json({ url: dataUri, storage: "inline-data-uri" });
      }
      return res.status(400).json({ error: "Image is too large for inline storage (>200KB). Resize it or configure Cloudinary." });
    } catch (upErr) {
      console.error("Brand asset upload error:", upErr);
      return res.status(500).json({ error: "Could not upload brand asset." });
    }
  });
});

// GET/PUT /api/admin/school-config — update white-label branding, activeTerm, venues
app.get("/api/admin/school-config", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.admin.schoolId || "ccws";
    const [cfg, housesCfg] = await Promise.all([
      db.schoolConfig.get(schoolId),
      db.houses.getConfig(schoolId)
    ]);
    res.json({ ...cfg, houses: housesCfg.houses, pointRules: housesCfg.pointRules });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

app.put("/api/admin/school-config", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.admin.schoolId || "ccws";
    const {
      schoolName, shortName, tagline, logoUrl, crestUrl,
      surfaceColor, groundColor, primaryColor, accentColor, goldColor, customDomain,
      peerChatEnabled, frameworkLabel, brand,
      activeTerm, venues, housesList
    } = req.body || {};
    let safeCustomDomain = undefined;
    if (customDomain !== undefined) {
      if (schoolId !== "ccws") {
        return res.status(403).json({ error: "Custom domain configuration requires platform super-admin access." });
      }
      const cleanDom = String(customDomain || "").trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0].split(":")[0];
      if (cleanDom && (cleanDom === "localhost" || cleanDom === "127.0.0.1" || cleanDom.endsWith(".vercel.app"))) {
        return res.status(400).json({ error: "Platform or localhost domains cannot be assigned as custom domains." });
      }
      if (cleanDom) {
        const allSchools = await db.schoolConfig.listSchools();
        const clash = allSchools.find(s => s.schoolId !== schoolId && s.customDomain && s.customDomain.toLowerCase() === cleanDom);
        if (clash) {
          return res.status(409).json({ error: "This custom domain is already assigned to another school." });
        }
      }
      safeCustomDomain = cleanDom;
    }
    const updated = await db.schoolConfig.update(schoolId, {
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
      customDomain: safeCustomDomain,
      peerChatEnabled,
      frameworkLabel,
      brand,
      activeTerm,
      venues,
      actorId: req.admin.username || "admin",
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });
    if (Array.isArray(housesList) && housesList.length >= 2) {
      const curHouses = await db.houses.getConfig(schoolId);
      await db.houses.saveConfig({
        schoolId,
        housesList,
        pointRules: curHouses.pointRules,
        actorId: req.admin.username || "admin",
        ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
      });
    }
    await syncClubsCache(schoolId);
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// GET/POST /api/admin/backup & /api/admin/restore — full tenant data snapshots
const BACKUPS_DIR = path.join(__dirname, "backups");

app.get("/api/admin/backup", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.admin.schoolId || "ccws";
    const snapshot = await db.backup.exportTenant(schoolId);
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${schoolId}-backup-${stamp}.json"`);
    res.send(JSON.stringify(snapshot, null, 2));
  } catch (err) {
    console.error("Backup export error:", err);
    res.status(500).json({ error: "Could not export backup." });
  }
});

app.get("/api/admin/backups", requireAdmin, async (req, res) => {
  try {
    const schoolId = req.admin.schoolId || "ccws";
    const items = [];
    if (schoolId === "ccws" && fs.existsSync(BACKUPS_DIR)) {
      const files = fs.readdirSync(BACKUPS_DIR).filter(f => f.endsWith(".json")).sort().reverse();
      for (const f of files) {
        try {
          const stat = fs.statSync(path.join(BACKUPS_DIR, f));
          const parsed = JSON.parse(fs.readFileSync(path.join(BACKUPS_DIR, f), "utf8"));
          items.push({
            id: f,
            label: parsed.type || f,
            createdAt: parsed.createdAt || stat.mtime.toISOString(),
            clubsCount: Array.isArray(parsed.clubs) ? parsed.clubs.length : 0,
            membersCount: Array.isArray(parsed.members) ? parsed.members.length : 0,
            activitiesCount: Array.isArray(parsed.activities) ? parsed.activities.length : 0
          });
        } catch {}
      }
    }
    res.json({ backups: items });
  } catch (err) {
    console.error("Backup list error:", err);
    res.status(500).json({ error: "Could not list backups." });
  }
});

app.post("/api/admin/restore", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.admin.schoolId || "ccws";
    const snapshot = req.body?.snapshot || req.body;
    const out = await db.backup.restoreTenant(schoolId, snapshot, {
      actorId: req.admin.username || "admin",
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });
    await syncClubsCache(schoolId);
    res.json({ ok: true, ...out });
  } catch (err) {
    res.status(400).json({ error: err.message || "Could not restore backup." });
  }
});

app.post("/api/admin/backups/reset-to-baseline", requireAdmin, async (req, res) => {
  try {
    const schoolId = req.admin.schoolId || "ccws";
    if (schoolId !== "ccws") {
      return res.status(403).json({ error: "Baseline restore is only available for the primary ccws tenant." });
    }
    const baselinePath = path.join(BACKUPS_DIR, "ccws-baseline-backup.json");
    if (!fs.existsSync(baselinePath)) {
      return res.status(404).json({ error: "Baseline backup file not found." });
    }
    await connectDB();
    const snapshot = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
    const out = await db.backup.restoreTenant("ccws", snapshot, {
      actorId: req.admin.username || "admin",
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"]),
      replaceExisting: true
    });
    await syncClubsCache("ccws");
    res.json({ ok: true, ...out });
  } catch (err) {
    console.error("Baseline restore error:", err);
    res.status(500).json({ error: "Could not restore baseline backup." });
  }
});

// GET/POST /api/admin/schools — multi-tenant school provisioning directory
app.get("/api/admin/schools", requireAdmin, async (req, res) => {
  try {
    const callerSchool = req.admin.schoolId || "ccws";
    if (!isPlatformSuperAdmin(req.admin)) {
      return res.status(403).json({ error: "Only platform super-admin can list school tenants." });
    }
    await connectDB();
    const schools = await db.schoolConfig.listSchools();
    res.json({ schools });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

app.post("/api/admin/schools", requireAdmin, async (req, res) => {
  try {
    const callerSchool = req.admin.schoolId || "ccws";
    if (!isPlatformSuperAdmin(req.admin)) {
      return res.status(403).json({ error: "Only platform super-admin can provision new school tenants." });
    }
    await connectDB();
    const {
      schoolId, schoolName, shortName, tagline, logoUrl, crestUrl,
      surfaceColor, groundColor, primaryColor, accentColor, goldColor, customDomain,
      peerChatEnabled, frameworkLabel, brand, housesList,
      activeTerm, venues, adminPassword, starterClubName, starterMentorName, clubs: clubsList
    } = req.body || {};

    const cleanPwd = String(adminPassword || "").trim();
    if (cleanPwd && cleanPwd.length < 8) {
      return res.status(400).json({ error: "Tenant admin password must be at least 8 characters." });
    }
    const pwdPrefix = shortName || schoolId || "SCH";
    const generatedAdminPassword = cleanPwd ? null : generateStrongMentorPassword(pwdPrefix);
    const adminHash = await bcrypt.hash(cleanPwd || generatedAdminPassword, 10);

    const created = await db.schoolConfig.createTenant({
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
      housesList,
      activeTerm,
      venues,
      adminPasswordHash: adminHash,
      actorId: req.admin.username || "admin",
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });

    const createdClubs = [];
    const incomingClubs = Array.isArray(clubsList) && clubsList.length
      ? clubsList
      : (starterClubName && String(starterClubName).trim()
          ? [{ name: starterClubName, mentorName: starterMentorName || "Faculty Mentor", category: "General" }]
          : []);

    for (let i = 0; i < incomingClubs.length; i++) {
      const c = incomingClubs[i] || {};
      const cName = String(c.name || c.clubId || "").trim();
      if (!cName) continue;
      const cid = String(c.clubId || cName).toLowerCase().trim().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || `club-${i + 1}`;
      const mentorPassword = c.password && String(c.password).trim().length >= 8
        ? String(c.password).trim()
        : generateStrongMentorPassword(pwdPrefix);
      const clubColor = /^#[0-9a-f]{3,8}$/i.test(String(c.color || "")) ? c.color : (accentColor || primaryColor || "#1B2A3A");
      await db.clubs.create({
        clubId: cid,
        name: cName,
        formattedName: c.formattedName || cName,
        category: String(c.category || "General").trim(),
        desc: String(c.desc || `Student-led ${cName} society.`).trim(),
        mentorName: String(c.mentorName || "Faculty Mentor").trim(),
        timings: String(c.timings || "").trim(),
        grades: String(c.grades || "").trim(),
        day: String(c.day || "").trim(),
        color: clubColor,
        link: `club.html?club=${encodeURIComponent(cid)}&school=${encodeURIComponent(created.schoolId)}`,
        passwordHash: await bcrypt.hash(mentorPassword, 10)
      }, created.schoolId);
      createdClubs.push({ clubId: cid, name: cName, mentorPassword });
    }

    await syncClubsCache("ccws");
    res.status(201).json({
      school: created,
      createdClubs,
      generatedAdminPassword,
      tenantUrl: `/?school=${encodeURIComponent(created.schoolId)}`
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// POST /api/mentor/members/bulk-import — CSV bulk student import for mentor's club
app.post("/api/mentor/members/bulk-import", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.mentor.schoolId || "ccws";
    const clubId = req.mentor.clubId.toLowerCase();
    const rows = Array.isArray(req.body?.rows) ? req.body.rows.slice(0, 600) : [];
    if (!rows.length) return res.status(400).json({ error: "Provide at least 1 student row to import." });

    const out = await db.members.bulkImport({
      schoolId,
      defaultClubId: clubId,
      rows: rows.map(({ house: _ignoredHouse, ...r }) => ({ ...r, clubId })),
      addedBy: req.mentor.mentorName || "mentor",
      resetExisting: Boolean(req.body?.resetExisting),
      resolveClubMetaFn: resolveClubMeta
    });

    await db.logAuditEvent({
      schoolId,
      clubId,
      actorRole: "mentor",
      actorId: req.mentor.mentorName || clubId,
      actorLabel: req.mentor.mentorName || "Club Mentor",
      action: "members.bulk_imported",
      targetType: "club_members",
      targetId: clubId,
      metadata: { importedCount: out.importedCount, updatedCount: out.updatedCount, skippedCount: out.skippedCount },
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });

    res.json(out);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// POST /api/mentor/members/issue-pending-slips — generate fresh slips only for active members who have not signed in yet
app.post("/api/mentor/members/issue-pending-slips", requireAuth, async (req, res) => {
  try {
    await connectDB();
    const schoolId = req.mentor.schoolId || "ccws";
    const clubId = req.mentor.clubId.toLowerCase();
    const slips = await db.members.issuePendingCredentialSlips({
      schoolId,
      clubId,
      resolveClubMetaFn: resolveClubMeta
    });
    await db.logAuditEvent({
      schoolId,
      clubId,
      actorRole: "mentor",
      actorId: req.mentor.mentorName || clubId,
      actorLabel: req.mentor.mentorName || "Club Mentor",
      action: "members.pending_slips_issued",
      targetType: "club_members",
      targetId: clubId,
      metadata: { count: slips.length },
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });
    res.json({ slips, count: slips.length });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// POST /api/admin/members/bulk-import — school-wide CSV/JSON student + house import across clubs
app.post("/api/admin/members/bulk-import", requireAdmin, async (req, res) => {
  try {
    await connectDB();
    const callerSchool = req.admin.schoolId || "ccws";
    const requestedTarget = String(req.body?.targetSchoolId || "").toLowerCase().trim().replace(/[^a-z0-9_-]/g, "");
    const schoolId = (requestedTarget && isPlatformSuperAdmin(req.admin))
      ? requestedTarget
      : callerSchool;
    const rows = Array.isArray(req.body?.rows) ? req.body.rows.slice(0, 600) : [];
    const defaultClubId = String(req.body?.defaultClubId || "").toLowerCase().trim();
    const autoCreateClubs = Boolean(req.body?.autoCreateClubs);
    if (!rows.length) return res.status(400).json({ error: "Provide at least 1 student row to import." });

    const schoolCfg = await db.schoolConfig.get(schoolId);
    const out = await db.members.bulkImport({
      schoolId,
      defaultClubId,
      rows,
      addedBy: req.admin.username || "admin",
      resetExisting: Boolean(req.body?.resetExisting),
      autoCreateClubs,
      passwordPrefix: schoolCfg?.shortName || schoolId,
      resolveClubMetaFn: resolveClubMeta
    });
    if (out.createdClubs?.length) {
      await syncClubsCache(schoolId);
    }

    await db.logAuditEvent({
      schoolId,
      actorRole: "admin",
      actorId: req.admin.username || "admin",
      actorLabel: req.admin.username || "Principal / Admin",
      action: "members.bulk_imported",
      targetType: "club_members",
      targetId: defaultClubId || "school",
      metadata: { importedCount: out.importedCount, updatedCount: out.updatedCount, skippedCount: out.skippedCount },
      ipAddress: normalizeClientIp(req.ip || req.headers["x-forwarded-for"])
    });

    res.json(out);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error." });
  }
});

// Mount modular Parent Read-Only & DPDP Consent routes
const { createParentRouter } = require("./routes/parent.routes");
app.use(createParentRouter({ db, jwt, bcrypt, isProd: IS_PROD, getJwtSecret: () => JWT_SECRET, connectDB, requireAuth }));

// GET /api/health — minimal public liveness check (detailed status requires admin auth)
app.get("/api/health", async (_req, res) => {
  try {
    await connectDB();
  } catch {}
  const status = db.getStatus();
  res.status(status.ok ? 200 : 503).json({ ok: Boolean(status.ok) });
});

app.get("/api/admin/health", requireAdmin, async (_req, res) => {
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
  console.error("Unhandled error:", err);
  res.status(400).json({ error: "Invalid request." });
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
