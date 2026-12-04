import { escHtml } from '/js/api-client.js';
import {
  API, token, state, callbacks, getInitials, fmtRoleLabel,
  showSaasToast, openConfirmModal, bindDashDrawer,
  closeRowMenu, enhanceCustomSelect, syncCustomSelect
} from './mentor-state.js';

let badgeDrawerCtrl = null;

export function openAddDrawer() {
  document.getElementById('addDrawerError').textContent = '';
  document.getElementById('addDrawerError').className = 'status-msg';
  document.getElementById('addMemberDrawerBackdrop').classList.add('open');
  document.getElementById('addMemberDrawer').classList.add('open');
  setTimeout(() => document.getElementById('addEnrollInput').focus(), 120);
}

export function closeAddDrawer() {
  document.getElementById('addMemberDrawerBackdrop').classList.remove('open');
  document.getElementById('addMemberDrawer').classList.remove('open');
}

export function openBadgeDrawer(preselectEnr) {
  if (badgeDrawerCtrl) badgeDrawerCtrl.open(preselectEnr);
}

export function closeBadgeDrawer() {
  if (badgeDrawerCtrl) badgeDrawerCtrl.close();
}

export async function loadMembers() {
  const tbody = document.getElementById('memberRosterBody');
  try {
    const res = await fetch(`${API}/api/mentor/members`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Failed to load members');
    state.allMembers = data.members || [];
    const activeCount = state.allMembers.filter(m => m.status !== 'revoked').length;
    document.getElementById('memberCountBadge').textContent = `${activeCount} active`;
    renderMembersTable();
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="6"><div class="empty-state">${escHtml(err.message)}</div></td></tr>`;
  }
}

export function renderMembersTable() {
  const tbody = document.getElementById('memberRosterBody');
  const query = (document.getElementById('memberSearchInput')?.value || '').trim().toLowerCase();
  const roleFilter = document.getElementById('memberRoleFilter')?.value || 'all';

  const filtered = state.allMembers.filter(m => {
    const role = m.role || 'member';
    if (roleFilter !== 'all' && role !== roleFilter) return false;
    if (query) {
      const hay = `${m.name || ''} ${m.enrollmentNo || ''}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  if (!state.allMembers.length) {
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
      : '—';

    let dotClass = 'is-pending';
    let statusLabel = 'Not signed in yet';
    if (isRevoked) {
      dotClass = 'is-revoked';
      statusLabel = 'Revoked';
    } else if (m.lastLoginAt) {
      dotClass = 'is-active';
      const dt = new Date(m.lastLoginAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
      statusLabel = `Active (${dt})`;
    }

    const encId = encodeURIComponent(m.enrollmentNo);
    return `
      <tr class="${isRevoked ? 'is-revoked' : ''}">
        <td>
          <div class="member-cell">
            <span class="member-avatar">${escHtml(initials)}</span>
            <span class="member-name">${escHtml(displayName)}</span>
          </div>
        </td>
        <td><span class="enroll-mono">${escHtml(m.enrollmentNo)}</span></td>
        <td><span class="grade-text">${escHtml(gradeSec)}</span></td>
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
    enhanceCustomSelect(sel, { variant: 'pill' });
  });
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
    const res = await fetch(`${API}/api/mentor/members/${encEnrollmentNo}/role`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ role })
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || 'Role update failed');
    showSaasToast({
      title: `Role updated to ${fmtRoleLabel(role)}`,
      subtitle: d.message || ''
    });
    await loadMembers();
    return true;
  } catch (err) {
    showSaasToast({ title: 'Role update failed', subtitle: err.message, isError: true });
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
    const res = await fetch(`${API}/api/mentor/members/${encEnrollmentNo}/reset-password`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}` }
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || 'Failed to reset password');
    showSaasToast({
      title: `New password for ${d.enrollmentNo || decodeURIComponent(encEnrollmentNo)}`,
      subtitle: 'Share this sign-in code with the student.',
      copyText: d.generatedPassword || ''
    });
  } catch (err) {
    showSaasToast({ title: 'Could not reset password', subtitle: err.message, isError: true });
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
    const res = await fetch(`${API}/api/mentor/members/${encEnrollmentNo}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${token}` }
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || 'Failed to remove member');
    showSaasToast({ title: 'Member removed', subtitle: `${label} was removed from the roster.` });
    loadMembers();
  } catch (err) {
    showSaasToast({ title: 'Could not remove member', subtitle: err.message, isError: true });
  }
}

export function toggleRowMenu(btn, encId) {
  const menu = document.getElementById('rowActionMenu');
  if (state.openMenuEncId === encId && menu.classList.contains('open')) {
    closeRowMenu();
    return;
  }
  closeRowMenu();
  const member = state.allMembers.find(m => encodeURIComponent(m.enrollmentNo) === encId);
  if (!member) return;

  state.openMenuEncId = encId;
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
  const awardBtn = menu.querySelector('#menuAwardBadgeBtn');
  if (awardBtn) {
    awardBtn.addEventListener('click', () => {
      closeRowMenu();
      openBadgeDrawer(member.enrollmentNo);
    });
  }
  const restoreBtn = menu.querySelector('#menuRestoreBtn');
  if (restoreBtn) {
    restoreBtn.addEventListener('click', () => {
      closeRowMenu();
      setMemberRole(encId, 'member');
    });
  }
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
    const res = await fetch(`${API}/api/mentor/join-requests`, { headers: { 'Authorization': `Bearer ${token}` } });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || 'Could not load join applications');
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
    const res = await fetch(`${API}/api/mentor/join-requests/${encodeURIComponent(id)}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({ decision })
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || 'Action failed');
    if (decision === 'approved') {
      const deliveryNote = d.emailSent
        ? 'Welcome email sent automatically. The student can also pick it up with their Claim Code.'
        : 'Student can claim this password on the club website with their Claim Code.';
      showSaasToast({
        title: `${d.member?.name || d.member?.enrollmentNo} enrolled`,
        subtitle: deliveryNote,
        copyText: d.generatedPassword || ''
      });
      await loadMembers();
      callbacks.renderMentorOverview();
    } else {
      showSaasToast({ title: 'Application declined', subtitle: 'The request has been marked rejected.' });
    }
    await loadJoinRequests();
  } catch (err) {
    showSaasToast({ title: 'Could not process request', subtitle: err.message, isError: true });
  }
}

export async function loadClubBadges() {
  const box = document.getElementById('clubBadgesList');
  const countBadge = document.getElementById('badgeCountBadge');
  if (!box) return;
  try {
    const res = await fetch(`${API}/api/club-space/badges`, { headers: { 'Authorization': `Bearer ${token}` } });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || 'Could not load badges');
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
      </div>
    `).join('')}</div>`;
    box.querySelectorAll('button[data-del-badge]').forEach(btn => {
      btn.addEventListener('click', () => deleteClubBadge(btn.getAttribute('data-del-badge')));
    });
  } catch (err) {
    box.innerHTML = `<div class="empty-state">${escHtml(err.message)}</div>`;
  }
}

export async function deleteClubBadge(id) {
  try {
    const res = await fetch(`${API}/api/mentor/badges/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) throw new Error('Could not remove badge');
    await loadClubBadges();
  } catch (err) {
    showSaasToast({ title: 'Error', subtitle: err.message, isError: true });
  }
}

export function initRosterModule() {
  badgeDrawerCtrl = bindDashDrawer(
    'awardBadgeDrawer', 'awardBadgeDrawerBackdrop',
    ['closeBadgeDrawerBtn', 'cancelBadgeDrawerBtn'],
    (preselectEnr) => {
      document.getElementById('badgeDrawerError').className = 'status-msg';
      const sel = document.getElementById('badgeMemberSelect');
      const active = (state.allMembers || []).filter(m => m.status !== 'revoked');
      sel.innerHTML = active.length
        ? active.map(m => `<option value="${escHtml(m.enrollmentNo)}">${escHtml(m.name ? `${m.name} (${m.enrollmentNo})` : m.enrollmentNo)}</option>`).join('')
        : '<option value="">No active members found</option>';
      if (preselectEnr) sel.value = preselectEnr;
      if (!sel._ccEnhanced) enhanceCustomSelect(sel, { variant: 'default' });
      else syncCustomSelect(sel);
    }
  );

  document.getElementById('openAddDrawerBtn').addEventListener('click', openAddDrawer);
  document.getElementById('closeAddDrawerBtn').addEventListener('click', closeAddDrawer);
  document.getElementById('cancelAddDrawerBtn').addEventListener('click', closeAddDrawer);
  document.getElementById('addMemberDrawerBackdrop').addEventListener('click', closeAddDrawer);
  document.getElementById('openAwardBadgeBtn').addEventListener('click', () => openBadgeDrawer());

  document.getElementById('memberSearchInput').addEventListener('input', renderMembersTable);
  document.getElementById('memberRoleFilter').addEventListener('change', renderMembersTable);

  document.getElementById('addMemberForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = document.getElementById('addDrawerError');
    const enrollEl = document.getElementById('addEnrollInput');
    const nameEl = document.getElementById('addNameInput');
    const gradeEl = document.getElementById('addGradeInput');
    const sectionEl = document.getElementById('addSectionInput');
    const roleEl = document.getElementById('addRoleSelect');
    const submitBtn = document.getElementById('submitAddMemberBtn');

    errBox.textContent = '';
    errBox.className = 'status-msg';
    submitBtn.disabled = true;
    submitBtn.textContent = 'Adding…';

    try {
      const res = await fetch(`${API}/api/mentor/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
        body: JSON.stringify({
          enrollmentNo: enrollEl.value,
          name: nameEl.value,
          grade: gradeEl.value,
          section: sectionEl.value,
          role: roleEl.value
        })
      });
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || 'Failed to add member');

      const addedEnroll = d.member?.enrollmentNo || enrollEl.value.trim().toUpperCase();
      const addedName = d.member?.name || nameEl.value.trim();

      enrollEl.value = '';
      nameEl.value = '';
      gradeEl.value = '';
      sectionEl.value = '';
      roleEl.value = 'member';
      syncCustomSelect(roleEl);
      closeAddDrawer();
      await loadMembers();
      callbacks.renderMentorOverview();

      showSaasToast({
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

  document.getElementById('awardBadgeForm').addEventListener('submit', async e => {
    e.preventDefault();
    const errBox = document.getElementById('badgeDrawerError');
    errBox.className = 'status-msg';
    try {
      const res = await fetch(`${API}/api/mentor/badges`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
        body: JSON.stringify({
          enrollmentNo: document.getElementById('badgeMemberSelect').value,
          title: document.getElementById('badgeTitleInput').value.trim(),
          note: document.getElementById('badgeNoteInput').value.trim()
        })
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'Could not award badge');
      e.target.reset();
      closeBadgeDrawer();
      showSaasToast({ title: 'Badge awarded!', subtitle: `${d.badge?.title} granted to ${d.badge?.studentName || d.badge?.enrollmentNo}` });
      await loadClubBadges();
    } catch (ex) {
      errBox.textContent = ex.message;
      errBox.className = 'status-msg error';
    }
  });
}
