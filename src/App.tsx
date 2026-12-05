import { useCallback, useEffect, useMemo, useRef, useState, Suspense, type ReactNode } from 'react';
import { Routes, Route, Navigate, Link, useNavigate, useLocation, useSearchParams, useParams } from 'react-router-dom';
// Direct imports, not the '@/components' barrel: App is the always-mounted
// shell, and a barrel import here would pull every component it re-exports
// (and their data) into the eager entry chunk.
import { Header } from '@/components/Header';
import { YearSelector } from '@/components/YearSelector';
import { SeasonLoadingOverlay } from '@/components/SeasonLoadingOverlay';
import { DraftPrepBanner } from '@/components/DraftPrepBanner';
import { GuestBanner } from '@/components/GuestBanner';
import { SeasonFallbackNotice } from '@/components/SeasonFallbackNotice';
import { RouteErrorBoundary } from '@/components/RouteErrorBoundary';
// Direct import for the same reason as the components above: the '@/pages'
// barrel re-exports every lazy()-split page (DraftPage, TeamsPage, AwardsPage
// all reach the full draft pool), so importing HomePage through it would drag
// them — and the pool — back into the eager entry chunk.
import { HomePage } from '@/pages/HomePage';
import { ToolLanding } from '@/pages/ToolLanding';
import { TOOL_LANDINGS } from '@/pages/toolLandings';
import { LegalPage } from '@/pages/LegalPage';
import { LEGAL_PAGES } from '@/pages/legalPages';
import { posForSlug, labelForPos } from '@/data/rankingsVariants';
import { Analytics } from '@/utils/analytics';
import type { GuestDest } from '@/pages/GuestEntry';
import { DEFAULT_GUEST_SETTINGS, loadGuestSettings, type GuestSettings } from '@/utils/guestLeague';
import { loadESPNCredentials } from '@/utils/espnCredentials';
import { lazyPage } from '@/utils/staleChunk';

// Lazy-load data-heavy pages for smaller initial bundle. lazyPage (not bare
// lazy) so a stale tab whose import resolves against a mixed build — chunk
// loads, named export missing — self-heals with the one-shot reload instead
// of dying in the route error boundary.
const DraftPage = lazyPage(() => import('@/pages/DraftPage'), 'DraftPage');
const DraftRoomPage = lazyPage(() => import('@/pages/DraftRoomPage'), 'DraftRoomPage');
const RankingsPage = lazyPage(() => import('@/pages/RankingsPage'), 'RankingsPage');
const ValuesPage = lazyPage(() => import('@/pages/ValuesPage'), 'ValuesPage');
const TrendsPage = lazyPage(() => import('@/pages/TrendsPage'), 'TrendsPage');
const TradesPage = lazyPage(() => import('@/pages/TradesPage'), 'TradesPage');
const WaiversPage = lazyPage(() => import('@/pages/WaiversPage'), 'WaiversPage');
const TeamsPage = lazyPage(() => import('@/pages/TeamsPage'), 'TeamsPage');
const HistoryPage = lazyPage(() => import('@/pages/HistoryPage'), 'HistoryPage');
const AwardsPage = lazyPage(() => import('@/pages/AwardsPage'), 'AwardsPage');
const LuckPage = lazyPage(() => import('@/pages/LuckPage'), 'LuckPage');
const PlayerJourneyPage = lazyPage(() => import('@/pages/PlayerJourneyPage'), 'PlayerJourneyPage');
import { useLeague } from '@/hooks/useLeague';
import { useSounds } from '@/hooks/useSounds';
import {
  clearTokens,
  getAuthUrl,
  isAuthenticated,
  saveOAuthReturn,
  saveTokens,
  takeOAuthReturn,
  validateOAuthState,
  clearOAuthState,
} from '@/api/yahoo';
import { credentialsForSeason } from '@/api';
import { findSuccessorLeague } from '@/api/sleeper';
import type { League, LeagueCredentials, SeasonOption } from '@/types';
import { logger } from '@/utils/logger';
import { rememberConnection } from '@/utils/lastConnection';
import { loadSeasons } from '@/utils/seasonsCache';
import { isEmptyPreseason } from '@/utils/leaguePhase';
import { POOL_SEASON } from '@/data/draftPoolMeta';

// Public draft-prep entry: a no-league visit to /rankings or /draft-room
// (direct link, refresh, or crawler) drops into guest mode with default
// settings instead of bouncing home, so those URLs work without logging in.
// enterGuest sets state synchronously, so this renders once then the route
// re-renders with the real page.
function GuestAutoEnter({ onEnter }: { onEnter: (settings: GuestSettings) => void }) {
  useEffect(() => {
    // Restore a prior guest's picks if this is a reload (e.g. the post-redeploy
    // chunk auto-reload), otherwise start from defaults.
    onEnter(loadGuestSettings() ?? DEFAULT_GUEST_SETTINGS);
  }, [onEnter]);
  return (
    <div style={{ display: 'flex', justifyContent: 'center', padding: '4rem' }}>
      <div className="spinner" />
    </div>
  );
}

// Resolves /rankings/:variant (slug -> position via @/data/rankingsVariants).
// A known position slug renders the board filtered to it; an unknown slug falls
// back to the all-positions board (not a 404). No league yet (direct link or
// crawler) drops into guest mode like /rankings. The key forces a remount when
// the position changes so the board re-seeds its filter from the new slug.
function RankingsVariantRoute({
  league,
  onUpdateGuest,
  onEnterGuest,
}: {
  league: League | null;
  onUpdateGuest: (patch: Partial<GuestSettings>) => void;
  onEnterGuest: (settings: GuestSettings) => void;
}) {
  const { variant } = useParams();
  const pos = posForSlug(variant);
  if (variant && !pos) return <Navigate to="/rankings" replace />;
  if (!league) return <GuestAutoEnter onEnter={onEnterGuest} />;
  return <RankingsPage key={pos ?? 'all'} league={league} onUpdateGuest={onUpdateGuest} initialPos={pos} />;
}

const PAGE_TITLES: Record<string, string> = {
  '/': 'Connect Your League',
  '/draft': 'Draft Analysis',
  '/draft-room': 'Draft Room',
  '/rankings': 'Rankings',
  '/values': 'Site Values',
  '/trends': 'ADP Trends',
  '/trades': 'Trades',
  '/waivers': 'Waivers',
  '/teams': 'Teams',
  '/history': 'History',
  '/awards': 'Awards',
  '/luck': 'Luck',
  '/players': 'Player Journey',
  '/trade-analyzer': 'Trade Analyzer',
  '/draft-grades': 'Draft Grades',
  '/privacy': 'Privacy',
  '/terms': 'Terms',
};

// Draft-prep routes whose boards include Yahoo market data (ADP, auction
// values) regardless of which league, if any, is loaded.
function showsYahooMarket(pathname: string): boolean {
  return ['/rankings', '/values', '/trends', '/draft-room'].some(
    route => pathname === route || pathname.startsWith(`${route}/`),
  );
}

// Router paths are basename-relative; window.location.pathname is not. Join
// them so the two can be compared (see the share-param effect below).
function routerPathToUrl(pathname: string): string {
  const base = import.meta.env.BASE_URL.replace(/\/$/, '');
  return base ? `${base}${pathname}` : pathname;
}

function App() {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const {
    league, credentials, isLoading, error, progress, load, refresh, clear, enterGuest, updateGuest,
    seasonFallbackNotice, dismissSeasonFallbackNotice,
  } = useLeague();
  const { playLoadComplete, playError } = useSounds();
  const prevLeagueRef = useRef<typeof league>(null);
  // The URL year that's currently being satisfied. Prevents the URL-watch
  // effect from re-firing on the same value (e.g. after a manual load completes
  // and updates league.season, which would otherwise look like a "change").
  const handledYearRef = useRef<number | null>(null);
  // ?league=sleeper:<id> / ?league=espn:<id> makes any URL a shareable league
  // link. Sleeper's API is public and CORS-open, so its leagues load for
  // whoever opens the link. ESPN public leagues load the same way through the
  // proxy; a PRIVATE ESPN league can't (cookies never ride in a URL), so its
  // link degrades to the connect form with the league prefilled — the
  // recipient adds their own cookies and is in. Yahoo needs OAuth, so no
  // param to SHARE. `?league=yahoo:<league_key>` exists only so a RELOAD of a
  // loaded Yahoo league comes back up (it loads for the logged-in owner and
  // nobody else); it is kept on the URL but never offered as a share link.
  // The ref remembers targets this session already tried so a failed
  // load — or a deliberate "change league" with the param still in the URL —
  // doesn't re-load in a loop.
  const shareTarget = useMemo(() => {
    const param = searchParams.get('league');
    const match = param ? /^(sleeper|espn|yahoo):([\w.]+)$/.exec(param) : null;
    if (!match) return null;
    const platform = match[1] as 'sleeper' | 'espn' | 'yahoo';
    // Yahoo league keys look like 461.l.12345; the others are all digits.
    if (!(platform === 'yahoo' ? /^\d+\.l\.\d+$/ : /^\d+$/).test(match[2])) return null;
    return { platform, id: match[2], key: match[0] };
  }, [searchParams]);
  const attemptedShareRef = useRef<string | null>(null);
  // OAuth callback runs once per browser navigation. StrictMode would otherwise
  // double-invoke the effect and the second pass would see no stored state
  // (validateOAuthState consumes it) and report a bogus CSRF failure.
  const oauthHandledRef = useRef(false);
  // Yahoo login status for the header control. The OAuth redirect is a full
  // page load, so a fresh mount always reads the latest token state.
  const [yahooConnected, setYahooConnected] = useState(isAuthenticated);
  // A rejected refresh token clears the tokens deep inside yahooFetch, which
  // this state cannot see. Re-read it whenever a load starts, ends, or fails
  // so the header stops claiming a login that is gone.
  useEffect(() => {
    setYahooConnected(isAuthenticated());
  }, [league, error, isLoading]);
  // The partial-load notice is derived from the loaded league; remember which
  // message the user dismissed so a refresh that still has gaps can re-show it.
  const [dismissedIncomplete, setDismissedIncomplete] = useState<string | null>(null);
  const incompleteNotice =
    league && !league.isGuest && league.loadIncomplete && league.loadIncomplete !== dismissedIncomplete
      ? league.loadIncomplete
      : null;

  // Reveal the app once mounted. The homepage (and the other prerendered
  // routes) ship static markup that createRoot() discards and rebuilds on mount
  // - it does not hydrate - so keeping #root at opacity 0 until after that first
  // commit hides the teardown, and the load reads as a clean fade instead of a
  // flash. Runs once; in-app navigation keeps #root visible. Double rAF so the
  // opacity-0 frame paints before the flip and the CSS transition can animate.
  useEffect(() => {
    const id = requestAnimationFrame(() =>
      requestAnimationFrame(() => document.documentElement.classList.add('app-ready')),
    );
    return () => cancelAnimationFrame(id);
  }, []);

  // Per-page document titles so tabs and browser history are tellable apart.
  useEffect(() => {
    const rankPos = location.pathname.startsWith('/rankings/')
      ? posForSlug(location.pathname.slice('/rankings/'.length).replace(/\/+$/, ''))
      : undefined;
    const page = rankPos ? `${labelForPos(rankPos)} Rankings` : PAGE_TITLES[location.pathname];
    document.title = page
      ? `${page} · Fantasy Football Analyzer`
      : 'Fantasy Football Analyzer';
    // Sanitized, path-only page_view (gtag's automatic one is disabled so the
    // token-bearing /yahoo-success URL never reaches GA). Fires per SPA route.
    Analytics.pageView(location.pathname);
  }, [location.pathname]);

  // Play sounds on league load success/error
  useEffect(() => {
    if (league && !prevLeagueRef.current) {
      playLoadComplete();
    }
    if (error && !prevLeagueRef.current) {
      playError();
    }
    prevLeagueRef.current = league;
  }, [league, error, playLoadComplete, playError]);

  // Clear an abandoned Yahoo OAuth stash on a fresh app load. The stash can
  // carry ESPN cookies (so the league reloads after the round trip); if the user
  // abandoned the flow it would otherwise linger in localStorage. A legitimate
  // return mounts on /yahoo-success, where the handler below consumes it instead.
  useEffect(() => {
    const path = window.location.pathname;
    if (path !== '/yahoo-success' && path !== '/yahoo-error') takeOAuthReturn();
  }, []);

  // Handle Yahoo OAuth callback. Guarded by oauthHandledRef so React 18
  // StrictMode's double-invoke (and any subsequent location changes) don't
  // re-run the handler — validateOAuthState consumes the stored state, so a
  // second pass would always report a bogus CSRF failure.
  useEffect(() => {
    const path = location.pathname;
    if (path !== '/yahoo-success' && path !== '/yahoo-error') return;
    if (oauthHandledRef.current) return;
    oauthHandledRef.current = true;

    const search = new URLSearchParams(location.search);

    if (path === '/yahoo-success') {
      // Tokens ride in the URL fragment (never sent to the server or in a
      // Referer header); state stays in the query. See api/yahoo-callback.js.
      // Tokens in the query string are never accepted: the callback has sent
      // them in the fragment for months, and a query copy would leak.
      const hashParams = new URLSearchParams(location.hash.replace(/^#/, ''));
      const tokensParam = hashParams.get('tokens');
      const stateParam = search.get('state');

      // Validate CSRF state
      if (!stateParam || !validateOAuthState(stateParam)) {
        // The state lives in sessionStorage, so this is almost always the
        // return landing in a different tab or window from the one that
        // started the login (or storage being blocked), not an attack. Say
        // so instead of silently dropping the user on the home page looking
        // logged out (Sentry 2026-09-03). An expected condition the user is
        // told about, so a warning: an error opens a to-do in the owner's
        // dashboard and, sent as a bare string, Sentry titled it after a
        // minified function ("wd", 2026-12-05).
        logger.warn('Yahoo OAuth CSRF validation failed');
        clearOAuthState();
        takeOAuthReturn(); // discard the stash so a later login can't replay it
        playError();
        window.alert(
          'Yahoo sent you back to a different tab than the one that started the login, so it could not be verified. Try connecting again from this tab.',
        );
        navigate('/', { replace: true });
        return;
      }

      if (tokensParam) {
        try {
          const tokens = JSON.parse(decodeURIComponent(tokensParam));
          saveTokens(tokens);
          setYahooConnected(true);
        } catch (e) {
          // The redirect looked successful but the payload was unreadable, so
          // the login did not actually complete. Say so instead of dropping
          // the user back on the form looking connected when they aren't.
          logger.error('Failed to parse Yahoo tokens:', e);
          playError();
          window.alert('Yahoo login did not complete. Please try connecting again.');
        }
      }
      // A header-initiated login stashed where the user was: reload that
      // league (instant on a cache hit) and put them back on the same page.
      const ret = takeOAuthReturn();
      if (ret?.credentials) {
        // The stash deliberately carries no ESPN cookies (see
        // handleYahooConnect); a private ESPN league re-hydrates them from
        // the same-tab sessionStorage copy persisted at connect time.
        if (ret.credentials.platform === 'espn' && !ret.credentials.espnS2) {
          const stored = loadESPNCredentials(ret.credentials.leagueId);
          if (stored) ret.credentials = { ...ret.credentials, ...stored };
        }
        load(ret.credentials)
          .then(loaded => navigate(
            ret.path || (isEmptyPreseason(loaded) ? '/draft-room' : '/draft'),
            { replace: true },
          ))
          .catch(err => {
            logger.error('Failed to restore league after Yahoo login:', err);
            navigate('/', { replace: true });
          });
        return;
      }
      // Use react-router navigate so the router's basename is preserved.
      // A raw window.history.replaceState('/') would strip the GitHub Pages
      // basename and leave the user on a 404.
      navigate('/', { replace: true });
    } else if (path === '/yahoo-error') {
      const errorMsg = search.get('error');
      logger.error('Yahoo OAuth error:', errorMsg);
      clearOAuthState();
      takeOAuthReturn(); // discard the stash; the login never completed
      // Tell the user the login failed; otherwise they just bounce back to the
      // form with no idea Yahoo rejected the attempt.
      playError();
      window.alert('Yahoo login failed. Please try connecting again.');
      navigate('/', { replace: true });
    }
  }, [location, navigate, load, playError]);

  const handleLoadLeague = async (credentials: LeagueCredentials) => {
    let loaded = await load(credentials);
    // Stay on the form when the load failed; the error renders there.
    if (!loaded) return;
    // A Sleeper league id is pinned to one season, so a saved id keeps
    // landing on last year even after the league renews. Follow the renewal
    // so connecting lands on the newest season that exists. Only from last
    // season: pasting a genuinely old id is a deliberate history visit, and
    // the year dropdown still reaches every season either way. "Last season"
    // is relative to the draft season (POOL_SEASON), not the calendar year:
    // in January the calendar has rolled but the season has not, and the
    // calendar-year check would probe for a renewal that can't exist yet.
    if (loaded.platform === 'sleeper' && loaded.season === POOL_SEASON - 1) {
      const successor = await findSuccessorLeague(loaded.id, loaded.season);
      if (successor) {
        logger.debug('[App] Sleeper league renewed; following to', successor.season);
        const next = await load({ platform: 'sleeper', leagueId: successor.leagueId });
        if (next) {
          loaded = next;
        } else {
          // The failed follow clobbered the hook's state (league null, error
          // set, refresh() aimed at the successor). Reload the original (a
          // cache hit, so instant) so the user lands on the league that did
          // load instead of bouncing back to the form.
          const restored = await load(credentials);
          if (!restored) return;
          loaded = restored;
        }
      }
    }
    // Remember the connection (public identifiers only) so the form comes
    // prefilled next visit. The loaded league's values, not the form's, so a
    // mistyped id is never saved and a followed renewal saves the newest id.
    rememberConnection(loaded.platform, loaded.id, loaded.season);
    if (isEmptyPreseason(loaded)) {
      // A fresh connect landing on the Draft Room's setup form otherwise
      // gives no sign the connect worked (off-season: no draft data to show
      // yet). The flag rides in navigation state, not the URL, so it
      // doesn't survive a manual refresh or reappear on later visits to
      // /draft-room.
      navigate('/draft-room', { state: { justConnected: true } });
    } else {
      navigate('/draft');
    }
  };

  // Guest mode: synthesize a league from picked settings (no fetch) and jump
  // straight to the chosen surface. The route guards treat a guest league like
  // any loaded league for /rankings and /draft-room.
  const handleEnterGuest = useCallback((settings: GuestSettings, dest: GuestDest) => {
    enterGuest(settings);
    navigate(`/${dest}`);
  }, [enterGuest, navigate]);

  // Header Yahoo control: connect from anywhere in the app (the login powers
  // the draft board's live Yahoo prices even for Sleeper/ESPN leagues).
  const handleYahooConnect = useCallback(async () => {
    try {
      Analytics.connectAttempt('yahoo');
      const authUrl = await getAuthUrl();
      // Strip the ESPN session cookies before stashing: the stash lives in
      // localStorage across the redirect, and an abandoned login would leave
      // espn_s2/SWID on disk — breaking the session-only promise. The return
      // handler re-hydrates them from the per-league sessionStorage copy,
      // which survives a same-tab redirect (security review, 2026-08-31).
      const stashableCredentials = credentials
        ? { ...credentials, espnS2: undefined, swid: undefined }
        : undefined;
      saveOAuthReturn({
        path: location.pathname + location.search,
        credentials: stashableCredentials,
      });
      window.location.href = authUrl;
    } catch (err) {
      logger.error('Failed to start Yahoo login:', err);
      playError();
      window.alert('Could not start Yahoo login. Please try again.');
    }
  }, [credentials, location.pathname, location.search, playError]);

  const handleYahooDisconnect = useCallback(() => {
    if (!window.confirm('Disconnect Yahoo? You will need to log in again to load your Yahoo leagues.')) return;
    clearTokens();
    setYahooConnected(false);
  }, []);

  // Dropdown click → load the picked season and reflect it in the URL so back
  // / forward and shareable links work. The URL update fires the watch effect
  // below, but handledYearRef short-circuits the double-load. One navigate
  // call owns both the pathname and the query: setSearchParams resolves its
  // relative "?" against the location captured at render, so pairing it with
  // a same-tick navigate elsewhere (the Draft Room exit) silently clobbered
  // the path change.
  const handlePickSeason = useCallback(async (option: SeasonOption) => {
    if (!credentials) return;
    handledYearRef.current = option.year;
    const next = credentialsForSeason(credentials, option);
    // A real season picked from the Draft Room lands on the season view;
    // from any other page the pick stays put.
    const pathname = location.pathname === '/draft-room' ? '/draft' : location.pathname;
    const params = new URLSearchParams(location.search);
    params.set('year', String(option.year));
    navigate(`${pathname}?${params.toString()}`);
    const loaded = await load(next);
    // Picking the not-yet-played season (platforms create it at renewal)
    // lands in the Draft Room; every other page would be empty. Replace the
    // ?year entry just pushed above (and keep the param) so Back skips the
    // empty page and returns to the season the user came from.
    if (isEmptyPreseason(loaded)) {
      navigate(`/draft-room?year=${option.year}`, { replace: true });
    }
  }, [credentials, load, navigate, location.pathname, location.search]);

  // The draft-prep banner's jump: the one-click version of picking the draft
  // season in the year dropdown and heading to the Draft Room. If the
  // platform has a season at or past the pool's draft year, load it (so the
  // room preps against the renewed league); either way land on /draft-room,
  // which targets the bundled pool's season regardless of league.season.
  const handleOpenDraftPrep = useCallback(async () => {
    if (credentials && league) {
      try {
        const seasons = await loadSeasons(credentials, league);
        const target = seasons
          .filter(s => s.year >= POOL_SEASON && s.year !== league.season)
          .sort((a, b) => a.year - b.year)[0];
        if (target) {
          // Mark the year handled only when its load actually landed: a
          // failed load with ?year= already claimed would leave the URL
          // asserting a season that never loaded, with the watch effect
          // muted. On failure, fall through to the plain jump — the room
          // targets the pool's season either way.
          const loaded = await load(credentialsForSeason(credentials, target));
          if (loaded) {
            handledYearRef.current = target.year;
            navigate(`/draft-room?year=${target.year}`);
            return;
          }
        }
      } catch (err) {
        // The room still works against the loaded league; don't block the jump.
        logger.warn('[App] Draft-prep season lookup failed:', err);
      }
    }
    navigate('/draft-room');
  }, [credentials, league, load, navigate]);

  // Back/forward (or direct link) changes ?year= → resolve year → load. We
  // use the seasons cache so this doesn't refetch the chain on every nav.
  useEffect(() => {
    if (!league || !credentials) return;
    const yearParam = searchParams.get('year');
    if (!yearParam) {
      handledYearRef.current = league.season;
      return;
    }
    const targetYear = parseInt(yearParam);
    if (!Number.isFinite(targetYear)) return;
    if (targetYear === league.season) {
      handledYearRef.current = targetYear;
      return;
    }
    if (handledYearRef.current === targetYear) return;
    handledYearRef.current = targetYear;

    (async () => {
      try {
        const seasons = await loadSeasons(credentials, league);
        const match = seasons.find(s => s.year === targetYear);
        if (!match) {
          // Almost always a hand-edited or shared link with a year this league
          // doesn't have. Tell the user instead of quietly leaving them on a
          // different season than the URL asked for.
          logger.warn('[App] URL year not reachable from current league:', targetYear);
          window.alert(`The ${targetYear} season isn't available for this league. Showing ${league.season} instead.`);
          return;
        }
        await load(credentialsForSeason(credentials, match));
      } catch (err) {
        logger.warn('[App] Failed to resolve URL year:', err);
        window.alert(`Could not load the ${targetYear} season. Showing ${league.season} instead.`);
      }
    })();
  }, [searchParams, league, credentials, load]);

  // Load the share-link league (also what makes a reload of a deep link like
  // /awards?league=sleeper:… come back up with the league instead of bouncing
  // to the connect form).
  useEffect(() => {
    if (!shareTarget) return;
    if (attemptedShareRef.current === shareTarget.key) return;
    if (
      league && !league.isGuest &&
      league.platform === shareTarget.platform && league.id === shareTarget.id
    ) {
      // Already showing the linked league; just don't try again later.
      attemptedShareRef.current = shareTarget.key;
      return;
    }
    if (isLoading) return;
    attemptedShareRef.current = shareTarget.key;
    // Yahoo restores only for a logged-in browser: the league needs OAuth, so
    // a visitor without a session gets the connect form on the Yahoo tab
    // (remembered connection) to log in, instead of a doomed 401 load.
    if (shareTarget.platform === 'yahoo' && !isAuthenticated()) {
      rememberConnection('yahoo', shareTarget.id, new Date().getFullYear());
      navigate('/', { replace: true });
      return;
    }
    // Cookies never ride in the URL, but this tab may already hold them: a
    // private ESPN league connected earlier this session persisted its
    // espn_s2/SWID to sessionStorage. Reuse them so a reload of the share
    // link (or a stale-cache refresh) loads straight through instead of
    // 401ing and bouncing to the connect form for one more click.
    const stored = shareTarget.platform === 'espn' ? loadESPNCredentials(shareTarget.id) : undefined;
    // A Yahoo reload is a cache hit (leagueCache matches Yahoo by id alone and
    // renders instantly, refreshing in the background once stale), so it only
    // costs the full ~150-call enrichment when nothing usable is cached.
    load({
      platform: shareTarget.platform,
      leagueId: shareTarget.id,
      ...(shareTarget.platform === 'espn' ? { season: new Date().getFullYear(), ...stored } : {}),
    }).then(loaded => {
      // Prefill the connect form for next visit, same as a manual connect.
      if (loaded) {
        rememberConnection(loaded.platform, loaded.id, loaded.season);
      } else if (shareTarget.platform === 'yahoo') {
        // Session lapsed or Yahoo refused: the connect form (Yahoo tab,
        // remembered connection) is where they log in again.
        rememberConnection('yahoo', shareTarget.id, new Date().getFullYear());
        navigate('/', { replace: true });
      } else if (shareTarget.platform === 'espn') {
        // A cookie-less load of a private ESPN league fails by design. The
        // link still earns its keep: land on the connect form with the
        // platform and league id prefilled (the same remembered-connection
        // path a manual connect uses), where useLeague's error explains the
        // cookies. The recipient adds their own two values and is in.
        rememberConnection('espn', shareTarget.id, new Date().getFullYear());
        navigate('/', { replace: true });
      }
    });
  }, [shareTarget, league, isLoading, load, navigate]);

  // A share-link load that hasn't resolved yet. While true, route guards show
  // a spinner instead of redirecting, so /awards?league=… lands on /awards
  // once the league arrives rather than bouncing home first.
  const shareLoadPending =
    !!shareTarget &&
    (attemptedShareRef.current !== shareTarget.key || isLoading) &&
    !(
      league && !league.isGuest &&
      league.platform === shareTarget.platform && league.id === shareTarget.id
    );

  // Keep the share param on the URL while a Sleeper league is loaded, so the
  // address bar is always a copyable share link. In-app navigations (NavLink)
  // drop the query string; re-add it with a replace so history stays clean.
  //
  // Circuit breaker: Sentry caught this effect oscillating on /awards until
  // WebKit's SecurityError (100 replaceState calls per 10s) took the page
  // down. A healthy pass rewrites once and the guard below then sees its own
  // param; many rewrites in a window means the write isn't sticking (another
  // URL writer, or a league identity flapping mid-load), so stop rewriting —
  // the share link is a nicety, never worth crashing the page — and report
  // one diagnosable event with the wanted-vs-actual param.
  const shareRewriteRef = useRef({ windowStart: 0, count: 0, tripped: false, lastPath: '' });
  useEffect(() => {
    // sleeper and espn both keep the param (espn links degrade to a
    // prefilled connect form for private leagues — still worth copying).
    // yahoo keeps it too, but only so a reload restores the league (the
    // restore needs this browser's login); it is not a share link.
    // The param NEVER carries credentials, only the public league id.
    if (!league || league.isGuest) return;
    const wanted = `${league.platform}:${league.id}`;
    const path = location.pathname;
    if (path === '/yahoo-success' || path === '/yahoo-error') return;
    // '/' is not a surface a connected league can sit on — it renders nothing
    // but the redirect below — so the param can only ever land on a URL the
    // user is already leaving. Writing it there is what pinned the app to the
    // blank home route; there is nothing to share here either way.
    if (path === '/') return;
    // React Router 7 commits location updates inside startTransition, so
    // useLocation() lags a navigate() that has ALREADY written history. A
    // rewrite built from the lagging value navigates back to the old path and
    // cancels the redirect that was in flight — which is exactly what happened
    // on connect: handleLoadLeague pushed /draft, this effect replaced it with
    // /?league=…, and the home route's <Navigate> (whose effect deps never
    // change) never fired again, leaving the app parked on / rendering nothing
    // under the header. Skip the pass; a settled location re-runs this effect.
    if (window.location.pathname !== routerPathToUrl(path)) return;
    const params = new URLSearchParams(location.search);
    if (params.get('league') === wanted) return;
    // A share link for a DIFFERENT league is still loading: the param on the
    // URL is the one the user navigated with, not ours to overwrite. Rewriting
    // here stomps the share id mid-load (and fights the load's own league
    // flip, one suspected source of the rewrite-loop events on /). Once the
    // load settles, this effect re-runs and writes the final id.
    if (shareLoadPending) return;
    const breaker = shareRewriteRef.current;
    if (breaker.tripped) return;
    const now = Date.now();
    // Ordinary navigation lands here once per click (NavLink drops the query
    // string), so only same-path rewrites count toward the loop: a genuine
    // oscillation rewrites one path over and over, while healthy browsing
    // changes it. Without this, ~9 quick nav clicks tripped the breaker and
    // filed a false "rewrite loop" event.
    if (path !== breaker.lastPath || now - breaker.windowStart > 10_000) {
      breaker.lastPath = path;
      breaker.windowStart = now;
      breaker.count = 0;
    }
    breaker.count += 1;
    if (breaker.count > 8) {
      breaker.tripped = true;
      logger.error('[App] Share-param rewrite loop detected; leaving the URL alone', {
        pathname: path,
        wanted,
        actual: params.get('league'),
        // The ids above get scrubbed before Sentry, so record the relations
        // that identify the other writer: is the URL's param the share id
        // this session already tried (a league-identity flap), and was a
        // league load in flight while the fight happened?
        actualIsAttemptedShare: params.get('league') === attemptedShareRef.current,
        loading: isLoading,
      });
      return;
    }
    params.set('league', wanted);
    navigate(`${path}?${params.toString()}`, { replace: true });
  }, [league, location.pathname, location.search, navigate, shareLoadPending, isLoading]);

  // Neither of the 2026-09-06 bugs raised a single error event: the app
  // rendered null forever and graded a board wrong, both without throwing, so
  // the first report came from Reddit rather than Sentry. This catches the
  // routing half of that class. '/' with a real league loaded is a pure
  // redirect - nothing renders there - so still being on it a beat later means
  // something cancelled the redirect and the user is looking at a blank page
  // under the header. Fires at most once per session; logger.error scrubs and
  // throttles on the way to Sentry.
  const strandReportedRef = useRef(false);
  useEffect(() => {
    if (strandReportedRef.current) return;
    if (!league || league.isGuest || location.pathname !== '/') return;
    const timer = setTimeout(() => {
      if (strandReportedRef.current) return;
      // History already left '/' and the router is still committing it (the
      // startTransition lag above), held there while the next page's chunk
      // downloads. A slow phone took over 2s on connect and false-alarmed
      // (iOS Safari, 2026-10-20). A settled location re-runs this effect.
      if (window.location.pathname !== routerPathToUrl('/')) return;
      strandReportedRef.current = true;
      logger.error('[App] Stranded on the home route with a league loaded', {
        // No ids: the league is identifiable and Sentry scrubs them anyway.
        // These are the relations that say WHO cancelled the redirect.
        platform: league.platform,
        search: location.search.replace(/=[^&]*/g, '=…'),
        loading: isLoading,
        emptyPreseason: isEmptyPreseason(league),
      });
    }, 2000);
    return () => clearTimeout(timer);
  }, [league, location.pathname, location.search, isLoading]);

  // Data pages require a real (non-guest) league. Guests get redirected to
  // Rankings; no league at all goes home. The render callback receives the
  // narrowed, non-null league.
  const dataRoute = (render: (league: League) => ReactNode): ReactNode => {
    if (league && !league.isGuest) return render(league);
    if (shareLoadPending) {
      return (
        <div style={{ display: 'flex', justifyContent: 'center', padding: '4rem' }}>
          <div className="spinner" />
        </div>
      );
    }
    return <Navigate to={league?.isGuest ? '/rankings' : '/'} replace />;
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', minHeight: '100vh' }}>
      <a href="#main-content" className="skip-nav">Skip to main content</a>
      <Header
        leagueName={league && !league.isGuest ? league.name : undefined}
        platform={league && !league.isGuest ? league.platform : undefined}
        league={league}
        isGuest={!!league?.isGuest}
        onChangeLeague={clear}
        onRefresh={league && !league.isGuest ? refresh : undefined}
        isRefreshing={isLoading && !!league && !league.isGuest}
        yahooConnected={yahooConnected}
        onYahooConnect={handleYahooConnect}
        onYahooDisconnect={handleYahooDisconnect}
        yearSelector={league && credentials ? (
          <YearSelector
            league={league}
            credentials={credentials}
            onPick={handlePickSeason}
            disabled={isLoading}
          />
        ) : undefined}
      />

      {league?.isGuest && location.pathname !== '/' && (
        <GuestBanner onConnect={() => { clear(); navigate('/'); }} />
      )}

      {/* Old season on screen, new draft pool bundled: the one-click bridge
          to mock drafts. Hidden in the Draft Room itself (already there) and
          while a season switch is in flight. */}
      {league && !league.isGuest && !isLoading && league.season < POOL_SEASON &&
        location.pathname !== '/draft-room' && (
          <DraftPrepBanner
            draftSeason={POOL_SEASON}
            leagueSeason={league.season}
            onOpen={handleOpenDraftPrep}
          />
        )}

      {seasonFallbackNotice && (
        <SeasonFallbackNotice message={seasonFallbackNotice} onDismiss={dismissSeasonFallbackNotice} />
      )}

      {/* Same small notice for a Yahoo load that came back with gaps. */}
      {incompleteNotice && !seasonFallbackNotice && (
        <SeasonFallbackNotice message={incompleteNotice} onDismiss={() => setDismissedIncomplete(incompleteNotice)} />
      )}

      <main id="main-content" style={{ flex: 1, position: 'relative' }}>
        {isLoading && league && (
          <SeasonLoadingOverlay
            season={
              credentials?.season && credentials.season !== league.season
                ? credentials.season
                : undefined
            }
            progress={progress}
          />
        )}
        <RouteErrorBoundary resetKey={location.pathname}>
        <Suspense fallback={<div style={{ display: 'flex', justifyContent: 'center', padding: '4rem' }}><div className="spinner" /></div>}>
        {/* Keyed on pathname so each route swap gets a fresh entrance fade
            (pageIn, in index.css). Entrance-only - no exit orchestration. */}
        <div key={location.pathname} className="page-in">
        <Routes>
          <Route
            path="/"
            element={
              league && !league.isGuest ? (
                // Keyed on the location so the redirect re-fires on every
                // arrival at '/'. <Navigate> resolves an absolute path, so its
                // effect deps never change and it otherwise fires exactly once
                // per mount: anything that put the URL back on '/' left the
                // league loaded, the nav hidden, and the page blank for good.
                <Navigate key={location.key} to={isEmptyPreseason(league) ? '/draft-room' : '/draft'} replace />
              ) : (
                // No league, or a guest visiting home: show the connect form
                // and guest entry. This is also where the header's "Connect
                // your league" CTA lands a guest.
                <HomePage
                  onLoadLeague={handleLoadLeague}
                  onGuest={handleEnterGuest}
                  isLoading={isLoading}
                  error={error}
                  progress={progress}
                />
              )
            }
          />

          {/* Public draft-prep surfaces: a no-league visit auto-enters guest
              mode so these URLs work without logging in (and stay crawlable). */}
          <Route
            path="/draft-room"
            element={league ? (
              // Key on the league fingerprint so a year switch (Header
              // YearSelector) or a guest-settings change, which swaps `league`
              // in place without unmounting this route, remounts the Draft Room
              // with fresh config. useDraftRoom derives config only on mount, so
              // without this the board keeps the previous league's teams /
              // scoring / roster slots. (league.season covers ESPN/Yahoo year
              // switches that keep the same id; leagueKeyFor uses POOL_SEASON.)
              // The key digests ALL of rosterSlots (not just SUPERFLEX) plus
              // the draft type: a background refresh that corrects the slots
              // (e.g. after the 2026-08-31 ESPN lineup fix) must reach an
              // open setup screen, and QB/RB/FLEX changes were invisible to
              // the old key.
              <DraftRoomPage
                key={`${league.platform}:${league.id}:${league.season}:${league.totalTeams}:${league.scoringType}:${league.draftType ?? ''}:${Object.entries(league.rosterSlots ?? {}).map(([k, v]) => `${k}${v}`).join('.')}`}
                league={league}
                justConnected={!!(location.state as { justConnected?: boolean } | null)?.justConnected}
              />
            ) : <GuestAutoEnter onEnter={enterGuest} />}
          />
          <Route
            path="/rankings"
            element={league ? <RankingsPage league={league} onUpdateGuest={updateGuest} /> : <GuestAutoEnter onEnter={enterGuest} />}
          />
          {/* Where each site's draft market disagrees with the consensus.
              Public like /rankings: needs only the bundled pool. */}
          <Route
            path="/values"
            element={league ? <ValuesPage league={league} onUpdateGuest={updateGuest} /> : <GuestAutoEnter onEnter={enterGuest} />}
          />
          {/* Day/week movement on the consensus board. Public like /rankings:
              needs only the bundled pool and its rolling rank history. */}
          <Route
            path="/trends"
            element={league ? <TrendsPage league={league} /> : <GuestAutoEnter onEnter={enterGuest} />}
          />
          {/* The route shipped as /shifts for under a day (2026-08-27) before
              the rename; keep any shared link working. */}
          <Route path="/shifts" element={<Navigate to="/trends" replace />} />
          {/* Per-position landing pages: /rankings/qb, /rb, /wr, /te, /k, /dst,
              /flex. Real prerendered files; unknown slugs fall back to /rankings. */}
          <Route
            path="/rankings/:variant"
            element={
              <RankingsVariantRoute
                league={league}
                onUpdateGuest={updateGuest}
                onEnterGuest={enterGuest}
              />
            }
          />

          {/* Public tool landing pages (prerendered) for high-intent queries
              the gated features serve but had no front door. */}
          <Route path="/trade-analyzer" element={<ToolLanding content={TOOL_LANDINGS['trade-analyzer']} />} />
          <Route path="/draft-grades" element={<ToolLanding content={TOOL_LANDINGS['draft-grades']} />} />

          {/* Privacy and terms: public, prerendered, linked from the footer. */}
          <Route path="/privacy" element={<LegalPage content={LEGAL_PAGES.privacy} />} />
          <Route path="/terms" element={<LegalPage content={LEGAL_PAGES.terms} />} />

          {/* Data pages need a real connection; guests get bounced to Rankings. */}
          <Route path="/draft" element={dataRoute(l => <DraftPage league={l} />)} />
          <Route path="/trades" element={dataRoute(l => <TradesPage league={l} />)} />
          <Route path="/waivers" element={dataRoute(l => <WaiversPage league={l} />)} />
          <Route path="/teams" element={dataRoute(l => <TeamsPage league={l} />)} />
          <Route path="/history" element={dataRoute(l => <HistoryPage league={l} />)} />
          <Route path="/awards" element={dataRoute(l => <AwardsPage league={l} />)} />
          <Route path="/luck" element={dataRoute(l => <LuckPage league={l} />)} />
          <Route path="/players" element={dataRoute(l => <PlayerJourneyPage league={l} />)} />

          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
        </div>
        </Suspense>
        </RouteErrorBoundary>
      </main>

      <footer className="site-footer">
        <div className="container">
          <p>
            Part of{' '}
            <a
              href="https://krool.github.io/"
              target="_blank"
              rel="noopener noreferrer"
              className="footer-link"
            >
              Krool World
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                <polyline points="15 3 21 3 21 9" />
                <line x1="10" y1="14" x2="21" y2="3" />
              </svg>
            </a>
          </p>
          <p className="footer-legal">
            <Link to="/privacy">Privacy</Link>
            <Link to="/terms">Terms</Link>
            <a href="https://ko-fi.com/kroolworld" target="_blank" rel="noopener noreferrer">Donate</a>
          </p>
          {/* Yahoo's API agreement requires this wherever its data shows:
              a Yahoo league, and the draft-prep boards, which carry Yahoo's
              ADP and auction values for every visitor. */}
          {((league?.platform === 'yahoo' && !league.isGuest) || showsYahooMarket(location.pathname)) && (
            <p className="footer-attribution">Fantasy data provided by Yahoo Fantasy</p>
          )}
        </div>
        {/* Build version. Only rendered in deployed builds where
            VITE_BUILD_TIME is injected; in `vite dev` the env var is
            undefined and showing "vdev" is just noise. */}
        {import.meta.env.VITE_BUILD_TIME && (
          <span className="footer-version">v{import.meta.env.VITE_BUILD_TIME}</span>
        )}
      </footer>
    </div>
  );
}

export default App;
