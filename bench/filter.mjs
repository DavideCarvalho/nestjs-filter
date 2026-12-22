// Before/after benchmark, no services needed. Both builds run in ONE process and alternate, so load
// on the machine hits both alike; the numbers are process CPU per operation.
//
//   pnpm --filter './packages/*' build        (in both checkouts)
//   BASELINE_ROOT=/path/to/built/baseline node bench/filter.mjs [memory|request] [scenario]
//   BASELINE_ROOT=/path/to/built/baseline node bench/filter.mjs sql   (same SQL from both builds?)
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const branch = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const baseline = process.env.BASELINE_ROOT;
if (!baseline) throw new Error('set BASELINE_ROOT to a built checkout of the base commit');
const [group = 'memory', only] = process.argv.slice(2);
const ROUNDS = Number(process.env.ROUNDS ?? 15);
const SLICE_MS = Number(process.env.SLICE_MS ?? 100);
const N = Number(process.env.ROWS ?? 10_000);

async function boot(root) {
  const loader = (pkg) => {
    const require = createRequire(resolve(root, `packages/${pkg}/package.json`));
    return (name) => import(pathToFileURL(require.resolve(name)).href);
  };
  const memoryLoad = loader('memory');
  await memoryLoad('reflect-metadata');
  const core = await memoryLoad('@dudousxd/nestjs-filter');
  const { Test } = await memoryLoad('@nestjs/testing');
  const { Injectable } = await memoryLoad('@nestjs/common');
  const own = (pkg) => import(pathToFileURL(resolve(root, `packages/${pkg}/dist/index.js`)).href);

  /** A runner whose filter class covers `entity`, over `adapter`. */
  const runnerFor = async (entity, adapter) => {
    class UserFilter extends core.BaseFilter {
      static search = ['name', 'email'];
      static sort = ['name', 'age', 'createdAt'];
    }
    core.Filterable({ entity, defaultSort: '-createdAt' })(UserFilter);
    Injectable()(UserFilter);
    const mod = await Test.createTestingModule({
      imports: [
        core.FilterModule.forRoot({ validation: 'off', adapter: { useFactory: () => adapter } }),
        core.FilterModule.forFeature([UserFilter]),
      ],
    }).compile();
    const runner = mod.get(core.FilterRunner);
    return (input, qb) => runner.apply(UserFilter, input, qb);
  };
  return { loader, own, runnerFor };
}

const LIST = {
  filter: {
    status: 'active',
    where: [
      { field: 'age', operator: 'between', value: ['20', '60'] },
      {
        field: 'name',
        operator: 'contains',
        value: 'a',
        OR: [{ field: 'email', operator: 'endsWith', value: '7@acme.com' }],
      },
    ],
  },
  sort: '-createdAt',
  paginate: { page: 2, size: 25 },
};

async function memoryScenarios(app) {
  const { MemoryAdapter, defineCollection } = await app.own('memory');
  // A fixed pseudo-random sequence: both builds see the same rows.
  let state = 42;
  const random = () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  const rows = Array.from({ length: N }, (_, id) => ({
    id,
    name: `${'abcdefghij'[Math.floor(random() * 10)]}${random().toString(36).slice(2, 10)}`,
    email: `u${id}@acme.com`,
    status: ['active', 'invited', 'blocked'][Math.floor(random() * 3)],
    age: Math.floor(random() * 80),
    createdAt: new Date(1.7e12 + Math.floor(random() * 1e10)),
    roles: random() > 0.5 ? ['admin', 'member'] : ['member'],
  }));
  const users = defineCollection({
    name: 'users',
    primaryKey: 'id',
    fields: {
      id: 'number',
      name: 'string',
      email: 'string',
      status: 'string',
      age: 'number',
      createdAt: 'date',
      roles: { type: 'array', of: 'string' },
    },
  });
  const adapter = new MemoryAdapter();
  const apply = await app.runnerFor(users, adapter);
  const page = (input) => async () => {
    const q = adapter.query(users, rows);
    await apply(input, q);
    return q.executeAndCount();
  };
  const paginate = { page: 0, size: 25 };
  return {
    'filter + sort + page': page(LIST),
    'sort all by date, page of 25': page({ sort: '-createdAt', paginate }),
    'sort all by status then name, page of 25': page({ sort: 'status,name', paginate }),
    'sort all by name, no page': page({ sort: 'name' }),
    'search, page of 25': page({ search: 'AB', paginate }),
    'array field in [...]': page({
      filter: { where: [{ field: 'roles', operator: 'in', value: ['admin'] }] },
      paginate,
    }),
    'distinct status': page({ distinct: 'status', sort: 'status' }),
    'group by status': () => adapter.groupByCount(adapter.query(users, rows), 'status', users),
    'keyset, last page': () => {
      const q = adapter.query(users, rows);
      const keyset = [
        { field: 'createdAt', direction: 'asc' },
        { field: 'id', direction: 'asc' },
      ];
      adapter.applyKeysetPagination(q, keyset, ['2023-11-14T22:13:20.000Z', 0]);
      adapter.applyKeysetOrderAndLimit(q, keyset, 25);
      return q.execute();
    },
  };
}

/** Requests whose SQL must be identical in both builds, for every SQL adapter. */
const SHAPES = [
  LIST,
  {},
  { search: 'a_b%', sort: 'name,-age' },
  { distinct: 'status', sort: 'status', paginate: { page: 1, size: 10 } },
  { select: 'id,name', paginate: { page: 0, size: 5 } },
  { filter: { age: { gte: '3', lte: 9 }, name: ['a', 'b'], createdAt: { gt: '2026-01-01' } } },
  ...[
    ['equals', 'x'],
    ['notEquals', 'x'],
    ['notContains', 'x'],
    ['iContains', 'X'],
    ['startsWith', 'x'],
    ['in', ['x', 'y']],
    ['notIn', ['x']],
    ['isEmpty', undefined],
    ['isNotNull', undefined],
  ].map(([operator, value]) => ({ filter: { where: [{ field: 'name', operator, value }] } })),
];

async function requestScenarios(app) {
  const brackets = {};
  LIST.filter.where.forEach((w, i) => {
    brackets[`filter[where][${i}][field]`] = w.field;
    brackets[`filter[where][${i}][operator]`] = w.operator;
    if (Array.isArray(w.value))
      w.value.forEach((v, j) => {
        brackets[`filter[where][${i}][value][${j}]`] = v;
      });
    else brackets[`filter[where][${i}][value]`] = w.value;
  });
  const out = {};

  const { MemoryAdapter, defineCollection } = await app.own('memory');
  const users = defineCollection({
    name: 'users',
    primaryKey: 'id',
    fields: {
      id: 'number',
      name: 'string',
      email: 'string',
      status: 'string',
      age: 'number',
      createdAt: 'date',
    },
  });
  const memory = new MemoryAdapter();
  const applyMemory = await app.runnerFor(users, memory);
  out['core only: parse, validate, dispatch'] = () => applyMemory(LIST, memory.query(users, []));
  out['core only, bracketed query string'] = () => applyMemory(brackets, memory.query(users, []));

  const drizzleLoad = app.loader('drizzle');
  const pgCore = await drizzleLoad('drizzle-orm/pg-core');
  const { drizzle } = await drizzleLoad('drizzle-orm/node-postgres');
  const { DrizzleAdapter } = await app.own('drizzle');
  const table = pgCore.pgTable('users', {
    id: pgCore.integer('id').primaryKey(),
    name: pgCore.text('name'),
    email: pgCore.text('email'),
    status: pgCore.text('status'),
    age: pgCore.integer('age'),
    createdAt: pgCore.timestamp('created_at'),
  });
  const drizzleAdapter = new DrizzleAdapter(drizzle.mock({ schema: { users: table } }));
  const applyDrizzle = await app.runnerFor(table, drizzleAdapter);
  out['drizzle: build SQL'] = async (input = LIST) => {
    const q = drizzleAdapter.createQueryBuilder(table);
    await applyDrizzle(input, q);
    return q.toSQL();
  };

  const columns = {
    id: { type: Number, primary: true },
    name: { type: String },
    email: { type: String },
    status: { type: String },
    age: { type: Number },
    createdAt: { type: 'datetime' },
  };
  const { DataSource, EntitySchema } = await app.loader('typeorm')('typeorm');
  const { TypeOrmAdapter } = await app.own('typeorm');
  class User {}
  const ds = await new DataSource({
    type: 'better-sqlite3',
    database: ':memory:',
    entities: [new EntitySchema({ name: 'User', target: User, columns })],
    synchronize: true,
  }).initialize();
  const typeormAdapter = new TypeOrmAdapter(ds);
  const applyTypeorm = await app.runnerFor(User, typeormAdapter);
  out['typeorm: build SQL'] = async (input = LIST) => {
    const q = ds.getRepository(User).createQueryBuilder('u');
    await applyTypeorm(input, q);
    return q.getQueryAndParameters();
  };

  const mikro = await app.loader('mikro-orm')('@mikro-orm/sqlite');
  const { MikroOrmAdapter } = await app.own('mikro-orm');
  class Person {}
  const orm = await mikro.MikroORM.init({
    dbName: ':memory:',
    allowGlobalContext: true,
    entities: [
      new mikro.EntitySchema({
        class: Person,
        tableName: 'users',
        properties: {
          id: { type: 'number', primary: true },
          name: { type: 'string' },
          email: { type: 'string' },
          status: { type: 'string' },
          age: { type: 'number' },
          createdAt: { type: 'Date' },
        },
      }),
    ],
  });
  const mikroAdapter = new MikroOrmAdapter(orm.em);
  const applyMikro = await app.runnerFor(Person, mikroAdapter);
  out['mikro-orm: build SQL'] = async (input = LIST) => {
    const q = orm.em.createQueryBuilder(Person, 'u');
    await applyMikro(input, q);
    return [q.getQuery(), q.getParams()];
  };
  return out;
}

const scenarios = group === 'memory' ? memoryScenarios : requestScenarios;
const builds = [await scenarios(await boot(baseline)), await scenarios(await boot(branch))];
if (group === 'sql') {
  const names = Object.keys(builds[0]).filter((name) => name.endsWith('build SQL'));
  for (const name of names) {
    for (const shape of SHAPES) {
      const [a, b] = [await builds[0][name](shape), await builds[1][name](shape)];
      if (JSON.stringify(a) !== JSON.stringify(b)) {
        throw new Error(
          `${name} ${JSON.stringify(shape)}\n${JSON.stringify(a)}\n${JSON.stringify(b)}`,
        );
      }
    }
  }
  console.log(`identical SQL and parameters: ${names.length} adapters x ${SHAPES.length} requests`);
  process.exit(0);
}
const median = (values) => {
  const v = [...values].sort((a, b) => a - b);
  return [v[v.length >> 1], v[0], v.at(-1)];
};
console.log(`${group}: CPU us/op, median [min-max] of ${ROUNDS} alternating rounds`);
for (const name of Object.keys(builds[0])) {
  if (only && !name.includes(only)) continue;
  const answers = [];
  for (const build of builds) answers.push(JSON.stringify(await build[name]()));
  if (answers[0] !== answers[1]) throw new Error(`"${name}": the two builds answer differently`);
  const cpu = [[], []];
  for (let round = -4; round < ROUNDS; round++) {
    for (const which of round % 2 ? [1, 0] : [0, 1]) {
      const run = builds[which][name];
      const before = process.cpuUsage();
      const end = performance.now() + SLICE_MS;
      let n = 0;
      do {
        await run();
        n++;
      } while (performance.now() < end);
      const used = process.cpuUsage(before);
      if (round >= 0) cpu[which].push((used.user + used.system) / n);
    }
  }
  const [a, b] = cpu.map(median);
  const show = ([m, lo, hi]) => `${m.toFixed(1)} [${lo.toFixed(1)}-${hi.toFixed(1)}]`;
  const delta = `${(((b[0] - a[0]) / a[0]) * 100).toFixed(0)}%`;
  console.log(`${name.padEnd(42)} ${show(a).padEnd(28)} -> ${show(b).padEnd(28)} ${delta}`);
}
process.exit(0);
