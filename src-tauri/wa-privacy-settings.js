/* WaLite Privacy, Resizable Chat Panel, Zoom & Settings (Native Lightweight Edition) */
(function () {
  'use strict';
  if (window.__WALITE_SETTINGS_INITIALIZED__) return;
  window.__WALITE_SETTINGS_INITIALIZED__ = true;

  const STORAGE_KEY = 'wl:v1';
  const SIDEBAR_WIDTH_KEY = 'walite.sidebarWidth';
  const COMPACT_ATTR = 'data-walite-chat-list-compact';
  const ZOOM_KEY = 'walite.zoomLevel';
  const TEAL = '#00a884';
  const GRAY = '#374248';

  const DEFAULT_STATE = {
    version: 3,
    overall: false,
    blurNames: true,
    blurAvatars: true,
    blurLastMsg: true,
    blurMessages: true,
    blurMedia: true,
    blurInput: false,
    autoLock: false,
    autoLockMinutes: 10,
    hasPassword: false,
    passwordHash: null,
    passwordSalt: null,
    reducedMotion: true,
    saveAs: false,
    downloadNotif: true,
    openInAppPdf: false,
    autoStart: false,
    autoUpdate: true,
    dismissedUpdateVersion: null,
    quickReply: true,
    notifShowName: true,
    notifShowPreview: true,
    notifSound: true,
    respectDnd: true
  };

  let state = Object.assign({}, DEFAULT_STATE);
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (parsed && typeof parsed === 'object') {
        state = Object.assign({}, DEFAULT_STATE, parsed);
        if ((parsed.version || 0) < 3) {
          state.openInAppPdf = false;
          state.version = 3;
          try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (_) {}
        }
      }
    }
  } catch (_) {}

  function saveState() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (_) {}
  }

  function sendSettingToRust(key, val) {
    if (typeof window.dispatchWaliteAction === 'function') {
      window.dispatchWaliteAction('set-setting', { key: key, val: String(val) });
    }
  }

  window.__walite_sync_host_settings = function (hostCfg) {
    try {
      if (!hostCfg || typeof hostCfg !== 'object') return;
      if (typeof hostCfg.autoStart === 'boolean') {
        state.autoStart = hostCfg.autoStart;
        saveState();
        const inp = document.getElementById('sw-autoStart');
        if (inp) {
          inp.checked = hostCfg.autoStart;
          const span = inp.nextElementSibling;
          if (span) {
            span.style.background = hostCfg.autoStart ? '#00a884' : '#374248';
            const dot = span.firstElementChild;
            if (dot) dot.style.transform = hostCfg.autoStart ? 'translateX(18px)' : 'none';
          }
        }
      }
    } catch (_) {}
  };

  /* =========================================================================
     1. Crypto Helpers (PBKDF2 SHA-256 Lock Screen)
     ========================================================================= */
  async function hashPassword(pw, salt) {
    const enc = new TextEncoder();
    const km = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt: salt, iterations: 100000, hash: 'SHA-256' },
      km,
      256
    );
    return new Uint8Array(bits);
  }

  function constantTimeCompare(a, b) {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
  }

  function u8ToB64(u) {
    let s = '';
    for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
    return window.btoa(s);
  }
  function b64ToU8(b64) { return Uint8Array.from(window.atob(b64), (c) => c.charCodeAt(0)); }

  /* =========================================================================
     2. Visual Privacy Blur, Reduced Motion & Resizable Sidebar CSS
     ========================================================================= */
  const CSS_RULES = `
html.wl-reduced-motion *, html.wl-reduced-motion *::before, html.wl-reduced-motion *::after {
  transition: none !important;
  animation: none !important;
}

/* 1. Contact & Group Names (blurNames) */
html.wl-overall-active.wl-blur-names #pane-side :is(div[role="row"], [role="listitem"]) :is([data-testid="cell-frame-title"], [data-testid="cell-frame-title"] *, span[title][dir="auto"], header span[dir="auto"], span[title]._ak8q, span[title]._ak8j) { filter: blur(8px) !important; }
html.wl-overall-active.wl-blur-names #pane-side :is(div[role="row"], [role="listitem"]):hover :is([data-testid="cell-frame-title"], [data-testid="cell-frame-title"] *, span[title], header span[dir="auto"]) { filter: none !important; }
html.wl-overall-active.wl-blur-names #main header :is(span[title], [dir="auto"], [data-testid="conversation-info-header-chat-title"]) { filter: blur(8px) !important; }
html.wl-overall-active.wl-blur-names #main header:hover :is(span[title], [dir="auto"], [data-testid="conversation-info-header-chat-title"]) { filter: none !important; }

/* 2. Profile Pictures (blurAvatars) */
html.wl-overall-active.wl-blur-avatars #pane-side :is(div[role="row"], [role="listitem"]) :is(
  img:not([data-plain-text], .emoji, [alt*="emoji"], [data-testid*="emoji"]),
  canvas, svg, [data-icon*="default"], [data-icon*="group"], [data-icon*="community"], [data-icon*="user"], [data-icon*="avatar"],
  [data-testid*="avatar"], [data-testid="cell-frame-icon"], [data-testid="cell-frame-icon"] *, ._ak8h, ._ak8h *
):not([data-testid="cell-frame-title"] *):not(span[title] *):not([data-testid*="last-msg"] *):not([data-icon*="check"] *):not([data-icon*="pinned"] *):not([data-icon*="muted"] *) { filter: blur(9px) !important; }
html.wl-overall-active.wl-blur-avatars #pane-side :is(div[role="row"], [role="listitem"]):hover :is(
  img:not([data-plain-text], .emoji, [alt*="emoji"], [data-testid*="emoji"]),
  canvas, svg, [data-icon*="default"], [data-icon*="group"], [data-icon*="community"], [data-icon*="user"], [data-icon*="avatar"],
  [data-testid*="avatar"], [data-testid="cell-frame-icon"], [data-testid="cell-frame-icon"] *, ._ak8h, ._ak8h *
):not([data-testid="cell-frame-title"] *):not(span[title] *):not([data-testid*="last-msg"] *):not([data-icon*="check"] *):not([data-icon*="pinned"] *):not([data-icon*="muted"] *) { filter: none !important; }
html.wl-overall-active.wl-blur-avatars #main header :is(
  img:not([data-plain-text], .emoji, [alt*="emoji"], [data-testid*="emoji"]),
  canvas, svg, [data-icon*="default"], [data-icon*="group"], [data-icon*="user"], [data-icon*="avatar"], [data-testid*="avatar"], ._ak8h, ._ak8h *
):not([data-testid="cell-frame-title"] *):not(span[title] *):not([dir="auto"] *) { filter: blur(9px) !important; }
html.wl-overall-active.wl-blur-avatars #main header:hover :is(
  img:not([data-plain-text], .emoji, [alt*="emoji"], [data-testid*="emoji"]),
  canvas, svg, [data-icon*="default"], [data-icon*="group"], [data-icon*="user"], [data-icon*="avatar"], [data-testid*="avatar"], ._ak8h, ._ak8h *
):not([data-testid="cell-frame-title"] *):not(span[title] *):not([dir="auto"] *) { filter: none !important; }

/* 3. Last Messages Preview (blurLastMsg) */
html.wl-overall-active.wl-blur-lastmsg #pane-side :is(div[role="row"], [role="listitem"]) :is([data-testid*="last-msg"], [data-testid*="last-msg"] *, [data-testid="cell-frame-secondary"], [data-testid="cell-frame-secondary"] *, span[dir="ltr"]:not([title]):not([data-testid="cell-frame-title"] *):not(header *), ._ak8k) { filter: blur(6px) !important; }
html.wl-overall-active.wl-blur-lastmsg #pane-side :is(div[role="row"], [role="listitem"]):hover :is([data-testid*="last-msg"], [data-testid*="last-msg"] *, [data-testid="cell-frame-secondary"], [data-testid="cell-frame-secondary"] *, span[dir="ltr"]:not([title]):not([data-testid="cell-frame-title"] *):not(header *), ._ak8k) { filter: none !important; }

/* 4. All Messages in Active Chat (blurMessages) */
html.wl-overall-active.wl-blur-messages #main :is(.message-in, .message-out, div[data-testid*="msg-container"]) { filter: blur(8px) !important; }
html.wl-overall-active.wl-blur-messages #main div[role="row"]:hover :is(.message-in, .message-out, div[data-testid*="msg-container"]),
html.wl-overall-active.wl-blur-messages #main :is(.message-in, .message-out, div[data-testid*="msg-container"]):hover { filter: none !important; }

/* 5. Media Preview (blurMedia) */
html.wl-overall-active.wl-blur-media #main div[role="row"] :is([data-testid*="media"], [data-testid*="audio"], [data-testid*="video"], [data-testid*="sticker"], [data-testid*="document"], [data-testid*="doc"], [data-testid*="file"], [data-testid*="attachment"], img:not([alt*="emoji"],[data-plain-text],.emoji,[data-testid*="emoji"]), video, canvas) { filter: blur(12px) !important; }
html.wl-overall-active.wl-blur-media #main div[role="row"]:hover :is([data-testid*="media"], [data-testid*="audio"], [data-testid*="video"], [data-testid*="sticker"], [data-testid*="document"], [data-testid*="doc"], [data-testid*="file"], [data-testid*="attachment"], img, video, canvas),
html.wl-overall-active.wl-blur-media #main :is([data-testid*="media"], [data-testid*="audio"], [data-testid*="video"], [data-testid*="sticker"], [data-testid*="document"], [data-testid*="doc"], [data-testid*="file"], [data-testid*="attachment"], img, video, canvas):hover { filter: none !important; }

/* 6. Compose Input (blurInput) - Stay blurred while typing; only reveal when hovering directly over the text input */
html.wl-overall-active:not(.wl-blur-input) #main footer, html.wl-overall-active:not(.wl-blur-input) #main footer * { filter: none !important; }
html.wl-overall-active.wl-blur-input #main footer :is([contenteditable="true"], [data-lexical-editor="true"], [data-testid*="compose"], div[role="textbox"]) { filter: blur(7px) !important; }
html.wl-overall-active.wl-blur-input #main footer :is([contenteditable="true"], [data-lexical-editor="true"], [data-testid*="compose"], div[role="textbox"]):hover { filter: none !important; }

/* Compact Chat List Mode */
:root[${COMPACT_ATTR}] #side header,
:root[${COMPACT_ATTR}] #side [role="search"],
:root[${COMPACT_ATTR}] #side [role="searchbox"],
:root[${COMPACT_ATTR}] #side [data-testid="chat-list-filters"],
:root[${COMPACT_ATTR}] #side [data-testid="cell-frame-title"],
:root[${COMPACT_ATTR}] #side [data-testid*="last-msg"],
:root[${COMPACT_ATTR}] #side [data-testid="cell-frame-secondary"] { display: none !important; }
:root[${COMPACT_ATTR}] #side div[role="row"],
:root[${COMPACT_ATTR}] #side [role="listitem"] { justify-content: center !important; padding-left: 0 !important; padding-right: 0 !important; }

/* Resizable Sidebar Splitter */
#wl-sidebar-resizer {
  position: absolute;
  top: 0;
  right: -3px;
  width: 6px;
  height: 100%;
  cursor: col-resize !important;
  z-index: 9999;
  background: transparent;
  transition: background 0.15s;
}
#wl-sidebar-resizer:hover, #wl-sidebar-resizer.wl-dragging {
  background: rgba(0, 168, 132, 0.55) !important;
}

/* Lock Screen & Modals */
:is(.wl-lock-overlay,.wl-modal-overlay){position:fixed;inset:0;z-index:999999;display:flex;align-items:center;justify-content:center;font-family:inherit;}
.wl-lock-overlay{backdrop-filter:blur(18px);background:rgba(11,20,26,.85);}
.wl-modal-overlay{background:rgba(0,0,0,.65);}
:is(.wl-lock-card,.wl-modal-card){background:#202c33;color:#e9edef;border-radius:14px;box-shadow:0 16px 40px rgba(0,0,0,.6);border:1px solid #2a3942;box-sizing:border-box;}
.wl-lock-card{padding:24px 20px;width:310px;display:flex;flex-direction:column;align-items:center;text-align:center;}
.wl-modal-card{padding:20px;width:330px;}
.wl-lock-icon{width:48px;height:48px;border-radius:50%;background:rgba(0,168,132,.15);display:flex;align-items:center;justify-content:center;margin-bottom:12px;}
.wl-lock-icon svg{width:24px;height:24px;fill:none;stroke:${TEAL};stroke-width:2.2;}
.wl-lock-title{font-size:17px;font-weight:600;margin-bottom:4px;color:#e9edef;}
.wl-lock-desc{font-size:12px;color:#8696a0;margin-bottom:14px;line-height:1.4;}
.wl-lock-input{width:100%;padding:9px 11px;background:#111b21;color:#e9edef;border:1px solid #2a3942;border-radius:8px;font-size:13px;box-sizing:border-box;outline:none;margin-bottom:6px;}
.wl-lock-error{font-size:12px;color:#f15c6d;margin-bottom:8px;min-height:16px;}
.wl-lock-submit-btn{background:${TEAL};color:#111b21;border:none;border-radius:8px;font-weight:600;font-size:13px;cursor:pointer;width:100%;padding:9px;}
.wl-lock-submit-btn:hover{background:#06cf9c;}
.wl-modal-title{font-size:15px;font-weight:600;margin-bottom:8px;color:#e9edef;}
.wl-modal-body{font-size:12px;color:#8696a0;line-height:1.5;margin-bottom:14px;}
.wl-modal-actions{display:flex;justify-content:flex-end;gap:8px;}
.wl-modal-btn{padding:6px 12px;border-radius:6px;font-size:12px;font-weight:500;cursor:pointer;}
.wl-modal-btn-cancel{background:#111b21;border:1px solid #2a3942;color:#8696a0;}
.wl-modal-btn-primary{background:${TEAL};color:#111b21;border:none;border-radius:6px;font-weight:600;font-size:12px;cursor:pointer;padding:6px 14px;}
`;

  function applyStyles() {
    const parent = document.head || document.documentElement;
    if (!parent) return;
    let s = document.getElementById('walite-privacy-css');
    if (!s) {
      s = document.createElement('style');
      s.id = 'walite-privacy-css';
      parent.appendChild(s);
    }
    s.textContent = CSS_RULES;
  }

  function updateHtmlClasses() {
    const h = document.documentElement;
    if (!h) return;
    h.classList.toggle('wl-overall-active', !!state.overall);
    h.classList.toggle('wl-reduced-motion', state.reducedMotion !== false);
    [
      ['wl-blur-names', state.blurNames],
      ['wl-blur-avatars', state.blurAvatars],
      ['wl-blur-lastmsg', state.blurLastMsg],
      ['wl-blur-messages', state.blurMessages],
      ['wl-blur-media', state.blurMedia],
      ['wl-blur-input', state.blurInput]
    ].forEach(([c, v]) => h.classList.toggle(c, !!v));
  }
  window.waliteUpdateHtmlClasses = updateHtmlClasses;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function createSvg(pathD) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', pathD);
    svg.appendChild(p);
    return svg;
  }

  /* =========================================================================
     3. Lock Screen (PBKDF2 SHA-256)
     ========================================================================= */
  let isLocked = false;
  let lockOverlayEl = null;
  let failedAttempts = 0;
  let lastActiveTimestamp = Date.now();

  function triggerScreenLock() {
    if (isLocked) return;
    isLocked = true;
    showLockOverlay();
  }
  window.waliteTriggerLock = triggerScreenLock;

  function togglePrivacyMaster() {
    state.overall = !state.overall;
    updateHtmlClasses();
    saveState();
    const sw = document.getElementById('sw-overall');
    if (sw) {
      sw.checked = !!state.overall;
      const span = sw.nextElementSibling;
      if (span) {
        span.style.background = state.overall ? '#00a884' : '#374248';
        const dot = span.firstElementChild;
        if (dot) dot.style.transform = state.overall ? 'translateX(18px)' : 'none';
      }
    }
  }
  window.waliteTogglePrivacy = togglePrivacyMaster;

  function showLockOverlay() {
    if (lockOverlayEl && lockOverlayEl.parentNode) lockOverlayEl.parentNode.removeChild(lockOverlayEl);
    const ov = el('div', 'wl-lock-overlay');
    lockOverlayEl = ov;

    const cd = el('div', 'wl-lock-card');
    const ic = el('div', 'wl-lock-icon');
    ic.appendChild(createSvg('M12 1L3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5l-9-4zm0 6c1.66 0 3 1.34 3 3v2h1v5H8v-5h1v-2c0-1.66 1.34-3 3-3zm-1 5h2v-2c0-.55-.45-1-1-1s-1 .45-1 1v2z'));
    cd.append(ic, el('div', 'wl-lock-title', 'WaLite Terkunci'));
    cd.appendChild(el('div', 'wl-lock-desc', state.hasPassword
      ? 'Masukkan kata sandi untuk melanjutkan sesi WhatsApp.'
      : 'Layar privasi aktif. Klik tombol di bawah untuk membuka kunci.'));

    let pw = null, err = null;
    if (state.hasPassword) {
      pw = el('input', 'wl-lock-input');
      pw.type = 'password';
      pw.placeholder = 'Kata sandi';
      pw.autocomplete = 'off';
      err = el('div', 'wl-lock-error');
      cd.append(pw, err);
    }

    const btn = el('button', 'wl-lock-submit-btn', state.hasPassword ? 'Buka Kunci' : 'Lanjutkan');
    let cooldownTimer = null;

    async function attemptUnlock() {
      if (!state.hasPassword) {
        isLocked = false;
        if (ov.parentNode) ov.parentNode.removeChild(ov);
        return;
      }
      const val = pw.value || '';
      if (!val) { err.textContent = 'Masukkan kata sandi'; return; }
      btn.disabled = true;
      try {
        const s = b64ToU8(state.passwordSalt);
        const h = b64ToU8(state.passwordHash);
        const derived = await hashPassword(val, s);
        if (constantTimeCompare(derived, h)) {
          failedAttempts = 0;
          isLocked = false;
          if (ov.parentNode) ov.parentNode.removeChild(ov);
        } else {
          failedAttempts++;
          pw.value = '';
          err.textContent = 'Kata sandi salah';
          if (failedAttempts >= 5) {
            let secs = 10;
            err.textContent = `Terlalu banyak percobaan. Tunggu ${secs}d`;
            cooldownTimer = setInterval(() => {
              secs--;
              if (secs <= 0) {
                clearInterval(cooldownTimer);
                btn.disabled = false;
                err.textContent = '';
              } else {
                err.textContent = `Terlalu banyak percobaan. Tunggu ${secs}d`;
              }
            }, 1000);
            return;
          }
        }
      } catch (e) {
        console.error(e);
        err.textContent = 'Kesalahan verifikasi';
      }
      btn.disabled = false;
    }

    btn.addEventListener('click', attemptUnlock);
    cd.appendChild(btn);
    if (pw) pw.addEventListener('keydown', (e) => { if (e.key === 'Enter') attemptUnlock(); });
    ov.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Tab') { e.preventDefault(); if (pw) pw.focus(); else btn.focus(); }
    });

    ov.appendChild(cd);
    document.body.appendChild(ov);
    setTimeout(() => { if (pw) pw.focus(); else btn.focus(); }, 50);
  }

  function showPasswordDialog() {
    const mod = el('div', 'wl-modal-overlay');
    const cd = el('div', 'wl-modal-card');
    cd.append(el('div', 'wl-modal-title', state.hasPassword ? 'Ubah / Hapus Sandi Layar' : 'Atur Sandi Layar Privasi'));
    cd.append(el('div', 'wl-modal-body', 'Melindungi layar aplikasi dengan kata sandi mandiri (PBKDF2 SHA-256).'));

    let oldInp = null;
    if (state.hasPassword) {
      oldInp = el('input', 'wl-lock-input');
      oldInp.type = 'password';
      oldInp.placeholder = 'Kata sandi saat ini';
      cd.appendChild(oldInp);
    }

    const newInp = el('input', 'wl-lock-input');
    newInp.type = 'password';
    newInp.placeholder = state.hasPassword ? 'Sandi baru (kosongkan untuk hapus)' : 'Sandi baru';
    cd.appendChild(newInp);

    const err = el('div', 'wl-lock-error');
    cd.appendChild(err);

    const act = el('div', 'wl-modal-actions');
    const cBtn = el('button', 'wl-modal-btn wl-modal-btn-cancel', 'Batal');
    cBtn.addEventListener('click', () => { if (mod.parentNode) mod.parentNode.removeChild(mod); });
    act.appendChild(cBtn);

    const sBtn = el('button', 'wl-modal-btn wl-modal-btn-primary', 'Simpan');
    sBtn.addEventListener('click', async () => {
      sBtn.disabled = true;
      try {
        if (state.hasPassword && oldInp) {
          const s = b64ToU8(state.passwordSalt);
          const h = b64ToU8(state.passwordHash);
          const d = await hashPassword(oldInp.value, s);
          if (!constantTimeCompare(d, h)) {
            err.textContent = 'Kata sandi saat ini salah';
            sBtn.disabled = false;
            return;
          }
        }
        const val = newInp.value.trim();
        if (!val) {
          state.hasPassword = false;
          state.passwordHash = null;
          state.passwordSalt = null;
        } else {
          const s = crypto.getRandomValues(new Uint8Array(16));
          const h = await hashPassword(val, s);
          state.hasPassword = true;
          state.passwordHash = u8ToB64(h);
          state.passwordSalt = u8ToB64(s);
        }
        saveState();
        if (mod.parentNode) mod.parentNode.removeChild(mod);
      } catch (_) {
        err.textContent = 'Gagal memproses kata sandi';
        sBtn.disabled = false;
      }
    });
    act.appendChild(sBtn);
    cd.append(act); mod.append(cd); document.body.appendChild(mod);
  }

  /* =========================================================================
     4. Resizable Left Chat Panel (#side) + Compact Mode + Zoom
     ========================================================================= */
  function getSidebarColumn() {
    const side = document.getElementById('side');
    if (!side) return null;
    // WhatsApp Web's resizable left column wrapper is typically #side's parentElement or ancestor inside .two
    let col = side.parentElement;
    if (col && col.parentElement && col.parentElement.classList.contains('two')) {
      return col;
    }
    // Walk up up to 3 levels to find the column container next to #main
    let cur = side;
    for (let i = 0; i < 4 && cur && cur.parentElement; i++) {
      const parent = cur.parentElement;
      if (parent.querySelector('#main') && cur !== parent && !cur.contains(parent.querySelector('#main'))) {
        return cur;
      }
      cur = parent;
    }
    return side.parentElement || side;
  }

  function getBgLayerColumns() {
    const col = getSidebarColumn();
    if (!col || !col.parentElement) return null;
    const two = col.parentElement;
    const bgLeft = two.querySelector('.xevlxbw');
    if (bgLeft && bgLeft !== col && bgLeft.nextElementSibling) {
      return { left: bgLeft, right: bgLeft.nextElementSibling };
    }
    return null;
  }

  function applyColFlexWidth(el, widthPx, minW, maxW) {
    if (!el) return;
    if (widthPx !== null && widthPx !== undefined) {
      el.style.setProperty('flex', `0 0 ${widthPx}px`, 'important');
      el.style.setProperty('width', `${widthPx}px`, 'important');
      el.style.setProperty('min-width', `${minW}px`, 'important');
      el.style.setProperty('max-width', `${maxW}px`, 'important');
    } else {
      el.style.removeProperty('flex');
      el.style.removeProperty('width');
      el.style.removeProperty('min-width');
      el.style.removeProperty('max-width');
    }
  }

  function applySidebarWidth(widthPx) {
    const isCompact = document.documentElement.hasAttribute(COMPACT_ATTR);
    const col = getSidebarColumn();
    if (!col) return;
    const bgCols = getBgLayerColumns();
    if (isCompact) {
      applyColFlexWidth(col, 84, 84, 84);
      col.style.setProperty('border-right', '1px solid rgba(255, 255, 255, 0.1)', 'important');
      if (bgCols) {
        applyColFlexWidth(bgCols.left, 84, 84, 84);
        bgCols.right.style.setProperty('border-left', 'none', 'important');
      }
      return;
    }
    const cssZoom = (document.documentElement && parseFloat(document.documentElement.style.zoom)) || 1;
    const maxAllowed = Math.max(700, Math.round((window.innerWidth / cssZoom) * 0.75));
    if (widthPx && widthPx >= 200 && widthPx <= maxAllowed) {
      applyColFlexWidth(col, widthPx, 200, maxAllowed);
      col.style.setProperty('border-right', '1px solid rgba(255, 255, 255, 0.1)', 'important');
      if (bgCols) {
        applyColFlexWidth(bgCols.left, widthPx, 200, maxAllowed);
        bgCols.right.style.setProperty('border-left', 'none', 'important');
      }
    } else {
      applyColFlexWidth(col, null, 0, 0);
      col.style.removeProperty('border-right');
      if (bgCols) {
        applyColFlexWidth(bgCols.left, null, 0, 0);
        bgCols.right.style.removeProperty('border-left');
      }
    }
  }

  function setupSidebarResizer() {
    const col = getSidebarColumn();
    if (!col) return;

    // Ensure saved width is applied ONLY if not already set (avoid periodic style recalc)
    if (!document.documentElement.hasAttribute(COMPACT_ATTR)) {
      const savedW = parseInt(localStorage.getItem(SIDEBAR_WIDTH_KEY), 10);
      if (!isNaN(savedW) && savedW >= 200 && col.style.width !== `${savedW}px`) {
        applySidebarWidth(savedW);
      }
    }

    if (document.getElementById('wl-sidebar-resizer')) return;
    const computedPos = window.getComputedStyle(col).position;
    if (computedPos === 'static') {
      col.style.position = 'relative';
    }

    const resizer = document.createElement('div');
    resizer.id = 'wl-sidebar-resizer';
    resizer.title = 'Seret untuk mengatur lebar daftar obrolan (klik dua kali untuk reset)';

    let isDragging = false;
    let startX = 0;
    let startW = 0;
    let dragZoom = 1;
    let lastDragW = 0;

    resizer.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      if (document.documentElement.hasAttribute(COMPACT_ATTR)) return;
      e.preventDefault();
      e.stopPropagation();
      isDragging = true;
      dragZoom = (document.documentElement && parseFloat(document.documentElement.style.zoom)) || 1;
      startX = e.clientX;
      startW = col.offsetWidth || Math.round(col.getBoundingClientRect().width / dragZoom);
      lastDragW = startW;
      resizer.classList.add('wl-dragging');
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
    });

    window.addEventListener('mousemove', (e) => {
      if (!isDragging) return;
      const dx = (e.clientX - startX) / dragZoom;
      const maxW = Math.max(700, Math.round((window.innerWidth / dragZoom) * 0.75));
      const newW = Math.max(200, Math.min(maxW, Math.round(startW + dx)));
      lastDragW = newW;
      applySidebarWidth(newW);
    });

    function finishDrag() {
      if (!isDragging) return;
      isDragging = false;
      resizer.classList.remove('wl-dragging');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      const finalW = lastDragW || Math.round(col.offsetWidth);
      if (finalW >= 200) {
        localStorage.setItem(SIDEBAR_WIDTH_KEY, String(finalW));
      }
    }

    window.addEventListener('mouseup', finishDrag);
    window.addEventListener('blur', finishDrag);

    resizer.addEventListener('dblclick', (e) => {
      e.preventDefault();
      e.stopPropagation();
      localStorage.removeItem(SIDEBAR_WIDTH_KEY);
      applySidebarWidth(null);
    });

    col.appendChild(resizer);
  }

  function toggleCompactChat() {
    const root = document.documentElement;
    const isCompact = root.hasAttribute(COMPACT_ATTR);
    if (isCompact) {
      root.removeAttribute(COMPACT_ATTR);
      const savedW = parseInt(localStorage.getItem(SIDEBAR_WIDTH_KEY), 10);
      applySidebarWidth(!isNaN(savedW) ? savedW : null);
    } else {
      root.setAttribute(COMPACT_ATTR, '');
      applySidebarWidth(84);
    }
  }
  window.waliteToggleCompactChat = toggleCompactChat;

  let updateCheckTimeout = null;
  function syncZoomDisplay(level) {
    currentZoom = Math.min(2.0, Math.max(0.5, Math.round(level * 100) / 100));
    localStorage.setItem(ZOOM_KEY, String(currentZoom));
    const lbl = document.getElementById('val-zoom');
    if (lbl) lbl.textContent = Math.round(currentZoom * 100) + '%';
    const slider = document.getElementById('wl-zoom-slider');
    if (slider) slider.value = String(Math.round(currentZoom * 100));
  }
  window.waliteSyncZoomDisplay = syncZoomDisplay;

  let currentZoom = parseFloat(localStorage.getItem(ZOOM_KEY)) || 1.0;
  function applyZoom(level) {
    currentZoom = Math.min(2.0, Math.max(0.5, Math.round(level * 100) / 100));
    localStorage.setItem(ZOOM_KEY, String(currentZoom));
    if (document.documentElement && document.documentElement.style.zoom) {
      document.documentElement.style.removeProperty('zoom');
    }
    if (typeof window.dispatchWaliteAction === 'function') {
      window.dispatchWaliteAction('set-zoom', { level: String(currentZoom) });
    } else if (document.documentElement) {
      document.documentElement.style.zoom = String(currentZoom);
    }
    const lbl = document.getElementById('val-zoom');
    if (lbl) lbl.textContent = Math.round(currentZoom * 100) + '%';
    const slider = document.getElementById('wl-zoom-slider');
    if (slider) slider.value = String(Math.round(currentZoom * 100));
  }

  /* =========================================================================
     5. In-App PDF Viewer Top Header Bar (Docks above Rust Child WebView `pdf_child`)
     ========================================================================= */
  window.waliteOpenInAppPdfHeader = function (fileName, filePath) {
    window.waliteCloseInAppPdfHeader(false);

    const bar = document.createElement('div');
    bar.id = 'walite-inapp-pdf-header';
    bar.style.cssText = `
      position: fixed; top: 0; left: 0; right: 0; height: 50px; z-index: 999999;
      background: #161717; border-bottom: 1px solid rgba(255, 255, 255, 0.08);
      display: flex; align-items: center; justify-content: space-between;
      padding: 0 16px; box-sizing: border-box; font-family: inherit;
    `;

    const left = document.createElement('div');
    left.style.cssText = 'display:flex; align-items:center; gap:10px; min-width:0; max-width:60%;';
    const titleEl = document.createElement('div');
    titleEl.style.cssText = 'font-size:14px; font-weight:500; color:#e9edef; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;';
    titleEl.textContent = fileName;
    titleEl.title = fileName;
    left.appendChild(titleEl);

    const right = document.createElement('div');
    right.style.cssText = 'display:flex; align-items:center; gap:8px; flex-shrink:0;';

    if (filePath) {
      const btnOpenApp = document.createElement('button');
      btnOpenApp.type = 'button';
      btnOpenApp.style.cssText = 'background:transparent; border:1px solid rgba(255,255,255,0.16); color:#e9edef; padding:6px 12px; border-radius:20px; font-size:12.5px; font-weight:500; cursor:pointer; display:flex; align-items:center; gap:6px;';
      btnOpenApp.textContent = 'Buka di App';
      btnOpenApp.onmouseenter = () => { btnOpenApp.style.background = 'rgba(255,255,255,0.08)'; };
      btnOpenApp.onmouseleave = () => { btnOpenApp.style.background = 'transparent'; };
      btnOpenApp.onclick = (e) => {
        e.stopPropagation();
        if (typeof window.dispatchWaliteAction === 'function') {
          window.dispatchWaliteAction('open-file', { path: filePath });
        }
      };
      right.appendChild(btnOpenApp);

      const btnSaveAs = document.createElement('button');
      btnSaveAs.type = 'button';
      btnSaveAs.style.cssText = 'background:transparent; border:1px solid rgba(255,255,255,0.16); color:#e9edef; padding:6px 12px; border-radius:20px; font-size:12.5px; font-weight:500; cursor:pointer; display:flex; align-items:center; gap:6px;';
      btnSaveAs.innerHTML = `<svg style="width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:2" viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg><span>Simpan Sebagai...</span>`;
      btnSaveAs.onmouseenter = () => { btnSaveAs.style.background = 'rgba(255,255,255,0.08)'; };
      btnSaveAs.onmouseleave = () => { btnSaveAs.style.background = 'transparent'; };
      btnSaveAs.onclick = (e) => {
        e.stopPropagation();
        if (typeof window.dispatchWaliteAction === 'function') {
          window.dispatchWaliteAction('save-as-copy', { path: filePath });
        }
      };
      right.appendChild(btnSaveAs);
    }

    const btnClose = document.createElement('button');
    btnClose.type = 'button';
    btnClose.title = 'Tutup (Esc)';
    btnClose.style.cssText = 'background:transparent; border:none; color:#aebac1; width:36px; height:36px; border-radius:50%; display:flex; align-items:center; justify-content:center; cursor:pointer; font-size:20px; line-height:1;';
    btnClose.innerHTML = `<svg style="width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:2.2" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
    btnClose.onmouseenter = () => { btnClose.style.background = 'rgba(255,255,255,0.08)'; btnClose.style.color = '#e9edef'; };
    btnClose.onmouseleave = () => { btnClose.style.background = 'transparent'; btnClose.style.color = '#aebac1'; };
    btnClose.onclick = () => window.waliteCloseInAppPdfHeader(true);
    right.appendChild(btnClose);

    bar.append(left, right);
    document.body.appendChild(bar);
  };

  window.waliteCloseInAppPdfHeader = function (notifyRust = true) {
    const bar = document.getElementById('walite-inapp-pdf-header');
    if (bar && bar.parentNode) bar.parentNode.removeChild(bar);
    if (notifyRust && typeof window.dispatchWaliteAction === 'function') {
      window.dispatchWaliteAction('close-pdf-viewer', {});
    }
  };

  /* =========================================================================
     6. WaLite Unified Settings Modal
     ========================================================================= */
  function showSettingsModal(initialTab = 'privacy') {
    const existing = document.getElementById('wl-settings-overlay');
    if (existing) { existing.remove(); return; }

    const overlay = document.createElement('div');
    overlay.id = 'wl-settings-overlay';
    overlay.style.cssText = `
      position: fixed; inset: 0; z-index: 999999;
      background: rgba(0, 0, 0, 0.72); backdrop-filter: blur(8px);
      display: flex; align-items: center; justify-content: center; font-family: inherit;
    `;
    overlay.onclick = (e) => { if (e.target === overlay) closeFn(); };

    const card = document.createElement('div');
    card.style.cssText = `
      width: 740px; max-width: 94vw; height: 530px; max-height: 90vh;
      background: #111b21; color: #e9edef;
      border-radius: 12px; box-shadow: 0 24px 64px rgba(0,0,0,0.75); border: 1px solid #222e35;
      display: flex; overflow: hidden;
    `;

    const tabs = [
      { id: 'privacy', label: 'Privasi & Kunci', icon: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>' },
      { id: 'appearance', label: 'Panel & Zoom', icon: '<rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><line x1="9" y1="3" x2="9" y2="21"/>' },
      { id: 'notifications', label: 'Notifikasi & PDF', icon: '<path d="M18 8A6 6 0 006 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 01-3.46 0"/>' },
      { id: 'about', label: 'Pintasan & Info', icon: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>' }
    ];

    let currentTabId = initialTab;

    const navCol = document.createElement('div');
    navCol.style.cssText = `
      width: 215px; background: #202c33; border-right: 1px solid #222e35; display: flex;
      flex-direction: column; padding: 14px 10px; gap: 4px; overflow-y: auto; flex-shrink: 0;
    `;
    const brandHeader = document.createElement('div');
    brandHeader.style.cssText = 'padding: 4px 10px 12px; display:flex; align-items:center; gap:8px; border-bottom:1px solid #2a3942; margin-bottom:8px;';
    brandHeader.innerHTML = `
      <div style="width:26px; height:26px; border-radius:50%; background:#00a884; display:flex; align-items:center; justify-content:center;">
        <svg style="width:15px;height:15px;fill:none;stroke:#111b21;stroke-width:2.5" viewBox="0 0 24 24">
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
        </svg>
      </div>
      <div>
        <div style="font-size:14px; font-weight:700; color:#e9edef;">WaLite</div>
        <div style="font-size:10px; color:#8696a0;">Pengaturan Privasi & Desktop</div>
      </div>
    `;
    navCol.appendChild(brandHeader);

    const contentCol = document.createElement('div');
    contentCol.style.cssText = 'flex: 1; display: flex; flex-direction: column; min-width: 0; background: #111b21;';

    const header = document.createElement('div');
    header.style.cssText = 'display:flex; justify-content:space-between; align-items:center; padding:16px 24px; border-bottom:1px solid #222e35;';
    header.innerHTML = `
      <span id="wl-settings-title" style="font-size:16px; font-weight:600; color:#e9edef;">Pengaturan</span>
      <button id="wl-settings-close" style="background:none; border:none; color:#8696a0; cursor:pointer; font-size:22px; line-height:1; padding:2px 6px; border-radius:4px;">&times;</button>
    `;
    contentCol.appendChild(header);

    const bodyArea = document.createElement('div');
    bodyArea.style.cssText = 'flex:1; padding:20px 24px; overflow-y:auto; display:flex; flex-direction:column; gap:16px;';
    contentCol.appendChild(bodyArea);

    card.appendChild(navCol);
    card.appendChild(contentCol);
    overlay.appendChild(card);
    document.body.appendChild(overlay);

    const closeBtn = card.querySelector('#wl-settings-close');
    function closeFn() { overlay.remove(); }
    closeBtn.onclick = closeFn;

    function createSettingRow(title, desc, controlHtml) {
      return `
        <div style="display:flex; justify-content:space-between; align-items:center; padding:10px 0; border-bottom:1px solid rgba(134,150,160,0.12);">
          <div style="padding-right:16px;">
            <div style="font-size:13px; font-weight:500; color:#e9edef;">${title}</div>
            ${desc ? `<div style="font-size:11.5px; color:#8696a0; margin-top:2px;">${desc}</div>` : ''}
          </div>
          <div>${controlHtml}</div>
        </div>
      `;
    }

    function createSwitchHtml(id, checked) {
      return `
        <label style="position:relative; display:inline-block; width:38px; height:20px;">
          <input type="checkbox" id="${id}" ${checked ? 'checked' : ''} style="opacity:0; width:0; height:0;">
          <span style="position:absolute; cursor:pointer; inset:0; background:${checked ? '#00a884' : '#374248'}; transition:.2s; border-radius:20px;">
            <span style="position:absolute; content:''; height:14px; width:14px; left:3px; bottom:3px; background:#fff; transition:.2s; border-radius:50%; transform:${checked ? 'translateX(18px)' : 'none'};"></span>
          </span>
        </label>
      `;
    }

    function syncSwitchVisual(inp, val) {
      const span = inp.nextElementSibling;
      if (span) {
        span.style.background = val ? '#00a884' : '#374248';
        const dot = span.firstElementChild;
        if (dot) dot.style.transform = val ? 'translateX(18px)' : 'none';
      }
    }

    function renderTab(tabId) {
      currentTabId = tabId;
      const tabDef = tabs.find(t => t.id === tabId) || tabs[0];
      card.querySelector('#wl-settings-title').textContent = tabDef.label;

      navCol.querySelectorAll('.wl-nav-btn').forEach(btn => {
        const isActive = btn.dataset.tab === tabId;
        btn.style.background = isActive ? '#2a3942' : 'transparent';
        btn.style.color = isActive ? '#00a884' : '#8696a0';
        btn.style.fontWeight = isActive ? '600' : '500';
      });

      if (tabId === 'privacy') {
        bodyArea.innerHTML = `
          <div style="background:#202c33; border:1px solid #2a3942; border-radius:10px; padding:12px 18px;">
            <div style="font-size:12px; font-weight:700; color:#00a884; text-transform:uppercase; margin-bottom:6px;">Saklar Utama Privasi</div>
            ${createSettingRow('Privasi Keseluruhan (Master Switch)', 'Aktifkan/matikan pengaburan visual seketika (Alt+Z)', createSwitchHtml('sw-overall', state.overall))}
          </div>

          <div style="background:#202c33; border:1px solid #2a3942; border-radius:10px; padding:12px 18px;">
            <div style="font-size:12px; font-weight:700; color:#00a884; text-transform:uppercase; margin-bottom:6px;">Elemen Pengaburan (Hover untuk melihat)</div>
            ${createSettingRow('Nama Kontak & Grup', 'Kaburkan nama di daftar obrolan & header', createSwitchHtml('sw-blurNames', state.blurNames))}
            ${createSettingRow('Foto Profil / Avatar', 'Kaburkan foto profil kontak & grup', createSwitchHtml('sw-blurAvatars', state.blurAvatars))}
            ${createSettingRow('Cuplikan Pesan Terakhir', 'Kaburkan pratinjau pesan di panel kiri', createSwitchHtml('sw-blurLastMsg', state.blurLastMsg))}
            ${createSettingRow('Seluruh Isi Pesan Obrolan', 'Kaburkan gelembung pesan di ruang chat', createSwitchHtml('sw-blurMessages', state.blurMessages))}
            ${createSettingRow('Pratinjau Media (Foto/Video/Dokumen)', 'Kaburkan gambar, video, stiker, dan berkas', createSwitchHtml('sw-blurMedia', state.blurMedia))}
            ${createSettingRow('Teks Kolom Pengetikan', 'Kaburkan teks yang sedang Anda ketik', createSwitchHtml('sw-blurInput', state.blurInput))}
          </div>

          <div style="background:#202c33; border:1px solid #2a3942; border-radius:10px; padding:12px 18px;">
            <div style="font-size:12px; font-weight:700; color:#00a884; text-transform:uppercase; margin-bottom:6px;">Kunci Layar Sandi (PBKDF2 SHA-256)</div>
            ${createSettingRow('Kunci Otomatis saat Idle', `Kunci otomatis setelah idle (${state.autoLockMinutes || 10} menit)`, createSwitchHtml('sw-autoLock', state.autoLock))}
            <div style="display:flex; justify-content:space-between; align-items:center; margin-top:10px;">
              <span style="font-size:12px; color:#8696a0;">Tekan Alt+X kapan saja untuk mengunci layar</span>
              <div style="display:flex; gap:8px;">
                <button id="btn-lock-now" style="background:#111b21; border:1px solid #2a3942; color:#e9edef; padding:6px 12px; border-radius:6px; font-size:12px; cursor:pointer;">Kunci Sekarang</button>
                <button id="btn-lock-pw" style="background:#00a884; border:none; color:#111b21; padding:6px 12px; border-radius:6px; font-size:12px; font-weight:600; cursor:pointer;">Atur Sandi</button>
              </div>
            </div>
          </div>
        `;

        ['overall', 'blurNames', 'blurAvatars', 'blurLastMsg', 'blurMessages', 'blurMedia', 'blurInput', 'autoLock'].forEach(key => {
          const inp = bodyArea.querySelector(`#sw-${key}`);
          if (inp) {
            inp.onchange = () => {
              state[key] = inp.checked;
              saveState();
              syncSwitchVisual(inp, inp.checked);
              updateHtmlClasses();
            };
          }
        });
        bodyArea.querySelector('#btn-lock-pw').onclick = () => showPasswordDialog();
        bodyArea.querySelector('#btn-lock-now').onclick = () => { closeFn(); triggerScreenLock(); };

      } else if (tabId === 'appearance') {
        const curZoom = Math.round(currentZoom * 100);
        bodyArea.innerHTML = `
          <div style="background:#202c33; border:1px solid #2a3942; border-radius:10px; padding:14px 18px;">
            <div style="font-size:12px; font-weight:700; color:#00a884; text-transform:uppercase; margin-bottom:6px;">Panel Daftar Chat Kiri (Resizable)</div>
            <p style="font-size:12px; color:#8696a0; margin:0 0 10px;">Seret garis batas kanan daftar chat untuk mengatur lebar panel kiri, atau klik dua kali untuk reset.</p>
            <div style="display:flex; justify-content:space-between; align-items:center; padding:8px 0; border-top:1px solid rgba(134,150,160,0.12);">
              <div>
                <div style="font-size:13px; font-weight:500; color:#e9edef;">Mode Ringkas (Compact Chat List)</div>
                <div style="font-size:11.5px; color:#8696a0; margin-top:2px;">Tampilkan daftar chat sebagai ikon avatar saja (Ctrl+Alt+C)</div>
              </div>
              <button id="btn-toggle-compact" style="background:#111b21; border:1px solid #2a3942; color:#00a884; padding:6px 12px; border-radius:6px; font-size:12px; font-weight:600; cursor:pointer;">Ubah Mode</button>
            </div>
            <div style="display:flex; justify-content:space-between; align-items:center; padding-top:8px;">
              <span style="font-size:12px; color:#8696a0;">Kembalikan lebar panel chat ke ukuran bawaan</span>
              <button id="btn-reset-width" style="background:#111b21; border:1px solid #2a3942; color:#e9edef; padding:6px 12px; border-radius:6px; font-size:12px; cursor:pointer;">Reset Lebar Panel</button>
            </div>
          </div>

          <div style="background:#202c33; border:1px solid #2a3942; border-radius:10px; padding:14px 18px;">
            <div style="font-size:12px; font-weight:700; color:#00a884; text-transform:uppercase; margin-bottom:6px;">Animasi & Performa</div>
            ${createSettingRow('Kurangi Animasi (Reduced Motion)', 'Matikan transisi berat agar scroll & hover sangat ringan', createSwitchHtml('sw-reducedMotion', state.reducedMotion !== false))}
          </div>

          <div style="background:#202c33; border:1px solid #2a3942; border-radius:10px; padding:14px 18px;">
            <div style="font-size:12px; font-weight:700; color:#00a884; text-transform:uppercase; margin-bottom:6px;">Ukuran Tampilan (Zoom)</div>
            <div style="display:flex; flex-direction:column; gap:10px; padding:4px 0;">
              <div style="display:flex; justify-content:space-between; align-items:center;">
                <span style="font-size:13px; color:#e9edef;">Skala Tampilan WhatsApp Web</span>
                <span style="font-size:15px; font-weight:700; color:#00a884;" id="val-zoom">${curZoom}%</span>
              </div>
              <div style="display:flex; align-items:center; gap:10px;">
                <button id="btn-zm-out" style="background:#111b21; border:1px solid #2a3942; color:#e9edef; width:34px; height:34px; border-radius:6px; font-size:16px; font-weight:bold; cursor:pointer;">-</button>
                <input type="range" id="wl-zoom-slider" min="50" max="200" step="5" value="${curZoom}" style="flex:1; accent-color:#00a884; cursor:pointer;">
                <button id="btn-zm-in" style="background:#111b21; border:1px solid #2a3942; color:#e9edef; width:34px; height:34px; border-radius:6px; font-size:16px; font-weight:bold; cursor:pointer;">+</button>
                <button id="btn-zm-rst" style="background:#111b21; border:1px solid #2a3942; color:#e9edef; padding:6px 12px; height:34px; border-radius:6px; font-size:12px; cursor:pointer;">100%</button>
              </div>
            </div>
          </div>
        `;

        const redSw = bodyArea.querySelector('#sw-reducedMotion');
        redSw.onchange = (e) => {
          state.reducedMotion = e.target.checked;
          saveState();
          syncSwitchVisual(e.target, e.target.checked);
          updateHtmlClasses();
        };
        bodyArea.querySelector('#btn-toggle-compact').onclick = toggleCompactChat;
        bodyArea.querySelector('#btn-reset-width').onclick = () => {
          localStorage.removeItem(SIDEBAR_WIDTH_KEY);
          document.documentElement.removeAttribute(COMPACT_ATTR);
          applySidebarWidth(null);
        };
        bodyArea.querySelector('#btn-zm-out').onclick = () => applyZoom(currentZoom - 0.05);
        bodyArea.querySelector('#btn-zm-in').onclick = () => applyZoom(currentZoom + 0.05);
        bodyArea.querySelector('#btn-zm-rst').onclick = () => applyZoom(1.0);
        bodyArea.querySelector('#wl-zoom-slider').oninput = (e) => applyZoom(parseInt(e.target.value, 10) / 100);

      } else if (tabId === 'notifications') {
        const isLinuxEnv = window.__WALITE_PLATFORM__ === 'linux' || /Linux|X11/i.test((navigator && navigator.userAgent) || '');
        const notifHdr = isLinuxEnv ? 'Notifikasi Desktop Linux (D-Bus)' : 'Notifikasi Windows Action Center';
        const notifQrDesc = isLinuxEnv
          ? 'Ketik dan kirim balasan langsung dari notifikasi desktop Linux'
          : 'Ketik dan kirim balasan langsung dari kartu notifikasi Windows';
        const sysHdr = isLinuxEnv ? 'Dokumen PDF & Sistem Linux' : 'Dokumen PDF & Sistem Windows';
        const autoStartTitle = isLinuxEnv ? 'Jalankan Saat Linux Menyala' : 'Jalankan Saat Windows Menyala';
        bodyArea.innerHTML = `
          <div style="background:#202c33; border:1px solid #2a3942; border-radius:10px; padding:14px 18px;">
            <div style="font-size:12px; font-weight:700; color:#00a884; text-transform:uppercase; margin-bottom:6px;">${notifHdr}</div>
            ${createSettingRow('Balas Cepat Notifikasi (Quick Reply)', notifQrDesc, createSwitchHtml('sw-quickReply', state.quickReply !== false))}
            ${createSettingRow('Nama Kontak', 'Tampilkan nama pengirim di kartu notifikasi', createSwitchHtml('sw-notifName', state.notifShowName !== false))}
            ${createSettingRow('Pratinjau Pesan', 'Tampilkan isi pesan teks di kartu notifikasi', createSwitchHtml('sw-notifMsg', state.notifShowPreview !== false))}
          </div>

          <div style="background:#202c33; border:1px solid #2a3942; border-radius:10px; padding:14px 18px;">
            <div style="font-size:12px; font-weight:700; color:#00a884; text-transform:uppercase; margin-bottom:6px;">${sysHdr}</div>
            ${createSettingRow('Penampil PDF In-App WaLite', 'Buka PDF langsung di dalam jendela WaLite (tanpa membuka aplikasi luar)', createSwitchHtml('sw-openInAppPdf', state.openInAppPdf === true))}
            ${createSettingRow('Tanya Lokasi Simpan (Save As)', 'Pilih folder penyimpanan setiap kali mengunduh berkas biasa (non-PDF)', createSwitchHtml('sw-saveAs', state.saveAs === true))}
            ${createSettingRow('Notifikasi Unduhan Selesai', 'Tampilkan notifikasi dengan opsi buka berkas & folder', createSwitchHtml('sw-dlNotif', state.downloadNotif !== false))}
            ${createSettingRow('Pembaruan Otomatis (Auto-Update)', 'Periksa & pasang pembaruan WaLite otomatis saat rilis baru tersedia', createSwitchHtml('sw-autoUpdate', state.autoUpdate !== false))}
            ${createSettingRow(autoStartTitle, 'Buka WaLite otomatis saat komputer dinyalakan', createSwitchHtml('sw-autoStart', state.autoStart === true))}
          </div>
        `;

        const bindSwitch = (id, key, rustKey) => {
          const inp = bodyArea.querySelector(id);
          if (inp) {
            inp.onchange = (e) => {
              state[key] = e.target.checked;
              saveState();
              syncSwitchVisual(e.target, e.target.checked);
              if (rustKey) sendSettingToRust(rustKey, e.target.checked);
            };
          }
        };
        bindSwitch('#sw-quickReply', 'quickReply', 'quickReply');
        bindSwitch('#sw-notifName', 'notifShowName', null);
        bindSwitch('#sw-notifMsg', 'notifShowPreview', null);
        bindSwitch('#sw-openInAppPdf', 'openInAppPdf', 'openInAppPdf');
        bindSwitch('#sw-saveAs', 'saveAs', 'saveAs');
        bindSwitch('#sw-dlNotif', 'downloadNotif', 'downloadNotif');
        bindSwitch('#sw-autoUpdate', 'autoUpdate', 'autoUpdate');
        bindSwitch('#sw-autoStart', 'autoStart', 'autoStart');

      } else if (tabId === 'about') {
        const isLinuxEnv = window.__WALITE_PLATFORM__ === 'linux' || /Linux|X11/i.test((navigator && navigator.userAgent) || '');
        const appVer = window.__WALITE_VERSION__ || '0.2.0';
        const subtitle = isLinuxEnv ? 'Lightweight Native Linux WhatsApp Wrapper' : 'Lightweight Native Windows WhatsApp Wrapper';
        const engineDesc = window.__WALITE_ENGINE__ === 'qtwebengine'
          ? 'Python + PyQt6 + Chromium (QtWebEngine) • Lisensi MIT'
          : (isLinuxEnv ? 'Rust + Tauri v2 + WebKitGTK Engine • Lisensi MIT' : 'Rust + Tauri v2 + Edge WebView2 Engine • Lisensi MIT');
        bodyArea.innerHTML = `
          <div style="background:#202c33; border:1px solid #2a3942; border-radius:10px; padding:18px; text-align:center;">
            <div style="font-size:17px; font-weight:700; color:#e9edef;">WaLite <span style="font-size:11px; color:#00a884; font-weight:600; vertical-align:middle;">v${appVer}</span></div>
            <div style="font-size:12px; color:#00a884; font-weight:600; margin-top:2px;">${subtitle}</div>
            <div style="font-size:11px; color:#8696a0; margin-top:4px;">${engineDesc}</div>
          </div>

          <div style="background:#202c33; border:1px solid #2a3942; border-radius:10px; padding:14px 18px;">
            <div style="font-size:12px; font-weight:700; color:#00a884; text-transform:uppercase; margin-bottom:6px;">Pembaruan Aplikasi</div>
            ${createSettingRow('Pembaruan Otomatis (Auto-Update)', 'Unduh & pasang otomatis saat versi terbaru rilis', createSwitchHtml('sw-about-autoUpdate', state.autoUpdate !== false))}
            <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; margin-top:10px;">
              <span id="wl-update-status" style="font-size:12px; color:#8696a0;">Versi terpasang: v${appVer}</span>
              <button id="btn-check-update" style="background:#00a884; border:none; color:#111b21; padding:6px 12px; border-radius:6px; font-size:12px; font-weight:600; cursor:pointer; flex-shrink:0;">Periksa Pembaruan</button>
            </div>
          </div>

          <div style="background:#202c33; border:1px solid #2a3942; border-radius:10px; padding:14px 18px;">
            <div style="font-size:12px; font-weight:700; color:#00a884; text-transform:uppercase; margin-bottom:8px;">Pintasan Keyboard</div>
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
              <div style="display:flex; justify-content:space-between; align-items:center; background:#111b21; padding:6px 10px; border-radius:6px; border:1px solid #222e35;">
                <span style="font-size:12px; color:#e9edef;">Buka Pengaturan</span>
                <span style="background:#202c33; border:1px solid #2a3942; padding:2px 6px; border-radius:4px; font-family:monospace; font-size:11px; color:#00a884;">Ctrl + H</span>
              </div>
              <div style="display:flex; justify-content:space-between; align-items:center; background:#111b21; padding:6px 10px; border-radius:6px; border:1px solid #222e35;">
                <span style="font-size:12px; color:#e9edef;">Privasi Master Switch</span>
                <span style="background:#202c33; border:1px solid #2a3942; padding:2px 6px; border-radius:4px; font-family:monospace; font-size:11px; color:#00a884;">Alt + Z</span>
              </div>
              <div style="display:flex; justify-content:space-between; align-items:center; background:#111b21; padding:6px 10px; border-radius:6px; border:1px solid #222e35;">
                <span style="font-size:12px; color:#e9edef;">Kunci Layar Sandi</span>
                <span style="background:#202c33; border:1px solid #2a3942; padding:2px 6px; border-radius:4px; font-family:monospace; font-size:11px; color:#00a884;">Alt + X</span>
              </div>
              <div style="display:flex; justify-content:space-between; align-items:center; background:#111b21; padding:6px 10px; border-radius:6px; border:1px solid #222e35;">
                <span style="font-size:12px; color:#e9edef;">Compact Chat List</span>
                <span style="background:#202c33; border:1px solid #2a3942; padding:2px 6px; border-radius:4px; font-family:monospace; font-size:11px; color:#00a884;">Ctrl + Alt + C</span>
              </div>
              <div style="display:flex; justify-content:space-between; align-items:center; background:#111b21; padding:6px 10px; border-radius:6px; border:1px solid #222e35;">
                <span style="font-size:12px; color:#e9edef;">Kunci Resmi WhatsApp</span>
                <span style="background:#202c33; border:1px solid #2a3942; padding:2px 6px; border-radius:4px; font-family:monospace; font-size:11px; color:#00a884;">Ctrl + Alt + L</span>
              </div>
              <div style="display:flex; justify-content:space-between; align-items:center; background:#111b21; padding:6px 10px; border-radius:6px; border:1px solid #222e35;">
                <span style="font-size:12px; color:#e9edef;">Zoom In / Out / Reset</span>
                <span style="background:#202c33; border:1px solid #2a3942; padding:2px 6px; border-radius:4px; font-family:monospace; font-size:11px; color:#00a884;">Ctrl + (+/- / 0)</span>
              </div>
            </div>
          </div>
        `;

        const aboutAutoSw = bodyArea.querySelector('#sw-about-autoUpdate');
        if (aboutAutoSw) {
          aboutAutoSw.onchange = (e) => {
            state.autoUpdate = e.target.checked;
            saveState();
            syncSwitchVisual(e.target, e.target.checked);
            sendSettingToRust('autoUpdate', e.target.checked);
          };
        }
        const chkBtn = bodyArea.querySelector('#btn-check-update');
        if (chkBtn) {
          chkBtn.onclick = () => {
            const stEl = document.getElementById('wl-update-status');
            if (stEl) { stEl.style.color = '#8696a0'; stEl.textContent = 'Memeriksa pembaruan...'; }
            chkBtn.disabled = true;
            chkBtn.style.opacity = '0.6';
            if (updateCheckTimeout) clearTimeout(updateCheckTimeout);
            updateCheckTimeout = setTimeout(() => {
              updateCheckTimeout = null;
              const b = document.getElementById('btn-check-update');
              if (b) { b.disabled = false; b.style.opacity = '1'; }
              const s = document.getElementById('wl-update-status');
              if (s && s.textContent === 'Memeriksa pembaruan...') {
                s.style.color = '#f15c6d';
                s.textContent = 'Waktu tunggu habis. Coba lagi atau cek GitHub Releases.';
              }
            }, 16000);
            if (typeof window.dispatchWaliteAction === 'function') {
              window.dispatchWaliteAction('check-update', { manual: 'true' });
            }
          };
        }
      }
    }

    tabs.forEach(tab => {
      const btn = document.createElement('div');
      btn.className = 'wl-nav-btn';
      btn.dataset.tab = tab.id;
      btn.style.cssText = 'display:flex; align-items:center; gap:10px; padding:10px 12px; border-radius:8px; font-size:12.5px; font-weight:500; color:#8696a0; cursor:pointer;';
      btn.innerHTML = `<svg style="width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:2;flex-shrink:0;" viewBox="0 0 24 24">${tab.icon}</svg><span>${tab.label}</span>`;
      btn.onclick = () => renderTab(tab.id);
      navCol.appendChild(btn);
    });

    renderTab(initialTab);
  }
  window.waliteOpenSettings = showSettingsModal;

  /* =========================================================================
     7. Header Settings Button (Clean integration inside #side header, NO floating corner button)
     ========================================================================= */
  function injectSettingsHeaderButton() {
    if (document.getElementById('wl-header-settings-btn')) return;
    const header = document.querySelector('#side header');
    if (!header) return;

    const actionsContainer = header.querySelector('div[role="toolbar"]') ||
                             header.querySelector('[data-testid*="header"]') ||
                             header.lastElementChild;
    if (!actionsContainer) return;

    const btn = document.createElement('div');
    btn.id = 'wl-header-settings-btn';
    btn.setAttribute('role', 'button');
    btn.setAttribute('tabindex', '0');
    btn.setAttribute('title', 'Pengaturan WaLite (Ctrl+H)');
    btn.style.cssText = `
      display: inline-flex; align-items: center; justify-content: center;
      width: 40px; height: 40px; border-radius: 50%; cursor: pointer;
      color: #aebac1; flex-shrink: 0;
    `;
    btn.innerHTML = `<svg style="width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:2.2;" viewBox="0 0 24 24"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>`;
    btn.onmouseenter = () => { btn.style.background = 'rgba(134, 150, 160, 0.15)'; btn.style.color = '#00a884'; };
    btn.onmouseleave = () => { btn.style.background = 'transparent'; btn.style.color = '#aebac1'; };
    btn.onclick = (e) => { e.stopPropagation(); showSettingsModal(); };

    if (actionsContainer.firstChild) actionsContainer.insertBefore(btn, actionsContainer.firstChild);
    else actionsContainer.appendChild(btn);
  }

  /* =========================================================================
     8. Global Keyboard Shortcuts
     ========================================================================= */
  let lastKeyTime = 0;
  function handleKeys(e) {
    const isCtrl = e.ctrlKey || e.metaKey;
    const code = e.code || '';
    const key = (e.key || '').toLowerCase();

    // Esc closes in-app PDF header/child, Download Popup, OR Settings Modal
    if (key === 'escape') {
      if (document.getElementById('walite-inapp-pdf-header')) {
        e.preventDefault();
        e.stopPropagation();
        window.waliteCloseInAppPdfHeader(true);
        return false;
      }
      const dlPopup = document.getElementById('walite-download-popup');
      if (dlPopup) {
        e.preventDefault();
        e.stopPropagation();
        dlPopup.remove();
        return false;
      }
      const updateOv = document.getElementById('wl-update-modal');
      if (updateOv) {
        e.preventDefault();
        e.stopPropagation();
        if (autoUpdateCountdownTimer) { clearInterval(autoUpdateCountdownTimer); autoUpdateCountdownTimer = null; }
        updateOv.remove();
        return false;
      }
      const settingsOv = document.getElementById('wl-settings-overlay');
      if (settingsOv) {
        e.preventDefault();
        e.stopPropagation();
        settingsOv.remove();
        return false;
      }
    }

    // Ctrl + H or Ctrl + Comma or Alt + S -> Settings
    if (
      (isCtrl && !e.altKey && !e.shiftKey && (code === 'KeyH' || key === 'h' || code === 'Comma' || key === ',')) ||
      (e.altKey && !isCtrl && (code === 'KeyS' || key === 's'))
    ) {
      e.preventDefault();
      e.stopPropagation();
      if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
      if (e.repeat) return false;
      showSettingsModal();
      return false;
    }

    // Ctrl + Alt + C -> Compact Chat List
    if (isCtrl && e.altKey && (code === 'KeyC' || key === 'c')) {
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return false;
      toggleCompactChat();
      return false;
    }

    // Zoom: Ctrl + Plus / Minus / 0
    if (isCtrl && !e.altKey) {
      if (key === '=' || key === '+') { e.preventDefault(); applyZoom(currentZoom + 0.1); return false; }
      if (key === '-' || key === '_') { e.preventDefault(); applyZoom(currentZoom - 0.1); return false; }
      if (key === '0') { e.preventDefault(); applyZoom(1.0); return false; }
    }

    // Alt + Z (Privacy toggle) / Alt + X (Lock Screen)
    if (e.altKey && !isCtrl) {
      if (code === 'KeyZ' || key === 'z') {
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return false;
        const now = Date.now();
        if (now - lastKeyTime < 150) return false;
        lastKeyTime = now;
        state.overall = !state.overall;
        updateHtmlClasses();
        saveState();
        return false;
      }
      if (code === 'KeyX' || key === 'x') {
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return false;
        const now = Date.now();
        if (now - lastKeyTime < 150) return false;
        lastKeyTime = now;
        triggerScreenLock();
        return false;
      }
    }
  }
  window.addEventListener('keydown', handleKeys, true);

  ['mousemove', 'keydown', 'mousedown', 'touchstart', 'wheel'].forEach((ev) => {
    window.addEventListener(ev, () => { lastActiveTimestamp = Date.now(); }, { passive: true });
  });
  setInterval(() => {
    if (state.autoLock && !isLocked) {
      const idleMs = Date.now() - lastActiveTimestamp;
      if (idleMs >= (state.autoLockMinutes || 10) * 60 * 1000) triggerScreenLock();
    }
  }, 15000);

  /* =========================================================================
     9. Update Checker & Auto-Update Modal
     ========================================================================= */
  let autoUpdateCountdownTimer = null;
  function showUpdateModal(res) {
    try {
      if (autoUpdateCountdownTimer) { clearInterval(autoUpdateCountdownTimer); autoUpdateCountdownTimer = null; }
      const prev = document.getElementById('wl-update-modal');
      if (prev && prev.parentNode) prev.parentNode.removeChild(prev);

      const overlay = el('div', 'wl-modal-overlay');
      overlay.id = 'wl-update-modal';
      const dismiss = () => {
        if (autoUpdateCountdownTimer) { clearInterval(autoUpdateCountdownTimer); autoUpdateCountdownTimer = null; }
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      };

      const card = el('div', 'wl-modal-card');
      card.style.cssText = 'width:380px;max-width:92vw;padding:20px 22px;background:#202c33;color:#e9edef;border-radius:14px;border:1px solid #2a3942;box-shadow:0 20px 50px rgba(0,0,0,0.7);';

      const title = el('div', 'wl-modal-title', `Versi Terbaru ${res.latestVersion || ''} Telah Rilis!`);
      title.style.color = '#00a884';
      const sub = el('div', 'wl-modal-body', `Versi terpasang saat ini: v${res.currentVersion || '0.2.0'}. Perbarui sekarang untuk mendapatkan perbaikan bug & peningkatan performa.`);
      sub.style.marginBottom = '10px';

      card.append(title, sub);

      if (res.notes) {
        const notesBox = document.createElement('div');
        notesBox.style.cssText = 'max-height:110px;overflow-y:auto;background:#111b21;border:1px solid #2a3942;border-radius:8px;padding:8px 10px;font-size:11.5px;color:#aebac1;white-space:pre-wrap;margin-bottom:12px;line-height:1.45;';
        notesBox.textContent = res.notes;
        card.appendChild(notesBox);
      }

      const statusLine = document.createElement('div');
      statusLine.id = 'wl-update-modal-status';
      statusLine.style.cssText = 'font-size:12px;color:#8696a0;margin-bottom:12px;min-height:16px;';
      card.appendChild(statusLine);

      const actions = document.createElement('div');
      actions.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;';

      const btnLater = document.createElement('button');
      btnLater.className = 'wl-modal-btn wl-modal-btn-cancel';
      btnLater.textContent = 'Nanti';
      btnLater.onclick = () => {
        if (res && res.latestVersion) {
          state.dismissedUpdateVersion = res.latestVersion;
          saveState();
        }
        dismiss();
      };

      const btnDisableAuto = document.createElement('button');
      btnDisableAuto.className = 'wl-modal-btn wl-modal-btn-cancel';
      btnDisableAuto.textContent = 'Matikan Auto-Update';
      btnDisableAuto.onclick = () => {
        state.autoUpdate = false;
        saveState();
        sendSettingToRust('autoUpdate', false);
        dismiss();
      };

      const btnNow = document.createElement('button');
      btnNow.className = 'wl-modal-btn wl-modal-btn-primary';
      btnNow.textContent = 'Update Sekarang';

      const startInstall = () => {
        if (autoUpdateCountdownTimer) { clearInterval(autoUpdateCountdownTimer); autoUpdateCountdownTimer = null; }
        btnNow.disabled = true;
        btnLater.style.display = 'none';
        btnDisableAuto.style.display = 'none';
        statusLine.style.color = '#00a884';
        statusLine.textContent = 'Mengunduh pembaruan WaLite...';
        if (typeof window.dispatchWaliteAction === 'function') {
          window.dispatchWaliteAction('install-update', {
            url: res.downloadUrl || '',
            filename: res.assetName || '',
            htmlUrl: res.htmlUrl || ''
          });
        }
      };
      btnNow.onclick = startInstall;

      if (state.autoUpdate !== false && !res.manual && res.downloadUrl) {
        let secs = 3;
        statusLine.style.color = '#00a884';
        statusLine.textContent = `Memperbarui WaLite otomatis dalam ${secs} detik...`;
        autoUpdateCountdownTimer = setInterval(() => {
          secs--;
          if (secs <= 0) {
            startInstall();
          } else {
            statusLine.textContent = `Memperbarui WaLite otomatis dalam ${secs} detik...`;
          }
        }, 1000);
        actions.append(btnDisableAuto, btnLater, btnNow);
      } else {
        actions.append(btnLater, btnNow);
      }

      card.appendChild(actions);
      overlay.appendChild(card);
      document.body.appendChild(overlay);
    } catch (_) {}
  }

  window.__walite_on_update_result = function (res) {
    try {
      if (updateCheckTimeout) { clearTimeout(updateCheckTimeout); updateCheckTimeout = null; }
      const btn = document.getElementById('btn-check-update');
      if (btn) { btn.disabled = false; btn.style.opacity = '1'; }
      const stEl = document.getElementById('wl-update-status');
      if (!res || !res.ok) {
        if (stEl) { stEl.style.color = '#f15c6d'; stEl.textContent = (res && res.error) || 'Gagal memeriksa pembaruan.'; }
        return;
      }
      if (res.hasUpdate) {
        if (stEl) { stEl.style.color = '#00a884'; stEl.textContent = `Tersedia versi baru: ${res.latestVersion}`; }
        // Only show update popup when an actual newer version exists AND hasn't been dismissed for this version (unless checked manually)
        if (res.manual || state.dismissedUpdateVersion !== res.latestVersion) {
          showUpdateModal(res);
        }
      } else {
        if (state.dismissedUpdateVersion) {
          state.dismissedUpdateVersion = null;
          saveState();
        }
        if (stEl) { stEl.style.color = '#00a884'; stEl.textContent = `Sudah versi terbaru (v${res.currentVersion || window.__WALITE_VERSION__ || '0.2.2'})`; }
      }
    } catch (_) {}
  };

  window.__walite_on_update_status = function (status, msg) {
    const st = document.getElementById('wl-update-modal-status');
    if (st) {
      st.style.color = status === 'error' ? '#f15c6d' : '#00a884';
      st.textContent = msg || '';
    }
  };

  /* =========================================================================
     10. Bootstrap & Sync
     ========================================================================= */
  function init() {
    applyStyles();
    updateHtmlClasses();
    if (currentZoom !== 1.0) applyZoom(currentZoom);
    setupSidebarResizer();
    injectSettingsHeaderButton();

    setTimeout(() => {
      sendSettingToRust('downloadNotif', state.downloadNotif !== false);
      sendSettingToRust('openInAppPdf', state.openInAppPdf === true);
      sendSettingToRust('quickReply', state.quickReply !== false);
      sendSettingToRust('saveAs', state.saveAs === true);
      sendSettingToRust('autoUpdate', state.autoUpdate !== false);
    }, 500);

    if (state.autoUpdate !== false) {
      setTimeout(() => {
        if (state.autoUpdate !== false && typeof window.dispatchWaliteAction === 'function') {
          window.dispatchWaliteAction('check-update', { manual: 'false' });
        }
      }, 5000);
    }

    setInterval(() => {
      if (!document.getElementById('walite-privacy-css')) applyStyles();
      setupSidebarResizer();
      injectSettingsHeaderButton();
    }, 2500);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
