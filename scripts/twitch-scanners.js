/**
 * Self-contained DOM functions executed in Twitch tabs via chrome.scripting.executeScript.
 * IMPORTANT: Each exported function is serialized independently by Chrome, so all helpers
 * inside each function MUST remain self-contained (no outer module closures).
 */

export function scrollTwitchContainersFn(deltaPx) {
  try {
    const els = Array.from(
      document.querySelectorAll(
        '[data-a-target="root-scroller"], .simplebar-scroll-content, .scrollable-area, main'
      )
    );
    for (const el of els) {
      if (el && el.scrollHeight > el.clientHeight + 20) {
        el.scrollTop = (el.scrollTop || 0) + deltaPx;
      }
    }
    window.scrollBy(0, deltaPx);
  } catch (_) {}
  return 'ok';
}

export async function kickWatchTabMediaFn(playUnlockVideo = false) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let gateClicked = false;
  let silentMediaPlayed = false;

  try {
    const matureBtn = document.querySelector(
      'button[data-a-target="player-overlay-mature-accept"], button[data-a-target="content-classification-gate-overlay-start-watching-button"]'
    );
    if (matureBtn && !matureBtn.disabled) {
      matureBtn.click();
      gateClicked = true;
    } else {
      const buttons = Array.from(document.querySelectorAll('button'));
      for (const b of buttons) {
        const t = (b.innerText || b.textContent || '').trim();
        if (/^(Start Watching|시청 시작|시청 계속하기)$/i.test(t) && !b.disabled) {
          b.click();
          gateClicked = true;
          break;
        }
      }
    }
    const consentBtn = document.querySelector('button[data-a-target="consent-banner-accept"]');
    if (consentBtn && !consentBtn.disabled) consentBtn.click();
  } catch (_) {}

  // When the tab is briefly visible, play a tiny muted <video> backed by a 2x2 canvas stream.
  // Blink's AutoplayPolicy permits muted <video> (unlike <audio>) with zero user gesture & zero MEI,
  // and playing it flips RenderFrameImpl's has_played_media_before = true with zero CSP URLs.
  if (playUnlockVideo) {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 2;
      canvas.height = 2;
      const ctx = canvas.getContext('2d');
      if (ctx) ctx.fillRect(0, 0, 2, 2);
      const stream = canvas.captureStream(4);
      const helperVideo = document.createElement('video');
      helperVideo.muted = true;
      helperVideo.playsInline = true;
      helperVideo.srcObject = stream;
      try {
        await Promise.race([helperVideo.play(), wait(350)]);
        silentMediaPlayed = !helperVideo.paused || helperVideo.readyState >= 2;
      } catch (_) {}
      setTimeout(() => {
        try {
          helperVideo.pause();
          stream.getTracks().forEach((t) => t.stop());
          helperVideo.srcObject = null;
        } catch (_) {}
      }, 120);
    } catch (_) {}
  }

  if (gateClicked) {
    await wait(650);
  }

  const mainEl = document.querySelector('main') || document.body;
  const offlineEl = mainEl
    ? mainEl.querySelector(
        '.channel-status-info--offline, .home-offline-hero, [data-a-target="home-offline-hero"], [data-a-target="home-offline-carousel"], [data-a-target="offline-embeds-overlay"]'
      )
    : null;
  const mainVideos = mainEl ? Array.from(mainEl.querySelectorAll('video')) : [];
  const allVideos =
    mainVideos.length > 0 ? mainVideos : Array.from(document.querySelectorAll('video'));
  const video =
    allVideos.find((v) => !v.paused && Number(v.readyState || 0) >= 2) ||
    [...allVideos].sort((a, b) => Number(b.readyState || 0) - Number(a.readyState || 0))[0] ||
    null;

  if (video && !offlineEl) {
    try {
      if (video.volume > 0.05) video.volume = 0.01;
    } catch (_) {}
    if (video.paused) {
      try {
        await Promise.race([
          video.play().catch(async () => {
            video.muted = true;
            await video.play();
          }),
          wait(750)
        ]);
        if (!video.paused) {
          await wait(150);
        }
      } catch (_) {}
    }
  }

  const activeVideo =
    allVideos.find((v) => !v.paused && Number(v.readyState || 0) >= 2) || video;
  const playing = Boolean(
    activeVideo &&
      !activeVideo.paused &&
      Number(activeVideo.readyState || 0) >= 2 &&
      Number(activeVideo.currentTime || 0) > 0
  );

  return {
    hasVideo: Boolean(activeVideo),
    playing,
    paused: activeVideo ? Boolean(activeVideo.paused) : true,
    readyState: activeVideo ? Number(activeVideo.readyState || 0) : 0,
    currentTime: activeVideo ? Number(activeVideo.currentTime || 0) : 0,
    gateClicked,
    silentMediaPlayed
  };
}

export async function checkStreamHealthFn(targetMode) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const classifyGame = (href, text) => {
    const h = (href || '').toLowerCase();
    const t = (text || '').toLowerCase();
    if (
      h.includes('escape-from-tarkov-arena') ||
      /tarkov\s*[:\-]?\s*arena|타르코프\s*[:\-]?\s*아레나/.test(t)
    ) {
      return 'arena';
    }
    if (
      h.includes('escape-from-tarkov') ||
      /escape\s*from\s*tarkov|이스케이프\s*프롬\s*타르코프|\btarkov\b/.test(t)
    ) {
      return 'eft';
    }
    return 'other';
  };
  const matchesMode = (gameKey, mode) => {
    if (mode === 'both') return gameKey === 'eft' || gameKey === 'arena';
    return gameKey === mode;
  };

  const reservedRoutes = new Set([
    'directory', 'downloads', 'jobs', 'turbo', 'p', 'settings',
    'drops', 'inventory', 'subscriptions', 'wallet', 'login',
    'signup', 'search', 'videos', 'following', 'prime', 'bits', 'moderator'
  ]);
  const slugMatch = (location.pathname || '').match(/^\/([a-zA-Z0-9_]{2,30})(?:\/)?$/);
  const parsedSlug = slugMatch ? slugMatch[1].toLowerCase() : '';

  const result = {
    url: location.href,
    currentChannelSlug: parsedSlug && !reservedRoutes.has(parsedSlug) ? parsedSlug : '',
    loggedOut: false,
    offline: false,
    offlineElementFound: false,
    isTargetGame: true,
    detectedGame: 'unknown',
    hasVideo: false,
    paused: true,
    muted: true,
    readyState: 0,
    currentTime: 0,
    videoHeight: 0,
    chatCollapsed: true,
    qualityDowngradeTriggered: false,
    playerError: ''
  };

  try {
    const bodyText = document.body && document.body.innerText ? document.body.innerText : '';

    // 1) Click mature content / content classification gate if present
    let gateClicked = false;
    const matureBtn = document.querySelector(
      'button[data-a-target="player-overlay-mature-accept"], button[data-a-target="content-classification-gate-overlay-start-watching-button"]'
    );
    if (matureBtn && !matureBtn.disabled) {
      matureBtn.click();
      gateClicked = true;
    } else {
      const buttons = Array.from(document.querySelectorAll('button'));
      for (const b of buttons) {
        const t = (b.innerText || '').trim();
        if (/^(Start Watching|시청 시작|시청 계속하기)$/i.test(t) && !b.disabled) {
          b.click();
          gateClicked = true;
          break;
        }
      }
    }

    // 2) Dismiss cookie consent banner
    const consentBtn = document.querySelector('button[data-a-target="consent-banner-accept"]');
    if (consentBtn) consentBtn.click();

    if (gateClicked) {
      await wait(1000);
    }

    // 3) Keep chat collapsed (only click when expanded)
    const collapseBtn = document.querySelector(
      'button[data-a-target="right-column__toggle-collapse-btn"]'
    );
    if (collapseBtn) {
      const aria = (collapseBtn.getAttribute('aria-label') || '').toLowerCase();
      const isStillExpanded =
        /collapse|접기|숨기기/.test(aria) && !/expand|펼치기|열기/.test(aria);
      if (isStillExpanded) {
        collapseBtn.click();
        result.chatCollapsed = false;
      } else {
        result.chatCollapsed = true;
      }
    } else {
      result.chatCollapsed = !Boolean(document.querySelector('[data-a-target="chat-scroller"]'));
    }

    // 4) Check login state
    if (
      location.pathname.startsWith('/login') ||
      document.querySelector('button[data-a-target="login-button"]')
    ) {
      result.loggedOut = true;
    }

    // 5) Check player error overlay
    const errEl = document.querySelector(
      '[data-a-target="player-overlay-content-gate"], .content-overlay-gate__content'
    );
    if (errEl) {
      const et = (errEl.innerText || '').trim();
      if (/#[1-5]\d{3}|network error|네트워크 오류|오류가 발생/i.test(et)) {
        result.playerError = et.slice(0, 120);
      }
    }

    // 6) Check live/offline indicators (strictly scoped to <main> so left-sidebar live channels never interfere)
    const mainEl = document.querySelector('main') || document.body;
    const mainText = mainEl && mainEl.innerText ? mainEl.innerText : '';
    const offlineEl = mainEl
      ? mainEl.querySelector(
          '.channel-status-info--offline, .home-offline-hero, [data-a-target="home-offline-hero"], [data-a-target="home-offline-carousel"], [data-a-target="offline-embeds-overlay"]'
        )
      : null;
    const liveBadge = mainEl
      ? mainEl.querySelector(
          '.live-indicator-container, [data-a-target="player-overlay-live-indicator"], .tw-channel-status-text-indicator, [data-a-target="animated-channel-viewers-count"]'
        )
      : null;
    const pathNow = location.pathname || '';
    const nonLiveRoute =
      /^\/videos\/\d+/i.test(pathNow) ||
      /^\/[a-zA-Z0-9_]{2,30}\/(home|videos|clips|schedule|about)\b/i.test(pathNow);

    result.offlineElementFound = Boolean(offlineEl) || nonLiveRoute;
    if (result.offlineElementFound) {
      result.offline = true;
    } else if (
      !liveBadge &&
      /(현재\s*오프라인|오프라인\s*상태|생방송이\s*아닙니다|is\s+offline|currently\s+offline)/i.test(
        mainText.slice(0, 2000)
      )
    ) {
      result.offline = true;
    }

    // 7) Verify streamer is playing matching Tarkov game (scoped to <main>, ignore Stream Together / guest-star links)
    const gameLinks = Array.from(
      (mainEl || document).querySelectorAll('a[data-a-target="stream-game-link"]')
    ).filter((a) => {
      const href = (a.getAttribute('href') || '').toLowerCase();
      return href.includes('/directory/category/') || href.includes('/directory/game/');
    });
    if (gameLinks.length > 0) {
      let matched = false;
      let bestGame = 'other';
      for (const a of gameLinks) {
        const g = classifyGame(a.getAttribute('href'), a.textContent || a.innerText);
        if (bestGame === 'other' && g !== 'other') bestGame = g;
        if (matchesMode(g, targetMode)) {
          matched = true;
          bestGame = g;
          break;
        }
      }
      result.detectedGame = bestGame;
      result.isTargetGame = matched;
    }

    // 8) Inspect active video element (handles multi-<video> DOM during ad breaks/raids),
    //    keep low volume (only unmute when userActivation permits so Chrome never pauses playback), & enforce 160p
    const mainVideos = mainEl ? Array.from(mainEl.querySelectorAll('video')) : [];
    const allVideos =
      mainVideos.length > 0 ? mainVideos : Array.from(document.querySelectorAll('video'));
    const canUnmute = Boolean(navigator.userActivation && navigator.userActivation.hasBeenActive);
    for (const v of allVideos) {
      try {
        if (v.volume > 0.05) v.volume = 0.01;
        if (v.muted && canUnmute) v.muted = false;
      } catch (_) {}
    }
    const video =
      allVideos.find((v) => !v.paused && Number(v.readyState || 0) >= 2) ||
      [...allVideos].sort((a, b) => Number(b.readyState || 0) - Number(a.readyState || 0))[0] ||
      null;
    if (video) {
      result.hasVideo = true;

      if (video.paused && !result.offline && !result.playerError) {
        try {
          await Promise.race([
            video.play().catch(async () => {
              // If Chrome Autoplay Policy blocks unmuted playback, fall back to muted playback
              video.muted = true;
              await video.play();
            }),
            wait(1200)
          ]);
          if (!video.paused) {
            await wait(250);
          }
        } catch (_) {}
      }
      result.paused = Boolean(video.paused);
      result.muted = Boolean(video.muted);
      result.readyState = Number(video.readyState || 0);
      result.currentTime = Number(video.currentTime || 0);
      result.videoHeight = Number(video.videoHeight || 0);

      const qKey = `__tarkovQualityAttempts_${location.pathname}`;
      const attempts = Number(window[qKey] || 0);
      const adPlaying = Boolean(
        (mainEl || document).querySelector(
          '[data-a-target="video-ad-label"], [data-a-target="video-ad-countdown"]'
        )
      );
      if (result.videoHeight > 240 && attempts < 3 && !adPlaying) {
        try {
          const settingsBtn = document.querySelector('button[data-a-target="player-settings-button"]');
          if (settingsBtn) {
            window[qKey] = attempts + 1;
            settingsBtn.click();
            setTimeout(() => {
              const qItem = document.querySelector(
                'button[data-a-target="player-settings-menu-item-quality"]'
              );
              if (qItem) {
                qItem.click();
                setTimeout(() => {
                  const options = Array.from(
                    document.querySelectorAll(
                      '[data-a-target="player-settings-menu"] [role="menuitemradio"], [data-a-target="player-settings-menu"] input[type="radio"]'
                    )
                  );
                  const target =
                    options.find((el) =>
                      /160p/i.test(el.innerText || el.parentElement?.innerText || '')
                    ) || options[options.length - 1];
                  if (target) target.click();
                  setTimeout(() => {
                    const s2 = document.querySelector(
                      'button[data-a-target="player-settings-button"]'
                    );
                    if (s2 && s2.getAttribute('aria-expanded') === 'true') s2.click();
                  }, 200);
                }, 300);
              }
            }, 300);
            result.qualityDowngradeTriggered = true;
          }
        } catch (_) {}
      }
    }
  } catch (e) {
    result.playerError = String(e);
  }

  return result;
}

export function extractChannelsFn() {
  const channels = [];
  const seen = new Set();
  const reserved = new Set([
    'directory',
    'downloads',
    'jobs',
    'turbo',
    'p',
    'settings',
    'drops',
    'inventory',
    'subscriptions',
    'wallet',
    'login',
    'signup',
    'search',
    'videos',
    'following',
    'prime',
    'bits'
  ]);

  const isOfficialDropTag = (txt) =>
    /^(drops\s*enabled|드롭스?\s*활성화(됨)?|drops)$/i.test((txt || '').trim());

  const parseViewers = (txt) => {
    try {
      const s = (txt || '').replace(/,/g, '');
      let m = s.match(/(\d+(?:\.\d+)?)\s*만/);
      if (m) return Math.round(parseFloat(m[1]) * 10000);
      m = s.match(/(\d+(?:\.\d+)?)\s*천/);
      if (m) return Math.round(parseFloat(m[1]) * 1000);
      m = s.match(/(\d+(?:\.\d+)?)\s*[kK]\b/);
      if (m) return Math.round(parseFloat(m[1]) * 1000);
      m = s.match(/시청자\s*(\d+)/);
      if (m) return parseInt(m[1], 10);
      m = s.match(/(\d+)\s*viewers?/i);
      if (m) return parseInt(m[1], 10);
    } catch (_) {}
    return 0;
  };

  const verifiedDrops = [];
  const fallback = [];
  let hasBsgLive = false;

  try {
    const cards = Array.from(
      document.querySelectorAll('article, [data-target="directory-first-item"], .tw-tower > div')
    );

    const extractSlugFromAnchor = (a) => {
      const href = a.getAttribute('href') || '';
      const m = href.match(/^\/([a-zA-Z0-9_]{2,30})(?:\/)?(?:\?.*)?$/);
      if (!m) return null;
      const slug = m[1].toLowerCase();
      if (reserved.has(slug)) return null;
      return slug;
    };

    for (const card of cards) {
      const link = card.querySelector(
        'a[data-a-target="preview-card-channel-link"], a[data-a-target="preview-card-image-link"], a[href^="/"]'
      );
      if (!link) continue;
      const slug = extractSlugFromAnchor(link);
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);

      const cardText = card.innerText || '';
      const viewers = parseViewers(cardText);
      const tagEls = Array.from(card.querySelectorAll('a[href*="/tags/"], button, .tw-tag, span'));
      const hasOfficialTag = tagEls.some((el) => isOfficialDropTag(el.innerText));
      if (slug === 'battlestategames') hasBsgLive = true;

      if (hasOfficialTag) {
        verifiedDrops.push({ slug, viewers });
      } else {
        fallback.push({ slug, viewers });
      }
    }

    if (verifiedDrops.length === 0 && fallback.length === 0) {
      const links = Array.from(
        document.querySelectorAll(
          'a[data-a-target="preview-card-channel-link"], a[data-a-target="preview-card-image-link"]'
        )
      );
      for (const link of links) {
        const slug = extractSlugFromAnchor(link);
        if (slug && !seen.has(slug)) {
          seen.add(slug);
          fallback.push({ slug, viewers: 0 });
        }
      }
    }

    verifiedDrops.sort((a, b) => b.viewers - a.viewers);
    fallback.sort((a, b) => b.viewers - a.viewers);

    const combined = verifiedDrops.concat(fallback);
    for (const item of combined.slice(0, 20)) {
      channels.push(item.slug);
    }
  } catch (_) {}

  return {
    url: location.href,
    channels,
    verifiedDropCount: verifiedDrops.length,
    hasBsgLive,
    dropsLikelyActive: verifiedDrops.length >= 2 || hasBsgLive
  };
}

export function checkTarkovCampaignFn(targetMode) {
  const classifyGame = (href, text) => {
    const h = (href || '').toLowerCase();
    const t = (text || '').toLowerCase();
    if (
      h.includes('escape-from-tarkov-arena') ||
      /tarkov\s*[:\-]?\s*arena|타르코프\s*[:\-]?\s*아레나/.test(t)
    ) {
      return 'arena';
    }
    if (
      h.includes('escape-from-tarkov') ||
      /escape\s*from\s*tarkov|이스케이프\s*프롬\s*타르코프|\btarkov\b/.test(t)
    ) {
      return 'eft';
    }
    return 'other';
  };

  const out = {
    url: location.href,
    loggedOut: false,
    active: false,
    eftActive: false,
    arenaActive: false,
    eftTitle: '',
    arenaTitle: '',
    totalCampaigns: 0
  };

  try {
    const main = document.querySelector('main') || document.body;
    const mainText = main && main.innerText ? main.innerText : '';

    if (
      location.pathname.startsWith('/login') ||
      document.querySelector('button[data-a-target="login-button"]') ||
      /로그인해야 합니다|log in to view|you must be logged in/i.test(mainText)
    ) {
      out.loggedOut = true;
      return out;
    }

    const accordions = Array.from(
      main.querySelectorAll(
        'button[aria-expanded], .accordion-header, [data-test-selector*="DropsCampaign"], a[href*="escape-from-tarkov"]'
      )
    );
    out.totalCampaigns = accordions.length;

    const inspectText = (href, txt) => {
      const g = classifyGame(href, txt);
      if (g === 'arena' && !out.arenaActive) {
        out.arenaActive = true;
        out.arenaTitle = (txt || 'Escape from Tarkov: Arena').slice(0, 110);
      } else if (g === 'eft' && !out.eftActive) {
        out.eftActive = true;
        out.eftTitle = (txt || 'Escape from Tarkov').slice(0, 110);
      }
    };

    for (const el of accordions) {
      const href = el.getAttribute ? el.getAttribute('href') || '' : '';
      const txt = (el.innerText || '').replace(/\s+/g, ' ').trim();
      if (href || txt) inspectText(href, txt);
    }

    if (!out.eftActive && !out.arenaActive) {
      const candidates = Array.from(main.querySelectorAll('h3, h4, h5, p, a, button, span'));
      for (const el of candidates) {
        const href = el.getAttribute ? el.getAttribute('href') || '' : '';
        const txt = (el.innerText || '').replace(/\s+/g, ' ').trim();
        if (href.includes('escape-from-tarkov') || (txt.length >= 6 && txt.length <= 160)) {
          inspectText(href, txt);
        }
      }
    }

    if (targetMode === 'eft') {
      out.active = out.eftActive;
    } else if (targetMode === 'arena') {
      out.active = out.arenaActive;
    } else {
      out.active = out.eftActive || out.arenaActive;
    }
  } catch (_) {}

  return out;
}

export function scanInventoryFn(targetMode) {
  const classifyGame = (href, text) => {
    const h = (href || '').toLowerCase();
    const t = (text || '').toLowerCase();
    if (
      h.includes('escape-from-tarkov-arena') ||
      /tarkov\s*[:\-]?\s*arena|타르코프\s*[:\-]?\s*아레나/.test(t)
    ) {
      return 'arena';
    }
    if (
      h.includes('escape-from-tarkov') ||
      /escape\s*from\s*tarkov|이스케이프\s*프롬\s*타르코프|\btarkov\b/.test(t)
    ) {
      return 'eft';
    }
    return 'other';
  };
  const matchesMode = (gameKey, mode) => {
    if (mode === 'both') return gameKey === 'eft' || gameKey === 'arena';
    return gameKey === mode;
  };

  const out = {
    url: location.href,
    loggedOut: false,
    targetFound: false,
    eftInProgress: false,
    arenaInProgress: false,
    needsAccountLink: false,
    readyToClaimCount: 0,
    inProgressDropCount: 0,
    claimedInCampaignCount: 0,
    completedDropCount: 0,
    totalDropCount: 0,
    maxProgressPct: -1,
    readyDrops: [],
    claimedDrops: [],
    inProgressDrops: [],
    campaignTitles: [],
    progressSummaries: [],
    campaignSignature: '',
    activeWindowStartAt: 0,
    activeWindowEndAt: 0,
    campaignDateLabel: '',
    skippedExpiredCount: 0
  };

  try {
    const main = document.querySelector('main') || document.body;
    const mainText = main && main.innerText ? main.innerText : '';
    if (
      location.pathname.startsWith('/login') ||
      document.querySelector('button[data-a-target="login-button"]') ||
      /로그인해야 합니다|log in to view|you must be logged in/i.test(mainText)
    ) {
      out.loggedOut = true;
      return out;
    }

    const normText = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const isExcludedBtnText = (txt) =>
      /(연결|연동|해제|connect|disconnect|구독|subscrib|prime|프라임|선물|gift|bits|비트|터보|turbo|자세히|learn\s*more|정보|info|이동|go\s*to|참여|participat|닫기|close|취소|cancel)/i.test(
        txt
      );
    const isClaimBtnText = (txt) =>
      /^(claim\s*now|claim\s*drop|claim\s*reward|지금\s*받기|드롭\s*받기|드롭스\s*받기|보상\s*받기|지금\s*수령|드롭\s*수령)$/i.test(
        txt
      );
    const isClaimButton = (btn) => {
      if (!btn) return false;
      const label = normText(btn.innerText || btn.textContent || btn.getAttribute('aria-label') || '');
      if (isExcludedBtnText(label)) return false;
      if (isClaimBtnText(label)) return true;
      const selfDts = btn.getAttribute('data-test-selector') || '';
      const parentDtsEl = btn.closest ? btn.closest('[data-test-selector*="claim" i]') : null;
      const dts =
        selfDts + ' ' + (parentDtsEl ? parentDtsEl.getAttribute('data-test-selector') || '' : '');
      if (/claim/i.test(dts) && /(claim|받기|수령)/i.test(label)) return true;
      return false;
    };
    const isButtonClickable = (btn) => {
      if (!btn || btn.disabled) return false;
      if (btn.getAttribute('aria-disabled') === 'true') return false;
      if (btn.closest && btn.closest('a[href]')) return false;
      const style = window.getComputedStyle ? window.getComputedStyle(btn) : null;
      if (
        style &&
        (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none')
      ) {
        return false;
      }
      return true;
    };
    const isExcludedAncestor = (el) => {
      if (!el || !el.tagName) return true;
      const tag = el.tagName.toUpperCase();
      if (tag === 'MAIN' || tag === 'BODY' || tag === 'HTML' || tag === 'HEADER' || tag === 'NAV') {
        return true;
      }
      if (el.getAttribute && el.getAttribute('role') === 'navigation') return true;
      const t = el.innerText || '';
      if (t.length > 12000) return true;
      if (/(진행\s*중|in\s*progress)/i.test(t) && /(수령함|획득한\s*보상|claimed)/i.test(t) && t.length > 2500) {
        return true;
      }
      const endMatches = t.match(/종료\s*날짜|ends\s*on|end\s*date/gi);
      if (endMatches && endMatches.length > 1) return true;
      const infoMatches = t.match(/드롭\s*정보|about\s*this\s*drop/gi);
      if (infoMatches && infoMatches.length > 1) return true;
      return false;
    };
    const extractRewardHint = (btn, label, limitContainer) => {
      let cur = btn.parentElement;
      for (let i = 0; i < 6 && cur && cur !== limitContainer; i++) {
        const siblingClaims = Array.from(cur.querySelectorAll('button')).filter((b) =>
          isClaimButton(b)
        ).length;
        if (siblingClaims > 1) break;
        const t = normText((cur.innerText || '').replace(label, ''));
        if (t.length >= 2 && t.length <= 220) {
          return t.slice(0, 60);
        }
        cur = cur.parentElement;
      }
      return '';
    };

    const matchedNodes = new Map();
    const categoryLinks = Array.from(main.querySelectorAll('a[href*="/directory/category/"]'));
    for (const a of categoryLinks) {
      const gKey = classifyGame(a.getAttribute('href'), a.innerText);
      if (!matchesMode(gKey, targetMode)) continue;

      let node = a;
      let bestNode = null;
      let bestMetric = 0;
      let fallbackNode = null;

      for (let i = 0; i < 10 && node && node.parentElement; i++) {
        node = node.parentElement;
        if (isExcludedAncestor(node)) break;
        const otherGames = node.querySelectorAll('a[href*="/directory/category/"]');
        const uniqueGames = new Set(Array.from(otherGames).map((x) => x.getAttribute('href')));
        if (uniqueGames.size > 1) break;

        const claimCount = Array.from(node.querySelectorAll('button')).filter((b) =>
          isClaimButton(b)
        ).length;
        const barCount = node.querySelectorAll('[role="progressbar"]').length;
        const metric = claimCount * 10 + barCount;
        if (metric > bestMetric) {
          bestMetric = metric;
          bestNode = node;
        } else if (
          !fallbackNode &&
          (/\d{1,3}%/.test(node.innerText || '') || /campaign/i.test(node.className || ''))
        ) {
          fallbackNode = node;
        }
      }

      const chosen = bestNode || fallbackNode;
      if (chosen) matchedNodes.set(chosen, gKey);
    }

    if (matchedNodes.size === 0) {
      const sections = Array.from(
        main.querySelectorAll('.inventory-campaign-section, [data-test-selector*="Campaign"], section')
      );
      for (const sec of sections) {
        if (isExcludedAncestor(sec)) continue;
        const txt = sec.innerText || '';
        if (txt.length >= 6000) continue;
        const gKey = classifyGame('', txt);
        if (!matchesMode(gKey, targetMode)) continue;
        const otherGames = sec.querySelectorAll('a[href*="/directory/category/"]');
        const uniqueGames = new Set(Array.from(otherGames).map((x) => x.getAttribute('href')));
        if (uniqueGames.size <= 1) matchedNodes.set(sec, gKey);
      }
    }

    const entries = Array.from(matchedNodes.entries()).filter(
      ([c], idx, arr) => !arr.some(([other], j) => j !== idx && other.contains(c) && other !== c)
    );

    const nowMs = Date.now();
    const parseDateWindowDom = (rawText) => {
      const text = String(rawText || '').replace(/\s+/g, ' ').trim();
      if (!text) return { parsed: false, isActive: true, startMs: null, endMs: null };
      if (/(?:종료됨|만료됨|\bended\b|\bexpired\b)/i.test(text)) {
        return { parsed: true, isActive: false, startMs: null, endMs: nowMs - 1 };
      }

      let tzOffsetMin = null;
      const tzMatch = text.match(/\b(?:GMT|UTC)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?\b/i);
      if (tzMatch) {
        const sign = tzMatch[1] === '-' ? -1 : 1;
        tzOffsetMin = sign * (parseInt(tzMatch[2], 10) * 60 + parseInt(tzMatch[3] || '0', 10));
      } else if (/\bKST\b/i.test(text)) {
        tzOffsetMin = 540;
      } else if (/\b(?:UTC|GMT)\b/i.test(text)) {
        tzOffsetMin = 0;
      }

      const nowYear = new Date(nowMs).getFullYear();
      const toEpoch = (y, mo, d, hh, mm, ss, ms) =>
        tzOffsetMin !== null
          ? Date.UTC(y, mo - 1, d, hh, mm, ss, ms) - tzOffsetMin * 60 * 1000
          : new Date(y, mo - 1, d, hh, mm, ss, ms).getTime();
      const inferYear = (mo, d, hh, mm) => {
        let bestY = nowYear;
        let bestDiff = Infinity;
        for (const y of [nowYear - 1, nowYear, nowYear + 1]) {
          const diff = Math.abs(toEpoch(y, mo, d, hh, mm, 0, 0) - nowMs);
          if (diff < bestDiff) {
            bestDiff = diff;
            bestY = y;
          }
        }
        return bestY;
      };
      const normHr = (h, mer) => {
        let hh = Number(h);
        const m = String(mer || '').toUpperCase();
        if (m === '오전' || m === 'AM') {
          if (hh === 12) hh = 0;
        } else if (m === '오후' || m === 'PM') {
          if (hh < 12) hh += 12;
        }
        return hh;
      };

      const tokens = [];
      const pushTok = (idx, rawY, mo, d, hasT, hh, mm) => {
        if (mo < 1 || mo > 12 || d < 1 || d > 31) return;
        const h = hasT ? hh : 0;
        const mi = hasT ? mm : 0;
        const y = rawY ? Number(rawY) : inferYear(mo, d, h, mi);
        tokens.push({ idx, y, mo, d, hasT, h, mi });
      };

      const koRe =
        /(?:(\d{4})\s*년\s*)?(\d{1,2})\s*월\s*(\d{1,2})\s*일(?:\s*\([^)]*\))?(?:\s*(오전|오후)?\s*(\d{1,2})\s*:\s*(\d{2}))?/g;
      for (const m of text.matchAll(koRe)) {
        const hasT = Boolean(m[5]);
        pushTok(m.index, m[1], parseInt(m[2], 10), parseInt(m[3], 10), hasT, hasT ? normHr(m[5], m[4]) : 0, hasT ? parseInt(m[6], 10) : 0);
      }
      if (tokens.length === 0) {
        const numRe =
          /(\d{4})[.\-/]\s*(\d{1,2})[.\-/]\s*(\d{1,2})\.?(?:\s*(오전|오후)?\s*(\d{1,2})\s*:\s*(\d{2})(?:\s*(AM|PM))?)?/gi;
        for (const m of text.matchAll(numRe)) {
          const hasT = Boolean(m[5]);
          pushTok(m.index, m[1], parseInt(m[2], 10), parseInt(m[3], 10), hasT, hasT ? normHr(m[5], m[4] || m[7]) : 0, hasT ? parseInt(m[6], 10) : 0);
        }
      }
      if (tokens.length === 0) {
        const mMap = {
          jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
          jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
        };
        const enRe =
          /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?(?:,?\s*(\d{1,2}):(\d{2})(?:\s*(AM|PM))?)?/gi;
        for (const m of text.matchAll(enRe)) {
          const hasT = Boolean(m[4]);
          pushTok(m.index, m[3], mMap[m[1].slice(0, 3).toLowerCase()], parseInt(m[2], 10), hasT, hasT ? normHr(m[4], m[6]) : 0, hasT ? parseInt(m[5], 10) : 0);
        }
      }

      if (tokens.length === 0) return { parsed: false, isActive: true, startMs: null, endMs: null };
      tokens.sort((a, b) => a.idx - b.idx);
      const tokMs = (t, asEnd) =>
        t.hasT
          ? toEpoch(t.y, t.mo, t.d, t.h, t.mi, 0, 0)
          : asEnd
            ? toEpoch(t.y, t.mo, t.d, 23, 59, 59, 999)
            : toEpoch(t.y, t.mo, t.d, 0, 0, 0, 0);

      if (tokens.length >= 2) {
        const startMs = tokMs(tokens[0], false);
        const endMs = tokMs(tokens[1], true);
        return { parsed: true, isActive: nowMs >= startMs && nowMs < endMs, startMs, endMs };
      }
      const isEndHint = /(?:종료|까지|마감|\bends?\b|\buntil\b|\bbefore\b)/i.test(text);
      const isStartHint = /(?:시작|부터|\bstarts?\b|\bfrom\b)/i.test(text);
      if (isEndHint || !isStartHint) {
        const endMs = tokMs(tokens[0], true);
        return { parsed: true, isActive: nowMs < endMs, startMs: null, endMs };
      }
      const startMs = tokMs(tokens[0], false);
      return { parsed: true, isActive: nowMs >= startMs, startMs, endMs: null };
    };

    const usedNameCounts = new Map();
    const sigParts = [];
    const activeStarts = [];
    const activeEnds = [];
    let readyIdx = 0;
    let activeEntryCount = 0;

    for (const [container, gKey] of entries) {
      const gameTag = gKey === 'arena' ? '[아레나]' : '[본편]';
      const cText = container.innerText || '';

      // Check campaign header dates strictly so expired previous-day campaigns are skipped
      const headerSlice = cText.slice(0, 650);
      const dateWin = parseDateWindowDom(headerSlice);
      if (dateWin.parsed && !dateWin.isActive) {
        out.skippedExpiredCount += 1;
        continue;
      }

      activeEntryCount += 1;
      if (dateWin.startMs) activeStarts.push(dateWin.startMs);
      if (dateWin.endMs) activeEnds.push(dateWin.endMs);

      const firstLine = normText(
        cText
          .split('\n')
          .map((x) => x.trim())
          .filter(Boolean)[0] || ''
      );
      if (firstLine && firstLine.length <= 90) {
        out.campaignTitles.push(gameTag + ' ' + firstLine);
      }
      sigParts.push(
        `${gKey}|${firstLine.slice(0, 60)}|${dateWin.startMs || ''}|${dateWin.endMs || ''}`
      );

      if (/연결|connect/i.test(cText) && /계정|account|게임\s*계정/i.test(cText)) {
        const connectEl = Array.from(container.querySelectorAll('a, button')).find((el) =>
          /^(연결|연동|connect)$/i.test(normText(el.innerText))
        );
        if (connectEl) out.needsAccountLink = true;
      }

      const buttons = Array.from(container.querySelectorAll('button'));
      const handledBtns = new Set();
      const claimBtnsInContainer = [];
      for (const btn of buttons) {
        if (handledBtns.has(btn)) continue;
        handledBtns.add(btn);
        const label = normText(btn.innerText || btn.textContent || btn.getAttribute('aria-label') || '');
        if (isButtonClickable(btn) && isClaimButton(btn)) {
          claimBtnsInContainer.push(btn);
          const rewardHint = extractRewardHint(btn, label, container);
          const baseLabel = gameTag + ' ' + (rewardHint || 'Tarkov Drop #' + (readyIdx + 1));
          const seenCount = (usedNameCounts.get(baseLabel) || 0) + 1;
          usedNameCounts.set(baseLabel, seenCount);
          const fullLabel = seenCount > 1 ? `${baseLabel} (${seenCount})` : baseLabel;
          readyIdx += 1;
          out.readyToClaimCount += 1;
          out.readyDrops.push(fullLabel);
        }
      }

      let hasIncomplete = false;
      let containerInProgress = 0;
      let containerClaimed = 0;

      const readProgressPct = (el) => {
        if (!el) return null;
        const ariaNow = el.getAttribute && el.getAttribute('aria-valuenow');
        if (ariaNow !== null && ariaNow !== '') {
          const p = parseFloat(ariaNow);
          if (!isNaN(p)) return p <= 1 && ariaNow.indexOf('.') !== -1 ? Math.round(p * 100) : Math.round(p);
        }
        if (el.tagName && el.tagName.toUpperCase() === 'PROGRESS') {
          const v = parseFloat(el.getAttribute('value'));
          const m = parseFloat(el.getAttribute('max') || '100');
          if (!isNaN(v) && !isNaN(m) && m > 0) return Math.round((v / m) * 100);
        }
        return null;
      };

      const extractPctFromText = (txt) => {
        const m = (txt || '').match(/(\d{1,3})\s*%/);
        if (!m) return null;
        const p = parseInt(m[1], 10);
        return isNaN(p) ? null : p;
      };

      const bars = Array.from(container.querySelectorAll('progress, [role="progressbar"]'));

      // Strategy 1: Inspect the rewards grid tiles directly
      let gridHandled = false;
      const anchorEl = bars[0] || claimBtnsInContainer[0];
      if (anchorEl) {
        let tile = anchorEl;
        for (let k = 0; k < 6 && tile && tile.parentElement && tile.parentElement !== container; k++) {
          const p = tile.parentElement;
          const pChildren = Array.from(p.children || []);
          const rewardTiles = pChildren.filter((ch) => {
            const t = normText(ch.innerText || '');
            const hasBar = Boolean(ch.querySelector && ch.querySelector('progress, [role="progressbar"]'));
            const hasClaim = Boolean(
              ch.querySelector && Array.from(ch.querySelectorAll('button')).some((b) => isClaimButton(b))
            );
            const hasPct = /\d{1,3}\s*%/.test(t);
            const hasMedia = Boolean(ch.querySelector && ch.querySelector('img, svg'));
            return hasBar || hasClaim || hasPct || (hasMedia && t.length >= 2 && t.length <= 120);
          });
          if (
            rewardTiles.length >= Math.max(1, claimBtnsInContainer.length, bars.length) &&
            rewardTiles.length <= 30
          ) {
            gridHandled = true;
            for (const ch of rewardTiles) {
              const chTxt = normText(ch.innerText || '');
              const chHasClaim = Array.from(ch.querySelectorAll('button')).some(
                (b) => isButtonClickable(b) && isClaimButton(b)
              );
              if (chHasClaim) continue;

              // Skip paid subscription-only reward tiles (no watch-time requirement)
              const isPaidSubOnly =
                /(구독권|구독\s*선물|gift\s*a?\s*sub|new\s*recurring\s*sub|subscribe)/i.test(chTxt) &&
                !/\d+\s*(분|시간|min|hr|hour)/i.test(chTxt);
              if (isPaidSubOnly) continue;

              const chBar = ch.querySelector('progress, [role="progressbar"]');
              let pct = readProgressPct(chBar);
              if (pct === null) pct = extractPctFromText(chTxt);

              if (pct !== null && pct < 100) {
                hasIncomplete = true;
                containerInProgress += 1;
                if (pct > out.maxProgressPct) out.maxProgressPct = pct;
                const entry = gameTag + ' ' + (chTxt.slice(0, 56) || pct + '%');
                out.progressSummaries.push(entry);
                out.inProgressDrops.push(entry);
              } else if (pct !== null && pct >= 100) {
                containerClaimed += 1;
                out.claimedDrops.push(gameTag + ' ' + (chTxt.slice(0, 56) || '100%'));
              } else if (
                /수령함|수령\s*완료|획득|claimed|완료/i.test(chTxt) ||
                (ch.querySelector('svg') && !chBar)
              ) {
                containerClaimed += 1;
                out.claimedDrops.push(
                  gameTag + ' ' + (chTxt.slice(0, 56) || '수령 완료 #' + containerClaimed)
                );
              }
            }
            break;
          }
          tile = p;
        }
      }

      // Strategy 2: Fallback via progressbar elements
      if (!gridHandled) {
        for (const bar of bars) {
          const pct = readProgressPct(bar);
          if (pct !== null) {
            let cardTxt = '';
            let cur = bar.parentElement;
            for (let k = 0; k < 5 && cur && cur !== container; k++) {
              const barCountHere = cur.querySelectorAll('progress, [role="progressbar"]').length;
              if (barCountHere > 1) break;
              const t = normText(cur.innerText || '');
              if (t.length >= 2 && t.length <= 120) cardTxt = t;
              cur = cur.parentElement;
            }
            const summaryEntry = gameTag + ' ' + (cardTxt.slice(0, 56) || pct + '%');
            if (pct < 100) {
              hasIncomplete = true;
              containerInProgress += 1;
              if (pct > out.maxProgressPct) out.maxProgressPct = pct;
              out.progressSummaries.push(summaryEntry);
              out.inProgressDrops.push(summaryEntry);
            } else {
              containerClaimed += 1;
              out.claimedDrops.push(summaryEntry);
            }
          }
        }
      }

      // Strategy 3: Text percentage fallback
      if (containerInProgress === 0) {
        const pctMatches = cText.match(/\b(\d{1,2})\s*%/g);
        if (pctMatches && pctMatches.length > 0) {
          for (const m of pctMatches) {
            const pct = parseInt(m, 10);
            if (!isNaN(pct) && pct < 100) {
              hasIncomplete = true;
              containerInProgress += 1;
              if (pct > out.maxProgressPct) out.maxProgressPct = pct;
            }
          }
          const summaryEntry = gameTag + ' 진행률 ' + pctMatches.slice(0, 4).join(' / ');
          out.progressSummaries.push(summaryEntry);
          out.inProgressDrops.push(summaryEntry);
        }
      }

      out.inProgressDropCount += containerInProgress;
      out.claimedInCampaignCount += containerClaimed;

      if (hasIncomplete) {
        if (gKey === 'arena') out.arenaInProgress = true;
        if (gKey === 'eft') out.eftInProgress = true;
      }
    }

    out.targetFound = activeEntryCount > 0;
    out.campaignSignature = sigParts.sort().join('||');
    out.activeWindowStartAt = activeStarts.length > 0 ? Math.min(...activeStarts) : 0;
    out.activeWindowEndAt = activeEnds.length > 0 ? Math.min(...activeEnds) : 0;
    const fmtMd = (ms) => {
      if (!ms) return '';
      const d = new Date(ms);
      return `${d.getMonth() + 1}/${d.getDate()}`;
    };
    const sLbl = fmtMd(out.activeWindowStartAt);
    const eLbl = fmtMd(out.activeWindowEndAt);
    out.campaignDateLabel = sLbl && eLbl ? (sLbl === eLbl ? sLbl : `${sLbl}~${eLbl}`) : eLbl ? `~${eLbl}` : sLbl ? `${sLbl}~` : '';

    out.completedDropCount = out.readyToClaimCount + out.claimedInCampaignCount;
    out.totalDropCount = out.inProgressDropCount + out.completedDropCount;
  } catch (e) {
    out.progressSummaries.push('파싱 오류: ' + String(e));
  }

  return out;
}

/**
 * User-initiated hybrid drop claimer executed in a real Twitch inventory tab.
 * Clicks official Twitch React "Claim / 지금 받기" buttons sequentially and verifies completion.
 */
export async function claimReadyDropsFn(targetMode) {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const normText = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const classifyGame = (href, text) => {
    const h = (href || '').toLowerCase();
    const t = (text || '').toLowerCase();
    if (
      h.includes('escape-from-tarkov-arena') ||
      /tarkov\s*[:\-]?\s*arena|타르코프\s*[:\-]?\s*아레나/.test(t)
    ) {
      return 'arena';
    }
    if (
      h.includes('escape-from-tarkov') ||
      /escape\s*from\s*tarkov|이스케이프\s*프롬\s*타르코프|\btarkov\b/.test(t)
    ) {
      return 'eft';
    }
    return 'other';
  };
  const matchesMode = (gameKey, mode) => {
    if (mode === 'both') return gameKey === 'eft' || gameKey === 'arena';
    return gameKey === mode;
  };
  const isExcludedBtnText = (txt) =>
    /(연결|연동|해제|connect|disconnect|구독|subscrib|prime|프라임|선물|gift|bits|비트|터보|turbo|자세히|learn\s*more|정보|info|이동|go\s*to|참여|participat|닫기|close|취소|cancel)/i.test(
      txt
    );
  const isClaimBtnText = (txt) =>
    /^(claim\s*now|claim\s*drop|claim\s*reward|지금\s*받기|드롭\s*받기|드롭스\s*받기|보상\s*받기|지금\s*수령|드롭\s*수령)$/i.test(
      txt
    );
  const isClaimButton = (btn) => {
    if (!btn) return false;
    const label = normText(btn.innerText || btn.textContent || btn.getAttribute('aria-label') || '');
    if (isExcludedBtnText(label)) return false;
    if (isClaimBtnText(label)) return true;
    const selfDts = btn.getAttribute('data-test-selector') || '';
    const parentDtsEl = btn.closest ? btn.closest('[data-test-selector*="claim" i]') : null;
    const dts =
      selfDts + ' ' + (parentDtsEl ? parentDtsEl.getAttribute('data-test-selector') || '' : '');
    if (/claim/i.test(dts) && /(claim|받기|수령)/i.test(label)) return true;
    return false;
  };
  const isButtonClickable = (btn) => {
    if (!btn || !btn.isConnected || btn.disabled) return false;
    if (btn.getAttribute('aria-disabled') === 'true') return false;
    if (btn.closest && btn.closest('a[href]')) return false;
    const style = window.getComputedStyle ? window.getComputedStyle(btn) : null;
    if (
      style &&
      (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none')
    ) {
      return false;
    }
    return true;
  };
  const isExcludedAncestor = (el) => {
    if (!el || !el.tagName) return true;
    const tag = el.tagName.toUpperCase();
    if (tag === 'MAIN' || tag === 'BODY' || tag === 'HTML' || tag === 'HEADER' || tag === 'NAV') {
      return true;
    }
    const t = el.innerText || '';
    if (t.length > 12000) return true;
    const endMatches = t.match(/종료\s*날짜|ends\s*on|end\s*date/gi);
    if (endMatches && endMatches.length > 1) return true;
    return false;
  };
  const extractRewardHint = (btn, label, limitContainer) => {
    let cur = btn.parentElement;
    for (let i = 0; i < 6 && cur && cur !== limitContainer; i++) {
      const siblingClaims = Array.from(cur.querySelectorAll('button')).filter((b) =>
        isClaimButton(b)
      ).length;
      if (siblingClaims > 1) break;
      const t = normText((cur.innerText || '').replace(label, ''));
      if (t.length >= 2 && t.length <= 220) return t.slice(0, 60);
      cur = cur.parentElement;
    }
    return '';
  };

  const findMatchingButtons = () => {
    const main = document.querySelector('main') || document.body;
    const matchedNodes = new Map();
    const categoryLinks = Array.from(main.querySelectorAll('a[href*="/directory/category/"]'));
    for (const a of categoryLinks) {
      const gKey = classifyGame(a.getAttribute('href'), a.innerText);
      if (!matchesMode(gKey, targetMode)) continue;
      let node = a;
      let bestNode = null;
      let bestMetric = 0;
      for (let i = 0; i < 10 && node && node.parentElement; i++) {
        node = node.parentElement;
        if (isExcludedAncestor(node)) break;
        const otherGames = node.querySelectorAll('a[href*="/directory/category/"]');
        const uniqueGames = new Set(Array.from(otherGames).map((x) => x.getAttribute('href')));
        if (uniqueGames.size > 1) break;
        const claimCount = Array.from(node.querySelectorAll('button')).filter((b) =>
          isClaimButton(b)
        ).length;
        if (claimCount > bestMetric) {
          bestMetric = claimCount;
          bestNode = node;
        }
      }
      if (bestNode) matchedNodes.set(bestNode, gKey);
    }

    if (matchedNodes.size === 0) {
      const sections = Array.from(
        main.querySelectorAll('.inventory-campaign-section, [data-test-selector*="Campaign"], section')
      );
      for (const sec of sections) {
        if (isExcludedAncestor(sec)) continue;
        const gKey = classifyGame('', sec.innerText || '');
        if (!matchesMode(gKey, targetMode)) continue;
        matchedNodes.set(sec, gKey);
      }
    }

    const entries = Array.from(matchedNodes.entries()).filter(
      ([c], idx, arr) => !arr.some(([other], j) => j !== idx && other.contains(c) && other !== c)
    );

    const targets = [];
    const seenBtns = new Set();
    for (const [container, gKey] of entries) {
      const gameTag = gKey === 'arena' ? '[아레나]' : '[본편]';
      for (const btn of Array.from(container.querySelectorAll('button'))) {
        if (seenBtns.has(btn)) continue;
        if (isButtonClickable(btn) && isClaimButton(btn)) {
          seenBtns.add(btn);
          const label = normText(
            btn.innerText || btn.textContent || btn.getAttribute('aria-label') || ''
          );
          const hint = extractRewardHint(btn, label, container) || 'Tarkov Drop';
          targets.push({ btn, name: `${gameTag} ${hint}` });
        }
      }
    }
    return targets;
  };

  const main = document.querySelector('main') || document.body;
  const mainText = main && main.innerText ? main.innerText : '';
  if (
    location.pathname.startsWith('/login') ||
    document.querySelector('button[data-a-target="login-button"]') ||
    /로그인해야 합니다|log in to view|you must be logged in/i.test(mainText)
  ) {
    return {
      loggedOut: true,
      attempted: 0,
      claimedCount: 0,
      remainingCount: 0,
      claimedNames: [],
      errorReason: '트위치 로그인 세션이 만료되었습니다.'
    };
  }

  const initialTargets = findMatchingButtons().slice(0, 20);
  if (initialTargets.length === 0) {
    return {
      loggedOut: false,
      attempted: 0,
      claimedCount: 0,
      remainingCount: 0,
      claimedNames: [],
      errorReason: ''
    };
  }

  const clickedNames = [];
  for (let i = 0; i < initialTargets.length; i++) {
    const { btn, name } = initialTargets[i];
    if (!isButtonClickable(btn)) continue;
    try {
      btn.scrollIntoView({ block: 'center', behavior: 'instant' });
      const rect = btn.getBoundingClientRect();
      const opts = {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2
      };
      btn.dispatchEvent(new MouseEvent('mousedown', opts));
      btn.dispatchEvent(new MouseEvent('mouseup', opts));
      btn.click();
      clickedNames.push(name);
    } catch (_) {}
    if (i < initialTargets.length - 1) {
      await sleep(1200);
    }
  }

  // Wait for Twitch GQL mutation responses to settle and React UI to re-render
  await sleep(2500);

  const remainingTargets = findMatchingButtons();
  let errorReason = '';
  try {
    const alertEls = Array.from(
      document.querySelectorAll('[role="alert"], .tw-toast, [data-a-target*="error" i]')
    );
    for (const el of alertEls) {
      const txt = normText(el.innerText || '');
      if (
        txt.length >= 4 &&
        /오류|실패|받을 수 없|수령할 수 없|error|failed|unable|try again|integrity/i.test(txt)
      ) {
        errorReason = txt.slice(0, 140);
        break;
      }
    }
  } catch (_) {}

  const attempted = clickedNames.length;
  const remainingCount = remainingTargets.length;
  const claimedCount = Math.max(0, attempted - remainingCount);

  return {
    loggedOut: false,
    attempted,
    claimedCount,
    remainingCount,
    claimedNames: clickedNames,
    errorReason
  };
}
