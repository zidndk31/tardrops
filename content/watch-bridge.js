/**
 * Runs at document_idle in the ISOLATED world on https://www.twitch.tv/*.
 * Immediately exits on normal user tabs; activates ONLY on the extension's managed watch tab.
 */
(function () {
  const SESSION_KEY = '__tardrops_watch';
  let isManaged = false;
  try {
    isManaged = sessionStorage.getItem(SESSION_KEY) === '1';
  } catch (_) {}

  if (!isManaged) return;

  // 1) Inject ultra-light CSS to disable animations, transitions, shadows, panels, chat room DOM, and extensions
  try {
    if (!document.getElementById('tarkov-perf-css')) {
      const style = document.createElement('style');
      style.id = 'tarkov-perf-css';
      style.textContent = [
        '*, *::before, *::after { animation: none !important; transition: none !important; backdrop-filter: none !important; box-shadow: none !important; }',
        '[data-a-target="channel-panels"], .channel-panels, .extensions-dock__layout, .extension-container, .channel-info-content, .home-carousel-info, [data-a-target="community-highlight-stack__card-box"], [data-a-target="right-column-chat-bar"], [data-a-target="chat-room-component-layout"], #channel-player-disclosures, .channel-leaderboard { display: none !important; }'
      ].join('\n');
      (document.head || document.documentElement).appendChild(style);
    }
  } catch (_) {}

  // 2) Relay chat WebSocket block counts from stealth-main.js to Service Worker (debounced)
  let pendingChatWsCount = 0;
  let chatWsReportTimer = null;
  window.addEventListener('__tardrops_chat_ws_blocked', (ev) => {
    const count = Number(ev?.detail?.count || 0);
    if (count > pendingChatWsCount) {
      pendingChatWsCount = count;
      if (!chatWsReportTimer) {
        chatWsReportTimer = setTimeout(() => {
          chatWsReportTimer = null;
          try {
            chrome.runtime.sendMessage({
              type: 'CHAT_WS_BLOCKED',
              count: pendingChatWsCount
            });
          } catch (_) {}
        }, 1500);
      }
    }
  });

  // Track SPA route changes (e.g. streamer raid) to reset per-channel flags
  let lastPathname = location.pathname;
  let offlineNotified = false;
  let sidebarsCollapsedDone = false;

  const syncSpaRoute = () => {
    if (location.pathname !== lastPathname) {
      lastPathname = location.pathname;
      offlineNotified = false;
      sidebarsCollapsedDone = false;
    }
  };

  // 3) Collapse right chat & left nav ONLY when currently expanded
  const collapseSidebars = () => {
    if (sidebarsCollapsedDone) return;
    try {
      let chatOk = false;
      let navOk = false;

      const chatCollapseBtn = document.querySelector(
        'button[data-a-target="right-column__toggle-collapse-btn"]'
      );
      if (chatCollapseBtn) {
        const aria = (chatCollapseBtn.getAttribute('aria-label') || '').toLowerCase();
        const shouldCollapse =
          /collapse|접기|숨기기/.test(aria) && !/expand|펼치기|열기/.test(aria);
        if (shouldCollapse) chatCollapseBtn.click();
        else if (/expand|펼치기|열기/.test(aria)) chatOk = true;
      }

      const navCollapseBtn = document.querySelector('button[data-a-target="side-nav-arrow"]');
      if (navCollapseBtn) {
        const aria = (navCollapseBtn.getAttribute('aria-label') || '').toLowerCase();
        const shouldCollapseNav =
          /collapse|접기/.test(aria) && !/expand|펼치기|열기/.test(aria);
        if (shouldCollapseNav) navCollapseBtn.click();
        else if (/expand|펼치기|열기/.test(aria)) navOk = true;
      }

      if (chatOk && navOk) {
        sidebarsCollapsedDone = true;
      }
    } catch (_) {}
  };

  // 4) Event-driven media & offline watcher (throttled DOM checks for near-zero CPU overhead)
  const notifyStreamEnded = (reason) => {
    syncSpaRoute();
    if (offlineNotified) return;
    offlineNotified = true;
    try {
      chrome.runtime.sendMessage({ type: 'STREAM_ENDED', reason });
    } catch (_) {}
  };

  const bindMedia = (m) => {
    if (!m || m.__tarkovMediaBound) return;
    m.__tarkovMediaBound = true;

    const enforceSilentVolume = () => {
      try {
        if (m.volume > 0.05) m.volume = 0.01;
        // Only unmute after user activation; otherwise Chrome's Autoplay Policy
        // blocks unmuting, logs an extension error, and pauses the video element.
        if (m.muted && navigator.userActivation?.hasBeenActive) {
          m.muted = false;
        }
      } catch (_) {}
    };
    enforceSilentVolume();
    m.addEventListener('volumechange', enforceSilentVolume, { passive: true });
    m.addEventListener('play', enforceSilentVolume, { passive: true });
    m.addEventListener('loadedmetadata', enforceSilentVolume, { passive: true });
    m.addEventListener(
      'ended',
      () => {
        notifyStreamEnded('video_ended');
      },
      { passive: true }
    );
  };

  const checkOfflineBanner = () => {
    syncSpaRoute();
    if (offlineNotified) return;
    const pathNow = location.pathname || '';
    if (
      /^\/videos\/\d+/i.test(pathNow) ||
      /^\/[a-zA-Z0-9_]{2,30}\/(home|videos|clips|schedule|about)\b/i.test(pathNow)
    ) {
      notifyStreamEnded('non_live_route');
      return;
    }
    const mainEl = document.querySelector('main') || document;
    if (
      mainEl.querySelector(
        '.channel-status-info--offline, .home-offline-hero, [data-a-target="home-offline-hero"], [data-a-target="home-offline-carousel"], [data-a-target="offline-embeds-overlay"]'
      )
    ) {
      notifyStreamEnded('offline_banner');
    }
  };

  document.querySelectorAll('video, audio').forEach(bindMedia);
  collapseSidebars();
  checkOfflineBanner();

  let domCheckScheduled = false;
  const scheduleDomMaintenance = () => {
    if (domCheckScheduled) return;
    domCheckScheduled = true;
    setTimeout(() => {
      domCheckScheduled = false;
      syncSpaRoute();
      collapseSidebars();
      checkOfflineBanner();
    }, 1500);
  };

  if (document.documentElement) {
    const obs = new MutationObserver((mutations) => {
      for (const mut of mutations) {
        for (const node of mut.addedNodes) {
          if (node.nodeType !== 1) continue;
          if (node.tagName === 'VIDEO' || node.tagName === 'AUDIO') {
            bindMedia(node);
          } else if (node.querySelectorAll) {
            const medias = node.querySelectorAll('video, audio');
            if (medias.length) medias.forEach(bindMedia);
          }
        }
      }
      scheduleDomMaintenance();
    });
    obs.observe(document.documentElement, { childList: true, subtree: true });
  }
})();
