# Filter performance: before and after (2026-12)

Baseline: `e380279` (`origin/main`). Branch: `perf/2026-12`. Node 24. Process CPU per operation,
microseconds, median [min-max] of 15 rounds, both builds alternating in one process. The benchmark
stops if the two builds answer differently.

## In memory, 10 000 rows (`node bench/filter.mjs memory`)

| Operation | Baseline | Branch | CPU |
|---|---:|---:|---:|
| filter + sort + page | 3174.0 [2648.8-3765.8] | 714.9 [666.6-793.2] | -77% |
| sort all by date, page of 25 | 5200.1 [4964.9-6773.9] | 667.9 [612.6-942.3] | -87% |
| sort all by status then name, page of 25 | 5897.0 [5370.2-6949.5] | 839.1 [753.2-1055.2] | -86% |
| sort all by name, no page | 6174.7 [5413.3-8074.1] | 4808.5 [3959.1-6646.0] | -22% (ranges overlap) |
| search, page of 25 | 3278.0 [2777.5-6602.5] | 1177.1 [979.8-1908.5] | -64% |
| array field `in` | 5723.2 [4617.7-7469.0] | 876.5 [729.9-1510.8] | -85% |
| distinct | 3747.1 [3570.9-3964.5] | 1924.3 [1774.9-2277.3] | -49% |
| group by count | 1720.3 [1612.7-2008.8] | 473.1 [426.6-570.8] | -72% |
| keyset page | 7214.7 [6858.3-8639.1] | 2591.6 [2433.7-3010.4] | -64% |

Each page of rows and its total come from one pass instead of two; client values are coerced once
per query; sort keys are read once per row; a page of up to 200 rows is selected without sorting
everything.

## Request path (`node bench/filter.mjs request`)

| Operation | Baseline | Branch |
|---|---:|---:|
| core: parse, validate, dispatch | 12.3 [10.7-21.4] | 10.5 [9.6-17.9] |
| core, bracketed query string | 13.4 [12.6-16.1] | 11.5 [10.6-12.8] |

About 2 us per request, only in apps without `@dudousxd/nestjs-context`. With the builds swapped the
difference stays (+20% / +19% for the baseline), but the ranges overlap.

Building SQL did not get faster on any ORM, and was not meant to. Beware when reading that group:
the build loaded second in the process runs Drizzle's builder about 35% slower, whichever build it
is. `node bench/filter.mjs sql` checks that Drizzle, TypeORM and MikroORM produce identical SQL and
parameters from both builds for 15 request shapes.

## SQL statements

`DrizzleQuery.executeAndCount()` with no `limit` or `offset`: 2 -> 1. With a page window: unchanged.
