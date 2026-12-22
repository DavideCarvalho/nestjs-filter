export const VERSION = '1.0.2';
export type {
  MemoryCollectionDefinition,
  MemoryFieldDefinition,
  MemoryFieldType,
  MemoryRelationDefinition,
  MemoryRelationKind,
  MemoryRowSource,
  MemoryScalarType,
  ResolvedMemoryField,
} from './collection.js';
export {
  defineCollection,
  isMemoryCollection,
  MemoryCollection,
} from './collection.js';
export type { LeafPredicate, OperandSpec } from './evaluate.js';
export {
  coerce,
  columnFiltersPredicate,
  compareValues,
  matchesOperator,
  sortCompare,
} from './evaluate.js';
export { MemoryAdapter } from './memory.adapter.js';
export { MemoryFilter } from './memory-filter.js';
export type {
  MemoryOrderTerm,
  MemoryProjection,
  RowAccessor,
  RowPredicate,
} from './memory-query.js';
export { MemoryQuery } from './memory-query.js';
export { MEMORY_FILTER_ADAPTER, MemoryFilterModule, memoryAdapter } from './module.js';
