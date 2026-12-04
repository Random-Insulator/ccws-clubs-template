import { apiRequest, escHtml, fmtFileSize } from '../api-client.js';
import { state, getToken, formatRole } from './student-state.js';

function getStudentSeenKey() {
  if (!state.currentStudentSession) return 'cc_stu_seen_default';
  return `cc_stu_seen_${String(state.currentStudentSession.clubId || '').toLowerCase()}_${state.currentStudentSession.enrollmentNo}`;
}

function readStudentSeenMap() {
  try {
    return JSON.parse(localStorage.getItem(getStudentSeenKey()) || '{}') || {};
  } catch {
    return {};
  }
}

export function markStudentThreadSeen(threadKey, tsIso) {
  if (!threadKey) return;
  try {
    const map = readStudentSeenMap();
    const nextIso = tsIso || new Date().toISOString();
    if (!map[threadKey] || Date.parse(nextIso) >= Date.parse(map[threadKey])) {
      map[threadKey] = nextIso;
      localStorage.setItem(getStudentSeenKey(), JSON.stringify(map));
    }
    state.unreadCountsByThread[threadKey] = 0;
    applyStudentUnreadBadgesToDom();
  } catch {}
}

export function getThreadUnreadCount(key) {
  return state.unreadCountsByThread[key] || 0;
}

export function applyStudentUnreadBadgesToDom() {
  const grp = state.unreadCountsByThread.group || 0;
  const dir = state.unreadCountsByThread.direct || 0;
  let total = grp + dir;
  Object.entries(state.unreadCountsByThread).forEach(([k, v]) => {
    if (k.startsWith('peer|')) total += (v || 0);
  });
  const tabBadge = document.getElementById('sChatTabBadge');
  const grpBadge = document.getElementById('sChanGroupUnread');
  const dirBadge = document.getElementById('sChanDirectUnread');
  if (tabBadge) {
    tabBadge.textContent = String(total);
    tabBadge.style.display = total > 0 ? 'inline-flex' : 'none';
  }
  if (grpBadge) {
    grpBadge.textContent = String(grp);
    grpBadge.style.display = grp > 0 ? 'inline-flex' : 'none';
  }
  if (dirBadge) {
    dirBadge.textContent = String(dir);
    dirBadge.style.display = dir > 0 ? 'inline-flex' : 'none';
  }
}

export async function loadStudentOverviewChat(onOverviewRefresh) {
  const tok = getToken();
  if (!tok) return;
  try {
    const d = await apiRequest('/api/club-space/messages?channel=group', { token: tok });
    state.studentGroupMsgsCache = d.messages || [];
    if (onOverviewRefresh) onOverviewRefresh();
  } catch {}
}

export async function loadStudentPeers() {
  const tok = getToken();
  if (!tok) return;
  try {
    const d = await apiRequest('/api/student/peers', { token: tok });
    state.studentPeersCache = d.peers || [];
    renderStudentChatSidebar();
  } catch {}
}

export function renderStudentChatSidebar() {
  const grpBtn = document.getElementById('sChanGroup');
  const dirBtn = document.getElementById('sChanDirect');
  const peerList = document.getElementById('sPeerThreadList');
  if (grpBtn) grpBtn.classList.toggle('is-active', state.studentChatChannel === 'group');
  if (dirBtn) dirBtn.classList.toggle('is-active', state.studentChatChannel === 'direct');
  if (!peerList) return;
  if (!state.studentPeersCache.length) {
    peerList.innerHTML = '<div style="padding:10px 16px; font-size:0.78rem; color:#64748B;">No other active members yet</div>';
    return;
  }
  peerList.innerHTML = state.studentPeersCache.map(p => {
    const isAct = state.studentChatChannel === 'peer' && state.selectedPeerEnrollment === p.enrollmentNo;
    const roleLbl = p.memberRole && p.memberRole !== 'member' ? formatRole(p.memberRole) : (p.enrollmentNo || 'Member');
    const unreadN = getThreadUnreadCount(`peer|${p.enrollmentNo}`);
    return `
      <button type="button" class="s-inbox-chan-btn ${isAct ? 'is-active' : ''}" onclick="selectStudentChatChannel('peer', '${escHtml(p.enrollmentNo)}')">
        <span class="s-inbox-chan-name" style="display:flex;align-items:center;justify-content:space-between;gap:6px;">${escHtml(p.name)}${unreadN > 0 ? `<span class="cc-unread-pill">${unreadN}</span>` : ''}</span>
        <span class="s-inbox-chan-preview">${escHtml(roleLbl)}</span>
      </button>
    `;
  }).join('');
}

export async function selectStudentChatChannel(ch, peerEnroll) {
  state.studentChatChannel = ch;
  state.selectedPeerEnrollment = peerEnroll || '';
  const titleEl = document.getElementById('sInboxActiveTitle');
  const subEl = document.getElementById('sInboxActiveSub');
  const inputEl = document.getElementById('sChatInput');

  if (ch === 'group') {
    if (titleEl) titleEl.textContent = '# Club Group Chat';
    if (subEl) subEl.textContent = 'Visible to all active members of your club';
    if (inputEl) inputEl.placeholder = 'Write a message to your club...';
  } else if (ch === 'direct') {
    if (titleEl) titleEl.textContent = 'Message Mentor';
    if (subEl) subEl.textContent = 'Private 1-on-1 conversation with your club mentor';
    if (inputEl) inputEl.placeholder = 'Send a private message to your club mentor...';
  } else {
    const peer = state.studentPeersCache.find(p => p.enrollmentNo === state.selectedPeerEnrollment);
    if (titleEl) titleEl.textContent = peer ? peer.name : 'Member Chat';
    if (subEl) subEl.textContent = peer ? `Direct message with ${peer.name}` : 'Select a club member';
    if (inputEl) inputEl.placeholder = peer ? `Message ${peer.name}...` : 'Write a message to this member...';
  }
  renderStudentChatSidebar();
  await loadStudentMessages();
}

export function onStudentFileSelect(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  if (file.size > 15 * 1024 * 1024) {
    alert('File is too large (max 15 MB).');
    input.value = '';
    return;
  }
  state.pendingStudentFile = file;
  const prev = document.getElementById('sAttachPreview');
  const lbl = document.getElementById('sAttachPreviewLabel');
  if (lbl) lbl.textContent = `📎 ${file.name} (${fmtFileSize(file.size)})`;
  if (prev) prev.style.display = 'flex';
}

export function clearStudentAttachment() {
  state.pendingStudentFile = null;
  const fi = document.getElementById('sChatFileInput');
  const prev = document.getElementById('sAttachPreview');
  if (fi) fi.value = '';
  if (prev) prev.style.display = 'none';
}

function renderStudentAttachment(att) {
  if (!att || !att.url) return '';
  const safeUrl = escHtml(att.url);
  const safeName = escHtml(att.name || 'Attachment');
  const sizeLbl = att.size ? fmtFileSize(att.size) : '';
  const isImg = String(att.mimeType || '').startsWith('image/');
  return `
    <div class="s-msg-att">
      ${isImg ? `<a href="${safeUrl}" target="_blank" rel="noopener"><img class="s-msg-att-img" src="${safeUrl}" alt="${safeName}" loading="lazy" /></a>` : ''}
      <a class="s-msg-att-file" href="${safeUrl}" download="${safeName}" target="_blank" rel="noopener">
        <span>📎 ${safeName}</span>
        ${sizeLbl ? `<span class="s-msg-att-size">(${escHtml(sizeLbl)})</span>` : ''}
      </a>
    </div>
  `;
}

export async function loadStudentMessages(silent = false) {
  const tok = getToken();
  const feed = document.getElementById('sChatFeed');
  const pinned = document.getElementById('sChatPinned');
  if (!tok || !feed) return;
  try {
    if (state.studentChatChannel === 'peer' && !state.selectedPeerEnrollment) {
      pinned.style.display = 'none';
      feed.innerHTML = '<div style="padding:24px; text-align:center; color:#64748b; font-size:13px;">Select a club member above to start messaging.</div>';
      return;
    }
    const qs = state.studentChatChannel === 'peer'
      ? `channel=peer&peerEnrollmentNo=${encodeURIComponent(state.selectedPeerEnrollment)}`
      : `channel=${state.studentChatChannel}`;
    const d = await apiRequest(`/api/club-space/messages?${qs}`, { token: tok });
    const msgs = d.messages || [];
    const threadKey = state.studentChatChannel === 'peer' ? `peer|${state.selectedPeerEnrollment}` : state.studentChatChannel;
    const latestTs = msgs.length ? msgs[msgs.length - 1].createdAt : new Date().toISOString();
    markStudentThreadSeen(threadKey, latestTs);

    const pinnedMsg = state.studentChatChannel === 'group' ? [...msgs].reverse().find(m => m.pinned) : null;
    if (pinnedMsg) {
      pinned.style.display = 'block';
      pinned.innerHTML = `<strong>Pinned:</strong> ${escHtml(pinnedMsg.body)}`;
    } else {
      pinned.style.display = 'none';
    }

    if (!msgs.length) {
      const emptySig = `${state.studentChatChannel}|${state.selectedPeerEnrollment}|empty`;
      if (silent && state.lastStudentFeedSig === emptySig) return;
      state.lastStudentFeedSig = emptySig;
      const emptyMsg = state.studentChatChannel === 'group'
        ? 'No group messages yet.'
        : state.studentChatChannel === 'direct'
          ? 'Start a direct conversation with your club mentor.'
          : 'No messages with this member yet. Say hello!';
      feed.innerHTML = `<div style="padding:24px; text-align:center; color:#64748b; font-size:13px;">${emptyMsg}</div>`;
      return;
    }
    const sig = `${state.studentChatChannel}|${state.selectedPeerEnrollment}|${msgs.map(m => `${m._id}:${m.pinned ? 1 : 0}`).join(',')}`;
    if (silent && sig === state.lastStudentFeedSig) return;
    state.lastStudentFeedSig = sig;
    const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
    feed.innerHTML = msgs.map(m => {
      const isMe = state.currentStudentSession && m.senderId === state.currentStudentSession.enrollmentNo;
      const timeStr = m.createdAt ? new Date(m.createdAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : '';
      return `
        <div class="s-msg ${isMe ? 'is-me' : ''}">
          <div class="s-msg-meta">
            <strong>${escHtml(m.senderName)}</strong>
            <span class="s-msg-badge ${m.senderRole === 'mentor' ? 'mentor' : ''}">${escHtml(m.senderBadge)}</span>
            <span>${escHtml(timeStr)}</span>
          </div>
          <div class="s-msg-bubble">${m.body ? escHtml(m.body) : ''}${renderStudentAttachment(m.attachment)}</div>
        </div>
      `;
    }).join('');
    if (!silent || nearBottom) feed.scrollTop = feed.scrollHeight;
  } catch {}
}

export async function refreshStudentChatUnreads() {
  const tok = getToken();
  if (!tok || !state.currentStudentSession) return;
  const seenMap = readStudentSeenMap();
  const myId = state.currentStudentSession.enrollmentNo;
  try {
    const [gd, dd, pd] = await Promise.all([
      apiRequest('/api/club-space/messages?channel=group', { token: tok }).catch(() => null),
      apiRequest('/api/club-space/messages?channel=direct', { token: tok }).catch(() => null),
      apiRequest('/api/student/peers', { token: tok }).catch(() => null)
    ]);
    const nextCounts = { group: 0, direct: 0 };
    const countUnread = (msgs, key) => {
      const seenAt = seenMap[key] ? Date.parse(seenMap[key]) : 0;
      return (msgs || []).filter(m => m.senderId !== myId && Date.parse(m.createdAt || 0) > seenAt).length;
    };
    if (gd) nextCounts.group = countUnread(gd.messages, 'group');
    if (dd) nextCounts.direct = countUnread(dd.messages, 'direct');
    if (pd) {
      const peers = pd.peers || [];
      state.studentPeersCache = peers;
      await Promise.all(peers.slice(0, 15).map(async p => {
        const pKey = `peer|${p.enrollmentNo}`;
        const pData = await apiRequest(`/api/club-space/messages?channel=peer&peerEnrollmentNo=${encodeURIComponent(p.enrollmentNo)}`, { token: tok }).catch(() => null);
        if (pData) nextCounts[pKey] = countUnread(pData.messages || [], pKey);
      }));
    }
    state.unreadCountsByThread = nextCounts;
    applyStudentUnreadBadgesToDom();
    renderStudentChatSidebar();
  } catch {}
}

export function initStudentChatForm() {
  const form = document.getElementById('sChatForm');
  if (!form) return;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const tok = getToken();
    const input = document.getElementById('sChatInput');
    const sendBtn = document.getElementById('sChatSendBtn');
    const body = input.value.trim();
    if (!tok || (!body && !state.pendingStudentFile)) return;
    if (state.studentChatChannel === 'peer' && !state.selectedPeerEnrollment) return;

    const fileToSend = state.pendingStudentFile;
    input.value = '';
    clearStudentAttachment();
    if (sendBtn) sendBtn.disabled = true;

    try {
      let attachment = null;
      if (fileToSend) {
        const fd = new FormData();
        fd.append('file', fileToSend);
        const upData = await apiRequest('/api/club-space/upload', { token: tok, method: 'POST', formData: fd });
        attachment = upData.attachment;
      }
      await apiRequest('/api/club-space/messages', {
        token: tok,
        method: 'POST',
        body: {
          channel: state.studentChatChannel,
          recipientEnrollmentNo: state.studentChatChannel === 'peer' ? state.selectedPeerEnrollment : undefined,
          body,
          attachment
        }
      });
      await loadStudentMessages();
    } catch (err) {
      alert(err.message || 'Could not send message.');
    } finally {
      if (sendBtn) sendBtn.disabled = false;
    }
  });
}
