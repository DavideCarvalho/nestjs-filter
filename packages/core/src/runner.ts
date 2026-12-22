import {
  BadRequestException,
  Inject,
  Injectable,
  type InjectionToken,
  Logger,
  Optional,
  type Type,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type {
  FieldExtent,
  FieldExtentField,
  FilterAdapter,
  GroupByCountField,
} from './adapter/adapter.js';
import { parseAggregatePath } from './aggregate/aggregate-path.js';
import { aggregateFnsForColumnType } from './aggregate/aggregate-rules.js';
import { runWithFilterState } from './als-store.js';
import type { ContextAccessor } from './context-accessor.js';
import { resolveFieldAlias } from './decorator/aliases.js';
import {
  allowedFieldNames,
  type NormalizedAllowed,
  normalizeAllowed,
} from './decorator/allowed.js';
import { getComputedMap, getComputedOptsMap } from './decorator/computed.decorator.js';
import { getFilterForMap } from './decorator/filter-for.decorator.js';
import { getFilterableMetadata } from './decorator/filterable.decorator.js';
import { type RelationConfig, resolveRelation } from './decorator/relations.decorator.js';
import { getTenantScopedMetadata } from './decorator/tenant-scoped.decorator.js';
import {
  FilterMethodException,
  FilterNotRegisteredException,
  TenantScopeUnavailableException,
  UnknownFilterKeyException,
} from './errors/exceptions.js';
import {
  type FilterExplanation,
  type ParsedFilterRequest,
  type RecordedCondition,
  recordingAdapter,
  recordingBuilder,
  rejectionOf,
  show,
  type ValueDescriber,
} from './explain/explain.js';
import { type FilterTranslator, filterMessage, I18N_SERVICE } from './i18n/filter-i18n.js';
import type { FilterMessageKey } from './i18n/messages.js';
import { expandBracketKeys } from './input/bracket-keys.js';
import { resolveDispatchTarget } from './input/dispatcher.js';
import { normalizeInput } from './input/normalizer.js';
import { parseSpatieInput } from './input/spatie-parser.js';
import { validateInput } from './input/validator.js';
import type { ColumnFilter, FilterOperator } from './operators/types.js';
import {
  InvalidColumnFilterError,
  isValidFieldPath,
  normalizeOperator,
  validateColumnFilters,
} from './operators/validate-column-filter.js';
import { canonicalizeOperatorObject, listOperatorValue } from './operators/value-shape.js';
import {
  buildKeyset,
  decodeCursor,
  encodeCursor,
  extractCursorValues,
} from './pagination/cursor.js';
import { CONTEXT_ACCESSOR, FILTER_ADAPTER, FILTER_MODULE_OPTIONS } from './tokens.js';
import type {
  ComputedEntry,
  ComputedSource,
  CursorPage,
  EntityDescription,
  FieldHistogram,
  FieldHistogramSpec,
  FieldMeta,
  FilterContext,
  FilterEntity,
  FilterMetadata,
  FilterModuleOptions,
  GroupByCountBucket,
  GroupByCountItem,
  GroupByCountResult,
  GroupByCountSpec,
  RelationMeta,
  SortItem,
} from './types.js';

/**
 * A set-like interface for checking auto-field membership.
 * When autoFields is `true` (match all), we use a special object
 * whose `has()` always returns true.
 */
type AutoFieldSet = { has(key: string): boolean };

/**
 * A throwaway instance to bind `@Computed` methods against when the only
 * metadata source is the entity itself (dynamic mode). An entity CLASS gets an
 * object on its prototype; a schema object (a Drizzle table — see
 * {@link FilterEntity}) has no prototype to borrow, and no `@Computed` methods
 * either, so a bare object stands in.
 */
/** The adapter's `describeValue`, bound, for rendering a dry run's recorded arguments. */
function describerOf(adapter: FilterAdapter | null): ValueDescriber | undefined {
  return adapter?.describeValue ? (value) => adapter.describeValue?.(value) : undefined;
}

function entityPrototypeOf(entity: FilterEntity): object {
  return typeof entity === 'function' ? Object.create(entity.prototype as object) : {};
}

/**
 * A readable name for an entity in log and error messages. A class reports its
 * own name; a schema object reports its constructor's (never a `name` property,
 * which on a Drizzle table is the `name` COLUMN when the table has one).
 */
function entityName(entity: FilterEntity): string {
  if (typeof entity === 'function') return entity.name;
  return (entity as { constructor?: { name?: string } }).constructor?.name ?? 'entity';
}

const MATCH_ALL_SET: AutoFieldSet = { has: () => true };

/**
 * Bars behind a range control when the request names no `buckets` count. Ten is
 * what a slider-width strip of bars reads as; the exact number matters less
 * than having one, because the alternative is a caller inventing a bucket WIDTH
 * — which is the thing it cannot compute (see {@link FilterRunner.fieldHistogram}).
 */
const DEFAULT_HISTOGRAM_BUCKETS = 10;

/**
 * Ceiling on the requested bucket count. The SQL costs the same whatever the
 * width is, but the RESULT does not: the runner materializes one entry per
 * bucket including empty ones, so `buckets: 1e9` would be a gigabyte of JSON
 * describing a control a thousand pixels wide. Clamped rather than rejected —
 * the number is a rendering hint, not a semantic choice.
 */
const MAX_HISTOGRAM_BUCKETS = 1000;

/**
 * One resolved entry of the computed-field registry: the dev-provided SQL
 * `source` plus the runtime flags carried by the declaration (the inline
 * `@Filterable.computed` object form, or `@Computed`'s options).
 *
 * - `project` — when `true`, `FilterRunner.apply()` projects the computed
 *   expression into the SELECT list under its alias via the adapter's
 *   `applyComputedSelect` capability, so executed rows carry the value.
 *   `false` (the default) keeps the historical filter/sort-only behavior.
 */
export interface ComputedRegistryEntry {
  source: ComputedSource;
  project: boolean;
}

/**
 * Merges the inline `@Filterable.computed` map and `@Computed`-decorated
 * methods into a single alias → {@link ComputedRegistryEntry} registry.
 *
 * - Inline map entries are unwrapped: `{ source, type, project }` →
 *   `{ source, project }` (the `type` is a codegen-only hint, never read at
 *   runtime; `project` defaults to `false`).
 * - `@Computed` methods are bound to `instance` and wrapped so they satisfy
 *   the `ComputedSource` function shape (`(ctx) => ComputedReturn`); their
 *   `project` flag is read from the `@Computed` options map.
 * - On an alias clash between the inline map and a decorator method, the
 *   decorator wins — it is the more specific, closer-to-usage declaration.
 *
 * `FilterClass` (the constructor) is the metadata target — matching
 * `getFilterableMetadata`/`getFilterForMap`'s convention — while `instance` is
 * used only to bind decorated methods.
 */
export function buildComputedRegistry(
  FilterClass: Function | object,
  instance: object,
): Map<string, ComputedRegistryEntry> {
  const registry = new Map<string, ComputedRegistryEntry>();

  const inline = (getFilterableMetadata(FilterClass as never)?.computed ?? {}) as Record<
    string,
    ComputedEntry
  >;
  for (const [alias, entry] of Object.entries(inline)) {
    if (typeof entry === 'object' && entry !== null && 'source' in entry) {
      registry.set(alias, { source: entry.source, project: entry.project === true });
    } else {
      registry.set(alias, { source: entry as ComputedSource, project: false });
    }
  }

  const decoratorOpts = getComputedOptsMap(FilterClass);
  for (const [alias, methodName] of getComputedMap(FilterClass)) {
    const method = (instance as Record<string, unknown>)[methodName];
    if (typeof method === 'function') {
      const bound = method as (ctx: unknown) => unknown;
      registry.set(alias, {
        source: ((ctx) => bound.call(instance, ctx)) as ComputedSource,
        project: decoratorOpts.get(alias)?.project === true,
      });
    }
  }

  return registry;
}

/**
 * Folds a top-level `where` into `filter.where`.
 *
 * `where` belongs inside `filter` (`{ filter: { where: [...] } }`), but it is just as natural to send
 * it next to `filter` — `?where[0][field]=seats&sort=-createdAt` on a GET, or `{ where, sort }` in a
 * body — and that shape used to be dropped in silence once any other structured key was present:
 * the request answered with every row, which reads exactly like a successful query. Both lists are
 * kept (ANDed, like every top-level `where` entry). A `where` that is not a list is left alone.
 */
function mergeTopLevelWhere(filter: unknown, where: unknown): unknown {
  if (!Array.isArray(where) || where.length === 0) return filter ?? undefined;
  if (filter == null) return { where };
  if (typeof filter !== 'object' || Array.isArray(filter)) return filter;
  const existing = (filter as Record<string, unknown>).where;
  return {
    ...(filter as Record<string, unknown>),
    where: Array.isArray(existing) ? [...existing, ...where] : where,
  };
}

@Injectable()
export class FilterRunner {
  private readonly logger = new Logger(FilterRunner.name);

  /** The application-wide adapter (`FilterModule.forRoot`'s), used by every filter that does not
   *  name its own — see {@link FilterableOptions.adapter}. */
  private defaultAdapter: FilterAdapter | null;

  /** Adapters resolved from a filter-declared token, memoized per token: they are application-scoped
   *  providers, so re-resolving them per request is pure overhead. */
  private readonly scopedAdapters = new Map<InjectionToken, FilterAdapter>();

  /** Per-entity metadata cache for `describe()`. Metadata is static at runtime. */
  private readonly descriptionCache = new WeakMap<object, EntityDescription>();
  /** {@link resolveAutoFields} per filter class; its inputs are all static metadata. */
  private readonly autoFieldCache = new WeakMap<Function, AutoFieldSet | null>();
  /** Entities already warned about a wide auto-detected global search, per hint. */
  private readonly slowSearchWarned = new WeakMap<object, Set<string>>();

  constructor(
    private readonly moduleRef: ModuleRef,
    @Inject(FILTER_MODULE_OPTIONS) private readonly options: FilterModuleOptions,
    @Inject(FILTER_ADAPTER) injectedAdapter: FilterAdapter | null,
    @Optional()
    @Inject(CONTEXT_ACCESSOR)
    private readonly contextAccessor?: ContextAccessor,
    @Optional()
    @Inject(I18N_SERVICE)
    private readonly i18n?: FilterTranslator,
  ) {
    this.defaultAdapter = injectedAdapter;
  }

  /**
   * A 400 with the client-facing message for `key`, translated through
   * `@nestjs/i18n` (`filter.<key>`) when the app registers it and its catalogs
   * have the key, in English otherwise.
   */
  private badRequest(key: FilterMessageKey, args?: Record<string, unknown>): BadRequestException {
    return new BadRequestException(filterMessage(this.i18n, key, args));
  }

  /**
   * {@link validateColumnFilters} for client input: a malformed clause (an unknown operator, a bad
   * field path, a missing value) is the client's mistake, so it surfaces as a 400 with the
   * validator's message rather than a 500.
   */
  private validateClientFilters(filters: ColumnFilter[]): void {
    try {
      validateColumnFilters(filters);
    } catch (error) {
      if (error instanceof InvalidColumnFilterError) throw new BadRequestException(error.message);
      throw error;
    }
  }

  /**
   * {@link validateClientFilters} for an aggregate clause (`posts.$count`), whose `$` path the
   * column grammar would reject: the operator and value are checked under a placeholder field, and
   * the canonical clause (aliases resolved) comes back under its own field.
   */
  private validateAggregateClause(clause: ColumnFilter): ColumnFilter {
    const checked: ColumnFilter = { ...clause, field: 'aggregate' };
    this.validateClientFilters([checked]);
    return { ...checked, field: clause.field };
  }

  /**
   * Soft-detects the current-request context accessor owned by
   * `@dudousxd/nestjs-context`. Prefers the value injected into this module;
   * falls back to a non-strict {@link ModuleRef} lookup so an accessor provided
   * by ANY module (e.g. a global ContextModule) is still found. Returns
   * `undefined` when nestjs-context is not installed/bound — the filter context
   * helpers then return undefined and behavior is unchanged.
   */
  private resolveContextAccessor(): ContextAccessor | undefined {
    if (this.contextAccessor) return this.contextAccessor;
    // Without nestjs-context this misses on every request. The miss is not remembered: an accessor
    // registered later (a lazy module) must scope `@TenantScoped` queries from then on. Only the
    // stack trace Nest's exception would capture, which nobody reads, is skipped.
    const { stackTraceLimit } = Error;
    try {
      // `Reflect.set`: where `Error` is frozen this does nothing instead of throwing.
      Reflect.set(Error, 'stackTraceLimit', 0);
      return this.moduleRef.get<ContextAccessor>(CONTEXT_ACCESSOR, { strict: false }) ?? undefined;
    } catch {
      return undefined;
    } finally {
      Reflect.set(Error, 'stackTraceLimit', stackTraceLimit);
    }
  }

  /**
   * Lazily resolves the adapter from the DI container if the injected
   * value is null. This handles the case where the adapter module
   * (e.g. MikroOrmFilterModule) is imported after FilterModule.forRoot()
   * and the FilterRunner's local injection gets null.
   */
  /**
   * Applies the `@TenantScoped(field)` constraint: `where field = tenantId()`. With nothing to scope
   * by, the query runs unscoped with a warning, or throws under `{ required: true }`. The constraint
   * goes through the adapter's auto-field mechanism (the same path equality filters use), so it stays
   * portable across ORMs.
   */
  private applyTenantScope<Q>(
    FilterClass: Function,
    qb: Q,
    adapter: FilterAdapter | null,
    contextAccessor: ContextAccessor | undefined,
  ): void {
    const scope = getTenantScopedMetadata(FilterClass);
    if (!scope) return;
    const unavailable = (reason: TenantScopeUnavailableException['reason']) => {
      const error = new TenantScopeUnavailableException(FilterClass.name, reason);
      if (scope.required) throw error;
      this.logger.warn(`${error.message} Running UNSCOPED.`);
    };
    const tenantId = contextAccessor?.tenantId();
    if (tenantId === undefined) {
      unavailable(contextAccessor === undefined ? 'no-accessor' : 'no-tenant');
      return;
    }
    if (!adapter?.applyAutoField) {
      unavailable('no-adapter-support');
      return;
    }
    adapter.applyAutoField(qb as unknown, scope.field, tenantId);
  }

  /**
   * The adapter that answers for a request, given the classes it is made against.
   *
   * The FIRST source declaring `@Filterable({ adapter })` wins (a filter class before the entity it
   * targets, since the class is the more specific declaration), and everything else falls through to
   * the application-wide adapter. Sources are passed as they are known at the call site; `undefined`
   * entries are skipped, so a dynamic call with no filter class behaves exactly as before.
   *
   * A declared token that does not resolve THROWS rather than falling back: a filter naming the
   * adapter it needs, then quietly running on a different backend's, would answer with rows from the
   * wrong data source — a failure that looks like a successful query.
   */
  private resolveAdapter(...sources: Array<FilterEntity | undefined>): FilterAdapter | null {
    for (const source of sources) {
      const token = source ? getFilterableMetadata(source)?.adapter : undefined;
      if (token === undefined) continue;
      const cached = this.scopedAdapters.get(token);
      if (cached) return cached;
      let resolved: FilterAdapter | null = null;
      try {
        resolved = this.moduleRef.get<FilterAdapter>(token, { strict: false });
      } catch {
        resolved = null;
      }
      if (!resolved) {
        throw new Error(
          `@Filterable on ${source ? entityName(source) : undefined} names an adapter token that is not registered. Provide it in a module reachable from this one.`,
        );
      }
      this.scopedAdapters.set(token, resolved);
      return resolved;
    }
    if (this.defaultAdapter) return this.defaultAdapter;
    try {
      const resolved = this.moduleRef.get(FILTER_ADAPTER, { strict: false });
      if (resolved) {
        this.defaultAdapter = resolved;
      }
      return this.defaultAdapter;
    } catch {
      return null;
    }
  }

  /**
   * Warn that a requested feature was skipped because the active adapter doesn't
   * implement the backing method. Single-sources the message so every capability
   * gate reports skips in one consistent format.
   */
  private warnUnsupported(feature: string, method: string): void {
    this.logger.warn(`${feature} but adapter does not support ${method}. Skipping.`);
  }

  /**
   * Remaps a parsed field list through `@Filterable.aliases`. Used by
   * `distinct`/`select` (via {@link applyProjection}) and the pre-execution
   * distinct-field resolution `findAndCount` does ahead of `applyDynamic`.
   * A no-op when `meta` declares no aliases.
   */
  private remapFieldAliases(fields: string[], meta: FilterMetadata | undefined): string[] {
    if (!meta?.aliases) return fields;
    return fields.map((field) => resolveFieldAlias(meta, field));
  }

  /**
   * Remaps `SortItem.field` through `@Filterable.aliases`. Only the
   * client-supplied sort is ever passed through this — `defaultSort` is
   * developer-declared server config, already written in real entity-path
   * terms, so it never needs (or gets) alias resolution.
   */
  private remapSortAliases(sorts: SortItem[], meta: FilterMetadata | undefined): SortItem[] {
    if (!meta?.aliases) return sorts;
    return sorts.map((sort) => ({ ...sort, field: resolveFieldAlias(meta, sort.field) }));
  }

  /**
   * Remaps every input key through `@Filterable.aliases`. Called right after
   * normalization and BEFORE class-validator (`validateInput`) and
   * @FilterFor/relation/computed/auto-field dispatch, so decorators and
   * dispatch logic keyed by the real entity path see the resolved key, never
   * the alias — an alias pointing at a computed field name resolves to that
   * computed field, an alias pointing at a `@FilterFor` key dispatches to
   * that method, etc.
   */
  private remapAliasedKeys(
    input: Record<string, unknown>,
    meta: FilterMetadata | undefined,
  ): Record<string, unknown> {
    if (!meta?.aliases) return input;
    const remapped: Record<string, unknown> = Object.create(null);
    for (const [key, value] of Object.entries(input)) {
      remapped[resolveFieldAlias(meta, key)] = value;
    }
    return remapped;
  }

  /**
   * Remaps every `field` in a `where[]` ColumnFilter tree through
   * `@Filterable.aliases`, recursing into AND/OR groups. Run BEFORE operator-
   * allowlist enforcement, `validateColumnFilters`, and (in dynamic mode)
   * `pruneUnknownColumnFilters` — those all validate the resolved target,
   * never the alias key.
   */
  private remapColumnFilterAliases(
    filters: ColumnFilter[],
    meta: FilterMetadata | undefined,
  ): ColumnFilter[] {
    if (!meta?.aliases) return filters;
    const remap = (clauses: ColumnFilter[]): ColumnFilter[] =>
      clauses.map((clause) => ({
        ...clause,
        ...(clause.field && { field: resolveFieldAlias(meta, clause.field) }),
        ...(clause.AND && { AND: remap(clause.AND) }),
        ...(clause.OR && { OR: remap(clause.OR) }),
      }));
    return remap(filters);
  }

  /**
   * Describes an entity's filterable/sortable scalar fields and its one-hop
   * relations, read entirely from the ORM's metadata (via the adapter) — no
   * hand-maintained field map required. Memoized per entity class.
   *
   * Intended for building dynamic UIs (column pickers, filter builders) and
   * the `meta.fields` payload of generic, table-name-driven endpoints.
   */
  describe(entity: FilterEntity): EntityDescription {
    const cached = this.descriptionCache.get(entity);
    if (cached) return cached;

    const adapter = this.resolveAdapter(entity);
    const fields: Record<string, FieldMeta> = {};
    const relations: Record<string, RelationMeta> = {};

    for (const field of adapter?.getEntityFields?.(entity) ?? []) {
      fields[field.name] = { type: field.type, column: field.columnName };
    }

    for (const relation of adapter?.getEntityRelations?.(entity) ?? []) {
      const relationFields: Record<string, FieldMeta> = {};
      for (const field of adapter?.getRelatedFields?.(entity, relation.name) ?? []) {
        relationFields[field.name] = { type: field.type, column: field.columnName };
      }
      relations[relation.name] = {
        kind: relation.type,
        target: relation.targetEntity,
        fields: relationFields,
      };
    }

    const description: EntityDescription = { fields, relations };
    this.descriptionCache.set(entity, description);
    return description;
  }

  /**
   * Shared input preamble for {@link apply} and {@link applyDynamic}: pull the
   * structured sections (include/search/sort/distinct/select/paginate) out of the
   * raw input, split off column (`where`) filters, and normalize the remaining
   * field keys. Validation is intentionally left to the caller (static `apply`
   * runs it on `normalized`; dynamic mode has no filter class to validate against).
   */
  private prepareInput(input: unknown, internal: { native?: boolean }) {
    const rawInput = this.extractStructuredInput(input, {
      ...(internal.native !== undefined && { native: internal.native }),
    });
    const { columnFilters, remainingInput } = this.extractColumnFilters(rawInput.filter);
    const normalized = normalizeInput(remainingInput, {
      normalizer: this.options.inputNormalizer ?? 'camelCase',
      dropId: this.options.dropId ?? false,
      ...(this.options.stripEmpty !== undefined && { stripEmpty: this.options.stripEmpty }),
    });
    return {
      rawInclude: rawInput.include,
      rawSearch: rawInput.search,
      rawSort: rawInput.sort,
      rawDistinct: rawInput.distinct,
      rawSelect: rawInput.select,
      rawPaginate: rawInput.paginate,
      columnFilters,
      normalized,
    };
  }

  /**
   * Apply a projection stage (DISTINCT or sparse SELECT). Parses the requested
   * fields, validates them against the optional allowlist + entity metadata, and
   * applies them via the adapter. When the adapter can't project, an optional
   * `unsupported` feature/method is logged — static mode warns, dynamic stays silent.
   * Mirrors the original guard: a call needs both a supporting adapter AND a
   * resolved entity, so a missing entity is a silent no-op (never a warning).
   *
   * When a `computed` registry is given (the static `distinct` call site),
   * requested fields matching a registry alias bypass column validation —
   * they are dev-declared, not real columns, mirroring how computed sorts
   * bypass {@link validateSorts} — and are dispatched via `applyComputed`
   * (warn-and-skip through `computedUnsupported` when the adapter lacks the
   * capability). Plain columns are applied FIRST in one batched `apply` call
   * (preserving the historical adapter contract), then each computed alias in
   * request order.
   *
   * @returns `true` when any projection (plain or computed) was applied to the
   *   builder — the static distinct call site uses this to suppress
   *   `project: true` computed SELECT projection, which only augments
   *   entity-row output.
   */
  private applyProjection<Q>(
    qb: Q,
    rawFields: unknown,
    opts: {
      entity: FilterEntity | undefined;
      adapter: FilterAdapter | null;
      allowed: readonly string[] | undefined;
      throwOnInvalid: boolean;
      apply: ((qb: unknown, fields: string[], entity: FilterEntity) => void) | undefined;
      unsupported?: { feature: string; method: string };
      /**
       * `@Filterable` metadata (or entity-level metadata, in dynamic mode)
       * whose `aliases` — if any — client field names are resolved against
       * before validation.
       */
      aliasMeta?: FilterMetadata | undefined;
      /** Computed-field registry; fields matching an alias route to `applyComputed`. */
      computed?: Map<string, ComputedRegistryEntry> | undefined;
      /** Bound adapter capability for projecting one computed alias. */
      applyComputed?: ((qb: unknown, alias: string, source: ComputedSource) => void) | undefined;
      /** warn-and-skip descriptor when `applyComputed` is unavailable. */
      computedUnsupported?: { feature: string; method: string };
      /** Allowlist gating aggregate paths, mirroring the where[]/structured paths. */
      autoFieldSet?: AutoFieldSet | null | undefined;
    },
  ): string[] {
    const { entity, adapter, allowed, throwOnInvalid, apply, unsupported, aliasMeta } = opts;
    const { computed, applyComputed, computedUnsupported } = opts;
    const fields = this.remapFieldAliases(this.parseDistinct(rawFields), aliasMeta);
    if (fields.length === 0) return [];

    // Split computed aliases and aggregate paths (both dev-declared or
    // synthesized, neither a real column — same rationale as computed sorts)
    // from plain column fields. Without the aggregate split, a path the
    // generated union advertises — and `distinct(...)` accepts, being typed
    // off that union — would fail column validation and be dropped SILENTLY,
    // returning rows that ignore the DISTINCT that was requested.
    const computedAliases = computed ? fields.filter((f) => computed.has(f)) : [];
    const aggregateFields = fields.filter(
      (f) => !computed?.has(f) && parseAggregatePath(f) !== null,
    );
    const plainFields =
      computedAliases.length > 0 || aggregateFields.length > 0
        ? fields.filter((f) => !computed?.has(f) && parseAggregatePath(f) === null)
        : fields;

    // The fields that reached the projection, NOT the ones that were asked
    // for: everything dropped on the way (failed validation, refused by the
    // allowlist, an aggregate outside the auto-field set) has to stay out, so a
    // caller can order by what this returns and still emit a legal
    // `SELECT DISTINCT` — see `apply()`'s distinct-ordering fallback.
    const applied = new Set<string>();
    if (plainFields.length > 0) {
      if (apply && adapter && entity) {
        const valid = this.validateDistinct(
          plainFields,
          allowed as string[] | undefined,
          adapter,
          entity,
          throwOnInvalid,
        );
        if (valid.length > 0) {
          apply(qb as unknown, valid, entity);
          for (const field of valid) applied.add(field);
        }
      } else if (apply === undefined && unsupported) {
        this.warnUnsupported(unsupported.feature, unsupported.method);
      }
    }

    if (computedAliases.length > 0) {
      if (applyComputed) {
        for (const alias of computedAliases) {
          applyComputed(qb as unknown, alias, computed!.get(alias)!.source);
          applied.add(alias);
        }
      } else if (computedUnsupported) {
        this.warnUnsupported(computedUnsupported.feature, computedUnsupported.method);
      }
    }

    if (aggregateFields.length > 0) {
      if (adapter?.applyAggregateDistinct) {
        for (const field of aggregateFields) {
          // Gated against the auto-field set for the same reason the where[]
          // and structured paths gate it: that set is the allowlist, so
          // skipping it would let `distinct` reach child columns the other
          // paths refuse.
          if (opts.autoFieldSet && !opts.autoFieldSet.has(field)) {
            this.handleUnknownKey(field);
            continue;
          }
          const aggregatePath = parseAggregatePath(field);
          if (!aggregatePath) continue;
          adapter.applyAggregateDistinct(qb as unknown, aggregatePath);
          applied.add(field);
        }
      } else {
        this.warnUnsupported('Distinct on an aggregate field requested', 'applyAggregateDistinct');
      }
    }
    // Request order, not the order the three branches above ran in: the ORDER
    // BY a caller derives from this should read like the projection the client
    // asked for.
    return fields.filter((field) => applied.has(field));
  }

  /**
   * Projects every `project: true` computed-registry entry into the SELECT
   * list via the adapter's `applyComputedSelect` capability — warn-and-skip
   * (once, not per alias) when the adapter doesn't implement it.
   *
   * Ordering contract (also documented on the adapter capability): `apply()`
   * dispatches this AFTER `applyDistinct`/`applySelect`, so with a sparse
   * `select` in place the computed alias is ADDED to the narrowed projection
   * (adapters implement the capability additively). `apply()` skips this
   * entirely when a distinct projection was applied — distinct replaces
   * entity-row output, and a computed value participates in a distinct
   * projection only by being explicitly listed in `distinct`.
   */
  private applyProjectedComputed<Q>(
    qb: Q,
    registry: Map<string, ComputedRegistryEntry>,
    adapter: FilterAdapter | null,
  ): void {
    let warned = false;
    for (const [alias, entry] of registry) {
      if (!entry.project) continue;
      if (adapter?.applyComputedSelect) {
        adapter.applyComputedSelect(qb as unknown, alias, entry.source);
      } else if (!warned) {
        warned = true;
        this.warnUnsupported(
          `Computed projection ("${alias}", project: true) declared`,
          'applyComputedSelect',
        );
      }
    }
  }

  async apply<F extends object, Q>(
    FilterClass: Type<F>,
    input: unknown,
    qb: Q,
    context: FilterContext = {},
    internal: {
      native?: boolean;
      distinctOrder?: boolean | undefined;
      defaultSort?: string | SortItem[] | undefined;
      /** @internal Dry run ({@link explain}): records conditions, never touches the database. */
      dryRun?: { conditions: RecordedCondition[]; strict: boolean };
    } = {},
  ): Promise<Q> {
    const filter = await this.resolveFilter(FilterClass);
    // Resolved once and reused for every alias choke point below (column
    // filters, structured filter keys, sort, distinct, select) as well as
    // the computed-field/entity lookups further down.
    const filterableMeta = getFilterableMetadata(FilterClass);
    const resolvedAdapter = this.resolveAdapter(FilterClass, filterableMeta?.entity);
    const dryRun = internal.dryRun;
    const adapter = dryRun
      ? recordingAdapter(resolvedAdapter, dryRun.conditions, describerOf(resolvedAdapter))
      : resolvedAdapter;
    // Merges the inline `computed` map and `@Computed` methods into one
    // alias → source registry, resolved once per apply() call.
    const computedRegistry = buildComputedRegistry(FilterClass, filter);

    const {
      rawInclude,
      rawSearch,
      rawSort,
      rawDistinct,
      rawSelect,
      rawPaginate,
      columnFilters: rawColumnFilters,
      normalized: rawNormalized,
    } = this.prepareInput(input, internal);
    // Alias resolution runs first — before class-validator (`validateInput`)
    // and every field-resolution/validation choke point below — so all of
    // them see the resolved target, never the alias key.
    const columnFilters = this.remapColumnFilterAliases(rawColumnFilters, filterableMeta);
    const normalized = this.remapAliasedKeys(rawNormalized, filterableMeta);

    const finalInput =
      this.options.validation === 'off' ? normalized : await validateInput(FilterClass, normalized);

    const $whitelisted = new Set<string>();
    const $blacklisted = new Set<string>();

    const $pushed: Array<[string, unknown]> = [];

    const contextAccessor = this.resolveContextAccessor();

    return runWithFilterState(
      {
        $query: qb,
        $input: Object.freeze({ ...finalInput }),
        $context: context,
        $adapter: adapter,
        $whitelisted,
        $blacklisted,
        $pushed,
        ...(contextAccessor && { $contextAccessor: contextAccessor }),
      },
      async () => {
        await this.runSetup(filter);

        // @TenantScoped: scopes the query. With nothing to scope it by, warns or throws. A dry run
        // reports the scope instead: the tenant comes from the live request.
        if (!dryRun) this.applyTenantScope(FilterClass, qb, adapter, contextAccessor);

        // Resolve the (possibly operator-restricting) allowlist once for this run.
        const normalizedAllowed = normalizeAllowed(filterableMeta?.allowed);
        const throwOnInvalidPolicy = dryRun?.strict || this.resolveThrowOnInvalid(FilterClass);

        // Drop `where` clauses on blacklisted fields — both the static
        // `@Filterable.blocked` config and any runtime `blacklistMethod` keys
        // (`$blacklisted`, populated during the setup() run above). A
        // blacklisted field cannot be filtered structurally, so it must not be
        // filterable via `where` either. Runs before operator-allowlist and
        // validation. See {@link pruneBlacklistedColumnFilters}.
        const blacklistedFields = new Set<string>([
          ...(filterableMeta?.blocked ?? []),
          ...$blacklisted,
        ]);
        const scopedColumnFilters =
          blacklistedFields.size > 0
            ? this.pruneBlacklistedColumnFilters(columnFilters, blacklistedFields)
            : columnFilters;

        // Resolve auto-fields configuration. Needed by the aggregate branch of
        // the where[] split below, which gates aggregate paths against the
        // same allowlist the structured path uses.
        const autoFieldSet = this.resolveAutoFields(FilterClass);

        // A computed alias or an aggregate path can arrive through `where[]`
        // just as easily as through the structured filter object: the typed
        // client builder's `.where()` emits column filters, and codegen puts
        // both in the field union, so `.where('lastVisit', …)` and
        // `.where('posts.$max.publishedAt', …)` typecheck.
        //
        // Neither is a real column. A computed alias handed to
        // `applyColumnFilters` becomes a bogus column name; an aggregate path
        // doesn't even survive validation, since `$` is not in the SQL-safe
        // field-name grammar. Both are peeled off here and routed to the
        // capability that understands them — which also keeps that grammar
        // untouched for the paths that really are columns.
        const {
          plain: plainColumnFilters,
          computed: computedColumnFilters,
          aggregate: aggregateColumnFilters,
        } = this.splitSpecialColumnFilters(scopedColumnFilters, computedRegistry);

        // Apply column filters via adapter before @FilterFor dispatch
        if (plainColumnFilters.length > 0 && adapter?.applyColumnFilters) {
          // Everything left in `plain` is claimed to be a real column path, so
          // it has to actually BE one. Runs before the operator allowlist: a
          // field the entity does not have has no operator policy to violate,
          // and reporting "operator X is not allowed on ghostColumn" would
          // name the wrong problem. Needs `entity` to check against — a filter
          // class without `@Filterable` metadata keeps the pre-fix
          // pass-through, same as every other metadata-dependent gate here.
          const knownColumnFilters = filterableMeta?.entity
            ? this.pruneUnknownColumnFilters(
                plainColumnFilters,
                filterableMeta.entity,
                adapter,
                throwOnInvalidPolicy,
              )
            : plainColumnFilters;
          const opAllowed = this.enforceOperatorAllowlist(
            knownColumnFilters,
            normalizedAllowed,
            throwOnInvalidPolicy,
          );
          if (opAllowed.length > 0) {
            this.validateClientFilters(opAllowed);
            adapter.applyColumnFilters(qb, opAllowed, filterableMeta?.entity);
          }
        } else if (plainColumnFilters.length > 0 && !adapter?.applyColumnFilters) {
          this.warnUnsupported('Column filters (where) provided', 'applyColumnFilters');
        }

        if (computedColumnFilters.length > 0) {
          if (adapter?.applyComputedField) {
            const opAllowed = this.enforceOperatorAllowlist(
              computedColumnFilters,
              normalizedAllowed,
              throwOnInvalidPolicy,
            );
            if (opAllowed.length > 0) {
              this.validateClientFilters(opAllowed);
              for (const clause of opAllowed) {
                // `applyComputedField` takes the STRUCTURED operator-object
                // form (it re-expands it through `valueToColumnFilters`
                // internally), so hand the clause over in that shape rather
                // than as a ColumnFilter.
                adapter.applyComputedField(
                  qb as unknown,
                  computedRegistry.get(clause.field as string)!.source,
                  { [clause.operator]: clause.value },
                );
              }
            }
          } else {
            this.warnUnsupported(
              'Computed field in column filters (where) provided',
              'applyComputedField',
            );
          }
        }

        if (aggregateColumnFilters.length > 0) {
          if (adapter?.applyAggregateField) {
            const opAllowed = this.enforceOperatorAllowlist(
              aggregateColumnFilters,
              normalizedAllowed,
              throwOnInvalidPolicy,
            );
            // Gated against the auto-field set exactly like the structured
            // path: that set is the allowlist, so skipping it here would let a
            // client reach child columns through `where[]` that the structured
            // path refuses — `@Filterable.blocked` relations, to-one
            // relations, and non-aggregatable column types included.
            const canValidateAggregate = !!(adapter.getEntityRelations && adapter.getRelatedFields);
            for (const clause of opAllowed) {
              const field = clause.field as string;
              if (canValidateAggregate && !autoFieldSet?.has(field)) {
                this.handleUnknownKey(field);
                continue;
              }
              // Re-parsed rather than carried from the split, so the grammar
              // is enforced at the point of use.
              const aggregatePath = parseAggregatePath(field);
              if (!aggregatePath) continue;
              adapter.applyAggregateField(
                qb as unknown,
                aggregatePath,
                this.validateAggregateClause(clause),
              );
            }
          } else {
            this.warnUnsupported(
              'Aggregate field in column filters (where) provided',
              'applyAggregateField',
            );
          }
        }

        // Collect relation-bound keys for batched processing
        const relationBatches = new Map<
          string,
          { config: RelationConfig; entries: Array<[string, unknown]> }
        >();
        for (const [key, value] of Object.entries(finalInput)) {
          if (value === undefined) continue;
          if ($blacklisted.has(key)) continue;
          const methodName = $whitelisted.has(key)
            ? this.resolveWhitelistedMethod(FilterClass, key)
            : resolveDispatchTarget(FilterClass, key);
          if (methodName) {
            try {
              const method = (
                filter as unknown as Record<string, (v: unknown, k: string) => unknown>
              )[methodName]!;
              await method.call(filter, value, key);
            } catch (cause) {
              throw new FilterMethodException(key, value, cause);
            }
            continue;
          }
          // Check if this key is mapped to a relation
          const relation = resolveRelation(FilterClass, key);
          if (relation) {
            const [relationName, config] = relation;
            if (!relationBatches.has(relationName)) {
              relationBatches.set(relationName, { config, entries: [] });
            }
            relationBatches.get(relationName)!.entries.push([key, value]);
            continue;
          }
          // Check if this key is a computed/virtual field (dev-declared SQL or
          // an `@Computed` method), resolved via the merged registry.
          const computedEntry = computedRegistry.get(key);
          if (computedEntry !== undefined) {
            if (adapter?.applyComputedField) {
              const filtered = this.enforceAutoFieldOperators(
                key,
                value,
                normalizedAllowed,
                throwOnInvalidPolicy,
              );
              if (filtered !== undefined) {
                adapter.applyComputedField(
                  qb as unknown,
                  computedEntry.source,
                  canonicalizeOperatorObject(filtered),
                );
              }
            } else {
              this.warnUnsupported(`Computed field "${key}" provided`, 'applyComputedField');
            }
            continue;
          }
          // Check if this key is a to-many aggregate path (`posts.$count`,
          // `posts.$sum.views`, …). Intercepted before auto-field / dot-notation
          // relation handling so the aggregate's `$fn` segment is never mistaken
          // for a real relation field. A parse-miss falls through unchanged.
          const aggregatePath = parseAggregatePath(key);
          if (aggregatePath) {
            if (adapter?.applyAggregateField) {
              // When the adapter can introspect relation cardinality + related
              // columns (the same capability `resolveAutoFields` uses to
              // synthesize aggregate keys — see `addAggregateAutoFields`), the
              // path must be a member of the resolved auto-field set: honors
              // `@Filterable.blocked`, to-many-only exposure, and numeric-only
              // child columns exactly like a real column would be. Adapters
              // that can't introspect relations keep the pre-discovery
              // behavior (accept any well-formed aggregate path) — same
              // graceful degradation every other metadata-optional capability
              // in this file uses.
              const canValidateAggregate = !!(
                adapter.getEntityRelations && adapter.getRelatedFields
              );
              if (canValidateAggregate && !autoFieldSet?.has(key)) {
                this.handleUnknownKey(key);
                continue;
              }
              const filtered = this.enforceAutoFieldOperators(
                key,
                value,
                normalizedAllowed,
                throwOnInvalidPolicy,
              );
              if (filtered !== undefined) {
                for (const columnFilter of this.valueToColumnFilters(key, filtered)) {
                  adapter.applyAggregateField(
                    qb as unknown,
                    aggregatePath,
                    this.validateAggregateClause(columnFilter),
                  );
                }
              }
            } else {
              this.warnUnsupported(`Aggregate field "${key}" provided`, 'applyAggregateField');
            }
            continue;
          }
          // Check if this key is an auto-field
          if (autoFieldSet?.has(key)) {
            if (adapter?.applyAutoField) {
              const filtered = this.enforceAutoFieldOperators(
                key,
                value,
                normalizedAllowed,
                throwOnInvalidPolicy,
              );
              if (filtered !== undefined) {
                adapter.applyAutoField(qb, key, canonicalizeOperatorObject(filtered));
              }
            } else {
              this.warnUnsupported(`Auto-field "${key}" provided`, 'applyAutoField');
            }
            continue;
          }
          // Check if this is a dot-notation relation field (e.g. 'posts.title')
          if (
            key.includes('.') &&
            autoFieldSet &&
            filterableMeta &&
            adapter?.getEntityRelations &&
            adapter?.applyAutoRelationField
          ) {
            const dotIndex = key.indexOf('.');
            const relName = key.substring(0, dotIndex);
            const fieldName = key.substring(dotIndex + 1);
            if (fieldName.length > 0) {
              const relations = adapter.getEntityRelations(filterableMeta.entity);
              if (relations) {
                const isRelation = relations.some((r) => r.name === relName);
                if (isRelation) {
                  adapter.applyAutoRelationField(
                    qb,
                    relName,
                    fieldName,
                    canonicalizeOperatorObject(value),
                  );
                  continue;
                }
              }
            }
          }
          // A JSON sub-path (`searchAttributes.name`). Not a member of the
          // auto-field set — that set is built from real scalar columns, and the
          // sub-path is not one — and not a relation either, so both branches above
          // decline it and it used to fall straight into `handleUnknownKey`: dropped
          // in silence under the default `throwOnInvalid: false`.
          //
          // `where[]` has always resolved the very same path, because
          // `applyColumnFilters` takes the entity and can ask whether the head
          // segment is a JSON column. So one predicate filtered through one request
          // shape and was ignored through the other — and the ignoring shape returns
          // a complete, unfiltered result set, which reads exactly like a successful
          // query. Route it to the capability that already understands it.
          //
          // `resolveFieldPath` gates this: only a head segment the adapter confirms
          // is a JSON column qualifies. `status.name` over a string column stays
          // unknown rather than becoming an extract, so this widens what resolves,
          // never what is invented.
          if (
            key.includes('.') &&
            filterableMeta &&
            adapter?.resolveFieldPath &&
            adapter?.applyColumnFilters &&
            adapter.resolveFieldPath(filterableMeta.entity, key) === 'json'
          ) {
            const jsonFilters = this.enforceOperatorAllowlist(
              this.valueToColumnFilters(key, value),
              normalizedAllowed,
              throwOnInvalidPolicy,
            );
            if (jsonFilters.length > 0) {
              // Same three gates, in the same order, as the `where[]` path above:
              // operator allowlist, then the SQL-safe field-path grammar, then the
              // adapter. A sub-path must not be a way around either policy.
              this.validateClientFilters(jsonFilters);
              adapter.applyColumnFilters(qb as unknown, jsonFilters, filterableMeta.entity);
            }
            continue;
          }
          this.handleUnknownKey(key);
        }
        // Apply relation constraints in batch per relation
        for (const [relationName, { config, entries }] of relationBatches) {
          await this.applyRelation(
            config.filter as Type<object>,
            qb,
            relationName,
            entries,
            context,
            dryRun,
          );
        }
        // Process pushed entries (BFS: pushed handlers may push more entries)
        const MAX_PUSH_ITERATIONS = 100;
        let pushIterations = 0;
        while ($pushed.length > 0) {
          if (++pushIterations > MAX_PUSH_ITERATIONS) {
            throw new FilterMethodException(
              '$push',
              undefined,
              new Error(
                `Push loop exceeded ${MAX_PUSH_ITERATIONS} iterations — possible infinite cycle.`,
              ),
            );
          }
          const [key, value] = $pushed.shift()!;
          if (value === undefined) continue;
          if ($blacklisted.has(key)) continue;
          const methodName = $whitelisted.has(key)
            ? this.resolveWhitelistedMethod(FilterClass, key)
            : resolveDispatchTarget(FilterClass, key);
          if (!methodName) {
            this.handleUnknownKey(key);
            continue;
          }
          try {
            const method = (
              filter as unknown as Record<string, (v: unknown, k: string) => unknown>
            )[methodName]!;
            await method.call(filter, value, key);
          } catch (cause) {
            throw new FilterMethodException(key, value, cause);
          }
        }

        // Apply includes (eager loading)
        const includes = this.parseIncludes(rawInclude);
        if (includes.length > 0 && adapter?.applyIncludes && filterableMeta) {
          const allowedIncludes = (FilterClass as unknown as { includes?: readonly string[] })
            .includes;
          const validIncludes = this.validateIncludes(
            includes,
            allowedIncludes as string[] | undefined,
            adapter,
            filterableMeta.entity,
          );
          if (validIncludes.length > 0) {
            adapter.applyIncludes(qb, validIncludes, filterableMeta.entity);
          }
        }

        // Apply global search
        if (rawSearch && typeof rawSearch === 'string' && rawSearch.trim()) {
          this.applyGlobalSearch(qb, rawSearch.trim(), {
            entity: filterableMeta?.entity,
            adapter,
            searchConfig: (
              FilterClass as unknown as {
                search?: readonly string[] | { vector: string; rank?: boolean };
              }
            ).search,
            slowSearchHint: `declaring static search = [...] on ${FilterClass.name}`,
          });
        }

        // Apply distinct projection (SELECT DISTINCT) — before sort/pagination.
        // A computed alias in the distinct list routes to applyComputedDistinct
        // (the computed registry bypasses column validation, like computed
        // sorts do); plain columns still batch through applyDistinct first.
        const distinctFields = this.applyProjection(qb, rawDistinct, {
          entity: filterableMeta?.entity,
          adapter,
          allowed: (FilterClass as unknown as { distinct?: readonly string[] }).distinct,
          throwOnInvalid: throwOnInvalidPolicy,
          apply: adapter?.applyDistinct?.bind(adapter),
          unsupported: { feature: 'Distinct requested', method: 'applyDistinct' },
          aliasMeta: filterableMeta,
          computed: computedRegistry,
          applyComputed: adapter?.applyComputedDistinct?.bind(adapter),
          computedUnsupported: {
            feature: 'Distinct on a computed field requested',
            method: 'applyComputedDistinct',
          },
          autoFieldSet,
        });

        // Apply sparse fieldsets (SELECT narrowing) — validated against the
        // allowlist / entity metadata, mirroring distinct/sort safety. A
        // computed alias here is dropped like any unknown column: computed
        // values enter entity-row projections via `project: true` (below),
        // never via the client's `select` list.
        this.applyProjection(qb, rawSelect, {
          entity: filterableMeta?.entity,
          adapter,
          allowed: (FilterClass as unknown as { select?: readonly string[] }).select,
          throwOnInvalid: throwOnInvalidPolicy,
          apply: adapter?.applySelect?.bind(adapter),
          unsupported: { feature: 'Sparse fieldsets (select) requested', method: 'applySelect' },
          aliasMeta: filterableMeta,
        });

        // Project `project: true` computed fields into the SELECT list —
        // dispatched AFTER applyDistinct/applySelect by contract, so a sparse
        // `select` projection is already in place and the computed alias is
        // ADDED to it (adapters implement applyComputedSelect additively).
        // Skipped when a distinct projection was applied: distinct replaces
        // entity-row output, and a computed value participates in a distinct
        // projection only by being listed in `distinct` explicitly.
        if (distinctFields.length === 0) {
          this.applyProjectedComputed(qb, computedRegistry, adapter);
        }

        // Apply sort — falling back to defaultSort when the client gave none.
        // Only the client-supplied sort is alias-remapped; defaultSort is
        // developer config, already written in real entity-path terms.
        const parsedSorts = this.remapSortAliases(this.parseSorts(rawSort), filterableMeta);
        const sorts =
          parsedSorts.length > 0
            ? parsedSorts
            : this.parseSorts(this.resolveDefaultSort(FilterClass, internal.defaultSort));
        // Opt-in last fallback (`distinctOrder`), for a DISTINCT projection
        // nothing else ordered: sort ascending by what was projected. Off
        // unless asked for — see `FilterableOptions.distinctOrder` for why the
        // default is not to invent an ORDER BY.
        //
        // Derived from `distinctFields` (what the projection KEPT) rather than
        // from the request, so every term is in the select list and the query
        // stays legal under DISTINCT.
        const effectiveSorts =
          sorts.length > 0
            ? sorts
            : this.resolveDistinctOrder(FilterClass, internal.distinctOrder)
              ? distinctFields.map((field) => ({ field, direction: 'asc' as const }))
              : [];
        if (effectiveSorts.length > 0 && adapter?.applySort) {
          const allowedSorts = (FilterClass as unknown as { sort?: readonly string[] }).sort;
          this.applySortsWithComputed(
            qb,
            effectiveSorts,
            allowedSorts as string[] | undefined,
            adapter,
            filterableMeta?.entity,
            // NEVER throw for the derived ordering, whatever `throwOnInvalid`
            // says: a `sort` the CLIENT sent is its request to get wrong, but
            // this one it never asked for. A narrowed `static sort` allowlist
            // that excludes a projected column must drop the ORDER BY, not turn
            // an otherwise valid distinct request into a 400.
            sorts.length > 0 ? throwOnInvalidPolicy : false,
            computedRegistry,
            autoFieldSet,
          );
        }

        // Apply pagination
        this.applyPagination(qb, rawPaginate, adapter);

        return qb;
      },
    );
  }

  private async resolveFilter<F>(FilterClass: Type<F>): Promise<F> {
    try {
      return await this.moduleRef.resolve(FilterClass, undefined, { strict: false });
    } catch (resolveErr) {
      try {
        return this.moduleRef.get(FilterClass, { strict: false });
      } catch {
        if (
          resolveErr instanceof Error &&
          !resolveErr.message.includes('could not find') &&
          !resolveErr.message.includes('Could not find')
        ) {
          throw resolveErr;
        }
        throw new FilterNotRegisteredException(FilterClass.name);
      }
    }
  }

  private async runSetup(filter: object): Promise<void> {
    const maybe = filter as { setup?: () => void | Promise<void> };
    if (typeof maybe.setup !== 'function') return;
    try {
      await maybe.setup();
    } catch (cause) {
      throw new FilterMethodException('setup', undefined, cause);
    }
  }

  /**
   * Resolves a method for a whitelisted key, bypassing static allowed/blocked checks.
   * Only checks the @FilterFor map directly.
   */
  private resolveWhitelistedMethod(FilterClass: Function, key: string): string | null {
    const map = getFilterForMap(FilterClass);
    return map.get(key) ?? null;
  }

  /**
   * Applies relation-bound input keys by delegating to the related filter
   * via the adapter's applyRelationConstraint.
   */
  private async applyRelation<Q>(
    RelatedFilterClass: Type<object>,
    qb: Q,
    relationName: string,
    entries: Array<[string, unknown]>,
    context: FilterContext,
    dryRun?: { conditions: RecordedCondition[]; strict: boolean },
  ): Promise<void> {
    // The RELATED filter's adapter, not the outer one: a relation is constrained through the class
    // that declares it, and that class may name its own backend.
    const adapter = this.resolveAdapter(RelatedFilterClass);
    // A dry run with no adapter at all records every call, the relation constraint included.
    if (!adapter?.applyRelationConstraint && !(dryRun && adapter === null)) {
      this.warnUnsupported(`Relation "${relationName}" provided`, 'applyRelationConstraint');
      return;
    }
    const inputObj: Record<string, unknown> = {};
    for (const [key, value] of entries) {
      inputObj[key] = value;
    }
    if (dryRun) {
      // Recorded, never run: the related filter's own conditions nest under the constraint.
      const nested: RecordedCondition[] = [];
      dryRun.conditions.push({
        via: 'adapter',
        method: 'applyRelationConstraint',
        args: [relationName, { conditions: nested }],
      });
      await this.apply(
        RelatedFilterClass,
        { filter: inputObj },
        this.dryRunBuilder(RelatedFilterClass, nested),
        context,
        {
          native: true,
          dryRun: { conditions: nested, strict: dryRun.strict },
        },
      );
      return;
    }
    if (!adapter?.applyRelationConstraint) return;
    await adapter.applyRelationConstraint(qb, relationName, async (relationQb: unknown) => {
      await this.apply(RelatedFilterClass, { filter: inputObj }, relationQb, context, {
        native: true,
      });
    });
  }

  /**
   * Extracts the structured input shape from raw input.
   *
   * Supports:
   * - `{ filter: {...}, include: [...], search: '...', sort: '...', paginate: {...} }` (structured format)
   * - Any other shape is treated as the filter portion directly (backward compat for internal calls)
   */
  private extractStructuredInput(
    input: unknown,
    internal: { native?: boolean } = {},
  ): {
    filter: unknown;
    include: unknown;
    search: unknown;
    sort: unknown;
    distinct: unknown;
    select: unknown;
    groupByCount: unknown;
    extent: unknown;
    histogram: unknown;
    paginate: unknown;
  } {
    // Bracket-encoded flat keys first (`filter[where][0][field]`), which is what a GET carries on a
    // host whose query parser did not expand them — Express 5's default. A no-op for everything
    // else, and it has to run before the structured-key detection below: unexpanded, `filter` is not
    // a key at all, the whole bag reads as a bare filter, and every predicate is silently dropped.
    const expanded =
      input && typeof input === 'object' && !Array.isArray(input)
        ? expandBracketKeys(input as Record<string, unknown>)
        : input;
    // Opt-in spatie / JSON:API input format. Internal re-dispatch calls
    // (relation constraints, findPage/findAndCount forwards) pass already-native
    // structured input and set `internal.native` to bypass re-parsing.
    const source =
      !internal.native && this.options.inputFormat === 'spatie'
        ? parseSpatieInput(expanded)
        : expanded;
    if (source == null || typeof source !== 'object') {
      return {
        filter: source,
        include: undefined,
        search: undefined,
        sort: undefined,
        distinct: undefined,
        select: undefined,
        groupByCount: undefined,
        extent: undefined,
        histogram: undefined,
        paginate: undefined,
      };
    }
    const inputObj = source as Record<string, unknown>;
    // Detect structured format: presence of any reserved structured key
    // (`filter`, `include`, `search`, `sort`, `distinct`, `select`, `paginate`).
    // The original detection keyed only on `filter`; broadening it lets callers
    // pass e.g. `{ sort, paginate }` (no filter) — as `findPage` does — while
    // remaining backward-compatible (these keys were always reserved).
    const STRUCTURED_KEYS = [
      'filter',
      'include',
      'search',
      'sort',
      'distinct',
      'select',
      'groupByCount',
      'extent',
      'histogram',
      'paginate',
    ];
    if (STRUCTURED_KEYS.some((k) => k in inputObj)) {
      return {
        filter: mergeTopLevelWhere(inputObj.filter, inputObj.where),
        include: inputObj.include ?? undefined,
        search: inputObj.search ?? undefined,
        sort: inputObj.sort ?? undefined,
        distinct: inputObj.distinct ?? undefined,
        select: inputObj.select ?? undefined,
        groupByCount: inputObj.groupByCount ?? undefined,
        extent: inputObj.extent ?? undefined,
        histogram: inputObj.histogram ?? undefined,
        paginate: inputObj.paginate ?? undefined,
      };
    }
    // Not structured — treat entire input as the filter portion
    return {
      filter: source,
      include: undefined,
      search: undefined,
      sort: undefined,
      distinct: undefined,
      select: undefined,
      groupByCount: undefined,
      extent: undefined,
      histogram: undefined,
      paginate: undefined,
    };
  }

  /**
   * Extracts `where` (ColumnFilter[]) from input and returns the remaining
   * input keys for @FilterFor dispatch.
   *
   * Detects three input modes:
   * 1. Plain Record<string, unknown> → no column filters, input passes through
   * 2. Object with `where: ColumnFilter[]` → column filters extracted, remaining keys pass through
   * 3. null/undefined/non-object → no column filters, empty remaining input
   */
  private extractColumnFilters(input: unknown): {
    columnFilters: ColumnFilter[];
    remainingInput: unknown;
  } {
    if (input == null || typeof input !== 'object') {
      return { columnFilters: [], remainingInput: input };
    }

    const inputObj = input as Record<string, unknown>;
    if (!('where' in inputObj) || !Array.isArray(inputObj.where)) {
      return { columnFilters: [], remainingInput: input };
    }

    const columnFilters = inputObj.where as ColumnFilter[];
    // Build remaining input without the 'where' key
    const remaining: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(inputObj)) {
      if (key !== 'where') {
        remaining[key] = value;
      }
    }
    return { columnFilters, remainingInput: remaining };
  }

  /**
   * Resolves the set of auto-field names from @Filterable metadata.
   *
   * Returns:
   * - null if autoFields is `false` (opt-out)
   * - Set of all possible keys when autoFields is `true` (represented as a "match-all" set)
   * - Set of explicit field names when autoFields is a string array
   *
   * When autoFields is `true` (the default), the set contains all possible
   * keys from the `allowed` list if present; otherwise it introspects entity
   * metadata via the adapter's `getEntityFields()` to restrict to real columns.
   *
   * When metadata introspection is unavailable (adapter doesn't implement
   * `getEntityFields` or returns null), falls back to accept-all with a
   * logged warning.
   */
  private resolveAutoFields(FilterClass: Function): AutoFieldSet | null {
    if (this.autoFieldCache.has(FilterClass)) return this.autoFieldCache.get(FilterClass)!;
    const set = this.buildAutoFields(FilterClass);
    this.autoFieldCache.set(FilterClass, set);
    return set;
  }

  private buildAutoFields(FilterClass: Function): AutoFieldSet | null {
    const meta = getFilterableMetadata(FilterClass);
    if (!meta) return null;
    const autoFieldsConfig = meta.autoFields ?? true;
    if (autoFieldsConfig === false) return null;

    if (autoFieldsConfig === true) {
      // When autoFields is true with an allowed list, only allowed keys are auto-applicable
      const allowedFields = allowedFieldNames(meta.allowed);
      if (allowedFields) {
        // Remove keys that already have @FilterFor mappings
        const filterForMap = getFilterForMap(FilterClass);
        const set = new Set<string>();
        for (const key of allowedFields) {
          if (!filterForMap.has(key)) set.add(key);
        }
        return set;
      }

      // Introspect entity metadata to restrict auto-fields to real columns
      const adapter = this.resolveAdapter(FilterClass as Type<unknown>, meta.entity);
      if (adapter?.getEntityFields) {
        const entityFields = adapter.getEntityFields(meta.entity);
        if (entityFields) {
          const filterForMap = getFilterForMap(FilterClass);
          const set = new Set<string>();
          for (const field of entityFields) {
            if (!filterForMap.has(field.name)) set.add(field.name);
          }
          this.addAggregateAutoFields(set, meta, adapter);
          return set;
        }
      }

      // Fallback: adapter doesn't support metadata introspection — accept all with warning
      this.logger.warn(
        `autoFields: true on ${FilterClass.name} cannot validate fields against entity metadata. The adapter does not implement getEntityFields() or returned null. All input keys will be accepted (legacy behavior). Consider upgrading your adapter or using an explicit autoFields list.`,
      );
      return MATCH_ALL_SET;
    }

    // Explicit list of auto-field names
    return new Set(autoFieldsConfig);
  }

  /**
   * Synthesizes allowed to-many aggregate keys (`<rel>.$count`,
   * `<rel>.$sum.<col>`, …) from ORM relation/field metadata, and adds them to
   * the auto-field `set` in place.
   *
   * For every relation reported by `getEntityRelations` whose cardinality is
   * `one-to-many` or `many-to-many` (a to-one relation has no "many" to
   * aggregate) and that isn't excluded by `@Filterable.blocked`, adds:
   * - `${rel.name}.$count` — always (no child column needed).
   * - `${rel.name}.$sum.${col}` / `.$avg.` — one set per **numeric** child
   *   column reported by `getRelatedFields`. These are arithmetic, so a
   *   non-numeric column is a SQL error or nonsense.
   * - `${rel.name}.$min.${col}` / `.$max.` — per **numeric OR date** child
   *   column. `MIN`/`MAX` are order-based, not arithmetic: "the earliest /
   *   latest child date" is both valid SQL and a routinely useful filter (the
   *   last service visit on a vehicle, the most recent login of a user).
   *
   * Every other child type (strings, booleans, json, unknown) still never
   * qualifies. That keeps the second reason the numeric-only rule existed —
   * not letting a client probe arbitrary child columns through the aggregate
   * path — while dropping the first, which was simply wrong for dates.
   *
   * A no-op unless the adapter implements both `getEntityRelations` and
   * `getRelatedFields` (relation-cardinality + related-field introspection)
   * AND at least one of the aggregate-apply capabilities
   * (`applyAggregateSort`/`applyAggregateField`) — without those, there is
   * nothing for the synthesized keys to ever be consumed by.
   */
  private addAggregateAutoFields(
    set: Set<string>,
    meta: FilterMetadata,
    adapter: FilterAdapter,
  ): void {
    if (!adapter.getEntityRelations || !adapter.getRelatedFields) return;
    if (!adapter.applyAggregateSort && !adapter.applyAggregateField) return;

    const relations = adapter.getEntityRelations(meta.entity);
    if (!relations) return;

    for (const relation of relations) {
      if (relation.type !== 'one-to-many' && relation.type !== 'many-to-many') continue;
      if (meta.blocked?.includes(relation.name)) continue;

      set.add(`${relation.name}.$count`);

      const relatedFields = adapter.getRelatedFields(meta.entity, relation.name);
      if (!relatedFields) continue;
      for (const field of relatedFields) {
        const fns = aggregateFnsForColumnType(field.type);
        for (const fn of fns) {
          set.add(`${relation.name}.$${fn}.${field.name}`);
        }
      }
    }
  }

  /**
   * The query builder of a dry run: it shadows a real builder of the filter's entity when the
   * adapter can make one (so `this.$query.columns`, `.table`, `.alias` read real values), and
   * records every method call instead of running it. Arguments are rendered by the adapter's
   * `describeValue`.
   */
  private dryRunBuilder(FilterClass: Type<object>, conditions: RecordedCondition[]): unknown {
    const entity = getFilterableMetadata(FilterClass)?.entity;
    const adapter = this.resolveAdapter(FilterClass, entity);
    let target: object | undefined;
    if (adapter && entity !== undefined) {
      try {
        const created = adapter.createQueryBuilder(entity);
        if (created !== null && typeof created === 'object') target = created;
      } catch {
        // No real builder (the ORM isn't ready, a global-context guard…): a plain recorder.
      }
    }
    return recordingBuilder(conditions, { describe: describerOf(adapter), target });
  }

  /**
   * Dry-runs a request against a filter class with no database: the same parse, alias, validation,
   * allow-list and `@FilterFor` code a request runs, against a query builder and an adapter that
   * only record calls. Returns what the parser reads, the conditions the request produces (or why it
   * fails), and what the filter silently drops under its `throwOnInvalid` policy. The
   * `@TenantScoped` constraint is reported, not applied: the tenant comes from the live request.
   * The filter's own `setup()` and `@FilterFor` methods run as in a request, twice when the strict
   * pass runs; a method that calls an injected service makes that call.
   */
  async explain<F extends object>(
    FilterClass: Type<F>,
    input: Record<string, unknown>,
    context: FilterContext = {},
  ): Promise<FilterExplanation> {
    const prepared = this.prepareInput(input, {});
    const parsed: ParsedFilterRequest = {
      where: show(prepared.columnFilters) as unknown[],
      filter: show(prepared.normalized) as Record<string, unknown>,
      sort: show(prepared.rawSort),
      search: show(prepared.rawSearch),
      include: show(prepared.rawInclude),
      distinct: show(prepared.rawDistinct),
      select: show(prepared.rawSelect),
      paginate: show(prepared.rawPaginate),
    };
    const run = async (strict: boolean) => {
      const conditions: RecordedCondition[] = [];
      try {
        await this.apply(FilterClass, input, this.dryRunBuilder(FilterClass, conditions), context, {
          dryRun: { conditions, strict },
        });
        return { conditions, error: undefined };
      } catch (error) {
        return { conditions, error: error as unknown };
      }
    };
    const configured = await run(false);
    let dropped: string | null = null;
    if (configured.error === undefined && !this.resolveThrowOnInvalid(FilterClass)) {
      const strict = await run(true);
      if (strict.error !== undefined) dropped = rejectionOf(strict.error).message;
    }
    const scope = getTenantScopedMetadata(FilterClass);
    return {
      filter: FilterClass.name,
      input: show(input) as Record<string, unknown>,
      parsed,
      rejected: configured.error !== undefined,
      rejection: configured.error !== undefined ? rejectionOf(configured.error) : null,
      dropped,
      conditions: configured.error === undefined ? configured.conditions : [],
      tenantScope: scope ? { field: scope.field, required: scope.required === true } : null,
    };
  }

  /**
   * Parses raw include input into an array of string paths.
   *
   * Supports:
   * - comma-separated string: `'role,posts'` → `['role', 'posts']`
   * - string array: `['role', 'posts']` → `['role', 'posts']`
   * - falsy values: `undefined`, `null`, `''` → `[]`
   */
  parseIncludes(raw: unknown): string[] {
    if (!raw) return [];
    if (typeof raw === 'string')
      return raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    if (Array.isArray(raw)) return raw.filter((s) => typeof s === 'string');
    return [];
  }

  /**
   * Validates include paths against the allowlist (if defined) or entity relations.
   * Silently skips invalid paths.
   */
  private validateIncludes(
    includes: string[],
    allowlist: string[] | undefined,
    adapter: FilterAdapter,
    entity: FilterEntity,
  ): string[] {
    const maxDepth = this.options.maxIncludeDepth ?? 3;
    return includes.filter((path) => {
      const segments = path.split('.');
      if (segments.length > maxDepth) return false;
      if (segments.some((s) => !s)) return false;
      if (allowlist) {
        return allowlist.includes(path);
      }
      // Validate first segment against entity relations
      if (adapter.getEntityRelations) {
        const relations = adapter.getEntityRelations(entity);
        if (relations) {
          return relations.some((r) => r.name === segments[0]);
        }
      }
      return true;
    });
  }

  /**
   * Applies global search across string columns or a tsvector column.
   */
  /**
   * Apply a global search term. Static mode passes the filter class's `search`
   * config (a tsvector spec, an explicit column list, or absent → auto-detect);
   * dynamic mode passes no config and always auto-detects string columns from
   * entity metadata. `slowSearchHint` tailors the >10-columns warning per mode.
   */
  private applyGlobalSearch<Q>(
    qb: Q,
    searchTerm: string,
    opts: {
      entity: FilterEntity | undefined;
      adapter: FilterAdapter | null;
      searchConfig?: readonly string[] | { vector: string; rank?: boolean } | undefined;
      slowSearchHint: string;
    },
  ): void {
    const { entity, adapter, searchConfig, slowSearchHint } = opts;
    if (!adapter || !entity) return;

    if (searchConfig && typeof searchConfig === 'object' && 'vector' in searchConfig) {
      // tsvector search
      if (adapter.applyVectorSearch) {
        adapter.applyVectorSearch(qb, searchTerm, searchConfig.vector, {
          ...(searchConfig.rank !== undefined && { rank: searchConfig.rank }),
        });
      }
      return;
    }

    // ILIKE search: explicit column list, else auto-detect string columns.
    const columns = Array.isArray(searchConfig)
      ? (searchConfig as string[])
      : (adapter
          .getEntityFields?.(entity)
          ?.filter((f) => f.type === 'string')
          .map((f) => f.name) ?? []);

    if (columns.length > 10 && this.firstSlowSearch(entity, slowSearchHint)) {
      this.logger.warn(
        `Global search on ${columns.length} columns may be slow. Consider ${slowSearchHint}`,
      );
    }

    if (columns.length > 0 && adapter.applySearch) {
      adapter.applySearch(qb, searchTerm, columns, entity);
    }
  }

  /** True the first time a given entity + hint pair reaches the wide-search warning. */
  private firstSlowSearch(entity: FilterEntity, hint: string): boolean {
    let hints = this.slowSearchWarned.get(entity as object);
    if (!hints) {
      hints = new Set();
      this.slowSearchWarned.set(entity as object, hints);
    }
    if (hints.has(hint)) return false;
    hints.add(hint);
    return true;
  }

  /**
   * Applies filters dynamically against an entity without requiring a filter class.
   *
   * Uses entity metadata (via adapter) for auto-fields, operators from structured
   * input, includes, and search. No @FilterFor methods, no setup() hook, no
   * whitelist/blacklist — intended for admin endpoints that query any table.
   *
   * @param entity - The entity class to query against.
   * @param input - Raw input (structured or flat).
   * @param qb - The query builder instance.
   * @param context - Optional filter context.
   * @returns The query builder with filters applied.
   */
  async applyDynamic<Q>(
    entity: FilterEntity,
    input: unknown,
    qb: Q,
    _context: FilterContext = {},
    internal: {
      skipSortAndPagination?: boolean;
      native?: boolean;
      distinctOrder?: boolean | undefined;
      /**
       * Marks `paginate.size` as server-authored, lifting the module-level
       * `maxPageSize` ceiling for this call only. See
       * {@link FilterRunner.resolvePageSize}. Dynamic mode has no filter class
       * and no route decorator, so — like `distinctOrder` — the per-call flag
       * is the only way in.
       */
      trustedPageSize?: boolean;
      /**
       * The filter class this dynamic pass runs on behalf of, when there is one — the aggregate
       * modes ({@link groupByCount}, {@link fieldExtent}, {@link fieldHistogram}) apply their WHERE
       * through here while still being scoped to a class. It selects the ADAPTER (see
       * {@link FilterableOptions.adapter}); without it, a class whose entity is backed by a
       * non-global adapter would have its predicates applied to a builder from a different backend.
       */
      filterClass?: Type<object> | undefined;
    } = {},
  ): Promise<Q> {
    const adapter = this.resolveAdapter(internal.filterClass, entity);
    // Dynamic mode has no FilterClass — an entity class can still carry
    // `@Filterable` metadata (declared directly on the entity, decorating
    // itself) purely to supply `aliases` for endpoints that query it
    // dynamically (`applyDynamic`/`findAndCount`/`findPage`).
    const filterableMeta = getFilterableMetadata(entity);

    const {
      rawInclude,
      rawSearch,
      rawSort,
      rawDistinct,
      rawSelect,
      rawPaginate,
      columnFilters: rawColumnFilters,
      normalized: rawNormalized,
    } = this.prepareInput(input, internal);
    const columnFilters = this.remapColumnFilterAliases(rawColumnFilters, filterableMeta);
    const normalized = this.remapAliasedKeys(rawNormalized, filterableMeta);

    // Apply column filters via adapter — dynamic mode validates the filter
    // fields against entity metadata (like sort/auto-fields), dropping
    // unknown columns so a bad client `where` can't crash the ORM.
    const throwOnInvalid = this.resolveThrowOnInvalid();
    if (columnFilters.length > 0 && adapter?.applyColumnFilters) {
      const knownFilters = this.pruneUnknownColumnFilters(
        columnFilters,
        entity,
        adapter,
        throwOnInvalid,
      );
      if (knownFilters.length > 0) {
        this.validateClientFilters(knownFilters);
        adapter.applyColumnFilters(qb, knownFilters, entity);
      }
    } else if (columnFilters.length > 0 && !adapter?.applyColumnFilters) {
      this.warnUnsupported('Column filters (where) provided', 'applyColumnFilters');
    }

    // Auto-fields: all entity columns (no filter class = no @FilterFor to check)
    if (adapter?.getEntityFields && adapter?.applyAutoField) {
      const fields = adapter.getEntityFields(entity);
      if (fields) {
        const fieldNames = new Set(fields.map((f) => f.name));
        for (const [key, value] of Object.entries(normalized)) {
          if (value === undefined) continue;
          if (key.includes('.')) {
            // Dot-notation relation
            const dotIndex = key.indexOf('.');
            const relName = key.substring(0, dotIndex);
            const fieldName = key.substring(dotIndex + 1);
            let handled = false;
            if (
              fieldName.length > 0 &&
              adapter.getEntityRelations &&
              adapter.applyAutoRelationField
            ) {
              const rels = adapter.getEntityRelations(entity);
              if (rels?.some((r) => r.name === relName)) {
                adapter.applyAutoRelationField(
                  qb as unknown,
                  relName,
                  fieldName,
                  canonicalizeOperatorObject(value),
                );
                handled = true;
              }
              // Unknown relation: falls through to the JSON check below
            }
            // A JSON sub-path (`searchAttributes.name`), which is neither a plain
            // column nor a relation. `where[]` resolves it through
            // `applyColumnFilters`; without this the structured form skipped it in
            // silence and answered with an unfiltered result set that is
            // indistinguishable from a successful query. Mirrors the same branch in
            // `apply()` — the two request paths must not disagree about what a path
            // means. Gated on the adapter confirming the head segment is JSON, so
            // `status.name` over a string column stays unhandled.
            if (
              !handled &&
              adapter.resolveFieldPath &&
              adapter.applyColumnFilters &&
              adapter.resolveFieldPath(entity, key) === 'json'
            ) {
              const jsonFilters = this.valueToColumnFilters(key, value);
              this.validateClientFilters(jsonFilters);
              adapter.applyColumnFilters(qb as unknown, jsonFilters, entity);
            }
          } else if (fieldNames.has(key)) {
            adapter.applyAutoField(qb as unknown, key, canonicalizeOperatorObject(value));
          }
          // Unknown keys silently skipped
        }
      }
    }

    // Includes — no allowlist (no filter class), validate against entity metadata only
    const includes = this.parseIncludes(rawInclude);
    if (includes.length > 0 && adapter?.applyIncludes) {
      const validIncludes = this.validateIncludes(includes, undefined, adapter, entity);
      if (validIncludes.length > 0) {
        adapter.applyIncludes(qb as unknown, validIncludes, entity);
      }
    }

    // Search — auto-detect all string columns from entity metadata
    if (rawSearch && typeof rawSearch === 'string' && rawSearch.trim()) {
      this.applyGlobalSearch(qb, rawSearch.trim(), {
        entity,
        adapter,
        slowSearchHint: 'using a filter class with static search = [...]',
      });
    }

    // Distinct projection (SELECT DISTINCT) — validate against entity metadata
    const distinctFields = this.applyProjection(qb, rawDistinct, {
      entity,
      adapter,
      allowed: undefined,
      throwOnInvalid,
      apply: adapter?.applyDistinct?.bind(adapter),
      aliasMeta: filterableMeta,
    });

    // Sparse fieldsets (SELECT narrowing) — validate against entity metadata.
    this.applyProjection(qb, rawSelect, {
      entity,
      adapter,
      allowed: undefined,
      throwOnInvalid,
      apply: adapter?.applySelect?.bind(adapter),
      aliasMeta: filterableMeta,
    });

    // Sort and pagination are skipped when the caller (e.g. findPage with
    // cursor pagination) owns ordering and slicing itself.
    if (!internal.skipSortAndPagination) {
      // Sort — validate against entity metadata only (no filter class).
      // Fall back to defaultSort when the client gave none.
      const parsedSorts = this.remapSortAliases(this.parseSorts(rawSort), filterableMeta);
      const sorts =
        parsedSorts.length > 0 ? parsedSorts : this.parseSorts(this.resolveDefaultSort());
      // Same distinct-ordering fallback `apply()` has, for the same reason —
      // dynamic mode's DISTINCT is no more ordered than a filter class's. Here
      // the caller IS the call site (there is no route decorator and no filter
      // class), so the per-call flag is the only way in.
      const effectiveSorts =
        sorts.length > 0
          ? sorts
          : internal.distinctOrder
            ? distinctFields.map((field) => ({ field, direction: 'asc' as const }))
            : [];
      if (effectiveSorts.length > 0 && adapter?.applySort) {
        // `throwOnInvalid` only for a sort the CLIENT sent — the derived one
        // drops instead of failing a request that never asked for it.
        const validSorts = this.validateSorts(
          effectiveSorts,
          undefined,
          adapter,
          entity,
          sorts.length > 0 ? throwOnInvalid : false,
        );
        if (validSorts.length > 0) {
          adapter.applySort(qb as unknown, validSorts);
        }
      }

      // Pagination
      this.applyPagination(qb, rawPaginate, adapter, internal.trustedPageSize === true);
    }

    return qb;
  }

  /**
   * Runs a dynamic query and **executes** it, returning the page of rows plus
   * the total count — with pagination-safe relation loading. Unlike
   * `applyDynamic` (which only builds the query builder), `findAndCount` owns
   * execution so it can route relation loading by cardinality:
   *
   * - **to-one** relations stay on the join path (single query, no row blow-up);
   * - **to-many** relations are loaded in a **separate** query after the page is
   *   fetched, so `limit`/`offset` are not corrupted by the join.
   *
   * Requires an adapter implementing `getResultAndCount` (and `populate` for
   * to-many includes). `applyDynamic` is unchanged; this is additive.
   *
   * `opts.trustedPageSize` declares that `paginate.size` was written by the
   * server, not received from a client, and lifts the module-level
   * `maxPageSize` ceiling for this call — see
   * {@link FilterRunner.resolvePageSize}. This is the entry point exports and
   * batch jobs use, so it is where the escape hatch is needed; without it they
   * abandon `paginate` for hand-built `limit`/`offset` and lose everything
   * else this method does.
   */
  async findAndCount<E>(
    entity: FilterEntity<E>,
    input: unknown,
    opts: { qb?: unknown; context?: FilterContext; trustedPageSize?: boolean } = {},
  ): Promise<{ rows: E[]; total: number }> {
    const adapter = this.resolveAdapter(entity);
    const qb = opts.qb ?? adapter?.createQueryBuilder(entity);

    const structured = this.extractStructuredInput(input);
    const includes = this.parseIncludes(structured.include);
    const { joinIncludes, deferredIncludes } = this.splitIncludesByCardinality(
      includes,
      entity,
      adapter,
    );

    // Resolved up front (before the qb-mutating applyDynamic call below) so we
    // know, independent of query-builder state, whether this is a distinct
    // projection and — if so — exactly which fields were validated/applied.
    const distinctFields = this.resolveDynamicDistinctFields(structured.distinct, entity, adapter);

    // Build the query, keeping only join-safe (to-one) includes on the builder.
    await this.applyDynamic(
      entity,
      {
        filter: structured.filter,
        search: structured.search,
        sort: structured.sort,
        distinct: structured.distinct,
        select: structured.select,
        paginate: structured.paginate,
        include: joinIncludes,
      },
      qb,
      opts.context,
      { native: true, trustedPageSize: opts.trustedPageSize === true },
    );

    if (distinctFields.length > 0) {
      if (!adapter?.getDistinctResultAndCount) {
        throw new Error(
          'findAndCount requires an adapter that implements getDistinctResultAndCount() for distinct projections.',
        );
      }
      const { rows, total } = await adapter.getDistinctResultAndCount(qb, distinctFields, entity);
      // Distinct rows are plain field-keyed objects with no primary key, so
      // there is no entity identity to attach to-many relations to — the
      // populate phase (below, for the non-distinct path) is skipped entirely.
      return { rows: rows as E[], total };
    }

    if (!adapter?.getResultAndCount) {
      throw new Error('findAndCount requires an adapter that implements getResultAndCount().');
    }
    const { rows, total } = await adapter.getResultAndCount(qb);

    // Load to-many relations in a separate query (pagination-safe).
    if (deferredIncludes.length > 0 && rows.length > 0) {
      if (adapter.populate) {
        await adapter.populate(rows, deferredIncludes, entity);
      } else {
        this.logger.warn(
          `findAndCount: to-many relations [${deferredIncludes.join(', ')}] requested but adapter does not implement populate(). Skipping.`,
        );
      }
    }

    return { rows: rows as E[], total };
  }

  /**
   * Resolves and validates dynamic-mode (no filter-class allowlist) distinct
   * fields from raw structured input, mirroring the validation `applyProjection`
   * performs when it applies distinct to the query builder inside `applyDynamic`.
   * Used by `findAndCount` to decide — before mutating the query builder —
   * whether to route execution to `getDistinctResultAndCount`, and with which
   * exact (already-validated) field list.
   */
  private resolveDynamicDistinctFields(
    rawDistinct: unknown,
    entity: FilterEntity,
    adapter: FilterAdapter | null,
  ): string[] {
    // Mirrors the alias resolution `applyDynamic`'s own `applyProjection`
    // call applies to `distinct` — kept in lockstep since this pre-computes
    // findAndCount's routing decision independently of that call.
    const fields = this.remapFieldAliases(
      this.parseDistinct(rawDistinct),
      getFilterableMetadata(entity),
    );
    if (fields.length === 0 || !adapter) return [];
    return this.validateDistinct(fields, undefined, adapter, entity, this.resolveThrowOnInvalid());
  }

  /**
   * Terminal **group-by-count** aggregation over a single primary-entity column
   * (dynamic mode — no filter class required, mirroring {@link findAndCount}).
   * Answers the chart-feeding query shape the entity-row contract can't express:
   *
   *   SELECT <col> AS value, COUNT(*) AS count
   *   FROM <entity> WHERE <normal filter clauses> GROUP BY <col>
   *
   * and its numeric-bucketed histogram variant when `groupByCount.bucket` is a
   * positive number (`FLOOR(col / bucket) * bucket`).
   *
   * The `groupByCount.field` is validated against the entity's filterable columns
   * with the **same** allowlist/metadata machinery `sort`/`distinct` use — an
   * unknown identifier is rejected (`BadRequestException`) and never reaches SQL.
   * The active `where`/`search` clauses still apply (built via `applyDynamic`);
   * sort/pagination/distinct/select do not — this mode replaces entity rows.
   *
   * Requires an adapter implementing the optional `groupByCount` method; when
   * absent, a clear error is thrown (`groupByCount is not supported by the
   * active adapter`).
   *
   * **Computed grouping fields**: when the (alias-remapped) grouping field is a
   * computed/virtual alias, the runner passes the adapter the
   * `{ alias, source }` shape of `GroupByCountField` instead of a validated
   * column name — the adapter groups by the dev-provided computed expression.
   * The computed registry is derived from `opts.filterClass` when given (the
   * static variant: inline `@Filterable.computed` + `@Computed` methods of
   * that filter class, DI-resolved so decorated methods bind correctly);
   * otherwise from `@Filterable` metadata declared on the **entity itself**
   * (the same entity-level-metadata pattern dynamic mode already uses for
   * `aliases`). Computed aliases bypass column validation — they are
   * dev-declared, never client input — exactly like computed sort/distinct.
   *
   * @returns `{ value, count }[]` — or, when bucketed, `{ bucketStart, bucketEnd,
   *   count }[]` with `bucketEnd = bucketStart + bucket`.
   */
  async groupByCount<E>(
    entity: FilterEntity<E>,
    input: unknown,
    opts: { qb?: unknown; context?: FilterContext; filterClass?: Type<object> } = {},
  ): Promise<GroupByCountResult> {
    const adapter = this.resolveAdapter(opts.filterClass, entity);
    const structured = this.extractStructuredInput(input);

    const spec = this.parseGroupByCount(structured.groupByCount);
    if (!spec) {
      throw this.badRequest('groupByCountSpecRequired');
    }
    if (!adapter?.groupByCount) {
      throw new Error(
        'groupByCount is not supported by the active adapter (it does not implement groupByCount()).',
      );
    }

    // Validate the grouping field the SAME way distinct/sort validate a column —
    // alias-remap, then allowlist/entity-metadata check — so an unvalidated
    // identifier can never reach the emitted SQL. Unlike distinct (which
    // silently drops invalid fields), the grouping column is the whole query, so
    // an unknown field is rejected outright.
    const filterableMeta = getFilterableMetadata(entity);
    const [remapped] = this.remapFieldAliases([spec.field], filterableMeta);
    const field = remapped ?? spec.field;

    // Computed grouping: resolve the computed registry (filter class when
    // given, else entity-level `@Filterable` metadata) and let a matching
    // alias bypass column validation — it is dev-declared, not a column.
    const computedRegistry = opts.filterClass
      ? buildComputedRegistry(opts.filterClass, await this.resolveFilter(opts.filterClass))
      : buildComputedRegistry(entity, entityPrototypeOf(entity));
    const computedEntry = computedRegistry.get(field);

    let groupField: GroupByCountField;
    if (computedEntry) {
      groupField = { alias: field, source: computedEntry.source };
    } else {
      // Validate silently (drop-on-invalid) so we can surface a groupByCount-
      // specific rejection: the grouping column is the whole query, so an unknown
      // field is always rejected outright (never silently ignored, unlike a
      // distinct field), regardless of the ambient throwOnInvalid policy.
      const validated = this.validateDistinct([field], undefined, adapter, entity, false);
      if (validated.length === 0 || !validated[0]) {
        throw this.badRequest('invalidGroupByCountField', { field: spec.field });
      }
      groupField = validated[0];
    }

    const qb = opts.qb ?? adapter.createQueryBuilder(entity);

    // Apply WHERE + search only (no sort/pagination/distinct/select — this mode
    // replaces entity rows). `skipSortAndPagination` also keeps applyDynamic
    // from ordering/slicing the pre-aggregation query.
    await this.applyDynamic(
      entity,
      { filter: structured.filter, search: structured.search },
      qb,
      opts.context,
      { skipSortAndPagination: true, native: true, filterClass: opts.filterClass },
    );

    const bucket = spec.bucket;
    const limit = spec.limit;
    const offset = spec.offset;
    const search = spec.search;
    const aggregateOpts =
      bucket || limit || offset || search
        ? {
            ...(bucket && { bucket }),
            ...(limit && { limit }),
            ...(offset && { offset }),
            ...(search && { search }),
          }
        : undefined;
    const rows = await adapter.groupByCount(qb, groupField, entity, aggregateOpts);

    if (bucket) {
      return rows.map((r): GroupByCountBucket => {
        const bucketStart = Number(r.value);
        return { bucketStart, bucketEnd: bucketStart + bucket, count: Number(r.count) };
      });
    }
    return rows.map((r): GroupByCountItem => ({ value: r.value, count: Number(r.count) }));
  }

  /**
   * Parses and validates the raw `groupByCount` structured-input block into a
   * canonical `{ field, bucket?, limit? }`. Returns `null` when no usable
   * `field` is present. `bucket` is kept only when it is a finite positive
   * number — a zero/negative/NaN/non-number bucket degrades to the plain
   * (non-bucketed) group-by-count rather than emitting a divide-by-zero or
   * nonsensical width. `limit` is kept on the same terms and must additionally
   * be an integer; anything else degrades to the unbounded form, since a
   * fractional or negative row count is not a narrower question, just a
   * malformed one.
   *
   * Both arrive over the wire as strings on a GET route (`?groupByCount[limit]=20`),
   * so numeric strings are coerced before those checks — otherwise the bound a
   * caller asked for would be silently dropped by the shape test alone.
   */
  private parseGroupByCount(raw: unknown): GroupByCountSpec | null {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    if (typeof obj.field !== 'string' || obj.field.length === 0) return null;
    const numeric = (value: unknown): number | undefined => {
      const n = typeof value === 'string' ? Number(value) : value;
      return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : undefined;
    };
    const bucket = numeric(obj.bucket);
    const limitValue = numeric(obj.limit);
    const limit = limitValue !== undefined && Number.isInteger(limitValue) ? limitValue : undefined;
    // `offset` admits zero (the first page states itself), so it cannot ride `numeric`, which
    // rejects it along with the negatives.
    const rawOffset = typeof obj.offset === 'string' ? Number(obj.offset) : obj.offset;
    const offset =
      typeof rawOffset === 'number' && Number.isInteger(rawOffset) && rawOffset > 0
        ? rawOffset
        : undefined;
    const search = typeof obj.search === 'string' && obj.search.trim() ? obj.search : undefined;
    return {
      field: obj.field,
      ...(bucket !== undefined && { bucket }),
      ...(limit !== undefined && { limit }),
      ...(offset !== undefined && { offset }),
      ...(search !== undefined && { search }),
    };
  }

  /**
   * **Field extent**: the `MIN`/`MAX` of the requested field(s) over the rows
   * the active `where`/`search` select — what a range control (numeric slider,
   * date-range calendar) needs before it can place its endpoints. Reads the
   * `extent` structured key (`{ extent: ['price', 'createdAt'] }`, or the
   * comma-separated string a GET route carries, parsed exactly like `distinct`).
   *
   * Unlike {@link groupByCount} this is NOT terminal — it measures the same
   * filtered set the rows come from, so a route answers with rows AND extent
   * from two builders. Sort/pagination/distinct/select are not part of the
   * question and are not applied (`skipSortAndPagination`).
   *
   * **Why this lives in the runner and not in the route.** Reading
   * `@Body('extent')` and handing it straight to `adapter.fieldExtent` bypasses
   * the filter class's field governance: `static distinct` narrowing, the
   * entity-metadata check that rejects a bare relation or an unknown
   * identifier, and the alias remapping every other key gets. That is not an
   * injection hole — the adapter resolves names through ORM metadata — but it
   * IS a surface leak: a caller could measure a column the filter class
   * deliberately does not expose. Routing every requested field through
   * {@link validateDistinct} here closes it, and it is also the only place
   * that can tell a computed alias from a typo (see below).
   *
   * **Allowlist.** The same one `distinct` uses: the filter class's static
   * `distinct` list when `opts.filterClass` declares one, else the entity's
   * columns via adapter metadata. `distinct` and `extent` answer the same
   * question about a column — what values can this control offer — so a class
   * that has already narrowed which columns a control may read must narrow
   * this too, or `extent` becomes the way around that narrowing.
   *
   * **Disallowed/unknown fields are DROPPED**, and the request still answers
   * for the fields that survived — matching `distinct` (which drops an invalid
   * projected field rather than failing the query) rather than `groupByCount`
   * (which always rejects, because there the field IS the whole query). Under
   * the ambient `throwOnInvalid` policy the drop becomes a
   * `BadRequestException`, again as `distinct`. A dropped field is simply
   * absent from the result, which the `fieldExtent` contract already defines as
   * "not measured" — the caller cannot tell it apart from a field the adapter
   * could not resolve, and does not need to.
   *
   * **Computed members** route as `{ alias, source }` rather than a bare name,
   * mirroring {@link groupByCount}'s grouping field: the adapter measures the
   * dev-provided expression instead of resolving a column that does not exist.
   * The registry comes from `opts.filterClass` when given, else from
   * `@Filterable` metadata on the entity itself. Computed aliases bypass column
   * validation — dev-declared, never client input — exactly like computed
   * sort/distinct.
   *
   * Requires an adapter implementing the optional `fieldExtent` method; when
   * absent, a clear error is thrown rather than a silent empty answer, which a
   * range control would render as a collapsed (0, 0) span.
   *
   * @returns One entry per measured field keyed by field name (or computed
   *   alias). `{}` when the request named no extent fields at all.
   */
  async fieldExtent<E>(
    entity: FilterEntity<E>,
    input: unknown,
    opts: { qb?: unknown; context?: FilterContext; filterClass?: Type<object> } = {},
  ): Promise<Record<string, FieldExtent>> {
    const structured = this.extractStructuredInput(input);
    // Same parser as `distinct`: the client sends an array on a POST body and a
    // comma-joined string on a GET query, and both mean the same list.
    const requested = this.parseDistinct(structured.extent);
    // No `extent` key is not an error — a route can call this unconditionally
    // alongside its rows read and get nothing back when nobody asked.
    if (requested.length === 0) return {};

    const adapter = this.resolveAdapter(opts.filterClass, entity);
    if (!adapter?.fieldExtent) {
      throw new Error(
        'extent is not supported by the active adapter (it does not implement fieldExtent()).',
      );
    }

    // Aliases resolve against the filter class when one is given (its `aliases`
    // are what the client was told to use), else against entity-level metadata
    // — the same fallback dynamic mode uses everywhere else.
    const aliasMeta = getFilterableMetadata(opts.filterClass ?? entity);
    const fields = this.remapFieldAliases(requested, aliasMeta);

    // Registry source mirrors groupByCount's: the DI-resolved filter class when
    // given (so `@Computed` methods bind), else `@Filterable` declared on the
    // entity itself, which is all dynamic mode has.
    const entityProto: object = entityPrototypeOf(entity);
    const computedRegistry = opts.filterClass
      ? buildComputedRegistry(opts.filterClass, await this.resolveFilter(opts.filterClass))
      : buildComputedRegistry(entity, entityProto);

    const allowlist = this.resolveDistinctAllowlist(opts.filterClass);
    const throwOnInvalid = this.resolveThrowOnInvalid(opts.filterClass);

    const targets: FieldExtentField[] = [];
    for (const field of fields) {
      const target = this.resolveMeasurableField(
        field,
        entity,
        adapter,
        allowlist,
        computedRegistry,
      );
      if (!target) {
        // The rejection message names `extent` instead of borrowing distinct's
        // — the policy (drop, or throw when configured to) is still distinct's,
        // just worded for the key the client actually sent.
        if (throwOnInvalid) {
          throw this.badRequest('invalidExtentField', { field });
        }
        continue;
      }
      targets.push(target);
    }
    // Everything was dropped — the adapter is not called at all. An empty
    // `fields` list would otherwise be a `SELECT` with no aggregates.
    if (targets.length === 0) return {};

    const qb = opts.qb ?? adapter.createQueryBuilder(entity);
    await this.applyDynamic(
      entity,
      { filter: structured.filter, search: structured.search },
      qb,
      opts.context,
      { skipSortAndPagination: true, native: true, filterClass: opts.filterClass },
    );

    return adapter.fieldExtent(qb, targets, entity);
  }

  /**
   * Resolves ONE requested field to the shape an adapter measurement takes: the
   * `{ alias, source }` pair of a computed member, or the validated column
   * name. `null` when it is neither.
   *
   * Shared by {@link fieldExtent} and {@link fieldHistogram} so both obey the
   * same allowlist, and so the one judgement nothing outside the runner can
   * make — computed alias, or typo? both are strings no column matches — is
   * made once. What the two callers differ on is only what `null` MEANS (a
   * dropped field there, a rejected request here), which is why that decision
   * stays with them.
   *
   * Validation runs with `throwOnInvalid: false` unconditionally: the caller
   * words its own rejection for the key the client actually sent, rather than
   * surfacing `Invalid distinct field` for a request that never said `distinct`.
   */
  private resolveMeasurableField(
    field: string,
    entity: FilterEntity,
    adapter: FilterAdapter,
    allowlist: string[] | undefined,
    computedRegistry: Map<string, ComputedRegistryEntry>,
  ): FieldExtentField | null {
    const computedEntry = computedRegistry.get(field);
    if (computedEntry) return { alias: field, source: computedEntry.source };
    const validated = this.validateDistinct([field], allowlist, adapter, entity, false);
    return validated[0] ?? null;
  }

  /**
   * A fresh builder carrying the request's WHERE/search and nothing else — the
   * scope every measurement in this file asks its question over.
   *
   * `skipSortAndPagination` is the load-bearing part: an aggregate over a
   * LIMITed builder answers for a page and looks exactly like an answer for the
   * set, and an ORDER BY on a column an aggregate SELECT no longer projects is
   * MySQL error 3065.
   */
  private async buildFilteredQb(
    entity: FilterEntity,
    structured: { filter: unknown; search: unknown },
    adapter: FilterAdapter,
    context: FilterContext | undefined,
    filterClass?: Type<object>,
  ): Promise<unknown> {
    const qb: unknown = adapter.createQueryBuilder(entity);
    await this.applyDynamic(
      entity,
      { filter: structured.filter, search: structured.search },
      qb,
      context,
      { skipSortAndPagination: true, native: true, filterClass },
    );
    return qb;
  }

  /**
   * The static `distinct` allowlist declared on a filter class, if any — the
   * one {@link applyProjection} gates the DISTINCT projection with, reused by
   * {@link fieldExtent} so both reads of a column obey the same narrowing.
   *
   * Read defensively rather than through a cast: `static distinct` is a plain
   * class property no type checks, so a class can carry anything under that
   * name. A non-array (or a list holding non-strings) yields `undefined`/the
   * string entries, which degrades to entity-metadata validation instead of
   * silently comparing field names against garbage and refusing everything.
   */
  private resolveDistinctAllowlist(FilterClass: Type<object> | undefined): string[] | undefined {
    if (!FilterClass) return undefined;
    const declared: unknown = Reflect.get(FilterClass, 'distinct');
    if (!Array.isArray(declared)) return undefined;
    return declared.filter((entry): entry is string => typeof entry === 'string');
  }

  /**
   * **Field histogram**: one numeric field's extent AND its bucketed
   * distribution over the same filtered set — the two halves of a faceted range
   * control, from one request. Reads the `histogram` structured key
   * (`{ histogram: { field: 'price', buckets: 20 } }`).
   *
   * **Why this is a method and not two calls in a route.** The halves already
   * exist — {@link fieldExtent} places a slider's endpoints,
   * {@link FilterAdapter.groupByCount}'s bucketed variant draws the
   * distribution behind them — but they are circular for the caller: the
   * bucketed variant needs a WIDTH, and a width that is not derived from the
   * data is either arbitrary (a hardcoded 1000 that yields two bars on one
   * filter and four hundred on the next) or requires the extent the caller is
   * asking for in the same breath. Nobody can break that cycle from outside:
   * you must measure, then divide. So the runner measures, then divides.
   *
   * **Two round trips, and it cannot be one.** The width is a function of the
   * first query's OUTPUT, so the second query's text does not exist until the
   * first has returned. Folding them into one statement means either a
   * correlated `(SELECT MAX(col)) - (SELECT MIN(col))` inside the bucket
   * expression — the same scan twice, once per row-group, to avoid a round trip
   * — or window functions the adapter contract does not have. Two plain
   * aggregate queries over an indexable column is the cheaper shape, and it
   * keeps this a composition of capabilities adapters already implement.
   *
   * **Not on the adapter contract, deliberately.** Every optional method added
   * to `FilterAdapter` is a cost each adapter author pays forever, and this one
   * would buy nothing: it is arithmetic between two existing calls, identical
   * for every ORM. An adapter implementing `fieldExtent` and `groupByCount`
   * gets this for free, and one implementing neither is told which is missing.
   *
   * **No `opts.qb`**, unlike its neighbours. Two passes need two builders — the
   * first is consumed by an aggregate SELECT — and a single caller-supplied
   * builder can only serve one of them. Silently creating a fresh builder for
   * the second pass would drop whatever pre-scoping the caller put on theirs,
   * so the distribution would describe a WIDER set than the extent: a chart
   * with bars outside its own axis, and nothing to make it obvious.
   *
   * Field governance is {@link fieldExtent}'s, through the same
   * {@link resolveMeasurableField}: alias remapping, the filter class's static
   * `distinct` allowlist (else entity metadata), and computed members routed as
   * `{ alias, source }`. The one divergence is what an invalid field means —
   * rejected here, as in {@link groupByCount}, because the field IS the query
   * and there is no partial answer to fall back to.
   *
   * **Dates are refused, not bucketed.** `fieldExtent` supports DATE columns on
   * purpose, but bucketing is `FLOOR(value / width)`, and a date divided by a
   * number is nonsense that no database announces: MySQL coerces the column to
   * `20240131` and buckets THAT, which produces plausible-looking bars over an
   * axis that skips two thirds of every year. See {@link assertBucketable}.
   *
   * @returns `{ min, max, bucketWidth, buckets }` — null ends and an empty
   *   bucket list when no row in scope carries a value.
   */
  async fieldHistogram<E>(
    entity: FilterEntity<E>,
    input: unknown,
    opts: { context?: FilterContext; filterClass?: Type<object> } = {},
  ): Promise<FieldHistogram> {
    const structured = this.extractStructuredInput(input);
    const spec = this.parseHistogram(structured.histogram);
    if (!spec) {
      throw this.badRequest('histogramSpecRequired');
    }

    const adapter = this.resolveAdapter(opts.filterClass, entity);
    // Named separately: an adapter can plausibly have one and not the other,
    // and "histogram is unsupported" would send its author looking for a method
    // by that name, which does not and will not exist.
    if (!adapter?.fieldExtent) {
      throw new Error(
        'histogram is not supported by the active adapter (it does not implement fieldExtent()).',
      );
    }
    if (!adapter.groupByCount) {
      throw new Error(
        'histogram is not supported by the active adapter (it does not implement groupByCount()).',
      );
    }

    // Aliases against the filter class when one is given, else entity-level
    // metadata — the fallback dynamic mode uses everywhere else.
    const aliasMeta = getFilterableMetadata(opts.filterClass ?? entity);
    const [remapped] = this.remapFieldAliases([spec.field], aliasMeta);
    const field = remapped ?? spec.field;

    const entityProto: object = entityPrototypeOf(entity);
    const computedRegistry = opts.filterClass
      ? buildComputedRegistry(opts.filterClass, await this.resolveFilter(opts.filterClass))
      : buildComputedRegistry(entity, entityProto);

    const target = this.resolveMeasurableField(
      field,
      entity,
      adapter,
      this.resolveDistinctAllowlist(opts.filterClass),
      computedRegistry,
    );
    // Rejected regardless of the ambient `throwOnInvalid`, exactly as
    // `groupByCount` rejects its grouping field: dropping the only field there
    // is would leave an empty histogram that reads as "no matching rows".
    if (!target) {
      throw this.badRequest('invalidHistogramField', { field: spec.field });
    }
    this.assertBucketable(target, entity, adapter);

    // ── pass 1: where do the endpoints sit ───────────────────────────────────
    const extentQb = await this.buildFilteredQb(
      entity,
      structured,
      adapter,
      opts.context,
      opts.filterClass,
    );
    const measured = await adapter.fieldExtent(extentQb, [target], entity);
    const key = typeof target === 'string' ? target : target.alias;
    const bounds = measured[key];
    // The `fieldExtent` contract defines an ABSENT key as "the adapter could not
    // turn this into an expression". The field passed validation, so that is a
    // metadata disagreement, not a client mistake — and it must not be reported
    // as `{ min: null }`, which the same contract defines as "no row carries a
    // value" and which a control would render as a legitimately empty facet.
    if (!bounds) {
      throw new Error(
        `histogram could not measure "${key}": the active adapter's fieldExtent() returned no entry for it.`,
      );
    }

    const min = this.toBucketableNumber(bounds.min, key);
    const max = this.toBucketableNumber(bounds.max, key);
    // Empty set, or a column that is null throughout it. No second query: there
    // is nothing to bin, and a width derived from null is NaN — which reaches
    // SQL as `FLOOR(col / NaN)` and groups every row into one null bucket.
    if (min === null || max === null) {
      return { min: null, max: null, bucketWidth: null, buckets: [] };
    }

    // ── pass 2: how are the rows distributed across them ─────────────────────
    const countQb = await this.buildFilteredQb(
      entity,
      structured,
      adapter,
      opts.context,
      opts.filterClass,
    );

    // Degenerate span: one row, or many rows sharing one value. A width of
    // (max - min) / n is 0, and `FLOOR(col / 0)` is a null group on MySQL and a
    // division-by-zero ERROR on Postgres — so the bucketed variant must not be
    // asked for at all. The plain group-by answers instead: with a single
    // distinct value it returns that one group, whose count is the bar's
    // height. The bucket is reported as the point `[min, min]` rather than
    // given a fabricated width, which would draw a bar spanning values no row
    // in scope has.
    if (min === max) {
      const rows = await adapter.groupByCount(countQb, target, entity);
      const count = rows.reduce(
        (sum, row) =>
          row.value === null || row.value === undefined ? sum : sum + Number(row.count),
        0,
      );
      return { min, max, bucketWidth: 0, buckets: [{ bucketStart: min, bucketEnd: min, count }] };
    }

    const bucketWidth = this.niceBucketWidth(max - min, spec.buckets ?? DEFAULT_HISTOGRAM_BUCKETS);
    const rows = await adapter.groupByCount(countQb, target, entity, { bucket: bucketWidth });
    return { min, max, bucketWidth, buckets: this.assembleBuckets(min, max, bucketWidth, rows) };
  }

  /**
   * Parses the raw `histogram` block into a canonical `{ field, buckets }`.
   * `null` when no usable `field` is present — the caller rejects, since a
   * histogram of nothing has no meaningful empty answer.
   *
   * `buckets` accepts a numeric string as well as a number: on a GET route
   * `?histogram[buckets]=20` arrives as text, and rejecting it there while
   * accepting `20` from a POST body would make the two transports disagree
   * about the same request. Anything unusable (absent, zero, negative, NaN,
   * an object) degrades to the default rather than 400ing: it is a rendering
   * hint, and a request that says nothing about bar count still has an answer.
   */
  private parseHistogram(raw: unknown): FieldHistogramSpec | null {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const field: unknown = Reflect.get(raw, 'field');
    if (typeof field !== 'string' || field.length === 0) return null;

    const rawBuckets: unknown = Reflect.get(raw, 'buckets');
    const parsed =
      typeof rawBuckets === 'string'
        ? Number(rawBuckets)
        : typeof rawBuckets === 'number'
          ? rawBuckets
          : Number.NaN;
    const buckets =
      Number.isFinite(parsed) && parsed >= 1
        ? Math.min(Math.floor(parsed), MAX_HISTOGRAM_BUCKETS)
        : DEFAULT_HISTOGRAM_BUCKETS;
    return { field, buckets };
  }

  /**
   * Refuses a field whose column type cannot survive `FLOOR(value / width)`,
   * BEFORE either query runs.
   *
   * A DATE column is the case this exists for. `fieldExtent` supports dates
   * deliberately (a calendar sizes itself from one), so `extent` and
   * `histogram` accept the same field names right up to this point — and the
   * failure mode without the check is not an error but a wrong answer: MySQL
   * coerces a date to `20240131` before dividing, so the query succeeds and
   * returns bars over an axis where two thirds of every year does not exist.
   *
   * Only ROOT-column metadata can answer this, so anything it cannot type — a
   * relation path, a JSON sub-path, a computed source — passes here and is
   * caught by {@link toBucketableNumber} once the extent comes back with actual
   * values. Refusing everything untypeable instead would reject `author.age`,
   * which `where`, `sort` and `distinct` all accept.
   */
  private assertBucketable(
    target: FieldExtentField,
    entity: FilterEntity,
    adapter: FilterAdapter,
  ): void {
    if (typeof target !== 'string') return;
    const info = adapter.getEntityFields?.(entity)?.find((f) => f.name === target);
    if (!info || info.type === 'number' || info.type === 'unknown') return;
    throw this.badRequest('histogramFieldNotNumeric', { field: target, type: info.type });
  }

  /**
   * Coerces one measured extent end to the number the width arithmetic needs,
   * or `null` for "no row carries a value".
   *
   * Not a `typeof value === 'number'` check, in either direction:
   *
   *  - a DECIMAL column hydrates to a STRING on mysql2 and pg, so the strict
   *    check would refuse the most ordinary histogram there is — a price;
   *  - `Number(new Date())` is a finite epoch, so a bare numeric coercion would
   *    wave a date extent straight through into `FLOOR(ms / width)`. Dates are
   *    therefore tested for FIRST, by identity, not by what they coerce to.
   *
   * This is the net under {@link assertBucketable}, which only sees root-column
   * metadata: a computed source, a relation path or a JSON sub-path is typed by
   * nothing until its value arrives here.
   */
  private toBucketableNumber(value: unknown, field: string): number | null {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) {
      throw this.badRequest('histogramFieldIsDate', { field });
    }
    const numeric =
      typeof value === 'number' || typeof value === 'bigint' || typeof value === 'string'
        ? Number(value)
        : Number.NaN;
    if (!Number.isFinite(numeric)) {
      throw this.badRequest('histogramFieldNotFinite', { field });
    }
    return numeric;
  }

  /**
   * Derives a bucket width from the measured span and the desired bar count,
   * snapped to the nearest 1/2/5 × 10ⁿ step.
   *
   * The raw `span / desired` is the arithmetically correct width and the wrong
   * answer for a control. Two reasons, both visible to a user:
   *
   *  - buckets are anchored at multiples of the width (`FLOOR(col / w) * w`,
   *    which the adapter capability defines and which is what lets the grouping
   *    be one expression), so an ugly width means ugly edges: a span of
   *    499–128000 over 10 gives 12750.1, and axis labels at 12750.1, 25500.2,
   *    38250.3;
   *  - a raw width changes on every row inserted, so the bars re-partition and
   *    visibly jump whenever the filtered set shifts slightly. A snapped width
   *    holds still across a range of spans, which is the hysteresis a facet
   *    that redraws on every keystroke needs.
   *
   * Snapped to the NEAREST step in log space (the √2 / √10 / √50 thresholds),
   * not upward: rounding up turns a span of 101 over 10 buckets into a width of
   * 20 and six bars, which is a worse lie about the request than eleven bars.
   * The count therefore lands within about √2 of `desired` in either direction
   * — `buckets` is a target, and the returned `bucketWidth` is authoritative.
   *
   * `span` is strictly positive here: the `min === max` case never reaches this.
   */
  private niceBucketWidth(span: number, desired: number): number {
    const raw = span / desired;
    const magnitude = 10 ** Math.floor(Math.log10(raw));
    const normalized = raw / magnitude; // [1, 10)
    const step =
      normalized >= Math.sqrt(50)
        ? 10
        : normalized >= Math.sqrt(10)
          ? 5
          : normalized >= Math.SQRT2
            ? 2
            : 1;
    return step * magnitude;
  }

  /**
   * Turns the adapter's sparse `{ value, count }` groups into the contiguous
   * ascending bucket list a chart draws.
   *
   * Three things the raw groups get wrong for this purpose:
   *
   *  - **Nulls.** A row whose column is null groups under `FLOOR(NULL / w)`,
   *    which is NULL — and `Number(null)` is 0, so passing the groups through
   *    unfiltered plants a phantom bar at zero holding every null row.
   *  - **Order.** `GROUP BY` has no defined output order. A histogram is a
   *    sequence, and bars drawn in the order MySQL happened to hash them are
   *    not a distribution.
   *  - **Gaps.** Empty buckets produce no group at all, so a sparse list renders
   *    as evenly spaced bars that lie about where the data sits. They are
   *    filled with zero-count entries, which is bounded work: the bucket count
   *    is `span / width`, and the width came from a clamped desired count.
   *
   * Groups are matched to buckets by INDEX rather than by comparing the
   * returned `value` to a computed edge: for a width like 0.1 the database's
   * `FLOOR(x / 0.1) * 0.1` and this code's `i * 0.1` differ in the last bits,
   * and an equality match would silently drop those buckets to zero.
   */
  private assembleBuckets(
    min: number,
    max: number,
    width: number,
    rows: Array<{ value: unknown; count: number }>,
  ): GroupByCountBucket[] {
    const firstIndex = Math.floor(min / width);
    const size = Math.floor(max / width) - firstIndex + 1;
    const counts = new Array<number>(size).fill(0);

    for (const row of rows) {
      if (row.value === null || row.value === undefined) continue;
      const start = Number(row.value);
      if (!Number.isFinite(start)) continue;
      const index = Math.round(start / width) - firstIndex;
      // Out of range means the grouping expression and this arithmetic disagree
      // about the field — dropped rather than widening the axis to fit it.
      if (index < 0 || index >= size) continue;
      counts[index] = (counts[index] ?? 0) + Number(row.count);
    }

    return counts.map((count, i) => {
      const bucketStart = this.snapEdge((firstIndex + i) * width, width);
      return { bucketStart, bucketEnd: this.snapEdge(bucketStart + width, width), count };
    });
  }

  /**
   * Rounds a bucket edge to the decimal precision its width implies. Every edge
   * is an exact multiple of a 1/2/5 × 10ⁿ width, so this cannot move one onto a
   * different bucket — it only sheds the binary-float residue that otherwise
   * labels an axis `0.30000000000000004`. Skipped entirely for widths outside
   * `toFixed`'s useful range, where rounding would destroy information rather
   * than tidy it.
   */
  private snapEdge(value: number, width: number): number {
    const decimals = -Math.floor(Math.log10(width));
    if (!Number.isFinite(decimals) || decimals < 0 || decimals > 15) return value;
    return Number(value.toFixed(decimals));
  }

  /**
   * Runs a dynamic query with **keyset (cursor) pagination** and executes it,
   * returning a stable, non-overlapping page plus opaque forward/backward
   * cursors. Unlike offset pagination (which drifts and re-scans as rows are
   * inserted), keyset pagination seeks past a boundary row using a
   * `WHERE (sortcols, pk) > (...)` predicate, so it is O(1) per page and stable
   * under concurrent writes.
   *
   * The keyset is the request's effective sort (or `defaultSort`) plus the
   * entity's primary key as a stable tiebreaker. Multi-column sort composes
   * naturally. Direction is honored per column (asc → seek forward with `>`,
   * desc → with `<`); for backward paging (`before`) the comparison and order
   * are reversed internally and the result re-reversed so `items` is always in
   * the requested order.
   *
   * Requires an adapter implementing `getResult`, `getPrimaryKey`,
   * `applyKeysetPagination` and `applyKeysetOrderAndLimit`. Additive — does not
   * change `apply`/`applyDynamic`/`findAndCount`.
   *
   * `opts.trustedPageSize` lifts the module-level `maxPageSize` ceiling off
   * `first`/`last` for this call — same meaning as on {@link findAndCount},
   * and it belongs here for the same reason: keyset paging is the pagination a
   * long server-side walk SHOULD use (it is stable under concurrent writes),
   * so capping it would leave the recommended export path as the one that
   * cannot opt out.
   */
  async findPage<E>(
    entity: FilterEntity<E>,
    input: unknown,
    opts: { qb?: unknown; context?: FilterContext; trustedPageSize?: boolean } = {},
  ): Promise<CursorPage<E>> {
    const adapter = this.resolveAdapter(entity);
    if (
      !adapter?.getResult ||
      !adapter.getPrimaryKey ||
      !adapter.applyKeysetPagination ||
      !adapter.applyKeysetOrderAndLimit
    ) {
      throw new Error(
        'findPage requires an adapter implementing getResult, getPrimaryKey, applyKeysetPagination and applyKeysetOrderAndLimit.',
      );
    }

    const qb = opts.qb ?? adapter.createQueryBuilder(entity);
    // Dynamic mode (no FilterClass) — see the comment in `applyDynamic` on
    // sourcing aliases from entity-level `@Filterable` metadata.
    const filterableMeta = getFilterableMetadata(entity);
    const structured = this.extractStructuredInput(input);
    const paginate = (structured.paginate ?? {}) as Record<string, unknown>;

    const after = typeof paginate.after === 'string' ? paginate.after : undefined;
    const before =
      after === undefined && typeof paginate.before === 'string' ? paginate.before : undefined;
    const backward = before !== undefined;
    const cursorStr = after ?? before;

    const limit = this.resolvePageSize(
      backward ? paginate.last : paginate.first,
      opts.trustedPageSize === true,
    );

    // Resolve the effective sort (falling back to defaultSort) and validate it
    // against entity metadata, then append the primary key as a tiebreaker.
    const parsedSorts = this.remapSortAliases(this.parseSorts(structured.sort), filterableMeta);
    const rawSorts =
      parsedSorts.length > 0 ? parsedSorts : this.parseSorts(this.resolveDefaultSort());
    const validSorts = adapter.applySort
      ? this.validateSorts(rawSorts, undefined, adapter, entity, this.resolveThrowOnInvalid())
      : rawSorts;

    const pk = adapter.getPrimaryKey(entity);
    if (!pk) {
      throw new Error(`findPage: could not resolve a primary key for ${entityName(entity)}.`);
    }
    const baseKeyset = buildKeyset(validSorts, pk);

    // Build filters/search/includes only — findPage owns ordering and slicing.
    await this.applyDynamic(
      entity,
      {
        filter: structured.filter,
        search: structured.search,
        include: structured.include,
        select: structured.select,
      },
      qb,
      opts.context,
      { skipSortAndPagination: true, native: true },
    );

    // For backward paging, reverse keyset directions so the boundary seek and
    // ordering walk the other way; we re-reverse rows below.
    const queryKeyset = backward ? this.reverseKeyset(baseKeyset) : baseKeyset;

    // Decode and apply the cursor boundary predicate (ignored if malformed).
    if (cursorStr) {
      const values = decodeCursor(cursorStr);
      if (values && values.length === queryKeyset.length) {
        adapter.applyKeysetPagination(qb, queryKeyset, values);
      }
    }

    // Fetch one extra row to detect whether a further page exists.
    adapter.applyKeysetOrderAndLimit(qb, queryKeyset, limit + 1);
    const fetched = (await adapter.getResult(qb)) as Array<Record<string, unknown>>;

    const hasExtra = fetched.length > limit;
    let pageRows = hasExtra ? fetched.slice(0, limit) : fetched;
    if (backward) pageRows = pageRows.slice().reverse();

    // Compute boundary cursors. With a cursor present, the opposite-direction
    // page is known to exist; the same-direction page exists iff we saw an
    // extra row.
    const firstRow = pageRows[0];
    const lastRow = pageRows[pageRows.length - 1];
    const startCursor = firstRow ? encodeCursor(extractCursorValues(firstRow, baseKeyset)) : null;
    const endCursor = lastRow ? encodeCursor(extractCursorValues(lastRow, baseKeyset)) : null;

    const hasNext = backward ? cursorStr !== undefined : hasExtra;
    const hasPrev = backward ? hasExtra : cursorStr !== undefined;

    return {
      items: pageRows as unknown as E[],
      nextCursor: hasNext ? endCursor : null,
      prevCursor: hasPrev ? startCursor : null,
      hasNext,
      hasPrev,
    };
  }

  /** Flips every keyset column's direction (for backward cursor paging). */
  private reverseKeyset(keyset: SortItem[]): SortItem[] {
    return keyset.map((s) => ({
      field: s.field,
      direction: s.direction === 'asc' ? ('desc' as const) : ('asc' as const),
    }));
  }

  /**
   * Splits include paths into join-safe (to-one) and deferred (to-many) sets,
   * by the cardinality of each path's first relation segment.
   */
  private splitIncludesByCardinality(
    includes: string[],
    entity: FilterEntity,
    adapter: FilterAdapter | null,
  ): { joinIncludes: string[]; deferredIncludes: string[] } {
    const relations = adapter?.getEntityRelations?.(entity) ?? [];
    const cardinality = new Map(relations.map((r) => [r.name, r.type]));
    const joinIncludes: string[] = [];
    const deferredIncludes: string[] = [];
    for (const path of includes) {
      const first = path.split('.')[0] ?? path;
      const kind = cardinality.get(first);
      if (kind === 'one-to-many' || kind === 'many-to-many') {
        deferredIncludes.push(path);
      } else {
        joinIncludes.push(path);
      }
    }
    return { joinIncludes, deferredIncludes };
  }

  /**
   * Drops `where` column-filter clauses whose field is not a known scalar
   * column, relation, or dotted relation path on the entity — so a client
   * filter on an absent column (e.g. a base-scope `baseId` on a base-less
   * table) is dropped instead of crashing the ORM. Recurses AND/OR.
   *
   * The grammar check (`validateColumnFilters` → `isValidFieldPath`) only
   * proves the field name is SQL-SAFE, not that it EXISTS: `ghostColumn`
   * satisfies the pattern, sails through the operator allowlist, and blows up
   * inside the ORM. That surfaces as a 500 for the consumer, and as a mid-run
   * failure for a background job — both worse than not applying a constraint
   * the entity cannot express in the first place.
   *
   * **Policy knob: `throwOnInvalid`, not `onUnknownKey`.** Three reasons, in
   * order of weight: (1) `FilterModuleOptions.throwOnInvalid` is already
   * DOCUMENTED as covering "unknown `where` columns" — static mode was simply
   * never wired to it; (2) `applyDynamic` already routes this same function
   * through `throwOnInvalid`, so choosing the other knob would recreate, in a
   * new place, the very static-vs-dynamic asymmetry this fix closes; (3)
   * `throwOnInvalid` is overridable per-`@Filterable`, while `onUnknownKey` is
   * module-global — and whether a stray `where` column is a client bug or a
   * tolerated legacy payload is a per-endpoint judgement. `onUnknownKey` keeps
   * its own scope: keys of the STRUCTURED filter object, which are dispatch
   * targets (`@FilterFor` / auto-field / relation), not column references.
   *
   * Default (`throwOnInvalid: false`) is drop-with-a-warning rather than a
   * 400: it is the change that stops the crash without turning requests that
   * work today into errors, and the warning names the field so the drop is
   * observable rather than silent. Mirrors
   * {@link pruneBlacklistedColumnFilters}, which made the same call.
   *
   * Falls back to accept-all (with a warning) when the adapter exposes no
   * metadata — the same graceful degradation `resolveAutoFields` uses, so an
   * adapter that cannot introspect keeps its pre-fix behavior instead of
   * having every `where` clause dropped.
   */
  private pruneUnknownColumnFilters(
    filters: ColumnFilter[],
    entity: FilterEntity,
    adapter: FilterAdapter,
    throwOnInvalid = false,
  ): ColumnFilter[] {
    const fieldNames = new Set((adapter.getEntityFields?.(entity) ?? []).map((f) => f.name));
    const relationNames = new Set((adapter.getEntityRelations?.(entity) ?? []).map((r) => r.name));
    if (fieldNames.size === 0 && relationNames.size === 0) {
      this.logger.warn(
        `where[] column filters on ${entityName(entity)} cannot be validated against entity metadata. The adapter does not implement getEntityFields() or returned null. All where columns will be accepted (legacy behavior). Consider upgrading your adapter.`,
      );
      return filters;
    }

    // When the adapter can resolve relation paths, validate the full chain
    // (`author.profile.country`) so a bad deep path is dropped instead of
    // reaching the ORM as an unknown column. Both scalar leaves and bare
    // relations (FK / nested constraints) are filterable. Otherwise fall back
    // to a single-hop check on the path's ROOT segment.
    //
    // The fallback accepts a dotted path rooted at a scalar column too, not
    // just at a relation: `metadata.tier` is a JSON sub-path, and an adapter
    // without `resolveFieldPath` cannot tell a JSON column from any other
    // scalar. Refusing it would turn "we can't check this" into "this is
    // wrong" and break JSON filtering on exactly the adapters least able to
    // defend themselves.
    //
    // `[]` is stripped first: it is the JSON-array traversal marker
    // (`problems.checks[].field`, see `parseFieldPath`), never part of a
    // column name, so leaving it in would fail every lookup it appears in.
    const rootOf = (field: string): string => {
      const dot = field.indexOf('.');
      const root = dot > 0 ? field.slice(0, dot) : field;
      return root.endsWith('[]') ? root.slice(0, -2) : root;
    };
    const isKnown = adapter.resolveFieldPath
      ? (field: string): boolean =>
          adapter.resolveFieldPath!(entity, field.replaceAll('[]', '')) !== null
      : (field: string): boolean => {
          const root = rootOf(field);
          return fieldNames.has(root) || relationNames.has(root);
        };

    const warned = new Set<string>();
    const prune = (clauses: ColumnFilter[]): ColumnFilter[] =>
      clauses
        .map((clause) => {
          const AND = clause.AND ? prune(clause.AND) : undefined;
          const OR = clause.OR ? prune(clause.OR) : undefined;
          const withGroups = {
            ...clause,
            ...(AND ? { AND } : {}),
            ...(OR ? { OR } : {}),
          };
          // A MALFORMED path (`visits.$notafn`, anything outside the SQL-safe
          // grammar) is deliberately passed through untouched, not dropped:
          // `validateColumnFilters` downstream rejects it loudly, and that
          // rejection is a safety guarantee. Quietly swallowing SQL-unsafe
          // input here would trade a hard error for silence — this prune
          // answers "does this column exist", never "is this path legal".
          if (!clause.field || !isValidFieldPath(clause.field) || isKnown(clause.field)) {
            return withGroups;
          }

          if (throwOnInvalid) {
            throw this.badRequest('unknownFilterColumn', { field: clause.field });
          }
          if (!warned.has(clause.field)) {
            warned.add(clause.field);
            this.logger.warn(
              `Column filter (where) on unknown column "${clause.field}" ignored — it is not a field or relation of ${entityName(entity)}.`,
            );
          }
          // The unknown LEAF goes; a group the clause carried stays. Dropping
          // the clause wholesale would take its children's constraints with
          // it, WIDENING the query — returning rows the client filtered out is
          // a worse failure than the 500 this replaces.
          if (AND?.length || OR?.length) {
            return {
              ...(AND?.length ? { AND } : {}),
              ...(OR?.length ? { OR } : {}),
            } as ColumnFilter;
          }
          return null;
        })
        .filter((clause): clause is ColumnFilter => clause !== null)
        // Collapse group nodes (no field of their own) emptied by pruning —
        // an empty `{ OR: [] }` reaching the adapter is a condition with no
        // operands, which each ORM renders differently and none usefully.
        .filter(
          (clause) =>
            Boolean(clause.field) ||
            Boolean(clause.AND && clause.AND.length > 0) ||
            Boolean(clause.OR && clause.OR.length > 0),
        );

    return prune(filters);
  }

  /**
   * Splits `where[]` clauses into the three kinds the pipeline handles
   * differently, so each reaches the adapter capability that understands it:
   * plain column filters (`applyColumnFilters`), computed aliases
   * (`applyComputedField`) and to-many aggregate paths
   * (`applyAggregateField`).
   *
   * Neither of the latter two is a real column. A computed alias handed to
   * `applyColumnFilters` becomes a bogus column name the database rejects; an
   * aggregate path does not even reach the adapter, because `$` is outside the
   * SQL-safe field-name grammar `validateColumnFilters` enforces. Peeling them
   * off here is what lets that grammar stay strict for real column paths.
   *
   * Only TOP-LEVEL clauses are extracted, and that is exact rather than a
   * simplification: `resolveSingleFilter` composes a clause as
   * `$and: [leaf, ...AND, { $or: [...OR] }]` — the leaf is always ANDed with
   * its own children. So lifting the special leaf out and leaving its children
   * behind as a field-less group node (the group convention used across the
   * where pipeline) produces an identical condition tree, since the query
   * builder ANDs both halves.
   *
   * A computed alias or aggregate path NESTED inside an AND/OR group is
   * dropped with a warning. `applyComputedField`/`applyAggregateField` append
   * their own top-level `andWhere`, so neither can be composed into a nested
   * boolean group — honoring one there would silently widen or narrow the
   * group. Dropping is still strictly better than the pre-fix behavior, which
   * failed in the database or threw a validation error.
   */
  private splitSpecialColumnFilters(
    filters: ColumnFilter[],
    computed: ReadonlyMap<string, ComputedRegistryEntry>,
  ): { plain: ColumnFilter[]; computed: ColumnFilter[]; aggregate: ColumnFilter[] } {
    /** How a clause must be routed, or `null` when it's an ordinary column. */
    const kindOf = (clause: ColumnFilter): 'computed' | 'aggregate' | null => {
      if (!clause.field) return null;
      if (computed.has(clause.field)) return 'computed';
      // The aggregate grammar is the authority — a field merely containing `$`
      // is not one, and falls through to the normal (and failing) validation.
      return parseAggregatePath(clause.field) ? 'aggregate' : null;
    };

    if (!filters.some((clause) => kindOf(clause) !== null) && !filters.some((c) => c.AND || c.OR)) {
      return { plain: filters, computed: [], aggregate: [] };
    }

    const warned = new Set<string>();
    /**
     * Strips computed/aggregate clauses at any depth below the top level,
     * warning once per field and collapsing groups it empties — the same
     * prune-and-collapse shape as {@link pruneBlacklistedColumnFilters}.
     */
    const pruneNested = (clauses: ColumnFilter[]): ColumnFilter[] =>
      clauses
        .filter((clause) => {
          const kind = kindOf(clause);
          if (kind === null) return true;
          const field = clause.field as string;
          if (!warned.has(field)) {
            warned.add(field);
            this.logger.warn(
              `${kind === 'computed' ? 'Computed field' : 'Aggregate field'} "${field}" nested inside a where AND/OR group is not supported and was ignored — put it in a top-level where clause or in the structured filter object.`,
            );
          }
          return false;
        })
        .map((clause) => ({
          ...clause,
          ...(clause.AND && { AND: pruneNested(clause.AND) }),
          ...(clause.OR && { OR: pruneNested(clause.OR) }),
        }))
        .filter((clause) => isLiveClause(clause));

    /** A clause still says something: it has a column, or a non-empty group. */
    const isLiveClause = (clause: ColumnFilter): boolean =>
      Boolean(clause.field) ||
      Boolean(clause.AND && clause.AND.length > 0) ||
      Boolean(clause.OR && clause.OR.length > 0);

    const plain: ColumnFilter[] = [];
    const computedClauses: ColumnFilter[] = [];
    const aggregateClauses: ColumnFilter[] = [];
    for (const clause of filters) {
      const AND = clause.AND ? pruneNested(clause.AND) : undefined;
      const OR = clause.OR ? pruneNested(clause.OR) : undefined;
      const kind = kindOf(clause);

      if (kind !== null) {
        const { AND: _droppedAnd, OR: _droppedOr, ...leaf } = clause;
        (kind === 'computed' ? computedClauses : aggregateClauses).push(leaf as ColumnFilter);
        // Keep whatever group the clause carried; it stays ANDed either way.
        if (AND?.length || OR?.length) {
          plain.push({
            ...(AND?.length ? { AND } : {}),
            ...(OR?.length ? { OR } : {}),
          } as ColumnFilter);
        }
        continue;
      }

      const pruned = {
        ...clause,
        ...(AND ? { AND } : {}),
        ...(OR ? { OR } : {}),
      };
      // A pure group node whose every child was extracted is now empty.
      if (isLiveClause(pruned)) plain.push(pruned);
    }
    return { plain, computed: computedClauses, aggregate: aggregateClauses };
  }

  /**
   * Drops `where` column-filter clauses whose resolved field is blacklisted —
   * either statically (`@Filterable.blocked`) or at runtime (`blacklistMethod`,
   * via the `$blacklisted` set). A blacklisted field is one a client may not
   * filter on; letting it through `where` would leak the field's values via
   * result counts even when the column is absent from the response — the exact
   * information-disclosure the blacklist exists to prevent.
   *
   * Matching clauses are DROPPED (not rejected with a 400), mirroring the
   * unknown-column handling in {@link pruneUnknownColumnFilters}, so a client
   * whose stray filter was previously (wrongly) honored keeps working — but a
   * distinct warning naming the field is emitted so the silent behavior change
   * is observable. Recurses AND/OR; a group emptied by pruning collapses.
   *
   * Fields are compared AFTER alias remap ({@link remapColumnFilterAliases}),
   * matching structured dispatch's own `$blacklisted.has(key)` gate — which
   * runs on post-remap keys — so blacklisting a key blocks both the field and
   * any alias pointing at it, consistently across both pipelines.
   */
  private pruneBlacklistedColumnFilters(
    filters: ColumnFilter[],
    blacklisted: ReadonlySet<string>,
  ): ColumnFilter[] {
    const warned = new Set<string>();
    const prune = (clauses: ColumnFilter[]): ColumnFilter[] =>
      clauses
        .filter((clause) => {
          if (clause.field && blacklisted.has(clause.field)) {
            if (!warned.has(clause.field)) {
              warned.add(clause.field);
              this.logger.warn(
                `Column filter (where) on blacklisted field "${clause.field}" ignored.`,
              );
            }
            return false;
          }
          return true;
        })
        .map((clause) => ({
          ...clause,
          ...(clause.AND && { AND: prune(clause.AND) }),
          ...(clause.OR && { OR: prune(clause.OR) }),
        }))
        // Collapse group nodes (no field of their own — `!field`, matching the
        // group convention used across the where pipeline) emptied by pruning.
        .filter(
          (clause) =>
            Boolean(clause.field) ||
            Boolean(clause.AND && clause.AND.length > 0) ||
            Boolean(clause.OR && clause.OR.length > 0),
        );
    return prune(filters);
  }

  /**
   * Enforces per-field operator allowlists on a `where` ColumnFilter tree.
   *
   * For each clause whose `field` carries an operator restriction (declared as
   * `{ field, operators }` in `@Filterable.allowed`), the clause's operator
   * (after alias normalization) must be in the permitted set. A disallowed
   * operator is dropped (default) or raises a `BadRequestException` when
   * `throwOnInvalid` is set. Fields without a restriction (plain-string allowed
   * entries, or no allowlist at all) pass through unchanged. Recurses AND/OR.
   */
  private enforceOperatorAllowlist(
    filters: ColumnFilter[],
    allowed: NormalizedAllowed | undefined,
    throwOnInvalid: boolean,
  ): ColumnFilter[] {
    if (!allowed || allowed.operatorsByField.size === 0) return filters;

    const prune = (clauses: ColumnFilter[]): ColumnFilter[] =>
      clauses
        .filter((clause) => {
          // Group nodes (no field of their own) are not operator-checked here;
          // their children are pruned via the recursion below.
          if (!clause.field) return true;
          const permitted = allowed.operatorsByField.get(clause.field);
          if (!permitted) return true; // field allows all operators
          const op = normalizeOperator(clause.operator);
          if (permitted.has(op)) return true;
          if (throwOnInvalid) {
            throw this.badRequest('operatorNotAllowed', { operator: op, field: clause.field });
          }
          return false;
        })
        .map((clause) => ({
          ...clause,
          ...(clause.AND && { AND: prune(clause.AND) }),
          ...(clause.OR && { OR: prune(clause.OR) }),
        }));

    return prune(filters);
  }

  /**
   * Enforces a per-field operator allowlist on an auto-field value, mirroring
   * the adapter's value-shape interpretation:
   *
   * - scalar → `equals`
   * - array → `in`
   * - operator object (`{ gte, lte }`) → each key is an operator
   *
   * Returns the value to apply, or `undefined` when the whole auto-field should
   * be skipped (e.g. a scalar whose implied `equals` is not permitted, or an
   * operator object reduced to no permitted keys). For operator objects, only
   * the disallowed keys are stripped. When `throwOnInvalid` is set, a
   * disallowed operator raises instead of being dropped.
   */
  private enforceAutoFieldOperators(
    field: string,
    value: unknown,
    allowed: NormalizedAllowed | undefined,
    throwOnInvalid: boolean,
  ): unknown {
    const permitted = allowed?.operatorsByField.get(field);
    if (!permitted) return value; // no restriction for this field

    const reject = (op: FilterOperator): undefined => {
      if (throwOnInvalid) {
        throw this.badRequest('operatorNotAllowed', { operator: op, field });
      }
      return undefined;
    };

    if (Array.isArray(value)) {
      return permitted.has('in') ? value : reject('in');
    }
    if (value != null && typeof value === 'object') {
      const entries = Object.entries(value as Record<string, unknown>);
      const kept: Record<string, unknown> = {};
      for (const [op, opVal] of entries) {
        const canonical = normalizeOperator(op);
        if (permitted.has(canonical)) {
          kept[op] = opVal;
        } else if (throwOnInvalid) {
          reject(canonical);
        }
      }
      return Object.keys(kept).length > 0 ? kept : undefined;
    }
    return permitted.has('equals') ? value : reject('equals');
  }

  /**
   * Converts an auto-field-shaped value (scalar, array, or operator object —
   * the same three shapes {@link enforceAutoFieldOperators} interprets) into
   * one or more single-operator {@link ColumnFilter} entries for `field`.
   *
   * Used by aggregate-path filter routing, whose adapter capability
   * (`applyAggregateField`) takes a single-operator `ColumnFilter` (mirroring
   * the `where[]` shape) rather than a raw value. An operator object with
   * multiple keys (e.g. `{ gte: 1, lte: 10 }`) yields one `ColumnFilter` per
   * operator, ANDed by the caller issuing one `applyAggregateField` call per
   * entry — the same implicit AND semantics as multiple `where[]` clauses on
   * the same field.
   *
   * - scalar → `[{ field, operator: 'equals', value }]`
   * - array → `[{ field, operator: 'in', value }]`
   * - operator object → one entry per `{ operator, value }` pair
   */
  private valueToColumnFilters(field: string, value: unknown): ColumnFilter[] {
    if (Array.isArray(value)) {
      return [{ field, operator: 'in', value }];
    }
    if (value != null && typeof value === 'object') {
      return Object.entries(value as Record<string, unknown>).map(([op, opVal]) => ({
        field,
        operator: normalizeOperator(op),
        value: listOperatorValue(op, opVal),
      }));
    }
    return [{ field, operator: 'equals', value }];
  }

  /**
   * Applies global search for dynamic mode: auto-detects all string columns
   * from entity metadata (no filter class with static search config).
   */
  /**
   * Resolves the effective `throwOnInvalid` policy: per-@Filterable wins over
   * the module option, which defaults to `false` (silent-drop, legacy behavior).
   */
  private resolveThrowOnInvalid(FilterClass?: Function): boolean {
    if (FilterClass) {
      const meta = getFilterableMetadata(FilterClass);
      if (meta?.throwOnInvalid !== undefined) return meta.throwOnInvalid;
    }
    return this.options.throwOnInvalid ?? false;
  }

  /**
   * Resolves the effective `defaultSort`: the ROUTE's own
   * `@ApplyFilter({ defaultSort })` wins over `@Filterable({ defaultSort })`,
   * which wins over the module option. Returns undefined when none is set.
   *
   * The route level exists because a default order is a property of the
   * endpoint, not of the filter class: one class typically serves a rows route,
   * which wants a total order so `LIMIT`/`OFFSET` partitions the result set,
   * and a `distinct` route, where the same ORDER BY names columns the
   * projection did not select and MySQL refuses the query outright (error
   * 3065). See {@link ApplyFilterOptions.defaultSort}.
   */
  private resolveDefaultSort(
    FilterClass?: Function,
    perCall?: string | SortItem[],
  ): string | SortItem[] | undefined {
    if (perCall !== undefined) return perCall;
    if (FilterClass) {
      const meta = getFilterableMetadata(FilterClass);
      if (meta?.defaultSort !== undefined) return meta.defaultSort;
    }
    return this.options.defaultSort;
  }

  /**
   * Resolves the effective `distinctOrder`: the ROUTE's own
   * `@ApplyFilter({ distinctOrder })` wins over the filter class's
   * `@Filterable({ distinctOrder })`, and absent both it is off.
   *
   * There is deliberately no module-level knob. Whether a `SELECT DISTINCT`
   * wants an ORDER BY is a property of the endpoint reading it — one filter
   * class typically serves a rows route that orders itself and a distinct route
   * that does not — so an app-wide switch would be answering a question at the
   * wrong altitude, and silently, for queries whose cost it cannot see.
   *
   * Off unless asked for, for the same reason: ordering a projection the caller
   * never asked to order is a clause this library would be inventing, and on a
   * large distinct with no index on the projected column that clause is a
   * filesort nobody signed up for. See {@link FilterableOptions.distinctOrder}.
   */
  private resolveDistinctOrder(FilterClass?: Function, perCall?: boolean): boolean {
    if (perCall !== undefined) return perCall;
    if (FilterClass) {
      const meta = getFilterableMetadata(FilterClass);
      if (meta?.distinctOrder !== undefined) return meta.distinctOrder;
    }
    return false;
  }

  private handleUnknownKey(key: string): void {
    const policy = this.options.onUnknownKey ?? 'ignore';
    if (policy === 'throw') throw new UnknownFilterKeyException(key);
    if (policy === 'warn') {
      this.logger.warn(`Unknown filter key: "${key}"`);
    }
  }

  /**
   * Narrows an already-structured sort element. The `direction` check is the
   * strict part: an unrecognised direction is dropped rather than coerced,
   * because guessing `asc` for a client that asked for something else silently
   * returns the wrong page of a paginated result.
   */
  private isSortItem(item: unknown): item is SortItem {
    if (item == null || typeof item !== 'object') return false;
    if (!('field' in item) || !('direction' in item)) return false;
    return (
      typeof item.field === 'string' && (item.direction === 'asc' || item.direction === 'desc')
    );
  }

  /**
   * Parses one `"-field"` / `"field"` token into a {@link SortItem}, or
   * `undefined` when there is no field left after trimming (`""`, `"  "`,
   * a bare `"-"`). Shared by both string shapes so a token means the same
   * thing whether it arrived inside `"a,-b"` or as `["a", "-b"]`.
   */
  private parseSortToken(token: string): SortItem | undefined {
    const trimmed = token.trim();
    const desc = trimmed.startsWith('-');
    const field = desc ? trimmed.substring(1) : trimmed;
    if (field.length === 0) return undefined;
    return { field, direction: desc ? 'desc' : 'asc' };
  }

  /**
   * Parses raw sort input into an array of SortItem objects.
   *
   * Supports:
   * - String: `"-createdAt,name"` → `[{ field: 'createdAt', direction: 'desc' }, { field: 'name', direction: 'asc' }]`
   * - Array of tokens: `["-createdAt", "name"]` — same token rules as the string form
   * - Array of SortItem objects: passed through as-is
   * - Arrays mixing the two: each element is read by its own type
   * - Falsy values: returns empty array
   *
   * Minus prefix = desc, no prefix = asc (JSON:API convention).
   */
  parseSorts(raw: unknown): SortItem[] {
    if (!raw) return [];
    if (typeof raw === 'string') {
      return raw
        .split(',')
        .map((token) => this.parseSortToken(token))
        .filter((s): s is SortItem => s !== undefined);
    }
    if (Array.isArray(raw)) {
      return raw.flatMap((item) => {
        // A `string[]` is what a JSON:API-ish array and a legacy
        // `orderBy: string[]` both look like. It used to fail the
        // `typeof item === 'object'` test and get filtered out, so the
        // ORDER BY disappeared with no error, no warning and no 400 — the
        // grid just silently stopped sorting. Read it as tokens instead.
        if (typeof item === 'string') {
          const parsed = this.parseSortToken(item);
          return parsed ? [parsed] : [];
        }
        return this.isSortItem(item) ? [item] : [];
      });
    }
    return [];
  }

  /**
   * Validates sort fields against the allowlist (if defined) or entity metadata.
   * Silently skips invalid fields.
   */
  private validateSorts(
    sorts: SortItem[],
    allowlist: string[] | undefined,
    adapter: FilterAdapter,
    entity: FilterEntity | undefined,
    throwOnInvalid = false,
  ): SortItem[] {
    const accept = (predicate: (s: SortItem) => boolean): SortItem[] => {
      if (throwOnInvalid) {
        for (const s of sorts) {
          if (!predicate(s)) {
            throw this.badRequest('invalidSortField', { field: s.field });
          }
        }
        return sorts;
      }
      return sorts.filter(predicate);
    };

    if (allowlist) {
      return accept((s) => allowlist.includes(s.field));
    }
    // No allowlist — validate against entity columns
    if (entity && adapter.getEntityFields) {
      const fields = adapter.getEntityFields(entity);
      if (fields) {
        // When the adapter can resolve relation paths, accept any path that
        // ends in a scalar column — `name`, `author.name`, or a deeper chain
        // like `author.profile.country`. A bare relation (`author`) is rejected
        // for sorting (you can't order by a relation object).
        if (adapter.resolveFieldPath) {
          return accept((s) => {
            const kind = adapter.resolveFieldPath!(entity, s.field);
            return kind === 'field' || kind === 'json';
          });
        }
        // Fallback: scalar columns only.
        const fieldNames = new Set(fields.map((f) => f.name));
        return accept((s) => fieldNames.has(s.field));
      }
    }
    // No metadata available — pass through
    return sorts;
  }

  /**
   * Validates a single to-many aggregate sort field (`posts.$count`, …),
   * mirroring how {@link validateSorts} gates a real column: the static
   * `FilterClass.sort` allowlist wins when declared (exact membership,
   * same as a real column); otherwise falls back to the resolved auto-field
   * set — the same `Set` `resolveAutoFields`/`addAggregateAutoFields` build
   * for the filter/where path, which already honors `@Filterable.blocked`
   * and to-many-only exposure (a to-one relation or a blocked relation never
   * makes it into that Set).
   *
   * When the adapter can't introspect relation cardinality / related columns
   * (`getEntityRelations`/`getRelatedFields` absent) there is nothing to
   * validate the aggregate key against, so — matching the same graceful
   * degradation the filter/where aggregate branch uses — this returns `true`
   * (accept any well-formed aggregate path), the pre-discovery behavior.
   */
  private isAggregateSortAllowed(
    field: string,
    allowlist: string[] | undefined,
    adapter: FilterAdapter,
    autoFieldSet: AutoFieldSet | null,
  ): boolean {
    if (allowlist) return allowlist.includes(field);
    const canValidateAggregate = !!(adapter.getEntityRelations && adapter.getRelatedFields);
    if (!canValidateAggregate) return true;
    return !!autoFieldSet?.has(field);
  }

  /**
   * Applies a list of sorts, routing computed/virtual aliases to
   * `applyComputedSort` (their dev-provided SQL expression) and regular columns
   * to `applySort`. Order is preserved across the mix so the resulting
   * `ORDER BY` matches the requested column order. Regular columns are still
   * validated against the allowlist / entity metadata; computed aliases bypass
   * that check because they are dev-declared, not real columns. To-many
   * aggregate sorts (`posts.$count`, …) ARE validated — see
   * {@link isAggregateSortAllowed} — the same allow/block-list enforcement
   * the filter/where path applies to aggregate keys (`apply()`'s aggregate-
   * path branch), so a blocked or to-one relation can't be reached through
   * `sort` even though it can't be reached through `where` either.
   */
  private applySortsWithComputed<Q>(
    qb: Q,
    sorts: SortItem[],
    allowlist: string[] | undefined,
    adapter: FilterAdapter,
    entity: FilterEntity | undefined,
    throwOnInvalid: boolean,
    computed: Map<string, ComputedRegistryEntry> | undefined,
    autoFieldSet: AutoFieldSet | null,
  ): void {
    const hasComputedSort = !!computed && sorts.some((s) => computed.has(s.field));
    // A to-many aggregate sort (`posts.$count`, `posts.$sum.views`, …) is
    // parsed on demand — it's never in the `computed` registry — so detect it
    // the same way the per-item mixed path below does.
    const hasAggregateSort = sorts.some((s) => parseAggregatePath(s.field) !== null);

    // Fast path / backward-compatible behavior: no computed or aggregate sorts
    // → validate all sorts and apply them in a single batched `applySort` call
    // (preserving the prior contract relied upon by existing tests and adapters).
    if (!hasComputedSort && !hasAggregateSort) {
      const validSorts = this.validateSorts(sorts, allowlist, adapter, entity, throwOnInvalid);
      if (validSorts.length > 0 && adapter.applySort) {
        adapter.applySort(qb as unknown, validSorts);
      }
      return;
    }

    // Mixed path: route computed aliases to applyComputedSort, aggregate paths
    // to applyAggregateSort, and real columns to applySort, per item, so the
    // resulting ORDER BY honors request order.
    for (const sort of sorts) {
      if (computed?.has(sort.field)) {
        if (adapter.applyComputedSort) {
          adapter.applyComputedSort(
            qb as unknown,
            computed.get(sort.field)!.source,
            sort.direction,
          );
        } else {
          this.warnUnsupported(`Computed sort "${sort.field}" requested`, 'applyComputedSort');
        }
        continue;
      }
      const aggregatePath = parseAggregatePath(sort.field);
      if (aggregatePath) {
        if (adapter.applyAggregateSort) {
          if (!this.isAggregateSortAllowed(sort.field, allowlist, adapter, autoFieldSet)) {
            if (throwOnInvalid) {
              throw this.badRequest('invalidSortField', { field: sort.field });
            }
            continue;
          }
          adapter.applyAggregateSort(qb as unknown, aggregatePath, sort.direction);
        } else {
          this.warnUnsupported(`Aggregate sort "${sort.field}" requested`, 'applyAggregateSort');
        }
        continue;
      }
      const valid = this.validateSorts([sort], allowlist, adapter, entity, throwOnInvalid);
      if (valid.length > 0 && adapter.applySort) {
        adapter.applySort(qb as unknown, valid);
      }
    }
  }

  /**
   * Parses raw distinct input into an array of field names.
   *
   * Supports:
   * - String: `"status"` or `"status, type"` → `['status', 'type']`
   * - Array of strings: passed through (trimmed, empties dropped)
   * - Falsy / non-string / non-array values: returns empty array
   */
  parseDistinct(raw: unknown): string[] {
    if (!raw) return [];
    if (typeof raw === 'string') {
      return raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
    if (Array.isArray(raw)) {
      return raw
        .filter((s): s is string => typeof s === 'string')
        .map((s) => s.trim())
        .filter(Boolean);
    }
    return [];
  }

  /**
   * Validates distinct fields against the allowlist (if defined) or entity
   * metadata. Silently skips invalid fields to prevent arbitrary-column probing.
   */
  private validateDistinct(
    fields: string[],
    allowlist: string[] | undefined,
    adapter: FilterAdapter,
    entity: FilterEntity | undefined,
    throwOnInvalid = false,
  ): string[] {
    const accept = (predicate: (f: string) => boolean): string[] => {
      if (throwOnInvalid) {
        for (const f of fields) {
          if (!predicate(f)) {
            throw this.badRequest('invalidDistinctField', { field: f });
          }
        }
        return fields;
      }
      return fields.filter(predicate);
    };

    if (allowlist) {
      return accept((f) => allowlist.includes(f));
    }
    if (entity && adapter.getEntityFields) {
      const entityFields = adapter.getEntityFields(entity);
      if (entityFields) {
        // Mirrors validateSorts: when the adapter can resolve relation paths,
        // accept any path ending in a scalar column — `name`, `base.name`,
        // `author.profile.country`. A filter dropdown over a relation column
        // projects exactly that, and `where`/`sort` have always accepted it, so
        // rejecting it here made `distinct` the odd one out: the field was
        // dropped before reaching the query builder and the route answered with
        // a page of full rows instead of a column of values.
        //
        // A JSON sub-path ('json') is accepted too — an adapter that can
        // resolve one can compile the extract expression the projection needs,
        // and a dropdown over `searchAttributes.origin` is the same request as
        // one over a relation column.
        //
        // A bare relation (`author`) resolves to 'relation' and stays rejected:
        // there is no single column to project.
        if (adapter.resolveFieldPath) {
          const kind = (f: string) => adapter.resolveFieldPath!(entity, f);
          return accept((f) => kind(f) === 'field' || kind(f) === 'json');
        }
        // Fallback: scalar columns only.
        const fieldNames = new Set(entityFields.map((f) => f.name));
        return accept((f) => fieldNames.has(f));
      }
    }
    // No metadata available — pass through
    return fields;
  }

  /**
   * Applies offset or cursor pagination to the query builder.
   * Cursor pagination logs a warning (not yet implemented).
   *
   * `trusted` bypasses the `maxPageSize` ceiling — see
   * {@link FilterRunner.resolvePageSize}.
   */
  private applyPagination<Q>(
    qb: Q,
    rawPaginate: unknown,
    adapter: FilterAdapter | null,
    trusted = false,
  ): void {
    if (!rawPaginate || typeof rawPaginate !== 'object') return;

    const p = rawPaginate as Record<string, unknown>;
    // `perPage` is accepted as an alias of `size` (the name most list APIs and UI table kits use),
    // and a page size without a page means the first page. Before, `{ page, perPage }` or a bare
    // `{ size }` matched neither branch and the query ran with no LIMIT at all.
    const rawSize = p.size ?? p.perPage;

    if (rawSize !== undefined && !('after' in p) && !('before' in p)) {
      if (!adapter?.applyOffsetPagination) return;
      const size = this.resolvePageSize(rawSize, trusted);
      const page = Math.max(0, Number(p.page) || 0);
      adapter.applyOffsetPagination(qb as unknown, page, size);
    } else if ('after' in p || 'before' in p) {
      this.logger.warn('Cursor pagination is not yet implemented. Use offset pagination.');
    }
  }

  /**
   * Resolves the effective page size from a requested one.
   *
   * `maxPageSize` is a MODULE-level ceiling, so one number has to answer two
   * different questions, and the right answers disagree. For a size that came
   * off an HTTP request the ceiling is the whole point: it is what stops a
   * client asking for a million rows. For a size that came from the server's
   * own code — an export writing a CSV, a scheduled report, a batch job — the
   * ceiling is not protection, it is a silent wrong answer: the runner is
   * handed `size: 10_000`, returns 100 rows, and the export loop reads
   * `100 < 10_000` as "table exhausted" and writes a truncated file with no
   * error anywhere.
   *
   * The runner cannot tell the two apart by looking at the number, so the CALL
   * SITE says which it is. `trusted` means "this size is server-authored, not
   * client input" — the one fact the caller knows and the runner never can.
   *
   * The minimum of 1 still applies either way: that is not a safety cap but a
   * correctness one (a `LIMIT 0` or a negative limit is not a page), and
   * trusting the caller's intent does not make `size: -5` mean anything.
   */
  private resolvePageSize(rawSize: unknown, trusted: boolean): number {
    const requested = Math.max(1, Number(rawSize) || 25);
    if (trusted) return requested;
    return Math.min(requested, this.options.maxPageSize ?? 100);
  }
}
