import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import type { League } from '@/types';
import { bestLineupPoints } from '@/utils/lineups';
import {
  NFL_GAME_KEYS,
  addInProgressWeek,
  loadLeague,
  enrichPlayersWithStats,
  parseRosterSettings,
  buildYahooLineups,
  type YahooRosterEntry,
  getUserLeagues,
  getAvailableSeasons,
  loadLeagueHistory,
  loadHeadToHeadRecords,
  getAccessToken,
  getRefreshToken,
  isAuthenticated,
  yahooPosition,
  clearYahooHistoryCache,
  getAuthUrl,
  validateOAuthState,
} from './yahoo';

describe('NFL_GAME_KEYS', () => {
  it('covers last season so the year dropdown can reach it', () => {
    // The current season resolves via the 'nfl' alias, but every past season
    // needs an explicit key. Missing currentYear - 1 silently hides the
    // just-completed season (the one users most want to load).
    const lastSeason = new Date().getFullYear() - 1;
    expect(NFL_GAME_KEYS[lastSeason], `add the ${lastSeason} game key to NFL_GAME_KEYS`).toBeTruthy();
  });

  it('has a contiguous run of seasons back to 2015', () => {
    const lastSeason = new Date().getFullYear() - 1;
    for (let year = 2015; year <= lastSeason; year++) {
      expect(NFL_GAME_KEYS[year], `missing game key for ${year}`).toBeTruthy();
    }
  });
});

describe('yahooPosition', () => {
  it('keeps one position for multi-eligible players', () => {
    expect(yahooPosition({ display_position: 'WR,TE' })).toBe('WR');
    expect(yahooPosition({ display_position: 'RB' })).toBe('RB');
    expect(yahooPosition({ primary_position: 'QB' })).toBe('QB');
    expect(yahooPosition(undefined)).toBe('');
  });
});

describe('parseRosterSettings', () => {
  const rosterSettings = (positions: Array<{ position: string; count: string }>) => ({
    roster_positions: { roster_position: positions },
  });

  it('counts a W/T (WR/TE) flex slot as FLEX', () => {
    const slots = parseRosterSettings(rosterSettings([
      { position: 'QB', count: '1' },
      { position: 'WR', count: '2' },
      { position: 'W/T', count: '1' },
      { position: 'BN', count: '5' },
    ]));
    expect(slots.FLEX).toBe(1);
  });

  it('respects a real no-kicker / no-defense league instead of forcing K and DST', () => {
    // Modern Yahoo leagues can drop K and DST entirely. The old code forced
    // K=1/DST=1 whenever they parsed as 0, inventing a phantom slot the user
    // then saw in the depth chart and had to fill in the Draft Room.
    const slots = parseRosterSettings(rosterSettings([
      { position: 'QB', count: '1' },
      { position: 'RB', count: '2' },
      { position: 'WR', count: '3' },
      { position: 'TE', count: '1' },
      { position: 'W/R/T', count: '2' },
      { position: 'BN', count: '5' },
    ]));
    expect(slots.K).toBe(0);
    expect(slots.DST).toBe(0);
    expect(slots.WR).toBe(3);
    expect(slots.FLEX).toBe(2);
    expect(slots.BENCH).toBe(5);
  });

  it('keeps K and DST when the league actually rosters them', () => {
    const slots = parseRosterSettings(rosterSettings([
      { position: 'QB', count: '1' },
      { position: 'K', count: '1' },
      { position: 'DEF', count: '1' },
      { position: 'BN', count: '6' },
    ]));
    expect(slots.K).toBe(1);
    expect(slots.DST).toBe(1);
  });

  it('falls back to a standard lineup when nothing parses', () => {
    // An empty / unrecognized settings blob should still yield a usable
    // standard roster rather than an all-zero one.
    const slots = parseRosterSettings(rosterSettings([]));
    expect(slots).toMatchObject({ QB: 1, RB: 2, WR: 2, TE: 1, K: 1, DST: 1, BENCH: 6, IR: 1 });
  });

  it('flags superflex from a Q/W/R/T slot', () => {
    const slots = parseRosterSettings(rosterSettings([
      { position: 'QB', count: '1' },
      { position: 'Q/W/R/T', count: '1' },
      { position: 'BN', count: '5' },
    ]));
    expect(slots.SUPERFLEX).toBe(1);
    expect(slots.hasSuperflex).toBe(true);
  });

  it('flags IDP positions without counting them into modeled slots', () => {
    const slots = parseRosterSettings(rosterSettings([
      { position: 'QB', count: '1' },
      { position: 'WR', count: '3' },
      { position: 'DL', count: '2' },
      { position: 'LB', count: '2' },
      { position: 'DB', count: '1' },
      { position: 'BN', count: '5' },
    ]));
    expect(slots.hasIDP).toBe(true);
    // Offense parsed normally — IDP must not trigger the synthetic fallback
    // (which would force WR back to 2) nor leak into any modeled slot.
    expect(slots.WR).toBe(3);
    expect(slots.QB).toBe(1);
    expect(slots.RB).toBe(0);
  });

  it('leaves hasIDP false for offense-only leagues', () => {
    const slots = parseRosterSettings(rosterSettings([
      { position: 'QB', count: '1' },
      { position: 'BN', count: '5' },
    ]));
    expect(slots.hasIDP).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// loadLeague fixture tests. Yahoo data flows through the Vercel proxy
// (/api/yahoo-api?endpoint=...), which converts Yahoo's XML to JSON; the
// fixtures below mirror that converted shape. A 2-team half-PPR superflex
// auction league from a past season (2025), finished.
// ---------------------------------------------------------------------------

const LEAGUE_KEY = '461.l.777';
const TEAM_1 = '461.l.777.t.1';
const TEAM_2 = '461.l.777.t.2';

const leagueBody = {
  fantasy_content: {
    league: {
      league_key: LEAGUE_KEY,
      name: 'Yahoo Test League',
      season: '2025',
      current_week: '16',
      is_finished: 1,
      draft_status: 'postdraft',
      settings: {
        // Real Yahoo shape: draft_type means live/self/offline; the auction
        // signal is is_auction_draft.
        draft_type: 'live',
        is_auction_draft: '1',
        roster_positions: {
          roster_position: [
            { position: 'QB', count: '1' },
            { position: 'RB', count: '2' },
            { position: 'WR', count: '2' },
            { position: 'TE', count: '1' },
            { position: 'W/R/T', count: '1' },
            { position: 'Q/W/R/T', count: '1' },
            { position: 'K', count: '1' },
            { position: 'DEF', count: '1' },
            { position: 'BN', count: '5' },
          ],
        },
        // Proxy reality (review, 2026-08-31): Yahoo wraps modifiers in a
        // <stats> collection, and the XML parser coerces numeric tag values,
        // so stat_id arrives as a NUMBER. An earlier fixture used the
        // unwrapped, string-id shape — exactly the shape the buggy detection
        // expected — so the tests confirmed the bug.
        stat_modifiers: {
          stats: {
            stat: [
              { stat_id: 11, value: 0.5 }, // receptions: half PPR
              { stat_id: 4, value: 0.04 },
            ],
          },
        },
      },
      teams: {
        team: [
          {
            team_key: TEAM_1,
            name: 'Krool Runnings',
            is_owned_by_current_login: 1,
            managers: { manager: { nickname: 'Krool' } },
            team_standings: {
              outcome_totals: { wins: '9', losses: '5', ties: '0' },
              points_for: '1500.5',
              points_against: '1400.2',
            },
          },
          {
            team_key: TEAM_2,
            name: 'Gridiron Gang',
            managers: { manager: { nickname: 'Rival' } },
            team_standings: {
              outcome_totals: { wins: '5', losses: '9', ties: '0' },
              points_for: '1380.1',
              points_against: '1455.7',
            },
          },
        ],
      },
    },
  },
};

const draftResultsBody = {
  fantasy_content: {
    league: {
      draft_results: {
        draft_result: [
          { pick: '1', round: '1', team_key: TEAM_1, player_key: '461.p.100', cost: '55' },
          { pick: '2', round: '1', team_key: TEAM_2, player_key: '461.p.101', cost: '48' },
          { pick: '3', round: '2', team_key: TEAM_2, player_key: '461.p.102', cost: '30' },
          // cost 0 arrives as a NUMBER through the real proxy (it parses tag
          // values); a zero cost is never an auction price.
          { pick: '4', round: '2', team_key: TEAM_1, player_key: '461.p.103', cost: 0 },
        ],
      },
    },
  },
};

const transactionsBody = {
  fantasy_content: {
    league: {
      transactions: {
        transaction: [
          {
            transaction_key: '461.l.777.tr.20',
            type: 'trade',
            status: 'successful',
            // 2025-10-24: week 8 of the fixture game-week calendar
            timestamp: '1761264000',
            players: {
              player: [
                {
                  player_key: '461.p.102',
                  name: { full: 'Bijan Robinson' },
                  display_position: 'RB',
                  editorial_team_abbr: 'Atl',
                  transaction_data: { type: 'trade', source_team_key: TEAM_2, destination_team_key: TEAM_1 },
                },
                {
                  player_key: '461.p.103',
                  name: { full: 'Saquon Barkley' },
                  display_position: 'RB',
                  editorial_team_abbr: 'Phi',
                  transaction_data: { type: 'trade', source_team_key: TEAM_1, destination_team_key: TEAM_2 },
                },
              ],
            },
          },
          {
            transaction_key: '461.l.777.tr.10',
            type: 'add/drop',
            status: 'successful',
            // 2025-10-10: week 6 of the fixture game-week calendar
            timestamp: '1760054400',
            faab_bid: '12',
            players: {
              player: [
                {
                  player_key: '461.p.200',
                  name: { full: 'Puka Nacua' },
                  display_position: 'WR',
                  editorial_team_abbr: 'LAR',
                  transaction_data: { type: 'add', destination_team_key: TEAM_1 },
                },
                {
                  player_key: '461.p.201',
                  name: { full: 'Zay Jones' },
                  display_position: 'WR',
                  editorial_team_abbr: 'Jax',
                  transaction_data: { type: 'drop', source_team_key: TEAM_1 },
                },
              ],
            },
          },
        ],
      },
    },
  },
};

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => body,
  } as Response;
}

function routeYahoo(url: string): unknown {
  const match = url.match(/\/api\/yahoo-api\?endpoint=([^&]+)/);
  if (!match) throw new Error(`Unexpected Yahoo URL in test: ${url}`);
  const endpoint = decodeURIComponent(match[1]);

  if (endpoint === `/league/${LEAGUE_KEY};out=settings,standings,teams`) return leagueBody;
  if (endpoint === `/league/${LEAGUE_KEY}/draftresults`) return draftResultsBody;
  if (endpoint === `/league/${LEAGUE_KEY}/transactions`) return transactionsBody;
  throw new Error(`Unexpected Yahoo endpoint in test: ${endpoint}`);
}

describe('yahoo loadLeague', () => {
  let league: League;

  beforeAll(async () => {
    // A valid, unexpired access token so yahooFetch skips the refresh flow.
    localStorage.setItem('yahoo_access_token', 'test-token');
    localStorage.setItem('yahoo_token_expiry', String(Date.now() + 60 * 60 * 1000));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
      jsonResponse(routeYahoo(String(input)))
    ));
    league = await loadLeague(LEAGUE_KEY);
  });

  afterAll(() => {
    vi.unstubAllGlobals();
    localStorage.removeItem('yahoo_access_token');
    localStorage.removeItem('yahoo_token_expiry');
  });

  it('returns core league metadata', () => {
    expect(league.platform).toBe('yahoo');
    expect(league.id).toBe(LEAGUE_KEY);
    expect(league.name).toBe('Yahoo Test League');
    expect(league.season).toBe(2025);
    expect(league.totalTeams).toBe(2);
    expect(league.draftType).toBe('auction');
    expect(league.currentWeek).toBe(16);
    expect(league.isLoaded).toBe(true);
  });

  it('detects half-PPR scoring from stat_id 21', () => {
    expect(league.scoringType).toBe('half_ppr');
  });

  it('parses roster slots and flags superflex (Q/W/R/T)', () => {
    expect(league.hasSuperflex).toBe(true);
    expect(league.rosterSlots).toMatchObject({
      QB: 1, RB: 2, WR: 2, TE: 1, FLEX: 1, SUPERFLEX: 1, K: 1, DST: 1,
    });
  });

  it('derives final status for a finished past season', () => {
    expect(league.status).toBe('final');
  });

  it('converts teams with standings and manager names', () => {
    expect(league.teams).toHaveLength(2);
    const team1 = league.teams.find(t => t.id === TEAM_1)!;
    expect(team1.name).toBe('Krool Runnings');
    expect(team1.ownerName).toBe('Krool');
    expect(team1.wins).toBe(9);
    expect(team1.losses).toBe(5);
    expect(team1.ties).toBe(0);
    expect(team1.pointsFor).toBeCloseTo(1500.5);
    expect(team1.pointsAgainst).toBeCloseTo(1400.2);
  });

  it('flags the logged-in manager team as mine via is_owned_by_current_login', () => {
    expect(league.teams.find(t => t.id === TEAM_1)!.isMyTeam).toBe(true);
    expect(league.teams.find(t => t.id === TEAM_2)!.isMyTeam).toBeUndefined();
  });

  it('attaches draft picks with auction costs to teams', () => {
    const team1 = league.teams.find(t => t.id === TEAM_1)!;
    expect(team1.draftPicks).toHaveLength(2);
    const first = team1.draftPicks!.find(p => p.pickNumber === 1)!;
    expect(first.round).toBe(1);
    expect(first.auctionValue).toBe(55);
    expect(first.player.id).toBe('461.p.100');
    expect(first.teamName).toBe('Krool Runnings');
    // Numeric cost 0 on pick 4: auctionValue stays undefined
    const noCost = team1.draftPicks!.find(p => p.pickNumber === 4)!;
    expect(noCost.auctionValue).toBeUndefined();
  });

  it('infers the auction budget from the biggest per-team draft spend', () => {
    // TEAM_2 spent 48 + 30 = 78, more than TEAM_1's 55.
    expect(league.auctionBudget).toBe(78);
  });

  it('converts the FAAB add/drop into a waiver transaction', () => {
    const team1 = league.teams.find(t => t.id === TEAM_1)!;
    expect(team1.transactions).toHaveLength(1);
    const tx = team1.transactions![0];
    expect(tx.type).toBe('waiver');
    expect(tx.waiverBudgetSpent).toBe(12);
    expect(tx.timestamp).toBe(1760054400000);
    expect(tx.adds.map(p => p.name)).toEqual(['Puka Nacua']);
    expect(tx.drops.map(p => p.name)).toEqual(['Zay Jones']);
  });

  it('converts trades with both sides and attaches them to teams', () => {
    expect(league.trades).toHaveLength(1);
    const trade = league.trades![0];
    expect(trade.status).toBe('completed');
    expect(trade.teams).toHaveLength(2);

    const side1 = trade.teams.find(t => t.teamId === TEAM_1)!;
    expect(side1.teamName).toBe('Krool Runnings');
    expect(side1.playersReceived.map(p => p.name)).toEqual(['Bijan Robinson']);
    expect(side1.playersSent.map(p => p.name)).toEqual(['Saquon Barkley']);

    const side2 = trade.teams.find(t => t.teamId === TEAM_2)!;
    expect(side2.playersReceived.map(p => p.name)).toEqual(['Saquon Barkley']);
    expect(side2.playersSent.map(p => p.name)).toEqual(['Bijan Robinson']);

    expect(league.teams.find(t => t.id === TEAM_1)!.trades).toHaveLength(1);
    expect(league.teams.find(t => t.id === TEAM_2)!.trades).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// enrichPlayersWithStats: weekly data via the stats sub-resource. The fixture
// league runs 16 weeks (current_week=16, finished); weeks 15-16 are playoffs.
// ---------------------------------------------------------------------------

// Week k of the fixture calendar runs Sep 4 2025 + (k-1)*7d through +6d.
const gameWeeksBody = {
  fantasy_content: {
    game: {
      game_weeks: {
        game_week: Array.from({ length: 16 }, (_, i) => {
          const fmt = (d: Date) => d.toISOString().slice(0, 10);
          return {
            week: String(i + 1),
            start: fmt(new Date(Date.UTC(2025, 8, 4 + i * 7))),
            end: fmt(new Date(Date.UTC(2025, 8, 4 + i * 7 + 6))),
          };
        }),
      },
    },
  },
};

// One matchup per week; week 14 unplayed (0-0), weeks 15-16 playoffs.
function scoreboardBody(week: number) {
  const playoffs = week >= 15;
  const unplayed = week === 14;
  return {
    fantasy_content: {
      league: {
        scoreboard: {
          matchups: {
            matchup: [
              {
                is_playoffs: playoffs ? '1' : '0',
                is_consolation: '0',
                teams: {
                  team: [
                    { team_key: TEAM_1, team_points: { coverage_type: 'week', week: String(week), total: String(unplayed ? 0 : 100 + week) } },
                    { team_key: TEAM_2, team_points: { coverage_type: 'week', week: String(week), total: String(unplayed ? 0 : 90 + week) } },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  };
}

const PLAYER_INFO: Record<string, { name: string; pos: string; nfl: string; pts: number }> = {
  '461.p.100': { name: 'Josh Allen', pos: 'QB', nfl: 'Buf', pts: 350 },
  '461.p.101': { name: 'Christian McCaffrey', pos: 'RB', nfl: 'SF', pts: 280 },
  '461.p.102': { name: 'Bijan Robinson', pos: 'RB', nfl: 'Atl', pts: 250 },
  '461.p.103': { name: 'Saquon Barkley', pos: 'RB', nfl: 'Phi', pts: 240 },
  '461.p.200': { name: 'Puka Nacua', pos: 'WR', nfl: 'LAR', pts: 180 },
};

function playerInfoBody(keys: string[]) {
  return {
    fantasy_content: {
      league: {
        players: {
          player: keys.map(k => ({
            player_key: k,
            name: { full: PLAYER_INFO[k]?.name ?? 'Unknown' },
            display_position: PLAYER_INFO[k]?.pos ?? '',
            editorial_team_abbr: PLAYER_INFO[k]?.nfl ?? '',
            player_points: { coverage_type: 'season', total: String(PLAYER_INFO[k]?.pts ?? 0) },
          })),
        },
      },
    },
  };
}

// Weekly league-scored points for the players who moved midseason. Puka was
// picked up in week 6; the Bijan/Saquon trade landed in week 8.
const WEEKLY_POINTS: Record<string, Record<number, number>> = {
  '461.p.200': { 5: 10, 6: 12, 7: 8, 8: 20 },
  '461.p.102': { 8: 15, 9: 25 },
  '461.p.103': { 8: 5, 9: 10 },
};

function weeklyStatsBody(keys: string[], week: number) {
  return {
    fantasy_content: {
      league: {
        players: {
          player: keys.map(k => ({
            player_key: k,
            player_points: { coverage_type: 'week', week: String(week), total: String(WEEKLY_POINTS[k]?.[week] ?? 0) },
          })),
        },
      },
    },
  };
}

function routeYahooEnrich(url: string): unknown {
  const match = url.match(/\/api\/yahoo-api\?endpoint=([^&]+)/);
  if (!match) throw new Error(`Unexpected Yahoo URL in test: ${url}`);
  const endpoint = decodeURIComponent(match[1]);

  if (endpoint === `/league/${LEAGUE_KEY};out=settings,standings,teams`) return leagueBody;
  if (endpoint === `/league/${LEAGUE_KEY}/draftresults`) return draftResultsBody;
  if (endpoint === `/league/${LEAGUE_KEY}/transactions`) return transactionsBody;
  if (endpoint === '/game/461/game_weeks') return gameWeeksBody;

  const sb = endpoint.match(new RegExp(`^/league/${LEAGUE_KEY}/scoreboard;week=(\\d+)$`));
  if (sb) return scoreboardBody(parseInt(sb[1]));

  const wk = endpoint.match(new RegExp(`^/league/${LEAGUE_KEY}/players;player_keys=([^/]+)/stats;type=week;week=(\\d+)$`));
  if (wk) return weeklyStatsBody(wk[1].split(','), parseInt(wk[2]));

  const info = endpoint.match(new RegExp(`^/league/${LEAGUE_KEY}/players;player_keys=([^;]+);out=stats$`));
  if (info) return playerInfoBody(info[1].split(','));

  throw new Error(`Unexpected Yahoo endpoint in test: ${endpoint}`);
}

describe('yahoo enrichPlayersWithStats (no player_points)', () => {
  afterAll(() => {
    vi.unstubAllGlobals();
    localStorage.removeItem('yahoo_access_token');
    localStorage.removeItem('yahoo_token_expiry');
  });

  it('never reads stat 0 (Games Played) as fantasy points', async () => {
    localStorage.setItem('yahoo_access_token', 'test-token');
    localStorage.setItem('yahoo_token_expiry', String(Date.now() + 60 * 60 * 1000));
    // Puka's season body carries stats but no player_points; stat 0 is his
    // 9 games played, which the old fallback took as his season total.
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const body = routeYahooEnrich(String(input)) as any;
      const players = body?.fantasy_content?.league?.players?.player;
      if (Array.isArray(players) && players.some((p: any) => p.player_points?.coverage_type === 'season')) {
        for (const p of players) {
          if (p.player_key !== '461.p.200') continue;
          delete p.player_points;
          p.player_stats = { stats: { stat: [{ stat_id: 0, value: 9 }, { stat_id: 11, value: 60 }] } };
        }
      }
      return jsonResponse(body);
    }));
    const league = await loadLeague(LEAGUE_KEY);
    await enrichPlayersWithStats(league);
    const puka = league.teams.find(t => t.id === TEAM_1)!.transactions![0].adds[0];
    expect(puka.name).toBe('Puka Nacua');
    expect(puka.seasonPoints).not.toBe(9);
  });
});

describe('yahoo enrichPlayersWithStats (a pick with no player)', () => {
  afterAll(() => {
    vi.unstubAllGlobals();
    localStorage.removeItem('yahoo_access_token');
    localStorage.removeItem('yahoo_token_expiry');
  });

  it('drops the blank pick, so the players batched with it keep their points', async () => {
    localStorage.setItem('yahoo_access_token', 'test-token');
    localStorage.setItem('yahoo_token_expiry', String(Date.now() + 60 * 60 * 1000));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const body = structuredClone(routeYahooEnrich(String(input))) as any;
      const results = body?.fantasy_content?.league?.draft_results?.draft_result;
      if (Array.isArray(results)) {
        results.push({ pick: '98', round: '15', team_key: TEAM_1 });
        results.push({ pick: '99', round: '15', team_key: TEAM_2, player_key: '' });
      }
      // Yahoo refuses the whole list over one blank key
      const keys = decodeURIComponent(String(input)).match(/player_keys=([^;/]*)/)?.[1];
      if (keys !== undefined && keys.split(',').some(k => !/^\d+\.p\.\d+$/.test(k))) {
        return new Response('Empty player id provided', { status: 400 });
      }
      return jsonResponse(body);
    }));
    const league = await loadLeague(LEAGUE_KEY);
    await enrichPlayersWithStats(league);
    const picks = league.teams.flatMap(t => t.draftPicks ?? []);
    expect(picks.length).toBeGreaterThan(0);
    expect(picks.every(p => p.player.id)).toBe(true);
    expect(picks.find(p => p.player.id === '461.p.100')).toMatchObject({
      player: { name: 'Josh Allen' },
      seasonPoints: 350,
    });
  });
});

describe('yahoo enrichPlayersWithStats (weekly data)', () => {
  let league: League;

  beforeAll(async () => {
    localStorage.setItem('yahoo_access_token', 'test-token');
    localStorage.setItem('yahoo_token_expiry', String(Date.now() + 60 * 60 * 1000));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
      jsonResponse(routeYahooEnrich(String(input)))
    ));
    league = await loadLeague(LEAGUE_KEY);
    await enrichPlayersWithStats(league);
  });

  afterAll(() => {
    vi.unstubAllGlobals();
    localStorage.removeItem('yahoo_access_token');
    localStorage.removeItem('yahoo_token_expiry');
  });

  it('builds weekly matchups from the scoreboard, regular season only', () => {
    // 16 weeks minus the unplayed week 14 and the two playoff weeks
    expect(league.matchups).toHaveLength(13);
    const week1 = league.matchups!.find(m => m.week === 1)!;
    expect(week1).toMatchObject({
      team1Id: TEAM_1, team1Points: 101, team2Id: TEAM_2, team2Points: 91,
    });
    expect(league.matchups!.some(m => m.week >= 14)).toBe(false);
  });

  it('places transactions and trades in their real week via game_weeks', () => {
    const tx = league.teams.find(t => t.id === TEAM_1)!.transactions![0];
    expect(tx.week).toBe(6);
    expect(league.trades![0].week).toBe(8);
  });

  it('exposes weekly points for moved players on the league', () => {
    expect(league.playerWeeklyPoints?.['461.p.200']?.[6]).toBe(12);
    expect(league.playerWeeklyPoints?.['461.p.102']?.[9]).toBe(25);
  });

  it('computes real points since pickup from the pickup week on', () => {
    const tx = league.teams.find(t => t.id === TEAM_1)!.transactions![0];
    const puka = tx.adds[0];
    // Weeks 6-8: 12 + 8 + 20 (the week-5 score predates the pickup)
    expect(puka.pointsSincePickup).toBe(40);
    expect(tx.totalPointsGenerated).toBe(40);
    expect(puka.seasonPoints).toBe(180);
    // Lineups failed to load in this fixture, so there is no start count
    expect(puka.gamesSincePickup).toBeUndefined();
    // PAR over the 3 scoring weeks: 40 - (180/17)*3
    expect(puka.pointsAboveReplacement).toBeCloseTo(8.2, 1);
  });

  it('judges trades on post-trade weeks like Sleeper', () => {
    const trade = league.trades![0];
    expect(trade.verdictBasis).toBe('post-trade');
    const side1 = trade.teams.find(t => t.teamId === TEAM_1)!;
    // Bijan after week 8: 15 + 25; Saquon after week 8: 5 + 10
    expect(side1.pointsGained).toBe(40);
    expect(side1.pointsLost).toBe(15);
    expect(side1.netValue).toBe(25);
    expect(trade.winner).toBe(TEAM_1);
  });
});

// Weekly lineups: Krool started Puka in weeks 6 and 8 and benched him in 7.
// startedThisWeek also starts him in week 16, the fixture's current week,
// where he has no points yet.
function rosterBody(week: number, startedThisWeek = false) {
  const slot = week === 6 || week === 8 || (startedThisWeek && week === 16) ? 'WR' : 'BN';
  return {
    fantasy_content: {
      league: {
        teams: {
          team: [
            {
              team_key: TEAM_1,
              roster: {
                players: {
                  player: week >= 6
                    ? [{ player_key: '461.p.200', selected_position: { week, position: slot } }]
                    : [],
                },
              },
            },
            { team_key: TEAM_2, roster: { players: { player: [] } } },
          ],
        },
      },
    },
  };
}

describe('yahoo enrichPlayersWithStats (weekly lineups)', () => {
  let league: League;

  beforeAll(async () => {
    localStorage.setItem('yahoo_access_token', 'test-token');
    localStorage.setItem('yahoo_token_expiry', String(Date.now() + 60 * 60 * 1000));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const endpoint = decodeURIComponent(String(input).match(/endpoint=([^&]+)/)![1]);
      const roster = endpoint.match(new RegExp(`^/league/${LEAGUE_KEY}/teams/roster;week=(\\d+)$`));
      if (roster) return jsonResponse(rosterBody(parseInt(roster[1])));
      return jsonResponse(routeYahooEnrich(String(input)));
    }));
    league = await loadLeague(LEAGUE_KEY);
    await enrichPlayersWithStats(league);
  });

  afterAll(() => {
    vi.unstubAllGlobals();
    localStorage.removeItem('yahoo_access_token');
    localStorage.removeItem('yahoo_token_expiry');
  });

  it('credits a pickup only with the weeks this team started him', () => {
    // Owner-reported 2026-10-04: a player dropped before ever playing got
    // credited with everything he later scored for another team.
    const tx = league.teams.find(t => t.id === TEAM_1)!.transactions![0];
    const puka = tx.adds[0];
    // Weeks 6 and 8 started (12 + 20); the benched week 7 is not his team's.
    expect(puka.pointsSincePickup).toBe(32);
    expect(puka.gamesSincePickup).toBe(2);
    expect(tx.totalPointsGenerated).toBe(32);
    expect(tx.gamesStarted).toBe(2);
  });

  it('builds weekly lineups with points for the lineup awards', () => {
    const week6 = league.weeklyLineups?.find(l => l.week === 6 && l.teamId === TEAM_1);
    expect(week6?.starters.find(p => p?.id === '461.p.200')?.points).toBe(12);
    const week7 = league.weeklyLineups?.find(l => l.week === 7 && l.teamId === TEAM_1);
    expect(week7?.bench.map(p => p.id)).toEqual(['461.p.200']);
  });

  it('is not marked incomplete when every call lands', () => {
    expect(league.loadIncomplete).toBeUndefined();
  });
});

describe('yahoo enrichPlayersWithStats (current week not played yet)', () => {
  afterAll(() => {
    vi.unstubAllGlobals();
    localStorage.removeItem('yahoo_access_token');
    localStorage.removeItem('yahoo_token_expiry');
  });

  it('does not count a start in the current week before he has points', async () => {
    // Yahoo rolls current_week on Tuesday and its roster call already holds
    // that week's lineup. Counting it read the Raiders at 6 games after 5
    // weeks and docked every rostered pickup a replacement week of PAR.
    localStorage.setItem('yahoo_access_token', 'test-token');
    localStorage.setItem('yahoo_token_expiry', String(Date.now() + 60 * 60 * 1000));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const endpoint = decodeURIComponent(String(input).match(/endpoint=([^&]+)/)![1]);
      const roster = endpoint.match(new RegExp(`^/league/${LEAGUE_KEY}/teams/roster;week=(\\d+)$`));
      if (roster) return jsonResponse(rosterBody(parseInt(roster[1]), true));
      return jsonResponse(routeYahooEnrich(String(input)));
    }));
    const league = await loadLeague(LEAGUE_KEY);
    await enrichPlayersWithStats(league);
    const tx = league.teams.find(t => t.id === TEAM_1)!.transactions![0];
    const puka = tx.adds[0];
    expect(puka.gamesSincePickup).toBe(2);
    expect(puka.pointsSincePickup).toBe(32);
    expect(tx.gamesStarted).toBe(2);
  });
});

describe('yahoo enrichPlayersWithStats (throttled load)', () => {
  const failing = (status: number) => ({
    ok: false, status, statusText: 'err', json: async () => ({}),
  }) as Response;

  async function loadWith(route: (endpoint: string) => unknown | Response): Promise<League> {
    localStorage.setItem('yahoo_access_token', 'test-token');
    localStorage.setItem('yahoo_token_expiry', String(Date.now() + 60 * 60 * 1000));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const endpoint = decodeURIComponent(String(input).match(/endpoint=([^&]+)/)![1]);
      const body = route(endpoint);
      const roster = endpoint.match(/\/teams\/roster;week=(\d+)$/);
      if (roster && !body) return jsonResponse(rosterBody(parseInt(roster[1])));
      return body && (body as Response).status ? (body as Response) : jsonResponse(routeYahooEnrich(String(input)));
    }));
    const league = await loadLeague(LEAGUE_KEY);
    await enrichPlayersWithStats(league);
    return league;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.removeItem('yahoo_access_token');
    localStorage.removeItem('yahoo_token_expiry');
  });

  it('marks the league incomplete, naming the failed weeks and player batch', async () => {
    const league = await loadWith(endpoint => {
      if (/scoreboard;week=(3|4)$/.test(endpoint)) return failing(500);
      if (/;out=stats$/.test(endpoint)) return failing(500);
      return null;
    });
    expect(league.loadIncomplete).toMatch(/player names and stats \(1 of 1 requests\)/);
    expect(league.loadIncomplete).toMatch(/matchup scores for weeks 3, 4/);
    // The rest of the load still lands: matchups for the weeks that worked.
    expect(league.matchups!.some(m => m.week === 1)).toBe(true);
    expect(league.matchups!.some(m => m.week === 3)).toBe(false);
  });

  it('does not mark a league incomplete for a genuinely missing (404) week', async () => {
    const league = await loadWith(endpoint =>
      /scoreboard;week=3$/.test(endpoint) ? failing(404) : null);
    expect(league.loadIncomplete).toBeUndefined();
  });

  it('scores a pickup with no moved-player weekly points from the roster points', async () => {
    // A failed moved-player batch (three keys; the roster-points batch holds
    // Puka alone) used to drop his pickup to his whole season total as points
    // since pickup. So did the old 150-player cap, which the owner's 14-team
    // Yahoo league passed by week 6 (2026-10-20).
    const league = await loadWith(endpoint => {
      const wk = endpoint.match(/players;player_keys=([^/]+)\/stats;type=week/);
      return wk && wk[1].split(',').length > 1 ? failing(400) : null;
    });
    const tx = league.teams.find(t => t.id === TEAM_1)!.transactions![0];
    const puka = tx.adds[0];
    // Started weeks 6 and 8 (12 + 20), not his 180-point season.
    expect(puka.pointsSincePickup).toBe(32);
    expect(puka.gamesSincePickup).toBe(2);
    expect(tx.gamesStarted).toBe(2);
  });
});

describe('yahoo loadLeague transaction and manager edge cases', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.removeItem('yahoo_access_token');
    localStorage.removeItem('yahoo_token_expiry');
  });

  it('maps vetoed trades to vetoed and hides the --hidden-- manager name', async () => {
    localStorage.setItem('yahoo_access_token', 'test-token');
    localStorage.setItem('yahoo_token_expiry', String(Date.now() + 60 * 60 * 1000));
    const league = structuredClone(leagueBody);
    league.fantasy_content.league.teams.team[1].managers = { manager: { nickname: '--hidden--' } };
    const txs = structuredClone(transactionsBody);
    txs.fantasy_content.league.transactions.transaction[0].status = 'vetoed';
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const endpoint = decodeURIComponent(String(input).match(/endpoint=([^&]+)/)![1]);
      if (endpoint.endsWith('/transactions')) return jsonResponse(txs);
      if (endpoint.includes('out=settings')) return jsonResponse(league);
      return jsonResponse(draftResultsBody);
    }));
    const loaded = await loadLeague(LEAGUE_KEY);
    expect(loaded.trades![0].status).toBe('vetoed');
    expect(loaded.teams.find(t => t.id === TEAM_2)!.ownerName).toBeUndefined();
    expect(loaded.teams.find(t => t.id === TEAM_1)!.ownerName).toBe('Krool');
  });
});

// ---------------------------------------------------------------------------
// History: walks the `renew` chain; H2H follows the manager guid.
// ---------------------------------------------------------------------------

describe('yahoo league history', () => {
  const NOW = new Date().getFullYear();
  const K25 = '461.l.777';
  const K24 = '449.l.555';

  function seasonBody(opts: {
    season: number; renew?: string; finished: boolean;
    teams: Array<{ key: string; name: string; guid: string; rank: number; wins: number; teamId?: number }>;
  }) {
    return {
      fantasy_content: {
        league: {
          name: 'Yahoo Test League',
          season: String(opts.season),
          renew: opts.renew ?? '',
          is_finished: opts.finished ? '1' : '0',
          current_week: '17',
          end_week: '17',
          settings: { uses_playoff: '1', playoff_start_week: '15' },
          standings: {
            teams: {
              team: opts.teams.map(t => ({
                team_key: t.key,
                team_id: t.teamId,
                name: t.name,
                managers: { manager: { guid: t.guid, nickname: '--hidden--' } },
                team_standings: {
                  rank: t.rank,
                  outcome_totals: { wins: t.wins, losses: 14 - t.wins, ties: 0 },
                  points_for: 1000 + t.wins,
                  points_against: 900,
                },
              })),
            },
          },
        },
      },
    };
  }

  const body25 = seasonBody({
    season: 2025, renew: '449_555', finished: true,
    teams: [
      { key: TEAM_1, name: 'Krool Runnings', guid: 'G1', rank: 1, wins: 10 },
      { key: TEAM_2, name: 'Gridiron Gang', guid: 'G2', rank: 2, wins: 4 },
    ],
  });
  // Team keys renumber and names change between seasons; guids do not.
  const body24 = seasonBody({
    season: 2024, finished: true,
    teams: [
      { key: '449.l.555.t.4', name: 'Old Gang', guid: 'G2', rank: 1, wins: 9 },
      { key: '449.l.555.t.5', name: 'Old Runnings', guid: 'G1', rank: 2, wins: 8 },
    ],
  });

  function scoreboard(key: string, week: number) {
    const a = key === K25 ? TEAM_1 : '449.l.555.t.5'; // G1 in each year
    const b = key === K25 ? TEAM_2 : '449.l.555.t.4'; // G2 in each year
    const playedWeeks: Record<number, [number, number, boolean?]> = {
      1: [100, 90], 2: [80, 90], 3: [70, 60, true], // week 3 flagged playoffs
    };
    const w = playedWeeks[week] ?? [0, 0];
    return {
      fantasy_content: {
        league: {
          scoreboard: {
            matchups: {
              matchup: [{
                is_playoffs: w[2] ? '1' : '0',
                is_consolation: '0',
                teams: { team: [
                  { team_key: a, team_points: { total: String(w[0]) } },
                  { team_key: b, team_points: { total: String(w[1]) } },
                ] },
              }],
            },
          },
        },
      },
    };
  }

  function route(endpoint: string): unknown {
    if (endpoint === `/league/${K25};out=settings,standings`) return body25;
    if (endpoint === `/league/${K24};out=settings,standings`) return body24;
    const sb = endpoint.match(/^\/league\/([\d.l]+)\/scoreboard;week=(\d+)$/);
    if (sb) return scoreboard(sb[1], parseInt(sb[2]));
    if (endpoint.startsWith('/users;use_login=1/games')) return {};
    throw new Error(`Unexpected Yahoo endpoint in test: ${endpoint}`);
  }

  beforeEach(() => {
    clearYahooHistoryCache();
    localStorage.setItem('yahoo_access_token', 'test-token');
    localStorage.setItem('yahoo_token_expiry', String(Date.now() + 60 * 60 * 1000));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
      jsonResponse(route(decodeURIComponent(String(input).match(/endpoint=([^&]+)/)![1])))));
  });

  it('keeps managers apart when Yahoo hides their guids', async () => {
    // Other managers' guids come back as "--"; the team slot keeps them apart.
    const hidden = seasonBody({
      season: 2025, finished: true,
      teams: [
        { key: TEAM_1, name: 'Mine', guid: 'REALGUID1', rank: 1, wins: 10, teamId: 1 },
        { key: TEAM_2, name: 'Theirs', guid: '--', rank: 2, wins: 4, teamId: 2 },
        { key: '461.l.777.t.3', name: 'Third', guid: '--', rank: 3, wins: 3, teamId: 3 },
      ],
    });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(hidden)));
    const history = await loadLeagueHistory(K25, 1);
    expect(history[0].teams.map(t => t.ownerId)).toEqual(['REALGUID1', 'team:2', 'team:3']);
  });

  it('fetches a finished season once, however many teams are picked', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) =>
      jsonResponse(route(decodeURIComponent(String(input).match(/endpoint=([^&]+)/)![1]))));
    vi.stubGlobal('fetch', fetchMock);
    await loadHeadToHeadRecords(K25, TEAM_1, 2);
    const first = fetchMock.mock.calls.length;
    await loadHeadToHeadRecords(K25, TEAM_2, 2);
    expect(fetchMock.mock.calls.length).toBe(first);
  });

  it('does not count a game that is still being played', async () => {
    const live = seasonBody({
      season: 2025, finished: false,
      teams: [
        { key: TEAM_1, name: 'A', guid: 'G1', rank: 1, wins: 1 },
        { key: TEAM_2, name: 'B', guid: 'G2', rank: 2, wins: 0 },
      ],
    });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const endpoint = decodeURIComponent(String(input).match(/endpoint=([^&]+)/)![1]);
      const week = endpoint.match(/scoreboard;week=(\d+)$/);
      if (!week) return jsonResponse(live);
      const w = parseInt(week[1]);
      return jsonResponse({ fantasy_content: { league: { scoreboard: { matchups: { matchup: [{
        is_playoffs: '0', is_consolation: '0', status: w === 1 ? 'postevent' : 'midevent',
        teams: { team: [
          { team_key: TEAM_1, team_points: { total: '100' } },
          { team_key: TEAM_2, team_points: { total: w === 1 ? '90' : '40' } },
        ] },
      }] } } } } });
    }));
    const { records } = await loadHeadToHeadRecords(K25, TEAM_1, 1);
    const vs = records.get('G2')!;
    expect(vs.wins + vs.losses + vs.ties).toBe(1);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.removeItem('yahoo_access_token');
    localStorage.removeItem('yahoo_token_expiry');
  });

  it('walks the renew chain newest first with guid owner ids and a champion', async () => {
    expect(NOW).toBeGreaterThan(2024); // sanity: both fixture seasons are past
    const history = await loadLeagueHistory(K25, 5);
    expect(history.map(h => h.season)).toEqual([2025, 2024]);
    expect(history[0].leagueId).toBe(K25);
    expect(history[0].championTeamId).toBe(TEAM_1);
    expect(history[0].isComplete).toBe(true);
    expect(history[0].teams.map(t => t.ownerId)).toEqual(['G1', 'G2']);
    expect(history[1].championTeamId).toBe('449.l.555.t.4');
    expect(history[1].teams[1]).toMatchObject({ standing: 2, name: 'Old Runnings', wins: 8 });
  });

  it('honors maxSeasons', async () => {
    expect((await loadLeagueHistory(K25, 1)).map(h => h.season)).toEqual([2025]);
  });

  it('crowns nobody in a season that is not finished', async () => {
    const live = seasonBody({
      season: 2025, finished: false,
      teams: [{ key: TEAM_1, name: 'A', guid: 'G1', rank: 1, wins: 3 }],
    });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(live)));
    const history = await loadLeagueHistory(K25, 5);
    expect(history[0].championTeamId).toBeUndefined();
    expect(history[0].isComplete).toBe(false);
  });

  it('falls back to a name match when the chain link is missing', async () => {
    const noRenew = { ...body25, fantasy_content: { league: { ...body25.fantasy_content.league, renew: '' } } };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const endpoint = decodeURIComponent(String(input).match(/endpoint=([^&]+)/)![1]);
      if (endpoint === `/league/${K25};out=settings,standings`) return jsonResponse(noRenew);
      if (endpoint === '/users;use_login=1/games;game_keys=449/leagues') {
        return jsonResponse({ fantasy_content: { users: { user: { games: { game: {
          leagues: { league: { league_key: K24, name: 'Yahoo Test League' } },
        } } } } } });
      }
      return jsonResponse(route(endpoint));
    }));
    const history = await loadLeagueHistory(K25, 5);
    expect(history.map(h => h.season)).toEqual([2025, 2024]);
  });

  it('keeps head-to-head per manager across renumbered teams, regular season only', async () => {
    const { records, teamName } = await loadHeadToHeadRecords(K25, TEAM_1, 5);
    expect(teamName).toBe('Krool Runnings');
    expect([...records.keys()]).toEqual(['G2']);
    const rec = records.get('G2')!;
    // 2025: W (100-90), L (80-90); 2024: W (100-90), L (80-90); the week-3
    // playoff game and the 0-0 unplayed weeks are excluded.
    expect(rec).toMatchObject({ wins: 2, losses: 2, ties: 0, opponentName: 'Gridiron Gang' });
    expect(rec.pointsFor).toBe(360);
    expect(rec.matchups.map(m => [m.season, m.week])).toEqual([[2025, 2], [2025, 1], [2024, 2], [2024, 1]]);
    expect(rec.matchups[1]).toMatchObject({ teamScore: 100, opponentScore: 90, won: true });
  });
});

describe('yahoo loadLeague settings edge cases', () => {
  beforeEach(() => {
    localStorage.setItem('yahoo_access_token', 'test-token');
    localStorage.setItem('yahoo_token_expiry', String(Date.now() + 60 * 60 * 1000));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Reuse the loadLeague route table, overriding only the settings blob.
  async function loadWithSettings(extra: Record<string, unknown>): Promise<League> {
    const body = {
      fantasy_content: {
        league: {
          ...leagueBody.fantasy_content.league,
          settings: { ...leagueBody.fantasy_content.league.settings, ...extra },
        },
      },
    };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const match = url.match(/endpoint=([^&]+)/);
      const endpoint = match ? decodeURIComponent(match[1]) : '';
      if (endpoint === `/league/${LEAGUE_KEY};out=settings,standings,teams`) {
        return jsonResponse(body);
      }
      return jsonResponse(routeYahoo(url));
    }));
    return loadLeague(LEAGUE_KEY);
  }

  it('reads the median-matchup flag from uses_median_score', async () => {
    const league = await loadWithSettings({ uses_median_score: '1' });
    expect(league.hasMedianMatchup).toBe(true);
  });

  it('treats the string "0" as median off (Yahoo booleans are strings)', async () => {
    const league = await loadWithSettings({ uses_median_score: '0' });
    expect(league.hasMedianMatchup).toBeUndefined();
  });

  it('surfaces playoff shape when uses_playoff is on', async () => {
    const league = await loadWithSettings({
      uses_playoff: '1',
      playoff_start_week: '15',
      num_playoff_teams: '6',
      has_multiweek_championship: '1',
    });
    expect(league.playoffStartWeek).toBe(15);
    expect(league.playoffTeams).toBe(6);
    expect(league.playoffRoundType).toBe('two_week_championship');
  });

  it('ignores playoff fields when uses_playoff is off', async () => {
    const league = await loadWithSettings({
      uses_playoff: '0',
      playoff_start_week: '15',
      num_playoff_teams: '6',
    });
    expect(league.playoffStartWeek).toBeUndefined();
    expect(league.playoffTeams).toBeUndefined();
  });

  it('flags IDP leagues from defensive roster positions', async () => {
    const positions = [
      ...leagueBody.fantasy_content.league.settings.roster_positions.roster_position,
      { position: 'DL', count: '2' },
      { position: 'DB', count: '2' },
    ];
    const league = await loadWithSettings({ roster_positions: { roster_position: positions } });
    expect(league.hasIDP).toBe(true);
  });

  it('never claims a leagueType (Yahoo has no reliable keeper/dynasty flag)', async () => {
    const league = await loadWithSettings({});
    expect(league.leagueType).toBeUndefined();
  });

  it('leaves auctionBudget unset for a snake draft', async () => {
    const league = await loadWithSettings({ is_auction_draft: '0' });
    expect(league.auctionBudget).toBeUndefined();
  });

  it('records a tied matchup without crashing when winner_team_key is absent', async () => {
    // Yahoo omits winner_team_key entirely on ties (is_tied: "1"); the
    // adapter compares team_points itself, so this must parse cleanly.
    // Regression guard for the scoreboard path.
    const scoreboardBody = {
      fantasy_content: {
        league: {
          scoreboard: {
            matchups: {
              matchup: [
                {
                  week: '2',
                  is_tied: '1',
                  teams: {
                    team: [
                      { team_key: TEAM_1, team_points: { total: '100.00' } },
                      { team_key: TEAM_2, team_points: { total: '100.00' } },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const match = url.match(/endpoint=([^&]+)/);
      const endpoint = match ? decodeURIComponent(match[1]) : '';
      if (endpoint.includes('/scoreboard;week=')) return jsonResponse(scoreboardBody);
      return jsonResponse(routeYahoo(url));
    }));
    const { getWeeklyMatchups } = await import('./yahoo');
    const matchups = await getWeeklyMatchups(LEAGUE_KEY, 1);
    expect(matchups).toHaveLength(1);
    expect(matchups[0].team1Points).toBe(100);
    expect(matchups[0].team2Points).toBe(100);
  });
});

describe('yahoo loadLeague scoring detection', () => {
  // setupTests.ts clears localStorage after every test, so seed the token per
  // test (not once) or the second run hits the refresh path with no refresh token.
  beforeEach(() => {
    localStorage.setItem('yahoo_access_token', 'test-token');
    localStorage.setItem('yahoo_token_expiry', String(Date.now() + 60 * 60 * 1000));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Reuse the loadLeague route table, overriding only the league's
  // stat_modifiers so each run exercises the real detection branch.
  async function loadWithModifiers(statModifiers: unknown): Promise<League> {
    const body = {
      fantasy_content: {
        league: {
          ...leagueBody.fantasy_content.league,
          settings: {
            ...leagueBody.fantasy_content.league.settings,
            stat_modifiers: statModifiers,
          },
        },
      },
    };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const match = url.match(/endpoint=([^&]+)/);
      const endpoint = match ? decodeURIComponent(match[1]) : '';
      if (endpoint === `/league/${LEAGUE_KEY};out=settings,standings,teams`) {
        return jsonResponse(body);
      }
      return jsonResponse(routeYahoo(url));
    }));
    return loadLeague(LEAGUE_KEY);
  }

  // Fixtures mirror the proxy: <stats>-wrapped, NUMERIC stat ids (the XML
  // parser coerces tag values). The unwrapped/string shape is kept as its
  // own case since detection accepts it as a fallback.
  it.each([
    ['1.0 receptions -> ppr', { stats: { stat: [{ stat_id: 11, value: 1 }] } }, 'ppr'],
    ['0.5 receptions -> half_ppr', { stats: { stat: [{ stat_id: 11, value: 0.5 }] } }, 'half_ppr'],
    ['0.25 receptions -> custom', { stats: { stat: [{ stat_id: 11, value: 0.25 }] } }, 'custom'],
    ['no reception modifier -> standard', { stats: { stat: [{ stat_id: 4, value: 0.04 }] } }, 'standard'],
    // Regression (2026-11-13): stat 21 is Field Goals 30-39 Yards, which
    // detection used to read as receptions. A half-PPR league that also
    // scores 30-39 yard field goals is half PPR, not "3 per catch".
    [
      'FG 30-39 modifier is not receptions',
      { stats: { stat: [{ stat_id: 21, value: 3 }, { stat_id: 11, value: 0.5 }] } },
      'half_ppr',
    ],
    ['FG 30-39 modifier alone -> standard', { stats: { stat: [{ stat_id: 21, value: 3 }] } }, 'standard'],
    // fast-xml-parser returns a bare object, not an array, when a league
    // defines exactly one stat modifier. Detection must handle that shape.
    ['lone stat_modifier object (not array) -> ppr', { stats: { stat: { stat_id: 11, value: 1 } } }, 'ppr'],
    // Legacy/unwrapped shape with string ids still detects.
    ['unwrapped string-id shape -> ppr', { stat: [{ stat_id: '11', value: '1' }] }, 'ppr'],
  ] as const)('%s', async (_label, mods, expected) => {
    const league = await loadWithModifiers(mods);
    expect(league.scoringType).toBe(expected);
  });

  // Regression: the adapters used to ignore points-per-passing-TD, so a 6pt
  // league priced and projected every QB off the pool's 4pt columns.
  // stat_id 4 is passing YARDS (0.04/yd); reading it as the TD value gave
  // every real league passTdPoints 0.04 and hid 6pt leagues (audit 2026-10-07).
  it('reads points-per-passing-TD from stat_id 5, not passing yards (4)', async () => {
    const sixPt = await loadWithModifiers({
      stats: { stat: [{ stat_id: 11, value: 0.5 }, { stat_id: 4, value: 0.04 }, { stat_id: 5, value: 6 }] },
    });
    expect(sixPt.passTdPoints).toBe(6);

    const fourPt = await loadWithModifiers({
      stats: { stat: [{ stat_id: 11, value: 0.5 }, { stat_id: 4, value: 0.04 }, { stat_id: 5, value: 4 }] },
    });
    expect(fourPt.passTdPoints).toBe(4);
  });

  it('leaves passTdPoints undefined when Yahoo sends no passing-TD modifier', async () => {
    const league = await loadWithModifiers({ stats: { stat: [{ stat_id: 11, value: 0.5 }] } });
    expect(league.passTdPoints).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// OAuth refresh flow: yahooFetch's 401 -> refresh -> retry path, the
// refreshInFlight dedup, and refreshAccessToken's own retry/failure handling.
// yahooFetch itself isn't exported, so these are driven through getUserLeagues
// - the simplest exported call that hits yahooFetch exactly once per call.
// ---------------------------------------------------------------------------

const REFRESH_LEAGUE_KEY = '461.l.888';

function usersLeaguesBody(leagueKey: string, name: string) {
  return {
    fantasy_content: {
      users: {
        user: {
          games: {
            game: {
              leagues: {
                league: { league_key: leagueKey, name },
              },
            },
          },
        },
      },
    },
  };
}

function statusResponse(status: number, body: unknown = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    json: async () => body,
  } as Response;
}

function authHeader(init: RequestInit | undefined): string | undefined {
  return (init?.headers as Record<string, string> | undefined)?.Authorization;
}

const REFRESHED_TOKENS = {
  access_token: 'new-token',
  refresh_token: 'refresh-token',
  expires_in: 3600,
  token_type: 'bearer',
};

describe('yahoo getUserLeagues bare-object normalization', () => {
  beforeEach(() => {
    localStorage.setItem('yahoo_access_token', 'test-token');
    localStorage.setItem('yahoo_token_expiry', String(Date.now() + 60 * 60 * 1000));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('parses a league list when games.game and leagues.league are bare objects, not arrays', async () => {
    // fast-xml-parser collapses a single child into a bare object instead of
    // a one-element array. Both games.game (one requested game key) and
    // leagues.league (one league in that game) hit this shape for a user in
    // exactly one league, and getUserLeagues must normalize both.
    vi.stubGlobal('fetch', vi.fn(async () =>
      jsonResponse(usersLeaguesBody('461.l.999', 'Solo League'))
    ));

    const leagues = await getUserLeagues(new Date().getFullYear());

    expect(leagues).toEqual([{ id: '461.l.999', name: 'Solo League' }]);
  });
});

describe('yahoo getAvailableSeasons dedup', () => {
  const currentYear = new Date().getFullYear();
  // The current-year probe always resolves via the 'nfl' alias; priorYear is
  // guaranteed an explicit key by the NFL_GAME_KEYS coverage test above.
  const priorYear = currentYear - 1;
  const priorGameKey = NFL_GAME_KEYS[priorYear];
  const MATCH_LEAGUE_NAME = 'Krool Dynasty';
  const MATCH_LEAGUE_ID = `${priorGameKey}.l.555`;

  beforeEach(() => {
    localStorage.setItem('yahoo_access_token', 'test-token');
    localStorage.setItem('yahoo_token_expiry', String(Date.now() + 60 * 60 * 1000));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function gameKeyFromUrl(url: string): string {
    const match = url.match(/\/api\/yahoo-api\?endpoint=([^&]+)/);
    if (!match) throw new Error(`Unexpected Yahoo URL in test: ${url}`);
    const endpoint = decodeURIComponent(match[1]);
    const gk = endpoint.match(/game_keys=([^/]+)/);
    if (!gk) throw new Error(`Unexpected Yahoo endpoint in test: ${endpoint}`);
    return gk[1];
  }

  it('collapses the current-year nfl-alias probe into the explicit prior-year match, keeping the lower year', async () => {
    // In the offseason the current-year 'nfl' alias resolves to the SAME
    // league as the explicit prior-year game key. Both probes should match
    // by name, but only the lower-year (explicit-key) entry should survive.
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const gameKey = gameKeyFromUrl(String(input));
      if (gameKey === 'nfl' || gameKey === priorGameKey) {
        return jsonResponse(usersLeaguesBody(MATCH_LEAGUE_ID, MATCH_LEAGUE_NAME));
      }
      // Every other probed year: no leagues at all, so it never matches.
      return jsonResponse({ fantasy_content: {} });
    }));

    const seasons = await getAvailableSeasons('unused-current-league-key', MATCH_LEAGUE_NAME);

    expect(seasons).toHaveLength(1);
    expect(seasons[0].leagueId).toBe(MATCH_LEAGUE_ID);
    expect(seasons[0].year).toBe(priorYear);
    expect(seasons[0].status).toBe('final');
  });
});

describe('yahoo OAuth refresh flow', () => {
  const currentYear = new Date().getFullYear();

  // setupTests.ts clears localStorage after every test; seed tokens per test
  // (not once) or the second run hits the refresh path with no refresh token.
  beforeEach(() => {
    localStorage.setItem('yahoo_access_token', 'old-token');
    localStorage.setItem('yahoo_refresh_token', 'refresh-token');
    localStorage.setItem('yahoo_token_expiry', String(Date.now() + 60 * 60 * 1000));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('retries a 401 with the refreshed token after exactly one refresh POST', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/yahoo-refresh')) return jsonResponse(REFRESHED_TOKENS);
      if (url.includes('/api/yahoo-api')) {
        const auth = authHeader(init);
        if (auth === 'Bearer old-token') return statusResponse(401);
        if (auth === 'Bearer new-token') return jsonResponse(usersLeaguesBody(REFRESH_LEAGUE_KEY, 'Refreshed League'));
      }
      throw new Error(`Unexpected fetch in test: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const leagues = await getUserLeagues(currentYear);

    expect(leagues).toEqual([{ id: REFRESH_LEAGUE_KEY, name: 'Refreshed League' }]);
    const refreshCalls = fetchMock.mock.calls.filter(call => String(call[0]).includes('/api/yahoo-refresh'));
    expect(refreshCalls).toHaveLength(1);
    const retriedWithNewToken = fetchMock.mock.calls.some(call =>
      String(call[0]).includes('/api/yahoo-api') && authHeader(call[1] as RequestInit) === 'Bearer new-token');
    expect(retriedWithNewToken).toBe(true);
  });

  it('dedupes two concurrent 401s into a single refresh POST (refreshInFlight)', async () => {
    let refreshCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/yahoo-refresh')) {
        refreshCalls++;
        return jsonResponse(REFRESHED_TOKENS);
      }
      if (url.includes('/api/yahoo-api')) {
        const auth = authHeader(init);
        if (auth === 'Bearer old-token') return statusResponse(401);
        if (auth === 'Bearer new-token') return jsonResponse(usersLeaguesBody(REFRESH_LEAGUE_KEY, 'Refreshed League'));
      }
      throw new Error(`Unexpected fetch in test: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const [a, b] = await Promise.all([getUserLeagues(currentYear), getUserLeagues(currentYear)]);

    expect(a).toEqual([{ id: REFRESH_LEAGUE_KEY, name: 'Refreshed League' }]);
    expect(b).toEqual(a);
    expect(refreshCalls).toBe(1);
  });

  it('clears tokens and rejects when the refresh token is rejected outright (4xx)', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/yahoo-refresh')) return statusResponse(400);
      if (url.includes('/api/yahoo-api')) {
        if (authHeader(init) === 'Bearer old-token') return statusResponse(401);
      }
      throw new Error(`Unexpected fetch in test: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(getUserLeagues(currentYear)).rejects.toThrow('re-authenticate');

    expect(getAccessToken()).toBeNull();
    expect(getRefreshToken()).toBeNull();
    expect(isAuthenticated()).toBe(false);
  });

  it("surfaces Yahoo's error description when the proxy relays a failure", async () => {
    // The proxy passes Yahoo's status and XML error body through as
    // `details`. The thrown message must carry both the status (useLeague
    // classifies by the digits) and the human description (Sentry's bare
    // "Yahoo API error: 403" cluster was undiagnosable without it).
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/yahoo-api')) {
        return statusResponse(403, {
          error: 'Yahoo API error',
          status: 403,
          details:
            '<?xml version="1.0"?><error xml:lang="en-us" yahoo:uri="/fantasy/v2/users" xmlns:yahoo="http://www.yahooapis.com/v1/base.rng">' +
            '<yahoo:description>You are not allowed to view this page because you are not in this league.</yahoo:description></error>',
        });
      }
      throw new Error(`Unexpected fetch in test: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(getUserLeagues(currentYear)).rejects.toThrow(
      'Yahoo API error: 403 - You are not allowed to view this page because you are not in this league.',
    );
  });

  it('falls back to the bare status when the failure body carries no description', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/yahoo-api')) return statusResponse(503);
      throw new Error(`Unexpected fetch in test: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(getUserLeagues(currentYear)).rejects.toThrow('Yahoo API error: 503');
  });

  it('retries a 5xx refresh once and succeeds on the second attempt', async () => {
    vi.useFakeTimers();
    try {
      let refreshAttempts = 0;
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/yahoo-refresh')) {
          refreshAttempts++;
          return refreshAttempts === 1 ? statusResponse(500) : jsonResponse(REFRESHED_TOKENS);
        }
        if (url.includes('/api/yahoo-api')) {
          const auth = authHeader(init);
          if (auth === 'Bearer old-token') return statusResponse(401);
          if (auth === 'Bearer new-token') return jsonResponse(usersLeaguesBody(REFRESH_LEAGUE_KEY, 'Refreshed League'));
        }
        throw new Error(`Unexpected fetch in test: ${url}`);
      });
      vi.stubGlobal('fetch', fetchMock);

      const promise = getUserLeagues(currentYear);
      // refreshAccessToken sleeps 2s between its own retry attempts on a 5xx.
      await vi.advanceTimersByTimeAsync(2000);
      const leagues = await promise;

      expect(refreshAttempts).toBe(2);
      expect(leagues).toEqual([{ id: REFRESH_LEAGUE_KEY, name: 'Refreshed League' }]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('addInProgressWeek (season totals lag the live week)', () => {
  // Owner-reported 2026-10-04: CeeDee Lamb 12.9 + 31.3 + 18.2 + a live
  // 32.8 read as 62.4 for the season. Week 4 is in progress here.
  const WEEKLY: Record<string, Record<number, number>> = {
    'p.lamb': { 1: 12.9, 2: 31.3, 3: 18.2, 4: 32.8 },
    'p.other': { 1: 10, 2: 10, 3: 10, 4: 5 },
  };

  function stubWeeks() {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const endpoint = decodeURIComponent(String(input).match(/endpoint=([^&]+)/)![1]);
      const m = endpoint.match(/players;player_keys=([^/]+)\/stats;type=week;week=(\d+)$/)!;
      const week = Number(m[2]);
      return jsonResponse({
        fantasy_content: { league: { players: { player: m[1].split(',').map(k => ({
          player_key: k,
          player_points: { total: String(WEEKLY[k]?.[week] ?? 0) },
        })) } } },
      });
    }));
  }

  beforeEach(() => {
    localStorage.setItem('yahoo_access_token', 'test-token');
    localStorage.setItem('yahoo_token_expiry', String(Date.now() + 60 * 60 * 1000));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.removeItem('yahoo_access_token');
    localStorage.removeItem('yahoo_token_expiry');
  });

  it('adds the live week when the season total stops at the last closed week', async () => {
    stubWeeks();
    const map = new Map([['p.lamb', { points: 62.4 }], ['p.other', { points: 30 }]]);
    expect(await addInProgressWeek('L', ['p.lamb', 'p.other'], 4, map)).toBe(true);
    expect(map.get('p.lamb')?.points).toBeCloseTo(95.2, 5);
    expect(map.get('p.other')?.points).toBeCloseTo(35, 5);
  });

  it('leaves totals alone once Yahoo has folded the week in', async () => {
    stubWeeks();
    const map = new Map([['p.lamb', { points: 95.2 }], ['p.other', { points: 35 }]]);
    expect(await addInProgressWeek('L', ['p.lamb', 'p.other'], 4, map)).toBe(false);
    expect(map.get('p.lamb')?.points).toBe(95.2);
  });

  it('leaves totals alone when the numbers do not reconcile', async () => {
    stubWeeks();
    const map = new Map([['p.lamb', { points: 70 }]]);
    expect(await addInProgressWeek('L', ['p.lamb'], 4, map)).toBe(false);
    expect(map.get('p.lamb')?.points).toBe(70);
  });
});

describe('buildYahooLineups', () => {
  const e = (key: string, pos: string, slot: string): YahooRosterEntry => ({ key, name: key, pos, slot });
  const slots = { QB: 1, RB: 2, WR: 1, TE: 0, FLEX: 1, SUPERFLEX: 0, K: 0, DST: 1, BENCH: 3, IR: 1 };
  const roster = [
    e('qb', 'QB', 'QB'),
    e('rb1', 'RB', 'RB'),
    e('wr1', 'WR', 'W/R/T'),
    e('wr2', 'WR', 'WR'),
    e('def', 'DEF', 'DEF'),
    e('rb2', 'RB', 'BN'),
    e('hurt', 'WR', 'IR'),
  ];
  const pts: Record<string, number> = { qb: 20, rb1: 8, wr1: 5, wr2: 12, def: 6, rb2: 15, hurt: 0 };
  const rosters = new Map([
    [1, new Map([['t1', roster]])],
    // The rolled-over current week: lineups set, nobody has played.
    [2, new Map([['t1', roster]])],
  ]);
  const pointsFor = (key: string, week: number) => (week === 1 ? pts[key] ?? 0 : 0);

  it('maps Yahoo slots, pads an unfilled slot as empty, and keeps IR off the bench', () => {
    const [lineup, ...rest] = buildYahooLineups(rosters, slots, pointsFor);
    expect(rest).toHaveLength(0); // week 2 has no points yet
    expect(lineup.week).toBe(1);
    expect(lineup.slots).toEqual(['QB', 'RB', 'RB', 'WR', 'FLEX', 'DEF']);
    expect(lineup.starters.map(p => p?.id ?? null)).toEqual(['qb', 'rb1', null, 'wr2', 'wr1', 'def']);
    expect(lineup.bench.map(p => p.id)).toEqual(['rb2']);
    // The lineup math runs on it: rb2 belonged in the empty RB slot.
    expect(bestLineupPoints(lineup)).toBe(20 + 8 + 15 + 12 + 5 + 6);
  });

  it('leaves out a week whose points failed to load', () => {
    expect(buildYahooLineups(rosters, slots, pointsFor, new Set([1]))).toHaveLength(0);
  });
});

describe('yahoo OAuth state (CSRF)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });

  async function startLogin(state: string) {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ authUrl: 'https://yahoo.test/auth', state })));
    await getAuthUrl();
  }

  it('accepts the returned state in the same tab', async () => {
    await startLogin('nonce.abc');
    expect(validateOAuthState('nonce.abc')).toBe(true);
  });

  it('accepts it when the return lands in a new tab with no session storage', async () => {
    await startLogin('nonce.abc');
    sessionStorage.clear();
    expect(validateOAuthState('nonce.abc')).toBe(true);
  });

  it('is single use and rejects a different or missing state', async () => {
    await startLogin('nonce.abc');
    expect(validateOAuthState('other')).toBe(false);
    expect(validateOAuthState('nonce.abc')).toBe(false);
    expect(validateOAuthState('')).toBe(false);
  });

  it('rejects a stale localStorage state older than 30 minutes', async () => {
    await startLogin('nonce.abc');
    sessionStorage.clear();
    localStorage.setItem('yahoo_oauth_state', JSON.stringify({ state: 'nonce.abc', at: Date.now() - 31 * 60 * 1000 }));
    expect(validateOAuthState('nonce.abc')).toBe(false);
  });
});
