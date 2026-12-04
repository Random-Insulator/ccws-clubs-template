import { apiRequest, escHtml } from '../api-client.js';
import { TOKEN_KEY, state, applyStudentClubWaves, showLoginError } from './student-state.js';
import { loadStudentTasks, toggleStudentTask, loadStudentPolls, voteStudentPoll } from './student-tasks.js';
import { loadStudentAttendance, loadStudentCalendarWorkspace, initStudentAttendanceForm } from './student-calendar.js';
import { loadStudentResources } from './student-resources.js';
import {
  loadStudentOverviewChat,
  loadStudentPeers,
  selectStudentChatChannel,
  onStudentFileSelect,
  clearStudentAttachment,
  loadStudentMessages,
  refreshStudentChatUnreads,
  initStudentChatForm
} from './student-chat.js';
import { loadStudentBadges, initCertificateModal } from './student-badges.js';

const loginView = document.getElementById('loginView');
const memberHub = document.getElementById('memberHub');
const clubSelect = document.getElementById('clubSelect');
const submitBtn = document.getElementById('loginSubmitBtn');

async function loadStudentActivities() {
  if (!state.currentStudentSession) return;
  const grid = document.getElementById('studentActivitiesGrid');
  try {
    const data = await apiRequest(`/api/activities/${encodeURIComponent(state.currentStudentSession.clubId)}`);
    state.studentActsCache = Array.isArray(data) ? data : [];
    if (grid) {
      if (!state.studentActsCache.length) {
        grid.innerHTML = '<div class="s-panel-card" style="grid-column:1/-1; color:#64748B;">No published activities for this club yet.</div>';
      } else {
        grid.innerHTML = state.studentActsCache.map(a => `
          <div class="s-act-card">
            ${a.img ? `<img class="s-act-img" src="${escHtml(a.img)}" alt="${escHtml(a.title)}" loading="lazy" />` : ''}
            <div class="s-act-body">
              <div class="s-act-meta">${escHtml(a.tag || 'Activity')}${a.date ? ` · ${escHtml(a.date)}` : ''}</div>
              <div class="s-act-title">${escHtml(a.title)}</div>
              ${a.desc ? `<div class="s-act-desc">${escHtml(a.desc)}</div>` : ''}
            </div>
          </div>
        `).join('');
      }
    }
  } catch {}
  renderStudentOverview();
}

function renderStudentOverview() {
  const recWrap = document.getElementById('sOverviewRecent');
  const subWrap = document.getElementById('sOverviewSubmissions');
  if (!recWrap || !subWrap || !state.currentStudentSession) return;

  const myEnroll = state.currentStudentSession.enrollmentNo;
  const openTasks = (state.studentTasksCache || []).filter(t => !(t.assignedTo === 'all' ? t.studentDone : t.status === 'done'));
  const doneTasks = (state.studentTasksCache || []).filter(t => (t.assignedTo === 'all' ? t.studentDone : t.status === 'done'));

  const setStat = (id, v) => {
    const el = document.getElementById(id);
    if (!el) return;
    if (window.ccwsAnimateCount) window.ccwsAnimateCount(el, v);
    else el.textContent = v;
  };
  setStat('sStatOpenTasks', openTasks.length);
  setStat('sStatSubmitted', doneTasks.length);
  setStat('sStatPolls', (state.studentPollsCache || []).length);
  setStat('sStatActivities', (state.studentActsCache || []).length);

  const recent = [];
  const pinned = [...(state.studentGroupMsgsCache || [])].reverse().find(m => m.pinned);
  if (pinned) {
    recent.push(`
      <div class="cc-brief-row" style="cursor:pointer;" onclick="switchStudentTab('chat')">
        <div style="min-width:0; flex:1;">
          <div class="cc-brief-row-title">Pinned Announcement · ${escHtml(pinned.senderName)}</div>
          <div class="cc-brief-row-meta">${escHtml(pinned.body.slice(0, 120))}</div>
        </div>
        <span class="cc-brief-pill">Pinned</span>
      </div>
    `);
  }
  (state.studentPollsCache || []).slice(0, 2).forEach(p => {
    recent.push(`
      <div class="cc-brief-row" style="cursor:pointer;" onclick="switchStudentTab('tasks')">
        <div style="min-width:0; flex:1;">
          <div class="cc-brief-row-title">Poll: ${escHtml(p.question)}</div>
          <div class="cc-brief-row-meta">${p.totalVotes || 0} vote${p.totalVotes === 1 ? '' : 's'} cast</div>
        </div>
        <span class="cc-brief-pill">Vote →</span>
      </div>
    `);
  });
  (state.studentActsCache || []).slice(0, 3).forEach(a => {
    recent.push(`
      <div class="cc-brief-row" style="cursor:pointer;" onclick="switchStudentTab('activities')">
        <div style="min-width:0; flex:1;">
          <div class="cc-brief-row-title">${escHtml(a.title)}</div>
          <div class="cc-brief-row-meta">${escHtml(a.tag || 'Activity')} · ${escHtml(a.date || '')}</div>
        </div>
        <span class="cc-brief-pill is-done">Live</span>
      </div>
    `);
  });
  recWrap.innerHTML = recent.length
    ? recent.slice(0, 3).join('')
    : '<div style="padding:22px; color:#64748B; font-size:13.5px;">No recent club updates right now. Check Group Chat or Club Activities.</div>';

  const subItems = [];
  doneTasks.slice(0, 3).forEach(t => {
    const entry = (t.completedBy || []).find(c => c.enrollmentNo === myEnroll);
    const dt = entry?.completedAt ? new Date(entry.completedAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : 'Completed';
    subItems.push(`
      <div class="cc-brief-row">
        <div style="min-width:0; flex:1;">
          <div class="cc-brief-row-title">${escHtml(t.title)}</div>
          <div class="cc-brief-row-meta">Submitted · ${escHtml(dt)}</div>
          ${entry?.note ? `<div class="cc-brief-note">${escHtml(entry.note)}</div>` : ''}
        </div>
        <span class="cc-brief-pill is-done">Submitted ✓</span>
      </div>
    `);
  });
  openTasks.slice(0, 3).forEach(t => {
    subItems.push(`
      <div class="cc-brief-row" style="cursor:pointer;" onclick="switchStudentTab('tasks')">
        <div style="min-width:0; flex:1;">
          <div class="cc-brief-row-title">${escHtml(t.title)}</div>
          <div class="cc-brief-row-meta">${t.dueDate ? `Due ${escHtml(t.dueDate)}` : 'Open task'} · Tap to submit</div>
        </div>
        <span class="cc-brief-pill is-pending">To Do</span>
      </div>
    `);
  });
  subWrap.innerHTML = subItems.length
    ? subItems.slice(0, 3).join('')
    : '<div style="padding:22px; color:#64748B; font-size:13.5px;">No tasks assigned yet.</div>';
}

function switchStudentTab(tab) {
  document.getElementById('sTabOverview').classList.toggle('is-active', tab === 'overview');
  document.getElementById('sTabTasks').classList.toggle('is-active', tab === 'tasks');
  document.getElementById('sTabCalendar').classList.toggle('is-active', tab === 'calendar');
  document.getElementById('sTabResources').classList.toggle('is-active', tab === 'resources');
  document.getElementById('sTabChat').classList.toggle('is-active', tab === 'chat');
  document.getElementById('sTabActivities').classList.toggle('is-active', tab === 'activities');
  document.getElementById('sTabBadges').classList.toggle('is-active', tab === 'badges');
  const views = {
    overview: document.getElementById('sViewOverview'),
    tasks: document.getElementById('sViewTasks'),
    calendar: document.getElementById('sViewCalendar'),
    resources: document.getElementById('sViewResources'),
    chat: document.getElementById('sViewChat'),
    activities: document.getElementById('sViewActivities'),
    badges: document.getElementById('sViewBadges')
  };
  Object.entries(views).forEach(([k, el]) => {
    if (!el) return;
    if (k === tab) {
      el.style.display = 'block';
      el.classList.remove('para-tab-animate');
      void el.offsetWidth;
      el.classList.add('para-tab-animate');
    } else {
      el.style.display = 'none';
    }
  });

  if (state.currentStudentSession) applyStudentClubWaves(state.currentStudentSession.clubId);

  if (state.studentChatTimer) { clearInterval(state.studentChatTimer); state.studentChatTimer = null; }
  if (tab === 'overview') {
    loadStudentPolls(renderStudentOverview);
    loadStudentTasks(renderStudentOverview);
    loadStudentActivities();
    loadStudentOverviewChat(renderStudentOverview);
    loadStudentAttendance();
    refreshStudentChatUnreads();
  }
  if (tab === 'tasks') {
    loadStudentTasks(renderStudentOverview);
    loadStudentPolls(renderStudentOverview);
  }
  if (tab === 'calendar') loadStudentCalendarWorkspace();
  if (tab === 'resources') loadStudentResources();
  if (tab === 'chat') {
    loadStudentPeers().then(() => loadStudentMessages());
    state.studentChatTimer = setInterval(() => loadStudentMessages(true), 5000);
  }
  if (tab === 'activities') loadStudentActivities();
  if (tab === 'badges') loadStudentBadges();
}

function renderHub(data) {
  state.currentStudentSession = data;
  document.body.classList.add('dashboard-mode');
  loginView.style.display = 'none';
  memberHub.style.display = 'block';

  const info = data.clubInfo || {};
  const rawStu = String(data.studentName || data.enrollmentNo || 'Student').trim();
  const firstTokenStu = rawStu.split(/\s+/)[0].replace(/[^a-zA-Z'-]/g, '') || 'there';
  const firstName = firstTokenStu.charAt(0).toUpperCase() + firstTokenStu.slice(1);
  const hr = new Date().getHours();
  const part = hr < 12 ? 'Good morning' : hr < 17 ? 'Good afternoon' : 'Good evening';
  document.getElementById('sHeroGreeting').innerHTML = `${part}, <span class="cc-club-name-accent">${escHtml(firstName)}</span>`;

  const clubDisplay = (info.name || data.clubId || 'Club') + ' Club';
  document.getElementById('hubClubMeta').textContent = [
    clubDisplay,
    info.mentorName ? `Mentor: ${info.mentorName}` : '',
    `${data.memberCount || 1} member${data.memberCount === 1 ? '' : 's'}`,
    info.timings || ''
  ].filter(Boolean).join(' · ');

  const clubLink = document.getElementById('hubClubPageLink');
  if (clubLink) clubLink.href = info.link ? info.link : 'explore.html';

  applyStudentClubWaves(data.clubId);
  setTimeout(() => applyStudentClubWaves(data.clubId), 60);

  switchStudentTab('overview');
}

function initClubSelect() {
  const selectEl = document.getElementById('clubSelect');
  const wrap = document.getElementById('clubSelectCustomWrap');
  const menu = document.getElementById('ccSelectMenu');
  if (!selectEl || !wrap || !menu) return;

  selectEl.classList.add('cc-native-hidden');
  selectEl.tabIndex = -1;

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'cc-select-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.innerHTML = '<span class="cc-select-label"></span><svg class="cc-select-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>';
  wrap.appendChild(trigger);

  function sync() {
    const opt = selectEl.options[selectEl.selectedIndex];
    trigger.querySelector('.cc-select-label').textContent = opt ? opt.textContent : 'Select your club';
    trigger.classList.toggle('is-placeholder', !selectEl.value);
  }
  window.__syncStudentClubSelect = sync;
  function closeMenu() {
    menu.classList.remove('open');
    trigger.classList.remove('is-open');
    trigger.setAttribute('aria-expanded', 'false');
  }
  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    if (menu.classList.contains('open')) { closeMenu(); return; }
    menu.innerHTML = Array.from(selectEl.options).filter(o => !o.disabled).map(opt => {
      const isSel = opt.value === selectEl.value;
      return `<button type="button" role="option" class="cc-select-option ${isSel ? 'is-selected' : ''}" data-val="${escHtml(opt.value)}"><span>${escHtml(opt.textContent)}</span><svg class="cc-select-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg></button>`;
    }).join('');
    menu.querySelectorAll('.cc-select-option').forEach(btn => {
      btn.addEventListener('click', () => {
        selectEl.value = btn.getAttribute('data-val');
        selectEl.dispatchEvent(new Event('change', { bubbles: true }));
        sync();
        closeMenu();
      });
    });
    menu.classList.add('open');
    trigger.classList.add('is-open');
    trigger.setAttribute('aria-expanded', 'true');
    const rect = trigger.getBoundingClientRect();
    menu.style.minWidth = `${rect.width}px`;
    menu.style.left = `${rect.left}px`;
    menu.style.top = `${rect.bottom + 6}px`;
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('#ccSelectMenu') && !e.target.closest('.cc-select-trigger')) closeMenu(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });
  sync();
}

function initPasswordChangeModal() {
  const pwBackdrop = document.getElementById('sChangePwBackdrop');
  const closePwModal = () => pwBackdrop?.classList.remove('is-open');
  document.getElementById('openChangePwBtn')?.addEventListener('click', () => {
    document.getElementById('sChangePwStatus').className = 'cc-join-status';
    document.getElementById('sChangePwForm').reset();
    pwBackdrop?.classList.add('is-open');
  });
  document.getElementById('closeChangePwBtn')?.addEventListener('click', closePwModal);
  pwBackdrop?.addEventListener('click', closePwModal);

  document.getElementById('sChangePwForm')?.addEventListener('submit', async e => {
    e.preventDefault();
    const tok = localStorage.getItem(TOKEN_KEY);
    const statusEl = document.getElementById('sChangePwStatus');
    const btn = document.getElementById('sChangePwSubmitBtn');
    const currentPassword = document.getElementById('sCurrentPwInput').value;
    const newPassword = document.getElementById('sNewPwInput').value.trim();
    const confirmPw = document.getElementById('sConfirmPwInput').value.trim();

    statusEl.className = 'cc-join-status';
    if (newPassword !== confirmPw) {
      statusEl.className = 'cc-join-status is-error';
      statusEl.textContent = 'New passwords do not match.';
      return;
    }

    btn.disabled = true;
    try {
      const d = await apiRequest('/api/student/change-password', {
        token: tok,
        method: 'POST',
        body: { currentPassword, newPassword }
      });
      statusEl.className = 'cc-join-status is-ok';
      statusEl.textContent = d.message || 'Password updated! Use your new password next time you sign in.';
      e.target.reset();
    } catch (err) {
      statusEl.className = 'cc-join-status is-error';
      statusEl.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });
}

async function initClubsAndSession() {
  try {
    const clubs = await apiRequest('/api/clubs');
    if (Array.isArray(clubs) && clubs.length) {
      clubSelect.innerHTML = '<option value="" disabled selected>Select your club</option>';
      clubs.forEach(c => {
        const opt = document.createElement('option');
        opt.value = (c.clubId || '').toLowerCase();
        opt.textContent = c.name;
        clubSelect.appendChild(opt);
      });
    }
  } catch {}

  const clubParam = new URLSearchParams(window.location.search).get('club');
  if (clubParam) {
    const lower = clubParam.toLowerCase();
    const match = Array.from(clubSelect.options).find(opt =>
      opt.value.includes(lower) ||
      opt.textContent.toLowerCase().includes(lower) ||
      (lower.includes('science') && opt.value === 'technocrates') ||
      (lower.includes('drama') && opt.value === 'theatre')
    );
    if (match) clubSelect.value = match.value;
  }

  if (clubSelect) {
    if (window.__syncStudentClubSelect) window.__syncStudentClubSelect();
    clubSelect.addEventListener('change', () => applyStudentClubWaves(clubSelect.value));
    if (clubSelect.value) applyStudentClubWaves(clubSelect.value);
  }

  const existingToken = localStorage.getItem(TOKEN_KEY);
  if (existingToken) {
    try {
      const meData = await apiRequest('/api/student/me', { token: existingToken });
      renderHub(meData);
      return;
    } catch {
      localStorage.removeItem(TOKEN_KEY);
    }
  }
}

document.getElementById('studentLoginForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  document.getElementById('loginError')?.classList.remove('show');
  const enrollmentNo = document.getElementById('enrollmentInput').value.trim();
  const clubId = clubSelect.value;
  const password = document.getElementById('passwordInput').value;

  if (!enrollmentNo || !clubId || !password) {
    showLoginError('Please enter your enrollment number, select your club, and enter the password.');
    return;
  }

  submitBtn.disabled = true;
  submitBtn.textContent = 'Verifying...';

  try {
    const data = await apiRequest('/api/student/login', {
      method: 'POST',
      body: { enrollmentNo, clubId, password }
    });
    localStorage.setItem(TOKEN_KEY, data.token);
    renderHub(data);
  } catch (err) {
    showLoginError(err.message);
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = 'Enter Student Space';
  }
});

document.getElementById('studentLogoutBtn')?.addEventListener('click', () => {
  if (state.studentChatTimer) { clearInterval(state.studentChatTimer); state.studentChatTimer = null; }
  localStorage.removeItem(TOKEN_KEY);
  document.getElementById('passwordInput').value = '';
  document.body.classList.remove('dashboard-mode');
  memberHub.style.display = 'none';
  loginView.style.display = 'block';
  applyStudentClubWaves(clubSelect ? clubSelect.value : 'student');
});

// Expose declarative HTML handlers cleanly
Object.assign(window, {
  switchStudentTab,
  toggleStudentTask: (id, st) => toggleStudentTask(id, st, renderStudentOverview),
  voteStudentPoll: (pid, oid) => voteStudentPoll(pid, oid, renderStudentOverview),
  selectStudentChatChannel,
  onStudentFileSelect,
  clearStudentAttachment
});

initClubSelect();
initStudentAttendanceForm();
initStudentChatForm();
initCertificateModal();
initPasswordChangeModal();
initClubsAndSession();
