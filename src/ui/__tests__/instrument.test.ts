import { describe, expect, it } from 'vitest';
import * as Sentry from '@sentry/react';
import '../../instrument.ts';
import { redactMessage, scrubEvent, scrubSpan, stripUrls } from '../../sentryScrub.ts';
import { parse } from '../../engine/index.ts';

describe('Sentry instrumentation', () => {
  it('initializes the client with telemetry disabled in test mode and PII disabled', () => {
    const client = Sentry.getClient();
    expect(client).toBeDefined();
    expect(Sentry.isEnabled()).toBe(false);

    const options = client?.getOptions();
    expect(options?.dsn).toContain('ingest.de.sentry.io');
    expect(options?.environment).toBe('test');
    expect(options?.dataCollection).toMatchObject({
      userInfo: false,
      cookies: false,
      httpHeaders: { request: { allow: ['User-Agent'] }, response: false },
      httpBodies: [],
      urlQueryParams: false,
      stackFrameVariables: false,
    });
  });

  it('installs no integration that records the console, the locale or every visit', () => {
    const client = Sentry.getClient();
    for (const name of ['Breadcrumbs', 'Console', 'ConsoleLogs', 'CultureContext', 'BrowserSession', 'Replay']) {
      expect(client?.getIntegrationByName(name), name).toBeUndefined();
    }
    expect(client?.getOptions().beforeSend).toBe(scrubEvent);
    expect(client?.getOptions().beforeSendSpan).toBe(scrubSpan);
  });
});

describe('what a report may contain', () => {
  const SECRET = 'salary_of_ada';

  it('strips the query and fragment from addresses', () => {
    expect(stripUrls(`https://q.dev/playground?sql=${SECRET}#x`)).toBe('https://q.dev/playground');
    expect(stripUrls(`/study#${SECRET}`)).toBe('/study');
    expect(stripUrls('at f (https://q.dev/assets/a.js:1:2)')).toBe('at f (https://q.dev/assets/a.js:1:2)');
  });

  it.each([
    [`Expected a value, found \`${SECRET}\`.`],
    [`Unexpected token 'x', "${SECRET}" is not valid JSON`],
    [`Can't find '${SECRET}'`],
    [`Unterminated string '${SECRET} and more`],
    [`Cannot read properties of undefined (reading '${SECRET}')`],
  ])('removes what a message quotes: %s', (message) => {
    expect(redactMessage(message)).not.toContain(SECRET);
    expect(redactMessage(message)).toContain('[redacted]');
  });

  it.each([
    `failed on SELECT * FROM users WHERE name = ${SECRET}`, `failed on select ${SECRET} from users`,
    `failed on insert into users values (${SECRET})`, `failed on update users set name = ${SECRET}`,
    `failed on delete from ${SECRET}`, `failed on with ${SECRET} as (x)`, `failed on\nSELECT\n${SECRET}`,
  ])('removes SQL that a message did not quote: %s', (message) => {
    expect(redactMessage(message)).toMatch(/^failed on\s\[redacted\]$/);
  });

  it.each([
    'Cannot update a component while rendering a different component',
    'The object can not be found here; delete it and select another',
  ])('keeps ordinary English that shares a word with SQL: %s', (message) => {
    expect(redactMessage(message)).toBe(message);
  });

  it('keeps a message that quotes nothing', () => {
    expect(redactMessage("The page doesn't fit in 8 frames")).toBe("The page doesn't fit in 8 frames");
  });

  it.each([
    `SELECT ${SECRET} FROM`, `${SECRET}`, `SELECT * FROM users WHERE name = '${SECRET}`,
    `SELECT * FROM users LIMIT ${SECRET}`, `SELECT * FROM users ${SECRET} ${SECRET} ${SECRET}`,
    `INSERT ${SECRET}`, `SELECT * FROM users WHERE id = 1 '${SECRET}'`,
  ])("removes the visitor's SQL from the engine's own errors: %s", (sql) => {
    let message = '';
    try { parse(sql); } catch (error) { message = (error as Error).message; }
    expect(redactMessage(message)).not.toContain(SECRET);
  });

  it('rebuilds an event from allowed fields only', () => {
    const clean = scrubEvent({
      type: undefined,
      event_id: 'e1',
      release: 'abc',
      message: SECRET,
      extra: { sql: SECRET },
      tags: { sql: SECRET },
      user: { ip_address: SECRET },
      breadcrumbs: [{ message: SECRET }],
      contexts: { trace: { trace_id: 't', span_id: 's' }, react: { componentStack: SECRET } },
      request: { url: `https://q.dev/playground?sql=${SECRET}`, query_string: SECRET, headers: { Referer: SECRET, 'User-Agent': 'UA' } },
      exception: {
        values: [{
          type: 'ParseError',
          value: `found \`${SECRET}\``,
          mechanism: { type: 'generic', handled: false, data: { arg: SECRET } },
          stacktrace: { frames: [{ filename: `https://q.dev/a.js?${SECRET}`, lineno: 3, vars: { row: SECRET } }] },
        }],
      },
    });
    expect(JSON.stringify(clean)).not.toContain(SECRET);
    expect(clean).toMatchObject({
      event_id: 'e1',
      release: 'abc',
      request: { url: 'https://q.dev/playground', headers: { 'User-Agent': 'UA' } },
      exception: { values: [{ type: 'ParseError', stacktrace: { frames: [{ filename: 'https://q.dev/a.js', lineno: 3 }] } }] },
    });
  });

  it('scrubs a timing span', () => {
    const clean = scrubSpan({
      trace_id: 't', span_id: 's', name: `/playground?sql=${SECRET}`, start_timestamp: 0, status: 'ok', is_segment: true,
      attributes: { 'url.full': `https://q.dev/playground?sql=${SECRET}`, 'lcp.element': SECRET, 'url.query': SECRET, 'network.connection.effective_type': '4g', 'lcp.value': 12 },
    });
    expect(clean.name).toBe('/playground');
    expect(clean.attributes).toEqual({ 'url.full': 'https://q.dev/playground', 'lcp.value': 12 });
  });
});
