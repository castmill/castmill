/**
 * The operation language of widget drafts (see
 * agents/systems/WIDGET-AUTHORING.md): a TypeScript mirror of
 * `Castmill.Widgets.Authoring.Ops`, so the designer applies its own and remote
 * ops locally with the server's semantics. Both must give the same results for
 * `tests/fixtures/widget-ops-cases.json`.
 *
 * Ops are a JSON Patch (RFC 6902) subset: `add`, `remove`, `replace`, `move`,
 * `copy` and `test`. A path (and `from`) is a JSON pointer into the draft
 * document (`/template/components/0/style/color`) or a node address:
 * `node:<$id>` or `node:<$id>/<pointer>`, resolved when the op runs.
 *
 * Ops can't grow a document past a budget: 8,000,000 bytes of JSON and a
 * template of as many nodes as fit in the template size limit (lint
 * `limits.templateBytes` over the bytes of a node with its `$id`), nested at
 * most `limits.templateDepth` levels deep. Each op is checked against it from the sizes of what it adds and removes (a move onto
 * itself neither), before it runs. Ops that shrink a document already over budget still apply.
 *
 * A batch has at most `limits.opsPerBatch` ops, and scans at most
 * `limits.nodeScansPerBatch` template nodes: the template's nodes once, and
 * again after each op that adds, moves or removes nodes.
 *
 * Functions are pure: the input document is never mutated.
 *
 * Exported from `@castmill/player/lint`, never from the main entry, so devices
 * do not bundle it.
 */

import rulesTable from '../lint/rules.json';

export type DraftOp =
  | { op: 'add' | 'replace' | 'test'; path: string; value: unknown }
  | { op: 'remove'; path: string }
  | { op: 'move' | 'copy'; from: string; path: string };

export type DraftDocument = Record<string, unknown>;

export type ApplyOpsResult =
  | {
      ok: true;
      document: DraftDocument;
      /** Keys written (JSON pointers anchored to the deepest node: `#<$id>/...`). */
      touched: string[];
      /** Other keys read. */
      reads: string[];
      /** `$id`s given to new nodes. */
      assignedIds: string[];
    }
  | { ok: false; index: number | null; message: string };

/** The draft document's sections (`WidgetDraft.sections/0`). */
export const DRAFT_SECTIONS = [
  'template',
  'options_schema',
  'data_schema',
  'translations',
  'fonts',
  'assets',
  'fixtures',
  'active_fixture',
  'settings',
];

const READ_ONLY_SECTIONS = ['assets'];
const ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const INDEX_PATTERN = /^(0|[1-9][0-9]*)$/;
const OPS = ['add', 'remove', 'replace', 'move', 'copy', 'test'];
// The document budget (see above). The bytes are the API's request body
// limit; the nodes those of a template within its size limit, as every node
// takes at least `{"$id":"<8 characters>"}`.
const MAX_BYTES = 8_000_000;
const NODE_BYTES = 18;
// The JSON of a `$id` value `newId` makes: eight characters, quoted.
const ID_BYTES = 10;
const MAX_NODES = Math.floor(rulesTable.limits.templateBytes / NODE_BYTES);
// Template nodes nest at most as deep as lint allows a template's JSON, so
// paths to them (`templateNodes`) stay short.
const MAX_DEPTH: number = rulesTable.limits.templateDepth;
// The batch limits (see above), as the server's.
const MAX_OPS: number = rulesTable.limits.opsPerBatch;
const MAX_SCANS: number = rulesTable.limits.nodeScansPerBatch;

type Segs = string[];
type Json = any;
type Step<T> = { ok: true; value: T } | { ok: false; message: string };
type OpResult = {
  doc: Json;
  writes: string[];
  reads: string[];
  ids: string[];
};

class OpError extends Error {}

const fail = (message: string): never => {
  throw new OpError(message);
};

const isMap = (value: unknown): value is Record<string, Json> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const has = (map: object, key: string) =>
  Object.prototype.hasOwnProperty.call(map, key);

const prefix = (pre: Segs, segs: Segs) =>
  pre.length <= segs.length && pre.every((seg, i) => segs[i] === seg);

/** Applies `ops` in order; the first failing op fails the whole write. */
export function applyOps(
  document: DraftDocument,
  ops: unknown
): ApplyOpsResult {
  if (!Array.isArray(ops)) {
    return { ok: false, index: null, message: 'ops must be a list' };
  }
  if (ops.length > MAX_OPS) {
    return {
      ok: false,
      index: null,
      message: `a batch can have at most ${MAX_OPS} ops`,
    };
  }
  let doc: Json = document;
  let bytes = jsonBytes(document);
  const writes: string[] = [];
  const reads: string[] = [];
  const ids: string[] = [];
  let scans = 0;
  let rescan = true;
  for (let index = 0; index < ops.length; index++) {
    try {
      bytes = budget(doc, bytes, ops[index]);
      if (rescan) scans += templateNodes(doc.template).length;
      rescan = changesNodes(doc, ops[index]);
      const result = applyOp(doc, ops[index]);
      if (scans > MAX_SCANS) {
        fail(
          'the batch changes the nodes of this template too often; split it'
        );
      }
      doc = result.doc;
      writes.push(...result.writes);
      reads.push(...result.reads);
      ids.push(...result.ids);
    } catch (error) {
      if (error instanceof OpError) {
        return { ok: false, index, message: error.message };
      }
      throw error;
    }
  }
  const touched = uniq(writes);
  const written = new Set(touched);
  return {
    ok: true,
    document: doc,
    touched,
    reads: uniq(reads).filter((key) => !written.has(key)),
    assignedIds: ids,
  };
}

function applyOp(doc: Json, op: Json): OpResult {
  const name = isMap(op) ? op.op : undefined;
  if (OPS.indexOf(name) < 0) {
    fail('op must be add, remove, replace, move, copy or test');
  }
  const needs = (...keys: string[]) => {
    if (!keys.every((key) => has(op, key))) {
      fail(`${name} is missing its path, from or value`);
    }
  };

  switch (name) {
    case 'add': {
      needs('path', 'value');
      const { segs, fixed } = target(doc, op.path);
      const added = add(doc, segs, op.value);
      return ensureIds(
        added.doc,
        added.landed,
        writesOf(doc, segs, added.written),
        indexReads(doc, segs, fixed)
      );
    }
    case 'remove': {
      needs('path');
      const { segs, fixed } = target(doc, op.path);
      return {
        doc: remove(doc, segs),
        writes: overwrites(doc, segs),
        reads: indexReads(doc, segs, fixed),
        ids: [],
      };
    }
    case 'replace': {
      needs('path', 'value');
      const { segs, fixed } = target(doc, op.path);
      unwrap(fetch(doc, segs));
      const newDoc = update(doc, segs.slice(0, -1), (parent) =>
        putExisting(parent, segs[segs.length - 1], op.value)
      );
      return ensureIds(
        newDoc,
        segs,
        overwrites(doc, segs),
        indexReads(doc, segs, fixed)
      );
    }
    case 'move': {
      needs('from', 'path');
      const from = target(doc, op.from);
      const value = unwrap(fetch(doc, from.segs));
      const to = target(doc, op.path);
      if (!sameSegs(from.segs, to.segs) && prefix(from.segs, to.segs)) {
        fail("can't move a value into itself");
      }
      // Moving a value onto itself changes nothing (RFC 6902); removing it
      // first could take away the node the destination address names.
      if (sameSegs(from.segs, to.segs)) {
        return {
          doc,
          writes: [],
          reads: [
            ...indexReads(doc, from.segs, from.fixed),
            ...indexReads(doc, to.segs, to.fixed),
          ],
          ids: [],
        };
      }
      const removed = remove(doc, from.segs);
      // The destination is resolved again once the value is removed (RFC 6902).
      const dest = target(removed, op.path);
      const added = add(removed, dest.segs, value);
      // Moved nodes keep their $ids, unless the value came from outside the
      // template with ids the template already has. Nodes moved out of the
      // template are gone from it, so the move writes them too.
      return ensureIds(
        added.doc,
        added.landed,
        [
          slot(doc, from.segs),
          ...goneNodes(doc, from.segs, added.doc),
          ...writesOf(removed, dest.segs, added.written),
        ],
        [
          ...indexReads(doc, from.segs, from.fixed),
          ...indexReads(removed, dest.segs, dest.fixed),
        ]
      );
    }
    case 'copy': {
      needs('from', 'path');
      const from = locate(doc, op.from);
      const value = unwrap(fetch(doc, from.segs));
      const to = target(doc, op.path);
      const added = add(doc, to.segs, value);
      return ensureIds(
        added.doc,
        added.landed,
        writesOf(doc, to.segs, added.written),
        [
          ...subtree(doc, from.segs),
          ...indexReads(doc, from.segs, from.fixed),
          ...indexReads(doc, to.segs, to.fixed),
        ]
      );
    }
    default: {
      needs('path', 'value');
      const { segs, fixed } = locate(doc, op.path);
      const value = unwrap(fetch(doc, segs));
      if (!jsonEqual(value, op.value)) fail(`test failed at ${op.path}`);
      return {
        doc,
        writes: [],
        reads: [...subtree(doc, segs), ...indexReads(doc, segs, fixed)],
        ids: [],
      };
    }
  }
}

// --- Budget -------------------------------------------------------------------

/**
 * The document's JSON size (an estimate, `bytes` before the op) after `op`;
 * fails when the op would grow the document past the budget. Computed from
 * what the op adds and removes, before it runs. Ops that fail to resolve are
 * left to `applyOp`.
 */
function budget(doc: Json, bytes: number, op: Json): number {
  const { added, removed } = change(doc, op);
  if (added.indexOf(null) !== -1) {
    fail(`the template would nest nodes more than ${MAX_DEPTH} levels deep`);
  }
  let newBytes = bytes;
  const nodes = templateNodes(doc.template).length;
  let newNodes = nodes;
  for (const [value, key, addedNodes, idBytes] of added as Addition[]) {
    // Nodes written to the template may get a new `$id`.
    newBytes += jsonBytes(value) + key + idBytes;
    newNodes += addedNodes;
  }
  for (const [removedBytes, removedNodes] of removed) {
    newBytes -= removedBytes;
    newNodes -= removedNodes;
  }
  if (newBytes > bytes && newBytes > MAX_BYTES) {
    fail(`the draft would exceed ${MAX_BYTES} bytes`);
  }
  if (newNodes > nodes && newNodes > MAX_NODES) {
    fail(`the template would exceed ${MAX_NODES} nodes`);
  }
  return newBytes;
}

type Removal = [bytes: number, nodes: number];
/** What a write adds (see `addition`); null when it nests nodes too deep. */
type Addition = [value: Json, keyBytes: number, nodes: number, idBytes: number];

/** What `op` adds, as `addition`s, and removes, as `removal`s. */
function change(
  doc: Json,
  op: Json
): { added: (Addition | null)[]; removed: Removal[] } {
  const none = { added: [], removed: [] };
  if (!isMap(op)) return none;
  try {
    if ((op.op === 'add' || op.op === 'replace') && has(op, 'value')) {
      const { segs } = locate(doc, op.path);
      return {
        added: [addition(doc, segs, op.value, op.op === 'add')],
        removed: replaced(doc, segs, op.op === 'add'),
      };
    }
    if (op.op === 'remove') {
      const { segs } = locate(doc, op.path);
      return { added: [], removed: replaced(doc, segs, false) };
    }
    if ((op.op === 'copy' || op.op === 'move') && has(op, 'from')) {
      // A move writes to the document without its source (RFC 6902), and
      // both overwrite the value at their destination. A move onto itself
      // changes nothing (`applyOp`).
      const fromSegs = locate(doc, op.from).segs;
      if (op.op === 'move' && selfMove(doc, fromSegs, op.path)) return none;
      const value = unwrap(fetch(doc, fromSegs));
      const base = op.op === 'move' ? remove(doc, fromSegs) : doc;
      const moved = op.op === 'move' ? [removal(doc, fromSegs, value)] : [];
      const { segs } = locate(base, op.path);
      return {
        added: [addition(base, segs, value, true)],
        removed: [...moved, ...replaced(base, segs, true)],
      };
    }
  } catch (error) {
    if (error instanceof OpError) return none;
    throw error;
  }
  return none;
}

/**
 * The value at `segs` that a write there removes (as a `removal`), if any:
 * none when it `inserts` into an array.
 */
function replaced(doc: Json, segs: Segs, inserts: boolean): Removal[] {
  const parent = fetch(doc, segs.slice(0, -1));
  if (inserts && parent.ok && Array.isArray(parent.value)) return [];
  const found = fetch(doc, segs);
  return found.ok ? [removal(doc, segs, found.value)] : [];
}

/**
 * The JSON bytes (with its key and separator, as `keyBytes` counts them for
 * what is added) and template nodes of `doc` that removing `value` at `segs`
 * takes away.
 */
function removal(doc: Json, segs: Segs, value: Json): Removal {
  return [
    jsonBytes(value) + keyBytes(doc, segs, false),
    templateNodes(doc.template).filter((entry) => prefix(segs, entry.segs))
      .length,
  ];
}

/**
 * What the value at `segs` of `doc` takes besides its JSON: an object member
 * its key as JSON (quoted and escaped) and colon, and either a comma when its
 * container holds other members (written there, or removed from there, when
 * an array element `inserts`). A container of n members has n - 1 commas, so
 * the only member of one has none: adds, replacements and removals count the
 * size exactly and the estimate can't drift from the real size.
 */
function keyBytes(doc: Json, segs: Segs, inserts: boolean): number {
  const last = segs[segs.length - 1];
  const parent = fetch(doc, segs.slice(0, -1));
  if (parent.ok && Array.isArray(parent.value)) {
    return separator(parent.value.length - (inserts ? 0 : 1));
  }
  if (parent.ok && isMap(parent.value)) {
    const others =
      Object.keys(parent.value).length - (has(parent.value, last) ? 1 : 0);
    return jsonBytes(last) + 1 + separator(others);
  }
  return jsonBytes(last) + 2;
}

const separator = (others: number): number => (others > 0 ? 1 : 0);

/**
 * What writing `value` at `segs` of `doc` (where it `inserts`, as for
 * `keyBytes`) adds: `[value, keyBytes, nodes, idBytes]`, with the template
 * nodes it brings (those of a node where `templateNodes` finds one, or of each
 * node in a `components` array of a node; values elsewhere, such as a node's
 * `style` or `opts`, bring none) and the bytes of the new `$id`s `ensureIds`
 * gives them: all but one per valid `$id` the template doesn't keep elsewhere
 * get one, so moved nodes cost none. Null when the nodes would nest deeper than the depth
 * limit, checked before any path to them is built.
 */
function addition(
  doc: Json,
  segs: Segs,
  value: Json,
  inserts: boolean
): Addition | null {
  const key = keyBytes(doc, segs, inserts);
  let roots: Json[] = [];
  if (nodeSlot(doc, segs)) roots = [value];
  else if (
    segs[segs.length - 1] === 'components' &&
    Array.isArray(value) &&
    nodeAt(doc, segs.slice(0, -1))
  ) {
    roots = value;
  }
  // A node slot's path names a node level with each `component(s)`.
  const levels =
    MAX_DEPTH -
    segs.filter((seg) => seg === 'component' || seg === 'components').length;
  for (const root of roots) if (!withinDepth(root, levels)) return null;
  if (roots.length === 0) return [value, key, 0, 0];

  const overwrites = replaced(doc, segs, inserts).length > 0;
  const taken: Record<string, true> = Object.create(null);
  for (const entry of templateNodes(doc.template)) {
    const id = entry.node.$id;
    if (typeof id === 'string' && !(overwrites && prefix(segs, entry.segs))) {
      taken[id] = true;
    }
  }
  const nodes: Json[] = [];
  for (const root of roots) {
    for (const entry of templateNodes(root)) nodes.push(entry.node);
  }
  return [value, key, nodes.length, idBytes(nodes, taken)];
}

/**
 * The JSON bytes the `$id`s `ensureIds` gives `nodes` (none for those that
 * keep a valid `$id` not in `taken`, nor already kept by an earlier one) add:
 * a new `$id` replaces the value of the node's `$id`, or is added as a member
 * (with a comma when the node has others).
 */
function idBytes(nodes: Json[], taken: Record<string, true>): number {
  const kept: Record<string, true> = Object.assign(Object.create(null), taken);
  let bytes = 0;
  for (const node of nodes) {
    if (freeId(node.$id, kept)) kept[node.$id] = true;
    else if (has(node, '$id')) bytes += ID_BYTES - jsonBytes(node.$id);
    else {
      bytes +=
        jsonBytes('$id') + 1 + ID_BYTES + separator(Object.keys(node).length);
    }
  }
  return bytes;
}

/**
 * Whether a value written at `segs` of `doc` is where `templateNodes` finds a
 * node: the template, a node's `component`, or an element of its `components`
 * array.
 */
function nodeSlot(doc: Json, segs: Segs): boolean {
  if (segs.length === 1) return segs[0] === 'template';
  if (segs[segs.length - 2] === 'components') {
    const node = segs.slice(0, -2);
    const list = fetch(doc, node.concat('components'));
    return nodeAt(doc, node) && list.ok && Array.isArray(list.value);
  }
  return (
    segs[segs.length - 1] === 'component' && nodeAt(doc, segs.slice(0, -1))
  );
}

/**
 * Whether `op` writes where nodes are in `doc` (a node slot or a node's
 * `components`): only those add, move or remove nodes.
 */
function changesNodes(doc: Json, op: Json): boolean {
  if (!isMap(op) || op.op === 'test') return false;
  const paths = op.op === 'move' ? [op.from, op.path] : [op.path];
  return paths.some((path) => {
    const segs = resolvePath(doc, path);
    if (!segs) return false;
    const parent = segs.slice(0, -1);
    return (
      nodeSlot(doc, segs) ||
      (segs[segs.length - 1] === 'components' && nodeAt(doc, parent))
    );
  });
}

function nodeAt(doc: Json, segs: Segs): boolean {
  const found = fetch(doc, segs);
  return nodeSlot(doc, segs) && found.ok && isMap(found.value);
}

/** The UTF-8 size of a value's JSON (as the server's `Jason.encode`). */
const jsonBytes = (value: Json): number =>
  utf8Bytes(JSON.stringify(value === undefined ? null : value));

function utf8Bytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code < 0xdc00 && i + 1 < text.length) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

// --- Paths and keys -----------------------------------------------------------

/**
 * Resolves a path (JSON pointer or node address) to its segments in
 * `document`, or null when it doesn't resolve.
 */
export function resolvePath(
  document: DraftDocument,
  path: string
): Segs | null {
  try {
    return locate(document, path).segs;
  } catch (error) {
    if (error instanceof OpError) return null;
    throw error;
  }
}

/** The segments of a path and how many leading ones a node address fixed. */
function locate(doc: Json, path: unknown): { segs: Segs; fixed: number } {
  if (typeof path !== 'string') return fail('path must be a string');

  if (path.indexOf('node:') === 0) {
    const address = path.slice(5);
    const slash = address.indexOf('/');
    const id = slash < 0 ? address : address.slice(0, slash);
    const sub = parsePointer(slash < 0 ? '' : address.slice(slash));
    const found = templateNodes(doc.template).find(
      ({ node }) => node.$id === id
    );
    if (!found) return fail(`no node with $id ${id}`);
    return { segs: found.segs.concat(sub), fixed: found.segs.length };
  }

  const segs = parsePointer(path);
  if (segs.length === 0) return fail("ops can't replace the whole draft");
  if (DRAFT_SECTIONS.indexOf(segs[0]) < 0) {
    return fail(`unknown draft section ${segs[0]}`);
  }
  return { segs, fixed: 0 };
}

/** A path an op writes: never a $id or the read-only asset manifest. */
function target(doc: Json, path: unknown) {
  const located = locate(doc, path);
  if (READ_ONLY_SECTIONS.indexOf(located.segs[0]) >= 0) {
    fail(`${located.segs[0]} is managed by the asset API`);
  }
  if (located.segs.indexOf('$id') >= 0) fail('$id is managed by the server');
  return located;
}

function parsePointer(pointer: string): Segs {
  if (pointer === '') return [];
  if (pointer[0] !== '/') return fail(`invalid path ${pointer}`);
  return pointer
    .slice(1)
    .split('/')
    .map((seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~'));
}

/** The JSON pointer of path segments. */
export const pointer = (segs: Segs): string =>
  segs
    .map((seg) => '/' + seg.replace(/~/g, '~0').replace(/\//g, '~1'))
    .join('');

/** The key of path segments: anchored to the deepest template node containing them. */
function key(doc: Json, segs: Segs): string {
  if (segs[0] === 'template') {
    const node = deepest(templateNodes(doc.template), segs);
    if (node && has(node.node, '$id')) {
      return '#' + node.node.$id + pointer(segs.slice(node.segs.length));
    }
  }
  return pointer(segs);
}

/**
 * The key of the position of the value at `segs`: the array for an element
 * (its index can shift), else its key anchored to the node containing it (not
 * to the value itself, so replacing a node there writes its position).
 */
function slot(doc: Json, segs: Segs): string {
  const parent = segs.slice(0, -1);
  const found = fetch(doc, parent);
  if (found.ok && Array.isArray(found.value)) return key(doc, parent);
  return key(doc, parent) + pointer(segs.slice(-1));
}

/** The keys of the template nodes at or under `segs`. */
function innerNodes(doc: Json, segs: Segs): string[] {
  if (segs[0] !== 'template') return [];
  return templateNodes(doc.template)
    .filter(
      ({ segs: nodeSegs, node }) => has(node, '$id') && prefix(segs, nodeSegs)
    )
    .map(({ node }) => '#' + node.$id);
}

/**
 * The keys of the template nodes at or under `segs` in `doc` that `newDoc`'s
 * template no longer has.
 */
function goneNodes(doc: Json, segs: Segs, newDoc: Json): string[] {
  const kept = new Set(innerNodes(newDoc, ['template']));
  return innerNodes(doc, segs).filter((node) => !kept.has(node));
}

/**
 * The keys a read of the value at `segs` depends on: the value and every node
 * inside it (their keys are anchored to them).
 */
function subtree(doc: Json, segs: Segs): string[] {
  return [key(doc, segs), ...innerNodes(doc, segs)];
}

/**
 * The keys overwriting or removing the value at `segs` writes: its position
 * and every node inside it, so it conflicts with stale edits of those nodes
 * and with stale paths that would now reach what replaced it.
 */
function overwrites(doc: Json, segs: Segs): string[] {
  return [slot(doc, segs), ...innerNodes(doc, segs)];
}

/** The keys an add at `segs` touched (`written`: what add changed). */
function writesOf(doc: Json, segs: Segs, written: Segs): string[] {
  if (sameSegs(written, segs)) return overwrites(doc, segs);
  return [key(doc, written)];
}

/**
 * The positions a path goes through after the `fixed` segments a node address
 * resolved: every array an index goes through and every template node a JSON
 * pointer goes through, as what is there may have changed since.
 */
function indexReads(doc: Json, segs: Segs, fixed: number): string[] {
  const nodeSegs = templateNodes(doc.template).map((entry) => entry.segs);
  const keys: string[] = [];
  for (let i = fixed + 1; i <= segs.length; i++) {
    const child = segs.slice(0, i);
    const found = fetch(doc, segs.slice(0, i - 1));
    if (
      nodeSegs.some((node) => sameSegs(node, child)) ||
      (found.ok && Array.isArray(found.value))
    ) {
      keys.push(slot(doc, child));
    }
  }
  return keys;
}

// --- JSON Patch primitives ----------------------------------------------------

function fetch(value: Json, segs: Segs): Step<Json> {
  let current = value;
  for (const seg of segs) {
    if (isMap(current)) {
      if (!has(current, seg)) return { ok: false, message: 'path not found' };
      current = current[seg];
    } else if (Array.isArray(current)) {
      const index = parseIndex(seg, current.length - 1);
      if (!index.ok) return index;
      current = current[index.value];
    } else {
      return { ok: false, message: 'path not found' };
    }
  }
  return { ok: true, value: current };
}

function unwrap<T>(step: Step<T>): T {
  if (!step.ok) return fail(step.message);
  return step.value;
}

function parseIndex(seg: string, max: number): Step<number> {
  if (INDEX_PATTERN.test(seg) && parseInt(seg, 10) <= max) {
    return { ok: true, value: parseInt(seg, 10) };
  }
  return { ok: false, message: `invalid array index ${seg}` };
}

/** Adds `value` at `segs`: where it landed (`-` becomes its index) and what it touched. */
function add(doc: Json, segs: Segs, value: Json) {
  const parentSegs = segs.slice(0, -1);
  const last = segs[segs.length - 1];
  const parent = unwrap(fetch(doc, parentSegs));

  if (Array.isArray(parent)) {
    const index =
      last === '-' ? parent.length : unwrap(parseIndex(last, parent.length));
    const newDoc = update(doc, parentSegs, (list: Json[]) => {
      const copy = list.slice();
      copy.splice(index, 0, value);
      return copy;
    });
    return {
      doc: newDoc,
      landed: parentSegs.concat(String(index)),
      written: parentSegs,
    };
  }
  if (isMap(parent)) {
    const newDoc = update(doc, parentSegs, (map) => ({
      ...map,
      [last]: value,
    }));
    return { doc: newDoc, landed: segs, written: segs };
  }
  return fail('path not found');
}

/** Removes the value at `segs`. */
function remove(doc: Json, segs: Segs): Json {
  unwrap(fetch(doc, segs));
  const parentSegs = segs.slice(0, -1);
  const last = segs[segs.length - 1];
  return update(doc, parentSegs, (container) => {
    if (Array.isArray(container)) {
      const copy = container.slice();
      copy.splice(parseInt(last, 10), 1);
      return copy;
    }
    const copy = { ...container };
    delete copy[last];
    return copy;
  });
}

function putExisting(container: Json, last: string, value: Json): Json {
  if (Array.isArray(container)) {
    const index = unwrap(parseIndex(last, container.length - 1));
    const copy = container.slice();
    copy[index] = value;
    return copy;
  }
  return { ...container, [last]: value };
}

/** A copy of `value` with `fun` applied at `segs` (copying only that path). */
function update(value: Json, segs: Segs, fun: (value: Json) => Json): Json {
  if (segs.length === 0) return fun(value);
  const [seg, ...rest] = segs;
  if (isMap(value)) {
    if (!has(value, seg)) return fail('path not found');
    return { ...value, [seg]: update(value[seg], rest, fun) };
  }
  if (Array.isArray(value)) {
    const index = unwrap(parseIndex(seg, value.length - 1));
    const copy = value.slice();
    copy[index] = update(value[index], rest, fun);
    return copy;
  }
  return fail('path not found');
}

// --- Template nodes and $ids --------------------------------------------------

export interface TemplateNodeEntry {
  /** Segments from the document root (`['template', ...]`). */
  segs: Segs;
  node: Record<string, Json>;
}

/**
 * The template's nodes in traversal order (depth first, children by index,
 * then a list's or scroller's `component`).
 */
export function templateNodes(template: unknown): TemplateNodeEntry[] {
  const out: TemplateNodeEntry[] = [];
  const walk = (node: unknown, segs: Segs) => {
    if (!isMap(node)) return;
    out.push({ segs, node });
    if (Array.isArray(node.components)) {
      node.components.forEach((child: unknown, index: number) =>
        walk(child, segs.concat('components', String(index)))
      );
    }
    if (isMap(node.component)) walk(node.component, segs.concat('component'));
  };
  walk(template, ['template']);
  return out;
}

/**
 * Whether the template's nodes (as `templateNodes` finds them) nest at most
 * `levels` deep (the template depth limit by default). Linear, and looks no
 * deeper than that.
 */
export function withinDepth(template: unknown, levels = MAX_DEPTH): boolean {
  if (!isMap(template)) return true;
  if (levels <= 0) return false;
  const children = Array.isArray(template.components)
    ? template.components
    : [];
  return [template.component]
    .concat(children)
    .every((child: unknown) => withinDepth(child, levels - 1));
}

function deepest(nodes: TemplateNodeEntry[], segs: Segs) {
  let best: TemplateNodeEntry | undefined;
  for (const entry of nodes) {
    if (
      prefix(entry.segs, segs) &&
      (!best || entry.segs.length > best.segs.length)
    ) {
      best = entry;
    }
  }
  return best;
}

/** The `$id` of the deepest node containing a JSON pointer, or null. */
export function nodeIdAt(document: DraftDocument, path: string): string | null {
  const segs = resolvePath(document, path);
  if (!segs || segs[0] !== 'template') return null;
  const node = deepest(templateNodes(document.template), segs);
  return node && typeof node.node.$id === 'string' ? node.node.$id : null;
}

/** Gives every template node without a valid, unique `$id` a new one. */
export function assignIds(template: Json): {
  template: Json;
  assignedIds: string[];
} {
  const result = ensureIds({ template }, ['template'], [], []);
  return { template: result.doc.template, assignedIds: result.ids };
}

/**
 * New ids for the nodes at or under `segs` that have none or one that is
 * taken, by nodes elsewhere or earlier in the subtree.
 */
function ensureIds(
  doc: Json,
  segs: Segs,
  writes: string[],
  reads: string[]
): OpResult {
  if (segs[0] !== 'template') return { doc, writes, reads, ids: [] };
  const all = templateNodes(doc.template);
  const inside = all.filter((entry) => prefix(segs, entry.segs));
  const taken: Record<string, true> = Object.create(null);
  for (const entry of all) {
    if (!prefix(segs, entry.segs) && typeof entry.node.$id === 'string') {
      taken[entry.node.$id] = true;
    }
  }
  const ids: string[] = [];
  for (const entry of inside) {
    const id = entry.node.$id;
    if (freeId(id, taken)) {
      taken[id] = true;
    } else {
      const fresh = newId(taken);
      doc = update(doc, entry.segs, (node) => ({ ...node, $id: fresh }));
      taken[fresh] = true;
      ids.push(fresh);
    }
  }
  return { doc, writes, reads, ids };
}

/** Whether `id` is a valid `$id` not in `taken` (kept by `ensureIds`). */
const freeId = (id: unknown, taken: Record<string, true>): id is string =>
  typeof id === 'string' && ID_PATTERN.test(id) && !taken[id];

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** 8 lower-case base32 characters (40 random bits), like the server's. */
export function newId(taken: Record<string, true> = {}): string {
  let id = '';
  const bytes = new Uint8Array(5);
  const crypto = (globalThis as any).crypto;
  if (crypto && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < 5; i++) bytes[i] = Math.floor(Math.random() * 256);
  let bits = 0;
  let buffer = 0;
  for (let i = 0; i < 5; i++) {
    buffer = (buffer << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      id += BASE32[(buffer >> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return taken[id] ? newId(taken) : id;
}

/** The template without `$id`s, as players get it. */
export function stripIds(node: Json): Json {
  if (!isMap(node)) return node;
  const { $id: _id, ...rest } = node;
  if (Array.isArray(rest.components))
    rest.components = rest.components.map(stripIds);
  if (isMap(rest.component)) rest.component = stripIds(rest.component);
  return rest;
}

// --- Helpers ------------------------------------------------------------------

/** Whether `path` names `segs` in `doc` (an unresolvable path does not). */
function selfMove(doc: Json, segs: Segs, path: unknown): boolean {
  try {
    return sameSegs(locate(doc, path).segs, segs);
  } catch (error) {
    if (error instanceof OpError) return false;
    throw error;
  }
}

/** `keys` without repeats, in first-seen order (a Set keeps insertion order). */
const uniq = (keys: string[]) => Array.from(new Set(keys));

const sameSegs = (a: Segs, b: Segs) =>
  a.length === b.length && a.every((seg, i) => b[i] === seg);

/** Structural equality of JSON values (Elixir's `==` on decoded JSON). */
export function jsonEqual(a: Json, b: Json): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) {
    return (
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, i) => jsonEqual(item, b[i]))
    );
  }
  if (isMap(a) && isMap(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((k) => has(b, k) && jsonEqual(a[k], b[k]))
    );
  }
  return false;
}
