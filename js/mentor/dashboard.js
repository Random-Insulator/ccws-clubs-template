import { apiRequest, escHtml } from '/js/core/api-client.js';
import { requireRoleGuard, performLogout } from '/js/core/auth.js';
import { appStore, moduleCallbacks } from '/js/core/state.js';
import { showToast } from '/js/core/notifications.js';
import {
  openPortalLightbox, enhanceCustomSelect, initGlobalComponentListeners, bindDrawer
} from '/js/shared/components.js';
import { applyClubTheme, refreshParaWaves, animateCount, formatGreeting } from '/js/shared/theme.js';
import { applySchoolBranding } from '/js/shared/branding.js';
import { todayIso, bindDatePicker } from '/cc-calendar.js';

import {
  initActivitiesModule, loadActivities, deleteActivity,
  setActivityDateValue, closeUploadDrawer
} from '/js/mentor/activities.js';
import {
  initMembersModule, loadMembers, onRoleSelectChange, onHouseSelectChange, toggleRowMenu, closeRowMenu,
  loadJoinRequests, loadClubBadges, closeBadgeDrawer, closeAddDrawer, closeBulkImportDrawer
} from '/js/mentor/members.js';
import {
  initTasksModule, loadTasks, loadPolls, toggleMentorTaskDone,
  deleteMentorTask, deleteMentorPoll, closeTaskDrawer, closePollDrawer
} from '/js/mentor/tasks.js';
import {
  initAttendanceModule, loadCalendarWorkspace, closeEventDrawer, closeAttDrawer, closeBookingDrawer
} from '/js/mentor/attendance.js';
import {
  initResourcesModule, loadResourcesWorkspace, closeResDrawer
} from '/js/mentor/resources.js';
import {
  initMessagesModule, loadMessagesInbox, switchMessageSubtab, selectMessageChannel,
  selectPeerOversightThread, onMentorFileSelect, clearMentorAttachment,
  togglePinMessage, deleteChatMessage, stopChatPolling, startChatPolling
} from '/js/mentor/messages.js';
import {
  initHpcModule, loadMentorHpc, openEditEntityMetaDrawer, closeEditEntityMetaDrawer
} from '/js/mentor/hpc.js';

const session = requireRoleGuard('mentor', 'mentor.html');
const clubId = localStorage.getItem('cc_clubId') || session?.payload?.clubId || '';
const clubName = localStorage.getItem('cc_clubName') || session?.payload?.clubName || '';
const mentorName = localStorage.getItem('cc_mentorName') || session?.payload?.mentorName || '';

appStore.set({
  scope: 'mentor',
  activeClub: clubId,
  userProfile: { clubId, clubName, mentorName }
});

function initMentorBrandingAndGreeting() {
  const schoolBrand = (typeof globalThis !== 'undefined' && globalThis.__ccSchoolBranding?.schoolName) || 'ABC School';
  document.title = `${clubName} Dashboard — ${schoolBrand}`;
  applyClubTheme(clubId);

  const { part, cleanName } = formatGreeting(mentorName, 'Mentor');
  const greetEl = document.getElementById('mHeroGreeting');
  const subEl = document.getElementById('mHeroSub');
  if (greetEl) {
    greetEl.innerHTML = `${part}, <span class="cc-club-name-accent">${escHtml(cleanName)}</span>`;
  }
  if (subEl) {
    subEl.textContent = `Here's what your students have submitted and what's happening in ${clubName || clubId} Club.`;
  }

  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', () => {
      refreshParaWaves();
      applyClubTheme(clubId);
    });
  } else {
    refreshParaWaves();
  }
}

export function renderMentorOverview() {
  const subWrap = document.getElementById('mOverviewSubmissions');
  const recWrap = document.getElementById('mOverviewRecent');
  if (!subWrap || !recWrap) return;

  const {
    activitiesCache: allActivities = [],
    rosterCache: allMembers = [],
    tasksCache: allTasks = [],
    pollsCache: allPolls = []
  } = appStore.get();

  const submissions = [];
  allTasks.forEach(t => {
    (t.completedBy || []).forEach(c => {
      submissions.push({
        taskTitle: t.title,
        studentName: c.name || c.enrollmentNo,
        enrollmentNo: c.enrollmentNo,
        note: c.note || '',
        completedAt: c.completedAt || t.createdAt || ''
      });
    });
  });
  submissions.sort((a, b) => String(b.completedAt).localeCompare(String(a.completedAt)));

  const activeMembersCount = allMembers.filter(m => m.status !== 'revoked').length;
  const pendingActsCount = allActivities.filter(a => !(a.approved || a._status === 'approved')).length;
  const activePollsCount = allPolls.length;

  animateCount(document.getElementById('mStatSubmissions'), submissions.length);
  animateCount(document.getElementById('mStatActivities'), allActivities.length);
  const ahEl = document.getElementById('mStatActHint');
  if (ahEl) ahEl.textContent = pendingActsCount ? `${pendingActsCount} awaiting admin →` : 'All posts approved →';
  animateCount(document.getElementById('mStatMembers'), activeMembersCount);
  animateCount(document.getElementById('mStatMessages'), activePollsCount);
  const phEl = document.getElementById('mStatPollHint');
  if (phEl) phEl.textContent = `${activePollsCount} live poll${activePollsCount === 1 ? '' : 's'} →`;

  if (!submissions.length) {
    subWrap.innerHTML = '<div class="empty-state" style="padding:26px 18px;">No student submissions yet. Assign a task or open a poll from Tasks &amp; Polls.</div>';
  } else {
    subWrap.innerHTML = submissions.slice(0, 5).map(s => {
      const dt = s.completedAt ? new Date(s.completedAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : 'Recently';
      return `
        <div class="cc-brief-row">
          <div style="min-width:0; flex:1;">
            <div class="cc-brief-row-title">${escHtml(s.studentName)} submitted "${escHtml(s.taskTitle)}"</div>
            <div class="cc-brief-row-meta">${escHtml(s.enrollmentNo)} · ${escHtml(dt)}</div>
            ${s.note ? `<div class="cc-brief-note">${escHtml(s.note)}</div>` : ''}
          </div>
          <span class="cc-brief-pill is-done">Submitted</span>
        </div>
      `;
    }).join('');
  }

  const recentItems = [];
  allActivities.slice(0, 3).forEach(a => {
    const ok = a.approved || a._status === 'approved';
    recentItems.push(`
      <div class="cc-brief-row" style="cursor:pointer;" onclick="switchDashSection('activities')">
        <div style="min-width:0; flex:1;">
          <div class="cc-brief-row-title">${escHtml(a.title)}</div>
          <div class="cc-brief-row-meta">${escHtml(a.tag || 'Activity')} · ${escHtml(a.date || '')}</div>
        </div>
        <span class="cc-brief-pill ${ok ? 'is-done' : 'is-pending'}">${ok ? 'Approved' : 'Pending'}</span>
      </div>
    `);
  });
  allPolls.slice(0, 2).forEach(p => {
    recentItems.push(`
      <div class="cc-brief-row" style="cursor:pointer;" onclick="switchDashSection('tasks')">
        <div style="min-width:0; flex:1;">
          <div class="cc-brief-row-title">Active Poll: ${escHtml(p.question)}</div>
          <div class="cc-brief-row-meta">${p.totalVotes || 0} student vote${p.totalVotes === 1 ? '' : 's'} recorded</div>
        </div>
        <span class="cc-brief-pill">Poll</span>
      </div>
    `);
  });
  recWrap.innerHTML = recentItems.length
    ? recentItems.join('')
    : '<div class="empty-state" style="padding:26px 18px;">No recent club updates yet. Upload your first activity or create a poll.</div>';
}

export async function loadMentorOverviewData() {
  try {
    const [td, pd, ed, ad] = await Promise.all([
      apiRequest('/api/club-space/tasks', { authScope: 'mentor', autoRedirectOn401: true }).catch(() => null),
      apiRequest('/api/club-space/polls', { authScope: 'mentor', autoRedirectOn401: true }).catch(() => null),
      apiRequest('/api/club-space/events', { authScope: 'mentor', autoRedirectOn401: true }).catch(() => null),
      apiRequest('/api/club-space/attendance', { authScope: 'mentor', autoRedirectOn401: true }).catch(() => null)
    ]);
    if (td) appStore.set({ tasksCache: td.tasks || [] });
    if (pd) appStore.set({ pollsCache: pd.polls || [] });
    if (ed) appStore.set({ eventsCache: ed.events || [] });
    if (ad) appStore.set({ sessionsCache: ad.sessions || [] });
  } catch {}
  renderMentorOverview();
  if (!waUserEdited) selectWaTemplate(waCurrentTemplate);
}

let waCurrentTemplate = 'session';
let waUserEdited = false;

function buildWaTemplateMessage(tpl) {
  const st = appStore.get();
  const cLabel = `${clubName || clubId || (globalThis.__ccSchoolBranding?.shortName || 'School')} Club`;
  const mLabel = mentorName || 'Faculty Mentor';
  const today = todayIso();
  const events = (st.eventsCache || []).filter(e => String(e.eventDate || '') >= today).sort((a, b) => String(a.eventDate).localeCompare(String(b.eventDate)));
  const sessions = (st.sessionsCache || []).filter(s => String(s.sessionDate || '') >= today).sort((a, b) => String(a.sessionDate).localeCompare(String(b.sessionDate)));
  const nextEvt = events[0];
  const nextSes = sessions[0];
  const activeMembers = (st.rosterCache || []).filter(m => m.status !== 'revoked').length;
  const approvedActs = (st.activitiesCache || []).filter(a => a.approved || a._status === 'approved').length;

  if (tpl === 'consent') {
    const evtTitle = nextEvt?.title || `${cLabel} Showcase / Field Session`;
    const evtDate = nextEvt?.eventDate || today;
    const evtLoc = nextEvt?.location || 'School Campus Venue';
  const schoolBrand = (typeof globalThis !== 'undefined' && globalThis.__ccSchoolBranding?.schoolName) || 'ABC School';
  return `Dear Parent,\n\n*${schoolBrand} — ${cLabel}*\nStudent participation consent requested for *${evtTitle}* on *${evtDate}* at *${evtLoc}*.\n\nKindly confirm your ward's attendance & dispersal arrangements with the club mentor.\n— ${mLabel}`;
  }
  const shortBrand = (typeof globalThis !== 'undefined' && globalThis.__ccSchoolBranding?.shortName) || 'School';
  if (tpl === 'weekly') {
    const actsLine = approvedActs ? `${approvedActs} showcase moment${approvedActs === 1 ? '' : 's'} published` : 'sessions in full swing';
    const openTasks = (st.tasksCache || []).filter(t => t.status !== 'done').length;
    return `Dear Parent,\n\n*Weekly ${cLabel} Update (${shortBrand})*\n• Active student members: ${activeMembers}\n• Club progress: ${actsLine}\n• Open student tasks/projects: ${openTasks}\n\nThank you for encouraging your child's NEP 2020 co-curricular growth!\n— ${mLabel}`;
  }
  const sesDate = nextSes?.sessionDate || nextEvt?.eventDate || today;
  const sesTime = nextSes?.startTime || nextEvt?.startTime || 'Club Hours';
  const sesLoc = nextSes?.location || nextEvt?.location || 'Designated Club Room';
  return `Dear Parent,\n\n*${cLabel} Session Reminder (${shortBrand})*\nOur next club session is scheduled for *${sesDate}* (${sesTime}) at *${sesLoc}*. Kindly ensure your ward brings their notebook/club materials.\n— ${mLabel}`;
}

export function syncWaPulseHref() {
  const ta = document.getElementById('waPulseTextarea');
  const link = document.getElementById('waPulseShareLink');
  if (!ta || !link) return;
  link.href = `https://wa.me/?text=${encodeURIComponent(ta.value || '')}`;
}

export function selectWaTemplate(tpl) {
  waCurrentTemplate = tpl || 'session';
  waUserEdited = false;
  document.querySelectorAll('#waTemplateBtns .wa-tpl-btn').forEach(btn => {
    const active = btn.dataset.waTpl === waCurrentTemplate;
    btn.classList.toggle('is-active', active);
    btn.style.borderColor = active ? 'var(--club-color, #1B2A3A)' : '';
    btn.style.background = active ? 'rgba(var(--club-rgb, 27, 42, 58), 0.09)' : '';
    btn.style.color = active ? 'var(--club-color, #1B2A3A)' : '';
  });
  const ta = document.getElementById('waPulseTextarea');
  if (ta) {
    ta.value = buildWaTemplateMessage(waCurrentTemplate);
    syncWaPulseHref();
  }
}

export async function copyWaPulseMessage() {
  const ta = document.getElementById('waPulseTextarea');
  if (!ta) return;
  try {
    await navigator.clipboard.writeText(ta.value || '');
    showToast({ title: 'Parent message copied!', subtitle: 'Ready to paste in your WhatsApp parent broadcast list.' });
  } catch {
    ta.select();
    showToast({ title: 'Message selected', subtitle: 'Press Ctrl+C to copy the text.' });
  }
}

export function switchDashSection(tab) {
  document.getElementById('dashTabOverview')?.classList.toggle('is-active', tab === 'overview');
  document.getElementById('dashTabActivities')?.classList.toggle('is-active', tab === 'activities');
  document.getElementById('dashTabMembers')?.classList.toggle('is-active', tab === 'members');
  document.getElementById('dashTabTasks')?.classList.toggle('is-active', tab === 'tasks');
  document.getElementById('dashTabCalendar')?.classList.toggle('is-active', tab === 'calendar');
  document.getElementById('dashTabResources')?.classList.toggle('is-active', tab === 'resources');
  document.getElementById('dashTabMessages')?.classList.toggle('is-active', tab === 'messages');
  document.getElementById('dashTabHpc')?.classList.toggle('is-active', tab === 'hpc');

  const panes = {
    overview: document.getElementById('overviewMain'),
    activities: document.getElementById('activitiesMain'),
    members: document.getElementById('membersMain'),
    tasks: document.getElementById('tasksMain'),
    calendar: document.getElementById('calendarMain'),
    resources: document.getElementById('resourcesMain'),
    messages: document.getElementById('messagesMain'),
    hpc: document.getElementById('hpcMain')
  };
  Object.entries(panes).forEach(([key, el]) => {
    if (!el) return;
    if (key === tab) {
      el.style.display = 'block';
      el.classList.remove('dash-section-anim', 'para-tab-animate');
      void el.offsetWidth;
      el.classList.add('dash-section-anim', 'para-tab-animate');
    } else {
      el.style.display = 'none';
    }
  });

  closeRowMenu();
  closeAddDrawer();
  closeUploadDrawer();
  closeTaskDrawer();
  closePollDrawer();
  closeEventDrawer();
  closeAttDrawer();
  closeBookingDrawer();
  closeResDrawer();
  closeBadgeDrawer();
  closeBulkImportDrawer();
  closeEditEntityMetaDrawer();
  quickLogDrawerCtrl?.close();

  refreshParaWaves();
  applyClubTheme(clubId);

  stopChatPolling();
  if (tab === 'overview') {
    loadActivities();
    loadMembers();
    loadMentorOverviewData();
    loadJoinRequests();
  }
  if (tab === 'members') {
    loadMembers();
    loadJoinRequests();
    loadClubBadges();
  }
  if (tab === 'tasks') {
    loadMembers();
    loadTasks();
    loadPolls();
  }
  if (tab === 'calendar') loadCalendarWorkspace();
  if (tab === 'resources') loadResourcesWorkspace();
  if (tab === 'messages') {
    loadMembers().then(() => loadMessagesInbox());
    startChatPolling();
  }
  if (tab === 'hpc') {
    loadMentorHpc();
  }
}

moduleCallbacks.renderMentorOverview = renderMentorOverview;
moduleCallbacks.reloadMembers = loadMembers;
moduleCallbacks.reloadActivities = loadActivities;
moduleCallbacks.reloadTasks = loadTasks;
moduleCallbacks.reloadCalendar = loadCalendarWorkspace;
moduleCallbacks.reloadBadges = loadClubBadges;

Object.assign(window, {
  openPortalLightbox,
  switchDashSection,
  openEditEntityMetaDrawer,
  deleteActivity,
  onRoleSelectChange,
  onHouseSelectChange,
  selectWaTemplate,
  copyWaPulseMessage,
  toggleRowMenu,
  toggleMentorTaskDone,
  deleteMentorTask,
  deleteMentorPoll,
  switchMessageSubtab,
  selectMessageChannel,
  selectPeerOversightThread,
  clearMentorAttachment,
  onMentorFileSelect,
  togglePinMessage,
  deleteChatMessage
});

async function compressQuickLogPhoto(file) {
  if (!file || !file.type?.startsWith('image/') || file.size <= 350 * 1024) return file;
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = URL.createObjectURL(file);
    });
    const maxDim = 1400;
    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    URL.revokeObjectURL(img.src);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.82));
    return blob ? new File([blob], (file.name || 'session-proof').replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' }) : file;
  } catch {
    return file;
  }
}

let quickLogDrawerCtrl = null;
const quickLogState = new Map();
let quickLogPhotoFile = null;
let quickLogPhotoObjUrl = '';

function updateQuickLogPresentCount() {
  const countEl = document.getElementById('qlPresentCount');
  if (!countEl) return;
  const members = (appStore.get().rosterCache || []).filter(m => m.status !== 'revoked');
  let present = 0;
  members.forEach(m => {
    if ((quickLogState.get(m.enrollmentNo) || 'present') === 'present') present += 1;
  });
  countEl.textContent = String(present);
}

function clearQuickLogPhoto() {
  quickLogPhotoFile = null;
  if (quickLogPhotoObjUrl) {
    try { URL.revokeObjectURL(quickLogPhotoObjUrl); } catch {}
    quickLogPhotoObjUrl = '';
  }
  const input = document.getElementById('qlPhotoInput');
  const previewWrap = document.getElementById('qlPhotoPreviewWrap');
  const clearBtn = document.getElementById('qlPhotoClearBtn');
  const label = document.getElementById('qlPhotoLabel');
  if (input) input.value = '';
  if (previewWrap) { previewWrap.innerHTML = ''; previewWrap.style.display = 'none'; }
  if (clearBtn) clearBtn.style.display = 'none';
  if (label) label.textContent = 'Queues automatically for Admin & Inspection Binder';
}

function renderQuickLogRoster() {
  const host = document.getElementById('qlRosterList');
  if (!host) return;
  const q = (document.getElementById('qlSearchInput')?.value || '').trim().toLowerCase();
  const members = (appStore.get().rosterCache || []).filter(m => m.status !== 'revoked');
  if (!members.length) {
    host.innerHTML = '<div class="empty-state" style="padding:14px;">No active members on the roster yet.</div>';
    updateQuickLogPresentCount();
    return;
  }
  members.forEach(m => {
    if (!quickLogState.has(m.enrollmentNo)) quickLogState.set(m.enrollmentNo, 'present');
  });
  const visible = q
    ? members.filter(m => `${m.name || ''} ${m.enrollmentNo || ''}`.toLowerCase().includes(q))
    : members;
  if (!visible.length) {
    host.innerHTML = '<div class="empty-state" style="padding:12px;">No students match your search.</div>';
    updateQuickLogPresentCount();
    return;
  }
  host.innerHTML = visible.map(m => {
    const st = quickLogState.get(m.enrollmentNo) || 'present';
    const isPresent = st === 'present';
    return `
      <button type="button" class="ql-roster-row ${isPresent ? 'is-present' : 'is-absent'}" data-ql-enroll="${escHtml(m.enrollmentNo)}" aria-pressed="${isPresent ? 'true' : 'false'}">
        <span style="text-align:left;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
          <strong>${escHtml(m.name || m.enrollmentNo)}</strong>
          <small style="display:block;color:var(--muted);font-size:0.74rem;">${escHtml(m.enrollmentNo)}${m.grade ? ` · Grade ${escHtml(m.grade)}` : ''}</small>
        </span>
        <span class="ql-status-pill">${isPresent ? 'Present' : 'Absent'}</span>
      </button>
    `;
  }).join('');
  updateQuickLogPresentCount();
}

function initQuickLogDrawer() {
  quickLogDrawerCtrl = bindDrawer(
    'quickLogDrawer',
    'quickLogDrawerBackdrop',
    ['closeQuickLogBtn', 'cancelQuickLogBtn'],
    () => {
      const errEl = document.getElementById('qlError');
      if (errEl) { errEl.textContent = ''; errEl.className = 'status-msg'; }
      const dateEl = document.getElementById('qlDateInput');
      if (dateEl && !dateEl.value) dateEl.value = todayIso();
      // Preserve existing draft toggles across accidental dismiss; only render missing rows
      renderQuickLogRoster();
    }
  );

  // Incremental click delegation — never re-renders full list or jumps scroll on tap
  document.getElementById('qlRosterList')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.ql-roster-row');
    if (!btn) return;
    const enr = btn.dataset.qlEnroll;
    if (!enr) return;
    const nextPresent = (quickLogState.get(enr) || 'present') !== 'present';
    quickLogState.set(enr, nextPresent ? 'present' : 'absent');
    btn.classList.toggle('is-present', nextPresent);
    btn.classList.toggle('is-absent', !nextPresent);
    btn.setAttribute('aria-pressed', nextPresent ? 'true' : 'false');
    const pill = btn.querySelector('.ql-status-pill');
    if (pill) pill.textContent = nextPresent ? 'Present' : 'Absent';
    updateQuickLogPresentCount();
  });

  document.getElementById('qlSearchInput')?.addEventListener('input', () => renderQuickLogRoster());

  document.getElementById('qlPhotoInput')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) { clearQuickLogPhoto(); return; }
    quickLogPhotoFile = file;
    if (quickLogPhotoObjUrl) { try { URL.revokeObjectURL(quickLogPhotoObjUrl); } catch {} }
    quickLogPhotoObjUrl = URL.createObjectURL(file);
    const previewWrap = document.getElementById('qlPhotoPreviewWrap');
    const clearBtn = document.getElementById('qlPhotoClearBtn');
    const label = document.getElementById('qlPhotoLabel');
    if (previewWrap) {
      previewWrap.innerHTML = '';
      const img = document.createElement('img');
      img.src = quickLogPhotoObjUrl;
      img.alt = 'Session proof preview';
      img.style.cssText = 'width:100%;max-height:140px;object-fit:cover;border-radius:8px;margin-top:4px;display:block;';
      previewWrap.appendChild(img);
      previewWrap.style.display = 'block';
    }
    if (clearBtn) clearBtn.style.display = 'inline-flex';
    if (label) label.textContent = file.name || 'Photo attached';
  });
  document.getElementById('qlPhotoClearBtn')?.addEventListener('click', clearQuickLogPhoto);

  const openQuickLog = () => {
    const dateEl = document.getElementById('qlDateInput');
    if (dateEl && !dateEl.value) dateEl.value = todayIso();
    // Open drawer immediately so clicks always feel instant, even on cold starts
    quickLogDrawerCtrl?.open();
    if (!(appStore.get().rosterCache || []).length) {
      const host = document.getElementById('qlRosterList');
      if (host) host.innerHTML = '<div class="empty-state" style="padding:14px;">Loading club roster…</div>';
      loadMembers()
        .then(() => renderQuickLogRoster())
        .catch((err) => {
          if (host) {
            host.innerHTML = `<div class="empty-state" style="padding:14px;">Could not load roster: ${escHtml(err?.message || 'network error')}</div>`;
          }
        });
    }
  };
  document.getElementById('quickLog30Btn')?.addEventListener('click', openQuickLog);
  document.getElementById('topbarQuickLogBtn')?.addEventListener('click', openQuickLog);

  document.getElementById('qlMarkAllPresentBtn')?.addEventListener('click', () => {
    (appStore.get().rosterCache || []).filter(m => m.status !== 'revoked').forEach(m => {
      quickLogState.set(m.enrollmentNo, 'present');
    });
    renderQuickLogRoster();
  });

  document.getElementById('qlResetDraftBtn')?.addEventListener('click', () => {
    quickLogState.clear();
    clearQuickLogPhoto();
    const titleEl = document.getElementById('qlTitleInput');
    const noteEl = document.getElementById('qlNoteInput');
    const tagEl = document.getElementById('qlTagSelect');
    const searchEl = document.getElementById('qlSearchInput');
    if (titleEl) titleEl.value = 'Weekly Club Session';
    if (noteEl) noteEl.value = '';
    if (tagEl) tagEl.value = 'Session';
    if (searchEl) searchEl.value = '';
    renderQuickLogRoster();
  });

  document.getElementById('quickLogForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('qlError');
    const submitBtn = document.getElementById('qlSubmitBtn');
    if (errEl) { errEl.textContent = ''; errEl.className = 'status-msg'; }

    const titleEl = document.getElementById('qlTitleInput');
    const dateEl = document.getElementById('qlDateInput');
    const noteEl = document.getElementById('qlNoteInput');
    const searchEl = document.getElementById('qlSearchInput');

    const title = titleEl?.value.trim() || 'Weekly Club Session';
    const sessionDate = dateEl?.value || todayIso();
    const description = noteEl?.value.trim() || '';
    const activeMembers = (appStore.get().rosterCache || []).filter(m => m.status !== 'revoked');
    const records = activeMembers.map(m => ({
      enrollmentNo: m.enrollmentNo,
      status: quickLogState.get(m.enrollmentNo) === 'absent' ? 'absent' : 'present'
    }));

    if (submitBtn) submitBtn.disabled = true;
    try {
      const saved = await apiRequest('/api/mentor/attendance/quick-log', {
        authScope: 'mentor',
        method: 'POST',
        body: { title, sessionDate, description, records },
        autoRedirectOn401: true
      });

      let photoMsg = '';
      let photoFailed = false;
      if (quickLogPhotoFile && clubId) {
        try {
          const uploadFile = await compressQuickLogPhoto(quickLogPhotoFile);
          const tagVal = document.getElementById('qlTagSelect')?.value || 'Session';
          const fd = new FormData();
          fd.append('title', title);
          fd.append('date', sessionDate);
          fd.append('tag', tagVal);
          fd.append('desc', description || `${title} proof photo logged via 30s Quick Log.`);
          fd.append('images', uploadFile, uploadFile.name || 'session-proof.jpg');
          await apiRequest(`/api/upload/${clubId}`, {
            authScope: 'mentor',
            method: 'POST',
            formData: fd,
            autoRedirectOn401: true
          });
          photoMsg = ' Photo queued for admin approval.';
        } catch (photoErr) {
          photoFailed = true;
          photoMsg = ` (Attendance saved; photo upload failed: ${photoErr.message} — retry below.)`;
        }
      }

      const presentCount = saved?.presentCount ?? records.filter(r => r.status === 'present').length;
      const totalCount = saved?.totalMembers ?? records.length;
      const syncNote = saved?.autoFilledPresentCount
        ? ` (${saved.autoFilledPresentCount} new member auto-marked present)`
        : '';

      if (!photoFailed) {
        quickLogState.clear();
        clearQuickLogPhoto();
        if (titleEl) titleEl.value = 'Weekly Club Session';
        if (noteEl) noteEl.value = '';
        const tagResetEl = document.getElementById('qlTagSelect');
        if (tagResetEl) tagResetEl.value = 'Session';
        if (searchEl) searchEl.value = '';
        if (dateEl) dateEl.value = todayIso();
        quickLogDrawerCtrl?.close();
      } else if (errEl) {
        errEl.textContent = 'Attendance saved safely. Photo upload failed — tap Save again to retry uploading the photo (attendance is deduplicated for 60s).';
        errEl.className = 'status-msg error';
      }

      showToast({
        title: saved?.deduplicated ? 'Session already saved' : 'Session & attendance saved',
        subtitle: (totalCount ? `${presentCount}/${totalCount} marked present for ${title}.` : `${title} logged.`) + syncNote + photoMsg,
        isError: photoFailed
      });
      await Promise.all([loadMembers(), loadMentorOverviewData(), loadCalendarWorkspace(), loadActivities()]);
    } catch (err) {
      if (errEl) {
        errEl.textContent = err.message;
        errEl.className = 'status-msg error';
      }
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });
}

function bootMentorDashboard() {
  initMentorBrandingAndGreeting();

  document.getElementById('logoutBtn')?.addEventListener('click', () => {
    performLogout('mentor', { redirectUrl: 'mentor.html' });
  });

  const pwModal = document.getElementById('mChangePwModal');
  const closePwModal = () => { if (pwModal) pwModal.style.display = 'none'; };
  document.getElementById('openMentorChangePwBtn')?.addEventListener('click', () => {
    const st = document.getElementById('mChangePwStatus');
    if (st) st.className = 'status-msg';
    document.getElementById('mChangePwForm')?.reset();
    if (pwModal) pwModal.style.display = 'flex';
  });
  document.getElementById('closeMentorPwModalBtn')?.addEventListener('click', closePwModal);
  document.getElementById('cancelMentorPwBtn')?.addEventListener('click', closePwModal);
  pwModal?.addEventListener('click', (e) => { if (e.target === pwModal) closePwModal(); });
  document.getElementById('mChangePwForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const stEl = document.getElementById('mChangePwStatus');
    const cur = document.getElementById('mCurPwInput').value;
    const nw = document.getElementById('mNewPwInput').value.trim();
    const cf = document.getElementById('mConfirmPwInput').value.trim();
    if (nw !== cf) {
      if (stEl) { stEl.textContent = 'New passwords do not match.'; stEl.className = 'status-msg error'; }
      return;
    }
    try {
      await apiRequest('/api/mentor/change-password', {
        authScope: 'mentor',
        method: 'POST',
        body: { currentPassword: cur, newPassword: nw }
      });
      closePwModal();
      showToast({ title: 'Mentor password updated' });
    } catch (err) {
      if (stEl) { stEl.textContent = err.message; stEl.className = 'status-msg error'; }
    }
  });

  initGlobalComponentListeners({
    onOutsideClick: (e) => {
      if (!e.target.closest('#rowActionMenu') && !e.target.closest('.row-menu-btn')) {
        closeRowMenu();
      }
    }
  });
  window.addEventListener('scroll', () => closeRowMenu(), true);

  ['actSearchInput', 'titleInput', 'descInput', 'memberSearchInput', 'addEnrollInput', 'addNameInput', 'addGradeInput', 'addSectionInput'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.setAttribute('autocomplete', 'off');
    el.setAttribute('aria-autocomplete', 'none');
    el.setAttribute('name', `cc_${id}_${Math.random().toString(36).slice(2, 8)}`);
  });

  moduleCallbacks.activityDatePickerCtrl = bindDatePicker({
    triggerEl: document.getElementById('datePickerTrigger'),
    displayEl: document.getElementById('datePickerDisplay'),
    inputEl: document.getElementById('dateInput'),
    title: 'Activity Date',
    subtitle: clubName || 'Club Activity',
    allowClear: false
  });
  setActivityDateValue(todayIso());

  moduleCallbacks.taskDuePickerCtrl = bindDatePicker({
    triggerEl: document.getElementById('taskDueTrigger'),
    displayEl: document.getElementById('taskDueDisplay'),
    inputEl: document.getElementById('taskDueInput'),
    title: 'Task Due Date',
    subtitle: 'Optional deadline',
    allowClear: true
  });

  moduleCallbacks.eventDatePickerCtrl = bindDatePicker({
    triggerEl: document.getElementById('eventDateTrigger'),
    displayEl: document.getElementById('eventDateDisplay'),
    inputEl: document.getElementById('eventDateInput'),
    title: 'Event Date',
    subtitle: clubName || 'Club Event',
    allowClear: false
  });

  moduleCallbacks.attDatePickerCtrl = bindDatePicker({
    triggerEl: document.getElementById('attDateTrigger'),
    displayEl: document.getElementById('attDateDisplay'),
    inputEl: document.getElementById('attDateInput'),
    title: 'Attendance Session Date',
    subtitle: clubName || 'Roll Call Date',
    allowClear: false
  });

  moduleCallbacks.bookingDatePickerCtrl = bindDatePicker({
    triggerEl: document.getElementById('bookingDateTrigger'),
    displayEl: document.getElementById('bookingDateDisplay'),
    inputEl: document.getElementById('bookingDateInput'),
    title: 'Facility Booking Date',
    subtitle: clubName || 'School Venue Reservation',
    allowClear: false
  });

  enhanceCustomSelect(document.getElementById('actTagFilter'), { variant: 'filter', onBeforeOpen: closeRowMenu });
  enhanceCustomSelect(document.getElementById('tagInput'), { variant: 'default', onBeforeOpen: closeRowMenu });
  enhanceCustomSelect(document.getElementById('memberRoleFilter'), { variant: 'filter', onBeforeOpen: closeRowMenu });
  enhanceCustomSelect(document.getElementById('addHouseSelect'), { variant: 'default', onBeforeOpen: closeRowMenu });
  enhanceCustomSelect(document.getElementById('addRoleSelect'), { variant: 'default', onBeforeOpen: closeRowMenu });
  enhanceCustomSelect(document.getElementById('taskPrioritySelect'), { variant: 'default', onBeforeOpen: closeRowMenu });
  enhanceCustomSelect(document.getElementById('resCategorySelect'), { variant: 'default', onBeforeOpen: closeRowMenu });
  enhanceCustomSelect(document.getElementById('bookingResourceSelect'), { variant: 'default', onBeforeOpen: closeRowMenu });

  document.getElementById('waPulseTextarea')?.addEventListener('input', () => {
    waUserEdited = true;
    syncWaPulseHref();
  });
  selectWaTemplate('session');

  initActivitiesModule();
  initMembersModule();
  initTasksModule();
  initAttendanceModule();
  initResourcesModule();
  initMessagesModule();
  initHpcModule();
  initQuickLogDrawer();

  loadActivities().then(() => renderMentorOverview());
  loadMembers().then(() => renderMentorOverview());
  loadMentorOverviewData();
  loadJoinRequests();
  applySchoolBranding();
}

bootMentorDashboard();
