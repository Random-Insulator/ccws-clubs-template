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
  let stageWaveSystems = [];
  let waveLoopStarted = false;
  let waveRunning = !document.hidden;
  let waveLastTime = null; // use real elapsed time for consistent speed
  let waveTime = 0;
  let waveRafId = null;

  function scheduleWaveTick(tickFn) {
    if (waveRafId !== null) {
      cancelAnimationFrame(waveRafId);
      waveRafId = null;
    }
    if (waveRunning) {
      waveRafId = requestAnimationFrame(tickFn);
    }
  }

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

  function initStageSingleWave(reduceMotion) {
    const stages = Array.from(document.querySelectorAll('[data-para-stage-wave]'));
    stages.forEach((stage) => {
      if (stage.querySelector(':scope > .cc-stage-wave')) return;
      const slices = Array.from(stage.querySelectorAll(':scope > .c2-slice'));
      if (slices.length < 3) return;

      const wrap = document.createElement('div');
      wrap.className = 'cc-stage-wave';
      wrap.setAttribute('aria-hidden', 'true');
      wrap.innerHTML = `
        <svg viewBox="0 0 1440 420" preserveAspectRatio="none">
          <defs>
            <linearGradient id="ccStageSplitGrad" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop class="sw-s1-a" offset="0%" stop-color="rgba(27, 42, 58, 0.10)" />
              <stop class="sw-s1-b" offset="33.33%" stop-color="rgba(27, 42, 58, 0.10)" />
              <stop class="sw-s2-a" offset="33.33%" stop-color="rgba(64, 9, 18, 0.44)" />
              <stop class="sw-s2-b" offset="66.66%" stop-color="rgba(64, 9, 18, 0.44)" />
              <stop class="sw-s3-a" offset="66.66%" stop-color="rgba(8, 16, 26, 0.52)" />
              <stop class="sw-s3-b" offset="100%" stop-color="rgba(8, 16, 26, 0.52)" />
            </linearGradient>
          </defs>
          <path class="pw-stage-single" fill="url(#ccStageSplitGrad)" d="M0,210 C360,130 720,290 1080,180 C1260,125 1380,170 1440,160 L1440,420 L0,420 Z"></path>
        </svg>
      `;
      stage.appendChild(wrap);

      stageWaveSystems.push({
        stage,
        slices,
        path: wrap.querySelector('.pw-stage-single'),
        stops: {
          s1b: wrap.querySelector('.sw-s1-b'),
          s2a: wrap.querySelector('.sw-s2-a'),
          s2b: wrap.querySelector('.sw-s2-b'),
          s3a: wrap.querySelector('.sw-s3-a'),
          s1a: wrap.querySelector('.sw-s1-a'),
          s3b: wrap.querySelector('.sw-s3-b')
        }
      });
    });
  }

  function syncStageSplitColors(sys) {
    const isStacked = window.innerWidth <= 900;
    if (isStacked) {
      sys.stops.s1a.setAttribute('stop-color', 'rgba(8, 16, 26, 0.48)');
      sys.stops.s1b.setAttribute('stop-color', 'rgba(8, 16, 26, 0.48)');
      sys.stops.s2a.setAttribute('stop-color', 'rgba(8, 16, 26, 0.48)');
      sys.stops.s2b.setAttribute('stop-color', 'rgba(8, 16, 26, 0.48)');
      sys.stops.s3a.setAttribute('stop-color', 'rgba(8, 16, 26, 0.48)');
      sys.stops.s3b.setAttribute('stop-color', 'rgba(8, 16, 26, 0.48)');
      return;
    }

    const totalW = sys.stage.offsetWidth || 1;
    const p1 = Math.max(0, Math.min(100, ((sys.slices[0].offsetLeft + sys.slices[0].offsetWidth) / totalW) * 100));
    const p2 = Math.max(p1, Math.min(100, ((sys.slices[1].offsetLeft + sys.slices[1].offsetWidth) / totalW) * 100));

    sys.stops.s1a.setAttribute('stop-color', 'rgba(27, 42, 58, 0.10)');
    sys.stops.s1b.setAttribute('stop-color', 'rgba(27, 42, 58, 0.10)');
    sys.stops.s2a.setAttribute('stop-color', 'rgba(64, 9, 18, 0.44)');
    sys.stops.s2b.setAttribute('stop-color', 'rgba(64, 9, 18, 0.44)');
    sys.stops.s3a.setAttribute('stop-color', 'rgba(8, 16, 26, 0.52)');
    sys.stops.s3b.setAttribute('stop-color', 'rgba(8, 16, 26, 0.52)');

    const off1 = `${p1.toFixed(3)}%`;
    const off2 = `${p2.toFixed(3)}%`;
    sys.stops.s1b.setAttribute('offset', off1);
    sys.stops.s2a.setAttribute('offset', off1);
    sys.stops.s2b.setAttribute('offset', off2);
    sys.stops.s3a.setAttribute('offset', off2);
  }

  function initParabolicWaves() {
    const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    initStageSingleWave(reduceMotion);

    const containers = Array.from(document.querySelectorAll('[data-para-waves]'));
    if (!containers.length && !stageWaveSystems.length) return;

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
      // Single unified wave surface: pw-1 is the main crest, pw-2 and pw-3 are
      // very close beneath it (depth layers, not separate distant waves)
      wrap.innerHTML = `
        <svg viewBox="0 0 1440 420" preserveAspectRatio="none">
          <path class="pw-1" fill="${fills[0]}" d="M0,210 C360,130 720,290 1080,180 C1260,125 1380,170 1440,160 L1440,420 L0,420 Z"></path>
          <path class="pw-2" fill="${fills[1]}" d="M0,230 C360,155 720,305 1080,205 C1260,155 1380,195 1440,185 L1440,420 L0,420 Z"></path>
          <path class="pw-3" fill="${fills[2]}" d="M0,250 C360,178 720,322 1080,228 C1260,183 1380,218 1440,210 L1440,420 L0,420 Z"></path>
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

    if (reduceMotion || waveLoopStarted || (!waveSystems.length && !stageWaveSystems.length)) return;
    waveLoopStarted = true;

    function tick(now) {
      waveRafId = null;
      if (!waveRunning) return;
      // Delta-based time capped at 50ms: consistent slow speed across 60Hz/120Hz/144Hz & reloads
      const delta = waveLastTime !== null ? Math.min(Math.max((now - waveLastTime) / 1000, 0), 0.05) : 0;
      waveLastTime = now;
      waveTime += delta * 0.16;

      for (const ssys of stageWaveSystems) {
        const t = waveTime;
        const baseY = 212 + Math.sin(t * 0.55) * 20;
        const cx1   = 320 + Math.cos(t * 0.42) * 34;
        const cy1   = 136 + Math.sin(t * 0.65) * 26;
        const cx2   = 720 + Math.sin(t * 0.48) * 38;
        const cy2   = 288 + Math.cos(t * 0.58) * 20;
        const mx    = 1050 + Math.cos(t * 0.38) * 30;
        const my    = 182 + Math.sin(t * 0.52) * 22;
        const ey    = 164 + Math.cos(t * 0.48) * 16;
        ssys.path.setAttribute('d', `M0,${baseY.toFixed(1)} C${cx1.toFixed(1)},${cy1.toFixed(1)} ${cx2.toFixed(1)},${cy2.toFixed(1)} ${mx.toFixed(1)},${my.toFixed(1)} C1245,${(my - 32).toFixed(1)} 1368,${(ey + 16).toFixed(1)} 1440,${ey.toFixed(1)} L1440,420 L0,420 Z`);
        syncStageSplitColors(ssys);
      }

      for (const sys of waveSystems) {
        const t = waveTime + sys.phase;

        // Single unified wave surface — all 3 paths ride the SAME wave, offset by ~20px each
        const baseY   = 210 + Math.sin(t * 0.55) * 22;
        const cx1     = 310 + Math.cos(t * 0.42) * 36;
        const cy1     = 130 + Math.sin(t * 0.68) * 28;
        const cx2     = 720 + Math.sin(t * 0.50) * 42;
        const cy2     = 290 + Math.cos(t * 0.60) * 22;
        const mx      = 1040 + Math.cos(t * 0.38) * 32;
        const my      = 180 + Math.sin(t * 0.55) * 24;
        const ey      = 160 + Math.cos(t * 0.50) * 18;

        // pw-1: crest
        sys.p1.setAttribute('d', `M0,${baseY.toFixed(1)} C${cx1.toFixed(1)},${cy1.toFixed(1)} ${cx2.toFixed(1)},${cy2.toFixed(1)} ${mx.toFixed(1)},${my.toFixed(1)} C1240,${(my - 34).toFixed(1)} 1365,${(ey + 18).toFixed(1)} 1440,${ey.toFixed(1)} L1440,420 L0,420 Z`);
        // pw-2: same wave, 20px lower
        sys.p2.setAttribute('d', `M0,${(baseY + 20).toFixed(1)} C${cx1.toFixed(1)},${(cy1 + 22).toFixed(1)} ${cx2.toFixed(1)},${(cy2 + 16).toFixed(1)} ${mx.toFixed(1)},${(my + 22).toFixed(1)} C1240,${(my - 12).toFixed(1)} 1365,${(ey + 36).toFixed(1)} 1440,${(ey + 22).toFixed(1)} L1440,420 L0,420 Z`);
        // pw-3: same wave, 40px lower
        sys.p3.setAttribute('d', `M0,${(baseY + 40).toFixed(1)} C${cx1.toFixed(1)},${(cy1 + 44).toFixed(1)} ${cx2.toFixed(1)},${(cy2 + 32).toFixed(1)} ${mx.toFixed(1)},${(my + 44).toFixed(1)} C1240,${(my + 10).toFixed(1)} 1365,${(ey + 54).toFixed(1)} 1440,${(ey + 44).toFixed(1)} L1440,420 L0,420 Z`);
      }

      scheduleWaveTick(tick);
    }

    scheduleWaveTick(tick);

    document.addEventListener('visibilitychange', () => {
      waveRunning = !document.hidden;
      if (waveRunning) {
        waveLastTime = null;
        scheduleWaveTick(tick);
      } else if (waveRafId !== null) {
        cancelAnimationFrame(waveRafId);
        waveRafId = null;
      }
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
