import { type ColumnFilter, normalizeOperator } from '@dudousxd/nestjs-filter';
import type { MemoryScalarType } from './collection.js';
import {
  type Comparable,
  coerce,
  compareValues,
  isNullish,
  NEGATED,
  type OperandSpec,
  rowValue,
  runtimeType,
  type Truth,
  textOf,
} from './evaluate.js';

/**
 * `matchesOperator(·, filter, spec)` prepared once for many rows: the operator is resolved and the
 * client's value coerced a single time instead of per row. Same answers as {@link matchesOperator},
 * which stays the reference (`compile.spec.ts` checks one against the other).
 *
 * Preparation waits for the first value, so a filter over no rows never raises, as before.
 */
export function operatorTest(filter: ColumnFilter, spec: OperandSpec): (value: unknown) => boolean {
  let test: ((value: unknown) => boolean) | undefined;
  return (value) => {
    test ??= spec.type === 'array' ? arrayTest(filter, spec.of) : fieldTest(filter, spec);
    return test(value);
  };
}

function fieldTest(filter: ColumnFilter, spec: OperandSpec): (value: unknown) => boolean {
  const type = spec.type === 'json' ? 'unknown' : (spec.type as MemoryScalarType);
  const scalar = scalarTest(
    normalizeOperator(filter.operator),
    filter.value,
    type,
    spec.type === 'string',
  );
  return (value) => scalar(rowValue(value, type) as Comparable) === true;
}

function arrayTest(filter: ColumnFilter, of: MemoryScalarType): (value: unknown) => boolean {
  const operator = normalizeOperator(filter.operator);
  switch (operator) {
    case 'isEmpty':
      return (value) => isNullish(value) || (Array.isArray(value) && value.length === 0);
    case 'isNotEmpty':
      return (value) => !isNullish(value) && !(Array.isArray(value) && value.length === 0);
    case 'isNull':
    case 'notExists':
      return isNullish;
    case 'isNotNull':
    case 'exists':
      return (value) => !isNullish(value);
  }
  const positive = Object.hasOwn(NEGATED, operator) ? NEGATED[operator] : undefined;
  const scalar = scalarTest(positive ?? operator, filter.value, of, of === 'string');
  const some = (value: unknown): boolean => {
    if (!Array.isArray(value)) return scalar(rowValue(value, of) as Comparable) === true;
    return value.some((element) => scalar(rowValue(element, of) as Comparable) === true);
  };
  // "no element matches the positive form"
  if (positive) return (value) => !isNullish(value) && !some(value);
  return (value) => !isNullish(value) && some(value);
}

/** `compute` run at most once, when first needed. */
function once<T>(compute: () => T): () => T {
  let done = false;
  let value: T;
  return () => {
    if (!done) {
      value = compute();
      done = true;
    }
    return value;
  };
}

/** The client's value coerced toward each row value's type (one coercion per type). */
function operandOf(raw: unknown, type: MemoryScalarType): (actual: Comparable) => unknown {
  const toward = (target: MemoryScalarType) =>
    Array.isArray(raw) ? raw.map((v) => coerce(v, target)) : coerce(raw, target);
  if (type !== 'unknown') {
    const value = toward(type);
    return () => value;
  }
  const byType = new Map<MemoryScalarType, unknown>();
  return (actual) => {
    const target = runtimeType(actual);
    if (!byType.has(target)) byType.set(target, toward(target));
    return byType.get(target);
  };
}

/** `evaluateScalar` for one operator and client value. */
function scalarTest(
  operator: string,
  raw: unknown,
  type: MemoryScalarType,
  stringField: boolean,
): (actual: Comparable) => Truth {
  const operand = operandOf(raw, type);
  const text = once(() => textOf(raw));
  const ordered =
    (holds: (order: number) => boolean) =>
    (actual: Comparable): Truth => {
      const order = compareValues(actual, operand(actual));
      return order === null ? null : holds(order);
    };
  const like =
    (match: (actual: string) => boolean, negated = false) =>
    (actual: Comparable): Truth =>
      isNullish(actual) ? null : match(textOf(actual)) !== negated;

  switch (operator) {
    case 'equals':
      return (actual) => {
        const value = operand(actual);
        if (isNullish(value)) return isNullish(actual);
        return isNullish(actual) ? null : compareValues(actual, value) === 0;
      };
    case 'notEquals':
      return (actual) => {
        const value = operand(actual);
        if (isNullish(value)) return !isNullish(actual);
        return isNullish(actual) ? null : compareValues(actual, value) !== 0;
      };
    case 'contains':
      return like((t) => t.includes(text()));
    case 'notContains':
      return like((t) => t.includes(text()), true);
    case 'iContains': {
      const lower = once(() => text().toLowerCase());
      return like((t) => t.toLowerCase().includes(lower()));
    }
    case 'startsWith':
      return like((t) => t.startsWith(text()));
    case 'endsWith':
      return like((t) => t.endsWith(text()));
    case 'gt':
      return ordered((order) => order > 0);
    case 'gte':
      return ordered((order) => order >= 0);
    case 'lt':
      return ordered((order) => order < 0);
    case 'lte':
      return ordered((order) => order <= 0);
    case 'between':
    case 'notBetween': {
      const negated = operator === 'notBetween';
      return (actual) => {
        const value = operand(actual);
        const [low, high] = Array.isArray(value) ? value : [value];
        const lo = compareValues(actual, low);
        const hi = compareValues(actual, high);
        if (lo === null || hi === null) return null;
        return (lo >= 0 && hi <= 0) !== negated;
      };
    }
    case 'in':
    case 'isAnyOf':
      return (actual) => {
        const value = operand(actual);
        return inList(actual, Array.isArray(value) ? value : [value]);
      };
    case 'notIn':
      return (actual) => {
        const value = operand(actual);
        const list = Array.isArray(value) ? value : [value];
        // `x NOT IN ()` is TRUE for every row, NULL included.
        if (list.length === 0) return true;
        const found = inList(actual, list);
        return found === null ? null : !found;
      };
    case 'isEmpty':
      return (actual) => isNullish(actual) || (stringField && actual === '');
    case 'isNotEmpty':
      return (actual) => !isNullish(actual) && !(stringField && actual === '');
    case 'isNull':
    case 'notExists':
      return isNullish;
    case 'isNotNull':
    case 'exists':
      return (actual) => !isNullish(actual);
    default:
      return () => {
        throw new Error(`Unsupported filter operator: ${String(operator)}`);
      };
  }
}

/** SQL `x IN (...)`: TRUE on a match, else UNKNOWN when a NULL is involved, else FALSE. */
function inList(actual: Comparable, list: unknown[]): Truth {
  if (list.length === 0) return false;
  if (isNullish(actual)) return null;
  let sawNull = false;
  for (const member of list) {
    if (isNullish(member)) sawNull = true;
    else if (compareValues(actual, member) === 0) return true;
  }
  return sawNull ? null : false;
}
