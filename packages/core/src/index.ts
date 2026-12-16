export const VERSION = '2.2.1';

export type {
  EntityFieldInfo,
  EntityRelationInfo,
  FieldExtent,
  FieldExtentField,
  FilterAdapter,
  GroupByCountField,
  VectorSearchOptions,
} from './adapter/adapter.js';
export type { AggregateFn, AggregatePath } from './aggregate/aggregate-path.js';
export { parseAggregatePath } from './aggregate/aggregate-path.js';
export { BaseFilter } from './base-filter.js';
export type { ContextAccessor, ContextStore, UserRef } from './context-accessor.js';
export { resolveFieldAlias } from './decorator/aliases.js';
export type { NormalizedAllowed } from './decorator/allowed.js';
export { allowedFieldNames, normalizeAllowed } from './decorator/allowed.js';
export { ApplyFilter, getApplyFilterMetadata } from './decorator/apply-filter.decorator.js';
export type { ComputedOptions } from './decorator/computed.decorator.js';
export { Computed, getComputedMap, getComputedOptsMap } from './decorator/computed.decorator.js';
export type {
  FilterFieldTypeHint,
  FilterForOptions,
} from './decorator/filter-for.decorator.js';
export {
  FilterFor,
  getFilterForMap,
  getFilterForOptsMap,
} from './decorator/filter-for.decorator.js';
export { Filterable, getFilterableMetadata } from './decorator/filterable.decorator.js';
export type { RelationConfig, RelationsMap } from './decorator/relations.decorator.js';
export { getRelationsMap, Relations, resolveRelation } from './decorator/relations.decorator.js';
export type {
  TenantScopedMetadata,
  TenantScopedOptions,
} from './decorator/tenant-scoped.decorator.js';
export {
  getTenantScopedField,
  getTenantScopedMetadata,
  TenantScoped,
} from './decorator/tenant-scoped.decorator.js';
export {
  FilterException,
  FilterMethodException,
  FilterMissingAdapterException,
  FilterMissingEntityException,
  FilterNotRegisteredException,
  FilterStateUnavailableException,
  FilterValidationException,
  TenantScopeUnavailableException,
  UnknownFilterKeyException,
} from './errors/exceptions.js';
export {
  DEV_TOOLS_SLOT,
  type DevToolCall,
  type DevToolInputProperty,
  type DevToolInputSchema,
  type DevToolsRegistration,
  type DiscoveredFilter,
  type FilterDevTool,
  FilterDevTools,
  type FilterDevToolsDeps,
  filterDevTools,
  type IdentifiedFilter,
  identifyFilters,
  registerFilterDevTools,
} from './explain/dev-tools.js';
export {
  decodeQueryString,
  type FilterExplanation,
  type ParsedFilterRequest,
  type RecordedCondition,
} from './explain/explain.js';
export { FilterExceptionFilter } from './filter/filter-exception.filter.js';
export type { FilterTranslator } from './i18n/filter-i18n.js';
export { FILTER_MESSAGES, type FilterMessageKey } from './i18n/messages.js';
export { normalizeInput } from './input/normalizer.js';
export { resolveInputFromRequest } from './input/source-resolver.js';
export { parseSpatieInput } from './input/spatie-parser.js';
export { ApplyFilterInterceptor } from './interceptor/apply-filter.interceptor.js';
export { FilterModule } from './module.js';
export { ColumnFilterDto } from './operators/column-filter.dto.js';
export type {
  ColumnFilter,
  FilterOperator,
  FilterOperatorAlias,
  FilterOperatorInput,
} from './operators/types.js';
export { FILTER_OPERATORS, OPERATOR_ALIASES } from './operators/types.js';
export type { FieldPathSegment } from './operators/validate-column-filter.js';
export {
  hasArrayPathSegment,
  InvalidColumnFilterError,
  isValidFieldPath,
  MAX_FILTER_DEPTH,
  normalizeOperator,
  parseFieldPath,
  validateColumnFilter,
  validateColumnFilters,
} from './operators/validate-column-filter.js';
export {
  canonicalizeOperatorObject,
  isOperatorObject,
  listOperatorValue,
  valueToColumnFilters,
} from './operators/value-shape.js';
export type { CursorValues } from './pagination/cursor.js';
export {
  buildKeyset,
  decodeCursor,
  encodeCursor,
  extractCursorValues,
} from './pagination/cursor.js';
export type {
  CursorPageInit,
  CursorPageMeta,
  CursorPageResponse,
  CursorParamsOptions,
  OffsetPage,
  OffsetPageInit,
  OffsetPageMeta,
  PageParams,
  PageSizeOptions,
  ParsedCursorParams,
  ResolvedSortItem,
  ResolveSortOptions,
} from './pagination/list-api.js';
export {
  cursorPage,
  cursorPageFrom,
  ListQueryError,
  offsetPage,
  parseCursorParams,
  parsePageParams,
  rejectUnknownParams,
  resolveSort,
} from './pagination/list-api.js';
export type { ComputedRegistryEntry } from './runner.js';
export { buildComputedRegistry, FilterRunner } from './runner.js';
export {
  APPLY_FILTER_METADATA,
  APPLY_FILTER_REQ_KEY,
  COMPUTED_METADATA,
  COMPUTED_OPTS_METADATA,
  CONTEXT_ACCESSOR,
  FILTER_ADAPTER,
  FILTER_ADAPTER_IMPL,
  FILTER_FOR_METADATA,
  FILTER_FOR_OPTS_METADATA,
  FILTER_MODULE_OPTIONS,
  FILTER_RELATIONS_METADATA,
  FILTERABLE_METADATA,
  TENANT_SCOPED_METADATA,
} from './tokens.js';
export type {
  AllowedFieldEntry,
  ApplyFilterOptions,
  ComputedContext,
  ComputedEntry,
  ComputedMap,
  ComputedReturn,
  ComputedSource,
  CursorPage,
  CursorPagination,
  EntityDescription,
  FieldHistogram,
  FieldHistogramSpec,
  FieldMeta,
  FilterableOptions,
  FilterContext,
  FilterEntity,
  FilterInput,
  FilterInputLoose,
  FilterInputStrict,
  FilterMetadata,
  FilterModuleAsyncOptions,
  FilterModuleOptions,
  FilterModuleOptionsFactory,
  GroupByCountBucket,
  GroupByCountItem,
  GroupByCountResult,
  GroupByCountSpec,
  InputFormat,
  InputNormalizer,
  InputSource,
  OffsetPagination,
  OffsetPaginationPerPage,
  OnUnknownKey,
  RelationMeta,
  SchemaEntity,
  SortItem,
  StructuredInput,
  ValidationMode,
} from './types.js';
export { escapeLike } from './utils/escape-like.js';
