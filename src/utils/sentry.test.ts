import { describe, it, expect } from 'vitest';
import { scrub, scrubEvent, scrubString, isBenignError, isExpectedUserError, isThirdPartyNoise, isProductionHost } from './sentry';
import type { ErrorEvent } from '@sentry/react';

// The homepage manifesto promises "anonymized error logs". These tests pin the
// scrubbing that backs that claim: a regression here would leak ESPN/Yahoo
// credentials or league ids into Sentry. See [[error-logging-and-privacy-claim]].

// Real shapes of the secrets the app handles (values are fabricated).
const SWID = '{12345678-ABCD-4EF0-9876-ABCDEF012345}';
const ESPN_S2 =
  'AEBfakeFAKEfakeFAKE0123456789abcdefABCDEF+/0123456789abcdefABCDEFfakeFAKE';

describe('scrubString', () => {
  it('redacts query strings (oauth codes, league lookups, tokens)', () => {
    expect(scrubString('https://example.com/cb?code=secret&state=xyz')).toBe(
      'https://example.com/cb?[redacted]',
    );
    expect(scrubString(`https://api/league?espn_s2=${ESPN_S2}`)).toBe(
      'https://api/league?[redacted]',
    );
  });

  it('redacts SWID-style GUIDs, braced or bare', () => {
    expect(scrubString(`Cookie SWID=${SWID} sent`)).not.toContain('12345678');
    expect(scrubString('id 419bad61-fe0d-4590-827b-bae6a00e5289 here')).toContain(
      '[redacted]',
    );
  });

  it('redacts a bare credential assignment outside a query string', () => {
    // A cookie header or a token spilled into an error message has no leading
    // `?` and espn_s2 is not a GUID, so only the key=value rule catches it.
    const cookie = `espn_s2=${ESPN_S2}; SWID=${SWID}`;
    const scrubbed = scrubString(cookie);
    expect(scrubbed).not.toContain(ESPN_S2);
    expect(scrubbed).not.toContain('12345678');
    expect(scrubbed).toContain('espn_s2=[redacted]');
  });

  it('redacts the OAuth fragment payload even without a query string', () => {
    // /yahoo-success carries #tokens=<urlencoded JSON>; the payload is
    // URL-encoded so no literal `access_token=` appears for the key=value
    // rule, and with no `?` the query-string rule never fires.
    const url =
      'https://fantasyfootballanalyzer.app/yahoo-success#tokens=%7B%22access_token%22%3A%22ya29SECRET%22%7D';
    const scrubbed = scrubString(url);
    expect(scrubbed).not.toContain('ya29SECRET');
    expect(scrubbed).toContain('#tokens=[redacted]');
  });

  it('redacts a token spilled into a free-form message', () => {
    expect(scrubString('fetch failed with access_token=ya29.SECRETvalue here')).not.toContain(
      'ya29.SECRETvalue',
    );
  });

  it('leaves clean strings untouched', () => {
    expect(scrubString("Cannot read properties of undefined (reading 'name')")).toBe(
      "Cannot read properties of undefined (reading 'name')",
    );
  });
});

describe('scrub', () => {
  it('redacts values under sensitive keys outright', () => {
    const event = {
      extra: {
        swid: SWID,
        espnS2: ESPN_S2,
        access_token: 'ya29.abcdef',
        sessionId: 'sess_123',
        leagueName: 'The League', // not sensitive, kept
      },
    };
    const out = scrub(event);
    expect(out.extra.swid).toBe('[redacted]');
    expect(out.extra.espnS2).toBe('[redacted]');
    expect(out.extra.access_token).toBe('[redacted]');
    expect(out.extra.sessionId).toBe('[redacted]');
    expect(out.extra.leagueName).toBe('The League');
  });

  it('recurses into nested objects, arrays, and breadcrumb urls', () => {
    const event = {
      breadcrumbs: [
        { data: { url: `https://api/league?espn_s2=${ESPN_S2}` } },
        { message: `loaded ${SWID}` },
      ],
    };
    const out = scrub(event);
    expect(out.breadcrumbs[0].data.url).toBe('https://api/league?[redacted]');
    expect(out.breadcrumbs[1].message).not.toContain('12345678');
  });

  it('serializes the whole structure without leaking either secret', () => {
    const event = {
      message: `failed for ${SWID}`,
      request: { url: `https://x?espn_s2=${ESPN_S2}` },
      cookie: `espn_s2=${ESPN_S2}; SWID=${SWID}`,
    };
    const serialized = JSON.stringify(scrub(event));
    expect(serialized).not.toContain(ESPN_S2);
    expect(serialized).not.toContain('12345678');
  });

  it('keeps an event release, even a sha made only of digits', () => {
    const out = scrubEvent({ release: '3387695', message: 'league 12345678901 failed' });
    expect(out.release).toBe('3387695');
    expect(out.message).toBe('league [redacted] failed');
  });
});

describe('isBenignError', () => {
  const exception = (value: string): ErrorEvent =>
    ({ exception: { values: [{ value }] } }) as ErrorEvent;

  it('drops stale-chunk failures in every browser phrasing', () => {
    // Chrome / Firefox / Safari / webpack-era, plus the CSS-chunk variant.
    expect(isBenignError(exception('Failed to fetch dynamically imported module: https://x/assets/Page-abc.js'))).toBe(true);
    expect(isBenignError(exception('error loading dynamically imported module'))).toBe(true);
    expect(isBenignError(exception('Importing a module script failed.'))).toBe(true);
    expect(isBenignError(exception('Loading chunk 42 failed'))).toBe(true);
    expect(isBenignError(exception('Unable to preload CSS for /assets/PosBadge-Bag3PyET.css'))).toBe(true);
  });

  it('drops dropped-fetch network blips', () => {
    expect(isBenignError(exception('Load failed'))).toBe(true);
    expect(isBenignError(exception('Failed to fetch'))).toBe(true);
    expect(isBenignError(exception('NetworkError when attempting to fetch resource.'))).toBe(true);
  });

  it('matches the top-level message too, not just exceptions', () => {
    expect(isBenignError({ message: 'Load failed' } as ErrorEvent)).toBe(true);
  });

  it('drops an Event object rejected as a promise (injected in-app browser scripts)', () => {
    expect(isBenignError(exception('Event `CustomEvent` (type=unhandledrejection) captured as promise rejection'))).toBe(true);
    expect(isBenignError(exception('Event `Event` (type=error) captured as promise rejection'))).toBe(true);
    // A real rejection with a real reason is not the same shape.
    expect(isBenignError(exception('Non-Error promise rejection captured with value: boom'))).toBe(false);
  });

  it('drops undefined obfuscated `_0x` names (injected scripts)', () => {
    expect(isBenignError(exception('_0x25afe6 is not defined'))).toBe(true);
    expect(isBenignError(exception("Can't find variable: _0x25afe6"))).toBe(true);
    // An ordinary undefined name is a real bug.
    expect(isBenignError(exception('leagueData is not defined'))).toBe(false);
  });

  it('keeps real application errors', () => {
    expect(isBenignError(exception("Cannot read properties of undefined (reading 'name')"))).toBe(false);
    // A real server error returns a response and throws a descriptive message,
    // so it must survive the filter.
    expect(isBenignError(exception('Sleeper season stats 2024: 500 Internal Server Error'))).toBe(false);
    expect(isBenignError({} as ErrorEvent)).toBe(false);
  });
});

describe('isExpectedUserError', () => {
  const exception = (value: string): ErrorEvent =>
    ({ exception: { values: [{ value }] } }) as ErrorEvent;

  it('drops explained connect-form failures', () => {
    expect(isExpectedUserError(exception('ESPN: this looks like a private league. Provide your espn_s2 and SWID cookies to access it.'))).toBe(true);
    expect(isExpectedUserError(exception('ESPN: cookies were rejected (401). Your espn_s2 likely expired. Log into espn.com again and re-copy both cookies.'))).toBe(true);
    expect(isExpectedUserError(exception('ESPN API error: 404 Not Found'))).toBe(true);
    expect(isExpectedUserError(exception('ESPN API error: 400'))).toBe(true);
    // A rate limit is not a user mistake; it keeps reporting.
    expect(isExpectedUserError(exception('ESPN API error: 429'))).toBe(false);
    expect(isExpectedUserError(exception('Sleeper API error: 404'))).toBe(true);
    // A pasted cookie carrying a `;` — the proxy's own 400.
    expect(isExpectedUserError(exception('Malformed cookie value: 400'))).toBe(true);
    expect(isExpectedUserError(exception('Malformed cookie header encoding: 400'))).toBe(true);
  });

  it('drops history-probing warnings by their inner cause, and OAuth cancellation', () => {
    expect(isExpectedUserError({ message: '[ESPN History] Could not load season 2024: ESPN API error: 404' } as ErrorEvent)).toBe(true);
    expect(isExpectedUserError({ message: '[ESPN History] Could not load season 2024: ESPN: this looks like a private league. Provide your espn_s2 and SWID cookies to access it.' } as ErrorEvent)).toBe(true);
    expect(isExpectedUserError({ message: '[ESPN H2H] Could not load season 2023: ESPN API error: 404' } as ErrorEvent)).toBe(true);
    expect(isExpectedUserError({ message: '[ESPN] Proxy error (404):' } as ErrorEvent)).toBe(true);
    expect(isExpectedUserError({ message: 'Could not load season for league [redacted]: Sleeper API error: 404' } as ErrorEvent)).toBe(true);
    expect(isExpectedUserError({ message: 'Yahoo OAuth error: access_denied' } as ErrorEvent)).toBe(true);
    expect(isExpectedUserError(exception('Invalid call to runtime.sendMessage(). Tab not found.'))).toBe(true);
  });

  it('drops Yahoo session-lapse errors but keeps a refresh outage', () => {
    expect(isExpectedUserError(exception('Token refresh failed (401) - please re-authenticate'))).toBe(true);
    expect(isExpectedUserError(exception('Not authenticated with Yahoo (401)'))).toBe(true);
    expect(isExpectedUserError(exception('Token refresh failed (503) - please try again'))).toBe(false);
  });

  it('drops season-probe refusals (ESPN 401 older seasons, Yahoo 403 not in this league)', () => {
    expect(isExpectedUserError({ message: '[ESPN History] Could not load season 2023: ESPN only shares older seasons with your cookies (401). Add espn_s2 and SWID to see them.' } as ErrorEvent)).toBe(true);
    expect(isExpectedUserError({ message: '[Yahoo H2H] Could not load season [redacted]: Yahoo API error: 403 - You are not allowed to view this page because you are not in this league.' } as ErrorEvent)).toBe(true);
    expect(isExpectedUserError({ message: '[Yahoo History] Could not load season 461.l.268347: Yahoo API error: 403 - You are not allowed to view this page because you are not in this league.' } as ErrorEvent)).toBe(true);
  });

  it('keeps server failures and any Yahoo 403', () => {
    // Yahoo access went live 2026-10-02, so even the old lockdown wording is
    // real breakage again and must report.
    expect(isExpectedUserError(exception('Yahoo API error: 403 - This application is not authorized to perform this action.'))).toBe(false);
    expect(isExpectedUserError(exception('Yahoo API error: 403 - You are not allowed to view this page.'))).toBe(false);
    expect(isExpectedUserError(exception('Yahoo API error: 403'))).toBe(false);
    // 5xx means the proxy or the platform actually broke — including during
    // the history probe, whose wrapper prefix must not blanket-drop it.
    expect(isExpectedUserError(exception('ESPN API error: 500'))).toBe(false);
    expect(isExpectedUserError({ message: '[ESPN] Proxy error (502):' } as ErrorEvent)).toBe(false);
    expect(isExpectedUserError({ message: '[ESPN History] Could not load season 2024: ESPN API error: 500' } as ErrorEvent)).toBe(false);
    expect(isExpectedUserError({ message: 'Could not load season for league [redacted]: Sleeper API error: 500' } as ErrorEvent)).toBe(false);
    expect(isExpectedUserError({} as ErrorEvent)).toBe(false);
  });
});

describe('isProductionHost', () => {
  it('accepts only the production domain, so mirrors of the public build stay dark', () => {
    expect(isProductionHost('fantasyfootballanalyzer.app')).toBe(true);
    expect(isProductionHost('www.fantasyfootballanalyzer.app')).toBe(true);
    expect(isProductionHost('fantasy-focus-distractions.web.app')).toBe(false);
    expect(isProductionHost('krool.github.io')).toBe(false);
    expect(isProductionHost('localhost')).toBe(false);
  });
});

describe('isThirdPartyNoise', () => {
  const withFrames = (value: string, filenames: string[]): ErrorEvent =>
    ({ exception: { values: [{ value, stacktrace: { frames: filenames.map(filename => ({ filename })) } }] } }) as ErrorEvent;

  it('drops an error whose only frames are anonymous or extension code', () => {
    expect(isThirdPartyNoise(withFrames('_0x25afe6 is not defined', ['<anonymous>', '<anonymous>']))).toBe(true);
    expect(isThirdPartyNoise(withFrames('x', ['chrome-extension://abc/content.js']))).toBe(true);
  });

  it('keeps errors with any frame from the app bundle', () => {
    expect(isThirdPartyNoise(withFrames('boom', ['<anonymous>', 'https://fantasyfootballanalyzer.app/assets/index-abc.js']))).toBe(false);
  });

  it('keeps events with no stack frames (captured messages)', () => {
    expect(isThirdPartyNoise({ message: '[leagueCache] Failed' } as ErrorEvent)).toBe(false);
    expect(isThirdPartyNoise({ exception: { values: [{ value: 'x' }] } } as ErrorEvent)).toBe(false);
  });
});
