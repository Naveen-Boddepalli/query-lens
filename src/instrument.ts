import { useEffect } from 'react';
import {
  createRoutesFromChildren,
  matchRoutes,
  useLocation,
  useNavigationType,
} from 'react-router-dom';
import * as Sentry from '@sentry/react';
import { BUILD_SHA } from './buildInfo.ts';
import { scrubEvent, scrubSpan } from './sentryScrub.ts';

/**
 * Error reports, and page timings from one visit in ten (plan.md §14.4). Never the visitor's SQL, rows or schema:
 * `sentryScrub.ts` decides what may be sent, and the README, SECURITY.md and the FAQ say so to visitors. Change all
 * of them together.
 */

const SENTRY_DSN =
  'https://391a4944f7f667ae1d900429935087f9@o4512682625990656.ingest.de.sentry.io/4512682689364048';

const spotlight = import.meta.env.VITE_SENTRY_SPOTLIGHT;

Sentry.init({
  dsn: spotlight ? 'https://local@localhost/0' : (import.meta.env.VITE_SENTRY_DSN || SENTRY_DSN),
  // Not from tests: Vitest by mode, Playwright (which runs the production build) by the flag automated browsers set.
  enabled: import.meta.env.MODE !== 'test' && !navigator.webdriver,
  environment: import.meta.env.MODE,
  ...(BUILD_SHA !== 'unknown' ? { release: BUILD_SHA } : {}),
  ...(spotlight ? { tunnel: spotlight } : {}),
  // Named one by one instead of the SDK's defaults, which add three this app must not have: breadcrumbs (they copy the
  // console, where `formatReport` prints the query and rows, and every address visited), the visitor's locale and
  // time zone, and a request on every single visit to count sessions.
  defaultIntegrations: [
    Sentry.eventFiltersIntegration(),
    Sentry.functionToStringIntegration(),
    Sentry.browserApiErrorsIntegration(),
    Sentry.globalHandlersIntegration(),
    Sentry.linkedErrorsIntegration(),
    Sentry.dedupeIntegration(),
    Sentry.httpContextIntegration(),
  ],
  integrations: [
    Sentry.reactRouterBrowserTracingIntegration({
      useEffect,
      useLocation,
      useNavigationType,
      createRoutesFromChildren,
      matchRoutes,
      // Interaction timings name the element touched, and its label can be a table name or a value.
      enableInp: false,
      enableLongAnimationFrame: false,
      traceFetch: false,
      traceXHR: false,
    }),
  ],
  maxBreadcrumbs: 0,
  beforeSend: scrubEvent,
  beforeSendSpan: scrubSpan,
  tracesSampleRate: import.meta.env.DEV ? 1.0 : 0.1,
  tracePropagationTargets: [],
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: { request: { allow: ['User-Agent'] }, response: false },
    httpBodies: [],
    urlQueryParams: false,
    graphQL: { document: false, variables: false },
    genAI: { inputs: false, outputs: false },
    mcp: { inputs: false, outputs: false },
    databaseQueryData: false,
    queues: false,
    stackFrameVariables: false,
    frameContextLines: 5,
  } satisfies Sentry.ExhaustiveDataCollection,
});
