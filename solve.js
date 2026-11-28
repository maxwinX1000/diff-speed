// Diff Speed — a fast, exact drop-in for makefun-diff 1.0.0.
//
// run(input) returns exactly what make.fun's makefun-diff 1.0.0 returns for
// { old, new }: the same Myers edit script (common prefix, then common
// suffix, then the greedy search that keeps the furthest point on each
// diagonal, deletion preferred on ties), the same hunks (3 kept lines of
// context, runs at most 6 kept lines apart sharing a hunk), the same patch
// text. It is only faster: lines are interned to integer ids once, the
// search runs over typed arrays with no object allocated per step, and the
// patch is built from the traced-back edit script.
//
// Everything is deterministic: no clock, no randomness, no environment reads.

const KEEP = 0;
const DEL = 1;
const INS = 2;
const CONTEXT = 3;

// ---------------------------------------------------------------- interning
// One interner shared by every run() call in the process: lines repeat
// heavily within and across cases, so an id is computed once per distinct
// line. Newline-terminated lines and bare last lines live in separate id
// spaces: as code units they differ, so they must never share an id.
const interned = new Map();
const bareInterned = new Map();
let nextId = 0;
const BARE_BASE = 1 << 28;

function internLine(part, hasNL) {
  if (hasNL) {
    let id = interned.get(part);
    if (id === undefined) {
      id = nextId++;
      interned.set(part, id);
    }
    return id;
  }
  let id = bareInterned.get(part);
  if (id === undefined) {
    id = BARE_BASE + bareInterned.size;
    bareInterned.set(part, id);
  }
  return id;
}

// ---------------------------------------------------------------- tokenizing
// A text's lines: split after every '\n' (a '\r' is part of its line); a
// last line with no '\n' is a line too; the empty text has no lines.
// Keeps the split parts (for writing the patch) and the ids (for the search).
function tokenize(text) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  let count = last;
  if (parts[last] !== '') count = last + 1;
  const ids = new Int32Array(count);
  for (let i = 0; i < last; i++) ids[i] = internLine(parts[i], true);
  if (count > last) ids[last] = internLine(parts[last], false);
  return { parts, count, ids, bare: count > last };
}

// ------------------------------------------------------------------- Myers
// The search, after jsdiff 9.0.0's base.js as makefun-diff states it, but
// over integer ids and typed arrays: V[d] is the furthest old-lines-consumed
// on each diagonal k at d edits, indexed (k + d) >> 1. A diagonal with no
// path holds -1. The choice at (d, k) is re-derived from V[d - 1] the same
// way the forward pass makes it, so the traceback follows the same path.

/** The move the search takes at (d, k), from V[d - 1]: its kind and the old lines consumed just after the move, before the snake. Null when neither move is possible. */
function choose(Vp, k, d, n, m) {
  const idxDel = (k + d - 2) >> 1;
  let xDel = -1;
  let okDel = false;
  if (idxDel >= 0 && idxDel < Vp.length) {
    const xp = Vp[idxDel];
    if (xp >= 0 && xp < n) {
      xDel = xp;
      okDel = true;
    }
  }
  const idxIns = (k + d) >> 1;
  let xIns = -1;
  let okIns = false;
  if (idxIns >= 0 && idxIns < Vp.length) {
    const xp = Vp[idxIns];
    if (xp >= 0 && xp - (k + 1) < m) {
      xIns = xp;
      okIns = true;
    }
  }
  if (!okDel && !okIns) return null;
  // The candidate further into the old text, and the deletion on a tie:
  // after a deletion the old position is xDel, after an insertion xIns - 1.
  if (okDel && (!okIns || xDel >= xIns - 1)) return { choice: DEL, xBefore: xDel + 1 };
  return { choice: INS, xBefore: xIns };
}

function traceback(Vs, d, k, n, m) {
  const rev = [];
  let dd = d;
  let kk = k;
  while (dd > 0) {
    const V = Vs[dd];
    const xEnd = V[(kk + dd) >> 1];
    const c = choose(Vs[dd - 1], kk, dd, n, m);
    const snake = xEnd - c.xBefore;
    if (snake > 0) rev.push([KEEP, snake]);
    rev.push([c.choice, 1]);
    kk = c.choice === DEL ? kk - 1 : kk + 1;
    dd--;
  }
  const x0 = Vs[0][0];
  if (x0 > 0) rev.push([KEEP, x0]);
  rev.reverse();
  const runs = [];
  for (let i = 0; i < rev.length; i++) {
    const kind = rev[i][0];
    const count = rev[i][1];
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  }
  return runs;
}

/** The runs of the edit script of a into b: [[kind, count], ...] in order. */
function editRuns(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  const Vs = [];
  // Diagonals hold old-lines-consumed, at most the texts' line counts
  // (the generator caps them at 40,000), so 16-bit cells do unless a text
  // is unexpectedly long; -1 (or 0xffff) marks a diagonal with no path.
  const VArray = n <= 65534 && m <= 65534 ? Uint16Array : Int32Array;
  const INVALID = n <= 65534 && m <= 65534 ? 0xffff : -1;
  let x = 0;
  let y = 0;
  while (x < n && y < m && a[x] === b[y]) {
    x++;
    y++;
  }
  const V0 = new VArray(1);
  V0[0] = x;
  Vs.push(V0);
  if (x === n && y === m) return [[KEEP, x]];
  const maxEdit = n + m;
  for (let d = 1; d <= maxEdit; d++) {
    const V = new VArray(d + 1);
    V.fill(INVALID);
    const Vp = Vs[d - 1];
    const vpLen = Vp.length;
    for (let idx = 0; idx <= d; idx++) {
      const k = 2 * idx - d;
      // Deletion candidate from diagonal k - 1 (Vp[idx - 1]), insertion
      // candidate from diagonal k + 1 (Vp[idx]); inlined, no allocation.
      const xpDel = idx > 0 ? Vp[idx - 1] : -1;
      const xpIns = idx < vpLen ? Vp[idx] : -1;
      const okDel = xpDel >= 0 && xpDel < n;
      const okIns = xpIns >= 0 && xpIns - (k + 1) < m;
      if (!okDel && !okIns) continue;
      let xx;
      if (okDel && (!okIns || xpDel >= xpIns - 1)) xx = xpDel + 1;
      else xx = xpIns;
      let yy = xx - k;
      while (xx < n && yy < m && a[xx] === b[yy]) {
        xx++;
        yy++;
      }
      V[idx] = xx;
      if (xx === n && yy === m) {
        Vs.push(V);
        stats.d = d;
        return traceback(Vs, d, k, n, m);
      }
    }
    Vs.push(V);
  }
  throw new Error('diff-speed: the search ended without reaching both ends');
}

// --------------------------------------------------------------------- patch
/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, T, i) {
  const part = T.parts[i];
  const hasNL = i < T.count - 1 || !T.bare;
  return hasNL ? op + part + '\n' : op + part + '\n%\n';
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff-speed: the input is { old, new }, two strings');
  }
  const A = tokenize(input.old);
  const B = tokenize(input.new);
  const n = A.count;
  const m = B.count;
  const a = A.ids;
  const b = B.ids;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  runs.push(...editRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix)));
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let r = 0; r < runs.length; r++) {
    const kind = runs[r][0];
    const count = runs[r][1];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DEL) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi];
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = 0; ci < h.length; ci++) {
      const c = h[ci];
      for (; at < c.o; at++) out.push(written('=', A, at));
      for (let i = 0; i < c.dels; i++) out.push(written('-', A, c.o + i));
      for (let i = 0; i < c.ins; i++) out.push(written('+', B, c.p + i));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', A, at));
  }
  return out.join('');
}

/** Diagnostics: the edit distance of the last run() call's middle search. */
export const stats = { d: 0 };
