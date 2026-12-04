export const TOKEN_KEY = 'ccws_student_token';

export const state = {
  currentStudentSession: null,
  studentChatChannel: 'group',
  studentChatTimer: null,
  studentTasksCache: [],
  studentPollsCache: [],
  studentActsCache: [],
  studentGroupMsgsCache: [],
  studentPeersCache: [],
  selectedPeerEnrollment: '',
  lastStudentFeedSig: '',
  pendingStudentFile: null,
  unreadCountsByThread: {},
  studentAttendanceCache: { sessions: [], myAttendancePct: null, presentCount: 0, totalSessions: 0 },
  studentBadgesCache: []
};

export function getToken() {
  return localStorage.getItem(TOKEN_KEY) || '';
}

export function formatRole(role) {
  if (role === 'president') return 'President';
  if (role === 'vice_president') return 'Vice President';
  return 'Member';
}

export function applyStudentClubWaves(clubId) {
  if (window.ccwsRefreshParaWaves) window.ccwsRefreshParaWaves();
  if (window.ccwsApplyClubTheme) window.ccwsApplyClubTheme(clubId || 'student');
  const lp = document.querySelector('.left-panel');
  if (lp && clubId && window.ccwsResolveClubColor) {
    const hex = window.ccwsResolveClubColor(clubId);
    lp.style.background = `linear-gradient(155deg, #162535 12%, ${hex} 115%)`;
  }
}

export function showLoginError(msg) {
  const loginError = document.getElementById('loginError');
  if (!loginError) return;
  loginError.textContent = msg;
  loginError.classList.remove('show');
  void loginError.offsetWidth;
  loginError.classList.add('show');
}
