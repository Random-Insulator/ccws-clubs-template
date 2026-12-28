const express = require("express");
const { v4: uuidv4 } = require("uuid");

function createParentRouter({ db, jwt, getJwtSecret, connectDB, requireAuth }) {
  const router = express.Router();

  async function parentRateLimit(req, res, next) {
    const ip = String(req.ip || "unknown").split(",")[0].trim() || "unknown";
    try {
      await connectDB();
      const lim = await db.rateLimits.consumeWindowLimit(`parent:${ip}`, 20, 60 * 1000);
      if (!lim.allowed) {
        res.setHeader("Retry-After", lim.secondsLeft);
        return res.status(429).json({ error: "Too many requests. Please try again in a minute." });
      }
      return next();
    } catch {
      return next();
    }
  }

  async function isParentTokenRevoked(payload) {
    if (!payload) return true;
    await connectDB();
    if (payload.jti && db?.security?.isTokenRevoked) {
      if (await db.security.isTokenRevoked(payload.jti)) return true;
    }
    if (payload.iat && db?.security?.isTokenIssuedBeforeInvalidation) {
      const schoolId = payload.schoolId || "ccws";
      const subjectKey = `parent:${String(payload.clubId || "").toLowerCase()}:${String(payload.enrollmentNo || "").toUpperCase()}`;
      if (await db.security.isTokenIssuedBeforeInvalidation(schoolId, subjectKey, payload.iat)) return true;
    }
    return false;
  }

  // Mentor generates a read-only Parent Magic Link (/parent.html#token=...)
  router.post("/api/mentor/members/:enrollmentNo/parent-link", requireAuth, async (req, res) => {
    try {
      await connectDB();
      const schoolId = req.mentor.schoolId || "ccws";
      const clubId = req.mentor.clubId.toLowerCase();
      const enrollmentNo = String(decodeURIComponent(req.params.enrollmentNo || "")).trim().toUpperCase();
      const member = await db.members.findOne(clubId, enrollmentNo, schoolId);
      if (!member || member.status === "revoked") {
        return res.status(404).json({ error: "Active member not found." });
      }
      if (db?.security?.invalidateTokensForSubject) {
        await db.security.invalidateTokensForSubject({
          schoolId,
          subjectKey: `parent:${clubId}:${enrollmentNo}`,
          reason: "parent_link_rotated"
        });
      }
      const token = jwt.sign(
        { role: "parent_view", schoolId, clubId, enrollmentNo, jti: uuidv4() },
        getJwtSecret(),
        { expiresIn: "72h" }
      );
      res.json({
        token,
        url: `/parent.html#token=${encodeURIComponent(token)}`,
        guardianConsent: Boolean(member.guardianConsent)
      });
    } catch (err) {
      console.error("Parent link generation error:", err);
      res.status(500).json({ error: "Could not generate parent link." });
    }
  });

  // Mentor revokes all active Parent Magic Links for a student
  router.post("/api/mentor/members/:enrollmentNo/parent-link/revoke", requireAuth, async (req, res) => {
    try {
      await connectDB();
      const schoolId = req.mentor.schoolId || "ccws";
      const clubId = req.mentor.clubId.toLowerCase();
      const enrollmentNo = String(decodeURIComponent(req.params.enrollmentNo || "")).trim().toUpperCase();
      if (db?.security?.invalidateTokensForSubject) {
        await db.security.invalidateTokensForSubject({
          schoolId,
          subjectKey: `parent:${clubId}:${enrollmentNo}`,
          reason: "parent_link_revoked"
        });
      }
      res.json({ ok: true, message: "Active parent links revoked." });
    } catch (err) {
      console.error("Parent link revoke error:", err);
      res.status(500).json({ error: "Could not revoke parent links." });
    }
  });

  // Public Parent Read-Only View (token-verified)
  router.get("/api/public/parent-view", parentRateLimit, async (req, res) => {
    try {
      const authHdr = String(req.headers.authorization || "");
      const token = authHdr.startsWith("Bearer ") ? authHdr.slice(7).trim() : String(req.query.token || "").trim();
      if (!token) return res.status(401).json({ error: "Parent access token is required." });
      let payload;
      try {
        payload = jwt.verify(token, getJwtSecret());
      } catch {
        return res.status(401).json({ error: "Invalid or expired parent link." });
      }
      if (payload.role !== "parent_view" || !payload.clubId || !payload.enrollmentNo) {
        return res.status(403).json({ error: "Invalid parent view scope." });
      }
      if (await isParentTokenRevoked(payload)) {
        return res.status(401).json({ error: "This parent link has been revoked." });
      }

      await connectDB();
      const schoolId = payload.schoolId || "ccws";
      const [cfg, member, club, badges] = await Promise.all([
        db.schoolConfig.get(schoolId),
        db.members.findOne(payload.clubId, payload.enrollmentNo, schoolId),
        db.clubs.findById(payload.clubId, schoolId),
        db.badges.listByClub(payload.clubId, payload.enrollmentNo, schoolId)
      ]);
      if (!member || member.status === "revoked") {
        return res.status(404).json({ error: "Student record not found." });
      }

      res.json({
        schoolName: cfg.schoolName,
        frameworkLabel: cfg.frameworkLabel || "SEWA",
        clubName: club?.name || payload.clubId,
        student: {
          name: member.name,
          enrollmentNo: member.enrollmentNo,
          grade: member.grade,
          section: member.section,
          house: member.house,
          role: member.role,
          guardianConsent: Boolean(member.guardianConsent),
          portfolioPublic: Boolean(member.portfolioPublic)
        },
        badges: badges || []
      });
    } catch (err) {
      console.error("Parent consent error:", err);
      res.status(500).json({ error: "Could not save guardian consent." });
    }
  });

  // Parent digitally signs DPDP <18 Guardian Consent
  router.post("/api/public/parent-consent", parentRateLimit, async (req, res) => {
    try {
      const authHdr = String(req.headers.authorization || "");
      const bodyToken = authHdr.startsWith("Bearer ") ? authHdr.slice(7).trim() : req.body?.token;
      const { guardianName, guardianConsent, portfolioPublic } = req.body || {};
      const token = bodyToken;
      if (!token) return res.status(401).json({ error: "Parent access token is required." });
      let payload;
      try {
        payload = jwt.verify(String(token), getJwtSecret());
      } catch {
        return res.status(401).json({ error: "Invalid or expired parent link." });
      }
      if (payload.role !== "parent_view") return res.status(403).json({ error: "Invalid token role." });
      if (await isParentTokenRevoked(payload)) {
        return res.status(401).json({ error: "This parent link has been revoked." });
      }

      const cleanGuardian = String(guardianName || "").trim();
      if (Boolean(guardianConsent) && cleanGuardian.length < 2) {
        return res.status(400).json({ error: "Please enter parent/guardian full name to sign consent." });
      }

      await connectDB();
      const schoolId = payload.schoolId || "ccws";
      const updated = await db.members.updateConsent({
        schoolId,
        clubId: payload.clubId,
        enrollmentNo: payload.enrollmentNo,
        guardianConsent: Boolean(guardianConsent),
        portfolioPublic: Boolean(portfolioPublic)
      });
      if (!updated) return res.status(404).json({ error: "Student record not found." });

      await db.logAuditEvent({
        schoolId,
        clubId: payload.clubId,
        actorRole: "parent",
        actorId: cleanGuardian || "parent_magic_link",
        actorLabel: cleanGuardian || "Parent / Guardian",
        action: "member.parent_dpdp_signed",
        targetType: "club_member",
        targetId: payload.enrollmentNo,
        metadata: { guardianConsent: updated.guardianConsent, portfolioPublic: updated.portfolioPublic }
      });

      res.json({
        ok: true,
        guardianConsent: updated.guardianConsent,
        portfolioPublic: updated.portfolioPublic
      });
    } catch (err) {
      console.error("Parent consent error:", err);
      res.status(500).json({ error: "Could not save guardian consent." });
    }
  });

  return router;
}

module.exports = { createParentRouter };
