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
  limits: { templateBytes: number; cssCandidates: number };
  opaque: string;
  rules: Record<
    string,
    { severity: LintSeverity; category: string; message: string }
  >;
}

/** The shared rule table. */
export const TEMPLATE_LINT_RULES = rulesTable as unknown as RuleTable;

const RULES = TEMPLATE_LINT_RULES;

// A css property name ending in `*` matches every property with that prefix.
const matchesProperty = (names: string[], prop: string) =>
  names.some((name) =>
    name.charAt(name.length - 1) === '*'
      ? prop.indexOf(name.slice(0, -1)) === 0
      : name === prop
  );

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
  /** Some list or scroller ancestor can show several children at once. */
  multiList: boolean;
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

  if (isObject(template)) {
    walk(template, '/template', acc, {
      conditioned: false,
      multiList: false,
      fontScale: template.fontScale === true,
      root: true,
    });
  } else {
    acc.findings.push(
      finding('unknown-type', '/template', null, { type: null })
    );
  }

  return [
    ...acc.findings,
    ...unboundDataKeys(acc.keys, widget.data_schema, options.data),
    ...templateSize(template),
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

/** A value only known on the player: css patterns never read it as a token. */
const OPAQUE = RULES.opaque;

const unique = (texts: string[]) =>
  texts.filter((text, i) => texts.indexOf(text) === i);

const union = (values: Json[]) =>
  unique(values.reduce<string[]>((a, v) => a.concat(renderings(v)), []));

/**
 * Every concatenation of one candidate per part, in order, at most
 * `limits.cssCandidates`, plus enough concatenations that every candidate of
 * every part renders in at least one (the k-th of each part, cycling). A part
 * that renders nothing renders "" (as in `resolveConcatBinding`).
 */
const combine = (parts: string[][]) => {
  const choices = parts.map((texts) => (texts.length ? texts : ['']));
  const product = choices.reduce<string[]>(
    (acc, texts) => {
      const next: string[] = [];
      for (const head of acc) for (const text of texts) next.push(head + text);
      return unique(next).slice(0, RULES.limits.cssCandidates);
    },
    ['']
  );
  const longest = choices.reduce((n, texts) => Math.max(n, texts.length), 0);
  const covering: string[] = [];
  for (let k = 0; k < longest; k++)
    covering.push(choices.map((texts) => texts[k % texts.length]).join(''));
  return unique(product.concat(covering));
};

// Integers render exactly; other numbers only keep their shape (digits and a
// decimal point), so both implementations print them alike.
const numberText = (value: number) => {
  if (!isFinite(value)) return '0';
  const whole = value < 0 ? Math.ceil(value) : Math.floor(value);
  if (Math.abs(whole) >= 1e15) return '0';
  return String(whole) + (whole === value ? '' : '.5');
};

/**
 * The texts a style value can render: literals, and for bindings their
 * possible outputs in the precedence of `resolveOption` (binding.ts): a key's
 * value (OPAQUE) or default, switch cases, cond branches, `first` and `list`
 * entries, and for `concat` and `fmt` every combination of their parts (a fmt
 * placeholder renders OPAQUE or its `default`), never key paths, formatter
 * syntax or comparison operands. Other objects are resolved deeply.
 */
const renderings = (value: Json): string[] => {
  if (typeof value === 'string') return [value];
  if (typeof value === 'number') return [numberText(value)];
  if (typeof value === 'boolean') return [String(value)];
  if (Array.isArray(value)) return union(value);
  if (!isObject(value)) return [];
  if (typeof value.fmt === 'string') {
    const segments = fmtSegments(value.fmt);
    return segments ? combine(segments.map(fmtOutput)) : [];
  }
  const { list, first, switch: sw, cond, concat } = value;
  if (isObject(list)) return union([list.items, list.item, list.join]);
  if (Array.isArray(first)) return union(first);
  if (has(value, 'switch'))
    return isObject(sw) && isObject(sw.cases)
      ? union(objectValues(sw.cases))
      : [];
  if (has(value, 'cond'))
    return isObject(cond) ? union([cond.then, cond.else]) : [];
  if (Array.isArray(concat)) return combine(concat.map(renderings));
  if (has(value, 'key'))
    return unique([OPAQUE].concat(renderings(value.default)));
  return union(objectValues(value));
};

const fmtOutput = (segment: FmtSegment): string[] =>
  'literal' in segment
    ? [segment.literal]
    : [OPAQUE].concat(
        segment.formatters
          .filter(({ name, args }) => name === 'default' && args.length === 1)
          .map(({ args }) => args[0])
      );

// An invalid fmt renders nothing.
const fmtSegments = (fmt: string): FmtSegment[] | null => {
  try {
    return parseFmt(fmt);
  } catch (error) {
    return null;
  }
};

const objectValues = (object: Json): Json[] =>
  isObject(object) ? sortedKeys(object).map((key) => object[key]) : [];

/**
 * The CSS text patterns read: ASCII lowercased, with url(...) contents
 * (closed or not) and quoted strings blanked, so URLs, data URIs and font
 * names never look like tokens.
 */
const cssText = (text: string) =>
  text
    .replace(/[A-Z]+/g, (upper) => upper.toLowerCase())
    .replace(
      /url\(([ \t\n\r\f]*"[^"]*"[ \t\n\r\f]*|[ \t\n\r\f]*'[^']*'[ \t\n\r\f]*|[^)]*)(\)|$)/g,
      'url()'
    )
    .replace(/"[^"]*"|'[^']*'/g, '""');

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
  for (const [stylePath, style] of styleMaps(node, spec, path)) {
    for (const prop of sortedKeys(style)) {
      const value = style[prop];
      const propPath = join(stylePath, prop);
      const texts = renderings(value).map(cssText);

      for (const rule of CSS_RULES) {
        if (rule.fontScaleOnly && !ctx.fontScale) continue;
        const features = [
          ...(matchesProperty(rule.properties, prop) ? [prop] : []),
          ...rule.values
            .filter(
              ({ regex, only }) =>
                (!only || matchesProperty(only, prop)) &&
                texts.some((text) => regex.test(text))
            )
            .map(({ name }) => name),
        ];
        for (const feature of features) {
          acc.findings.push(
            finding(rule.id, propPath, node, { property: prop, feature })
          );
        }
      }

      if (
        prop === 'font-family' &&
        typeof value === 'string' &&
        !genericFallback(value)
      ) {
        acc.findings.push(finding('font-stack', propPath, node, { value }));
      }
    }
  }
};

// --- bindings ------------------------------------------------------------------

// Only `when` and `context` are bindings themselves; the other node objects
// (style, opts, editable, filter) hold one value or binding per entry.
const BINDING_NODE_KEYS = ['when', 'context'];

const bindings = (
  node: Record<string, Json>,
  spec: ComponentSpec,
  path: string,
  acc: Acc
) => {
  for (const key of sortedKeys(node)) {
    if (key === spec.children) continue;
    if (isObject(node[key]) && BINDING_NODE_KEYS.indexOf(key) < 0) {
      bindingValues(node[key], join(path, key), node, acc);
    } else {
      binding(node[key], join(path, key), node, acc);
    }
  }
};

const bindingValues = (
  object: Record<string, Json>,
  path: string,
  node: Json,
  acc: Acc
) => {
  for (const key of sortedKeys(object))
    binding(object[key], join(path, key), node, acc);
};

const binding = (value: Json, path: string, node: Json, acc: Acc) => {
  if (Array.isArray(value)) {
    value.forEach((child, i) => binding(child, join(path, i), node, acc));
    return;
  }
  if (!isObject(value)) return;

  bindingShape(bindingKind(value), value, path, node, acc);
  stringKey(value, path, acc);
  if (typeof value.fmt === 'string') {
    for (const segment of fmtSegments(value.fmt) || []) {
      if ('path' in segment) dataKey(acc, segment.path, join(path, 'fmt'));
    }
  }
  for (const key of sortedKeys(value))
    operand(key, value[key], join(path, key), node, acc);
};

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

/**
 * The object of a switch, cond or list is the binding's spec, not a binding:
 * its key is a path and switch case labels are values to match, so only the
 * values are bindings.
 */
const operand = (
  op: string,
  spec: Json,
  path: string,
  node: Json,
  acc: Acc
) => {
  if (['switch', 'cond', 'list'].indexOf(op) < 0 || !isObject(spec)) {
    binding(spec, path, node, acc);
    return;
  }
  stringKey(spec, path, acc);
  for (const key of sortedKeys(spec)) {
    if (key === 'key') continue;
    if (op === 'switch' && key === 'cases' && isObject(spec.cases)) {
      bindingValues(spec.cases, join(path, key), node, acc);
    } else {
      binding(spec[key], join(path, key), node, acc);
    }
  }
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
  const known = [dataSchema, data].reduce<string[]>(
    (all, map) => (isObject(map) ? all.concat(Object.keys(map)) : all),
    []
  );
  if (known.length === 0) return [];
  const seen: Record<string, true> = {};
  return keys
    .filter(([key]) => (has(seen, key) ? false : (seen[key] = true)))
    .filter(([key]) => known.indexOf(key) < 0)
    .map(([key, path]) => finding('unbound-data-key', path, null, { key }));
};

// --- animations ----------------------------------------------------------------

const conditionedNode = (node: Record<string, Json>) =>
  has(node, 'when') || has(node, 'filter');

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
  if (!Array.isArray(list)) {
    acc.findings.push(finding('animation-shape', animPath, node));
    return;
  }
  if (spec.animations !== true) {
    acc.findings.push(finding('animations-ignored', animPath, node, { type }));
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
    renderings(objectValues(node.style)).some(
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

  const properties: string[] = [];
  for (const frame of animation.keyframes) {
    for (const kind of ['from', 'set', 'to']) {
      if (!isObject(frame[kind])) continue;
      for (const property of sortedKeys(frame[kind])) {
        if (
          RULES.animationProperties.indexOf(property) < 0 &&
          properties.indexOf(property) < 0
        ) {
          properties.push(property);
        }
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
  if (spec.video === true && ctx.multiList)
    acc.findings.push(finding('video-in-list', path, node));
};

/**
 * A list or scroller that can show more than one child at a time (scrollers
 * duplicate their items). Only a paginated list showing one active page of
 * one item cannot.
 */
const isMultiList = (spec: ComponentSpec, opts: Json) => {
  const singlePage =
    spec.list === true &&
    isObject(opts) &&
    opts.activeOnly === true &&
    opts.pageSize === 1;
  return (spec.list === true || spec.scroller === true) && !singlePage;
};

const children = (
  node: Record<string, Json>,
  type: string,
  spec: ComponentSpec,
  path: string,
  acc: Acc,
  ctx: Ctx
) => {
  const childCtx: Ctx = {
    ...ctx,
    root: false,
    conditioned: ctx.conditioned || conditionedNode(node),
    // Every ancestor counts: a single-page list inside a scroller is repeated.
    multiList: ctx.multiList || isMultiList(spec, node.opts),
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
        walk(child, join(path, 'components', i), acc, childCtx);
      else acc.findings.push(childrenFinding('components', i));
    });
  } else if (spec.children === 'component') {
    if (isObject(node.component)) {
      walk(node.component, join(path, 'component'), acc, childCtx);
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

const templateSize = (template: unknown) => {
  const bytes = utf8Length(
    JSON.stringify(template === undefined ? null : template)
  );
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
