# Contributing to QueryLens

Thank you for your interest in contributing! QueryLens is a learning tool that teaches database internals through interactive visualization, and every contribution — code, docs, bug reports, ideas — helps make it better.

## Getting Started

```bash
git clone https://github.com/Naveen-Boddepalli/QueryLens.git
cd QueryLens
pnpm install
pnpm dev          # http://localhost:5173
```

### Prerequisites

- **Node.js** — `>=22.13.0` (pinned in `.node-version`); `>=22.16` to run the `oracle/` suites, which use `node:sqlite`
- **pnpm** — `11.1.2` (pinned in `package.json`)

### Verify your setup

```bash
pnpm typecheck    # TypeScript
pnpm lint         # ESLint + jsx-a11y
pnpm test         # unit tests + the seeded SQLite oracle (vitest)
pnpm build        # production build
pnpm budget       # gzip bundle budget, per route (what a visitor to each route downloads)
pnpm test:e2e     # Playwright (needs: pnpm exec playwright install chromium)
```

CI runs exactly this sequence. If it passes locally, it will pass in CI.

CI only runs what a change can affect (`scripts/ci-scope.ts`): a PR that touches nothing but Markdown, `docs/`,
licences or issue templates skips every check, and one confined to `oracle/`, `bin/`, `mcp/`, `packages/` or
`scripts/` skips the Playwright shards. `STUDY.md` and `CHANGELOG.md` are read by tests, so they still run
everything. If you add a test that reads another Markdown file, add it to `MARKDOWN_UNDER_TEST` there.

## Development Workflow

1. **Fork and branch.** Create a branch from `main` with a descriptive name:
   - `feat/hash-join-visualization`
   - `fix/buffer-pool-overflow`
   - `docs/user-manual-btree-chapter`

2. **Make your changes.** The codebase has two strict boundaries:
   - `src/engine/` — pure, synchronous, no DOM, no React, no async. Every emitted value must be structurally cloneable.
   - `src/ui/` — a renderer of engine state, nothing more.

3. **Write tests.** Engine changes need unit tests. UI changes need UI tests (Testing Library) and, for visual or interactive changes, an end-to-end test (Playwright).

   Engine changes are also checked against SQLite by the **oracle** (`oracle/`, run by `pnpm test`): generated
   statements must return the same rows in both. If you add SQL the engine understands, teach the generators in
   `oracle/generate.ts` (and `oracle/model.ts`) about it in the same commit — the coverage suite fails if a rule
   or algorithm goes unreached. Where QueryLens *should* differ from SQLite, add an entry to `oracle/ledger.ts`
   rather than skipping a test. To hunt harder: `ORACLE_RUNS=20000 ORACLE_SEED=42 pnpm exec vitest run oracle`.
   See [How we know the answers are right](https://query-lens.1234naveenboddepalli.workers.dev/docs/reference/answers).

4. **Commit.** Use [Conventional Commits](https://www.conventionalcommits.org/):
   - `feat:` — a new feature
   - `fix:` — a bug fix
   - `docs:` — documentation only
   - `refactor:` — code change that neither fixes a bug nor adds a feature
   - `test:` — adding or updating tests
   - `chore:` — build, CI, dependency updates

5. **Open a pull request.** Fill in the template. Link the issue if one exists.

## Code Style

ESLint enforces the style. Run `pnpm lint` before committing. Key rules:

- TypeScript strict mode
- `eslint-plugin-jsx-a11y` for accessibility
- `eslint-plugin-react-hooks` for React rules

## What Makes a Good Contribution

- **Bug reports** with the error boundary's copyable repro (SQL, policy, step, rows) are the most helpful reports possible.
- **Documentation** improvements are always welcome — especially the user manual and concept explanations.
- **New pipeline stages or SQL features** should start as an issue for discussion before code.
- **Accessibility fixes** are high-priority. The app targets WCAG AA.

## Architecture Overview

See [plan.md](plan.md) for the full design and [RESEARCH.md](RESEARCH.md) for the evidence it is built on. Key points:

- The engine is a pure synchronous function: `runQuery(sql, db, options) → { events, result }`
- Events are deltas, not snapshots — the UI folds them to derive state
- Playback is an index into an array
- The engine is worker-ready but runs on the main thread (see plan.md §5)

## Claims the docs make

When a page says something is *missing*, *not modelled* or *out of scope* — a course-map row's last column, its
*Biggest holes*, a `limits.mdx` bullet that begins **Not**, or *What's out of scope entirely* — `docClaims.test.ts`
holds it. `src/pages/__tests__/docClaims.ts` keeps each such passage word for word, with a probe for every thing it
names: SQL that must still be refused, code that must not exist yet, a route that must not be served. Build one of
those things and its probe fails until the page says so; reword a passage and the test asks for its entry. A claim no
test can hold (a design, or what a scripted model leaves out) is listed as prose, with why.

## Bundle budgets

`pnpm budget` prices **each route by what a visitor to it downloads** — the entry chunk, that route's own lazy
chunk and every static dependency of either, read from Vite's manifest — against a ceiling in
`scripts/bundle-budget.ts`. There is no shared group to squeeze into: a change that grows the Playground can only
raise the Playground's row. **A new page or tool needs its own row** (the script fails on a chunk no route
reaches), and raising a ceiling is a deliberate act with a comment saying why. Fonts and images are not counted.

## Releases and deploy config

Releases are cut as one commit with the tag on it, and notes are derived from `CHANGELOG.md` (`pnpm release-notes`).
A change to `public/`, `wrangler.jsonc`, `index.html`, `pnpm-workspace.yaml` or `.node-version` needs a look at a
preview deploy before it merges — CI flags those files. Both are in [RELEASING.md](RELEASING.md).

## Release-Age Floor

`minimumReleaseAge: 10080` is set in `pnpm-workspace.yaml`. If `pnpm add` fails on existing pins under a week old, run:

```bash
pnpm install --config.minimumReleaseAge=0
```

after checking the ages of what you are adding. Do not weaken the committed setting.

## Code of Conduct

This project follows the [Contributor Covenant Code of Conduct](CODE_OF_CONDUCT.md). By participating, you are expected to uphold it.

## Questions?

Open a [GitHub Issue](https://github.com/Naveen-Boddepalli/QueryLens/issues) for bugs and feature requests.
