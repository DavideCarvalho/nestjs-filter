---
"@dudousxd/nestjs-filter-memory": patch
---

Faster queries over arrays. A page and its total come from one pass over the rows, client values are coerced once per query instead of per row, sort keys are read once per row, and a short page is selected without sorting everything. Results are unchanged.
