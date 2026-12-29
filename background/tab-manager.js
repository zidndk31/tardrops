import { TwitchUrls } from '../shared/constants.js';
import { kickWatchTabMediaFn } from '../scripts/twitch-scanners.js';
import { getRuntime, updateRuntime } from '../shared/state.js';
import {
  addManagedTabToBlocker,
  removeManagedTabFromBlocker
} from './resource-blocker.js';

const internalClosingTabIds = new Set();

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createMutex() {
  let chain = Promise.resolve();
  return {
    withLock(fn) {
      const next = chain.then(fn, fn);
      chain = next.catch(() => {});
      return next;
    }
  };
}

export function markInternalClose(tabId) {
  if (Number.isInteger(tabId) && tabId > 0) {
    internalClosingTabIds.add(tabId);
    // Safety cleanup so stale IDs never accumulate if onRemoved already fired
    setTimeout(() => internalClosingTabIds.delete(tabId), 5000);
  }
}

export function consumeInternalClose(tabId) {
  return internalClosingTabIds.delete(tabId);
}

export async function checkTwitchAuth() {
  try {
    const [wwwAuth, mobileAuth, wwwLogin, wwwName, mobileLogin] = await Promise.all([
      chrome.cookies.get({ url: TwitchUrls.BASE, name: 'auth-token' }),
      chrome.cookies.get({ url: TwitchUrls.MOBILE, name: 'auth-token' }),
      chrome.cookies.get({ url: TwitchUrls.BASE, name: 'login' }),
      chrome.cookies.get({ url: TwitchUrls.BASE, name: 'name' }),
      chrome.cookies.get({ url: TwitchUrls.MOBILE, name: 'login' })
    ]);
    const token = String(wwwAuth?.value || mobileAuth?.value || '').trim();
    const loggedIn = token.length > 5;
    const rawUser = String(wwwLogin?.value || wwwName?.value || mobileLogin?.value || '').trim();
    const username = rawUser.slice(0, 40);
    return { loggedIn, username, token };
  } catch (_) {
    return { loggedIn: false, username: '', token: '' };
  }
}

async function findNormalWindowId() {
  try {
    const lastFocused = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    if (lastFocused?.id) return lastFocused.id;
  } catch (_) {}
  try {
    const all = await chrome.windows.getAll({ windowTypes: ['normal'] });
    if (all.length > 0 && all[0].id) return all[0].id;
  } catch (_) {}
  return undefined;
}

export async function isTabAlive(tabId) {
  if (!Number.isInteger(tabId) || tabId <= 0) return false;
  try {
    await chrome.tabs.get(tabId);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Navigates a tab to targetUrl and waits reliably for the NEW navigation to finish loading
 * (avoids resolving immediately on a stale 'complete' status from about:blank or previous URL).
 */
export function navigateAndWait(tabId, targetUrl, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let settled = false;
    let sawLoading = false;
    const targetPrefix = String(targetUrl || '').split('#')[0].split('?')[0];

    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      resolve(ok);
    };

    const onUpdated = (updatedId, changeInfo, tab) => {
      if (updatedId !== tabId) return;
      if (changeInfo.status === 'loading') {
        sawLoading = true;
      } else if (changeInfo.status === 'complete') {
        const currentUrl = String(tab?.url || '');
        if (sawLoading || (targetPrefix && currentUrl.startsWith(targetPrefix))) {
          finish(true);
        }
      }
    };

    const onRemoved = (removedId) => {
      if (removedId === tabId) finish(false);
    };

    const timer = setTimeout(() => finish(true), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    chrome.tabs.update(tabId, { url: targetUrl }).catch(() => finish(false));
  });
}

export async function execInTab(tabId, func, args = []) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func,
      args
    });
    return results?.[0]?.result ?? null;
  } catch (_) {
    return null;
  }
}

export async function pollUntilReady({ initialDelayMs, stepMs, maxAttempts, probe }) {
  if (initialDelayMs > 0) await sleep(initialDelayMs);
  let last = null;
  for (let i = 0; i < maxAttempts; i++) {
    const [value, ready] = await probe();
    if (value !== null && value !== undefined) last = value;
    if (ready) return last;
    if (i < maxAttempts - 1) await sleep(stepMs);
  }
  return last;
}

async function registerTempTab(tabId) {
  if (!Number.isInteger(tabId) || tabId <= 0) return;
  await updateRuntime((rt) => {
    const list = Array.isArray(rt.tempTabIds) ? rt.tempTabIds : [];
    return { tempTabIds: list.includes(tabId) ? list : [...list, tabId] };
  });
}

async function unregisterTempTab(tabId) {
  if (!Number.isInteger(tabId) || tabId <= 0) return;
  await updateRuntime((rt) => {
    const list = Array.isArray(rt.tempTabIds) ? rt.tempTabIds : [];
    return { tempTabIds: list.filter((id) => id !== tabId) };
  });
}

export async function sweepOrphanedTempTabs() {
  const runtime = await getRuntime();
  const ids = Array.isArray(runtime.tempTabIds) ? runtime.tempTabIds : [];
  if (ids.length === 0) return;
  for (const id of ids) {
    await closeTabSafely(id);
  }
  await updateRuntime({ tempTabIds: [] });
}

export async function ensureWatchTab(existingTabId, initialUrl) {
  if (await isTabAlive(existingTabId)) {
    await chrome.tabs.update(existingTabId, {
      muted: true,
      pinned: true,
      autoDiscardable: false
    });
    await addManagedTabToBlocker(existingTabId, 'stealth');
    if (initialUrl) {
      await navigateAndWait(existingTabId, initialUrl, 15000);
    }
    return existingTabId;
  }

  const windowId = await findNormalWindowId();
  const createProps = {
    url: 'about:blank',
    active: false,
    pinned: true
  };
  if (windowId !== undefined) createProps.windowId = windowId;

  const tab = await chrome.tabs.create(createProps);
  const tabId = tab.id;
  // Persist watchTabId immediately before navigation so manual close or Stop during load is caught instantly
  await updateRuntime({ watchTabId: tabId, dnrActive: true });
  await chrome.tabs.update(tabId, {
    muted: true,
    pinned: true,
    autoDiscardable: false
  });
  await addManagedTabToBlocker(tabId, 'stealth');
  if (initialUrl) {
    await navigateAndWait(tabId, initialUrl, 15000);
  }
  return tabId;
}

export async function closeTabSafely(tabId) {
  if (!Number.isInteger(tabId) || tabId <= 0) return;
  markInternalClose(tabId);
  await removeManagedTabFromBlocker(tabId);
  try {
    await chrome.tabs.remove(tabId);
  } catch (_) {
    internalClosingTabIds.delete(tabId);
  }
}

/**
 * Lazy-create / immediate-destroy background tab used for DOM fallback scans or drop claiming.
 * Persists tabId in storage so even if the MV3 service worker restarts mid-scan, no orphan tab lingers.
 */
export async function withTempTab(url, options, runner) {
  const blockerMode = options?.blockerMode || 'stealth';
  const windowId = await findNormalWindowId();
  const createProps = {
    url: 'about:blank',
    active: false
  };
  if (windowId !== undefined) createProps.windowId = windowId;

  const tab = await chrome.tabs.create(createProps);
  const tabId = tab.id;
  let keepOpen = false;
  await registerTempTab(tabId);

  const helpers = {
    async navigate(nextUrl) {
      await navigateAndWait(tabId, nextUrl, 15000);
    },
    async keepOpenAndFocus() {
      keepOpen = true;
      await unregisterTempTab(tabId);
      await removeManagedTabFromBlocker(tabId);
      try {
        await chrome.tabs.update(tabId, { active: true, muted: false });
        const current = await chrome.tabs.get(tabId);
        if (current?.windowId) {
          await chrome.windows.update(current.windowId, { focused: true });
        }
      } catch (_) {}
    }
  };

  try {
    await chrome.tabs.update(tabId, { muted: true, autoDiscardable: false });
    await addManagedTabToBlocker(tabId, blockerMode);
    if (url && url !== 'about:blank') {
      await navigateAndWait(tabId, url, 15000);
    }
    return await runner(tabId, helpers);
  } finally {
    await removeManagedTabFromBlocker(tabId);
    await unregisterTempTab(tabId);
    if (!keepOpen) {
      await closeTabSafely(tabId);
    }
  }
}

export async function openOrFocusUrl(url) {
  try {
    const existing = await chrome.tabs.query({ url: `${url}*` });
    if (existing.length > 0 && existing[0].id) {
      await chrome.tabs.update(existing[0].id, { active: true });
      if (existing[0].windowId) {
        await chrome.windows.update(existing[0].windowId, { focused: true });
      }
      return existing[0].id;
    }
  } catch (_) {}

  const windowId = await findNormalWindowId();
  const createProps = { url, active: true };
  if (windowId !== undefined) createProps.windowId = windowId;
  const tab = await chrome.tabs.create(createProps);
  return tab.id;
}

export async function isTabWindowMinimized(tabId) {
  if (!Number.isInteger(tabId) || tabId <= 0) return false;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab?.windowId) return false;
    const win = await chrome.windows.get(tab.windowId);
    return win?.state === 'minimized';
  } catch (_) {
    return false;
  }
}

/**
 * Lifts Chromium's C++ DeferMediaLoad (render_frame->IsHidden() && !has_played_media_before)
 * on newly navigated background watch tabs.
 *
 * 1) First probes in the background without touching active tab focus (zero tab switch if already playing).
 * 2) Only when playback has not started and the Chrome window is not minimized, briefly activates the
 *    muted watch tab (without focusing the OS window), triggers a 40ms silent blob: WAV + <video>.play(),
 *    and immediately restores the user's previous active tab.
 */
export async function unlockWatchTabMedia(tabId, { forcePulse = false } = {}) {
  if (!(await isTabAlive(tabId))) {
    return { unlocked: false, playing: false, minimized: false, pulsed: false };
  }

  if (!forcePulse) {
    await sleep(900);
    const bgProbe = await execInTab(tabId, kickWatchTabMediaFn, [false]);
    if (bgProbe?.playing) {
      return { unlocked: true, playing: true, minimized: false, pulsed: false };
    }
  }

  let tab = null;
  let win = null;
  try {
    tab = await chrome.tabs.get(tabId);
    if (tab?.windowId) {
      win = await chrome.windows.get(tab.windowId);
    }
  } catch (_) {
    return { unlocked: false, playing: false, minimized: false, pulsed: false };
  }

  if (!win || win.state === 'minimized') {
    return { unlocked: false, playing: false, minimized: true, pulsed: false };
  }

  let prevActiveTabId = null;
  try {
    const activeTabs = await chrome.tabs.query({ windowId: tab.windowId, active: true });
    if (activeTabs.length > 0 && activeTabs[0].id && activeTabs[0].id !== tabId) {
      prevActiveTabId = activeTabs[0].id;
    }
  } catch (_) {}

  let kickRes = null;
  try {
    await chrome.tabs.update(tabId, { active: true, muted: true });
    await sleep(180);
    kickRes = await execInTab(tabId, kickWatchTabMediaFn, [true]);
    if (!kickRes?.playing) {
      await sleep(450);
      kickRes = (await execInTab(tabId, kickWatchTabMediaFn, [false])) || kickRes;
    }
  } catch (_) {
  } finally {
    if (prevActiveTabId && (await isTabAlive(prevActiveTabId))) {
      try {
        const currentActive = await chrome.tabs.query({ windowId: tab.windowId, active: true });
        const stillOnWatchTab = currentActive.length === 0 || currentActive[0].id === tabId;
        if (stillOnWatchTab) {
          await chrome.tabs.update(prevActiveTabId, { active: true });
        }
      } catch (_) {}
    }
  }

  const playing = Boolean(kickRes?.playing);
  const unlocked = Boolean(playing || kickRes?.silentMediaPlayed);
  return { unlocked, playing, minimized: false, pulsed: true };
}

export async function focusTabById(tabId) {
  if (!(await isTabAlive(tabId))) return false;
  try {
    const tab = await chrome.tabs.update(tabId, { active: true });
    if (tab?.windowId) {
      await chrome.windows.update(tab.windowId, { focused: true });
    }
    return true;
  } catch (_) {
    return false;
  }
}
