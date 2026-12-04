import { escHtml, fmtFileSize } from '/js/api-client.js';
import { API, token, clubId, state, showSaasToast, openConfirmModal } from './mentor-state.js';

let activeChatChannel = 'group';
let activeChatEnrollment = '';
let directThreadCache = [];
let peerThreadCache = [];
let lastMentorFeedSig = '';
let lastPeerFeedSig = '';
let activeMsgSubtab = 'inbox';
let activePeerThreadId = '';
let pendingMentorFile = null;
let msgPollTimer = null;

function getMentorSeenMap() {
  try {
    return JSON.parse(localStorage.getItem(`cc_mentor_seen_${clubId}`) || '{}');
  } catch { return {}; }
}

function markMentorThreadSeen(key, ts) {
  if (!key) return;
  const map = getMentorSeenMap();
  const stamp = ts || new Date().toISOString();
  if (!map[key] || stamp > map[key]) {
    map[key] = stamp;
    try { localStorage.setItem(`cc_mentor_seen_${clubId}`, JSON.stringify(map)); } catch {}
  }
}

function formatShortChatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay
    ? d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
}

function isThreadUnread(key, lastAt, lastSenderRole) {
  if (!lastAt) return false;
  if (lastSenderRole === 'mentor') return false;
  const seen = getMentorSeenMap()[key] || '';
  return !seen || lastAt > seen;
}

export function stopChatPolling() {
  if (msgPollTimer) {
    clearInterval(msgPollTimer);
    msgPollTimer = null;
  }
}

export function startChatPolling() {
  stopChatPolling();
  msgPollTimer = setInterval(() => loadActiveMessages(true), 5000);
}

export function switchMessageSubtab(subtab) {
  activeMsgSubtab = subtab === 'peer' ? 'peer' : 'inbox';
  const inboxPane = document.getElementById('msgInboxPane');
  const peerPane = document.getElementById('msgPeerPane');
  const inboxBtn = document.getElementById('msgSubtabInbox');
  const peerBtn = document.getElementById('msgSubtabPeer');
  if (inboxPane) inboxPane.style.display = activeMsgSubtab === 'inbox' ? 'grid' : 'none';
  if (peerPane) peerPane.style.display = activeMsgSubtab === 'peer' ? 'grid' : 'none';
  if (inboxBtn) inboxBtn.classList.toggle('is-active', activeMsgSubtab === 'inbox');
  if (peerBtn) peerBtn.classList.toggle('is-active', activeMsgSubtab === 'peer');

  if (activeMsgSubtab === 'peer') {
    if (!activePeerThreadId) {
      peerThreadCache.forEach(pt => markMentorThreadSeen(`peer:${pt.threadId}`, pt.lastAt));
    }
    renderDirectSidebar();
    loadPeerOversightMessages();
  } else {
    renderDirectSidebar();
    loadActiveMessages();
  }
}

export async function loadMessagesInbox() {
  try {
    const [dRes, pRes] = await Promise.all([
      fetch(`${API}/api/mentor/direct-threads`, { headers: { 'Authorization': `Bearer ${token}` } }),
      fetch(`${API}/api/mentor/peer-threads`, { headers: { 'Authorization': `Bearer ${token}` } })
    ]);
    if (dRes.ok) { const d = await dRes.json(); directThreadCache = d.threads || []; }
    if (pRes.ok) { const p = await pRes.json(); peerThreadCache = p.threads || []; }
  } catch {}
  renderDirectSidebar();
  if (activeMsgSubtab === 'peer') {
    await loadPeerOversightMessages();
  } else {
    await loadActiveMessages();
  }
}

export function renderDirectSidebar() {
  const container = document.getElementById('directThreadList');
  const peerContainer = document.getElementById('peerThreadList');
  const threadMap = new Map(directThreadCache.map(t => [t.enrollmentNo, t]));
  const activeStudents = state.allMembers.filter(m => m.status !== 'revoked');
  document.getElementById('chanGroupBtn').classList.toggle('is-active', activeChatChannel === 'group');
  const peerAllBtn = document.getElementById('chanPeerAllBtn');
  if (peerAllBtn) peerAllBtn.classList.toggle('is-active', !activePeerThreadId);

  const sortedStudents = [...activeStudents].sort((a, b) => {
    const ta = threadMap.get(a.enrollmentNo)?.lastAt || '';
    const tb = threadMap.get(b.enrollmentNo)?.lastAt || '';
    if (ta !== tb) return tb.localeCompare(ta);
    return String(a.name || a.enrollmentNo).localeCompare(String(b.name || b.enrollmentNo));
  });

  let inboxUnread = 0;
  let peerUnread = 0;

  container.innerHTML = sortedStudents.map(m => {
    const t = threadMap.get(m.enrollmentNo);
    const isAct = activeMsgSubtab === 'inbox' && activeChatChannel === 'direct' && activeChatEnrollment === m.enrollmentNo;
    const unread = !isAct && t && isThreadUnread(`direct:${m.enrollmentNo}`, t.lastAt, t.lastSenderRole);
    if (unread) inboxUnread += 1;
    const preview = t ? t.lastMessage : m.enrollmentNo;
    const timeLbl = t ? formatShortChatTime(t.lastAt) : '';
    return `
      <button type="button" class="inbox-chan-btn ${isAct ? 'is-active' : ''} ${unread ? 'is-unread' : ''}" onclick="selectMessageChannel('direct', '${escHtml(m.enrollmentNo)}')">
        <div class="inbox-chan-top">
          <span class="inbox-chan-name">${escHtml(m.name || m.enrollmentNo)}</span>
          ${timeLbl ? `<span class="inbox-chan-time">${escHtml(timeLbl)}</span>` : ''}
        </div>
        <div class="inbox-chan-bottom">
          <span class="inbox-chan-preview">${escHtml(preview)}</span>
          ${unread ? '<span class="inbox-unread-dot" title="Unread"></span>' : ''}
        </div>
      </button>
    `;
  }).join('') || '<div style="padding:12px 16px; font-size:0.8rem; color:#64748B;">No active students yet</div>';

  if (peerContainer) {
    const sortedPeers = [...peerThreadCache].sort((a, b) => String(b.lastAt || '').localeCompare(String(a.lastAt || '')));
    peerContainer.innerHTML = sortedPeers.map(pt => {
      const isAct = activeMsgSubtab === 'peer' && activePeerThreadId === pt.threadId;
      const unread = !isAct && isThreadUnread(`peer:${pt.threadId}`, pt.lastAt, 'student');
      if (unread) peerUnread += 1;
      const timeLbl = formatShortChatTime(pt.lastAt);
      return `
        <button type="button" class="inbox-chan-btn ${isAct ? 'is-active' : ''} ${unread ? 'is-unread' : ''}" onclick="selectPeerOversightThread('${escHtml(pt.threadId)}')">
          <div class="inbox-chan-top">
            <span class="inbox-chan-name">${escHtml(pt.label || 'Member Chat')}</span>
            ${timeLbl ? `<span class="inbox-chan-time">${escHtml(timeLbl)}</span>` : ''}
          </div>
          <div class="inbox-chan-bottom">
            <span class="inbox-chan-preview">${escHtml(pt.lastSenderName ? pt.lastSenderName + ': ' : '')}${escHtml(pt.lastMessage)}</span>
            ${unread ? '<span class="inbox-unread-dot" title="Unread"></span>' : ''}
          </div>
        </button>
      `;
    }).join('') || '<div style="padding:10px 16px; font-size:0.78rem; color:#64748B;">No student-to-student chats yet</div>';
  }

  const inboxSubBtn = document.getElementById('msgSubtabInbox');
  if (inboxSubBtn) {
    inboxSubBtn.innerHTML = inboxUnread > 0
      ? `Club &amp; Direct Messages <span class="tab-unread-badge">${inboxUnread}</span>`
      : 'Club &amp; Direct Messages';
  }
  const peerSubBtn = document.getElementById('msgSubtabPeer');
  if (peerSubBtn) {
    peerSubBtn.innerHTML = peerUnread > 0
      ? `Student-to-Student Messages <span class="tab-unread-badge">${peerUnread}</span>`
      : 'Student-to-Student Messages';
  }
  const totalUnread = inboxUnread + peerUnread;
  const tabBtn = document.getElementById('dashTabMessages');
  if (tabBtn) {
    tabBtn.innerHTML = totalUnread > 0
      ? `Messages <span class="tab-unread-badge">${totalUnread}</span>`
      : 'Messages';
  }
}

export function selectMessageChannel(channel, targetId) {
  activeChatChannel = channel === 'direct' ? 'direct' : 'group';
  activeChatEnrollment = targetId || '';
  if (activeChatChannel === 'direct' && activeChatEnrollment) {
    const t = directThreadCache.find(x => x.enrollmentNo === activeChatEnrollment);
    markMentorThreadSeen(`direct:${activeChatEnrollment}`, t?.lastAt);
  }
  const member = state.allMembers.find(m => m.enrollmentNo === activeChatEnrollment);
  document.getElementById('inboxActiveTitle').textContent = activeChatChannel === 'group'
    ? '# Club Group Chat'
    : `Direct · ${member?.name || activeChatEnrollment}`;
  document.getElementById('inboxActiveSub').textContent = activeChatChannel === 'group'
    ? 'Visible to all active members of your club'
    : `Private 1-on-1 conversation with ${activeChatEnrollment}`;
  document.getElementById('msgComposerInput').placeholder = activeChatChannel === 'group'
    ? 'Message everyone in your club...'
    : `Message ${member?.name || activeChatEnrollment} privately...`;
  renderDirectSidebar();
  loadActiveMessages();
}

export function selectPeerOversightThread(threadId) {
  activePeerThreadId = threadId || '';
  if (activePeerThreadId) {
    const pt = peerThreadCache.find(p => p.threadId === activePeerThreadId);
    markMentorThreadSeen(`peer:${activePeerThreadId}`, pt?.lastAt);
  } else {
    peerThreadCache.forEach(pt => markMentorThreadSeen(`peer:${pt.threadId}`, pt.lastAt));
  }
  const pt = peerThreadCache.find(p => p.threadId === activePeerThreadId);
  document.getElementById('peerActiveTitle').textContent = pt ? pt.label : 'All Member-to-Member Chats';
  document.getElementById('peerActiveSub').textContent = 'Broadcasted student messages · Students cannot delete these';
  renderDirectSidebar();
  loadPeerOversightMessages();
}

export function onMentorFileSelect(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  if (file.size > 15 * 1024 * 1024) {
    showSaasToast({ title: 'File too large', subtitle: 'Maximum file size is 15 MB.', isError: true });
    input.value = '';
    return;
  }
  pendingMentorFile = file;
  const prev = document.getElementById('mentorAttachPreview');
  const lbl = document.getElementById('mentorAttachPreviewLabel');
  if (lbl) lbl.textContent = `📎 ${file.name} (${fmtFileSize(file.size)})`;
  if (prev) prev.style.display = 'flex';
}

export function clearMentorAttachment() {
  pendingMentorFile = null;
  const fi = document.getElementById('mentorChatFileInput');
  const prev = document.getElementById('mentorAttachPreview');
  if (fi) fi.value = '';
  if (prev) prev.style.display = 'none';
}

function renderChatAttachment(att) {
  if (!att || !att.url) return '';
  const safeUrl = escHtml(att.url);
  const safeName = escHtml(att.name || 'Attachment');
  const sizeLbl = att.size ? fmtFileSize(att.size) : '';
  const isImg = String(att.mimeType || '').startsWith('image/');
  return `
    <div class="chat-att">
      ${isImg ? `<a href="${safeUrl}" target="_blank" rel="noopener"><img class="chat-att-img" src="${safeUrl}" alt="${safeName}" loading="lazy" /></a>` : ''}
      <a class="chat-att-file" href="${safeUrl}" download="${safeName}" target="_blank" rel="noopener">
        <span>📎 ${safeName}</span>
        ${sizeLbl ? `<span class="chat-att-size">(${escHtml(sizeLbl)})</span>` : ''}
      </a>
    </div>
  `;
}

export async function loadPeerOversightMessages(silent = false) {
  const feed = document.getElementById('peerFeed');
  if (!feed) return;
  try {
    const qs = activePeerThreadId
      ? `channel=peer&threadId=${encodeURIComponent(activePeerThreadId)}`
      : 'channel=peer';
    const res = await fetch(`${API}/api/club-space/messages?${qs}`, { headers: { 'Authorization': `Bearer ${token}` } });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || 'Failed to load messages');
    const msgs = d.messages || [];
    if (!msgs.length) {
      const emptySig = `peer|${activePeerThreadId}|empty`;
      if (silent && lastPeerFeedSig === emptySig) return;
      lastPeerFeedSig = emptySig;
      feed.innerHTML = '<div class="empty-state">No student-to-student messages recorded yet.</div>';
      return;
    }
    const sig = `peer|${activePeerThreadId}|${msgs.map(m => `${m._id}:${m.pinned ? 1 : 0}`).join(',')}`;
    if (silent && sig === lastPeerFeedSig) return;
    lastPeerFeedSig = sig;
    const wasNearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
    feed.innerHTML = msgs.map(m => {
      const badgeCls = (m.senderBadge || '').toLowerCase().replace(/\s+/g, '_');
      const timeStr = m.createdAt ? new Date(m.createdAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : '';
      const peerArrow = m.recipientName
        ? ` <span style="color:#64748B;">→</span> <strong>${escHtml(m.recipientName)}</strong>`
        : '';
      return `
        <div class="chat-msg-row">
          <div class="chat-msg-meta">
            <strong>${escHtml(m.senderName)}</strong>${peerArrow}
            <span class="chat-role-pill ${escHtml(badgeCls)}">${escHtml(m.senderBadge)}</span>
            <span>${escHtml(timeStr)}</span>
          </div>
          <div class="chat-bubble">${m.body ? escHtml(m.body) : ''}${renderChatAttachment(m.attachment)}</div>
          <div class="chat-msg-actions">
            <button type="button" class="chat-mini-btn" onclick="deleteChatMessage('${escHtml(m._id)}')">Delete</button>
          </div>
        </div>
      `;
    }).join('');
    if (!silent || wasNearBottom) feed.scrollTop = feed.scrollHeight;
  } catch (err) {
    if (!silent) feed.innerHTML = `<div class="empty-state">${escHtml(err.message)}</div>`;
  }
}

export async function loadActiveMessages(silent = false) {
  if (silent && activeMsgSubtab === 'peer') {
    return loadPeerOversightMessages(true);
  }
  const feed = document.getElementById('inboxFeed');
  const pinnedEl = document.getElementById('inboxPinnedBanner');
  try {
    const qs = activeChatChannel === 'direct'
      ? `channel=direct&enrollmentNo=${encodeURIComponent(activeChatEnrollment)}`
      : 'channel=group';
    const res = await fetch(`${API}/api/club-space/messages?${qs}`, { headers: { 'Authorization': `Bearer ${token}` } });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || 'Failed to load messages');
    const msgs = d.messages || [];

    const pinnedMsg = activeChatChannel === 'group' ? [...msgs].reverse().find(m => m.pinned) : null;
    if (pinnedMsg) {
      pinnedEl.style.display = 'flex';
      pinnedEl.innerHTML = `<strong>Pinned:</strong> <span>${escHtml(pinnedMsg.body)}</span>`;
    } else {
      pinnedEl.style.display = 'none';
    }

    if (!msgs.length) {
      const emptySig = `${activeChatChannel}|${activeChatEnrollment}|empty`;
      if (silent && lastMentorFeedSig === emptySig) return;
      lastMentorFeedSig = emptySig;
      feed.innerHTML = '<div class="empty-state">No messages yet. Start the conversation below.</div>';
      return;
    }
    const sig = `${activeChatChannel}|${activeChatEnrollment}|${msgs.map(m => `${m._id}:${m.pinned ? 1 : 0}`).join(',')}`;
    if (silent && sig === lastMentorFeedSig) return;
    lastMentorFeedSig = sig;
    const wasNearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
    feed.innerHTML = msgs.map(m => {
      const isMe = m.senderRole === 'mentor';
      const badgeCls = (m.senderBadge || '').toLowerCase().replace(/\s+/g, '_');
      const timeStr = m.createdAt ? new Date(m.createdAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : '';
      return `
        <div class="chat-msg-row ${isMe ? 'is-me' : ''}">
          <div class="chat-msg-meta">
            <strong>${escHtml(m.senderName)}</strong>
            <span class="chat-role-pill ${escHtml(badgeCls)}">${escHtml(m.senderBadge)}</span>
            <span>${escHtml(timeStr)}</span>
          </div>
          <div class="chat-bubble">${m.body ? escHtml(m.body) : ''}${renderChatAttachment(m.attachment)}</div>
          <div class="chat-msg-actions">
            ${activeChatChannel === 'group' ? `<button type="button" class="chat-mini-btn" onclick="togglePinMessage('${escHtml(m._id)}')">${m.pinned ? 'Unpin' : 'Pin'}</button>` : ''}
            <button type="button" class="chat-mini-btn" onclick="deleteChatMessage('${escHtml(m._id)}')">Delete</button>
          </div>
        </div>
      `;
    }).join('');
    if (!silent || wasNearBottom) feed.scrollTop = feed.scrollHeight;
  } catch (err) {
    if (!silent) feed.innerHTML = `<div class="empty-state">${escHtml(err.message)}</div>`;
  }
}

export async function togglePinMessage(id) {
  await fetch(`${API}/api/mentor/messages/${encodeURIComponent(id)}/pin`, {
    method: 'PATCH',
    headers: { 'Authorization': `Bearer ${token}` }
  });
  loadActiveMessages();
}

export async function deleteChatMessage(id) {
  const ok = await openConfirmModal({
    title: 'Delete message?',
    description: 'Remove this message from the chat history?',
    confirmLabel: 'Delete',
    danger: true
  });
  if (!ok) return;
  await fetch(`${API}/api/mentor/messages/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${token}` }
  });
  loadMessagesInbox();
}

export function initChatModule() {
  document.getElementById('msgComposerForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = document.getElementById('msgComposerInput');
    const sendBtn = document.getElementById('mentorSendBtn');
    const body = input.value.trim();
    if (!body && !pendingMentorFile) return;

    const fileToSend = pendingMentorFile;
    input.value = '';
    clearMentorAttachment();
    if (sendBtn) sendBtn.disabled = true;

    try {
      let attachment = null;
      if (fileToSend) {
        const fd = new FormData();
        fd.append('file', fileToSend);
        const upRes = await fetch(`${API}/api/club-space/upload`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}` },
          body: fd
        });
        if (!upRes.ok) {
          const upErr = await upRes.json().catch(() => ({}));
          throw new Error(upErr.error || 'File upload failed');
        }
        const upData = await upRes.json();
        attachment = upData.attachment;
      }
      const res = await fetch(`${API}/api/club-space/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
        body: JSON.stringify({
          channel: activeChatChannel,
          threadEnrollmentNo: activeChatEnrollment,
          body,
          attachment
        })
      });
      if (!res.ok) { const d = await res.json(); throw new Error(d.error); }
      await loadMessagesInbox();
    } catch (err) {
      showSaasToast({ title: 'Could not send message', subtitle: err.message, isError: true });
    } finally {
      if (sendBtn) sendBtn.disabled = false;
    }
  });
}
