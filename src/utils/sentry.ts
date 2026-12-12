import * as Sentry from '@sentry/react';

// Production error reporting. The homepage manifesto promises only "anonymized
// error logs", so nothing that could identify a user or carry a credential is
// allowed to leave the browser: every payload is scrubbed in beforeSend before
// it reaches Sentry. Disabled in dev and whenever no DSN is configured, so the
// SDK is a no-op until VITE_SENTRY_DSN is set on the build.
//
// The DSN is a public client key (safe to ship in the bundle). It is not
// committed: CI passes it from the VITE_SENTRY_DSN repo variable, and a local
// break-glass deploy reads .env.production.local. A clone builds dark.

const DSN = import.meta.env.VITE_SENTRY_DSN;
// The repo is public and the built site has been re-hosted elsewhere with
// this DSN baked in (a *.web.app mirror reported a stale-chunk error on
// 2026-08-30). Only the real production origin gets to spend the quota.
const PRODUCTION_HOST = 'fantasyfootballanalyzer.app';
export function isProductionHost(hostname: string): boolean {
  return hostname === PRODUCTION_HOST || hostname === `www.${PRODUCTION_HOST}`;
}
const ENABLED =
  Boolean(DSN) &&
  import.meta.env.PROD &&
  typeof window !== 'undefined' &&
  isProductionHost(window.location.hostname);

const REDACTED = '[redacted]';

// Object keys whose values are credentials or secrets. ESPN sends s2/SWID and
// Yahoo sends OAuth tokens; if any of these ever land in an event we drop the
// value, not just mask part of it.
const SENSITIVE_KEY = /s2|swid|cookie|token|auth|secret|password|credential|session/i;

// A SWID is a GUID; espn_s2 and Yahoo tokens are long opaque blobs that ride in
// query strings (OAuth codes, league lookups). Redact both wherever a raw
// string slips through (messages, breadcrumb urls, stack frame filenames).
// Exported for tests: the "anonymized error logs" promise rests on this.
export function scrubString(value: string): string {
  return value
    // The OAuth return puts the whole token payload in the URL fragment
    // (#tokens=<urlencoded JSON>). The key=value rule below misses it (the
    // payload is URL-encoded, so there's no literal `access_token=`), and
    // the query-string rule only catches it when a `?` happens to precede
    // the fragment. Redact the fragment payload directly.
    .replace(/#tokens=[^\s"']+/gi, '#tokens=' + REDACTED)
    // Drop query strings entirely: league ids, oauth codes, access tokens.
    .replace(/\?[^\s"']+/g, '?' + REDACTED)
    // SWID-style GUIDs, with or without the wrapping braces.
    .replace(/\{?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}?/gi, REDACTED)
    // Credential assignments outside a query string: a cookie header
    // (`espn_s2=...; SWID=...`) or a token spilled into an error message. The
    // query-string and GUID rules above miss these (espn_s2 and Yahoo tokens
    // are base64 blobs, not GUIDs, and a cookie has no leading `?`), so redact
    // the value of any known credential key wherever `key=value` appears.
    .replace(
      /\b(espn_s2|swid|access_token|refresh_token|oauth_token|code|tokens)=[^\s;"'&]+/gi,
      '$1=' + REDACTED,
    )
    // Bare numeric league ids interpolated into messages or breadcrumb paths
    // (e.g. "Could not load season for league 1086342..." or "/leagues/123456/").
    // These are re-identifying, carry no `?` or `key=`, and are not GUIDs, so the
    // rules above miss them. ESPN league ids run ~8 digits, Sleeper ids ~18; the
    // 7+ floor clears those while leaving years, weeks, scores, and HTTP statuses.
    .replace(/\b\d{7,}\b/g, REDACTED);
}

// Recursively scrub an arbitrary structure: redact sensitive keys outright,
// run every string through scrubString. Used for the whole Sentry event and
// for any extra context we attach by hand. Exported for tests.
export function scrub<T>(value: T): T {
  if (typeof value === 'string') return scrubString(value) as T;
  if (Array.isArray(value)) return value.map(scrub) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEY.test(k) ? REDACTED : scrub(v);
    }
    return out as T;
  }
  return value;
}

// scrub() for a whole event, keeping its release. The release is the build's
// short commit sha, which the source maps are uploaded under and which
// identifies no one. A sha made only of digits (about 1 build in 27) matched
// the numeric-id rule above and reported as "[redacted]", so that build's
// errors matched no source maps (3387695 was one; 2026-12-11).
export function scrubEvent<T extends { release?: string }>(event: T): T {
  const out = scrub(event);
  if (typeof event.release === 'string') out.release = event.release;
  return out;
}

// Expected churn, not actionable signal, and reporting it only drains the
// free-tier quota:
//   - Stale-chunk failures after a redeploy: a visitor on an old tab asks for a
//     chunk hash the new build rehashed away. The app already self-heals these
//     (importChunk's retry and reload, the vite:preloadError reload in main.tsx for
//     stylesheets, and RouteErrorBoundary's manual
//     Reload), so the report adds noise without a fix. Each browser phrases the
//     failure differently, hence the alternation; "unable to preload css" is the
//     stylesheet-chunk variant.
//   - Dropped third-party fetches: a user's network blip, an ad blocker, or a
//     momentary upstream 5xx/CORS. "Load failed" (WebKit) and "Failed to fetch"
//     (Chrome) are the bare network-failure messages, raised only when the
//     request never completed. Every caller already degrades gracefully. A real
//     server error returns a response and throws a descriptive message instead
//     (e.g. "Sleeper season stats 2024: 500"), so this never masks an API bug.
//   - An Event object rejected as a promise: "Event `CustomEvent`
//     (type=unhandledrejection) captured as promise rejection". Nothing in
//     this app rejects with an Event; it comes from scripts injected by
//     in-app browsers (Reddit's iOS webview, 2026-09-06) and extensions,
//     and carries no stack to act on.
//   - An undefined `_0x…` name: hex names are javascript-obfuscator's
//     signature, carried by extension and adware scripts. Vite's minifier never
//     emits them, so it is never this app (Sentry 2026-11-18, culprit
//     `_0x2355aa(<anonymous>)`).
const BENIGN_ERROR =
  /(failed to fetch|error loading) dynamically imported module|importing a module script failed|loading chunk \d+ failed|unable to preload css|load failed|failed to fetch|networkerror when attempting to fetch|^event `\w+` \(type=\w+\) captured as promise rejection|\b_0x[0-9a-f]{4,} is not defined|can't find variable: _0x[0-9a-f]{4,}/i;

// Expected user-situation failures: the UI already explains each of these to
// the person who caused it, and there is nothing for us to fix, so reporting
// them just buries real regressions (they were most of the issue feed in
// 2026-08). Kept separate from BENIGN_ERROR because the shape is different:
// these are app-thrown errors with real stacks, dropped for what they mean,
// not for being network noise.
//   - ESPN private league / rejected cookies: the connect form's own guidance.
//   - ESPN 4xx: wrong league id or a season that doesn't exist (the History
//     and H2H loaders deliberately probe past seasons until one 404s; the
//     probe failing is the loop's exit condition, not a defect). The wrapper
//     messages ("[ESPN History] Could not load season X: <cause>") are
//     filtered by their inner cause on purpose, so a 5xx during the probe
//     still reports as platform breakage.
//   - Sleeper 404: a mistyped league id on the connect form.
//   - Yahoo access_denied: the user clicked Cancel on Yahoo's consent page.
//   - runtime.sendMessage: a browser extension messaging a closed tab.
//   - ESPN proxy "Malformed cookie" 400: a pasted cookie carrying a `;`
//     (the whole cookie string in one field). The form now strips that
//     before submit; the filter covers tabs still on the older form.
// Yahoo's "not authorized" 403 (the 2026-08-22 per-app lockdown) is NOT
// filtered: access went live 2026-10-02, so that error now means real breakage.
const EXPECTED_USER_ERROR = new RegExp(
  [
    'this looks like a private league',
    'cookies were rejected \\(401\\)',
    // 429 is left out: a rate limit is ours to notice, not a user typo.
    'ESPN API error: 4(?!29)\\d\\d',
    '\\[ESPN\\] Proxy error \\(4(?!29)\\d\\d\\)',
    'Malformed cookie (value|header encoding): 400',
    'Sleeper API error: 404',
    'Yahoo OAuth error: access_denied',
    // Yahoo session lapsed (refresh token rejected, or no token at all): the
    // UI says "log in with Yahoo again". 401 is in the text on purpose so
    // useLeague's classifier and this filter can both tell it from an outage.
    'Token refresh failed \\(401\\)',
    'Not authenticated with Yahoo \\(401\\)',
    'Invalid call to runtime\\.sendMessage',
    // History/H2H season probes: the loop walks back through past seasons and
    // stops at the first one the platform refuses. ESPN only shares older
    // seasons with cookies (401), and Yahoo 403s a prior-season league the
    // user was not in. Both are the probe's exit, not a defect. The text stays
    // in the console, so it still shows as a breadcrumb on any later event.
    'ESPN only shares older seasons with your cookies \\(401\\)',
    'Yahoo API error: 403 - .*not in this league',
  ].join('|'),
  'i',
);

// True when the event's only signal is one of the benign messages above. Checks
// both the exception value (thrown Errors) and the top-level message (captured
// strings). Exported for tests.
export function isBenignError(event: Sentry.ErrorEvent): boolean {
  const fromException = event.exception?.values?.some(v => BENIGN_ERROR.test(v.value ?? '')) ?? false;
  const fromMessage = typeof event.message === 'string' && BENIGN_ERROR.test(event.message);
  return fromException || fromMessage;
}

// True when the event is an expected user situation (see EXPECTED_USER_ERROR).
// Exported for tests.
export function isExpectedUserError(event: Sentry.ErrorEvent): boolean {
  const fromException =
    event.exception?.values?.some(v => EXPECTED_USER_ERROR.test(v.value ?? '')) ?? false;
  const fromMessage = typeof event.message === 'string' && EXPECTED_USER_ERROR.test(event.message);
  return fromException || fromMessage;
}

// Events whose every stack frame is anonymous or from a browser extension are
// injected scripts (in-app browsers, extensions, obfuscated ad code), not our
// bundle: e.g. "ReferenceError: _0x25afe6 is not defined" at
// "_0x2355aa(<anonymous>)". Events with no frames (captured messages) and
// events with any frame from a real URL (our own /assets bundle) are kept.
// Exported for tests.
export function isThirdPartyNoise(event: Sentry.ErrorEvent): boolean {
  const values = event.exception?.values;
  if (!values?.length) return false;
  const frames = values.flatMap(v => v.stacktrace?.frames ?? []);
  if (frames.length === 0) return false;
  return frames.every(f => {
    const file = f.filename || f.abs_path || '';
    return (
      file === '' ||
      file === '<anonymous>' ||
      /^(chrome|moz|safari|safari-web)-extension:/i.test(file)
    );
  });
}

export function initSentry() {
  if (!ENABLED) return;
  Sentry.init({
    dsn: DSN,
    release: import.meta.env.VITE_BUILD_SHA,
    environment: 'production',
    // No IP, no cookies. Sentry.init installs window.onerror and
    // unhandledrejection handlers, so async fetch failures are caught too.
    // v11 replaced sendDefaultPii with dataCollection, whose defaults collect
    // user info and cookies, so switch both off explicitly.
    dataCollection: { userInfo: false, cookies: false },
    // Errors only. Performance tracing would burn the free-tier quota.
    tracesSampleRate: 0,
    beforeSend(event) {
      // Drop self-healing deploy churn, dropped-fetch noise, and explained
      // user situations before they count against quota. Scrub everything
      // that survives.
      if (isBenignError(event) || isExpectedUserError(event) || isThirdPartyNoise(event)) return null;
      return scrubEvent(event);
    },
    beforeBreadcrumb(crumb) {
      if (crumb.data && typeof crumb.data.url === 'string') {
        crumb.data.url = scrubString(crumb.data.url);
      }
      return crumb;
    },
  });
}

// Funnel for the error boundaries. Safe to call when reporting is disabled.
export function captureError(error: unknown, context?: Record<string, unknown>) {
  if (!ENABLED) return;
  Sentry.captureException(error, context ? { extra: scrub(context) } : undefined);
}

// Funnel for handled-but-swallowed failures the logger routes here, so the
// silent catch blocks scattered across the app surface in production instead
// of dying in the user's console where we never see them. Safe to call when
// reporting is disabled.
export function captureMessage(
  message: string,
  level: 'warning' | 'error' = 'error',
  context?: Record<string, unknown>,
) {
  if (!ENABLED) return;
  Sentry.captureMessage(message, {
    level,
    ...(context ? { extra: scrub(context) } : {}),
  });
}
