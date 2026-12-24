import type { League, LeagueCredentials, LeagueStatus, SeasonOption, Team, DraftPick, Transaction, Player, Trade, WeeklyMatchup, SeasonSummary, HeadToHeadRecord, LineupPlayer, RosterSlots, WeeklyLineup } from '@/types';
import { lineupPosition } from '@/utils/lineups';
import { logger } from '@/utils/logger';
import { decideTradeWinner } from '@/utils/tradeVerdict';
import { calculateGamesPAR, calculateReplacementLevels } from '@/utils/par';
import { seasonOverByCalendar } from '@/utils/leaguePhase';
import { safeLocalStorage, safeSessionStorage } from '@/utils/safeStorage';
import { pacedYahooFetch } from './yahooPacing';

// Backend API URL - Vercel deployment
const API_BASE = import.meta.env.VITE_YAHOO_API_URL || 'https://fantasy-football-analyzer-mu.vercel.app';

// Storage keys
const STORAGE_KEYS = {
  ACCESS_TOKEN: 'yahoo_access_token',
  REFRESH_TOKEN: 'yahoo_refresh_token',
  TOKEN_EXPIRY: 'yahoo_token_expiry',
  OAUTH_STATE: 'yahoo_oauth_state'
};

// Tokens live in localStorage so the login survives closing the tab: the
// long-lived refresh token silently mints new access tokens (yahooFetch
// refreshes on expiry), so one login carries through draft season. The
// OAuth state is kept in sessionStorage and, with a 30 minute expiry, in
// localStorage too (see getAuthUrl), so a return in a new tab still verifies.
//
// Earlier builds kept tokens in sessionStorage; migrate any that are still
// there so an in-flight session isn't logged out by the upgrade.
function migrateLegacyTokens(): void {
  try {
    for (const key of [
      STORAGE_KEYS.ACCESS_TOKEN,
      STORAGE_KEYS.REFRESH_TOKEN,
      STORAGE_KEYS.TOKEN_EXPIRY,
    ]) {
      const legacy = sessionStorage.getItem(key);
      if (legacy && !localStorage.getItem(key)) localStorage.setItem(key, legacy);
      sessionStorage.removeItem(key);
    }
  } catch {
    // Storage unavailable (private mode quirks): tokens just won't persist.
  }
}
migrateLegacyTokens();

// Yahoo game keys by season. Each NFL season is a distinct "game" in
// Yahoo's universe and gets its own numeric key. Add the new key here
// when a season ends — until then we lean on the 'nfl' alias for the
// current year. Reference: https://developer.yahoo.com/fantasysports/
// Exported for tests: yahoo.test.ts asserts last season's key exists so the
// "just-completed season missing from the year dropdown" bug can't recur.
export const NFL_GAME_KEYS: Record<number, string> = {
  2026: '470',
  2025: '461',
  2024: '449',
  2023: '423',
  2022: '414',
  2021: '406',
  2020: '399',
  2019: '390',
  2018: '380',
  2017: '371',
  2016: '359',
  2015: '348'
};

// Get game key for a season - uses 'nfl' for current year to auto-detect
function getGameKey(season: number): string {
  const currentYear = new Date().getFullYear();
  // For current year, use 'nfl' which auto-resolves to current season
  if (season === currentYear) {
    return 'nfl';
  }
  // For past seasons, use the known game key
  const gameKey = NFL_GAME_KEYS[season];
  if (!gameKey) {
    // Most likely cause: the calendar has rolled over but NFL_GAME_KEYS
    // wasn't backfilled for the now-past season. Surface that explicitly
    // instead of the vague "not supported" we used to throw.
    throw new Error(
      `Yahoo game key for season ${season} is not configured. ` +
      `Add it to NFL_GAME_KEYS in src/api/yahoo.ts.`
    );
  }
  return gameKey;
}

interface YahooTokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: string;
}

// Token management
export function saveTokens(tokens: YahooTokens): void {
  safeLocalStorage.setItem(STORAGE_KEYS.ACCESS_TOKEN, tokens.access_token);
  // A refresh response may omit the refresh token; keep the one we have.
  if (tokens.refresh_token) {
    safeLocalStorage.setItem(STORAGE_KEYS.REFRESH_TOKEN, tokens.refresh_token);
  }
  safeLocalStorage.setItem(
    STORAGE_KEYS.TOKEN_EXPIRY,
    String(Date.now() + tokens.expires_in * 1000)
  );
}

export function getAccessToken(): string | null {
  return safeLocalStorage.getItem(STORAGE_KEYS.ACCESS_TOKEN);
}

export function getRefreshToken(): string | null {
  return safeLocalStorage.getItem(STORAGE_KEYS.REFRESH_TOKEN);
}

export function isTokenExpired(): boolean {
  const expiry = safeLocalStorage.getItem(STORAGE_KEYS.TOKEN_EXPIRY);
  if (!expiry) return true;
  // Add 5 minute buffer
  return Date.now() > parseInt(expiry) - 5 * 60 * 1000;
}

export function clearTokens(): void {
  safeLocalStorage.removeItem(STORAGE_KEYS.ACCESS_TOKEN);
  safeLocalStorage.removeItem(STORAGE_KEYS.REFRESH_TOKEN);
  safeLocalStorage.removeItem(STORAGE_KEYS.TOKEN_EXPIRY);
}

// A stored refresh token counts as logged in: the next API call mints a
// fresh access token through yahooFetch's expiry check.
export function isAuthenticated(): boolean {
  return !!(getAccessToken() || getRefreshToken());
}

// Get auth URL to start OAuth flow. forceLogin makes Yahoo show its sign-in
// screen even when the browser has a Yahoo session, which is the only way to
// switch to a different Yahoo account.
export async function getAuthUrl(forceLogin = false): Promise<string> {
  // Tell the server where to send the browser back after Yahoo: production
  // is the GitHub Pages URL, dev is the vite server. The server allowlists
  // the value, so a bad one just falls back to production.
  const returnBase = `${window.location.origin}${import.meta.env.BASE_URL}`.replace(/\/+$/, '');
  const response = await fetch(
    `${API_BASE}/api/yahoo-auth?return_base=${encodeURIComponent(returnBase)}${
      forceLogin ? '&force_login=1' : ''
    }`,
  );
  if (!response.ok) {
    throw new Error('Failed to get auth URL');
  }
  const data = await response.json();

  // Store state for CSRF validation. sessionStorage is the tab-scoped copy;
  // the localStorage copy (with a timestamp) covers the return landing in a
  // new tab or after the session copy was lost, which is how Yahoo sign-ins
  // from phone browsers and in-app webviews came back as "CSRF validation
  // failed" (Sentry 7636987591). Same origin either way: the server only
  // returns to the origin that asked (see allowedFrontendBase).
  if (data.state) {
    safeSessionStorage.setItem(STORAGE_KEYS.OAUTH_STATE, data.state);
    safeLocalStorage.setItem(
      STORAGE_KEYS.OAUTH_STATE,
      JSON.stringify({ state: data.state, at: Date.now() }),
    );
  }

  return data.authUrl;
}

// A login round trip is a minute or two; anything older is abandoned.
const OAUTH_STATE_TTL_MS = 30 * 60 * 1000;

function readLocalOAuthState(): string | null {
  try {
    const raw = safeLocalStorage.getItem(STORAGE_KEYS.OAUTH_STATE);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { state?: unknown; at?: unknown };
    if (typeof parsed?.state !== 'string' || typeof parsed.at !== 'number') return null;
    if (Date.now() - parsed.at > OAUTH_STATE_TTL_MS) return null;
    return parsed.state;
  } catch {
    return null;
  }
}

// Validate OAuth state for CSRF protection
export function validateOAuthState(receivedState: string): boolean {
  const sessionState = safeSessionStorage.getItem(STORAGE_KEYS.OAUTH_STATE);
  const localState = readLocalOAuthState();
  // Clear the stored state after validation attempt
  clearOAuthState();

  if (!receivedState) return false;
  return receivedState === sessionState || receivedState === localState;
}

// Clear OAuth state (call on auth failure)
export function clearOAuthState(): void {
  safeSessionStorage.removeItem(STORAGE_KEYS.OAUTH_STATE);
  safeLocalStorage.removeItem(STORAGE_KEYS.OAUTH_STATE);
}

// The OAuth round trip is a full page load, so the route and league the user
// was on are stashed before the redirect and replayed by App's
// /yahoo-success handler. Without this, connecting Yahoo from the header
// mid-session would dump the user back on the league picker.
const RETURN_KEY = 'yahoo_oauth_return';

export interface OAuthReturn {
  path: string;
  credentials?: LeagueCredentials;
}

export function saveOAuthReturn(ret: OAuthReturn): void {
  try {
    localStorage.setItem(RETURN_KEY, JSON.stringify(ret));
  } catch {
    // Best effort: losing this only costs a trip back through the picker.
  }
}

// Read-and-consume, so a stale stash can't redirect some later login.
export function takeOAuthReturn(): OAuthReturn | null {
  try {
    const raw = localStorage.getItem(RETURN_KEY);
    localStorage.removeItem(RETURN_KEY);
    if (!raw) return null;
    const ret = JSON.parse(raw) as OAuthReturn;
    return typeof ret?.path === 'string' ? ret : null;
  } catch {
    return null;
  }
}

// Singleton in-flight refresh promise. Without this, two concurrent
// yahooFetch calls that both see an expired token would both POST to
// /yahoo-refresh, and the slower response would overwrite the newer
// tokens — leaving the user authenticated with the wrong session.
let refreshInFlight: Promise<void> | null = null;

// Refresh the access token
function refreshAccessToken(): Promise<void> {
  if (refreshInFlight) return refreshInFlight;

  refreshInFlight = (async () => {
    try {
      const refreshToken = getRefreshToken();
      if (!refreshToken) {
        throw new Error('No refresh token available');
      }

      const post = () => fetch(`${API_BASE}/api/yahoo-refresh`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ refresh_token: refreshToken })
      });

      // A cold proxy (first hit after idle) or a network blip is not an
      // auth failure. Retry once before judging the token, so we don't
      // sign the user out over a 500 that fixes itself. 429 is the same
      // story: a rate limit says nothing about the refresh token.
      let response: Response | null = null;
      try {
        response = await post();
      } catch {
        response = null;
      }
      if (!response || (!response.ok && (response.status >= 500 || response.status === 429))) {
        await new Promise(resolve => setTimeout(resolve, 2000));
        response = await post();
      }

      if (!response.ok) {
        if (response.status >= 400 && response.status < 500 && response.status !== 429) {
          // The refresh token itself was rejected; only then is signing
          // the user out the right call.
          clearTokens();
          throw new Error('Token refresh failed (401) - please re-authenticate');
        }
        throw new Error(`Token refresh failed (${response.status}) - please try again`);
      }

      const tokens = await response.json();
      saveTokens(tokens);
    } finally {
      refreshInFlight = null;
    }
  })();

  return refreshInFlight;
}

// Build the throw for a failed proxy response. The status alone made Sentry's
// 403 cluster undiagnosable (a fresh post-OAuth token getting 403 could be a
// missing scope, a league-access denial, or a Yahoo outage — three different
// fixes), so pull Yahoo's own error description out of the proxy's `details`
// relay (Yahoo errors are XML with a <yahoo:description> element). The digits
// stay first in the message: useLeague classifies errors by status substring.
async function yahooError(response: Response): Promise<Error> {
  let detail = '';
  try {
    const body = await response.json();
    const raw = typeof body?.details === 'string' ? body.details : '';
    const described = /<(?:yahoo:)?description>([^<]{1,200})/i.exec(raw);
    if (described) detail = ` - ${described[1].trim()}`;
  } catch {
    // Body unreadable or not JSON; the status will have to do.
  }
  return new Error(`Yahoo API error: ${response.status}${detail}`);
}

// Multi-eligible players arrive as display_position "WR,TE". Every position
// bucket (replacement level, positional rank, grading) keys on one position,
// so a comma list would match none and score PAR against a zero baseline.
export function yahooPosition(p: { display_position?: string; primary_position?: string } | undefined): string {
  const raw = p?.display_position || p?.primary_position || '';
  return raw.split(',')[0].trim();
}

// Every request goes through pacedYahooFetch (yahooPacing.ts): at most two
// in flight, spaced starts, and one retry after a shared cooldown when Yahoo
// throttles. Nothing here should call fetch() for Yahoo directly.

// Make authenticated API request
async function yahooFetch<T>(endpoint: string): Promise<T> {
  // Check if token needs refresh
  if (isTokenExpired()) {
    await refreshAccessToken();
  }

  const accessToken = getAccessToken();
  if (!accessToken) {
    throw new Error('Not authenticated with Yahoo (401)');
  }

  const response = await pacedYahooFetch(
    `${API_BASE}/api/yahoo-api?endpoint=${encodeURIComponent(endpoint)}`,
    {
      headers: {
        'Authorization': `Bearer ${accessToken}`
      }
    }
  );

  if (response.status === 401) {
    // Token expired, try refresh once
    await refreshAccessToken();
    const newToken = getAccessToken();
    const retryResponse = await pacedYahooFetch(
      `${API_BASE}/api/yahoo-api?endpoint=${encodeURIComponent(endpoint)}`,
      {
        headers: {
          'Authorization': `Bearer ${newToken}`
        }
      }
    );

    if (!retryResponse.ok) {
      throw await yahooError(retryResponse);
    }
    return retryResponse.json();
  }

  if (!response.ok) {
    throw await yahooError(response);
  }

  return response.json();
}

// Get user's leagues for a season
export async function getUserLeagues(season: number = new Date().getFullYear()): Promise<Array<{ id: string; name: string }>> {
  const gameKey = getGameKey(season);
  logger.debug('[Yahoo] getUserLeagues called for season:', season, 'using gameKey:', gameKey);

  const data = await yahooFetch<any>(`/users;use_login=1/games;game_keys=${gameKey}/leagues`);

  // Parse the Yahoo XML response (converted to JSON)
  const leagues: Array<{ id: string; name: string }> = [];

  try {
    const users = data?.fantasy_content?.users?.user;
    const games = users?.games?.game;
    const leagueData = Array.isArray(games) ? games[0]?.leagues?.league : games?.leagues?.league;

    if (leagueData) {
      const leagueList = Array.isArray(leagueData) ? leagueData : [leagueData];
      for (const league of leagueList) {
        const leagueKey = league.league_key || league['@_league_key'];
        logger.debug('[Yahoo] Found league:', league.name, 'with key:', leagueKey);
        leagues.push({
          id: leagueKey,
          name: league.name
        });
      }
    }
  } catch (e) {
    // Don't forward the raw Yahoo payload (it carries league names) to the prod
    // logger/Sentry - the "anonymized error logs" promise. Log a safe shape hint.
    logger.error('Error parsing leagues:', e, `(parsed ${leagues.length} so far)`);
  }

  logger.debug('[Yahoo] Returning', leagues.length, 'leagues');
  return leagues;
}

// Resolve every reachable year for the currently loaded league. Yahoo
// creates a new leagueKey per year and offers no chain, so we match by the
// loaded league's name across the user's leagues for each year we know a
// game key for. Years with multiple name matches are dropped — we can't
// disambiguate without forcing the user back through the picker.
export async function getAvailableSeasons(
  // Kept for signature parity with the api/index dispatcher (ESPN/Sleeper
  // take the league id here); Yahoo matches by name, so the key is unused.
  _currentLeagueKey: string,
  currentLeagueName: string,
): Promise<SeasonOption[]> {
  const currentYear = new Date().getFullYear();
  const years = [currentYear, ...Object.keys(NFL_GAME_KEYS).map(Number).sort((a, b) => b - a)];
  const uniqueYears = Array.from(new Set(years));

  // Three years at a time: a burst of ~12 concurrent calls trips Yahoo's
  // per-user rate limit, and a throttled year silently vanishes from the
  // dropdown.
  const results: Array<SeasonOption | null> = [];
  for (let i = 0; i < uniqueYears.length; i += 3) {
    const batch = uniqueYears.slice(i, i + 3);
    const settled = await Promise.all(batch.map(async (year) => {
      try {
        const leagues = await getUserLeagues(year);
        const matches = leagues.filter(l => l.name === currentLeagueName);
        if (matches.length !== 1) return null;
        const match = matches[0];
        // Past years are necessarily final. Current year we leave as 'live'
        // until the user actually loads it (cheap heuristic; pages re-derive
        // from the real response on load).
        const status: LeagueStatus = seasonOverByCalendar(year) ? 'final' : 'live';
        return { year, leagueId: match.id, status, leagueName: match.name } as SeasonOption;
      } catch (err) {
        logger.debug(`[Yahoo] getAvailableSeasons: year ${year} failed:`, err);
        return null;
      }
    }));
    results.push(...settled);
  }

  // Dedup by leagueId: in the offseason the current-year 'nfl' alias resolves to
  // last season's game, so the current-year probe and the explicit prior-year
  // key return the SAME leagueId tagged with two different years. Keep the entry
  // whose explicit game key matches the id (the lower year), dropping the phantom
  // current-year row that would otherwise load last season's data under this
  // year's label.
  const byLeagueId = new Map<string, SeasonOption>();
  for (const opt of results) {
    if (!opt) continue;
    const existing = byLeagueId.get(opt.leagueId);
    if (!existing || opt.year < existing.year) byLeagueId.set(opt.leagueId, opt);
  }
  return [...byLeagueId.values()];
}

// Parse roster settings to get position slot counts
export function parseRosterSettings(settings: any): { QB: number; RB: number; WR: number; TE: number; FLEX: number; SUPERFLEX: number; K: number; DST: number; BENCH: number; IR: number; hasSuperflex: boolean; hasIDP: boolean } {
  const rosterPositions = settings?.roster_positions?.roster_position || [];
  const posList = Array.isArray(rosterPositions) ? rosterPositions : [rosterPositions];

  const slots = { QB: 0, RB: 0, WR: 0, TE: 0, FLEX: 0, SUPERFLEX: 0, K: 0, DST: 0, BENCH: 0, IR: 0, hasSuperflex: false, hasIDP: false };
  let parsedAny = false;

  for (const pos of posList) {
    // position only — position_type is NOT a synonym, it is Yahoo's coarse
    // group ('O'/'K'/'DT'/'DP'). Falling back to it would drop every
    // offensive row while the kicker still matched, defeating the
    // !parsedAny guard with a one-kicker lineup. A missing position now
    // falls through to the honest synthetic fallback instead.
    const posType = String(pos.position || '');
    // Respect an explicit count of 0 (the parser yields numbers, and
    // `0 || '1'` invented a phantom slot); default to 1 only when the
    // field is absent or junk.
    const count = Number.isFinite(Number(pos.count)) && pos.count !== '' && pos.count != null
      ? Number(pos.count)
      : 1;

    switch (posType) {
      case 'QB': slots.QB += count; parsedAny = true; break;
      case 'RB': slots.RB += count; parsedAny = true; break;
      case 'WR': slots.WR += count; parsedAny = true; break;
      case 'TE': slots.TE += count; parsedAny = true; break;
      case 'W/R/T': case 'W/R': case 'W/T': case 'FLEX': slots.FLEX += count; parsedAny = true; break;
      // Superflex: counted as FLEX for slot math, but flagged so the Draft
      // Room can warn that 1QB values badly underprice QBs here.
      case 'Q/W/R/T': slots.SUPERFLEX += count; slots.hasSuperflex = true; parsedAny = true; break;
      case 'K': slots.K += count; parsedAny = true; break;
      case 'DEF': case 'D/ST': case 'DST': slots.DST += count; parsedAny = true; break;
      case 'BN': slots.BENCH += count; parsedAny = true; break;
      // Individual defensive players. Not counted into the modeled slots
      // (there is no IDP slot in the schema), but flagged so surfaces can
      // say so — and marked parsed so a real IDP league's offense doesn't
      // get the synthetic-lineup fallback stacked on top.
      case 'D': case 'DL': case 'LB': case 'DB': case 'CB': case 'S':
      case 'DE': case 'DT':
        slots.hasIDP = true; parsedAny = true; break;
      default:
        // Yahoo spells injured reserve 'IR' but also ships variants like
        // 'IR+' depending on league settings.
        if (posType.startsWith('IR')) { slots.IR += count; parsedAny = true; }
    }
  }

  // When we parsed real roster positions, trust them - including a legitimate
  // 0 at K or DST (modern no-kicker / no-defense leagues are increasingly
  // common). Only synthesize a standard lineup when the settings response
  // gave us nothing usable, so we never invent a phantom kicker the user has
  // to fill in the Draft Room or see in the depth chart.
  if (!parsedAny) {
    // Loud on purpose: this fires for "settings absent" AND for "we read
    // the wrong path", and the two must not look identical (that is how
    // the ESPN lineup bug survived a year).
    logger.warn('[Yahoo] roster_positions gave nothing usable; synthesizing a standard lineup:', settings?.roster_positions);
    slots.QB = 1;
    slots.RB = 2;
    slots.WR = 2;
    slots.TE = 1;
    slots.K = 1;
    slots.DST = 1;
    slots.IR = 1;
  }
  // Yahoo always rosters a bench; a parsed 0 means the BN row was missing.
  if (slots.BENCH === 0) slots.BENCH = 6;

  return slots;
}

// The first manager of a team (co-managed teams list several; the proxy forces
// `manager` to an array, but a bare object is tolerated).
function firstManager(team: any): any {
  const m = team?.managers?.manager;
  return Array.isArray(m) ? m[0] : m;
}

// Yahoo masks managers who hide their identity as "--hidden--". That is not a
// name; leave it undefined so surfaces fall back to the team name.
function managerNickname(team: any): string | undefined {
  const raw = firstManager(team)?.nickname;
  if (typeof raw !== 'string') return undefined;
  const name = raw.trim();
  return !name || name === '--hidden--' ? undefined : name;
}

// Load a specific league
export async function loadLeague(leagueKey: string): Promise<League> {
  logger.debug('[Yahoo] loadLeague called with leagueKey:', leagueKey);

  // Get league info with settings, standings, and teams
  const leagueData = await yahooFetch<any>(
    `/league/${leagueKey};out=settings,standings,teams`
  );

  logger.debug('[Yahoo] League data received, season from response:', leagueData?.fantasy_content?.league?.season);

  const leagueInfo = leagueData?.fantasy_content?.league;
  if (!leagueInfo) {
    throw new Error('Failed to load league data');
  }

  // Parse league info
  const season = parseInt(leagueInfo.season);
  // Yahoo's draft_type means live/self/offline, NOT snake-vs-auction; the
  // auction flag is is_auction_draft. Accept the legacy value too just in
  // case old responses carried it.
  const isAuction = String(leagueInfo.settings?.is_auction_draft) === '1' ||
    leagueInfo.settings?.draft_type === 'auction';
  const draftType = isAuction ? 'auction' : 'snake';

  // Parse roster settings for PAR calculation
  const rosterSlots = parseRosterSettings(leagueInfo.settings);

  // Parse scoring type
  let scoringType: 'standard' | 'ppr' | 'half_ppr' | 'custom' = 'standard';
  // fast-xml-parser returns a lone object (not an array) when a league defines
  // exactly one stat modifier, so normalize before .find - same guard the teams
  // and standings parsing below already uses.
  //
  // Two traps found by review (2026-08-31), both of which read every Yahoo
  // league as a confident 'standard':
  //   - Yahoo wraps modifier entries in a <stats> collection (stat_modifiers
  //     > stats > stat), the same shape player_stats uses below; the
  //     unwrapped path is kept as a fallback in case some responses omit it.
  //   - The proxy's XML parser coerces numeric tag values, so stat_id
  //     arrives as the NUMBER 21, and === '21' never matched. Compare via
  //     String() like is_auction_draft above already does.
  const statData =
    leagueInfo.settings?.stat_modifiers?.stats?.stat ??
    leagueInfo.settings?.stat_modifiers?.stat ??
    [];
  const scoringSettings = Array.isArray(statData) ? statData : [statData];
  // stat_id 11 = Receptions. It read 21 until 2026-11-13, which is Field
  // Goals 30-39 Yards: a league scoring those 3 points read as full PPR and
  // one without that modifier read as standard (the owner's half-PPR league
  // did), skewing projections and replacement levels everywhere. Ids per
  // Yahoo's game/nfl/stat_categories (docs/API_REFERENCE.md, Scoring).
  const receptionStat = scoringSettings.find((s: any) => String(s.stat_id) === '11');
  // stat_id 5 = Passing Touchdowns (4 is passing YARDS; reading 4 gave every
  // league ~0.04 per TD, so 6pt leagues were never detected - audit 2026-10-07).
  const passTdStat = scoringSettings.find((s: any) => String(s.stat_id) === '5');
  const passTdPoints = passTdStat ? parseFloat(passTdStat.value) : undefined;
  if (receptionStat) {
    const recValue = parseFloat(receptionStat.value);
    if (recValue >= 1) scoringType = 'ppr';
    else if (recValue >= 0.5) scoringType = 'half_ppr';
    else if (recValue > 0) scoringType = 'custom';
  }

  // Parse teams - standings come from the standings sub-resource
  const teamsData = leagueInfo.teams?.team || [];
  const teamsList = Array.isArray(teamsData) ? teamsData : [teamsData];

  // Also get standings data separately for more reliable access
  const standingsData = leagueInfo.standings?.teams?.team || [];
  const standingsList = Array.isArray(standingsData) ? standingsData : [standingsData];
  const standingsMap = new Map<string, any>();
  standingsList.forEach((s: any) => {
    if (s.team_key) standingsMap.set(s.team_key, s.team_standings);
  });

  const teams: Team[] = teamsList.map((team: any) => {
    // Try team_standings from team object first, then from standings sub-resource
    const standings = team.team_standings || standingsMap.get(team.team_key) || {};
    const outcomes = standings.outcome_totals || {};

    return {
      id: team.team_key,
      name: team.name,
      ownerName: managerNickname(team),
      // Yahoo flags the authenticated user's own team directly.
      isMyTeam: String(team.is_owned_by_current_login) === '1' || undefined,
      wins: parseInt(outcomes.wins || '0'),
      losses: parseInt(outcomes.losses || '0'),
      ties: parseInt(outcomes.ties || '0'),
      pointsFor: parseFloat(standings.points_for || '0'),
      pointsAgainst: parseFloat(standings.points_against || '0')
    };
  });

  // Get draft results
  const draftData = await yahooFetch<any>(`/league/${leagueKey}/draftresults`);
  const draftPicks = parseDraftResults(draftData, teams);

  // Attach draft picks to teams
  for (const team of teams) {
    team.draftPicks = draftPicks.filter(p => p.teamId === team.id);
  }

  // Yahoo never exposes the auction budget in settings; the best available
  // read is the biggest per-team spend in a completed auction (teams almost
  // always spend to the cap). Stays undefined predraft or for snake.
  let auctionBudget: number | undefined;
  if (draftType === 'auction') {
    const spentByTeam = new Map<string, number>();
    for (const p of draftPicks) {
      if (p.auctionValue) {
        spentByTeam.set(p.teamId, (spentByTeam.get(p.teamId) ?? 0) + p.auctionValue);
      }
    }
    const maxSpend = Math.max(0, ...spentByTeam.values());
    auctionBudget = maxSpend > 0 ? maxSpend : undefined;
  }

  // Get transactions
  const transactionsData = await yahooFetch<any>(`/league/${leagueKey}/transactions`);
  const { transactions, trades } = parseTransactions(transactionsData, teams);

  // Attach transactions to teams
  for (const team of teams) {
    team.transactions = transactions.filter(t => t.teamId === team.id);
    team.trades = trades.filter(t => t.teams.some(tt => tt.teamId === team.id));
  }

  // Yahoo signals: draft_status ('predraft' | 'postdraft'), is_finished (1 = done).
  // Past seasons are final regardless of what the response says - but season
  // N's week 17 is played in January of N+1, so the calendar only decides from
  // February on; before that, is_finished does.
  const isFinished = String(leagueInfo.is_finished) === '1';
  let status: LeagueStatus;
  if (seasonOverByCalendar(season)) {
    status = 'final';
  } else if (isFinished) {
    status = 'final';
  } else if (leagueInfo.draft_status === 'predraft') {
    status = 'preseason';
  } else {
    status = 'live';
  }

  return {
    id: leagueKey,
    platform: 'yahoo',
    name: leagueInfo.name,
    season,
    draftType,
    auctionBudget,
    teams,
    trades,
    scoringType,
    totalTeams: teams.length,
    currentWeek: parseInt(leagueInfo.current_week || 1),
    isLoaded: true,
    rosterSlots: {
      QB: rosterSlots.QB,
      RB: rosterSlots.RB,
      WR: rosterSlots.WR,
      TE: rosterSlots.TE,
      FLEX: rosterSlots.FLEX,
      SUPERFLEX: rosterSlots.SUPERFLEX,
      K: rosterSlots.K,
      DST: rosterSlots.DST,
      BENCH: rosterSlots.BENCH,
      IR: rosterSlots.IR,
    },
    hasSuperflex: rosterSlots.hasSuperflex,
    status,
    loadedAt: Date.now(),
    // leagueType is deliberately left absent: Yahoo has no reliable
    // keeper/dynasty flag in settings (keeper data is per-player and
    // unreliable), and absent = "unknown" is more honest than 'redraft'.
    hasMedianMatchup:
      String(leagueInfo.settings?.uses_median_score) === '1' || undefined,
    ...(String(leagueInfo.settings?.uses_playoff) === '1'
      ? {
          playoffStartWeek: parseInt(leagueInfo.settings?.playoff_start_week) || undefined,
          playoffTeams: parseInt(leagueInfo.settings?.num_playoff_teams) || undefined,
          playoffRoundType:
            String(leagueInfo.settings?.has_multiweek_championship) === '1'
              ? ('two_week_championship' as const)
              : undefined,
        }
      : {}),
    hasIDP: rosterSlots.hasIDP || undefined,
    passTdPoints: Number.isFinite(passTdPoints) ? passTdPoints : undefined,
    scoringIsApproximate: scoringType === 'custom' || undefined,
  };
}

function parseDraftResults(data: any, teams: Team[]): DraftPick[] {
  const picks: DraftPick[] = [];

  try {
    const draftResults = data?.fantasy_content?.league?.draft_results?.draft_result || [];
    const resultsList = Array.isArray(draftResults) ? draftResults : [draftResults];

    for (const result of resultsList) {
      // A pick with no player has no player_key. One blank key in a player_keys
      // list and Yahoo refuses the whole batch of 25 (400 "Empty player id provided").
      if (!result?.player_key) continue;
      const teamKey = result.team_key;
      const team = teams.find(t => t.id === teamKey);

      picks.push({
        pickNumber: parseInt(result.pick),
        round: parseInt(result.round),
        player: {
          id: result.player_key,
          platformId: result.player_key,
          name: 'Player ' + result.player_key, // Will be enriched later
          position: '',
          team: ''
        },
        teamId: teamKey,
        teamName: team?.name || 'Unknown',
        auctionValue: Number(result.cost) > 0 ? Number(result.cost) : undefined
      });
    }
  } catch (e) {
    logger.error('Error parsing draft results:', e);
  }

  return picks;
}

function parseTransactions(data: any, teams: Team[]): { transactions: Transaction[]; trades: Trade[] } {
  const transactions: Transaction[] = [];
  const trades: Trade[] = [];

  try {
    const txList = data?.fantasy_content?.league?.transactions?.transaction || [];
    const txArray = Array.isArray(txList) ? txList : [txList];

    for (const tx of txArray) {
      const type = tx.type;
      const timestamp = parseInt(tx.timestamp) * 1000;
      const week = parseInt(tx.week || 1);

      if (type === 'trade') {
        // Parse trade
        const tradePlayers = tx.players?.player || [];
        const playerList = Array.isArray(tradePlayers) ? tradePlayers : [tradePlayers];

        interface TradeTeamData {
          teamId: string;
          teamName: string;
          playersReceived: Player[];
          playersSent: Player[];
          parGained: number;
          parLost: number;
          netPAR: number;
          pointsGained: number;
          pointsLost: number;
          netValue: number;
        }
        const tradeTeams = new Map<string, TradeTeamData>();

        for (const player of playerList) {
          const sourceTeam = player.transaction_data?.source_team_key;
          const destTeam = player.transaction_data?.destination_team_key;

          const playerObj: Player = {
            id: player.player_key,
            platformId: player.player_key,
            name: player.name?.full || 'Unknown Player',
            position: yahooPosition(player),
            team: player.editorial_team_abbr || ''
          };

          // Add to source team (sent)
          if (sourceTeam) {
            const existing: TradeTeamData = tradeTeams.get(sourceTeam) || {
              teamId: sourceTeam,
              teamName: teams.find(t => t.id === sourceTeam)?.name || 'Unknown',
              playersReceived: [] as Player[],
              playersSent: [] as Player[],
              parGained: 0,
              parLost: 0,
              netPAR: 0,
              pointsGained: 0,
              pointsLost: 0,
              netValue: 0
            };
            existing.playersSent.push(playerObj);
            tradeTeams.set(sourceTeam, existing);
          }

          // Add to dest team (received)
          if (destTeam) {
            const existing: TradeTeamData = tradeTeams.get(destTeam) || {
              teamId: destTeam,
              teamName: teams.find(t => t.id === destTeam)?.name || 'Unknown',
              playersReceived: [] as Player[],
              playersSent: [] as Player[],
              parGained: 0,
              parLost: 0,
              netPAR: 0,
              pointsGained: 0,
              pointsLost: 0,
              netValue: 0
            };
            existing.playersReceived.push(playerObj);
            tradeTeams.set(destTeam, existing);
          }
        }

        trades.push({
          id: tx.transaction_key,
          timestamp,
          week,
          // Yahoo statuses: successful, vetoed, plus in-flight proposed/
          // accepted/pending. A vetoed trade never happened; calling it
          // 'pending' listed it as an open offer.
          status: tx.status === 'successful' ? 'completed' : tx.status === 'vetoed' ? 'vetoed' : 'pending',
          teams: Array.from(tradeTeams.values())
        });
      } else if (type === 'add/drop' || type === 'add' || type === 'drop') {
        // Parse add/drop
        const players = tx.players?.player || [];
        const playerList = Array.isArray(players) ? players : [players];

        const adds: Player[] = [];
        const drops: Player[] = [];
        let teamId = '';
        let teamName = '';
        let addedOffWaivers = false;

        for (const player of playerList) {
          const txType = player.transaction_data?.type;
          const destTeam = player.transaction_data?.destination_team_key;
          const sourceTeam = player.transaction_data?.source_team_key;

          const playerObj: Player = {
            id: player.player_key,
            platformId: player.player_key,
            name: player.name?.full || 'Unknown Player',
            position: yahooPosition(player),
            team: player.editorial_team_abbr || ''
          };

          if (txType === 'add') {
            adds.push(playerObj);
            if (player.transaction_data?.source_type === 'waivers') addedOffWaivers = true;
            teamId = destTeam;
            teamName = teams.find(t => t.id === destTeam)?.name || 'Unknown';
          } else if (txType === 'drop') {
            drops.push(playerObj);
            if (!teamId) {
              teamId = sourceTeam;
              teamName = teams.find(t => t.id === sourceTeam)?.name || 'Unknown';
            }
          }
        }

        if (teamId) {
          transactions.push({
            id: tx.transaction_key,
            // != null, not truthiness: a winning $0 FAAB claim arrives as the
            // number 0 and is still a waiver claim, not a free-agent add.
            // Non-FAAB leagues carry no bid, so the add's source_type is what
            // marks a rolling-priority waiver claim.
            type: tx.faab_bid != null || addedOffWaivers ? 'waiver' : 'free_agent',
            timestamp,
            week,
            teamId,
            teamName,
            adds,
            drops,
            waiverBudgetSpent: tx.faab_bid != null ? parseInt(tx.faab_bid) : undefined
          });
        }
      }
    }
  } catch (e) {
    logger.error('Error parsing transactions:', e);
  }

  return { transactions, trades };
}

// --- Weekly data (matchups + per-player weekly points) ---------------------
// Yahoo serves weekly, league-scored data, but only through specific URL
// shapes (see docs/API_REFERENCE.md, Yahoo > Weekly player stats):
//   scoreboard;week={n}                               -> team totals per matchup
//   players;player_keys=.../stats;type=week;week={n}  -> player_points.total
// The `;out=stats` collection shape silently ignores week filters and returns
// season totals, which is why earlier builds believed weekly data didn't exist.

// The NFL regular season has run 18 weeks since 2021; leagues that end
// earlier are capped by their own current_week, so 18 only adds the final
// week for leagues that actually play it.
const SEASON_MAX_WEEK = 18;

// Run tasks a few at a time: a burst of ~12 concurrent calls trips Yahoo's
// per-user rate limit (same constraint as getAvailableSeasons).
async function runBatched<T>(tasks: Array<() => Promise<T>>, batchSize = 3): Promise<T[]> {
  const results: T[] = [];
  for (let i = 0; i < tasks.length; i += batchSize) {
    const settled = await Promise.all(tasks.slice(i, i + batchSize).map(t => t()));
    results.push(...settled);
  }
  return results;
}

// A 404 means the resource genuinely isn't there (sparse old season); retrying
// won't help. Everything else (429/999 throttle that outlasted the retries, 5xx,
// dropped connection) is the kind of gap a refresh can fill.
function isRetryableFailure(e: unknown): boolean {
  const text = e instanceof Error ? e.message : String(e);
  return !/Yahoo API error: 404/.test(text);
}

function weekList(weeks: Iterable<number>): string {
  const sorted = [...weeks].sort((a, b) => a - b);
  return sorted.length > 6 ? `${sorted.length} weeks` : `week${sorted.length === 1 ? '' : 's'} ${sorted.join(', ')}`;
}

interface GameWeekRange { week: number; startMs: number; endMs: number }

// Yahoo transactions carry only a Unix timestamp, no week number. The game's
// week calendar (one cheap call per load) lets us place every transaction and
// trade in its real week - the since-pickup and post-trade math depend on it.
async function getGameWeekRanges(gameKey: string): Promise<GameWeekRange[]> {
  const data = await yahooFetch<any>(`/game/${gameKey}/game_weeks`);
  const node = data?.fantasy_content?.game?.game_weeks?.game_week;
  if (!node) return [];
  const list = Array.isArray(node) ? node : [node];
  const ranges: GameWeekRange[] = [];
  for (const gw of list) {
    const week = parseInt(gw.week);
    const startMs = Date.parse(`${gw.start}T00:00:00Z`);
    // end date is inclusive: cover through the end of that calendar day
    const endMs = Date.parse(`${gw.end}T23:59:59Z`);
    if (Number.isFinite(week) && Number.isFinite(startMs) && Number.isFinite(endMs)) {
      ranges.push({ week, startMs, endMs });
    }
  }
  return ranges.sort((a, b) => a.week - b.week);
}

// Earlier-than-week-1 timestamps (offseason pickups) clamp to week 1;
// later-than-final-week timestamps clamp to the last week.
function weekForTimestamp(ranges: GameWeekRange[], timestamp: number): number | null {
  if (!ranges.length) return null;
  for (const r of ranges) {
    if (timestamp <= r.endMs) return r.week;
  }
  return ranges[ranges.length - 1].week;
}

// One week's league-scored points for many players (25 per call).
async function weekPointsFor(
  leagueKey: string,
  keys: string[],
  week: number,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const tasks: Array<() => Promise<void>> = [];
  for (let i = 0; i < keys.length; i += 25) {
    const batch = keys.slice(i, i + 25);
    tasks.push(async () => {
      const data = await yahooFetch<any>(
        `/league/${leagueKey}/players;player_keys=${batch.join(',')}/stats;type=week;week=${week}`,
      );
      const node = data?.fantasy_content?.league?.players?.player;
      for (const player of node ? (Array.isArray(node) ? node : [node]) : []) {
        const total = parseFloat(player?.player_points?.total ?? '');
        if (player?.player_key && Number.isFinite(total)) out.set(player.player_key, total);
      }
    });
  }
  await runBatched(tasks);
  return out;
}

// Adds the in-progress week to season totals, but only once one scoring
// player proves the season total excludes it: his season total must equal
// the sum of his earlier weeks. Anything else (already included, or the
// numbers disagree) leaves the totals alone - never double-count.
// Exported for tests.
export async function addInProgressWeek(
  leagueKey: string,
  keys: string[],
  week: number,
  playerMap: Map<string, { points?: number }>,
): Promise<boolean> {
  const current = await weekPointsFor(leagueKey, keys, week);
  const probe = [...current.entries()]
    .filter(([key, pts]) => pts > 1 && playerMap.get(key)?.points !== undefined)
    .sort((a, b) => b[1] - a[1])[0];
  if (!probe) return false;
  const [probeKey, probeWeek] = probe;
  let earlier = 0;
  for (let w = 1; w < week; w++) {
    earlier += (await weekPointsFor(leagueKey, [probeKey], w)).get(probeKey) ?? 0;
  }
  const season = playerMap.get(probeKey)?.points ?? 0;
  const close = (a: number, b: number) => Math.abs(a - b) < 0.05;
  if (!close(season, earlier) || close(season, earlier + probeWeek)) return false;
  for (const [key, pts] of current) {
    const entry = playerMap.get(key);
    if (entry && pts !== 0) entry.points = Math.round(((entry.points ?? 0) + pts) * 100) / 100;
  }
  return true;
}

// Weekly matchup scores for luck analysis. Regular season only: luck metrics
// compare against regular-season records, so playoff/consolation weeks would
// bias scores against playoff teams. Unplayed 0-0 weeks are skipped too.
// Exported for tests (tie regression: winner_team_key is absent on ties).
export async function getWeeklyMatchups(
  leagueKey: string,
  maxWeek: number,
  onCallDone?: () => void,
  // Collects the weeks whose call failed for a reason worth retrying, so the
  // caller can report ONE summary instead of one warning per week.
  failedWeeks?: Set<number>,
): Promise<WeeklyMatchup[]> {
  const tasks = Array.from({ length: maxWeek }, (_, i) => async () => {
    const week = i + 1;
    try {
      const data = await yahooFetch<any>(`/league/${leagueKey}/scoreboard;week=${week}`);
      return { week, data };
    } catch (e) {
      if (isRetryableFailure(e)) failedWeeks?.add(week);
      return { week, data: null as any };
    } finally {
      onCallDone?.();
    }
  });

  const weeks = await runBatched(tasks);
  const matchups: WeeklyMatchup[] = [];
  for (const { week, data } of weeks) {
    const node = data?.fantasy_content?.league?.scoreboard?.matchups?.matchup;
    if (!node) continue;
    for (const m of Array.isArray(node) ? node : [node]) {
      if (String(m.is_playoffs) === '1' || String(m.is_consolation) === '1') continue;
      const teamsNode = m.teams?.team;
      const pair = Array.isArray(teamsNode) ? teamsNode : [teamsNode];
      if (pair.length !== 2 || !pair[0]?.team_key || !pair[1]?.team_key) continue;
      const p1 = parseFloat(pair[0]?.team_points?.total ?? '0') || 0;
      const p2 = parseFloat(pair[1]?.team_points?.total ?? '0') || 0;
      if (p1 === 0 && p2 === 0) continue; // future/unplayed week
      matchups.push({
        week,
        team1Id: pair[0].team_key,
        team1Points: p1,
        team2Id: pair[1].team_key,
        team2Points: p2,
      });
    }
  }
  return matchups;
}

// Yahoo lineup slots that do not score. Everything else (QB, W/R/T, DEF...)
// is a start.
const NON_STARTING_SLOTS = new Set(['BN', 'IR', 'IR+', 'NA']);

// One player on a team's roster in a given week, and the slot he sat in.
export interface YahooRosterEntry {
  key: string;
  name: string;
  pos: string;
  slot: string;
}

// Who each team STARTED each week: week -> team_key -> player_keys. One
// league-wide roster call per week. A week whose call failed is absent, so
// the caller can tell "benched" from "unknown". rostersOut, when passed,
// collects the whole roster per week (week -> team_key -> entries) for the
// weekly lineups.
export async function getWeeklyStarters(
  leagueKey: string,
  maxWeek: number,
  onCallDone?: () => void,
  failedWeeks?: Set<number>,
  rostersOut?: Map<number, Map<string, YahooRosterEntry[]>>,
): Promise<Map<number, Map<string, Set<string>>>> {
  const tasks = Array.from({ length: maxWeek }, (_, i) => async () => {
    const week = i + 1;
    try {
      const data = await yahooFetch<any>(`/league/${leagueKey}/teams/roster;week=${week}`);
      return { week, data };
    } catch (e) {
      if (isRetryableFailure(e)) failedWeeks?.add(week);
      return { week, data: null as any };
    } finally {
      onCallDone?.();
    }
  });

  const starters = new Map<number, Map<string, Set<string>>>();
  for (const { week, data } of await runBatched(tasks)) {
    const teamsNode = data?.fantasy_content?.league?.teams?.team;
    if (!teamsNode) continue;
    const byTeam = new Map<string, Set<string>>();
    const rosterByTeam = new Map<string, YahooRosterEntry[]>();
    for (const team of Array.isArray(teamsNode) ? teamsNode : [teamsNode]) {
      if (!team?.team_key) continue;
      const started = new Set<string>();
      const entries: YahooRosterEntry[] = [];
      const players = team.roster?.players?.player;
      for (const p of players ? (Array.isArray(players) ? players : [players]) : []) {
        const slot = p?.selected_position?.position;
        if (!p?.player_key || !slot) continue;
        if (!NON_STARTING_SLOTS.has(slot)) started.add(p.player_key);
        entries.push({
          key: p.player_key,
          name: p.name?.full ?? p.player_key,
          pos: String(p.primary_position ?? p.display_position ?? ''),
          slot,
        });
      }
      byTeam.set(team.team_key, started);
      rosterByTeam.set(team.team_key, entries);
    }
    starters.set(week, byTeam);
    rostersOut?.set(week, rosterByTeam);
  }
  return starters;
}

// Per-player weekly fantasy points, scored by the league's own settings
// (player_points.total comes back league-scored on the league-scoped URL).
// failedKeys collects every player whose fetch errored at least once, so the
// caller can fall back to season totals for them instead of summing a hole.
async function getWeeklyPlayerPoints(
  leagueKey: string,
  playerKeys: string[],
  maxWeek: number,
  onCallDone?: () => void,
): Promise<{ points: Record<string, Record<number, number>>; failedKeys: Set<string>; failedWeeks: Set<number> }> {
  const result: Record<string, Record<number, number>> = {};
  const failedKeys = new Set<string>();
  const failedWeeks = new Set<number>();
  const batches: string[][] = [];
  for (let i = 0; i < playerKeys.length; i += 25) {
    batches.push(playerKeys.slice(i, i + 25));
  }

  const tasks: Array<() => Promise<void>> = [];
  for (let week = 1; week <= maxWeek; week++) {
    for (const batch of batches) {
      tasks.push(async () => {
        try {
          const data = await yahooFetch<any>(
            `/league/${leagueKey}/players;player_keys=${batch.join(',')}/stats;type=week;week=${week}`
          );
          const node = data?.fantasy_content?.league?.players?.player;
          if (!node) return;
          for (const player of Array.isArray(node) ? node : [node]) {
            const total = parseFloat(player?.player_points?.total ?? '');
            // total !== 0 doubles as the bye filter: Yahoo returns a row for
            // every requested week, byes included, all reading 0. The cost is
            // that a real played-but-scoreless week is dropped too (games
            // undercounts slightly, nudging per-game PAR up); telling the two
            // apart would need per-player bye weeks, which this URL lacks.
            if (Number.isFinite(total) && total !== 0 && player.player_key) {
              (result[player.player_key] ??= {})[week] = total;
            }
          }
        } catch (e) {
          // Every failed key still falls back to season totals; only a
          // retryable failure marks the load incomplete.
          if (isRetryableFailure(e)) failedWeeks.add(week);
          for (const key of batch) failedKeys.add(key);
        } finally {
          onCallDone?.();
        }
      });
    }
  }

  await runBatched(tasks);
  return { points: result, failedKeys, failedWeeks };
}

// League-scored points for every player on a roster each week, 25 players a
// call. Players in `covered` already have all their weeks (step 3's moved
// players) and are skipped. A week with any failed batch is reported in
// failedWeeks so its lineups are left out rather than built with holes.
async function getRosterWeekPoints(
  leagueKey: string,
  rosters: Map<number, Map<string, YahooRosterEntry[]>>,
  covered: Set<string>,
  onCallDone?: () => void,
): Promise<{ points: Record<string, Record<number, number>>; failedWeeks: Set<number> }> {
  const points: Record<string, Record<number, number>> = {};
  const failedWeeks = new Set<number>();
  const tasks: Array<() => Promise<void>> = [];
  for (const [week, byTeam] of rosters) {
    const keys = new Set<string>();
    for (const entries of byTeam.values()) {
      for (const e of entries) if (!covered.has(e.key)) keys.add(e.key);
    }
    const list = [...keys];
    for (let i = 0; i < list.length; i += 25) {
      const batch = list.slice(i, i + 25);
      tasks.push(async () => {
        try {
          const data = await yahooFetch<any>(
            `/league/${leagueKey}/players;player_keys=${batch.join(',')}/stats;type=week;week=${week}`
          );
          const node = data?.fantasy_content?.league?.players?.player;
          for (const player of node ? (Array.isArray(node) ? node : [node]) : []) {
            const total = parseFloat(player?.player_points?.total ?? '');
            if (Number.isFinite(total) && total !== 0 && player.player_key) {
              (points[player.player_key] ??= {})[week] = total;
            }
          }
        } catch {
          failedWeeks.add(week);
        } finally {
          onCallDone?.();
        }
      });
    }
  }
  await runBatched(tasks);
  return { points, failedWeeks };
}

// Yahoo lineup slot names onto the lineup module's (Sleeper's) names.
const YAHOO_SLOT: Record<string, string> = {
  'W/R/T': 'FLEX',
  'W/R': 'WRRB_FLEX',
  'W/T': 'REC_FLEX',
  'Q/W/R/T': 'SUPER_FLEX',
  'D/ST': 'DEF',
  DST: 'DEF',
};
const yahooSlot = (slot: string) => YAHOO_SLOT[slot] ?? slot;
// Canonical lineup order, and the RosterSlots count each slot fills. The
// three flex spellings share RosterSlots.FLEX (parseRosterSettings folds them).
const SLOT_ORDER = ['QB', 'RB', 'WR', 'TE', 'FLEX', 'WRRB_FLEX', 'REC_FLEX', 'SUPER_FLEX', 'K', 'DEF'];
const SLOT_COUNT_KEY: Record<string, keyof RosterSlots> = {
  QB: 'QB', RB: 'RB', WR: 'WR', TE: 'TE',
  FLEX: 'FLEX', WRRB_FLEX: 'FLEX', REC_FLEX: 'FLEX',
  SUPER_FLEX: 'SUPERFLEX', K: 'K', DEF: 'DST',
};

// Each team's lineup each week from the weekly rosters. Starters come from
// their selected slot; a slot the league has but nobody filled is padded in
// as empty (Yahoo lists players, not slots), so an empty slot still counts
// against the manager. IR/NA players are off the bench, as on Sleeper.
// Weeks nobody has scored in yet (Yahoo's rolled-over current week) and
// weeks whose points failed to load are skipped.
export function buildYahooLineups(
  rosters: Map<number, Map<string, YahooRosterEntry[]>>,
  rosterSlots: RosterSlots | undefined,
  pointsFor: (key: string, week: number) => number,
  skipWeeks: Set<number> = new Set(),
): WeeklyLineup[] {
  const lineups: WeeklyLineup[] = [];
  const player = (e: YahooRosterEntry, week: number): LineupPlayer => ({
    id: e.key,
    name: e.name,
    pos: lineupPosition(e.pos),
    points: Math.round(pointsFor(e.key, week) * 100) / 100,
  });
  for (const week of [...rosters.keys()].sort((a, b) => a - b)) {
    if (skipWeeks.has(week)) continue;
    const byTeam = rosters.get(week)!;
    const weekLineups: WeeklyLineup[] = [];
    let anyPoints = false;
    for (const [teamId, entries] of byTeam) {
      const filled: Array<{ slot: string; p: LineupPlayer | null }> = entries
        .filter(e => !NON_STARTING_SLOTS.has(e.slot))
        .map(e => ({ slot: yahooSlot(e.slot), p: player(e, week) }));
      if (entries.some(e => pointsFor(e.key, week) !== 0)) anyPoints = true;
      if (rosterSlots) {
        const used = new Map<keyof RosterSlots, number>();
        for (const f of filled) {
          const k = SLOT_COUNT_KEY[f.slot];
          if (k) used.set(k, (used.get(k) ?? 0) + 1);
        }
        for (const slot of ['QB', 'RB', 'WR', 'TE', 'FLEX', 'SUPER_FLEX', 'K', 'DEF']) {
          const k = SLOT_COUNT_KEY[slot];
          const missing = (rosterSlots[k] ?? 0) - (used.get(k) ?? 0);
          for (let i = 0; i < missing; i++) filled.push({ slot, p: null });
        }
      }
      const rank = (slot: string) => {
        const i = SLOT_ORDER.indexOf(slot);
        return i === -1 ? SLOT_ORDER.length : i;
      };
      filled.sort((a, b) => rank(a.slot) - rank(b.slot));
      weekLineups.push({
        week,
        teamId,
        slots: filled.map(f => f.slot),
        starters: filled.map(f => f.p),
        bench: entries.filter(e => e.slot === 'BN').map(e => player(e, week)),
      });
    }
    if (anyPoints) lineups.push(...weekLineups);
  }
  return lineups;
}

// Progress callback type
type ProgressCallback = (progress: { stage: string; current: number; total: number; detail?: string }) => void;

// Enrich player data with stats and calculate PAR (Points Above Replacement)
export async function enrichPlayersWithStats(
  league: League,
  onProgress?: ProgressCallback
): Promise<void> {
  // Get all player keys from draft picks AND transactions
  const playerKeys = new Set<string>();

  for (const team of league.teams) {
    for (const pick of team.draftPicks || []) {
      playerKeys.add(pick.player.id);
    }
    // Also add transaction players
    for (const tx of team.transactions || []) {
      for (const player of tx.adds || []) {
        if (player.id) playerKeys.add(player.id);
      }
    }
  }

  if (playerKeys.size === 0) return;

  // Batch fetch player info in league context to get fantasy points with league scoring
  // Yahoo allows up to 25 players at a time
  const playerArray = Array.from(playerKeys);
  const batches: string[][] = [];

  for (let i = 0; i < playerArray.length; i += 25) {
    batches.push(playerArray.slice(i, i + 25));
  }

  // Total API calls = just the player batches (skip broken weekly stats)
  const totalCalls = batches.length;
  let completedCalls = 0;
  // Gaps from throttled/failed calls. The load still succeeds (degraded), but
  // the league is marked incomplete so it is not cached and the user is told.
  let failedPlayerBatches = 0;
  let gameWeeksFailed = false;
  const failedScoreboardWeeks = new Set<number>();
  const failedStatWeeks = new Set<number>();
  const failedRosterWeeks = new Set<number>();

  // Map for player info and season stats
  const playerMap = new Map<string, { name: string; position: string; team: string; points?: number }>();

  onProgress?.({
    stage: 'Fetching player data',
    current: 0,
    total: totalCalls,
    detail: `Loading ${playerArray.length} players...`
  });

  for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
    const batch = batches[batchIndex];
    try {
      const playerKeysStr = batch.join(',');

      // Fetch season stats for player info
      const data = await yahooFetch<any>(
        `/league/${league.id}/players;player_keys=${playerKeysStr};out=stats`
      );

      const players = data?.fantasy_content?.league?.players?.player || [];
      const playerList = Array.isArray(players) ? players : [players];

      for (const player of playerList) {
        let points: number | undefined;

        // League-scored points only come as player_points. There is no
        // fantasy-points stat in player_stats to fall back on: this used to
        // read stat_id 0 as points, and 0 is Games Played, so a player with
        // no player_points showed his game count as his season total
        // (Yahoo ids: game/nfl/stat_categories, 2026-11-13). Missing stays
        // missing.
        if (player.player_points?.total !== undefined) {
          points = parseFloat(player.player_points.total);
        }

        playerMap.set(player.player_key, {
          name: player.name?.full || 'Unknown',
          position: yahooPosition(player),
          team: player.editorial_team_abbr || '',
          points
        });
      }

      completedCalls++;
      onProgress?.({
        stage: 'Fetching player data',
        current: completedCalls,
        total: totalCalls,
        detail: `Loaded ${Math.min((batchIndex + 1) * 25, playerArray.length)} of ${playerArray.length} players`
      });

    } catch (e) {
      if (isRetryableFailure(e)) failedPlayerBatches++;
      completedCalls++;
    }
  }

  // Yahoo's season total only counts CLOSED weeks: during a live week (from
  // Sunday's games until Yahoo closes it) a player's in-progress points are
  // missing, so CeeDee Lamb's 32.8 read as 62.4 for the season instead of 95.2
  // (owner-reported, 2026-10-04) - and every rank and grade mixed players
  // whose week counted with players whose didn't. Add the current week back
  // when the season total provably lacks it.
  if (league.status === 'live' && league.currentWeek && league.currentWeek > 1) {
    try {
      const added = await addInProgressWeek(league.id, playerArray, league.currentWeek, playerMap);
      if (added) logger.debug(`[Yahoo] added in-progress week ${league.currentWeek} to season totals`);
    } catch (e) {
      logger.warn('[Yahoo] in-progress week check failed; season totals left as reported:', e);
    }
  }

  // ========== POINTS ABOVE REPLACEMENT (PAR) CALCULATION ==========
  // Build position rankings to calculate replacement level baselines
  const totalTeamsCount = league.totalTeams;
  const rosterSlots = league.rosterSlots || {
    QB: 1, RB: 2, WR: 2, TE: 1, FLEX: 1, SUPERFLEX: 0, K: 1, DST: 1, BENCH: 6, IR: 1
  };

  // Shared replacement-level model from par.ts: FLEX split 40/40/20 across
  // RB/WR/TE, SUPERFLEX QB-dominant (0.75), and a x1.25 bench buffer - the
  // exact math the Sleeper adapter uses, so the same league grades the same
  // on every platform. (This replaced a local 60/30/10-no-buffer formula.)
  const replacementRank: Record<string, number> = {
    ...calculateReplacementLevels(rosterSlots, totalTeamsCount),
  };

  logger.debug('[Yahoo] Replacement ranks by position:', replacementRank);

  // Build position rankings from all players in playerMap
  const positionPlayers: Record<string, Array<{ id: string; points: number }>> = {
    QB: [], RB: [], WR: [], TE: [], K: [], DEF: [],
  };

  playerMap.forEach((player, id) => {
    const pos = player.position;
    if (pos && positionPlayers[pos]) {
      positionPlayers[pos].push({
        id,
        points: player.points || 0,
      });
    }
  });

  // Sort by points descending
  Object.keys(positionPlayers).forEach(pos => {
    positionPlayers[pos].sort((a, b) => b.points - a.points);
  });

  // Calculate replacement baseline for each position
  const replacementBaseline: Record<string, number> = {};
  Object.keys(replacementRank).forEach(pos => {
    const rank = replacementRank[pos];
    const players = positionPlayers[pos] || [];

    logger.debug(`[Yahoo] ${pos}: ${players.length} players in map, need rank ${rank}`);

    if (players.length === 0) {
      replacementBaseline[pos] = 0;
    } else if (rank <= players.length) {
      replacementBaseline[pos] = players[rank - 1]?.points || 0;
    } else {
      // Not enough players - use the worst player we have as baseline
      replacementBaseline[pos] = players[players.length - 1]?.points || 0;
    }
  });

  logger.debug('[Yahoo] Replacement baselines (season points):', replacementBaseline);

  // Calculate PAR for a player
  const getPlayerPAR = (playerId: string): number => {
    const player = playerMap.get(playerId);
    if (!player) return 0;
    const baseline = replacementBaseline[player.position] || 0;
    const seasonPts = player.points || 0;
    return Math.max(0, seasonPts - baseline); // PAR can't be negative (replacement is free)
  };

  // ========== END PAR CALCULATION ==========

  // ========== WEEKLY DATA (matchups, weekly player points) ==========
  // Three fetch phases, each individually best-effort: a failure just leaves
  // that capability degraded to the old season-totals behavior.
  const replacementMap = new Map(Object.entries(replacementBaseline));
  // Baselines are season-to-date totals: pro-rate them over the weeks they
  // cover, not a fixed 17, or mid-season replacement level shrinks ~4x and
  // every pickup reads as pure profit (same fix as espn.ts baselineWeeks).
  const baselineWeeks = league.status === 'live'
    ? Math.min(17, Math.max(1, (league.currentWeek || 1) - 1))
    : 17;
  let weeklyPoints: Record<string, Record<number, number>> | null = null;
  // Players whose weekly fetch actually landed (requested, no errored batch).
  // Everyone else - batch failed, or never requested - falls back
  // to season totals per player.
  let weeklyCoveredKeys = new Set<string>();
  let weeksResolved = false;
  let startersByWeek = new Map<number, Map<string, Set<string>>>();
  // Step 5's points for every rostered player not in weeklyCoveredKeys, and
  // the weeks whose batches failed. Enough to score an uncovered pickup's
  // starts: he only earns points in weeks he sat on this team's roster.
  let rosterWeekPoints: Record<string, Record<number, number>> = {};
  let rosterPointsFailedWeeks = new Set<number>();

  const maxWeek = Math.min(league.currentWeek || SEASON_MAX_WEEK, SEASON_MAX_WEEK);
  if (league.status !== 'preseason' && maxWeek >= 1) {
    // 1. Game week calendar: place transactions and trades in their real
    //    week (Yahoo gives only timestamps, and the parser defaulted to 1).
    try {
      const gameKey = String(league.id).split('.')[0];
      const ranges = await getGameWeekRanges(gameKey);
      if (ranges.length > 0) {
        weeksResolved = true;
        for (const team of league.teams) {
          for (const tx of team.transactions || []) {
            tx.week = weekForTimestamp(ranges, tx.timestamp) ?? tx.week;
          }
        }
        for (const trade of league.trades || []) {
          trade.week = weekForTimestamp(ranges, trade.timestamp) ?? trade.week;
        }
      }
    } catch (e) {
      if (isRetryableFailure(e)) gameWeeksFailed = true;
    }

    // 2. Weekly matchup scores: lights up luck analysis, awards, and
    //    manager score, which all guard on league.matchups.
    let scoreboardDone = 0;
    onProgress?.({ stage: 'Fetching weekly scores', current: 0, total: maxWeek });
    const weeklyMatchups = await getWeeklyMatchups(league.id, maxWeek, () => {
      scoreboardDone++;
      onProgress?.({
        stage: 'Fetching weekly scores',
        current: scoreboardDone,
        total: maxWeek,
        detail: `Week ${scoreboardDone} of ${maxWeek}`,
      });
    }, failedScoreboardWeeks);
    if (weeklyMatchups.length > 0) {
      league.matchups = weeklyMatchups;
    }

    // 3. Weekly points for players who changed teams midseason (waiver/FA
    //    adds and traded players). That set is what real since-pickup math
    //    and Player Journey stint scoring need; fetching every drafted
    //    player would multiply the call count for little gain.
    const movedKeys = new Set<string>();
    for (const trade of league.trades || []) {
      for (const side of trade.teams) {
        for (const p of side.playersReceived) movedKeys.add(p.id);
        for (const p of side.playersSent) movedKeys.add(p.id);
      }
    }
    for (const team of league.teams) {
      for (const tx of team.transactions || []) {
        for (const p of tx.adds || []) movedKeys.add(p.id);
      }
    }

    if (weeksResolved && movedKeys.size > 0) {
      // Every moved player, uncapped: a 150 cap cut whole teams' pickups out
      // of Player Journey and Drop Regret once a 14-team league passed it by
      // week 6 (2026-10-20). The cost is smaller than the count suggests:
      // step 5 skips covered players, so the net extra calls are only for
      // moved players off every roster. yahooPacing keeps it gentle and backs
      // off further on each throttle.
      const keys = Array.from(movedKeys);
      const totalStatCalls = Math.ceil(keys.length / 25) * maxWeek;
      let statCallsDone = 0;
      onProgress?.({ stage: 'Fetching weekly player stats', current: 0, total: totalStatCalls });
      const fetched = await getWeeklyPlayerPoints(league.id, keys, maxWeek, () => {
        statCallsDone++;
        onProgress?.({
          stage: 'Fetching weekly player stats',
          current: statCallsDone,
          total: totalStatCalls,
        });
      });
      weeklyPoints = fetched.points;
      fetched.failedWeeks.forEach(w => failedStatWeeks.add(w));
      weeklyCoveredKeys = new Set(keys.filter(k => !fetched.failedKeys.has(k)));
      if (Object.keys(weeklyPoints).length > 0) {
        league.playerWeeklyPoints = weeklyPoints;
      }
    }

    // 4. Weekly lineups, so a pickup is credited only with the weeks this
    //    team actually started him (like Sleeper/ESPN). Without them, a
    //    player dropped before ever playing got every point he scored for
    //    his NEXT team (owner-reported, 2026-10-04).
    const rosters = new Map<number, Map<string, YahooRosterEntry[]>>();
    let rosterDone = 0;
    onProgress?.({ stage: 'Fetching weekly lineups', current: 0, total: maxWeek });
    startersByWeek = await getWeeklyStarters(league.id, maxWeek, () => {
      rosterDone++;
      onProgress?.({ stage: 'Fetching weekly lineups', current: rosterDone, total: maxWeek });
    }, failedRosterWeeks, rosters);

    // 5. Each lineup's points, for the lineup awards and the team cards'
    //    top scorers (Yahoo had neither). Only the league-wide stats URL
    //    scores players by league rules, and the roster call can't carry
    //    them (Yahoo drops /stats under a league's teams), so price each
    //    week's rostered players in batches, skipping the moved players
    //    step 3 already covered.
    const lineupPoints = await getRosterWeekPoints(league.id, rosters, weeklyCoveredKeys);
    lineupPoints.failedWeeks.forEach(w => failedRosterWeeks.add(w));
    rosterWeekPoints = lineupPoints.points;
    rosterPointsFailedWeeks = lineupPoints.failedWeeks;
    const pointsFor = (key: string, week: number): number =>
      lineupPoints.points[key]?.[week] ?? weeklyPoints?.[key]?.[week] ?? 0;
    const lineups = buildYahooLineups(rosters, league.rosterSlots, pointsFor, lineupPoints.failedWeeks);
    if (lineups.length > 0) league.weeklyLineups = lineups;
  }

  // Weekly data is usable per player, and only when the week calendar landed
  // too; otherwise since-pickup math would run from a wrong week. A total
  // fetch outage leaves weeklyCoveredKeys empty, so everyone falls back.
  const weeklyCovered = (playerId: string): boolean =>
    weeksResolved && weeklyCoveredKeys.has(playerId);
  const sumWeeksSince = (
    playerId: string,
    fromWeek: number,
    untilWeek = Infinity,
  ): { points: number; games: number } => {
    const weekly = weeklyPoints?.[playerId];
    let points = 0;
    let games = 0;
    if (weekly) {
      for (const [w, pts] of Object.entries(weekly)) {
        if (Number(w) >= fromWeek && Number(w) < untilWeek) {
          points += pts;
          games++;
        }
      }
    }
    return { points, games };
  };
  // Points from the weeks this team had him in its starting lineup, from the
  // pickup week on. Null when any of those weeks' lineups failed to load, so
  // the caller falls back rather than under-crediting a pickup. A player
  // without step-3 weekly points (his batch failed) is
  // scored from step 5's roster points, and is null if any of those weeks
  // failed to price.
  const sumStartsSince = (
    teamId: string,
    playerId: string,
    fromWeek: number,
  ): { points: number; games: number } | null => {
    const covered = weeklyCovered(playerId);
    let points = 0;
    let games = 0;
    for (let w = Math.max(1, fromWeek); w <= maxWeek; w++) {
      const byTeam = startersByWeek.get(w);
      if (!byTeam) return null;
      if (!covered && rosterPointsFailedWeeks.has(w)) return null;
      if (byTeam.get(teamId)?.has(playerId)) {
        const pts = covered ? weeklyPoints?.[playerId]?.[w] : rosterWeekPoints[playerId]?.[w];
        // Yahoo rolls current_week on Tuesday, before that week kicks off,
        // and its roster call already returns the lineup set for it. A start
        // there counts once he has points for it; otherwise every rostered
        // pickup read one extra scoreless game, which dragged its PAR down
        // by a replacement week (Raiders: 6 games after 5 weeks, 2026-10-13).
        if (w === maxWeek && pts === undefined) continue;
        points += pts ?? 0;
        games++;
      }
    }
    return { points, games };
  };
  // Fallback bound when lineups are missing: the week this team let him go
  // (a later drop or trade), exclusive. A player dropped in his pickup week
  // earns this team nothing.
  const ownedUntilWeek = (team: Team, tx: Transaction, playerId: string): number => {
    let until = Infinity;
    for (const other of team.transactions || []) {
      if (other.timestamp > tx.timestamp && other.drops.some(p => p.id === playerId)) {
        until = Math.min(until, other.week);
      }
    }
    for (const trade of league.trades || []) {
      if (trade.timestamp <= tx.timestamp) continue;
      const side = trade.teams.find(s => s.teamId === team.id);
      if (side?.playersSent.some(p => p.id === playerId)) until = Math.min(until, trade.week);
    }
    return until;
  };
  // ========== END WEEKLY DATA ==========

  // Update draft picks with enriched data
  for (const team of league.teams) {
    for (const pick of team.draftPicks || []) {
      const playerInfo = playerMap.get(pick.player.id);
      if (playerInfo) {
        pick.player.name = playerInfo.name;
        pick.player.position = playerInfo.position;
        pick.player.team = playerInfo.team;
        if (playerInfo.points !== undefined) {
          pick.seasonPoints = playerInfo.points;
        }
      }
    }

    // Update transactions with player stats. With weekly points and lineups
    // the points column is what this team got from him: weeks it STARTED
    // him since the pickup, as Sleeper/ESPN count. Lineups missing, it is
    // every game from the pickup until this team dropped or traded him.
    // No weekly data at all, season totals as before.
    for (const tx of team.transactions || []) {
      let txTotalPAR = 0;
      let txTotalPoints = 0;
      let txGamesStarted = 0;
      let txStartsKnown = (tx.adds || []).length > 0;

      for (const player of tx.adds || []) {
        const playerInfo = playerMap.get(player.id);
        if (playerInfo) {
          player.name = playerInfo.name;
          player.position = playerInfo.position;
          player.team = playerInfo.team;

          const seasonPoints = playerInfo.points || 0;
          player.seasonPoints = Math.round(seasonPoints * 10) / 10;

          // Lineups alone are enough to credit a pickup with his starts; the
          // games-played fallback needs his full weekly line (step 3).
          const starts = weeksResolved ? sumStartsSince(team.id, player.id, tx.week) : null;
          if (starts || weeklyCovered(player.id)) {
            const { points, games } =
              starts ?? sumWeeksSince(player.id, tx.week, ownedUntilWeek(team, tx, player.id));
            const par = calculateGamesPAR(points, playerInfo.position, games, replacementMap, baselineWeeks);
            player.pointsSincePickup = Math.round(points * 10) / 10;
            player.pointsAboveReplacement = Math.round(par * 10) / 10;
            // Lineups make this a real start count; without them it is only
            // games played, which says nothing about this team's lineup.
            player.gamesSincePickup = starts ? starts.games : undefined;
            txTotalPAR += par;
            txTotalPoints += points;
            if (starts) txGamesStarted += starts.games;
            else txStartsKnown = false;
          } else {
            const par = getPlayerPAR(player.id);
            player.pointsAboveReplacement = Math.round(par * 10) / 10;
            // Season totals standing in for since-pickup (weekly fetch
            // unavailable); the UI labels the column accordingly.
            player.pointsSincePickup = Math.round(seasonPoints * 10) / 10;
            txTotalPAR += par;
            txTotalPoints += seasonPoints;
            player.gamesSincePickup = undefined;
            txStartsKnown = false;
          }
        } else {
          txStartsKnown = false;
        }
      }

      // Transaction-level totals: PAR and raw points kept apart so the
      // PDF/team rollups don't conflate them.
      tx.totalPAR = Math.round(txTotalPAR * 10) / 10;
      tx.totalPointsGenerated = Math.round(txTotalPoints * 10) / 10;
      tx.gamesStarted = txStartsKnown ? txGamesStarted : undefined;
    }
  }

  // Also calculate PAR for trades. With weekly data the verdict covers only
  // the weeks after the trade (like Sleeper); otherwise it falls back to
  // full-season totals with the wider threshold. The basis is decided per
  // trade: mixing since-trade points on one side with season totals on the
  // other would compare apples to oranges, so one uncovered player drops the
  // whole trade to the season-totals basis.
  for (const trade of league.trades || []) {
    const tradeUseWeekly = trade.teams.every(side =>
      [...side.playersReceived, ...side.playersSent].every(p => weeklyCovered(p.id)));
    for (const tradeTeam of trade.teams) {
      let parGained = 0;
      let parLost = 0;
      let rawGained = 0;
      let rawLost = 0;

      if (tradeUseWeekly) {
        for (const p of tradeTeam.playersReceived) {
          const { points, games } = sumWeeksSince(p.id, trade.week);
          rawGained += points;
          parGained += calculateGamesPAR(
            points, playerMap.get(p.id)?.position || p.position, games, replacementMap, baselineWeeks,
          );
        }
        for (const p of tradeTeam.playersSent) {
          const { points, games } = sumWeeksSince(p.id, trade.week);
          rawLost += points;
          parLost += calculateGamesPAR(
            points, playerMap.get(p.id)?.position || p.position, games, replacementMap, baselineWeeks,
          );
        }
      } else {
        parGained = tradeTeam.playersReceived.reduce((sum, p) => sum + getPlayerPAR(p.id), 0);
        parLost = tradeTeam.playersSent.reduce((sum, p) => sum + getPlayerPAR(p.id), 0);
        rawGained = tradeTeam.playersReceived.reduce((sum, p) => sum + (playerMap.get(p.id)?.points || 0), 0);
        rawLost = tradeTeam.playersSent.reduce((sum, p) => sum + (playerMap.get(p.id)?.points || 0), 0);
      }

      tradeTeam.parGained = Math.round(parGained * 10) / 10;
      tradeTeam.parLost = Math.round(parLost * 10) / 10;
      tradeTeam.netPAR = Math.round((parGained - parLost) * 10) / 10;
      tradeTeam.pointsGained = Math.round(rawGained * 10) / 10;
      tradeTeam.pointsLost = Math.round(rawLost * 10) / 10;
      tradeTeam.netValue = Math.round((rawGained - rawLost) * 10) / 10;
    }

    const basis = tradeUseWeekly ? 'post-trade' : 'full-season';
    const { winner, winnerMargin } = decideTradeWinner(trade.teams, basis);
    trade.winner = winner;
    trade.winnerMargin = winnerMargin;
    trade.verdictBasis = basis;
  }

  // Tell the UI which number landed in pointsSincePickup, so the waiver
  // column can label itself honestly when the weekly fetch didn't happen.
  league.waiverPointsBasis =
    weeksResolved && weeklyCoveredKeys.size > 0 ? 'since-pickup' : 'season';

  // One summary for the whole pass (a warning per failed call made Sentry's
  // throttle merge unrelated events), and the user-facing gap list.
  const gaps: string[] = [];
  if (failedPlayerBatches > 0) {
    gaps.push(`player names and stats (${failedPlayerBatches} of ${batches.length} requests)`);
  }
  if (gameWeeksFailed) gaps.push('the week calendar');
  if (failedScoreboardWeeks.size > 0) gaps.push(`matchup scores for ${weekList(failedScoreboardWeeks)}`);
  if (failedStatWeeks.size > 0) gaps.push(`weekly player points for ${weekList(failedStatWeeks)}`);
  if (failedRosterWeeks.size > 0) gaps.push(`lineups for ${weekList(failedRosterWeeks)}`);
  if (gaps.length > 0) {
    league.loadIncomplete = `Yahoo throttled some requests, so this league is missing ${gaps.join('; ')}. Refresh in a minute to fill the gaps.`;
    // Expected under Yahoo throttling and already shown to the user via
    // loadIncomplete, so a breadcrumb for later errors, not an event.
    logger.notice('[Yahoo] load incomplete (throttled or failed calls)', {
      playerBatches: failedPlayerBatches,
      scoreboardWeeks: failedScoreboardWeeks.size,
      statWeeks: failedStatWeeks.size,
      rosterWeeks: failedRosterWeeks.size,
      gameWeeks: gameWeeksFailed,
    });
  } else {
    delete league.loadIncomplete;
  }
}

// --- Draft analysis: Yahoo market ADP and auction cost ---
// Game-scoped (no league needed): what players actually go for across all
// Yahoo drafts this season. Routed through the same proxy, which converts
// Yahoo's XML to JSON.

export interface YahooDraftAnalysis {
  name: string;
  pos: string;
  team: string;
  averageCost: number | null;
  averagePick: number | null;
}

function positiveNumber(value: unknown): number | null {
  const n = typeof value === 'number' ? value : parseFloat(String(value));
  return Number.isFinite(n) && n > 0 ? n : null;
}

export async function getDraftAnalysis(maxPlayers = 300): Promise<YahooDraftAnalysis[]> {
  const results: YahooDraftAnalysis[] = [];
  for (let start = 0; start < maxPlayers; start += 25) {
    // sort=AR (actual rank) keeps the pages on fantasy-relevant players;
    // the default collection order is by player id, i.e. career veterans.
    const data = await yahooFetch<any>(
      `/game/nfl/players;sort=AR;start=${start};count=25/draft_analysis`,
    );
    const node = data?.fantasy_content?.game?.players?.player;
    if (!node) break;
    const page = Array.isArray(node) ? node : [node];
    for (const player of page) {
      const analysis = player?.draft_analysis ?? {};
      const name = String(player?.name?.full ?? '');
      if (!name) continue;
      results.push({
        name,
        pos: String(player?.display_position ?? ''),
        team: String(player?.editorial_team_abbr ?? '').toUpperCase(),
        averageCost: positiveNumber(analysis.average_cost),
        averagePick: positiveNumber(analysis.average_pick),
      });
    }
    if (page.length < 25) break;
  }
  return results;
}

// --- League history (renew chain) -------------------------------------------
// Yahoo mints a new league key every season, but each league's metadata links
// back to the previous one through `renew` ("{game_id}_{league_id}", with an
// underscore). Walking that chain beats name-matching across game keys: it
// survives renames and duplicate names. Return shapes match the Sleeper/ESPN
// loaders so HistoryPage branches only on which function it calls.

// "449_123456" -> "449.l.123456"; anything else is not a usable link.
function renewToLeagueKey(renew: unknown): string | null {
  const m = /^(\d+)_(\d+)$/.exec(String(renew ?? '').trim());
  return m ? `${m[1]}.l.${m[2]}` : null;
}

// Real Yahoo guids are alphanumeric; hidden ones come back as placeholders
// like "--".
function isRealGuid(guid: string): boolean {
  return /^[A-Za-z0-9]+$/.test(guid);
}

interface HistoryTeam {
  key: string;
  ownerIds: string[]; // manager guids: the only stable identity across seasons
  name: string;
  wins: number;
  losses: number;
  ties: number;
  pointsFor: number;
  pointsAgainst: number;
  rank: number;
}

interface HistorySeason {
  leagueKey: string;
  name: string;
  season: number;
  isFinished: boolean;
  renewKey: string | null;
  startWeek: number;
  // Last regular-season week (inclusive), capped by progress for a live season.
  lastRegularWeek: number;
  teams: HistoryTeam[];
}

// One call per season: league metadata, settings, and standings with each
// team's managers. Throws on a failed fetch; callers decide whether that ends
// the walk.
const HISTORY_STORE = 'yahoo_history_v1:';
const LIVE_SEASON_MEMO_MS = 10 * 60 * 1000;
const historySeasonMemo = new Map<string, { at: number; value: Promise<HistorySeason> }>();

function readStored<T>(key: string): T | null {
  try {
    const raw = safeLocalStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeStored(key: string, value: unknown): void {
  try {
    safeLocalStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Quota or privacy mode: the in-memory memo still saves the calls.
  }
}

function fetchHistorySeason(leagueKey: string): Promise<HistorySeason> {
  const memo = historySeasonMemo.get(leagueKey);
  if (memo && Date.now() - memo.at < LIVE_SEASON_MEMO_MS) return memo.value;
  const stored = readStored<HistorySeason>(`${HISTORY_STORE}season:${leagueKey}`);
  if (stored?.isFinished) {
    const value = Promise.resolve(stored);
    historySeasonMemo.set(leagueKey, { at: Infinity, value });
    return value;
  }
  const value = fetchHistorySeasonFromYahoo(leagueKey).then(season => {
    if (season.isFinished) {
      writeStored(`${HISTORY_STORE}season:${leagueKey}`, season);
      historySeasonMemo.set(leagueKey, { at: Infinity, value });
    }
    return season;
  });
  value.catch(() => historySeasonMemo.delete(leagueKey));
  historySeasonMemo.set(leagueKey, { at: Date.now(), value });
  return value;
}

// One season's regular-season results, reduced to what rivalries need.
// `final` is false for a game still being played (Yahoo status other than
// postevent), which must not count as a win or loss yet.
interface SlimMatchup {
  week: number;
  a: string;
  ap: number;
  b: string;
  bp: number;
  final: boolean;
}

const scoreboardMemo = new Map<string, { at: number; value: Promise<{ matchups: SlimMatchup[]; failedWeeks: number }> }>();

// Every regular-season scoreboard for a season, fetched once and shared by
// every team's rivalry view (picking another team costs no calls). Finished
// seasons with no failed weeks persist to localStorage.
function seasonMatchups(season: HistorySeason): Promise<{ matchups: SlimMatchup[]; failedWeeks: number }> {
  const memo = scoreboardMemo.get(season.leagueKey);
  if (memo && Date.now() - memo.at < LIVE_SEASON_MEMO_MS) return memo.value;
  const storeKey = `${HISTORY_STORE}matchups:${season.leagueKey}`;
  const stored = season.isFinished ? readStored<SlimMatchup[]>(storeKey) : null;
  if (stored) {
    const value = Promise.resolve({ matchups: stored, failedWeeks: 0 });
    scoreboardMemo.set(season.leagueKey, { at: Infinity, value });
    return value;
  }
  const value = (async () => {
    const weeks = Array.from(
      { length: Math.max(0, season.lastRegularWeek - season.startWeek + 1) },
      (_, i) => season.startWeek + i,
    );
    let failedWeeks = 0;
    const matchups: SlimMatchup[] = [];
    const fetched = await runBatched(weeks.map(week => async () => {
      try {
        return { week, data: await yahooFetch<any>(`/league/${season.leagueKey}/scoreboard;week=${week}`) };
      } catch (e) {
        if (isRetryableFailure(e)) failedWeeks++;
        return { week, data: null as any };
      }
    }));
    for (const { week, data } of fetched) {
      const node = data?.fantasy_content?.league?.scoreboard?.matchups?.matchup;
      if (!node) continue;
      for (const m of Array.isArray(node) ? node : [node]) {
        // Playoff and consolation games aren't rivalry games in the H2H
        // sense and skew the totals (same rule as the other platforms).
        if (String(m.is_playoffs) === '1' || String(m.is_consolation) === '1') continue;
        const pair = Array.isArray(m.teams?.team) ? m.teams.team : [m.teams?.team];
        if (pair.length !== 2 || !pair[0]?.team_key || !pair[1]?.team_key) continue;
        matchups.push({
          week,
          a: String(pair[0].team_key),
          ap: parseFloat(pair[0].team_points?.total ?? '0') || 0,
          b: String(pair[1].team_key),
          bp: parseFloat(pair[1].team_points?.total ?? '0') || 0,
          // No status field (older payloads): trust a finished season.
          final: m.status != null ? String(m.status) === 'postevent' : season.isFinished,
        });
      }
    }
    if (season.isFinished && failedWeeks === 0) writeStored(storeKey, matchups);
    return { matchups, failedWeeks };
  })();
  value.catch(() => scoreboardMemo.delete(season.leagueKey));
  scoreboardMemo.set(season.leagueKey, { at: season.isFinished ? Infinity : Date.now(), value });
  return value;
}

// Test hook: drop the history memos and the persisted finished seasons.
export function clearYahooHistoryCache(): void {
  historySeasonMemo.clear();
  scoreboardMemo.clear();
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key?.startsWith(HISTORY_STORE)) localStorage.removeItem(key);
    }
  } catch {
    // Storage unavailable: nothing persisted to clear.
  }
}

async function fetchHistorySeasonFromYahoo(leagueKey: string): Promise<HistorySeason> {
  const data = await yahooFetch<any>(`/league/${leagueKey};out=settings,standings`);
  const info = data?.fantasy_content?.league;
  if (!info) throw new Error('Yahoo history: league data missing');

  const standingsNode = info.standings?.teams?.team ?? info.teams?.team ?? [];
  const list: any[] = Array.isArray(standingsNode) ? standingsNode : [standingsNode];
  const teams: HistoryTeam[] = list
    .filter(t => t?.team_key)
    .map((t, index) => {
      const st = t.team_standings || {};
      const out = st.outcome_totals || {};
      const managers = t.managers?.manager;
      const mgrList: any[] = Array.isArray(managers) ? managers : managers ? [managers] : [];
      const rank = parseInt(st.rank);
      const guids = mgrList.map(m => String(m?.guid ?? '')).filter(isRealGuid);
      return {
        key: String(t.team_key),
        // Yahoo hides other managers' guids behind a placeholder ("--"), and
        // taking that at face value merged every manager into one. A real
        // guid is the best identity; otherwise the team slot (team_id), which
        // a renewed Yahoo league carries over with its manager.
        ownerIds: guids.length > 0 ? guids : t.team_id != null ? [`team:${t.team_id}`] : [],
        name: String(t.name ?? t.team_key),
        wins: parseInt(out.wins) || 0,
        losses: parseInt(out.losses) || 0,
        ties: parseInt(out.ties) || 0,
        pointsFor: parseFloat(st.points_for) || 0,
        pointsAgainst: parseFloat(st.points_against) || 0,
        rank: Number.isFinite(rank) && rank > 0 ? rank : index + 1,
      };
    });

  const isFinished = String(info.is_finished) === '1';
  const settings = info.settings ?? {};
  const playoffStart = String(settings.uses_playoff) === '1' ? parseInt(settings.playoff_start_week) : NaN;
  const endWeek = parseInt(info.end_week);
  const currentWeek = parseInt(info.current_week);
  let lastRegularWeek = Number.isFinite(playoffStart) && playoffStart > 1
    ? playoffStart - 1
    : Number.isFinite(endWeek) ? endWeek : 17;
  lastRegularWeek = Math.min(lastRegularWeek, SEASON_MAX_WEEK);
  // A live season has nothing to read past its current week.
  if (!isFinished && Number.isFinite(currentWeek) && currentWeek >= 1) {
    lastRegularWeek = Math.min(lastRegularWeek, currentWeek);
  }

  return {
    leagueKey,
    name: String(info.name ?? ''),
    season: parseInt(info.season),
    isFinished,
    renewKey: renewToLeagueKey(info.renew),
    startWeek: Number.isFinite(parseInt(info.start_week)) ? Math.max(1, parseInt(info.start_week)) : 1,
    lastRegularWeek,
    teams,
  };
}

// Previous season's key when the chain link is missing: the name match the
// season dropdown uses (one call). Null when the year has no game key, the
// name is absent, or the match is ambiguous.
async function priorSeasonByName(name: string, season: number): Promise<string | null> {
  if (!name || !Number.isFinite(season) || !NFL_GAME_KEYS[season - 1]) return null;
  try {
    const matches = (await getUserLeagues(season - 1)).filter(l => l.name === name);
    return matches.length === 1 ? matches[0].id : null;
  } catch (err) {
    logger.debug('[Yahoo History] name fallback failed:', err);
    return null;
  }
}

async function nextHistoryKey(season: HistorySeason): Promise<string | null> {
  return season.renewKey ?? (await priorSeasonByName(season.name, season.season));
}

export async function loadLeagueHistory(leagueKey: string, maxSeasons: number = 5): Promise<SeasonSummary[]> {
  const history: SeasonSummary[] = [];
  let currentKey: string | null = leagueKey;
  const seen = new Set<string>();

  while (currentKey && history.length < maxSeasons && !seen.has(currentKey)) {
    seen.add(currentKey);
    let season: HistorySeason;
    try {
      season = await fetchHistorySeason(currentKey);
    } catch (err) {
      // An old season can be sparse or gone; that ends the walk, but the
      // seasons already collected still show.
      logger.warn(`[Yahoo History] Could not load season ${currentKey}:`, err);
      break;
    }

    // Yahoo's final standings rank already reflects the playoffs once the
    // season is over, so rank 1 is the champion. An in-progress season
    // crowns nobody.
    const champion = season.isFinished ? season.teams.find(t => t.rank === 1) : undefined;
    const teams = [...season.teams]
      .sort((a, b) => a.rank - b.rank)
      .map((t, index) => ({
        id: t.key,
        ownerId: t.ownerIds[0],
        name: t.name,
        wins: t.wins,
        losses: t.losses,
        ties: t.ties,
        pointsFor: t.pointsFor,
        pointsAgainst: t.pointsAgainst,
        standing: index + 1,
      }));

    history.push({
      season: season.season,
      leagueId: season.leagueKey,
      leagueName: season.name,
      championTeamId: champion?.key,
      isComplete: season.isFinished,
      teams,
    });

    // Don't look up a season we won't read: the name fallback costs a call.
    currentKey = history.length < maxSeasons ? await nextHistoryKey(season) : null;
  }

  return history;
}

export async function loadHeadToHeadRecords(
  leagueKey: string,
  teamId: string,
  maxSeasons: number = 5,
): Promise<{ records: Map<string, HeadToHeadRecord>; teamName: string }> {
  const records = new Map<string, HeadToHeadRecord>();
  let teamName = '';
  let currentKey: string | null = leagueKey;
  let ourOwnerIds: string[] | null = null;
  let seasonsSeen = 0;
  let failedWeeks = 0;
  const seen = new Set<string>();

  while (currentKey && seasonsSeen < maxSeasons && !seen.has(currentKey)) {
    seen.add(currentKey);
    let season: HistorySeason;
    try {
      season = await fetchHistorySeason(currentKey);
    } catch (err) {
      logger.warn(`[Yahoo H2H] Could not load season ${currentKey}:`, err);
      break;
    }

    // The selected team is a current-season key; in earlier seasons the same
    // HUMAN is found by manager guid (team keys renumber between seasons).
    let ours: HistoryTeam | undefined;
    if (seasonsSeen === 0) {
      ours = season.teams.find(t => t.key === teamId);
      if (ours) {
        ourOwnerIds = ours.ownerIds;
        teamName = ours.name;
      }
    } else if (ourOwnerIds?.length) {
      ours = season.teams.find(t => t.ownerIds.some(id => ourOwnerIds!.includes(id)));
    }

    if (ours) {
      const ourKey = ours.key;
      const byKey = new Map(season.teams.map(t => [t.key, t]));
      const result = await seasonMatchups(season);
      failedWeeks += result.failedWeeks;

      for (const m of result.matchups) {
        {
          // A game still being played isn't a result yet.
          if (!m.final) continue;
          if (m.a !== ourKey && m.b !== ourKey) continue;
          const week = m.week;
          const theirKey = m.a === ourKey ? m.b : m.a;
          const ourScore = m.a === ourKey ? m.ap : m.bp;
          const oppScore = m.a === ourKey ? m.bp : m.ap;
          // A 0-0 "matchup" is an unplayed week, not a tie.
          if (ourScore === 0 && oppScore === 0) continue;

          const opp = byKey.get(theirKey);
          const opponentId = opp?.ownerIds[0] ?? theirKey;
          let record = records.get(opponentId);
          if (!record) {
            record = {
              opponentId,
              // Seasons walk newest first, so the first name seen is the latest.
              opponentName: opp?.name ?? opponentId,
              wins: 0, losses: 0, ties: 0, pointsFor: 0, pointsAgainst: 0, matchups: [],
            };
            records.set(opponentId, record);
          }
          const won = ourScore > oppScore;
          if (won) record.wins++;
          else if (ourScore === oppScore) record.ties++;
          else record.losses++;
          record.pointsFor += ourScore;
          record.pointsAgainst += oppScore;
          record.matchups.push({ season: season.season, week, teamScore: ourScore, opponentScore: oppScore, won });
        }
      }
    }

    seasonsSeen++;
    currentKey = seasonsSeen < maxSeasons ? await nextHistoryKey(season) : null;
  }

  if (failedWeeks > 0) {
    // One summary, not a warning per week.
    logger.warn('[Yahoo H2H] some scoreboard weeks failed; records may be short', { failedWeeks });
  }

  // Most recent first, matching the other loaders: the rivalry card shows the
  // top of this list as "Recent Matchups".
  for (const record of records.values()) {
    record.matchups.sort((a, b) => b.season - a.season || b.week - a.week);
  }

  return { records, teamName };
}
