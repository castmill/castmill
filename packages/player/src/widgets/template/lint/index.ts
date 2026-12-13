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
  /** Opts whose array entries have a `style` (layout containers). */
  optStyles?: string[];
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
  limits: {
    templateBytes: number;
    cssCandidates: number;
    renderedBytes: number;
    videoDecoders: number;
  };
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
  /** Some list or scroller ancestor mounts more videos than the decoders. */
  tooManyVideos: boolean;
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
  let acc: Acc = { findings: [], keys: [] };
  renderBudget = RULES.limits.renderedBytes;

  if (isObject(template)) {
    try {
      walk(template, '/template', acc, {
        conditioned: false,
        tooManyVideos: false,
        fontScale: template.fontScale === true,
        root: true,
      });
    } catch (error) {
      if (error !== TOO_COMPLEX) throw error;
      const limit = RULES.limits.renderedBytes;
      acc = {
        findings: [
          finding('bindings-too-complex', '/template', null, { limit }),
        ],
        keys: [],
      };
    }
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

/** The `style` maps of the entries of `optStyles` opts (layout containers). */
const optStyleMaps = (
  node: Record<string, Json>,
  spec: ComponentSpec,
  path: string
) => {
  const maps: [string, Json][] = [];
  for (const opt of isObject(node.opts) ? spec.optStyles || [] : []) {
    const entries = node.opts[opt];
    if (!Array.isArray(entries)) continue;
    entries.forEach((entry: Json, i: number) => {
      if (isObject(entry) && isObject(entry.style))
        maps.push([join(path, 'opts', opt, i, 'style'), entry.style]);
    });
  }
  return maps;
};

/** A value only known on the player: css patterns never read it as a token. */
const OPAQUE = RULES.opaque;

const unique = <T>(items: T[]) => Array.from(new Set(items));

/**
 * The case each switch key that several switches read takes, so they pick
 * the same case: a label, or null (no label matches, so `default`).
 */
type Assignment = Record<string, string | null>;

// Rendering stops when it would build more text than `limits.renderedBytes`.
const TOO_COMPLEX = new Error('too complex');
let renderBudget = 0;

const spend = (text: string) => {
  renderBudget -= utf8Length(text);
  if (renderBudget < 0) throw TOO_COMPLEX;
  return text;
};

const union = (values: Json[], at: Assignment) =>
  unique(values.reduce<string[]>((a, v) => a.concat(renderings(v, at)), []));

/**
 * Every concatenation of one candidate per part, in order, stopping at
 * `limits.cssCandidates`, plus enough concatenations that every candidate of
 * every part renders in at least one (the k-th of each part, cycling). A part
 * that renders nothing renders "" (as in `resolveConcatBinding`).
 */
const combine = (parts: string[][]) => {
  const choices = parts.map((texts) => (texts.length ? texts : ['']));
  const product = choices.reduce<string[]>(
    (heads, texts) => {
      const next: string[] = [];
      for (const head of heads)
        for (const text of texts) {
          next.push(head + text);
          if (next.length >= RULES.limits.cssCandidates) return next;
        }
      return next;
    },
    ['']
  );
  const longest = choices.reduce((n, texts) => Math.max(n, texts.length), 0);
  const covering: string[] = [];
  for (let k = 0; k < longest; k++)
    covering.push(
      spend(choices.map((texts) => texts[k % texts.length]).join(''))
    );
  return unique(product.map(spend).concat(covering));
};

/** Every switch in a value: its key and case labels. */
const switches = (value: Json, found: [string, string[]][] = []) => {
  if (Array.isArray(value)) value.forEach((v) => switches(v, found));
  if (!isObject(value)) return found;
  const sw = value.switch;
  if (isObject(sw) && typeof sw.key === 'string' && isObject(sw.cases))
    found.push([sw.key, sortedKeys(sw.cases)]);
  objectValues(value).forEach((v) => switches(v, found));
  return found;
};

/**
 * Every combination of the cases of the keys several switches read: a label,
 * or none (`default`). Keys that would make more than `limits.cssCandidates`
 * combinations pick cases independently (more texts, never fewer).
 */
const assignments = (value: Json) => {
  const labels: Record<string, (string | null)[]> = {};
  const reads: Record<string, number> = {};
  for (const [key, cases] of switches(value)) {
    reads[key] = (reads[key] || 0) + 1;
    labels[key] = unique((labels[key] || [null]).concat(cases)).filter(
      (label) => label !== 'default'
    );
  }
  let all: Assignment[] = [{}];
  for (const key of sortedKeys(reads)) {
    const next = labels[key];
    if (reads[key] < 2 || all.length * next.length > RULES.limits.cssCandidates)
      continue;
    all = all.reduce<Assignment[]>(
      (acc, at) => acc.concat(next.map((label) => ({ ...at, [key]: label }))),
      []
    );
  }
  return all;
};

/** A list item reads its `$` keys from each element, not the outer context. */
const outsideList = (at: Assignment) => {
  const outer: Assignment = {};
  for (const key of Object.keys(at))
    if (key.charAt(0) !== '$') outer[key] = at[key];
  return outer;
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
 * value (OPAQUE or "") or default, switch cases ("" when none applies), cond
 * branches ("" when missing), `first` and `list` entries, and for `concat`
 * and `fmt` every combination of their parts (a fmt placeholder renders
 * OPAQUE or the `default`s it can reach, and an empty one empties the fmt),
 * never key paths, formatter syntax or comparison operands. Other objects are
 * resolved deeply. Switches on the same key pick the same case.
 */
const texts = (value: Json) =>
  unique(
    assignments(value).reduce<string[]>(
      (acc, at) => acc.concat(renderings(value, at)),
      []
    )
  );

const renderings = (value: Json, at: Assignment): string[] => {
  if (typeof value === 'string') return [value];
  if (typeof value === 'number') return [numberText(value)];
  if (typeof value === 'boolean') return [String(value)];
  if (Array.isArray(value)) return union(value, at);
  // Nothing (a missing cond branch or default) renders "" in a concat.
  if (!isObject(value)) return [''];
  if (typeof value.fmt === 'string') {
    const segments = fmtSegments(value.fmt);
    if (!segments) return [];
    const outputs = segments.map(fmtOutput);
    const empty = outputs.some((texts) => texts.indexOf('') >= 0);
    return unique(
      combine(
        outputs.map((texts) => texts.filter((text) => text !== ''))
      ).concat(empty ? [''] : [])
    );
  }
  const { list, first, switch: sw, cond, concat } = value;
  if (isObject(list))
    return union([list.items, list.item, list.join], outsideList(at));
  if (Array.isArray(first)) return union(first, at);
  if (has(value, 'switch'))
    return isObject(sw) && isObject(sw.cases) ? switchRenderings(sw, at) : [];
  if (has(value, 'cond'))
    return isObject(cond) ? union([cond.then, cond.else], at) : [];
  if (Array.isArray(concat))
    return combine(concat.map((part) => renderings(part, at)));
  if (has(value, 'key'))
    return unique([OPAQUE, ''].concat(renderings(value.default, at)));
  return union(objectValues(value), at);
};

/** The assigned case of a switch, or every case; "" when none applies. */
const switchRenderings = (sw: Record<string, Json>, at: Assignment) => {
  const cases: Record<string, Json> = sw.cases;
  const fallback = has(cases, 'default') ? [] : [''];
  if (typeof sw.key !== 'string' || !has(at, sw.key))
    return unique(union(objectValues(cases), at).concat(fallback));
  const label = at[sw.key];
  if (label !== null && has(cases, label)) return renderings(cases[label], at);
  return fallback.length ? fallback : renderings(cases.default, at);
};

/**
 * A placeholder renders OPAQUE or a `default` it reaches: one applied while
 * the value can be empty. Other formatters keep the texts (their shape) but
 * can empty them. "" marks a placeholder that can end empty.
 */
const fmtOutput = (segment: FmtSegment): string[] => {
  if ('literal' in segment) return [segment.literal];
  const outputs = [OPAQUE];
  let empty = true;
  for (const { name, args } of segment.formatters) {
    if (name !== 'default' || args.length !== 1) empty = true;
    else if (empty) {
      empty = args[0] === '';
      if (!empty && outputs.indexOf(args[0]) < 0) outputs.push(args[0]);
    }
  }
  return empty ? outputs.concat('') : outputs;
};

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
  const maps = styleMaps(node, spec, path).concat(
    optStyleMaps(node, spec, path)
  );
  for (const [stylePath, style] of maps) {
    for (const prop of sortedKeys(style)) {
      const value = style[prop];
      const propPath = join(stylePath, prop);
      const rendered = texts(value).map(cssText);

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
    texts(objectValues(node.style)).some((s) => s.indexOf('data:image') >= 0)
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
  if (spec.video === true && ctx.tooManyVideos)
    acc.findings.push(finding('video-in-list', path, node));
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
  if (!isObject(opts) || opts.activeOnly !== true || opts.pageSize !== 1)
    return MANY;
  return texts(opts.transition).some((text) => renders(text, 'slide-left'))
    ? 2
    : 1;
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

/** The videos a node mounts at once, at most MANY. */
const mountedVideos = (node: Json): number => {
  let spec =
    isObject(node) &&
    typeof node.type === 'string' &&
    has(RULES.components, node.type)
      ? RULES.components[node.type]
      : undefined;
  if (spec && spec.deprecated) spec = RULES.components[spec.deprecated];
  if (!spec) return 0;
  if (spec.video === true) return 1;
  const videos = childNodes(node, spec).reduce<number>(
    (n, child) => n + mountedVideos(child),
    0
  );
  return Math.min(MANY, videos * mountedCopies(spec, node.opts));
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
    tooManyVideos:
      ctx.tooManyVideos ||
      ((spec.list === true || spec.scroller === true) &&
        mountedVideos(node) > VIDEO_DECODERS),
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
