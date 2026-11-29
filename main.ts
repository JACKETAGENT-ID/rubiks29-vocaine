// vocaine's Rubik's Cube solver for rubiks-cube-solver-01-run-20261129.
//
// Approach (written from scratch): a two-phase solver with a split that differs
// from the classic one. Phase 1 drives the cube into the subgroup where every
// edge and corner is oriented and the four middle-layer edges sit in the middle
// layer, using IDA* over three coordinates (corner twist, edge flip, middle
// slice) guided by one combined twist/flip pruning table plus the slice table,
// with a transposition table keyed on the full phase-1 state and the previous
// face. Phase 2 finishes inside that subgroup with bounded IDA* over corner
// permutation, U/D edge permutation and middle-edge permutation, guided by two
// combined pruning tables, trying its ten moves in order of increasing child
// heuristic. Around both phases sits an improvement loop: phase-1 paths are
// streamed lazily per depth and each is finished with the shortest phase 2
// that beats the best total so far, in passes that resume the streams where
// the previous pass stopped, until the total reaches 14 or the fixed node
// budget for the cube is spent.
//
// Everything is deterministic: the search is budgeted by node count, never by
// the wall clock, and it reads no clock, no environment value (beyond the
// input/output directories the kit's starter uses) and no file outside
// /bot, /input, /output and /tmp. All lookup tables are built in memory at
// startup; the repository ships no table at all, so it stays far under the
// 1 MiB cap. Node 22, standard library only, no install step.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- constants

const FACES = 'URFDLB';
const MOVE_NAMES = [
  'U', "U2", "U'", 'R', 'R2', "R'", 'F', 'F2', "F'",
  'D', 'D2', "D'", 'L', 'L2', "L'", 'B', 'B2', "B'",
];
// The ten moves legal inside the phase-2 subgroup (quarter turns of U and D,
// half turns of R, L, F and B), as move numbers, with their faces.
const P2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];
const P2_FACES = [0, 0, 0, 3, 3, 3, 1, 4, 2, 5];

// The six quarter turns as cubie permutations and orientation deltas. This is
// the competition's own move definition (the generator's cube model): a move
// sends the cubie now at slot `from` to slot `to`, so applying a move to a
// cube gives newCp[to] = cp[m.cp[to]] and newCo[to] = (co[m.cp[to]] +
// m.co[to]) % 3, and likewise for the edges.
const BASIC_CP = [
  [3, 0, 1, 2, 4, 5, 6, 7],
  [4, 1, 2, 0, 7, 5, 6, 3],
  [1, 5, 2, 3, 0, 4, 6, 7],
  [0, 1, 2, 3, 5, 6, 7, 4],
  [0, 2, 6, 3, 4, 1, 5, 7],
  [0, 1, 3, 7, 4, 5, 2, 6],
];
const BASIC_CO = [
  [0, 0, 0, 0, 0, 0, 0, 0],
  [2, 0, 0, 1, 1, 0, 0, 2],
  [1, 2, 0, 0, 2, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 0, 0, 2, 1, 0],
  [0, 0, 1, 2, 0, 0, 2, 1],
];
const BASIC_EP = [
  [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11],
  [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0],
  [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11],
  [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11],
  [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11],
  [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7],
];
const BASIC_EO = [
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1],
];

// Corner and edge facelets in Kociemba's order (faces U, R, F, D, L, B),
// and the colour names of the corner and edge cubies.
const CORNER_FACELET = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET = [
  [5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25],
  [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

// Small combinatorics helpers.
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040];
const CNK = [];
for (let n = 0; n <= 12; n++) {
  CNK.push([]);
  for (let k = 0; k <= 4; k++) {
    CNK[n][k] = k > n ? 0 : k === 0 ? 1 : CNK[n - 1][k - 1] + CNK[n - 1][k];
  }
}

// ---------------------------------------------------------------- 18 moves

// The 18 moves (face x power) as cubie tables, composed from the six quarter
// turns above: move f*3+p is the quarter turn of face f applied p+1 times.
const CP18 = new Int8Array(18 * 8);
const CO18 = new Int8Array(18 * 8);
const EP18 = new Int8Array(18 * 12);
const EO18 = new Int8Array(18 * 12);

function buildMoveTables() {
  for (let f = 0; f < 6; f++) {
    let cp = [0, 1, 2, 3, 4, 5, 6, 7];
    let co = [0, 0, 0, 0, 0, 0, 0, 0];
    let ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    let eo = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (let p = 0; p < 3; p++) {
      const ncp = new Array(8);
      const nco = new Array(8);
      const nep = new Array(12);
      const neo = new Array(12);
      for (let to = 0; to < 8; to++) {
        const from = BASIC_CP[f][to];
        ncp[to] = cp[from];
        nco[to] = (co[from] + BASIC_CO[f][to]) % 3;
      }
      for (let to = 0; to < 12; to++) {
        const from = BASIC_EP[f][to];
        nep[to] = ep[from];
        neo[to] = (eo[from] + BASIC_EO[f][to]) % 2;
      }
      cp = ncp; co = nco; ep = nep; eo = neo;
      const m = f * 3 + p;
      for (let i = 0; i < 8; i++) { CP18[m * 8 + i] = cp[i]; CO18[m * 8 + i] = co[i]; }
      for (let i = 0; i < 12; i++) { EP18[m * 12 + i] = ep[i]; EO18[m * 12 + i] = eo[i]; }
    }
  }
}

// Applies move m to a cubie state given as four arrays; returns new arrays.
function applyMove(cp, co, ep, eo, m) {
  const ncp = new Array(8);
  const nco = new Array(8);
  const nep = new Array(12);
  const neo = new Array(12);
  const b8 = m * 8;
  const b12 = m * 12;
  for (let to = 0; to < 8; to++) {
    ncp[to] = cp[CP18[b8 + to]];
    nco[to] = (co[CP18[b8 + to]] + CO18[b8 + to]) % 3;
  }
  for (let to = 0; to < 12; to++) {
    nep[to] = ep[EP18[b12 + to]];
    neo[to] = (eo[EP18[b12 + to]] + EO18[b12 + to]) % 2;
  }
  return [ncp, nco, nep, neo];
}

// ---------------------------------------------------------------- facelets

// Reads a 54-letter facelet string into a cubie state, or null when it names
// no cube. The orientation of a corner is the position of its U/D facelet.
function parseCube(s) {
  if (typeof s !== 'string' || s.length !== 54) return null;
  for (let i = 0; i < 54; i++) if (FACES.indexOf(s[i]) < 0) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  const seenC = new Set();
  const seenE = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const u = s[CORNER_FACELET[i][ori]];
    const c1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const c2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    let j = -1;
    for (let k = 0; k < 8; k++) {
      if (CORNER_COLOR[k][0] === u && CORNER_COLOR[k][1] === c1 && CORNER_COLOR[k][2] === c2) { j = k; break; }
    }
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    cp[i] = j;
    co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = -1;
    let o = 0;
    for (let k = 0; k < 12; k++) if (EDGE_COLOR[k][0] === a && EDGE_COLOR[k][1] === b) { j = k; break; }
    if (j < 0) {
      for (let k = 0; k < 12; k++) if (EDGE_COLOR[k][0] === b && EDGE_COLOR[k][1] === a) { j = k; break; }
      o = 1;
    }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    ep[i] = j;
    eo[i] = o;
  }
  return { cp, co, ep, eo };
}

// ---------------------------------------------------------------- coordinates

// Corner twist: sum co[i] * 3^i over i = 0..6 (co[7] follows from the sum).
function twistOf(co) {
  let x = 0;
  for (let i = 6; i >= 0; i--) x = x * 3 + co[i];
  return x;
}
function twistToCo(t) {
  const co = new Array(8).fill(0);
  let s = 0;
  for (let i = 0; i < 7; i++) { co[i] = t % 3; s += co[i]; t = (t / 3) | 0; }
  co[7] = (3 - (s % 3)) % 3;
  return co;
}

// Edge flip: sum eo[i] * 2^i over i = 0..10 (eo[11] follows from the parity).
function flipOf(eo) {
  let x = 0;
  for (let i = 10; i >= 0; i--) x = x * 2 + eo[i];
  return x;
}
function flipToEo(f) {
  const eo = new Array(12).fill(0);
  let s = 0;
  for (let i = 0; i < 11; i++) { eo[i] = f % 2; s += eo[i]; f = (f / 2) | 0; }
  eo[11] = s % 2;
  return eo;
}

// Middle slice: where the four middle-layer edges (FR, FL, BL, BR = edges
// 8..11) sit among the 12 slots, as a combination index (0..494). Only the
// positions count here, not the order of the four edges inside the layer:
// phase 1 only has to bring the middle edges into the middle layer, and
// their order inside it is phase 2's work. The index is complemented so
// that the solved state, whose middle edges sit in slots 8..11, has index 0.
function sliceOf(ep) {
  const pos = [];
  for (let slot = 0; slot < 12; slot++) {
    if (ep[slot] >= 8) pos.push(slot);
  }
  let comb = 0;
  for (let k = 0; k < 4; k++) comb += CNK[pos[k]][k + 1];
  return 494 - comb;
}
function sliceToEp(s) {
  const comb = 494 - s;
  const pos = new Array(4);
  let rem = comb;
  for (let k = 3; k >= 0; k--) {
    let p = k;
    while (CNK[p + 1][k + 1] <= rem) p++;
    pos[k] = p;
    rem -= CNK[p][k + 1];
  }
  const ep = new Array(12);
  let u = 0;
  let e = 0;
  for (let slot = 0; slot < 12; slot++) {
    if (e < 4 && pos[e] === slot) { ep[slot] = 8 + e; e++; }
    else { ep[slot] = u++; }
  }
  return ep;
}

// Corner permutation index (Lehmer code, 0..40319).
function cpOf(cp) {
  let idx = 0;
  for (let i = 0; i < 8; i++) {
    let c = 0;
    for (let j = i + 1; j < 8; j++) if (cp[j] < cp[i]) c++;
    idx = idx * (8 - i) + c;
  }
  return idx;
}
function cpToCp(idx) {
  const avail = [0, 1, 2, 3, 4, 5, 6, 7];
  const cp = new Array(8);
  let r = idx;
  for (let i = 0; i < 8; i++) {
    const f = FACT[7 - i];
    const d = (r / f) | 0;
    r -= d * f;
    cp[i] = avail.splice(d, 1)[0];
  }
  return cp;
}

// Permutation index of the eight U/D-layer edges in slots 0..7 (0..40319).
function epUdOf(ep) {
  let idx = 0;
  for (let i = 0; i < 8; i++) {
    let c = 0;
    for (let j = i + 1; j < 8; j++) if (ep[j] < ep[i]) c++;
    idx = idx * (8 - i) + c;
  }
  return idx;
}
function epUdToEp(idx) {
  const avail = [0, 1, 2, 3, 4, 5, 6, 7];
  const ep = new Array(12);
  let r = idx;
  for (let i = 0; i < 8; i++) {
    const f = FACT[7 - i];
    const d = (r / f) | 0;
    r -= d * f;
    ep[i] = avail.splice(d, 1)[0];
  }
  ep[8] = 8; ep[9] = 9; ep[10] = 10; ep[11] = 11;
  return ep;
}

// Permutation index of the four middle-layer edges in slots 8..11 (0..23).
function s4Of(ep) {
  const a = [ep[8] - 8, ep[9] - 8, ep[10] - 8, ep[11] - 8];
  let idx = 0;
  for (let i = 0; i < 4; i++) {
    let c = 0;
    for (let j = i + 1; j < 4; j++) if (a[j] < a[i]) c++;
    idx = idx * (4 - i) + c;
  }
  return idx;
}
function s4ToEp(idx) {
  const avail = [0, 1, 2, 3];
  const ep = new Array(12);
  for (let i = 0; i < 8; i++) ep[i] = i;
  let r = idx;
  for (let i = 0; i < 4; i++) {
    const f = FACT[3 - i];
    const d = (r / f) | 0;
    r -= d * f;
    ep[8 + i] = avail.splice(d, 1)[0] + 8;
  }
  return ep;
}

// ---------------------------------------------------------------- move tables

// Coordinate move tables, built once at startup by decoding a coordinate
// into a cubie state, applying each move, and encoding the result back.
let TWIST_MOVE;
let FLIP_MOVE;
let SLICE_MOVE;
let CP_MOVE; // phase-2 moves only (10)
let EP_MOVE; // phase-2 moves only (10)
let S4_MOVE; // phase-2 moves only (10)

function buildCoordMoveTables() {
  TWIST_MOVE = new Uint16Array(2187 * 18);
  for (let t = 0; t < 2187; t++) {
    const co = twistToCo(t);
    for (let m = 0; m < 18; m++) {
      const nco = new Array(8);
      const b = m * 8;
      for (let to = 0; to < 8; to++) nco[to] = (co[CP18[b + to]] + CO18[b + to]) % 3;
      TWIST_MOVE[t * 18 + m] = twistOf(nco);
    }
  }
  FLIP_MOVE = new Uint16Array(2048 * 18);
  for (let f = 0; f < 2048; f++) {
    const eo = flipToEo(f);
    for (let m = 0; m < 18; m++) {
      const neo = new Array(12);
      const b = m * 12;
      for (let to = 0; to < 12; to++) neo[to] = (eo[EP18[b + to]] + EO18[b + to]) % 2;
      FLIP_MOVE[f * 18 + m] = flipOf(neo);
    }
  }
  SLICE_MOVE = new Uint16Array(495 * 18);
  for (let s = 0; s < 495; s++) {
    const ep = sliceToEp(s);
    for (let m = 0; m < 18; m++) {
      const nep = new Array(12);
      const b = m * 12;
      for (let to = 0; to < 12; to++) nep[to] = ep[EP18[b + to]];
      SLICE_MOVE[s * 18 + m] = sliceOf(nep);
    }
  }
  CP_MOVE = new Uint16Array(40320 * 10);
  EP_MOVE = new Uint16Array(40320 * 10);
  S4_MOVE = new Uint8Array(24 * 10);
  for (let c = 0; c < 40320; c++) {
    const cp = cpToCp(c);
    for (let mi = 0; mi < 10; mi++) {
      const m = P2_MOVES[mi];
      const ncp = new Array(8);
      const b = m * 8;
      for (let to = 0; to < 8; to++) ncp[to] = cp[CP18[b + to]];
      CP_MOVE[c * 10 + mi] = cpOf(ncp);
    }
  }
  for (let e = 0; e < 40320; e++) {
    const ep = epUdToEp(e);
    for (let mi = 0; mi < 10; mi++) {
      const m = P2_MOVES[mi];
      const nep = new Array(12);
      const b = m * 12;
      for (let to = 0; to < 12; to++) nep[to] = ep[EP18[b + to]];
      EP_MOVE[e * 10 + mi] = epUdOf(nep);
    }
  }
  for (let s = 0; s < 24; s++) {
    const ep = s4ToEp(s);
    for (let mi = 0; mi < 10; mi++) {
      const m = P2_MOVES[mi];
      const nep = new Array(12);
      const b = m * 12;
      for (let to = 0; to < 12; to++) nep[to] = ep[EP18[b + to]];
      S4_MOVE[s * 10 + mi] = s4Of(nep);
    }
  }
}

// ---------------------------------------------------------------- pruning tables

// Breadth-first distances from the solved state, one coordinate at a time.
function bfsSingle(move, n, nm) {
  const d = new Int8Array(n).fill(-1);
  const q = new Int32Array(n);
  d[0] = 0;
  let h = 0;
  let t = 0;
  q[t++] = 0;
  while (h < t) {
    const s = q[h++];
    const nd = d[s] + 1;
    const base = s * nm;
    for (let m = 0; m < nm; m++) {
      const ns = move[base + m];
      if (d[ns] === -1) { d[ns] = nd; q[t++] = ns; }
    }
  }
  return d;
}

// Combined twist/flip distances: the strongest single phase-1 heuristic.
// State is twist * 2048 + flip.
function bfsTwistFlip() {
  const n = 2187 * 2048;
  const d = new Int8Array(n).fill(-1);
  const q = new Int32Array(n);
  d[0] = 0;
  let h = 0;
  let t = 0;
  q[t++] = 0;
  while (h < t) {
    const s = q[h++];
    const tw = s >> 11;
    const fl = s & 2047;
    const nd = d[s] + 1;
    const tb = tw * 18;
    const fb = fl * 18;
    for (let m = 0; m < 18; m++) {
      const ns = TWIST_MOVE[tb + m] * 2048 + FLIP_MOVE[fb + m];
      if (d[ns] === -1) { d[ns] = nd; q[t++] = ns; }
    }
  }
  return d;
}

// Combined distances for a pair of coordinates sharing one move set:
// state is a * nB + b.
function bfsPair(moveA, nA, moveB, nB, nm) {
  const n = nA * nB;
  const d = new Int8Array(n).fill(-1);
  const q = new Int32Array(n);
  d[0] = 0;
  let h = 0;
  let t = 0;
  q[t++] = 0;
  while (h < t) {
    const s = q[h++];
    const a = (s / nB) | 0;
    const b = s % nB;
    const nd = d[s] + 1;
    const ab = a * nm;
    const bb = b * nm;
    for (let m = 0; m < nm; m++) {
      const ns = moveA[ab + m] * nB + moveB[bb + m];
      if (d[ns] === -1) { d[ns] = nd; q[t++] = ns; }
    }
  }
  return d;
}

let TWIST_PRUN;
let FLIP_PRUN;
let SLICE_PRUN;
let TF_PRUN;
let CP_SLICE_PRUN;
let EP_SLICE_PRUN;

function buildPruningTables() {
  TWIST_PRUN = bfsSingle(TWIST_MOVE, 2187, 18);
  FLIP_PRUN = bfsSingle(FLIP_MOVE, 2048, 18);
  SLICE_PRUN = bfsSingle(SLICE_MOVE, 495, 18);
  TF_PRUN = bfsTwistFlip();
  CP_SLICE_PRUN = bfsPair(CP_MOVE, 40320, S4_MOVE, 24, 10);
  EP_SLICE_PRUN = bfsPair(EP_MOVE, 40320, S4_MOVE, 24, 10);
}

// ---------------------------------------------------------------- search budget

// Nodes spent on the cube being solved, and the per-cube cap. The cap is a
// node count, never a clock reading, so two runs take the same decisions.
let NODES = 0;
let NODE_LIMIT = 20000000;
let BUDGET_OUT = false;

// ---------------------------------------------------------------- phase 1

// Phase-1 paths to the subgroup as a lazy stream: an IDA* over (twist,
// flip, slice) with heuristic max(twistFlip, slice) and a transposition
// table, yielding each path the moment it first reaches the subgroup. The
// caller pulls as many paths as it wants and can resume the stream later;
// the transposition table lives with the stream, so a resumed stream never
// re-explores ground it already covered. A path is yielded at its first
// subgroup entry, which makes the transposition table sound: a state
// revisited with no more moves left than a previous visit can only repeat
// solutions the previous visit already reported (or is still reporting).
function* p1Gen(t0, f0, s0, d1) {
  const tt = new Map();
  const path = new Int8Array(16);
  function* dfs(t, f, s, depth, prevFace) {
    NODES++;
    if ((NODES & 1023) === 0 && NODES >= NODE_LIMIT) { BUDGET_OUT = true; return; }
    const rem = d1 - depth;
    const tf = TF_PRUN[(t << 11) + f];
    const sl = SLICE_PRUN[s];
    const h = tf > sl ? tf : sl;
    if (h > rem) return;
    if (h === 0) { yield Array.from(path.subarray(0, depth)); return; }
    if (depth === d1) return;
    const key = (((t << 11) + f) * 495 + s) * 7 + (prevFace + 1);
    const prev = tt.get(key);
    if (prev !== undefined && prev >= rem) return;
    if (tt.size < 150000) tt.set(key, rem);
    // The next face is never the same face twice running, and opposite faces
    // run only in the order U D, R L, F B: after D, L or B the face three
    // lower (U, R, F) is forbidden. A path that used the forbidden order can
    // always be rewritten with the allowed order at the same length, so no
    // solution length is lost.
    for (let m = 0; m < 18; m++) {
      const face = (m / 3) | 0;
      if (face === prevFace) continue;
      if (prevFace < 6 && prevFace >= 3 && face === prevFace - 3) continue;
      path[depth] = m;
      yield* dfs(TWIST_MOVE[t * 18 + m], FLIP_MOVE[f * 18 + m], SLICE_MOVE[s * 18 + m], depth + 1, face);
      if (BUDGET_OUT) return;
    }
  }
  yield* dfs(t0, f0, s0, 0, 6);
}

// ---------------------------------------------------------------- phase 2

// Solves inside the subgroup by IDA* over (corner permutation, U/D edge
// permutation, middle-edge permutation) with heuristic max(cpSlice,
// epSlice). The ten subgroup moves are tried in order of increasing child
// heuristic, so a solution is usually found on the first dive. Returns
// 'found' with the move list in `out`, 'done' when no solution fits the
// limit, or 'budget' when the node budget ran out.
function p2Search(cp0, ep0, s40, limit, prevFace, out) {
  const tt = new Map();
  const path = new Int8Array(20);
  let found = false;
  function dfs(cp, ep, s4, depth, pf) {
    NODES++;
    if ((NODES & 1023) === 0 && NODES >= NODE_LIMIT) { BUDGET_OUT = true; return 'budget'; }
    const rem = limit - depth;
    const h1 = CP_SLICE_PRUN[cp * 24 + s4];
    const h2 = EP_SLICE_PRUN[ep * 24 + s4];
    const h = h1 > h2 ? h1 : h2;
    if (h > rem) return 'ok';
    if (h === 0) {
      for (let i = 0; i < depth; i++) out.push(path[i]);
      found = true;
      return 'stop';
    }
    if (depth === limit) return 'ok';
    const key = ((cp * 40320 + ep) * 24 + s4) * 7 + (pf + 1);
    const prev = tt.get(key);
    if (prev !== undefined && prev >= rem) return 'ok';
    if (tt.size < 250000) tt.set(key, rem);
    // Order the legal moves by the heuristic of the child they reach. The
    // same face-order rule as phase 1 applies (no face twice running,
    // opposite faces only U D, R L, F B).
    const cands = [];
    for (let mi = 0; mi < 10; mi++) {
      if (P2_FACES[mi] === pf) continue;
      if (pf < 6 && pf >= 3 && P2_FACES[mi] === pf - 3) continue;
      const ncp = CP_MOVE[cp * 10 + mi];
      const nep = EP_MOVE[ep * 10 + mi];
      const ns4 = S4_MOVE[s4 * 10 + mi];
      const c1 = CP_SLICE_PRUN[ncp * 24 + ns4];
      const c2 = EP_SLICE_PRUN[nep * 24 + ns4];
      const ch = c1 > c2 ? c1 : c2;
      if (ch > rem - 1) continue;
      cands.push([ch, mi, ncp, nep, ns4]);
    }
    cands.sort((a, b) => a[0] - b[0]);
    for (let k = 0; k < cands.length; k++) {
      const c = cands[k];
      path[depth] = P2_MOVES[c[1]];
      const r = dfs(c[2], c[3], c[4], depth + 1, P2_FACES[c[1]]);
      if (r !== 'ok') return r;
    }
    return 'ok';
  }
  const r = dfs(cp0, ep0, s40, 0, prevFace);
  if (r === 'budget') return 'budget';
  if (found) return 'found';
  return 'done';
}

// Tries to finish a phase-1 path within `limit` phase-2 moves. With
// `shortest` it searches phase-2 depths from the lower bound upward and
// returns the shortest finish it finds; otherwise it returns the first
// finish within the limit. Returns the full move list, or null when it does
// not fit (or the budget ran out).
function tryP2(cube, p1moves, limit, shortest) {
  let cp = cube.cp.slice();
  let co = cube.co.slice();
  let ep = cube.ep.slice();
  let eo = cube.eo.slice();
  for (let i = 0; i < p1moves.length; i++) {
    const r = applyMove(cp, co, ep, eo, p1moves[i]);
    cp = r[0]; co = r[1]; ep = r[2]; eo = r[3];
  }
  const cpI = cpOf(cp);
  const epI = epUdOf(ep);
  const s4I = s4Of(ep);
  const lastFace = p1moves.length > 0 ? (p1moves[p1moves.length - 1] / 3) | 0 : 6;
  if (shortest) {
    const h1 = CP_SLICE_PRUN[cpI * 24 + s4I];
    const h2 = EP_SLICE_PRUN[epI * 24 + s4I];
    const d2min = h1 > h2 ? h1 : h2;
    for (let L = d2min; L <= limit; L++) {
      const p2 = [];
      const st = p2Search(cpI, epI, s4I, L, lastFace, p2);
      if (st === 'found') return p1moves.concat(p2);
      if (st === 'budget') return null;
    }
    return null;
  }
  const p2 = [];
  const st = p2Search(cpI, epI, s4I, limit, lastFace, p2);
  if (st !== 'found') return null;
  return p1moves.concat(p2);
}

// ---------------------------------------------------------------- solve one cube

const P1_MAXD = 12; // deepest phase-1 search
const P2_FIRST_MAX = 14; // phase-2 cap before any solution is known
const P1_PER_PASS = 10; // new phase-1 paths tried per depth per pass
const NODE_BUDGET = 6000000; // search nodes allowed per cube

function solveCube(cube) {
  NODES = 0;
  BUDGET_OUT = false;
  NODE_LIMIT = NODE_BUDGET;
  const t0 = twistOf(cube.co);
  const f0 = flipOf(cube.eo);
  const s0 = sliceOf(cube.ep);
  const h1 = Math.max(TF_PRUN[(t0 << 11) + f0], SLICE_PRUN[s0]);
  const p1Seen = new Set();
  const gens = new Map(); // d1 -> live phase-1 stream
  const genDone = new Set(); // d1 whose stream is exhausted
  let best = null;

  // Pulls up to `cap` new phase-1 paths from the stream of depth d1,
  // finishing each with the shortest phase 2 that beats the best total so
  // far. The stream stays live between calls, so a later pull resumes where
  // this one stopped instead of re-exploring the tree.
  function pull(d1, cap, p2max) {
    if (genDone.has(d1) || BUDGET_OUT) return;
    let gen = gens.get(d1);
    if (!gen) { gen = p1Gen(t0, f0, s0, d1); gens.set(d1, gen); }
    let n = 0;
    while (n < cap && !BUDGET_OUT && !(best && best.length <= 14)) {
      const step = gen.next();
      if (step.done) { genDone.add(d1); gens.delete(d1); return; }
      const moves = step.value;
      const key = moves.join(',');
      if (p1Seen.has(key)) continue;
      p1Seen.add(key);
      n++;
      const len = moves.length;
      const limit2 = best ? best.length - 1 - len : p2max;
      if (limit2 >= 0) {
        const r = tryP2(cube, moves, limit2, true);
        if (r) best = r;
      }
    }
  }

  // Passes over the phase-1 depths, pulling fresh paths each time and
  // finishing them against the best total so far. A pass ends early when
  // every stream is exhausted; the node budget ends the passes.
  for (let pass = 0; pass < 12 && !BUDGET_OUT && !(best && best.length <= 14); pass++) {
    let anyLive = false;
    for (let d1 = h1; d1 <= P1_MAXD; d1++) {
      if (genDone.has(d1)) continue;
      anyLive = true;
      pull(d1, P1_PER_PASS, P2_FIRST_MAX);
      if (BUDGET_OUT || (best && best.length <= 14)) break;
    }
    if (!anyLive) break;
  }

  // Widen once if nothing was found: deeper phase 1, longer phase 2.
  if (!best && !BUDGET_OUT) {
    pull(13, P1_PER_PASS, 15);
  }

  // Emergency fallback: if still nothing was found at all (it should not
  // happen), spend a larger node budget rather than answer with no
  // solution. The raised budget is restored before returning so it never
  // leaks into the next cube.
  if (!best) {
    const savedLimit = NODE_LIMIT;
    NODE_LIMIT = 30000000;
    BUDGET_OUT = false;
    for (let d1 = h1; d1 <= 13 && !best; d1++) {
      pull(d1, P1_PER_PASS, 16);
    }
    NODE_LIMIT = savedLimit;
  }
  return best;
}

// ---------------------------------------------------------------- main

function main() {
  buildMoveTables();
  buildCoordMoveTables();
  buildPruningTables();
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (const id of readdirSync(I).sort()) {
    const cube = parseCube(readFileSync(join(I, id, 'cube.txt'), 'utf8').trim());
    if (cube === null) throw new Error(id + '/cube.txt names no cube');
    const moves = solveCube(cube);
    if (moves === null) throw new Error('no solution found for ' + id);
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'solution.txt'), moves.map((m) => MOVE_NAMES[m]).join(' ') + '\n');
  }
}

main();
