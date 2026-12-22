---
"@dudousxd/nestjs-filter-drizzle": patch
---

`DrizzleQuery.executeAndCount()` runs one statement instead of two when the query has no `limit` or `offset`: the rows are the total.
