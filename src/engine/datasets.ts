import { createSeedDatabase } from './seed.ts';
import type { Database, Row, Table } from './types.ts';

/**
 * plan.md §22.7: the preset *table* library — a companion to §19.2's preset
 * *query* chips. §4's engine was one table at a time and JOIN-free, so each
 * dataset began as a single table; `shop` (plan.md §27.5 S2) is the first with
 * several. The value is a curated *shape*:
 *
 *   - `users`     — the 48-row baseline (`seed.ts`), a 12-page scan against 8 frames
 *   - `orders`    — 120 rows: a deeper B+Tree and a scan that evicts far harder
 *   - `logins`    — an 8:1 skew on `status`, so the same `=` predicate returns a
 *                   handful of rows or almost all of them
 *   - `employees` — `department` and `office` are perfectly correlated (plan.md §25.4 C2), so an `AND` of both
 *                   badly underestimates: independence multiplies two fractions that describe the *same* fact
 *   - `transactions` — 3,000 rows (plan.md §25.4 C6): a genuinely taller B+Tree (height 7, measured, against
 *                   `employees`'s 5) and a scan that evicts hard enough to be a real demonstration, not a
 *                   token one — a point lookup or a narrow indexed range still stays a short trace either way
 *   - `customers` — 20 rows with NULLs in three columns (plan.md §26 Feature 3): `= NULL`, `<>`, `COUNT(col)`,
 *                   `AVG`, `NOT IN` and `ORDER BY` all behave differently on them
 *   - `shop`      — three tables, `customers`, `products` and `orders` (plan.md §27.5 S2): joins, `LEFT JOIN`,
 *                   `EXISTS` and join order on a preset. Three customers never order and two orders are a guest's,
 *                   with no customer — so `NOT IN` meets a NULL where `NOT EXISTS` does not
 *   - `accounts`  — the same 120 rows twice, inserted out of `id` order (plan.md §29.5 V2): `accounts` is clustered
 *                   on `id`, `accounts_heap` keeps them as they came, so one range reads its pages in sequence and
 *                   the other wherever the rows landed; a lookup by `email` takes a second descent on the first
 *
 * Pure data, like `seed.ts`. The UI copy (labels, starter query, preset chips)
 * lives in `src/ui/datasetCatalogue.ts` so the engine stays free of it.
 */

export type DatasetId = 'users' | 'orders' | 'logins' | 'employees' | 'transactions' | 'customers' | 'shop' | 'accounts';

export const DEFAULT_DATASET: DatasetId = 'users';

export const DATASET_IDS: readonly DatasetId[] = ['users', 'orders', 'logins', 'employees', 'transactions', 'customers', 'shop', 'accounts'];

export function isDatasetId(value: unknown): value is DatasetId {
  return typeof value === 'string' && (DATASET_IDS as readonly string[]).includes(value);
}

export interface DatasetSpec {
  id: DatasetId;
  /**
   * The dataset's main table: what its starter query reads, what **Edit data** opens first, and whose edited rows a
   * link carries as `d`. For every single-table preset it is the only table; `shop`'s others (plan.md §27.5 S2) are
   * in `make()` beside it, and travel in a link as `d.<table>`.
   */
  table: string;
  make: () => Database;
}

const ORDER_CUSTOMERS = [
  'acme', 'globex', 'initech', 'umbrella', 'soylent', 'hooli', 'stark', 'wayne',
  'wonka', 'tyrell', 'cyberdyne', 'aperture',
] as const;

const ORDER_STATUS = ['paid', 'pending', 'refunded'] as const;

function orderRows(): Row[] {
  return Array.from({ length: 120 }, (_, i) => ({
    id: i + 1,
    customer: ORDER_CUSTOMERS[i % ORDER_CUSTOMERS.length]!,
    total: 50 + ((i * 37) % 950),
    status: ORDER_STATUS[i % 3]!,
  }));
}

const LOGIN_USERS = [
  'ada', 'brendan', 'carmack', 'dijkstra', 'grace', 'guido', 'hopper', 'ken',
  'knuth', 'lamport', 'linus', 'matz', 'radia', 'ritchie', 'turing', 'yukihiro',
] as const;

function loginRows(): Row[] {
  return Array.from({ length: 80 }, (_, i) => {
    // 1 in 9 is blocked — the deliberate skew: `status = 'blocked'` is a
    // handful of rows after a full scan, `status = 'ok'` is nearly all of them.
    const blocked = i % 9 === 0;
    return {
      id: i + 1,
      user: LOGIN_USERS[i % LOGIN_USERS.length]!,
      status: blocked ? 'blocked' : 'ok',
      attempts: blocked ? 3 + (i % 5) : 1,
    };
  });
}

const DEPARTMENTS = [
  'engineering', 'sales', 'marketing', 'support', 'finance', 'legal', 'design', 'product',
  'people', 'security', 'data', 'research', 'platform', 'growth', 'success', 'partnerships',
  'operations', 'recruiting', 'it', 'facilities', 'compliance', 'strategy', 'brand',
  'localization', 'devrel',
] as const;
const EMPLOYEES_PER_DEPARTMENT = 10;

/**
 * `department` and `office` are perfectly correlated: every department occupies exactly one office, the way a real
 * team often does. That is exactly the independence assumption `AND` selectivity makes (plan.md §25.4 C2), and
 * exactly what `ANALYZE`'s own per-column statistics (plan.md §25.4 C1) cannot see — nothing there counts how two
 * columns co-occur, only how each behaves alone: `department = 'sales' AND office = 'building-2'` is no narrower
 * than `department = 'sales'` by itself, since office adds no information at all, but the optimizer's multiplied
 * fractions assume it does — badly underestimating (RESEARCH.md §41: Leis et al. found real optimizers off by an
 * order of magnitude or more from exactly this).
 */
function employeeRows(): Row[] {
  return DEPARTMENTS.flatMap((department, d) =>
    Array.from({ length: EMPLOYEES_PER_DEPARTMENT }, (_, i) => ({
      id: d * EMPLOYEES_PER_DEPARTMENT + i + 1,
      department,
      office: `building-${String(d + 1)}`,
      salary: 60000 + ((d * EMPLOYEES_PER_DEPARTMENT + i) * 733) % 80000,
    })),
  );
}

const TRANSACTION_COUNT = 3000;
const TRANSACTION_ACCOUNTS = Array.from({ length: 40 }, (_, i) => `acct-${String(i + 1).padStart(2, '0')}`);

/**
 * 3,000 rows: a genuinely taller B+Tree than any other preset (height 7, measured against `id` with this
 * engine's real `maxKeys = 4` — `employees`'s 250 rows only reaches height 5) and 750 heap pages against the
 * default 8 buffer frames, so a scan that touches most of the table evicts hard enough to be dramatic, not
 * token. `amount` is deliberately unindexed and spans the whole table uniformly, so `amount > 4500` (~10%
 * selectivity) still has to read every one of those 750 pages — `account` is likewise unindexed, 40 repeating
 * values, for the same "an equality still costs a full scan" point a bigger table makes more vivid. Sized by a
 * throwaway probe script measuring the real `height()`/heap-page count across 500–10,000 rows, not estimated
 * (plan.md's own "measure, don't guess") — 3,000 was the smallest size that still reached height 7.
 */
function transactionRows(): Row[] {
  return Array.from({ length: TRANSACTION_COUNT }, (_, i) => ({
    id: i + 1,
    account: TRANSACTION_ACCOUNTS[i % TRANSACTION_ACCOUNTS.length]!,
    amount: 10 + ((i * 97) % 4990),
    status: i % 5 === 0 ? 'failed' : 'settled',
  }));
}

/**
 * 20 customers, written out by hand so each NULL is placed on purpose (plan.md §26 Feature 3). Five have no `city`
 * on record, so `city = 'Paris'` and `city <> 'Paris'` together still miss five rows. `referrer` is the id of the
 * customer who brought them in, NULL for the eight who came on their own — so `id NOT IN (SELECT referrer …)`,
 * "who referred nobody", meets a NULL in its list and returns nothing. `discount` is NULL for seven, and 0 for one:
 * `COUNT(discount)` counts the 0 and not the NULLs, and `AVG(discount)` averages only the thirteen that have one.
 */
const CUSTOMER_ROWS: readonly Row[] = [
  { id: 1, name: 'ana', city: 'Paris', referrer: null, discount: 10 },
  { id: 2, name: 'ben', city: 'Lagos', referrer: 1, discount: null },
  { id: 3, name: 'chen', city: 'Lima', referrer: 1, discount: 5 },
  { id: 4, name: 'dara', city: null, referrer: 2, discount: null },
  { id: 5, name: 'eli', city: 'Osaka', referrer: null, discount: 15 },
  { id: 6, name: 'fay', city: 'Paris', referrer: 3, discount: null },
  { id: 7, name: 'gus', city: null, referrer: null, discount: 5 },
  { id: 8, name: 'hana', city: 'Lima', referrer: 5, discount: 20 },
  { id: 9, name: 'ivo', city: 'Lagos', referrer: 5, discount: null },
  { id: 10, name: 'jun', city: 'Osaka', referrer: null, discount: 10 },
  { id: 11, name: 'kai', city: null, referrer: 8, discount: null },
  { id: 12, name: 'lea', city: 'Paris', referrer: 8, discount: 0 },
  { id: 13, name: 'max', city: 'Lima', referrer: null, discount: null },
  { id: 14, name: 'nia', city: 'Osaka', referrer: 10, discount: 5 },
  { id: 15, name: 'omar', city: null, referrer: null, discount: 10 },
  { id: 16, name: 'pia', city: 'Lagos', referrer: 12, discount: 15 },
  { id: 17, name: 'quin', city: 'Paris', referrer: null, discount: 25 },
  { id: 18, name: 'rosa', city: 'Lima', referrer: 14, discount: 5 },
  { id: 19, name: 'sam', city: null, referrer: null, discount: null },
  { id: 20, name: 'tara', city: 'Osaka', referrer: 16, discount: 10 },
];

const SHOP_CUSTOMERS: readonly Row[] = [
  { id: 1, name: 'alice', city: 'Paris' },
  { id: 2, name: 'bruno', city: 'Lagos' },
  { id: 3, name: 'carmen', city: 'Lima' },
  { id: 4, name: 'dmitri', city: 'Osaka' },
  { id: 5, name: 'esme', city: 'Paris' },
  { id: 6, name: 'farid', city: 'Lagos' },
  { id: 7, name: 'greta', city: 'Lima' },
  { id: 8, name: 'hugo', city: 'Osaka' },
  { id: 9, name: 'ines', city: 'Paris' },
  { id: 10, name: 'jonas', city: 'Lagos' },
  { id: 11, name: 'keiko', city: 'Lima' },
  { id: 12, name: 'lars', city: 'Osaka' },
];

const SHOP_PRODUCTS: readonly Row[] = [
  { id: 1, name: 'lamp', price: 40 },
  { id: 2, name: 'desk', price: 220 },
  { id: 3, name: 'chair', price: 85 },
  { id: 4, name: 'mug', price: 12 },
  { id: 5, name: 'shelf', price: 140 },
  { id: 6, name: 'rug', price: 95 },
  { id: 7, name: 'clock', price: 30 },
  { id: 8, name: 'vase', price: 55 },
];

/**
 * Who placed each of the 40 orders, in order (plan.md §27.5 S2). Written out so each fact is placed on purpose:
 * `dmitri` (4), `ines` (9) and `lars` (12) never appear — the customers `NOT EXISTS` finds — and orders 17 and 33 are
 * a guest's, with no customer at all. Those two NULLs are what turn `id NOT IN (SELECT customerId FROM orders)` into
 * an empty answer. `alice` (1) orders seven times, so a JOIN repeats her and a semi-join does not.
 */
const SHOP_ORDER_CUSTOMERS: readonly (number | null)[] = [
  1, 2, 1, 3, 5, 1, 6, 2, 7, 8, 1, 3, 10, 5, 11, 2, null, 1, 6, 7,
  3, 8, 1, 10, 2, 5, 11, 6, 1, 3, 7, 2, null, 8, 5, 10, 11, 6, 3, 7,
];

/** 40 orders over seven products — `vase` (8) is never ordered — one to four of each. */
function shopOrderRows(): Row[] {
  return SHOP_ORDER_CUSTOMERS.map((customerId, i) => ({
    id: i + 1,
    customerId,
    productId: ((i * 3) % 7) + 1,
    qty: ((i * 5) % 4) + 1,
  }));
}

/**
 * 120 accounts, inserted in the order `37 × i mod 120` gives — every id once, none next to its neighbours — so a table
 * stored as its rows arrive scatters any range of ids across its pages (plan.md §29.5 V2).
 */
function accountRows(): Row[] {
  const branches = ['north', 'south', 'east', 'west'];
  return Array.from({ length: 120 }, (_, i) => {
    const id = ((i * 37) % 120) + 1;
    return { id, email: `user${String(id)}@bank.test`, branch: branches[id % 4]!, balance: (id * 73) % 1000 };
  });
}

/** One of `accounts`' two tables: the same columns and indexes, clustered on `id` or not. */
function accountTable(name: string, clustered: boolean): Table {
  return {
    name,
    columns: ['id', 'email', 'branch', 'balance'],
    rows: accountRows(),
    indexes: [
      { columns: ['id'], unique: true },
      { columns: ['email'], unique: true },
    ],
    ...(clustered ? { clusteredKey: ['id'] } : {}),
  };
}

export const DATASETS: Record<DatasetId, DatasetSpec> = {
  accounts: {
    id: 'accounts',
    table: 'accounts',
    make: () => ({ tables: { accounts: accountTable('accounts', true), accounts_heap: accountTable('accounts_heap', false) } }),
  },
  shop: {
    id: 'shop',
    table: 'customers',
    make: () => ({
      tables: {
        customers: {
          name: 'customers',
          columns: ['id', 'name', 'city'],
          rows: SHOP_CUSTOMERS.map((r) => ({ ...r })),
          indexedColumns: ['id'],
        },
        products: {
          name: 'products',
          columns: ['id', 'name', 'price'],
          rows: SHOP_PRODUCTS.map((r) => ({ ...r })),
          indexedColumns: ['id'],
        },
        orders: {
          name: 'orders',
          columns: ['id', 'customerId', 'productId', 'qty'],
          rows: shopOrderRows(),
          // `customerId` is the foreign key, and it repeats: the index a join's inner side can probe.
          indexedColumns: ['id', 'customerId'],
        },
      },
    }),
  },
  customers: {
    id: 'customers',
    table: 'customers',
    make: () => ({
      tables: {
        customers: {
          name: 'customers',
          columns: ['id', 'name', 'city', 'referrer', 'discount'],
          rows: CUSTOMER_ROWS.map((r) => ({ ...r })),
          indexedColumns: ['id'],
        },
      },
    }),
  },
  users: { id: 'users', table: 'users', make: createSeedDatabase },
  transactions: {
    id: 'transactions',
    table: 'transactions',
    make: () => ({
      tables: {
        transactions: {
          name: 'transactions',
          columns: ['id', 'account', 'amount', 'status'],
          rows: transactionRows(),
          indexedColumns: ['id'],
        },
      },
    }),
  },
  employees: {
    id: 'employees',
    table: 'employees',
    make: () => ({
      tables: {
        employees: {
          name: 'employees',
          columns: ['id', 'department', 'office', 'salary'],
          rows: employeeRows(),
          indexedColumns: ['id'],
        },
      },
    }),
  },
  orders: {
    id: 'orders',
    table: 'orders',
    make: () => ({
      tables: {
        orders: {
          name: 'orders',
          columns: ['id', 'customer', 'total', 'status'],
          rows: orderRows(),
          indexedColumns: ['id'],
        },
      },
    }),
  },
  logins: {
    id: 'logins',
    table: 'logins',
    make: () => ({
      tables: {
        logins: {
          name: 'logins',
          columns: ['id', 'user', 'status', 'attempts'],
          rows: loginRows(),
          indexedColumns: ['id'],
        },
      },
    }),
  },
};
