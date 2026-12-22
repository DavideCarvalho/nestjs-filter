# @dudousxd/nestjs-filter-memory

## 1.0.2

### Patch Changes

- [#294](https://github.com/DavideCarvalho/nestjs-filter/pull/294) [`4671db5`](https://github.com/DavideCarvalho/nestjs-filter/commit/4671db55c49303a668ce05f4eb913c1472d21b59) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Faster queries over arrays. A page and its total come from one pass over the rows, client values are coerced once per query instead of per row, sort keys are read once per row, and a short page is selected without sorting everything. Results are unchanged.

## 1.0.0

### Major Changes

- [#280](https://github.com/DavideCarvalho/nestjs-filter/pull/280) [`9d0d4d6`](https://github.com/DavideCarvalho/nestjs-filter/commit/9d0d4d688dd99e5e79a5e13c00ddac642b2cb13e) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Refresh dependencies to their latest versions and promote every package still at 0.x to 1.0.0.

## 0.2.0

### Minor Changes

- [#216](https://github.com/DavideCarvalho/nestjs-filter/pull/216) [`c6c5b8d`](https://github.com/DavideCarvalho/nestjs-filter/commit/c6c5b8d4e99fc35e2ae8239f25586e2940675633) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Require Node.js 24 or newer: `engines.node` is now `>=24` (was `>=20`). CI tests on Node 24 and 26. Nothing else changed: upgrade Node, then the packages.

  > Released as **2.0.1**: `2.0.0` of `@dudousxd/nestjs-filter` and `-mikro-orm` exists on npm from an accidental publish, so this major (Node 24+) ships one patch past it for the whole linked group.

## 0.1.3

### Patch Changes

- [#197](https://github.com/DavideCarvalho/nestjs-filter/pull/197) [`3774fbd`](https://github.com/DavideCarvalho/nestjs-filter/commit/3774fbdc09779521a52458875ca8bdd0e0a3fe28) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Fix packages that could be published without files their `exports` point to. `tsc` builds no longer use a `.tsbuildinfo` that can outlive `dist/` and skip emitting files. A new `check:exports` step (also `prepack`) fails the release if any `exports`/`main`/`types` path is missing.

## 0.1.2

### Patch Changes

- Back on this line after the accidental major.

> `1.0.0` was published by mistake when a major changeset cascaded through the peer dependencies, and is deprecated.

## 1.0.0

### Patch Changes

- Updated dependencies [[`d72540d`](https://github.com/DavideCarvalho/nestjs-filter/commit/d72540db4e664cf4ab464b9067da84b9ea37c081)]:
  - @dudousxd/nestjs-filter@2.0.0

## 0.1.1

### Patch Changes

- [#188](https://github.com/DavideCarvalho/nestjs-filter/pull/188) [`c68ffc2`](https://github.com/DavideCarvalho/nestjs-filter/commit/c68ffc222e365eb53791097ee1b8a5f6013a8651) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Republish from CI through npm trusted publishing (OIDC) so the release carries a provenance attestation; 0.1.0 was a one-time manual first publish.

## 0.1.0

### Minor Changes

- [#184](https://github.com/DavideCarvalho/nestjs-filter/pull/184) [`b6a2f19`](https://github.com/DavideCarvalho/nestjs-filter/commit/b6a2f19469a2a6cddf2d20860cdffe3f334600ac) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - New package `@dudousxd/nestjs-filter-memory`: an in-memory adapter that runs the same structured input against plain arrays.

  - A collection is the entity: `defineCollection({ name, fields, primaryKey, relations, rows? })`. `fields` is the allowlist (types `string`/`number`/`boolean`/`date`/`array`/`json`/`unknown`, optional `get` accessor for virtual fields); relations are `{ kind, target, get }`.
  - `MemoryFilter<T>` base class; `this.$query` is a `MemoryQuery` (`where(row => bool)`, `whereFilter(...ColumnFilter)`), executed with the request's rows: `execute(rows)`, `executeAndCount(rows)`, `paginate(rows)` (`{ data, meta: { total, page, perPage, lastPage } }`).
  - Full runner surface: operators with AND/OR, auto-fields, search, sort, offset and cursor pagination (`findPage`), `distinct`, `select`, includes (attached to copies), dot-notation relation filters with EXISTS semantics, JSON sub-paths, to-many aggregates, function-form computed fields, `findAndCount`, `describe`, `groupByCount`, `fieldExtent`.
  - Semantics match the SQL adapters (Postgres reference): SQL NULL logic, case-sensitive `equals`/`contains`, value coercion to the declared type, NULLS LAST ordering. The adapter runs the cross-adapter contract suite alongside TypeORM, MikroORM and Drizzle.
  - Register with `FilterModule.forRoot({ adapter: memoryAdapter() })`, or next to a database adapter via `@Filterable({ entity, adapter: MEMORY_FILTER_ADAPTER })`.
