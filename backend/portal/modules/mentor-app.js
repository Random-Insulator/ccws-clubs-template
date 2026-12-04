import { escHtml } from '/js/api-client.js';
import {
  API, token, clubId, clubName, state, callbacks, getTodayIso,
  openPortalLightbox, initMentorBrandingAndGreeting, closeConfirmModal,
  closeRowMenu, closeCustomSelectMenu, enhanceCustomSelect
} from './mentor-state.js';
import {
  initActivitiesModule, loadActivities, deleteActivity,
  setActivityDateValue, closeUploadDrawer
} from './mentor-activities.js';
import {
  initRosterModule, loadMembers, onRoleSelectChange, toggleRowMenu,
  loadJoinRequests, loadClubBadges, openBadgeDrawer, closeBadgeDrawer, closeAddDrawer
} from './mentor-roster.js';
import {
  initTasksModule, loadTasks, loadPolls, toggleMentorTaskDone,
  deleteMentorTask, deleteMentorPoll, closeTaskDrawer, closePollDrawer
} from './mentor-tasks.js';
import {
  initCalendarModule, loadCalendarWorkspace, closeEventDrawer, closeAttDrawer
} from './mentor-calendar.js';
import {
  initResourcesModule, loadResourcesWorkspace, closeResDrawer
} from './mentor-resources.js';
import {
  initChatModule, loadMessagesInbox, switchMessageSubtab, selectMessageChannel,
  selectPeerOversightThread, onMentorFileSelect, clearMentorAttachment,
  togglePinMessage, deleteChatMessage, stopChatPolling, startChatPolling
} from './mentor-chat.js';

export function renderMentorOverview() {
  const subWrap = document.getElementById('mOverviewSubmissions');
  const recWrap = document.getElementById('mOverviewRecent');
  if (!subWrap || !recWrap) return;

  const submissions = [];
  (state.allTasksCache || []).forEach(t => {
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

  const activeMembersCount = (state.allMembers || []).filter(m => m.status !== 'revoked').length;
  const pendingActsCount = (state.allActivities || []).filter(a => !(a.approved || a._status === 'approved')).length;
  const activePollsCount = (state.allPollsCache || []).length;

  const sEl = document.getElementById('mStatSubmissions');
  const aEl = document.getElementById('mStatActivities');
  const ahEl = document.getElementById('mStatActHint');
  const mEl = document.getElementById('mStatMembers');
  const msgEl = document.getElementById('mStatMessages');
  const phEl = document.getElementById('mStatPollHint');

  const setNum = (el, val) => {
    if (!el) return;
    if (window.ccwsAnimateCount) window.ccwsAnimateCount(el, val);
    else el.textContent = val;
  };
  setNum(sEl, submissions.length);
  setNum(aEl, (state.allActivities || []).length);
  if (ahEl) ahEl.textContent = pendingActsCount ? `${pendingActsCount} awaiting admin →` : 'All posts approved →';
  setNum(mEl, activeMembersCount);
  setNum(msgEl, activePollsCount);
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
  (state.allActivities || []).slice(0, 3).forEach(a => {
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
  (state.allPollsCache || []).slice(0, 2).forEach(p => {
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
    const [tRes, pRes] = await Promise.all([
      fetch(`${API}/api/club-space/tasks`, { headers: { 'Authorization': `Bearer ${token}` } }),
      fetch(`${API}/api/club-space/polls`, { headers: { 'Authorization': `Bearer ${token}` } })
    ]);
    if (tRes.ok) { const td = await tRes.json(); state.allTasksCache = td.tasks || []; }
    if (pRes.ok) { const pd = await pRes.json(); state.allPollsCache = pd.polls || []; }
  } catch {}
  renderMentorOverview();
}

export function switchDashSection(tab) {
  document.getElementById('dashTabOverview').classList.toggle('is-active', tab === 'overview');
  document.getElementById('dashTabActivities').classList.toggle('is-active', tab === 'activities');
  document.getElementById('dashTabMembers').classList.toggle('is-active', tab === 'members');
  document.getElementById('dashTabTasks').classList.toggle('is-active', tab === 'tasks');
  document.getElementById('dashTabCalendar').classList.toggle('is-active', tab === 'calendar');
  document.getElementById('dashTabResources').classList.toggle('is-active', tab === 'resources');
  document.getElementById('dashTabMessages').classList.toggle('is-active', tab === 'messages');

  const panes = {
    overview: document.getElementById('overviewMain'),
    activities: document.getElementById('activitiesMain'),
    members: document.getElementById('membersMain'),
    tasks: document.getElementById('tasksMain'),
    calendar: document.getElementById('calendarMain'),
    resources: document.getElementById('resourcesMain'),
    messages: document.getElementById('messagesMain')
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
  closeResDrawer();
  closeBadgeDrawer();

  if (window.ccwsRefreshParaWaves) window.ccwsRefreshParaWaves();
  if (window.ccwsApplyClubTheme) window.ccwsApplyClubTheme(clubId);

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
  if (tab === 'tasks') { loadMembers(); loadTasks(); loadPolls(); }
  if (tab === 'calendar') { loadCalendarWorkspace(); }
  if (tab === 'resources') { loadResourcesWorkspace(); }
  if (tab === 'messages') {
    loadMembers().then(() => loadMessagesInbox());
    startChatPolling();
  }
}

Object.assign(callbacks, {
  renderMentorOverview,
  loadActivities,
  loadMembers,
  loadMentorOverviewData,
  loadJoinRequests,
  loadClubBadges,
  loadTasks,
  loadPolls,
  loadCalendarWorkspace,
  loadResourcesWorkspace,
  loadMessagesInbox,
  openBadgeDrawer,
  closeAddDrawer,
  closeUploadDrawer,
  closeTaskDrawer,
  closePollDrawer,
  closeEventDrawer,
  closeAttDrawer,
  closeResDrawer,
  closeBadgeDrawer,
  closeRowMenu
});

Object.assign(window, {
  openPortalLightbox,
  switchDashSection,
  deleteActivity,
  onRoleSelectChange,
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

function initGlobalListenersAndPickers() {
  initMentorBrandingAndGreeting();

  document.getElementById('logoutBtn').addEventListener('click', () => {
    localStorage.clear();
    window.location.href = 'mentor.html';
  });

  document.getElementById('saasConfirmCancel').addEventListener('click', () => closeConfirmModal(false));
  document.getElementById('saasConfirmOk').addEventListener('click', () => closeConfirmModal(true));
  document.getElementById('saasConfirmBackdrop').addEventListener('click', (e) => {
    if (e.target.id === 'saasConfirmBackdrop') closeConfirmModal(false);
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('#rowActionMenu') && !e.target.closest('.row-menu-btn')) {
      closeRowMenu();
    }
    if (!e.target.closest('#ccSelectMenu') && !e.target.closest('.cc-select-trigger')) {
      closeCustomSelectMenu();
    }
  });

  window.addEventListener('scroll', (e) => {
    closeRowMenu();
    if (e.target && e.target.id === 'ccSelectMenu') return;
    closeCustomSelectMenu();
  }, true);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeRowMenu();
      closeCustomSelectMenu();
      closeAddDrawer();
      closeUploadDrawer();
      closeTaskDrawer();
      closePollDrawer();
      closeEventDrawer();
      closeAttDrawer();
      closeResDrawer();
      closeBadgeDrawer();
      closeConfirmModal(false);
    }
  });

  ['actSearchInput', 'titleInput', 'descInput', 'memberSearchInput', 'addEnrollInput', 'addNameInput', 'addGradeInput', 'addSectionInput'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.setAttribute('autocomplete', 'off');
    el.setAttribute('aria-autocomplete', 'none');
    el.setAttribute('name', `cc_${id}_${Math.random().toString(36).slice(2, 8)}`);
  });

  state.activityDatePickerCtrl = window.CCWSCalendar.bindDatePicker({
    triggerEl: document.getElementById('datePickerTrigger'),
    displayEl: document.getElementById('datePickerDisplay'),
    inputEl: document.getElementById('dateInput'),
    title: 'Activity Date',
    subtitle: clubName || 'Club Activity',
    allowClear: false
  });
  setActivityDateValue(getTodayIso());

  state.taskDuePickerCtrl = window.CCWSCalendar.bindDatePicker({
    triggerEl: document.getElementById('taskDueTrigger'),
    displayEl: document.getElementById('taskDueDisplay'),
    inputEl: document.getElementById('taskDueInput'),
    title: 'Task Due Date',
    subtitle: 'Optional deadline',
    allowClear: true
  });

  state.eventDatePickerCtrl = window.CCWSCalendar.bindDatePicker({
    triggerEl: document.getElementById('eventDateTrigger'),
    displayEl: document.getElementById('eventDateDisplay'),
    inputEl: document.getElementById('eventDateInput'),
    title: 'Event Date',
    subtitle: clubName || 'Club Event',
    allowClear: false
  });

  state.attDatePickerCtrl = window.CCWSCalendar.bindDatePicker({
    triggerEl: document.getElementById('attDateTrigger'),
    displayEl: document.getElementById('attDateDisplay'),
    inputEl: document.getElementById('attDateInput'),
    title: 'Attendance Session Date',
    subtitle: clubName || 'Roll Call Date',
    allowClear: false
  });

  enhanceCustomSelect(document.getElementById('actTagFilter'), { variant: 'filter' });
  enhanceCustomSelect(document.getElementById('tagInput'), { variant: 'default' });
  enhanceCustomSelect(document.getElementById('memberRoleFilter'), { variant: 'filter' });
  enhanceCustomSelect(document.getElementById('addRoleSelect'), { variant: 'default' });
  enhanceCustomSelect(document.getElementById('taskPrioritySelect'), { variant: 'default' });
  enhanceCustomSelect(document.getElementById('resCategorySelect'), { variant: 'default' });
}

initGlobalListenersAndPickers();
initActivitiesModule();
initRosterModule();
initTasksModule();
initCalendarModule();
initResourcesModule();
initChatModule();

loadActivities().then(() => renderMentorOverview());
loadMembers().then(() => renderMentorOverview());
loadMentorOverviewData();
loadJoinRequests();
