import type { BrowserOptions, ErrorEvent } from '@sentry/react';

/** The SDK does not export this type by name. */
export type StreamedSpanJSON = Parameters<NonNullable<BrowserOptions['beforeSendSpan']>>[0];

/**
 * plan.md §14.4. What may leave the browser in an error or timing report.
 *
 * A visitor's SQL, their rows and their schema reach places an error reporter reads by itself: the page's address
 * (a shared link carries the query), the crash report `formatReport` prints to the console, and the text of the
 * engine's own errors, which quote what was typed. So events are rebuilt from a list of allowed fields, not
 * cleaned of known-bad ones: a field a later SDK version adds is dropped until someone adds it here.
 */

/** The address without its query string or fragment, wherever one appears in the text. */
export function stripUrls(text: string): string {
  return text.replace(/((?:[a-z][a-z\d+.-]*:\/\/|\/)[^\s?#]*)[?#]\S*/gi, '$1');
}

/**
 * From where SQL starts to the end of a message that did not quote it. A lone lower-case `update` or `delete` is left
 * alone: it is ordinary English in a browser's own errors.
 */
const SQL_KEYWORD = /\b(?:SELECT|INSERT|UPDATE|DELETE|WITH|EXPLAIN|ANALYZE|CREATE)\b[\s\S]*$/;
const SQL_OPENING = /\b(?:select\s[\s\S]*?\sfrom|insert\s+into|delete\s+from|update\s+\S+\s+set|with\s+\S+\s+as)\b[\s\S]*$/i;

/**
 * An error message with everything it quotes removed. The engine quotes user input in backticks and the browser in
 * quotation marks; the error's type and stack still say where it came from. A quote that never closes takes the
 * rest of the message with it, and so does SQL that nobody quoted.
 */
export function redactMessage(text: string): string {
  return stripUrls(
    text
      .replace(/`[^`]*`/g, '[redacted]')
      .replace(/"[^"]*"/g, '[redacted]')
      .replace(/(?<!\w)'[^']*'/g, '[redacted]')
      .replace(/(?:[`"]|(?<!\w)')[\s\S]*$/, '[redacted]')
      .replace(SQL_KEYWORD, '[redacted]')
      .replace(SQL_OPENING, '[redacted]'),
  );
}

const EVENT_FIELDS = [
  'type', 'event_id', 'timestamp', 'platform', 'level', 'environment', 'release', 'sdk', 'transaction', 'debug_meta',
  // Client-side only: the SDK removes it before sending.
  'sdkProcessingMetadata',
] as const satisfies readonly (keyof ErrorEvent)[];

export function scrubEvent(event: ErrorEvent): ErrorEvent {
  const clean = Object.fromEntries(
    EVENT_FIELDS.filter((key) => key in event).map((key) => [key, event[key]]),
  ) as unknown as ErrorEvent;

  if (event.transaction !== undefined) clean.transaction = stripUrls(event.transaction);
  if (event.contexts?.trace) clean.contexts = { trace: event.contexts.trace };
  if (event.request) {
    const agent = event.request.headers?.['User-Agent'];
    clean.request = {
      ...(event.request.url === undefined ? {} : { url: stripUrls(event.request.url) }),
      ...(agent === undefined ? {} : { headers: { 'User-Agent': agent } }),
    };
  }
  if (event.exception?.values) {
    clean.exception = {
      values: event.exception.values.map((ex) => ({
        ...(ex.type === undefined ? {} : { type: ex.type }),
        ...(ex.value === undefined ? {} : { value: redactMessage(ex.value) }),
        ...(ex.mechanism
          ? { mechanism: { type: ex.mechanism.type, ...(ex.mechanism.handled === undefined ? {} : { handled: ex.mechanism.handled }) } }
          : {}),
        ...(ex.stacktrace?.frames
          ? {
              stacktrace: {
                frames: ex.stacktrace.frames.map(({ vars: _vars, ...frame }) => ({
                  ...frame,
                  ...(frame.filename === undefined ? {} : { filename: stripUrls(frame.filename) }),
                  ...(frame.abs_path === undefined ? {} : { abs_path: stripUrls(frame.abs_path) }),
                })),
              },
            }
          : {}),
      })),
    };
  }
  return clean;
}

/** Attributes that name a page element (its label can be a table or a value), the previous page, or a query. */
const DROPPED_ATTRIBUTE = /element|selector|refer|query|fragment|header|^user\.|^culture\.|^device\.|^network\.connection|\.params?\b/i;

export function scrubSpan(span: StreamedSpanJSON): StreamedSpanJSON {
  const attributes: StreamedSpanJSON['attributes'] = {};
  for (const [key, value] of Object.entries(span.attributes)) {
    if (DROPPED_ATTRIBUTE.test(key)) continue;
    attributes[key] = typeof value === 'string' ? stripUrls(value) : value;
  }
  return { ...span, name: stripUrls(span.name), attributes };
}
