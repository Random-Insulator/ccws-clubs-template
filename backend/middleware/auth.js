const jwt = require("jsonwebtoken");

function createAuthMiddleware({ getJwtSecret, resolveTenantSchoolId, db, connectDB }) {
  async function checkRevoked(payload) {
    if (!payload?.jti || !db?.security?.isTokenRevoked) return false;
    await connectDB();
    return Boolean(await db.security.isTokenRevoked(payload.jti));
  }

  async function requireAuth(req, res, next) {
    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
    if (!token) return res.status(401).json({ error: "Authentication required." });
    try {
      const payload = jwt.verify(token, getJwtSecret());
      if (!payload || !payload.clubId || (payload.role && payload.role !== "mentor")) {
        return res.status(403).json({ error: "Mentor credentials required." });
      }
      if (await checkRevoked(payload)) {
        return res.status(401).json({ error: "Session has been signed out or revoked." });
      }
      req.mentor = { ...payload, schoolId: payload.schoolId || "ccws" };
      next();
    } catch {
      res.status(401).json({ error: "Invalid or expired session token." });
    }
  }

  async function requireAdmin(req, res, next) {
    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
    if (!token) return res.status(401).json({ error: "Admin authentication required." });
    try {
      const payload = jwt.verify(token, getJwtSecret());
      if (payload.role !== "admin") return res.status(403).json({ error: "Admin access only." });
      if (await checkRevoked(payload)) {
        return res.status(401).json({ error: "Session has been signed out or revoked." });
      }
      req.admin = { ...payload, schoolId: payload.schoolId || "ccws" };
      next();
    } catch {
      res.status(401).json({ error: "Invalid or expired admin session." });
    }
  }

  async function requireStudentAuth(req, res, next) {
    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
    if (!token) return res.status(401).json({ error: "Student authentication required." });
    try {
      const payload = jwt.verify(token, getJwtSecret());
      if (payload.role !== "student" || !payload.clubId || !payload.enrollmentNo) {
        return res.status(403).json({ error: "Student credentials required." });
      }
      if (await checkRevoked(payload)) {
        return res.status(401).json({ error: "Session has been signed out or revoked." });
      }
      await connectDB();
      const schoolId = payload.schoolId || resolveTenantSchoolId(req);
      const member = await db.members.findOne(payload.clubId, payload.enrollmentNo, schoolId);
      if (!member || member.status === "revoked") {
        return res.status(403).json({ error: "Your club membership has been revoked." });
      }
      req.student = { ...payload, schoolId };
      next();
    } catch {
      res.status(401).json({ error: "Invalid or expired student session." });
    }
  }

  return { requireAuth, requireAdmin, requireStudentAuth };
}

module.exports = { createAuthMiddleware };
