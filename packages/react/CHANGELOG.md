# @dudousxd/nestjs-filter-react

## 1.0.0

### Major Changes

- [#280](https://github.com/DavideCarvalho/nestjs-filter/pull/280) [`9d0d4d6`](https://github.com/DavideCarvalho/nestjs-filter/commit/9d0d4d688dd99e5e79a5e13c00ddac642b2cb13e) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Refresh dependencies to their latest versions and promote every package still at 0.x to 1.0.0.

## 0.4.0

### Minor Changes

- [#216](https://github.com/DavideCarvalho/nestjs-filter/pull/216) [`c6c5b8d`](https://github.com/DavideCarvalho/nestjs-filter/commit/c6c5b8d4e99fc35e2ae8239f25586e2940675633) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Require Node.js 24 or newer: `engines.node` is now `>=24` (was `>=20`). CI tests on Node 24 and 26. Nothing else changed: upgrade Node, then the packages.

  > Released as **2.0.1**: `2.0.0` of `@dudousxd/nestjs-filter` and `-mikro-orm` exists on npm from an accidental publish, so this major (Node 24+) ships one patch past it for the whole linked group.

## 0.3.1

### Patch Changes

- [#197](https://github.com/DavideCarvalho/nestjs-filter/pull/197) [`3774fbd`](https://github.com/DavideCarvalho/nestjs-filter/commit/3774fbdc09779521a52458875ca8bdd0e0a3fe28) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Fix packages that could be published without files their `exports` point to. `tsc` builds no longer use a `.tsbuildinfo` that can outlive `dist/` and skip emitting files. A new `check:exports` step (also `prepack`) fails the release if any `exports`/`main`/`types` path is missing.

## 0.3.0

### Minor Changes

- [#91](https://github.com/DavideCarvalho/nestjs-filter/pull/91) [`7c64f10`](https://github.com/DavideCarvalho/nestjs-filter/commit/7c64f105a127a3a24a5c22230437630e0ca51592) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Add `useFieldExtent`, the hook that turns the server's `extent` capability into endpoints a range control can actually use.

  Every app consuming `extent` today hand-wires the same three things next to its table query: the request, the loading state, and the reading of an answer that has two different kinds of nothing in it. That is what this package exists to delete.

  ```tsx
  const [qb, body] = useFilterQuery(api.searchWorkOrders.search.filterQuery);
  const extent = useFieldExtent(body, ["cost", "completedAt"], (b, signal) =>
    post(b, signal)
  );

  const cost = extent.of("cost");
  if (cost.status === "measured")
    return <Slider min={cost.min} max={cost.max} />;
  ```

  **`of(field)` never returns `undefined`.** `measured` / `empty` / `unmeasured` / `loading` / `error` are five separate members, because a control acts differently on each: `empty` means the field was measured and no row in scope carries a value — a filter that selected zero matching rows, not a broken field; `unmeasured` means the field is ABSENT from the answer, which the `fieldExtent` contract defines as "could not be measured at all". That one is terminal — asking again yields the same nothing — so a control that spins on it spins forever. Collapsing either to a nullish min/max is what loses the distinction, and a zero-based column is exactly the case that then renders as "no data".

  **One call, N fields.** The hook takes a list and issues one request, because the server answers N fields in ONE query. A per-field hook would read naturally and quietly turn a table's four range controls into four aggregates over the same filtered set.

  **A stale extent is wrong, not old.** It describes rows the filter no longer selects, so a filter change drops the previous answer during render — not in an effect, which would leave one paint showing endpoints for a set nobody is looking at. In-flight requests are aborted via the signal handed to the fetcher, and a superseded response that lands anyway is discarded by request id rather than trusted to arrive in order.

  **Paging and sorting do not re-measure.** The request carries only the row-selecting part of the built body: `sort`, `paginate`, `include`, `distinct` and `groupByCount` are stripped, so turning a page doesn't pay for an aggregate that would return the identical numbers. It is a denylist, not an allowlist — a caller's own top-level keys (builder `set()`, e.g. a tenant scope a route reads) may narrow the row set, and dropping them would measure a wider set than the table shows.

  **The caller fetches.** The hook takes a `(body, signal) => Promise<...>` fetcher and owns only the lifecycle. This package's peers are React and the client builder; pulling in a query library so a hook could ship would push that choice onto every consumer. It composes with whatever is already there — `body` from `useFilterQuery`, `t.body` from `useFilterTable`. Passing `[]` fields asks nothing at all, so a range panel that has not been opened costs no query.

## 0.2.0

### Minor Changes

- [`a023326`](https://github.com/DavideCarvalho/nestjs-filter/commit/a023326cc18316dfe0c2cb8bf9d4bb3a4ec72c80) - New package: `@dudousxd/nestjs-filter-react`. React adapters that turn the client
  query builder into reactive component state, from declarative to low-level.

  - **`@dudousxd/nestjs-filter-react/nuqs` → `useFilterTable(route, config)`** — the
    declarative, batteries-included hook. Describe the table once (`include`, `sort`,
    `pageSize`, `search`, `filters`) and it owns the URL state, debounce, pagination and
    query rebuild. Returns `{ body, queryOptions, search/setSearch, filters/setFilter,
page/setPage, reset }`. No `useState`, no `useMemo`, no `apply`, no manual parsers.
  - `useFilterQueryUrl(factory, { parsers, apply })` — the lower-level URL hook when you
    need full control over the nuqs parsers and rebuild.
  - `useFilterQuery(factory, init?)` — the core: the builder **is** the state, mutate it
    directly and the component re-renders with a reference-stable `body`. Built on
    `useSyncExternalStore`. No URL involved.

  `nuqs` is an optional peer dependency (only needed for the `/nuqs` subpath).
