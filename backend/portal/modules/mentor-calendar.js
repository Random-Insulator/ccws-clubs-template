import { escHtml } from '/js/api-client.js';
import { API, token, state, showSaasToast, openConfirmModal, bindDashDrawer } from './mentor-state.js';

let eventDrawerCtrl = null;
let attDrawerCtrl = null;

const calBoardState = {
  selectedIso: window.CCWSCalendar.todayIso(),
  viewYear: new Date().getFullYear(),
  viewMonth: new Date().getMonth(),
  events: [],
  sessions: [],
  tasks: [],
  roster: []
};

export function closeEventDrawer() {
  if (eventDrawerCtrl) eventDrawerCtrl.close();
}

export function closeAttDrawer() {
  if (attDrawerCtrl) attDrawerCtrl.close();
}

export function renderMentorCalendarBoard() {
  const el = document.getElementById('mentorCalendarBoard');
  if (!el || !window.CCWSCalendar) return;
  window.CCWSCalendar.renderBoard({
    containerEl: el,
    selectedIso: calBoardState.selectedIso,
    viewYear: calBoardState.viewYear,
    viewMonth: calBoardState.viewMonth,
    events: calBoardState.events,
    sessions: calBoardState.sessions,
    tasks: calBoardState.tasks,
    role: 'mentor',
    onSelectDate: iso => { calBoardState.selectedIso = iso; renderMentorCalendarBoard(); },
    onMonthChange: (y, m) => { calBoardState.viewYear = y; calBoardState.viewMonth = m; renderMentorCalendarBoard(); },
    onDeleteEvent: async id => {
      const ok = await openConfirmModal({ title: 'Delete event?', description: 'Remove this event from the club calendar?', confirmLabel: 'Delete', danger: true });
      if (!ok) return;
      await fetch(`${API}/api/mentor/events/${encodeURIComponent(id)}`, { method: 'DELETE', headers: { 'Authorization': `Bearer ${token}` } });
      loadCalendarWorkspace();
    }
  });
}

export async function loadCalendarWorkspace() {
  const attBox = document.getElementById('mentorAttendanceList');
  const attBadge = document.getElementById('attCountBadge');
  try {
    const [evRes, attRes, tkRes] = await Promise.all([
      fetch(`${API}/api/club-space/events`, { headers: { 'Authorization': `Bearer ${token}` } }),
      fetch(`${API}/api/club-space/attendance`, { headers: { 'Authorization': `Bearer ${token}` } }),
      fetch(`${API}/api/club-space/tasks`, { headers: { 'Authorization': `Bearer ${token}` } })
    ]);
    const evData = evRes.ok ? await evRes.json() : { events: [] };
    const attData = attRes.ok ? await attRes.json() : { sessions: [], roster: [] };
    const tkData = tkRes.ok ? await tkRes.json() : { tasks: [] };

    calBoardState.events = evData.events || [];
    calBoardState.sessions = attData.sessions || [];
    calBoardState.roster = attData.roster || [];
    calBoardState.tasks = tkData.tasks || [];

    renderMentorCalendarBoard();

    if (attBadge) attBadge.textContent = String(calBoardState.sessions.length);
    if (!attBox) return;
    if (!calBoardState.sessions.length) {
      attBox.innerHTML = '<div class="empty-state">No attendance sessions yet. Click "+ New Attendance Session" to take roll call or generate a 4-digit check-in code.</div>';
      return;
    }
    attBox.innerHTML = calBoardState.sessions.map((ss, idx) => {
      const recMap = new Map((ss.records || []).map(r => [r.enrollmentNo, r.status]));
      const presentCount = (ss.records || []).filter(r => r.status === 'present').length;
      const absentCount = (ss.records || []).filter(r => r.status === 'absent').length;
      const rosterRows = calBoardState.roster.map(m => {
        const st = recMap.get(m.enrollmentNo) || 'unmarked';
        return `
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 0;border-bottom:1px solid #F1F5F9;flex-wrap:wrap;">
            <div>
              <span style="font-size:0.86rem;font-weight:600;color:#0F172A;">${escHtml(m.name || m.enrollmentNo)}</span>
              <span style="font-size:0.75rem;color:#64748B;margin-left:6px;">${escHtml(m.enrollmentNo)}</span>
            </div>
            <div style="display:flex;gap:6px;">
              <button type="button" class="cc-att-mark-btn ${st === 'present' ? 'is-present' : ''}" data-att-session="${escHtml(ss._id)}" data-att-enr="${escHtml(m.enrollmentNo)}" data-att-status="present">Present</button>
              <button type="button" class="cc-att-mark-btn ${st === 'absent' ? 'is-absent' : ''}" data-att-session="${escHtml(ss._id)}" data-att-enr="${escHtml(m.enrollmentNo)}" data-att-status="absent">Absent</button>
              <button type="button" class="cc-att-mark-btn ${st === 'excused' ? 'is-excused' : ''}" data-att-session="${escHtml(ss._id)}" data-att-enr="${escHtml(m.enrollmentNo)}" data-att-status="excused">Excused</button>
            </div>
          </div>
        `;
      }).join('');
      return `
        <div class="task-row" style="flex-direction:column;align-items:stretch;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
            <div>
              <div class="task-title">${escHtml(ss.title)}</div>
              <div class="task-meta-row">
                <span class="task-chip">${escHtml(window.CCWSCalendar.formatDisplayDate(ss.sessionDate))}${ss.startTime ? ` &middot; ${escHtml(ss.startTime)}` : ''}</span>
                <span class="task-chip done">Present: ${presentCount}</span>
                ${absentCount ? `<span class="task-chip high">Absent: ${absentCount}</span>` : ''}
                ${ss.checkInCode ? `<span class="task-chip" style="background:#FDF2F4;color:#8B1D2C;border-color:#F5C6CE;font-weight:700;">Check-in Code: ${escHtml(ss.checkInCode)}${ss.codeActive ? '' : ' (Expired)'}</span>` : ''}
              </div>
            </div>
            <div style="display:flex;gap:8px;align-items:center;">
              <button type="button" class="saas-btn-secondary" style="padding:5px 11px;font-size:0.78rem;" data-toggle-roll="${escHtml(ss._id)}">${idx === 0 ? 'Hide Roll Call' : 'Take Roll Call'}</button>
              <button type="button" class="delete-btn" title="Delete session" data-del-att="${escHtml(ss._id)}">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/></svg>
              </button>
            </div>
          </div>
          <div id="rollCall_${escHtml(ss._id)}" style="margin-top:12px;padding:10px 14px;background:#FAFBFD;border:1px solid #E2E8F0;border-radius:10px;display:${idx === 0 ? 'block' : 'none'};">
            ${rosterRows || '<div style="font-size:0.82rem;color:#64748B;">No active club members yet.</div>'}
          </div>
        </div>
      `;
    }).join('');

    attBox.querySelectorAll('button[data-toggle-roll]').forEach(btn => {
      btn.addEventListener('click', () => {
        const pane = document.getElementById(`rollCall_${btn.getAttribute('data-toggle-roll')}`);
        if (!pane) return;
        const showing = pane.style.display !== 'none';
        pane.style.display = showing ? 'none' : 'block';
        btn.textContent = showing ? 'Take Roll Call' : 'Hide Roll Call';
      });
    });

    attBox.querySelectorAll('button[data-del-att]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-del-att');
        await fetch(`${API}/api/mentor/attendance/${encodeURIComponent(id)}`, { method: 'DELETE', headers: { 'Authorization': `Bearer ${token}` } });
        loadCalendarWorkspace();
      });
    });

    attBox.querySelectorAll('button[data-att-session]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const sid = btn.getAttribute('data-att-session');
        const enr = btn.getAttribute('data-att-enr');
        const st = btn.getAttribute('data-att-status');
        const res = await fetch(`${API}/api/mentor/attendance/${encodeURIComponent(sid)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
          body: JSON.stringify({ enrollmentNo: enr, status: st })
        });
        if (res.ok) loadCalendarWorkspace();
      });
    });
  } catch (err) {
    if (attBox) attBox.innerHTML = `<div class="empty-state">${escHtml(err.message)}</div>`;
  }
}

export function initCalendarModule() {
  eventDrawerCtrl = bindDashDrawer(
    'createEventDrawer', 'createEventDrawerBackdrop',
    ['closeEventDrawerBtn', 'cancelEventDrawerBtn'],
    () => {
      document.getElementById('eventDrawerError').className = 'status-msg';
      if (state.eventDatePickerCtrl) state.eventDatePickerCtrl.setValue(window.CCWSCalendar.todayIso());
    }
  );
  attDrawerCtrl = bindDashDrawer(
    'createAttDrawer', 'createAttDrawerBackdrop',
    ['closeAttDrawerBtn', 'cancelAttDrawerBtn'],
    () => {
      document.getElementById('attDrawerError').className = 'status-msg';
      if (state.attDatePickerCtrl) state.attDatePickerCtrl.setValue(window.CCWSCalendar.todayIso());
    }
  );

  document.getElementById('openCreateEventDrawerBtn').addEventListener('click', () => eventDrawerCtrl.open());
  document.getElementById('openCreateAttDrawerBtn').addEventListener('click', () => attDrawerCtrl.open());

  document.getElementById('createEventForm').addEventListener('submit', async e => {
    e.preventDefault();
    const errBox = document.getElementById('eventDrawerError');
    errBox.className = 'status-msg';
    try {
      const res = await fetch(`${API}/api/mentor/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
        body: JSON.stringify({
          title: document.getElementById('eventTitleInput').value.trim(),
          eventDate: document.getElementById('eventDateInput').value,
          startTime: document.getElementById('eventTimeInput').value.trim(),
          location: document.getElementById('eventLocationInput').value.trim(),
          description: document.getElementById('eventDescInput').value.trim()
        })
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'Could not create event');
      e.target.reset();
      closeEventDrawer();
      showSaasToast({ title: 'Event published', subtitle: d.event?.title || '' });
      if (d.event?.eventDate) calBoardState.selectedIso = d.event.eventDate;
      await loadCalendarWorkspace();
    } catch (ex) {
      errBox.textContent = ex.message;
      errBox.className = 'status-msg error';
    }
  });

  document.getElementById('createAttForm').addEventListener('submit', async e => {
    e.preventDefault();
    const errBox = document.getElementById('attDrawerError');
    errBox.className = 'status-msg';
    try {
      const res = await fetch(`${API}/api/mentor/attendance`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
        body: JSON.stringify({
          title: document.getElementById('attTitleInput').value.trim(),
          sessionDate: document.getElementById('attDateInput').value,
          startTime: document.getElementById('attTimeInput').value.trim(),
          generateCode: document.getElementById('attGenCodeCheck').checked
        })
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'Could not create session');
      e.target.reset();
      closeAttDrawer();
      showSaasToast({
        title: 'Attendance session started',
        subtitle: d.session?.checkInCode ? 'Share this 4-digit check-in code with students in room.' : d.session?.title,
        copyText: d.session?.checkInCode || ''
      });
      await loadCalendarWorkspace();
    } catch (ex) {
      errBox.textContent = ex.message;
      errBox.className = 'status-msg error';
    }
  });
}
