/**
 * Template lint: checks a widget definition (template, fonts, data schema)
 * against what the template engine renders and what Chrome 38 / old WebOS
 * players support. See agents/systems/WIDGET-TEMPLATE-LINT.md.
 *
 * Mirror of `Castmill.Widgets.TemplateLint` (Elixir). Both read the rule
 * table in `rules.json` and must give the same report for
 * `tests/fixtures/template-lint-cases.json`, so keep the traversal order
 * (sorted keys, children by index) and the per-node rule order identical.
 *
 * Exported as `@castmill/player/lint`, never from the main entry, so devices
 * do not bundle it.
 */
import { FmtSegment, parseFmt } from '../format/fmt';
import rulesTable from './rules.json';

export type LintSeverity = 'error' | 'warning';

export interface LintFinding {
  severity: LintSeverity;
  rule: string;
  /** JSON pointer into the widget, e.g. `/template/components/0/style/gap`. */
  path: string;
  node_name: string | null;
  /** `templateLint.<rule>`, for localized messages. */
  message_key: string;
  params: Record<string, unknown>;
}

export interface LintableWidget {
  template?: unknown;
  fonts?: unknown;
  data_schema?: unknown;
  [key: string]: unknown;
}

export interface LintOptions {
  /** Sample data; its keys count as bound data keys. */
  data?: unknown;
}

interface ComponentSpec {
  keys?: string[];
  children?: 'components' | 'component';
  opts?: string[];
  requiresOpts?: boolean;
  styles?: boolean;
  animations?: boolean;
  video?: boolean;
  list?: boolean;
  /**
   * Opts whose array entries hold style objects (layout containers' `style`
   * and `rect`): each entry key maps to true (every property renders) or the
   * properties the player renders (a rect's sides).
   */
  optStyles?: Record<string, Record<string, true | string[]>>;
  /**
   * Opts the player resolves as an array (`resolveArrayOption`), mapped to
   * the only fields of their object entries it resolves (a layout
   * container's playlist, rect and style).
   */
  optItems?: Record<string, string[]>;
  /**
   * Opts whose literal arrays the player passes to the children as data
   * without resolving them (list items), so they hold no bindings.
   */
  dataOpts?: string[];
  /** The JSON type the player requires of each literal opt (`typeof`). */
  optTypes?: Record<string, string>;
  /**
   * Opts the player never reads when any of the listed opts is set (not
   * null): a layout's `containers` once it has `zones`.
   */
  optShadows?: Record<string, string[]>;
  /**
   * Opts whose entries' style (the key) another entry key (`by`, a layout
   * container's rect) overrides, when it is an object, with its `always`
   * properties and its rendered properties that hold a literal but null.
   */
  optOverrides?: Record<
    string,
    Record<string, { by: string; always: string[] }>
  >;
  /**
   * Node keys (`keyEntries`) and opts (`optEntries`) the player does not
   * resolve as a whole, only the listed entries inside them (a text's
   * `editable`, its `autofit`), so only those hold bindings.
   */
  keyEntries?: Record<string, string[]>;
  optEntries?: Record<string, string[]>;
  scroller?: boolean;
  deprecated?: string;
}

interface CssRule {
  properties?: string[];
  /** A value pattern with `properties` only applies to those properties. */
  values?: { name: string; pattern: string; properties?: string[] }[];
  fontScaleOnly?: boolean;
}

interface RuleTable {
  nodeKeys: string[];
  rootKeys: string[];
  components: Record<string, ComponentSpec>;
  css: Record<string, CssRule>;
  genericFontFamilies: string[];
  animationProperties: string[];
  /** The keys every plain object has (`Object.prototype`): `Model.get` reads them. */
  inheritedKeys: string[];
  limits: {
    templateBytes: number;
    /** Nesting levels (objects and arrays) a template may have to be checked. */
    templateDepth: number;
    cssCandidates: number;
    renderedBytes: number;
    renderingCost: number;
    cssWindow: number;
    videoDecoders: number;
    /** Whole numbers below this print alike in both implementations. */
    exactNumbers: number;
    /** Ops a widget draft write applies at most in one batch. */
    opsPerBatch: number;
    /**
     * Template nodes a batch scans at most: the template's node count each
     * time an op that adds, moves or removes nodes makes the implementation
     * rescan it.
     */
    nodeScansPerBatch: number;
  };
  /** The page size of an activeOnly list whose pageSize is unset. */
  activePageSize: number;
  opaque: string;
  /** The date formatter's field tokens, longest first (`formatDate`). */
  dateTokens: string[];
  cssBreak: string;
  cssTokens: string;
  rules: Record<
    string,
    { severity: LintSeverity; category: string; message: string }
  >;
}

/** The shared rule table. */
export const TEMPLATE_LINT_RULES = rulesTable as unknown as RuleTable;

const RULES = TEMPLATE_LINT_RULES;
const ANIMATION_PROPERTIES = new Set(RULES.animationProperties);

// A css property name ending in `*` matches every property with that prefix.
// The player sets each style key as a property name (`setProperty`), ASCII
// case-insensitive and never tokenized, so a key with a comment or any other
// character no property name has is no property.
const matchesProperty = (names: string[], prop: string) => {
  const name = lowerAscii(prop);
  return names.some((each) =>
    each.charAt(each.length - 1) === '*'
      ? name.indexOf(each.slice(0, -1)) === 0 &&
        /^[a-z0-9-]*$/.test(name.slice(each.length - 1))
      : each === name
  );
};

const CSS_RULES = Object.keys(RULES.css)
  .sort()
  .map((id) => {
    const rule = RULES.css[id];
    return {
      id,
      properties: rule.properties || [],
      values: (rule.values || []).map(({ name, pattern, properties }) => ({
        name,
        regex: new RegExp(pattern),
        only: properties,
      })),
      fontScaleOnly: rule.fontScaleOnly === true,
    };
  });

type Json = any;
type DataKey = [string, string];

interface Ctx {
  conditioned: boolean;
  /**
   * The rule a video here breaks, if an ancestor mounts more videos than the
   * decoders: `video-in-list` under a list or scroller, else `too-many-videos`.
   */
  videoRule: string | null;
  /** The videos this node mounts, with its children's counts. */
  videos: VideoCounts;
  fontScale: boolean;
  root: boolean;
}

interface Acc {
  findings: LintFinding[];
  keys: DataKey[];
}

const isObject = (value: unknown): value is Record<string, Json> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const has = (object: Record<string, Json>, key: string) =>
  Object.prototype.hasOwnProperty.call(object, key);

const sortedKeys = (object: Record<string, Json>) => Object.keys(object).sort();

/** The entries of `object` under `keys` that it has. */
const pick = (object: Record<string, Json>, keys: string[]) => {
  const picked: Record<string, Json> = {};
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(object, key))
      picked[key] = object[key];
  }
  return picked;
};

const join = (path: string, ...segments: (string | number)[]) =>
  segments.reduce<string>(
    (acc, segment) =>
      `${acc}/${
        typeof segment === 'number'
          ? segment
          : segment.replace(/~/g, '~0').replace(/\//g, '~1')
      }`,
    path
  );

const finding = (
  rule: string,
  path: string,
  node: Json,
  params: Record<string, unknown> = {}
): LintFinding => ({
  severity: RULES.rules[rule].severity,
  rule,
  path,
  node_name: isObject(node) && typeof node.name === 'string' ? node.name : null,
  message_key: `templateLint.${rule}`,
  params,
});

/**
 * Lints a widget definition. Returns errors (rendering breaks) and warnings
 * (rendering degrades or something is ignored).
 */
export const lintTemplate = (
  widget: LintableWidget,
  options: LintOptions = {}
): LintFinding[] => {
  const template = widget.template;
  const acc: Acc = { findings: [], keys: [] };
  renderBudget = outcomeBudget = RULES.limits.renderedBytes;
  tooComplex = false;
  boundCss = new Set();
  listed = new Map();
  charged = 0;
  const { bytes, depth } = jsonStats(template === undefined ? null : template);

  // The checks recurse once per level: a deeper template is not checked.
  if (depth > RULES.limits.templateDepth) {
    acc.findings.push(
      finding('template-depth', '/template', null, {
        depth,
        limit: RULES.limits.templateDepth,
      })
    );
  } else if (isObject(template)) {
    walk(template, '/template', acc, {
      conditioned: false,
      videoRule: null,
      videos: videoCounts(template),
      fontScale: template.fontScale === true,
      root: true,
    });
    // An overflowing list is the cause to fix first: report it alone.
    if (acc.findings.some((found) => found.rule === 'video-in-list'))
      acc.findings = acc.findings.filter(
        (found) => found.rule !== 'too-many-videos'
      );
    // Past the render budget the css checks of bindings and of style maps read
    // from list elements are incomplete: only their findings give way.
    // Property names and binding-free values elsewhere are checked in full.
    if (tooComplex) {
      const limit = RULES.limits.renderedBytes;
      acc.findings = [
        finding('bindings-too-complex', '/template', null, { limit }),
        ...acc.findings.filter((found) => !boundCss.has(found)),
      ];
    }
  } else {
    acc.findings.push(
      finding('unknown-type', '/template', null, { type: null })
    );
  }

  return [
    ...acc.findings,
    ...unboundDataKeys(acc.keys, widget.data_schema, options.data),
    ...templateSize(bytes),
    ...fonts(widget.fonts),
  ];
};

/** An English description of a finding: `path: message`. */
export const describeLintFinding = ({ rule, path, params }: LintFinding) =>
  `${path}: ${RULES.rules[rule].message.replace(/\{(\w+)\}/g, (whole, name) =>
    has(params, name) ? paramText(params[name]) : whole
  )}`;

// Params echo template values, which can be any JSON (e.g. an object as `type`).
const paramText = (value: unknown) =>
  value !== null && typeof value === 'object'
    ? JSON.stringify(value)
    : String(value);

// --- nodes ---------------------------------------------------------------------

const walk = (node: Record<string, Json>, path: string, acc: Acc, ctx: Ctx) => {
  const type = node.type;
  const spec =
    typeof type === 'string' && has(RULES.components, type)
      ? RULES.components[type]
      : undefined;

  if (!spec) {
    acc.findings.push(
      finding('unknown-type', path, node, {
        type: type === undefined ? null : type,
      })
    );
    return;
  }

  if (spec.deprecated) {
    acc.findings.push(
      finding('deprecated-type', path, node, {
        type,
        replacement: spec.deprecated,
      })
    );
    lintNode(node, type, RULES.components[spec.deprecated], path, acc, ctx);
  } else {
    lintNode(node, type, spec, path, acc, ctx);
  }
};

const lintNode = (
  node: Record<string, Json>,
  type: string,
  spec: ComponentSpec,
  path: string,
  acc: Acc,
  ctx: Ctx
) => {
  unknownKeys(node, type, spec, path, acc, ctx);
  opts(node, type, spec, path, acc);
  styles(node, type, spec, path, acc);
  filters(node, spec, path, acc);
  css(node, spec, path, acc, ctx);
  bindings(node, spec, path, acc);
  animations(node, type, spec, path, acc, ctx);
  video(node, spec, path, acc, ctx);
  children(node, type, spec, path, acc, ctx);
};

const unknownKeys = (
  node: Record<string, Json>,
  type: string,
  spec: ComponentSpec,
  path: string,
  acc: Acc,
  ctx: Ctx
) => {
  const allowed = [
    ...RULES.nodeKeys,
    ...(spec.keys || []),
    ...(ctx.root ? RULES.rootKeys : []),
  ];
  for (const key of sortedKeys(node)) {
    if (allowed.indexOf(key) < 0) {
      acc.findings.push(
        finding('unknown-key', join(path, key), node, { key, type })
      );
    }
  }
};

/** Whether the player never reads `opt` of `options` (`optShadows`). */
const shadowedOpt = (spec: ComponentSpec, options: Json, opt: string) => {
  const shadows = spec.optShadows || {};
  return (
    isObject(options) &&
    has(shadows, opt) &&
    shadows[opt].some((by) => has(options, by) && options[by] !== null)
  );
};

const opts = (
  node: Record<string, Json>,
  type: string,
  spec: ComponentSpec,
  path: string,
  acc: Acc
) => {
  const options = node.opts;
  if (!isObject(options)) {
    if (spec.requiresOpts) {
      acc.findings.push(
        finding('missing-opts', join(path, 'opts'), node, { type })
      );
    }
    return;
  }
  for (const key of sortedKeys(options)) {
    if ((spec.opts || []).indexOf(key) < 0) {
      acc.findings.push(
        finding('unknown-opt', join(path, 'opts', key), node, {
          opt: key,
          type,
        })
      );
    }
  }
  const types = spec.optTypes || {};
  for (const opt of sortedKeys(types)) {
    if (!has(options, opt) || shadowedOpt(spec, options, opt)) continue;
    for (const at of optTypeErrors(options[opt], types[opt])) {
      acc.findings.push(
        finding('opt-type', join(path, 'opts', opt, ...at), node, {
          opt,
          type,
          expected: types[opt],
        })
      );
    }
  }
  if (
    type === 'text' &&
    isObject(options.autofit) &&
    has(options.autofit, 'minSize')
  ) {
    acc.findings.push(
      finding(
        'autofit-min-size',
        join(path, 'opts', 'autofit', 'minSize'),
        node
      )
    );
  }
};

// JavaScript's `typeof` of a decoded JSON value, with arrays as "array".
const jsonType = (value: Json) =>
  Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;

// `array of <type>s` also requires each literal entry to be a <type>.
const ARRAY_OF = /^array of (.+)s$/;

// The paths (relative to the opt) where a literal opt is not what the player
// reads as `expected`: [[]] for the opt itself, [[i]] for its entry i. Unset
// or a binding always passes; the entries of a literal array do not resolve
// bindings, so each must be the entry type itself.
const optTypeErrors = (value: Json, expected: string): number[][] => {
  const entry = ARRAY_OF.exec(expected);
  if (value === null || (isObject(value) && bindingKind(value) !== undefined)) {
    return [];
  }
  if (jsonType(value) !== (entry ? 'array' : expected)) return [[]];
  const at: number[][] = [];
  if (entry && Array.isArray(value)) {
    value.forEach((item, i) => {
      if (jsonType(item) !== entry[1]) at.push([i]);
    });
  }
  return at;
};

const validStylesEntry = (entry: Json) =>
  isObject(entry) &&
  isObject(entry.style) &&
  (!has(entry, 'filter') || isObject(entry.filter));

const styles = (
  node: Record<string, Json>,
  type: string,
  spec: ComponentSpec,
  path: string,
  acc: Acc
) => {
  if (!has(node, '$styles')) return;
  if (spec.styles !== true) {
    acc.findings.push(
      finding('styles-ignored', join(path, '$styles'), node, { type })
    );
  } else if (Array.isArray(node.$styles)) {
    node.$styles.forEach((entry: Json, i: number) => {
      if (!validStylesEntry(entry)) {
        acc.findings.push(
          finding('styles-shape', join(path, '$styles', i), node)
        );
      }
    });
  } else {
    acc.findings.push(finding('styles-shape', join(path, '$styles'), node));
  }
};

const stylesEntries = (node: Record<string, Json>, spec: ComponentSpec) =>
  spec.styles === true && Array.isArray(node.$styles)
    ? (node.$styles as Json[])
        .map((entry, i) => [entry, i] as [Json, number])
        .filter(([entry]) => validStylesEntry(entry))
    : [];

const filterMaps = (
  node: Record<string, Json>,
  spec: ComponentSpec,
  path: string
) => [
  ...(isObject(node.filter)
    ? [[join(path, 'filter'), node.filter] as [string, Json]]
    : []),
  ...stylesEntries(node, spec)
    .filter(([entry]) => isObject(entry.filter))
    .map(
      ([entry, i]) =>
        [join(path, '$styles', i, 'filter'), entry.filter] as [string, Json]
    ),
];

const isScalar = (value: Json) =>
  value === null || ['string', 'number', 'boolean'].indexOf(typeof value) >= 0;

const filters = (
  node: Record<string, Json>,
  spec: ComponentSpec,
  path: string,
  acc: Acc
) => {
  for (const [filterPath, filter] of filterMaps(node, spec, path)) {
    for (const key of sortedKeys(filter)) {
      dataKey(acc, key, join(filterPath, key));
      if (!isScalar(filter[key])) {
        acc.findings.push(
          finding('filter-value', join(filterPath, key), node, { key })
        );
      }
    }
  }
};

const styleMaps = (
  node: Record<string, Json>,
  spec: ComponentSpec,
  path: string
) => [
  ...(isObject(node.style)
    ? [[join(path, 'style'), node.style] as [string, Json]]
    : []),
  ...stylesEntries(node, spec).map(
    ([entry, i]) =>
      [join(path, '$styles', i, 'style'), entry.style] as [string, Json]
  ),
];

type Reached = [Json, string, boolean][];

/**
 * An outcome only known on the player: data, or what a binding resolves to
 * besides its literals (such as `undefined`), which may be empty and which a
 * `$` key may fail to read.
 */
const UNKNOWN: Json = {};

/**
 * An outcome only known on the player that is never empty: what a switch
 * with a `default` picks by a label every object inherits (`in` reads
 * `Object.prototype`).
 */
const INHERITED: Json = {};

/** Whether an outcome is only known on the player. */
const isUnknown = (v: Json) => v === UNKNOWN || v === INHERITED;

/**
 * The literals a value can resolve to (`resolveOption`), with their paths;
 * see `outcomes`.
 */
const reachableLiterals = (
  value: Json,
  path: string,
  walked: boolean,
  elements?: Reached
): Reached =>
  outcomes(value, path, walked, elements).filter(([v]) => !isUnknown(v));

/**
 * What a value can resolve to (`resolveOption`), with their paths: the value
 * itself unless it is a binding, else what its switch cases, cond branches
 * and reachable first entries (`resolvedChildren`) can resolve to, and what a
 * key binding reads (`elementReads`), plus UNKNOWN for anything else (see
 * `beyondChildren`; a list, concat or fmt builds an array or a string, so it
 * reaches no literal object). `walked`: `binding` checks the bindings in the
 * value as non-data; a key's `default` it never walks. `elements`: what a list
 * `item` resolves against, undefined when the list elements are data (or
 * outside an item).
 */
const outcomes = (
  value: Json,
  path: string,
  walked: boolean,
  elements?: Reached
): Reached => {
  const kind = isObject(value) ? bindingKind(value) : undefined;
  if (kind === undefined) return reach([[value, path, walked]]);
  if (kind === 'key') return reach(elementReads(value, path, elements));
  if (kind === 'list') return reach([[UNKNOWN, path, walked]]);
  const id = (walked ? '1' : '0') + path;
  const memo = elements ? undefined : listed.get(value);
  const known = memo && memo.get(id);
  if (known) return known;
  const children = resolvedChildren(value, path, walked, elements);
  const beyond = beyondChildren(value, kind, children);
  const found: Reached = beyond ? [[beyond, path, walked]] : [];
  // Each sentinel is listed once, so nested switches, conds and firsts do not
  // pile up one per level.
  const sentinels: Json[] = beyond ? [beyond] : [];
  for (const [, , child] of children)
    for (const outcome of child) {
      if (isUnknown(outcome[0])) {
        if (sentinels.indexOf(outcome[0]) >= 0) continue;
        sentinels.push(outcome[0]);
      }
      found.push(outcome);
    }
  reach(found);
  if (!elements) {
    const byPath = memo || new Map<string, Reached>();
    byPath.set(id, found);
    if (!memo) listed.set(value, byPath);
  }
  return found;
};

// What `outcomes` listed for each binding outside list items, by `walked`
// and path, so `reachableEntries` and `resolvedChildren` list each nested
// binding once however deep it is. Callers never change a listing.
let listed = new Map<Json, Map<string, Reached>>();

/**
 * What a binding may resolve to besides what its children resolve to, if
 * anything: `undefined` (UNKNOWN) from a `first` only when its last reached
 * entry may be empty, from a switch without a `default` case and from a cond
 * without both `then` and `else`; else (INHERITED) a value a switch with a
 * `default` reads by an inherited label; anything (UNKNOWN) from other kinds.
 */
const beyondChildren = (
  value: Record<string, Json>,
  kind: string,
  children: [string, Json, Reached][]
): Json | undefined => {
  const spec = value[kind];
  if (kind === 'first')
    return children.length === 0 || mayBeEmpty(children[children.length - 1][2])
      ? UNKNOWN
      : undefined;
  if (kind === 'switch')
    return isObject(spec) && isObject(spec.cases) && has(spec.cases, 'default')
      ? INHERITED
      : UNKNOWN;
  if (kind === 'cond')
    return isObject(spec) && has(spec, 'then') && has(spec, 'else')
      ? undefined
      : UNKNOWN;
  return UNKNOWN;
};

// Listing outcomes costs one unit of a budget of `limits.renderedBytes` per
// lint for each outcome a value lists and each value a key step reads, so
// their work is bounded however often switch cases, cond branches or first
// entries read the same list elements. Past it no opt item entry is listed
// (`optItemEntries`) reads list elements and the template is
// `bindings-too-complex`.
let outcomeBudget = 0;

const reach = <T>(found: T[]) => {
  charged += found.length;
  outcomeBudget -= found.length;
  if (outcomeBudget < 0) throw TOO_COMPLEX;
  return found;
};

/**
 * The children a binding resolves to as they are (`childBindings`), with
 * their paths and what each can resolve to (`outcomes`); of a `first`, only
 * the entries up to one that cannot be empty, as `resolveFirstBinding` never
 * reads past it. Each child's outcomes are enumerated once and also tell
 * whether it can be empty, so nested bindings cost work linear in their size.
 */
const resolvedChildren = (
  value: Record<string, Json>,
  path: string,
  walked: boolean,
  elements?: Reached
) => {
  const first = bindingKind(value) === 'first';
  const children: [string, Json, Reached][] = [];
  for (const [segments, child, resolved] of childBindings(value)) {
    if (!resolved) continue;
    const at = join(path, ...segments);
    const found = outcomes(child, at, walked, elements);
    children.push([at, child, found]);
    if (first && !mayBeEmpty(found)) break;
  }
  return children;
};

/** Whether any of a value's outcomes is empty (`isEmptyValue`). */
const mayBeEmpty = (found: Reached) =>
  found.some(
    ([v]) =>
      v === UNKNOWN ||
      v === null ||
      v === '' ||
      (Array.isArray(v) && v.length === 0)
  );

/**
 * What a key binding resolves to (`resolveBinding`): when its key reads data,
 * UNKNOWN and its `default`; else (a `$` key in a list item) what it reads
 * from each list element (`resolveKey`, `Model.get`), and its `default` (or
 * UNKNOWN without one) when a read can fail: a missing key, or a step into
 * an UNKNOWN element. An inherited key reads a function, so it never fails
 * at the last step. A step only known on the player (an array index or
 * slice, a `__proto__` key) may read anything nested in the value.
 */
const elementReads = (
  binding: Record<string, Json>,
  path: string,
  elements: Reached | undefined
): Reached => {
  const unknown: Reached = [[UNKNOWN, path, false]];
  const fallback: Reached = has(binding, 'default')
    ? [[binding.default, join(path, 'default'), false]]
    : unknown;
  const key = binding.key;
  if (!elements || !isElementKey(key)) return fallback.concat(unknown);
  const steps = key === '$' ? [] : key.slice(2).split('.');
  let found = elements;
  let fails = false;
  steps.forEach((step, i) => {
    reach(found);
    const next: Reached = [];
    // The paths this step already listed, so each nested literal is
    // enumerated once per step however many of `found` it is nested in.
    const seen: Record<string, boolean> = {};
    for (const [value, at, walked] of found) {
      const known =
        !isUnknown(value) &&
        isObject(value) &&
        step.indexOf('[') < 0 &&
        step !== PROTO &&
        !has(value, PROTO);
      if (known && has(value, step))
        append(next, outcomes(value[step], join(at, step), walked));
      else if (known && RULES.inheritedKeys.indexOf(step) >= 0) {
        if (i < steps.length - 1) next.push([UNKNOWN, at, walked]);
      } else {
        fails = true;
        if (!known && !isUnknown(value))
          nestedLiterals(value, at, walked, next, seen);
        if (!known) next.push([UNKNOWN, at, walked]);
      }
    }
    found = next;
  });
  if (found.some(([v]) => v === UNKNOWN)) fails = true;
  return fails ? found.concat(fallback) : found;
};

/**
 * Adds the literals a value and everything nested in it can resolve to to
 * `found`, skipping the paths in `seen`, so each is enumerated once.
 */
const nestedLiterals = (
  value: Json,
  path: string,
  walked: boolean,
  found: Reached,
  seen: Record<string, boolean>
) => {
  for (const [literal, at, w] of reachableLiterals(value, path, walked)) {
    const id = `${w ? 1 : 0}${at}`;
    if (has(seen, id)) continue;
    seen[id] = true;
    found.push([literal, at, w]);
    if (Array.isArray(literal))
      literal.forEach((child: Json, i: number) =>
        nestedLiterals(child, join(at, i), w, found, seen)
      );
    else if (isObject(literal))
      for (const k of sortedKeys(literal))
        nestedLiterals(literal[k], join(at, k), w, found, seen);
  }
};

/**
 * The entries of every array a value can resolve to, with their paths and
 * whether `binding` already walks them (see `reachableLiterals`): a literal
 * array's, those of the arrays its switch cases, cond branches and reachable
 * first entries can resolve to, a key `default` that is a literal array's,
 * and a list's (without a string `join`): each literal its `item` can resolve
 * to against the list's elements, else each literal its `items` can
 * (`resolveDeep`; `binding` walks list items as non-data). Without
 * `readElements`, an `item` resolves as if the elements were data: work
 * linear in the value, and still every entry `binding` does not walk (those
 * read from elements it walks as list items).
 */
const reachableEntries = (
  value: Json,
  path: string,
  readElements = true
): Reached => {
  const kind = isObject(value) ? bindingKind(value) : undefined;
  if (kind === undefined) return literalEntries(value, path);
  // `resolveBinding` returns the default as is: a binding there never resolves.
  if (kind === 'key')
    return literalEntries(value.default, join(path, 'default'));
  if (kind === 'list') {
    const list = value.list;
    if (typeof list.join === 'string') return [];
    // `resolveListBinding`: literal items, else the data its key reads.
    let elements: Reached | undefined = [];
    if (Array.isArray(list.items))
      list.items.forEach((entry: Json, i: number) =>
        append(elements!, outcomes(entry, join(path, 'list', 'items', i), true))
      );
    else if (typeof list.key === 'string') elements = undefined;
    if (!has(list, 'item'))
      return (elements || []).filter(([v]) => !isUnknown(v));
    return reachableLiterals(
      list.item,
      join(path, 'list', 'item'),
      false,
      readElements ? elements : undefined
    );
  }
  const found: Reached = [];
  for (const [at, child] of resolvedChildren(value, path, false))
    append(found, reachableEntries(child, at, readElements));
  return found;
};

/** The entries of a literal array, with their paths; none of anything else. */
const literalEntries = (value: Json, path: string): Reached =>
  Array.isArray(value)
    ? value.map((entry: Json, i: number) => [entry, join(path, i), false])
    : [];

/**
 * The object entries of every array an `optItems` opt can resolve to, with
 * their paths and whether `binding` already walks them: the player resolves
 * only their listed fields.
 */
const optItemEntries = (
  node: Record<string, Json>,
  spec: ComponentSpec,
  opt: string,
  path: string
) => {
  const entries: [Record<string, Json>, string, boolean][] = [];
  if (
    !isObject(node.opts) ||
    !has(node.opts, opt) ||
    shadowedOpt(spec, node.opts, opt)
  )
    return entries;
  const optPath = join(path, 'opts', opt);
  const seen: Record<string, boolean> = {};
  let reached: Reached;
  try {
    reached = reachableEntries(node.opts[opt], optPath);
  } catch (error) {
    if (error !== TOO_COMPLEX) throw error;
    // Past the outcome budget the entries are listed without reading list
    // elements, so the walk still checks every entry's fields.
    tooComplex = true;
    reached = unreadEntries(node.opts[opt], optPath);
  }
  for (const [entry, at, walked] of reached)
    if (isObject(entry) && !has(seen, at)) {
      seen[at] = true;
      entries.push([entry, at, walked]);
    }
  return entries;
};

/**
 * `reachableEntries` without reading list elements, unbudgeted as that work is
 * linear: the entries listed whatever the outcome budget.
 */
const unreadEntries = (value: Json, path: string) => {
  const left = outcomeBudget;
  outcomeBudget = Infinity;
  try {
    return reachableEntries(value, path, false);
  } finally {
    outcomeBudget = left;
  }
};

/**
 * The style maps of the entries of `optStyles` opts (layout containers), and
 * whether their entry is read from list elements, so only listed within the
 * outcome budget.
 */
const optStyleMaps = (
  node: Record<string, Json>,
  spec: ComponentSpec,
  path: string
) => {
  const maps: [string, Json, boolean][] = [];
  const optStyles = spec.optStyles || {};
  for (const opt of sortedKeys(optStyles)) {
    const overrides = (spec.optOverrides || {})[opt] || {};
    const entries = optItemEntries(node, spec, opt, path);
    const unread = new Set(
      entries.length === 0
        ? []
        : unreadEntries(node.opts[opt], join(path, 'opts', opt)).map(
            ([, at]) => at
          )
    );
    for (const [entry, at] of entries)
      for (const key of sortedKeys(optStyles[opt])) {
        const style = entry[key];
        if (!isObject(style)) continue;
        const over = overridden(entry, optStyles[opt], overrides[key]);
        maps.push([
          join(at, key),
          pick(
            renderedStyle(style, optStyles[opt][key]),
            Object.keys(style).filter((p) => !over.has(lowerAscii(p)))
          ),
          !unread.has(at),
        ]);
      }
  }
  return maps;
};

const renderedStyle = (
  style: Record<string, Json>,
  rendered: true | string[]
) => (rendered === true ? style : pick(style, rendered));

/**
 * The properties an entry's style never renders, as another of its keys sets
 * them after it (`optOverrides`; a container's rect, `rectToStyle`).
 */
const overridden = (
  entry: Record<string, Json>,
  optStyles: Record<string, true | string[]>,
  override: { by: string; always: string[] } | undefined
) => {
  const over = new Set<string>();
  const by = override && entry[override.by];
  if (!override || !isObject(by)) return over;
  override.always.forEach((prop) => over.add(prop));
  const sides = renderedStyle(by, optStyles[override.by] || true);
  for (const prop of Object.keys(sides)) {
    const value = sides[prop];
    if (value !== null && !(isObject(value) && bindingKind(value)))
      over.add(lowerAscii(prop));
  }
  return over;
};

/** A value only known on the player: css patterns never read it as a token. */
const OPAQUE = RULES.opaque;

const unique = <T>(items: T[]) => Array.from(new Set(items));

/**
 * Adds `items` to the end of `to` in place: work linear in `items`, unlike
 * `concat` (which copies `to`) or spreading into `push` (which overflows the
 * stack for large arrays).
 */
const append = <T>(to: T[], items: T[]) => {
  for (const item of items) to.push(item);
  return to;
};

/** A non-binding object prints as this (`String({})`). */
const OBJECT = '[object Object]';

/**
 * What a rendering knows. `cases`: the case each switch key that several
 * switches read takes, so they pick the same case (a label, or null: no label
 * matches, so `default`). `keys`: whether each key that several key bindings
 * or fmt placeholders read is missing, empty or has a value, so they agree.
 * `element`: in a list item, the element its `$` keys read, either a literal
 * (its JSON, and the assignment its own bindings resolve in) or one only known
 * on the player (with every text of the literal it may come from). Keys are
 * template text, so these are Maps (never `{}`, whose inherited `constructor`
 * or `__proto__` would read as entries). `top`: the value is the whole style
 * value, with no text around it.
 */
type KeyState = 'missing' | 'empty' | 'value';
type Element = { value: Json; outer: Assignment } | { texts: string[] };
interface Assignment {
  cases: Map<string, string | null>;
  keys: Map<string, KeyState>;
  element?: Element;
  top: boolean;
}

/** A part of a larger text. */
const inner = (at: Assignment): Assignment => ({ ...at, top: false });

/**
 * What a non-empty array that prints "" renders (`[""]`, `[null]`, `[[]]`):
 * `resolveListBinding` keeps it as a result, so its separator shows.
 */
const KEPT = '\ufdd1';

const KEY_STATES: KeyState[] = ['missing', 'empty', 'value'];

// Rendering stops when it would build more text than `limits.renderedBytes`
// (each rendering also costs `limits.renderingCost` bytes, and one per text it
// returns); from then on every value renders OPAQUE (`texts`).
const TOO_COMPLEX = new Error('too complex');
let renderBudget = 0;
let tooComplex = false;
// The css findings rendered from bindings or found in style maps read from list
// elements, which give way past the render budget.
let boundCss = new Set<LintFinding>();
// Every byte charged to a render budget by the last `lintTemplate` call.
let charged = 0;

/** @internal The render work of the last `lintTemplate` call, for tests. */
export const lastLintWork = () => charged;

const spend = (text: string, extra: number) => {
  const cost = utf8Length(text) + extra;
  charged += cost;
  renderBudget -= cost;
  if (renderBudget < 0) throw TOO_COMPLEX;
  return text;
};

const union = (values: Json[], at: Assignment) =>
  flatUnique(values.map((value) => renderings(value, at)));

/** Every text of the lists, once, in order. */
const flatUnique = (lists: string[][]) => {
  const all = new Set<string>();
  lists.forEach((texts) => texts.forEach((text) => all.add(text)));
  return Array.from(all);
};

/**
 * Every text that parts render when each renders one of its texts and the
 * results are joined with `separator` (`resolveListBinding`; `concat` and
 * `fmt` join with ""): a "" result is left out (a KEPT one is not), the first
 * `skip` results are dropped and at most `limit` kept. A part that renders
 * nothing renders "". Consecutive parts with one text join once, and a
 * trailing run of identical parts with several texts keeps `skip` +
 * `runParts` of them (longer runs only repeat what a css pattern can read).
 * Each join costs one byte more than the text it builds.
 * Results that all print "" render KEPT. At the `top`, texts `settle`.
 */
const joinings = (
  parts: string[][],
  separator: string,
  top: boolean,
  skip = 0,
  limit = Infinity
) => {
  const final = parts.length ? parts[parts.length - 1] : [];
  const last = new Set(orEmpty(final));
  let run = parts.length;
  while (run > 0 && parts[run - 1] === final) run--;
  while (run > 0) {
    const own = new Set(orEmpty(parts[run - 1]));
    if (own.size !== last.size || Array.from(own).some((t) => !last.has(t)))
      break;
    run--;
  }
  if (last.size > 1)
    parts = parts.slice(0, run + skip + runParts(Array.from(last), separator));
  parts = parts.map((texts) => unique(orEmpty(texts)));
  const result = (text: string) => (text === KEPT ? [''] : text ? [text] : []);
  // Results past skip + limit never show, and a count past skip means one did.
  const cap = skip + (limit === Infinity ? 1 : limit);
  let states = new Map<string, [number, string]>([['0:', [0, '']]]);
  const settled = new Set<string>();
  for (let i = 0; i < parts.length;) {
    const fixed: string[] = [];
    while (i < parts.length && parts[i].length === 1 && parts[i][0] !== '')
      fixed.push(...result(parts[i++][0]));
    const choices = fixed.length ? [fixed] : parts[i++].map(result);
    const next = new Map<string, [number, string]>();
    states.forEach(([count, text]) => {
      // Past skip + limit nothing more shows.
      if (count === skip + limit)
        return next.set(count + ':' + text, [count, text]);
      for (const results of choices) {
        const shown = results.slice(
          Math.max(0, skip - count),
          Math.max(0, skip + limit - count)
        );
        const seen = Math.min(count + results.length, cap);
        const joined = shown.length
          ? (count > skip ? text + separator : '') + shown.join(separator)
          : text;
        spend(shown.length ? joined : '', 1);
        const id = seen + ':' + joined;
        if (!next.has(id)) next.set(id, [seen, joined]);
      }
    });
    states = next;
    if (top) {
      states = new Map();
      next.forEach(([count, text]) => {
        const rest = settle(text, settled);
        states.set(count + ':' + rest, [count, rest]);
      });
    }
  }
  return unique(
    Array.from(states.values(), ([count, text]) =>
      text === '' && count > skip ? KEPT : text
    ).concat(Array.from(settled))
  );
};

const orEmpty = (texts: string[]) => (texts.length ? texts : ['']);

/** KEPT prints "" in a concat and a joined list. */
const printed = (texts: string[]) =>
  unique(texts.map((text) => (text === KEPT ? '' : text)));

/**
 * What a css pattern can still read of a text that is the start of the
 * whole style value: the text up to its last `cssBreak` is final (no match
 * holds one after its first character) unless a quote, a comment or an open
 * url() spans
 * it, so it is kept (in `settled`) and the text goes on from the cssBreak;
 * and the content of an open url( with no quote or ")" is blanked whatever
 * follows, so it stays one character (and a trailing backslash, which
 * escapes what follows). An escaped ")" never closes a url(.
 */
const settle = (text: string, settled: Set<string>) => {
  const open = openUrl(text);
  const content = text.slice(open + 4);
  if (open >= 0 && !/["')]/.test(content) && /[^ \t\n\r\f]/.test(content))
    text =
      text.slice(0, open + 4) +
      'x' +
      (content.match(/\\*$/)![0].length % 2 ? '\\' : '');
  const cut = text.lastIndexOf(RULES.cssBreak);
  const head = text.slice(0, cut);
  if (cut < 1 || /["']|\/\*/.test(head) || openUrl(head) >= 0) return text;
  settled.add(text.slice(0, cut + 1));
  return text.slice(cut);
};

/**
 * Where a url( that `cssTokens` reads as still open at the end of a text
 * starts, or -1: a url( in a comment or a string, or one closed before the
 * end, is not one.
 */
const openUrl = (text: string) => {
  let open = -1;
  lowerAscii(text).replace(CSS_TOKENS, (token, _content, close, at) => {
    open =
      token.charAt(0) === 'u' && !close && at + token.length === text.length
        ? at
        : -1;
    return token;
  });
  return open;
};

const lowerAscii = (text: string) =>
  text.replace(/[A-Z]+/g, (upper) => upper.toLowerCase());

/**
 * How many of a run of parts that render `texts` cover what a css pattern
 * can read: the parts `limits.cssWindow` characters can touch, and one more.
 * No match reads past a `cssBreak` character, so a separator with one keeps
 * each match to one part and its neighbours, unless quotes, comments or url()
 * (blanked before matching) hide it.
 */
const runParts = (texts: string[], separator: string) => {
  const pieces = texts
    .map((text) => separator + (text === KEPT ? '' : text))
    .filter((piece, i) => texts[i] && piece);
  if (!pieces.length) return 0;
  if (
    separator.indexOf(RULES.cssBreak) >= 0 &&
    !pieces.some((piece) => /["']|url\(|\/\*/i.test(piece + separator))
  )
    return 3;
  const shortest = pieces.reduce(
    (min, piece) => Math.min(min, chars(piece)),
    Infinity
  );
  return Math.ceil(RULES.limits.cssWindow / shortest) + 2;
};

// Code points, so both implementations count alike.
const chars = (text: string) =>
  text.length - (text.match(/[\ud800-\udbff][\udc00-\udfff]/g) || []).length;

/**
 * Every switch in a value (its key and case labels), and every key a key
 * binding or fmt placeholder reads. Each value it reads costs a byte of the
 * render budget.
 */
const reads = (
  value: Json,
  found: { cases: [string, string[]][]; keys: string[] } = {
    cases: [],
    keys: [],
  }
) => {
  spend('', 1);
  if (Array.isArray(value)) value.forEach((v) => reads(v, found));
  if (!isObject(value)) return found;
  const sw = value.switch;
  if (isObject(sw) && typeof sw.key === 'string' && isObject(sw.cases))
    found.cases.push([sw.key, sortedKeys(sw.cases)]);
  const kind = bindingKind(value);
  if (kind === 'key' && typeof value.key === 'string')
    found.keys.push(value.key);
  if (kind === 'fmt')
    for (const segment of fmtSegments(value.fmt) || [])
      if ('path' in segment) found.keys.push(segment.path);
  for (const [, child] of childBindings(value)) reads(child, found);
  return found;
};

/**
 * Whether a text or key in a value holds `text` (as its JSON would). Each
 * value it reads costs a byte of the render budget.
 */
const mentions = (value: Json, text: string): boolean => {
  spend('', 1);
  if (typeof value === 'string') return value.indexOf(text) >= 0;
  if (Array.isArray(value))
    return value.reduce((found, v) => mentions(v, text) || found, false);
  if (!isObject(value)) return false;
  return Object.keys(value).reduce(
    (found, key) =>
      mentions(value[key], text) || key.indexOf(text) >= 0 || found,
    false
  );
};

const counts = (keys: string[]) => {
  const found = new Map<string, number>();
  keys.forEach((key) => found.set(key, (found.get(key) || 0) + 1));
  return found;
};

/**
 * The keys several switches in a value read, with the labels of their cases
 * (and null: `default`), and the keys several key bindings or fmt
 * placeholders read, each sorted (`reads`). A list finds them once for all
 * its elements.
 */
interface SharedReads {
  cases: [string, (string | null)[]][];
  keys: string[];
}
const sharedReads = (value: Json): SharedReads => {
  const found = reads(value);
  const labels = new Map<string, Set<string | null>>();
  for (const [key, cases] of found.cases) {
    const all = labels.get(key) || new Set([null]);
    labels.set(key, all);
    for (const label of cases) if (label !== 'default') all.add(label);
  }
  const shared = (keys: string[]) => {
    const read = counts(keys);
    return Array.from(read.keys())
      .sort()
      .filter((key) => read.get(key)! > 1);
  };
  return {
    cases: shared(found.cases.map(([key]) => key)).map((key) => [
      key,
      Array.from(labels.get(key)!),
    ]),
    keys: shared(found.keys),
  };
};

/**
 * Every combination of the cases of the keys several switches read (a label,
 * or none: `default`), then of the states of the keys several key bindings or
 * fmt placeholders read (`sharedReads`). Keys that would make more than
 * `limits.cssCandidates` combinations stay independent (more texts, never
 * fewer). Each key it considers costs a byte of the render budget.
 */
const assignments = (
  shared: SharedReads,
  base: Assignment,
  keep: (key: string, kind: 'case' | 'key') => boolean
) => {
  spend('', shared.cases.length + shared.keys.length);
  let all: Assignment[] = [base];
  const expand = <T>(
    options: T[],
    assign: (at: Assignment, option: T) => Assignment
  ) => {
    if (all.length * options.length <= RULES.limits.cssCandidates)
      all = all.reduce<Assignment[]>(
        (acc, at) => acc.concat(options.map((option) => assign(at, option))),
        []
      );
  };
  for (const [key, labels] of shared.cases)
    if (keep(key, 'case'))
      expand(labels, (at, label) => ({
        ...at,
        cases: new Map(at.cases).set(key, label),
      }));
  for (const key of shared.keys)
    if (keep(key, 'key'))
      expand(KEY_STATES, (at, state) => ({
        ...at,
        keys: new Map(at.keys).set(key, state),
      }));
  return all;
};

/** A list item reads its `$` keys from its element, not the outer context. */
const inList = (at: Assignment, element: Element): Assignment => ({
  cases: outside(at.cases),
  keys: outside(at.keys),
  element,
  top: false,
});

const outside = <T>(map: Map<string, T>) =>
  new Map(Array.from(map).filter(([key]) => !isOwnKey(key)));

// A key a list item reads from its own element.
const isOwnKey = (key: string) => key.charAt(0) === '$';

/**
 * The texts a list item renders for one element: the switches it has on the
 * same element key pick the same case, unless the element's literal already
 * picks their label (`literalLabel`, `switchRenderings`). Element keys read twice stay
 * independent: each may read any text of a literal element.
 */
const itemRenderings = (item: Json, shared: SharedReads, at: Assignment) =>
  flatUnique(
    assignments(
      shared,
      at,
      (key, kind) =>
        kind === 'case' &&
        isOwnKey(key) &&
        literalLabel(key, {}, at) === undefined
    ).map((each) => renderings(item, each))
  );

const isElementKey = (key: Json): key is string =>
  typeof key === 'string' && (key === '$' || key.slice(0, 2) === '$.');

/**
 * The literal a `$` key reads from a literal list element (`resolveKey`,
 * `Model.get`) when each step is an own key of an object that is not a
 * binding (bindings resolve before the item reads them), or MISSING when a
 * step is neither an own nor an inherited key of such an object (the key
 * fails, so a binding takes its default). An own `__proto__` key becomes the
 * copied element's prototype (`resolveDeep`), so reading it, or a key it may
 * supply, is unknown.
 */
const MISSING = 'missing';
const PROTO = '__proto__';
const literalValue = (
  key: Json,
  at: Assignment
): { value: Json; outer: Assignment } | typeof MISSING | undefined => {
  const element = at.element;
  if (!element || !('value' in element) || !isElementKey(key)) return undefined;
  let value = element.value;
  if (key !== '$')
    for (const step of key.slice(2).split('.')) {
      if (
        step.indexOf('[') >= 0 ||
        step === PROTO ||
        !isObject(value) ||
        bindingKind(value)
      )
        return undefined;
      if (!has(value, step))
        return RULES.inheritedKeys.indexOf(step) < 0 && !has(value, PROTO)
          ? MISSING
          : undefined;
      value = value[step];
    }
  return { value, outer: element.outer };
};

/** Every text a `$` key may read from the element when its value is unknown. */
const elementTexts = (key: Json, at: Assignment): string[] => {
  const element = at.element;
  if (!element || !isElementKey(key)) return [];
  return 'texts' in element
    ? element.texts
    : nestedTexts(element.value, element.outer);
};

const nestedTexts = (value: Json, at: Assignment): string[] => {
  const inner = Array.isArray(value)
    ? value
    : isObject(value) && !bindingKind(value)
      ? objectValues(value)
      : [];
  return flatUnique(
    [renderings(value, at)].concat(inner.map((v) => nestedTexts(v, at)))
  );
};

// Integers render exactly; other numbers only keep their shape (digits and a
// decimal point), so both implementations print them alike. Larger numbers
// (`limits.exactNumbers`) print differently in each, so they render "0".
const numberText = (value: number) => {
  const whole = Math.trunc(value);
  if (Math.abs(whole) >= RULES.limits.exactNumbers) return '0';
  return whole === value ? String(whole) : `${whole}.5`;
};

/**
 * The texts a style value can render, as `resolveOption` (binding.ts) and
 * `String` print it: literals (an array comma-joined, other objects as
 * OBJECT), and for bindings their possible outputs: a key's value (OPAQUE or
 * "", or the literal list element it reads) or default, switch cases (""
 * when none applies), the cond branches that can apply ("" when missing),
 * the `first` entries up to one that cannot be empty, a `list`'s joined
 * results, and for `concat` and `fmt` every combination of their parts (a
 * fmt placeholder renders OPAQUE or the `default`s it can reach, and an
 * empty one empties the fmt), never key paths, formatter syntax or
 * comparison operands. Switches on the same key pick the same case, and keys
 * read twice agree. "" is among the texts of every value that can be empty
 * (`first` skips it).
 */
const texts = (value: Json) => {
  if (tooComplex) return [OPAQUE];
  try {
    return printed(
      flatUnique(
        assignments(
          sharedReads(value),
          { cases: new Map(), keys: new Map(), top: true },
          (key, kind) => kind === 'case' || !isOwnKey(key)
        ).map((at) => renderings(value, at))
      )
    );
  } catch (error) {
    if (error !== TOO_COMPLEX) throw error;
    tooComplex = true;
    return [OPAQUE];
  }
};

/**
 * `texts` for checks other than the css rules, on a render budget of their own,
 * so they do not depend on where in the walk the css checks ran out of it.
 * Running out of this budget renders OPAQUE (any text), which each check reads
 * as it reads a value only known on the player, and leaves the css budget state
 * exactly as it was: it never hides css findings nor reports
 * `bindings-too-complex`.
 */
const ownBudgetTexts = (value: Json) => {
  const [budget, complex] = [renderBudget, tooComplex];
  renderBudget = RULES.limits.renderedBytes;
  tooComplex = false;
  try {
    return texts(value);
  } finally {
    renderBudget = budget;
    tooComplex = complex;
  }
};

const renderings = (value: Json, at: Assignment): string[] => {
  const found = rendered(value, at);
  spend('', RULES.limits.renderingCost + found.length);
  return found;
};

const rendered = (value: Json, at: Assignment): string[] => {
  if (typeof value === 'string') return [value];
  if (typeof value === 'number') return [numberText(value)];
  if (typeof value === 'boolean') return [String(value)];
  if (Array.isArray(value)) {
    const parts: string[][] = [];
    value.forEach((v, i) =>
      parts.push(...(i ? [[',']] : []), renderings(v, inner(at)))
    );
    const found = joinings(parts, '', at.top);
    return value.length ? printed(found).map((t) => t || KEPT) : found;
  }
  // Nothing (a missing cond branch or default) renders "" in a concat.
  if (!isObject(value)) return [''];
  if (typeof value.fmt === 'string') return fmtRenderings(value.fmt, at);
  const { list, first, switch: sw, cond, concat } = value;
  if (isObject(list)) return listRenderings(list, at);
  if (Array.isArray(first)) return firstRenderings(first, at);
  if (has(value, 'switch'))
    return isObject(sw) && isObject(sw.cases) ? switchRenderings(sw, at) : [];
  if (has(value, 'cond'))
    return isObject(cond) ? union(condBranches(cond, at), at) : [];
  if (Array.isArray(concat))
    return printed(
      joinings(
        concat.map((part) => renderings(part, inner(at))),
        '',
        at.top
      )
    );
  if (has(value, 'key')) return keyRenderings(value, at);
  return [OBJECT];
};

const keyRenderings = (binding: Record<string, Json>, at: Assignment) => {
  const literal = literalValue(binding.key, at);
  if (literal && literal !== MISSING)
    return renderings(literal.value, literal.outer);
  // `resolveBinding` returns the default as is: a binding there never resolves.
  const missing = isObject(binding.default)
    ? [OBJECT]
    : renderings(binding.default, at);
  const state =
    typeof binding.key === 'string' ? at.keys.get(binding.key) : undefined;
  if (literal === MISSING || state === 'missing') return missing;
  if (state === 'empty') return [''];
  return state
    ? [OPAQUE, '']
    : unique([OPAQUE, ''].concat(elementTexts(binding.key, at), missing));
};

/** The texts of each entry, until one that cannot be empty (`resolveFirstBinding`). */
const firstRenderings = (entries: Json[], at: Assignment) => {
  const found: string[] = [];
  for (const entry of entries) {
    const texts = renderings(entry, at);
    texts.forEach((text) => text !== '' && found.push(text));
    if (texts.indexOf('') < 0) return unique(found);
  }
  return unique(found.concat(''));
};

/**
 * Whether a cond's `then` can apply (`resolveConditionalBinding`): a numeric
 * comparison may hold, else only the first of `eq`/`neq` is tested, and a
 * null value takes `else`, so `eq: null` never holds, nor does an `eq` object
 * or array (`===` never holds between two JSON values that are not scalars).
 */
const thenApplies = (cond: Record<string, Json>) =>
  ['gte', 'gt', 'lte', 'lt'].some((op) => has(cond, op)) ||
  (has(cond, 'eq') ? cond.eq !== null && isScalar(cond.eq) : has(cond, 'neq'));

const COMPARISONS: [string, (a: number, b: number) => boolean][] = [
  ['gte', (a, b) => a >= b],
  ['gt', (a, b) => a > b],
  ['lte', (a, b) => a <= b],
  ['lt', (a, b) => a < b],
];

/** A number both implementations read alike. */
const exactNumber = (value: Json): value is number =>
  typeof value === 'number' && Math.abs(value) < RULES.limits.exactNumbers;

/**
 * Whether a cond holds for a known literal value (`resolveConditionalBinding`),
 * or undefined when that is not known in both implementations: a missing or
 * null value takes `else`; a number meets the first numeric comparison set,
 * anything else the first of `eq`/`neq` (`===`, never between non-scalars).
 */
const condHolds = (
  cond: Record<string, Json>,
  value: Json
): boolean | undefined => {
  if (value === null) return false;
  if (!isScalar(value)) return undefined;
  if (typeof value === 'number') {
    for (const [op, compare] of COMPARISONS)
      if (has(cond, op))
        return exactNumber(value) && exactNumber(cond[op])
          ? compare(value, cond[op])
          : undefined;
  }
  const op = has(cond, 'eq') ? 'eq' : has(cond, 'neq') ? 'neq' : undefined;
  if (op === undefined) return false;
  const operand = cond[op];
  if (
    typeof value === 'number' &&
    typeof operand === 'number' &&
    !(exactNumber(value) && exactNumber(operand))
  )
    return undefined;
  return (value === operand) === (op === 'eq');
};

/**
 * The cond branches that can apply: the one its key's literal picks, else
 * `then` (when it can apply) and `else`.
 */
const condBranches = (cond: Record<string, Json>, at: Assignment) => {
  const literal = literalValue(cond.key, at);
  const holds = literal
    ? condHolds(cond, literal === MISSING ? null : literal.value)
    : undefined;
  if (holds !== undefined) return [holds ? cond.then : cond.else];
  return thenApplies(cond) ? [cond.then, cond.else] : [cond.else];
};

/**
 * A list renders its results joined (`resolveListBinding`; an array prints
 * comma-joined): each element renders its `item` (whose `$` keys read the
 * element) or itself, and the non-empty results are skipped and limited.
 * `where` can leave out any element and sorting by an element key puts
 * literal elements in order (`sortedOrder`) or else any element anywhere.
 * A list of elements only known on the player can have any length.
 */
const listRenderings = (list: Record<string, Json>, at: Assignment) => {
  const source = listSource(list, at);
  const shared = has(list, 'item') ? sharedReads(list.item) : undefined;
  const render = (element: Element) =>
    shared
      ? itemRenderings(list.item, shared, inList(at, element))
      : 'value' in element
        ? renderings(element.value, element.outer)
        : unique([OPAQUE].concat(element.texts));
  const separator = typeof list.join === 'string' ? list.join : ',';
  const limit =
    typeof list.limit === 'number' && list.limit >= 0
      ? Math.floor(list.limit)
      : Infinity;
  const output = (found: string[]) =>
    typeof list.join === 'string' ? printed(found) : found;
  if ('texts' in source) {
    const results = render(source)
      .filter((text) => text !== '' && (text !== KEPT || separator))
      .map((text) => (text === KEPT ? '' : text));
    return output(anyList(unique(results), separator, limit));
  }
  // Elements render once in all when no `$` reads them.
  const same = !!shared && !mentions(list.item, '$');
  let once: string[] | undefined;
  let parts = source.values.map((value) =>
    same
      ? (once = once || render({ value, outer: source.outer }))
      : render({ value, outer: source.outer })
  );
  if (Array.isArray(list.where) && list.where.length > 0)
    parts = parts.map((texts) => unique(texts.concat('')));
  // Sorting by a key outside the element keeps the order (one sort key).
  if (isElementKey(list.sort)) {
    const order = sortedOrder(list, source.values, source.outer);
    const all = order ? [] : flatUnique(parts);
    parts = order ? order.map((i) => parts[i]) : parts.map(() => all);
  }
  const skip =
    typeof list.skip === 'number' && list.skip > 0 ? Math.floor(list.skip) : 0;
  return output(joinings(parts, separator, at.top, skip, limit));
};

/**
 * The order `resolveListBinding` sorts literal elements in when their sort
 * keys (`sortKey`) are all known numbers, or all known texts that cannot be
 * dates (a missing key or null sorts as ""); else undefined.
 */
const sortedOrder = (
  list: Record<string, Json>,
  values: Json[],
  outer: Assignment
) => {
  const keys: (number | string)[] = [];
  for (const value of values) {
    const literal = literalValue(list.sort, inList(outer, { value, outer }));
    const key =
      literal === MISSING || (literal && literal.value === null)
        ? ''
        : literal && literal.value;
    if (
      typeof key !== typeof (keys.length ? keys[0] : key) ||
      !(typeof key === 'number' || typeof key === 'string') ||
      (typeof key === 'string' && /[0-9]{4}-[0-9]{2}-[0-9]{2}/.test(key))
    )
      return undefined;
    keys.push(key);
  }
  const direction = list.desc ? -1 : 1;
  return keys
    .map((key, index) => ({ key, index }))
    .sort((a, b) =>
      a.key < b.key ? -direction : a.key > b.key ? direction : a.index - b.index
    )
    .map(({ index }) => index);
};

/**
 * The texts of a list of any number of elements in any order, each printing
 * one of `results` (none: ""): every window of a long list is also in the
 * short list of the results it touches (with the separators around it), so a
 * list only grows while the text between its first and next result fits what
 * a css pattern reads (`limits.cssWindow`, and the character before a match)
 * with the rest of those two separators.
 */
const anyList = (results: string[], separator: string, limit: number) => {
  const all = new Set<string>(['']);
  const step = chars(separator);
  const sizes = results.map(chars);
  // A window holds no cssBreak after its first character (see runParts).
  const most = runParts(results, separator) === 3 ? Math.min(limit, 3) : limit;
  let lists = new Map<string, [string, number]>();
  results.forEach((text) => lists.set(text + ':' + step, [text, step]));
  for (let count = 1; count <= most && lists.size; count++) {
    const next = new Map<string, [string, number]>();
    lists.forEach(([text, between]) => {
      all.add(text || KEPT);
      if (between > RULES.limits.cssWindow - 1 + 2 * step) return;
      results.forEach((result, i) => {
        const joined = text + separator + result;
        const id = joined + ':' + (between + sizes[i] + step);
        spend(joined, 1);
        if (!next.has(id)) next.set(id, [joined, between + sizes[i] + step]);
      });
    });
    lists = next;
  }
  return Array.from(all);
};

/**
 * The elements a list reads: its literal `items`, the literal array its `$`
 * key reads, or (`texts`) elements only known on the player.
 */
const listSource = (
  list: Record<string, Json>,
  at: Assignment
): { values: Json[]; outer: Assignment } | { texts: string[] } => {
  if (Array.isArray(list.items))
    return { values: list.items, outer: inner(at) };
  if (typeof list.key !== 'string') return { values: [], outer: at };
  const literal = literalValue(list.key, at);
  if (literal === MISSING) return { values: [], outer: at };
  if (!literal || (isObject(literal.value) && bindingKind(literal.value)))
    return { texts: elementTexts(list.key, at) };
  const values = Array.isArray(literal.value) ? literal.value : [];
  return { values, outer: literal.outer };
};

/**
 * The case of a switch its key's literal picks, or its assigned case, or every
 * case; "" when none applies.
 */
const switchRenderings = (sw: Record<string, Json>, at: Assignment) => {
  const cases: Record<string, Json> = sw.cases;
  const fallback = has(cases, 'default') ? [] : [''];
  const known = literalLabel(sw.key, cases, at);
  if (
    known === undefined &&
    (typeof sw.key !== 'string' || !at.cases.has(sw.key))
  )
    return unique(union(objectValues(cases), at).concat(fallback));
  const label = known !== undefined ? known : at.cases.get(sw.key)!;
  if (label !== null && has(cases, label)) return renderings(cases[label], at);
  return fallback.length ? fallback : renderings(cases.default, at);
};

/**
 * The case label a switch's key picks when it reads a known literal
 * (`resolveSwitchBinding` matches `String(value)`): null when it matches no
 * label (or is missing or null), so `default`; undefined when unknown (a
 * value whose text both implementations may print differently, or a label
 * every object inherits).
 */
const literalLabel = (
  key: Json,
  cases: Record<string, Json>,
  at: Assignment
): string | null | undefined => {
  const literal = literalValue(key, at);
  if (literal === undefined) return undefined;
  const value = literal === MISSING ? null : literal.value;
  if (value === null) return null;
  const label =
    typeof value === 'string' || typeof value === 'boolean'
      ? String(value)
      : typeof value === 'number' &&
          Math.floor(value) === value &&
          Math.abs(value) < RULES.limits.exactNumbers
        ? String(value)
        : undefined;
  if (label === undefined) return undefined;
  if (has(cases, label)) return label;
  return RULES.inheritedKeys.indexOf(label) < 0 && label !== PROTO
    ? null
    : undefined;
};

/** A fmt renders "" when a placeholder is empty, else its parts joined. */
const fmtRenderings = (fmt: string, at: Assignment) => {
  const segments = fmtSegments(fmt);
  if (!segments) return [''];
  const outputs = segments.map((segment) => fmtOutput(segment, at));
  const empty = outputs.some((texts) => texts.indexOf('') >= 0) ? [''] : [];
  const parts = outputs.map((texts) => texts.filter((text) => text !== ''));
  return parts.some((texts) => !texts.length)
    ? ['']
    : printed(joinings(parts, '', at.top).concat(empty));
};

/**
 * A placeholder renders its value: OPAQUE, or the literal list element it
 * reads, or a `default` it reaches: one applied while the value can be empty
 * (a KEPT value is not empty and prints "" in the fmt). `trim`, `truncate`
 * (a whole length) and the case formatters rewrite a known text as the player
 * does, a formatted number renders OPAQUE and a date its pattern
 * (`datePattern`); a formatter keeps an empty value empty and empties a KEPT
 * one (`formatterEmpties`). "" marks a placeholder that can end empty.
 */
const fmtOutput = (segment: FmtSegment, at: Assignment): string[] => {
  if ('literal' in segment) return [segment.literal];
  const literal = literalValue(segment.path, at);
  const state = at.keys.get(segment.path);
  const value =
    literal === MISSING
      ? ['']
      : literal
        ? fmtValue(literal.value, literal.outer)
        : state
          ? [state === 'value' ? OPAQUE : '']
          : unique([OPAQUE, ''].concat(elementTexts(segment.path, at)));
  let outputs = value.filter((text) => text !== '');
  let empty = value.indexOf('') >= 0;
  // Whether every known output is a string or a number (a missing or assigned
  // value has none; a `default` adds a string, every formatter but `timed`,
  // which keeps its value, prints one).
  let known =
    literal === MISSING ||
    (literal
      ? typeof literal.value === 'string' || typeof literal.value === 'number'
      : !!state);
  for (const { name, args } of segment.formatters) {
    if (name === 'default') {
      if (empty && args[0] !== '' && outputs.indexOf(args[0]) < 0)
        outputs.push(args[0]);
      empty = empty && args[0] === '';
    } else {
      empty =
        empty ||
        outputs.some((text) => formatterEmpties(name, args, text, known));
      known = known || name !== 'timed';
      outputs = unique(
        outputs
          .filter((text) => text !== KEPT)
          .map((text) => formatted(name, args, text))
          .filter((text) => text !== '')
      );
    }
  }
  return empty ? outputs.concat('') : outputs;
};

/**
 * The texts a placeholder's literal value prints: a present empty array is
 * not empty in a fmt (`evaluateFmt`) and prints "", so it renders KEPT.
 */
const fmtValue = (value: Json, at: Assignment) =>
  Array.isArray(value) && !value.length ? [KEPT] : renderings(value, at);

// The formatters that rewrite a known text (`formatted`).
const REWRITES = ['upper', 'lower', 'capitalize', 'trim', 'truncate'];

/**
 * Whether a formatter can empty a value that renders `text`: a KEPT value
 * formats as "" (an array is no text), OPAQUE can be any value, and the
 * formatters that do not rewrite a known text can fail on it, except `number`
 * on a `known` string or number that is not blank, with a whole number of
 * decimals up to 20 or none (`formatNumber` keeps or formats it); the others
 * empty it only when they rewrite it to "".
 */
const formatterEmpties = (
  name: string,
  args: string[],
  text: string,
  known: boolean
) =>
  text === KEPT ||
  text.indexOf(OPAQUE) >= 0 ||
  (name === 'number'
    ? !known ||
      text.replace(TRIM, '') === '' ||
      !(
        args[0] === undefined ||
        args[0] === 'auto' ||
        (/^[0-9]+$/.test(args[0]) && Number(args[0]) <= 20)
      )
    : REWRITES.indexOf(name) < 0 || formatted(name, args, text) === '');

// JavaScript's `trim` and `\s`.
const SPACE =
  '[\\t\\n\\v\\f\\r \\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]';
const TRIM = new RegExp(`^${SPACE}+|${SPACE}+$`, 'g');
const TRAILING_SPACE = new RegExp(`${SPACE}+$`);

/**
 * A non-empty text after a formatter (`FORMATTERS`). OPAQUE is unknown text
 * that has no case, is never a space and is at least one character long.
 */
const formatted = (name: string, args: string[], text: string) => {
  // `number` formats numbers for the player's locale, and keeps other texts.
  if (name === 'number')
    return text.indexOf(OPAQUE) < 0 &&
      !/^-?[0-9]+(\.[0-9]+)?$/.test(text.replace(TRIM, ''))
      ? text
      : OPAQUE;
  if (name === 'date') return datePattern(args[0]);
  if (name === 'trim') return text.replace(TRIM, '');
  if (name === 'upper') return text.toUpperCase();
  if (name === 'lower') return text.toLowerCase();
  if (name === 'capitalize')
    return text.charAt(0).toUpperCase() + text.slice(1);
  if (name !== 'truncate') return text;
  if (!/^[0-9]+$/.test(args[0])) return OPAQUE;
  const characters: string[] =
    text.match(/[\ud800-\udbff][\udc00-\udfff]|[\s\S]/g) || [];
  const length = Number(args[0]);
  const unknown = characters.indexOf(OPAQUE);
  if (unknown >= 0 && unknown < length)
    return characters.slice(0, unknown).join('') + OPAQUE;
  return characters.length > length
    ? characters.slice(0, length).join('').replace(TRAILING_SPACE, '') + '…'
    : text;
};

/**
 * The text a date pattern formats a valid date as (`formatDate`): its
 * [bracketed] and other literal text kept and each field OPAQUE. An invalid
 * date formats as nothing (`formatterEmpties`).
 */
const datePattern = (pattern: string) => {
  const lastClosingBracket = pattern.lastIndexOf(']');
  let text = '';
  let index = 0;
  while (index < pattern.length) {
    const closingBracket =
      pattern.charAt(index) === '[' && index <= lastClosingBracket
        ? pattern.indexOf(']', index + 1)
        : -1;
    const token = RULES.dateTokens.filter(
      (candidate) => pattern.substr(index, candidate.length) === candidate
    )[0];
    if (closingBracket >= 0) {
      text += pattern.slice(index + 1, closingBracket);
      index = closingBracket + 1;
    } else if (token) {
      text += OPAQUE;
      index += token.length;
    } else {
      text += pattern.charAt(index);
      index++;
    }
  }
  return text;
};

// An invalid fmt has no segments (and renders "").
const fmtSegments = (fmt: string): FmtSegment[] | null => {
  try {
    return parseFmt(fmt);
  } catch (error) {
    return null;
  }
};

const objectValues = (object: Json): Json[] =>
  isObject(object) ? sortedKeys(object).map((key) => object[key]) : [];

/** CSS escapes, strings, comments and url(...), in the order they start. */
const CSS_TOKENS = new RegExp(RULES.cssTokens, 'g');

/**
 * The CSS text patterns read: ASCII lowercased, with quoted strings,
 * comments and url(...) contents (closed or not) blanked, so URLs, data URIs,
 * font names and comments never look like tokens. A backslash escapes the
 * next character, inside strings (`"a\" b"`) and out (kept as is).
 */
const cssText = (text: string) =>
  lowerAscii(text).replace(CSS_TOKENS, (token) => {
    const first = token.charAt(0);
    if (first === '\\') return token;
    if (first === '"' || first === "'") return '""';
    return first === '/' ? ' ' : 'url()';
  });

const genericFallback = (value: string) => {
  const families = value.split(',');
  const family = families[families.length - 1]
    .trim()
    .replace(/^"+|"+$/g, '')
    .replace(/^'+|'+$/g, '')
    .toLowerCase();
  return RULES.genericFontFamilies.indexOf(family) >= 0;
};

const css = (
  node: Record<string, Json>,
  spec: ComponentSpec,
  path: string,
  acc: Acc,
  ctx: Ctx
) => {
  const maps = styleMaps(node, spec, path)
    .map(([at, style]): [string, Json, boolean] => [at, style, false])
    .concat(optStyleMaps(node, spec, path));
  for (const [stylePath, style, read] of maps) {
    for (const prop of sortedKeys(style)) {
      const value = style[prop];
      const propPath = join(stylePath, prop);
      // A binding-free value renders as it is: its texts never depend on the
      // budget. A map read from list elements is only reached within it.
      const bound = !bindingFree(value);
      const rendered = (bound ? texts(value) : ownBudgetTexts(value)).map(
        cssText
      );

      for (const rule of CSS_RULES) {
        if (rule.fontScaleOnly && !ctx.fontScale) continue;
        const features = [
          ...(matchesProperty(rule.properties, prop) ? [prop] : []),
          ...rule.values
            .filter(
              ({ regex, only }) =>
                (!only || matchesProperty(only, prop)) &&
                rendered.some((text) => regex.test(text))
            )
            .map(({ name }) => name),
        ];
        for (const feature of features) {
          const found = finding(rule.id, propPath, node, {
            property: prop,
            feature,
          });
          if (read || (bound && feature !== prop)) boundCss.add(found);
          acc.findings.push(found);
        }
      }

      if (
        prop === 'font-family' &&
        typeof value === 'string' &&
        !genericFallback(value)
      ) {
        const found = finding('font-stack', propPath, node, { value });
        if (read) boundCss.add(found);
        acc.findings.push(found);
      }
    }
  }
};

// --- bindings ------------------------------------------------------------------

// The node entries the player resolves (`resolveOption`): `when`, a group's
// `context`, and each entry of `style`, of a `$styles` entry's style, of the
// opts its component reads and of the entries it reads inside a key or opt
// (`keyEntries`, `optEntries`) or inside the entries of the arrays an opt
// resolves to (`optItems`). Ignored keys, opts and entries are never
// resolved, so they hold no bindings to check.
const bindings = (
  node: Record<string, Json>,
  spec: ComponentSpec,
  path: string,
  acc: Acc
) => {
  const reads = (key: string) =>
    RULES.nodeKeys.indexOf(key) >= 0 || (spec.keys || []).indexOf(key) >= 0;
  const all = () => true;
  const keyEntries = spec.keyEntries || {};
  const optEntries = spec.optEntries || {};
  const optItems = spec.optItems || {};
  const optStyles = spec.optStyles || {};
  for (const key of sortedKeys(node).filter(reads)) {
    const value = node[key];
    const at = join(path, key);
    if (key === 'when' || key === 'context')
      binding(value, at, node, acc, true);
    else if (has(keyEntries, key))
      bindingValues(value, at, node, acc, all, keyEntries[key]);
    else if (key === 'style') bindingValues(value, at, node, acc, all);
    else if (key === 'opts' && isObject(value))
      for (const opt of sortedKeys(value)) {
        const optAt = join(at, opt);
        if (shadowedOpt(spec, value, opt)) continue;
        if (has(optEntries, opt))
          bindingValues(value[opt], optAt, node, acc, all, optEntries[opt]);
        else if (has(optItems, opt)) {
          // The arrays it resolves to are data: only their entries' fields resolve
          // (the walk above already checks a list's items).
          binding(value[opt], optAt, node, acc, true);
          for (const [entry, entryAt, walked] of optItemEntries(
            node,
            spec,
            opt,
            path
          ))
            if (!walked)
              for (const field of sortedKeys(pick(entry, optItems[opt])))
                if (has(optStyles[opt] || {}, field))
                  bindingValues(
                    entry[field],
                    join(entryAt, field),
                    node,
                    acc,
                    all
                  );
                else
                  binding(entry[field], join(entryAt, field), node, acc, true);
        } else if ((spec.opts || []).indexOf(opt) >= 0)
          binding(value[opt], optAt, node, acc, isDataOpt(spec, opt));
      }
    else if (key === '$styles')
      for (const [entry, i] of stylesEntries(node, spec))
        bindingValues(entry.style, join(at, i, 'style'), node, acc, all);
  }
};

const isDataOpt = (spec: ComponentSpec, opt: string) =>
  (spec.dataOpts || []).indexOf(opt) >= 0;

// `data` tells the entries whose resolved values are data, not bindings;
// `known`, when given, the only entries the player reads.
const bindingValues = (
  object: Json,
  path: string,
  node: Json,
  acc: Acc,
  data: (key: string) => boolean,
  known?: string[]
) => {
  if (!isObject(object)) return;
  for (const key of sortedKeys(object))
    if (!known || known.indexOf(key) >= 0)
      binding(object[key], join(path, key), node, acc, data(key));
};

/**
 * `data`: an array or plain object this value resolves to is data, not
 * bindings (a group's `context` and the player's other `resolveOption` results
 * keep it as is; only list `items` resolve nested bindings). It carries on to
 * the binding's resolved values (case values, then/else, first entries, list
 * item).
 */
const binding = (
  value: Json,
  path: string,
  node: Json,
  acc: Acc,
  data: boolean
) => {
  if (Array.isArray(value)) {
    if (!data)
      value.forEach((child, i) =>
        binding(child, join(path, i), node, acc, false)
      );
    return;
  }
  if (!isObject(value) || (data && !bindingKind(value))) return;

  bindingShape(bindingKind(value), value, path, node, acc);
  stringKey(value, path, acc);
  if (typeof value.fmt === 'string') {
    for (const segment of fmtSegments(value.fmt) || []) {
      if ('path' in segment) dataKey(acc, segment.path, join(path, 'fmt'));
    }
  }
  for (const [segments, child, resolved] of childBindings(value)) {
    if (segments[1] !== 'key' || segments.length > 2)
      binding(child, join(path, ...segments), node, acc, data && resolved);
    else if (typeof child === 'string')
      dataKey(acc, child, join(path, ...segments));
  }
};

const RESOLVED_FIELDS: Record<string, string[]> = {
  cond: ['then', 'else'],
  list: ['item'],
};

// The fields of each binding spec the player reads (`resolveSwitchBinding`,
// `resolveConditionalBinding`, `resolveListBinding`); comparison operands and
// list options are literal.
const SPEC_FIELDS: Record<string, string[]> = {
  switch: ['cases'],
  cond: ['then', 'else'],
  list: ['items', 'where', 'item'],
};

// The spec fields the player only reads when they are arrays.
const ARRAY_FIELDS: Record<string, string[]> = { list: ['items', 'where'] };

/**
 * The values in a binding object that are bindings, with their path and
 * whether the binding resolves to them as they are. A binding only reads the
 * field of its own kind (`bindingKind`): the others are ignored. The object
 * of a switch, cond or list is the binding's spec, not a binding: its key is
 * a path (returned as is), switch case labels are values to match, and a list
 * `where` condition only resolves its key, so only the case values, then/else
 * and the list items and item are bindings. A key binding's `default` is
 * literal data (`resolveBinding` returns it as is). A plain object's values
 * may all be bindings a component resolves (e.g. `motion`).
 */
const childBindings = (value: Record<string, Json>) => {
  const found: [(string | number)[], Json, boolean][] = [];
  const kind = bindingKind(value);
  for (const key of sortedKeys(value)) {
    if (kind !== undefined && key !== kind) continue;
    const spec = value[key];
    if (key === 'first' && Array.isArray(spec)) {
      spec.forEach((child, i) => found.push([[key, i], child, true]));
      continue;
    }
    if (!has(SPEC_FIELDS, key) || !isObject(spec)) {
      found.push([[key], spec, false]);
      continue;
    }
    if (has(spec, 'key')) found.push([[key, 'key'], spec.key, false]);
    const resolved = RESOLVED_FIELDS[key] || [];
    for (const field of sortedKeys(spec)) {
      const array = (ARRAY_FIELDS[key] || []).indexOf(field) >= 0;
      if (
        SPEC_FIELDS[key].indexOf(field) < 0 ||
        (array && !Array.isArray(spec[field]))
      )
        continue;
      if (key === 'switch' && isObject(spec.cases))
        for (const label of sortedKeys(spec.cases))
          found.push([[key, field, label], spec.cases[label], true]);
      else if (key === 'list' && field === 'where')
        spec.where.forEach((condition: Json, i: number) => {
          if (isObject(condition) && has(condition, 'key'))
            found.push([[key, field, i], { key: condition.key }, false]);
        });
      else
        found.push([[key, field], spec[field], resolved.indexOf(field) >= 0]);
    }
  }
  return found;
};

/**
 * Whether a value holds no binding, so it renders as it is: an object that is
 * not a binding prints as OBJECT, whatever it holds.
 */
const bindingFree = (value: Json): boolean =>
  Array.isArray(value)
    ? value.every(bindingFree)
    : !isObject(value) || bindingKind(value) === undefined;

/** The binding an object resolves as, in the precedence of `resolveOption`. */
const bindingKind = (value: Record<string, Json>) => {
  if (typeof value.fmt === 'string') return 'fmt';
  if (isObject(value.list)) return 'list';
  if (Array.isArray(value.first)) return 'first';
  if (has(value, 'switch')) return 'switch';
  if (has(value, 'cond')) return 'cond';
  if (Array.isArray(value.concat)) return 'concat';
  if (has(value, 'key')) return 'key';
  return undefined;
};

/** The fields the player reads without checking (`resolveKey` calls key.slice). */
const bindingShape = (
  kind: string | undefined,
  value: Record<string, Json>,
  path: string,
  node: Json,
  acc: Acc
) => {
  const malformed = (at: string, binding: string, expected: string) =>
    acc.findings.push(
      finding('malformed-binding', at, node, { binding, expected })
    );
  const { switch: sw, cond, list } = value;

  if (kind === 'switch') {
    if (!isObject(sw) || typeof sw.key !== 'string' || !isObject(sw.cases)) {
      malformed(
        join(path, 'switch'),
        'switch',
        'a string key and a cases object'
      );
    } else if (!has(sw.cases, 'default')) {
      acc.findings.push(
        finding('switch-default', join(path, 'switch'), node, { key: sw.key })
      );
    }
  } else if (kind === 'cond') {
    if (!isObject(cond) || typeof cond.key !== 'string') {
      malformed(join(path, 'cond'), 'cond', 'a string key');
    }
  } else if (kind === 'key') {
    if (typeof value.key !== 'string') {
      malformed(join(path, 'key'), 'key', 'a string key');
    }
  } else if (kind === 'list' && Array.isArray(list.where)) {
    // A condition with a non-string key is a malformed key binding of its own.
    list.where.forEach((condition: Json, i: number) => {
      if (!isObject(condition) || !has(condition, 'key')) {
        malformed(
          join(path, 'list', 'where', i),
          'list',
          'where conditions with a string key'
        );
      }
    });
  }
};

const stringKey = (object: Record<string, Json>, path: string, acc: Acc) => {
  if (typeof object.key === 'string')
    dataKey(acc, object.key, join(path, 'key'));
};

const dataKey = (acc: Acc, key: string, path: string) => {
  if (key.indexOf('data.') !== 0) return;
  const match = /^[^.[]+/.exec(key.slice(5));
  if (match) acc.keys.push([match[0], path]);
};

const unboundDataKeys = (
  keys: DataKey[],
  dataSchema: unknown,
  data: unknown
) => {
  // A set, so each binding is one lookup rather than a scan of every key.
  const known = new Set<string>();
  for (const map of [dataSchema, data])
    if (isObject(map)) Object.keys(map).forEach((key) => known.add(key));
  if (known.size === 0) return [];
  const seen = new Set<string>();
  return keys
    .filter(([key]) => (seen.has(key) ? false : !!seen.add(key)))
    .filter(([key]) => !known.has(key))
    .map(([key, path]) => finding('unbound-data-key', path, null, { key }));
};

// --- animations ----------------------------------------------------------------

const conditionedNode = (node: Record<string, Json>) =>
  has(node, 'when') || has(node, 'filter');

/**
 * The pages of an activeOnly list mount with their own timelines, so their
 * one-shot animations play from each page's start even when the list itself
 * mounted late.
 */
const pageLocal = (node: Record<string, Json>, spec: ComponentSpec) =>
  spec.list === true && isObject(node.opts) && node.opts.activeOnly === true;

const validKeyframe = (frame: Json) =>
  isObject(frame) &&
  ['from', 'to', 'set'].some((kind) => isObject(frame[kind]));

const validAnimation = (animation: Json) =>
  isObject(animation) &&
  Array.isArray(animation.keyframes) &&
  animation.keyframes.length > 0 &&
  animation.keyframes.every(validKeyframe);

const animations = (
  node: Record<string, Json>,
  type: string,
  spec: ComponentSpec,
  path: string,
  acc: Acc,
  ctx: Ctx
) => {
  const list = node.animations;
  const animPath = join(path, 'animations');
  if (list === undefined || list === null) return;
  // The player never reads the animations of a component that ignores them.
  if (spec.animations !== true) {
    acc.findings.push(finding('animations-ignored', animPath, node, { type }));
    return;
  }
  if (!Array.isArray(list)) {
    acc.findings.push(finding('animation-shape', animPath, node));
    return;
  }
  if (list.length === 0) return;

  const conditioned = ctx.conditioned || conditionedNode(node);
  if (type === 'text')
    acc.findings.push(finding('animated-text', animPath, node));
  if (
    styleMaps(node, spec, path).some(([, style]) => has(style, 'transform'))
  ) {
    acc.findings.push(finding('animation-transform-style', animPath, node));
  }
  if (
    ownBudgetTexts(objectValues(node.style)).some(
      (s) => s.indexOf('data:image') >= 0
    )
  ) {
    acc.findings.push(finding('animated-data-uri', animPath, node));
  }
  list.forEach((animation: Json, i: number) =>
    animationFindings(animation, join(animPath, i), node, conditioned, acc)
  );
};

const animationFindings = (
  animation: Json,
  path: string,
  node: Json,
  conditioned: boolean,
  acc: Acc
) => {
  if (!validAnimation(animation)) {
    acc.findings.push(finding('animation-shape', path, node));
    return;
  }
  const init = isObject(animation.init) ? animation.init : {};
  const repeat = init.repeat;
  const oneShot =
    repeat === undefined || repeat === null || repeat === 0 || repeat === false;

  if (repeat === -1) {
    const problems: [string, boolean][] = [
      ['coast', animation.coast !== true],
      ['start', has(animation, 'start')],
      ['repeatDelay', has(init, 'repeatDelay')],
    ];
    for (const [problem, found] of problems) {
      if (found)
        acc.findings.push(finding('perpetual-loop', path, node, { problem }));
    }
  }
  if (oneShot && conditioned) {
    acc.findings.push(finding('one-shot-conditioned', path, node));
  }

  const properties = new Set<string>();
  for (const frame of animation.keyframes) {
    for (const kind of ['from', 'set', 'to']) {
      if (!isObject(frame[kind])) continue;
      for (const property of sortedKeys(frame[kind])) {
        if (!ANIMATION_PROPERTIES.has(property)) properties.add(property);
      }
    }
  }
  for (const property of properties) {
    acc.findings.push(finding('animation-property', path, node, { property }));
  }
};

// --- media and children --------------------------------------------------------

const video = (
  node: Record<string, Json>,
  spec: ComponentSpec,
  path: string,
  acc: Acc,
  ctx: Ctx
) => {
  if (spec.video === true && ctx.videoRule)
    acc.findings.push(finding(ctx.videoRule, path, node));
};

const VIDEO_DECODERS = RULES.limits.videoDecoders;
// Video counts stop here: more than the decoders.
const MANY = VIDEO_DECODERS + 1;

const childNodes = (
  node: Record<string, Json>,
  spec: ComponentSpec
): Json[] => {
  if (spec.children === 'components')
    return Array.isArray(node.components) ? node.components : [];
  return spec.children === 'component' ? [node.component] : [];
};

/**
 * How many copies of its children a node mounts at once. Scrollers duplicate
 * their items and lists mount every page, except a paginated list showing
 * one active page of one item, plus the next page while it slides in
 * (`active-pages.tsx`).
 */
const mountedCopies = (spec: ComponentSpec, opts: Json) => {
  if (spec.scroller === true) return MANY;
  if (spec.list !== true) return 1;
  if (
    !isObject(opts) ||
    opts.activeOnly !== true ||
    activePageSize(opts.pageSize) !== 1
  )
    return MANY;
  return ownBudgetTexts(opts.transition).some(
    (text) => renders(text, 'slide-left') || renders(text, 'fade')
  )
    ? 2
    : 1;
};

/**
 * The items per page of an activeOnly list with a literal `pageSize`, as the
 * player pages them (`active-pages.tsx`); null for a bound one.
 */
const activePageSize = (size: Json | undefined) => {
  const literal = size || RULES.activePageSize;
  return typeof literal === 'number' ? Math.max(1, Math.floor(literal)) : null;
};

/** Whether a rendered text, whose OPAQUE parts can be anything, can be `target`. */
const renders = (text: string, target: string) => {
  const pieces = text.split(OPAQUE);
  const first = pieces[0];
  const last = pieces[pieces.length - 1];
  if (pieces.length === 1) return text === target;
  let from = first.length;
  const to = target.length - last.length;
  if (to < from || target.slice(0, from) !== first || target.slice(to) !== last)
    return false;
  for (const piece of pieces.slice(1, -1)) {
    const at = target.indexOf(piece, from);
    if (at < 0 || at + piece.length > to) return false;
    from = at + piece.length;
  }
  return true;
};

interface VideoCounts {
  count: number;
  children: VideoCounts[];
  /** The values keys must equal for any of the node's videos to mount. */
  requires: Map<string, Json>;
}

const NO_VIDEOS: VideoCounts = { count: 0, children: [], requires: new Map() };

const componentSpec = (node: Json) => {
  const spec =
    isObject(node) &&
    typeof node.type === 'string' &&
    has(RULES.components, node.type)
      ? RULES.components[node.type]
      : undefined;
  return spec && spec.deprecated ? RULES.components[spec.deprecated] : spec;
};

/**
 * The videos a node mounts at once, at most MANY, and the counts of its
 * childNodes. Counted once, bottom-up, so the walk reads each node's count
 * instead of recounting its subtree.
 */
const videoCounts = (node: Json): VideoCounts => {
  const spec = componentSpec(node);
  if (!spec || !isObject(node)) return NO_VIDEOS;
  if (spec.video === true)
    return { count: 1, children: [], requires: requiredValues(node) };
  const counts = childNodes(node, spec).map(videoCounts);
  return {
    count: Math.min(
      MANY,
      mountedVideos(counts, spec, node.opts) * mountedCopies(spec, node.opts)
    ),
    children: counts,
    requires: videoRequirements(node, counts),
  };
};

/**
 * The values keys must equal for any video of a node to mount: its own, and
 * those every child with videos requires of the template config or globals
 * (not of the context, `$`, which can differ between a node and its children).
 */
const videoRequirements = (node: Json, counts: VideoCounts[]) => {
  const requires = new Map<string, Json>();
  const withVideos = counts.filter(({ count }) => count > 0);
  if (withVideos.length)
    withVideos[0].requires.forEach((value, key) => {
      if (
        key.charAt(0) !== '$' &&
        withVideos.every(
          (kid) => kid.requires.has(key) && kid.requires.get(key) === value
        )
      )
        requires.set(key, value);
    });
  requiredValues(node).forEach((value, key) => requires.set(key, value));
  return requires;
};

/**
 * The videos of the children that can mount at once. A `limit` opt mounts at
 * most that many (`group.tsx`), and siblings whose videos need the same key
 * to equal different values never show them together (`isVisible`), so only
 * the worst value of each such key counts, and the key that shows fewest wins.
 */
const mountedVideos = (
  counts: VideoCounts[],
  spec: ComponentSpec,
  opts: Json
) => {
  const limit =
    (spec.opts || []).indexOf('limit') >= 0 &&
    isObject(opts) &&
    typeof opts.limit === 'number' &&
    opts.limit >= 0
      ? Math.floor(opts.limit)
      : Infinity;
  // Histograms: how many children mount each count of videos (0..MANY).
  const all = Array(MANY + 1).fill(0);
  const byKey = new Map<string, Map<Json, number[]>>();
  counts.forEach(({ count, requires }) => {
    all[count]++;
    if (count === 0) return;
    requires.forEach((value, key) => {
      const classes = byKey.get(key) || new Map<Json, number[]>();
      byKey.set(key, classes);
      const histogram = classes.get(value) || Array(MANY + 1).fill(0);
      classes.set(value, histogram);
      histogram[count]++;
    });
  });
  let videos = topVideos(all, limit);
  byKey.forEach((classes) => {
    const keyed = Array(MANY + 1).fill(0);
    classes.forEach((histogram) =>
      histogram.forEach((n, count) => (keyed[count] += n))
    );
    let worst = 0;
    classes.forEach((histogram) => {
      const shown = all.map((n, count) => n - keyed[count] + histogram[count]);
      worst = Math.max(worst, topVideos(shown, limit));
    });
    videos = Math.min(videos, worst);
  });
  return videos;
};

/** The videos of the `limit` children that mount the most, by histogram. */
const topVideos = (histogram: number[], limit: number) => {
  let videos = 0;
  let left = limit;
  for (let count = MANY; count > 0 && left > 0; count--) {
    const n = Math.min(left, histogram[count]);
    videos += n * count;
    left -= n;
  }
  return videos;
};

// Numbers compare alike in both implementations below `exactNumbers`.
const comparable = (value: Json) =>
  isScalar(value) &&
  !(typeof value === 'number' && Math.abs(value) >= RULES.limits.exactNumbers);

// A literal `isPresent` accepts, or one it rejects (`visibility.ts`).
const BLANK = new RegExp(`^${SPACE}*$`);
const presentLiteral = (value: Json) =>
  value === true ||
  (typeof value === 'number' && value !== 0) ||
  (typeof value === 'string' && !BLANK.test(value));
const absentLiteral = (value: Json) =>
  value === undefined ||
  value === null ||
  value === false ||
  value === 0 ||
  (typeof value === 'string' && BLANK.test(value));

/**
 * The values a node's keys must equal for it to show: its `filter`'s comparable
 * entries, and a `when` that is only a cond on `eq` with a present `then`
 * and an absent `else` (`isVisible`, `resolveConditionalBinding`).
 */
const requiredValues = (node: Json) => {
  const values = new Map<string, Json>();
  if (!isObject(node)) return values;
  if (isObject(node.filter))
    for (const key of Object.keys(node.filter))
      if (comparable(node.filter[key])) values.set(key, node.filter[key]);
  const when = node.when;
  const cond = isObject(when) ? when.cond : undefined;
  if (
    isObject(when) &&
    Object.keys(when).length === 1 &&
    isObject(cond) &&
    typeof cond.key === 'string' &&
    !values.has(cond.key) &&
    comparable(cond.eq) &&
    cond.eq !== null &&
    !['gte', 'gt', 'lte', 'lt'].some((op) => has(cond, op)) &&
    presentLiteral(cond.then) &&
    absentLiteral(cond.else)
  )
    values.set(cond.key, cond.eq);
  return values;
};

const children = (
  node: Record<string, Json>,
  type: string,
  spec: ComponentSpec,
  path: string,
  acc: Acc,
  ctx: Ctx
) => {
  const overflows = ctx.videos.count > VIDEO_DECODERS;
  const childCtx: Ctx = {
    ...ctx,
    root: false,
    conditioned:
      !pageLocal(node, spec) && (ctx.conditioned || conditionedNode(node)),
    // Every ancestor counts: a single-page list inside a scroller is repeated,
    // and the whole template shares the decoders.
    videoRule:
      overflows && (spec.list === true || spec.scroller === true)
        ? 'video-in-list'
        : ctx.videoRule || (overflows ? 'too-many-videos' : null),
  };
  const childrenFinding = (...segments: (string | number)[]) =>
    finding('children', join(path, ...segments), node, {
      type,
      expected:
        segments[0] === 'component'
          ? 'one component object'
          : 'a components array',
    });

  if (spec.children === 'components') {
    const components = has(node, 'components') ? node.components : [];
    if (!Array.isArray(components)) {
      acc.findings.push(childrenFinding('components'));
      return;
    }
    components.forEach((child: Json, i: number) => {
      if (isObject(child))
        walk(child, join(path, 'components', i), acc, {
          ...childCtx,
          videos: ctx.videos.children[i],
        });
      else acc.findings.push(childrenFinding('components', i));
    });
  } else if (spec.children === 'component') {
    if (isObject(node.component)) {
      walk(node.component, join(path, 'component'), acc, {
        ...childCtx,
        videos: ctx.videos.children[0],
      });
    } else {
      acc.findings.push(childrenFinding('component'));
    }
  }
};

// --- widget level --------------------------------------------------------------

const utf8Length = (text: string) => {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code < 0xdc00) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
};

/**
 * The UTF-8 bytes of `JSON.stringify(value)` and its nesting depth (arrays
 * and objects), with an explicit stack: a template too deep to check would
 * overflow the call stack.
 */
const jsonStats = (value: unknown) => {
  const dropped = (item: unknown) =>
    item === undefined ||
    typeof item === 'function' ||
    typeof item === 'symbol';
  let bytes = 0;
  let depth = 0;
  const stack: [unknown, number][] = [[value, 0]];
  for (let top = stack.pop(); top; top = stack.pop()) {
    const [item, level] = top;
    if (item !== null && typeof item === 'object')
      depth = Math.max(depth, level + 1);
    if (Array.isArray(item)) {
      bytes += 1 + Math.max(1, item.length);
      item.forEach((entry) =>
        stack.push([dropped(entry) ? null : entry, level + 1])
      );
    } else if (item !== null && typeof item === 'object') {
      const object = item as Record<string, unknown>;
      const keys = Object.keys(object).filter((key) => !dropped(object[key]));
      bytes += 1 + Math.max(1, keys.length);
      for (const key of keys) {
        bytes += utf8Length(JSON.stringify(key)) + 1;
        stack.push([object[key], level + 1]);
      }
    } else {
      bytes += utf8Length(JSON.stringify(item));
    }
  }
  return { bytes, depth };
};

const templateSize = (bytes: number) => {
  const limit = RULES.limits.templateBytes;
  return bytes > limit
    ? [finding('template-size', '/template', null, { bytes, limit })]
    : [];
};

const fonts = (list: unknown) =>
  Array.isArray(list)
    ? list
        .map((font, i) => [font, i] as [Json, number])
        .filter(([font]) => isObject(font) && font.optional !== true)
        .map(([font, i]) =>
          finding('font-required', `/fonts/${i}`, null, {
            name: has(font, 'name') ? font.name : null,
          })
        )
    : [];
