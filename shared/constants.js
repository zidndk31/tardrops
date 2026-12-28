export const ServiceMode = Object.freeze({
  IDLE: 'IDLE',
  CHECKING: 'CHECKING',
  WAITING_FOR_DROPS: 'WAITING_FOR_DROPS',
  WATCHING: 'WATCHING'
});

export const TargetGame = Object.freeze({
  BOTH: {
    prefValue: 'both',
    jsMode: 'both',
    displayName: '타르코프 본편 + 아레나',
    shortBadge: '본편+아레나'
  },
  EFT_ONLY: {
    prefValue: 'eft',
    jsMode: 'eft',
    displayName: '타르코프 본편 전용',
    shortBadge: '본편'
  },
  ARENA_ONLY: {
    prefValue: 'arena',
    jsMode: 'arena',
    displayName: '타르코프 아레나 전용',
    shortBadge: '아레나'
  }
});

export function getTargetGame(prefValue) {
  if (prefValue === 'eft') return TargetGame.EFT_ONLY;
  if (prefValue === 'arena') return TargetGame.ARENA_ONLY;
  return TargetGame.BOTH;
}

export const WATCH_HASH = '#__tardrops_watch';

export const TwitchUrls = Object.freeze({
  BASE: 'https://www.twitch.tv',
  MOBILE: 'https://m.twitch.tv',
  LOGIN: 'https://www.twitch.tv/login',
  INVENTORY: 'https://www.twitch.tv/drops/inventory',
  CAMPAIGNS: 'https://www.twitch.tv/drops/campaigns',
  TARKOV_DROPS_DIRECTORY:
    'https://www.twitch.tv/directory/category/escape-from-tarkov?sort=VIEWER_COUNT',
  TARKOV_DIRECTORY_FALLBACK:
    'https://www.twitch.tv/directory/category/escape-from-tarkov',
  ARENA_DROPS_DIRECTORY:
    'https://www.twitch.tv/directory/category/escape-from-tarkov-arena?sort=VIEWER_COUNT',
  ARENA_DIRECTORY_FALLBACK:
    'https://www.twitch.tv/directory/category/escape-from-tarkov-arena',
  channelUrl(login, withWatchHash = false) {
    const clean = String(login || '').trim().toLowerCase();
    return `${this.BASE}/${clean}${withWatchHash ? WATCH_HASH : ''}`;
  }
});

export const Alarms = Object.freeze({
  HEALTH_CHECK: 'tardrops_health_check',
  INVENTORY_CHECK: 'tardrops_inventory_check',
  CAMPAIGN_POLL: 'tardrops_campaign_poll',
  ALL_DONE_POLL: 'tardrops_all_done_poll'
});

export const Timing = Object.freeze({
  HEALTH_STEADY_MIN: 1,
  HEALTH_RECOVER_MIN: 0.5,
  INVENTORY_NEAR_COMPLETE_MIN: 1.5,
  INVENTORY_NORMAL_MIN: 5,
  INVENTORY_IDLE_MIN: 8,
  INVENTORY_CONFIRM_ALL_DONE_MIN: 1,
  INVENTORY_FIRST_CHECK_MIN: 0.5,
  CAMPAIGN_POLL_MIN: 10,
  CAMPAIGN_RETRY_MIN: 1,
  CHANNEL_COOLDOWN_MS: 20 * 60 * 1000,
  STREAM_ENDED_DEBOUNCE_MS: 8000,
  MAX_LOGS: 50
});

export const Actions = Object.freeze({
  GET_SNAPSHOT: 'GET_SNAPSHOT',
  START: 'START',
  STOP: 'STOP',
  CHECK_NOW: 'CHECK_NOW',
  SWITCH_CHANNEL: 'SWITCH_CHANNEL',
  CLAIM_DROPS: 'CLAIM_DROPS',
  OPEN_INVENTORY: 'OPEN_INVENTORY',
  OPEN_LOGIN: 'OPEN_LOGIN',
  FOCUS_WATCH_TAB: 'FOCUS_WATCH_TAB',
  UPDATE_TARGET_GAME: 'UPDATE_TARGET_GAME',
  UPDATE_PREFERRED_STREAMERS: 'UPDATE_PREFERRED_STREAMERS',
  CLEAR_LOGS: 'CLEAR_LOGS',
  STREAM_ENDED: 'STREAM_ENDED',
  CHAT_WS_BLOCKED: 'CHAT_WS_BLOCKED'
});
