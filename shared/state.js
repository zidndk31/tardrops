import { ServiceMode, Timing } from './constants.js';
import { formatLogTimestamp } from './parsers.js';

export const STORAGE_KEYS = Object.freeze({
  STATUS: 'tardrops_status',
  RUNTIME: 'tardrops_runtime',
  PREFS: 'tardrops_prefs'
});

export const DEFAULT_STATUS = Object.freeze({
  mode: ServiceMode.IDLE,
  currentChannel: '-',
  playerState: '대기 중',
  perfStatsText: '-',
  dropProgressText: '진행 중인 드롭스 없음',
  readyToClaimCount: 0,
  readyDropNames: [],
  claimedDropNames: [],
  inProgressDropNames: [],
  completedDropCount: 0,
  totalDropCount: 0,
  remainingDropCount: 0,
  allDropsCompleted: false,
  needsLogin: false,
  loggedIn: false,
  loggedInUsername: '',
  claimInProgress: false,
  lastClaimMessage: '',
  logs: []
});

export const DEFAULT_RUNTIME = Object.freeze({
  sessionRunId: 0,
  watchTabId: null,
  watchTabMediaUnlocked: false,
  activeChannel: null,
  activeChannelGameKey: 'eft',
  preferredBothGameKey: 'eft',
  lastVideoTime: -1,
  lastVideoHeight: 160,
  lastChatCollapsed: true,
  stallCount: 0,
  isHealthyStreaming: false,
  currentInventoryIntervalMin: Timing.INVENTORY_NORMAL_MIN,
  emptyInventoryChecks: 0,
  lastReadyToClaimAlertCount: 0,
  peakTotalDropCount: 0,
  allDoneConfirmStreak: 0,
  pausedAfterAllDropsCompleted: false,
  completedCampaignSignature: '',
  completedCampaignIds: [],
  lastCheckTimeStr: '',
  nextCheckTimeStr: '',
  lastStreamEndedSignalAt: 0,
  blockedChatWsCount: 0,
  dnrActive: false,
  channelCooldowns: {},
  lastCampaignKey: '',
  activeCampaignSignature: '',
  activeCampaignDateLabel: '',
  activeWindowStartAt: 0,
  activeWindowEndAt: 0,
  tempTabIds: [],
  lastScanSource: 'gql',
  allowedChannelsByGame: { eft: [], arena: [] }
});

export const DEFAULT_PREFS = Object.freeze({
  targetGame: 'both',
  preferredStreamersRaw: ''
});

let storageQueue = Promise.resolve();

function enqueueStorage(task) {
  const next = storageQueue.then(task, task);
  storageQueue = next.catch(() => {});
  return next;
}

function cloneDefaults(obj) {
  return JSON.parse(JSON.stringify(obj));
}

export async function getAllState() {
  const data = await chrome.storage.local.get([
    STORAGE_KEYS.STATUS,
    STORAGE_KEYS.RUNTIME,
    STORAGE_KEYS.PREFS
  ]);
  return {
    status: { ...cloneDefaults(DEFAULT_STATUS), ...(data[STORAGE_KEYS.STATUS] || {}) },
    runtime: { ...cloneDefaults(DEFAULT_RUNTIME), ...(data[STORAGE_KEYS.RUNTIME] || {}) },
    prefs: { ...cloneDefaults(DEFAULT_PREFS), ...(data[STORAGE_KEYS.PREFS] || {}) }
  };
}

export async function getStatus() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.STATUS);
  return { ...cloneDefaults(DEFAULT_STATUS), ...(data[STORAGE_KEYS.STATUS] || {}) };
}

export async function getRuntime() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.RUNTIME);
  return { ...cloneDefaults(DEFAULT_RUNTIME), ...(data[STORAGE_KEYS.RUNTIME] || {}) };
}

export async function getPrefs() {
  const data = await chrome.storage.local.get(STORAGE_KEYS.PREFS);
  return { ...cloneDefaults(DEFAULT_PREFS), ...(data[STORAGE_KEYS.PREFS] || {}) };
}

function hasPatchChanges(current, patch) {
  if (!patch || typeof patch !== 'object') return false;
  for (const key of Object.keys(patch)) {
    const a = current[key];
    const b = patch[key];
    if (a === b) continue;
    if (
      a !== null &&
      b !== null &&
      typeof a === 'object' &&
      typeof b === 'object' &&
      JSON.stringify(a) === JSON.stringify(b)
    ) {
      continue;
    }
    return true;
  }
  return false;
}

export function updateStatus(updater) {
  return enqueueStorage(async () => {
    const current = await getStatus();
    const patch = typeof updater === 'function' ? updater(current) : updater;
    if (!hasPatchChanges(current, patch)) return current;
    const next = { ...current, ...patch };
    await chrome.storage.local.set({ [STORAGE_KEYS.STATUS]: next });
    return next;
  });
}

export function updateRuntime(updater) {
  return enqueueStorage(async () => {
    const current = await getRuntime();
    const patch = typeof updater === 'function' ? updater(current) : updater;
    if (!hasPatchChanges(current, patch)) return current;
    const next = { ...current, ...patch };
    await chrome.storage.local.set({ [STORAGE_KEYS.RUNTIME]: next });
    return next;
  });
}

export function updatePrefs(updater) {
  return enqueueStorage(async () => {
    const current = await getPrefs();
    const patch = typeof updater === 'function' ? updater(current) : updater;
    if (!hasPatchChanges(current, patch)) return current;
    const next = { ...current, ...patch };
    await chrome.storage.local.set({ [STORAGE_KEYS.PREFS]: next });
    return next;
  });
}

export function appendLog(message) {
  return enqueueStorage(async () => {
    const current = await getStatus();
    const entry = `[${formatLogTimestamp()}] ${message}`;
    const updated = [...(current.logs || []), entry].slice(-Timing.MAX_LOGS);
    const next = { ...current, logs: updated };
    await chrome.storage.local.set({ [STORAGE_KEYS.STATUS]: next });
    return next;
  });
}

export function clearLogs() {
  return updateStatus({ logs: [] });
}
