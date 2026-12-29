import { Actions, ServiceMode, Timing, getTargetGame } from './constants.js';

const CONTENT_SCRIPT_ACTIONS = new Set([Actions.STREAM_ENDED, Actions.CHAT_WS_BLOCKED]);

/**
 * Enforces privilege separation between extension popup UI and Twitch tab content scripts.
 */
export function validateMessageSender(actionType, sender, extId, extOrigin) {
  if (!actionType || !sender || !extId || sender.id !== extId) return false;
  if (CONTENT_SCRIPT_ACTIONS.has(actionType)) {
    const tabId = sender?.tab?.id;
    const senderUrl = String(sender?.url || sender?.tab?.url || '');
    return (
      Number.isInteger(tabId) &&
      tabId > 0 &&
      /^https:\/\/(www|m)\.twitch\.tv\//i.test(senderUrl)
    );
  }
  if (sender.tab) return false;
  const senderUrl = String(sender.url || '');
  return Boolean(extOrigin && senderUrl.startsWith(extOrigin));
}

export function classifyGame(href, text) {
  const h = String(href || '').toLowerCase();
  const t = String(text || '').toLowerCase();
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
}

export function matchesMode(gameKey, mode) {
  if (mode === 'both') return gameKey === 'eft' || gameKey === 'arena';
  return gameKey === mode;
}

export function parsePreferredStreamers(raw) {
  if (!raw) return [];
  const seen = new Set();
  const out = [];
  for (const token of String(raw).split(/[,\n\s]+/)) {
    const clean = token.trim().toLowerCase().replace(/^@/, '');
    if (/^[a-z0-9_]{2,30}$/.test(clean) && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

const TWITCH_RESERVED_ROUTES = new Set([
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
  'bits',
  'moderator'
]);

export function extractChannelSlugFromUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    if (!/(^|\.)twitch\.tv$/i.test(u.hostname)) return '';
    const m = u.pathname.match(/^\/([a-zA-Z0-9_]{2,30})(?:\/)?$/);
    if (!m) return '';
    const slug = m[1].toLowerCase();
    return TWITCH_RESERVED_ROUTES.has(slug) ? '' : slug;
  } catch (_) {
    return '';
  }
}

export function formatChannelDisplay(channel, gameKey) {
  const tag = gameKey === 'arena' ? '[아레나]' : '[본편]';
  return `${tag} ${channel}`;
}

export function formatTimeOffset(offsetMs = 0, nowMs = Date.now()) {
  const d = new Date(nowMs + offsetMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function formatLogTimestamp(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function pruneCooldowns(cooldowns, nowMs = Date.now()) {
  const next = {};
  for (const [k, until] of Object.entries(cooldowns || {})) {
    if (typeof until === 'number' && until > nowMs) {
      next[k] = until;
    }
  }
  return next;
}

export function isOnCooldown(cooldowns, channel, nowMs = Date.now()) {
  if (!channel) return false;
  const key = String(channel).toLowerCase();
  const until = cooldowns?.[key];
  return typeof until === 'number' && nowMs < until;
}

export function putChannelCooldown(
  cooldowns,
  channel,
  nowMs = Date.now(),
  durationMs = Timing.CHANNEL_COOLDOWN_MS
) {
  const next = pruneCooldowns(cooldowns, nowMs);
  if (channel) {
    next[String(channel).toLowerCase()] = nowMs + durationMs;
  }
  return next;
}

export function isTransientEmptyInventoryScan(scan) {
  if (!scan) return true;
  return (
    !scan.targetFound &&
    (scan.totalDropCount || 0) === 0 &&
    (scan.readyToClaimCount || 0) === 0 &&
    (scan.inProgressDropCount || 0) === 0
  );
}

/**
 * Pure evaluator for watch-tab playback progress, recovery wake pulses, and minimized-window deferral.
 * Prevents false 91s channel-switch loops when Chromium's DeferMediaLoad holds a never-shown tab in a minimized window.
 */
export function evaluateStreamStall({
  health,
  prevTime = -1,
  prevStallCount = 0,
  raidedFrom = '',
  watchTabMediaUnlocked = false,
  windowMinimized = false
}) {
  const currentTime = Number(health?.currentTime);
  const readyState = Number(health?.readyState || 0);
  const hasVideo = Boolean(health?.hasVideo);
  const paused = Boolean(health?.paused);
  const validTime = Number.isFinite(currentTime) && currentTime > 0;
  const effectivePrevTime = raidedFrom ? -1 : prevTime;

  const progressed =
    hasVideo &&
    readyState >= 2 &&
    !paused &&
    validTime &&
    (effectivePrevTime < 0 || Math.abs(currentTime - effectivePrevTime) > 0.2);

  if (progressed) {
    return {
      progressed: true,
      deferredByMinimizedWindow: false,
      shouldAttemptUnlock: false,
      shouldSwitchChannel: false,
      nextStall: 0,
      nextVideoTime: currentTime
    };
  }

  const baseStall = raidedFrom ? 0 : prevStallCount || 0;
  const deferredByMinimizedWindow = Boolean(
    windowMinimized && !watchTabMediaUnlocked && hasVideo && readyState === 0 && !validTime
  );

  if (deferredByMinimizedWindow) {
    return {
      progressed: false,
      deferredByMinimizedWindow: true,
      shouldAttemptUnlock: false,
      shouldSwitchChannel: false,
      nextStall: Math.max(1, Math.min(1, baseStall + 1)),
      nextVideoTime: effectivePrevTime
    };
  }

  const nextStall = baseStall + 1;
  const needsMediaWake = Boolean(hasVideo && (paused || readyState < 2 || !validTime));
  const shouldSwitchChannel = nextStall >= 3;
  const shouldAttemptUnlock = !shouldSwitchChannel && needsMediaWake && !windowMinimized;

  return {
    progressed: false,
    deferredByMinimizedWindow: false,
    shouldAttemptUnlock,
    shouldSwitchChannel,
    nextStall,
    nextVideoTime: validTime ? currentTime : effectivePrevTime
  };
}

/**
 * Evaluates whether all target drops are completed using the same
 * 2-consecutive-check & peakTotalDropCount guard from DropsForegroundService.kt.
 */
export function evaluateAllCompleted({
  targetFound,
  inProgressCount,
  eftInProgress,
  arenaInProgress,
  finalReadyCount,
  effectiveTotal,
  rawTotal,
  peakTotalDropCount,
  claimedCount,
  prevStreak
}) {
  const looksAllCompleted =
    Boolean(targetFound) &&
    inProgressCount === 0 &&
    !eftInProgress &&
    !arenaInProgress &&
    (finalReadyCount > 0 || effectiveTotal > 0) &&
    (peakTotalDropCount === 0 ||
      rawTotal >= peakTotalDropCount ||
      claimedCount >= peakTotalDropCount);

  const nextStreak = looksAllCompleted ? (prevStreak || 0) + 1 : 0;
  const allCompletedNow = looksAllCompleted && nextStreak >= 2;
  return { looksAllCompleted, nextStreak, allCompletedNow };
}

export function formatCampaignDateLabel(startMs, endMs) {
  const fmt = (ms) => {
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const d = new Date(ms);
    return `${d.getMonth() + 1}/${d.getDate()}`;
  };
  const s = fmt(startMs);
  const e = fmt(endMs);
  if (s && e) return s === e ? s : `${s}~${e}`;
  if (e) return `~${e}`;
  if (s) return `${s}~`;
  return '';
}

/**
 * Parses campaign start/end dates from Twitch /drops/inventory text (Korean, English, numeric)
 * and determines whether the campaign window is currently active at nowMs.
 */
export function parseCampaignDateWindow(rawText, nowMs = Date.now()) {
  const text = String(rawText || '').replace(/\s+/g, ' ').trim();
  if (!text) {
    return { parsed: false, isActive: true, startMs: null, endMs: null, dateLabel: '' };
  }

  // Past-tense ended markers (explicitly exclude future labels like "종료 날짜" / "Ends on")
  if (/(?:종료됨|만료됨|\bended\b|\bexpired\b)/i.test(text)) {
    return { parsed: true, isActive: false, startMs: null, endMs: nowMs - 1, dateLabel: '' };
  }

  // Optional explicit timezone offset shared across the header line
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

  const nowDate = new Date(nowMs);
  const nowYear = nowDate.getFullYear();

  const toEpoch = (year, month, day, hour, minute, second, ms) => {
    if (tzOffsetMin !== null) {
      return Date.UTC(year, month - 1, day, hour, minute, second, ms) - tzOffsetMin * 60 * 1000;
    }
    return new Date(year, month - 1, day, hour, minute, second, ms).getTime();
  };

  const inferYear = (month, day, hour, minute) => {
    let bestYear = nowYear;
    let bestDiff = Infinity;
    for (const y of [nowYear - 1, nowYear, nowYear + 1]) {
      const candidate = toEpoch(y, month, day, hour, minute, 0, 0);
      const diff = Math.abs(candidate - nowMs);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestYear = y;
      }
    }
    return bestYear;
  };

  const normalizeHour = (h, meridiem) => {
    let hh = Number(h);
    const m = String(meridiem || '').toUpperCase();
    if (m === '오전' || m === 'AM') {
      if (hh === 12) hh = 0;
    } else if (m === '오후' || m === 'PM') {
      if (hh < 12) hh += 12;
    }
    return hh;
  };

  const tokens = [];
  const pushToken = (index, rawYear, month, day, hasTime, hour, minute) => {
    if (month < 1 || month > 12 || day < 1 || day > 31) return;
    const h = hasTime ? hour : 0;
    const min = hasTime ? minute : 0;
    const year = rawYear ? Number(rawYear) : inferYear(month, day, h, min);
    tokens.push({ index, year, month, day, hasTime, hour: h, minute: min });
  };

  // 1) Korean dates: "2026년 12월 28일 (월) 오후 11:00" or "12월 28일 23:00"
  const koRe =
    /(?:(\d{4})\s*년\s*)?(\d{1,2})\s*월\s*(\d{1,2})\s*일(?:\s*\([^)]*\))?(?:\s*(오전|오후)?\s*(\d{1,2})\s*:\s*(\d{2}))?/g;
  for (const m of text.matchAll(koRe)) {
    const hasTime = Boolean(m[5]);
    const hh = hasTime ? normalizeHour(m[5], m[4]) : 0;
    const mm = hasTime ? parseInt(m[6], 10) : 0;
    pushToken(m.index, m[1], parseInt(m[2], 10), parseInt(m[3], 10), hasTime, hh, mm);
  }

  // 2) Numeric ISO/dot dates: "2026-12-28 23:00" or "2026. 12. 28."
  if (tokens.length === 0) {
    const numRe =
      /(\d{4})[.\-/]\s*(\d{1,2})[.\-/]\s*(\d{1,2})\.?(?:\s*(오전|오후)?\s*(\d{1,2})\s*:\s*(\d{2})(?:\s*(AM|PM))?)?/gi;
    for (const m of text.matchAll(numRe)) {
      const hasTime = Boolean(m[5]);
      const hh = hasTime ? normalizeHour(m[5], m[4] || m[7]) : 0;
      const mm = hasTime ? parseInt(m[6], 10) : 0;
      pushToken(m.index, m[1], parseInt(m[2], 10), parseInt(m[3], 10), hasTime, hh, mm);
    }
  }

  // 3) English month dates: "Mon, Dec 28, 2026, 11:59 PM" or "Dec 28, 11:00 PM"
  if (tokens.length === 0) {
    const monthMap = {
      jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
      jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
    };
    const enRe =
      /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?(?:,?\s*(\d{1,2}):(\d{2})(?:\s*(AM|PM))?)?/gi;
    for (const m of text.matchAll(enRe)) {
      const mon = monthMap[m[1].slice(0, 3).toLowerCase()];
      const hasTime = Boolean(m[4]);
      const hh = hasTime ? normalizeHour(m[4], m[6]) : 0;
      const mm = hasTime ? parseInt(m[5], 10) : 0;
      pushToken(m.index, m[3], mon, parseInt(m[2], 10), hasTime, hh, mm);
    }
  }

  if (tokens.length === 0) {
    return { parsed: false, isActive: true, startMs: null, endMs: null, dateLabel: '' };
  }

  tokens.sort((a, b) => a.index - b.index);

  const tokenToMs = (tok, asEnd) => {
    if (tok.hasTime) {
      return toEpoch(tok.year, tok.month, tok.day, tok.hour, tok.minute, 0, 0);
    }
    return asEnd
      ? toEpoch(tok.year, tok.month, tok.day, 23, 59, 59, 999)
      : toEpoch(tok.year, tok.month, tok.day, 0, 0, 0, 0);
  };

  if (tokens.length >= 2) {
    const startMs = tokenToMs(tokens[0], false);
    const endMs = tokenToMs(tokens[1], true);
    const isActive = nowMs >= startMs && nowMs < endMs;
    return {
      parsed: true,
      isActive,
      startMs,
      endMs,
      dateLabel: formatCampaignDateLabel(startMs, endMs)
    };
  }

  // Single date token: infer whether it marks an end date or start date
  const tok = tokens[0];
  const isEndHint = /(?:종료|까지|마감|\bends?\b|\buntil\b|\bbefore\b)/i.test(text);
  const isStartHint = /(?:시작|부터|\bstarts?\b|\bfrom\b)/i.test(text);
  if (isEndHint || !isStartHint) {
    const endMs = tokenToMs(tok, true);
    return {
      parsed: true,
      isActive: nowMs < endMs,
      startMs: null,
      endMs,
      dateLabel: formatCampaignDateLabel(null, endMs)
    };
  }

  const startMs = tokenToMs(tok, false);
  return {
    parsed: true,
    isActive: nowMs >= startMs,
    startMs,
    endMs: null,
    dateLabel: formatCampaignDateLabel(startMs, null)
  };
}

export function buildProgressText({
  effectiveTotal,
  effectiveCompleted,
  inProgressCount,
  finalReadyCount,
  readyNames,
  summaries,
  targetFound,
  targetGamePref,
  campaignDateLabel = ''
}) {
  const targetGame = getTargetGame(targetGamePref);
  const lines = [];
  const dateSuffix = campaignDateLabel ? ` (${campaignDateLabel})` : '';

  if (effectiveTotal > 0) {
    let header = `진행 현황${dateSuffix}: 총 ${effectiveTotal}개 중 ${effectiveCompleted}개 달성`;
    if (inProgressCount > 0) header += ` (${inProgressCount}개 남음)`;
    if (finalReadyCount > 0) header += ` · 수령 대기 ${finalReadyCount}개`;
    lines.push(header);
  }

  if (finalReadyCount > 0) {
    const preview = readyNames.slice(0, 3).join(', ');
    const extra = finalReadyCount > 3 ? ` 외 ${finalReadyCount - 3}개` : '';
    lines.push(`수령 대기: ${preview}${extra}`);
  }

  if (Array.isArray(summaries) && summaries.length > 0) {
    for (const item of summaries.slice(0, 4)) {
      lines.push(`• ${item}`);
    }
  } else if (finalReadyCount === 0 && effectiveTotal === 0) {
    lines.push(
      targetFound
        ? `[${targetGame.shortBadge}] 드롭스 진행률 집계 중${dateSuffix}`
        : `진행 중인 [${targetGame.shortBadge}] 드롭스 없음${dateSuffix}`
    );
  }

  return lines.join('\n');
}

export function buildPerfSummary({
  videoHeight = 160,
  chatCollapsed = true,
  blockedChatWsCount = 0,
  dnrActive = false
}) {
  const chatTag =
    blockedChatWsCount > 0
      ? `채팅 WS 차단(${blockedChatWsCount})`
      : chatCollapsed
        ? '채팅 접힘'
        : '채팅 정리 대기';
  const dnrTag = dnrActive ? '리소스 차단 활성' : '기본 모드';
  return `${videoHeight}p 탭 음소거 · ${chatTag} · ${dnrTag}`;
}

export function buildBadgeSpec(status) {
  if (!status || status.mode === ServiceMode.IDLE) {
    return { text: '', color: '#6E7785', textColor: '#FFFFFF' };
  }
  if (status.needsLogin) {
    return { text: '인증', color: '#F85149', textColor: '#FFFFFF' };
  }
  if (status.mode === ServiceMode.CHECKING) {
    return { text: '...', color: '#D4A853', textColor: '#0E1014' };
  }
  if (status.mode === ServiceMode.WAITING_FOR_DROPS) {
    if (status.allDropsCompleted) {
      if (status.readyToClaimCount > 0) {
        return {
          text: `!${Math.min(status.readyToClaimCount, 99)}`,
          color: '#D4A853',
          textColor: '#0E1014'
        };
      }
      return { text: '완료', color: '#3FB950', textColor: '#0E1014' };
    }
    return { text: '대기', color: '#D4A853', textColor: '#0E1014' };
  }

  // WATCHING
  if (status.readyToClaimCount > 0) {
    return {
      text: `!${Math.min(status.readyToClaimCount, 99)}`,
      color: '#D4A853',
      textColor: '#0E1014'
    };
  }
  if (status.totalDropCount > 0) {
    return {
      text: `${status.completedDropCount}/${status.totalDropCount}`,
      color: '#3FB950',
      textColor: '#0E1014'
    };
  }
  return { text: 'ON', color: '#3FB950', textColor: '#0E1014' };
}

export function buildTooltipText(status, runtime, prefs) {
  const target = getTargetGame(prefs?.targetGame);
  if (!status || status.mode === ServiceMode.IDLE) {
    return `타르코프 드롭스 · 중지됨 (${target.shortBadge})`;
  }
  if (status.needsLogin) {
    return '타르코프 드롭스 · 트위치 재로그인 필요';
  }
  if (status.mode === ServiceMode.CHECKING) {
    return `타르코프 드롭스 · 캠페인 확인 중 (${target.shortBadge})`;
  }
  if (status.mode === ServiceMode.WAITING_FOR_DROPS) {
    const timePart = runtime?.nextCheckTimeStr ? `다음 확인 ${runtime.nextCheckTimeStr}` : '10분 간격 확인';
    if (status.allDropsCompleted) {
      const ratio =
        status.totalDropCount > 0
          ? `${status.completedDropCount}/${status.totalDropCount}개`
          : '완료';
      const readyPart =
        status.readyToClaimCount > 0 ? ` · 수령 대기 ${status.readyToClaimCount}개` : '';
      return `타르코프 드롭스 · 전체 달성 (${ratio}${readyPart})\n시청 중단 · ${timePart}`;
    }
    return `타르코프 드롭스 · 대기 중 (${target.shortBadge})\n방송 OFF · ${timePart}`;
  }

  const ratioPart =
    status.totalDropCount > 0
      ? `달성 ${status.completedDropCount}/${status.totalDropCount}개`
      : '진행률 확인 중';
  const readyPart =
    status.readyToClaimCount > 0 ? ` · 수령 대기 ${status.readyToClaimCount}개` : '';
  return `시청 중 · ${status.currentChannel} (${runtime?.lastVideoHeight || 160}p 음소거)\n${ratioPart}${readyPart}\n${status.playerState}`;
}
