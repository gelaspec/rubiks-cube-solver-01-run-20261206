// rubiks-cube-solver: a from-scratch two-phase solver (Kociemba's algorithm) that
// answers 10 scrambled 3x3x3 cubes in one run, deterministically, on fixed budgets
// of search nodes - never on the wall clock, so two executions always write the
// same bytes.
//
// Idea: a random 16-18-move scramble is only 14-16 moves from solved in the
// half-turn metric, and a plain two-phase search stops at the first solution it
// trips over (about 21-22 moves). Three things buy the missing moves here:
//   1. Whole-cube rotations. The two-phase subgroup <U,D,R2,F2,L2,B2> depends on
//      which faces are U and D, so the same cube has 24 different two-phase
//      searches - one per orientation - and their best solutions differ by
//      several moves.
//   2. Probe, then go deep. Every orientation gets a short probe search, which
//      ranks the orientations; the most promising few then each get a long
//      search. Depth is what buys moves: on the practice set a deep search
//      reaches 19 moves where the same budget spread thinly over all 24
//      orientations stops at 21.
//   3. Continued search. Instead of stopping at the first solution, each
//      search keeps going for shorter ones until its node budget is spent,
//      and the budget is counted in search nodes, not seconds.
//
// The search itself is the classic two-phase scheme: phase 1 reaches the
// subgroup where every corner and edge is oriented and the middle-slice edges
// sit in the slice (coordinates: corner twist, edge flip, slice position,
// pruned by two combined tables); phase 2 solves inside the subgroup
// (coordinates: corner permutation, U/D-edge permutation, slice permutation,
// pruned by two more combined tables). All tables are built once at startup
// by breadth-first search from the solved state, so the program is fully
// self-contained: Node 22 built-ins only, no network, no clock, no files
// outside /bot, /input, /output and /tmp.
//
// Usage: node main.ts (reads /input/<id>/cube.txt, writes
// /output/<id>/solution.txt; MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override
// the two directories, as the kit's starter does).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- the cube
// Faces U R F D L B, in that order. A cube is its cubies: cp/co (8 corners),
// ep/eo (12 edges). Corners URF UFL ULB UBR DFR DLF DBL DRB; edges UR UF UL
// UB DR DF DL DB FR FL BL BR. A move is face*3+power (power 0 quarter, 1 half,
// 2 counter-quarter); its name is the face letter plus '', '2' or "'".
const FACES = 'URFDLB';
const MOVE_NAME = (m: number): string => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

// The six quarter turns as cubie permutations + orientation deltas. For a
// face turn, cp[to] names the corner that moves into position `to` and co[to]
// the twist it gains there (and likewise ep/eo for edges).
const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // U
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // R
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] }, // F
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // D
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // L
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] }, // B
];

class Cube {
  cp: number[]; co: number[]; ep: number[]; eo: number[];
  constructor() {
    this.cp = [0, 1, 2, 3, 4, 5, 6, 7];
    this.co = [0, 0, 0, 0, 0, 0, 0, 0];
    this.ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    this.eo = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  }
  // Apply one basic quarter turn (corners and edges).
  turnBasic(j: number): Cube {
    const b = BASIC[j];
    const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
    for (let t = 0; t < 8; t++) { cp[t] = this.cp[b.cp[t]]; co[t] = (this.co[b.cp[t]] + b.co[t]) % 3; }
    for (let t = 0; t < 12; t++) { ep[t] = this.ep[b.ep[t]]; eo[t] = (this.eo[b.ep[t]] + b.eo[t]) % 2; }
    this.cp = cp; this.co = co; this.ep = ep; this.eo = eo;
    return this;
  }
  // Apply one basic quarter turn to the corners only (or the edges only).
  // Move tables need just one half of the cube, so building them this way
  // does half the work of a full turn.
  turnHalf(j: number, corners: boolean): Cube {
    const b = BASIC[j];
    if (corners) {
      const cp = new Array(8), co = new Array(8);
      for (let t = 0; t < 8; t++) { cp[t] = this.cp[b.cp[t]]; co[t] = (this.co[b.cp[t]] + b.co[t]) % 3; }
      this.cp = cp; this.co = co;
    } else {
      const ep = new Array(12), eo = new Array(12);
      for (let t = 0; t < 12; t++) { ep[t] = this.ep[b.ep[t]]; eo[t] = (this.eo[b.ep[t]] + b.eo[t]) % 2; }
      this.ep = ep; this.eo = eo;
    }
    return this;
  }
}

// Facelet positions of each corner (3 facelets) and edge (2 facelets) in the
// 54-letter Kociemba string: faces U R F D L B, nine facelets each, row by row
// as seen from outside with U up (F at the bottom of U's picture, at the top
// of D's). Corner colours URF, UFL, ULB, UBR, DFR, DLF, DBL, DRB; edge colours
// UR, UF, UL, UB, DR, DF, DL, DB, FR, FL, BL, BR.
const f = (face: string, n: number): number => 9 * FACES.indexOf(face) + n - 1;
const CORNER_FACELET = [
  [f('U', 9), f('R', 1), f('F', 3)], [f('U', 7), f('F', 1), f('L', 3)],
  [f('U', 1), f('L', 1), f('B', 3)], [f('U', 3), f('B', 1), f('R', 3)],
  [f('D', 3), f('F', 9), f('R', 7)], [f('D', 1), f('L', 9), f('F', 7)],
  [f('D', 7), f('B', 9), f('L', 7)], [f('D', 9), f('R', 9), f('B', 7)],
];
const EDGE_FACELET = [
  [f('U', 6), f('R', 2)], [f('U', 8), f('F', 2)], [f('U', 4), f('L', 2)], [f('U', 2), f('B', 2)],
  [f('D', 6), f('R', 8)], [f('D', 2), f('F', 8)], [f('D', 4), f('L', 8)], [f('D', 8), f('B', 8)],
  [f('F', 6), f('R', 4)], [f('F', 4), f('L', 6)], [f('B', 6), f('L', 4)], [f('B', 4), f('R', 6)],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

/** The facelet string of this cube (the inverse of cubeFromFacelets). */
function cubeToFacelets(c: Cube): string {
  const out = new Array(54);
  for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
  for (let i = 0; i < 8; i++) for (let n = 0; n < 3; n++) out[CORNER_FACELET[i][(n + c.co[i]) % 3]] = CORNER_COLOR[c.cp[i]][n];
  for (let i = 0; i < 12; i++) for (let n = 0; n < 2; n++) out[EDGE_FACELET[i][(n + c.eo[i]) % 2]] = EDGE_COLOR[c.ep[i]][n];
  return out.join('');
}

/** Parse a 54-letter facelet string into cubies; null when it names no cube. */
function cubeFromFacelets(s: string): Cube | null {
  if (!/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const c = new Cube();
  // Corners: a corner's twist is which of its three facelets holds the U/D
  // colour; the cubie is then named by the three colours read from there.
  const seenC = new Set<number>();
  for (let pos = 0; pos < 8; pos++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[pos][ori]] !== 'U' && s[CORNER_FACELET[pos][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const first = s[CORNER_FACELET[pos][ori]];
    const second = s[CORNER_FACELET[pos][(ori + 1) % 3]];
    const third = s[CORNER_FACELET[pos][(ori + 2) % 3]];
    const cubie = CORNER_COLOR.findIndex((cc) => cc[0] === first && cc[1] === second && cc[2] === third);
    if (cubie < 0 || seenC.has(cubie)) return null;
    seenC.add(cubie);
    c.cp[pos] = cubie; c.co[pos] = ori;
  }
  // Edges: an edge is oriented when its two colours read in the position's
  // order; flipped when they read swapped.
  const seenE = new Set<number>();
  for (let pos = 0; pos < 12; pos++) {
    const a = s[EDGE_FACELET[pos][0]];
    const b = s[EDGE_FACELET[pos][1]];
    let cubie = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let ori = 0;
    if (cubie < 0) { cubie = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a); ori = 1; }
    if (cubie < 0 || seenE.has(cubie)) return null;
    seenE.add(cubie);
    c.ep[pos] = cubie; c.eo[pos] = ori;
  }
  if (cubeToFacelets(c) !== s) return null;
  return c;
}

// ---------------------------------------------------------------- coordinates
// A coordinate is a small integer that captures one aspect of the cube and
// moves by table lookup. Phase 1 needs twist (corner orientation, 3^7),
// flip (edge orientation, 2^11) and the slice coordinate (which 4 of the 12
// edge slots hold the middle-slice edges FR FL BL BR, and in which order:
// 495 combinations x 24 orders). Phase 2 needs the corner permutation of
// URF..DLF (20160), the edge permutation of UR..DF (20160) and the two
// half-permutations UR..UL and UB..DF (1320 each, merged into UR..DF).
const N_TWIST = 2187, N_FLIP = 2048, N_FRtoBR = 11880, N_SLICE = 495, N_SLICE2 = 24;
const N_URFtoDLF = 20160, N_URtoDF = 20160, N_URtoUL = 1320, N_UBtoDF = 1320;

const Cnk = (n: number, k: number): number => {
  if (n < k || k < 0) return 0;
  if (k > n / 2) k = n - k;
  let s = 1;
  for (let i = n, j = 1; i !== n - k; i--, j++) { s *= i; s /= j; }
  return s;
};
const factorial = (n: number): number => { let r = 1; for (let i = 2; i <= n; i++) r *= i; return r; };

// Permutation index of the cubies `start..end` (corners or edges) of a cube:
// the combination part (which slots they occupy) times the order part (in
// which order), the order counted in the factorial number system. With
// fromEnd the slots are scanned from the far end, which is how the slice
// coordinate (FR..BR) is counted.
function permIndex(cube: Cube, corners: boolean, start: number, end: number, fromEnd: boolean): number {
  const perm = corners ? cube.cp : cube.ep;
  const last = corners ? 7 : 11;
  const nOur = end - start; // our cubies are start..end, nOur+1 of them
  const maxB = factorial(nOur + 1);
  const our = new Array(nOur + 1).fill(-1);
  let a = 0, x = 0;
  if (fromEnd) {
    for (let j = last; j >= 0; j--) {
      if (start <= perm[j] && perm[j] <= end) { a += Cnk(last - j, x + 1); our[nOur - x] = perm[j]; x++; }
    }
  } else {
    for (let j = 0; j <= last; j++) {
      if (start <= perm[j] && perm[j] <= end) { a += Cnk(j, x + 1); our[x] = perm[j]; x++; }
    }
  }
  let b = 0;
  for (let j = nOur; j >= 0; j--) {
    let k = 0;
    while (our[j] !== start + j) {
      const t = our[0];
      for (let i = 0; i < j; i++) our[i] = our[i + 1];
      our[j] = t;
      k++;
    }
    b = (j + 1) * b + k;
  }
  return a * maxB + b;
}

// Set the cubies `start..end` of a cube from a permutation index (the inverse
// of permIndex): the combination part picks the slots, the order part permutes
// the cubies among them. All other cubies are left as -1 (unset).
function permSet(cube: Cube, corners: boolean, start: number, end: number, fromEnd: boolean, index: number): void {
  const perm = corners ? cube.cp : cube.ep;
  const last = corners ? 7 : 11;
  const nOur = end - start;
  const maxB = factorial(nOur + 1);
  const our = new Array(nOur + 1);
  for (let i = 0; i <= nOur; i++) our[i] = i + start;
  let b = index % maxB;
  let a = (index / maxB) | 0;
  for (let i = 0; i <= last; i++) perm[i] = -1;
  for (let j = 1; j <= nOur; j++) {
    let k = b % (j + 1);
    b = (b / (j + 1)) | 0;
    while (k > 0) {
      const t = our[j];
      for (let i = j; i > 0; i--) our[i] = our[i - 1];
      our[0] = t;
      k--;
    }
  }
  let x = nOur;
  if (fromEnd) {
    for (let j = 0; j <= last; j++) {
      const c = Cnk(last - j, x + 1);
      if (a - c >= 0) { perm[j] = our[nOur - x]; a -= c; x--; }
    }
  } else {
    for (let j = last; j >= 0; j--) {
      const c = Cnk(j, x + 1);
      if (a - c >= 0) { perm[j] = our[x]; a -= c; x--; }
    }
  }
}

// Twist: base-3 number of the first seven corner orientations (the eighth
// follows from the sum). Flip: base-2 number of the first eleven edge
// orientations (the twelfth follows from the parity).
const twistGet = (c: Cube): number => { let v = 0; for (let i = 0; i <= 6; i++) v = 3 * v + c.co[i]; return v; };
const flipGet = (c: Cube): number => { let v = 0; for (let i = 0; i <= 10; i++) v = 2 * v + c.eo[i]; return v; };
function twistSet(c: Cube, v: number): void {
  let parity = 0;
  for (let i = 6; i >= 0; i--) { c.co[i] = v % 3; v = (v / 3) | 0; parity += c.co[i]; }
  c.co[7] = (3 - (parity % 3)) % 3;
}
function flipSet(c: Cube, v: number): void {
  let parity = 0;
  for (let i = 10; i >= 0; i--) { c.eo[i] = v % 2; v = (v / 2) | 0; parity += c.eo[i]; }
  c.eo[11] = (2 - (parity % 2)) % 2;
}

const cornerParity = (c: Cube): number => {
  let s = 0;
  for (let i = 7; i >= 1; i--) for (let j = i - 1; j >= 0; j--) if (c.cp[j] > c.cp[i]) s++;
  return s % 2;
};

// ---------------------------------------------------------------- tables
// Move tables: for each coordinate value and each of the 18 moves, the value
// after the move. Built by putting a fresh cube at every index, turning it,
// and reading the coordinate back. Pruning tables: for each combined
// coordinate, the fewest moves to the solved value, by breadth-first search.
const T: Record<string, Int32Array | Uint8Array> = {};
const PARITY_MOVE = [
  [1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1],
  [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
];

function moveTableCoord(get: (c: Cube) => number, set: (c: Cube, v: number) => void, size: number, corners: boolean): Int32Array {
  const table = new Int32Array(size * 18);
  const cube = new Cube();
  for (let i = 0; i < size; i++) {
    set(cube, i);
    for (let j = 0; j < 6; j++) {
      for (let k = 0; k < 3; k++) { cube.turnHalf(j, corners); table[i * 18 + j * 3 + k] = get(cube); }
      cube.turnHalf(j, corners); // fourth quarter turn restores the face
    }
  }
  return table;
}

function pruningTable(size: number, moves: number[], next: (i: number, m: number) => number): Uint8Array {
  const table = new Uint8Array(size).fill(255);
  table[0] = 0;
  let done = 1;
  for (let depth = 0; done < size; depth++) {
    for (let i = 0; i < size; i++) {
      if (table[i] !== depth) continue;
      for (const m of moves) {
        const j = next(i, m);
        if (table[j] === 255) { table[j] = depth + 1; done++; }
      }
    }
  }
  return table;
}

function initTables(): void {
  if (T.ready) return;
  T.twist = moveTableCoord(twistGet, twistSet, N_TWIST, true);
  T.flip = moveTableCoord(flipGet, flipSet, N_FLIP, false);
  T.frToBr = moveTableCoord(
    (c) => permIndex(c, false, 8, 11, true),
    (c, v) => permSet(c, false, 8, 11, true, v), N_FRtoBR, false);
  T.urfToDlf = moveTableCoord(
    (c) => permIndex(c, true, 0, 5, false),
    (c, v) => permSet(c, true, 0, 5, false, v), N_URFtoDLF, true);
  T.urToDf = moveTableCoord(
    (c) => permIndex(c, false, 0, 5, false),
    (c, v) => permSet(c, false, 0, 5, false, v), N_URtoDF, false);
  T.urToUl = moveTableCoord(
    (c) => permIndex(c, false, 0, 2, false),
    (c, v) => permSet(c, false, 0, 2, false, v), N_URtoUL, false);
  T.ubToDf = moveTableCoord(
    (c) => permIndex(c, false, 3, 5, false),
    (c, v) => permSet(c, false, 3, 5, false, v), N_UBtoDF, false);
  // Merge the two half edge-permutations into the full UR..DF permutation:
  // where the halves disagree the combination is impossible (-1).
  const merge = new Int32Array(336 * 336);
  const a = new Cube(), b = new Cube();
  for (let x = 0; x < 336; x++) {
    for (let y = 0; y < 336; y++) {
      permSet(a, false, 0, 2, false, x);
      permSet(b, false, 3, 5, false, y);
      let bad = false;
      for (let i = 0; i < 8; i++) {
        if (a.ep[i] !== -1) {
          if (b.ep[i] !== -1) { bad = true; break; }
          b.ep[i] = a.ep[i];
        }
      }
      merge[x * 336 + y] = bad ? -1 : permIndex(b, false, 0, 5, false);
    }
  }
  T.merge = merge;
  const all = Array.from({ length: 18 }, (_, m) => m);
  const twist = T.twist as Int32Array, flip = T.flip as Int32Array, frToBr = T.frToBr as Int32Array;
  T.sliceTwist = pruningTable(N_SLICE * N_TWIST, all, (i, m) => {
    const slice = i % N_SLICE;
    const tw = (i / N_SLICE) | 0;
    return twist[tw * 18 + m] * N_SLICE + ((frToBr[slice * N_SLICE2 * 18 + m] / N_SLICE2) | 0);
  });
  T.sliceFlip = pruningTable(N_SLICE * N_FLIP, all, (i, m) => {
    const slice = i % N_SLICE;
    const fl = (i / N_SLICE) | 0;
    return flip[fl * 18 + m] * N_SLICE + ((frToBr[slice * N_SLICE2 * 18 + m] / N_SLICE2) | 0);
  });
  const urfToDlf = T.urfToDlf as Int32Array, urToDf = T.urToDf as Int32Array;
  T.sliceUrfParity = pruningTable(N_SLICE2 * N_URFtoDLF * 2, MOVES2, (i, m) => {
    const parity = i % 2;
    const slice = ((i / 2) | 0) % N_SLICE2;
    const c = (i / 2 / N_SLICE2) | 0;
    return (urfToDlf[c * 18 + m] * N_SLICE2 + frToBr[slice * 18 + m]) * 2 + PARITY_MOVE[parity][m];
  });
  T.sliceUrParity = pruningTable(N_SLICE2 * N_URtoDF * 2, MOVES2, (i, m) => {
    const parity = i % 2;
    const slice = ((i / 2) | 0) % N_SLICE2;
    const c = (i / 2 / N_SLICE2) | 0;
    return (urToDf[c * 18 + m] * N_SLICE2 + frToBr[slice * 18 + m]) * 2 + PARITY_MOVE[parity][m];
  });
  (T as Record<string, unknown>).ready = 1;
}

// Phase 2's moves: quarter turns of U and D, half turns of the rest.
const MOVES2 = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];
const IN_MOVES2 = new Uint8Array(18);
for (const m of MOVES2) IN_MOVES2[m] = 1;

// Moves allowed after a move of face `last` (6 = no previous move): never the
// same face twice running, and opposite faces only in the order U D, R L, F B
// (face f's opposite is f+3, so after a move of face 3, 4 or 5 its opposite
// 0, 1 or 2 is barred, while after 0, 1 or 2 the opposite is still allowed) -
// which keeps every move sequence canonical without losing any solution.
function nextMoves(last: number, phase2: boolean): number[] {
  const pool = phase2 ? MOVES2 : Array.from({ length: 18 }, (_, m) => m);
  const out: number[] = [];
  for (const m of pool) {
    const face = (m / 3) | 0;
    if (last === 6 || (face !== last && face !== last - 3)) out.push(m);
  }
  return out;
}
const NEXT1 = Array.from({ length: 7 }, (_, last) => Int8Array.from(nextMoves(last, false)));
const NEXT2 = Array.from({ length: 7 }, (_, last) => Int8Array.from(nextMoves(last, true)));

// ---------------------------------------------------------------- the search
// Iterative-deepening two-phase search with a node budget. Phase 1 walks the
// cube to the subgroup (twist 0, flip 0, slice in place) in d1 moves; for
// every phase-1 solution, phase 2 solves inside the subgroup in d2 moves.
// The best total found wins; the search keeps going for shorter ones until
// the node budget is spent, so the answer depends only on the budget, never
// on timing. `first` stops at the first solution instead (used to probe).
function solveCube(cube: Cube, maxLength: number, nodes: number, first: boolean): number[] | null {
  const twist = T.twist as Int32Array, flip = T.flip as Int32Array, frToBr = T.frToBr as Int32Array;
  const urfToDlf = T.urfToDlf as Int32Array, urToDf = T.urToDf as Int32Array;
  const urToUl = T.urToUl as Int32Array, ubToDf = T.ubToDf as Int32Array;
  const merge = T.merge as Int32Array;
  const sliceTwist = T.sliceTwist as Uint8Array, sliceFlip = T.sliceFlip as Uint8Array;
  const sliceUrfParity = T.sliceUrfParity as Uint8Array, sliceUrParity = T.sliceUrParity as Uint8Array;

  const flip0 = flipGet(cube), twist0 = twistGet(cube);
  const frToBr0 = permIndex(cube, false, 8, 11, true);
  const slice0 = (frToBr0 / N_SLICE2) | 0;
  const parity0 = cornerParity(cube);
  const urfToDlf0 = permIndex(cube, true, 0, 5, false);
  const urToUl0 = permIndex(cube, false, 0, 2, false);
  const ubToDf0 = permIndex(cube, false, 3, 5, false);

  const path = new Int8Array(64);
  let best: number[] | null = null;
  let bestLen = maxLength + 1;
  let spent = 0;
  let stop = false;

  const dist1 = (fl: number, tw: number, sl: number): number =>
    Math.max(sliceFlip[N_SLICE * fl + sl], sliceTwist[N_SLICE * tw + sl]);
  const dist2 = (urToDf: number, urf: number, fr: number, par: number): number =>
    Math.max(
      sliceUrParity[(N_SLICE2 * urToDf + fr) * 2 + par],
      sliceUrfParity[(N_SLICE2 * urf + fr) * 2 + par],
    );

  function phase2(depth: number, togo: number, urToDfV: number, urf: number, fr: number, par: number, last: number): boolean {
    if (++spent > nodes) { stop = true; return false; }
    if (togo === 0) return dist2(urToDfV, urf, fr, par) === 0;
    if (dist2(urToDfV, urf, fr, par) > togo) return false;
    const next = NEXT2[last];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      path[depth] = m;
      if (phase2(depth + 1, togo - 1, urToDf[urToDfV * 18 + m], urfToDlf[urf * 18 + m], frToBr[fr * 18 + m], PARITY_MOVE[par][m], (m / 3) | 0)) return true;
      if (stop) return false;
    }
    return false;
  }

  function startPhase2(d1: number): void {
    let urfV = urfToDlf0, frV = frToBr0, parV = parity0, ulV = urToUl0, bdV = ubToDf0;
    for (let i = 0; i < d1; i++) {
      const m = path[i];
      urfV = urfToDlf[urfV * 18 + m];
      frV = frToBr[frV * 18 + m];
      parV = PARITY_MOVE[parV][m];
      ulV = urToUl[ulV * 18 + m];
      bdV = ubToDf[bdV * 18 + m];
    }
    const urToDfV = merge[ulV * 336 + bdV];
    const last = d1 === 0 ? 6 : (path[d1 - 1] / 3) | 0;
    const d2min = dist2(urToDfV, urfV, frV, parV);
    for (let d2 = d2min; d1 + d2 < bestLen; d2++) {
      if (phase2(d1, d2, urToDfV, urfV, frV, parV, last)) {
        best = Array.from(path.subarray(0, d1 + d2));
        bestLen = d1 + d2;
        if (first) stop = true;
        return;
      }
      if (stop) return;
    }
  }

  function phase1(depth: number, togo: number, fl: number, tw: number, sl: number, last: number): void {
    if (++spent > nodes) { stop = true; return; }
    if (togo === 0) {
      if (dist1(fl, tw, sl) === 0 && (depth === 0 || !IN_MOVES2[path[depth - 1]])) startPhase2(depth);
      return;
    }
    if (dist1(fl, tw, sl) > togo) return;
    const next = NEXT1[last];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      path[depth] = m;
      phase1(depth + 1, togo - 1, flip[fl * 18 + m], twist[tw * 18 + m], (frToBr[sl * N_SLICE2 * 18 + m] / N_SLICE2) | 0, (m / 3) | 0);
      if (stop) return;
    }
  }

  for (let d1 = 0; d1 < bestLen && !stop; d1++) phase1(0, d1, flip0, twist0, slice0, 6);
  return best;
}

// ---------------------------------------------------------------- rotations
// A whole-cube rotation is a rigid motion of the 54 facelets. Each facelet
// has a 3D position and an outward normal (faces seen from outside, U up);
// rotating both by the same axis permutation + signs gives the facelet it
// lands on, and the centres give the face map (which old face lands on which
// new face). Rotating the cube and renaming the colours back so the centres
// match their faces yields a valid facelet string for the same physical cube
// seen from another side - and a move of a face in the rotated frame is the
// move of the old face that landed there, so solutions conjugate back.
function faceletGeom(face: number, r: number, c: number): { p: number[]; n: number[] } {
  switch (face) {
    case 0: return { p: [c - 1, 1, r - 1], n: [0, 1, 0] }; // U
    case 1: return { p: [1, 1 - r, 1 - c], n: [1, 0, 0] }; // R
    case 2: return { p: [c - 1, 1 - r, 1], n: [0, 0, 1] }; // F
    case 3: return { p: [c - 1, -1, 1 - r], n: [0, -1, 0] }; // D
    case 4: return { p: [-1, 1 - r, c - 1], n: [-1, 0, 0] }; // L
    default: return { p: [1 - c, 1 - r, -1], n: [0, 0, -1] }; // B
  }
}
const NORMALS = [[0, 1, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [0, 0, -1]];
function buildRotations(): { perm: number[]; faceMap: number[] }[] {
  const keyOf = (p: number[], n: number[]): string => p.join(',') + '|' + n.join(',');
  const lookup = new Map<string, number>();
  for (let f = 0; f < 6; f++) for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
    const g = faceletGeom(f, r, c);
    lookup.set(keyOf(g.p, g.n), f * 9 + r * 3 + c);
  }
  const make = (ax: { axis: number; sign: number }[]): { perm: number[]; faceMap: number[] } => {
    const perm = new Array(54), faceMap = new Array(6);
    for (let f = 0; f < 6; f++) for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
      const g = faceletGeom(f, r, c);
      const p2 = [0, 0, 0], n2 = [0, 0, 0];
      for (let i = 0; i < 3; i++) { p2[i] = ax[i].sign * g.p[ax[i].axis]; n2[i] = ax[i].sign * g.n[ax[i].axis]; }
      perm[f * 9 + r * 3 + c] = lookup.get(keyOf(p2, n2)) as number;
      if (r === 1 && c === 1) faceMap[f] = NORMALS.findIndex((v) => v[0] === n2[0] && v[1] === n2[1] && v[2] === n2[2]);
    }
    return { perm, faceMap };
  };
  // All 24 orientation-preserving rotations: the 6 axis permutations with
  // the sign combinations whose determinant is +1.
  const perms = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  const parityOf = (p: number[]): number => {
    let inv = 0;
    for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) if (p[i] > p[j]) inv++;
    return inv % 2;
  };
  const rots: { perm: number[]; faceMap: number[] }[] = [];
  for (const p of perms) for (const s0 of [1, -1]) for (const s1 of [1, -1]) for (const s2 of [1, -1]) {
    if ((parityOf(p) === 0 ? 1 : -1) * s0 * s1 * s2 !== 1) continue;
    rots.push(make([{ axis: p[0], sign: s0 }, { axis: p[1], sign: s1 }, { axis: p[2], sign: s2 }]));
  }
  return rots;
}
function rotateFacelets(s: string, rot: { perm: number[]; faceMap: number[] }): string {
  const out = new Array(54);
  for (let i = 0; i < 54; i++) out[rot.perm[i]] = s[i];
  return out.map((ch) => FACES[rot.faceMap[FACES.indexOf(ch)]]).join('');
}
function unconjugate(moves: number[], rot: { perm: number[]; faceMap: number[] }): number[] {
  const inv = new Array(6);
  rot.faceMap.forEach((nf, of) => { inv[nf] = of; });
  return moves.map((m) => inv[(m / 3) | 0] * 3 + (m % 3));
}

// ---------------------------------------------------------------- driver
// Search budget, in nodes, never in wall-clock time, so two executions
// always write the same bytes. Two stages per cube:
//   1. Probe: every one of the 24 orientations gets a short search
//      (PROBE_NODES). This finds a 21-22 move solution almost everywhere
//      and, more importantly, ranks the orientations: on the practice set
//      the orientations that look best after the probe are the ones whose
//      deep search finds the shortest solutions.
//   2. Deep: the best DEEP_TOP_K orientations (ties broken by rotation
//      index, so the choice is deterministic) each get a long search
//      (DEEP_NODES). Depth is what buys moves: on practice cube i001 the
//      probe's best orientation reaches 19 moves deep, where the same
//      budget spread thinly over all 24 orientations stops at 21.
// A single deep search on one orientation runs in about a second here, so
// the whole set stays near 25 seconds on one CPU, inside the 60-second
// wall with room for a harder final draw and a slower sandbox.
const PROBE_NODES = 200000;
const DEEP_NODES = 10000000;
const DEEP_TOP_K = 4;
const FALLBACK_NODES = 20000000;

function solveFacelets(facelets: string): number[] {
  initTables();
  const rots = buildRotations();
  let best: number[] | null = null;
  const probe: { rot: number; len: number; sol: number[] }[] = [];
  for (let r = 0; r < rots.length; r++) {
    const cube = cubeFromFacelets(rotateFacelets(facelets, rots[r]));
    if (!cube) continue;
    const found = solveCube(cube, 22, PROBE_NODES, false);
    if (found) {
      const sol = unconjugate(found, rots[r]);
      probe.push({ rot: r, len: sol.length, sol });
      if (!best || sol.length < best.length) best = sol;
    }
  }
  // Deep-search the most promising orientations. Rank by probe length,
  // then by rotation index; orientations the probe solved nothing for
  // rank last and are only deep-searched if fewer than DEEP_TOP_K
  // orientations produced anything.
  probe.sort((a, b) => a.len - b.len || a.rot - b.rot);
  const deep = probe.slice(0, DEEP_TOP_K);
  for (const p of deep) {
    const cube = cubeFromFacelets(rotateFacelets(facelets, rots[p.rot]));
    if (!cube) continue;
    const found = solveCube(cube, 22, DEEP_NODES, false);
    if (found) {
      const sol = unconjugate(found, rots[p.rot]);
      if (!best || sol.length < best.length) best = sol;
    }
  }
  if (!best) {
    // Should not happen (the probe finds a first solution far inside
    // its budget), but never leave a cube unanswered on a bad day.
    const cube = cubeFromFacelets(facelets);
    if (cube) {
      const found = solveCube(cube, 22, FALLBACK_NODES, false);
      if (found) best = found;
    }
  }
  return best ?? [];
}

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(INPUT).sort()) {
  const facelets = readFileSync(join(INPUT, id, 'cube.txt'), 'utf8').trim();
  const moves = solveFacelets(facelets);
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'solution.txt'), moves.map(MOVE_NAME).join(' ') + '\n');
}
