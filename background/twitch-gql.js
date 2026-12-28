import { classifyGame, matchesMode } from '../shared/parsers.js';

export const TWITCH_GQL_URL = 'https://gql.twitch.tv/gql';
export const TWITCH_WEB_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';

const GAME_SLUGS = Object.freeze({
  eft: 'escape-from-tarkov',
  arena: 'escape-from-tarkov-arena'
});

const QUERY_CAMPAIGNS = `
query TardropsCampaigns {
  currentUser {
    id
    dropCampaigns {
      id
      name
      status
      startAt
      endAt
      game {
        id
        slug
        displayName
      }
      self {
        isAccountConnected
      }
    }
  }
}
`;

const QUERY_INVENTORY = `
query TardropsInventory {
  currentUser {
    id
    inventory {
      dropCampaignsInProgress {
        id
        name
        status
        startAt
        endAt
        game {
          id
          slug
          displayName
        }
        self {
          isAccountConnected
        }
        allow {
          isEnabled
          channels {
            name
          }
        }
        timeBasedDrops {
          id
          name
          startAt
          endAt
          requiredMinutesWatched
          requiredSubs
          benefitEdges {
            benefit {
              id
              name
            }
          }
          self {
            dropInstanceID
            currentMinutesWatched
            isClaimed
          }
        }
      }
      gameEventDrops {
        id
        name
        game {
          id
          slug
          displayName
        }
        totalCount
        lastAwardedAt
      }
    }
  }
}
`;

const QUERY_GAME_STREAMS = `
query TardropsGameStreams($slug: String!) {
  game(slug: $slug) {
    id
    slug
    displayName
    streams(first: 25, options: { sort: VIEWER_COUNT }) {
      edges {
        node {
          viewersCount
          broadcaster {
            login
          }
          freeformTags {
            name
          }
        }
      }
    }
  }
}
`;

const QUERY_PREFERRED_USER = `
query TardropsUserLive($login: String!) {
  user(login: $login) {
    login
    stream {
      id
      viewersCount
      game {
        slug
        displayName
      }
    }
  }
}
`;

async function postGql(query, variables = {}, authToken = '') {
  const headers = {
    'Client-Id': TWITCH_WEB_CLIENT_ID,
    'Content-Type': 'application/json'
  };
  if (authToken) {
    headers.Authorization = `OAuth ${authToken}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const resp = await fetch(TWITCH_GQL_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({ query, variables }),
      signal: controller.signal
    });
    if (!resp.ok) {
      return { ok: false, error: `HTTP_${resp.status}` };
    }
    const json = await resp.json();
    if (Array.isArray(json?.errors) && json.errors.length > 0) {
      const msg = json.errors.map((e) => e?.message || 'gql_error').join('; ');
      return { ok: false, error: msg };
    }
    if (!json || typeof json.data !== 'object' || json.data === null) {
      return { ok: false, error: 'EMPTY_DATA' };
    }
    return { ok: true, data: json.data };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

function isWithinWindow(startAt, endAt, nowMs) {
  const s = startAt ? Date.parse(startAt) : NaN;
  const e = endAt ? Date.parse(endAt) : NaN;
  if (!Number.isNaN(s) && nowMs < s) return false;
  if (!Number.isNaN(e) && nowMs > e) return false;
  return true;
}

/**
 * Pure mapper: converts Twitch GQL currentUser.dropCampaigns response into
 * the exact shape used by checkTarkovCampaignNow.
 */
export function mapGqlCampaignsResponse(data, targetMode, nowMs = Date.now()) {
  const user = data?.currentUser;
  if (!user) {
    return { ok: false, loggedOut: true, error: 'NO_CURRENT_USER' };
  }

  const campaigns = Array.isArray(user.dropCampaigns) ? user.dropCampaigns : [];
  const activeCampaigns = campaigns.filter(
    (c) => String(c?.status || '').toUpperCase() === 'ACTIVE' && isWithinWindow(c?.startAt, c?.endAt, nowMs)
  );

  const out = {
    url: 'gql://dropCampaigns',
    source: 'gql',
    loggedOut: false,
    active: false,
    eftActive: false,
    arenaActive: false,
    eftTitle: '',
    arenaTitle: '',
    totalCampaigns: activeCampaigns.length
  };

  for (const camp of activeCampaigns) {
    const slugHref = camp?.game?.slug ? `/directory/category/${camp.game.slug}` : '';
    const text = `${camp?.game?.displayName || ''} ${camp?.name || ''}`;
    const gKey = classifyGame(slugHref, text);
    if (gKey === 'arena' && !out.arenaActive) {
      out.arenaActive = true;
      out.arenaTitle = String(camp.name || camp.game?.displayName || 'Escape from Tarkov: Arena').slice(0, 110);
    } else if (gKey === 'eft' && !out.eftActive) {
      out.eftActive = true;
      out.eftTitle = String(camp.name || camp.game?.displayName || 'Escape from Tarkov').slice(0, 110);
    }
  }

  if (targetMode === 'eft') {
    out.active = out.eftActive;
  } else if (targetMode === 'arena') {
    out.active = out.arenaActive;
  } else {
    out.active = out.eftActive || out.arenaActive;
  }

  return { ok: true, result: out };
}

/**
 * Pure mapper: converts Twitch GQL currentUser.inventory response into
 * the exact shape consumed by applyInventoryScanResult.
 */
export function mapGqlInventoryResponse(data, targetMode, nowMs = Date.now()) {
  const user = data?.currentUser;
  if (!user) {
    return { ok: false, loggedOut: true, error: 'NO_CURRENT_USER' };
  }

  const inv = user.inventory || {};
  const inProgressCampaigns = Array.isArray(inv.dropCampaignsInProgress)
    ? inv.dropCampaignsInProgress
    : [];
  const eventDrops = Array.isArray(inv.gameEventDrops) ? inv.gameEventDrops : [];

  const out = {
    url: 'gql://inventory',
    source: 'gql',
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
    allowedChannelsByGame: { eft: [], arena: [] }
  };

  const usedReadyNames = new Map();
  const usedClaimedNames = new Map();
  const claimedSet = new Set();
  const unrestrictedGame = { eft: false, arena: false };
  const restrictedSets = { eft: new Set(), arena: new Set() };

  for (const camp of inProgressCampaigns) {
    const slugHref = camp?.game?.slug ? `/directory/category/${camp.game.slug}` : '';
    const text = `${camp?.game?.displayName || ''} ${camp?.name || ''}`;
    const gKey = classifyGame(slugHref, text);
    if (!matchesMode(gKey, targetMode)) continue;

    // Ignore expired campaigns unless there is still an unclaimed drop ready inside
    const campDrops = Array.isArray(camp.timeBasedDrops) ? camp.timeBasedDrops : [];
    const campIsActive =
      String(camp?.status || 'ACTIVE').toUpperCase() === 'ACTIVE' &&
      isWithinWindow(camp?.startAt, camp?.endAt, nowMs);

    const hasClaimableInCamp = campDrops.some(
      (d) =>
        !d?.self?.isClaimed &&
        (Boolean(d?.self?.dropInstanceID) ||
          ((d?.requiredMinutesWatched || 0) > 0 &&
            (d?.self?.currentMinutesWatched || 0) >= d.requiredMinutesWatched))
    );
    if (!campIsActive && !hasClaimableInCamp) continue;

    out.targetFound = true;
    const gameTag = gKey === 'arena' ? '[아레나]' : '[본편]';
    if (camp.name) {
      out.campaignTitles.push(`${gameTag} ${String(camp.name).slice(0, 90)}`);
    }
    if (camp?.self?.isAccountConnected === false) {
      out.needsAccountLink = true;
    }

    let campHasIncomplete = false;
    for (const drop of campDrops) {
      const req = Number(drop?.requiredMinutesWatched || 0);
      const reqSubs = Number(drop?.requiredSubs || 0);
      const cur = Number(drop?.self?.currentMinutesWatched || 0);
      const isClaimed = Boolean(drop?.self?.isClaimed);
      const hasInstance = Boolean(drop?.self?.dropInstanceID);

      // Ignore paid subscription-only drops (requiredMinutesWatched === 0 && requiredSubs > 0)
      if (req <= 0 && reqSubs > 0 && !isClaimed && !hasInstance) continue;

      // Skip future scheduled drops that have not started yet and have 0 progress
      const dropWindowOk = isWithinWindow(drop?.startAt, drop?.endAt, nowMs);
      if (!dropWindowOk && !isClaimed && !hasInstance && cur <= 0) continue;

      const benefitNames = Array.isArray(drop?.benefitEdges)
        ? drop.benefitEdges.map((e) => e?.benefit?.name).filter(Boolean)
        : [];
      const rewardName = (benefitNames.join(', ') || drop?.name || 'Tarkov Drop').slice(0, 56);

      if (isClaimed) {
        out.claimedInCampaignCount += 1;
        const base = `${gameTag} ${rewardName}`;
        const seen = (usedClaimedNames.get(base) || 0) + 1;
        usedClaimedNames.set(base, seen);
        const entry = seen > 1 ? `${base} (${seen})` : base;
        claimedSet.add(entry);
        out.claimedDrops.push(entry);
      } else if (hasInstance || (req > 0 && cur >= req)) {
        const base = `${gameTag} ${rewardName}`;
        const seen = (usedReadyNames.get(base) || 0) + 1;
        usedReadyNames.set(base, seen);
        out.readyToClaimCount += 1;
        out.readyDrops.push(seen > 1 ? `${base} (${seen})` : base);
      } else if (req > 0) {
        const pct = Math.min(99, Math.max(0, Math.round((cur / req) * 100)));
        campHasIncomplete = true;
        out.inProgressDropCount += 1;
        if (pct > out.maxProgressPct) out.maxProgressPct = pct;
        const entry = `${gameTag} ${rewardName} (${pct}% · ${cur}/${req}분)`;
        out.inProgressDrops.push(entry);
        out.progressSummaries.push(entry);
      }
    }

    if (campHasIncomplete) {
      if (gKey === 'arena') out.arenaInProgress = true;
      if (gKey === 'eft') out.eftInProgress = true;

      if (gKey === 'eft' || gKey === 'arena') {
        const allowList =
          camp?.allow?.isEnabled && Array.isArray(camp?.allow?.channels)
            ? camp.allow.channels
                .map((ch) => String(ch?.name || '').trim().toLowerCase())
                .filter(Boolean)
            : [];
        if (allowList.length > 0) {
          for (const ch of allowList) restrictedSets[gKey].add(ch);
        } else {
          unrestrictedGame[gKey] = true;
        }
      }
    }
  }

  for (const g of ['eft', 'arena']) {
    out.allowedChannelsByGame[g] = unrestrictedGame[g] ? [] : Array.from(restrictedSets[g]);
  }

  out.completedDropCount = out.readyToClaimCount + out.claimedInCampaignCount;
  out.totalDropCount = out.inProgressDropCount + out.completedDropCount;

  // Include recent claimed gameEventDrops for the Drop List modal
  const sortedEvents = [...eventDrops].sort((a, b) => {
    const ta = a?.lastAwardedAt ? Date.parse(a.lastAwardedAt) : 0;
    const tb = b?.lastAwardedAt ? Date.parse(b.lastAwardedAt) : 0;
    return tb - ta;
  });
  for (const ev of sortedEvents) {
    if (out.claimedDrops.length >= 30) break;
    const slugHref = ev?.game?.slug ? `/directory/category/${ev.game.slug}` : '';
    const gKey = classifyGame(slugHref, `${ev?.game?.displayName || ''} ${ev?.name || ''}`);
    if (!matchesMode(gKey, targetMode)) continue;
    const gameTag = gKey === 'arena' ? '[아레나]' : '[본편]';
    const title = String(ev?.name || 'Tarkov Drop').slice(0, 56);
    const countSuffix = Number(ev?.totalCount || 1) > 1 ? ` ×${ev.totalCount}` : '';
    const entry = `${gameTag} ${title}${countSuffix}`;
    if (!claimedSet.has(entry)) {
      claimedSet.add(entry);
      out.claimedDrops.push(entry);
    }
  }

  return { ok: true, result: out };
}

/**
 * Pure mapper: extracts live channels sorted by viewers descending, prioritizing DropsEnabled tags.
 */
export function mapGqlGameStreamsResponse(data) {
  const edges = data?.game?.streams?.edges;
  if (!Array.isArray(edges)) {
    return { ok: false, channels: [] };
  }

  const isDropTag = (name) =>
    /^(drops\s*enabled|드롭스?\s*활성화(됨)?|drops有効|drops)$/i.test(String(name || '').trim());

  const verified = [];
  const fallback = [];
  const seen = new Set();

  for (const edge of edges) {
    const node = edge?.node;
    const login = String(node?.broadcaster?.login || '').trim().toLowerCase();
    if (!login || seen.has(login)) continue;
    seen.add(login);

    const viewers = Number(node?.viewersCount || 0);
    const tags = Array.isArray(node?.freeformTags) ? node.freeformTags : [];
    const hasDropTag = tags.some((t) => isDropTag(t?.name));

    if (hasDropTag) {
      verified.push({ login, viewers });
    } else {
      fallback.push({ login, viewers });
    }
  }

  verified.sort((a, b) => b.viewers - a.viewers);
  fallback.sort((a, b) => b.viewers - a.viewers);

  return {
    ok: true,
    channels: verified.concat(fallback).slice(0, 20).map((x) => x.login),
    verifiedDropCount: verified.length
  };
}

export async function fetchCampaignsGql(authToken, targetMode) {
  if (!authToken) return { ok: false, error: 'NO_TOKEN' };
  const res = await postGql(QUERY_CAMPAIGNS, {}, authToken);
  if (!res.ok) return res;
  return mapGqlCampaignsResponse(res.data, targetMode);
}

export async function fetchInventoryGql(authToken, targetMode) {
  if (!authToken) return { ok: false, error: 'NO_TOKEN' };
  const res = await postGql(QUERY_INVENTORY, {}, authToken);
  if (!res.ok) return res;
  return mapGqlInventoryResponse(res.data, targetMode);
}

export async function fetchLiveChannelsGql(gameKey, authToken = '') {
  const slug = GAME_SLUGS[gameKey] || GAME_SLUGS.eft;
  const res = await postGql(QUERY_GAME_STREAMS, { slug }, authToken);
  if (!res.ok) return res;
  return mapGqlGameStreamsResponse(res.data);
}

/**
 * Pure mapper: determines whether a Twitch user is currently live and streaming a target game.
 */
export function mapGqlUserLiveResponse(data, targetMode) {
  if (!data || typeof data !== 'object' || !('user' in data)) {
    return { ok: false, live: false, isTargetGame: false, gameKey: 'other', gameName: '' };
  }
  const stream = data.user?.stream;
  if (!stream || !stream.id) {
    return { ok: true, live: false, isTargetGame: false, gameKey: 'other', gameName: '' };
  }
  const slugHref = stream?.game?.slug ? `/directory/category/${stream.game.slug}` : '';
  const gameName = String(stream?.game?.displayName || '');
  const gKey = classifyGame(slugHref, gameName);
  return {
    ok: true,
    live: true,
    isTargetGame: matchesMode(gKey, targetMode),
    gameKey: gKey,
    gameName
  };
}

export async function checkPreferredStreamerGql(login, targetMode, authToken = '') {
  const clean = String(login || '').trim().toLowerCase();
  if (!clean) return { ok: false };
  const res = await postGql(QUERY_PREFERRED_USER, { login: clean }, authToken);
  if (!res.ok) return res;
  return mapGqlUserLiveResponse(res.data, targetMode);
}
