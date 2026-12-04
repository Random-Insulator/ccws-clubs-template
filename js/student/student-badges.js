import { apiRequest, escHtml } from '../api-client.js';
import { state, getToken, formatRole } from './student-state.js';
import { loadStudentAttendance } from './student-calendar.js';

export async function loadStudentBadges() {
  const tok = getToken();
  const myGrid = document.getElementById('studentMyBadgesGrid');
  const clubGrid = document.getElementById('studentClubBadgesGrid');
  if (!tok || !state.currentStudentSession) return [];
  try {
    const d = await apiRequest('/api/club-space/badges', { token: tok });
    const all = d.badges || [];
    const myId = state.currentStudentSession.enrollmentNo;
    const mine = all.filter(b => b.enrollmentNo === myId);
    state.studentBadgesCache = mine;

    const renderCards = items => `<div class="cc-badge-grid">${items.map(b => `
      <div class="cc-badge-card">
        <div style="font-size:0.72rem;font-weight:800;text-transform:uppercase;letter-spacing:0.05em;color:#8B1D2C;">Achievement Badge</div>
        <div style="font-size:1rem;font-weight:700;color:#1B2A3A;">${escHtml(b.title)}</div>
        <div style="font-size:0.82rem;font-weight:600;color:#0F172A;">${escHtml(b.studentName || b.enrollmentNo)}</div>
        ${b.note ? `<div style="font-size:0.78rem;color:#475569;">${escHtml(b.note)}</div>` : ''}
        <div style="font-size:0.72rem;color:#64748B;margin-top:auto;">Awarded by ${escHtml(b.awardedBy || 'Club Mentor')}</div>
      </div>
    `).join('')}</div>`;

    if (myGrid) {
      myGrid.innerHTML = mine.length
        ? renderCards(mine)
        : '<p style="color:#64748b;font-size:13.5px;">You have not earned a badge in this club yet. Keep participating!</p>';
    }
    if (clubGrid) {
      clubGrid.innerHTML = all.length
        ? renderCards(all)
        : '<p style="color:#64748b;font-size:13.5px;">No club badges awarded yet.</p>';
    }
    return mine;
  } catch (err) {
    if (myGrid) myGrid.innerHTML = `<p style="color:#991B1B;font-size:13px;">${escHtml(err.message)}</p>`;
    return [];
  }
}

export async function openCertificateModal() {
  if (!state.currentStudentSession) return;
  await Promise.all([loadStudentAttendance(), loadStudentBadges()]);
  const sess = state.currentStudentSession;
  const info = sess.clubInfo || {};
  const clubLabel = (info.name || sess.clubId || 'Cambridge') + ' Club';
  const studentName = sess.studentName || sess.enrollmentNo;
  const pct = state.studentAttendanceCache.myAttendancePct !== null && state.studentAttendanceCache.myAttendancePct !== undefined
    ? `${state.studentAttendanceCache.myAttendancePct}%`
    : 'Active';

  document.getElementById('certStudentName').textContent = studentName;
  document.getElementById('certStudentMeta').textContent = [
    sess.enrollmentNo,
    sess.grade ? `Grade ${sess.grade}${sess.section || ''}` : '',
    formatRole(sess.memberRole)
  ].filter(Boolean).join(' · ');
  document.getElementById('certClubName').textContent = clubLabel;
  document.getElementById('certMentorName').textContent = info.mentorName || 'Club Mentor';
  document.getElementById('certIssuedDate').textContent = new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
  document.getElementById('certStatsRow').innerHTML = `
    <div><strong>Role:</strong> ${escHtml(formatRole(sess.memberRole))}</div>
    <div><strong>Attendance:</strong> ${escHtml(pct)}</div>
    <div><strong>Badges:</strong> ${state.studentBadgesCache.length}</div>
  `;
  document.getElementById('certBadgesRow').innerHTML = state.studentBadgesCache.length
    ? `<strong>Earned Honors:</strong> ${state.studentBadgesCache.map(b => escHtml(b.title)).join(' &bull; ')}`
    : 'Recognized for consistent participation and team spirit.';
  document.getElementById('ccCertBackdrop').classList.add('is-open');
}

export function initCertificateModal() {
  const closeCert = () => {
    document.getElementById('ccCertBackdrop')?.classList.remove('is-open');
    document.body.classList.remove('cc-printing-cert');
  };
  document.getElementById('openCertModalBtn')?.addEventListener('click', openCertificateModal);
  document.getElementById('openCertBtnFromBadges')?.addEventListener('click', openCertificateModal);
  document.getElementById('closeCertModalBtn')?.addEventListener('click', closeCert);
  document.getElementById('ccCertBackdrop')?.addEventListener('click', closeCert);
  document.getElementById('printCertBtn')?.addEventListener('click', () => {
    document.body.classList.add('cc-printing-cert');
    window.print();
    setTimeout(() => document.body.classList.remove('cc-printing-cert'), 500);
  });
}
