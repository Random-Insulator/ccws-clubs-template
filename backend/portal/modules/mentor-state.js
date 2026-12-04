import { escHtml } from '/js/api-client.js';

export const API = '';

export const token = localStorage.getItem('cc_token');
export const clubId = localStorage.getItem('cc_clubId');
export const clubName = localStorage.getItem('cc_clubName');
export const mentorName = localStorage.getItem('cc_mentorName');

if (!token || !clubId) {
  window.location.href = 'mentor.html';
}

export const state = {
  allActivities: [],
  allMembers: [],
  allTasksCache: [],
  allPollsCache: [],
  activityDatePickerCtrl: null,
  taskDuePickerCtrl: null,
  eventDatePickerCtrl: null,
  attDatePickerCtrl: null,
  confirmResolver: null,
  openMenuEncId: null,
  activeSelectTrigger: null,
  activeNativeSelect: null
};

export const callbacks = {
  renderMentorOverview: () => {},
  loadActivities: () => Promise.resolve(),
  loadMembers: () => Promise.resolve(),
  loadMentorOverviewData: () => Promise.resolve(),
  loadJoinRequests: () => Promise.resolve(),
  loadClubBadges: () => Promise.resolve(),
  loadTasks: () => Promise.resolve(),
  loadPolls: () => Promise.resolve(),
  loadCalendarWorkspace: () => Promise.resolve(),
  loadResourcesWorkspace: () => Promise.resolve(),
  loadMessagesInbox: () => Promise.resolve(),
  openBadgeDrawer: () => {},
  closeAddDrawer: () => {},
  closeUploadDrawer: () => {},
  closeTaskDrawer: () => {},
  closePollDrawer: () => {},
  closeEventDrawer: () => {},
  closeAttDrawer: () => {},
  closeResDrawer: () => {},
  closeBadgeDrawer: () => {},
  closeRowMenu: () => {}
};

export const getTodayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export function getInitials(name, fallback) {
  const clean = String(name || '').trim();
  if (!clean) return String(fallback || '?').slice(-2).toUpperCase();
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

export function fmtRoleLabel(role) {
  if (role === 'president') return 'President';
  if (role === 'vice_president') return 'Vice President';
  return 'Member';
}

export function openPortalLightbox(images, initialIdx = 0) {
  if (!images || !images.length) return;
  const list = images.map(item => typeof item === 'string' ? { img: item, title: '' } : item);

  const modal = document.getElementById('portalLightbox');
  const imgEl = document.getElementById('plbImg');
  const capEl = document.getElementById('plbCaption');
  const countEl = document.getElementById('plbCounter');
  const prevBtn = document.getElementById('plbPrev');
  const nextBtn = document.getElementById('plbNext');
  const closeBtn = document.getElementById('plbClose');

  let curIdx = initialIdx;

  function renderSlide(idx) {
    curIdx = (idx + list.length) % list.length;
    const item = list[curIdx];
    imgEl.src = item.img;
    imgEl.alt = item.title || '';
    const displayTitle = item.title ? (list.length > 1 ? `${item.title} (${curIdx + 1}/${list.length})` : item.title) : '';
    if (displayTitle) {
      capEl.textContent = displayTitle;
      capEl.style.display = 'inline-block';
    } else {
      capEl.style.display = 'none';
    }
    countEl.textContent = list.length > 1 ? `${curIdx + 1} / ${list.length}` : '';
    prevBtn.style.display = list.length > 1 ? 'flex' : 'none';
    nextBtn.style.display = list.length > 1 ? 'flex' : 'none';
  }

  renderSlide(curIdx);
  modal.style.display = 'flex';

  closeBtn.onclick = () => { modal.style.display = 'none'; };
  prevBtn.onclick = () => renderSlide(curIdx - 1);
  nextBtn.onclick = () => renderSlide(curIdx + 1);
  modal.onclick = (e) => { if (e.target === modal) modal.style.display = 'none'; };

  document.removeEventListener('keydown', window._portalLbKey);
  window._portalLbKey = (e) => {
    if (modal.style.display !== 'flex') return;
    if (e.key === 'Escape') modal.style.display = 'none';
    if (e.key === 'ArrowLeft' && list.length > 1) renderSlide(curIdx - 1);
    if (e.key === 'ArrowRight' && list.length > 1) renderSlide(curIdx + 1);
  };
  document.addEventListener('keydown', window._portalLbKey);
}

export function initMentorBrandingAndGreeting() {
  document.title = `${clubName} Dashboard — CambridgeClubs`;
  const CLUB_COLOR_MAP = {
    teded: '#e8504a', robotics: '#2563eb', cookery: '#df4615',
    theatre: '#d946b0', drama: '#d946b0', eco: '#16a34a',
    technocrates: '#0284c7', technogrades: '#0284c7', science: '#0284c7',
    literary: '#b45309'
  };
  const cidLower = String(clubId || '').toLowerCase();
  const immediateHex = CLUB_COLOR_MAP[cidLower] || '#1b2a3a';
  document.documentElement.style.setProperty('--club-color', immediateHex);

  let rawName = String(mentorName || '').split('&')[0].trim();
  rawName = rawName.replace(/^(ms|mrs|mr|dr|prof|miss|shri|smt)\.?\s*/i, '').trim();
  const firstToken = (rawName.split(/\s+/)[0] || '').replace(/[^a-zA-Z'-]/g, '');
  const cleanFirst = firstToken ? (firstToken.charAt(0).toUpperCase() + firstToken.slice(1)) : 'Mentor';

  const hr = new Date().getHours();
  const part = hr < 12 ? 'Good morning' : hr < 17 ? 'Good afternoon' : 'Good evening';
  const greetEl = document.getElementById('mHeroGreeting');
  const subEl = document.getElementById('mHeroSub');
  if (greetEl) {
    greetEl.innerHTML = `${part}, <span class="cc-club-name-accent">${escHtml(cleanFirst)}</span>`;
  }
  if (subEl) {
    subEl.textContent = `Here's what your students have submitted and what's happening in ${clubName || clubId} Club.`;
  }
  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', () => {
      if (window.ccwsRefreshParaWaves) window.ccwsRefreshParaWaves();
      if (window.ccwsApplyClubTheme) window.ccwsApplyClubTheme(clubId);
    });
  } else {
    if (window.ccwsRefreshParaWaves) window.ccwsRefreshParaWaves();
  }
  if (window.ccwsApplyClubTheme) window.ccwsApplyClubTheme(clubId);
}

export function showSaasToast({ title, subtitle = '', copyText = '', isError = false, duration = 4000 }) {
  const container = document.getElementById('saasToastContainer');
  const toast = document.createElement('div');
  toast.className = `saas-toast ${isError ? 'is-error' : ''}`;

  const copyRow = copyText ? `
    <div class="saas-toast-code-row">
      <span class="saas-toast-code">${escHtml(copyText)}</span>
      <button type="button" class="saas-copy-btn">Copy</button>
    </div>
  ` : '';

  toast.innerHTML = `
    <div style="min-width:0; flex:1;">
      <div class="saas-toast-title">${escHtml(title)}</div>
      ${subtitle ? `<div class="saas-toast-sub">${escHtml(subtitle)}</div>` : ''}
      ${copyRow}
    </div>
    <button type="button" class="saas-toast-close" aria-label="Dismiss">✕</button>
  `;

  const removeToast = () => {
    if (toast.parentNode) toast.remove();
  };
  toast.querySelector('.saas-toast-close').addEventListener('click', removeToast);

  const copyBtn = toast.querySelector('.saas-copy-btn');
  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(copyText);
        copyBtn.textContent = 'Copied!';
        setTimeout(() => { copyBtn.textContent = 'Copy'; }, 2000);
      } catch {
        copyBtn.textContent = 'Select & Copy';
      }
    });
  }

  container.appendChild(toast);
  if (!copyText && duration > 0) {
    setTimeout(removeToast, duration);
  }
}

export function openConfirmModal({ title, description, confirmLabel = 'Confirm', danger = true }) {
  return new Promise((resolve) => {
    state.confirmResolver = resolve;
    const backdrop = document.getElementById('saasConfirmBackdrop');
    const okBtn = document.getElementById('saasConfirmOk');
    document.getElementById('saasConfirmTitle').textContent = title;
    document.getElementById('saasConfirmDesc').textContent = description;
    okBtn.textContent = confirmLabel;
    okBtn.className = danger ? 'saas-btn-danger' : 'saas-btn-primary';
    backdrop.classList.add('open');
  });
}

export function closeConfirmModal(result) {
  document.getElementById('saasConfirmBackdrop').classList.remove('open');
  if (state.confirmResolver) {
    const res = state.confirmResolver;
    state.confirmResolver = null;
    res(result);
  }
}

export function bindDashDrawer(drawerId, backdropId, closeBtnIds, onOpen) {
  const drawer = document.getElementById(drawerId);
  const backdrop = document.getElementById(backdropId);
  const close = () => {
    if (backdrop) backdrop.classList.remove('open');
    if (drawer) drawer.classList.remove('open');
  };
  const open = (...args) => {
    if (typeof onOpen === 'function') onOpen(...args);
    if (backdrop) backdrop.classList.add('open');
    if (drawer) drawer.classList.add('open');
  };
  if (backdrop) backdrop.addEventListener('click', close);
  (closeBtnIds || []).forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('click', close);
  });
  return { open, close };
}

export function closeRowMenu() {
  const menu = document.getElementById('rowActionMenu');
  if (!menu) return;
  menu.classList.remove('open');
  menu.setAttribute('aria-hidden', 'true');
  state.openMenuEncId = null;
  document.querySelectorAll('.row-menu-btn.is-open').forEach(b => b.classList.remove('is-open'));
}

export function closeCustomSelectMenu() {
  const menu = document.getElementById('ccSelectMenu');
  if (!menu) return;
  menu.classList.remove('open');
  menu.setAttribute('aria-hidden', 'true');
  if (state.activeSelectTrigger) {
    state.activeSelectTrigger.classList.remove('is-open');
    state.activeSelectTrigger.setAttribute('aria-expanded', 'false');
  }
  state.activeSelectTrigger = null;
  state.activeNativeSelect = null;
}

export function syncCustomSelect(selectEl) {
  if (!selectEl || !selectEl._ccTrigger) return;
  const trigger = selectEl._ccTrigger;
  const labelSpan = trigger.querySelector('.cc-select-label');
  const selectedOpt = selectEl.options[selectEl.selectedIndex];
  if (labelSpan) labelSpan.textContent = selectedOpt ? selectedOpt.textContent : '';

  if (selectEl._ccVariant === 'pill') {
    trigger.className = `cc-select-trigger is-pill role-${selectEl.value || 'member'}`;
  }
  trigger.disabled = !!selectEl.disabled;
}

export function openCustomSelectMenu(selectEl, trigger) {
  const menu = document.getElementById('ccSelectMenu');
  if (state.activeNativeSelect === selectEl && menu.classList.contains('open')) {
    closeCustomSelectMenu();
    return;
  }
  closeRowMenu();
  closeCustomSelectMenu();

  state.activeNativeSelect = selectEl;
  state.activeSelectTrigger = trigger;
  trigger.classList.add('is-open');
  trigger.setAttribute('aria-expanded', 'true');

  const opts = Array.from(selectEl.options);
  menu.innerHTML = opts.map((opt, idx) => {
    const isSel = idx === selectEl.selectedIndex;
    return `
      <button type="button" role="option" aria-selected="${isSel}" class="cc-select-option ${isSel ? 'is-selected' : ''}" data-opt-val="${escHtml(opt.value)}">
        <span>${escHtml(opt.textContent)}</span>
        <svg class="cc-select-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
      </button>
    `;
  }).join('');

  menu.querySelectorAll('.cc-select-option').forEach(btn => {
    btn.addEventListener('click', () => {
      const val = btn.getAttribute('data-opt-val');
      const changed = selectEl.value !== val;
      selectEl.value = val;
      syncCustomSelect(selectEl);
      closeCustomSelectMenu();
      if (changed) {
        selectEl.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
  });

  menu.classList.add('open');
  menu.setAttribute('aria-hidden', 'false');

  const rect = trigger.getBoundingClientRect();
  const minW = Math.max(rect.width, selectEl._ccVariant === 'pill' ? 160 : rect.width);
  menu.style.minWidth = `${minW}px`;
  const menuW = Math.max(menu.offsetWidth, minW);
  const menuH = Math.min(270, menu.scrollHeight + 12);
  const left = Math.max(10, Math.min(window.innerWidth - menuW - 10, rect.left));
  const openUp = rect.bottom + menuH + 10 > window.innerHeight && rect.top > menuH + 12;
  const top = openUp ? Math.max(10, rect.top - menuH - 6) : rect.bottom + 6;
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

export function enhanceCustomSelect(selectEl, opts = {}) {
  if (!selectEl) return;
  if (selectEl._ccEnhanced) {
    syncCustomSelect(selectEl);
    return;
  }
  const variant = opts.variant || 'default';
  selectEl._ccEnhanced = true;
  selectEl._ccVariant = variant;

  const wrap = document.createElement('div');
  wrap.className = `cc-select-wrap ${variant === 'filter' || variant === 'pill' || variant === 'cal-pill' ? 'is-inline' : ''}`;
  selectEl.parentNode.insertBefore(wrap, selectEl);
  wrap.appendChild(selectEl);
  selectEl.classList.add('cc-native-hidden');
  selectEl.tabIndex = -1;

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  if (selectEl.getAttribute('aria-label')) {
    trigger.setAttribute('aria-label', selectEl.getAttribute('aria-label'));
  }
  const variantCls = variant === 'filter'
    ? 'is-filter'
    : variant === 'cal-pill'
      ? 'is-cal-pill'
      : variant === 'pill'
        ? `is-pill role-${selectEl.value || 'member'}`
        : '';
  trigger.className = `cc-select-trigger ${variantCls}`;
  trigger.innerHTML = `<span class="cc-select-label"></span><svg class="cc-select-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>`;

  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    if (trigger.disabled) return;
    openCustomSelectMenu(selectEl, trigger);
  });

  selectEl._ccTrigger = trigger;
  wrap.appendChild(trigger);
  syncCustomSelect(selectEl);
}
