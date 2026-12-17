/* WaLite Native Desktop Bridge (Modeled on Official WhatsApp Desktop for Windows) */
(function () {
  'use strict';
  if (window.__WALITE_DM_INITIALIZED__) return;
  window.__WALITE_DM_INITIALIZED__ = true;

  // Linux WebKitGTK blob media buffer patch (skip on Chromium / QtWebEngine)
  (function initWebKitBlobMediaPatch() {
    try {
      if (window.__WALITE_ENGINE__ === 'qtwebengine') return;
      var ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
      if (/QtWebEngine/i.test(ua)) return;
      var isLinux = typeof navigator !== 'undefined' && (/Linux|X11/i.test(ua) || /Linux/i.test(navigator.platform || ''));
      if (!isLinux) return;
      var MP = HTMLMediaElement.prototype;
      var src = Object.getOwnPropertyDescriptor(MP, "src");
      var pre = Object.getOwnPropertyDescriptor(MP, "preload");
      var rs = Object.getOwnPropertyDescriptor(MP, "readyState");
      if (!src || !pre || !rs || !src.set || !pre.set || !rs.get) return;
      var setAttr = Element.prototype.setAttribute;
      var isBlob = function (u) { return typeof u === "string" && u.slice(0, 5) === "blob:"; };

      var PARK = "position:fixed;left:0;top:0;width:64px;height:36px;overflow:hidden;opacity:0.004;pointer-events:none;z-index:2147483646";
      function park(el) {
        if (!(el instanceof HTMLVideoElement) || el.isConnected || el.parentNode || !document.body) return;
        var box = document.createElement("div");
        setAttr.call(box, "data-walite", "video-park");
        setAttr.call(box, "aria-hidden", "true");
        box.style.cssText = PARK;
        box.appendChild(el);
        document.body.appendChild(box);
        var observer = null, finished = false;
        var release = function () {
          if (finished) return;
          if (box.firstChild === el && isBlob(src.get.call(el))) return;
          finished = true;
          el.removeEventListener("emptied", release, true);
          if (observer) observer.disconnect();
          if (box.firstChild === el) box.removeChild(el);
          if (box.parentNode) box.parentNode.removeChild(box);
        };
        el.addEventListener("emptied", release, true);
        if (typeof MutationObserver === "function") {
          observer = new MutationObserver(release);
          observer.observe(box, { childList: true });
        }
      }

      var armed = new WeakSet();
      var savedPreload = new WeakMap();
      function arm(el) {
        if (!savedPreload.has(el)) savedPreload.set(el, el.getAttribute("preload"));
        if (pre.get.call(el) !== "none") pre.set.call(el, "metadata");
        park(el);
        if (armed.has(el)) return;
        armed.add(el);
        var synthesized = false, real = false;
        el.addEventListener("emptied", function () { synthesized = false; real = false; }, true);
        el.addEventListener("canplaythrough", function (e) {
          if (!e.isTrusted) return;
          if (synthesized) { e.stopImmediatePropagation(); return; }
          real = true;
        }, true);
        el.addEventListener("canplay", function (e) {
          if (!e.isTrusted) return;
          setTimeout(function () {
            if (real || synthesized || !isBlob(src.get.call(el)) || rs.get.call(el) < 3) return;
            synthesized = true;
            el.dispatchEvent(new Event("canplaythrough"));
          }, 0);
        }, true);
      }
      function disarm(el) {
        if (!savedPreload.has(el)) return;
        var was = savedPreload.get(el);
        savedPreload.delete(el);
        if (was === null) el.removeAttribute("preload"); else setAttr.call(el, "preload", was);
      }
      Object.defineProperty(MP, "src", {
        configurable: true, enumerable: src.enumerable, get: src.get,
        set: function (v) {
          try { if (isBlob(String(v))) arm(this); else disarm(this); } catch (e) {}
          return src.set.call(this, v);
        },
      });
      Object.defineProperty(MP, "preload", {
        configurable: true, enumerable: pre.enumerable, get: pre.get,
        set: function (v) {
          try {
            if (isBlob(src.get.call(this))) {
              savedPreload.set(this, String(v));
              if (String(v).toLowerCase() !== "none") v = "metadata";
            }
          } catch (e) {}
          return pre.set.call(this, v);
        },
      });
      Object.defineProperty(MP, "readyState", {
        configurable: true, enumerable: rs.enumerable,
        get: function () {
          var v = rs.get.call(this);
          try { if (v === 3 && armed.has(this) && isBlob(src.get.call(this))) return 4; } catch (e) {}
          return v;
        },
      });

      var videoUrls = new Map(), MAX_URLS = 512;
      var createURL = URL.createObjectURL, revokeURL = URL.revokeObjectURL;
      URL.createObjectURL = function (blob) {
        var url = createURL.apply(this, arguments);
        try {
          if (blob && /^video\//i.test(blob.type || "")) {
            if (videoUrls.size >= MAX_URLS) videoUrls.delete(videoUrls.keys().next().value);
            videoUrls.set(url, true);
          }
        } catch (e) {}
        return url;
      };
      URL.revokeObjectURL = function (url) {
        try { videoUrls.delete(url); } catch (e) {}
        if (typeof url === 'string' && url.startsWith('blob:')) {
          setTimeout(function () {
            try { revokeURL.call(URL, url); } catch (_) {}
          }, 300000);
          return;
        }
        return revokeURL.apply(this, arguments);
      };
      if (window.webkitURL && window.webkitURL.revokeObjectURL) {
        window.webkitURL.revokeObjectURL = URL.revokeObjectURL;
      }
      var NOT_AN_IMAGE = "data:image/png;base64,AAAA";
      var IP = HTMLImageElement.prototype;
      var isrc = Object.getOwnPropertyDescriptor(IP, "src");
      var refused = new WeakMap();
      if (isrc && isrc.set) {
        Object.defineProperty(IP, "src", {
          configurable: true, enumerable: isrc.enumerable,
          get: function () { return refused.has(this) ? refused.get(this) : isrc.get.call(this); },
          set: function (v) {
            try {
              if (videoUrls.has(String(v))) {
                refused.set(this, String(v));
                return isrc.set.call(this, NOT_AN_IMAGE);
              }
              refused.delete(this);
            } catch (e) {}
            return isrc.set.call(this, v);
          },
        });
      }

      Element.prototype.setAttribute = function (name, value) {
        try {
          var n = String(name).toLowerCase();
          if (this instanceof HTMLMediaElement) {
            if (n === "src") { if (isBlob(String(value))) arm(this); else disarm(this); }
            else if (n === "preload" && isBlob(src.get.call(this))) {
              savedPreload.set(this, String(value));
              if (String(value).toLowerCase() !== "none") value = "metadata";
            }
          } else if (this instanceof HTMLImageElement && n === "src" && videoUrls.has(String(value))) {
            refused.set(this, String(value));
            return setAttr.call(this, name, NOT_AN_IMAGE);
          }
        } catch (e) {}
        return setAttr.apply(this, arguments);
      };
    } catch (e) {}
  })();

  function normalizeTitle(s) {
    return (s || '')
      .replace(/[\u200B-\u200D\uFE0E\uFE0F\uFEFF\u202A-\u202E\u2066-\u2069]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function stripEmojiText(s) {
    return normalizeTitle(s)
      .replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function dispatchWaliteAction(action, params) {
    params = params || {};
    const strParams = {};
    for (const k of Object.keys(params)) {
      if (params[k] !== undefined && params[k] !== null) {
        strParams[k] = String(params[k]);
      }
    }
    const fallbackNav = () => {
      try {
        const q = new URLSearchParams(strParams).toString();
        window.location.href = 'walite-action://' + action + (q ? ('?' + q) : '');
      } catch (_) {}
    };
    try {
      if (typeof window.__walite_native_dispatch === 'function') {
        window.__walite_native_dispatch(String(action), strParams);
        return;
      }
      if (window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function') {
        window.__TAURI_INTERNALS__.invoke('walite_action', { action: String(action), params: strParams }).catch(fallbackNav);
        return;
      }
      fallbackNav();
    } catch (e) {
      fallbackNav();
    }
  }
  window.dispatchWaliteAction = dispatchWaliteAction;

  // =========================================================================
  // 1. Clean UI Styles (Hide Upsell Banner + Fix Disappearing Mouse Cursor)
  // =========================================================================
  (function initCleanStyles() {
    function injectStyles() {
      if (document.getElementById('walite-clean-ui')) return;
      const style = document.createElement('style');
      style.id = 'walite-clean-ui';
      style.textContent = `
        /* Performance containment for virtual chat list */
        #pane-side :is(div[role="row"], [role="listitem"]) { cursor: pointer; contain: content; }

        /* Hide "Dapatkan WhatsApp untuk Windows" / "Get WhatsApp" upsell banner */
        #side a[href*="whatsapp.com/download"],
        #side a[href*="aka.ms"],
        #side a[href*="microsoft.com/store"],
        #pane-side div[role="row"]:has(a[href*="whatsapp.com/download"]),
        #pane-side div[role="row"]:has(a[href*="aka.ms"]),
        #pane-side div[role="row"]:has(span[data-icon="windows"]),
        #pane-side div[role="row"]:has(span[data-icon="microsoft"]),
        #pane-side [data-testid*="upsell"],
        #pane-side [data-testid*="banner"],
        #side [data-testid*="upsell"],
        #side [data-testid*="banner"] {
          display: none !important;
          height: 0 !important;
          max-height: 0 !important;
          margin: 0 !important;
          padding: 0 !important;
          overflow: hidden !important;
          pointer-events: none !important;
          visibility: hidden !important;
        }

        /* Enforce visible mouse pointer across WhatsApp Web & Chat (#main) */
        * { cursor: auto; }
        [style*="cursor: none"], [style*="cursor:none"] { cursor: default !important; }
        #main { cursor: default; }
        #main :is(button, a, [role="button"], [data-tab], [data-icon], [data-testid*="btn"], [data-testid*="menu"], [data-testid*="emoji"], [data-testid*="attach"], [data-testid*="audio-play"], [data-testid*="status"]) {
          cursor: pointer !important;
        }
        :is([contenteditable="true"], [role="textbox"], input, textarea, .selectable-text, .copyable-text) {
          cursor: text !important;
        }
        #pane-side { cursor: default; }
      `;
      (document.head || document.documentElement).appendChild(style);
    }

    if (document.head || document.documentElement) injectStyles();
    else document.addEventListener('DOMContentLoaded', injectStyles);
  })();

  function hideUpsellElement(target, side) {
    if (!target || target === side || target === document.body || target === document.documentElement) return;
    target.style.setProperty('display', 'none', 'important');
    target.style.setProperty('height', '0', 'important');
    target.style.setProperty('max-height', '0', 'important');
    target.style.setProperty('margin', '0', 'important');
    target.style.setProperty('padding', '0', 'important');
    target.style.setProperty('overflow', 'hidden', 'important');
    target.style.setProperty('pointer-events', 'none', 'important');
  }

  function removeDesktopUpsell() {
    const side = document.getElementById('side');
    if (!side) return;

    const linkSelectors = [
      'a[href*="whatsapp.com/download"]',
      'a[href*="aka.ms"]',
      'a[href*="microsoft.com/store"]',
      'span[data-icon="windows"]',
      'span[data-icon="microsoft"]',
      '[data-testid*="banner"]',
      '[data-testid*="upsell"]'
    ];
    side.querySelectorAll(linkSelectors.join(',')).forEach((el) => {
      if (el.closest('#main') || el.closest('[data-testid="qrcode"]')) return;
      const target = el.closest('[role="row"]') || el.closest('[role="listitem"]') || el.closest('div[style*="height"]') || el.parentElement;
      hideUpsellElement(target, side);
    });

    // Fast targeted check ONLY on interactive elements inside #side (~15 nodes) for "Dapatkan WhatsApp untuk Windows"
    side.querySelectorAll('button, [role="button"], a').forEach((el) => {
      if (el.closest('[role="row"]') && el.closest('#pane-side')) {
        const txt = (el.textContent || '').trim();
        if (txt.includes('Dapatkan WhatsApp') || txt.includes('Get WhatsApp')) {
          hideUpsellElement(el.closest('[role="row"]') || el.parentElement, side);
        }
        return;
      }
      const txt = (el.textContent || '').trim();
      if (txt === 'Dapatkan WhatsApp untuk Windows' || txt === 'Dapatkan WhatsApp' || txt === 'Get WhatsApp for Windows' || txt === 'Get WhatsApp' || txt.includes('Dapatkan WhatsApp untuk Windows')) {
        const container = el.parentElement && el.parentElement !== side ? el.parentElement : el;
        hideUpsellElement(container, side);
      }
    });
  }
  removeDesktopUpsell();
  setInterval(() => {
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(removeDesktopUpsell, { timeout: 2000 });
    } else {
      removeDesktopUpsell();
    }
  }, 3000);
  document.addEventListener('DOMContentLoaded', removeDesktopUpsell);

  // =========================================================================
  // 2. Notification Registry & Accurate Chat Opening / Quick Reply
  // =========================================================================
  let nextNotifId = 1;
  const notifRegistry = new Map();     // notifId -> { instance, cleanTitle, cleanTag }
  const tagToNotifId = new Map();      // cleanTag -> notifId
  const sentReplyKeys = new Set();     // prevent any double-send for same notif + text

  function readTextWithImgAlt(el) {
    if (!el) return '';
    let out = '';
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        out += node.nodeValue || '';
      } else if (node.nodeType === 1) {
        if (node.tagName === 'IMG') {
          out += node.getAttribute('alt') || '';
        } else if (node.tagName !== 'SVG') {
          for (const child of node.childNodes) walk(child);
        }
      }
    };
    walk(el);
    return out.trim();
  }

  function getActiveChatHeaderTitle() {
    const mainHeader = document.querySelector('#main header');
    if (!mainHeader) return '';
    const titleEl = mainHeader.querySelector('[data-testid="conversation-info-header-chat-title"], span[title], [dir="auto"]');
    if (!titleEl) return '';
    return (titleEl.getAttribute('title') || readTextWithImgAlt(titleEl) || titleEl.textContent || '').trim();
  }

  function getActiveWaChat() {
    try {
      if (typeof window.require === 'function') {
        const ccMod = window.require('WAWebChatCollection');
        const cc = ccMod && ccMod.ChatCollection;
        if (cc && typeof cc.getActive === 'function') {
          return cc.getActive() || null;
        }
      }
    } catch (_) {}
    return null;
  }

  function headerMatchesTarget(cleanTitle, chatId) {
    const activeChat = getActiveWaChat();
    if (activeChat) {
      if (chatId && activeChat.id && activeChat.id._serialized === chatId) {
        return true;
      }
      const actTitle = (activeChat.formattedTitle || activeChat.name || '').trim();
      if (actTitle && cleanTitle) {
        if (normalizeTitle(actTitle) === normalizeTitle(cleanTitle)) return true;
        const sa = stripEmojiText(actTitle);
        const st = stripEmojiText(cleanTitle);
        if (sa && st && sa === st) return true;
      }
    }
    if (!cleanTitle) return false;
    const hdr = getActiveChatHeaderTitle();
    if (!hdr) return false;
    if (normalizeTitle(hdr) === normalizeTitle(cleanTitle)) return true;
    const sh = stripEmojiText(hdr);
    const st = stripEmojiText(cleanTitle);
    return !!sh && !!st && sh === st;
  }

  function openChatExact(notifId, title, tag) {
    const cleanTitle = (title || '').trim();
    const cleanTag = (tag || '').trim();
    const normTarget = normalizeTitle(cleanTitle);

    // 0. If already viewing this exact chat, just focus compose box
    if (headerMatchesTarget(cleanTitle)) {
      const input = document.querySelector('#main footer [contenteditable="true"]');
      if (input) input.focus();
      return true;
    }

    // 1. WhatsApp Web's own Notification.onclick callback (true native React route by JID/msg!)
    let rec = notifId ? notifRegistry.get(String(notifId)) : null;
    if (!rec && cleanTag && tagToNotifId.has(cleanTag)) {
      rec = notifRegistry.get(tagToNotifId.get(cleanTag));
    }
    if (rec && rec.instance && typeof rec.instance.onclick === 'function') {
      try {
        rec.instance.onclick({ currentTarget: rec.instance, target: rec.instance, type: 'click' });
        return true;
      } catch (err) {
        console.warn('[WaLite] notif.onclick error:', err);
      }
    }

    // 1b. Direct WAWebCmd.Cmd.openChatBottom({ chat }) using ChatCollection (works even off-screen)
    try {
      if (typeof window.require === 'function') {
        const ccMod = window.require('WAWebChatCollection');
        const cmdMod = window.require('WAWebCmd');
        const cc = ccMod && ccMod.ChatCollection;
        const cmd = cmdMod && cmdMod.Cmd;
        if (cc && cmd && typeof cmd.openChatBottom === 'function') {
          let targetChat = null;
          if (cleanTag && (cleanTag.includes('@') || cleanTag.startsWith('wa_'))) {
            const jid = cleanTag.startsWith('wa_') ? cleanTag.slice(3) : cleanTag;
            targetChat = (typeof cc.get === 'function') ? cc.get(jid) : null;
          }
          if (!targetChat && normTarget && typeof cc.getModelsArray === 'function') {
            targetChat = cc.getModelsArray().find((c) => normalizeTitle(c.formattedTitle || c.name || '') === normTarget) || null;
          }
          if (targetChat) {
            cmd.openChatBottom({ chat: targetChat });
            return true;
          }
        }
      }
    } catch (_) {}

    // Close Settings/Profile drawer if open
    const backBtn = document.querySelector('header button[aria-label*="Back" i], header button[aria-label*="Kembali" i], span[data-icon="back"], span[data-icon="arrow-left"]')?.closest('button');
    if (backBtn && !backBtn.closest('#main')) {
      try { backBtn.click(); } catch (_) {}
    }

    // 2. STRICT exact match in #pane-side (NEVER loose .includes()!)
    if (normTarget) {
      const rows = document.querySelectorAll('#pane-side [role="row"], #pane-side [role="listitem"]');
      for (const r of rows) {
        const titleEl = r.querySelector('[data-testid="cell-frame-title"], span[title], ._ak8q, [dir="auto"]');
        const rowTitle = titleEl ? (titleEl.getAttribute('title') || titleEl.textContent || '').trim() : '';
        if (normalizeTitle(rowTitle) === normTarget) {
          const target = r.querySelector('div[role="gridcell"]') || r.querySelector('div[tabindex]') || titleEl || r;
          target.click();
          return true;
        }
      }
    }

    // 3. Fallback: Search in sidebar and match EXACT normalized title
    if (cleanTitle && cleanTitle !== 'WhatsApp') {
      const searchBox = document.querySelector(
        '#side div[contenteditable="true"], div[data-tab="3"], [data-testid*="search-input"], [aria-label*="Cari" i], [aria-label*="Search" i]'
      );
      if (searchBox) {
        searchBox.focus();
        document.execCommand('selectAll', false, null);
        document.execCommand('insertText', false, cleanTitle);
        searchBox.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: cleanTitle }));
        setTimeout(() => {
          const rows = document.querySelectorAll('#pane-side [role="row"], #pane-side [role="listitem"]');
          for (const r of rows) {
            const titleEl = r.querySelector('[data-testid="cell-frame-title"], span[title], ._ak8q, [dir="auto"]');
            const rowTitle = titleEl ? (titleEl.getAttribute('title') || titleEl.textContent || '').trim() : '';
            if (normalizeTitle(rowTitle) === normTarget) {
              const target = r.querySelector('div[role="gridcell"]') || r.querySelector('div[tabindex]') || titleEl || r;
              target.click();
              break;
            }
          }
          setTimeout(() => {
            const clearBtn = document.querySelector('#side button[aria-label*="Batal" i], #side button[aria-label*="Cancel" i], #side span[data-icon="x-alt"], #side span[data-icon="x"]')?.closest('button');
            if (clearBtn) clearBtn.click();
          }, 250);
        }, 350);
        return true;
      }
    }

    // 4. JID phone URL fallback
    if (cleanTag && cleanTag.includes('@c.us')) {
      const phone = cleanTag.split('@')[0].replace(/[^0-9]/g, '');
      if (phone.length >= 7) {
        const a = document.createElement('a');
        a.href = `https://web.whatsapp.com/send?phone=${phone}`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        return true;
      }
    }

    return false;
  }

  window.__walite_on_notif_click = function (notifId, title, tag) {
    return openChatExact(notifId, title, tag);
  };

  let isSendingInlineReply = false;
  window.__walite_send_inline_reply = function (notifId, title, tag, text) {
    const cleanText = (text || '').trim();
    const cleanTitle = (title || '').trim();
    if (!cleanText) return;

    const replyKey = `${notifId}::${cleanTitle}::${cleanText}`;
    if (sentReplyKeys.has(replyKey) || isSendingInlineReply) {
      return;
    }
    sentReplyKeys.add(replyKey);
    if (sentReplyKeys.size > 100) {
      sentReplyKeys.delete(sentReplyKeys.values().next().value);
    }
    isSendingInlineReply = true;

    // 1. Navigate to the exact contact
    openChatExact(notifId, cleanTitle, tag);

    // 2. STRICT VERIFICATION: Never type until #main header matches cleanTitle!
    let attempts = 0;
    const maxAttempts = 60; // 60 * 60ms = 3.6 seconds
    function waitUntilTargetChatAndSend() {
      attempts++;
      const matched = headerMatchesTarget(cleanTitle);
      const footer = document.querySelector('#main footer');
      const box = footer ? footer.querySelector('[contenteditable="true"], div[role="textbox"]') : null;

      if (!matched || !box) {
        if (attempts < maxAttempts) {
          setTimeout(waitUntilTargetChatAndSend, 60);
        } else {
          // Safe Abort: Do NOT send to wrong person! Clear lock & let user see chat
          isSendingInlineReply = false;
          console.warn('[WaLite] Quick Reply aborted safely: target chat header did not match:', cleanTitle);
        }
        return;
      }

      // Chat is verified 100% matched! Insert text ONCE
      setTimeout(() => {
        if (!headerMatchesTarget(cleanTitle)) {
          isSendingInlineReply = false;
          return;
        }
        box.focus();
        document.execCommand('selectAll', false, null);
        document.execCommand('insertText', false, cleanText);
        box.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: cleanText }));

        setTimeout(() => {
          const sendBtn =
            footer.querySelector('button[data-testid="send"]') ||
            footer.querySelector('button[aria-label*="Send" i]') ||
            footer.querySelector('button[aria-label*="Kirim" i]') ||
            footer.querySelector('span[data-icon="send"], span[data-icon="wds-ic-send-filled"]')?.closest('button, div[role="button"]');

          if (sendBtn && !sendBtn.disabled) {
            // SINGLE native click only (never dispatch duplicate click events!)
            sendBtn.click();
          } else {
            const enterDown = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true });
            box.dispatchEvent(enterDown);
          }
          setTimeout(() => { isSendingInlineReply = false; }, 500);
        }, 160);
      }, 100);
    }

    setTimeout(waitUntilTargetChatAndSend, 120);
  };

  // =========================================================================
  // 3. Incoming Call Handler (Voice, Video & Group Calls -> Jawab / Tolak)
  // =========================================================================
  const activeIncomingCallState = { active: false, callerNorm: '', at: 0 };

  function isCallEndOrMissedText(lowerBody, lowerTag) {
    return (
      lowerTag.includes('missed') ||
      lowerTag.includes('call_log') ||
      lowerTag.includes('call-end') ||
      lowerBody.includes('tak terjawab') ||
      lowerBody.includes('tidak terjawab') ||
      lowerBody.startsWith('missed') ||
      lowerBody.includes('missed ') ||
      lowerBody.includes('panggilan berakhir') ||
      lowerBody.includes('call ended') ||
      lowerBody.includes('ditolak') ||
      lowerBody.includes('declined')
    );
  }

  function startsWithCallPhrase(trimmed, phrase) {
    if (!trimmed.startsWith(phrase)) return false;
    const rest = trimmed.slice(phrase.length).trimStart();
    return (
      !rest ||
      rest.startsWith('...') ||
      rest.startsWith('…') ||
      rest.startsWith('masuk') ||
      rest.startsWith('dari ') ||
      rest.startsWith('from ') ||
      rest.startsWith('berlangsung') ||
      rest.startsWith('sedang') ||
      rest.startsWith('started') ||
      rest.startsWith('incoming') ||
      rest.startsWith('(') ||
      rest.startsWith('-') ||
      rest.startsWith('·') ||
      rest.startsWith('•')
    );
  }

  function detectIncomingCallLabel(title, body, tag, options) {
    const titleLower = (title || '').trim().toLowerCase();
    const bodyLower = (body || '').trim().toLowerCase();
    const tagLower = (tag || '').trim().toLowerCase();

    if (isCallEndOrMissedText(bodyLower, tagLower)) return null;

    const trimmedBody = bodyLower.replace(/^[^a-z0-9]+/i, '').trim();

    const tagIsCall =
      tagLower.includes('incoming-call') ||
      tagLower.includes('incoming_call') ||
      tagLower.includes('group-call') ||
      tagLower.includes('group_call') ||
      tagLower.includes('video-call') ||
      tagLower.includes('video_call') ||
      tagLower.includes('voice-call') ||
      tagLower.includes('voice_call') ||
      tagLower.includes('voip') ||
      tagLower.includes('ringing') ||
      tagLower.includes('call');

    let optionsIsCall = false;
    try {
      if (options && Array.isArray(options.actions) && options.actions.length > 0) {
        const actStr = options.actions.map((a) => `${a.action || ''} ${a.title || ''}`.toLowerCase()).join(' ');
        if (/(accept|answer|decline|reject|jawab|tolak|join|gabung)/i.test(actStr)) {
          optionsIsCall = true;
        }
      }
      if (!optionsIsCall && options && options.data && typeof options.data === 'object') {
        const dStr = JSON.stringify(options.data).toLowerCase();
        if (dStr.includes('call') || dStr.includes('voip')) optionsIsCall = true;
      }
    } catch (_) {}

    const explicitPhrase =
      bodyLower.includes('panggilan suara masuk') ||
      bodyLower.includes('panggilan video masuk') ||
      bodyLower.includes('panggilan grup masuk') ||
      bodyLower.includes('panggilan suara grup masuk') ||
      bodyLower.includes('panggilan video grup masuk') ||
      bodyLower.includes('panggilan grup suara masuk') ||
      bodyLower.includes('panggilan grup video masuk') ||
      bodyLower.includes('panggilan whatsapp masuk') ||
      bodyLower.includes('panggilan masuk') ||
      bodyLower.includes('mengundang anda ke panggilan') ||
      bodyLower.includes('mengundang anda untuk bergabung ke panggilan') ||
      bodyLower.includes('mengundang ke panggilan') ||
      bodyLower.includes('sedang menelepon') ||
      bodyLower.includes('menelepon anda') ||
      bodyLower.includes('incoming voice call') ||
      bodyLower.includes('incoming video call') ||
      bodyLower.includes('incoming group call') ||
      bodyLower.includes('incoming group voice call') ||
      bodyLower.includes('incoming group video call') ||
      bodyLower.includes('incoming whatsapp call') ||
      bodyLower.includes('incoming call') ||
      bodyLower.includes('invited you to a call') ||
      bodyLower.includes('invited you to a group call') ||
      bodyLower.includes('invited you to a video call') ||
      bodyLower.includes('invited you to a voice call') ||
      bodyLower.includes('invited you to a group video call') ||
      bodyLower.includes('invited you to a group voice call') ||
      bodyLower.includes('invited you to join a call') ||
      bodyLower.includes('invited you to join a group call') ||
      bodyLower.includes('is calling you') ||
      bodyLower.includes('is video calling');

    const shortPhrases = [
      'panggilan video grup',
      'panggilan suara grup',
      'panggilan grup video',
      'panggilan grup suara',
      'panggilan video',
      'panggilan suara',
      'panggilan grup',
      'panggilan whatsapp',
      'panggilan berlangsung',
      'panggilan grup berlangsung',
      'group video call',
      'group voice call',
      'group call',
      'video call',
      'voice call',
      'whatsapp video call',
      'whatsapp voice call',
      'whatsapp call',
      'ongoing group call'
    ];
    const shortLabelMatch =
      bodyLower.length <= 90 && shortPhrases.some((p) => startsWithCallPhrase(trimmedBody, p));

    if (!tagIsCall && !optionsIsCall && !explicitPhrase && !shortLabelMatch) {
      return null;
    }

    const isVideo =
      bodyLower.includes('video') ||
      tagLower.includes('video') ||
      titleLower.includes('panggilan video') ||
      titleLower.includes('video call');
    const isGroup =
      bodyLower.includes('grup') ||
      bodyLower.includes('group') ||
      tagLower.includes('group') ||
      tagLower.includes('grup') ||
      tagLower.includes('@g.us');

    if (isVideo && isGroup) return 'Panggilan Video Grup Masuk';
    if (!isVideo && isGroup) return 'Panggilan Suara Grup Masuk';
    if (isVideo && !isGroup) return 'Panggilan Video Masuk';
    if (bodyLower.includes('suara') || bodyLower.includes('voice')) return 'Panggilan Suara Masuk';
    return 'Panggilan WhatsApp Masuk';
  }

  function containerLooksLikeCallOverlay(ov) {
    if (!ov) return false;
    const txt = (ov.textContent || '').toLowerCase();
    const hasDecline = !!ov.querySelector(
      '[data-testid*="decline" i], [data-testid*="reject" i], [data-testid*="ignore" i], [data-testid*="call-end" i], ' +
      'span[data-icon*="decline" i], span[data-icon*="reject" i], span[data-icon*="call-end" i], span[data-icon="end-call"], ' +
      'button[aria-label*="tolak" i], button[aria-label*="decline" i], button[aria-label*="reject" i], button[aria-label*="abaikan" i], button[aria-label*="ignore" i]'
    );
    if (hasDecline) return true;
    return /panggilan|incoming.*call|video call|voice call|group call|berdering|ringing|mengundang/i.test(txt);
  }

  function findCallButton(type) {
    const isAccept = type === 'accept';
    const testIds = isAccept
      ? [
          'call-accept', 'call-answer', 'accept-call', 'answer-call',
          'incoming-call-accept', 'video-call-accept', 'call-accept-video',
          'call-accept-voice', 'group-call-accept', 'join-call', 'call-join'
        ]
      : [
          'call-decline', 'call-reject', 'decline-call', 'reject-call',
          'incoming-call-decline', 'call-ignore', 'ignore-call', 'call-dismiss'
        ];
    const icons = isAccept
      ? ['call-accept', 'call-answer', 'call-accept-video', 'call-accept-voice', 'wds-ic-call-filled', 'wds-ic-videocam-filled']
      : ['call-decline', 'call-reject', 'call-end', 'end-call', 'wds-ic-call-end', 'wds-ic-call-end-filled'];
    const labels = isAccept
      ? ['jawab', 'terima', 'accept', 'answer', 'gabung panggilan', 'join call', 'gabung', 'join']
      : ['tolak', 'decline', 'reject', 'abaikan', 'ignore', 'dismiss', 'akhiri', 'end call'];

    // 1. Explicit data-testid match
    for (const id of testIds) {
      const el = document.querySelector(`[data-testid*="${id}" i]`);
      if (el && !el.closest('#pane-side') && !el.closest('#main header') && !el.closest('#main footer')) {
        return el.closest('button, div[role="button"]') || el;
      }
    }

    // 2. Explicit incoming call icon match (never match normal chat header call icon!)
    for (const iconName of icons) {
      const spans = document.querySelectorAll(`span[data-icon="${iconName}"]`);
      for (const span of spans) {
        if (span.closest('#pane-side') || span.closest('#main header') || span.closest('#main footer') || span.closest('#main')) continue;
        const btn = span.closest('button, div[role="button"]');
        if (btn) return btn;
      }
    }

    // 3. Dialog / floating call overlay button search (covers video calls & group call "Gabung"/"Join" banners)
    const overlays = document.querySelectorAll('div[role="dialog"], div[data-animate-modal-popup="true"], #app > div > div');
    for (const ov of overlays) {
      if (ov.closest('#pane-side') || ov.id === 'main' || ov.id === 'side') continue;
      if (!containerLooksLikeCallOverlay(ov)) continue;
      if (isAccept) {
        const vidIcon = ov.querySelector('span[data-icon*="video" i], span[data-icon*="cam" i], span[data-icon*="call" i]:not([data-icon*="end" i]):not([data-icon*="decline" i])');
        if (vidIcon && !vidIcon.closest('#main') && !vidIcon.closest('#pane-side')) {
          const vBtn = vidIcon.closest('button, div[role="button"]');
          if (vBtn) return vBtn;
        }
      }
      const btns = ov.querySelectorAll('button, div[role="button"]');
      for (const btn of btns) {
        if (btn.closest('#main') || btn.closest('#pane-side')) continue;
        const aria = (btn.getAttribute('aria-label') || btn.textContent || '').trim().toLowerCase();
        if (!aria) continue;
        for (const lbl of labels) {
          if (aria === lbl || aria.includes(lbl)) {
            return btn;
          }
        }
      }
    }

    return null;
  }

  window.__walite_accept_call = function () {
    activeIncomingCallState.active = false;
    if (window.__walite_last_call_notif && typeof window.__walite_last_call_notif.onclick === 'function') {
      try {
        window.__walite_last_call_notif.onclick({
          currentTarget: window.__walite_last_call_notif,
          target: window.__walite_last_call_notif,
          type: 'click'
        });
      } catch (_) {}
    }

    let attempts = 0;
    function tryAccept() {
      attempts++;
      const btn = findCallButton('accept');
      if (btn) {
        btn.click();
        return;
      }
      if (attempts < 20) {
        setTimeout(tryAccept, 100);
      }
    }
    tryAccept();
    return true;
  };

  window.__walite_decline_call = function () {
    activeIncomingCallState.active = false;
    let attempts = 0;
    function tryDecline() {
      attempts++;
      const btn = findCallButton('decline');
      if (btn) {
        btn.click();
        return;
      }
      if (attempts < 20) {
        setTimeout(tryDecline, 100);
      }
    }
    tryDecline();
    return true;
  };

  // =========================================================================
  // 4. Native Notification Interceptor (Feeds WinRT Action Center)
  // =========================================================================
  const NativeBrowserNotification = (typeof window !== 'undefined' && window.Notification) ? window.Notification : null;
  const notifiedMessageTimes = new Map(); // sig -> timestamp (15s TTL)
  const recentNotifByTitle = new Map();   // normTitle -> timestamp
  let waNativeHookActive = false;
  let lastPointerDownAt = 0;
  try {
    window.addEventListener('pointerdown', () => { lastPointerDownAt = Date.now(); }, true);
  } catch (_) {}

  // Silently grant real WebView2 Notification permission for ServiceWorker context too
  try {
    if (NativeBrowserNotification && NativeBrowserNotification.permission === 'default' && typeof NativeBrowserNotification.requestPermission === 'function') {
      setTimeout(() => {
        try { NativeBrowserNotification.requestPermission().catch(() => {}); } catch (_) {}
      }, 1000);
    }
  } catch (_) {}

  window.__walite_mark_notified = function (title) {
    const nt = normalizeTitle(getCleanSenderTitleText(title));
    if (nt) recentNotifByTitle.set(nt, Date.now());
  };

  window.__walite_on_sw_notification = function (title, body, tag) {
    const cleanTitle = getCleanSenderTitleText(title);
    const cleanTag = (tag || cleanTitle).trim();
    const nid = 'sw_' + String(++nextNotifId);
    dispatchNotification(nid, title, body, cleanTag, null, 'sw');
  };

  function getCleanSenderTitleText(rawTitle) {
    let title = (rawTitle || '').trim();
    title = title.replace(/^\d+\s*(pesan yang belum dibaca|pesan belum dibaca|unread messages?|unread)\s*/i, '');
    title = title.replace(/\s*\d+\s*(pesan yang belum dibaca|pesan belum dibaca|unread messages?|unread)$/i, '');
    return title.trim();
  }

  const IGNORED_MESSAGES_REGEX = /^(pesan\s+(terkirim|telah\s+dibaca|dibaca)|sent|delivered|read|typing|mengetik|centang)/i;
  function isIgnoredSystemMessage(body) {
    if (!body) return true;
    const b = body.trim().toLowerCase();
    return (
      IGNORED_MESSAGES_REGEX.test(b) ||
      b === 'pesan telah dibaca' || b === 'pesan dibaca' || b === 'dibaca' ||
      b === 'read' || b === 'message read' ||
      b === 'pesan terkirim' || b === 'terkirim' || b === 'sent' || b === 'delivered'
    );
  }

  function dispatchNotification(notifId, title, body, tag, instance, source, options) {
    let cleanTitle = getCleanSenderTitleText(title);
    let cleanBody = (body || '').trim();
    const cleanTag = (tag || cleanTitle).trim();

    if (source !== 'wa_msg') {
      const callLabel = detectIncomingCallLabel(cleanTitle, cleanBody, cleanTag, options);
      if (callLabel) {
        if (instance) window.__walite_last_call_notif = instance;
        activeIncomingCallState.active = true;
        activeIncomingCallState.callerNorm = normalizeTitle(cleanTitle);
        activeIncomingCallState.at = Date.now();
        dispatchWaliteAction('incoming-call', {
          caller: cleanTitle || 'Kontak WhatsApp',
          callLabel: callLabel
        });
        return;
      }
      // Suppress secondary web/SW echo notifications for the exact caller while an incoming call is actively ringing
      if (
        activeIncomingCallState.active &&
        (Date.now() - activeIncomingCallState.at) < 35000 &&
        activeIncomingCallState.callerNorm &&
        normalizeTitle(cleanTitle) === activeIncomingCallState.callerNorm &&
        !isCallEndOrMissedText(cleanBody.toLowerCase(), cleanTag.toLowerCase())
      ) {
        return;
      }
    }

    // Active Chat Suppression (Modeled on WhatsApp Desktop NotificationsManager)
    const chatIdFromTag = cleanTag.startsWith('wa_') ? cleanTag.slice(3) : (cleanTag.includes('@') ? cleanTag : '');
    try {
      const windowActive = document.hasFocus() || (Date.now() - lastPointerDownAt) < 1500;
      if (windowActive && !document.hidden && headerMatchesTarget(cleanTitle, chatIdFromTag)) {
        return;
      }
    } catch (_) {}

    if (isIgnoredSystemMessage(cleanBody)) return;

    const rawTitle = cleanTitle;
    const normRaw = normalizeTitle(rawTitle);
    const now = Date.now();

    // When native MsgCollection hook is active, suppress secondary Web Notification / SW echoes for the same chat
    if (waNativeHookActive && (source === 'web_notif' || source === 'sw')) {
      const prevTitleTs = normRaw ? (recentNotifByTitle.get(normRaw) || 0) : 0;
      if ((now - prevTitleTs) < 15000) {
        return;
      }
      // Also suppress generic Web/SW summary notifications if MsgCollection is handling real messages
      if (/^(\d+\s*)?(pesan baru|new messages?)$/i.test(cleanBody)) {
        return;
      }
    }

    if (normRaw) recentNotifByTitle.set(normRaw, now);

    try {
      const saved = localStorage.getItem('wl:v1');
      if (saved) {
        const p = JSON.parse(saved);
        if (p) {
          if (p.notifShowName === false) cleanTitle = 'WhatsApp';
          if (p.notifShowPreview === false) cleanBody = 'Pesan baru';
        }
      }
    } catch (_) {}

    const sig = `${normRaw || rawTitle}:::${cleanBody}`;
    const prevTs = notifiedMessageTimes.get(sig);
    if (prevTs && (now - prevTs) < 15000) return;
    notifiedMessageTimes.set(sig, now);
    if (notifiedMessageTimes.size > 200) {
      for (const [k, ts] of notifiedMessageTimes) {
        if (now - ts > 20000) notifiedMessageTimes.delete(k);
      }
    }

    dispatchWaliteAction('notify', {
      notifId: String(notifId),
      title: cleanTitle,
      rawTitle: rawTitle,
      body: cleanBody,
      tag: cleanTag,
      source: source || ''
    });
  }

  try {
    if (typeof Notification !== 'undefined') {
      Object.defineProperty(Notification, 'permission', { get: () => 'granted', configurable: true });
      Notification.requestPermission = function (cb) {
        if (typeof cb === 'function') cb('granted');
        return Promise.resolve('granted');
      };
    }
    if (typeof navigator !== 'undefined' && navigator.permissions && navigator.permissions.query) {
      const origQuery = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = function (desc) {
        if (desc && desc.name === 'notifications') {
          return Promise.resolve({
            state: 'granted',
            name: 'notifications',
            onchange: null,
            addEventListener: function () {},
            removeEventListener: function () {},
            dispatchEvent: function () { return false; }
          });
        }
        return origQuery(desc);
      };
    }
  } catch (_) {}

  if (typeof window !== 'undefined') {
    function WaLiteNotification(title, options) {
      if (!(this instanceof WaLiteNotification)) {
        return new WaLiteNotification(title, options);
      }
      options = options || {};
      const notifId = String(++nextNotifId);
      const cleanTitle = getCleanSenderTitleText(title);
      const cleanTag = (options.tag || cleanTitle).trim();

      this.title = title;
      this.options = options;
      this.onclick = null;
      this.onclose = null;
      this.onerror = null;

      notifRegistry.set(notifId, { instance: this, cleanTitle, cleanTag });
      if (cleanTag) tagToNotifId.set(cleanTag, notifId);
      if (notifRegistry.size > 150) {
        const oldestKey = notifRegistry.keys().next().value;
        notifRegistry.delete(oldestKey);
      }

      this.close = function () {};
      this.addEventListener = function (type, fn) {
        if (type === 'click') this.onclick = fn;
        if (type === 'close') this.onclose = fn;
      };
      this.removeEventListener = function () {};

      // Dispatch on microtask so WhatsApp Web's synchronous `n.onclick = ...` assignment completes first!
      const self = this;
      queueMicrotask(() => {
        dispatchNotification(notifId, title, options.body, cleanTag, self, 'web_notif', options);
      });
    }

    if (NativeBrowserNotification) {
      WaLiteNotification.prototype = Object.create(NativeBrowserNotification.prototype);
      Object.assign(WaLiteNotification, NativeBrowserNotification);
    }
    Object.defineProperty(WaLiteNotification, 'permission', {
      get: () => 'granted',
      set: () => {},
      configurable: true,
      enumerable: true
    });
    WaLiteNotification.requestPermission = function (cb) {
      if (typeof cb === 'function') cb('granted');
      return Promise.resolve('granted');
    };
    window.Notification = WaLiteNotification;

    if (typeof ServiceWorkerRegistration !== 'undefined' && ServiceWorkerRegistration.prototype) {
      ServiceWorkerRegistration.prototype.showNotification = function (title, options) {
        try {
          options = options || {};
          const notifId = String(++nextNotifId);
          const cleanTitle = getCleanSenderTitleText(title);
          const cleanTag = (options.tag || cleanTitle).trim();
          notifRegistry.set(notifId, { instance: null, cleanTitle, cleanTag });
          if (cleanTag) tagToNotifId.set(cleanTag, notifId);
          dispatchNotification(notifId, title, options.body, cleanTag, null, 'sw', options);
        } catch (_) {}
        return Promise.resolve();
      };
    }
  }

  // =========================================================================
  // 5. Real-Time Taskbar Unread Badge, Message Observer & Incoming Call Detector
  // =========================================================================
  let lastReportedBadgeCount = -1;
  let appBadgeCount = -1;

  try {
    if (typeof navigator !== 'undefined') {
      navigator.setAppBadge = function (count) {
        const n = (typeof count === 'number' && !isNaN(count) && count >= 0) ? Math.floor(count) : 1;
        appBadgeCount = n;
        if (typeof window.__walite_sync_badge === 'function') window.__walite_sync_badge();
        return Promise.resolve();
      };
      navigator.clearAppBadge = function () {
        appBadgeCount = 0;
        if (typeof window.__walite_sync_badge === 'function') window.__walite_sync_badge();
        return Promise.resolve();
      };
    }
  } catch (_) {}

  (function initObservers() {
    const UNREAD_SELECTOR = '[data-testid="icon-unread-count"], [aria-label*="unread" i], [aria-label*="belum dibaca" i], [data-icon*="unread"], [data-testid*="unread"]';
    const prevUnreadByChat = new Map();
    const pendingDomNotifTimers = new Map();
    let baselineReady = false;
    let paneFirstSeenAt = 0;
    let paneObserverAttached = false;

    function getRowTitle(row) {
      const titleEl = row.querySelector('[data-testid="cell-frame-title"], span[title], ._ak8q, [dir="auto"]');
      return titleEl ? (titleEl.getAttribute('title') || titleEl.textContent || '').trim() : '';
    }

    function getRowUnreadCount(row) {
      const badge = row.querySelector(UNREAD_SELECTOR);
      if (!badge) return 0;
      const aria = (badge.getAttribute('aria-label') || '').trim();
      const txt = (badge.textContent || '').trim();
      const m = /(\d+)/.exec(txt) || /(\d+)/.exec(aria);
      return m ? Math.max(1, parseInt(m[1], 10)) : 1;
    }

    function extractCleanTextExcludingIcons(el) {
      if (!el) return '';
      try {
        const clone = el.cloneNode(true);
        clone.querySelectorAll('svg, title, [data-icon], [data-testid="icon-unread-count"], [data-testid*="unread"], [aria-hidden="true"], [role="img"]').forEach((n) => n.remove());
        return (clone.textContent || '').replace(/\s+/g, ' ').trim();
      } catch (_) {
        return '';
      }
    }

    function getRowSnippet(row) {
      const msgSpan = row.querySelector('[data-testid="last-msg-status"] ~ span, [data-testid*="last-msg"] span[dir="auto"], [data-testid*="last-msg"] span[dir="ltr"]');
      if (msgSpan) {
        const t = extractCleanTextExcludingIcons(msgSpan);
        if (t && !/^(wds-ic-|ic-)/.test(t)) return t;
      }
      const sec = row.querySelector('[data-testid*="last-msg"], [data-testid="cell-frame-secondary"], ._ak8k');
      if (sec) {
        const t = extractCleanTextExcludingIcons(sec);
        if (t && !/^(wds-ic-|ic-)/.test(t)) return t;
      }
      const spans = row.querySelectorAll('span[dir="ltr"], span[dir="auto"]');
      const title = getRowTitle(row);
      for (let i = spans.length - 1; i >= 0; i--) {
        if (spans[i].closest('svg, [data-icon], [data-testid="icon-unread-count"], [data-testid*="unread"]')) continue;
        const t = extractCleanTextExcludingIcons(spans[i]);
        if (t && t !== title && !/^(wds-ic-|ic-)/.test(t) && !/^\d{1,2}[:.]\d{2}$/.test(t) && !/^\d+$/.test(t)) {
          return t;
        }
      }
      return '';
    }

    function isSearchActive() {
      const searchBox = document.querySelector('#side div[contenteditable="true"], div[data-tab="3"], [data-testid*="search-input"]');
      if (searchBox && (searchBox.textContent || '').trim().length > 0) return true;
      return false;
    }

    function updateUnreadAndBadge() {
      try {
        let domUnreadChatCount = 0;
        const pane = document.getElementById('pane-side');
        const rows = pane ? pane.querySelectorAll('[role="row"], [role="listitem"]') : [];
        const now = Date.now();

        if (pane && !paneFirstSeenAt) {
          paneFirstSeenAt = now;
        }
        if (paneFirstSeenAt && !baselineReady && (now - paneFirstSeenAt) >= 2500) {
          baselineReady = true;
        }

        const searchOn = isSearchActive();
        for (const r of rows) {
          const unread = getRowUnreadCount(r);
          if (unread > 0) domUnreadChatCount += 1;

          // Only use DOM fallback notification when native MsgCollection hook is NOT attached!
          if (!waHooksAttached) {
            const rowTitle = getRowTitle(r);
            if (!rowTitle) continue;
            const normTitle = normalizeTitle(rowTitle);
            if (!normTitle) continue;

            const prev = prevUnreadByChat.get(normTitle);
            if (baselineReady && !searchOn && unread > 0 && (prev === undefined || unread > prev)) {
              const isMuted = !!r.querySelector('span[data-icon="muted"], [aria-label*="muted" i], [aria-label*="bisu" i]');
              const isActiveOpen = !document.hidden && headerMatchesTarget(rowTitle);
              if (!isMuted && !isActiveOpen) {
                const snippet = getRowSnippet(r) || 'Pesan baru';
                const lastNative = recentNotifByTitle.get(normTitle) || 0;
                if ((now - lastNative) > 15000 && !pendingDomNotifTimers.has(normTitle)) {
                  const tId = setTimeout(() => {
                    pendingDomNotifTimers.delete(normTitle);
                    if (waHooksAttached) return;
                    const latestNative = recentNotifByTitle.get(normTitle) || 0;
                    if ((Date.now() - latestNative) <= 15000) return;
                    if (!document.hidden && headerMatchesTarget(rowTitle)) return;
                    const nid = 'dom_' + String(++nextNotifId);
                    dispatchNotification(nid, rowTitle, snippet, 'dom_' + normTitle, null, 'dom');
                  }, 260);
                  pendingDomNotifTimers.set(normTitle, tId);
                }
              }
            }
            prevUnreadByChat.set(normTitle, unread);
          }
        }

        if (prevUnreadByChat.size > 400) {
          const excess = prevUnreadByChat.size - 300;
          let removed = 0;
          for (const k of prevUnreadByChat.keys()) {
            prevUnreadByChat.delete(k);
            if (++removed >= excess) break;
          }
        }

        // Prefer exact ChatCollection unread count across all chats (not just visible virtual DOM rows!)
        let nativeUnreadChats = -1;
        try {
          if (typeof window.require === 'function') {
            const ccMod = window.require('WAWebChatCollection');
            const cc = ccMod && ccMod.ChatCollection;
            if (cc && typeof cc.getModelsArray === 'function') {
              const models = cc.getModelsArray();
              let cnt = 0;
              for (const c of models) {
                if (c && c.unreadCount > 0 && !c.archive) cnt += 1;
              }
              nativeUnreadChats = cnt;
            }
          }
        } catch (_) {}

        let totalUnread = 0;
        if (nativeUnreadChats >= 0) {
          totalUnread = nativeUnreadChats;
        } else {
          // Check left nav Chats rail badge (covers scrolled-off unread chats!)
          let navUnreadCount = 0;
          const navBtns = document.querySelectorAll('header [aria-label*="unread" i], header [aria-label*="belum dibaca" i], nav [aria-label*="unread" i], nav [aria-label*="belum dibaca" i], [data-testid="chat-list-tab"]');
          for (const nb of navBtns) {
            const aria = (nb.getAttribute('aria-label') || '').trim();
            const m = /(\d+)/.exec(aria) || /(\d+)/.exec(nb.textContent || '');
            if (m) {
              navUnreadCount = Math.max(navUnreadCount, parseInt(m[1], 10) || 0);
            }
          }
          const titleMatch = /^\((\d+)\)/.exec(document.title || '');
          const titleCount = titleMatch ? (parseInt(titleMatch[1], 10) || 0) : 0;
          totalUnread = Math.max(domUnreadChatCount, navUnreadCount, titleCount);
          if (appBadgeCount >= 0) totalUnread = Math.max(totalUnread, appBadgeCount);
          if (totalUnread === 0 && domUnreadChatCount === 0) {
            const fallbackEls = document.querySelectorAll('#pane-side [data-testid="icon-unread-count"]');
            if (fallbackEls.length > 0) totalUnread = fallbackEls.length;
          }
        }

        if (totalUnread !== lastReportedBadgeCount) {
          lastReportedBadgeCount = totalUnread;
          dispatchWaliteAction('badge', { count: String(totalUnread) });
        }
      } catch (_) {}
    }
    window.__walite_sync_badge = updateUnreadAndBadge;

    // Instant native WhatsApp Web MsgCollection + ChatCollection hooks (0ms, zero DOM scraping!)
    const seenWaMsgIds = new Set();
    let waHooksAttached = false;
    function formatWaMsgBody(msg) {
      if (!msg) return '';
      const t = String(msg.type || '').toLowerCase();
      switch (t) {
        case 'chat':
        case 'extended_text':
          return (msg.body || '').trim();
        case 'image':
          return (msg.caption || '').trim() || '📷 Foto';
        case 'video':
        case 'gif':
          return (msg.caption || '').trim() || '🎥 Video';
        case 'ptt':
          return '🎤 Pesan suara';
        case 'audio':
          return '🎵 Audio';
        case 'document':
          return msg.filename ? ('📄 ' + msg.filename) : '📄 Dokumen';
        case 'sticker':
          return 'Stiker';
        case 'location':
          return '📍 Lokasi';
        case 'vcard':
        case 'multi_vcard':
          return '👤 Kontak';
        case 'poll_creation':
          return '📊 Polling' + (msg.pollName ? (': ' + msg.pollName) : '');
        case 'reaction':
          return msg.reactionText ? ('Bereaksi ' + msg.reactionText) : '';
        case 'gp2':
        case 'e2e_notification':
        case 'notification_template':
        case 'protocol':
        case 'revoked':
        case 'call_log':
        case 'call':
        case 'group_call_invite':
        case 'scheduled_call_creation':
        case 'ciphertext':
        case 'unknown':
          return '';
        default:
          return (msg.body || msg.caption || '').trim();
      }
    }

    function handleWaIncomingMsg(msg, cc) {
      try {
        if (!msg || !msg.id || msg.id.fromMe || !msg.isNewMsg) return;
        const remoteId = (msg.id.remote && msg.id.remote._serialized) || '';
        if (
          !remoteId ||
          remoteId === 'status@broadcast' ||
          remoteId.endsWith('@broadcast') ||
          remoteId.endsWith('@newsletter') ||
          msg.isStatusV3 ||
          !(remoteId.endsWith('@c.us') || remoteId.endsWith('@lid') || remoteId.endsWith('@g.us'))
        ) {
          return;
        }
        const msgId = msg.id._serialized || String(msg.id);
        if (!msgId || seenWaMsgIds.has(msgId)) return;

        // Ignore historical sync messages (> 120s old)
        const nowSec = Math.floor(Date.now() / 1000);
        if (msg.t && (nowSec - msg.t) > 120) return;

        if (msg.type === 'ciphertext') {
          if (!msg.__walite_decrypt_hooked && typeof msg.once === 'function') {
            msg.__walite_decrypt_hooked = true;
            msg.once('change:type change:body', () => handleWaIncomingMsg(msg, cc));
          }
          return;
        }

        const rawBody = formatWaMsgBody(msg);
        if (!rawBody) return;

        seenWaMsgIds.add(msgId);
        if (seenWaMsgIds.size > 500) {
          seenWaMsgIds.delete(seenWaMsgIds.values().next().value);
        }

        const chat = msg.chat || (cc && typeof cc.get === 'function' ? (cc.get(msg.id.remote) || cc.get(msg.from)) : null);
        if (!chat || chat.archive || chat.isNewsletter || chat.isBroadcast || chat.isStatus || (chat.mute && chat.mute.isMuted)) return;

        // Ignore message hydration when user opens/reads a chat (unreadCount === 0 and not brand-new in last 2s)
        if (chat.unreadCount === 0 && msg.t && (nowSec - msg.t) > 2) return;

        const chatTitle = (chat.formattedTitle || chat.name || msg.notifyName || '').trim();
        if (!chatTitle) return;

        const chatId = chat && chat.id ? chat.id._serialized : (msg.id.remote && msg.id.remote._serialized) || chatTitle;

        // Suppress when user is viewing or just clicked this exact chat
        try {
          const windowActive = document.hasFocus() || (Date.now() - lastPointerDownAt) < 1500;
          if (windowActive && !document.hidden && headerMatchesTarget(chatTitle, chatId)) {
            return;
          }
        } catch (_) {}

        let finalBody = rawBody;
        if (chat && chat.isGroup) {
          const sender = (
            (msg.senderObj && (msg.senderObj.formattedName || msg.senderObj.pushname || msg.senderObj.name)) ||
            msg.notifyName ||
            ''
          ).trim();
          if (sender && normalizeTitle(sender) !== normalizeTitle(chatTitle)) {
            finalBody = `${sender}: ${rawBody}`;
          }
        }

        const norm = normalizeTitle(chatTitle);
        if (norm && pendingDomNotifTimers.has(norm)) {
          clearTimeout(pendingDomNotifTimers.get(norm));
          pendingDomNotifTimers.delete(norm);
        }

        const nid = 'wa_' + String(++nextNotifId);
        dispatchNotification(nid, chatTitle, finalBody, 'wa_' + chatId, null, 'wa_msg');
        scheduleSync();
      } catch (_) {}
    }

    let waCallHooksAttached = false;
    function resolveCallCallerName(call, cc) {
      try {
        const jid = call.groupJid || call.peerJid || call.id;
        if (jid && cc && typeof cc.get === 'function') {
          const chat = cc.get(jid);
          if (chat) {
            const t = (chat.formattedTitle || chat.name || '').trim();
            if (t) return t;
          }
        }
        if (call.peerJid && typeof window.require === 'function') {
          const ctMod = window.require('WAWebContactCollection');
          const ctc = ctMod && ctMod.ContactCollection;
          if (ctc && typeof ctc.get === 'function') {
            const ct = ctc.get(call.peerJid);
            if (ct) {
              const t = (ct.formattedName || ct.name || ct.pushname || '').trim();
              if (t) return t;
            }
          }
        }
      } catch (_) {}
      return 'Kontak WhatsApp';
    }

    function handleWaCallEvent(call, cc, isRemoved) {
      try {
        if (!call) return;
        const st = String(call.state || call.callState || '').toUpperCase();
        if (isRemoved || /(END|REJECT|MISS|TIMEOUT|TERMINAT|REMOTE|CLOSE)/i.test(st)) {
          if (activeIncomingCallState.active) {
            activeIncomingCallState.active = false;
            activeIncomingCallState.callerNorm = '';
            dispatchWaliteAction('close-call-toast', {});
          }
          return;
        }
        if (/ACTIVE|CONNECTED|ACCEPT/i.test(st)) {
          activeIncomingCallState.active = false;
          dispatchWaliteAction('call-status', { active: 'true' });
          return;
        }
        const isOutgoing = Boolean(call.outgoing || call.isOutgoing);
        const isIncomingRing = !isOutgoing && (!st || /INCOMING|RING|OFFER/i.test(st));
        if (isIncomingRing) {
          const isVideo = Boolean(call.isVideo || call.video);
          const groupJidStr = call.groupJid ? String(call.groupJid._serialized || call.groupJid) : '';
          const peerJidStr = call.peerJid ? String(call.peerJid._serialized || call.peerJid) : '';
          const isGroup = Boolean(call.isGroup || groupJidStr.includes('@g.us') || peerJidStr.includes('@g.us'));
          const caller = resolveCallCallerName(call, cc);
          const callLabel = isVideo && isGroup
            ? 'Panggilan Video Grup Masuk'
            : (!isVideo && isGroup)
              ? 'Panggilan Suara Grup Masuk'
              : isVideo
                ? 'Panggilan Video Masuk'
                : 'Panggilan Suara Masuk';
          activeIncomingCallState.active = true;
          activeIncomingCallState.callerNorm = normalizeTitle(caller);
          activeIncomingCallState.at = Date.now();
          dispatchWaliteAction('incoming-call', {
            caller: caller,
            callLabel: callLabel,
            isVideo: String(isVideo),
            isGroup: String(isGroup)
          });
        }
      } catch (_) {}
    }

    function attachWaCallHooks(cc) {
      if (waCallHooksAttached) return;
      try {
        if (typeof window.require !== 'function') return;
        const callMod = window.require('WAWebCallCollection');
        const callCol = callMod && (callMod.CallCollection || callMod.default);
        if (!callCol || typeof callCol.on !== 'function') return;
        waCallHooksAttached = true;
        callCol.on('add', (call) => handleWaCallEvent(call, cc, false));
        callCol.on('change:state', (call) => handleWaCallEvent(call, cc, false));
        callCol.on('remove', (call) => handleWaCallEvent(call, cc, true));
      } catch (_) {}
    }

    function attachWaNativeHooks() {
      if (waHooksAttached) return true;
      try {
        if (typeof window.require !== 'function') return false;
        const mcMod = window.require('WAWebMsgCollection');
        const ccMod = window.require('WAWebChatCollection');
        const mc = mcMod && mcMod.MsgCollection;
        const cc = ccMod && ccMod.ChatCollection;
        if (!mc || !cc || typeof mc.on !== 'function' || typeof cc.on !== 'function') return false;

        waHooksAttached = true;
        waNativeHookActive = true;
        for (const t of pendingDomNotifTimers.values()) clearTimeout(t);
        pendingDomNotifTimers.clear();

        mc.on('add', (msg) => handleWaIncomingMsg(msg, cc));
        cc.on('change:unreadCount add remove reset', scheduleSync);
        attachWaCallHooks(cc);
        updateUnreadAndBadge();
        return true;
      } catch (_) {
        return false;
      }
    }

    let syncTimer = null;
    function scheduleSync() {
      if (syncTimer) return;
      syncTimer = setTimeout(() => {
        syncTimer = null;
        updateUnreadAndBadge();
      }, 80);
    }

    function attachPaneObserver() {
      if (paneObserverAttached) return;
      const pane = document.getElementById('pane-side');
      if (!pane) return;
      paneObserverAttached = true;
      new MutationObserver(scheduleSync).observe(pane, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['aria-label', 'title']
      });
      updateUnreadAndBadge();
    }

    function checkNotificationBanner() {
      try {
        const side = document.querySelector('#side') || document.body;
        if (!side) return;
        const btns = side.querySelectorAll('button, div[role="button"], span');
        for (const b of btns) {
          const t = (b.textContent || '').trim();
          if (
            t.includes('Nyalakan notifikasi desktop') ||
            t.includes('Turn on desktop notifications') ||
            t.includes('Aktifkan notifikasi desktop') ||
            t.includes('Get notified of new messages') ||
            t.includes('Dapatkan notifikasi untuk pesan baru')
          ) {
            b.click();
            break;
          }
        }
      } catch (_) {}
    }

    function extractIncomingCallerName(acceptBtn) {
      if (window.__walite_last_call_notif && window.__walite_last_call_notif.title) {
        const nt = getCleanSenderTitleText(window.__walite_last_call_notif.title);
        if (nt && nt.toLowerCase() !== 'whatsapp') return nt;
      }
      const skip = /^(jawab|terima|accept|answer|tolak|decline|reject|abaikan|dismiss|panggilan|incoming|berdering|ringing|suara|video|voice|call|whatsapp)$/i;
      let cur = acceptBtn;
      for (let i = 0; i < 6 && cur && cur !== document.body; i++) {
        const els = cur.querySelectorAll('span[title], [data-testid*="name"], [data-testid*="title"], h1, h2, h3, span[dir="auto"], div[dir="auto"]');
        for (const el of els) {
          if (el.closest('button')) continue;
          const t = (el.getAttribute('title') || el.textContent || '').trim();
          if (t && t.length >= 2 && t.length < 80 && !skip.test(t) && !/panggilan.*masuk|incoming.*call/i.test(t)) {
            return t;
          }
        }
        cur = cur.parentElement;
      }
      return 'Kontak WhatsApp';
    }

    function detectDomCallLabel(acceptBtn) {
      let cur = acceptBtn;
      for (let i = 0; i < 6 && cur && cur !== document.body; i++) {
        const txt = (cur.textContent || '').toLowerCase();
        const hasVideoIcon = !!cur.querySelector('span[data-icon*="video" i], span[data-icon*="cam" i]');
        const isVideo = hasVideoIcon || /video|kamera/.test(txt);
        const isGroup = /\b(grup|group|gabung|join|peserta|participants)\b/i.test(txt);
        if (isVideo || isGroup || /panggilan|call/i.test(txt)) {
          if (isVideo && isGroup) return 'Panggilan Video Grup Masuk';
          if (!isVideo && isGroup) return 'Panggilan Suara Grup Masuk';
          if (isVideo) return 'Panggilan Video Masuk';
          return 'Panggilan Suara Masuk';
        }
        cur = cur.parentElement;
      }
      return 'Panggilan WhatsApp Masuk';
    }

    let isCallActive = false;
    let isIncomingCall = false;
    let lastSentCaller = '';
    function checkCallStatus() {
      try {
        const acceptBtn = findCallButton('accept');
        const incoming = !!acceptBtn;
        const callEndBtn = document.querySelector(
          '[data-testid*="call-end"], span[data-icon="end-call"], span[data-icon="call-end"], button[aria-label*="Akhiri" i], button[aria-label*="End call" i]'
        );
        // Never treat a ringing incoming call's Decline button (call-end icon) as an already-answered active call!
        const active = !incoming && !!callEndBtn;
        if (active !== isCallActive) {
          isCallActive = active;
          if (active) activeIncomingCallState.active = false;
          dispatchWaliteAction('call-status', { active: String(active) });
        }

        if (incoming) {
          const callerName = extractIncomingCallerName(acceptBtn);
          const callLabel = detectDomCallLabel(acceptBtn);
          if (!isIncomingCall || (callerName !== 'Kontak WhatsApp' && callerName !== lastSentCaller)) {
            isIncomingCall = true;
            lastSentCaller = callerName;
            activeIncomingCallState.active = true;
            activeIncomingCallState.callerNorm = normalizeTitle(callerName);
            activeIncomingCallState.at = Date.now();
            dispatchWaliteAction('incoming-call', { caller: callerName, callLabel: callLabel });
          }
        } else if (isIncomingCall) {
          isIncomingCall = false;
          lastSentCaller = '';
          activeIncomingCallState.active = false;
          activeIncomingCallState.callerNorm = '';
          window.__walite_last_call_notif = null;
          dispatchWaliteAction('close-call-toast', {});
        }
      } catch (_) {}
    }

    function start() {
      const titleEl = document.querySelector('title');
      if (titleEl) {
        new MutationObserver(scheduleSync).observe(titleEl, { childList: true, characterData: true, subtree: true });
      }
      if (!attachWaNativeHooks()) {
        const hookRetry = setInterval(() => {
          if (attachWaNativeHooks()) clearInterval(hookRetry);
        }, 300);
        setTimeout(() => clearInterval(hookRetry), 30000);
      }
      attachPaneObserver();
      setInterval(() => {
        attachWaNativeHooks();
        attachPaneObserver();
        updateUnreadAndBadge();
      }, 2500);
      setInterval(checkNotificationBanner, 10000);
      setInterval(checkCallStatus, 1500);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(start, 800));
    else setTimeout(start, 800);
  })();

  // =========================================================================
  // 6. Native PDF Rescue -> Wait for Rust DownloadEvent::Finished -> Close Modal
  // =========================================================================
  function findMediaViewerTopBar() {
    const btns = document.querySelectorAll('button, [role="button"]');
    let editEl = null;
    for (const el of btns) {
      const t = (el.textContent || '').trim();
      if (t === 'Edit PDF' || (t.includes('Edit PDF') && t.length < 25)) {
        editEl = el;
        break;
      }
    }
    if (!editEl) return null;

    let bar = editEl;
    for (let i = 0; i < 7 && bar && bar !== document.body; i++) {
      const hasDownload = bar.querySelector(
        '[data-icon*="download" i], [data-testid*="download" i], [aria-label*="unduh" i], [aria-label*="download" i], [title*="unduh" i], [title*="download" i]'
      );
      const hasClose = bar.querySelector(
        '[data-icon="x"], [data-icon="close"], [data-testid="btn-close"], [aria-label*="tutup" i], [aria-label*="close" i]'
      );
      if (hasDownload && hasClose) {
        return bar;
      }
      bar = bar.parentElement;
    }
    return null;
  }

  window.waliteCloseStuckPdfOverlay = function () {
    function findPdfDialogs() {
      const result = [];
      const dialogs = document.querySelectorAll('[role="dialog"], [data-animate-modal-popup="true"], [data-testid="media-viewer"]');
      for (const dlg of dialogs) {
        if (dlg.closest('#side') || dlg.closest('#pane-side') || dlg.closest('#wl-settings-overlay') || dlg.closest('#walite-download-popup')) continue;
        const txt = dlg.textContent || '';
        const isPdfOrViewer =
          dlg.getAttribute('data-testid') === 'media-viewer' ||
          txt.includes('Tidak bisa membuka') ||
          txt.includes('tidak bisa membuka file ini') ||
          txt.includes("Couldn't open file") ||
          txt.includes('could not open file') ||
          txt.includes('Edit PDF');
        if (isPdfOrViewer) result.push(dlg);
      }
      return result;
    }

    function tryDismissOnce() {
      const bar = findMediaViewerTopBar();
      if (bar) {
        const closeIcon = bar.querySelector(
          '[data-icon="x"], [data-icon*="close" i], [data-testid="btn-close"], [aria-label*="tutup" i], [aria-label*="close" i]'
        );
        const closeBtn = closeIcon ? (closeIcon.closest('button, div[role="button"]') || closeIcon) : null;
        if (closeBtn) {
          try { closeBtn.click(); } catch (_) {}
        }
      }

      // Close ONLY verified WhatsApp PDF / Document / Media Viewer dialogs (NEVER dispatch Escape or click outside chat!)
      const pdfDialogs = findPdfDialogs();
      for (const dlg of pdfDialogs) {
        const closeIcon = dlg.querySelector(
          '[data-icon="x"], [data-icon*="close" i], [data-testid="btn-close"], button[aria-label*="tutup" i], button[aria-label*="close" i], button[aria-label*="batal" i], button[aria-label*="cancel" i], [role="button"][aria-label*="tutup" i], [role="button"][aria-label*="close" i]'
        );
        const closeBtn = closeIcon ? (closeIcon.closest('button, div[role="button"]') || closeIcon) : null;
        if (closeBtn) {
          try { closeBtn.click(); } catch (_) {}
        } else {
          const btns = dlg.querySelectorAll('button, div[role="button"]');
          for (const b of btns) {
            const bt = (b.textContent || '').trim().toLowerCase();
            if (bt === 'tutup' || bt === 'batal' || bt === 'close' || bt === 'cancel' || bt === 'ok') {
              try { b.click(); } catch (_) {}
              break;
            }
          }
        }
      }
    }

    if (!findMediaViewerTopBar() && findPdfDialogs().length === 0) {
      return;
    }

    tryDismissOnce();
    setTimeout(() => {
      if (findMediaViewerTopBar() || findPdfDialogs().length > 0) {
        tryDismissOnce();
      }
    }, 180);
    setTimeout(() => {
      try {
        const lingering = findPdfDialogs();
        if (lingering.length > 0) {
          tryDismissOnce();
          lingering.forEach((el) => {
            el.style.setProperty('pointer-events', 'none', 'important');
            const bd = el.closest('[data-animate-modal-backdrop="true"]');
            if (bd && !bd.closest('#wl-settings-overlay') && !bd.closest('#walite-download-popup')) {
              bd.style.setProperty('pointer-events', 'none', 'important');
            }
          });
        }
      } catch (_) {}
    }, 420);
  };

  // Classic Glass Download Modal ("Unduh Berkas" -> "Simpan Sebagai..." / "Buka Langsung" / "Batal")
  function formatDownloadBytes(bytes) {
    if (!bytes || bytes <= 0) return 'Siap disimpan atau dibuka';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  }

  function createDownloadBadge(filename) {
    const ext = (filename && filename.includes('.') ? filename.split('.').pop() : 'FILE').slice(0, 4).toUpperCase();
    const div = document.createElement('div');
    div.style.cssText = 'width:42px;height:44px;background:rgba(0,168,132,0.14);border:1px solid rgba(0,168,132,0.3);border-radius:8px;display:flex;flex-direction:column;align-items:center;justify-content:center;flex-shrink:0;';
    const ns = 'http://www.w3.org/2000/svg';
    const icon = document.createElementNS(ns, 'svg');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.style.cssText = 'width:18px;height:18px;fill:none;stroke:#00a884;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;';
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z');
    const poly = document.createElementNS(ns, 'polyline');
    poly.setAttribute('points', '14 2 14 8 20 8');
    icon.append(path, poly);
    const badge = document.createElement('span');
    badge.textContent = ext;
    badge.style.cssText = 'font-size:9px;font-weight:700;color:#00a884;letter-spacing:0.5px;margin-top:2px;line-height:1;';
    div.append(icon, badge);
    return div;
  }

  function createDlActionSvg(kind) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    if (kind === 'save') {
      svg.style.cssText = 'width:16px;height:16px;fill:none;stroke:#111b21;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round;flex-shrink:0;';
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4');
      const poly = document.createElementNS(ns, 'polyline');
      poly.setAttribute('points', '7 10 12 15 17 10');
      const line = document.createElementNS(ns, 'line');
      line.setAttribute('x1', '12'); line.setAttribute('y1', '15'); line.setAttribute('x2', '12'); line.setAttribute('y2', '3');
      svg.append(p, poly, line);
    } else if (kind === 'header') {
      svg.style.cssText = 'width:16px;height:16px;fill:none;stroke:#00a884;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round;flex-shrink:0;';
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4');
      const poly = document.createElementNS(ns, 'polyline');
      poly.setAttribute('points', '7 10 12 15 17 10');
      const line = document.createElementNS(ns, 'line');
      line.setAttribute('x1', '12'); line.setAttribute('y1', '15'); line.setAttribute('x2', '12'); line.setAttribute('y2', '3');
      svg.append(p, poly, line);
    } else {
      svg.style.cssText = 'width:15px;height:15px;fill:none;stroke:#e9edef;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;flex-shrink:0;';
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6');
      const poly = document.createElementNS(ns, 'polyline');
      poly.setAttribute('points', '15 3 21 3 21 9');
      const line = document.createElementNS(ns, 'line');
      line.setAttribute('x1', '10'); line.setAttribute('y1', '14'); line.setAttribute('x2', '21'); line.setAttribute('y2', '3');
      svg.append(p, poly, line);
    }
    return svg;
  }

  window.waliteCloseDownloadModal = function () {
    const prev = document.getElementById('walite-download-popup');
    if (prev && prev.parentNode) prev.parentNode.removeChild(prev);
  };

  window.waliteShowDownloadModal = function (fileName, filePath, fileSizeBytes) {
    try {
      window.waliteCloseDownloadModal();

      const overlay = document.createElement('div');
      overlay.id = 'walite-download-popup';
      overlay.className = 'wl-modal-overlay';
      overlay.style.cssText = 'position:fixed;inset:0;z-index:999998;background:rgba(0,0,0,0.65);display:flex;align-items:center;justify-content:center;font-family:Segoe UI,system-ui,-apple-system,sans-serif;';

      const dismiss = () => window.waliteCloseDownloadModal();

      const card = document.createElement('div');
      card.className = 'wl-modal-card';
      card.style.cssText = 'width:360px;max-width:92vw;padding:20px 22px 18px;background:rgba(24,34,41,0.96);backdrop-filter:blur(24px) saturate(180%);border:1px solid rgba(255,255,255,0.1);border-radius:14px;box-shadow:0 24px 48px -12px rgba(0,0,0,0.7),0 0 0 1px rgba(255,255,255,0.06);box-sizing:border-box;';

      const hdr = document.createElement('div');
      hdr.style.cssText = 'display:flex;align-items:center;justify-content:space-between;margin-bottom:14px;';

      const titleBox = document.createElement('div');
      titleBox.style.cssText = 'display:flex;align-items:center;gap:8px;';
      const titleEl = document.createElement('div');
      titleEl.style.cssText = 'font-size:14px;font-weight:600;color:#e9edef;letter-spacing:0.2px;';
      titleEl.textContent = 'Unduh Berkas';
      titleBox.append(createDlActionSvg('header'), titleEl);

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.title = 'Tutup (Esc)';
      closeBtn.textContent = '\u00D7';
      closeBtn.style.cssText = 'background:none;border:none;font-size:18px;color:#8696a0;cursor:pointer;line-height:1;padding:2px 8px;border-radius:6px;transition:background .15s,color .15s;';
      closeBtn.onmouseenter = () => { closeBtn.style.background = 'rgba(255,255,255,0.08)'; closeBtn.style.color = '#e9edef'; };
      closeBtn.onmouseleave = () => { closeBtn.style.background = 'none'; closeBtn.style.color = '#8696a0'; };
      closeBtn.onclick = dismiss;
      hdr.append(titleBox, closeBtn);
      card.appendChild(hdr);

      const fileBox = document.createElement('div');
      fileBox.style.cssText = 'background:rgba(17,27,33,0.7);border-radius:10px;padding:12px 14px;margin-bottom:14px;display:flex;align-items:center;gap:12px;border:1px solid rgba(255,255,255,0.06);';
      const infoEl = document.createElement('div');
      infoEl.style.cssText = 'overflow:hidden;display:flex;flex-direction:column;gap:3px;flex:1;';
      const nameEl = document.createElement('div');
      nameEl.style.cssText = 'color:#e9edef;font-weight:500;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
      nameEl.textContent = fileName || 'Berkas';
      nameEl.title = filePath || fileName || '';
      const sizeEl = document.createElement('div');
      sizeEl.style.cssText = 'color:#8696a0;font-size:11px;';
      sizeEl.textContent = formatDownloadBytes(fileSizeBytes);
      infoEl.append(nameEl, sizeEl);

      if (filePath) {
        const normPath = String(filePath).replace(/\//g, '\\');
        const idx = normPath.toLowerCase().lastIndexOf('\\walite\\');
        const relDir = idx >= 0
          ? normPath.slice(idx + 1, normPath.lastIndexOf('\\'))
          : normPath.slice(0, Math.max(0, normPath.lastIndexOf('\\')));
        if (relDir) {
          const dirEl = document.createElement('div');
          dirEl.style.cssText = 'color:#00a884;font-size:10.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:1px;';
          dirEl.textContent = relDir;
          dirEl.title = filePath;
          infoEl.appendChild(dirEl);
        }
      }
      fileBox.append(createDownloadBadge(fileName || 'Berkas'), infoEl);
      card.appendChild(fileBox);

      const statusEl = document.createElement('div');
      statusEl.id = 'walite-dl-status';
      statusEl.style.cssText = 'font-size:12px;min-height:18px;margin-bottom:12px;color:#8696a0;';
      statusEl.textContent = 'Berkas otomatis dirapikan di folder WaLite:';
      card.appendChild(statusEl);

      const actions = document.createElement('div');
      actions.style.cssText = 'display:flex;flex-direction:column;gap:8px;';

      const btnSave = document.createElement('button');
      btnSave.type = 'button';
      btnSave.style.cssText = 'background:linear-gradient(180deg,#00b890 0%,#009e7c 100%);color:#111b21;border:none;border-radius:8px;padding:10px 16px;display:flex;align-items:center;justify-content:center;gap:10px;font-size:13px;font-weight:600;cursor:pointer;transition:transform .12s,background .15s,box-shadow .15s;box-shadow:0 2px 8px rgba(0,168,132,0.35);';
      btnSave.append(createDlActionSvg('save'), document.createTextNode('Simpan Sebagai...'));
      btnSave.onmouseenter = () => { btnSave.style.transform = 'translateY(-1px)'; btnSave.style.boxShadow = '0 4px 12px rgba(0,168,132,0.45)'; };
      btnSave.onmouseleave = () => { btnSave.style.transform = 'none'; btnSave.style.boxShadow = '0 2px 8px rgba(0,168,132,0.35)'; };
      btnSave.onclick = () => {
        statusEl.textContent = 'Menunggu pemilihan folder...';
        dispatchWaliteAction('save-as-copy', { path: filePath });
      };
      actions.appendChild(btnSave);

      const secondaryRow = document.createElement('div');
      secondaryRow.style.cssText = 'display:flex;gap:8px;';

      const btnOpen = document.createElement('button');
      btnOpen.type = 'button';
      btnOpen.style.cssText = 'flex:1;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.12);color:#e9edef;border-radius:8px;padding:9px 12px;display:flex;align-items:center;justify-content:center;gap:8px;font-size:12.5px;font-weight:500;cursor:pointer;transition:background .15s,border-color .15s;';
      btnOpen.append(createDlActionSvg('open'), document.createTextNode('Buka Berkas'));
      btnOpen.onmouseenter = () => { btnOpen.style.background = 'rgba(255,255,255,0.1)'; btnOpen.style.borderColor = 'rgba(255,255,255,0.2)'; };
      btnOpen.onmouseleave = () => { btnOpen.style.background = 'rgba(255,255,255,0.06)'; btnOpen.style.borderColor = 'rgba(255,255,255,0.12)'; };
      btnOpen.onclick = () => {
        statusEl.textContent = 'Membuka berkas...';
        dispatchWaliteAction('open-file', { path: filePath });
        setTimeout(dismiss, 350);
      };

      const btnFolder = document.createElement('button');
      btnFolder.type = 'button';
      btnFolder.style.cssText = 'flex:1;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.12);color:#e9edef;border-radius:8px;padding:9px 12px;display:flex;align-items:center;justify-content:center;gap:8px;font-size:12.5px;font-weight:500;cursor:pointer;transition:background .15s,border-color .15s;';
      btnFolder.textContent = 'Buka Folder';
      btnFolder.onmouseenter = () => { btnFolder.style.background = 'rgba(255,255,255,0.1)'; btnFolder.style.borderColor = 'rgba(255,255,255,0.2)'; };
      btnFolder.onmouseleave = () => { btnFolder.style.background = 'rgba(255,255,255,0.06)'; btnFolder.style.borderColor = 'rgba(255,255,255,0.12)'; };
      btnFolder.onclick = () => {
        statusEl.textContent = 'Membuka folder WaLite...';
        dispatchWaliteAction('open-folder', { path: filePath });
        setTimeout(dismiss, 350);
      };

      secondaryRow.append(btnOpen, btnFolder);
      actions.appendChild(secondaryRow);

      const btnCancel = document.createElement('button');
      btnCancel.type = 'button';
      btnCancel.style.cssText = 'background:none;border:none;color:#8696a0;font-size:12px;font-weight:500;cursor:pointer;margin-top:4px;align-self:center;padding:4px 10px;border-radius:4px;transition:color .15s;';
      btnCancel.textContent = 'Batal';
      btnCancel.onmouseenter = () => { btnCancel.style.color = '#e9edef'; };
      btnCancel.onmouseleave = () => { btnCancel.style.color = '#8696a0'; };
      btnCancel.onclick = dismiss;
      actions.appendChild(btnCancel);

      card.appendChild(actions);
      overlay.appendChild(card);
      document.body.appendChild(overlay);
    } catch (_) {}
  };

  (function initPdfAutoRescue() {
    let isRescuing = false;

    function checkPdfOverlay() {
      if (isRescuing) return;
      // Fast O(1) bailout during sync/normal chat when no modal or download icon is active
      if (!document.querySelector('[data-testid="media-viewer"], [data-animate-modal-popup="true"], [role="dialog"], span[data-icon="x"]')) {
        return;
      }

      const allButtons = Array.from(document.querySelectorAll('button, div[role="button"], span[role="button"]'));

      // Case 1: "Tidak bisa membuka <file>.PDF ... [ Unduh file ]"
      const unduhBtn = allButtons.find((b) => {
        const t = (b.textContent || '').trim().toLowerCase();
        return t === 'unduh file' || t === 'download file' || t === 'unduh' || t === 'download';
      });
      if (unduhBtn && !unduhBtn.closest('#pane-side')) {
        const dialogRoot = unduhBtn.closest('[role="dialog"], [data-animate-modal-popup="true"], #app > div > div') || document.body;
        const txt = dialogRoot.textContent || '';
        if (
          txt.includes('Tidak bisa membuka') ||
          txt.includes('tidak bisa membuka file ini') ||
          txt.includes("Couldn't open file") ||
          txt.includes('could not open file')
        ) {
          isRescuing = true;
          try { unduhBtn.click(); } catch (_) {}
          setTimeout(() => { isRescuing = false; }, 5000);
          return;
        }
      }

      // Case 2: Stuck Adobe "Edit PDF" spinner overlay
      const bar = findMediaViewerTopBar();
      if (bar) {
        const dlEl = bar.querySelector(
          '[data-icon*="download" i], [data-testid*="download" i], [aria-label*="unduh" i], [aria-label*="download" i], [title*="unduh" i], [title*="download" i]'
        );
        const dlBtn = dlEl ? (dlEl.closest('button, div[role="button"]') || dlEl) : null;
        if (dlBtn) {
          isRescuing = true;
          try { dlBtn.click(); } catch (_) {}
          setTimeout(() => { isRescuing = false; }, 5000);
          return;
        }
      }
    }

    setInterval(checkPdfOverlay, 450);
  })();

  // =========================================================================
  // 7. AudioContext Fix, Drag&Drop, and Native WhatsApp Calling ABProps
  // =========================================================================
  (function initAudioContextFix() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const contexts = new Set();
    function resumeAll() {
      contexts.forEach((ctx) => {
        if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      });
    }
    try {
      class PatchedAudioContext extends AudioCtx {
        constructor(...args) {
          super(...args);
          contexts.add(this);
          if (this.state === 'suspended') this.resume().catch(() => {});
          this.addEventListener('statechange', () => {
            if (this.state === 'suspended') this.resume().catch(() => {});
          });
        }
      }
      window.AudioContext = PatchedAudioContext;
      if (window.webkitAudioContext) window.webkitAudioContext = PatchedAudioContext;
    } catch (_) {}
    ['click', 'pointerdown', 'keydown', 'play'].forEach((evt) => {
      window.addEventListener(evt, resumeAll, true);
    });
  })();

  window.addEventListener('dragover', (e) => { if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; e.preventDefault(); }, false);
  window.addEventListener('dragenter', (e) => { e.preventDefault(); }, false);

  // Standard F12 DevTools & Ctrl+R / F5 Reload shortcuts
  window.addEventListener('keydown', (e) => {
    if (e.key === 'F12') {
      e.preventDefault();
      dispatchWaliteAction('open-devtools', {});
    } else if (e.key === 'F5' || ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 'r' || e.key === 'R'))) {
      e.preventDefault();
      window.location.reload();
    }
  }, true);

  (function initWhatsAppWebCalling() {
    function hookModule(mod) {
      if (!mod || typeof mod.getABPropConfigValue !== 'function') return false;
      if (mod.getABPropConfigValue.__walite_hooked__) return true;
      const original = mod.getABPropConfigValue;
      const hooked = function (key) {
        switch (key) {
          case 'enable_web_calling':
          case 'enable_web_group_calling':
          case 'web_voip_call_tab_new_call':
          case 'web_voip_call_history':
          case 'web_voip_screen_sharing':
          case 'web_voip_call_control_in_header':
          case 'web_voip_camera_switching':
          case 'web_voip_desktop_screen_share':
            return true;
          case 'calling_disabled':
            return false;
          default:
            return original.apply(this, arguments);
        }
      };
      hooked.__walite_hooked__ = true;
      mod.getABPropConfigValue = hooked;
      return true;
    }
    function checkHook() {
      try {
        if (typeof window.require === 'function') {
          if (hookModule(window.require('WAWebABProps'))) return true;
        }
      } catch (_) {}
      return false;
    }
    if (!checkHook()) {
      const interval = setInterval(() => { if (checkHook()) clearInterval(interval); }, 300);
      setTimeout(() => clearInterval(interval), 60000);
    }
  })();
})();
