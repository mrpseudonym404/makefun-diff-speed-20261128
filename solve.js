// solve.js — a faster drop-in for makefun-diff 1.0.0.
//
// Same answers as makefun-diff 1.0.0, bit for bit: the same tokenization (split
// on '\n' only, a '\r' is part of its line), the same longest-common-prefix then
// longest-common-suffix trim, the same forward greedy Myers search (a deletion
// wins a tie), and the same patch format (3 lines of context, hunks merged
// across gaps of at most 6 kept lines, '%' after a line with no newline).
//
// The speed comes from the representation, not from a different algorithm:
// lines are interned to small integers once (one shared Map, so an equality
// test is one integer compare), the search keeps only the furthest point per
// diagonal in a flat Int32Array trace (no object per step), and the edit
// script is recovered by walking that trace backwards. No allocation happens
// inside the search loop.

const CONTEXT = 3;
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** Reusable trace buffer for the Myers search; grows, never shrinks. */
let trace = new Int32Array(1024);
let traceCap = 1024;

function ensureTrace(needed) {
  if (needed <= traceCap) return;
  let cap = traceCap;
  while (cap < needed) cap *= 2;
  const next = new Int32Array(cap);
  next.set(trace.subarray(0, traceCap));
  trace = next;
  traceCap = cap;
}

/**
 * A text's lines as integer ids, plus the line strings for the patch output.
 * Lines are cut after every '\n'; a last line with no '\n' is a line too.
 * Equal lines (same code units, newline included) share one id.
 */
function tokenize(text, map) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const count = last + (parts[last] !== '' ? 1 : 0);
  const ids = new Int32Array(count);
  const strs = new Array(count);
  for (let i = 0; i < last; i++) {
    const line = parts[i] + '\n';
    strs[i] = line;
    let id = map.get(line);
    if (id === undefined) {
      id = map.size;
      map.set(line, id);
    }
    ids[i] = id;
  }
  if (parts[last] !== '') {
    const line = parts[last];
    strs[last] = line;
    let id = map.get(line);
    if (id === undefined) {
      id = map.size;
      map.set(line, id);
    }
    ids[last] = id;
  }
  return { ids, strs };
}

/**
 * The edit runs of the middle slices, as [{ kind, count }] in order.
 * a and b are the interned id arrays; the middle is a[a0 + 0..n), b[b0 + 0..m).
 * X[d][k] is the old lines consumed after the snake on diagonal k at d edits
 * (-1 = unreachable); row d sits at d*d, slot k at d*d + k + d.
 */
function myers(a, b, a0, b0, n, m) {
  // d = 0: the opening snake.
  let x = 0;
  let y = 0;
  while (x < n && y < m && a[a0 + x] === b[b0 + y]) {
    x++;
    y++;
  }
  ensureTrace(1);
  trace[0] = x;
  if (x === n && y === m) return x > 0 ? [{ kind: KEEP, count: x }] : [];

  let D = -1;
  let kF = 0;
  const maxEdit = n + m;
  outer: for (let d = 1; d <= maxEdit; d++) {
    ensureTrace((d + 1) * (d + 1));
    const row = d * d;
    const prev = (d - 1) * (d - 1);
    for (let k = -d; k <= d; k += 2) {
      // Predecessors: deletion from k-1, insertion from k+1 (both from row d-1).
      // A diagonal outside [-(d-1), d-1] has no predecessor: it is missing, not 0.
      const xDel = k > -d ? trace[prev + (k - 1) + (d - 1)] : -1;
      const xIns = k < d ? trace[prev + (k + 1) + (d - 1)] : -1;
      const canDel = xDel !== -1 && xDel < n;
      const canIns = xIns !== -1 && xIns - 1 - k < m;
      if (!canDel && !canIns) {
        trace[row + k + d] = -1;
        continue;
      }
      // Furthest into the old text wins; a deletion wins a tie.
      const byDel = canDel ? xDel + 1 : -2;
      const byIns = canIns ? xIns : -2;
      const del = byDel >= byIns;
      x = del ? xDel + 1 : xIns;
      y = x - k;
      while (x < n && y < m && a[a0 + x] === b[b0 + y]) {
        x++;
        y++;
      }
      trace[row + k + d] = x;
      if (x === n && y === m) {
        D = d;
        kF = k;
        break outer;
      }
    }
  }
  if (D < 0) throw new Error('solve.js: the search ended without reaching both ends');

  // Walk the trace backwards from the known endpoint (n old lines, kF).
  // Each step re-derives the forward choice from row d-1, so the walk retraces
  // the exact path the forward search kept.
  const rev = [];
  let xCur = n;
  let k = kF;
  for (let d = D; d >= 1; d--) {
    const prev = (d - 1) * (d - 1);
    const xDel = k > -d ? trace[prev + (k - 1) + (d - 1)] : -1;
    const xIns = k < d ? trace[prev + (k + 1) + (d - 1)] : -1;
    const canDel = xDel !== -1 && xDel < n;
    const canIns = xIns !== -1 && xIns - 1 - k < m;
    const byDel = canDel ? xDel + 1 : -2;
    const byIns = canIns ? xIns : -2;
    const del = byDel >= byIns;
    const xPre = del ? xDel + 1 : xIns;
    const snake = xCur - xPre;
    if (snake > 0) rev.push({ kind: KEEP, count: snake });
    rev.push({ kind: del ? DELETE : INSERT, count: 1 });
    xCur = del ? xDel : xIns;
    k = del ? k - 1 : k + 1;
  }
  if (xCur > 0) rev.push({ kind: KEEP, count: xCur });

  // Reverse into forward order, merging adjacent runs of one kind.
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const r = rev[i];
    const last = runs.length > 0 ? runs[runs.length - 1] : undefined;
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, and '%' when it had no newline. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** The patch of the two texts' lines, from the edit runs in order. */
function buildPatch(aStr, bStr, runs, N, M) {
  // The change runs: stretches of deletions and insertions between kept lines.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes.length > 0 ? changes[changes.length - 1] : undefined;
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.length > 0 ? hunks[hunks.length - 1] : undefined;
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${N} new=${M} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, N - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', aStr[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', aStr[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', bStr[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', aStr[at]));
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input { old, new }. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('solve.js: the input is { old, new }, two strings');
  }
  const map = new Map();
  const a = tokenize(input.old, map);
  const b = tokenize(input.new, map);
  const aIds = a.ids;
  const bIds = b.ids;
  const N = aIds.length;
  const M = bIds.length;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < N && prefix < M && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < N - prefix && suffix < M - prefix && aIds[N - 1 - suffix] === bIds[M - 1 - suffix]) suffix++;

  const midRuns = myers(aIds, bIds, prefix, prefix, N - suffix - prefix, M - suffix - prefix);
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  for (const r of midRuns) runs.push(r);
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });
  return buildPatch(a.strs, b.strs, runs, N, M);
}

export default { run };
