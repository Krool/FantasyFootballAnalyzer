import type { League, LeagueCredentials, Platform } from '@/types';
import { logger } from '@/utils/logger';

// Bump when the League shape changes in a way that makes old snapshots
// unsafe to hydrate. The cache key includes this; older versions are ignored.
// v2: added LeagueStatus + loadedAt + SeasonSummary.championTeamId/isComplete
//     so old caches no longer drive History / Header reliably.
// v3: added Team.isMyTeam + ownerUserIds, which drive the Draft Room "me"
//     preselect. Final-season snapshots live 30 days, so without a bump a
//     pre-v3 cache silently preselects the first team as "you" for weeks.
// v3 stays for the 2026-08 settings fields (hasMedianMatchup, auctionBudget,
//     playoff*, isBestBall, tePremiumPerReception, hasIDP,
//     scoringIsApproximate): all optional, absent = "unknown", and every
//     consumer treats them that way, so old snapshots stay valid.
// v4: the 2026-08-31 adapter fixes (74cb02d/fccab61/580a2db) changed the
//     VALUE of existing fields — ESPN rosterSlots (positionLimits misread,
//     missing flex ids), ESPN status, Yahoo rosterSlots/scoringType, Sleeper
//     champion — so every pre-fix snapshot is wrong data, and final-season
//     snapshots would have served it for up to 30 more days.
// v5: added League.weeklyLineups (Sleeper/ESPN). Optional, but a final-season
//     snapshot without it would hide the lineup awards for up to 30 days.
// v6: Yahoo scoringType read the wrong stat id for receptions (21, a
//     field-goal range, instead of 11), so every Yahoo snapshot carries a
//     wrong scoring type and final-season ones would keep it for 30 days.
const CACHE_VERSION = 6;
const KEY_PREFIX = 'ffa:league:v' + CACHE_VERSION + ':';

interface CacheEntry {
  league: League;
  savedAt: number;
}

function keyFor(platform: Platform, leagueId: string, year: number): string {
  return `${KEY_PREFIX}${platform}:${leagueId}:${year}`;
}

function keyForLeague(league: League): string {
  return keyFor(league.platform, league.id, league.season);
}

export function keyForCredentials(credentials: LeagueCredentials): string | null {
  if (!credentials.season) return null;
  return keyFor(credentials.platform, credentials.leagueId, credentials.season);
}

export function loadCachedLeague(
  platform: Platform,
  leagueId: string,
  year: number,
): League | null {
  try {
    const raw = localStorage.getItem(keyFor(platform, leagueId, year));
    if (!raw) return null;
    const entry = JSON.parse(raw) as CacheEntry;
    if (!entry?.league || entry.league.platform !== platform) return null;
    return entry.league;
  } catch (err) {
    logger.warn('[leagueCache] Failed to read cached league:', err);
    return null;
  }
}

export function loadCachedLeagueForCredentials(
  credentials: LeagueCredentials,
): League | null {
  // ESPN is the only platform where one leagueId spans seasons, so only
  // there does credentials.season pick the entry. Sleeper and Yahoo ids are
  // already season-scoped, and the form's season can disagree with what the
  // platform reports (Yahoo's current-year 'nfl' alias resolves on Yahoo's
  // schedule, not the calendar's), so match on id alone; the stored key's
  // year comes from league.season.
  if (credentials.platform === 'espn' && credentials.season) {
    return loadCachedLeague(credentials.platform, credentials.leagueId, credentials.season);
  }
  try {
    const prefix = `${KEY_PREFIX}${credentials.platform}:${credentials.leagueId}:`;
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const entry = JSON.parse(raw) as CacheEntry;
      if (entry?.league?.platform === credentials.platform) return entry.league;
    }
  } catch (err) {
    logger.warn('[leagueCache] Failed to scan cached leagues:', err);
  }
  return null;
}

export function cacheLeague(league: League): void {
  // A throttled (loadIncomplete) load must not overwrite a complete snapshot:
  // Refresh during a Yahoo slowdown would otherwise swap good data for gaps.
  if (league.loadIncomplete) {
    const existing = loadCachedLeague(league.platform, league.id, league.season);
    if (existing && !existing.loadIncomplete) return;
  }
  const entry: CacheEntry = { league, savedAt: Date.now() };
  const payload = JSON.stringify(entry);
  const ownKey = keyForLeague(league);
  try {
    localStorage.setItem(ownKey, payload);
    return;
  } catch {
    // Quota hit (full ESPN seasons are megabytes): evict the oldest OTHER
    // cached leagues one at a time until this one fits. A single eviction was
    // not enough when the freed entry was smaller than the new one, which
    // left users with no cache at all (Sentry 7735855337).
  }
  const evicted: string[] = [];
  // Bounded, and the scan sits inside the try: blocked storage throws on
  // length/key access and must not loop or escape.
  for (let i = 0; i < 100; i++) {
    try {
      const oldest = findOldestEntryKey(ownKey);
      if (!oldest) break;
      localStorage.removeItem(oldest);
      evicted.push(oldest);
      localStorage.setItem(ownKey, payload);
      // Informational: eviction is the cache doing its job.
      logger.notice('[leagueCache] Evicted oldest cached league to make room:', evicted.length);
      return;
    } catch {
      // Still no room: evict the next one.
    }
  }
  // Nothing left to evict and it still does not fit: the snapshot alone is
  // larger than the quota (or storage is blocked). That one is worth knowing.
  logger.warn('[leagueCache] Failed to persist league (quota), even after eviction', {
    payloadChars: payload.length,
    evicted: evicted.length,
  });
}

function findOldestEntryKey(excludeKey: string): string | null {
  let oldestKey: string | null = null;
  let oldestAt = Infinity;
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key || key === excludeKey || !key.startsWith(KEY_PREFIX)) continue;
    try {
      const entry = JSON.parse(localStorage.getItem(key) ?? '') as CacheEntry;
      const at = entry?.savedAt ?? 0;
      if (at < oldestAt) {
        oldestAt = at;
        oldestKey = key;
      }
    } catch {
      // Unparseable entry: best possible eviction candidate.
      return key;
    }
  }
  return oldestKey;
}

// Old cache versions are never read again but sit in localStorage forever,
// crowding the quota. Sweep them once per app start.
export function sweepStaleCacheVersions(): void {
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith('ffa:league:v') && !key.startsWith(KEY_PREFIX)) {
        toRemove.push(key);
      }
    }
    toRemove.forEach(key => localStorage.removeItem(key));
    if (toRemove.length > 0) {
      logger.debug('[leagueCache] Swept', toRemove.length, 'stale cache entries');
    }
  } catch (err) {
    logger.warn('[leagueCache] Sweep failed:', err);
  }
}

export function clearCachedLeague(
  platform: Platform,
  leagueId: string,
  year: number,
): void {
  try {
    localStorage.removeItem(keyFor(platform, leagueId, year));
  } catch (err) {
    logger.warn('[leagueCache] Failed to clear cached league:', err);
  }
}

// TTL by lifecycle phase. "Final" seasons are immutable once the playoffs
// resolve; "live" needs to feel fresh during the week; "preseason" sits in
// between since rosters and ADP move daily during draft season.
const FRESHNESS_MS: Record<NonNullable<League['status']>, number> = {
  live: 60 * 60 * 1000,            // 1 hour
  preseason: 4 * 60 * 60 * 1000,   // 4 hours
  final: 30 * 24 * 60 * 60 * 1000, // 30 days
};

// A load that came back with throttled gaps is cached briefly, not skipped:
// skipping the cache made every reload re-run the whole ~150-call load at
// exactly the moment the platform was asking us to slow down.
const INCOMPLETE_TTL_MS = 15 * 60 * 1000;

export function isStale(league: League): boolean {
  if (!league.loadedAt) return true;
  const ttl = league.loadIncomplete ? INCOMPLETE_TTL_MS : FRESHNESS_MS[league.status ?? 'live'];
  return Date.now() - league.loadedAt > ttl;
}
