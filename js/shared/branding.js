export function getActiveSchoolSlug() {
  try {
    const p = new URLSearchParams(window.location.search).get('school');
    return p ? p.toLowerCase().trim().replace(/[^a-z0-9_-]/g, '') : '';
  } catch {
    return '';
  }
}

function normalizeHex(hex, fallback = '#0F1C29') {
  const raw = String(hex || '').replace('#', '').trim();
  const full = raw.length === 3 ? raw.split('').map(c => c + c).join('') : raw.slice(0, 6);
  return /^[0-9a-f]{6}$/i.test(full) ? `#${full.toLowerCase()}` : fallback;
}

function hexToRgb(hex) {
  const full = normalizeHex(hex).slice(1);
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16)
  ];
}

function mixHex(hexA, hexB, weightB = 0.5) {
  const [r1, g1, b1] = hexToRgb(hexA);
  const [r2, g2, b2] = hexToRgb(hexB);
  const w = Math.max(0, Math.min(1, weightB));
  const r = Math.round(r1 * (1 - w) + r2 * w);
  const g = Math.round(g1 * (1 - w) + g2 * w);
  const b = Math.round(b1 * (1 - w) + b2 * w);
  return `#${[r, g, b].map(v => v.toString(16).padStart(2, '0')).join('')}`;
}

function hexToRgba(hex, alpha = 1) {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function getRelativeLuminance(hex) {
  const toLinear = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const [r, g, b] = hexToRgb(hex).map(toLinear);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function getContrastRatio(hexA, hexB) {
  const l1 = getRelativeLuminance(hexA);
  const l2 = getRelativeLuminance(hexB);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return Number(((hi + 0.05) / (lo + 0.05)).toFixed(2));
}

export function getContrastTextColor(hex) {
  return getRelativeLuminance(hex) > 0.179 ? '#141414' : '#FFFFFF';
}

function getCacheKey() {
  const slug = getActiveSchoolSlug();
  const host = typeof window !== 'undefined' ? window.location.host : 'local';
  return `ccws_brand_cache:${slug || host}`;
}

function renderSandboxBanner(previewData) {
  if (typeof document === 'undefined' || !previewData || !previewData.name) return;
  let bar = document.getElementById('ccSandboxPreviewBanner');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'ccSandboxPreviewBanner';
    bar.style.cssText = 'background:#0f172a;color:#f8fafc;padding:8px 20px;font-size:13px;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:space-between;gap:12px;border-bottom:1px solid rgba(255,255,255,0.12);z-index:250;position:relative;';
    bar.innerHTML = `
      <span>White-Label Preview: <strong id="ccSandboxName"></strong> (<span id="ccSandboxFw"></span>)</span>
      <div style="display:flex;gap:10px;align-items:center;">
        <a href="/onboard" style="color:#fde68a;font-weight:700;text-decoration:none;">Open Onboarding Studio</a>
        <button type="button" id="ccSandboxExitBtn" style="background:transparent;border:1px solid rgba(255,255,255,0.35);color:#fff;padding:3px 10px;border-radius:6px;cursor:pointer;font-size:12px;">Exit</button>
      </div>
    `;
    document.body.prepend(bar);
    bar.querySelector('#ccSandboxExitBtn')?.addEventListener('click', () => {
      try { sessionStorage.removeItem('cc_sandbox_preview'); } catch {}
      const u = new URL(window.location.href);
      ['previewName', 'previewPrimary', 'previewAccent', 'previewSurface', 'previewGold', 'previewFramework', 'previewShort'].forEach(k => u.searchParams.delete(k));
      window.location.href = u.toString();
    });
  }
  const nEl = bar.querySelector('#ccSandboxName');
  const fEl = bar.querySelector('#ccSandboxFw');
  if (nEl) nEl.textContent = previewData.name;
  if (fEl) fEl.textContent = previewData.framework || 'SEWA';
}

export function applyBrandTokens(cfg = {}, rootEl = (typeof document !== 'undefined' ? document.documentElement : null)) {
  if (!rootEl || !cfg) return;
  const surface = normalizeHex(cfg.surfaceColor || '#ffffff', '#ffffff');
  const ground = normalizeHex(cfg.groundColor || mixHex(surface, '#0f172a', 0.03), '#f8f7f3');
  const groundSoft = mixHex(ground, cfg.primaryColor || '#0f1c29', 0.05);
  const primary = normalizeHex(cfg.primaryColor || '#0f1c29', '#0f1c29');
  const primarySoft = mixHex(primary, '#ffffff', 0.1);
  const accent = normalizeHex(cfg.accentColor || '#8b1d2c', '#8b1d2c');
  const accentHover = mixHex(accent, '#000000', 0.15);
  const accentBright = mixHex(accent, '#ffffff', 0.12);
  const accentTint = mixHex(accent, surface, 0.9);
  const accentLine = hexToRgba(accent, 0.22);
  const gold = normalizeHex(cfg.goldColor || '#b88c28', '#b88c28');
  const primaryInk = getContrastTextColor(primary);
  const accentInk = getContrastTextColor(accent);
  const primaryRgb = hexToRgb(primary).join(', ');
  const accentRgb = hexToRgb(accent).join(', ');
  const goldRgb = hexToRgb(gold).join(', ');

  const vars = {
    '--brand-surface': surface,
    '--brand-ground': ground,
    '--brand-ground-soft': groundSoft,
    '--brand-primary': primary,
    '--brand-primary-soft': primarySoft,
    '--brand-primary-ink': primaryInk,
    '--brand-accent': accent,
    '--brand-accent-hover': accentHover,
    '--brand-accent-tint': accentTint,
    '--brand-accent-line': accentLine,
    '--brand-accent-ink': accentInk,
    '--brand-gold': gold,
    '--brand-primary-rgb': primaryRgb,
    '--brand-accent-rgb': accentRgb,
    '--brand-gold-rgb': goldRgb,
    '--school-primary-ink': primaryInk,
    '--school-accent-ink': accentInk,
    // Page-level variable aliases so every existing page re-skins seamlessly
    '--rd-ground': ground,
    '--rd-ink': primary,
    '--rd-navy': primarySoft,
    '--rd-crimson': accent,
    '--rd-gold': gold,
    '--ex-ground': ground,
    '--ex-ground-soft': groundSoft,
    '--ex-surface': surface,
    '--ex-navy': primary,
    '--ex-crimson': accent,
    '--ex-crimson-bright': accentBright,
    '--ex-brass': gold,
    '--ex-primary-rgb': primaryRgb,
    '--ex-accent-rgb': accentRgb,
    '--ex-gold-rgb': goldRgb,
    '--navy': primary,
    '--navy-soft': primarySoft,
    '--crimson': accent,
    '--crimson-hover': accentHover,
    '--crimson-tint': accentTint,
    '--crimson-line': accentLine,
    '--gold': gold,
    '--surface': surface,
    '--bg': ground,
    '--ink': primary,
    '--accent': accent,
    '--accent-rgb': accentRgb,
    '--ccws-navy-deep': primary,
    '--ccws-navy': primarySoft,
    '--ccws-navy-tint': mixHex(primary, surface, 0.92),
    '--ccws-crimson': accent,
    '--ccws-crimson-light': accentBright,
    '--ccws-crimson-tint': accentTint,
    '--ccws-gold': gold,
    '--ccws-gold-light': mixHex(gold, '#ffffff', 0.35),
    '--ccws-gold-tint': mixHex(gold, surface, 0.9),
    '--ccws-white': surface,
    '--ccws-bg': ground,
    '--s-bg': ground,
    '--s-bg-subtle': groundSoft,
    '--s-surface': surface,
    '--s-navy': primary,
    '--s-crimson': accent,
    '--s-crimson-hover': accentHover,
    '--s-crimson-tint': accentTint,
    '--s-crimson-line': accentLine,
    '--s-brass': gold,
    '--s-brass-ink': mixHex(gold, '#000000', 0.35),
    '--s-brass-tint': mixHex(gold, surface, 0.9),
    '--s-ink': primary,
    '--bg-soft': groundSoft,
    '--bg-subtle': groundSoft,
    '--brass': gold,
    '--brass-ink': mixHex(gold, '#000000', 0.35),
    '--brass-tint': mixHex(gold, surface, 0.9),
    ...(cfg.crestUrl || cfg.logoUrl ? { '--brand-logo-url': `url("${String(cfg.crestUrl || cfg.logoUrl).replace(/"/g, '%22')}")` } : {})
  };

  Object.entries(vars).forEach(([k, v]) => rootEl.style.setProperty(k, v));
}

function applyBrandDom(cfg) {
  if (typeof document === 'undefined' || !cfg) return;
  applyBrandTokens(cfg, document.documentElement);

  const schoolName = String(cfg.schoolName || '').trim();
  const shortName = String(cfg.shortName || '').trim();
  const tagline = String(cfg.tagline || '').trim();
  const logoUrl = String(cfg.logoUrl || '').trim();
  const crestUrl = String(cfg.crestUrl || logoUrl || '').trim();
  const framework = String(cfg.frameworkLabel || 'SEWA').trim();
  const aiName = String(cfg.brand?.aiName || (shortName ? `${shortName} Clubs Advisor` : '')).trim();
  const activeTerm = String(cfg.activeTerm || '').trim();

  if (schoolName) {
    document.querySelectorAll('[data-brand-school-name]').forEach(el => {
      el.textContent = schoolName;
    });
    if (document.title && cfg.schoolId && cfg.schoolId !== 'ccws') {
      document.title = document.title
        .replace(/Cambridge Court World School/gi, schoolName)
        .replace(/CambridgeClubs/gi, `${shortName || schoolName} Clubs`)
        .replace(/\bCCWS\b/g, shortName || schoolName);
    } else if (document.title && (globalThis.__ccIsPreview || schoolName !== 'Cambridge Court World School')) {
      document.title = document.title
        .replace(/Cambridge Court World School/gi, schoolName)
        .replace(/CambridgeClubs/gi, `${shortName || schoolName} Clubs`)
        .replace(/\bCCWS\b/g, shortName || schoolName);
    }
    const ogTitle = document.querySelector('meta[property="og:title"]');
    if (ogTitle && schoolName !== 'Cambridge Court World School') {
      ogTitle.setAttribute('content', `${shortName || schoolName} Clubs — ${schoolName}`);
    }
    const descMeta = document.querySelector('meta[name="description"]');
    if (descMeta && schoolName !== 'Cambridge Court World School') {
      descMeta.setAttribute('content', tagline || `Student-led clubs and societies at ${schoolName}.`);
    }
  }
  if (shortName) {
    document.querySelectorAll('[data-brand-short-name]').forEach(el => {
      el.textContent = shortName;
    });
    document.querySelectorAll('[data-brand-pass-prefix]').forEach(el => {
      const yr = new Date().getFullYear();
      if (!el.textContent || /CCWS|___/.test(el.textContent)) {
        el.textContent = `${yr}-${shortName.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6)}-___`;
      }
    });
  }
  if (tagline) {
    document.querySelectorAll('[data-brand-tagline]').forEach(el => {
      el.textContent = tagline;
    });
  }
  if (logoUrl) {
    document.querySelectorAll('[data-brand-logo]').forEach(el => {
      el.setAttribute('src', logoUrl);
      if (schoolName) el.setAttribute('alt', `${schoolName} Logo`);
    });
    const iconLink = document.querySelector('link[rel="icon"]');
    if (iconLink && (cfg.schoolId !== 'ccws' || logoUrl !== '/images/favicon.jpg')) {
      iconLink.setAttribute('href', logoUrl);
    }
  }
  if (crestUrl) {
    document.querySelectorAll('[data-brand-crest]').forEach(el => {
      el.setAttribute('src', crestUrl);
      if (schoolName) el.setAttribute('alt', `${schoolName} Crest`);
    });
  }
  if (framework) {
    document.querySelectorAll('[data-brand-framework]').forEach(el => {
      el.textContent = framework;
    });
  }
  if (aiName) {
    document.querySelectorAll('[data-brand-ai-name]').forEach(el => {
      el.textContent = aiName;
    });
  }
  if (activeTerm) {
    document.querySelectorAll('[data-brand-term]').forEach(el => {
      el.textContent = activeTerm;
    });
  }
  if (cfg.clubCount !== undefined && cfg.clubCount > 0) {
    document.querySelectorAll('[data-brand-club-count]').forEach(el => {
      el.textContent = String(cfg.clubCount);
    });
  }
  const b = cfg.brand || {};
  const setTxt = (key, val) => {
    if (val === undefined || val === null || String(val).trim() === '') return;
    const text = String(val).trim();
    document.querySelectorAll(`[data-brand-copy="${key}"]`).forEach(el => {
      el.textContent = text;
    });
  };
  setTxt('startExploreLabel', b.startExploreLabel);
  setTxt('startExploreRole', b.startExploreRole);
  setTxt('startBelongLabel', b.startBelongLabel);
  setTxt('startBelongRole', b.startBelongRole);
  setTxt('startLeadLabel', b.startLeadLabel);
  setTxt('startLeadRole', b.startLeadRole);
  setTxt('menuIndexTitle', b.menuIndexTitle);
  setTxt('presentsVerb', b.presentsVerb);
  setTxt('purposeLine1', b.purposeLine1);
  setTxt('purposeLine2', b.purposeLine2);
  setTxt('manifestoLine1', b.manifestoLine1);
  setTxt('manifestoLine2', b.manifestoLine2);
  setTxt('scrollCueText', b.scrollCueText);
  setTxt('deckHeading1', b.deckHeading1);
  setTxt('deckHeadingAccent', b.deckHeadingAccent);
  setTxt('deckHeading2', b.deckHeading2);
  setTxt('aiOutroTitle', b.aiOutroTitle);
  setTxt('aiOutroSub', b.aiOutroSub);
  setTxt('aiOutroCta', b.aiOutroCta);
  setTxt('aiGreeting', b.aiGreeting);

  if (Array.isArray(b.focusWords) && b.focusWords.length) {
    document.querySelectorAll('[data-brand-focus-words]').forEach(container => {
      container.innerHTML = '';
      b.focusWords.forEach(w => {
        const sp = document.createElement('span');
        sp.textContent = String(w);
        container.appendChild(sp);
      });
    });
  }

  if (Array.isArray(b.aiStarterChips) && b.aiStarterChips.length) {
    document.querySelectorAll('[data-brand-ai-chips]').forEach(container => {
      container.innerHTML = '';
      b.aiStarterChips.forEach(chip => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'chat-chip-btn';
        btn.dataset.chip = String(chip);
        btn.textContent = String(chip);
        container.appendChild(btn);
      });
    });
  }

  if (b.aiEnabled === false) {
    ['#exTopAiBtn', '#exMenuAiTrigger', '#exAiOutro'].forEach(sel => {
      document.querySelectorAll(sel).forEach(el => { el.style.display = 'none'; });
    });
  } else if (b.aiEnabled === true) {
    ['#exTopAiBtn', '#exMenuAiTrigger'].forEach(sel => {
      document.querySelectorAll(sel).forEach(el => { el.style.display = ''; });
    });
  }

  if (cfg.brand?.welcomeHeadline) {
    document.querySelectorAll('[data-brand-headline]').forEach(el => {
      el.textContent = cfg.brand.welcomeHeadline;
    });
  }
  if (cfg.groundColor) {
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) themeMeta.setAttribute('content', cfg.groundColor);
  }

  if (typeof globalThis !== 'undefined') {
    globalThis.__ccSchoolBranding = cfg;
    try {
      window.dispatchEvent(new CustomEvent('ccws:branding-updated', { detail: cfg }));
    } catch {}
  }
}

export async function applySchoolBranding() {
  try {
    // 1. Apply cached branding immediately for zero-flash first paint
    const cacheKey = getCacheKey();
    try {
      const cachedRaw = localStorage.getItem(cacheKey);
      if (cachedRaw) {
        const cached = JSON.parse(cachedRaw);
        if (cached && cached.schoolName) applyBrandDom(cached);
      }
    } catch {}

    const params = new URLSearchParams(window.location.search);
    const school = getActiveSchoolSlug();
    const qs = school ? `?school=${encodeURIComponent(school)}` : '';
    const res = await fetch(`/api/public/school-config${qs}`);
    const cfg = res.ok ? await res.json() : {};

    if (res.ok && cfg && cfg.schoolName) {
      try { localStorage.setItem(cacheKey, JSON.stringify(cfg)); } catch {}
    }

    let previewData = null;
    const previewName = params.get('previewName');
    const previewShort = params.get('previewShort');
    const previewPrimary = params.get('previewPrimary');
    const previewAccent = params.get('previewAccent');
    const previewSurface = params.get('previewSurface');
    const previewGold = params.get('previewGold');
    const previewFramework = params.get('previewFramework');

    if (previewName) {
      previewData = {
        name: previewName.trim().slice(0, 120),
        shortName: (previewShort || '').trim().slice(0, 18),
        primary: previewPrimary && /^#[0-9a-f]{3,6}$/i.test(previewPrimary) ? previewPrimary : '',
        accent: previewAccent && /^#[0-9a-f]{3,6}$/i.test(previewAccent) ? previewAccent : '',
        surface: previewSurface && /^#[0-9a-f]{3,6}$/i.test(previewSurface) ? previewSurface : '',
        gold: previewGold && /^#[0-9a-f]{3,6}$/i.test(previewGold) ? previewGold : '',
        framework: previewFramework && ['SEWA', 'SUPW', 'CAS'].includes(previewFramework.toUpperCase()) ? previewFramework.toUpperCase() : 'SEWA'
      };
      try { sessionStorage.setItem('cc_sandbox_preview', JSON.stringify(previewData)); } catch {}
    } else if (!school) {
      try {
        const saved = sessionStorage.getItem('cc_sandbox_preview');
        if (saved) previewData = JSON.parse(saved);
      } catch {}
    }

    if (previewData && previewData.name) {
      globalThis.__ccIsPreview = true;
      cfg.schoolName = previewData.name;
      cfg.shortName = previewData.shortName || previewData.name.split(/\s+/).map(w => w[0] || '').join('').slice(0, 6).toUpperCase() || previewData.name.split(/\s+/).slice(0, 2).join(' ');
      if (previewData.primary) cfg.primaryColor = previewData.primary;
      if (previewData.accent) cfg.accentColor = previewData.accent;
      if (previewData.surface) cfg.surfaceColor = previewData.surface;
      if (previewData.gold) cfg.goldColor = previewData.gold;
      if (previewData.framework) cfg.frameworkLabel = previewData.framework;
      renderSandboxBanner(previewData);
    } else {
      globalThis.__ccIsPreview = false;
    }

    applyBrandDom(cfg);
    return cfg;
  } catch {
    return null;
  }
}

if (typeof globalThis !== 'undefined') {
  globalThis.ccwsApplySchoolBranding = applySchoolBranding;
  globalThis.ccwsApplyBrandTokens = applyBrandTokens;
}
