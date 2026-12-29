import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import { DisclaimerBanner } from './DisclaimerBanner.tsx';
import { FirstVisitHint } from './FirstVisitHint.tsx';
import { TopNav } from './TopNav.tsx';
import { OPEN_SPOTLIGHT_EVENT } from './spotlight.ts';

/**
 * The footer is below the fold on every page, and carries the docs site's navigation: fetched after the page itself,
 * not as part of the shell every route waits for (plan.md §25.4 H8 keeps that small).
 */
const Footer = lazy(() => import('./Footer.tsx').then((m) => ({ default: m.Footer })));

const SpotlightDialog = lazy(() =>
  import('./SpotlightDialog.tsx').then((m) => ({ default: m.SpotlightDialog })),
);

/**
 * Root layout shell — persistent across all pages: disclaimer bar, top nav, the
 * routed page (`<Outlet />`), footer.
 *
 * On desktop (`lg`+), every route except `/` locks `data-app-shell` to the
 * viewport height (`lg:h-dvh lg:overflow-hidden`) with `TopNav` pinned above a
 * single `lg:overflow-y-auto` scroll container (`data-scroll-shell`) that holds
 * both `<Outlet />` and `<Footer />`. That keeps `TopNav` permanently reachable
 * without floating over scrolled content, gives every tool/docs/index page one
 * scrollbar with no scroll-chaining trap above the footer, and lets `/playground`
 * fill 100% of the first viewport (`lg:h-full`) while keeping the footer below
 * the fold. `/` (`isLanding`) scrolls the window as a normal marketing page.
 *
 * `snap-sections` arms the mobile scroll-snap (§16.2 item 10) that
 * PlaygroundPage's `.snap-section` children expect; it is inert elsewhere.
 *
 * The routed page sits in the document's one `<main>`, so no page adds its own. The first tab stop on every page is a
 * link that moves focus there, past the banner and the nav (WCAG 2.4.1). It focuses rather than follows its `#`: the
 * address is a page's state here, and a hash would be added to it.
 *
 * `/study` is a kiosk (plan.md §25.4 A2): no disclaimer bar, nav or footer. A
 * control-arm participant reading a fixed text must not be one click from the
 * app's own explanation of the same material — that would contaminate the very
 * comparison the study exists to make — and an app-arm participant reaches the
 * lessons through the page's own links, in new tabs.
 */
export function Layout() {
  const { pathname, search, hash } = useLocation();
  const normalizedPath = pathname.replace(/\/+$/, '') || '/';
  const isLanding = normalizedPath === '/';
  const isPlayground = normalizedPath === '/playground';
  const isStudy = normalizedPath === '/study';
  const [isSpotlightOpen, setIsSpotlightOpen] = useState(false);
  const prevPathname = useRef(pathname);
  const scrollShellRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (prevPathname.current === pathname) return;
    prevPathname.current = pathname;
    if (!hash) {
      if (scrollShellRef.current && scrollShellRef.current.scrollTop > 0) {
        scrollShellRef.current.scrollTo({ top: 0, behavior: 'instant' });
      }
      if (typeof window.scrollTo === 'function' && window.scrollY > 0) {
        window.scrollTo({ top: 0, behavior: 'instant' });
      }
    }
  }, [pathname, hash]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isStudy) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setIsSpotlightOpen((open) => !open);
      }
    };

    const handleOpen = () => {
      if (!isStudy) setIsSpotlightOpen(true);
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener(OPEN_SPOTLIGHT_EVENT, handleOpen);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener(OPEN_SPOTLIGHT_EVENT, handleOpen);
    };
  }, [isStudy]);

  // The first-visit hint (plan.md §19.2) belongs on the app's own front door
  // only: `/playground` with nothing in the URL. A shared-moment link
  // (`?q=…`) is someone else's onboarding, not a cold first visit.
  const showHint = isPlayground && search === '';

  return (
    <div className="relative flex min-h-dvh flex-col bg-surface text-ink antialiased selection:bg-accent-soft selection:text-ink">
      <div
        data-app-shell
        className={[
          'snap-sections flex min-h-dvh w-full min-w-0 max-w-full flex-col',
          isLanding ? '' : 'lg:h-dvh lg:overflow-hidden',
        ].join(' ')}
      >
        {!isStudy && (
          <a
            href="#main"
            onClick={(e) => {
              e.preventDefault();
              mainRef.current?.focus();
            }}
            className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-lg focus:border focus:border-accent focus:bg-surface-2 focus:px-4 focus:py-2 focus:text-body focus:font-medium focus:text-ink focus:shadow-e2"
          >
            Skip to content
          </a>
        )}
        {/* The brand line: the eight stage colours, end to end. */}
        {!isStudy && <div aria-hidden="true" className="ql-spectrum-line shrink-0" />}
        {!isStudy && <DisclaimerBanner />}
        {!isStudy && <TopNav />}
        {showHint && <FirstVisitHint />}
        <div
          ref={scrollShellRef}
          data-scroll-shell
          className={[
            'flex min-h-0 min-w-0 w-full max-w-full flex-1 flex-col',
            isLanding ? '' : 'lg:overflow-y-auto',
          ].join(' ')}
        >
          <main
            id="main"
            ref={mainRef}
            tabIndex={-1}
            className={[
              'flex min-w-0 w-full max-w-full flex-col outline-none',
              isPlayground
                ? 'flex-1 lg:flex-none lg:min-h-0 lg:h-full lg:overflow-hidden'
                : 'flex-1 lg:flex-none lg:min-h-full',
            ].join(' ')}
          >
            <Outlet />
          </main>
          {!isStudy && (
            <Suspense fallback={null}>
              <Footer />
            </Suspense>
          )}
        </div>
      </div>
      {!isStudy && isSpotlightOpen && (
        <Suspense fallback={null}>
          <SpotlightDialog onClose={() => setIsSpotlightOpen(false)} />
        </Suspense>
      )}
    </div>
  );
}
