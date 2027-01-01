import { apiRequest, escHtml } from '/js/core/api-client.js';
import { appStore, moduleCallbacks } from '/js/core/state.js';
import { showToast } from '/js/core/notifications.js';
import {
  openConfirmModal, bindDrawer, enhanceCustomSelect, syncCustomSelect, registerEscClose,
  renderCompetencyPillsHtml, getSelectedCompetencies, setSelectedCompetencies
} from '/js/shared/components.js';
import {
  parseStudentCsvText, downloadSampleCsvTemplate, renderPrintableCredentialSlipsHtml, printCredentialSlips
} from '/js/shared/csv-slips.js';

let openMenuEncId = null;
let badgeDrawerCtrl = null;
let bulkDrawerCtrl = null;
let configuredHouses = ['Amber', 'Emerald', 'Ruby', 'Sapphire'];

async function ensureConfiguredHouses() {
  try {
    const d = await apiRequest('/api/public/house-standings', { authScope: 'mentor' });
    const list = Array.isArray(d?.housesConfig) ? d.housesConfig : (Array.isArray(d?.standings) ? d.standings : []);
    const names = list.map(h => h.name || h.house).filter(Boolean);
    if (names.length) {
      configuredHouses = names;
      const addSel = document.getElementById('addHouseSelect');
      if (addSel) {
        const cur = addSel.value;
        addSel.innerHTML = '<option value="">Auto / Unassigned</option>' +
          names.map(n => `<option value="${escHtml(n)}">${escHtml(n)} House</option>`).join('');
        addSel.value = cur;
        syncCustomSelect(addSel);
      }
    }
  } catch {}
}

function getInitials(name, fallback) {
  const clean = String(name || '').trim();
  if (!clean) return String(fallback || '?').slice(-2).toUpperCase();
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function fmtRoleLabel(role) {
  if (role === 'president') return 'President';
  if (role === 'vice_president') return 'Vice President';
  return 'Member';
}

export function closeRowMenu() {
  const menu = document.getElementById('rowActionMenu');
  if (!menu) return;
  menu.classList.remove('open');
  menu.setAttribute('aria-hidden', 'true');
  openMenuEncId = null;
  document.querySelectorAll('.row-menu-btn.is-open').forEach(b => b.classList.remove('is-open'));
}

export function openAddDrawer() {
  const err = document.getElementById('addDrawerError');
  if (err) {
    err.textContent = '';
    err.className = 'status-msg';
  }
  document.getElementById('addMemberDrawerBackdrop')?.classList.add('open');
  document.getElementById('addMemberDrawer')?.classList.add('open');
  setTimeout(() => document.getElementById('addEnrollInput')?.focus(), 120);
}

export function closeAddDrawer() {
  document.getElementById('addMemberDrawerBackdrop')?.classList.remove('open');
  document.getElementById('addMemberDrawer')?.classList.remove('open');
}

export function openBadgeDrawer(preselectEnr) {
  badgeDrawerCtrl?.open(preselectEnr);
}

export function closeBadgeDrawer() {
  badgeDrawerCtrl?.close();
}

export function closeBulkImportDrawer() {
  bulkDrawerCtrl?.close();
}

export function openMentorSlipsModal(credentials = [], summaryText = '') {
  const modal = document.getElementById('ccMentorSlipsModal');
  const host = document.getElementById('ccMentorSlipsPrint');
  const sumEl = document.getElementById('mentorSlipsSummary');
  if (!modal || !host) return;
  const schoolName = appStore.get().schoolName || globalThis.__ccSchoolBranding?.schoolName || 'ABC School';
  host.innerHTML = renderPrintableCredentialSlipsHtml(credentials, schoolName);
  if (sumEl && summaryText) sumEl.textContent = summaryText;
  modal.style.display = 'block';
}

export async function loadMembers() {
  const tbody = document.getElementById('memberRosterBody');
  try {
    const [data] = await Promise.all([
      apiRequest('/api/mentor/members', {
        authScope: 'mentor',
        autoRedirectOn401: true
      }),
      ensureConfiguredHouses()
    ]);
    const members = data.members || [];
    appStore.set({ rosterCache: members });
    const activeCount = members.filter(m => m.status !== 'revoked').length;
    const badgeEl = document.getElementById('memberCountBadge');
    if (badgeEl) badgeEl.textContent = `${activeCount} active`;
    renderMembersTable();
  } catch (err) {
    if (tbody) tbody.innerHTML = `<tr><td colspan="6"><div class="empty-state">${escHtml(err.message)}</div></td></tr>`;
  }
}

export function renderMembersTable() {
  const tbody = document.getElementById('memberRosterBody');
  if (!tbody) return;
  const allMembers = appStore.get().rosterCache || [];
  const query = (document.getElementById('memberSearchInput')?.value || '').trim().toLowerCase();
  const roleFilter = document.getElementById('memberRoleFilter')?.value || 'all';

  const filtered = allMembers.filter(m => {
    const role = m.role || 'member';
    if (roleFilter !== 'all' && role !== roleFilter) return false;
    if (query) {
      const hay = `${m.name || ''} ${m.enrollmentNo || ''}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  if (!allMembers.length) {
    tbody.innerHTML = '<tr><td colspan="6"><div class="empty-state">No club members added yet. Click "+ Add Member" to add students.</div></td></tr>';
    return;
  }

  if (!filtered.length) {
    tbody.innerHTML = '<tr><td colspan="6"><div class="empty-state">No members match your current search or filter.</div></td></tr>';
    return;
  }

  tbody.innerHTML = filtered.map(m => {
    const isRevoked = m.status === 'revoked';
    const role = m.role || 'member';
    const displayName = m.name ? m.name : 'Unnamed Student';
    const initials = getInitials(m.name, m.enrollmentNo);
    const gradeSec = (m.grade || m.section)
      ? `${m.grade ? 'Grade ' + m.grade : ''}${m.grade && m.section ? ' · ' : ''}${m.section ? m.section : ''}`
      : '';
    const subMeta = [m.enrollmentNo, gradeSec].filter(Boolean).join('  ·  ');

    let dotClass = 'is-pending';
    let statusLabel = 'Invited';
    if (isRevoked) {
      dotClass = 'is-revoked';
      statusLabel = 'Revoked';
    } else if (m.lastLoginAt) {
      dotClass = 'is-active';
      const dt = new Date(m.lastLoginAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
      statusLabel = `Active · ${dt}`;
    }

    const attPct = m.attendancePct;
    const attText = attPct !== null && attPct !== undefined
      ? `${attPct}%`
      : '—';
    const attTone = attPct === null || attPct === undefined
      ? 'is-empty'
      : attPct >= 75 ? 'is-good' : attPct >= 50 ? 'is-mid' : 'is-low';

    const houseRaw = String(m.house || '').trim();
    const houseSlug = houseRaw.toLowerCase();
    const houseHtml = houseRaw
      ? `<span class="house-readonly" data-house="${escHtml(houseSlug)}" title="Assigned by school admin"><span class="house-dot"></span>${escHtml(houseRaw)}</span>`
      : `<span class="house-readonly is-unassigned" title="Assigned by school admin">—</span>`;

    const encId = encodeURIComponent(m.enrollmentNo);
    return `
      <tr class="${isRevoked ? 'is-revoked' : ''}">
        <td>
          <div class="member-cell">
            <span class="member-avatar">${escHtml(initials)}</span>
            <div class="member-info">
              <span class="member-name">${escHtml(displayName)}</span>
              <span class="member-sub">${escHtml(subMeta)}</span>
            </div>
          </div>
        </td>
        <td>${houseHtml}</td>
        <td>
          <span class="att-figure ${attTone}" title="${m.attendanceMarked ? `${m.attendancePresent}/${m.attendanceMarked} sessions` : 'No submitted sessions yet'}">${escHtml(attText)}</span>
        </td>
        <td>
          <span class="status-dot-wrap">
            <span class="status-dot ${dotClass}"></span>
            <span>${escHtml(statusLabel)}</span>
          </span>
        </td>
        <td>
          <select
            class="role-pill-select role-${escHtml(role)}"
            aria-label="Role for ${escHtml(displayName)}"
            onchange="onRoleSelectChange(this, '${encId}', '${escHtml(role)}')"
            ${isRevoked ? 'disabled' : ''}
          >
            <option value="member" ${role === 'member' ? 'selected' : ''}>Member</option>
            <option value="vice_president" ${role === 'vice_president' ? 'selected' : ''}>Vice President</option>
            <option value="president" ${role === 'president' ? 'selected' : ''}>President</option>
          </select>
        </td>
        <td>
          <button
            type="button"
            class="row-menu-btn"
            aria-label="More actions for ${escHtml(displayName)}"
            onclick="toggleRowMenu(this, '${encId}')"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="1.75"/><circle cx="12" cy="12" r="1.75"/><circle cx="12" cy="19" r="1.75"/></svg>
          </button>
        </td>
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('select.role-pill-select').forEach(sel => {
    enhanceCustomSelect(sel, { variant: 'pill', onBeforeOpen: closeRowMenu });
  });
}

export async function onHouseSelectChange() {
  showToast({ title: 'Admin only', subtitle: 'Only school administrators can assign or change student houses.', isError: true });
}

export async function onRoleSelectChange(selectEl, encId, previousRole) {
  const nextRole = selectEl.value;
  if (nextRole === previousRole) return;
  selectEl.className = `role-pill-select role-${nextRole}`;
  syncCustomSelect(selectEl);
  const ok = await setMemberRole(encId, nextRole);
  if (!ok) {
    selectEl.value = previousRole;
    selectEl.className = `role-pill-select role-${previousRole}`;
    syncCustomSelect(selectEl);
  }
}

export async function setMemberRole(encEnrollmentNo, role) {
  try {
    const d = await apiRequest(`/api/mentor/members/${encEnrollmentNo}/role`, {
      authScope: 'mentor',
      method: 'PUT',
      body: { role },
      autoRedirectOn401: true
    });
    showToast({
      title: `Role updated to ${fmtRoleLabel(role)}`,
      subtitle: d.message || ''
    });
    await loadMembers();
    return true;
  } catch (err) {
    showToast({ title: 'Role update failed', subtitle: err.message, isError: true });
    return false;
  }
}

export async function resetMemberPassword(encEnrollmentNo, member) {
  const label = member?.name ? `${member.name} (${member.enrollmentNo})` : decodeURIComponent(encEnrollmentNo);
  const confirmed = await openConfirmModal({
    title: 'Reset student password?',
    description: `Generate a new password for ${label}? Their previous sign-in password will stop working immediately.`,
    confirmLabel: 'Reset Password',
    danger: false
  });
  if (!confirmed) return;

  try {
    const d = await apiRequest(`/api/mentor/members/${encEnrollmentNo}/reset-password`, {
      authScope: 'mentor',
      method: 'POST',
      autoRedirectOn401: true
    });
    showToast({
      title: `New password for ${d.enrollmentNo || decodeURIComponent(encEnrollmentNo)}`,
      subtitle: 'Share this sign-in code with the student.',
      copyText: d.generatedPassword || ''
    });
  } catch (err) {
    showToast({ title: 'Could not reset password', subtitle: err.message, isError: true });
  }
}

export async function revokeMember(encEnrollmentNo, member) {
  const label = member?.name ? `${member.name} (${member.enrollmentNo})` : decodeURIComponent(encEnrollmentNo);
  const confirmed = await openConfirmModal({
    title: 'Remove member?',
    description: `Are you sure you want to remove ${label} from this club? Their access will be revoked immediately.`,
    confirmLabel: 'Remove Member',
    danger: true
  });
  if (!confirmed) return;

  try {
    await apiRequest(`/api/mentor/members/${encEnrollmentNo}`, {
      authScope: 'mentor',
      method: 'DELETE',
      autoRedirectOn401: true
    });
    showToast({ title: 'Member removed', subtitle: `${label} was removed from the roster.` });
    loadMembers();
  } catch (err) {
    showToast({ title: 'Could not remove member', subtitle: err.message, isError: true });
  }
}

function buildMonthOptions() {
  const opts = [];
  const now = new Date();
  for (let i = 0; i < 4; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const val = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const label = d.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
    opts.push({ val, label });
  }
  opts.push({ val: 'all', label: 'Full Term' });
  return opts;
}

function startLoadingTimer(el, label) {
  const started = Date.now();
  const update = () => {
    if (!el || !el.isConnected) return;
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    el.textContent = `${label} (${secs}s)`;
  };
  update();
  const id = setInterval(update, 100);
  return () => clearInterval(id);
}

function buildDirectWaUrl(phone, text) {
  let digits = String(phone || '').replace(/[^0-9]/g, '');
  if (digits.length === 10) digits = `91${digits}`;
  const hasPhone = digits.length >= 11 && digits.length <= 15;
  return hasPhone
    ? `https://wa.me/${digits}?text=${encodeURIComponent(text || '')}`
    : `https://wa.me/?text=${encodeURIComponent(text || '')}`;
}

async function openEditParentContactModal(encId, member, onSaved) {
  const existing = document.getElementById('editParentContactModal');
  if (existing) existing.remove();
  const overlay = document.createElement('div');
  overlay.id = 'editParentContactModal';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.style.cssText = 'position:fixed;inset:0;z-index:1300;background:rgba(15,23,42,0.52);display:flex;align-items:center;justify-content:center;padding:16px;';
  overlay.innerHTML = `
    <div style="width:100%;max-width:440px;background:var(--surface,#fff);border:1px solid var(--line,#e2e8f0);border-radius:16px;padding:20px;box-shadow:0 24px 60px rgba(15,23,42,0.22);color:var(--ink,#0f172a);">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:12px;">
        <div>
          <h3 style="margin:0;font-size:1.05rem;font-weight:800;">Parent / Guardian Contact</h3>
          <p style="margin:3px 0 0;font-size:0.8rem;color:var(--muted,#64748b);">${escHtml(member.name || member.enrollmentNo)} · Direct WhatsApp &amp; OTP email</p>
        </div>
        <button type="button" id="closeEpcModalBtn" aria-label="Close" style="border:1px solid var(--line,#e2e8f0);background:var(--bg,#f8fafc);width:30px;height:30px;border-radius:8px;cursor:pointer;font-size:16px;">&times;</button>
      </div>
      <form id="epcForm">
        <label for="epcPhoneInput" style="display:block;font-size:0.78rem;font-weight:700;margin-bottom:5px;">Parent WhatsApp / Phone</label>
        <input id="epcPhoneInput" type="tel" value="${escHtml(member.parentPhone || '')}" placeholder="e.g. 9876543210 or +919876543210" style="width:100%;padding:9px 11px;border-radius:8px;border:1px solid var(--line-strong,#cbd5e1);background:var(--bg,#f8fafc);font-size:0.86rem;margin-bottom:12px;color:var(--ink,#0f172a);" />
        <label for="epcEmailInput" style="display:block;font-size:0.78rem;font-weight:700;margin-bottom:5px;">Guardian Email (for OTP consent)</label>
        <input id="epcEmailInput" type="email" value="${escHtml(member.guardianEmail || '')}" placeholder="e.g. parent@example.com" style="width:100%;padding:9px 11px;border-radius:8px;border:1px solid var(--line-strong,#cbd5e1);background:var(--bg,#f8fafc);font-size:0.86rem;margin-bottom:10px;color:var(--ink,#0f172a);" />
        <div id="epcError" style="display:none;color:#b91c1c;font-size:0.8rem;font-weight:600;margin-bottom:10px;"></div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:8px;">
          <button type="button" class="saas-btn-secondary" id="epcCancelBtn">Cancel</button>
          <button type="submit" class="saas-btn-primary" id="epcSaveBtn">Save Contact</button>
        </div>
      </form>
    </div>
  `;
  document.body.appendChild(overlay);
  const close = () => { document.removeEventListener('keydown', onEsc); overlay.remove(); };
  const onEsc = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onEsc);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  overlay.querySelector('#closeEpcModalBtn')?.addEventListener('click', close);
  overlay.querySelector('#epcCancelBtn')?.addEventListener('click', close);
  overlay.querySelector('#epcForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const saveBtn = overlay.querySelector('#epcSaveBtn');
    const errEl = overlay.querySelector('#epcError');
    const parentPhone = overlay.querySelector('#epcPhoneInput')?.value.trim() || '';
    const guardianEmail = overlay.querySelector('#epcEmailInput')?.value.trim() || '';
    if (errEl) { errEl.style.display = 'none'; errEl.textContent = ''; }
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving…'; }
    try {
      const res = await apiRequest(`/api/mentor/members/${encId}/contact`, {
        authScope: 'mentor',
        method: 'PATCH',
        body: { parentPhone, guardianEmail },
        autoRedirectOn401: true
      });
      const updated = res?.member || { ...member, parentPhone, guardianEmail };
      member.parentPhone = updated.parentPhone || '';
      member.guardianEmail = updated.guardianEmail || '';
      await loadMembers().catch(() => {});
      close();
      showToast({
        title: 'Parent contact saved',
        subtitle: updated.parentPhone ? `WhatsApp links now go directly to ${updated.parentPhone}.` : 'Contact details updated.'
      });
      if (typeof onSaved === 'function') onSaved(updated);
    } catch (err) {
      if (errEl) { errEl.textContent = err.message; errEl.style.display = 'block'; }
    } finally {
      if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save Contact'; }
    }
  });
}

async function openParentProgressCard(encId, member, selectedMonth = '') {
  const existing = document.getElementById('parentProgressCardModal');
  if (existing) existing.remove();
  const monthParam = (typeof selectedMonth === 'string' && /^(all|\d{4}-\d{2})$/.test(selectedMonth))
    ? selectedMonth
    : new Date().toISOString().slice(0, 7);
  const overlay = document.createElement('div');
  overlay.id = 'parentProgressCardModal';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.style.cssText = 'position:fixed;inset:0;z-index:1200;background:rgba(15,23,42,0.52);display:flex;align-items:center;justify-content:center;padding:16px;';
  overlay.innerHTML = '<div style="width:100%;max-width:460px;background:var(--surface,#fff);border:1px solid var(--line,#e2e8f0);border-radius:16px;padding:24px;box-shadow:0 24px 60px rgba(15,23,42,0.22);color:var(--ink,#0f172a);text-align:center;font-size:0.9rem;"><div id="ppcLoadingText">Preparing WhatsApp progress card…</div></div>';
  document.body.appendChild(overlay);
  const stopTimer = startLoadingTimer(overlay.querySelector('#ppcLoadingText'), 'Preparing WhatsApp progress card…');
  const close = () => { stopTimer(); document.removeEventListener('keydown', onEsc); overlay.remove(); };
  const onEsc = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onEsc);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  try {
    const data = await apiRequest(`/api/mentor/members/${encId}/progress-card?month=${encodeURIComponent(monthParam)}`, {
      authScope: 'mentor',
      autoRedirectOn401: true
    });
    stopTimer();
    const curPhone = data.student?.parentPhone || member.parentPhone || '';
    const safeUrl = curPhone
      ? buildDirectWaUrl(curPhone, data.whatsappText || '')
      : (/^https:\/\/wa\.me\//i.test(String(data.whatsappUrl || '')) ? data.whatsappUrl : '#');
    const monthOptions = buildMonthOptions()
      .map(o => `<option value="${o.val}" ${o.val === monthParam ? 'selected' : ''}>${escHtml(o.label)}</option>`).join('');
    overlay.innerHTML = `
      <div style="width:100%;max-width:460px;background:var(--surface,#fff);border:1px solid var(--line,#e2e8f0);border-radius:16px;padding:20px;box-shadow:0 24px 60px rgba(15,23,42,0.22);color:var(--ink,#0f172a);">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:10px;">
          <div>
            <h3 style="margin:0;font-size:1.05rem;font-weight:800;">Monthly Parent Progress Card</h3>
            <p style="margin:3px 0 0;font-size:0.8rem;color:var(--muted,#64748b);">${escHtml(member.name || member.enrollmentNo)} · ${escHtml(data.monthLabel || '')}</p>
          </div>
          <button type="button" id="closePpcModalBtn" aria-label="Close" style="border:1px solid var(--line,#e2e8f0);background:var(--bg,#f8fafc);width:30px;height:30px;border-radius:8px;cursor:pointer;font-size:16px;">&times;</button>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:7px 10px;border-radius:9px;background:var(--bg,#f8fafc);border:1px solid var(--line,#e2e8f0);margin-bottom:10px;font-size:0.78rem;">
          <span>${curPhone ? `Direct WhatsApp: <strong>${escHtml(curPhone)}</strong>` : '<span style="color:#92400e;">No parent number saved yet — tap Add to send directly</span>'}</span>
          <button type="button" id="ppcEditPhoneBtn" style="border:1px solid var(--line-strong,#cbd5e1);background:var(--surface,#fff);padding:3px 8px;border-radius:6px;font-size:0.74rem;font-weight:700;cursor:pointer;color:var(--ink,#0f172a);">${curPhone ? 'Edit' : '+ Add Phone'}</button>
        </div>
        <select id="ppcMonthSelect" style="width:100%;margin-bottom:10px;padding:7px 10px;border-radius:8px;border:1px solid var(--line,#e2e8f0);background:var(--bg,#f8fafc);font-size:0.82rem;">${monthOptions}</select>
        <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:12px;">
          <div style="background:var(--bg,#f8fafc);border:1px solid var(--line,#e2e8f0);border-radius:10px;padding:10px;">
            <div style="font-size:0.68rem;text-transform:uppercase;color:var(--muted,#64748b);font-weight:700;">Attendance</div>
            <div style="font-size:1.05rem;font-weight:800;">${data.attendancePct !== null && data.attendancePct !== undefined ? `${escHtml(data.attendancePct)}%` : '—'}</div>
          </div>
          <div style="background:var(--bg,#f8fafc);border:1px solid var(--line,#e2e8f0);border-radius:10px;padding:10px;">
            <div style="font-size:0.68rem;text-transform:uppercase;color:var(--muted,#64748b);font-weight:700;">Badges</div>
            <div style="font-size:1.05rem;font-weight:800;">${escHtml(data.badgesCount ?? 0)}</div>
          </div>
          <div style="background:var(--bg,#f8fafc);border:1px solid var(--line,#e2e8f0);border-radius:10px;padding:10px;">
            <div style="font-size:0.68rem;text-transform:uppercase;color:var(--muted,#64748b);font-weight:700;">${escHtml(data.framework || 'SEWA')} Hrs</div>
            <div style="font-size:1.05rem;font-weight:800;">${escHtml(data.sewaHours ?? 0)}</div>
          </div>
        </div>
        <textarea id="ppcWaTextarea" readonly rows="7" style="width:100%;font-family:inherit;font-size:0.84rem;line-height:1.45;padding:10px 12px;border-radius:10px;border:1px solid var(--line,#e2e8f0);background:var(--bg,#f8fafc);color:var(--ink,#0f172a);resize:vertical;">${escHtml(data.whatsappText || '')}</textarea>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;flex-wrap:wrap;">
          <button type="button" class="saas-btn-secondary" id="ppcCopyBtn">Copy Text</button>
          <a class="saas-btn-primary" href="${escHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;display:inline-flex;align-items:center;">${curPhone ? 'Send to Parent ↗' : 'Open WhatsApp ↗'}</a>
        </div>
      </div>
    `;
    overlay.querySelector('#closePpcModalBtn')?.addEventListener('click', close);
    overlay.querySelector('#ppcEditPhoneBtn')?.addEventListener('click', () => {
      openEditParentContactModal(encId, member, () => {
        close();
        openParentProgressCard(encId, member, monthParam);
      });
    });
    overlay.querySelector('#ppcMonthSelect')?.addEventListener('change', (e) => {
      close();
      openParentProgressCard(encId, member, e.target.value);
    });
    overlay.querySelector('#ppcCopyBtn')?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(data.whatsappText || '');
        showToast({ title: 'Progress card copied', subtitle: 'Ready to paste into WhatsApp.' });
      } catch {
        overlay.querySelector('#ppcWaTextarea')?.select();
        showToast({ title: 'Text selected', subtitle: 'Press Ctrl+C to copy.' });
      }
    });
  } catch (err) {
    close();
    showToast({ title: 'Could not build progress card', subtitle: err.message, isError: true });
  }
}

async function openParentConsentLinkModal(encId, member, generatedData = null) {
  const existing = document.getElementById('parentConsentLinkModal');
  if (existing) existing.remove();
  try {
    const data = generatedData;
    const fullUrl = data?.url ? new URL(data.url, window.location.origin).href : '';
    let waDigits = String(member.parentPhone || '').replace(/[^0-9]/g, '');
    if (waDigits.length === 10) waDigits = `91${waDigits}`;
    const waShareUrl = fullUrl
      ? `https://wa.me/${waDigits}?text=${encodeURIComponent(`Please review ${member.name || member.enrollmentNo}'s club progress and complete OTP-verified DPDP guardian consent here: ${fullUrl}`)}`
      : '';
    const overlay = document.createElement('div');
    overlay.id = 'parentConsentLinkModal';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:1200;background:rgba(15,23,42,0.52);display:flex;align-items:center;justify-content:center;padding:16px;';
    overlay.innerHTML = `
      <div style="width:100%;max-width:480px;background:var(--surface,#fff);border:1px solid var(--line,#e2e8f0);border-radius:16px;padding:20px;box-shadow:0 24px 60px rgba(15,23,42,0.22);color:var(--ink,#0f172a);">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:10px;">
          <div>
            <h3 style="margin:0;font-size:1.05rem;font-weight:800;">DPDP Guardian Consent Link</h3>
            <p style="margin:3px 0 0;font-size:0.8rem;color:var(--muted,#64748b);">${escHtml(member.name || member.enrollmentNo)} · 72h OTP-verified single-subject link</p>
          </div>
          <button type="button" id="closePclModalBtn" aria-label="Close" style="border:1px solid var(--line,#e2e8f0);background:var(--bg,#f8fafc);width:30px;height:30px;border-radius:8px;cursor:pointer;font-size:16px;">&times;</button>
        </div>
        <p style="font-size:0.82rem;color:var(--muted,#64748b);margin:0 0 10px;">Status: <strong>${(data?.guardianConsent ?? member.guardianConsent) ? 'Consent Verified' : 'Pending Guardian OTP'}</strong>${(member.parentPhone || member.guardianEmail) ? ` · On file: <strong>${escHtml(member.parentPhone || member.guardianEmail)}</strong>` : ' · <span style="color:#92400e;">No parent phone/email registered yet</span>'}</p>
        ${fullUrl
          ? `<input id="pclUrlInput" type="text" readonly value="${escHtml(fullUrl)}" style="width:100%;padding:9px 11px;border-radius:8px;border:1px solid var(--line,#e2e8f0);background:var(--bg,#f8fafc);font-size:0.78rem;color:var(--ink,#0f172a);" />`
          : `<p style="font-size:0.8rem;color:var(--muted,#64748b);margin:0 0 8px;">Opening this dialog does <strong>not</strong> invalidate any previously sent link. Click <strong>Generate New Link</strong> to rotate and create a fresh 72h link.</p>`}
        <div style="display:flex;justify-content:space-between;gap:8px;margin-top:14px;flex-wrap:wrap;">
          <button type="button" class="saas-btn-secondary" id="pclRevokeBtn" style="color:#991b1b;border-color:#fecaca;">Revoke Links</button>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            ${fullUrl ? `<button type="button" class="saas-btn-secondary" id="pclCopyBtn">Copy Link</button><a class="saas-btn-secondary" href="${escHtml(waShareUrl)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;display:inline-flex;align-items:center;">WhatsApp ↗</a><a class="saas-btn-primary" href="${escHtml(fullUrl)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;display:inline-flex;align-items:center;">Open ↗</a>` : `<button type="button" class="saas-btn-primary" id="pclGenerateBtn">Generate New Link</button>`}
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    const close = () => { document.removeEventListener('keydown', onEsc); overlay.remove(); };
    const onEsc = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onEsc);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    overlay.querySelector('#closePclModalBtn')?.addEventListener('click', close);
    overlay.querySelector('#pclGenerateBtn')?.addEventListener('click', async () => {
      try {
        const res = await apiRequest(`/api/mentor/members/${encId}/parent-link`, {
          authScope: 'mentor',
          method: 'POST',
          autoRedirectOn401: true
        });
        close();
        openParentConsentLinkModal(encId, member, res);
      } catch (err) {
        showToast({ title: 'Could not generate consent link', subtitle: err.message, isError: true });
      }
    });
    overlay.querySelector('#pclCopyBtn')?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(fullUrl);
        showToast({ title: 'Consent link copied', subtitle: 'Share directly with the parent/guardian.' });
      } catch {
        overlay.querySelector('#pclUrlInput')?.select();
      }
    });
    overlay.querySelector('#pclRevokeBtn')?.addEventListener('click', async () => {
      const ok = await openConfirmModal({
        title: 'Revoke all active parent links?',
        description: `Previously sent DPDP links for ${member.name || member.enrollmentNo} will stop working immediately.`,
        confirmLabel: 'Revoke Links',
        danger: true
      });
      if (!ok) return;
      try {
        await apiRequest(`/api/mentor/members/${encId}/parent-link/revoke`, { authScope: 'mentor', method: 'POST', autoRedirectOn401: true });
        showToast({ title: 'Parent links revoked', subtitle: `Previous links for ${member.name || member.enrollmentNo} no longer work.` });
        close();
      } catch (err) {
        showToast({ title: 'Could not revoke links', subtitle: err.message, isError: true });
      }
    });
  } catch (err) {
    showToast({ title: 'Could not open consent link dialog', subtitle: err.message, isError: true });
  }
}

async function openBatchParentDigestModal(selectedMonth = '') {
  const existing = document.getElementById('batchParentDigestModal');
  if (existing) existing.remove();
  const monthParam = (typeof selectedMonth === 'string' && /^(all|\d{4}-\d{2})$/.test(selectedMonth))
    ? selectedMonth
    : new Date().toISOString().slice(0, 7);
  const overlay = document.createElement('div');
  overlay.id = 'batchParentDigestModal';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.style.cssText = 'position:fixed;inset:0;z-index:1200;background:rgba(15,23,42,0.52);display:flex;align-items:center;justify-content:center;padding:16px;';
  overlay.innerHTML = '<div style="width:100%;max-width:560px;background:var(--surface,#fff);border:1px solid var(--line,#e2e8f0);border-radius:16px;padding:24px;box-shadow:0 24px 60px rgba(15,23,42,0.22);color:var(--ink,#0f172a);text-align:center;font-size:0.9rem;"><div id="bpdLoadingText">Loading Monthly Parent Digest…</div></div>';
  document.body.appendChild(overlay);
  const stopTimer = startLoadingTimer(overlay.querySelector('#bpdLoadingText'), 'Loading Monthly Parent Digest…');
  const close = () => { stopTimer(); document.removeEventListener('keydown', onEsc); overlay.remove(); };
  const onEsc = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onEsc);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  try {
    const data = await apiRequest(`/api/mentor/progress-cards/batch?month=${encodeURIComponent(monthParam)}`, { authScope: 'mentor', autoRedirectOn401: true });
    stopTimer();
    const safeDigestUrl = /^https:\/\/wa\.me\//i.test(String(data.digestWhatsappUrl || '')) ? data.digestWhatsappUrl : '#';
    const monthOptions = buildMonthOptions()
      .map(o => `<option value="${o.val}" ${o.val === monthParam ? 'selected' : ''}>${escHtml(o.label)}</option>`).join('');
    overlay.innerHTML = `
      <div style="width:100%;max-width:580px;max-height:85vh;display:flex;flex-direction:column;background:var(--surface,#fff);border:1px solid var(--line,#e2e8f0);border-radius:16px;padding:20px;box-shadow:0 24px 60px rgba(15,23,42,0.22);color:var(--ink,#0f172a);">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:10px;">
          <div>
            <h3 style="margin:0;font-size:1.05rem;font-weight:800;">Monthly Parent Broadcast Digest</h3>
            <p style="margin:3px 0 0;font-size:0.8rem;color:var(--muted,#64748b);">${escHtml(data.clubName || '')} · ${escHtml(data.monthLabel || '')} · ${escHtml((data.cards || []).length)} student${(data.cards || []).length === 1 ? '' : 's'}</p>
          </div>
          <button type="button" id="closeBpdModalBtn" aria-label="Close" style="border:1px solid var(--line,#e2e8f0);background:var(--bg,#f8fafc);width:30px;height:30px;border-radius:8px;cursor:pointer;font-size:16px;">&times;</button>
        </div>
        <select id="bpdMonthSelect" style="width:100%;margin-bottom:10px;padding:7px 10px;border-radius:8px;border:1px solid var(--line,#e2e8f0);background:var(--bg,#f8fafc);font-size:0.82rem;">${monthOptions}</select>
        <textarea readonly rows="5" style="width:100%;font-family:inherit;font-size:0.82rem;line-height:1.45;padding:10px 12px;border-radius:10px;border:1px solid var(--line,#e2e8f0);background:var(--bg,#f8fafc);color:var(--ink,#0f172a);margin-bottom:10px;">${escHtml(data.digestText || '')}</textarea>
        <div style="display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap;">
          <button type="button" class="saas-btn-secondary" id="bpdCopyDigestBtn">Copy Club Digest</button>
          <a class="saas-btn-primary" href="${escHtml(safeDigestUrl)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;display:inline-flex;align-items:center;">Broadcast on WhatsApp ↗</a>
        </div>
        <div id="bpdCardsList" style="overflow:auto;border-top:1px solid var(--line,#e2e8f0);padding-top:10px;display:flex;flex-direction:column;gap:6px;">
          ${(data.cards || []).map((c, idx) => {
            const phone = String(c.student?.parentPhone || '').trim();
            const url = phone
              ? buildDirectWaUrl(phone, c.whatsappText || '')
              : (/^https:\/\/wa\.me\//i.test(String(c.whatsappUrl || '')) ? c.whatsappUrl : '#');
            const bCount = Number(c.badgesCount ?? 0);
            return `
              <div data-bpd-idx="${idx}" style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:7px 10px;border:1px solid var(--line,#e2e8f0);border-radius:9px;background:var(--bg,#f8fafc);flex-wrap:wrap;">
                <div style="min-width:0;flex:1;">
                  <strong style="font-size:0.83rem;">${escHtml(c.student?.name || c.student?.enrollmentNo)}</strong>
                  <span style="font-size:0.74rem;color:var(--muted,#64748b);margin-left:6px;">${c.attendancePct !== null ? `${c.attendancePct}%` : '—'} · ${bCount} badge${bCount === 1 ? '' : 's'}</span>
                  <div style="font-size:0.72rem;color:${phone ? '#0f766e' : '#92400e'};margin-top:2px;">${phone ? `Parent: ${escHtml(phone)}` : 'No parent number yet'}</div>
                </div>
                <div style="display:flex;gap:6px;align-items:center;">
                  <button type="button" class="bpd-edit-phone-btn" data-bpd-idx="${idx}" style="padding:4px 8px;font-size:0.72rem;font-weight:700;border:1px solid var(--line-strong,#cbd5e1);border-radius:7px;background:var(--surface,#fff);color:var(--ink,#0f172a);cursor:pointer;">${phone ? 'Edit' : '+ Phone'}</button>
                  <a href="${escHtml(url)}" target="_blank" rel="noopener noreferrer" class="saas-btn-secondary bpd-send-link" data-bpd-idx="${idx}" style="padding:4px 10px;font-size:0.74rem;text-decoration:none;${phone ? 'border-color:#86efac;background:#f0fdf4;color:#166534;font-weight:700;' : ''}">${phone ? 'Send Direct ↗' : 'Send ↗'}</a>
                </div>
              </div>
            `;
          }).join('') || '<div class="empty-state" style="padding:12px;">No active students yet.</div>'}
        </div>
      </div>
    `;
    overlay.querySelector('#closeBpdModalBtn')?.addEventListener('click', close);
    overlay.querySelector('#bpdMonthSelect')?.addEventListener('change', (e) => {
      close();
      openBatchParentDigestModal(e.target.value);
    });
    overlay.querySelector('#bpdCopyDigestBtn')?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(data.digestText || '');
        showToast({ title: 'Club digest copied', subtitle: 'Ready to paste into your parent WhatsApp group.' });
      } catch {}
    });
    overlay.querySelectorAll('.bpd-edit-phone-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.bpdIdx);
        const card = (data.cards || [])[idx];
        if (!card?.student?.enrollmentNo) return;
        const encId = encodeURIComponent(card.student.enrollmentNo);
        const rosterMember = (appStore.get().rosterCache || []).find(m => m.enrollmentNo === card.student.enrollmentNo) || card.student;
        openEditParentContactModal(encId, rosterMember, () => {
          close();
          openBatchParentDigestModal(monthParam);
        });
      });
    });
  } catch (err) {
    close();
    showToast({ title: 'Could not load monthly digest', subtitle: err.message, isError: true });
  }
}

export function toggleRowMenu(btn, encId) {
  const menu = document.getElementById('rowActionMenu');
  if (openMenuEncId === encId && menu.classList.contains('open')) {
    closeRowMenu();
    return;
  }
  closeRowMenu();
  const allMembers = appStore.get().rosterCache || [];
  const member = allMembers.find(m => encodeURIComponent(m.enrollmentNo) === encId);
  if (!member) return;

  openMenuEncId = encId;
  btn.classList.add('is-open');

  menu.innerHTML = `
    <button type="button" class="row-menu-item" id="menuResetPwBtn">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
      Reset Password
    </button>
    ${member.status !== 'revoked' ? `
      <button type="button" class="row-menu-item" id="menuAwardBadgeBtn">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="6"/><path d="M15.477 12.89L17 22l-5-3-5 3 1.523-9.11"/></svg>
        Award Badge
      </button>
      <button type="button" class="row-menu-item" id="menuParentContactBtn">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92z"/></svg>
        Edit Parent Contact
      </button>
      <button type="button" class="row-menu-item" id="menuParentCardBtn">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
        Parent Progress Card
      </button>
      <button type="button" class="row-menu-item" id="menuParentConsentBtn">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
        DPDP Consent Link
      </button>
    ` : ''}
    ${member.status === 'revoked' ? '<button type="button" class="row-menu-item" id="menuRestoreBtn">Restore Member</button>' : ''}
    <div class="row-menu-divider"></div>
    <button type="button" class="row-menu-item danger" id="menuRemoveBtn">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>
      Remove Member
    </button>
  `;

  menu.querySelector('#menuResetPwBtn').addEventListener('click', () => {
    closeRowMenu();
    resetMemberPassword(encId, member);
  });
  menu.querySelector('#menuAwardBadgeBtn')?.addEventListener('click', () => {
    closeRowMenu();
    openBadgeDrawer(member.enrollmentNo);
  });
  menu.querySelector('#menuParentContactBtn')?.addEventListener('click', () => {
    closeRowMenu();
    openEditParentContactModal(encId, member);
  });
  menu.querySelector('#menuParentCardBtn')?.addEventListener('click', () => {
    closeRowMenu();
    openParentProgressCard(encId, member);
  });
  menu.querySelector('#menuParentConsentBtn')?.addEventListener('click', () => {
    closeRowMenu();
    openParentConsentLinkModal(encId, member);
  });
  menu.querySelector('#menuRestoreBtn')?.addEventListener('click', () => {
    closeRowMenu();
    setMemberRole(encId, 'member');
  });
  menu.querySelector('#menuRemoveBtn').addEventListener('click', () => {
    closeRowMenu();
    revokeMember(encId, member);
  });

  menu.classList.add('open');
  menu.setAttribute('aria-hidden', 'false');

  const rect = btn.getBoundingClientRect();
  const menuW = menu.offsetWidth || 176;
  const menuH = menu.offsetHeight || 96;
  const left = Math.max(12, Math.min(window.innerWidth - menuW - 12, rect.right - menuW));
  const openUp = rect.bottom + menuH + 8 > window.innerHeight;
  const top = openUp ? Math.max(12, rect.top - menuH - 6) : rect.bottom + 6;
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

export async function loadJoinRequests() {
  const box = document.getElementById('joinRequestsList');
  const countBadge = document.getElementById('joinReqCountBadge');
  const tabBadge = document.getElementById('mMembersPendingBadge');
  if (!box) return;
  try {
    const d = await apiRequest('/api/mentor/join-requests', { authScope: 'mentor', autoRedirectOn401: true });
    const all = d.requests || [];
    const pending = all.filter(r => r.status === 'pending');
    if (countBadge) countBadge.textContent = String(pending.length);
    if (tabBadge) {
      tabBadge.textContent = String(pending.length);
      tabBadge.style.display = pending.length > 0 ? 'inline-flex' : 'none';
    }
    if (!all.length) {
      box.innerHTML = '<div class="empty-state">No join applications yet. Students applying on the website appear here.</div>';
      return;
    }
    box.innerHTML = all.map(r => `
      <div class="cc-join-req-row">
        <div style="min-width:0;flex:1;">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <strong style="font-size:0.94rem;color:#0F172A;">${escHtml(r.studentName)}</strong>
            <span class="task-chip">${escHtml(r.enrollmentNo)}</span>
            ${r.gradeSection ? `<span class="task-chip">Grade ${escHtml(r.gradeSection)}</span>` : ''}
            <span class="task-chip ${r.status === 'approved' ? 'done' : r.status === 'rejected' ? 'high' : ''}">${escHtml(r.status)}</span>
          </div>
          ${r.email ? `<div style="font-size:0.78rem;color:#64748B;margin-top:3px;">${escHtml(r.email)}</div>` : ''}
          ${r.interestNote ? `<div class="cc-brief-note" style="margin-top:6px;">${escHtml(r.interestNote)}</div>` : ''}
        </div>
        ${r.status === 'pending' ? `
          <div style="display:flex;gap:8px;align-items:center;">
            <button type="button" class="saas-btn-primary" style="padding:6px 12px;font-size:0.78rem;" data-join-id="${escHtml(r._id)}" data-decision="approved">Approve &amp; Enroll</button>
            <button type="button" class="saas-btn-secondary" style="padding:6px 12px;font-size:0.78rem;color:#991B1B;border-color:#FECACA;" data-join-id="${escHtml(r._id)}" data-decision="rejected">Reject</button>
          </div>
        ` : `<span style="font-size:0.75rem;color:#64748B;">Reviewed by ${escHtml(r.reviewedBy || 'Mentor')}</span>`}
      </div>
    `).join('');

    box.querySelectorAll('button[data-join-id]').forEach(btn => {
      btn.addEventListener('click', () => decideJoinRequest(btn.getAttribute('data-join-id'), btn.getAttribute('data-decision')));
    });
  } catch (err) {
    box.innerHTML = `<div class="empty-state">${escHtml(err.message)}</div>`;
  }
}

export async function decideJoinRequest(id, decision) {
  try {
    const d = await apiRequest(`/api/mentor/join-requests/${encodeURIComponent(id)}/decision`, {
      authScope: 'mentor',
      method: 'POST',
      body: { decision },
      autoRedirectOn401: true
    });
    if (decision === 'approved') {
      const deliveryNote = d.emailSent
        ? 'Welcome email sent automatically. The student can also pick it up with their Claim Code.'
        : 'Student can claim this password on the club website with their Claim Code.';
      showToast({
        title: `${d.member?.name || d.member?.enrollmentNo} enrolled`,
        subtitle: deliveryNote,
        copyText: d.generatedPassword || ''
      });
      await loadMembers();
      if (moduleCallbacks.renderMentorOverview) moduleCallbacks.renderMentorOverview();
    } else {
      showToast({ title: 'Application declined', subtitle: 'The request has been marked rejected.' });
    }
    await loadJoinRequests();
  } catch (err) {
    showToast({ title: 'Could not process request', subtitle: err.message, isError: true });
  }
}

export async function loadClubBadges() {
  const box = document.getElementById('clubBadgesList');
  const countBadge = document.getElementById('badgeCountBadge');
  if (!box) return;
  try {
    const d = await apiRequest('/api/club-space/badges', { authScope: 'mentor', autoRedirectOn401: true });
    const list = d.badges || [];
    if (countBadge) countBadge.textContent = String(list.length);
    if (!list.length) {
      box.innerHTML = '<div class="empty-state">No achievement badges awarded yet. Click "+ Award Badge" to recognize top contributors.</div>';
      return;
    }
    box.innerHTML = `<div class="cc-badge-grid">${list.map(b => `
      <div class="cc-badge-card">
        <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:8px;">
          <div>
            <div style="font-size:0.72rem;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:#8B1D2C;">Achievement Badge</div>
            <div style="font-size:0.96rem;font-weight:700;color:#1B2A3A;margin-top:2px;">${escHtml(b.title)}</div>
          </div>
          <button type="button" class="delete-btn" title="Revoke badge" data-del-badge="${escHtml(b._id)}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/></svg>
          </button>
        </div>
        <div style="font-size:0.84rem;font-weight:600;color:#0F172A;">${escHtml(b.studentName || b.enrollmentNo)} <span style="color:#64748B;font-weight:500;">(${escHtml(b.enrollmentNo)})</span></div>
        ${b.note ? `<div style="font-size:0.78rem;color:#475569;line-height:1.4;">${escHtml(b.note)}</div>` : ''}
        ${renderCompetencyPillsHtml(b.competencyTags, b.sewaHours)}
        <div style="margin-top:6px;">
          <button type="button" class="saas-btn-secondary" style="padding:3px 9px;font-size:0.72rem;" data-edit-badge-meta="${escHtml(b._id)}">Tag PARAKH</button>
        </div>
      </div>
    `).join('')}</div>`;
    box.querySelectorAll('button[data-del-badge]').forEach(btn => {
      btn.addEventListener('click', () => deleteClubBadge(btn.getAttribute('data-del-badge')));
    });
    box.querySelectorAll('button[data-edit-badge-meta]').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-edit-badge-meta');
        const bd = list.find(x => String(x._id) === String(id));
        if (bd && window.openEditEntityMetaDrawer) {
          window.openEditEntityMetaDrawer('badge', bd._id, bd.title, bd.competencyTags || [], bd.sewaHours || 0);
        }
      });
    });
  } catch (err) {
    box.innerHTML = `<div class="empty-state">${escHtml(err.message)}</div>`;
  }
}

export async function deleteClubBadge(id) {
  try {
    await apiRequest(`/api/mentor/badges/${encodeURIComponent(id)}`, {
      authScope: 'mentor',
      method: 'DELETE',
      autoRedirectOn401: true
    });
    await loadClubBadges();
  } catch (err) {
    showToast({ title: 'Error', subtitle: err.message, isError: true });
  }
}

export function initMembersModule() {
  badgeDrawerCtrl = bindDrawer(
    'awardBadgeDrawer',
    'awardBadgeDrawerBackdrop',
    ['closeBadgeDrawerBtn', 'cancelBadgeDrawerBtn'],
    (preselectEnr) => {
      const errBox = document.getElementById('badgeDrawerError');
      if (errBox) errBox.className = 'status-msg';
      const sel = document.getElementById('badgeMemberSelect');
      const allMembers = appStore.get().rosterCache || [];
      const active = allMembers.filter(m => m.status !== 'revoked');
      sel.innerHTML = active.length
        ? active.map(m => `<option value="${escHtml(m.enrollmentNo)}">${escHtml(m.name ? `${m.name} (${m.enrollmentNo})` : m.enrollmentNo)}</option>`).join('')
        : '<option value="">No active members found</option>';
      if (preselectEnr) sel.value = preselectEnr;
      if (!sel._ccEnhanced) enhanceCustomSelect(sel, { variant: 'default' });
      else syncCustomSelect(sel);
    }
  );

  document.getElementById('openAddDrawerBtn')?.addEventListener('click', openAddDrawer);
  document.getElementById('openBatchParentDigestBtn')?.addEventListener('click', () => openBatchParentDigestModal());
  document.getElementById('closeAddDrawerBtn')?.addEventListener('click', closeAddDrawer);
  document.getElementById('cancelAddDrawerBtn')?.addEventListener('click', closeAddDrawer);
  document.getElementById('addMemberDrawerBackdrop')?.addEventListener('click', closeAddDrawer);
  registerEscClose(closeAddDrawer);
  registerEscClose(closeRowMenu);

  document.getElementById('openAwardBadgeBtn')?.addEventListener('click', () => openBadgeDrawer());
  document.getElementById('memberSearchInput')?.addEventListener('input', renderMembersTable);
  document.getElementById('memberRoleFilter')?.addEventListener('change', renderMembersTable);

  document.getElementById('addMemberForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = document.getElementById('addDrawerError');
    const enrollEl = document.getElementById('addEnrollInput');
    const nameEl = document.getElementById('addNameInput');
    const gradeEl = document.getElementById('addGradeInput');
    const sectionEl = document.getElementById('addSectionInput');
    const houseEl = document.getElementById('addHouseSelect');
    const roleEl = document.getElementById('addRoleSelect');
    const parentPhoneEl = document.getElementById('addParentPhoneInput');
    const guardianEmailEl = document.getElementById('addGuardianEmailInput');
    const submitBtn = document.getElementById('submitAddMemberBtn');

    errBox.textContent = '';
    errBox.className = 'status-msg';
    submitBtn.disabled = true;
    submitBtn.textContent = 'Adding…';

    try {
      const d = await apiRequest('/api/mentor/members', {
        authScope: 'mentor',
        method: 'POST',
        body: {
          enrollmentNo: enrollEl.value,
          name: nameEl.value,
          grade: gradeEl.value,
          section: sectionEl.value,
          house: houseEl?.value || '',
          role: roleEl.value,
          parentPhone: parentPhoneEl?.value.trim() || '',
          guardianEmail: guardianEmailEl?.value.trim() || ''
        },
        autoRedirectOn401: true
      });

      const addedEnroll = d.member?.enrollmentNo || enrollEl.value.trim().toUpperCase();
      const addedName = d.member?.name || nameEl.value.trim();

      enrollEl.value = '';
      nameEl.value = '';
      gradeEl.value = '';
      sectionEl.value = '';
      if (parentPhoneEl) parentPhoneEl.value = '';
      if (guardianEmailEl) guardianEmailEl.value = '';
      if (houseEl) {
        houseEl.value = '';
        syncCustomSelect(houseEl);
      }
      roleEl.value = 'member';
      syncCustomSelect(roleEl);
      closeAddDrawer();
      await loadMembers();
      if (moduleCallbacks.renderMentorOverview) moduleCallbacks.renderMentorOverview();

      showToast({
        title: `New password for ${addedEnroll}`,
        subtitle: addedName ? `${addedName} added to the club roster.` : 'Member added to the club roster.',
        copyText: d.generatedPassword || ''
      });
    } catch (err) {
      errBox.textContent = err.message;
      errBox.className = 'status-msg error';
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Add Member';
    }
  });

  document.getElementById('awardBadgeForm')?.addEventListener('submit', async e => {
    e.preventDefault();
    const errBox = document.getElementById('badgeDrawerError');
    errBox.className = 'status-msg';
    try {
      const d = await apiRequest('/api/mentor/badges', {
        authScope: 'mentor',
        method: 'POST',
        body: {
          enrollmentNo: document.getElementById('badgeMemberSelect').value,
          title: document.getElementById('badgeTitleInput').value.trim(),
          note: document.getElementById('badgeNoteInput').value.trim(),
          competencyTags: getSelectedCompetencies('badgeCompPicker'),
          sewaHours: Number(document.getElementById('badgeSewaInput')?.value || 0)
        },
        autoRedirectOn401: true
      });
      e.target.reset();
      setSelectedCompetencies('badgeCompPicker', []);
      closeBadgeDrawer();
      showToast({
        title: 'Badge awarded!',
        subtitle: `${d.badge?.title} granted to ${d.badge?.studentName || d.badge?.enrollmentNo}`
      });
      await loadClubBadges();
    } catch (ex) {
      errBox.textContent = ex.message;
      errBox.className = 'status-msg error';
    }
  });

  bulkDrawerCtrl = bindDrawer(
    'bulkImportDrawer',
    'bulkImportDrawerBackdrop',
    ['closeBulkImportDrawerBtn', 'cancelBulkImportDrawerBtn'],
    () => {
      const st = document.getElementById('bulkImportStatus');
      if (st) st.className = 'status-msg';
    }
  );
  document.getElementById('openBulkCsvDrawerBtn')?.addEventListener('click', () => bulkDrawerCtrl?.open());
  document.getElementById('downloadCsvTplBtn')?.addEventListener('click', () => downloadSampleCsvTemplate(false));
  document.getElementById('bulkCsvFileInput')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    const ta = document.getElementById('bulkCsvTextarea');
    if (ta) ta.value = text;
    e.target.value = '';
  });

  document.getElementById('closeMentorSlipsModalBtn')?.addEventListener('click', () => {
    const modal = document.getElementById('ccMentorSlipsModal');
    if (modal) modal.style.display = 'none';
  });
  document.getElementById('printMentorSlipsBtn')?.addEventListener('click', () => printCredentialSlips());

  document.getElementById('printPendingSlipsBtn')?.addEventListener('click', async () => {
    try {
      const d = await apiRequest('/api/mentor/members/issue-pending-slips', {
        authScope: 'mentor',
        method: 'POST',
        autoRedirectOn401: true
      });
      const slips = d.slips || [];
      if (!slips.length) {
        showToast({ title: 'All active students have already signed in', subtitle: 'Use Bulk CSV Import or individual Reset Password for specific slips.' });
        return;
      }
      openMentorSlipsModal(slips, `Generated ${slips.length} fresh credential slip${slips.length === 1 ? '' : 's'} for unactivated members.`);
    } catch (err) {
      showToast({ title: 'Could not issue slips', subtitle: err.message, isError: true });
    }
  });

  document.getElementById('bulkImportForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const statusEl = document.getElementById('bulkImportStatus');
    const btn = document.getElementById('submitBulkImportBtn');
    const raw = document.getElementById('bulkCsvTextarea')?.value || '';
    const rows = parseStudentCsvText(raw);
    if (!rows.length) {
      if (statusEl) {
        statusEl.textContent = 'No valid CSV rows found. Include at least enrollmentNo and student name.';
        statusEl.className = 'status-msg error';
      }
      return;
    }
    if (btn) { btn.disabled = true; btn.textContent = 'Importing…'; }
    try {
      const d = await apiRequest('/api/mentor/members/bulk-import', {
        authScope: 'mentor',
        method: 'POST',
        body: {
          rows,
          resetExisting: Boolean(document.getElementById('bulkResetExistingCheck')?.checked)
        },
        autoRedirectOn401: true
      });
      closeBulkImportDrawer();
      await loadMembers();
      if (moduleCallbacks.renderMentorOverview) moduleCallbacks.renderMentorOverview();
      showToast({
        title: `Imported ${d.importedCount} new · updated ${d.updatedCount}`,
        subtitle: d.skippedCount ? `${d.skippedCount} row(s) skipped.` : 'Credential slips ready to print.'
      });
      if (Array.isArray(d.credentials) && d.credentials.length) {
        openMentorSlipsModal(
          d.credentials,
          `Imported ${d.importedCount} new, updated ${d.updatedCount} existing${d.skippedCount ? `, skipped ${d.skippedCount}` : ''}.`
        );
      }
    } catch (err) {
      if (statusEl) {
        statusEl.textContent = err.message;
        statusEl.className = 'status-msg error';
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Import & Generate Slips'; }
    }
  });
}
