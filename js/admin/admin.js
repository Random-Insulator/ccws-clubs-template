import { apiRequest, escHtml } from '/js/core/api-client.js';
import { getToken, setToken, performLogout } from '/js/core/auth.js';
import { showToast } from '/js/core/notifications.js';
import { openPortalLightbox } from '/js/shared/components.js';
import { applyClubTheme } from '/js/shared/theme.js';
import { renderHouseCupMarkup } from '/js/shared/house-cup.js';
import { applySchoolBranding } from '/js/shared/branding.js';
import {
  parseStudentCsvText, downloadSampleCsvTemplate, renderPrintableCredentialSlipsHtml, printCredentialSlips
} from '/js/shared/csv-slips.js';

let allActivities = [];
let currentTab = 'pending';
let adminClubsList = [];
let editingClubId = null;

function openConfirmModal({ title = 'Confirm Action', message = '', confirmLabel = 'Confirm', showInput = false, inputPlaceholder = '' } = {}) {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(20,20,20,0.55);display:flex;align-items:center;justify-content:center;padding:16px;';
    backdrop.innerHTML = `
      <div style="background:#FAF9F6;border:1.5px solid #141414;border-radius:14px;box-shadow:6px 6px 0 #141414;max-width:420px;width:100%;padding:20px;">
        <h3 style="margin:0 0 8px;font-size:1.08rem;color:#141414;">${escHtml(title)}</h3>
        <p style="margin:0 0 14px;font-size:0.88rem;line-height:1.5;color:#52525B;white-space:pre-line;">${escHtml(message)}</p>
        ${showInput ? `<input type="text" id="ccConfirmModalInput" placeholder="${escHtml(inputPlaceholder)}" style="width:100%;margin-bottom:14px;padding:8px 10px;border:1.5px solid #141414;border-radius:8px;font-size:0.88rem;" />` : ''}
        <div style="display:flex;justify-content:flex-end;gap:8px;">
          <button type="button" id="ccConfirmCancel" style="padding:7px 14px;border-radius:8px;border:1.5px solid #141414;background:#fff;color:#141414;font-weight:700;cursor:pointer;">Cancel</button>
          <button type="button" id="ccConfirmOk" style="padding:7px 14px;border-radius:8px;border:1.5px solid #141414;background:#8B1D2C;color:#fff;font-weight:700;cursor:pointer;">${escHtml(confirmLabel)}</button>
        </div>
      </div>`;
    document.body.appendChild(backdrop);
    const inputEl = backdrop.querySelector('#ccConfirmModalInput');
    if (inputEl) inputEl.focus();
    const close = (confirmed) => {
      const value = inputEl ? inputEl.value : '';
      backdrop.remove();
      resolve(showInput ? { confirmed, value } : confirmed);
    };
    backdrop.querySelector('#ccConfirmCancel').onclick = () => close(false);
    backdrop.querySelector('#ccConfirmOk').onclick = () => close(true);
  });
}
let cachedHousesConfig = [];
let cachedSchoolConfig = null;

applyClubTheme('admin');

function showLoginScreen() {
  document.getElementById('dashboard').style.display = 'none';
  document.getElementById('loginScreen').style.display = 'contents';
  document.body.classList.remove('dash-mode');
  document.body.classList.add('login-mode');
}

function showDashboard() {
  document.getElementById('loginScreen').style.display = 'none';
  document.getElementById('dashboard').style.display = 'block';
  document.body.classList.remove('login-mode');
  document.body.classList.add('dash-mode');
  loadAll();
}

export function switchTab(tab) {
  currentTab = tab;
  const tabBtnMap = {
    pending: 'tabPending',
    all: 'tabPending',
    bookings: 'tabBookings',
    moderation: 'tabModeration',
    branding: 'tabBranding',
    clubs: 'tabClubs',
    houses: 'tabHouses',
    analytics: 'tabAnalytics',
    inspection: 'tabInspection',
    system: 'tabSystem'
  };
  document.querySelectorAll('.adm-nav .tab-btn').forEach(b => b.classList.remove('active'));
  const activeBtnId = tabBtnMap[tab];
  if (activeBtnId) document.getElementById(activeBtnId)?.classList.add('active');

  document.getElementById('segPending')?.classList.toggle('is-active', tab === 'pending');
  document.getElementById('segAll')?.classList.toggle('is-active', tab === 'all');

  const sectionMap = {
    pending: 'approvalSection',
    all: 'approvalSection',
    bookings: 'bookingsSection',
    moderation: 'moderationSection',
    branding: 'brandingSection',
    clubs: 'clubsSection',
    houses: 'housesSection',
    analytics: 'analyticsSection',
    inspection: 'inspectionSection',
    system: 'systemSection'
  };
  document.querySelectorAll('.admin-sec').forEach(s => s.classList.remove('is-active'));
  const activeSecId = sectionMap[tab] || 'approvalSection';
  document.getElementById(activeSecId)?.classList.add('is-active');

  const titleMap = {
    pending: 'Activity Approvals',
    all: 'All Activity Uploads',
    bookings: 'Facility Bookings',
    moderation: 'Safeguarding & Moderation',
    branding: 'Brand, Colors & Settings',
    clubs: 'Clubs Manager',
    houses: 'Houses & Inter-House Cup',
    analytics: 'Analytics & Principal AI',
    inspection: 'Inspection & ERP Export',
    system: 'Backup, Import & System'
  };
  const topTitle = document.getElementById('admTopTitle');
  if (topTitle) topTitle.textContent = titleMap[tab] || 'Admin';

  document.getElementById('admRail')?.classList.remove('is-open');

  if (tab === 'clubs') {
    loadAdminClubs();
  } else if (tab === 'bookings') {
    loadAdminBookings();
  } else if (tab === 'moderation') {
    loadAdminModeration();
  } else if (tab === 'branding' || tab === 'houses') {
    loadAdminSchoolConfig();
  } else if (tab === 'analytics') {
    loadAdminOverview();
  } else if (tab === 'inspection') {
    ensureDossierClubCheckboxes().then(() => loadInspectionDossier());
  } else if (tab === 'pending' || tab === 'all') {
    renderList();
  }
}

function clearBrandCaches() {
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('ccws_brand_cache:')) keys.push(k);
    }
    keys.forEach(k => localStorage.removeItem(k));
  } catch {}
}

function setPairColor(key, hex, fallback = '#0F1C29') {
  const clean = /^#[0-9a-f]{3,6}$/i.test(String(hex || '').trim()) ? String(hex).trim().toUpperCase() : fallback;
  const full = clean.length === 4 ? '#' + clean.slice(1).split('').map(c => c + c).join('') : clean;
  const pk = document.getElementById(`sc${key}Picker`);
  const tx = document.getElementById(`sc${key}Color`);
  if (pk) pk.value = full;
  if (tx) tx.value = full;
}

export async function loadAdminSchoolConfig() {
  try {
    const cfg = await apiRequest('/api/admin/school-config', { authScope: 'admin' });
    cachedSchoolConfig = cfg || {};
    const b = cfg?.brand || {};
    const setV = (id, v) => { const el = document.getElementById(id); if (el) el.value = v ?? ''; };

    // Brand & School Settings fields
    setV('scSchoolName', cfg.schoolName);
    setV('scShortName', cfg.shortName);
    setV('scTagline', cfg.tagline);
    setV('scCustomDomain', cfg.customDomain);
    setV('scLogoUrl', cfg.logoUrl);
    setV('scCrestUrl', cfg.crestUrl);
    const lp = document.getElementById('scLogoPreview');
    if (lp && cfg.logoUrl) lp.src = cfg.logoUrl;
    const cp = document.getElementById('scCrestPreview');
    if (cp && cfg.crestUrl) cp.src = cfg.crestUrl;
    setPairColor('Surface', cfg.surfaceColor, '#FFFFFF');
    setPairColor('Ground', cfg.groundColor, '#F8F7F3');
    setPairColor('Primary', cfg.primaryColor, '#0F1C29');
    setPairColor('Accent', cfg.accentColor, '#8B1D2C');
    setPairColor('Gold', cfg.goldColor, '#B88C28');
    setV('scActiveTerm', cfg.activeTerm || '2026-27-T1');
    setV('scFrameworkLabel', cfg.frameworkLabel || 'SEWA');
    setV('scPeerChatEnabled', cfg.peerChatEnabled ? 'true' : 'false');
    setV('scAiName', b.aiName || '');
    setV('scGradeRange', b.gradeRange || '');
    setV('scVenuesInput', Array.isArray(cfg.venues) ? cfg.venues.join(', ') : '');

    // Houses & Point Rules
    if (Array.isArray(cfg.houses)) {
      cachedHousesConfig = cfg.houses;
      renderHouseCustomizeRows(cfg.houses);
      const sel = document.getElementById('hmHouseSelect');
      if (sel) {
        sel.innerHTML = cfg.houses.map(h => `<option value="${escHtml(h.name)}">${escHtml(h.name)}</option>`).join('');
      }
    }
    if (cfg.pointRules) {
      setV('hrBadgePts', cfg.pointRules.badgeAward ?? 15);
      setV('hrActivityPts', cfg.pointRules.activityApproval ?? 20);
      setV('hrCompPts', cfg.pointRules.competitionWin ?? 30);
      setV('hrTaskPts', cfg.pointRules.taskMilestone ?? 10);
    }
  } catch (err) {
    showToast({ title: 'Could not load school settings', subtitle: err.message, isError: true });
  }
}

async function uploadAdminAsset(file, urlInputId, previewImgId) {
  if (!file) return;
  try {
    const fd = new FormData();
    fd.append('file', file);
    const tok = getToken('admin');
    const res = await fetch('/api/admin/upload-brand-asset', {
      method: 'POST',
      headers: tok ? { Authorization: `Bearer ${tok}` } : {},
      body: fd
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.url) throw new Error(data.error || 'Upload failed.');
    const inp = document.getElementById(urlInputId);
    const img = document.getElementById(previewImgId);
    if (inp) inp.value = data.url;
    if (img) img.src = data.url;
    showToast({ title: 'Image uploaded', subtitle: data.storage || 'ready to save' });
  } catch (err) {
    showToast({ title: 'Upload failed', subtitle: err.message, isError: true });
  }
}

export async function loadAdminBookings() {
  const box = document.getElementById('bookingsList');
  try {
    const d = await apiRequest('/api/admin/bookings', {
      authScope: 'admin',
      onUnauthorized: () => { showLoginScreen(); }
    });
    const list = d.bookings || [];
    const pendingN = list.filter(b => b.status === 'pending').length;
    const badge = document.getElementById('bookingsPendingCount');
    if (badge) {
      badge.textContent = String(pendingN);
      badge.style.display = pendingN > 0 ? 'inline' : 'none';
    }
    if (!box) return;
    if (!list.length) {
      box.innerHTML = '<div class="empty-state"><p>No facility booking requests submitted yet.</p></div>';
      return;
    }
    box.innerHTML = list.map(b => {
      const isPending = b.status === 'pending';
      const statusBadge = b.status === 'approved' || b.status === 'confirmed'
        ? '<span class="status-pill approved">Approved</span>'
        : b.status === 'rejected'
          ? '<span class="status-pill" style="background:#FEE2E2;color:#991B1B;">Rejected</span>'
          : '<span class="status-pill" style="background:#FEF3C7;color:#92400E;">Pending Review</span>';
      return `
        <div class="pending-card">
          <div class="card-body">
            <div class="card-top">
              <div class="card-title">${escHtml(b.resourceName || b.facilityName)} · ${escHtml(b.bookingDate)} (${escHtml(b.startTime)}–${escHtml(b.endTime)})</div>
              <span class="card-club">${escHtml(b.clubId)}</span>
              ${statusBadge}
            </div>
            <div class="card-meta">Requested by ${escHtml(b.bookedBy || 'Mentor')}${b.expectedHeadcount ? ` · ${b.expectedHeadcount} students` : ''}</div>
            <div class="card-desc">${b.purpose ? escHtml(b.purpose) : '<em>No purpose specified</em>'}</div>
            ${b.adminNote ? `<div style="font-size:0.8rem;color:#8B1D2C;margin-top:6px;font-weight:600;">Note: ${escHtml(b.adminNote)}</div>` : ''}
            ${isPending ? `
              <div class="card-actions" style="margin-top:12px;">
                <button type="button" class="approve-btn" onclick="reviewBooking('${escHtml(b._id)}', 'approved')">✓ Approve Venue</button>
                <button type="button" class="reject-btn" onclick="reviewBooking('${escHtml(b._id)}', 'rejected')">✕ Reject</button>
              </div>
            ` : ''}
          </div>
        </div>
      `;
    }).join('');
  } catch (err) {
    if (box) box.innerHTML = `<div class="empty-state"><p>${escHtml(err.message)}</p></div>`;
  }
}

export async function reviewBooking(id, status) {
  let adminNote = '';
  if (status === 'rejected') {
    const resPrompt = await openConfirmModal({
      title: 'Reject Facility Booking',
      message: 'Optional note for mentor (reason for rejection):',
      confirmLabel: 'Reject Booking',
      showInput: true,
      inputPlaceholder: 'Reason for rejection (optional)...'
    });
    if (!resPrompt.confirmed) return;
    adminNote = resPrompt.value || '';
  }
  try {
    await apiRequest(`/api/admin/bookings/${encodeURIComponent(id)}`, {
      authScope: 'admin',
      method: 'PATCH',
      body: { status, adminNote }
    });
    showToast({ title: `Booking ${status}` });
    await loadAdminBookings();
  } catch (err) {
    showToast({ title: 'Could not update booking', subtitle: err.message, isError: true });
  }
}

export async function loadAdminModeration() {
  const box = document.getElementById('moderationList');
  try {
    const d = await apiRequest('/api/admin/reported-messages', {
      authScope: 'admin',
      onUnauthorized: () => { showLoginScreen(); }
    });
    const list = d.reports || [];
    const openN = list.filter(r => r.status === 'open').length;
    const badge = document.getElementById('moderationOpenCount');
    if (badge) {
      badge.textContent = String(openN);
      badge.style.display = openN > 0 ? 'inline' : 'none';
    }
    if (!box) return;
    if (!list.length) {
      box.innerHTML = '<div class="empty-state"><p>No reported messages in the safeguarding queue.</p></div>';
      return;
    }
    box.innerHTML = list.map(r => {
      const peerLabel = r.channel === 'peer' && r.recipientName
        ? `${escHtml(r.senderName)} → ${escHtml(r.recipientName)}`
        : `${escHtml(r.senderName)} (#${escHtml(r.channel)})`;
      const pill = r.status === 'open'
        ? '<span class="status-pill" style="background:#FEE2E2;color:#991B1B;">Needs Review</span>'
        : `<span class="status-pill approved">${escHtml(r.status)}</span>`;
      return `
        <div class="pending-card">
          <div class="card-body">
            <div class="card-top">
              <div class="card-title">${peerLabel}</div>
              <span class="card-club">${escHtml(r.clubId)}</span>
              ${pill}
            </div>
            <div class="card-meta">Reported by ${escHtml(r.reportedByName || r.reportedById)} · ${new Date(r.createdAt || Date.now()).toLocaleString()}</div>
            <div class="card-desc" style="background:#F8FAFC;padding:10px 12px;border-radius:8px;border:1px solid #E2E8F0;margin-top:8px;">${r.messageBody ? escHtml(r.messageBody) : '<em>[Attachment only]</em>'}</div>
            <div style="font-size:0.8rem;color:#8B1D2C;margin-top:6px;font-weight:600;">Reason: ${escHtml(r.reason || 'Flagged for safeguarding review')}</div>
            <div class="card-actions" style="margin-top:10px;">
              ${r.status === 'open' ? `<button type="button" class="approve-btn" onclick="resolveReportedMsg('${escHtml(r.reportId)}', 'dismissed')">Dismiss Report</button>` : ''}
              <button type="button" class="reject-btn" onclick="resolveReportedMsg('${escHtml(r.reportId)}', 'deleted')">🗑 Remove Message</button>
            </div>
          </div>
        </div>
      `;
    }).join('');
  } catch (err) {
    if (box) box.innerHTML = `<div class="empty-state"><p>${escHtml(err.message)}</p></div>`;
  }
}

export async function resolveReportedMsg(reportId, status) {
  const deleteMessage = status === 'deleted';
  if (deleteMessage) {
    const ok = await openConfirmModal({
      title: 'Delete Message',
      message: 'Permanently delete this message from club chat history?',
      confirmLabel: 'Delete'
    });
    if (!ok) return;
  }
  try {
    await apiRequest(`/api/admin/reported-messages/${encodeURIComponent(reportId)}`, {
      authScope: 'admin',
      method: 'PATCH',
      body: { status, deleteMessage }
    });
    showToast({ title: deleteMessage ? 'Message removed' : 'Report dismissed' });
    await loadAdminModeration();
  } catch (err) {
    showToast({ title: 'Action failed', subtitle: err.message, isError: true });
  }
}

export async function exportHpcCsv(format = '') {
  const token = getToken('admin');
  if (!token) { showLoginScreen(); return; }
  const cleanFmt = ['entab', 'edunext', 'saras'].includes(String(format || '').toLowerCase()) ? String(format).toLowerCase() : 'csv';
  const btn = document.getElementById('exportHpcCsvBtn');
  if (btn) btn.disabled = true;
  try {
    const res = await fetch(`/api/admin/hpc-export?format=${encodeURIComponent(cleanFmt)}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (res.status === 401) { showLoginScreen(); return; }
    if (!res.ok) throw new Error('Failed to export HPC CSV');
    const csvText = await res.text();
    const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const schoolSlug = (globalThis.__ccSchoolBranding?.schoolId || 'school').replace(/[^a-z0-9_-]/gi, '');
    const suffix = cleanFmt === 'csv' ? '' : `-${cleanFmt}`;
    a.download = `${schoolSlug}-hpc-export${suffix}-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast({ title: `${cleanFmt === 'csv' ? 'HPC' : cleanFmt.toUpperCase()} CSV downloaded` });
  } catch (err) {
    showToast({ title: 'Export failed', subtitle: err.message, isError: true });
  } finally {
    if (btn) btn.disabled = false;
  }
}

function renderHouseCustomizeRows(list = []) {
  const host = document.getElementById('houseCustomizeRows');
  if (!host) return;
  const rows = list.length ? list : [
    { name: 'Amber', color: '#D97706' },
    { name: 'Emerald', color: '#16A34A' },
    { name: 'Ruby', color: '#8B1D2C' },
    { name: 'Sapphire', color: '#2563EB' }
  ];
  host.innerHTML = rows.map((h, idx) => `
    <div class="cc-house-edit-row" style="display:flex;gap:6px;align-items:center;">
      <input type="color" class="cc-house-color-input" value="${escHtml(h.color || '#1B2A3A')}" style="width:36px;height:34px;padding:2px;border:1px solid #CBD5E1;border-radius:7px;cursor:pointer;" />
      <input type="text" class="cc-house-name-input" value="${escHtml(h.name || '')}" placeholder="House name" maxlength="32" required style="flex:1;padding:6px 9px;border:1px solid #CBD5E1;border-radius:7px;font-size:0.82rem;" />
      <button type="button" onclick="this.closest('.cc-house-edit-row').remove()" title="Remove house" style="padding:5px 9px;border:1px solid #E2E8F0;border-radius:7px;background:#fff;color:#64748B;cursor:pointer;font-size:0.78rem;">✕</button>
    </div>
  `).join('');
}

export function addHouseConfigRow() {
  const host = document.getElementById('houseCustomizeRows');
  if (!host) return;
  if (host.querySelectorAll('.cc-house-edit-row').length >= 8) {
    showToast({ title: 'Maximum 8 houses supported', isError: true });
    return;
  }
  const div = document.createElement('div');
  div.className = 'cc-house-edit-row';
  div.style.cssText = 'display:flex;gap:6px;align-items:center;';
  div.innerHTML = `
    <input type="color" class="cc-house-color-input" value="#1B2A3A" style="width:36px;height:34px;padding:2px;border:1px solid #CBD5E1;border-radius:7px;cursor:pointer;" />
    <input type="text" class="cc-house-name-input" value="" placeholder="New House name" maxlength="32" required style="flex:1;padding:6px 9px;border:1px solid #CBD5E1;border-radius:7px;font-size:0.82rem;" />
    <button type="button" onclick="this.closest('.cc-house-edit-row').remove()" title="Remove house" style="padding:5px 9px;border:1px solid #E2E8F0;border-radius:7px;background:#fff;color:#64748B;cursor:pointer;font-size:0.78rem;">✕</button>
  `;
  host.appendChild(div);
}

function renderSetupChecklist({ clubsCount = 0, activeMembers = 0, housesCount = 0, venuesCount = 0 }) {
  const host = document.getElementById('setupChecklistCard');
  if (!host) return;
  const steps = [
    { done: venuesCount > 0, label: '1. School Name, Term & Venues', action: "document.getElementById('schoolConfigPanel')?.scrollIntoView({ behavior: 'smooth' })", btn: 'Configure' },
    { done: housesCount >= 2, label: '2. Customize Houses & Rules', action: "document.getElementById('houseConfigPanel')?.scrollIntoView({ behavior: 'smooth' })", btn: 'Houses' },
    { done: clubsCount > 0, label: '3. Clubs & Mentor Passwords', action: "switchTab('clubs')", btn: 'Manage Clubs' },
    { done: activeMembers > 0, label: '4. Import Student Roster CSV', action: 'openAdminBulkImportModal()', btn: 'Import CSV' }
  ];
  const doneN = steps.filter(s => s.done).length;
  host.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:10px;">
      <div>
        <div style="font-size:0.72rem;font-weight:800;text-transform:uppercase;letter-spacing:0.05em;color:#8B1D2C;">School Onboarding Checklist (${doneN}/4 Complete)</div>
        <div style="font-size:0.84rem;color:#334155;margin-top:2px;">Quick coordinator setup for day-1 rollout across clubs, houses, and classes VI–X.</div>
      </div>
    </div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:8px;">
      ${steps.map(s => `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 11px;border-radius:10px;background:${s.done ? '#F0FDF4' : '#F8FAFC'};border:1px solid ${s.done ? '#BBF7D0' : '#E2E8F0'};font-size:0.78rem;">
          <span style="font-weight:700;color:${s.done ? '#166534' : '#1B2A3A'};">${s.done ? '✓' : '○'} ${escHtml(s.label)}</span>
          <button type="button" onclick="${s.action}" style="padding:3px 9px;border-radius:7px;border:1px solid #CBD5E1;background:#fff;color:#1B2A3A;font-size:0.72rem;font-weight:700;cursor:pointer;">${escHtml(s.btn)}</button>
        </div>
      `).join('')}
    </div>
  `;
}

export async function loadAdminOverview() {
  const kpiGrid = document.getElementById('analyticsKpiGrid');
  const alertsRow = document.getElementById('commandAlertsRow');
  const houseHost = document.getElementById('adminHouseCup');
  const tbody = document.getElementById('analyticsTableBody');
  if (!kpiGrid || !tbody) return;
  try {
    const [d, hData, scData] = await Promise.all([
      apiRequest('/api/admin/command-centre', {
        authScope: 'admin',
        onUnauthorized: () => { showLoginScreen(); }
      }),
      apiRequest('/api/admin/houses', { authScope: 'admin' }).catch(() => null),
      apiRequest('/api/admin/school-config', { authScope: 'admin' }).catch(() => null)
    ]);

    const k = d.kpis || {};
    const t = d.totals || {};
    const al = d.alerts || {};
    const leaderText = k.houseCupLeader
      ? `${k.houseCupLeader.house} (${k.houseCupLeader.points} pts)`
      : 'No points yet';

    const cards = [
      { label: 'Active Participation', val: `${k.activeParticipationPct ?? 0}%`, sub: `${k.activeMembers ?? 0} active memberships` },
      { label: 'Overall Attendance', val: `${k.overallAttendancePct ?? 0}%`, sub: `${t.attendanceSessions ?? 0} sessions logged` },
      { label: 'Task Completion', val: `${k.taskCompletionPct ?? 0}%`, sub: `${t.tasksDone ?? 0} of ${t.tasksTotal ?? 0} completed` },
      { label: 'Verified SEWA Hours', val: `${k.totalSewaHours ?? 0} hrs`, sub: `HPC completion: ${k.hpcCompletionPct ?? 0}%` },
      { label: 'House Cup Leader', val: k.houseCupLeader ? k.houseCupLeader.house : '—', sub: leaderText },
      { label: 'Pending Reviews', val: (k.pendingJoinRequests ?? 0) + (k.pendingActivities ?? 0), sub: `${k.pendingJoinRequests ?? 0} joins · ${k.pendingActivities ?? 0} posts` }
    ];

    kpiGrid.innerHTML = cards.map(c => `
      <div style="background:#FFFFFF; border:1px solid #E2E8F0; border-radius:16px; padding:16px 18px; box-shadow:0 4px 16px rgba(27,42,58,0.05);">
        <div style="font-size:0.72rem; font-weight:800; text-transform:uppercase; letter-spacing:0.05em; color:#8B1D2C;">${escHtml(c.label)}</div>
        <div style="font-size:1.65rem; font-weight:800; color:#1B2A3A; margin:4px 0 2px;">${escHtml(String(c.val))}</div>
        <div style="font-size:0.75rem; color:#475569;">${escHtml(c.sub)}</div>
      </div>
    `).join('');

    if (alertsRow) {
      const missingCount = (al.clubsMissingAttendanceThisWeek || []).length;
      const missingNames = (al.clubsMissingAttendanceThisWeek || []).map(c => c.name).slice(0, 4).join(', ');
      const pills = [];
      pills.push(`
        <button type="button" class="cc-alert-pill ${missingCount > 0 ? 'is-warn' : 'is-ok'}" onclick="document.getElementById('analyticsTableBody')?.scrollIntoView({ behavior: 'smooth' })">
          ${missingCount > 0
            ? `⚠ ${missingCount} club${missingCount === 1 ? '' : 's'} missing attendance this week${missingNames ? ` (${escHtml(missingNames)}${missingCount > 4 ? '…' : ''})` : ''}`
            : '✓ All clubs logged attendance this week'}
        </button>
      `);
      pills.push(`
        <button type="button" class="cc-alert-pill ${(al.pendingJoinApplicationsTotal || 0) > 0 ? 'is-warn' : 'is-ok'}" onclick="document.getElementById('analyticsTableBody')?.scrollIntoView({ behavior: 'smooth' })">
          👥 ${al.pendingJoinApplicationsTotal || 0} pending join applications
        </button>
      `);
      pills.push(`
        <button type="button" class="cc-alert-pill ${(al.pendingActivityApprovalsTotal || 0) > 0 ? '' : 'is-ok'}" onclick="switchTab('pending')">
          📸 ${al.pendingActivityApprovalsTotal || 0} pending activity approvals
        </button>
      `);
      pills.push(`
        <button type="button" class="cc-alert-pill ${(al.pendingBookings || 0) > 0 ? 'is-warn' : 'is-ok'}" onclick="switchTab('bookings')">
          🏛 ${al.pendingBookings || 0} venue bookings pending
        </button>
      `);
      pills.push(`
        <button type="button" class="cc-alert-pill ${(al.openReports || 0) > 0 ? '' : 'is-ok'}" onclick="switchTab('moderation')">
          🛡 ${al.openReports || 0} open safeguarding reports
        </button>
      `);
      alertsRow.innerHTML = pills.join('');
    }

    if (houseHost) {
      houseHost.innerHTML = renderHouseCupMarkup(hData || d, {
        title: 'Inter-House Cup Leaderboard',
        subtitle: 'Live school standings across clubs & badges',
        compact: false
      });
    }

    if (hData) {
      cachedHousesConfig = hData.housesConfig || [];
      const rules = hData.pointRules || {};
      const badgeEl = document.getElementById('hrBadgePts');
      const actEl = document.getElementById('hrActivityPts');
      const compEl = document.getElementById('hrCompPts');
      const taskEl = document.getElementById('hrTaskPts');
      if (badgeEl) badgeEl.value = rules.badgeAward ?? 15;
      if (actEl) actEl.value = rules.activityApproval ?? 20;
      if (compEl) compEl.value = rules.competitionWin ?? 30;
      if (taskEl) taskEl.value = rules.taskMilestone ?? 10;

      const hmSel = document.getElementById('hmHouseSelect');
      if (hmSel && cachedHousesConfig.length) {
        const prev = hmSel.value;
        hmSel.innerHTML = cachedHousesConfig.map(h => `<option value="${escHtml(h.name)}">${escHtml(h.name)}</option>`).join('');
        if (prev && cachedHousesConfig.some(h => h.name === prev)) hmSel.value = prev;
      }
      renderHouseCustomizeRows(cachedHousesConfig);
    }

    if (scData) {
      cachedSchoolConfig = scData;
      const setVal = (id, val) => { const el = document.getElementById(id); if (el) el.value = val ?? ''; };
      setVal('scSchoolName', scData.schoolName || 'ABC School');
      setVal('scShortName', scData.shortName || 'CCWS');
      setVal('scTagline', scData.tagline || '');
      setVal('scCustomDomain', scData.customDomain || '');
      setVal('scLogoUrl', scData.logoUrl || '/images/favicon.jpg');
      setVal('scCrestUrl', scData.crestUrl || '/images/ccws_badge.png');
      setVal('scPrimaryColor', scData.primaryColor || '#1B2A3A');
      setVal('scAccentColor', scData.accentColor || '#8B1D2C');
      setVal('scGoldColor', scData.goldColor || '#D4AF37');
      setVal('scActiveTerm', scData.activeTerm || '2026-27-T1');
      setVal('scVenuesInput', Array.isArray(scData.venues) ? scData.venues.join(', ') : '');
    }

    renderSetupChecklist({
      clubsCount: (d.clubs || []).length,
      activeMembers: k.activeMembers || 0,
      housesCount: cachedHousesConfig.length || 4,
      venuesCount: (scData?.venues || []).length || 6
    });

    const rows = d.clubs || [];
    tbody.innerHTML = rows.length ? rows.map(c => {
      const pct = c.tasksTotal ? Math.round((c.tasksDone / c.tasksTotal) * 100) : 0;
      return `
        <tr style="border-top:1px solid #F1F5F9;">
          <td style="padding:13px 16px;">
            <div style="display:flex; align-items:center; gap:9px;">
              <span style="width:10px; height:10px; border-radius:50%; background:${escHtml(c.color || '#1B2A3A')}; flex-shrink:0;"></span>
              <div>
                <div style="font-weight:700; color:#1B2A3A;">${escHtml(c.name || c.clubId)}</div>
                <div style="font-size:0.74rem; color:#64748B;">${escHtml(c.category || '')}${!c.hasSessionThisWeek ? ' · <span style="color:#B45309;font-weight:700;">No attendance this week</span>' : ''}</div>
              </div>
            </div>
          </td>
          <td style="padding:13px 12px; color:#334155; font-weight:600;">${escHtml(c.mentorName || '—')}</td>
          <td style="padding:13px 12px; font-weight:700; color:#1B2A3A;">${c.activeMembers}</td>
          <td style="padding:13px 12px;">
            <div style="font-weight:700; color:#1B2A3A;">${c.tasksDone} / ${c.tasksTotal} (${pct}%)</div>
            <div style="height:5px; width:90px; background:#E2E8F0; border-radius:999px; margin-top:4px; overflow:hidden;">
              <div style="height:100%; width:${pct}%; background:#166534;"></div>
            </div>
          </td>
          <td style="padding:13px 12px; font-weight:600;">${c.attendanceSessions}${c.attendancePct !== null && c.attendancePct !== undefined ? ` <span style="font-size:0.74rem;color:#475569;">(${c.attendancePct}%)</span>` : ''}</td>
          <td style="padding:13px 12px; font-weight:600;">${c.eventsCount}</td>
          <td style="padding:13px 12px;">
            <span style="display:inline-block; padding:2px 9px; border-radius:999px; font-size:0.75rem; font-weight:700; background:${c.pendingJoinRequests > 0 ? '#FEF3C7' : '#F1F5F9'}; color:${c.pendingJoinRequests > 0 ? '#92400E' : '#64748B'};">${c.pendingJoinRequests}</span>
          </td>
          <td style="padding:13px 12px;">
            <span style="display:inline-block; padding:2px 9px; border-radius:999px; font-size:0.75rem; font-weight:700; background:${c.pendingActivities > 0 ? '#FEE2E2' : '#DCFCE7'}; color:${c.pendingActivities > 0 ? '#991B1B' : '#166534'};">${c.pendingActivities}</span>
          </td>
          <td style="padding:13px 12px; font-weight:600;">${c.badgesCount}</td>
        </tr>
      `;
    }).join('') : '<tr><td colspan="9"><div class="empty-state">No club records available.</div></td></tr>';
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="9"><div class="empty-state">${escHtml(err.message)}</div></td></tr>`;
  }
}

async function ensureDossierClubCheckboxes() {
  const wrap = document.getElementById('dossierClubChecks');
  if (!wrap || wrap.children.length > 0) return;
  try {
    const clubs = await apiRequest('/api/clubs', { authScope: 'admin' });
    const list = Array.isArray(clubs) ? clubs : [];
    wrap.innerHTML = list.map(c => `
      <label style="display:inline-flex;align-items:center;gap:5px;padding:4px 10px;border-radius:999px;border:1px solid #CBD5E1;background:#F8FAFC;font-size:0.76rem;font-weight:700;color:#1B2A3A;cursor:pointer;">
        <input type="checkbox" class="dossier-club-cb" value="${escHtml(String(c.clubId || '').toLowerCase())}" checked />
        <span>${escHtml(c.name || c.clubId)}</span>
      </label>
    `).join('');
  } catch {}
}

export async function loadInspectionDossier() {
  const host = document.getElementById('inspectionDossierHost') || document.getElementById('ccInspectionPrint');
  const sealBar = document.getElementById('dossierSealBar');
  const sealHash = document.getElementById('dossierSealHash');
  const sealTime = document.getElementById('dossierSealTime');
  const lockBadge = document.getElementById('dossierLockBadge');
  const verifyWrap = document.getElementById('dossierVerifyLinkWrap');
  const verifyLink = document.getElementById('dossierVerifyLink');
  const signRow = document.getElementById('dossierSignRow');
  if (!host) return;
  if (sealBar) sealBar.style.display = 'none';
  if (signRow) signRow.classList.remove('is-loaded');
  await ensureDossierClubCheckboxes();
  loadDossierSnapshots();

  const acadYear = document.getElementById('dossierAcadYear')?.value.trim() || '2026-27';
  const fromDate = document.getElementById('dossierFromDate')?.value || '';
  const toDate = document.getElementById('dossierToDate')?.value || '';
  const checked = Array.from(document.querySelectorAll('.dossier-club-cb:checked')).map(el => el.value);
  const allCbs = document.querySelectorAll('.dossier-club-cb').length;

  const qs = new URLSearchParams({ academicYear: acadYear });
  if (fromDate) qs.set('fromDate', fromDate);
  if (toDate) qs.set('toDate', toDate);
  if (checked.length && checked.length < allCbs) qs.set('clubs', checked.join(','));

  host.innerHTML = '<div class="loading">Compiling CBSE SARAS Evidence Dossier…</div>';
  try {
    const d = await apiRequest(`/api/admin/inspection-dossier?${qs.toString()}`, {
      authScope: 'admin',
      onUnauthorized: () => { showLoginScreen(); }
    });
    const k = d.kpis || {};
    const clubs = d.clubs || [];
    const comps = (d.competencyDistribution || []).filter(c => c.count > 0);
    const standings = d.houseStandings || [];

    host.innerHTML = `
      <div class="cc-dossier-sheet">
        <div class="cc-dossier-cover">
          <div>
            <div style="font-size:0.74rem;font-weight:800;letter-spacing:0.1em;text-transform:uppercase;color:#8B1D2C;">${escHtml(cachedSchoolConfig?.schoolName || 'ABC School')} &middot; Co-Curricular Directorate</div>
            <h2 style="font-family:var(--font-display, 'Champ', system-ui);font-size:1.65rem;color:#1B2A3A;margin:6px 0 4px;">CBSE Evidence &amp; SARAS Preparation Dossier</h2>
            <div style="font-size:0.86rem;color:#475569;">
              Academic Year: <strong>${escHtml(d.academicYear || acadYear)}</strong>
              ${d.fromDate || d.toDate ? ` &middot; Filter: <strong>${escHtml(d.fromDate || 'Start')} to ${escHtml(d.toDate || 'Present')}</strong>` : ''}
            </div>
          </div>
          <div style="text-align:right;font-size:0.78rem;color:#64748B;">
            <div style="font-weight:800;color:#1B2A3A;">NEP 2020 &amp; PARAKH Verified Pack</div>
            <div>Generated: ${escHtml(new Date(d.generatedAt || Date.now()).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }))}</div>
          </div>
        </div>

        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:10px;margin-bottom:20px;">
          <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:10px;padding:12px;">
            <div style="font-size:0.7rem;font-weight:800;color:#64748B;text-transform:uppercase;">Clubs Audited</div>
            <div style="font-size:1.3rem;font-weight:800;color:#1B2A3A;">${clubs.length}</div>
          </div>
          <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:10px;padding:12px;">
            <div style="font-size:0.7rem;font-weight:800;color:#64748B;text-transform:uppercase;">Active Members</div>
            <div style="font-size:1.3rem;font-weight:800;color:#1B2A3A;">${k.activeMembers ?? 0}</div>
          </div>
          <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:10px;padding:12px;">
            <div style="font-size:0.7rem;font-weight:800;color:#64748B;text-transform:uppercase;">Attendance Rate</div>
            <div style="font-size:1.3rem;font-weight:800;color:#1B2A3A;">${k.overallAttendancePct ?? 0}%</div>
          </div>
          <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:10px;padding:12px;">
            <div style="font-size:0.7rem;font-weight:800;color:#64748B;text-transform:uppercase;">Total SEWA Hours</div>
            <div style="font-size:1.3rem;font-weight:800;color:#1B2A3A;">${k.totalSewaHours ?? 0} hrs</div>
          </div>
        </div>

        <div style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:12px;padding:14px 18px;margin-bottom:20px;">
          <div style="font-size:0.84rem;font-weight:800;color:#1B2A3A;margin-bottom:8px;">Table of Contents &amp; Executive Evidence Index</div>
          <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:6px;font-size:0.8rem;color:#334155;">
            ${clubs.map((c, idx) => `<div><strong>${idx + 1}.</strong> ${escHtml(c.name)} Club &mdash; ${(c.approvedActivities || []).length} activities · ${(c.sessions || []).length} sessions</div>`).join('')}
          </div>
          ${standings.length ? `<div style="margin-top:10px;font-size:0.78rem;color:#475569;"><strong>House Standings:</strong> ${standings.map(s => `${escHtml(s.house)} (${s.points} pts)`).join(' · ')}</div>` : ''}
          ${comps.length ? `<div style="margin-top:4px;font-size:0.78rem;color:#475569;"><strong>PARAKH Competencies Evidenced:</strong> ${comps.map(c => `${escHtml(c.competency)} (${c.count})`).join(', ')}</div>` : ''}
        </div>

        ${clubs.map((c, idx) => `
          <section class="cc-dossier-club-block">
            <div style="display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:10px;border-bottom:1px solid #E2E8F0;padding-bottom:10px;margin-bottom:12px;">
              <div>
                <h3 style="font-size:1.12rem;font-weight:800;color:#1B2A3A;margin:0;">${idx + 1}. ${escHtml(c.name)} Club</h3>
                <div style="font-size:0.78rem;color:#475569;margin-top:2px;">
                  Mentor: <strong>${escHtml(c.mentorName || 'Assigned Mentor')}</strong> &middot;
                  Members: <strong>${c.activeMembers}</strong> &middot;
                  Attendance: <strong>${c.attendancePct !== null && c.attendancePct !== undefined ? `${c.attendancePct}%` : '—'}</strong> &middot;
                  SEWA Logged: <strong>${c.totalSewaHours || 0} hrs</strong>
                </div>
              </div>
            </div>

            <div style="margin-bottom:12px;">
              <div style="font-size:0.8rem;font-weight:800;color:#8B1D2C;text-transform:uppercase;margin-bottom:6px;">Attendance Registers (${(c.sessions || []).length})</div>
              ${(c.sessions || []).length ? `
                <table style="width:100%;border-collapse:collapse;font-size:0.78rem;">
                  <thead>
                    <tr style="background:#F8FAFC;text-align:left;color:#475569;">
                      <th style="padding:6px 8px;border-bottom:1px solid #E2E8F0;">Date</th>
                      <th style="padding:6px 8px;border-bottom:1px solid #E2E8F0;">Session</th>
                      <th style="padding:6px 8px;border-bottom:1px solid #E2E8F0;">Present / Total</th>
                      <th style="padding:6px 8px;border-bottom:1px solid #E2E8F0;">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${c.sessions.map(s => `
                      <tr>
                        <td style="padding:6px 8px;border-bottom:1px solid #F1F5F9;">${escHtml(s.sessionDate)}${s.startTime ? ` ${escHtml(s.startTime)}` : ''}</td>
                        <td style="padding:6px 8px;border-bottom:1px solid #F1F5F9;font-weight:600;color:#1B2A3A;">${escHtml(s.title)}</td>
                        <td style="padding:6px 8px;border-bottom:1px solid #F1F5F9;">${s.presentCount} / ${s.totalRecords} (${s.absentCount} absent${s.lateCount ? `, ${s.lateCount} late` : ''}, ${s.excusedCount} excused)</td>
                        <td style="padding:6px 8px;border-bottom:1px solid #F1F5F9;">${s.submitted ? 'Mentor Certified' : 'Draft'}</td>
                      </tr>
                    `).join('')}
                  </tbody>
                </table>
              ` : '<p style="font-size:0.78rem;color:#64748B;">No attendance sessions recorded in this range.</p>'}
            </div>

            <div style="margin-bottom:12px;">
              <div style="font-size:0.8rem;font-weight:800;color:#8B1D2C;text-transform:uppercase;margin-bottom:6px;">Approved Activity Photographic Evidence (${(c.approvedActivities || []).length})</div>
              ${(c.approvedActivities || []).length ? `
                <div class="cc-dossier-photo-grid">
                  ${c.approvedActivities.map(a => `
                    <div class="cc-dossier-photo-card">
                      ${a.img ? `<img src="${escHtml(a.img)}" alt="${escHtml(a.title)}" loading="lazy" />` : ''}
                      <div style="padding:8px;">
                        <div style="font-size:0.78rem;font-weight:700;color:#1B2A3A;">${escHtml(a.title)}</div>
                        <div style="font-size:0.7rem;color:#64748B;">${escHtml(a.date || '')}${a.sewaHours ? ` · ${a.sewaHours} SEWA hrs` : ''}</div>
                      </div>
                    </div>
                  `).join('')}
                </div>
              ` : '<p style="font-size:0.78rem;color:#64748B;">No approved activities in this date range.</p>'}
            </div>

            ${(c.sewaLogs || []).length ? `
              <div style="margin-bottom:12px;">
                <div style="font-size:0.8rem;font-weight:800;color:#8B1D2C;text-transform:uppercase;margin-bottom:6px;">SEWA Service Hours Log</div>
                <ul style="margin:0;padding-left:18px;font-size:0.78rem;color:#334155;">
                  ${c.sewaLogs.map(l => `<li><strong>${escHtml(l.title)}</strong> (${escHtml(l.kind)}) — ${l.totalHours} total hrs (${l.hoursPerParticipant} hrs × ${l.participants})</li>`).join('')}
                </ul>
              </div>
            ` : ''}

            <div style="margin-top:12px;padding-top:10px;border-top:1px dashed #CBD5E1;display:flex;justify-content:space-between;align-items:flex-end;gap:16px;font-size:0.76rem;color:#475569;">
              <div>${escHtml(c.mentorSignOff?.verificationText || '')}</div>
              <div style="text-align:right;white-space:nowrap;">
                <div style="font-weight:800;color:#1B2A3A;">${escHtml(c.mentorSignOff?.mentorName || c.mentorName)}</div>
                <div>Faculty Mentor Sign-Off</div>
              </div>
            </div>
          </section>
        `).join('')}
      </div>
    `;
    if (d.integrity?.hash && sealBar) {
      if (sealHash) sealHash.textContent = d.integrity.hash;
      if (sealTime) {
        sealTime.textContent = d.integrity.generatedAt
          ? new Date(d.integrity.generatedAt).toLocaleString('en-IN')
          : new Date().toLocaleString('en-IN');
      }
      if (lockBadge) {
        lockBadge.textContent = d.integrity.termLocked ? 'Term-Locked Snapshot' : 'Live Preview (Unlocked)';
        lockBadge.classList.toggle('is-locked', Boolean(d.integrity.termLocked));
      }
      if (verifyWrap) verifyWrap.style.display = 'none';
      sealBar.style.display = 'flex';
    }
    if (signRow) signRow.classList.add('is-loaded');
  } catch (err) {
    if (sealBar) sealBar.style.display = 'none';
    if (signRow) signRow.classList.remove('is-loaded');
    host.innerHTML = `<div class="empty-state"><p>${escHtml(err.message)}</p></div>`;
  }
}

export async function loadDossierSnapshots() {
  const box = document.getElementById('dossierSnapshotsList');
  if (!box) return;
  try {
    const res = await apiRequest('/api/admin/inspection-dossier/snapshots', { authScope: 'admin' });
    const list = res?.snapshots || [];
    if (!list.length) {
      box.textContent = 'No locked snapshots yet. Click "Lock Term Snapshot" above to archive a tamper-evident binder.';
      return;
    }
    box.innerHTML = list.map(s => `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;padding:8px 0;border-bottom:1px solid var(--line);">
        <div>
          <strong style="color:var(--ink);">${escHtml(s.termLabel || s.academicYear)}</strong>
          <span style="margin-left:6px;font-size:0.74rem;color:var(--muted);">${escHtml(new Date(s.lockedAt).toLocaleString('en-IN'))}</span>
          <div style="font-size:0.72rem;font-family:monospace;color:var(--muted);word-break:break-all;">SHA-256: ${escHtml(s.integrityHash)}</div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button type="button" class="btn" style="font-size:0.74rem;padding:5px 10px;" data-view-snap="${escHtml(s.id)}">View / Print</button>
          <a href="/api/public/verify-dossier/${encodeURIComponent(s.integrityHash)}" target="_blank" rel="noopener noreferrer" class="btn" style="font-size:0.74rem;padding:5px 10px;">Verify Hash ↗</a>
        </div>
      </div>
    `).join('');
    box.querySelectorAll('[data-view-snap]').forEach(btn => {
      btn.addEventListener('click', () => viewLockedSnapshot(btn.dataset.viewSnap));
    });
  } catch (err) {
    box.textContent = err.message || 'Could not load snapshots.';
  }
}

export async function viewLockedSnapshot(snapshotId) {
  const host = document.getElementById('inspectionDossierHost');
  const sealBar = document.getElementById('dossierSealBar');
  const sealHash = document.getElementById('dossierSealHash');
  const sealTime = document.getElementById('dossierSealTime');
  const lockBadge = document.getElementById('dossierLockBadge');
  const verifyWrap = document.getElementById('dossierVerifyLinkWrap');
  const verifyLink = document.getElementById('dossierVerifyLink');
  const signRow = document.getElementById('dossierSignRow');
  if (!host || !snapshotId) return;
  try {
    const res = await apiRequest(`/api/admin/inspection-dossier/snapshots/${encodeURIComponent(snapshotId)}`, { authScope: 'admin' });
    const snap = res?.snapshot;
    const p = snap?.payload || {};
    const clubs = p.clubs || [];
    host.innerHTML = `
      <div class="cc-dossier-sheet">
        <div class="cc-dossier-cover">
          <div>
            <div style="font-size:0.74rem;font-weight:800;letter-spacing:0.1em;text-transform:uppercase;color:#8B1D2C;">${escHtml(snap.schoolName || 'School')} · Archived Snapshot</div>
            <h2 style="font-size:1.55rem;color:#1B2A3A;margin:6px 0 4px;">${escHtml(snap.termLabel || snap.academicYear)}</h2>
            <div style="font-size:0.84rem;color:#475569;">Academic Year: <strong>${escHtml(snap.academicYear)}</strong> · Locked ${escHtml(new Date(snap.lockedAt).toLocaleString('en-IN'))}</div>
          </div>
        </div>
        ${clubs.map((c, idx) => `
          <section class="cc-dossier-club-block">
            <div style="display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:10px;border-bottom:1px solid #E2E8F0;padding-bottom:10px;margin-bottom:12px;">
              <div>
                <h3 style="margin:0;font-size:1.08rem;color:#1B2A3A;">${idx + 1}. ${escHtml(c.name)} Club</h3>
                <div style="font-size:0.78rem;color:#475569;margin-top:2px;">Mentor: <strong>${escHtml(c.mentorName || '—')}</strong> · Members: <strong>${c.activeMembers ?? 0}</strong> · Attendance: <strong>${c.attendancePct !== null && c.attendancePct !== undefined ? `${c.attendancePct}%` : '—'}</strong> · SEWA Logged: <strong>${c.totalSewaHours || 0} hrs</strong></div>
              </div>
            </div>
            <div style="margin-bottom:12px;">
              <div style="font-size:0.78rem;font-weight:800;color:#8B1D2C;text-transform:uppercase;margin-bottom:6px;">Attendance Registers (${(c.sessions || []).length})</div>
              ${(c.sessions || []).length ? `
                <table style="width:100%;border-collapse:collapse;font-size:0.78rem;">
                  <thead><tr style="background:#F8FAFC;text-align:left;color:#475569;"><th style="padding:6px 8px;border-bottom:1px solid #E2E8F0;">Date</th><th style="padding:6px 8px;border-bottom:1px solid #E2E8F0;">Session</th><th style="padding:6px 8px;border-bottom:1px solid #E2E8F0;">Present / Total</th><th style="padding:6px 8px;border-bottom:1px solid #E2E8F0;">Status</th></tr></thead>
                  <tbody>${c.sessions.map(s => `<tr><td style="padding:6px 8px;border-bottom:1px solid #F1F5F9;">${escHtml(s.sessionDate)}${s.startTime ? ` ${escHtml(s.startTime)}` : ''}</td><td style="padding:6px 8px;border-bottom:1px solid #F1F5F9;font-weight:600;color:#1B2A3A;">${escHtml(s.title)}</td><td style="padding:6px 8px;border-bottom:1px solid #F1F5F9;">${s.presentCount ?? 0} / ${s.totalRecords ?? 0} (${s.absentCount ?? 0} absent${s.lateCount ? `, ${s.lateCount} late` : ''}, ${s.excusedCount ?? 0} excused)</td><td style="padding:6px 8px;border-bottom:1px solid #F1F5F9;">${s.submitted ? 'Mentor Certified' : 'Draft'}</td></tr>`).join('')}</tbody>
                </table>
              ` : '<p style="font-size:0.78rem;color:#64748B;">No attendance sessions recorded.</p>'}
            </div>
            <div style="margin-bottom:12px;">
              <div style="font-size:0.78rem;font-weight:800;color:#8B1D2C;text-transform:uppercase;margin-bottom:6px;">Approved Activity Photographic Evidence (${(c.approvedActivities || []).length})</div>
              ${(c.approvedActivities || []).length ? `<div class="cc-dossier-photo-grid">${c.approvedActivities.map(a => `<div class="cc-dossier-photo-card">${a.img ? `<img src="${escHtml(a.img)}" alt="${escHtml(a.title)}" loading="lazy" />` : ''}<div style="padding:8px;"><div style="font-size:0.78rem;font-weight:700;color:#1B2A3A;">${escHtml(a.title)}</div><div style="font-size:0.7rem;color:#64748B;">${escHtml(a.date || '')}${a.sewaHours ? ` · ${a.sewaHours} hrs` : ''}</div></div></div>`).join('')}</div>` : '<p style="font-size:0.78rem;color:#64748B;">No approved activities in this range.</p>'}
            </div>
            ${(c.sewaLogs || []).length ? `<div style="margin-bottom:12px;"><div style="font-size:0.78rem;font-weight:800;color:#8B1D2C;text-transform:uppercase;margin-bottom:6px;">Service Hours Log</div><ul style="margin:0;padding-left:18px;font-size:0.78rem;color:#334155;">${c.sewaLogs.map(l => `<li><strong>${escHtml(l.title)}</strong> (${escHtml(l.kind)}) — ${l.totalHours} total hrs (${l.participants} participants)</li>`).join('')}</ul></div>` : ''}
            <div style="margin-top:10px;padding-top:8px;border-top:1px dashed #CBD5E1;display:flex;justify-content:space-between;gap:16px;font-size:0.75rem;color:#475569;"><div>${escHtml(c.mentorSignOff?.verificationText || '')}</div><div style="text-align:right;white-space:nowrap;"><div style="font-weight:800;color:#1B2A3A;">${escHtml(c.mentorSignOff?.mentorName || c.mentorName)}</div><div>Faculty Mentor Sign-Off</div></div></div>
          </section>
        `).join('')}
      </div>
    `;
    if (sealHash) sealHash.textContent = snap.integrityHash;
    if (sealTime) sealTime.textContent = new Date(snap.lockedAt).toLocaleString('en-IN');
    if (lockBadge) { lockBadge.textContent = 'Term-Locked Snapshot'; lockBadge.classList.add('is-locked'); }
    if (verifyWrap && verifyLink) {
      const url = `/api/public/verify-dossier/${snap.integrityHash}`;
      verifyLink.href = url; verifyLink.textContent = url; verifyWrap.style.display = 'block';
    }
    if (sealBar) sealBar.style.display = 'flex';
    if (signRow) signRow.classList.add('is-loaded');
    host.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    showToast({ title: 'Could not open snapshot', subtitle: err.message, isError: true });
  }
}

export async function lockInspectionDossier() {
  const btn = document.getElementById('lockDossierBtn');
  const lockBadge = document.getElementById('dossierLockBadge');
  const sealHash = document.getElementById('dossierSealHash');
  const sealTime = document.getElementById('dossierSealTime');
  const sealBar = document.getElementById('dossierSealBar');
  const verifyWrap = document.getElementById('dossierVerifyLinkWrap');
  const verifyLink = document.getElementById('dossierVerifyLink');
  const acadYear = document.getElementById('dossierAcadYear')?.value.trim() || '2026-27';
  const termLabel = document.getElementById('dossierTermLabel')?.value.trim() || `${acadYear} Locked Binder`;
  const fromDate = document.getElementById('dossierFromDate')?.value || '';
  const toDate = document.getElementById('dossierToDate')?.value || '';
  const allClubCbs = document.querySelectorAll('.dossier-club-cb');
  const clubs = Array.from(document.querySelectorAll('.dossier-club-cb:checked')).map(el => el.value);
  if (allClubCbs.length > 0 && clubs.length === 0) {
    showToast({ title: 'Select at least one club', subtitle: 'Check one or more clubs before locking a term snapshot.', isError: true });
    return;
  }

  if (btn) btn.disabled = true;
  try {
    const res = await apiRequest('/api/admin/inspection-dossier/lock', {
      authScope: 'admin',
      method: 'POST',
      body: { academicYear: acadYear, termLabel, fromDate, toDate, clubs }
    });
    const hash = res?.integrity?.hash || '';
    if (sealHash && hash) sealHash.textContent = hash;
    if (sealTime && res?.integrity?.lockedAt) sealTime.textContent = new Date(res.integrity.lockedAt).toLocaleString('en-IN');
    if (lockBadge) {
      lockBadge.textContent = 'Term-Locked Snapshot';
      lockBadge.classList.add('is-locked');
    }
    if (verifyWrap && verifyLink && res?.integrity?.verifyUrl) {
      verifyLink.href = res.integrity.verifyUrl;
      verifyLink.textContent = res.integrity.verifyUrl;
      verifyWrap.style.display = 'block';
    }
    if (sealBar) sealBar.style.display = 'flex';
    showToast({ title: 'Term snapshot locked', subtitle: `Saved immutable binder (${hash.slice(0, 12)}…).` });
    await loadDossierSnapshots();
  } catch (err) {
    console.error('lockInspectionDossier failed:', err);
    showToast({ title: 'Could not lock snapshot', subtitle: err.message, isError: true });
  } finally {
    if (btn) btn.disabled = false;
  }
}

document.getElementById('lockDossierBtn')?.addEventListener('click', () => {
  lockInspectionDossier();
});

export function printInspectionDossier() {
  const host = document.getElementById('inspectionDossierHost');
  if (host && host.innerText.includes('Click Refresh')) {
    loadInspectionDossier().then(() => {
      document.body.classList.add('cc-printing-dossier');
      window.print();
      setTimeout(() => document.body.classList.remove('cc-printing-dossier'), 1200);
    });
    return;
  }
  document.body.classList.add('cc-printing-dossier');
  const cleanup = () => document.body.classList.remove('cc-printing-dossier');
  if ('onafterprint' in window) window.addEventListener('afterprint', cleanup, { once: true });
  window.print();
  setTimeout(cleanup, 1500);
}

export async function askAdminAiPreset(text) {
  const input = document.getElementById('adminAiInput') || document.getElementById('adminAiQuestion');
  if (input) input.value = text;
  await submitAdminAiQuestion(text);
}

async function submitAdminAiQuestion(questionText) {
  const box = document.getElementById('adminAiResult') || document.getElementById('adminAiAnswerBox');
  const btn = document.getElementById('adminAiBtn') || document.getElementById('adminAiAskBtn');
  if (!box) return;
  const question = String(questionText || (document.getElementById('adminAiInput') || document.getElementById('adminAiQuestion'))?.value || '').trim();
  if (!question) return;
  box.style.display = 'block';

  if (btn) { btn.disabled = true; btn.textContent = 'Analyzing…'; }
  box.innerHTML = '<span style="color:#64748B;">Querying school telemetry &amp; generating grounded summary…</span>';
  try {
    const d = await apiRequest('/api/admin/ai-insights', {
      authScope: 'admin',
      method: 'POST',
      body: { question }
    });
    const hl = Array.isArray(d.highlights) && d.highlights.length
      ? `<div style="margin-top:10px;"><strong style="color:#1B2A3A;font-size:0.76rem;text-transform:uppercase;">Key Highlights</strong><ul style="margin:4px 0 0;padding-left:18px;">${d.highlights.map(x => `<li>${escHtml(x)}</li>`).join('')}</ul></div>`
      : '';
    const rk = Array.isArray(d.risks) && d.risks.length
      ? `<div style="margin-top:8px;"><strong style="color:#8B1D2C;font-size:0.76rem;text-transform:uppercase;">Attention &amp; Risks</strong><ul style="margin:4px 0 0;padding-left:18px;">${d.risks.map(x => `<li>${escHtml(x)}</li>`).join('')}</ul></div>`
      : '';
    box.innerHTML = `
      <div style="color:#0F172A;font-size:0.86rem;line-height:1.6;">${escHtml(d.answer || '')}</div>
      ${hl}${rk}
      <div style="margin-top:10px;font-size:0.72rem;color:#64748B;">Source: ${escHtml(d.source || 'telemetry')} (${escHtml(d.modelUsed || 'verified-snapshot')})</div>
    `;
  } catch (err) {
    box.innerHTML = `<span style="color:#991B1B;font-weight:600;">${escHtml(err.message)}</span>`;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Ask Insights'; }
  }
}

async function loadAll() {
  const list = document.getElementById('pendingList');
  try {
    const pending = await apiRequest('/api/admin/pending', {
      authScope: 'admin',
      onUnauthorized: () => { location.reload(); }
    });

    const dynamicClubs = await apiRequest('/api/admin/clubs', { authScope: 'admin' }).catch(() => null);
    const clubs = Array.isArray(dynamicClubs) && dynamicClubs.length
      ? Array.from(new Set(dynamicClubs.map(c => String(c.clubId || '').toLowerCase()).filter(Boolean)))
      : ['teded', 'robotics', 'cookery', 'theatre', 'eco', 'technocrates', 'literary'];
    const approvedAll = (await Promise.all(
      clubs.map(c => apiRequest(`/api/activities/${encodeURIComponent(c)}`, { authScope: 'admin' }).catch(() => []))
    )).flat();

    const combined = new Map();
    for (const a of approvedAll) {
      combined.set(a.id, { ...a, _status: a.deleteRequested ? 'delete_requested' : 'approved' });
    }
    for (const a of (Array.isArray(pending) ? pending : [])) {
      if (a.deleteRequested) {
        combined.set(a.id, { ...a, _status: 'delete_requested' });
      } else if (!a.approved) {
        combined.set(a.id, { ...a, _status: 'pending' });
      }
    }

    allActivities = Array.from(combined.values()).sort((a, b) => new Date(b.uploadedAt || 0) - new Date(a.uploadedAt || 0));

    const pendingCount = allActivities.filter(a => a._status === 'pending' || a.deleteRequested).length;
    const badge = document.getElementById('pendingCount');
    if (badge) {
      if (pendingCount > 0) { badge.textContent = pendingCount; badge.style.display = 'inline'; }
      else { badge.style.display = 'none'; }
    }

    renderList();
    // Pre-fetch pending badge counts for Bookings & Safeguarding queues
    loadAdminBookings().catch(() => {});
    loadAdminModeration().catch(() => {});
  } catch {
    if (list) list.innerHTML = '<div class="loading">Could not load data. Is the server running?</div>';
  }
}

function renderList() {
  const list = document.getElementById('pendingList');
  if (!list) return;
  const items = currentTab === 'pending'
    ? allActivities.filter(a => a._status === 'pending' || a.deleteRequested || a._status === 'delete_requested')
    : allActivities;

  if (!items.length) {
    list.innerHTML = `
      <div class="empty-state">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
          <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/>
        </svg>
        <p>${currentTab === 'pending' ? "No pending requests — you're all caught up! ✓" : 'No uploads yet.'}</p>
      </div>`;
    return;
  }

  list.innerHTML = items.map((a, aIdx) => {
    const isDeleteRequested = a.deleteRequested || a._status === 'delete_requested';
    let actionsHtml = '';

    if (isDeleteRequested) {
      actionsHtml = `
        <div class="card-actions" style="margin-top:10px;">
          <button class="reject-btn" id="approve-del-${escHtml(a.id)}" onclick="doReject('${escHtml(a.id)}', true)" style="background:#dc2626; color:#fff; border:none; padding:8px 14px; font-weight:600; border-radius:6px; cursor:pointer;">✓ Approve Removal</button>
          <button class="approve-btn" id="cancel-del-${escHtml(a.id)}" onclick="doCancelDelete('${escHtml(a.id)}')" style="background:#e5e7eb; color:#374151; border:none; padding:8px 14px; font-weight:600; border-radius:6px; cursor:pointer;">✕ Keep Activity</button>
        </div>`;
    } else if (a._status === 'pending' || !a.approved) {
      actionsHtml = `
        <div class="card-actions">
          <button class="approve-btn" id="approve-${escHtml(a.id)}" onclick="doApprove('${escHtml(a.id)}')">✓ Approve</button>
          <button class="reject-btn"  id="reject-${escHtml(a.id)}"  onclick="doReject('${escHtml(a.id)}', false)">✕ Reject</button>
        </div>`;
    } else {
      actionsHtml = `
        <div class="card-actions" style="display:flex; justify-content:space-between; align-items:center; margin-top:8px;">
          <span class="status-pill approved">✓ Approved${a.approvedAt ? '  ' + new Date(a.approvedAt).toLocaleDateString() : ''}</span>
          <button class="reject-btn" id="reject-${escHtml(a.id)}" onclick="doReject('${escHtml(a.id)}', true)" style="background:#fee2e2; color:#dc2626; border:1px solid #fca5a5; padding:6px 12px; font-size:12px; font-weight:600;">🗑 Remove Activity</button>
        </div>`;
    }

    const imagesArr = (a.images && a.images.length) ? a.images : [a.img];
    const photoCountBadge = (imagesArr.length > 1)
      ? `<span class="card-tag" style="background:#e0e7ff; color:#3730a3; font-weight:700;">🖼️ ${imagesArr.length} Photos</span>`
      : '';

    const thumbHtml = imagesArr.length > 1
      ? `<div style="display:flex; flex-direction:column; gap:4px; flex-shrink:0;">${imagesArr.map((url, i) => `<img class="card-thumb admin-act-img-${aIdx}" data-act-idx="${aIdx}" data-img-idx="${i}" src="${escHtml(url)}" style="width:96px; height:30px; object-fit:cover; border-radius:6px; cursor:zoom-in;" title="Click to enlarge">`).join('')}</div>`
      : `<img class="card-thumb admin-act-img-${aIdx}" data-act-idx="${aIdx}" data-img-idx="0" src="${escHtml(a.img)}" alt="${escHtml(a.title)}" style="cursor:zoom-in;" title="Click to enlarge" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">`;

    return `
      <div class="pending-card ${escHtml(a._status)}" id="card-${escHtml(a.id)}">
        ${thumbHtml}
        <div class="card-thumb-ph" style="display:none">
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
        </div>
        <div class="card-body">
          <div class="card-top">
            <div class="card-title">${escHtml(a.title)}</div>
            <span class="card-club">${escHtml(a.clubId)}</span>
            <span class="card-tag" ${isDeleteRequested ? 'style="background:#fee2e2; color:#dc2626; font-weight:700;"' : ''}>${isDeleteRequested ? '⚠️ Removal Requested' : escHtml(a.tag)}</span>
            ${photoCountBadge}
          </div>
          <div class="card-meta">${escHtml(a.date || '')}  ·  Uploaded ${new Date(a.uploadedAt || Date.now()).toLocaleString()}</div>
          <div class="card-desc">${a.desc ? escHtml(a.desc) : '<em style="opacity:.5">No description</em>'}</div>
          ${actionsHtml}
        </div>
      </div>`;
  }).join('');

  items.forEach((a, aIdx) => {
    const imagesArr = (a.images && a.images.length) ? a.images : [a.img];
    list.querySelectorAll(`.admin-act-img-${aIdx}`).forEach(imgEl => {
      imgEl.onclick = () => {
        const startIdx = parseInt(imgEl.getAttribute('data-img-idx') || '0', 10);
        const fullList = imagesArr.map(url => ({
          img: `${url}`,
          title: `[${(a.clubId || '').toUpperCase()}] ${a.title}`
        }));
        openPortalLightbox(fullList, startIdx);
      };
    });
  });
}

export async function doApprove(id) {
  const appBtn = document.getElementById(`approve-${id}`);
  const rejBtn = document.getElementById(`reject-${id}`);
  if (appBtn) appBtn.disabled = true;
  if (rejBtn) rejBtn.disabled = true;
  if (appBtn) appBtn.textContent = 'Approving…';
  try {
    const act = allActivities.find(a => a.id === id);
    await apiRequest(`/api/admin/approve/${encodeURIComponent(id)}`, {
      authScope: 'admin',
      method: 'POST',
      body: { activity: act }
    });
    if (act) { act._status = 'approved'; act.approvedAt = new Date().toISOString(); act.approved = true; }
    const pendingCount = allActivities.filter(a => (a._status === 'pending' || a.deleteRequested) && a._status !== 'approved').length;
    const badge = document.getElementById('pendingCount');
    if (badge) {
      if (pendingCount > 0) { badge.textContent = pendingCount; badge.style.display = 'inline'; }
      else { badge.style.display = 'none'; }
    }
    renderList();
  } catch (ex) {
    showToast({ title: 'Approve failed', subtitle: ex.message, isError: true });
    if (appBtn) appBtn.disabled = false;
    if (rejBtn) rejBtn.disabled = false;
    if (appBtn) appBtn.textContent = '✓ Approve';
  }
}

export async function doReject(id, isApproved = false) {
  const msg = isApproved
    ? 'Approve removal and permanently delete this activity from the website?'
    : 'Reject and permanently delete this upload?';
  if (!(await openConfirmModal({ title: 'Confirm Action', message: msg, confirmLabel: 'Proceed' }))) return;
  const appBtn = document.getElementById(`approve-${id}`);
  const rejBtn = document.getElementById(`reject-${id}`);
  if (appBtn) appBtn.disabled = true;
  if (rejBtn) { rejBtn.disabled = true; rejBtn.textContent = 'Removing…'; }
  try {
    await apiRequest(`/api/admin/reject/${encodeURIComponent(id)}`, {
      authScope: 'admin',
      method: 'DELETE'
    });
    allActivities = allActivities.filter(a => a.id !== id);
    const pendingCount = allActivities.filter(a => (a._status === 'pending' || a.deleteRequested) && a._status !== 'approved').length;
    const badge = document.getElementById('pendingCount');
    if (badge) {
      if (pendingCount > 0) { badge.textContent = pendingCount; badge.style.display = 'inline'; }
      else { badge.style.display = 'none'; }
    }
    renderList();
  } catch (ex) {
    showToast({ title: 'Action failed', subtitle: ex.message, isError: true });
    if (appBtn) appBtn.disabled = false;
    if (rejBtn) { rejBtn.disabled = false; rejBtn.textContent = isApproved ? '✓ Approve Removal' : '✕ Reject'; }
  }
}

export async function doCancelDelete(id) {
  if (!(await openConfirmModal({ title: 'Keep Activity Live', message: "Reject teacher's removal request and keep this activity live on the site?", confirmLabel: 'Keep Live' }))) return;
  const cancelBtn = document.getElementById(`cancel-del-${id}`);
  const appDelBtn = document.getElementById(`approve-del-${id}`);
  if (cancelBtn) cancelBtn.disabled = true;
  if (appDelBtn) appDelBtn.disabled = true;
  try {
    await apiRequest(`/api/admin/cancel-delete/${encodeURIComponent(id)}`, {
      authScope: 'admin',
      method: 'POST'
    });
    const act = allActivities.find(a => a.id === id);
    if (act) {
      act.deleteRequested = false;
      act._status = 'approved';
    }
    const pendingCount = allActivities.filter(a => (a._status === 'pending' || a.deleteRequested) && a._status !== 'approved').length;
    const badge = document.getElementById('pendingCount');
    if (badge) {
      if (pendingCount > 0) { badge.textContent = pendingCount; badge.style.display = 'inline'; }
      else { badge.style.display = 'none'; }
    }
    renderList();
  } catch (ex) {
    showToast({ title: 'Action failed', subtitle: ex.message, isError: true });
    if (cancelBtn) cancelBtn.disabled = false;
    if (appDelBtn) appDelBtn.disabled = false;
  }
}

async function loadAdminClubs() {
  const grid = document.getElementById('clubsGrid');
  if (grid) grid.innerHTML = '<div class="loading">Loading clubs data…</div>';

  try {
    adminClubsList = await apiRequest('/api/admin/clubs', {
      authScope: 'admin',
      onUnauthorized: () => { location.reload(); }
    });

    const countBadge = document.getElementById('clubsCount');
    if (countBadge) {
      countBadge.textContent = adminClubsList.length;
      countBadge.style.display = 'inline';
    }

    const totalBadge = document.getElementById('clubsTotalBadge');
    if (totalBadge) totalBadge.textContent = `${adminClubsList.length} Club${adminClubsList.length !== 1 ? 's' : ''} on Website`;

    renderAdminClubsGrid(adminClubsList);
  } catch (err) {
    if (grid) grid.innerHTML = `<div class="empty-state"><p style="color:#dc2626">Failed to load clubs: ${escHtml(err.message)}</p></div>`;
  }
}

export function filterClubsList() {
  const q = (document.getElementById('clubSearchInput')?.value || '').toLowerCase().trim();
  if (!q) {
    renderAdminClubsGrid(adminClubsList);
    return;
  }
  const filtered = adminClubsList.filter(c =>
    (c.name || '').toLowerCase().includes(q) ||
    (c.clubId || '').toLowerCase().includes(q) ||
    (c.category || '').toLowerCase().includes(q) ||
    (c.mentorName || '').toLowerCase().includes(q) ||
    (c.desc || '').toLowerCase().includes(q)
  );
  renderAdminClubsGrid(filtered);
}

function renderAdminClubsGrid(list) {
  const grid = document.getElementById('clubsGrid');
  if (!grid) return;

  if (!list || !list.length) {
    grid.innerHTML = `
      <div class="empty-state" style="grid-column: 1 / -1;">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="12" cy="12" r="10"/><line x1="8" y1="12" x2="16" y2="12"/></svg>
        <p>No clubs found. Click "Add New Club" above to create one!</p>
      </div>`;
    return;
  }

  grid.innerHTML = list.map(club => {
    const color = club.color || '#1B2A3A';
    const initial = (club.name || 'C').charAt(0).toUpperCase();
    const hasJoinLink = !!(club.joinLink && club.joinLink.trim());
    const joinLinkHref = hasJoinLink ? club.joinLink.trim() : '#';

    return `
      <div class="club-card" id="club-card-${escHtml(club.clubId)}">
        <div class="club-card-strip" style="background:${escHtml(color)};"></div>
        <div>
          <div class="club-card-head">
            <div class="club-card-avatar" style="background:${escHtml(color)}18; color:${escHtml(color)};">${escHtml(initial)}</div>
            <div class="club-card-head-info">
              <div class="club-card-title" title="${escHtml(club.name)}">${escHtml(club.name)}</div>
              <div class="club-card-tags">
                <span class="club-card-tag" style="background:${escHtml(color)}20; color:${escHtml(color)};">${escHtml(club.category || 'General')}</span>
                <span class="club-card-id-tag">${escHtml(club.clubId)}</span>
              </div>
            </div>
          </div>
          <div class="club-card-desc">${club.desc ? escHtml(club.desc) : '<em>No description provided</em>'}</div>
          <div class="club-card-meta-list">
            <div class="club-meta-item">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
              <div><strong>Mentor:</strong> ${club.mentorName ? escHtml(club.mentorName) : '<em style="opacity:.6">Unassigned</em>'}</div>
            </div>
            <div class="club-meta-item">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
              <div><strong>Schedule:</strong> ${club.timings || club.day ? escHtml(club.timings || club.day) : '<em style="opacity:.6">Flexible</em>'}</div>
            </div>
            <div class="club-meta-item">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 10v6M2 10l10-5 10 5-10 5z"/><path d="M6 12v5c3 3 9 3 12 0v-5"/></svg>
              <div><strong>Grades:</strong> ${club.grades ? escHtml(club.grades) : '<em style="opacity:.6">All grades</em>'}</div>
            </div>
            <div class="club-meta-item" style="margin-top:4px;">
              <a href="${escHtml(joinLinkHref)}" target="_blank" rel="noopener" class="club-meta-join ${hasJoinLink ? '' : 'missing'}" title="${escHtml(hasJoinLink ? club.joinLink : 'No join link set')}">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
                <span>${hasJoinLink ? 'Join Link: ' + escHtml(club.joinLink.length > 32 ? club.joinLink.slice(0, 32) + '…' : club.joinLink) : '⚠️ No Join Link configured'}</span>
              </a>
            </div>
          </div>
        </div>
        <div class="club-card-footer">
          <button class="btn-edit-club" data-edit-club="${escHtml(club.clubId)}">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
            Edit Details
          </button>
          <button class="btn-del-club" data-del-club="${escHtml(club.clubId)}" data-del-name="${escHtml(club.name)}" title="Delete club from website">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>
          </button>
        </div>
      </div>
    `;
  }).join('');
  grid.querySelectorAll('[data-edit-club]').forEach(btn => {
    btn.addEventListener('click', () => openEditClubModal(btn.dataset.editClub));
  });
  grid.querySelectorAll('[data-del-club]').forEach(btn => {
    btn.addEventListener('click', () => deleteClub(btn.dataset.delClub, btn.dataset.delName));
  });
}

export function autoSyncClubSlugFromName(val) {
  if (editingClubId || window.__clubSlugManual) return;
  const slug = String(val || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const idEl = document.getElementById('fClubId');
  if (idEl) idEl.value = slug;
}

export function openAddClubModal() {
  editingClubId = null;
  window.__clubSlugManual = false;
  document.getElementById('modalClubHeading').textContent = 'Add New Club';
  document.getElementById('modalClubSub').textContent = 'Fill in the details for the new club. It will appear across the entire site immediately.';

  const idInput = document.getElementById('fClubId');
  idInput.value = '';
  idInput.disabled = false;
  document.getElementById('fClubName').value = '';
  document.getElementById('fCategory').value = 'Technology';
  document.getElementById('fColorPicker').value = '#1B2A3A';
  document.getElementById('fColor').value = '#1B2A3A';
  document.getElementById('fMentorName').value = '';
  document.getElementById('fTimings').value = 'Every Monday/Tuesday, 2 – 2:50 PM';
  document.getElementById('fGrades').value = 'VI to X';
  document.getElementById('fJoinLink').value = '';
  document.getElementById('fDesc').value = '';
  document.getElementById('fLink').value = '';
  document.getElementById('fImg').value = '';
  const fImgPrev = document.getElementById('fImgPreview');
  if (fImgPrev) fImgPrev.src = globalThis.__ccSchoolBranding?.logoUrl || '/images/favicon.jpg';
  document.getElementById('fOrder').value = String(adminClubsList.length + 1);
  document.getElementById('fActive').value = 'true';
  document.getElementById('fPassword').value = '';
  document.getElementById('fPassword').placeholder = 'Leave blank to auto-generate strong password';
  populateClubPageContentEditor({});
  document.getElementById('fPageContentDetails')?.removeAttribute('open');

  document.getElementById('modalError')?.classList.remove('show');
  document.getElementById('clubEditModal')?.classList.add('open');
}

export function openEditClubModal(clubId) {
  const club = adminClubsList.find(c => (c.clubId || '').toLowerCase() === clubId.toLowerCase());
  if (!club) return;

  editingClubId = club.clubId;
  document.getElementById('modalClubHeading').textContent = `Edit — ${club.name}`;
  document.getElementById('modalClubSub').textContent = 'Update any club information, schedule, mentor, and join button link.';

  const idInput = document.getElementById('fClubId');
  idInput.value = club.clubId;
  idInput.disabled = true;

  document.getElementById('fClubName').value = club.name || '';
  document.getElementById('fCategory').value = club.category || 'General';
  const col = club.color || '#1B2A3A';
  document.getElementById('fColorPicker').value = col;
  document.getElementById('fColor').value = col;
  document.getElementById('fMentorName').value = club.mentorName || '';
  document.getElementById('fTimings').value = club.timings || club.day || '';
  document.getElementById('fGrades').value = club.grades || '';
  document.getElementById('fJoinLink').value = club.joinLink || '';
  document.getElementById('fDesc').value = club.desc || '';
  document.getElementById('fLink').value = club.link || '';
  document.getElementById('fImg').value = club.img || '';
  const fImgPrev = document.getElementById('fImgPreview');
  if (fImgPrev) fImgPrev.src = club.img || globalThis.__ccSchoolBranding?.logoUrl || '/images/favicon.jpg';
  document.getElementById('fOrder').value = String(club.order ?? 0);
  document.getElementById('fActive').value = club.active === false ? 'false' : 'true';
  document.getElementById('fPassword').value = '';
  populateClubPageContentEditor(club.pageContent || {});
  const hasCustom = Boolean(club.pageContent?.steps?.length || club.pageContent?.bestFor?.length);
  const det = document.getElementById('fPageContentDetails');
  if (det) det.open = hasCustom;

  document.getElementById('modalError')?.classList.remove('show');
  document.getElementById('clubEditModal')?.classList.add('open');
}

export function closeClubModal() {
  document.getElementById('clubEditModal')?.classList.remove('open');
  editingClubId = null;
}

function populateClubPageContentEditor(pc = {}) {
  const defaultDiagrams = ['bulb', 'circuit', 'salon', 'stage'];
  const steps = Array.isArray(pc?.steps) ? pc.steps : [];
  document.querySelectorAll('#fStepsEditor [data-step-row]').forEach((row, i) => {
    const s = steps[i] || {};
    const t = row.querySelector('.f-step-title');
    const n = row.querySelector('.f-step-note');
    const d = row.querySelector('.f-step-diagram');
    if (t) t.value = s.title || '';
    if (n) n.value = s.note || '';
    if (d) d.value = s.diagram || defaultDiagrams[i % 4];
  });
  const bestFor = Array.isArray(pc?.bestFor) ? pc.bestFor : [];
  document.querySelectorAll('#fBestForEditor [data-best-row]').forEach((row, i) => {
    const r = bestFor[i] || {};
    const t = row.querySelector('.f-best-title');
    const d = row.querySelector('.f-best-desc');
    if (t) t.value = r.title || '';
    if (d) d.value = r.desc || '';
  });
}

function readClubPageContentEditor() {
  const steps = Array.from(document.querySelectorAll('#fStepsEditor [data-step-row]'))
    .map((row, i) => ({
      label: `0${i + 1}`,
      title: row.querySelector('.f-step-title')?.value.trim() || '',
      note: row.querySelector('.f-step-note')?.value.trim() || '',
      diagram: row.querySelector('.f-step-diagram')?.value || 'bulb'
    }))
    .filter(s => s.title);
  const bestFor = Array.from(document.querySelectorAll('#fBestForEditor [data-best-row]'))
    .map(row => ({
      title: row.querySelector('.f-best-title')?.value.trim() || '',
      desc: row.querySelector('.f-best-desc')?.value.trim() || ''
    }))
    .filter(r => r.title);
  return { steps, bestFor };
}

export async function handleSaveClub(event) {
  event.preventDefault();
  const saveBtn = document.getElementById('btnModalSave');
  const errBox = document.getElementById('modalError');
  const errText = document.getElementById('modalErrorText');

  errBox?.classList.remove('show');
  if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving…'; }

  const isEdit = !!editingClubId;
  const clubId = isEdit ? editingClubId : document.getElementById('fClubId').value.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const name = document.getElementById('fClubName').value.trim();
  const category = document.getElementById('fCategory').value;
  const color = document.getElementById('fColor').value.trim();
  const mentorName = document.getElementById('fMentorName').value.trim();
  const timings = document.getElementById('fTimings').value.trim();
  const grades = document.getElementById('fGrades').value.trim();
  const joinLink = document.getElementById('fJoinLink').value.trim();
  const desc = document.getElementById('fDesc').value.trim();
  const link = document.getElementById('fLink').value.trim() || `club.html?club=${clubId}`;
  const img = document.getElementById('fImg')?.value.trim() || '';
  const order = Number(document.getElementById('fOrder')?.value || 0);
  const active = document.getElementById('fActive')?.value !== 'false';
  const password = document.getElementById('fPassword').value;

  if (!clubId || !name) {
    if (errText) errText.textContent = 'Club ID and Display Name are required.';
    errBox?.classList.add('show');
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save Club'; }
    return;
  }

  const pageContent = readClubPageContentEditor();
  const payload = { clubId, name, category, color, mentorName, timings, grades, joinLink, desc, link, order, active, pageContent };
  if (img) payload.img = img;
  if (password && password.trim()) payload.password = password.trim();

  try {
    const url = isEdit ? `/api/admin/clubs/${clubId}` : '/api/admin/clubs';
    const method = isEdit ? 'PUT' : 'POST';
    const resData = await apiRequest(url, { authScope: 'admin', method, body: payload });
    closeClubModal();
    if (resData?.generatedPassword) {
      showToast({
        title: `Club "${name}" created`,
        subtitle: 'Copy and share the auto-generated mentor password:',
        copyText: resData.generatedPassword
      });
    } else {
      showToast({ title: isEdit ? `Updated ${name}` : `Club "${name}" created` });
    }
    await loadAdminClubs();
  } catch (ex) {
    if (errText) errText.textContent = ex.message;
    errBox?.classList.add('show');
  } finally {
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save Club'; }
  }
}

export async function deleteClub(clubId, clubName) {
  if (!(await openConfirmModal({
    title: `Remove ${clubName}`,
    message: `Are you sure you want to remove "${clubName}" from the website?\n\nThis will remove the club from the homepage directory, navigation bar, and admin listings.`,
    confirmLabel: 'Remove Club'
  }))) return;
  try {
    await apiRequest(`/api/admin/clubs/${clubId}`, { authScope: 'admin', method: 'DELETE' });
    await loadAdminClubs();
  } catch (ex) {
    showToast({ title: 'Delete failed', subtitle: ex.message, isError: true });
  }
}

export function toggleHighContrast(btn) {
  const enabled = document.documentElement.getAttribute('data-high-contrast') === 'true';
  const next = !enabled;
  document.documentElement.setAttribute('data-high-contrast', String(next));
  if (btn) btn.setAttribute('aria-pressed', String(next));
  localStorage.setItem('ccws_high_contrast', String(next));
}

function bootAdminPortal() {
  if (localStorage.getItem('ccws_high_contrast') === 'true') {
    document.documentElement.setAttribute('data-high-contrast', 'true');
    const b = document.getElementById('contrastToggleBtn');
    if (b) b.setAttribute('aria-pressed', 'true');
  }

  document.getElementById('loginForm')?.addEventListener('submit', async e => {
    e.preventDefault();
    const btn = document.getElementById('loginBtn');
    const errBox = document.getElementById('loginError');
    const errText = document.getElementById('loginErrorText');
    btn.disabled = true;
    btn.querySelector('.btn-inner').innerHTML = `
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="animation:spin 0.7s linear infinite"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-.05-4.76"/></svg>
      Signing in…`;
    errBox.classList.remove('show');

    try {
      const data = await apiRequest('/api/admin/login', {
        authScope: 'admin',
        method: 'POST',
        body: { password: document.getElementById('adminPassword').value }
      });
      setToken('admin', data.token);
      showDashboard();
    } catch (ex) {
      errText.textContent = ex.message;
      errBox.classList.add('show');
      btn.disabled = false;
      btn.querySelector('.btn-inner').innerHTML = `Sign in <span class="btn-arrow"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg></span>`;
    }
  });

  document.getElementById('logoutBtn')?.addEventListener('click', async () => {
    await performLogout('admin');
    showLoginScreen();
  });

  document.getElementById('clubEditModal')?.addEventListener('click', (e) => {
    if (e.target === document.getElementById('clubEditModal')) closeClubModal();
  });

  document.getElementById('houseRulesForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const houseRows = Array.from(document.querySelectorAll('#houseCustomizeRows .cc-house-edit-row')).map(row => ({
      name: row.querySelector('.cc-house-name-input')?.value.trim(),
      color: row.querySelector('.cc-house-color-input')?.value.trim() || '#1B2A3A'
    })).filter(h => h.name);

    try {
      await apiRequest('/api/admin/houses', {
        authScope: 'admin',
        method: 'PUT',
        body: {
          houses: houseRows.length ? houseRows : (cachedHousesConfig.length ? cachedHousesConfig : undefined),
          pointRules: {
            badgeAward: Number(document.getElementById('hrBadgePts')?.value || 15),
            activityApproval: Number(document.getElementById('hrActivityPts')?.value || 20),
            competitionWin: Number(document.getElementById('hrCompPts')?.value || 30),
            taskMilestone: Number(document.getElementById('hrTaskPts')?.value || 10)
          }
        }
      });
      showToast({ title: 'Houses & point rules saved' });
      await loadAdminOverview();
    } catch (err) {
      showToast({ title: 'Could not save house rules', subtitle: err.message, isError: true });
    }
  });

  document.getElementById('schoolConfigForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const val = id => document.getElementById(id)?.value.trim();
    const venues = String(val('scVenuesInput') || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    const mergedBrand = {
      ...(cachedSchoolConfig?.brand || {}),
      aiName: val('scAiName') || '',
      gradeRange: val('scGradeRange') || ''
    };
    const body = {
      schoolName: val('scSchoolName'),
      shortName: val('scShortName'),
      tagline: val('scTagline'),
      logoUrl: val('scLogoUrl'),
      crestUrl: val('scCrestUrl'),
      surfaceColor: val('scSurfaceColor'),
      groundColor: val('scGroundColor'),
      primaryColor: val('scPrimaryColor'),
      accentColor: val('scAccentColor'),
      goldColor: val('scGoldColor'),
      frameworkLabel: val('scFrameworkLabel') || 'SEWA',
      peerChatEnabled: val('scPeerChatEnabled') === 'true',
      activeTerm: val('scActiveTerm'),
      venues,
      brand: mergedBrand
    };
    if (!cachedSchoolConfig?.schoolId || cachedSchoolConfig.schoolId === 'ccws') {
      body.customDomain = val('scCustomDomain');
    }
    try {
      const updated = await apiRequest('/api/admin/school-config', {
        authScope: 'admin',
        method: 'PUT',
        body
      });
      cachedSchoolConfig = { ...(cachedSchoolConfig || {}), ...(updated || {}) };
      clearBrandCaches();
      await applySchoolBranding();
      showToast({ title: 'Brand & settings saved live' });
    } catch (err) {
      showToast({ title: 'Could not save school settings', subtitle: err.message, isError: true });
    }
  });

  // Mobile rail toggle
  document.getElementById('admMenuBtn')?.addEventListener('click', () => document.getElementById('admRail')?.classList.add('is-open'));
  document.getElementById('admRailClose')?.addEventListener('click', () => document.getElementById('admRail')?.classList.remove('is-open'));

  // Brand color pickers two-way sync + presets
  ['Surface', 'Ground', 'Primary', 'Accent', 'Gold'].forEach(key => {
    const pk = document.getElementById(`sc${key}Picker`);
    const tx = document.getElementById(`sc${key}Color`);
    pk?.addEventListener('input', () => { if (tx) tx.value = pk.value.toUpperCase(); });
    tx?.addEventListener('input', () => {
      if (pk && /^#?[0-9a-f]{6}$/i.test(tx.value.trim())) pk.value = tx.value.trim().startsWith('#') ? tx.value.trim() : `#${tx.value.trim()}`;
    });
  });
  document.querySelectorAll('#admBrandPresets .preset-chip').forEach(btn => {
    btn.addEventListener('click', () => {
      setPairColor('Surface', btn.dataset.surface, '#FFFFFF');
      setPairColor('Ground', btn.dataset.ground, '#F8F7F3');
      setPairColor('Primary', btn.dataset.primary, '#0F1C29');
      setPairColor('Accent', btn.dataset.accent, '#8B1D2C');
      setPairColor('Gold', btn.dataset.gold, '#B88C28');
    });
  });

  // Image uploaders (Logo, Crest, Club Card Photo)
  document.getElementById('scLogoFile')?.addEventListener('change', e => {
    uploadAdminAsset(e.target.files?.[0], 'scLogoUrl', 'scLogoPreview');
    e.target.value = '';
  });
  document.getElementById('scCrestFile')?.addEventListener('change', e => {
    uploadAdminAsset(e.target.files?.[0], 'scCrestUrl', 'scCrestPreview');
    e.target.value = '';
  });
  document.getElementById('fImgFile')?.addEventListener('change', e => {
    uploadAdminAsset(e.target.files?.[0], 'fImg', 'fImgPreview');
    e.target.value = '';
  });

  // Backup / Restore / 1-Click CCWS Switch
  document.getElementById('admBackupBtn')?.addEventListener('click', async () => {
    try {
      const tok = getToken('admin');
      const res = await fetch('/api/admin/backup', { headers: tok ? { Authorization: `Bearer ${tok}` } : {} });
      if (!res.ok) throw new Error('Backup export failed');
      const text = await res.text();
      const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${cachedSchoolConfig?.schoolId || 'school'}-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 500);
      showToast({ title: 'Backup downloaded' });
    } catch (err) {
      showToast({ title: 'Backup failed', subtitle: err.message, isError: true });
    }
  });
  document.getElementById('admRestoreFile')?.addEventListener('change', async e => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    const ok = await openConfirmModal({ title: 'Restore Backup', message: `Restore school data from "${f.name}"?`, confirmLabel: 'Restore' });
    if (!ok) return;
    try {
      const snapshot = JSON.parse(await f.text());
      await apiRequest('/api/admin/restore', { authScope: 'admin', method: 'POST', body: { snapshot } });
      clearBrandCaches();
      await applySchoolBranding();
      await loadAdminSchoolConfig();
      showToast({ title: 'Backup restored' });
    } catch (err) {
      showToast({ title: 'Restore failed', subtitle: err.message, isError: true });
    }
  });
  document.getElementById('admResetCcwsBtn')?.addEventListener('click', async () => {
    const ok = await openConfirmModal({ title: 'Switch back to CCWS', message: 'Restore the original Cambridge Court World School branding, crest, 7 clubs, 49 members, and 33 activities?', confirmLabel: 'Switch to CCWS' });
    if (!ok) return;
    try {
      await apiRequest('/api/admin/backups/reset-to-baseline', { authScope: 'admin', method: 'POST' });
      clearBrandCaches();
      await applySchoolBranding();
      await loadAdminSchoolConfig();
      await loadAll();
      showToast({ title: 'Restored original CCWS data' });
    } catch (err) {
      showToast({ title: 'Could not restore CCWS', subtitle: err.message, isError: true });
    }
  });

  document.getElementById('tenantProvisionForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const schoolId = document.getElementById('tpSchoolId')?.value.trim();
    const schoolName = document.getElementById('tpSchoolName')?.value.trim();
    const starterClubName = document.getElementById('tpStarterClub')?.value.trim();
    const adminPassword = document.getElementById('tpAdminPw')?.value.trim();
    try {
      const d = await apiRequest('/api/admin/schools', {
        authScope: 'admin',
        method: 'POST',
        body: { schoolId, schoolName, starterClubName, adminPassword }
      });
      e.target.reset();
      showToast({
        title: `School "${d.school?.schoolName}" provisioned`,
        subtitle: d.generatedAdminPassword ? `URL: ${d.tenantUrl} · Copy initial admin password:` : `URL: ${d.tenantUrl}`,
        copyText: d.generatedAdminPassword || d.tenantUrl
      });
    } catch (err) {
      showToast({ title: 'Provisioning failed', subtitle: err.message, isError: true });
    }
  });

  document.getElementById('adminBulkImportModal')?.addEventListener('click', (e) => {
    if (e.target === document.getElementById('adminBulkImportModal')) closeAdminBulkImportModal();
  });
  document.getElementById('aChangePwModal')?.addEventListener('click', (e) => {
    if (e.target === document.getElementById('aChangePwModal')) closeAdminChangePwModal();
  });

  document.getElementById('adminBulkCsvFile')?.addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    const text = await f.text();
    const ta = document.getElementById('adminBulkCsvText');
    if (ta) ta.value = text;
    e.target.value = '';
  });

  document.getElementById('adminBulkImportForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('adminBulkSubmitBtn');
    const raw = document.getElementById('adminBulkCsvText')?.value || '';
    const rows = parseStudentCsvText(raw);
    const defaultClubId = document.getElementById('adminBulkDefaultClub')?.value || '';
    const resetExisting = Boolean(document.getElementById('adminBulkResetCheck')?.checked);
    if (!rows.length) {
      showToast({ title: 'No valid CSV rows found', isError: true });
      return;
    }
    if (btn) { btn.disabled = true; btn.textContent = 'Importing…'; }
    try {
      const d = await apiRequest('/api/admin/members/bulk-import', {
        authScope: 'admin',
        method: 'POST',
        body: { rows, defaultClubId, resetExisting }
      });
      const slipsSec = document.getElementById('ccAdminSlipsSection');
      const slipsPrint = document.getElementById('ccAdminSlipsPrint');
      const slipsSum = document.getElementById('adminSlipsSummary');
      if (slipsSec) slipsSec.style.display = 'block';
      if (slipsSum) slipsSum.textContent = `Imported ${d.importedCount} new, updated ${d.updatedCount} existing${d.skippedCount ? `, skipped ${d.skippedCount}` : ''}`;
      if (slipsPrint) slipsPrint.innerHTML = renderPrintableCredentialSlipsHtml(d.credentials || [], cachedSchoolConfig?.schoolName || 'ABC School');
      showToast({ title: `Roster imported (${d.importedCount} new, ${d.updatedCount} updated)` });
      await loadAdminOverview();
    } catch (err) {
      showToast({ title: 'Bulk import failed', subtitle: err.message, isError: true });
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Import Roster & Preview Slips'; }
    }
  });

  document.getElementById('aChangePwForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const cur = document.getElementById('aCurPwInput').value;
    const nw = document.getElementById('aNewPwInput').value.trim();
    const cf = document.getElementById('aConfirmPwInput').value.trim();
    if (nw !== cf) {
      showToast({ title: 'New passwords do not match', isError: true });
      return;
    }
    try {
      await apiRequest('/api/admin/change-password', {
        authScope: 'admin',
        method: 'POST',
        body: { currentPassword: cur, newPassword: nw }
      });
      closeAdminChangePwModal();
      showToast({ title: 'Admin password updated in PostgreSQL' });
    } catch (err) {
      showToast({ title: 'Could not update password', subtitle: err.message, isError: true });
    }
  });

  document.getElementById('houseManualAwardForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const house = document.getElementById('hmHouseSelect')?.value;
    const points = Number(document.getElementById('hmPointsInput')?.value || 0);
    const reason = document.getElementById('hmReasonInput')?.value.trim();
    try {
      await apiRequest('/api/admin/house-points', {
        authScope: 'admin',
        method: 'POST',
        body: { house, points, reason }
      });
      document.getElementById('hmReasonInput').value = '';
      showToast({ title: `${points > 0 ? '+' : ''}${points} pts logged to ${house}` });
      await loadAdminOverview();
    } catch (err) {
      showToast({ title: 'Point adjustment failed', subtitle: err.message, isError: true });
    }
  });

  document.getElementById('adminAiForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await submitAdminAiQuestion();
  });

  const existing = getToken('admin');
  if (existing) showDashboard();
}

export async function openAdminBulkImportModal() {
  const modal = document.getElementById('adminBulkImportModal');
  const sel = document.getElementById('adminBulkDefaultClub');
  const slipsSec = document.getElementById('ccAdminSlipsSection');
  if (slipsSec) slipsSec.style.display = 'none';
  if (sel) {
    try {
      const clubs = await apiRequest('/api/admin/clubs', { authScope: 'admin' });
      if (Array.isArray(clubs) && clubs.length) {
        sel.innerHTML = clubs.map(c => `<option value="${escHtml(c.clubId)}">${escHtml(c.name || c.clubId)}</option>`).join('');
      }
    } catch {}
  }
  modal?.classList.add('open');
}

export function closeAdminBulkImportModal() {
  document.getElementById('adminBulkImportModal')?.classList.remove('open');
}

export function downloadAdminCsvTemplate() {
  downloadSampleCsvTemplate(true);
}

export function printAdminCredentialSlips() {
  printCredentialSlips();
}

export function openAdminChangePwModal() {
  document.getElementById('aChangePwForm')?.reset();
  document.getElementById('aChangePwModal')?.classList.add('open');
}

export function closeAdminChangePwModal() {
  document.getElementById('aChangePwModal')?.classList.remove('open');
}

Object.assign(window, {
  openPortalLightbox,
  switchTab,
  doApprove,
  doReject,
  doCancelDelete,
  filterClubsList,
  autoSyncClubSlugFromName,
  openAddClubModal,
  openEditClubModal,
  closeClubModal,
  handleSaveClub,
  deleteClub,
  loadAdminBookings,
  reviewBooking,
  loadAdminModeration,
  resolveReportedMsg,
  exportHpcCsv,
  loadAdminOverview,
  addHouseConfigRow,
  loadInspectionDossier,
  loadDossierSnapshots,
  lockInspectionDossier,
  printInspectionDossier,
  askAdminAiPreset,
  openAdminBulkImportModal,
  closeAdminBulkImportModal,
  downloadAdminCsvTemplate,
  printAdminCredentialSlips,
  openAdminChangePwModal,
  closeAdminChangePwModal,
  toggleHighContrast
});

applySchoolBranding();
bootAdminPortal();
