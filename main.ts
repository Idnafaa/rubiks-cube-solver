// A 3x3x3 solver for rubiks-cube-solver-01: Herbert Kociemba's two-phase
// algorithm, written from the algorithm's description for this entry.
//
// The cube is kept as corner/edge cubies (position + orientation).  Phase 1
// drives the cube into the subgroup where every corner and edge is oriented
// and the four middle-slice edges sit in the slice; phase 2 finishes inside
// that subgroup, where only U, D, R2, F2, L2 and B2 moves are needed.  Both
// phases are depth-first searches guided by small pruning tables built once
// at start-up, so the run is fully deterministic: the search spends a fixed
// number of nodes per cube and never looks at the clock.
//
// Scoring is per the kit: a solution of par moves or fewer earns 1,000
// points, longer ones earn 200 + 800 * (par / moves)^2, so the search keeps
// every shorter solution it finds until its node budget runs out.
//
// Usage (the harness runs `node /bot/main.ts`):
//   MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// ------------------------------------------------------------------ geometry

const FACES = 'URFDLB';

// One clockwise quarter turn of a face, as the cubies it moves: for each
// slot, the slot whose cubie arrives there, and the twist (corners, mod 3)
// or flip (edges, mod 2) that cubie gains.  Corners are ordered URF UFL ULB
// UBR DFR DLF DBL DRB; edges UR UF UL UB DR DF DL DB FR FL BL BR.
const QUARTER = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // U
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // R
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] }, // F
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // D
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // L
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] }, // B
];

export const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

export function freshCube() {
  return {
    cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
}

export function quarterTurn(c, f) {
  const q = QUARTER[f];
  const cp = new Array(8); const co = new Array(8);
  const ep = new Array(12); const eo = new Array(12);
  for (let i = 0; i < 8; i++) { cp[i] = c.cp[q.cp[i]]; co[i] = (c.co[q.cp[i]] + q.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { ep[i] = c.ep[q.ep[i]]; eo[i] = (c.eo[q.ep[i]] + q.eo[i]) % 2; }
  c.cp = cp; c.co = co; c.ep = ep; c.eo = eo;
}

// Move numbers are face * 3 + power (0 quarter, 1 half, 2 counter-quarter).
export function applyMove(c, m) {
  const f = (m / 3) | 0;
  for (let k = 0; k <= m % 3; k++) quarterTurn(c, f);
}

// ------------------------------------------------------------- facelet input

// Facelet indices (face order U R F D L B, nine per face, row by row as seen
// from outside).  Each corner lists its three facelets, each edge its two,
// in the order the cubie's own colours are named below.
const CORNER_SPOTS = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_SPOTS = [
  [5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25],
  [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_NAMES = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_NAMES = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

// The 54-letter facelet string (Kociemba order) as cubies, or null.
export function parseCube(text) {
  const s = text.trim();
  if (!/^[URFDLB]{54}$/.test(s)) return null;
  for (let f = 0; f < 6; f++) if (s[f * 9 + 4] !== FACES[f]) return null;
  const cp = new Array(8); const co = new Array(8);
  const ep = new Array(12); const eo = new Array(12);
  const seenC = new Set(); const seenE = new Set();
  for (let i = 0; i < 8; i++) {
    const spot = CORNER_SPOTS[i];
    const letters = [s[spot[0]], s[spot[1]], s[spot[2]]];
    const ori = letters.findIndex((ch) => ch === 'U' || ch === 'D');
    if (ori < 0) return null;
    const key = letters[ori] + letters[(ori + 1) % 3] + letters[(ori + 2) % 3];
    const j = CORNER_NAMES.indexOf(key);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j); cp[i] = j; co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const spot = EDGE_SPOTS[i];
    let j = EDGE_NAMES.indexOf(s[spot[0]] + s[spot[1]]);
    let o = 0;
    if (j < 0) { j = EDGE_NAMES.indexOf(s[spot[1]] + s[spot[0]]); o = 1; }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j); ep[i] = j; eo[i] = o;
  }
  return { cp, co, ep, eo };
}

export const cornerParity = (cp) => {
  let s = 0;
  for (let i = 7; i >= 1; i--) for (let j = i - 1; j >= 0; j--) if (cp[j] > cp[i]) s++;
  return s % 2;
};

// --------------------------------------------------------------- coordinates

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040];

// Corner twist as a base-3 number over the first seven corners (0..2186);
// the eighth corner's twist follows from the total being 0 mod 3.
export function twistOf(co) { let v = 0; for (let i = 0; i < 7; i++) v = v * 3 + co[i]; return v; }
export function setTwist(c, v) {
  let sum = 0;
  for (let i = 6; i >= 0; i--) { c.co[i] = v % 3; sum += c.co[i]; v = (v / 3) | 0; }
  c.co[7] = (3 - (sum % 3)) % 3;
}

// Edge flip as a base-2 number over the first eleven edges (0..2047).
export function flipOf(eo) { let v = 0; for (let i = 0; i < 11; i++) v = v * 2 + eo[i]; return v; }
export function setFlip(c, v) {
  let sum = 0;
  for (let i = 10; i >= 0; i--) { c.eo[i] = v % 2; sum += c.eo[i]; v = (v / 2) | 0; }
  c.eo[11] = (2 - (sum % 2)) % 2;
}

function binom(n, k) {
  if (k < 0 || k > n) return 0;
  if (k > n - k) k = n - k;
  let r = 1;
  for (let i = 0; i < k; i++) { r *= n - i; r /= i + 1; }
  return r;
}

// Combinadic rank of an ascending slot list: sum of C(slot_j, j + 1).
function combRank(slots) {
  let r = 0;
  for (let j = 0; j < slots.length; j++) r += binom(slots[j], j + 1);
  return r;
}

// Inverse of combRank: the ascending slot list of length k below n.
function combUnrank(rank, k, n) {
  const slots = new Array(k);
  let r = rank;
  for (let j = k - 1; j >= 0; j--) {
    let s = j;
    while (binom(s + 1, j + 1) <= r) s++;
    slots[j] = s;
    r -= binom(s, j + 1);
  }
  return slots;
}

// The same rank counted from the far end of the slots: the rank of a slot
// list is the sum of C(n - 1 - slot, k - j) over its entries.  The list of
// the last k slots then scores 0, which is what the slice coordinate
// needs: the four middle-slice edges sitting in the last four slots (the
// slice) is the home position, rank 0.
export function combRankEnd(slots, n) {
  const k = slots.length;
  let r = 0;
  for (let j = 0; j < k; j++) r += binom(n - 1 - slots[j], k - j);
  return r;
}

// Inverse of combRankEnd.  The j-th slot is the smallest one whose term
// still fits in the rank left, given the slots already fixed before it.
export function combUnrankEnd(rank, k, n) {
  const slots = new Array(k);
  let r = rank;
  let low = 0;
  for (let j = 0; j < k; j++) {
    let s = low;
    while (binom(n - 1 - s, k - j) > r) s++;
    slots[j] = s;
    r -= binom(n - 1 - s, k - j);
    low = s + 1;
  }
  return slots;
}

// Lehmer code of a permutation of 0..k-1.
function lehmerRank(order) {
  let r = 0;
  for (let i = 0; i < order.length; i++) {
    let smaller = 0;
    for (let j = i + 1; j < order.length; j++) if (order[j] < order[i]) smaller++;
    r = r * (order.length - i) + smaller;
  }
  return r;
}

function lehmerUnrank(rank, k) {
  const pool = [];
  for (let i = 0; i < k; i++) pool.push(i);
  const out = new Array(k);
  let r = rank;
  for (let i = k; i >= 1; i--) {
    const f = FACT[i - 1];
    const idx = (r / f) | 0;
    out[k - i] = pool.splice(idx, 1)[0];
    r %= f;
  }
  return out;
}

// One number for where a run of cubies sits and in what order: the
// combinadic rank of the slots holding cubies lo..hi, times k!, plus the
// Lehmer code of those cubies in slot order.  With fromEnd the rank counts
// from the far end, so the last k slots score 0.
export function permCoord(perm, lo, hi, total, fromEnd = false) {
  const k = hi - lo + 1;
  const slots = []; const order = [];
  for (let s = 0; s < total; s++) {
    const v = perm[s];
    if (v >= lo && v <= hi) { slots.push(s); order.push(v - lo); }
  }
  const rank = fromEnd ? combRankEnd(slots, total) : combRank(slots);
  return rank * FACT[k] + lehmerRank(order);
}

// Inverse of permCoord.  With fill, the remaining slots take the cubies
// outside lo..hi in increasing order; without it they stay -1.
export function permSet(perm, lo, hi, total, coord, fill, fromEnd = false) {
  const k = hi - lo + 1;
  const f = FACT[k];
  const order = lehmerUnrank(coord % f, k);
  const slots = fromEnd
    ? combUnrankEnd((coord / f) | 0, k, total)
    : combUnrank((coord / f) | 0, k, total);
  for (let s = 0; s < total; s++) perm[s] = -1;
  for (let j = 0; j < k; j++) perm[slots[j]] = lo + order[j];
  if (fill) {
    let next = 0;
    for (let s = 0; s < total; s++) {
      if (perm[s] !== -1) continue;
      while (next >= lo && next <= hi) next++;
      perm[s] = next++;
    }
  }
}

// ------------------------------------------------------------ tables (once)

// Phase 2's moves: U, U2, U', R2, F2, D, D2, D', L2, B2.
export const MOVES2 = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];
const IN_MOVES2 = new Uint8Array(18);
for (const m of MOVES2) IN_MOVES2[m] = 1;

const N_TWIST = 2187, N_FLIP = 2048, N_SLICE = 11880, N_SLICE_POS = 495;
const N_CORNER6 = 20160, N_EDGE6 = 20160, N_EDGE3 = 1320;

export let twistT, flipT, sliceT, slicePosT, cornerT, urtoulT, ubtodfT, edgeT, mergeT;
export let pruneFlip, pruneTwist, pruneCorner, pruneEdge;

// A move table: for every value of a coordinate and every move, the value
// after the move.  Built by setting a cube to the value, turning one face
// three times (quarter, half, counter-quarter) and reading back.
function buildMoveTable(size, setter, getter, mask) {
  const table = new Int32Array(size * 18);
  const cube = freshCube();
  for (let v = 0; v < size; v++) {
    setter(cube, v);
    for (let f = 0; f < 6; f++) {
      for (let p = 0; p < 3; p++) {
        quarterTurn(cube, f);
        const m = f * 3 + p;
        if (mask[m]) table[v * 18 + m] = getter(cube);
      }
      quarterTurn(cube, f); // fourth turn restores the cube
    }
  }
  return table;
}

const ALL_MOVES = new Uint8Array(18).fill(1);
const PHASE2_MOVES = new Uint8Array(18);
for (const m of MOVES2) PHASE2_MOVES[m] = 1;

export function buildTables() {
  twistT = buildMoveTable(N_TWIST, (c, v) => setTwist(c, v), (c) => twistOf(c.co), ALL_MOVES);
  flipT = buildMoveTable(N_FLIP, (c, v) => setFlip(c, v), (c) => flipOf(c.eo), ALL_MOVES);
  sliceT = buildMoveTable(N_SLICE, (c, v) => permSet(c.ep, 8, 11, 12, v, true, true), (c) => permCoord(c.ep, 8, 11, 12, true), ALL_MOVES);
  cornerT = buildMoveTable(N_CORNER6, (c, v) => permSet(c.cp, 0, 5, 8, v, true), (c) => permCoord(c.cp, 0, 5, 8), ALL_MOVES);
  urtoulT = buildMoveTable(N_EDGE3, (c, v) => permSet(c.ep, 0, 2, 12, v, true), (c) => permCoord(c.ep, 0, 2, 12), ALL_MOVES);
  ubtodfT = buildMoveTable(N_EDGE3, (c, v) => permSet(c.ep, 3, 5, 12, v, true), (c) => permCoord(c.ep, 3, 5, 12), ALL_MOVES);
  // Edge coordinate of phase 2 (edges UR..DF among the eight non-slice
  // slots): only the ten phase-2 moves ever apply to it.
  edgeT = buildMoveTable(N_EDGE6, (c, v) => permSet(c.ep, 0, 5, 12, v, true), (c) => permCoord(c.ep, 0, 5, 12), PHASE2_MOVES);

  // Where the four slice edges sit after a move depends only on where they
  // sat, not which is where: the position part of the slice coordinate.
  slicePosT = new Int32Array(N_SLICE_POS * 18);
  for (let s = 0; s < N_SLICE_POS; s++) {
    for (let m = 0; m < 18; m++) slicePosT[s * 18 + m] = (sliceT[s * 24 * 18 + m] / 24) | 0;
  }

  // Merge the two edge halves (UR..UL and UB..DF, each at most 335 inside
  // phase 2) into the phase-2 edge coordinate.
  mergeT = new Int32Array(336 * 336).fill(-1);
  const a = freshCube(); const b = freshCube();
  for (let x = 0; x < 336; x++) {
    for (let y = 0; y < 336; y++) {
      permSet(a.ep, 0, 2, 12, x, false);
      permSet(b.ep, 3, 5, 12, y, false);
      let ok = true;
      for (let s = 0; s < 8; s++) {
        if (a.ep[s] !== -1) {
          if (b.ep[s] !== -1) { ok = false; break; }
          b.ep[s] = a.ep[s];
        }
      }
      mergeT[x * 336 + y] = ok ? permCoord(b.ep, 0, 5, 12) : -1;
    }
  }

  pruneFlip = buildPrune1(flipT, N_FLIP);
  pruneTwist = buildPrune1(twistT, N_TWIST);
  pruneCorner = buildPrune2(cornerT);
  pruneEdge = buildPrune2(edgeT);
}

// Breadth-first distances of (coordinate, slice position) from solved,
// over all 18 moves.  State packs as coordinate * 495 + slice position.
function buildPrune1(coordT, coordN) {
  const S = N_SLICE_POS;
  const size = coordN * S;
  const dist = new Uint8Array(size).fill(255);
  dist[0] = 0;
  const queue = new Int32Array(size);
  let head = 0; let tail = 1;
  queue[0] = 0;
  while (head < tail) {
    const s = queue[head++];
    const d = dist[s] + 1;
    const coord = (s / S) | 0;
    const slice = s % S;
    const baseC = coord * 18;
    const baseS = slice * 18;
    for (let m = 0; m < 18; m++) {
      const t = coordT[baseC + m] * S + slicePosT[baseS + m];
      if (dist[t] === 255) { dist[t] = d; queue[tail++] = t; }
    }
  }
  return dist;
}

// Breadth-first distances of (coordinate, slice permutation, corner parity)
// from solved, over the ten phase-2 moves.  State packs as
// (coordinate * 24 + slice permutation) * 2 + parity.
function buildPrune2(coordT) {
  const size = N_CORNER6 * 24 * 2;
  const dist = new Uint8Array(size).fill(255);
  dist[0] = 0;
  const queue = new Int32Array(size);
  let head = 0; let tail = 1;
  queue[0] = 0;
  while (head < tail) {
    const s = queue[head++];
    const d = dist[s] + 1;
    const parity = s & 1;
    const tmp = s >> 1;
    const slice2 = tmp % 24;
    const coord = (tmp / 24) | 0;
    const baseC = coord * 18;
    const baseS = slice2 * 18;
    for (let k = 0; k < 10; k++) {
      const m = MOVES2[k];
      const nc = coordT[baseC + m];
      const ns = sliceT[baseS + m] % 24;
      const np = parity ^ (m % 3 === 1 ? 0 : 1);
      const t = (nc * 24 + ns) * 2 + np;
      if (dist[t] === 255) { dist[t] = d; queue[tail++] = t; }
    }
  }
  return dist;
}

// ------------------------------------------------------------------ search

// Search nodes spent on one cube; a fixed budget keeps the run
// deterministic (no clock) and inside the 60-second wall for the set.
// 30M nodes saturates the search on the practice set (same score as 50M)
// at about 20 seconds of search on one CPU, tables excluded.
export const NODE_BUDGET = 30000000;

export function solveCube(start, budget, stopAfterFirst) {
  let best = null;
  let bestLen = 23; // longer than any solution we will accept (max 22)
  let spent = 0;
  let stop = false;
  const path = new Int8Array(48);

  const dist1 = (flip, twist, slicePos) => {
    const a = pruneFlip[flip * N_SLICE_POS + slicePos];
    const b = pruneTwist[twist * N_SLICE_POS + slicePos];
    return a > b ? a : b;
  };
  const dist2 = (edge, corner, slice2, parity) => {
    const a = pruneEdge[(edge * 24 + slice2) * 2 + parity];
    const b = pruneCorner[(corner * 24 + slice2) * 2 + parity];
    return a > b ? a : b;
  };

  // Phase 2: finish inside the subgroup.  `depth` counts from the start of
  // phase 1, so path[depth..] is the phase-2 tail.
  function phase2(depth, togo, edge, corner, slice2, parity, last) {
    if (++spent > budget) { stop = true; return false; }
    if (togo === 0) return dist2(edge, corner, slice2, parity) === 0;
    if (dist2(edge, corner, slice2, parity) > togo) return false;
    for (let k = 0; k < 10; k++) {
      const m = MOVES2[k];
      const f = (m / 3) | 0;
      if (last !== 6 && (f === last || last - f === 3)) continue;
      path[depth] = m;
      const ns = sliceT[slice2 * 18 + m] % 24;
      if (phase2(depth + 1, togo - 1,
        edgeT[edge * 18 + m], cornerT[corner * 18 + m], ns,
        parity ^ (m % 3 === 1 ? 0 : 1), f)) return true;
      if (stop) return false;
    }
    return false;
  }

  // From a phase-1 end state, try phase-2 lengths from the lower bound up
  // while the total stays under the best so far.
  function startPhase2(d1, corner, urtoul, ubtodf, sliceCoord, parity) {
    const edge = mergeT[urtoul * 336 + ubtodf];
    if (edge < 0) return; // incompatible halves; never for a real cube
    const slice2 = sliceCoord % 24;
    const last = d1 === 0 ? 6 : (path[d1 - 1] / 3) | 0;
    const d2min = dist2(edge, corner, slice2, parity);
    for (let d2 = d2min; d1 + d2 < bestLen; d2++) {
      if (phase2(d1, d2, edge, corner, slice2, parity, last)) {
        best = Array.from(path.subarray(0, d1 + d2));
        bestLen = d1 + d2;
        if (stopAfterFirst) stop = true;
        return;
      }
      if (stop) return;
    }
  }

  // Phase 1: iterative deepening toward the subgroup.  A path may not turn
  // the same face twice running, and opposite faces only in the order
  // U D, R L, F B, so no search step undoes or duplicates the last one.
  function phase1(depth, togo, flip, twist, sliceCoord, corner, urtoul, ubtodf, parity, last) {
    if (++spent > budget) { stop = true; return; }
    if (togo === 0) {
      if (flip === 0 && twist === 0 && sliceCoord < 24) {
        // Skip a phase-1 tail that is itself a phase-2 move: the same
        // solution is found with that move opening phase 2 instead.
        if (depth === 0 || !IN_MOVES2[path[depth - 1]]) {
          startPhase2(depth, corner, urtoul, ubtodf, sliceCoord, parity);
        }
      }
      return;
    }
    if (dist1(flip, twist, (sliceCoord / 24) | 0) > togo) return;
    for (let m = 0; m < 18; m++) {
      const f = (m / 3) | 0;
      if (last !== 6 && (f === last || last - f === 3)) continue;
      path[depth] = m;
      phase1(depth + 1, togo - 1,
        flipT[flip * 18 + m], twistT[twist * 18 + m], sliceT[sliceCoord * 18 + m],
        cornerT[corner * 18 + m], urtoulT[urtoul * 18 + m], ubtodfT[ubtodf * 18 + m],
        parity ^ (m % 3 === 1 ? 0 : 1), f);
      if (stop) return;
    }
  }

  // Every cube reaches the subgroup within 12 moves, and a total under the
  // best so far needs a phase-1 depth under it, so neither bound can cut a
  // better solution off.
  for (let d1 = 0; d1 <= 12 && d1 < bestLen && !stop; d1++) {
    phase1(0, d1, start.flip, start.twist, start.slice, start.corner,
      start.urtoul, start.ubdf, start.parity, 6);
  }
  return best;
}

// -------------------------------------------------------------------- driver

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// The driver runs only when this file is the entry point, so the solver
// can be imported for testing without solving a set.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  buildTables();

  for (const id of readdirSync(INPUT_DIR).sort()) {
    const cube = parseCube(readFileSync(join(INPUT_DIR, id, 'cube.txt'), 'utf8'));
    if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
    const start = {
      flip: flipOf(cube.eo),
      twist: twistOf(cube.co),
      slice: permCoord(cube.ep, 8, 11, 12, true),
      corner: permCoord(cube.cp, 0, 5, 8),
      urtoul: permCoord(cube.ep, 0, 2, 12),
      ubdf: permCoord(cube.ep, 3, 5, 12),
      parity: cornerParity(cube.cp),
    };
    let moves = solveCube(start, NODE_BUDGET, false);
    if (moves === null) moves = solveCube(start, 30000000, true); // rescue pass
    if (moves === null) moves = []; // valid format, scores 0; unreachable in practice
    mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
    writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), moves.map(moveName).join(' ') + '\n');
  }
}
