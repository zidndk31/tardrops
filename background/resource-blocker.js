/**
 * Declarative Net Request (MV3) resource blocker ported from ResourceBlocker.kt.
 * Rules are strictly scoped to extension-managed tabIds via updateSessionRules,
 * leaving the user's normal Twitch browsing tabs 100% untouched.
 *
 * MV3 resilience: hydrates active tab sets from existing browser session rules
 * whenever the service worker wakes up from idle termination.
 */

export const CRITICAL_ALLOW_DOMAINS = Object.freeze([
  'gql.twitch.tv',
  'usher.ttvnw.net',
  'hls.ttvnw.net',
  'ttvnw.net',
  'spade.twitch.tv',
  'countess.twitch.tv',
  'pubsub-edge.twitch.tv',
  'hermes.twitch.tv',
  'passport.twitch.tv',
  'id.twitch.tv'
]);

export const BLOCKED_TRACKER_DOMAINS = Object.freeze([
  'ext-twitch.tv',
  'doubleclick.net',
  'googlesyndication.com',
  'google-analytics.com',
  'googletagmanager.com',
  'scorecardresearch.com',
  'imrworldwide.com',
  'amazon-adsystem.com',
  'branch.io',
  'sentry.io',
  'cookielaw.org',
  'onetrust.com',
  'bttv.net',
  '7tv.app',
  'frankerfacez.com',
  'collector.github.com',
  'gstatic.com',
  'vod-secure.twitch.tv'
]);

export const TWITCH_STATIC_ASSET_DOMAINS = Object.freeze([
  'static.twitchcdn.net',
  'assets.twitch.tv'
]);

export const CLAIM_SAFE_BLOCK_DOMAINS = Object.freeze([
  'static-cdn.jtvnw.net',
  'bttv.net',
  '7tv.app',
  'frankerfacez.com'
]);

function normalizeTabIds(ids) {
  return Array.from(
    new Set((ids || []).filter((id) => Number.isInteger(id) && id > 0))
  );
}

/**
 * Pure rule builder (tested directly by tests/unit-tests.html).
 */
export function buildDnrRulesForTabs(watchOrScanTabIds = [], claimTabIds = []) {
  const stealthTabs = normalizeTabIds(watchOrScanTabIds);
  const claimTabs = normalizeTabIds(claimTabIds).filter(
    (id) => !stealthTabs.includes(id)
  );
  const rules = [];

  if (stealthTabs.length > 0) {
    // Priority 3: Never block critical Twitch API, HLS video, Spade watch-time, Countess ping, PubSub, or Auth
    rules.push({
      id: 1,
      priority: 3,
      action: { type: 'allow' },
      condition: {
        requestDomains: [...CRITICAL_ALLOW_DOMAINS],
        tabIds: stealthTabs
      }
    });

    // Priority 2: Block all static-cdn.jtvnw.net (emotes, badges, avatars, thumbnails, panels)
    rules.push({
      id: 2,
      priority: 2,
      action: { type: 'block' },
      condition: {
        requestDomains: ['static-cdn.jtvnw.net'],
        tabIds: stealthTabs
      }
    });

    // Priority 2: Block third-party trackers, ads, Twitch extensions, and emote CDNs
    rules.push({
      id: 3,
      priority: 2,
      action: { type: 'block' },
      condition: {
        requestDomains: [...BLOCKED_TRACKER_DOMAINS],
        tabIds: stealthTabs
      }
    });

    // Priority 2: Block fonts & images on Twitch asset CDNs while keeping JS/CSS intact
    rules.push({
      id: 4,
      priority: 2,
      action: { type: 'block' },
      condition: {
        requestDomains: [...TWITCH_STATIC_ASSET_DOMAINS],
        resourceTypes: ['font', 'image'],
        tabIds: stealthTabs
      }
    });

    // Priority 1: Block remaining images & fonts on managed stealth tabs
    rules.push({
      id: 5,
      priority: 1,
      action: { type: 'block' },
      condition: {
        resourceTypes: ['font', 'image'],
        tabIds: stealthTabs
      }
    });
  }

  if (claimTabs.length > 0) {
    rules.push({
      id: 10,
      priority: 2,
      action: { type: 'block' },
      condition: {
        requestDomains: [...CLAIM_SAFE_BLOCK_DOMAINS],
        resourceTypes: ['image', 'font'],
        tabIds: claimTabs
      }
    });
  }

  return rules;
}

/**
 * Pure helper: extracts surviving stealth & claim tab IDs from existing DNR session rules.
 */
export function extractTabSetsFromSessionRules(existingRules = []) {
  const stealth = [];
  const claim = [];
  for (const r of existingRules || []) {
    const ids = r?.condition?.tabIds;
    if (!Array.isArray(ids)) continue;
    if (r.id === 1) stealth.push(...ids);
    else if (r.id === 10) claim.push(...ids);
  }
  return {
    stealthTabIds: normalizeTabIds(stealth),
    claimTabIds: normalizeTabIds(claim)
  };
}

const activeStealthTabIds = new Set();
const activeClaimTabIds = new Set();
let hydratedFromSession = false;
let dnrSyncQueue = Promise.resolve();

function enqueueDnrSync(fn) {
  const next = dnrSyncQueue.then(fn, fn);
  dnrSyncQueue = next.catch(() => {});
  return next;
}

async function ensureHydratedFromSession(existingRules) {
  if (hydratedFromSession) return;
  hydratedFromSession = true;
  const { stealthTabIds, claimTabIds } = extractTabSetsFromSessionRules(existingRules);
  for (const id of stealthTabIds) {
    try {
      await chrome.tabs.get(id);
      activeStealthTabIds.add(id);
    } catch (_) {}
  }
  for (const id of claimTabIds) {
    try {
      await chrome.tabs.get(id);
      if (!activeStealthTabIds.has(id)) activeClaimTabIds.add(id);
    } catch (_) {}
  }
}

async function applyRulesNow() {
  const existing = await chrome.declarativeNetRequest.getSessionRules();
  await ensureHydratedFromSession(existing);
  const removeRuleIds = existing.map((r) => r.id);
  const addRules = buildDnrRulesForTabs(
    Array.from(activeStealthTabIds),
    Array.from(activeClaimTabIds)
  );
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds,
    addRules
  });
  return addRules.length > 0;
}

export function addManagedTabToBlocker(tabId, mode = 'stealth') {
  if (!Number.isInteger(tabId) || tabId <= 0) return Promise.resolve(false);
  return enqueueDnrSync(async () => {
    const existing = await chrome.declarativeNetRequest.getSessionRules();
    await ensureHydratedFromSession(existing);
    if (mode === 'claim') {
      activeStealthTabIds.delete(tabId);
      activeClaimTabIds.add(tabId);
    } else {
      activeClaimTabIds.delete(tabId);
      activeStealthTabIds.add(tabId);
    }
    return applyRulesNow();
  });
}

export function removeManagedTabFromBlocker(tabId) {
  if (!Number.isInteger(tabId) || tabId <= 0) return Promise.resolve(false);
  return enqueueDnrSync(async () => {
    const existing = await chrome.declarativeNetRequest.getSessionRules();
    await ensureHydratedFromSession(existing);
    activeStealthTabIds.delete(tabId);
    activeClaimTabIds.delete(tabId);
    return applyRulesNow();
  });
}

export function syncWatchTabBlocker(watchTabId) {
  return enqueueDnrSync(async () => {
    hydratedFromSession = true;
    activeStealthTabIds.clear();
    if (Number.isInteger(watchTabId) && watchTabId > 0) {
      activeStealthTabIds.add(watchTabId);
    }
    return applyRulesNow();
  });
}

export function clearAllBlockerRules() {
  return enqueueDnrSync(async () => {
    hydratedFromSession = true;
    activeStealthTabIds.clear();
    activeClaimTabIds.clear();
    return applyRulesNow();
  });
}
