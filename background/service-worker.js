import {
  Actions,
  Alarms,
  ServiceMode,
  Timing,
  TwitchUrls,
  getTargetGame
} from '../shared/constants.js';
import {
  buildPerfSummary,
  buildProgressText,
  evaluateAllCompleted,
  evaluateStreamStall,
  extractChannelSlugFromUrl,
  formatChannelDisplay,
  formatTimeOffset,
  isOnCooldown,
  isTransientEmptyInventoryScan,
  parsePreferredStreamers,
  putChannelCooldown,
  validateMessageSender
} from '../shared/parsers.js';
import {
  appendLog,
  clearLogs,
  getAllState,
  getPrefs,
  getRuntime,
  getStatus,
  updatePrefs,
  updateRuntime,
  updateStatus
} from '../shared/state.js';
import {
  checkTarkovCampaignFn,
  checkStreamHealthFn,
  claimReadyDropsFn,
  extractChannelsFn,
  scanInventoryFn,
  scrollTwitchContainersFn
} from '../scripts/twitch-scanners.js';
import { syncActionBadge } from './notifier.js';
import { clearAllBlockerRules, syncWatchTabBlocker } from './resource-blocker.js';
import {
  checkTwitchAuth,
  closeTabSafely,
  consumeInternalClose,
  createMutex,
  ensureWatchTab,
  execInTab,
  focusTabById,
  isTabAlive,
  isTabWindowMinimized,
  navigateAndWait,
  openOrFocusUrl,
  pollUntilReady,
  sleep,
  sweepOrphanedTempTabs,
  unlockWatchTabMedia,
  withTempTab
} from './tab-manager.js';
import {
  checkPreferredStreamerGql,
  fetchCampaignsGql,
  fetchInventoryGql,
  fetchLiveChannelsGql
} from './twitch-gql.js';

const watchMutex = createMutex();
const inventoryMutex = createMutex();
const campaignMutex = createMutex();
const claimMutex = createMutex();
let cachedWatchTabId = null;
let isSwitchingChannel = false;

async function refreshBadge() {
  const { status, runtime, prefs } = await getAllState();
  await syncActionBadge(status, runtime, prefs);
}

async function clearAllAlarms() {
  await Promise.all([
    chrome.alarms.clear(Alarms.HEALTH_CHECK),
    chrome.alarms.clear(Alarms.INVENTORY_CHECK),
    chrome.alarms.clear(Alarms.CAMPAIGN_POLL),
    chrome.alarms.clear(Alarms.ALL_DONE_POLL)
  ]);
}

function scheduleAlarm(name, delayInMinutes, periodInMinutes = delayInMinutes) {
  const delay = Math.max(0.5, Number(delayInMinutes) || 1);
  const period = Math.max(0.5, Number(periodInMinutes) || delay);
  return chrome.alarms.create(name, {
    delayInMinutes: delay,
    periodInMinutes: period
  });
}

async function ensureActiveAlarms() {
  const { status, runtime } = await getAllState();
  if (status.mode === ServiceMode.WATCHING) {
    const [healthAlarm, invAlarm] = await Promise.all([
      chrome.alarms.get(Alarms.HEALTH_CHECK),
      chrome.alarms.get(Alarms.INVENTORY_CHECK)
    ]);
    if (!healthAlarm) {
      await scheduleAlarm(Alarms.HEALTH_CHECK, Timing.HEALTH_RECOVER_MIN, Timing.HEALTH_STEADY_MIN);
      checkWatchHealth().catch(() => {});
    }
    if (!invAlarm) {
      await scheduleAlarm(
        Alarms.INVENTORY_CHECK,
        Timing.INVENTORY_FIRST_CHECK_MIN,
        runtime.currentInventoryIntervalMin || Timing.INVENTORY_NORMAL_MIN
      );
    }
  } else if (status.mode === ServiceMode.WAITING_FOR_DROPS) {
    const targetAlarm = runtime.pausedAfterAllDropsCompleted
      ? Alarms.ALL_DONE_POLL
      : Alarms.CAMPAIGN_POLL;
    const existing = await chrome.alarms.get(targetAlarm);
    if (!existing) {
      await scheduleAlarm(targetAlarm, Timing.CAMPAIGN_POLL_MIN, Timing.CAMPAIGN_POLL_MIN);
    }
  }
}

async function syncAuthStatus() {
  const auth = await checkTwitchAuth();
  await updateStatus({
    loggedIn: auth.loggedIn,
    loggedInUsername: auth.username,
    needsLogin: !auth.loggedIn
  });
  return auth;
}

async function handleLoginExpired() {
  const status = await getStatus();
  await updateStatus({
    loggedIn: false,
    loggedInUsername: '',
    needsLogin: true,
    playerState: '트위치 재로그인 필요'
  });
  if (!status.needsLogin) {
    await appendLog('트위치 세션 만료 · 크롬에서 트위치에 다시 로그인해 주세요');
  }
  await refreshBadge();
}

function directoryScanPlan(targetPref, preferredBothGameKey) {
  const eftPair = [
    'eft',
    [TwitchUrls.TARKOV_DROPS_DIRECTORY, TwitchUrls.TARKOV_DIRECTORY_FALLBACK]
  ];
  const arenaPair = [
    'arena',
    [TwitchUrls.ARENA_DROPS_DIRECTORY, TwitchUrls.ARENA_DIRECTORY_FALLBACK]
  ];
  if (targetPref === 'eft') return [eftPair];
  if (targetPref === 'arena') return [arenaPair];
  return preferredBothGameKey === 'arena' ? [arenaPair, eftPair] : [eftPair, arenaPair];
}

async function startUnifiedAutoMode(initialLog = true) {
  const auth = await syncAuthStatus();
  if (!auth.loggedIn) {
    await appendLog('트위치 로그인 필요 · 먼저 트위치에 로그인해 주세요');
    await refreshBadge();
    return { ok: false, reason: 'NOT_LOGGED_IN' };
  }

  const prevRuntime = await getRuntime();
  await clearAllAlarms();
  if (prevRuntime.watchTabId) {
    await closeTabSafely(prevRuntime.watchTabId);
  }
  cachedWatchTabId = null;
  await sweepOrphanedTempTabs();
  await clearAllBlockerRules();

  const prefs = await getPrefs();
  const targetGame = getTargetGame(prefs.targetGame);
  const nextRunId = Date.now();

  await updateRuntime({
    sessionRunId: nextRunId,
    watchTabId: null,
    watchTabMediaUnlocked: false,
    activeChannel: null,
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
    activeCampaignSignature: '',
    activeCampaignDateLabel: '',
    activeWindowStartAt: 0,
    activeWindowEndAt: 0,
    blockedChatWsCount: 0,
    dnrActive: false,
    allowedChannelsByGame: { eft: [], arena: [] }
  });

  await updateStatus({
    mode: ServiceMode.CHECKING,
    currentChannel: '확인 중',
    needsLogin: false,
    allDropsCompleted: false,
    readyToClaimCount: 0,
    readyDropNames: [],
    claimedDropNames: [],
    inProgressDropNames: [],
    completedDropCount: 0,
    totalDropCount: 0,
    remainingDropCount: 0,
    playerState: '공식 드롭스 캠페인 확인 중',
    dropProgressText: '트위치 캠페인 조회 중...',
    perfStatsText: '시청 탭 OFF · 무탭(GQL) 캠페인 확인 중',
    lastClaimMessage: ''
  });

  if (initialLog) {
    await appendLog(`시작 (${targetGame.shortBadge}) · 캠페인 확인 중`);
  }
  await refreshBadge();

  checkTarkovCampaignNow({ manual: false }).catch(() => {});
  return { ok: true };
}

async function stopAutoMode(logMessage = '실행 중지') {
  const runtime = await getRuntime();
  await clearAllAlarms();
  if (runtime.watchTabId) {
    await closeTabSafely(runtime.watchTabId);
  }
  cachedWatchTabId = null;
  await sweepOrphanedTempTabs();
  await clearAllBlockerRules();

  await updateRuntime({
    sessionRunId: Date.now(),
    watchTabId: null,
    watchTabMediaUnlocked: false,
    activeChannel: null,
    isHealthyStreaming: false,
    pausedAfterAllDropsCompleted: false,
    dnrActive: false
  });

  await updateStatus({
    mode: ServiceMode.IDLE,
    currentChannel: '-',
    playerState: '대기 중',
    perfStatsText: '-',
    claimInProgress: false
  });

  if (logMessage) {
    await appendLog(logMessage);
  }
  await refreshBadge();
  return { ok: true };
}

/**
 * Fallback DOM campaign check (only called when read-only GQL fails).
 */
async function scanCampaignViaDomFallback(targetGame) {
  return withTempTab(TwitchUrls.CAMPAIGNS, { blockerMode: 'stealth' }, async (tabId, helpers) => {
    let prevCampaignCount = -1;
    let camp = await pollUntilReady({
      initialDelayMs: 3000,
      stepMs: 1500,
      maxAttempts: 5,
      probe: async () => {
        const r = await execInTab(tabId, checkTarkovCampaignFn, [targetGame.jsMode]);
        const cnt = r?.totalCampaigns || 0;
        const stabilized = cnt > 0 && cnt === prevCampaignCount;
        prevCampaignCount = cnt;
        const ready = Boolean(r && (r.loggedOut || r.active || stabilized));
        return [r, ready];
      }
    });

    if (camp && !camp.active && !camp.loggedOut) {
      for (let step = 0; step < 3; step++) {
        await execInTab(tabId, scrollTwitchContainersFn, [1400]);
        await sleep(1200);
        const r2 = await execInTab(tabId, checkTarkovCampaignFn, [targetGame.jsMode]);
        if (r2) {
          camp = r2;
          if (r2.active || r2.loggedOut) break;
        }
      }
    }

    // Stage 2 cross-check ONLY when /drops/campaigns failed to render any campaign rows (totalCampaigns === 0).
    // Prevents false-triggering WATCHING from streamers' permanent custom "Drops" tags on non-drop days.
    if (!camp || (!camp.active && !camp.loggedOut && (camp.totalCampaigns || 0) === 0)) {
      let dirEftActive = false;
      let dirArenaActive = false;
      const checkEft = targetGame.prefValue !== 'arena';
      const checkArena = targetGame.prefValue !== 'eft';

      if (checkEft) {
        await helpers.navigate(TwitchUrls.TARKOV_DROPS_DIRECTORY);
        const d = await pollUntilReady({
          initialDelayMs: 2500,
          stepMs: 1200,
          maxAttempts: 4,
          probe: async () => {
            const j = await execInTab(tabId, extractChannelsFn, []);
            const ready = Boolean(j && (j.channels?.length || 0) >= 3);
            return [j, ready];
          }
        });
        if (d?.dropsLikelyActive) dirEftActive = true;
      }

      if (!dirEftActive && checkArena) {
        await helpers.navigate(TwitchUrls.ARENA_DROPS_DIRECTORY);
        const d = await pollUntilReady({
          initialDelayMs: 2500,
          stepMs: 1200,
          maxAttempts: 4,
          probe: async () => {
            const j = await execInTab(tabId, extractChannelsFn, []);
            const ready = Boolean(j && (j.channels?.length || 0) >= 2);
            return [j, ready];
          }
        });
        if (d?.dropsLikelyActive) dirArenaActive = true;
      }

      if (dirEftActive || dirArenaActive) {
        camp = {
          loggedOut: false,
          source: 'dom',
          active: true,
          eftActive: dirEftActive,
          arenaActive: dirArenaActive,
          eftTitle: dirEftActive ? 'Escape from Tarkov DropsEnabled 라이브 감지' : '',
          arenaTitle: dirArenaActive ? 'Escape from Tarkov: Arena DropsEnabled 라이브 감지' : '',
          totalCampaigns: camp?.totalCampaigns || 0
        };
      }
    }

    return camp ? { ...camp, source: 'dom' } : null;
  });
}

async function checkTarkovCampaignNow({ manual = false } = {}) {
  return campaignMutex.withLock(async () => {
    const status = await getStatus();
    if (status.mode !== ServiceMode.CHECKING && status.mode !== ServiceMode.WAITING_FOR_DROPS) {
      await chrome.alarms.clear(Alarms.CAMPAIGN_POLL);
      return;
    }

    const auth = await syncAuthStatus();
    if (!auth.loggedIn) {
      await handleLoginExpired();
      await scheduleAlarm(Alarms.CAMPAIGN_POLL, Timing.CAMPAIGN_RETRY_MIN);
      return;
    }

    const prefs = await getPrefs();
    const targetGame = getTargetGame(prefs.targetGame);
    if (manual) {
      await appendLog(`캠페인 확인 중 (${targetGame.shortBadge})`);
    }

    // 1) Read-only GQL first (zero tabs, ~50ms)
    let result = null;
    let usedSource = 'gql';
    const gqlRes = await fetchCampaignsGql(auth.token, targetGame.jsMode);
    if (gqlRes.ok && gqlRes.result) {
      result = gqlRes.result;
      usedSource = 'gql';
    } else {
      // 2) Automatic temp-tab DOM fallback
      usedSource = 'dom';
      await appendLog(`GQL 캠페인 조회 실패(${gqlRes.error || 'fallback'}) -> 임시 탭 폴백 확인`);
      try {
        result = await scanCampaignViaDomFallback(targetGame);
      } catch (_) {
        result = null;
      }
    }

    // Abort if user stopped while scan was running
    const afterStatus = await getStatus();
    if (afterStatus.mode === ServiceMode.IDLE) return;

    await updateRuntime({ lastScanSource: usedSource });

    if (!result) {
      const lastCheck = formatTimeOffset(0);
      const nextCheck = formatTimeOffset(Timing.CAMPAIGN_RETRY_MIN * 60 * 1000);
      await updateRuntime({ lastCheckTimeStr: lastCheck, nextCheckTimeStr: nextCheck });
      await updateStatus({
        mode: ServiceMode.WAITING_FOR_DROPS,
        currentChannel: '대기 중 (방송 OFF)',
        playerState: `캠페인 응답 지연 · ${Timing.CAMPAIGN_RETRY_MIN}분 후 재확인`
      });
      await scheduleAlarm(Alarms.CAMPAIGN_POLL, Timing.CAMPAIGN_RETRY_MIN);
      if (manual) await appendLog('캠페인 조회 실패 · 1분 후 재시도');
      await refreshBadge();
      return;
    }

    if (result.loggedOut) {
      await handleLoginExpired();
      await scheduleAlarm(Alarms.CAMPAIGN_POLL, Timing.CAMPAIGN_RETRY_MIN);
      return;
    }

    const lastCheck = formatTimeOffset(0);
    if (result.active) {
      const preferredBothGameKey = !result.eftActive && result.arenaActive ? 'arena' : 'eft';
      const detectedLabel =
        targetGame.prefValue === 'arena' || (!result.eftActive && result.arenaActive)
          ? '타르코프 아레나'
          : targetGame.prefValue === 'eft' || (result.eftActive && !result.arenaActive)
            ? '타르코프 본편'
            : '타르코프 본편·아레나';

      const parts = [];
      if (result.eftTitle && targetGame.prefValue !== 'arena') {
        parts.push(`[본편] ${result.eftTitle}`);
      }
      if (result.arenaTitle && targetGame.prefValue !== 'eft') {
        parts.push(`[아레나] ${result.arenaTitle}`);
      }
      const titleSummary = parts.join(' / ') || `${detectedLabel} 드롭스`;
      const campaignKey = `${targetGame.jsMode}:${titleSummary.slice(0, 70)}`;
      const dateTag = result.campaignDateLabel ? ` (${result.campaignDateLabel})` : '';

      await updateRuntime({
        preferredBothGameKey,
        lastCheckTimeStr: lastCheck,
        lastCampaignKey: campaignKey,
        ...(result.campaignSignature ? { activeCampaignSignature: result.campaignSignature } : {}),
        ...(result.campaignDateLabel ? { activeCampaignDateLabel: result.campaignDateLabel } : {}),
        ...(result.activeWindowStartAt ? { activeWindowStartAt: result.activeWindowStartAt } : {}),
        ...(result.activeWindowEndAt ? { activeWindowEndAt: result.activeWindowEndAt } : {})
      });
      await appendLog(`드롭스 감지(${usedSource.toUpperCase()}): ${titleSummary}${dateTag} -> 시청 시작`);
      await enterWatchingMode();
    } else {
      const wasChecking = afterStatus.mode === ServiceMode.CHECKING;
      const nextCheck = formatTimeOffset(Timing.CAMPAIGN_POLL_MIN * 60 * 1000);
      await updateRuntime({
        lastCheckTimeStr: lastCheck,
        nextCheckTimeStr: nextCheck,
        pausedAfterAllDropsCompleted: false
      });
      const msg = `진행 중인 [${targetGame.shortBadge}] 드롭스 없음 (확인 ${lastCheck} · 활성 캠페인 ${result.totalCampaigns || 0}개)`;
      await updateStatus({
        mode: ServiceMode.WAITING_FOR_DROPS,
        currentChannel: '대기 중 (방송 OFF)',
        dropProgressText: msg,
        playerState: `드롭스 시작 대기 · 다음 확인 ${nextCheck}`,
        perfStatsText:
          usedSource === 'gql'
            ? '시청 탭 OFF · 무탭(GQL) 10분 주기 확인'
            : '시청 탭 OFF · 10분 주기 자동 확인',
        allDropsCompleted: false
      });
      await scheduleAlarm(Alarms.CAMPAIGN_POLL, Timing.CAMPAIGN_POLL_MIN);
      if (manual || wasChecking) {
        await appendLog(`드롭스 미진행 -> 대기 모드 전환 (다음 확인 ${nextCheck})`);
      }
      await refreshBadge();
    }
  });
}

async function enterWatchingMode() {
  await chrome.alarms.clear(Alarms.CAMPAIGN_POLL);
  await chrome.alarms.clear(Alarms.ALL_DONE_POLL);

  const runtime = await getRuntime();
  await updateRuntime({
    emptyInventoryChecks: 0,
    lastReadyToClaimAlertCount: 0,
    stallCount: 0,
    lastVideoTime: -1,
    isHealthyStreaming: false,
    currentInventoryIntervalMin: Timing.INVENTORY_NORMAL_MIN,
    pausedAfterAllDropsCompleted: false
  });

  await updateStatus({
    mode: ServiceMode.WATCHING,
    needsLogin: false,
    allDropsCompleted: false,
    playerState: '채널 탐색 중',
    perfStatsText: buildPerfSummary({
      videoHeight: runtime.lastVideoHeight,
      chatCollapsed: true,
      blockedChatWsCount: runtime.blockedChatWsCount,
      dnrActive: true
    })
  });
  await refreshBadge();

  // Guarantee periodic inventory alarm exists before kicking off immediate GQL scan
  await scheduleAlarm(
    Alarms.INVENTORY_CHECK,
    Timing.INVENTORY_NORMAL_MIN,
    Timing.INVENTORY_NORMAL_MIN
  );
  // Populate drop counts immediately via zero-tab GQL instead of waiting 30s for first alarm
  checkInventoryNow({ manual: false }).catch(() => {});
  await findAndOpenTargetChannel();
}

async function scanDirectoryForChannelsDom(tabId, url) {
  await navigateAndWait(tabId, url, 15000);
  const json = await pollUntilReady({
    initialDelayMs: 1800,
    stepMs: 1000,
    maxAttempts: 6,
    probe: async () => {
      const j = await execInTab(tabId, extractChannelsFn, []);
      const count = j?.channels?.length || 0;
      return [j, count >= 5];
    }
  });
  if (!json?.channels) return [];
  return json.channels.map((s) => String(s).trim().toLowerCase()).filter(Boolean);
}

async function findAndOpenTargetChannel() {
  isSwitchingChannel = true;
  try {
    return await watchMutex.withLock(async () => {
    const { status, runtime, prefs } = await getAllState();
    if (status.mode !== ServiceMode.WATCHING) return;
    const myRunId = runtime.sessionRunId;
    const isSameWatchingSession = async () => {
      const latest = await getAllState();
      return (
        latest.status.mode === ServiceMode.WATCHING &&
        latest.runtime.sessionRunId === myRunId
      );
    };

    const auth = await checkTwitchAuth();
    const targetGame = getTargetGame(prefs.targetGame);
    await updateRuntime({ isHealthyStreaming: false });
    await updateStatus({
      playerState: `채널 탐색 중 (${targetGame.shortBadge})`
    });
    await refreshBadge();

    const now = Date.now();
    const preferred = parsePreferredStreamers(prefs.preferredStreamersRaw).filter(
      (ch) => !isOnCooldown(runtime.channelCooldowns, ch, now)
    );

    let watchTabId = runtime.watchTabId;
    let cooldowns = { ...(runtime.channelCooldowns || {}) };

    // 1) Try preferred streamers first (zero-tab GQL check -> DOM fallback only if GQL errors)
    for (const candidate of preferred) {
      if (!(await isSameWatchingSession())) return;

      const gqlPref = await checkPreferredStreamerGql(candidate, targetGame.jsMode, auth.token);
      if (gqlPref.ok) {
        if (gqlPref.live && gqlPref.isTargetGame) {
          await appendLog(`선호 채널 라이브 감지(GQL): ${candidate}`);
          watchTabId = await ensureWatchTab(watchTabId, TwitchUrls.channelUrl(candidate, true));
          if (!(await isSameWatchingSession())) {
            await closeTabSafely(watchTabId);
            return;
          }
          await activateChannel(watchTabId, candidate, gqlPref.gameKey, cooldowns);
          return;
        }
        cooldowns = putChannelCooldown(cooldowns, candidate);
        continue;
      }

      // DOM fallback for preferred streamer
      await appendLog(`선호 채널 확인(폴백): ${candidate}`);
      watchTabId = await ensureWatchTab(watchTabId, TwitchUrls.channelUrl(candidate, true));
      if (!(await isSameWatchingSession())) {
        await closeTabSafely(watchTabId);
        return;
      }
      cachedWatchTabId = watchTabId;
      await updateRuntime({ watchTabId, dnrActive: true });

      const health = await pollUntilReady({
        initialDelayMs: 2500,
        stepMs: 1500,
        maxAttempts: 5,
        probe: async () => {
          const h = await execInTab(watchTabId, checkStreamHealthFn, [targetGame.jsMode]);
          const ready = Boolean(h && (h.offline || h.hasVideo));
          return [h, ready];
        }
      });

      const offline = health ? Boolean(health.offline) : true;
      const isTarget = health ? Boolean(health.isTargetGame) : true;
      const detected = health?.detectedGame || 'eft';
      const hasVideo = Boolean(health?.hasVideo);

      if (!offline && isTarget && hasVideo) {
        const gKey = detected === 'arena' ? 'arena' : 'eft';
        await activateChannel(watchTabId, candidate, gKey, cooldowns);
        return;
      } else {
        cooldowns = putChannelCooldown(cooldowns, candidate);
      }
    }

    // 2) Discover live channels via read-only GQL first (zero temp tabs, ~45ms)
    let chosenChannel = null;
    let chosenGameKey = targetGame.prefValue === 'arena' ? 'arena' : 'eft';
    let candidateCount = 0;
    let gqlFailedAll = true;
    const plan = directoryScanPlan(targetGame.prefValue, runtime.preferredBothGameKey);

    const pickBestChannel = (list, gameKey) => {
      const allowedList = runtime.allowedChannelsByGame?.[gameKey] || [];
      const allowedSet = allowedList.length > 0 ? new Set(allowedList) : null;
      const nowTs = Date.now();
      const fresh = list.filter((ch) => !isOnCooldown(cooldowns, ch, nowTs));
      if (allowedSet) {
        const allowedFresh = fresh.filter((ch) => allowedSet.has(ch));
        if (allowedFresh.length > 0) return allowedFresh[0];
        const allowedAny = list.filter((ch) => allowedSet.has(ch));
        if (allowedAny.length > 0) return allowedAny[0];
      }
      return fresh[0] || list[0] || null;
    };

    for (const [gameKey] of plan) {
      const gqlCh = await fetchLiveChannelsGql(gameKey, auth.token);
      if (gqlCh.ok) {
        gqlFailedAll = false;
        if (gqlCh.channels.length > 0) {
          chosenChannel = pickBestChannel(gqlCh.channels, gameKey);
          chosenGameKey = gameKey;
          candidateCount = gqlCh.channels.length;
          break;
        }
      }
    }

    // 3) Temp-tab DOM fallback ONLY if GQL failed
    if (!chosenChannel && gqlFailedAll) {
      await appendLog('GQL 채널 조회 실패 -> 임시 탭 폴백 탐색');
      try {
        await withTempTab('about:blank', { blockerMode: 'stealth' }, async (scanTabId) => {
          for (const [gameKey, urls] of plan) {
            let discovered = await scanDirectoryForChannelsDom(scanTabId, urls[0]);
            if (discovered.length === 0 && urls.length > 1) {
              discovered = await scanDirectoryForChannelsDom(scanTabId, urls[1]);
            }
            if (discovered.length > 0) {
              chosenChannel = pickBestChannel(discovered, gameKey);
              chosenGameKey = gameKey;
              candidateCount = discovered.length;
              break;
            }
          }
        });
      } catch (_) {}
    }

    if (!(await isSameWatchingSession())) return;

    if (!chosenChannel) {
      await updateRuntime({ activeChannel: null, channelCooldowns: cooldowns });
      await appendLog('라이브 방송 없음 · 잠시 후 재시도');
      await updateStatus({
        currentChannel: '-',
        playerState: '라이브 방송 대기 중'
      });
      await scheduleAlarm(Alarms.HEALTH_CHECK, Timing.HEALTH_RECOVER_MIN);
      await refreshBadge();
      return;
    }

    const gLabel = chosenGameKey === 'arena' ? '아레나' : 'eft' === chosenGameKey ? '본편' : '본편';
    await appendLog(`채널 선택: [${gLabel}] ${chosenChannel} (후보 ${candidateCount}개)`);
    watchTabId = await ensureWatchTab(watchTabId, TwitchUrls.channelUrl(chosenChannel, true));
    if (!(await isSameWatchingSession())) {
      await closeTabSafely(watchTabId);
      return;
    }
    await activateChannel(watchTabId, chosenChannel, chosenGameKey, cooldowns);
    });
  } finally {
    isSwitchingChannel = false;
  }
}

async function activateChannel(watchTabId, channel, gameKey, cooldowns) {
  if ((await getStatus()).mode !== ServiceMode.WATCHING) {
    await closeTabSafely(watchTabId);
    return;
  }
  cachedWatchTabId = watchTabId;
  const runtime = await updateRuntime({
    watchTabId,
    watchTabMediaUnlocked: false,
    activeChannel: channel,
    activeChannelGameKey: gameKey,
    lastVideoTime: -1,
    lastVideoHeight: 160,
    stallCount: 0,
    isHealthyStreaming: false,
    dnrActive: true,
    channelCooldowns: cooldowns
  });

  const display = formatChannelDisplay(channel, gameKey);
  await updateStatus({
    currentChannel: display,
    playerState: '연결 중 · 160p 탭 음소거',
    perfStatsText: buildPerfSummary({
      videoHeight: 160,
      chatCollapsed: runtime.lastChatCollapsed,
      blockedChatWsCount: runtime.blockedChatWsCount,
      dnrActive: true
    })
  });
  await scheduleAlarm(Alarms.HEALTH_CHECK, Timing.HEALTH_RECOVER_MIN, Timing.HEALTH_STEADY_MIN);
  await refreshBadge();

  const wake = await unlockWatchTabMedia(watchTabId);
  if ((await getStatus()).mode !== ServiceMode.WATCHING) return;
  if (wake?.unlocked) {
    await updateRuntime({
      watchTabMediaUnlocked: true,
      ...(wake.playing ? { isHealthyStreaming: true } : {})
    });
    if (wake.playing) {
      await updateStatus({ playerState: '정상 시청 중 · 160p 탭 음소거' });
      await refreshBadge();
    }
  } else if (wake?.minimized) {
    await updateStatus({
      playerState: '크롬 창 최소화 대기 · 창을 한 번 열면 재생 시작'
    });
    await refreshBadge();
  }
}

async function checkWatchHealth() {
  if (isSwitchingChannel) return;
  let shouldSwitchNow = false;

  await watchMutex.withLock(async () => {
    if (isSwitchingChannel) return;
    const { status, runtime, prefs } = await getAllState();
    if (status.mode !== ServiceMode.WATCHING) {
      await chrome.alarms.clear(Alarms.HEALTH_CHECK);
      return;
    }

    let scheduledNext = false;
    try {
      const auth = await syncAuthStatus();
      if (!auth.loggedIn) {
        await handleLoginExpired();
        await scheduleAlarm(Alarms.HEALTH_CHECK, Timing.HEALTH_STEADY_MIN, Timing.HEALTH_STEADY_MIN);
        scheduledNext = true;
        return;
      }

      let watchTab = null;
      if (Number.isInteger(runtime.watchTabId) && runtime.watchTabId > 0) {
        try {
          watchTab = await chrome.tabs.get(runtime.watchTabId);
        } catch (_) {
          watchTab = null;
        }
      }
      if (!runtime.activeChannel || !watchTab) {
        shouldSwitchNow = true;
        isSwitchingChannel = true;
        return;
      }

      try {
        await chrome.tabs.update(runtime.watchTabId, { muted: true, autoDiscardable: false });
      } catch (_) {}

      const targetGame = getTargetGame(prefs.targetGame);
      const urlSlug = extractChannelSlugFromUrl(watchTab.url) || runtime.activeChannel;
      // Run DOM probe and read-only GQL live check in parallel to cut SW wake latency in half
      let [health, gqlLive] = await Promise.all([
        execInTab(runtime.watchTabId, checkStreamHealthFn, [targetGame.jsMode]),
        checkPreferredStreamerGql(urlSlug, targetGame.jsMode, auth.token)
      ]);

      let channel = runtime.activeChannel;
      let raidedFrom = '';
      const detectedSlug = health?.currentChannelSlug || extractChannelSlugFromUrl(watchTab.url);
      if (detectedSlug && detectedSlug !== channel) {
        raidedFrom = channel;
        await appendLog(`레이드/채널 이동 감지 (${channel} -> ${detectedSlug})`);
        channel = detectedSlug;
        await updateRuntime({ activeChannel: channel, lastVideoTime: -1, stallCount: 0 });
        if (channel !== urlSlug) {
          gqlLive = await checkPreferredStreamerGql(channel, targetGame.jsMode, auth.token);
        }
      }

      const triggerSwitch = async (reasonMsg) => {
        await appendLog(reasonMsg);
        let nextCooldowns = putChannelCooldown(runtime.channelCooldowns, channel);
        if (raidedFrom && raidedFrom !== channel) {
          nextCooldowns = putChannelCooldown(nextCooldowns, raidedFrom);
        }
        await updateRuntime({
          activeChannel: null,
          isHealthyStreaming: false,
          stallCount: 0,
          channelCooldowns: nextCooldowns
        });
        shouldSwitchNow = true;
        isSwitchingChannel = true;
      };

      // Authoritative read-only GQL live & game check (immune to offline trailers, VOD autoplay, sidebar badges)
      if (gqlLive.ok) {
        if (!gqlLive.live) {
          await triggerSwitch(`방송 종료 감지 (${channel}) -> 채널 전환`);
          return;
        }
        if (!gqlLive.isTargetGame) {
          const gLabel = gqlLive.gameName ? ` · ${gqlLive.gameName}` : '';
          await triggerSwitch(`게임 변경 감지 (${channel}${gLabel}) -> 채널 전환`);
          return;
        }
        if (raidedFrom) {
          const allowedList = runtime.allowedChannelsByGame?.[gqlLive.gameKey] || [];
          if (allowedList.length > 0 && !allowedList.includes(channel)) {
            await triggerSwitch(`드롭스 미대상 채널로 이동 (${channel}) -> 채널 전환`);
            return;
          }
        }
      }

      if (!health) {
        const nextStall = (runtime.stallCount || 0) + 1;
        await updateRuntime({ stallCount: nextStall, isHealthyStreaming: false });
        if (nextStall >= 3) {
          await triggerSwitch(`시청 탭 응답 없음 (${channel}) -> 채널 전환`);
        } else {
          await updateStatus({
            playerState: `탭 응답 확인 중 (${nextStall}/3)`
          });
          await scheduleAlarm(
            Alarms.HEALTH_CHECK,
            Timing.HEALTH_RECOVER_MIN,
            Timing.HEALTH_STEADY_MIN
          );
          scheduledNext = true;
          await refreshBadge();
        }
        return;
      }

      if (health.loggedOut) {
        await handleLoginExpired();
        await scheduleAlarm(Alarms.HEALTH_CHECK, Timing.HEALTH_STEADY_MIN, Timing.HEALTH_STEADY_MIN);
        scheduledNext = true;
        return;
      }

      const gameKey =
        gqlLive.ok && (gqlLive.gameKey === 'eft' || gqlLive.gameKey === 'arena')
          ? gqlLive.gameKey
          : health.detectedGame === 'eft' || health.detectedGame === 'arena'
            ? health.detectedGame
            : runtime.activeChannelGameKey;
      const videoHeight = health.videoHeight > 0 ? health.videoHeight : runtime.lastVideoHeight;
      const chatCollapsed = Boolean(health.chatCollapsed);

      if (health.qualityDowngradeTriggered) {
        await appendLog(`화질 하향: ${health.videoHeight}p -> 160p`);
      }

      const domOffline = gqlLive.ok ? Boolean(health.offlineElementFound) : Boolean(health.offline);
      if (domOffline) {
        await triggerSwitch(`방송 종료 (${channel}) -> 채널 전환`);
        return;
      }
      if (!gqlLive.ok && !health.isTargetGame) {
        await triggerSwitch(`게임 변경 (${channel}) -> 채널 전환`);
        return;
      }
      if (health.playerError) {
        await triggerSwitch(`플레이어 오류 (${channel}) -> 채널 전환`);
        return;
      }

      const windowMinimized = await isTabWindowMinimized(runtime.watchTabId);
      const stallEval = evaluateStreamStall({
        health,
        prevTime: runtime.lastVideoTime,
        prevStallCount: runtime.stallCount,
        raidedFrom,
        watchTabMediaUnlocked: Boolean(runtime.watchTabMediaUnlocked),
        windowMinimized
      });

      const display = formatChannelDisplay(channel, gameKey);
      const perfStatsText = buildPerfSummary({
        videoHeight,
        chatCollapsed,
        blockedChatWsCount: runtime.blockedChatWsCount,
        dnrActive: runtime.dnrActive
      });

      if (stallEval.progressed) {
        await updateRuntime({
          activeChannel: channel,
          activeChannelGameKey: gameKey,
          watchTabMediaUnlocked: true,
          lastVideoTime: stallEval.nextVideoTime,
          lastVideoHeight: videoHeight,
          lastChatCollapsed: chatCollapsed,
          stallCount: 0,
          isHealthyStreaming: true
        });
        await updateStatus({
          currentChannel: display,
          playerState: `정상 시청 중 · ${videoHeight}p 탭 음소거`,
          perfStatsText
        });
        await scheduleAlarm(Alarms.HEALTH_CHECK, Timing.HEALTH_STEADY_MIN, Timing.HEALTH_STEADY_MIN);
        scheduledNext = true;
        await refreshBadge();
      } else if (stallEval.deferredByMinimizedWindow) {
        await updateRuntime({
          activeChannel: channel,
          activeChannelGameKey: gameKey,
          lastVideoTime: stallEval.nextVideoTime,
          lastVideoHeight: videoHeight,
          lastChatCollapsed: chatCollapsed,
          stallCount: stallEval.nextStall,
          isHealthyStreaming: false
        });
        await updateStatus({
          currentChannel: display,
          playerState: '크롬 창 최소화 대기 · 창을 한 번 열면 재생 시작',
          perfStatsText
        });
        await scheduleAlarm(
          Alarms.HEALTH_CHECK,
          Timing.HEALTH_RECOVER_MIN,
          Timing.HEALTH_STEADY_MIN
        );
        scheduledNext = true;
        await refreshBadge();
      } else {
        let unlockedNow = Boolean(runtime.watchTabMediaUnlocked);
        if (stallEval.shouldAttemptUnlock) {
          const wake = await unlockWatchTabMedia(runtime.watchTabId, {
            forcePulse: !unlockedNow || Number(health.readyState || 0) === 0
          });
          if (wake?.unlocked) unlockedNow = true;
        }

        await updateRuntime({
          activeChannel: channel,
          activeChannelGameKey: gameKey,
          watchTabMediaUnlocked: unlockedNow,
          lastVideoTime: stallEval.nextVideoTime,
          lastVideoHeight: videoHeight,
          lastChatCollapsed: chatCollapsed,
          stallCount: stallEval.nextStall,
          isHealthyStreaming: false
        });
        await updateStatus({
          currentChannel: display,
          playerState: `재생 확인 중 (${stallEval.nextStall}/3)`,
          perfStatsText
        });
        await refreshBadge();

        if (stallEval.shouldSwitchChannel) {
          await triggerSwitch(`영상 정체 (${channel}) -> 채널 전환`);
        } else {
          await scheduleAlarm(
            Alarms.HEALTH_CHECK,
            Timing.HEALTH_RECOVER_MIN,
            Timing.HEALTH_STEADY_MIN
          );
          scheduledNext = true;
        }
      }
    } finally {
      if (!shouldSwitchNow && !scheduledNext) {
        const latest = await getStatus();
        if (latest.mode === ServiceMode.WATCHING) {
          await scheduleAlarm(
            Alarms.HEALTH_CHECK,
            Timing.HEALTH_RECOVER_MIN,
            Timing.HEALTH_STEADY_MIN
          );
        }
      }
    }
  });

  if (shouldSwitchNow) {
    try {
      await findAndOpenTargetChannel();
    } finally {
      isSwitchingChannel = false;
    }
  }
}

async function applyInventoryScanResult(scan, { manual = false } = {}) {
  const { status, runtime, prefs } = await getAllState();
  const targetGame = getTargetGame(prefs.targetGame);

  if (!scan) {
    if (manual) await appendLog('인벤토리 조회 실패 · 다음 주기 재시도');
    return { action: 'none' };
  }
  if (scan.loggedOut) {
    await handleLoginExpired();
    return { action: 'logged_out' };
  }

  const readyToClaim = scan.readyToClaimCount || 0;
  const inProgressCount = scan.inProgressDropCount || 0;
  const rawCompleted = scan.completedDropCount ?? readyToClaim;
  const rawTotal = scan.totalDropCount ?? inProgressCount + rawCompleted;
  const targetFound = Boolean(scan.targetFound);
  const eftInProgress = Boolean(scan.eftInProgress);
  const arenaInProgress = Boolean(scan.arenaInProgress);
  const maxPct = scan.maxProgressPct ?? -1;

  const nowMs = Date.now();
  const prevWindowExpired =
    runtime.activeWindowEndAt > 0 && nowMs >= runtime.activeWindowEndAt;

  if (isTransientEmptyInventoryScan(scan)) {
    // Only count empty inventory strikes once the watch stream is actually playing
    const nextEmpty = runtime.isHealthyStreaming
      ? (runtime.emptyInventoryChecks || 0) + 1
      : runtime.emptyInventoryChecks || 0;
    const shouldClearStale = prevWindowExpired || status.totalDropCount === 0;
    await updateRuntime({
      emptyInventoryChecks: nextEmpty,
      ...(shouldClearStale
        ? {
            peakTotalDropCount: 0,
            allDoneConfirmStreak: 0,
            lastReadyToClaimAlertCount: 0
          }
        : {})
    });

    if (shouldClearStale) {
      const dateTag = runtime.activeCampaignDateLabel
        ? ` (${runtime.activeCampaignDateLabel})`
        : '';
      await updateStatus({
        readyToClaimCount: 0,
        readyDropNames: [],
        claimedDropNames: [],
        inProgressDropNames: [],
        completedDropCount: 0,
        totalDropCount: 0,
        remainingDropCount: 0,
        allDropsCompleted: false,
        dropProgressText:
          scan.skippedExpiredCount > 0
            ? `새 드롭스 집계 대기 중${dateTag} · 이전 날짜 진행도 제외됨`
            : `새 드롭스 진행 내역 집계 대기 중${dateTag}`
      });
      await refreshBadge();
    }

    if (manual) {
      const prevTag =
        !shouldClearStale && status.totalDropCount > 0
          ? ` (${status.completedDropCount}/${status.totalDropCount})`
          : '';
      await appendLog(
        shouldClearStale
          ? '새 날짜/캠페인 진행 내역 집계 대기 중 (시청 반영 후 표시)'
          : `인벤토리 진행 내역 대기 중 · 기존 현황 유지${prevTag}`
      );
    }
    return {
      action: nextEmpty >= 3 ? 'recheck_campaign' : 'none',
      nextIntervalMin: shouldClearStale
        ? Timing.INVENTORY_NEAR_COMPLETE_MIN
        : Timing.INVENTORY_NORMAL_MIN
    };
  }

  const readyNames = (scan.readyDrops || []).filter(Boolean);
  const claimedNames = (scan.claimedDrops || []).filter(Boolean);
  const inProgressNames = (scan.inProgressDrops || []).filter(Boolean);
  const campaignTitles = (scan.campaignTitles || []).filter(Boolean);
  const incomingSig =
    scan.campaignSignature || [...campaignTitles].sort().join('|') || runtime.lastCampaignKey || '';
  const campaignRolledOver =
    prevWindowExpired ||
    Boolean(
      incomingSig &&
        runtime.activeCampaignSignature &&
        incomingSig !== runtime.activeCampaignSignature
    );

  if (campaignRolledOver && (status.totalDropCount > 0 || (runtime.peakTotalDropCount || 0) > 0)) {
    await appendLog(
      `새 날짜/캠페인 감지${scan.campaignDateLabel ? ` (${scan.campaignDateLabel})` : ''} -> 진행 현황 초기화`
    );
  }

  const basePeak = campaignRolledOver ? 0 : runtime.peakTotalDropCount || 0;
  const baseStreak = campaignRolledOver ? 0 : runtime.allDoneConfirmStreak || 0;
  const baseReadyAlert = campaignRolledOver ? 0 : runtime.lastReadyToClaimAlertCount || 0;

  const peakTotalDropCount = Math.max(basePeak, rawTotal);
  const effectiveTotal = rawTotal > 0 ? rawTotal : peakTotalDropCount;
  const effectiveCompleted = Math.min(rawCompleted, Math.max(effectiveTotal, rawCompleted));

  let emptyInventoryChecks = runtime.emptyInventoryChecks || 0;
  let shouldRecheckCampaignEnded = false;
  if (targetFound || readyToClaim > 0) {
    emptyInventoryChecks = 0;
  } else {
    emptyInventoryChecks += 1;
    if (emptyInventoryChecks >= 3) shouldRecheckCampaignEnded = true;
  }

  let switchGameKey = null;
  if (targetGame.prefValue === 'both' && status.mode === ServiceMode.WATCHING) {
    if (runtime.activeChannelGameKey === 'eft' && !eftInProgress && arenaInProgress) {
      switchGameKey = 'arena';
    } else if (runtime.activeChannelGameKey === 'arena' && !arenaInProgress && eftInProgress) {
      switchGameKey = 'eft';
    }
  }

  let nextIntervalMin = Timing.INVENTORY_IDLE_MIN;
  if (maxPct >= 90) nextIntervalMin = Timing.INVENTORY_NEAR_COMPLETE_MIN;
  else if (targetFound) nextIntervalMin = Timing.INVENTORY_NORMAL_MIN;

  const finalReadyCount = readyNames.length;
  const { looksAllCompleted, nextStreak, allCompletedNow } = evaluateAllCompleted({
    targetFound,
    inProgressCount,
    eftInProgress,
    arenaInProgress,
    finalReadyCount,
    effectiveTotal,
    rawTotal,
    peakTotalDropCount,
    claimedCount: scan.claimedInCampaignCount ?? claimedNames.length,
    prevStreak: baseStreak
  });

  if (looksAllCompleted && !allCompletedNow && status.mode === ServiceMode.WATCHING) {
    nextIntervalMin = Timing.INVENTORY_CONFIRM_ALL_DONE_MIN;
    await appendLog('전체 달성 후보 감지 -> 1분 후 재확인 후 시청 중단 여부 결정');
  }

  let lastReadyAlert = baseReadyAlert;
  if (!allCompletedNow && finalReadyCount > 0) {
    if (finalReadyCount !== lastReadyAlert || manual) {
      lastReadyAlert = finalReadyCount;
      const preview = readyNames.slice(0, 3).join(', ');
      const ratioTag = effectiveTotal > 0 ? ` (${effectiveCompleted}/${effectiveTotal})` : '';
      await appendLog(`달성 완료 ${finalReadyCount}개 수령 대기 중${ratioTag} (${preview})`);
    }
  } else if (finalReadyCount === 0) {
    lastReadyAlert = 0;
  }

  if (scan.needsAccountLink) {
    await appendLog('BSG 계정 미연동 감지 · 트위치/타르코프 연동을 확인해 주세요');
  }

  const resolvedDateLabel =
    scan.campaignDateLabel || (campaignRolledOver ? '' : runtime.activeCampaignDateLabel || '');
  const progressText = buildProgressText({
    effectiveTotal,
    effectiveCompleted,
    inProgressCount,
    finalReadyCount,
    readyNames,
    summaries: scan.progressSummaries || [],
    targetFound,
    targetGamePref: prefs.targetGame,
    campaignDateLabel: resolvedDateLabel
  });

  await updateRuntime({
    peakTotalDropCount,
    emptyInventoryChecks,
    allDoneConfirmStreak: nextStreak,
    currentInventoryIntervalMin: nextIntervalMin,
    lastReadyToClaimAlertCount: lastReadyAlert,
    ...(incomingSig ? { activeCampaignSignature: incomingSig } : {}),
    activeCampaignDateLabel: resolvedDateLabel,
    ...(scan.activeWindowStartAt > 0
      ? { activeWindowStartAt: scan.activeWindowStartAt }
      : campaignRolledOver
        ? { activeWindowStartAt: 0 }
        : {}),
    ...(scan.activeWindowEndAt > 0
      ? { activeWindowEndAt: scan.activeWindowEndAt }
      : campaignRolledOver
        ? { activeWindowEndAt: 0 }
        : {}),
    ...(scan.allowedChannelsByGame
      ? { allowedChannelsByGame: scan.allowedChannelsByGame }
      : {}),
    ...(switchGameKey ? { preferredBothGameKey: switchGameKey } : {})
  });

  await updateStatus({
    dropProgressText: progressText,
    readyToClaimCount: finalReadyCount,
    readyDropNames: readyNames,
    claimedDropNames: claimedNames,
    inProgressDropNames: inProgressNames,
    completedDropCount: effectiveCompleted,
    totalDropCount: effectiveTotal,
    remainingDropCount: inProgressCount,
    allDropsCompleted: !campaignRolledOver && status.allDropsCompleted && inProgressCount === 0
  });

  if (manual && finalReadyCount === 0 && !allCompletedNow) {
    const firstLine = progressText.split('\n')[0] || progressText;
    await appendLog(`인벤토리: ${firstLine}`);
  }

  await refreshBadge();

  if (allCompletedNow && status.mode === ServiceMode.WATCHING) {
    return {
      action: 'all_completed',
      completed: effectiveCompleted,
      total: effectiveTotal,
      readyNames,
      signature: incomingSig,
      campaignIds: Array.isArray(scan.campaignIds) ? scan.campaignIds : []
    };
  }
  if (shouldRecheckCampaignEnded && status.mode === ServiceMode.WATCHING) {
    return { action: 'recheck_campaign' };
  }
  if (switchGameKey) {
    return { action: 'switch_game', nextGameKey: switchGameKey, nextIntervalMin };
  }
  return { action: 'none', nextIntervalMin };
}

async function scanInventoryViaDomFallback(targetGame, peakTotalDropCount) {
  return withTempTab(TwitchUrls.INVENTORY, { blockerMode: 'stealth' }, async (tabId) => {
    let res = await pollUntilReady({
      initialDelayMs: 3500,
      stepMs: 1500,
      maxAttempts: 7,
      probe: async () => {
        const r = await execInTab(tabId, scanInventoryFn, [targetGame.jsMode]);
        const hasProgress = (r?.inProgressDropCount || 0) > 0;
        const rawTotalNow = r?.totalDropCount || 0;
        const ready = Boolean(
          r &&
            (r.loggedOut ||
              (r.targetFound && hasProgress) ||
              ((r.readyToClaimCount || 0) > 0 &&
                (peakTotalDropCount === 0 || rawTotalNow >= peakTotalDropCount)))
        );
        return [r, ready];
      }
    });

    if (res && res.targetFound && (res.inProgressDropCount || 0) === 0 && !res.loggedOut) {
      await execInTab(tabId, scrollTwitchContainersFn, [900]);
      await sleep(2000);
      res = (await execInTab(tabId, scanInventoryFn, [targetGame.jsMode])) || res;
    } else if (res && !res.targetFound && !res.loggedOut) {
      await execInTab(tabId, scrollTwitchContainersFn, [900]);
      await sleep(1500);
      res = (await execInTab(tabId, scanInventoryFn, [targetGame.jsMode])) || res;
    }
    return res;
  });
}

async function checkInventoryNow({ manual = false } = {}) {
  let postAction = { action: 'none', nextIntervalMin: Timing.INVENTORY_NORMAL_MIN };

  await inventoryMutex.withLock(async () => {
    const status = await getStatus();
    if (status.mode !== ServiceMode.WATCHING) {
      await chrome.alarms.clear(Alarms.INVENTORY_CHECK);
      return;
    }

    const auth = await syncAuthStatus();
    if (!auth.loggedIn) {
      await handleLoginExpired();
      return;
    }

    const { runtime, prefs } = await getAllState();
    const targetGame = getTargetGame(prefs.targetGame);
    if (manual) await appendLog('인벤토리 확인 중');

    // 1) Read-only GQL first (zero temp tabs, ~50ms)
    let scan = null;
    const gqlInv = await fetchInventoryGql(auth.token, targetGame.jsMode);
    if (gqlInv.ok && gqlInv.result) {
      scan = gqlInv.result;
      await updateRuntime({ lastScanSource: 'gql' });
    } else {
      // 2) Automatic temp-tab DOM fallback
      await appendLog(`GQL 인벤토리 조회 실패(${gqlInv.error || 'fallback'}) -> 임시 탭 폴백 확인`);
      await updateRuntime({ lastScanSource: 'dom' });
      try {
        scan = await scanInventoryViaDomFallback(targetGame, runtime.peakTotalDropCount || 0);
      } catch (_) {
        scan = null;
      }
    }

    const afterStatus = await getStatus();
    if (afterStatus.mode !== ServiceMode.WATCHING) return;

    postAction = await applyInventoryScanResult(scan, { manual });
  });

  if (postAction.action === 'all_completed') {
    await enterAllCompletedWaitMode(postAction);
  } else if (postAction.action === 'recheck_campaign') {
    // Verify via zero-tab GQL first so we NEVER close/restart the watch tab while today's campaign is still active
    const auth = await checkTwitchAuth();
    const prefs = await getPrefs();
    const targetGame = getTargetGame(prefs.targetGame);
    const gqlCamp = auth.loggedIn
      ? await fetchCampaignsGql(auth.token, targetGame.jsMode)
      : { ok: false };

    if (gqlCamp.ok && gqlCamp.result?.active) {
      await updateRuntime({
        emptyInventoryChecks: 0,
        ...(gqlCamp.result.campaignSignature
          ? { activeCampaignSignature: gqlCamp.result.campaignSignature }
          : {}),
        ...(gqlCamp.result.campaignDateLabel
          ? { activeCampaignDateLabel: gqlCamp.result.campaignDateLabel }
          : {}),
        ...(gqlCamp.result.activeWindowStartAt
          ? { activeWindowStartAt: gqlCamp.result.activeWindowStartAt }
          : {}),
        ...(gqlCamp.result.activeWindowEndAt
          ? { activeWindowEndAt: gqlCamp.result.activeWindowEndAt }
          : {})
      });
      await scheduleAlarm(
        Alarms.INVENTORY_CHECK,
        Timing.INVENTORY_NORMAL_MIN,
        Timing.INVENTORY_NORMAL_MIN
      );
    } else {
      await appendLog('드롭스 종료 여부 확인 중');
      await startUnifiedAutoMode(false);
    }
  } else if (postAction.action === 'switch_game') {
    const label =
      postAction.nextGameKey === 'arena'
        ? '본편 완료 / 아레나 잔여 -> 아레나 전환'
        : '아레나 완료 / 본편 잔여 -> 본편 전환';
    await appendLog(label);
    await updateRuntime({ activeChannel: null });
    await scheduleAlarm(
      Alarms.INVENTORY_CHECK,
      postAction.nextIntervalMin || Timing.INVENTORY_NORMAL_MIN
    );
    await findAndOpenTargetChannel();
  } else {
    const status = await getStatus();
    if (status.mode === ServiceMode.WATCHING) {
      await scheduleAlarm(
        Alarms.INVENTORY_CHECK,
        postAction.nextIntervalMin || Timing.INVENTORY_NORMAL_MIN
      );
    }
  }
}

async function enterAllCompletedWaitMode({
  completed,
  total,
  readyNames,
  signature,
  campaignIds = []
}) {
  const runtime = await getRuntime();
  await clearAllAlarms();
  if (runtime.watchTabId) {
    await closeTabSafely(runtime.watchTabId);
  }
  cachedWatchTabId = null;
  await sweepOrphanedTempTabs();
  await clearAllBlockerRules();

  const lastCheck = formatTimeOffset(0);
  const nextCheck = formatTimeOffset(Timing.CAMPAIGN_POLL_MIN * 60 * 1000);

  await updateRuntime({
    watchTabId: null,
    watchTabMediaUnlocked: false,
    activeChannel: null,
    isHealthyStreaming: false,
    pausedAfterAllDropsCompleted: true,
    completedCampaignSignature: signature || '',
    completedCampaignIds: Array.isArray(campaignIds) ? campaignIds : [],
    lastCheckTimeStr: lastCheck,
    nextCheckTimeStr: nextCheck,
    dnrActive: false
  });

  const ratioText = total > 0 ? `${completed} / ${total}개` : `${readyNames.length}개`;
  const readySummary =
    readyNames.length > 0
      ? `수령 대기 ${readyNames.length}개: ${readyNames.slice(0, 3).join(', ')}${readyNames.length > 3 ? ` 외 ${readyNames.length - 3}개` : ''}`
      : '현재 수령 대기 중인 드롭스 없음';

  await appendLog(`전체 달성 완료 (${ratioText}) -> 시청 탭 종료 · 새 드롭스 대기 전환`);
  await updateStatus({
    mode: ServiceMode.WAITING_FOR_DROPS,
    currentChannel: '시청 중단 (전체 달성)',
    playerState: `전체 달성 완료 · 다음 드롭스 확인 ${nextCheck}`,
    dropProgressText: `받을 수 있는 드롭스를 모두 달성했습니다 (${ratioText})\n${readySummary}`,
    readyToClaimCount: readyNames.length,
    readyDropNames: readyNames,
    completedDropCount: completed,
    totalDropCount: total,
    remainingDropCount: 0,
    allDropsCompleted: true,
    perfStatsText: '시청 탭 OFF · 무탭(GQL) 10분마다 새 드롭스 체크'
  });

  await scheduleAlarm(Alarms.ALL_DONE_POLL, Timing.CAMPAIGN_POLL_MIN);
  await refreshBadge();
}

async function checkNewDropsAfterCompletion({ manual = false } = {}) {
  return campaignMutex.withLock(async () => {
    const { status, runtime, prefs } = await getAllState();
    if (status.mode !== ServiceMode.WAITING_FOR_DROPS || !runtime.pausedAfterAllDropsCompleted) {
      await chrome.alarms.clear(Alarms.ALL_DONE_POLL);
      return;
    }

    const auth = await syncAuthStatus();
    if (!auth.loggedIn) {
      await handleLoginExpired();
      await scheduleAlarm(Alarms.ALL_DONE_POLL, Timing.CAMPAIGN_POLL_MIN);
      return;
    }

    const targetGame = getTargetGame(prefs.targetGame);
    if (manual) await appendLog('새 드롭스 여부 및 수령 대기 확인 중');

    let invResult = null;
    let campResult = null;

    // 1) Read-only GQL first (zero temp tabs)
    const gqlInv = await fetchInventoryGql(auth.token, targetGame.jsMode);
    if (gqlInv.ok && gqlInv.result) {
      invResult = gqlInv.result;
      if ((invResult.inProgressDropCount || 0) === 0) {
        const gqlCamp = await fetchCampaignsGql(auth.token, targetGame.jsMode);
        if (gqlCamp.ok && gqlCamp.result) campResult = gqlCamp.result;
      }
    } else {
      // 2) Temp-tab DOM fallback
      await appendLog('GQL 새 드롭스 확인 실패 -> 임시 탭 폴백 확인');
      try {
        await withTempTab(TwitchUrls.INVENTORY, { blockerMode: 'stealth' }, async (tabId, helpers) => {
          invResult = await pollUntilReady({
            initialDelayMs: 3500,
            stepMs: 1500,
            maxAttempts: 4,
            probe: async () => {
              const r = await execInTab(tabId, scanInventoryFn, [targetGame.jsMode]);
              const ready = Boolean(
                r && (r.loggedOut || r.targetFound || (r.readyToClaimCount || 0) > 0)
              );
              return [r, ready];
            }
          });

          const hasNewInProgress = (invResult?.inProgressDropCount || 0) > 0;
          if (!invResult?.loggedOut && !hasNewInProgress) {
            await helpers.navigate(TwitchUrls.CAMPAIGNS);
            campResult = await pollUntilReady({
              initialDelayMs: 3000,
              stepMs: 1500,
              maxAttempts: 4,
              probe: async () => {
                const r = await execInTab(tabId, checkTarkovCampaignFn, [targetGame.jsMode]);
                const ready = Boolean(
                  r && (r.loggedOut || r.active || (r.totalCampaigns || 0) >= 8)
                );
                return [r, ready];
              }
            });
          }
        });
      } catch (_) {}
    }

    const afterStatus = await getStatus();
    if (afterStatus.mode === ServiceMode.IDLE) return;

    if (invResult?.loggedOut || campResult?.loggedOut) {
      await handleLoginExpired();
      await scheduleAlarm(Alarms.ALL_DONE_POLL, Timing.CAMPAIGN_POLL_MIN);
      return;
    }

    const lastCheck = formatTimeOffset(0);
    const nextCheck = formatTimeOffset(Timing.CAMPAIGN_POLL_MIN * 60 * 1000);
    const newInProgress = invResult?.inProgressDropCount || 0;
    const newReadyNames = (invResult?.readyDrops || []).filter(Boolean);
    const newClaimedNames = (invResult?.claimedDrops || []).filter(Boolean);

    const campEft = (campResult?.eftTitle || '').trim();
    const campArena = (campResult?.arenaTitle || '').trim();
    const sig = (runtime.completedCampaignSignature || '').toLowerCase();
    const completedIds = new Set(
      Array.isArray(runtime.completedCampaignIds) ? runtime.completedCampaignIds : []
    );
    const activeCampIds = Array.isArray(campResult?.campaignIds) ? campResult.campaignIds : [];
    const hasNewCampaignId =
      completedIds.size > 0 &&
      activeCampIds.length > 0 &&
      activeCampIds.some((id) => !completedIds.has(id));
    const completedWindowExpired =
      runtime.activeWindowEndAt > 0 && Date.now() >= runtime.activeWindowEndAt;

    const brandNewCampaignDetected =
      Boolean(campResult?.active) &&
      (completedWindowExpired ||
        hasNewCampaignId ||
        (completedIds.size === 0 &&
          Boolean(campEft || campArena) &&
          Boolean(sig) &&
          (!campEft || !sig.includes(campEft.toLowerCase())) &&
          (!campArena || !sig.includes(campArena.toLowerCase()))));

    if (newInProgress > 0 || brandNewCampaignDetected) {
      const nextDateLabel =
        invResult?.campaignDateLabel || campResult?.campaignDateLabel || '';
      await updateRuntime({
        pausedAfterAllDropsCompleted: false,
        peakTotalDropCount: 0,
        allDoneConfirmStreak: 0,
        completedCampaignSignature: '',
        completedCampaignIds: [],
        activeCampaignSignature:
          invResult?.campaignSignature || campResult?.campaignSignature || '',
        activeCampaignDateLabel: nextDateLabel,
        activeWindowStartAt:
          invResult?.activeWindowStartAt || campResult?.activeWindowStartAt || 0,
        activeWindowEndAt:
          invResult?.activeWindowEndAt || campResult?.activeWindowEndAt || 0
      });
      await updateStatus({
        readyToClaimCount: 0,
        readyDropNames: [],
        claimedDropNames: [],
        inProgressDropNames: [],
        completedDropCount: 0,
        totalDropCount: 0,
        remainingDropCount: 0,
        allDropsCompleted: false,
        dropProgressText: nextDateLabel
          ? `새 드롭스 감지 (${nextDateLabel}) · 집계 시작 중`
          : '새 드롭스 감지 · 집계 시작 중'
      });
      await appendLog(
        `새 드롭스 감지${nextDateLabel ? ` (${nextDateLabel})` : ''} (잔여 ${newInProgress}개) -> 자동 시청 재개`
      );
      await enterWatchingMode();
      return;
    }

    await updateRuntime({ lastCheckTimeStr: lastCheck, nextCheckTimeStr: nextCheck });
    const prev = await getStatus();
    const ratioText =
      prev.totalDropCount > 0 ? `${prev.completedDropCount} / ${prev.totalDropCount}개` : '완료';
    const readySummary =
      newReadyNames.length > 0
        ? `수령 대기 ${newReadyNames.length}개: ${newReadyNames.slice(0, 3).join(', ')}${newReadyNames.length > 3 ? ` 외 ${newReadyNames.length - 3}개` : ''}`
        : '수령 대기 중인 드롭스 없음 · 새 드롭스 시작 대기 중';

    await updateStatus({
      mode: ServiceMode.WAITING_FOR_DROPS,
      currentChannel: '시청 중단 (전체 달성)',
      playerState: `전체 달성 완료 · 다음 확인 ${nextCheck}`,
      dropProgressText: `받을 수 있는 드롭스를 모두 달성했습니다 (${ratioText})\n${readySummary}`,
      readyToClaimCount: newReadyNames.length,
      readyDropNames: newReadyNames,
      claimedDropNames: newClaimedNames.length > 0 ? newClaimedNames : prev.claimedDropNames,
      inProgressDropNames: [],
      allDropsCompleted: true,
      perfStatsText: '시청 탭 OFF · 무탭(GQL) 10분마다 새 드롭스 체크'
    });
    await scheduleAlarm(Alarms.ALL_DONE_POLL, Timing.CAMPAIGN_POLL_MIN);
    if (manual) {
      await appendLog(`새 드롭스 없음 · 수령 대기 ${newReadyNames.length}개 (다음 확인 ${nextCheck})`);
    }
    await refreshBadge();
  });
}

/**
 * Hybrid self-button drop claim (uses real Twitch inventory tab so Client-Integrity always passes).
 */
async function claimDropsNow() {
  return claimMutex.withLock(async () => {
    const auth = await syncAuthStatus();
    if (!auth.loggedIn) {
      await handleLoginExpired();
      return { ok: false, message: '트위치 로그인이 필요합니다.' };
    }

    const prefs = await getPrefs();
    const targetGame = getTargetGame(prefs.targetGame);

    await updateStatus({
      claimInProgress: true,
      lastClaimMessage: '트위치 인벤토리에서 수령 중...'
    });
    await appendLog(`자체 버튼 수령 시작 (${targetGame.shortBadge})`);

    let outcome = { ok: false, message: '수령 중 오류가 발생했습니다.' };

    try {
      await withTempTab(TwitchUrls.INVENTORY, { blockerMode: 'claim' }, async (tabId, helpers) => {
        await pollUntilReady({
          initialDelayMs: 3200,
          stepMs: 1200,
          maxAttempts: 5,
          probe: async () => {
            const r = await execInTab(tabId, scanInventoryFn, [targetGame.jsMode]);
            const ready = Boolean(
              r && (r.loggedOut || (r.readyToClaimCount || 0) > 0 || r.targetFound)
            );
            return [r, ready];
          }
        });

        let claimRes = await execInTab(tabId, claimReadyDropsFn, [targetGame.jsMode]);
        if (claimRes && !claimRes.loggedOut && claimRes.attempted === 0) {
          await execInTab(tabId, scrollTwitchContainersFn, [900]);
          await sleep(1500);
          claimRes = await execInTab(tabId, claimReadyDropsFn, [targetGame.jsMode]);
        }

        if (!claimRes) {
          outcome = { ok: false, message: '인벤토리 응답 없음 · 직접 확인해 주세요.' };
          await helpers.keepOpenAndFocus();
          return;
        }

        if (claimRes.loggedOut) {
          await handleLoginExpired();
          outcome = { ok: false, message: '트위치 로그인 세션이 만료되었습니다.' };
          return;
        }

        // Refresh latest numbers via GQL first (exact), fallback to DOM on the already-open tab
        const gqlRefreshed = await fetchInventoryGql(auth.token, targetGame.jsMode);
        const refreshedScan =
          gqlRefreshed.ok && gqlRefreshed.result
            ? gqlRefreshed.result
            : await execInTab(tabId, scanInventoryFn, [targetGame.jsMode]);

        if (refreshedScan && !refreshedScan.loggedOut) {
          if (
            isTransientEmptyInventoryScan(refreshedScan) &&
            claimRes.claimedCount > 0 &&
            claimRes.remainingCount === 0
          ) {
            const cur = await getStatus();
            const mergedClaimed = Array.from(
              new Set([...(cur.claimedDropNames || []), ...(claimRes.claimedNames || [])])
            ).slice(0, 30);
            await updateStatus({
              readyToClaimCount: 0,
              readyDropNames: [],
              claimedDropNames: mergedClaimed,
              dropProgressText: cur.allDropsCompleted
                ? `받을 수 있는 드롭스를 모두 달성했습니다 (${cur.completedDropCount} / ${cur.totalDropCount || cur.completedDropCount}개)\n수령 대기 중인 드롭스 없음 · 새 드롭스 시작 대기 중`
                : cur.dropProgressText
            });
            await updateRuntime({ lastReadyToClaimAlertCount: 0 });
          } else {
            await applyInventoryScanResult(refreshedScan, { manual: false });
          }
        }

        if (claimRes.attempted === 0) {
          outcome = { ok: true, message: '현재 수령 대기 중인 드롭스가 없습니다.' };
          await appendLog('수령 대기 중인 드롭스 없음');
          return;
        }

        if (claimRes.remainingCount === 0 && !claimRes.errorReason) {
          outcome = {
            ok: true,
            message: `드롭스 ${claimRes.claimedCount}개 수령 완료!`
          };
          await appendLog(`자체 수령 완료 (${claimRes.claimedCount}개)`);
          return;
        }

        const detail = claimRes.errorReason
          ? ` (${claimRes.errorReason})`
          : ` (남은 ${claimRes.remainingCount}개)`;
        outcome = {
          ok: false,
          message: `일부 수령 미완료${detail} · 인벤토리 탭을 열었습니다.`
        };
        await appendLog(
          `자체 수령 폴백: ${claimRes.claimedCount}/${claimRes.attempted}개 완료 · 인벤토리 탭 열기`
        );
        await helpers.keepOpenAndFocus();
      });
    } catch (_) {
      outcome = { ok: false, message: '수령 처리 실패 · 인벤토리에서 직접 확인해 주세요.' };
      await openOrFocusUrl(TwitchUrls.INVENTORY);
    } finally {
      await updateStatus({
        claimInProgress: false,
        lastClaimMessage: outcome.message
      });
      await refreshBadge();
    }

    return outcome;
  });
}

// ============================================================================
// Chrome Extension Event Listeners
// ============================================================================

chrome.alarms.onAlarm.addListener((alarm) => {
  switch (alarm.name) {
    case Alarms.CAMPAIGN_POLL:
      checkTarkovCampaignNow({ manual: false }).catch(() => {});
      break;
    case Alarms.ALL_DONE_POLL:
      checkNewDropsAfterCompletion({ manual: false }).catch(() => {});
      break;
    case Alarms.HEALTH_CHECK:
      checkWatchHealth().catch(() => {});
      break;
    case Alarms.INVENTORY_CHECK:
      checkInventoryNow({ manual: false }).catch(() => {});
      break;
    default:
      break;
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if (consumeInternalClose(tabId)) return;
  if (cachedWatchTabId !== null && tabId !== cachedWatchTabId) return;

  const runtime = await getRuntime();
  cachedWatchTabId = runtime.watchTabId;
  if (runtime.watchTabId === tabId) {
    const status = await getStatus();
    if (status.mode === ServiceMode.WATCHING) {
      cachedWatchTabId = null;
      await updateRuntime({ watchTabId: null });
      await stopAutoMode('시청 탭이 수동으로 닫힘 · 자동 실행 중지');
    }
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (changeInfo.mutedInfo?.muted === false) {
    if (cachedWatchTabId !== null && tabId !== cachedWatchTabId) return;
    const runtime = await getRuntime();
    cachedWatchTabId = runtime.watchTabId;
    if (runtime.watchTabId === tabId) {
      const status = await getStatus();
      if (status.mode === ServiceMode.WATCHING) {
        try {
          await chrome.tabs.update(tabId, { muted: true });
        } catch (_) {}
      }
    }
  }
});

chrome.windows.onFocusChanged.addListener(async (windowId) => {
  if (!Number.isInteger(windowId) || windowId === chrome.windows.WINDOW_ID_NONE) return;
  if (isSwitchingChannel) return;
  const { status, runtime } = await getAllState();
  if (
    status.mode === ServiceMode.WATCHING &&
    !runtime.watchTabMediaUnlocked &&
    Number.isInteger(runtime.watchTabId)
  ) {
    checkWatchHealth().catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const actionType = message?.type;
  const extOrigin = typeof chrome.runtime.getURL === 'function' ? chrome.runtime.getURL('') : '';
  if (!validateMessageSender(actionType, sender, chrome.runtime.id, extOrigin)) {
    sendResponse({ ok: false, reason: 'FORBIDDEN_SENDER' });
    return false;
  }

  const handle = async () => {
    switch (actionType) {
      case Actions.GET_SNAPSHOT: {
        await syncAuthStatus();
        await ensureActiveAlarms();
        const state = await getAllState();
        await syncActionBadge(state.status, state.runtime, state.prefs);
        return { ok: true, ...state };
      }

      case Actions.START:
        return startUnifiedAutoMode(true);

      case Actions.STOP:
        return stopAutoMode('실행 중지');

      case Actions.CHECK_NOW: {
        const { status, runtime } = await getAllState();
        if (status.mode === ServiceMode.WATCHING) {
          checkWatchHealth().catch(() => {});
          checkInventoryNow({ manual: true }).catch(() => {});
          return { ok: true };
        }
        if (status.mode === ServiceMode.WAITING_FOR_DROPS || status.mode === ServiceMode.CHECKING) {
          if (runtime.pausedAfterAllDropsCompleted) {
            checkNewDropsAfterCompletion({ manual: true }).catch(() => {});
          } else {
            checkTarkovCampaignNow({ manual: true }).catch(() => {});
          }
          return { ok: true };
        }
        return { ok: false, reason: 'NOT_RUNNING' };
      }

      case Actions.SWITCH_CHANNEL: {
        const { status, runtime } = await getAllState();
        if (status.mode !== ServiceMode.WATCHING) {
          return { ok: false, reason: 'NOT_WATCHING' };
        }
        const nextCooldowns = putChannelCooldown(runtime.channelCooldowns, runtime.activeChannel);
        await updateRuntime({ activeChannel: null, channelCooldowns: nextCooldowns });
        await appendLog('채널 수동 전환');
        findAndOpenTargetChannel().catch(() => {});
        return { ok: true };
      }

      case Actions.CLAIM_DROPS:
        return claimDropsNow();

      case Actions.OPEN_INVENTORY: {
        await openOrFocusUrl(TwitchUrls.INVENTORY);
        return { ok: true };
      }

      case Actions.OPEN_LOGIN: {
        await openOrFocusUrl(TwitchUrls.LOGIN);
        return { ok: true };
      }

      case Actions.FOCUS_WATCH_TAB: {
        const runtime = await getRuntime();
        if (runtime.watchTabId) {
          const focused = await focusTabById(runtime.watchTabId);
          return { ok: focused };
        }
        return { ok: false };
      }

      case Actions.UPDATE_TARGET_GAME: {
        const nextPref = message.targetGame;
        const target = getTargetGame(nextPref);
        const prevPrefs = await getPrefs();
        if (prevPrefs.targetGame === target.prefValue) return { ok: true };

        await updatePrefs({ targetGame: target.prefValue });
        await appendLog(`대상 게임 변경: ${target.displayName}`);

        const { status, runtime } = await getAllState();
        if (status.mode === ServiceMode.WAITING_FOR_DROPS || status.mode === ServiceMode.CHECKING) {
          await updateRuntime({
            pausedAfterAllDropsCompleted: false,
            peakTotalDropCount: 0,
            allDoneConfirmStreak: 0,
            completedCampaignSignature: '',
            completedCampaignIds: [],
            activeCampaignSignature: '',
            activeWindowStartAt: 0,
            activeWindowEndAt: 0
          });
          await updateStatus({ allDropsCompleted: false });
          checkTarkovCampaignNow({ manual: true }).catch(() => {});
        } else if (status.mode === ServiceMode.WATCHING) {
          const matchesCurrent =
            target.prefValue === 'both' ||
            (target.prefValue === 'eft' && runtime.activeChannelGameKey === 'eft') ||
            (target.prefValue === 'arena' && runtime.activeChannelGameKey === 'arena');
          if (!matchesCurrent) {
            startUnifiedAutoMode(false).catch(() => {});
          } else {
            // Reset peakTotalDropCount so narrowing Both -> EFT/Arena never blocks completion detection
            await updateRuntime({
              peakTotalDropCount: 0,
              allDoneConfirmStreak: 0,
              activeCampaignSignature: ''
            });
            checkInventoryNow({ manual: true }).catch(() => {});
            await refreshBadge();
          }
        } else {
          await refreshBadge();
        }
        return { ok: true };
      }

      case Actions.UPDATE_PREFERRED_STREAMERS: {
        const sanitized = String(message.value || '').trim().slice(0, 500);
        await updatePrefs({ preferredStreamersRaw: sanitized });
        return { ok: true };
      }

      case Actions.CLEAR_LOGS: {
        await clearLogs();
        return { ok: true };
      }

      case Actions.STREAM_ENDED: {
        if (isSwitchingChannel) return { ok: false };
        const { status, runtime, prefs } = await getAllState();
        if (status.mode !== ServiceMode.WATCHING) return { ok: false };
        if (!sender?.tab?.id || sender.tab.id !== runtime.watchTabId) return { ok: false };

        const now = Date.now();
        if (now - (runtime.lastStreamEndedSignalAt || 0) < Timing.STREAM_ENDED_DEBOUNCE_MS) {
          return { ok: false };
        }
        const currentCh = runtime.activeChannel;
        if (!currentCh) return { ok: false };

        const allowedReasons = new Set(['video_ended', 'offline_banner', 'non_live_route']);
        const safeReason = allowedReasons.has(message.reason) ? message.reason : 'ended';

        // Guard against false video_ended events when pre-roll/mid-roll ads finish while stream is live
        if (safeReason === 'video_ended') {
          const auth = await checkTwitchAuth();
          const targetGame = getTargetGame(prefs.targetGame);
          const gqlLive = await checkPreferredStreamerGql(currentCh, targetGame.jsMode, auth.token);
          if (gqlLive.ok && gqlLive.live && gqlLive.isTargetGame) {
            return { ok: false, ignored: 'still_live' };
          }
        }

        const nextCooldowns = putChannelCooldown(runtime.channelCooldowns, currentCh);
        await updateRuntime({
          lastStreamEndedSignalAt: now,
          activeChannel: null,
          isHealthyStreaming: false,
          channelCooldowns: nextCooldowns
        });
        await appendLog(
          `방송 종료 즉시 감지 (${currentCh} · ${safeReason}) -> 다른 방송으로 전환`
        );
        findAndOpenTargetChannel().catch(() => {});
        return { ok: true };
      }

      case Actions.CHAT_WS_BLOCKED: {
        const { status, runtime } = await getAllState();
        if (status.mode !== ServiceMode.WATCHING) return { ok: false };
        if (!sender?.tab?.id || sender.tab.id !== runtime.watchTabId) return { ok: false };
        const rawCount = Number(message.count);
        if (!Number.isFinite(rawCount) || rawCount <= 0) return { ok: false };
        const prevCount = runtime.blockedChatWsCount || 0;
        const count = Math.min(Math.floor(rawCount), prevCount + 50, 99999);
        if (count > prevCount) {
          await updateRuntime({ blockedChatWsCount: count });
          await updateStatus({
            perfStatsText: buildPerfSummary({
              videoHeight: runtime.lastVideoHeight,
              chatCollapsed: runtime.lastChatCollapsed,
              blockedChatWsCount: count,
              dnrActive: runtime.dnrActive
            })
          });
        }
        return { ok: true };
      }

      default:
        return { ok: false, reason: 'UNKNOWN_ACTION' };
    }
  };

  handle()
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: String(err) }));
  return true;
});

async function restoreOnStartup() {
  await sweepOrphanedTempTabs();
  const { status, runtime } = await getAllState();
  await syncAuthStatus();

  if (status.mode === ServiceMode.WATCHING) {
    if (await isTabAlive(runtime.watchTabId)) {
      cachedWatchTabId = runtime.watchTabId;
      await syncWatchTabBlocker(runtime.watchTabId);
      await scheduleAlarm(Alarms.HEALTH_CHECK, Timing.HEALTH_RECOVER_MIN, Timing.HEALTH_STEADY_MIN);
      await scheduleAlarm(
        Alarms.INVENTORY_CHECK,
        Timing.INVENTORY_FIRST_CHECK_MIN,
        runtime.currentInventoryIntervalMin || Timing.INVENTORY_NORMAL_MIN
      );
      checkWatchHealth().catch(() => {});
      checkInventoryNow({ manual: false }).catch(() => {});
    } else {
      await startUnifiedAutoMode(false);
    }
  } else if (status.mode === ServiceMode.WAITING_FOR_DROPS) {
    const alarmName = runtime.pausedAfterAllDropsCompleted
      ? Alarms.ALL_DONE_POLL
      : Alarms.CAMPAIGN_POLL;
    await scheduleAlarm(alarmName, Timing.CAMPAIGN_POLL_MIN, Timing.CAMPAIGN_POLL_MIN);
  } else if (status.mode === ServiceMode.CHECKING) {
    await startUnifiedAutoMode(false);
  }

  await refreshBadge();
}

chrome.runtime.onInstalled.addListener(() => {
  restoreOnStartup().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  restoreOnStartup().catch(() => {});
});
