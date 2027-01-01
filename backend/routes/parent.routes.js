const express = require("express");
const crypto = require("crypto");
const { v4: uuidv4 } = require("uuid");

function formatMonthLabel(monthKey) {
  if (monthKey === "all") return "Full Term";
  if (/^\d{4}-\d{2}$/.test(String(monthKey || ""))) {
    const [y, m] = monthKey.split("-").map(Number);
    return new Date(y, m - 1, 1).toLocaleDateString("en-IN", { month: "long", year: "numeric" });
  }
  return new Date().toLocaleDateString("en-IN", { month: "long", year: "numeric" });
}

function buildProgressCardPayload({ schoolName, framework, clubName, mentorName, monthKey, member, badges, attStats }) {
  const enrollmentNo = String(member.enrollmentNo || "").toUpperCase();
  const isAll = monthKey === "all";
  const scopedBadges = (badges || []).filter(b => {
    if (isAll || !monthKey) return true;
    const dt = String(b.awardedAt || "");
    return dt.startsWith(monthKey);
  });
  const st = attStats?.perStudent?.get(enrollmentNo) || null;
  const present = Number(st ? (st.present + st.excused) : 0);
  const late = Number(st?.late ?? 0);
  const total = Number(st?.recordedTotal ?? 0);
  const attPct = st && total > 0 ? Number(st.percentage) : null;
  const badgesCount = scopedBadges.length;
  const sewaHours = scopedBadges.reduce((acc, b) => acc + Number(b.sewaHours || 0), 0);
  const monthLabel = formatMonthLabel(monthKey);

  const lateSuffix = late > 0 ? `, ${late} late` : "";
  const attLine = attPct !== null
    ? `${attPct}% (${present}/${total} sessions${lateSuffix})`
    : "No marked sessions in period";

  const whatsappText = [
    `*${schoolName} — Club Progress Card (${monthLabel})*`,
    `Student: *${member.name}* (${enrollmentNo})`,
    `Club: *${clubName}*${member.role && member.role !== "member" ? ` · ${member.role.replace("_", " ")}` : ""}`,
    `Attendance: ${attLine}`,
    `Badges earned: ${badgesCount}${sewaHours > 0 ? ` · ${framework} hours: ${sewaHours}` : ""}`,
    `— ${mentorName || "Club Mentor"}`
  ].join("\n");

  let phoneDigits = String(member.parentPhone || "").replace(/[^0-9]/g, "");
  if (phoneDigits.length === 10) phoneDigits = `91${phoneDigits}`;
  const hasPhone = phoneDigits.length >= 11 && phoneDigits.length <= 15;
  const waTarget = hasPhone
    ? `https://wa.me/${phoneDigits}?text=${encodeURIComponent(whatsappText)}`
    : `https://wa.me/?text=${encodeURIComponent(whatsappText)}`;

  return {
    schoolName,
    framework,
    clubName,
    month: monthKey || new Date().toISOString().slice(0, 7),
    monthLabel,
    student: {
      enrollmentNo,
      name: member.name,
      grade: member.grade,
      section: member.section,
      role: member.role,
      parentPhone: member.parentPhone || ""
    },
    attendancePct: attPct,
    presentCount: present,
    lateCount: late,
    totalSessions: total,
    badgesCount,
    sewaHours,
    whatsappText,
    whatsappUrl: waTarget
  };
}

function createParentRouter({ db, jwt, bcrypt, isProd = false, getJwtSecret, connectDB, requireAuth }) {
  const router = express.Router();

  async function parentRateLimit(req, res, next) {
    const ip = String(req.ip || "unknown").split(",")[0].trim() || "unknown";
    try {
      await connectDB();
      const lim = await db.rateLimits.consumeWindowLimit(`parent:${ip}`, 20, 60 * 1000, "public");
      if (!lim.allowed) {
        res.setHeader("Retry-After", lim.secondsLeft);
        return res.status(429).json({ error: "Too many requests. Please try again in a minute." });
      }
      return next();
    } catch (err) {
      console.error("Parent rate limiter error:", err);
      return res.status(503).json({ error: "Verification service temporarily unavailable." });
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
      if (await db.security.isTokenIssuedBeforeInvalidation(schoolId, subjectKey, payload.iat, payload.iatMs || 0)) return true;
    }
    return false;
  }

  function extractBearerToken(req) {
    const authHdr = String(req.headers.authorization || "");
    if (!authHdr.startsWith("Bearer ")) return "";
    return authHdr.slice(7).trim();
  }

  // Mentor generates a Monthly Parent Progress Card (?month=YYYY-MM or ?month=all)
  router.get("/api/mentor/members/:enrollmentNo/progress-card", requireAuth, async (req, res) => {
    try {
      await connectDB();
      const schoolId = req.mentor.schoolId || "ccws";
      const clubId = req.mentor.clubId.toLowerCase();
      const enrollmentNo = String(decodeURIComponent(req.params.enrollmentNo || "")).trim().toUpperCase();
      const rawMonth = String(req.query.month || "").trim().toLowerCase();
      const monthKey = rawMonth === "all"
        ? "all"
        : (/^\d{4}-\d{2}$/.test(rawMonth) ? rawMonth : new Date().toISOString().slice(0, 7));

      const member = await db.members.findOne(clubId, enrollmentNo, schoolId);
      if (!member || member.status === "revoked") {
        return res.status(404).json({ error: "Active member not found." });
      }
      const [schoolCfg, clubDoc, badges, attStats] = await Promise.all([
        db.schoolConfig.get(schoolId),
        db.clubs.findById(clubId, schoolId),
        db.badges.listByClub(clubId, enrollmentNo, schoolId),
        db.attendance.getStatsByClub(clubId, schoolId, { month: monthKey === "all" ? "" : monthKey })
      ]);

      const card = buildProgressCardPayload({
        schoolName: schoolCfg?.schoolName || "School",
        framework: schoolCfg?.frameworkLabel || "SEWA",
        clubName: clubDoc?.name || clubId,
        mentorName: req.mentor.mentorName || "Club Mentor",
        monthKey,
        member,
        badges,
        attStats
      });
      res.json(card);
    } catch (err) {
      console.error("Parent progress card error:", err);
      res.status(500).json({ error: "Could not build progress card." });
    }
  });

  // Mentor batch endpoint: all active members' monthly cards + club broadcast digest in 1 request
  router.get("/api/mentor/progress-cards/batch", requireAuth, async (req, res) => {
    try {
      await connectDB();
      const schoolId = req.mentor.schoolId || "ccws";
      const clubId = req.mentor.clubId.toLowerCase();
      const rawMonth = String(req.query.month || "").trim().toLowerCase();
      const monthKey = rawMonth === "all"
        ? "all"
        : (/^\d{4}-\d{2}$/.test(rawMonth) ? rawMonth : new Date().toISOString().slice(0, 7));

      const [schoolCfg, clubDoc, allMembers, allBadges, attStats] = await Promise.all([
        db.schoolConfig.get(schoolId),
        db.clubs.findById(clubId, schoolId),
        db.members.findActiveByClub(clubId, schoolId),
        db.badges.listByClub(clubId, undefined, schoolId),
        db.attendance.getStatsByClub(clubId, schoolId, { month: monthKey === "all" ? "" : monthKey })
      ]);

      const badgesByStudent = new Map();
      for (const b of (allBadges || [])) {
        const key = String(b.enrollmentNo || "").toUpperCase();
        if (!badgesByStudent.has(key)) badgesByStudent.set(key, []);
        badgesByStudent.get(key).push(b);
      }

      const schoolName = schoolCfg?.schoolName || "School";
      const framework = schoolCfg?.frameworkLabel || "SEWA";
      const clubName = clubDoc?.name || clubId;
      const mentorName = req.mentor.mentorName || "Club Mentor";
      const monthLabel = formatMonthLabel(monthKey);

      const cards = (allMembers || []).map(member =>
        buildProgressCardPayload({
          schoolName,
          framework,
          clubName,
          mentorName,
          monthKey,
          member,
          badges: badgesByStudent.get(String(member.enrollmentNo || "").toUpperCase()) || [],
          attStats
        })
      );

      const withAtt = cards.filter(c => c.attendancePct !== null);
      const avgAtt = withAtt.length
        ? Math.round(withAtt.reduce((sum, c) => sum + c.attendancePct, 0) / withAtt.length)
        : null;
      const totalBadges = cards.reduce((sum, c) => sum + c.badgesCount, 0);
      const totalSewa = cards.reduce((sum, c) => sum + c.sewaHours, 0);

      const digestText = [
        `*${schoolName} — ${clubName} Monthly Digest (${monthLabel})*`,
        `Active members: ${cards.length}`,
        `Sessions logged: ${attStats?.submittedSessions ?? 0}${avgAtt !== null ? ` · Avg attendance: ${avgAtt}%` : ""}`,
        `Badges awarded: ${totalBadges}${totalSewa > 0 ? ` · ${framework} hours: ${totalSewa}` : ""}`,
        `Thank you for supporting your ward's holistic growth!`,
        `— ${mentorName}`
      ].join("\n");

      res.json({
        month: monthKey,
        monthLabel,
        schoolName,
        clubName,
        framework,
        sessionsLogged: attStats?.submittedSessions ?? 0,
        averageAttendancePct: avgAtt,
        totalBadges,
        totalSewaHours: totalSewa,
        digestText,
        digestWhatsappUrl: `https://wa.me/?text=${encodeURIComponent(digestText)}`,
        cards
      });
    } catch (err) {
      console.error("Batch progress cards error:", err);
      res.status(500).json({ error: "Could not build batch progress cards." });
    }
  });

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
      let invalidatedMs = 0;
      if (db?.security?.invalidateTokensForSubject) {
        invalidatedMs = Number(await db.security.invalidateTokensForSubject({
          schoolId,
          subjectKey: `parent:${clubId}:${enrollmentNo}`,
          reason: "parent_link_rotated"
        })) || 0;
      }
      const token = jwt.sign(
        { role: "parent_view", schoolId, clubId, enrollmentNo, jti: uuidv4(), iatMs: Math.max(Date.now(), invalidatedMs + 1) },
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

  // Public Parent Read-Only View (strictly Authorization: Bearer header, never ?token= query param)
  router.get("/api/public/parent-view", parentRateLimit, async (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token) return res.status(401).json({ error: "Parent access token must be sent in Authorization header." });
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
      const [cfg, member, club, badges, attStats] = await Promise.all([
        db.schoolConfig.get(schoolId),
        db.members.findOne(payload.clubId, payload.enrollmentNo, schoolId),
        db.clubs.findById(payload.clubId, schoolId),
        db.badges.listByClub(payload.clubId, payload.enrollmentNo, schoolId),
        db.attendance.getStatsByClub(payload.clubId, schoolId)
      ]);
      if (!member || member.status === "revoked") {
        return res.status(404).json({ error: "Student record not found." });
      }

      const st = attStats?.perStudent?.get(String(member.enrollmentNo).toUpperCase()) || null;
      const presentCount = Number(st ? (st.present + st.excused) : 0);
      const totalSessions = Number(st?.recordedTotal ?? 0);
      const lateCount = Number(st?.late ?? 0);
      const attendancePct = st && totalSessions > 0 ? Number(st.percentage) : null;
      const sewaHours = (badges || []).reduce((sum, b) => sum + Number(b.sewaHours || 0), 0);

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
        attendancePct,
        presentCount,
        totalSessions,
        lateCount,
        sewaHours,
        badges: badges || []
      });
    } catch (err) {
      console.error("Parent view error:", err);
      res.status(500).json({ error: "Could not load parent view." });
    }
  });

  // Request 6-digit OTP for verifiable DPDP Act 2023 guardian consent (strictly bound to school-registered guardian contact)
  router.post("/api/public/parent-consent/request-otp", parentRateLimit, async (req, res) => {
    try {
      const token = extractBearerToken(req);
      if (!token) return res.status(401).json({ error: "Parent access token must be sent in Authorization header." });
      let payload;
      try {
        payload = jwt.verify(token, getJwtSecret());
      } catch {
        return res.status(401).json({ error: "Invalid or expired parent link." });
      }
      if (payload.role !== "parent_view") return res.status(403).json({ error: "Invalid token role." });
      if (await isParentTokenRevoked(payload)) {
        return res.status(401).json({ error: "This parent link has been revoked." });
      }

      const contact = String(req.body?.contact || "").trim().slice(0, 120);
      if (!contact || contact.length < 5) {
        return res.status(400).json({ error: "Please enter the registered guardian phone number or email." });
      }

      await connectDB();
      const schoolId = payload.schoolId || "ccws";
      const member = await db.members.findOne(payload.clubId, payload.enrollmentNo, schoolId);
      if (!member || member.status === "revoked") {
        return res.status(404).json({ error: "Active student record not found." });
      }

      const regPhoneDigits = String(member.parentPhone || "").replace(/[^0-9]/g, "");
      const regEmail = String(member.guardianEmail || "").trim().toLowerCase();
      if (!regPhoneDigits && !regEmail) {
        return res.status(400).json({
          error: "No guardian phone or email is registered on file for this student. Ask the club mentor to add guardian contact details first."
        });
      }

      const reqDigits = contact.replace(/[^0-9]/g, "");
      const reqEmail = contact.trim().toLowerCase();
      const phoneMatches = regPhoneDigits.length >= 10 && reqDigits.length >= 10 &&
        (reqDigits === regPhoneDigits || reqDigits.slice(-10) === regPhoneDigits.slice(-10));
      const emailMatches = Boolean(regEmail) && reqEmail === regEmail;
      if (!phoneMatches && !emailMatches) {
        return res.status(403).json({
          error: "Entered contact does not match the guardian phone/email registered with the school."
        });
      }

      const studentLim = await db.rateLimits.consumeWindowLimit(
        `parent-otp:${schoolId}:${payload.clubId}:${payload.enrollmentNo}`,
        5,
        15 * 60 * 1000,
        schoolId
      );
      if (!studentLim.allowed) {
        res.setHeader("Retry-After", studentLim.secondsLeft);
        return res.status(429).json({ error: "Too many OTP requests for this student. Try again later." });
      }

      const allowDevOtp = !isProd && process.env.ALLOW_DEV_OTP === "1";
      const webhookUrl = String(process.env.SMS_OTP_WEBHOOK_URL || "").trim();
      const hasHttpsWebhook = Boolean(webhookUrl && /^https:\/\//i.test(webhookUrl));
      const resendApiKey = String(process.env.RESEND_API_KEY || "").trim();
      const canSendEmailOtp = Boolean(emailMatches && resendApiKey);
      const canSendWebhookOtp = hasHttpsWebhook;

      if (!canSendEmailOtp && !canSendWebhookOtp && !allowDevOtp) {
        const msg = (!emailMatches && resendApiKey)
          ? "SMS OTP is not enabled yet. Please enter your registered guardian email address to receive the OTP by email."
          : "OTP delivery gateway is not configured on this server. Please contact the school coordinator.";
        return res.status(503).json({ error: msg });
      }

      const otpCode = String(crypto.randomInt(100000, 1000000));
      const otpHash = await bcrypt.hash(otpCode, 10);
      const maskedHint = emailMatches
        ? regEmail.replace(/(^.).+(@.*$)/, "$1***$2")
        : regPhoneDigits.replace(/.(?=.{4})/g, "*");

      const challenge = await db.guardianOtps.create({
        schoolId,
        clubId: payload.clubId,
        enrollmentNo: payload.enrollmentNo,
        contactHint: maskedHint,
        otpHash,
        ttlMinutes: 10
      });

      let delivered = false;
      let deliveryChannel = emailMatches ? "email" : "sms";

      // 1. Prefer built-in Resend Email OTP when guardian enters their registered email (no TRAI DLT needed)
      if (canSendEmailOtp) {
        try {
          const schoolCfg = await db.schoolConfig.get(schoolId).catch(() => null);
          const brandName = String(schoolCfg?.schoolName || "School Clubs").trim().slice(0, 60);
          const safeSenderLabel = brandName.replace(/[^a-zA-Z0-9 \-]/g, "").trim() || "School Clubs";
          const fromAddr = process.env.MAIL_FROM || `${safeSenderLabel} <onboarding@resend.dev>`;
          const resp = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${resendApiKey}`
            },
            body: JSON.stringify({
              from: fromAddr,
              to: [regEmail],
              subject: `${otpCode} is your ${brandName} Guardian Consent OTP`,
              text: `Your 6-digit verification code for ${brandName} DPDP guardian consent is: ${otpCode}\n\nThis code expires in 10 minutes. If you did not request this, you can safely ignore this email.`
            }),
            signal: AbortSignal.timeout(8000)
          });
          delivered = resp.ok;
          deliveryChannel = "email";
          if (!resp.ok) {
            const errText = await resp.text().catch(() => "");
            console.error("Resend OTP delivery rejected:", resp.status, errText.slice(0, 300));
            if (resp.status === 401) {
              return res.status(503).json({
                error: "Email OTP API key is invalid or expired (Resend 401). Please update RESEND_API_KEY in Vercel."
              });
            }
            if (resp.status === 403 && /testing emails|verify a domain/i.test(errText)) {
              return res.status(503).json({
                error: "Email OTP is in Resend test mode: without a verified domain (MAIL_FROM), Resend can only send OTPs to your own Resend account email."
              });
            }
            if (resp.status === 403 || resp.status === 422) {
              return res.status(503).json({
                error: `Email OTP rejected by Resend (${resp.status}). Check sender/domain settings and Vercel logs.`
              });
            }
          }
        } catch (mailErr) {
          console.error("OTP email delivery failed:", mailErr.message);
        }
      }

      // 2. Fall back to SMS/generic HTTPS webhook if configured
      if (!delivered && canSendWebhookOtp) {
        try {
          const headers = { "Content-Type": "application/json" };
          const authHdr = String(process.env.SMS_OTP_AUTH_HEADER || "").trim();
          const authVal = String(process.env.SMS_OTP_AUTH_VALUE || "").trim();
          if (authHdr && authVal) headers[authHdr] = authVal;
          const resp = await fetch(webhookUrl, {
            method: "POST",
            headers,
            body: JSON.stringify({
              contact: emailMatches ? regEmail : regPhoneDigits,
              channel: emailMatches ? "email" : "sms",
              otpCode,
              schoolId,
              purpose: "dpdp_guardian_consent"
            }),
            signal: AbortSignal.timeout(8000)
          });
          delivered = resp.ok;
        } catch (whErr) {
          console.error("OTP webhook delivery failed:", whErr.message);
        }
      }

      if (!delivered && !allowDevOtp) {
        return res.status(503).json({
          error: "Could not deliver the OTP right now. Please try again shortly or contact the school coordinator."
        });
      }

      res.json({
        ok: true,
        challengeId: challenge.id,
        contactHint: maskedHint,
        channel: deliveryChannel,
        expiresAt: challenge.expiresAt,
        ...(allowDevOtp ? { devOtp: otpCode } : {})
      });
    } catch (err) {
      console.error("Parent OTP request error:", err);
      res.status(500).json({ error: "Could not issue verification OTP." });
    }
  });

  // Parent signs DPDP <18 Guardian Consent (requires verified OTP when granting consent)
  router.post("/api/public/parent-consent", parentRateLimit, async (req, res) => {
    try {
      const token = extractBearerToken(req);
      const { guardianName, guardianConsent, portfolioPublic, otpCode } = req.body || {};
      if (!token) return res.status(401).json({ error: "Parent access token must be sent in Authorization header." });
      let payload;
      try {
        payload = jwt.verify(token, getJwtSecret());
      } catch {
        return res.status(401).json({ error: "Invalid or expired parent link." });
      }
      if (payload.role !== "parent_view") return res.status(403).json({ error: "Invalid token role." });
      if (await isParentTokenRevoked(payload)) {
        return res.status(401).json({ error: "This parent link has been revoked." });
      }

      const wantConsent = Boolean(guardianConsent);
      const cleanGuardian = String(guardianName || "").trim();
      if (wantConsent && cleanGuardian.length < 2) {
        return res.status(400).json({ error: "Please enter parent/guardian full name to sign consent." });
      }

      await connectDB();
      const schoolId = payload.schoolId || "ccws";
      let otpMeta = { verified: false, contactHint: "" };

      if (wantConsent) {
        if (!/^\d{6}$/.test(String(otpCode || "").trim())) {
          return res.status(400).json({ error: "A 6-digit guardian OTP is required to verify consent under DPDP Act 2023." });
        }
        const check = await db.guardianOtps.verifyAndConsume({
          schoolId,
          clubId: payload.clubId,
          enrollmentNo: payload.enrollmentNo,
          otpCode: String(otpCode).trim(),
          compareFn: (plain, hash) => bcrypt.compare(plain, hash)
        });
        if (!check.ok) {
          return res.status(400).json({ error: check.error });
        }
        otpMeta = { verified: true, contactHint: check.contactHint || "" };
      }

      const updated = await db.members.updateConsent({
        schoolId,
        clubId: payload.clubId,
        enrollmentNo: payload.enrollmentNo,
        guardianConsent: wantConsent,
        portfolioPublic: wantConsent ? Boolean(portfolioPublic) : false
      });
      if (!updated) return res.status(404).json({ error: "Student record not found." });

      await db.logAuditEvent({
        schoolId,
        clubId: payload.clubId,
        actorRole: "parent",
        actorId: cleanGuardian || "parent_magic_link",
        actorLabel: cleanGuardian || "Parent / Guardian",
        action: wantConsent ? "member.parent_dpdp_otp_verified" : "member.parent_dpdp_withdrawn",
        targetType: "club_member",
        targetId: payload.enrollmentNo,
        metadata: {
          guardianConsent: updated.guardianConsent,
          portfolioPublic: updated.portfolioPublic,
          otpVerified: otpMeta.verified,
          contactHint: otpMeta.contactHint
        },
        ipAddress: String(req.ip || "").split(",")[0].trim()
      });

      res.json({
        ok: true,
        otpVerified: otpMeta.verified,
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
