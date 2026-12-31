import { getContrastRatio, getContrastTextColor } from '/js/shared/branding.js';

const TOKEN_KEY = 'cc_admin_token';
const CHUNK_SIZE = 75;

const state = {
  mode: 'update',
  token: '',
  adminSchoolId: '',
  activeStep: 1,
  slugTouched: false,
  houses: [
    { name: 'Amber', color: '#D97706' },
    { name: 'Emerald', color: '#059669' },
    { name: 'Ruby', color: '#DC2626' },
    { name: 'Sapphire', color: '#2563EB' }
  ],
  clubs: [
    { name: 'Robotics', category: 'STEM', mentorName: '' },
    { name: 'Literary', category: 'Humanities', mentorName: '' }
  ],
  parsedStudents: [],
  studentCreds: [],
  mentorCreds: [],
  generatedAdminPassword: '',
  activeSlug: '',
  busy: false
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function escHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeCsvCell(val) {
  let str = String(val ?? '');
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function normalizeHex(hex, fallback = '#0F1C29') {
  const raw = String(hex || '').replace('#', '').trim();
  const full = raw.length === 3 ? raw.split('').map(c => c + c).join('') : raw.slice(0, 6);
  return /^[0-9a-f]{6}$/i.test(full) ? `#${full.toUpperCase()}` : fallback;
}

function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

function isSafeImageSrc(src) {
  const s = String(src || '').trim();
  if (!s) return false;
  if (s.startsWith('/') && !s.startsWith('//')) return true;
  if (/^https?:\/\//i.test(s)) return true;
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(s)) return true;
  return false;
}

function showStatus(msg, kind = 'ok') {
  const el = $('#wlStatus');
  if (!el) return;
  el.textContent = msg;
  el.className = `wl-status show ${kind}`;
}

function clearStatus() {
  const el = $('#wlStatus');
  if (!el) return;
  el.textContent = '';
  el.className = 'wl-status';
}

function getStoredToken() {
  try {
    return localStorage.getItem(TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

function setStoredToken(token) {
  state.token = token || '';
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {}
}

function authHeaders(extra = {}) {
  const h = { ...extra };
  if (state.token) h.Authorization = `Bearer ${state.token}`;
  return h;
}

function clearBrandCaches() {
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('ccws_brand_cache:')) keys.push(k);
    }
    keys.forEach(k => localStorage.removeItem(k));
  } catch {}
}

function downloadBlob(content, filename, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 500);
}

// ─── Stepper Navigation ───────────────────────────────────────────────────────
function goToStep(stepNum) {
  const n = Math.max(1, Math.min(5, Number(stepNum) || 1));
  state.activeStep = n;
  $$('.wl-step-btn').forEach(btn => {
    btn.classList.toggle('is-active', Number(btn.dataset.step) === n);
  });
  $$('.wl-section').forEach(sec => {
    sec.classList.toggle('is-active', Number(sec.dataset.panel) === n);
  });
  updateLaunchSummary();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// ─── Auth Check & Prefill ─────────────────────────────────────────────────────
function setAuthUi(signedIn, labelText) {
  const badge = $('#wlAuthStatus');
  const banner = $('#wlLoginBanner');
  if (badge) {
    badge.textContent = labelText;
    badge.style.background = signedIn ? '#f0fdfa' : '#fffbeb';
    badge.style.color = signedIn ? '#0f766e' : '#b45309';
    badge.style.borderColor = signedIn ? '#99f6e4' : '#fde68a';
  }
  if (banner) {
    banner.style.display = signedIn ? 'none' : 'flex';
  }
}

async function checkAuthAndLoad() {
  state.token = getStoredToken();
  if (!state.token) {
    setAuthUi(false, 'Preview mode (not signed in)');
    renderHouses();
    renderClubs();
    updatePreview();
    return;
  }
  try {
    const res = await fetch('/api/admin/school-config', { headers: authHeaders() });
    if (res.status === 401 || res.status === 403) {
      setStoredToken('');
      setAuthUi(false, 'Session expired — sign in');
      renderHouses();
      renderClubs();
      updatePreview();
      return;
    }
    if (!res.ok) throw new Error('Could not load config');
    const cfg = await res.json();
    state.adminSchoolId = cfg.schoolId || 'ccws';
    setAuthUi(true, `Signed in (${cfg.shortName || cfg.schoolId})`);
    prefillFromConfig(cfg);
  } catch {
    setAuthUi(false, 'Preview mode (offline)');
    renderHouses();
    renderClubs();
    updatePreview();
  }
}

function prefillFromConfig(cfg) {
  if (!cfg) return;
  if (cfg.schoolName) $('#wlSchoolName').value = cfg.schoolName;
  if (cfg.shortName) $('#wlShortName').value = cfg.shortName;
  if (cfg.schoolId) {
    $('#wlSchoolSlug').value = cfg.schoolId;
    state.activeSlug = cfg.schoolId;
  }
  if (cfg.customDomain) $('#wlCustomDomain').value = cfg.customDomain;
  if (cfg.tagline) $('#wlTagline').value = cfg.tagline;
  if (cfg.activeTerm) $('#wlActiveTerm').value = cfg.activeTerm;
  if (cfg.frameworkLabel) $('#wlFramework').value = cfg.frameworkLabel;
  if (cfg.brand?.gradeRange) $('#wlGradeRange').value = cfg.brand.gradeRange;
  if (cfg.brand?.aiName) $('#wlAiName').value = cfg.brand.aiName;
  if (typeof cfg.peerChatEnabled === 'boolean') {
    $('#wlPeerChat').value = cfg.peerChatEnabled ? 'true' : 'false';
  }
  if (cfg.logoUrl && isSafeImageSrc(cfg.logoUrl)) {
    $('#wlLogoUrl').value = cfg.logoUrl;
    $('#wlLogoPreview').src = cfg.logoUrl;
  }
  if (cfg.crestUrl && isSafeImageSrc(cfg.crestUrl)) {
    $('#wlCrestUrl').value = cfg.crestUrl;
    $('#wlCrestPreview').src = cfg.crestUrl;
  }
  setColorPair('Surface', cfg.surfaceColor || '#FFFFFF');
  setColorPair('Ground', cfg.groundColor || '#F8F7F3');
  setColorPair('Primary', cfg.primaryColor || '#0F1C29');
  setColorPair('Accent', cfg.accentColor || '#8B1D2C');
  setColorPair('Gold', cfg.goldColor || '#B88C28');

  if (Array.isArray(cfg.venues) && cfg.venues.length) {
    $('#wlVenues').value = cfg.venues.join(', ');
  }
  if (Array.isArray(cfg.houses) && cfg.houses.length) {
    state.houses = cfg.houses.map(h => ({
      name: String(h.name || '').trim(),
      color: normalizeHex(h.color, '#1B2A3A')
    }));
  }
  renderHouses();
  renderClubs();
  updatePreview();
  updateLaunchLinks(cfg.schoolId === 'ccws' ? '' : cfg.schoolId);
}

// ─── Color Pairs & Live Preview ───────────────────────────────────────────────
function setColorPair(key, hex) {
  const clean = normalizeHex(hex, '#0F1C29');
  const picker = $(`#wl${key}Color`);
  const input = $(`#wl${key}Hex`);
  if (picker) picker.value = clean;
  if (input) input.value = clean;
}

function getFormPalette() {
  return {
    surfaceColor: normalizeHex($('#wlSurfaceHex')?.value, '#FFFFFF'),
    groundColor: normalizeHex($('#wlGroundHex')?.value, '#F8F7F3'),
    primaryColor: normalizeHex($('#wlPrimaryHex')?.value, '#0F1C29'),
    accentColor: normalizeHex($('#wlAccentHex')?.value, '#8B1D2C'),
    goldColor: normalizeHex($('#wlGoldHex')?.value, '#B88C28')
  };
}

function updateContrastPill(elId, fgHex, bgHex) {
  const el = $(elId);
  if (!el) return;
  const ratio = getContrastRatio(fgHex, bgHex);
  const grade = ratio >= 7 ? 'AAA' : (ratio >= 4.5 ? 'AA' : 'Low');
  el.textContent = `${ratio.toFixed(1)}:1 ${grade}`;
  el.className = `wl-pill ${ratio >= 4.5 ? 'wl-pill-ok' : (ratio >= 3 ? 'wl-pill-warn' : 'wl-pill-err')}`;
}

function updatePreview() {
  const schoolName = ($('#wlSchoolName')?.value || '').trim() || 'Cambridge Court World School';
  const shortName = ($('#wlShortName')?.value || '').trim() || (schoolName.split(/\s+/).map(w => w[0] || '').join('').slice(0, 6).toUpperCase() || 'CCWS');
  const tagline = ($('#wlTagline')?.value || '').trim() || 'Student Societies & Holistic Progress Portal';
  const term = ($('#wlActiveTerm')?.value || '').trim() || '2026-27-T1';
  const fw = $('#wlFramework')?.value || 'SEWA';
  const pal = getFormPalette();

  const frame = $('#wlPreviewFrame');
  if (frame) {
    frame.style.setProperty('--pv-surface', pal.surfaceColor);
    frame.style.setProperty('--pv-ground', pal.groundColor);
    frame.style.setProperty('--pv-primary', pal.primaryColor);
    frame.style.setProperty('--pv-accent', pal.accentColor);
    frame.style.setProperty('--pv-gold', pal.goldColor);
    frame.style.setProperty('--pv-primary-ink', getContrastTextColor(pal.primaryColor));
    frame.style.setProperty('--pv-accent-ink', getContrastTextColor(pal.accentColor));
  }

  $('#pvSchoolName').textContent = schoolName;
  $('#pvShort').textContent = shortName;
  $('#pvShortBig').textContent = shortName;
  $('#pvTerm').textContent = term;
  $('#pvFw').textContent = fw;
  $('#pvTagline').textContent = tagline;

  const yr = new Date().getFullYear();
  const cleanShort = shortName.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || 'SCH';
  $('#pvPassId').textContent = `${yr}-${cleanShort}-___`;

  const logoUrl = ($('#wlLogoUrl')?.value || '').trim();
  const crestUrl = ($('#wlCrestUrl')?.value || '').trim();
  if (isSafeImageSrc(logoUrl)) $('#pvLogo').src = logoUrl;
  if (isSafeImageSrc(crestUrl)) $('#pvCrest').src = crestUrl;

  $('#pvSwSurface').style.background = pal.surfaceColor;
  $('#pvSwPrimary').style.background = pal.primaryColor;
  $('#pvSwAccent').style.background = pal.accentColor;
  $('#pvSwGold').style.background = pal.goldColor;

  updateContrastPill('#wlContrastPri', pal.primaryColor, pal.surfaceColor);
  updateContrastPill('#wlContrastAcc', pal.accentColor, pal.surfaceColor);
  updateLaunchSummary();
}

function updateLaunchSummary() {
  const el = $('#wlLaunchSummary');
  if (!el) return;
  const schoolName = ($('#wlSchoolName')?.value || '').trim() || 'your school';
  const modeLabel = state.mode === 'create' ? `Provisions isolated tenant "${schoolName}"` : `Updates active school "${schoolName}"`;
  const studentLabel = state.parsedStudents.length
    ? ` and imports ${state.parsedStudents.length.toLocaleString()} student row(s) in ${CHUNK_SIZE}-row chunks.`
    : ' (no student file queued).';
  const clubsLabel = state.mode === 'create' && state.clubs.length
    ? `, creates ${state.clubs.filter(c => c.name.trim()).length} club(s)`
    : '';
  el.textContent = `${modeLabel}${clubsLabel}${studentLabel}`;
}

function updateLaunchLinks(slug) {
  const cleanSlug = slug && slug !== 'ccws' ? slug : '';
  const qs = cleanSlug ? `?school=${encodeURIComponent(cleanSlug)}` : '';
  const links = [
    { href: `/start.html${qs}`, label: 'Gateway (start) \u2197' },
    { href: `/explore.html${qs}`, label: 'Explore Clubs \u2197' },
    { href: `/student.html${qs}`, label: 'Student Portal \u2197' },
    { href: `/portal${qs}`, label: 'Mentor Portal \u2197' },
    { href: `/admin${qs}`, label: 'Admin Portal \u2197' }
  ];
  const grid = $('#wlLaunchLinks');
  if (!grid) return;
  grid.innerHTML = links
    .map(l => `<a href="${escHtml(l.href)}" target="_blank" rel="noopener" class="wl-btn">${escHtml(l.label)}</a>`)
    .join('');
}

// ─── Houses & Clubs Editors ───────────────────────────────────────────────────
function renderHouses() {
  const list = $('#wlHousesList');
  if (!list) return;
  list.innerHTML = state.houses.map((h, i) => `
    <div class="wl-row-item" data-house-idx="${i}">
      <input type="text" class="wl-input" data-house-field="name" value="${escHtml(h.name)}" placeholder="House name" />
      <div class="wl-color-row">
        <input type="color" data-house-field="color-pick" value="${escHtml(normalizeHex(h.color, '#1B2A3A'))}" />
        <input type="text" class="wl-input" data-house-field="color" value="${escHtml(normalizeHex(h.color, '#1B2A3A'))}" />
      </div>
      <button type="button" class="wl-btn wl-btn-danger" data-remove-house="${i}" style="height:36px;padding:0 10px;" aria-label="Remove house">Remove</button>
    </div>
  `).join('');
}

function renderClubs() {
  const list = $('#wlClubsList');
  if (!list) return;
  if (!state.clubs.length) {
    list.innerHTML = '<div class="wl-hint">No starter clubs queued. You can add clubs here or auto-create them from your student CSV.</div>';
    return;
  }
  list.innerHTML = state.clubs.map((c, i) => `
    <div class="wl-club-item" data-club-idx="${i}">
      <input type="text" class="wl-input" data-club-field="name" value="${escHtml(c.name)}" placeholder="Club name (e.g. Robotics)" />
      <input type="text" class="wl-input" data-club-field="category" value="${escHtml(c.category)}" placeholder="Category (e.g. STEM)" />
      <input type="text" class="wl-input" data-club-field="mentorName" value="${escHtml(c.mentorName)}" placeholder="Mentor name (optional)" />
      <button type="button" class="wl-btn wl-btn-danger" data-remove-club="${i}" style="height:36px;padding:0 10px;" aria-label="Remove club">Remove</button>
    </div>
  `).join('');
}

// ─── Brand Asset Uploader ─────────────────────────────────────────────────────
function bindAssetDropzone(dropId, fileId, urlInputId, previewImgId, pvTargetId) {
  const drop = $(dropId);
  const fileInput = $(fileId);
  if (!drop || !fileInput) return;

  drop.addEventListener('click', () => fileInput.click());
  drop.addEventListener('dragover', e => {
    e.preventDefault();
    drop.classList.add('is-drag');
  });
  drop.addEventListener('dragleave', () => drop.classList.remove('is-drag'));
  drop.addEventListener('drop', e => {
    e.preventDefault();
    drop.classList.remove('is-drag');
    const file = e.dataTransfer?.files?.[0];
    if (file) handleBrandImageUpload(file, urlInputId, previewImgId, pvTargetId);
  });
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (file) handleBrandImageUpload(file, urlInputId, previewImgId, pvTargetId);
    fileInput.value = '';
  });
}

async function handleBrandImageUpload(file, urlInputId, previewImgId, pvTargetId) {
  if (!/^image\/(png|jpeg|jpg|webp|gif)$/i.test(file.type)) {
    showStatus('Please upload a PNG, JPG, WEBP, or GIF image.', 'err');
    return;
  }
  if (file.size > 5 * 1024 * 1024) {
    showStatus('Image must be 5MB or smaller.', 'err');
    return;
  }

  // Instant local preview first
  const reader = new FileReader();
  reader.onload = () => {
    const dataUrl = String(reader.result || '');
    if (isSafeImageSrc(dataUrl)) {
      $(previewImgId).src = dataUrl;
      $(pvTargetId).src = dataUrl;
      if (!state.token) {
        $(urlInputId).value = dataUrl.length <= 200000 ? dataUrl : '';
      }
    }
  };
  reader.readAsDataURL(file);

  if (!state.token) {
    showStatus('Preview updated locally. Sign in with your Admin password to persist uploads.', 'ok');
    return;
  }

  try {
    const fd = new FormData();
    fd.append('file', file);
    const res = await fetch('/api/admin/upload-brand-asset', {
      method: 'POST',
      headers: authHeaders(),
      body: fd
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Upload failed.');
    if (data.url && isSafeImageSrc(data.url)) {
      $(urlInputId).value = data.url;
      $(previewImgId).src = data.url;
      $(pvTargetId).src = data.url;
      showStatus(`Image uploaded (${data.storage || 'stored'}).`, 'ok');
    }
  } catch (err) {
    showStatus(err.message || 'Image upload failed.', 'err');
  }
}

// ─── RFC-4180 CSV Parser & Smart Column Mapping ───────────────────────────────
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const s = String(text || '').replace(/^\uFEFF/, '');

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const next = s[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field.trim());
        field = '';
      } else if (ch === '\r' && next === '\n') {
        row.push(field.trim());
        if (row.some(c => c !== '')) rows.push(row);
        row = [];
        field = '';
        i++;
      } else if (ch === '\n' || ch === '\r') {
        row.push(field.trim());
        if (row.some(c => c !== '')) rows.push(row);
        row = [];
        field = '';
      } else {
        field += ch;
      }
    }
  }
  row.push(field.trim());
  if (row.some(c => c !== '')) rows.push(row);
  if (rows.length < 2) return [];

  const headers = rows[0].map(h => h.toLowerCase().trim().replace(/[\s\-]+/g, '_'));
  return rows.slice(1).map(cols => {
    const obj = {};
    headers.forEach((h, idx) => {
      if (h) obj[h] = cols[idx] ?? '';
    });
    return obj;
  });
}

function normalizeStudentRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pick = (...keys) => {
    for (const k of keys) {
      const v = raw[k];
      if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
    }
    return '';
  };
  const enrollmentNo = pick(
    'enrollment_no', 'enrollmentno', 'admission_no', 'admissionno', 'sr_no',
    'roll_no', 'rollno', 'student_id', 'studentid', 'id', 'adm_no', 'reg_no', 'admno', 'unique_id'
  );
  const name = pick('name', 'full_name', 'fullname', 'student_name', 'studentname', 'candidate_name', 'pupil_name');
  const grade = pick('grade', 'class', 'std', 'year', 'class_name');
  const section = pick('section', 'div', 'division', 'sec', 'section_name');
  const house = pick('house', 'school_house', 'team', 'house_name');
  const club = pick('club', 'club_id', 'clubid', 'society', 'activity', 'club_name', 'co_curricular', 'cca_club');
  const role = pick('role', 'position', 'designation').toLowerCase() || 'member';
  const parentPhone = pick('parent_phone', 'parent_mobile', 'father_mobile', 'mother_mobile', 'guardian_phone', 'mobile_no', 'contact_no', 'phone');
  const guardianEmail = pick('guardian_email', 'parent_email', 'father_email', 'mother_email', 'email');

  if (!enrollmentNo && !name) return null;
  return {
    enrollmentNo,
    name,
    grade,
    section,
    house,
    clubId: club,
    role: ['president', 'vice_president', 'member'].includes(role) ? role : 'member',
    parentPhone,
    guardianEmail
  };
}

function renderStudentPreview() {
  const wrap = $('#wlDataSummary');
  const table = $('#wlDataPreviewTable');
  const countLabel = $('#wlDataCountLabel');
  if (!wrap || !table || !countLabel) return;

  if (!state.parsedStudents.length) {
    wrap.style.display = 'none';
    table.innerHTML = '';
    updateLaunchSummary();
    return;
  }

  wrap.style.display = 'block';
  const clubSet = new Set(state.parsedStudents.map(r => r.clubId).filter(Boolean));
  const missingClubCount = state.parsedStudents.filter(r => !r.clubId).length;
  countLabel.textContent = `${state.parsedStudents.length.toLocaleString()} student rows ready · ${clubSet.size} club(s) detected${missingClubCount ? ` · ${missingClubCount} using fallback club` : ''}`;

  const sample = state.parsedStudents.slice(0, 10);
  const cols = ['enrollmentNo', 'name', 'grade', 'section', 'house', 'clubId', 'role'];
  const labels = ['Enrollment No', 'Name', 'Grade', 'Section', 'House', 'Club', 'Role'];
  table.innerHTML = `
    <thead><tr>${labels.map(l => `<th>${escHtml(l)}</th>`).join('')}</tr></thead>
    <tbody>
      ${sample.map(r => `<tr>${cols.map(c => `<td>${escHtml(r[c] || '—')}</td>`).join('')}</tr>`).join('')}
      ${state.parsedStudents.length > 10 ? `<tr><td colspan="7" style="color:#64748b;font-style:italic;">+ ${(state.parsedStudents.length - 10).toLocaleString()} more row(s) will be imported in ${CHUNK_SIZE}-row chunks.</td></tr>` : ''}
    </tbody>
  `;
  updateLaunchSummary();
}

async function handleStudentDataFile(file) {
  try {
    const text = await file.text();
    let records = [];
    if (file.name.toLowerCase().endsWith('.json') || text.trim().startsWith('[') || text.trim().startsWith('{')) {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed) ? parsed : (parsed.students || parsed.members || parsed.rows || parsed.data || []);
      if (!Array.isArray(list)) throw new Error('JSON file must contain an array of students.');
      records = list.map(normalizeStudentRecord).filter(Boolean);
    } else {
      const rawRows = parseCsv(text);
      records = rawRows.map(normalizeStudentRecord).filter(Boolean);
    }

    if (!records.length) {
      showStatus('No valid student rows found. Include at least enrollment_no and name columns.', 'err');
      return;
    }
    state.parsedStudents = records;
    renderStudentPreview();
    showStatus(`Loaded ${records.length.toLocaleString()} student row(s) from ${file.name}.`, 'ok');
  } catch (err) {
    showStatus(`Could not parse file: ${err.message}`, 'err');
  }
}

// ─── Chunked Student Bulk Importer ────────────────────────────────────────────
async function runChunkedImport(targetSchoolId) {
  const rows = state.parsedStudents;
  if (!rows.length) {
    return { importedCount: 0, updatedCount: 0, skippedCount: 0, createdClubs: [], credentials: [] };
  }

  const defaultClubId = ($('#wlDefaultClub')?.value || '').trim().toLowerCase();
  const autoCreateClubs = Boolean($('#wlAutoCreateClubs')?.checked);
  const resetExisting = Boolean($('#wlResetExisting')?.checked);

  const progWrap = $('#wlImportProgressWrap');
  const progBar = $('#wlImportProgressBar');
  const progText = $('#wlImportProgressText');
  if (progWrap) progWrap.style.display = 'block';
  if (progBar) progBar.style.width = '0%';

  let importedCount = 0;
  let updatedCount = 0;
  let skippedCount = 0;
  const allCreds = [];
  const allCreatedClubs = [];

  for (let start = 0; start < rows.length; start += CHUNK_SIZE) {
    const chunk = rows.slice(start, start + CHUNK_SIZE);
    const doneBefore = start;
    const pctStart = Math.round((doneBefore / rows.length) * 100);
    if (progText) progText.textContent = `Importing rows ${start + 1}–${Math.min(start + chunk.length, rows.length)} of ${rows.length}… (${pctStart}%)`;

    let attempt = 0;
    let data = null;
    let lastErr = null;
    while (attempt < 2 && !data) {
      attempt++;
      try {
        const res = await fetch('/api/admin/members/bulk-import', {
          method: 'POST',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            targetSchoolId: targetSchoolId || undefined,
            defaultClubId,
            autoCreateClubs,
            resetExisting,
            rows: chunk
          })
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `Batch failed (${res.status})`);
        data = body;
      } catch (err) {
        lastErr = err;
        if (attempt < 2) await new Promise(r => setTimeout(r, 800));
      }
    }

    if (!data) {
      throw new Error(`Import stopped at row ${start + 1}: ${lastErr?.message || 'Network error'}`);
    }

    importedCount += Number(data.importedCount || 0);
    updatedCount += Number(data.updatedCount || 0);
    skippedCount += Number(data.skippedCount || 0);
    if (Array.isArray(data.credentials)) allCreds.push(...data.credentials);
    if (Array.isArray(data.createdClubs)) allCreatedClubs.push(...data.createdClubs);

    const pct = Math.round((Math.min(start + chunk.length, rows.length) / rows.length) * 100);
    if (progBar) progBar.style.width = `${pct}%`;
    if (progText) progText.textContent = `Imported ${Math.min(start + chunk.length, rows.length)} / ${rows.length} rows (${pct}%)`;
  }

  return {
    importedCount,
    updatedCount,
    skippedCount,
    createdClubs: allCreatedClubs,
    credentials: allCreds
  };
}

function updateCredsDownloadUi() {
  const wrap = $('#wlCredsDownloadWrap');
  const sum = $('#wlCredsSummary');
  const mBtn = $('#wlDownloadMentorCredsBtn');
  if (!wrap) return;
  if (!state.studentCreds.length && !state.mentorCreds.length && !state.generatedAdminPassword) {
    wrap.style.display = 'none';
    return;
  }
  wrap.style.display = 'block';
  const parts = [];
  if (state.studentCreds.length) parts.push(`${state.studentCreds.length} student slip(s)`);
  if (state.mentorCreds.length) parts.push(`${state.mentorCreds.length} mentor password(s)`);
  if (state.generatedAdminPassword) parts.push(`Admin password: ${state.generatedAdminPassword}`);
  if (sum) sum.textContent = `Ready to download: ${parts.join(' · ')}`;
  if ($('#wlDownloadStudentCredsBtn')) {
    $('#wlDownloadStudentCredsBtn').style.display = state.studentCreds.length ? 'inline-flex' : 'none';
  }
  if (mBtn) {
    mBtn.style.display = state.mentorCreds.length ? 'inline-flex' : 'none';
  }
}

// ─── Backup / Restore / Baseline ──────────────────────────────────────────────
async function downloadBackup() {
  if (!state.token) {
    showStatus('Sign in with your Admin password first to download a database backup.', 'err');
    return;
  }
  try {
    const res = await fetch('/api/admin/backup', { headers: authHeaders() });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Could not export backup.');
    }
    const text = await res.text();
    const slug = state.activeSlug || state.adminSchoolId || 'school';
    const stamp = new Date().toISOString().slice(0, 10);
    downloadBlob(text, `${slug}-backup-${stamp}.json`, 'application/json;charset=utf-8');
    showStatus('Safety backup downloaded.', 'ok');
  } catch (err) {
    showStatus(err.message, 'err');
  }
}

async function restoreFromFile(file) {
  if (!state.token) {
    showStatus('Sign in with your Admin password first to restore a backup.', 'err');
    return;
  }
  if (!confirm(`Restore school data from "${file.name}"? This replaces current config, clubs, houses, members, and activities for this tenant.`)) {
    return;
  }
  try {
    const snapshot = JSON.parse(await file.text());
    const res = await fetch('/api/admin/restore', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ snapshot })
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || 'Restore failed.');
    clearBrandCaches();
    showStatus('Backup restored successfully! Reloading current config…', 'ok');
    await checkAuthAndLoad();
  } catch (err) {
    showStatus(err.message || 'Invalid backup JSON file.', 'err');
  }
}

async function restoreBaseline() {
  if (!state.token) {
    showStatus('Sign in with your Admin password first.', 'err');
    return;
  }
  if (!confirm('Restore the original Cambridge Court World School (CCWS) baseline snapshot? Any unbacked changes will be overwritten.')) {
    return;
  }
  try {
    const res = await fetch('/api/admin/backups/reset-to-baseline', {
      method: 'POST',
      headers: authHeaders()
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || 'Baseline restore failed.');
    clearBrandCaches();
    showStatus('Original CCWS baseline data restored cleanly!', 'ok');
    await checkAuthAndLoad();
  } catch (err) {
    showStatus(err.message, 'err');
  }
}

// ─── Save & Launch All ────────────────────────────────────────────────────────
function buildBrandPayload() {
  const pal = getFormPalette();
  const schoolName = ($('#wlSchoolName')?.value || '').trim();
  const shortName = ($('#wlShortName')?.value || '').trim();
  const slug = slugify($('#wlSchoolSlug')?.value || schoolName);
  const venues = ($('#wlVenues')?.value || '')
    .split(',')
    .map(v => v.trim())
    .filter(Boolean);
  const housesList = state.houses
    .map(h => ({ name: String(h.name || '').trim(), color: normalizeHex(h.color, '#1B2A3A') }))
    .filter(h => h.name);
  const clubs = state.clubs
    .map(c => ({
      name: String(c.name || '').trim(),
      category: String(c.category || 'General').trim(),
      mentorName: String(c.mentorName || 'Faculty Mentor').trim()
    }))
    .filter(c => c.name);

  return {
    schoolId: slug,
    schoolName,
    shortName,
    tagline: ($('#wlTagline')?.value || '').trim(),
    logoUrl: ($('#wlLogoUrl')?.value || '').trim(),
    crestUrl: ($('#wlCrestUrl')?.value || '').trim(),
    surfaceColor: pal.surfaceColor,
    groundColor: pal.groundColor,
    primaryColor: pal.primaryColor,
    accentColor: pal.accentColor,
    goldColor: pal.goldColor,
    customDomain: ($('#wlCustomDomain')?.value || '').trim(),
    peerChatEnabled: $('#wlPeerChat')?.value === 'true',
    frameworkLabel: $('#wlFramework')?.value || 'SEWA',
    activeTerm: ($('#wlActiveTerm')?.value || '').trim() || '2026-27-T1',
    venues,
    housesList,
    clubs,
    brand: {
      aiName: ($('#wlAiName')?.value || '').trim() || (shortName ? `${shortName} Clubs Advisor` : ''),
      gradeRange: ($('#wlGradeRange')?.value || '').trim()
    }
  };
}

async function applyAll() {
  if (state.busy) return;
  clearStatus();
  if (!state.token) {
    showStatus('Sign in with your Admin password at the top of the page before saving.', 'err');
    return;
  }

  const payload = buildBrandPayload();
  if (!payload.schoolName || !payload.shortName) {
    goToStep(1);
    showStatus('School Full Name and Short Name / Acronym are required.', 'err');
    return;
  }

  state.busy = true;
  const btn = $('#wlApplyAllBtn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Applying…';
  }

  try {
    state.mentorCreds = [];
    state.studentCreds = [];
    state.generatedAdminPassword = '';
    let targetSchoolId = state.adminSchoolId || 'ccws';

    if (state.mode === 'create') {
      if (!payload.schoolId || payload.schoolId === 'ccws') {
        throw new Error('Choose a unique School ID Slug (not "ccws") when provisioning a new tenant.');
      }
      const adminPassword = ($('#wlNewTenantPw')?.value || '').trim();
      const res = await fetch('/api/admin/schools', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          ...payload,
          adminPassword: adminPassword || undefined
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not provision new school tenant.');

      targetSchoolId = data.school?.schoolId || payload.schoolId;
      state.activeSlug = targetSchoolId;
      if (data.generatedAdminPassword) {
        state.generatedAdminPassword = data.generatedAdminPassword;
      }
      if (Array.isArray(data.createdClubs)) {
        state.mentorCreds.push(...data.createdClubs);
      }
    } else {
      const updateBody = { ...payload };
      if (state.adminSchoolId && state.adminSchoolId !== 'ccws') {
        delete updateBody.customDomain;
      }
      const res = await fetch('/api/admin/school-config', {
        method: 'PUT',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(updateBody)
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not update school configuration.');
      targetSchoolId = data.schoolId || state.adminSchoolId || 'ccws';
      state.activeSlug = targetSchoolId;
    }

    let importSummary = '';
    if (state.parsedStudents.length) {
      showStatus('School branding saved. Importing student rows in chunks…', 'ok');
      const imp = await runChunkedImport(state.mode === 'create' ? targetSchoolId : undefined);
      state.studentCreds = imp.credentials || [];
      if (Array.isArray(imp.createdClubs) && imp.createdClubs.length) {
        state.mentorCreds.push(...imp.createdClubs);
      }
      importSummary = ` Students: ${imp.importedCount} added, ${imp.updatedCount} updated, ${imp.skippedCount} skipped.`;
    }

    clearBrandCaches();
    updateCredsDownloadUi();
    updateLaunchLinks(targetSchoolId === 'ccws' ? '' : targetSchoolId);

    const extraPw = state.generatedAdminPassword
      ? ` Generated tenant admin password: ${state.generatedAdminPassword} (save this now!).`
      : '';
    const extraClubs = state.mentorCreds.length
      ? ` Created ${state.mentorCreds.length} club(s) — download mentor passwords below or in Step 4.`
      : '';
    showStatus(`All set! "${payload.schoolName}" is live.${importSummary}${extraClubs}${extraPw}`, 'ok');
  } catch (err) {
    showStatus(err.message || 'Could not complete onboarding.', 'err');
  } finally {
    state.busy = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Apply White-Label & Import Data';
    }
  }
}

function openLivePreview() {
  const pal = getFormPalette();
  const params = new URLSearchParams();
  const name = ($('#wlSchoolName')?.value || '').trim() || 'Preview School';
  const short = ($('#wlShortName')?.value || '').trim();
  params.set('previewName', name);
  if (short) params.set('previewShort', short);
  params.set('previewPrimary', pal.primaryColor);
  params.set('previewAccent', pal.accentColor);
  params.set('previewSurface', pal.surfaceColor);
  params.set('previewGold', pal.goldColor);
  params.set('previewFramework', $('#wlFramework')?.value || 'SEWA');
  window.open(`/explore.html?${params.toString()}`, '_blank', 'noopener');
}

// ─── Event Wiring ─────────────────────────────────────────────────────────────
function init() {
  // Stepper & footer nav
  $$('.wl-step-btn').forEach(btn => btn.addEventListener('click', () => goToStep(btn.dataset.step)));
  $$('[data-next]').forEach(btn => btn.addEventListener('click', () => goToStep(btn.dataset.next)));
  $$('[data-prev]').forEach(btn => btn.addEventListener('click', () => goToStep(btn.dataset.prev)));

  // Workspace mode switch
  $$('input[name="wlMode"]').forEach(radio => {
    radio.addEventListener('change', () => {
      state.mode = radio.value;
      $('#modeUpdateCard').classList.toggle('is-selected', state.mode === 'update');
      $('#modeCreateCard').classList.toggle('is-selected', state.mode === 'create');
      $('#wlNewTenantPwWrap').style.display = state.mode === 'create' ? 'flex' : 'none';
      if (state.mode === 'create' && $('#wlSchoolSlug').value === 'ccws') {
        $('#wlSchoolSlug').value = slugify($('#wlSchoolName').value) || '';
      }
      updateLaunchSummary();
    });
  });

  // Inline admin login
  $('#wlInlineLoginForm')?.addEventListener('submit', async e => {
    e.preventDefault();
    const errEl = $('#wlLoginError');
    if (errEl) { errEl.style.display = 'none'; errEl.textContent = ''; }
    const password = $('#wlAdminPassword')?.value || '';
    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.token) throw new Error(data.error || 'Invalid admin password.');
      setStoredToken(data.token);
      $('#wlAdminPassword').value = '';
      showStatus('Signed in! Current school configuration loaded.', 'ok');
      await checkAuthAndLoad();
    } catch (err) {
      if (errEl) { errEl.textContent = err.message; errEl.style.display = 'block'; }
      showStatus(err.message, 'err');
    }
  });

  // Auto-slug from school name when creating a new tenant
  $('#wlSchoolSlug')?.addEventListener('input', () => {
    state.slugTouched = true;
  });
  $('#wlSchoolName')?.addEventListener('input', () => {
    if (state.mode === 'create' && !state.slugTouched) {
      $('#wlSchoolSlug').value = slugify($('#wlSchoolName').value);
    }
    updatePreview();
  });

  // Live preview inputs
  ['#wlShortName', '#wlTagline', '#wlActiveTerm', '#wlFramework', '#wlLogoUrl', '#wlCrestUrl'].forEach(sel => {
    $(sel)?.addEventListener('input', updatePreview);
    $(sel)?.addEventListener('change', updatePreview);
  });

  // Color picker <-> hex input two-way binding
  ['Surface', 'Ground', 'Primary', 'Accent', 'Gold'].forEach(key => {
    const picker = $(`#wl${key}Color`);
    const hex = $(`#wl${key}Hex`);
    picker?.addEventListener('input', () => {
      hex.value = picker.value.toUpperCase();
      updatePreview();
    });
    hex?.addEventListener('input', () => {
      const v = hex.value.trim();
      if (/^#?[0-9a-f]{3}([0-9a-f]{3})?$/i.test(v)) {
        picker.value = normalizeHex(v);
        updatePreview();
      }
    });
  });

  // Presets
  $$('#wlPresets [data-primary]').forEach(btn => {
    btn.addEventListener('click', () => {
      setColorPair('Surface', btn.dataset.surface || '#FFFFFF');
      setColorPair('Ground', btn.dataset.ground || '#F8F7F3');
      setColorPair('Primary', btn.dataset.primary);
      setColorPair('Accent', btn.dataset.accent);
      setColorPair('Gold', btn.dataset.gold || '#B88C28');
      updatePreview();
    });
  });

  // Logo & Crest dropzones
  bindAssetDropzone('#wlLogoDrop', '#wlLogoFile', '#wlLogoUrl', '#wlLogoPreview', '#pvLogo');
  bindAssetDropzone('#wlCrestDrop', '#wlCrestFile', '#wlCrestUrl', '#wlCrestPreview', '#pvCrest');

  // Houses dynamic list
  $('#wlAddHouseBtn')?.addEventListener('click', () => {
    state.houses.push({ name: '', color: '#0F1C29' });
    renderHouses();
  });
  $('#wlHousesList')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-remove-house]');
    if (!btn) return;
    const idx = Number(btn.dataset.removeHouse);
    if (state.houses.length <= 1) return;
    state.houses.splice(idx, 1);
    renderHouses();
  });
  $('#wlHousesList')?.addEventListener('input', e => {
    const row = e.target.closest('[data-house-idx]');
    if (!row) return;
    const idx = Number(row.dataset.houseIdx);
    const field = e.target.dataset.houseField;
    if (!state.houses[idx]) return;
    if (field === 'name') state.houses[idx].name = e.target.value;
    if (field === 'color-pick') {
      state.houses[idx].color = e.target.value.toUpperCase();
      const txt = row.querySelector('[data-house-field="color"]');
      if (txt) txt.value = state.houses[idx].color;
    }
    if (field === 'color') {
      const v = e.target.value.trim();
      if (/^#?[0-9a-f]{3}([0-9a-f]{3})?$/i.test(v)) {
        state.houses[idx].color = normalizeHex(v);
        const pk = row.querySelector('[data-house-field="color-pick"]');
        if (pk) pk.value = state.houses[idx].color;
      }
    }
  });

  // Clubs dynamic list
  $('#wlAddClubBtn')?.addEventListener('click', () => {
    state.clubs.push({ name: '', category: 'General', mentorName: '' });
    renderClubs();
    updateLaunchSummary();
  });
  $('#wlClubsList')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-remove-club]');
    if (!btn) return;
    state.clubs.splice(Number(btn.dataset.removeClub), 1);
    renderClubs();
    updateLaunchSummary();
  });
  $('#wlClubsList')?.addEventListener('input', e => {
    const row = e.target.closest('[data-club-idx]');
    if (!row) return;
    const idx = Number(row.dataset.clubIdx);
    const field = e.target.dataset.clubField;
    if (state.clubs[idx] && field) {
      state.clubs[idx][field] = e.target.value;
    }
  });

  // Student CSV / JSON upload & template
  $('#wlDownloadTemplateBtn')?.addEventListener('click', () => {
    const csv = [
      'enrollment_no,name,grade,section,house,club,role',
      '20260001,Aarav Mehta,IX,A,Amber,robotics,president',
      '20260002,Diya Nair,VIII,B,Emerald,robotics,member',
      '20260003,Kabir Sharma,X,C,Ruby,literary,vice_president'
    ].join('\r\n');
    downloadBlob(csv, 'school-students-template.csv', 'text/csv;charset=utf-8');
  });

  const dataDrop = $('#wlDataDrop');
  const dataFile = $('#wlDataFile');
  dataDrop?.addEventListener('click', () => dataFile?.click());
  dataDrop?.addEventListener('dragover', e => { e.preventDefault(); dataDrop.classList.add('is-drag'); });
  dataDrop?.addEventListener('dragleave', () => dataDrop.classList.remove('is-drag'));
  dataDrop?.addEventListener('drop', e => {
    e.preventDefault();
    dataDrop.classList.remove('is-drag');
    const file = e.dataTransfer?.files?.[0];
    if (file) handleStudentDataFile(file);
  });
  dataFile?.addEventListener('change', () => {
    const file = dataFile.files?.[0];
    if (file) handleStudentDataFile(file);
    dataFile.value = '';
  });
  $('#wlClearDataBtn')?.addEventListener('click', () => {
    state.parsedStudents = [];
    renderStudentPreview();
    if ($('#wlImportProgressWrap')) $('#wlImportProgressWrap').style.display = 'none';
    if ($('#wlImportProgressText')) $('#wlImportProgressText').textContent = '';
  });

  // Credential CSV exports (formula-escaped)
  $('#wlDownloadStudentCredsBtn')?.addEventListener('click', () => {
    const headers = ['enrollmentNo', 'name', 'grade', 'section', 'house', 'clubId', 'clubName', 'role', 'password', 'alreadyActivated'];
    const lines = [headers.join(',')];
    state.studentCreds.forEach(r => lines.push(headers.map(h => escapeCsvCell(r[h])).join(',')));
    downloadBlob(lines.join('\r\n'), `${state.activeSlug || 'school'}-student-credentials.csv`, 'text/csv;charset=utf-8');
  });
  $('#wlDownloadMentorCredsBtn')?.addEventListener('click', () => {
    const headers = ['clubId', 'name', 'mentorPassword'];
    const lines = [headers.join(',')];
    state.mentorCreds.forEach(r => lines.push(headers.map(h => escapeCsvCell(r[h])).join(',')));
    downloadBlob(lines.join('\r\n'), `${state.activeSlug || 'school'}-mentor-credentials.csv`, 'text/csv;charset=utf-8');
  });

  // Backup / Restore / Baseline
  $('#wlQuickBackupBtn')?.addEventListener('click', downloadBackup);
  $('#wlBackupExportBtn')?.addEventListener('click', downloadBackup);
  $('#wlRestoreFile')?.addEventListener('change', e => {
    const file = e.target.files?.[0];
    if (file) restoreFromFile(file);
    e.target.value = '';
  });
  $('#wlRestoreBaselineBtn')?.addEventListener('click', restoreBaseline);
  $('#wlSwitchCcwsTopBtn')?.addEventListener('click', restoreBaseline);

  // Actions
  $('#wlApplyAllBtn')?.addEventListener('click', applyAll);
  $('#wlPreviewLiveBtn')?.addEventListener('click', openLivePreview);
  $('#wlPreviewOnlyBtn')?.addEventListener('click', openLivePreview);

  checkAuthAndLoad();
}

init();
