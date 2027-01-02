/**
 * Hides the values Terraform marks as sensitive.
 *
 * Plan JSON holds these values in clear text, next to a mask (`before_sensitive`,
 * `after_sensitive` or `sensitive_values`) that has `true` where a value is sensitive.
 */

export const SENSITIVE_VALUE = '(sensitive value)';
/** Stands for the new value, so a changed secret still shows as a change. */
export const SENSITIVE_VALUE_CHANGED = '(sensitive value, changed)';

export function isHiddenValue(value) {
  return value === SENSITIVE_VALUE || value === SENSITIVE_VALUE_CHANGED;
}

/** Real plans stay far below this. Anything deeper is hidden whole. */
const MAX_DEPTH = 64;

const isObject = value => value !== null && typeof value === 'object';
const isSet = value => value !== null && value !== undefined;
const child = (value, key) => (isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined);

function marksAnything(mask, depth = 0) {
  if (mask === true) return true;
  if (!isObject(mask)) return false;
  return depth >= MAX_DEPTH || Object.values(mask).some(m => marksAnything(m, depth + 1));
}

/** Whether a mask with marks can be followed into the value, key by key. */
function matchesShape(value, masks) {
  return !isSet(value)
    || (isObject(value) && masks.every(m => !isObject(m) || Array.isArray(m) === Array.isArray(value)));
}

/**
 * Returns `[before, after]` with the marked values hidden. The input stays as it is.
 *
 * A mark on one side hides both: when only the mark changes, the value on the
 * other side is still the secret.
 */
export function hideSensitiveValues(before, after, beforeMask, afterMask, depth = 0) {
  const masks = [beforeMask, afterMask];
  if (!masks.some(mask => marksAnything(mask, depth))) return [before, after];

  if (masks.includes(true) || depth >= MAX_DEPTH || !matchesShape(before, masks) || !matchesShape(after, masks)) {
    const changed = isSet(before) && isSet(after) && JSON.stringify(before) !== JSON.stringify(after);
    return [
      isSet(before) ? SENSITIVE_VALUE : before,
      isSet(after) ? (changed ? SENSITIVE_VALUE_CHANGED : SENSITIVE_VALUE) : after
    ];
  }

  const copy = value => (Array.isArray(value) ? [...value] : isObject(value) ? { ...value } : value);
  const result = [copy(before), copy(after)];
  const keys = new Set(masks.filter(isObject).flatMap(Object.keys));
  keys.forEach(key => {
    const hidden = hideSensitiveValues(
      child(before, key), child(after, key), child(beforeMask, key), child(afterMask, key), depth + 1);
    result.forEach((side, i) => {
      if (isObject(side) && Object.hasOwn(side, key)) side[key] = hidden[i];
    });
  });
  return result;
}

/** A mask of `true` for the whole resource still has to leave an object of attributes. */
function hideAttributes(before, after, beforeMask, afterMask) {
  const perAttribute = mask => (mask === true
    ? Object.fromEntries([before, after].filter(isObject).flatMap(Object.keys).map(key => [key, true]))
    : mask);
  return hideSensitiveValues(before, after, perAttribute(beforeMask), perAttribute(afterMask));
}

/** The `change` of a `resource_changes` entry, with its sensitive values hidden. */
export function hideInChange(change) {
  if (!isObject(change)) return change;
  const [before, after] = hideAttributes(change.before, change.after, change.before_sensitive, change.after_sensitive);
  return { ...change, before, after };
}

/** The `values` of a resource in a state, with the sensitive ones hidden. */
export function hideInState(resource) {
  if (!isObject(resource)) return resource;
  const [, values] = hideAttributes(undefined, resource.values, undefined, resource.sensitive_values);
  return { ...resource, values };
}

const mapArray = (value, fn) => (Array.isArray(value) ? value.map(fn) : value);
const mapObject = (value, fn) => (isObject(value)
  ? Object.fromEntries(Object.entries(value).map(([key, v]) => [key, fn(v)]))
  : value);

const stateModule = module => (isObject(module)
  ? {
    ...module,
    resources: mapArray(module.resources, hideInState),
    child_modules: mapArray(module.child_modules, stateModule)
  }
  : module);

/** State outputs are left out: they hold values and the diagram does not use them. */
const stateValues = state => (isObject(state) ? { root_module: stateModule(state.root_module) } : state);

/** Literal values in the configuration carry no mask, even when the attribute is sensitive. */
function withoutLiterals(expression) {
  if (Array.isArray(expression)) return expression.map(withoutLiterals);
  if (!isObject(expression)) return expression;
  const { constant_value: _, ...rest } = expression;
  return mapObject(rest, withoutLiterals);
}

const configurationModule = module => (isObject(module)
  ? {
    resources: mapArray(module.resources, resource => (isObject(resource)
      ? { address: resource.address, expressions: withoutLiterals(resource.expressions) }
      : resource)),
    outputs: mapObject(module.outputs, output => (isObject(output)
      ? { expression: withoutLiterals(output.expression) }
      : output)),
    module_calls: mapObject(module.module_calls, call => (isObject(call)
      ? { expressions: withoutLiterals(call.expressions), module: configurationModule(call.module) }
      : call))
  }
  : module);

function changeForViewer(change) {
  if (!isObject(change)) return change;
  const { actions, before, after, after_unknown, before_sensitive, after_sensitive } = hideInChange(change);
  return { actions, before, after, after_unknown, before_sensitive, after_sensitive };
}

/**
 * The part of a plan that `parseTerraformPlan` reads, without sensitive values.
 *
 * It lists what to keep. The rest of a plan has more copies of the same secrets,
 * for example in `variables`, outputs, provider settings and generated configuration.
 */
export function planForViewer(plan) {
  if (!isObject(plan)) return plan;
  return {
    format_version: plan.format_version,
    terraform_version: plan.terraform_version,
    errored: plan.errored,
    complete: plan.complete,
    resource_changes: mapArray(plan.resource_changes, rc => (isObject(rc) ? { ...rc, change: changeForViewer(rc.change) } : rc)),
    planned_values: stateValues(plan.planned_values),
    prior_state: isObject(plan.prior_state) ? { values: stateValues(plan.prior_state.values) } : undefined,
    values: stateValues(plan.values),
    configuration: isObject(plan.configuration)
      ? { root_module: configurationModule(plan.configuration.root_module) }
      : undefined
  };
}
