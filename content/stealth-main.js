/**
 * Runs at document_start in the MAIN world on https://www.twitch.tv/*.
 * Immediately exits on normal user tabs with zero overhead.
 * Activates ONLY on the extension's managed watch tab (#__tardrops_watch / sessionStorage flag).
 */
(function () {
  const SESSION_KEY = '__tardrops_watch';
  const HASH_TOKEN = '__tardrops_watch';

  let isManaged = false;
  try {
    if (location.hash && location.hash.includes(HASH_TOKEN)) {
      isManaged = true;
      sessionStorage.setItem(SESSION_KEY, '1');
      // Strip internal hash cleanly before Twitch's SPA router boots
      const cleanUrl = location.pathname + location.search;
      history.replaceState(null, '', cleanUrl);
    } else if (sessionStorage.getItem(SESSION_KEY) === '1') {
      isManaged = true;
    }
  } catch (_) {}

  if (!isManaged) return;

  // 1) Block Chat IRC WebSocket (irc-ws.chat.twitch.tv) while keeping Hermes/PubSub Drops WS alive
  try {
    if (!window.__tarkovWsGuardInstalled && typeof window.WebSocket === 'function') {
      window.__tarkovWsGuardInstalled = true;
      const NativeWS = window.WebSocket;
      const PatchedWS = function (url, protocols) {
        const u = String(url || '');
        if (u.includes('irc-ws.chat.twitch.tv')) {
          window.__tarkovBlockedChatWs = (window.__tarkovBlockedChatWs || 0) + 1;
          try {
            window.dispatchEvent(
              new CustomEvent('__tardrops_chat_ws_blocked', {
                detail: { count: window.__tarkovBlockedChatWs }
              })
            );
          } catch (_) {}
          return {
            url: u,
            readyState: 3,
            bufferedAmount: 0,
            protocol: '',
            extensions: '',
            binaryType: 'blob',
            send: function () {},
            close: function () {},
            addEventListener: function () {},
            removeEventListener: function () {},
            dispatchEvent: function () {
              return false;
            }
          };
        }
        return protocols !== undefined ? new NativeWS(url, protocols) : new NativeWS(url);
      };
      PatchedWS.prototype = NativeWS.prototype;
      PatchedWS.CONNECTING = NativeWS.CONNECTING;
      PatchedWS.OPEN = NativeWS.OPEN;
      PatchedWS.CLOSING = NativeWS.CLOSING;
      PatchedWS.CLOSED = NativeWS.CLOSED;
      window.WebSocket = PatchedWS;
    }
  } catch (_) {}

  // 2) Throttle requestAnimationFrame from 60fps -> 5fps (12x fewer JS ticks, safe for IVS player watchdogs)
  try {
    if (!window.__tarkovRafPatched && typeof window.requestAnimationFrame === 'function') {
      window.__tarkovRafPatched = true;
      const nativeCancel = window.cancelAnimationFrame.bind(window);
      window.requestAnimationFrame = function (cb) {
        return setTimeout(() => {
          try {
            cb(performance.now());
          } catch (_) {}
        }, 200);
      };
      window.cancelAnimationFrame = function (id) {
        clearTimeout(id);
        try {
          nativeCancel(id);
        } catch (_) {}
      };
    }
  } catch (_) {}

  // 3) Virtualize Twitch player localStorage ONLY inside this managed tab so the user's
  //    normal Twitch quality/volume preferences in real localStorage are NEVER overwritten.
  try {
    if (!window.__tarkovStoragePatched && typeof Storage !== 'undefined') {
      window.__tarkovStoragePatched = true;
      const nativeGetItem = Storage.prototype.getItem;
      const nativeSetItem = Storage.prototype.setItem;

      // Start muted ('video-muted': { default: true }) so Chrome's Autoplay Policy never blocks
      // initial playback with NotAllowedError on profiles with low/zero Twitch MEI scores.
      // Keep any Twitch player video-muted updates isolated in memory so real localStorage is untouched.
      const virtualOverrides = {
        'video-quality': JSON.stringify({ default: '160p30' }),
        's-qs-ts': String(Date.now()),
        'video-muted': JSON.stringify({ default: true }),
        volume: '0.01',
        mature: 'true',
        lowLatencyModeEnabled: 'false'
      };

      Storage.prototype.getItem = function (key) {
        if (this === window.localStorage && Object.prototype.hasOwnProperty.call(virtualOverrides, key)) {
          if (key === 's-qs-ts') return String(Date.now());
          return virtualOverrides[key];
        }
        return nativeGetItem.call(this, key);
      };

      Storage.prototype.setItem = function (key, value) {
        if (this === window.localStorage && Object.prototype.hasOwnProperty.call(virtualOverrides, key)) {
          // Keep user's real localStorage untouched; reflect player mute state only in virtual memory
          if (key === 'video-muted' && typeof value === 'string') {
            virtualOverrides[key] = value;
          }
          return;
        }
        return nativeSetItem.call(this, key, value);
      };
    }
  } catch (_) {}

  // 4) Keep background tab reporting visible so Twitch never pauses playback or halts Drop watch-time
  try {
    if (!window.__tarkovVisPatched) {
      window.__tarkovVisPatched = true;
      Object.defineProperty(Document.prototype, 'hidden', {
        get: () => false,
        configurable: true
      });
      Object.defineProperty(Document.prototype, 'visibilityState', {
        get: () => 'visible',
        configurable: true
      });
      Object.defineProperty(Document.prototype, 'webkitHidden', {
        get: () => false,
        configurable: true
      });
      const stopVis = (ev) => {
        ev.stopImmediatePropagation();
      };
      document.addEventListener('visibilitychange', stopVis, true);
      document.addEventListener('webkitvisibilitychange', stopVis, true);
      window.addEventListener('visibilitychange', stopVis, true);
    }
  } catch (_) {}
})();
