// ═══════════════════════════════════════════════════════════════════
//  CCWS PARABOLIC MOTION & PAGE TRANSITIONS ENGINE
//  Unified parabolic curtain sweeps, 60fps cubic-Bezier SVG wave layers,
//  and snappy parabolic-spring scroll/tab animations across all pages.
// ═══════════════════════════════════════════════════════════════════

(function initCCWSParabolicMotion() {
  const CLUB_THEMES = {
    'teded': '#e8504a',
    'robotics': '#2563eb',
    'cookery': '#df4615',
    'theatre': '#d946b0',
    'drama': '#d946b0',
    'eco': '#16a34a',
    'science': '#0284c7',
    'technogrades': '#0284c7',
    'technocrates': '#0284c7',
    'literary': '#b45309',
    'start': '#1b2a3a',
    'explore': '#1b2a3a',
    'student': '#8b1d2c',
    'mentor': '#1b2a3a',
    'dashboard': '#1b2a3a',
    'admin': '#8b1d2c',
    'credits': '#1b2a3a',
    'home': '#1b2a3a',
    'index': '#1b2a3a',
    'default': '#1b2a3a'
  };

  function hexToRgb(hex) {
    const raw = String(hex || '').replace('#', '').trim();
    const full = raw.length === 3 ? raw.split('').map(c => c + c).join('') : raw;
    if (full.length !== 6) return { r: 27, g: 42, b: 58 };
    const n = parseInt(full, 16);
    if (Number.isNaN(n)) return { r: 27, g: 42, b: 58 };
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
  }

  window.CCWS_CLUB_COLORS = CLUB_THEMES;
  window.ccwsResolveClubColor = function ccwsResolveClubColor(clubId) {
    const key = String(clubId || '').toLowerCase().trim();
    if (!key) return '#1b2a3a';
    if (CLUB_THEMES[key]) return CLUB_THEMES[key];
    for (const [k, color] of Object.entries(CLUB_THEMES)) {
      if (k !== 'default' && key.includes(k)) return color;
    }
    return '#1b2a3a';
  };

  window.ccwsExtractFirstName = function ccwsExtractFirstName(rawName, fallback = 'there') {
    let s = String(rawName || '').trim();
    if (!s) return fallback;
    s = s.split('&')[0].trim();
    s = s.replace(/^(ms|mrs|mr|dr|prof|miss|shri|smt)\.?\s*/i, '').trim();
    const first = (s.split(/\s+/)[0] || '').replace(/[^a-zA-Z'-]/g, '') || fallback;
    return first.charAt(0).toUpperCase() + first.slice(1);
  };

  window.ccwsGetGreeting = function ccwsGetGreeting(firstName) {
    const hr = new Date().getHours();
    const part = hr < 12 ? 'Good morning' : hr < 17 ? 'Good afternoon' : 'Good evening';
    return `${part}, ${firstName}`;
  };

  window.ccwsAnimateCount = function ccwsAnimateCount(el, targetNum) {
    if (!el) return;
    const end = Math.max(0, Number(targetNum) || 0);
    const prev = Number(el.dataset.lastCount ?? -1);
    if (prev === end && el.textContent === String(end)) return;
    el.dataset.lastCount = String(end);
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      el.textContent = String(end);
      return;
    }
    const start = Math.max(0, prev >= 0 ? prev : 0);
    const t0 = performance.now();
    const dur = 360;
    function step(now) {
      const p = Math.min(1, (now - t0) / dur);
      const eased = 1 - Math.pow(1 - p, 3);
      el.textContent = String(Math.round(start + (end - start) * eased));
      if (p < 1) requestAnimationFrame(step);
      else el.textContent = String(end);
    }
    requestAnimationFrame(step);
  };

  // Derive root base URL from this script tag so /portal/* and club subdirs work smoothly
  const currentScript = document.currentScript || document.querySelector('script[src*="page-transitions.js"]');
  let rootBase = '';
  if (currentScript && currentScript.src) {
    try {
      const u = new URL(currentScript.src, window.location.href);
      rootBase = u.href.replace(/page-transitions\.js(\?.*)?$/, '');
    } catch (_) {
      rootBase = '';
    }
  }

  // Ensure parabolic-motion.css is loaded on every page that loads page-transitions.js
  if (!document.querySelector('link[href*="parabolic-motion.css"]')) {
    const cssLink = document.createElement('link');
    cssLink.rel = 'stylesheet';
    cssLink.href = `${rootBase}parabolic-motion.css`;
    document.head.appendChild(cssLink);
  }

  function detectThemeFromPath(pathname) {
    const lower = (pathname || '').toLowerCase();
    for (const [key, color] of Object.entries(CLUB_THEMES)) {
      if (key !== 'default' && lower.includes(key)) {
        return color;
      }
    }
    return CLUB_THEMES.default;
  }

  function getActiveCurtain() {
    let curtain = document.getElementById('v2PageTransition');
    if (!curtain) {
      curtain = document.createElement('div');
      curtain.id = 'v2PageTransition';
      curtain.className = 'v2-page-transition';
      curtain.innerHTML = `
        <div class="v2-trans-crest">
          <svg viewBox="0 0 1440 160" preserveAspectRatio="none">
            <path d="M0,160 C320,24 620,16 720,80 C820,144 1120,136 1440,12 L1440,160 L0,160 Z" />
          </svg>
        </div>
        <div class="v2-trans-fill">
          <div class="v2-trans-center">
            <div class="v2-trans-spinner">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 2L2 7l10 5 10-5-10-5z"/>
                <path d="M2 17l10 5 10-5"/>
                <path d="M2 12l10 5 10-5"/>
              </svg>
            </div>
            <div class="v2-trans-title">CCWS <span class="v2-trans-accent">Clubs</span></div>
            <div class="v2-trans-pill" id="v2TransPill">Loading space...</div>
          </div>
        </div>
        <div class="v2-trans-trough">
          <svg viewBox="0 0 1440 160" preserveAspectRatio="none">
            <path d="M0,0 L1440,0 L1440,16 C1120,140 820,144 720,80 C620,16 320,24 0,148 Z" />
          </svg>
        </div>
      `;
      document.body.appendChild(curtain);
    }
    return curtain;
  }

  // Reveal current page on load / back-forward cache
  function revealPage() {
    const curtain = getActiveCurtain();
    const isTransitioningIn = sessionStorage.getItem('v2_in_transition');

    if (isTransitioningIn) {
      sessionStorage.removeItem('v2_in_transition');
      const incomingColor = sessionStorage.getItem('v2_trans_color') || detectThemeFromPath(window.location.pathname);
      const incomingLabel = sessionStorage.getItem('v2_trans_label') || 'Opening view...';
      curtain.style.setProperty('--trans-theme', incomingColor);
      const pill = curtain.querySelector('#v2TransPill');
      if (pill) pill.textContent = incomingLabel;

      curtain.style.transition = 'none';
      curtain.style.transform = 'translateY(0)';
      curtain.style.display = 'flex';
      curtain.classList.add('v2-trans-active');
      void curtain.offsetHeight;

      requestAnimationFrame(() => {
        curtain.style.transition = '';
        curtain.style.transform = '';
        curtain.classList.add('v2-trans-reveal');
        setTimeout(() => {
          curtain.classList.remove('v2-trans-reveal', 'v2-trans-active');
          curtain.style.display = 'none';
        }, 400);
      });
    } else {
      curtain.style.display = 'none';
    }
  }

  // Intercept internal links cleanly
  function attachLinkInterceptors() {
    document.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;

      const link = e.target.closest('a[href]');
      if (!link) return;

      const href = link.getAttribute('href');
      if (!href || href.startsWith('#') || href.startsWith('http') || href.startsWith('mailto:') || href.startsWith('javascript:')) return;
      if (link.hasAttribute('data-no-transition')) return;

      const targetPath = new URL(link.href, window.location.href).pathname;
      if (targetPath === window.location.pathname && !link.href.includes('?')) return;

      e.preventDefault();

      const targetColor = link.dataset.transColor || detectThemeFromPath(href);
      let label = link.dataset.transLabel || '';
      if (!label) {
        const lower = href.toLowerCase();
        if (lower.includes('student')) label = 'Entering Student Portal...';
        else if (lower.includes('mentor') || lower.includes('dashboard')) label = 'Entering Mentor Workspace...';
        else if (lower.includes('admin')) label = 'Opening Admin Control...';
        else if (lower.includes('start')) label = 'Returning to Gateway...';
        else if (lower.includes('explore')) label = 'Exploring Clubs...';
        else if (lower.includes('credits')) label = 'Viewing Credits...';
        else {
          const cleanName = link.textContent.trim().replace(/\s+/g, ' ');
          label = cleanName ? `Opening ${cleanName}...` : 'Navigating...';
        }
      }

      sessionStorage.setItem('v2_in_transition', 'true');
      sessionStorage.setItem('v2_trans_color', targetColor);
      sessionStorage.setItem('v2_trans_label', label);

      const curtain = getActiveCurtain();
      curtain.style.setProperty('--trans-theme', targetColor);
      const pill = curtain.querySelector('#v2TransPill');
      if (pill) pill.textContent = label;

      curtain.style.display = 'flex';
      curtain.classList.remove('v2-trans-reveal');
      void curtain.offsetHeight;
      curtain.classList.add('v2-trans-active');

      setTimeout(() => {
        window.location.href = href;
      }, 240);
    });
  }

  // Expose programmatic transition helper (e.g. mentor/student logout or portal redirects)
  window.ccwsNavigateWithWave = function ccwsNavigateWithWave(href, options = {}) {
    const color = options.color || detectThemeFromPath(href);
    const label = options.label || 'Opening view...';
    sessionStorage.setItem('v2_in_transition', 'true');
    sessionStorage.setItem('v2_trans_color', color);
    sessionStorage.setItem('v2_trans_label', label);

    const curtain = getActiveCurtain();
    curtain.style.setProperty('--trans-theme', color);
    const pill = curtain.querySelector('#v2TransPill');
    if (pill) pill.textContent = label;

    curtain.style.display = 'flex';
    curtain.classList.remove('v2-trans-reveal');
    void curtain.offsetHeight;
    curtain.classList.add('v2-trans-active');

    setTimeout(() => {
      window.location.href = href;
    }, 240);
  };

  // ── 60FPS LAYERED PARABOLIC SVG WAVE ENGINE ──────────────────────────
  const WAVE_PALETTES = {
    navy: [
      'rgba(15, 28, 41, 0.42)',
      'rgba(139, 29, 44, 0.28)',
      'rgba(255, 255, 255, 0.08)'
    ],
    crimson: [
      'rgba(104, 17, 29, 0.42)',
      'rgba(27, 42, 58, 0.36)',
      'rgba(255, 255, 255, 0.09)'
    ],
    band: [
      'rgba(15, 28, 41, 0.34)',
      'rgba(139, 29, 44, 0.24)',
      'rgba(255, 255, 255, 0.11)'
    ],
    light: [
      'rgba(27, 42, 58, 0.07)',
      'rgba(139, 29, 44, 0.06)',
      'rgba(27, 42, 58, 0.035)'
    ]
  };

  function buildClubWaveFills(hex, mode) {
    const { r, g, b } = hexToRgb(hex);
    if (mode === 'bottom') {
      return [
        `rgba(${r}, ${g}, ${b}, 0.22)`,
        `rgba(${r}, ${g}, ${b}, 0.38)`,
        `rgba(${r}, ${g}, ${b}, 0.62)`
      ];
    }
    if (mode === 'light') {
      return [
        `rgba(${r}, ${g}, ${b}, 0.16)`,
        `rgba(${r}, ${g}, ${b}, 0.10)`,
        `rgba(${r}, ${g}, ${b}, 0.05)`
      ];
    }
    return [
      `rgba(${r}, ${g}, ${b}, 0.48)`,
      `rgba(${r}, ${g}, ${b}, 0.32)`,
      'rgba(255, 255, 255, 0.14)'
    ];
  }

  let activeClubHex = null;
  let waveSystems = [];
  let waveLoopStarted = false;
  let waveRunning = !document.hidden;
  let waveTime = 0;

  function applyFillToWaveHost(host, hex) {
    const wrap = host.querySelector(':scope > .cc-para-waves');
    if (!wrap) return;
    const tone = host.dataset.paraWaves || 'navy';
    const mode = tone === 'club-bottom' ? 'bottom' : (tone === 'light' ? 'light' : 'dark');
    const fills = hex ? buildClubWaveFills(hex, mode) : (WAVE_PALETTES[tone] || WAVE_PALETTES.navy);
    const p1 = wrap.querySelector('.pw-1');
    const p2 = wrap.querySelector('.pw-2');
    const p3 = wrap.querySelector('.pw-3');
    if (p1) p1.setAttribute('fill', fills[0]);
    if (p2) p2.setAttribute('fill', fills[1]);
    if (p3) p3.setAttribute('fill', fills[2]);
  }

  window.ccwsApplyClubTheme = function ccwsApplyClubTheme(clubId, scopeEl = document) {
    const hex = window.ccwsResolveClubColor(clubId);
    const { r, g, b } = hexToRgb(hex);
    activeClubHex = hex;
    document.documentElement.style.setProperty('--club-color', hex);
    document.documentElement.style.setProperty('--club-rgb', `${r}, ${g}, ${b}`);
    (scopeEl || document).querySelectorAll('[data-para-waves]').forEach((host) => {
      applyFillToWaveHost(host, hex);
    });
  };

  function initParabolicWaves() {
    const containers = Array.from(document.querySelectorAll('[data-para-waves]'));
    if (!containers.length) return;

    const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    containers.forEach((host, idx) => {
      if (host.querySelector(':scope > .cc-para-waves')) return;
      const tone = host.dataset.paraWaves || 'navy';
      const size = host.dataset.paraSize || 'hero';
      const explicitHex = host.dataset.paraColor || activeClubHex || (tone.startsWith('club') ? window.ccwsResolveClubColor(host.dataset.paraClub || '') : null);
      const mode = tone === 'club-bottom' ? 'bottom' : (tone === 'light' ? 'light' : 'dark');
      const fills = explicitHex
        ? buildClubWaveFills(explicitHex, mode)
        : (WAVE_PALETTES[tone] || WAVE_PALETTES.navy);

      const wrap = document.createElement('div');
      wrap.className = `cc-para-waves cc-para-waves--${size}`;
      wrap.setAttribute('aria-hidden', 'true');
      wrap.innerHTML = `
        <svg viewBox="0 0 1440 420" preserveAspectRatio="none">
          <path class="pw-1" fill="${fills[0]}" d="M0,180 C360,90 720,250 1080,150 C1260,100 1380,150 1440,140 L1440,420 L0,420 Z"></path>
          <path class="pw-2" fill="${fills[1]}" d="M0,245 C380,165 760,315 1120,215 C1290,170 1385,220 1440,210 L1440,420 L0,420 Z"></path>
          <path class="pw-3" fill="${fills[2]}" d="M0,315 C420,255 840,365 1200,285 C1340,255 1400,295 1440,290 L1440,420 L0,420 Z"></path>
        </svg>
      `;
      host.prepend(wrap);

      waveSystems.push({
        p1: wrap.querySelector('.pw-1'),
        p2: wrap.querySelector('.pw-2'),
        p3: wrap.querySelector('.pw-3'),
        phase: waveSystems.length * 1.15 + idx * 0.35
      });
    });

    if (reduceMotion || waveLoopStarted || !waveSystems.length) return;
    waveLoopStarted = true;

    function tick() {
      if (!waveRunning) return;
      waveTime += 0.022;

      for (const sys of waveSystems) {
        const t = waveTime + sys.phase;

        const y1_0 = 175 + Math.sin(t * 0.72) * 26;
        const c1_x1 = 310 + Math.cos(t * 0.55) * 44;
        const c1_y1 = 92 + Math.sin(t * 0.85) * 34;
        const c1_x2 = 710 + Math.sin(t * 0.62) * 52;
        const c1_y2 = 250 + Math.cos(t * 0.78) * 28;
        const m1_x = 1040 + Math.cos(t * 0.48) * 38;
        const m1_y = 148 + Math.sin(t * 0.7) * 32;
        const e1_y = 145 + Math.cos(t * 0.65) * 24;
        sys.p1.setAttribute('d', `M0,${y1_0.toFixed(1)} C${c1_x1.toFixed(1)},${c1_y1.toFixed(1)} ${c1_x2.toFixed(1)},${c1_y2.toFixed(1)} ${m1_x.toFixed(1)},${m1_y.toFixed(1)} C1240,${(m1_y - 42).toFixed(1)} 1365,${(e1_y + 22).toFixed(1)} 1440,${e1_y.toFixed(1)} L1440,420 L0,420 Z`);

        const y2_0 = 245 + Math.cos(t * 0.9) * 22;
        const c2_x1 = 360 + Math.sin(t * 0.74) * 46;
        const c2_y1 = 165 + Math.cos(t * 1.0) * 28;
        const c2_x2 = 770 + Math.cos(t * 0.68) * 44;
        const c2_y2 = 310 + Math.sin(t * 0.88) * 30;
        const m2_x = 1100 + Math.sin(t * 0.58) * 46;
        const m2_y = 212 + Math.cos(t * 0.72) * 26;
        const e2_y = 225 + Math.sin(t * 0.82) * 20;
        sys.p2.setAttribute('d', `M0,${y2_0.toFixed(1)} C${c2_x1.toFixed(1)},${c2_y1.toFixed(1)} ${c2_x2.toFixed(1)},${c2_y2.toFixed(1)} ${m2_x.toFixed(1)},${m2_y.toFixed(1)} C1260,${(m2_y - 32).toFixed(1)} 1375,${(e2_y + 18).toFixed(1)} 1440,${e2_y.toFixed(1)} L1440,420 L0,420 Z`);

        const y3_0 = 315 + Math.sin(t * 1.15) * 18;
        const c3_x1 = 410 + Math.cos(t * 0.95) * 36;
        const c3_y1 = 258 + Math.sin(t * 1.15) * 22;
        const c3_x2 = 840 + Math.sin(t * 0.86) * 40;
        const c3_y2 = 358 + Math.cos(t * 1.02) * 22;
        const m3_x = 1180 + Math.cos(t * 0.7) * 36;
        const m3_y = 285 + Math.sin(t * 0.9) * 20;
        const e3_y = 296 + Math.cos(t * 1.05) * 16;
        sys.p3.setAttribute('d', `M0,${y3_0.toFixed(1)} C${c3_x1.toFixed(1)},${c3_y1.toFixed(1)} ${c3_x2.toFixed(1)},${c3_y2.toFixed(1)} ${m3_x.toFixed(1)},${m3_y.toFixed(1)} C1310,${(m3_y - 18).toFixed(1)} 1390,${(e3_y + 14).toFixed(1)} 1440,${e3_y.toFixed(1)} L1440,420 L0,420 Z`);
      }

      requestAnimationFrame(tick);
    }

    requestAnimationFrame(tick);

    document.addEventListener('visibilitychange', () => {
      waveRunning = !document.hidden;
      if (waveRunning) requestAnimationFrame(tick);
    });
  }

  window.ccwsRefreshParaWaves = initParabolicWaves;

  // ── SNAPPY STAGGERED PARABOLIC REVEAL ON SCROLL & DYNAMIC DOM ────────
  const REVEAL_SELECTOR = [
    '.v2-editorial-section',
    '.v2-gallery-section',
    '.v2-bento-card',
    '.v2-activity-item',
    '.v2-gallery-card',
    '.club-row',
    '.hub-stat',
    '.s-task-item',
    '.s-poll-card',
    '.saas-panel',
    '.act-panel',
    '.stat-card',
    '.activity-row',
    '.task-row',
    '.credit-card'
  ].join(', ');

  let staggerObserver = null;

  function ensureObserver() {
    if (staggerObserver) return staggerObserver;
    staggerObserver = new IntersectionObserver((entries) => {
      let batchIdx = 0;
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        const el = entry.target;
        if (!el.classList.contains('v2-revealed')) {
          el.style.setProperty('--para-delay', `${Math.min(batchIdx * 38, 260)}ms`);
          el.classList.add('v2-revealed');
          batchIdx++;
        }
        staggerObserver.unobserve(el);
      });
    }, {
      threshold: 0.04,
      rootMargin: '0px 0px 40px 0px'
    });
    return staggerObserver;
  }

  function scanAndAnimate(root = document) {
    const obs = ensureObserver();
    const targets = Array.from((root || document).querySelectorAll(REVEAL_SELECTOR));
    let aboveIdx = 0;
    const vh = window.innerHeight || 800;

    targets.forEach((el) => {
      if (el.dataset.paraBound) return;
      el.dataset.paraBound = '1';
      el.classList.add('para-ready');

      const rect = el.getBoundingClientRect();
      if (rect.top < vh + 60 && rect.height > 0) {
        el.style.setProperty('--para-delay', `${Math.min(aboveIdx * 36, 240)}ms`);
        requestAnimationFrame(() => el.classList.add('v2-revealed'));
        aboveIdx++;
      } else {
        obs.observe(el);
      }
    });
  }

  function initScrollAndDynamicAnimations() {
    scanAndAnimate(document);

    // Watch dynamic list/drawer/workspace injections (explore #clubsList, mentor tasks/messages, student hub)
    const mo = new MutationObserver((mutations) => {
      let needsScan = false;
      for (const m of mutations) {
        if (m.addedNodes && m.addedNodes.length) {
          for (const node of m.addedNodes) {
            if (node.nodeType === 1 && !node.classList.contains('cc-para-waves') && !node.classList.contains('v2-page-transition')) {
              needsScan = true;
              break;
            }
          }
        }
        if (needsScan) break;
      }
      if (needsScan) scanAndAnimate(document);
    });
    mo.observe(document.body, { childList: true, subtree: true });

    // Snappy parabolic pop on tab switches & immediate reveal inside newly shown pane
    document.addEventListener('click', (e) => {
      const tabBtn = e.target.closest('.hub-tab, .saas-tab, .dash-tab-btn, .explore-filter-btn');
      if (!tabBtn) return;
      requestAnimationFrame(() => {
        document.querySelectorAll('.hub-pane.is-active, #overviewMain, #activitiesMain, #membersMain, #tasksMain, #messagesMain, #clubsList').forEach((pane) => {
          if (getComputedStyle(pane).display === 'none') return;
          pane.classList.remove('para-tab-animate');
          void pane.offsetWidth;
          pane.classList.add('para-tab-animate');
          pane.querySelectorAll('.para-ready:not(.v2-revealed)').forEach((child, idx) => {
            child.style.setProperty('--para-delay', `${Math.min(idx * 34, 220)}ms`);
            child.classList.add('v2-revealed');
          });
        });
      });
    });
  }

  // ── SPREAD CARDS PARABOLIC FAN EFFECT ────────────────────────────────
  function initSpreadCards() {
    const containers = document.querySelectorAll('.v2-reason-cards');
    containers.forEach((container) => {
      const cards = container.querySelectorAll('.v2-reason-card');
      cards.forEach((card, idx) => {
        card.addEventListener('mouseenter', () => {
          cards.forEach((c, j) => {
            if (j < idx) {
              c.style.transform = `translateX(${-22 - (idx - j) * 8}px) rotate(${-5 - (idx - j) * 2}deg) scale(0.97)`;
            } else if (j > idx) {
              c.style.transform = `translateX(${22 + (j - idx) * 8}px) rotate(${5 + (j - idx) * 2}deg) scale(0.97)`;
            } else {
              c.style.transform = 'translateY(-14px) scale(1.04) rotate(0deg)';
              c.style.zIndex = '10';
            }
          });
        });

        container.addEventListener('mouseleave', () => {
          cards.forEach((c) => {
            c.style.transform = '';
            c.style.zIndex = '';
          });
        });
      });
    });
  }

  // Boot smoothly
  window.addEventListener('DOMContentLoaded', () => {
    revealPage();
    attachLinkInterceptors();
    initParabolicWaves();
    initScrollAndDynamicAnimations();
    initSpreadCards();
  });

  window.addEventListener('pageshow', (e) => {
    if (e.persisted) {
      revealPage();
    }
  });
})();
