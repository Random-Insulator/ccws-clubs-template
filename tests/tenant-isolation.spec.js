const { test, expect } = require('@playwright/test');

const ADMIN_PW = process.env.INITIAL_ADMIN_PASSWORD || 'Admin-DevPass2026!';

test.describe('Multi-Tenant Isolation & Security Defaults', () => {
  test('new tenant defaults peerChatEnabled=false and cannot access platform/other-tenant routes', async ({ request }) => {
    // 1. Sign in as local dev super-admin (ccws)
    const loginA = await request.post('/api/admin/login', {
      data: { password: ADMIN_PW }
    });
    expect(loginA.status()).toBe(200);
    const { token: tokenA } = await loginA.json();
    expect(tokenA).toBeTruthy();

    // 2. Provision an isolated Tenant B
    const slugB = `iso-test-${Date.now()}`;
    const pwB = 'TenantB-TestPass2026!';
    const createRes = await request.post('/api/admin/schools', {
      headers: { Authorization: `Bearer ${tokenA}` },
      data: {
        schoolId: slugB,
        schoolName: 'Isolation Test Academy',
        shortName: 'ITA',
        adminPassword: pwB,
        clubs: [{ name: 'Debate', category: 'Speaking' }]
      }
    });
    expect(createRes.status()).toBe(201);
    const created = await createRes.json();
    expect(created.school?.schoolId).toBe(slugB);

    // 3. Verify peerChatEnabled defaults to FALSE on new tenants
    const pubB = await request.get(`/api/public/school-config?school=${encodeURIComponent(slugB)}`);
    expect(pubB.status()).toBe(200);
    const cfgB = await pubB.json();
    expect(cfgB.peerChatEnabled).toBe(false);

    // 4. Sign in as Tenant B admin (must NOT have superadmin privileges)
    const loginB = await request.post(`/api/admin/login?school=${encodeURIComponent(slugB)}`, {
      data: { password: pwB }
    });
    expect(loginB.status()).toBe(200);
    const { token: tokenB } = await loginB.json();
    const authB = { Authorization: `Bearer ${tokenB}` };

    // 5. Tenant B cannot list or provision schools (403)
    const listSchoolsB = await request.get('/api/admin/schools', { headers: authB });
    expect(listSchoolsB.status()).toBe(403);

    const createSchoolB = await request.post('/api/admin/schools', {
      headers: authB,
      data: { schoolId: `${slugB}-evil`, schoolName: 'Evil School' }
    });
    expect(createSchoolB.status()).toBe(403);

    // 6. Tenant B cannot trigger CCWS baseline restore (403)
    const resetB = await request.post('/api/admin/backups/reset-to-baseline', { headers: authB });
    expect(resetB.status()).toBe(403);

    // 7. Tenant B cannot list ccws backups from filesystem
    const backupsB = await request.get('/api/admin/backups', { headers: authB });
    expect(backupsB.status()).toBe(200);
    const bkData = await backupsB.json();
    expect(bkData.backups).toEqual([]);

    // 8. Tenant B cannot inject a member into ccws via targetSchoolId on bulk-import
    const enr = `ISO${String(Date.now()).slice(-6)}`;
    const uniqueClubB = `tenantb-${String(Date.now()).slice(-5)}`;
    const impB = await request.post('/api/admin/members/bulk-import', {
      headers: authB,
      data: {
        targetSchoolId: 'ccws',
        defaultClubId: uniqueClubB,
        rows: [{ enrollmentNo: enr, name: 'Scoped Student', grade: 'IX', section: 'A', clubId: uniqueClubB }]
      }
    });
    expect(impB.status()).toBe(200);

    // Confirm ccws clubs & school-config remain untouched and Tenant B's imported student did NOT leak into ccws
    const authA = { Authorization: `Bearer ${tokenA}` };
    const pubA = await request.get('/api/public/school-config?school=ccws');
    const cfgA = await pubA.json();
    expect(cfgA.schoolId).toBe('ccws');
    expect(cfgA.schoolName).not.toBe('Isolation Test Academy');

    const ccB = await request.get('/api/admin/command-centre', { headers: authB });
    expect(ccB.status()).toBe(200);
    const ccBData = await ccB.json();
    expect((ccBData.clubs || []).some(c => c.clubId === 'robotics')).toBe(false);

    const snapsB = await request.get('/api/admin/inspection-dossier/snapshots', { headers: authB });
    expect(snapsB.status()).toBe(200);
    const snapsBData = await snapsB.json();
    expect(snapsBData.snapshots).toEqual([]);

    const dossierA = await request.get('/api/admin/inspection-dossier?academicYear=2026-27', { headers: authA });
    expect(dossierA.status()).toBe(200);
    const dossierAData = await dossierA.json();
    expect((dossierAData.clubs || []).some(c => c.clubId === uniqueClubB)).toBe(false);
  });
});
