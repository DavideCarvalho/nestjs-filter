import type { ColumnFilter } from '@dudousxd/nestjs-filter';
import { describe, expect, it } from 'vitest';
import { operatorTest } from '../src/compile.js';
import { matchesOperator, type OperandSpec, sortCompare } from '../src/evaluate.js';
import {
  defineCollection,
  MemoryAdapter,
  type MemoryOrderTerm,
  type MemoryQuery,
} from '../src/index.js';
import { orderRows } from '../src/order.js';

const OPERATORS = [
  'equals',
  'notEquals',
  'contains',
  'notContains',
  'iContains',
  'startsWith',
  'endsWith',
  'gt',
  'gte',
  'lt',
  'lte',
  'between',
  'notBetween',
  'in',
  'isAnyOf',
  'notIn',
  'isEmpty',
  'isNotEmpty',
  'isNull',
  'isNotNull',
  'exists',
  'notExists',
  'bogus',
];
const SCALARS: unknown[] = [
  null,
  undefined,
  '',
  '1',
  '10',
  '2',
  'a',
  'Ab',
  'true',
  '0',
  0,
  -0,
  1,
  2.5,
  10,
  10n,
  Number.NaN,
  true,
  false,
  new Date('2026-01-02T00:00:00.000Z'),
  '2026-01-02T00:00:00.000Z',
  '2026-01-02',
  { a: 1 },
];
const TYPES = ['string', 'number', 'boolean', 'date', 'json', 'unknown'] as const;
const LISTS: unknown[] = [[], ['1', 'a'], [1, 10], ['1', null], ['2026-01-01', '2026-01-03']];

const outcome = (run: () => boolean) => {
  try {
    return run();
  } catch (error) {
    return (error as Error).message;
  }
};

describe('operatorTest answers exactly as matchesOperator', () => {
  const specs: OperandSpec[] = [
    ...TYPES.map((type) => ({ type, of: 'unknown' as const })),
    { type: 'array', of: 'string' },
    { type: 'array', of: 'number' },
    { type: 'array', of: 'date' },
    { type: 'array', of: 'unknown' },
  ];
  it.each(OPERATORS)('%s', (operator) => {
    for (const spec of specs) {
      const values = spec.type === 'array' ? [...SCALARS, ...LISTS, SCALARS] : SCALARS;
      for (const expected of [...SCALARS, ...LISTS]) {
        const filter = { field: 'x', operator, value: expected } as ColumnFilter;
        // One prepared test for every row, as in a scan.
        const test = operatorTest(filter, spec);
        const got = values.map((value) => outcome(() => test(value)));
        expect(got).toEqual(
          values.map((value) => outcome(() => matchesOperator(value, filter, spec))),
        );
      }
    }
  });

  it('an unsupported operator still only throws once a row is evaluated', () => {
    const filter = { field: 'x', operator: 'bogus', value: 1 } as unknown as ColumnFilter;
    expect(() => operatorTest(filter, { type: 'string', of: 'unknown' })).not.toThrow();
  });
});

describe('orderRows is a plain stable sort', () => {
  type Row = { id: number; a: unknown; b: unknown };
  /** The sort `orderRows` replaced. */
  const reference = (rows: Row[], terms: MemoryOrderTerm<Row>[]) =>
    [...rows].sort((x, y) => {
      for (const term of terms) {
        const c = sortCompare(term.value(x), term.value(y));
        if (c !== 0) return term.direction === 'desc' ? -c : c;
      }
      return 0;
    });
  let state = 7;
  const pick = <T>(from: T[]): T => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return from[state % from.length] as T;
  };
  const pools: Record<string, unknown[]> = {
    numbers: [3, 1, 2, 2, -0, 0, null, undefined, 1.5, Number.POSITIVE_INFINITY],
    strings: ['b', 'a', 'B', '', '10', '2', null, 'é'],
    booleans: [true, false, null],
    dates: [new Date(3), new Date(1), new Date(1), null],
    mixed: [2, 10, '1a', '10', '2', true, null, new Date(5), 'x'],
    odd: [Number.NaN, 1, 2, 5n, { a: 1 }, [2]],
    nulls: [null, undefined],
  };

  it.each(Object.keys(pools))('%s', (name) => {
    for (const size of [0, 1, 2, 5, 60, 300]) {
      for (const [first, second] of [
        ['asc', 'desc'],
        ['desc', 'asc'],
      ] as const) {
        const rows = Array.from({ length: size }, (_, id) => ({
          id,
          a: pick(pools[name] as unknown[]),
          b: pick(pick(Object.values(pools))),
        }));
        const terms: MemoryOrderTerm<Row>[] = [
          { value: (r) => r.a, direction: first },
          { value: (r) => r.b, direction: second },
        ];
        for (const used of [terms.slice(0, 1), terms]) {
          const expected = reference(rows, used).map((r) => r.id);
          expect(orderRows([...rows], used).map((r) => r.id)).toEqual(expected);
          for (const end of [0, 1, 3, 25, 74, 200, 1000]) {
            const page = orderRows([...rows], used, end).slice(0, end);
            expect(page.map((r) => r.id)).toEqual(expected.slice(0, end));
          }
        }
      }
    }
  });

  it('many small groups of ties whose second key mixes types', () => {
    for (let round = 0; round < 200; round++) {
      const rows = Array.from({ length: 120 }, (_, id) => ({
        id,
        a: pick(Array.from({ length: 30 }, (_, n) => n)),
        b: pick(pools.mixed as unknown[]),
      }));
      const terms: MemoryOrderTerm<Row>[] = [
        { value: (r) => r.a, direction: pick(['asc', 'desc']) },
        { value: (r) => r.b, direction: pick(['asc', 'desc']) },
      ];
      const expected = reference(rows, terms).map((r) => r.id);
      for (const end of [1, 4, 10, 29]) {
        const page = orderRows([...rows], terms, end).slice(0, end);
        expect(page.map((r) => r.id)).toEqual(expected.slice(0, end));
      }
    }
  });
});

describe('MemoryQuery reads each row once per page', () => {
  interface Item {
    id: number;
    group: string;
  }
  const rows: Item[] = Array.from({ length: 100 }, (_, i) => ({ id: i, group: `g${i % 3}` }));
  const calls = { score: 0, predicate: 0, tie: 0 };
  const items = defineCollection<Item>({
    name: 'items',
    primaryKey: 'id',
    fields: {
      id: 'number',
      group: 'string',
      score: {
        type: 'number',
        get: (r) => {
          calls.score++;
          return -r.id;
        },
      },
    },
  });
  const query = (): MemoryQuery<Item> => {
    calls.score = 0;
    calls.predicate = 0;
    return new MemoryAdapter().query(items, rows).where((...args: unknown[]) => {
      expect(args).toHaveLength(1);
      calls.predicate++;
      return (args[0] as Item).id % 2 === 0;
    });
  };

  it('page and total come from one pass; a sort key is read once per kept row', async () => {
    const q = query().limit(5).offset(5);
    new MemoryAdapter().applySort(q, [{ field: 'score', direction: 'asc' }]);
    const { rows: page, total } = await q.executeAndCount();
    expect(page.map((r) => r.id)).toEqual([88, 86, 84, 82, 80]);
    expect(total).toBe(50);
    expect(calls).toMatchObject({ predicate: 100, score: 50 });
    expect(await q.execute()).toEqual(page);
    expect(await q.count()).toBe(total);
  });

  it('distinct tuples: same total with and without a window, source rows untouched', async () => {
    const before = structuredClone(rows);
    const adapter = new MemoryAdapter();
    const q = query().limit(2);
    adapter.applyDistinct(q, ['group']);
    adapter.applySort(q, [{ field: 'group', direction: 'desc' }]);
    expect(await q.executeAndCount()).toEqual({
      rows: [{ group: 'g2' }, { group: 'g1' }],
      total: 3,
    });
    expect(rows).toEqual(before);
  });
});
