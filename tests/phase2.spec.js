const { test, expect } = require('@playwright/test');
const jwt = require('../node_modules/jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET || 'smoke_test_jwt_secret_cambridge';

test.describe('Phase 2 & Compliance Hardening Verification', () => {
  test('atomic quick-log, batch parent digest, OTP DPDP consent, real term-locked dossier hash, and closed auth gaps', async ({ browser, request }) => {
    const mentorToken = jwt.sign(
      { schoolId: 'ccws', clubId: 'robotics', clubName: 'Robotics Club', mentorName: 'Ms. Manpreet' },
      JWT_SECRET,
      { expiresIn: '2h' }
    );
    const adminToken = jwt.sign(
      { schoolId: 'ccws', role: 'admin', username: 'phase2-admin' },
      JWT_SECRET,
      { expiresIn: '2h' }
    );
    const badAdminTokenNoSchool = jwt.sign(
      { role: 'admin', username: 'missing-school' },
      JWT_SECRET,
      { expiresIn: '2h' }
    );

    // 0. requireAdmin rejects JWT missing schoolId
    const noSchoolRes = await request.get('/api/admin/inspection-dossier', {
      headers: { Authorization: `Bearer ${badAdminTokenNoSchool}` }
    });
    expect(noSchoolRes.status()).toBe(401);

    // 0b. Pre-auth /api/club-space/files/:id rejects unknown/private file IDs
    const privateFileRes = await request.get('/api/club-space/files/00000000-0000-0000-0000-000000000099');
    expect(privateFileRes.status()).toBe(401);

    const enrollmentNo = `P2-${Date.now().toString().slice(-6)}`;
    const addRes = await request.post('/api/mentor/members', {
      headers: { Authorization: `Bearer ${mentorToken}` },
      data: {
        enrollmentNo,
        name: 'Aarav Mehta',
        grade: '8',
        section: 'A',
        role: 'member',
        parentPhone: '+91 98765 43210'
      }
    });
    expect(addRes.status()).toBe(201);

    const pageErrors = [];
    const failedLocal = [];
    const track = (page, label) => {
      page.on('pageerror', err => pageErrors.push(`${label}: ${err.message}`));
      page.on('response', res => {
        const u = res.url();
        if (u.startsWith('http://127.0.0.1') && res.status() >= 400 && !u.includes('/verify-dossier/')) {
          failedLocal.push(`${label} ${res.status()} ${u}`);
        }
      });
    };

    // 1. Mentor 30s Quick Log (draft preservation, search, incremental toggle, atomic submit)
    const mentorCtx = await browser.newContext();
    await mentorCtx.addInitScript(({ t }) => {
      localStorage.setItem('cc_token', t);
      localStorage.setItem('cc_clubId', 'robotics');
      localStorage.setItem('cc_clubName', 'Robotics Club');
      localStorage.setItem('cc_mentorName', 'Ms. Manpreet');
    }, { t: mentorToken });
    const mentorPage = await mentorCtx.newPage();
    track(mentorPage, 'mentor');

    await mentorPage.goto('/portal/dashboard.html', { waitUntil: 'load' });
    await mentorPage.click('#quickLog30Btn');
    await expect(mentorPage.locator('#quickLogDrawer')).toHaveClass(/open/);
    await mentorPage.fill('#qlSearchInput', enrollmentNo);
    const row = mentorPage.locator('#qlRosterList .ql-roster-row', { hasText: enrollmentNo });
    await expect(row).toBeVisible();
    await row.click();
    await expect(row).toHaveClass(/is-absent/);

    // Dismiss drawer accidentally & reopen — Absent toggle must be preserved!
    await mentorPage.click('#closeQuickLogBtn');
    await mentorPage.click('#topbarQuickLogBtn');
    await expect(row).toHaveClass(/is-absent/);
    await mentorPage.click('#qlMarkAllPresentBtn');
    await expect(row).toHaveClass(/is-present/);
    await mentorPage.fill('#qlTitleInput', 'Phase 2 Atomic Session');
    await mentorPage.click('#qlSubmitBtn');
    await expect(mentorPage.locator('#saasToastContainer')).toContainText('Session & attendance saved');

    // Add a second active member NOT in the stale client payload to prove atomic auto-fill
    const extraEnroll = `P2X-${Date.now().toString().slice(-6)}`;
    await request.post('/api/mentor/members', {
      headers: { Authorization: `Bearer ${mentorToken}` },
      data: { enrollmentNo: extraEnroll, name: 'Diya Kapoor', grade: '8', section: 'B', role: 'member' }
    });
    const qlRes = await request.post('/api/mentor/attendance/quick-log', {
      headers: { Authorization: `Bearer ${mentorToken}` },
      data: {
        title: 'Phase 2 Stale Roster Guard',
        sessionDate: new Date().toISOString().slice(0, 10),
        records: [{ enrollmentNo, status: 'present' }]
      }
    });
    expect(qlRes.status()).toBe(201);
    const qlData = await qlRes.json();
    expect(qlData.autoFilledPresentCount).toBeGreaterThanOrEqual(1);

    // 2. Monthly Parent Progress Card with phone pre-fill + Batch Monthly Digest
    const curMonth = new Date().toISOString().slice(0, 7);
    const cardRes = await request.get(`/api/mentor/members/${encodeURIComponent(enrollmentNo)}/progress-card?month=${curMonth}`, {
      headers: { Authorization: `Bearer ${mentorToken}` }
    });
    expect(cardRes.status()).toBe(200);
    const cardData = await cardRes.json();
    expect(cardData.attendancePct).toBe(100);
    expect(cardData.whatsappUrl).toMatch(/^https:\/\/wa\.me\/919876543210\?text=/);

    await mentorPage.click('#dashTabMembers');
    await mentorPage.click('#openBatchParentDigestBtn');
    await expect(mentorPage.locator('#batchParentDigestModal')).toBeVisible();
    await expect(mentorPage.locator('#batchParentDigestModal')).toContainText('Aarav Mehta');
    await mentorPage.click('#closeBpdModalBtn');

    // 3. DPDP Parent Magic Link — ?token= rejected, OTP required, parent.html shows attendance %
    const linkRes = await request.post(`/api/mentor/members/${encodeURIComponent(enrollmentNo)}/parent-link`, {
      headers: { Authorization: `Bearer ${mentorToken}` }
    });
    expect(linkRes.status()).toBe(200);
    const { token: parentToken, url: parentUrl } = await linkRes.json();
    expect(parentUrl).toContain('#token=');

    const queryLeakRes = await request.get(`/api/public/parent-view?token=${encodeURIComponent(parentToken)}`);
    expect(queryLeakRes.status()).toBe(401);

    const noOtpConsent = await request.post('/api/public/parent-consent', {
      headers: { Authorization: `Bearer ${parentToken}` },
      data: { guardianName: 'Rajesh Mehta', guardianConsent: true, portfolioPublic: true }
    });
    expect(noOtpConsent.status()).toBe(400);

    const otpMismatch = await request.post('/api/public/parent-consent/request-otp', {
      headers: { Authorization: `Bearer ${parentToken}` },
      data: { contact: '+919999999999' }
    });
    expect(otpMismatch.status()).toBe(403);

    const otpReq = await request.post('/api/public/parent-consent/request-otp', {
      headers: { Authorization: `Bearer ${parentToken}` },
      data: { contact: '+919876543210' }
    });
    expect(otpReq.status()).toBe(200);
    const { devOtp } = await otpReq.json();
    expect(devOtp).toMatch(/^\d{6}$/);

    // Verify CSV bulk-import persists parentPhone & guardianEmail
    const csvEnr = `CSV-${Date.now().toString().slice(-6)}`;
    const csvImp = await request.post('/api/admin/members/bulk-import', {
      headers: { Authorization: `Bearer ${adminToken}` },
      data: {
        defaultClubId: 'robotics',
        rows: [{ enrollmentNo: csvEnr, name: 'Bulk Phone Student', grade: '9', section: 'C', clubId: 'robotics', parentPhone: '+919811122233', guardianEmail: 'parent.csv@example.com' }]
      }
    });
    expect(csvImp.status()).toBe(200);
    const csvCard = await (await request.get(`/api/mentor/members/${encodeURIComponent(csvEnr)}/progress-card`, {
      headers: { Authorization: `Bearer ${mentorToken}` }
    })).json();
    expect(csvCard.whatsappUrl).toMatch(/^https:\/\/wa\.me\/919811122233\?text=/);

    const parentCtx = await browser.newContext();
    const parentPage = await parentCtx.newPage();
    track(parentPage, 'parent');
    await parentPage.goto(parentUrl, { waitUntil: 'load' });
    await expect(parentPage.locator('#pvStatAttendance')).toContainText('100%');
    await parentPage.fill('#pvGuardianName', 'Rajesh Mehta');
    await parentPage.fill('#pvGuardianContact', '+919876543210');
    await parentPage.fill('#pvOtpInput', devOtp);
    await parentPage.check('#pvConsentCheck');
    await parentPage.check('#pvPublicCheck');
    await parentPage.click('#pvSaveConsentBtn');
    await expect(parentPage.locator('#pvConsentStatus')).toContainText('verified and recorded');
    await parentCtx.close();

    // 4. Admin Inspection Binder: full 64-hex hash, tamper detection, real term lock, verify endpoint, club filter UI
    const adminCtx = await browser.newContext();
    await adminCtx.addInitScript(({ t }) => {
      localStorage.setItem('cc_admin_token', t);
    }, { t: adminToken });
    const adminPage = await adminCtx.newPage();
    track(adminPage, 'admin');

    await adminPage.goto('/admin', { waitUntil: 'load' });
    await adminPage.click('#tabInspection');
    await expect(adminPage.locator('#inspectionDossierHost')).toContainText('CBSE Evidence');
    await expect(adminPage.locator('#dossierClubChecks input.dossier-club-cb').first()).toBeVisible();
    await expect(adminPage.locator('#dossierLockBadge')).toContainText('Live Preview (Unlocked)');

    const hashBefore = (await adminPage.locator('#dossierSealHash').innerText()).trim();
    expect(hashBefore).toMatch(/^[a-f0-9]{64}$/);

    // Log a new session — hash MUST change (proves attendance sessions are genuinely hashed!)
    await request.post('/api/mentor/attendance/quick-log', {
      headers: { Authorization: `Bearer ${mentorToken}` },
      data: {
        title: `Tamper Check ${Date.now()}`,
        sessionDate: new Date().toISOString().slice(0, 10),
        records: [{ enrollmentNo, status: 'absent' }]
      }
    });
    const dAfter = await (await request.get('/api/admin/inspection-dossier?academicYear=2026-27', {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).json();
    expect(dAfter.integrity.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(dAfter.integrity.hash).not.toBe(hashBefore);
    expect(dAfter.integrity.termLocked).toBe(false);

    // Lock term snapshot & verify publicly
    await adminPage.fill('#dossierTermLabel', 'Term 1 Final Audit');
    await adminPage.click('#lockDossierBtn');
    await expect(adminPage.locator('#dossierLockBadge')).toContainText('Term-Locked Snapshot');
    await expect(adminPage.locator('#dossierSnapshotsList')).toContainText('Term 1 Final Audit');
    const lockedHash = (await adminPage.locator('#dossierSealHash').innerText()).trim();

    const verifyOk = await request.get(`/api/public/verify-dossier/${lockedHash}`);
    expect(verifyOk.status()).toBe(200);
    const verifyBody = await verifyOk.json();
    expect(verifyBody.valid).toBe(true);
    expect(verifyBody.hashRecomputedValid).toBe(true);
    expect(verifyBody.hmacValid).toBe(true);
    expect(verifyBody.termLabel).toBe('Term 1 Final Audit');

    const verifyHtml = await request.get(`/api/public/verify-dossier/${lockedHash}`, {
      headers: { Accept: 'text/html' }
    });
    expect(verifyHtml.status()).toBe(200);
    expect(await verifyHtml.text()).toContain('VERIFIED');

    const entabCsv = await request.get('/api/admin/hpc-export?format=entab', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    expect(entabCsv.status()).toBe(200);
    expect(await entabCsv.text()).toContain('Adm No,Student Name,Class,Div,House,CCA Club');

    const verifyBad = await request.get(`/api/public/verify-dossier/${'0'.repeat(64)}`);
    expect(verifyBad.status()).toBe(404);

    expect(pageErrors).toEqual([]);
    expect(failedLocal).toEqual([]);

    await mentorCtx.close();
    await adminCtx.close();
  });
});
