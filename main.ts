'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Deterministic per-cube work cap (pruning-check units) calibrated for 10 cubes well under 60s on 1 CPU.
const WORK_BUDGET_PER_CUBE = 40_000_000;
const EARLY_STOP_LEN = 14;

const FACE_NAMES = ['U', 'R', 'F', 'D', 'L', 'B'];
const POWER_NAMES = ['', '2', "'"];
const MOVE_NAMES = [];
for (let f = 0; f < 6; f++) {
  for (let p = 0; p < 3; p++) {
    MOVE_NAMES.push(FACE_NAMES[f] + POWER_NAMES[p]);
  }
}

// Phase-2 G1 moves: U, U2, U', R2, F2, D, D2, D', L2, B2
const G1_MOVES = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];
const IS_G1_MOVE = new Uint8Array(18);
for (let i = 0; i < G1_MOVES.length; i++) IS_G1_MOVE[G1_MOVES[i]] = 1;

// 3D facelet geometry: X in {-1(L), 0, +1(R)}, Y in {-1(D), 0, +1(U)}, Z in {-1(B), 0, +1(F)}
function faceletTo3D(idx) {
  const f = (idx / 9) | 0;
  const rem = idx % 9;
  const r = (rem / 3) | 0;
  const c = rem % 3;
  if (f === 0) return [c - 1, 1, r - 1, 0, 1, 0];
  if (f === 1) return [1, 1 - r, 1 - c, 1, 0, 0];
  if (f === 2) return [c - 1, 1 - r, 1, 0, 0, 1];
  if (f === 3) return [c - 1, -1, 1 - r, 0, -1, 0];
  if (f === 4) return [-1, 1 - r, c - 1, -1, 0, 0];
  return [1 - c, 1 - r, -1, 0, 0, -1];
}

const pos3DMap = new Map();
for (let i = 0; i < 54; i++) {
  const [x, y, z, nx, ny, nz] = faceletTo3D(i);
  pos3DMap.set(`${x},${y},${z},${nx},${ny},${nz}`, i);
}

function buildFaceletSrc(rotFn) {
  const src = new Uint8Array(54);
  for (let i = 0; i < 54; i++) {
    const [x, y, z, nx, ny, nz] = faceletTo3D(i);
    const [x2, y2, z2, nx2, ny2, nz2] = rotFn(x, y, z, nx, ny, nz);
    const dst = pos3DMap.get(`${x2},${y2},${z2},${nx2},${ny2},${nz2}`);
    if (dst === undefined) throw new Error(`Invalid 3D rotation at facelet ${i}`);
    src[dst] = i;
  }
  return src;
}

const BASIC_FACELET_SRC = [
  buildFaceletSrc((x, y, z, nx, ny, nz) => y === 1 ? [-z, y, x, -nz, ny, nx] : [x, y, z, nx, ny, nz]),
  buildFaceletSrc((x, y, z, nx, ny, nz) => x === 1 ? [x, z, -y, nx, nz, -ny] : [x, y, z, nx, ny, nz]),
  buildFaceletSrc((x, y, z, nx, ny, nz) => z === 1 ? [y, -x, z, ny, -nx, nz] : [x, y, z, nx, ny, nz]),
  buildFaceletSrc((x, y, z, nx, ny, nz) => y === -1 ? [z, y, -x, nz, ny, -nx] : [x, y, z, nx, ny, nz]),
  buildFaceletSrc((x, y, z, nx, ny, nz) => x === -1 ? [x, -z, y, nx, -nz, ny] : [x, y, z, nx, ny, nz]),
  buildFaceletSrc((x, y, z, nx, ny, nz) => z === -1 ? [-y, x, z, -ny, nx, nz] : [x, y, z, nx, ny, nz]),
];

// Whole-cube 120-degree URF-axis rotations: id, U->F->R->U, U->R->F->U
const ROT_SRCS = [
  buildFaceletSrc((x, y, z, nx, ny, nz) => [x, y, z, nx, ny, nz]),
  buildFaceletSrc((x, y, z, nx, ny, nz) => [z, x, y, nz, nx, ny]),
  buildFaceletSrc((x, y, z, nx, ny, nz) => [y, z, x, ny, nz, nx]),
];

const ROT_COLOR_MAP = [];
const ROT_INV_FACE_MAP = [];
for (let r = 0; r < 3; r++) {
  const src = ROT_SRCS[r];
  const colorMap = new Uint8Array(6);
  const invMap = new Uint8Array(6);
  for (let newF = 0; newF < 6; newF++) {
    const oldF = (src[newF * 9 + 4] / 9) | 0;
    colorMap[oldF] = newF;
    invMap[newF] = oldF;
  }
  ROT_COLOR_MAP.push(colorMap);
  ROT_INV_FACE_MAP.push(invMap);
}

const CORNER_FACELETS = [
  [8, 9, 20],   // URF
  [6, 18, 38],  // UFL
  [0, 36, 47],  // ULB
  [2, 45, 11],  // UBR
  [29, 26, 15], // DFR
  [27, 44, 24], // DLF
  [33, 53, 42], // DBL
  [35, 17, 51], // DRB
];
const CORNER_COLORS = CORNER_FACELETS.map((cf) => cf.map((idx) => (idx / 9) | 0));

const EDGE_FACELETS = [
  [5, 10],  // UR
  [7, 19],  // UF
  [3, 37],  // UL
  [1, 46],  // UB
  [32, 16], // DR
  [28, 25], // DF
  [30, 43], // DL
  [34, 52], // DB
  [23, 12], // FR
  [21, 41], // FL
  [50, 39], // BL
  [48, 14], // BR
];
const EDGE_COLORS = EDGE_FACELETS.map((ef) => ef.map((idx) => (idx / 9) | 0));

function parseFacelets(rawStr) {
  const s = rawStr.replace(/\s+/g, '');
  if (s.length !== 54) {
    throw new Error(`Expected 54 facelets, got ${s.length}`);
  }
  const centerIdx = [4, 13, 22, 31, 40, 49];
  const charToFace = new Map();
  for (let f = 0; f < 6; f++) {
    const ch = s[centerIdx[f]];
    if (charToFace.has(ch)) {
      throw new Error(`Duplicate center character '${ch}'`);
    }
    charToFace.set(ch, f);
  }
  const counts = new Uint8Array(6);
  const f = new Uint8Array(54);
  for (let i = 0; i < 54; i++) {
    const face = charToFace.get(s[i]);
    if (face === undefined) {
      throw new Error(`Unknown facelet character '${s[i]}' at index ${i}`);
    }
    f[i] = face;
    counts[face]++;
  }
  for (let c = 0; c < 6; c++) {
    if (counts[c] !== 9) {
      throw new Error(`Invalid sticker count for face ${c}: ${counts[c]}`);
    }
  }
  return f;
}

function isSolvedFacelets(f) {
  for (let i = 0; i < 54; i++) {
    if (f[i] !== ((i / 9) | 0)) return false;
  }
  return true;
}

function applyMovesFacelets(fIn, moves) {
  let f = new Uint8Array(fIn);
  for (let k = 0; k < moves.length; k++) {
    const m = moves[k];
    const face = (m / 3) | 0;
    const reps = (m % 3) + 1;
    const src = BASIC_FACELET_SRC[face];
    for (let r = 0; r < reps; r++) {
      const nxt = new Uint8Array(54);
      for (let i = 0; i < 54; i++) nxt[i] = f[src[i]];
      f = nxt;
    }
  }
  return f;
}

function faceletsToCubie(f) {
  const cp = new Uint8Array(8);
  const co = new Uint8Array(8);
  const ep = new Uint8Array(12);
  const eo = new Uint8Array(12);
  for (let i = 0; i < 8; i++) {
    const cf = CORNER_FACELETS[i];
    let ori = -1;
    for (let o = 0; o < 3; o++) {
      const col = f[cf[o]];
      if (col === 0 || col === 3) { ori = o; break; }
    }
    if (ori < 0) throw new Error(`Invalid corner orientation at ${i}`);
    const c1 = f[cf[(ori + 1) % 3]];
    const c2 = f[cf[(ori + 2) % 3]];
    let found = -1;
    for (let j = 0; j < 8; j++) {
      if (c1 === CORNER_COLORS[j][1] && c2 === CORNER_COLORS[j][2]) {
        found = j;
        break;
      }
    }
    if (found < 0) throw new Error(`Invalid corner piece at ${i}`);
    cp[i] = found;
    co[i] = (3 - ori) % 3;
  }
  for (let i = 0; i < 12; i++) {
    const ef = EDGE_FACELETS[i];
    const c0 = f[ef[0]];
    const c1 = f[ef[1]];
    let found = -1;
    let o = 0;
    for (let j = 0; j < 12; j++) {
      if (c0 === EDGE_COLORS[j][0] && c1 === EDGE_COLORS[j][1]) { found = j; o = 0; break; }
      if (c0 === EDGE_COLORS[j][1] && c1 === EDGE_COLORS[j][0]) { found = j; o = 1; break; }
    }
    if (found < 0) throw new Error(`Invalid edge piece at ${i}`);
    ep[i] = found;
    eo[i] = o;
  }
  return { cp, co, ep, eo };
}

function multCubie(a, b) {
  const cp = new Uint8Array(8);
  const co = new Uint8Array(8);
  const ep = new Uint8Array(12);
  const eo = new Uint8Array(12);
  for (let i = 0; i < 8; i++) {
    const k = b.cp[i];
    cp[i] = a.cp[k];
    const oriA = a.co[k];
    const oriB = b.co[i];
    let ori;
    if (oriA < 3 && oriB < 3) {
      ori = oriA + oriB;
      if (ori >= 3) ori -= 3;
    } else if (oriA < 3) {
      ori = oriA + oriB;
      if (ori >= 6) ori -= 3;
    } else if (oriB < 3) {
      ori = oriA - oriB;
      if (ori < 3) ori += 3;
    } else {
      ori = oriA - oriB;
      if (ori < 0) ori += 3;
    }
    co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const k = b.ep[i];
    ep[i] = a.ep[k];
    eo[i] = (a.eo[k] + b.eo[i]) & 1;
  }
  return { cp, co, ep, eo };
}

function invCubie(a) {
  const cp = new Uint8Array(8);
  const co = new Uint8Array(8);
  const ep = new Uint8Array(12);
  const eo = new Uint8Array(12);
  for (let i = 0; i < 8; i++) {
    const k = a.cp[i];
    cp[k] = i;
    co[k] = a.co[i] >= 3 ? a.co[i] : (3 - a.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    const k = a.ep[i];
    ep[k] = i;
    eo[k] = a.eo[i];
  }
  return { cp, co, ep, eo };
}

function simplifyMoves(moves) {
  let arr = moves.slice();
  let changed = true;
  while (changed) {
    changed = false;
    const next = [];
    for (let i = 0; i < arr.length; i++) {
      const m = arr[i];
      if (next.length > 0) {
        const prev = next[next.length - 1];
        const fPrev = (prev / 3) | 0;
        const fCur = (m / 3) | 0;
        if (fPrev === fCur) {
          const p = ((prev % 3) + 1 + (m % 3) + 1) % 4;
          next.pop();
          if (p !== 0) next.push(fCur * 3 + (p - 1));
          changed = true;
          continue;
        }
        if (next.length >= 2 && Math.abs(fPrev - fCur) === 3) {
          const prev2 = next[next.length - 2];
          if (((prev2 / 3) | 0) === fCur) {
            const p = ((prev2 % 3) + 1 + (m % 3) + 1) % 4;
            next.pop();
            next.pop();
            if (p !== 0) next.push(fCur * 3 + (p - 1));
            next.push(prev);
            changed = true;
            continue;
          }
        }
      }
      next.push(m);
    }
    arr = next;
  }
  return arr;
}

// Lazy-initialized tables (skipped entirely when all inputs are already solved)
let TABLES = null;

function initTables() {
  if (TABLES) return TABLES;

  const MOVES_CUBIE = new Array(18);
  for (let f = 0; f < 6; f++) {
    const src = BASIC_FACELET_SRC[f];
    const fArr = new Uint8Array(54);
    for (let i = 0; i < 54; i++) fArr[i] = (src[i] / 9) | 0;
    const m1 = faceletsToCubie(fArr);
    const m2 = multCubie(m1, m1);
    const m3 = multCubie(m2, m1);
    MOVES_CUBIE[f * 3 + 0] = m1;
    MOVES_CUBIE[f * 3 + 1] = m2;
    MOVES_CUBIE[f * 3 + 2] = m3;
  }

  const C_NK = Array.from({ length: 13 }, () => new Int32Array(13));
  for (let n = 0; n <= 12; n++) {
    C_NK[n][0] = 1;
    for (let k = 1; k <= n; k++) C_NK[n][k] = C_NK[n - 1][k - 1] + C_NK[n - 1][k];
  }

  function getTwist(co) {
    let t = 0;
    for (let i = 0; i < 7; i++) t = t * 3 + co[i];
    return t;
  }
  function setTwist(t, co) {
    let sum = 0;
    for (let i = 6; i >= 0; i--) {
      const v = t % 3;
      co[i] = v;
      sum += v;
      t = (t / 3) | 0;
    }
    co[7] = (3 - (sum % 3)) % 3;
  }

  function getFlip(eo) {
    let fl = 0;
    for (let i = 0; i < 11; i++) fl = (fl << 1) | eo[i];
    return fl;
  }
  function setFlip(fl, eo) {
    let parity = 0;
    for (let i = 10; i >= 0; i--) {
      const v = fl & 1;
      eo[i] = v;
      parity ^= v;
      fl >>= 1;
    }
    eo[11] = parity;
  }

  function getSlice(ep) {
    let s = 0;
    let k = 1;
    for (let j = 11; j >= 0; j--) {
      if (ep[j] >= 8) s += C_NK[11 - j][k++];
    }
    return s;
  }
  function setSlice(s, ep) {
    let k = 4;
    let other = 0;
    let sl = 8;
    const isSlice = new Uint8Array(12);
    for (let p = 11; p >= 0; p--) {
      if (k > 0 && C_NK[p][k] <= s) {
        s -= C_NK[p][k];
        isSlice[11 - p] = 1;
        k--;
      }
    }
    for (let j = 0; j < 12; j++) ep[j] = isSlice[j] ? sl++ : other++;
  }

  function encodePerm(perm, n) {
    let idx = 0;
    for (let i = 0; i < n - 1; i++) {
      let cnt = 0;
      const pi = perm[i];
      for (let j = i + 1; j < n; j++) {
        if (perm[j] < pi) cnt++;
      }
      idx = idx * (n - i) + cnt;
    }
    return idx;
  }
  function decodePerm(idx, n, out) {
    const lehmer = new Uint8Array(n);
    for (let i = n - 2; i >= 0; i--) {
      const base = n - i;
      lehmer[i] = idx % base;
      idx = (idx / base) | 0;
    }
    const avail = [0, 1, 2, 3, 4, 5, 6, 7];
    for (let i = 0; i < n; i++) {
      const k = lehmer[i];
      out[i] = avail[k];
      for (let j = k; j < n - 1 - i; j++) avail[j] = avail[j + 1];
    }
  }

  // Combination index (0..69) of which 4 slots hold elements {4..7} (solved -> 0)
  function encodeComb4(perm) {
    let s = 0;
    let k = 1;
    for (let j = 7; j >= 0; j--) {
      if (perm[j] >= 4) s += C_NK[7 - j][k++];
    }
    return s;
  }

  // 16 D4h symmetries preserving the {U, D} axis
  const SYM_CUBIE = [];
  const SYM_INV_CUBIE = [];
  for (let mirrorX = 0; mirrorX < 2; mirrorX++) {
    for (let flipY = 0; flipY < 2; flipY++) {
      for (let rotY = 0; rotY < 4; rotY++) {
        const src = buildFaceletSrc((x, y, z, nx, ny, nz) => {
          let ax = x, ay = y, az = z, anx = nx, any = ny, anz = nz;
          for (let r = 0; r < rotY; r++) {
            [ax, az] = [-az, ax];
            [anx, anz] = [-anz, anx];
          }
          if (flipY) { ax = -ax; ay = -ay; anx = -anx; any = -any; }
          if (mirrorX) { ax = -ax; anx = -anx; }
          return [ax, ay, az, anx, any, anz];
        });
        const cp = new Uint8Array(8);
        const co = new Uint8Array(8);
        const ep = new Uint8Array(12);
        const eo = new Uint8Array(12);
        for (let i = 0; i < 8; i++) {
          const f0 = src[CORNER_FACELETS[i][0]];
          for (let j = 0; j < 8; j++) {
            if (CORNER_FACELETS[j][0] === f0) {
              cp[i] = j;
              co[i] = mirrorX ? 3 : 0;
              break;
            }
          }
        }
        for (let i = 0; i < 12; i++) {
          const f0 = src[EDGE_FACELETS[i][0]];
          for (let j = 0; j < 12; j++) {
            const idx = EDGE_FACELETS[j].indexOf(f0);
            if (idx !== -1) { ep[i] = j; eo[i] = idx; break; }
          }
        }
        const c = { cp, co, ep, eo };
        SYM_CUBIE.push(c);
        SYM_INV_CUBIE.push(invCubie(c));
      }
    }
  }
  const SYM_INV_IDX = new Uint8Array(16);
  for (let s = 0; s < 16; s++) {
    for (let k = 0; k < 16; k++) {
      let ok = true;
      for (let i = 0; i < 12; i++) {
        if (SYM_CUBIE[s].ep[SYM_CUBIE[k].ep[i]] !== i) { ok = false; break; }
      }
      if (ok && SYM_CUBIE[s].co[0] === SYM_CUBIE[k].co[0]) {
        SYM_INV_IDX[s] = k;
        break;
      }
    }
  }

  const twistMove = new Uint16Array(2187 * 18);
  {
    const co = new Uint8Array(8);
    const co2 = new Uint8Array(8);
    for (let t = 0; t < 2187; t++) {
      setTwist(t, co);
      for (let m = 0; m < 18; m++) {
        const mc = MOVES_CUBIE[m];
        for (let i = 0; i < 8; i++) co2[i] = (co[mc.cp[i]] + mc.co[i]) % 3;
        twistMove[t * 18 + m] = getTwist(co2);
      }
    }
  }

  const flipMove = new Uint16Array(2048 * 18);
  {
    const eo = new Uint8Array(12);
    const eo2 = new Uint8Array(12);
    for (let fl = 0; fl < 2048; fl++) {
      setFlip(fl, eo);
      for (let m = 0; m < 18; m++) {
        const mc = MOVES_CUBIE[m];
        for (let i = 0; i < 12; i++) eo2[i] = (eo[mc.ep[i]] + mc.eo[i]) & 1;
        flipMove[fl * 18 + m] = getFlip(eo2);
      }
    }
  }

  const sliceMove = new Uint16Array(495 * 18);
  {
    const ep = new Uint8Array(12);
    const ep2 = new Uint8Array(12);
    for (let s = 0; s < 495; s++) {
      setSlice(s, ep);
      for (let m = 0; m < 18; m++) {
        const mc = MOVES_CUBIE[m];
        for (let i = 0; i < 12; i++) ep2[i] = ep[mc.ep[i]];
        sliceMove[s * 18 + m] = getSlice(ep2);
      }
    }
  }

  const cpMove = new Uint16Array(40320 * 18);
  const cpToComb = new Uint8Array(40320);
  {
    const cp = new Uint8Array(8);
    const cp2 = new Uint8Array(8);
    for (let c = 0; c < 40320; c++) {
      decodePerm(c, 8, cp);
      cpToComb[c] = encodeComb4(cp);
      for (let m = 0; m < 18; m++) {
        const mcp = MOVES_CUBIE[m].cp;
        for (let i = 0; i < 8; i++) cp2[i] = cp[mcp[i]];
        cpMove[c * 18 + m] = encodePerm(cp2, 8);
      }
    }
  }

  const udepMove = new Uint16Array(40320 * 10);
  const udepToComb = new Uint8Array(40320);
  {
    const ep = new Uint8Array(8);
    const ep2 = new Uint8Array(8);
    for (let u = 0; u < 40320; u++) {
      decodePerm(u, 8, ep);
      udepToComb[u] = encodeComb4(ep);
      for (let gi = 0; gi < 10; gi++) {
        const mep = MOVES_CUBIE[G1_MOVES[gi]].ep;
        for (let i = 0; i < 8; i++) ep2[i] = ep[mep[i]];
        udepMove[u * 10 + gi] = encodePerm(ep2, 8);
      }
    }
  }

  const slicepMove = new Uint16Array(24 * 10);
  {
    const sp = new Uint8Array(4);
    const sp2 = new Uint8Array(4);
    for (let s = 0; s < 24; s++) {
      decodePerm(s, 4, sp);
      for (let gi = 0; gi < 10; gi++) {
        const mep = MOVES_CUBIE[G1_MOVES[gi]].ep;
        for (let i = 0; i < 4; i++) sp2[i] = sp[mep[8 + i] - 8];
        slicepMove[s * 10 + gi] = encodePerm(sp2, 4);
      }
    }
  }

  // Incremental 4-slice-edge position tracking in Phase 1 (O(1) slicep lookup at G1)
  const slice4Move = new Uint16Array(11880 * 18);
  const slice4ToSlicep = new Int8Array(11880).fill(-1);
  function encodeSlice4(pos) {
    let idx = 0;
    for (let i = 0; i < 4; i++) {
      let r = pos[i];
      for (let j = 0; j < i; j++) if (pos[j] < pos[i]) r--;
      idx = idx * (12 - i) + r;
    }
    return idx;
  }
  function decodeSlice4(idx, pos) {
    const rem = new Uint8Array(4);
    for (let i = 3; i >= 0; i--) {
      const b = 12 - i;
      rem[i] = idx % b;
      idx = (idx / b) | 0;
    }
    const avail = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    for (let i = 0; i < 4; i++) {
      const k = rem[i];
      pos[i] = avail[k];
      for (let j = k; j < 11 - i; j++) avail[j] = avail[j + 1];
    }
  }
  function getSlice4FromEp(ep) {
    const pos = new Uint8Array(4);
    for (let slot = 0; slot < 12; slot++) {
      if (ep[slot] >= 8) pos[ep[slot] - 8] = slot;
    }
    return encodeSlice4(pos);
  }
  {
    const invMep = Array.from({ length: 18 }, (_, m) => {
      const inv = new Uint8Array(12);
      for (let i = 0; i < 12; i++) inv[MOVES_CUBIE[m].ep[i]] = i;
      return inv;
    });
    const pos = new Uint8Array(4);
    const pos2 = new Uint8Array(4);
    const sp = new Uint8Array(4);
    for (let idx = 0; idx < 11880; idx++) {
      decodeSlice4(idx, pos);
      if (pos[0] >= 8 && pos[1] >= 8 && pos[2] >= 8 && pos[3] >= 8) {
        for (let k = 0; k < 4; k++) sp[pos[k] - 8] = k;
        slice4ToSlicep[idx] = encodePerm(sp, 4);
      }
      for (let m = 0; m < 18; m++) {
        const im = invMep[m];
        for (let k = 0; k < 4; k++) pos2[k] = im[pos[k]];
        slice4Move[idx * 18 + m] = encodeSlice4(pos2);
      }
    }
  }

  // Exact 16-fold D4h symmetry-reduced Phase-1 pruning table (64,430 * 2,187 = 140,908,410 bytes)
  const twistConj = new Uint16Array(2187 * 16);
  {
    const co = new Uint8Array(8);
    const cpId = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]);
    const epId = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    const eoId = new Uint8Array(12);
    for (let t = 0; t < 2187; t++) {
      setTwist(t, co);
      const c = { cp: cpId, co, ep: epId, eo: eoId };
      for (let s = 0; s < 16; s++) {
        twistConj[t * 16 + s] = getTwist(multCubie(multCubie(SYM_CUBIE[s], c), SYM_INV_CUBIE[s]).co);
      }
    }
  }
  let twistMoveConj = new Uint16Array(18 * 16 * 2187);
  for (let m = 0; m < 18; m++) {
    for (let s = 0; s < 16; s++) {
      const base = (m * 16 + s) * 2187;
      for (let tw = 0; tw < 2187; tw++) {
        twistMoveConj[base + tw] = twistConj[twistMove[tw * 18 + m] * 16 + s];
      }
    }
  }
  const sliceSym = new Uint16Array(495 * 16);
  {
    const ep = new Uint8Array(12);
    const ep2 = new Uint8Array(12);
    for (let sl = 0; sl < 495; sl++) {
      setSlice(sl, ep);
      for (let s = 0; s < 16; s++) {
        const S = SYM_CUBIE[s];
        const Sinv = SYM_INV_CUBIE[s];
        for (let i = 0; i < 12; i++) ep2[i] = S.ep[ep[Sinv.ep[i]]];
        sliceSym[sl * 16 + s] = getSlice(ep2);
      }
    }
  }
  const flipPermOnly = new Uint16Array(2048 * 16);
  const sliceFlipXor = new Uint16Array(495 * 16);
  {
    const eo = new Uint8Array(12);
    const eo2 = new Uint8Array(12);
    const ep = new Uint8Array(12);
    for (let fl = 0; fl < 2048; fl++) {
      setFlip(fl, eo);
      for (let s = 0; s < 16; s++) {
        const Sinv = SYM_INV_CUBIE[s];
        for (let i = 0; i < 12; i++) eo2[i] = eo[Sinv.ep[i]];
        flipPermOnly[fl * 16 + s] = getFlip(eo2);
      }
    }
    for (let sl = 0; sl < 495; sl++) {
      setSlice(sl, ep);
      for (let s = 0; s < 16; s++) {
        const S = SYM_CUBIE[s];
        const Sinv = SYM_INV_CUBIE[s];
        for (let i = 0; i < 12; i++) eo2[i] = S.eo[ep[Sinv.ep[i]]] ^ Sinv.eo[i];
        sliceFlipXor[sl * 16 + s] = getFlip(eo2);
      }
    }
  }

  const flipSliceRawToSym = new Int32Array(2048 * 495).fill(-1);
  const flipSliceRepToRaw = new Int32Array(64430);
  const flipSliceSelfSym = new Uint16Array(64430);
  let numFSCls = 0;
  for (let sl = 0; sl < 495; sl++) {
    for (let fl = 0; fl < 2048; fl++) {
      const raw = fl * 495 + sl;
      if (flipSliceRawToSym[raw] !== -1) continue;
      const cls = numFSCls++;
      flipSliceRepToRaw[cls] = raw;
      let selfMask = 0;
      for (let s = 0; s < 16; s++) {
        const raw2 = (flipPermOnly[fl * 16 + s] ^ sliceFlipXor[sl * 16 + s]) * 495 + sliceSym[sl * 16 + s];
        if (raw2 === raw) selfMask |= (1 << s);
        if (flipSliceRawToSym[raw2] === -1) flipSliceRawToSym[raw2] = (cls << 4) | SYM_INV_IDX[s];
      }
      flipSliceSelfSym[cls] = selfMask;
    }
  }
  let flipSliceMove = new Int32Array(numFSCls * 18);
  for (let cls = 0; cls < numFSCls; cls++) {
    const raw = flipSliceRepToRaw[cls];
    const fl = (raw / 495) | 0;
    const sl = raw % 495;
    for (let m = 0; m < 18; m++) {
      flipSliceMove[cls * 18 + m] = flipSliceRawToSym[flipMove[fl * 18 + m] * 495 + sliceMove[sl * 18 + m]];
    }
  }

  const P1_TOTAL = numFSCls * 2187;
  const p1Prun = new Uint8Array(P1_TOTAL).fill(255);
  p1Prun[0] = 0;
  {
    let q = new Int32Array(851311);
    let head = 0;
    let tail = 0;
    let done = 1;
    q[tail++] = 0;
    for (let d = 0; d <= 7; d++) {
      const levelEnd = tail;
      const nd = d + 1;
      while (head < levelEnd) {
        const idx = q[head++];
        const cls = (idx / 2187) | 0;
        const tw = idx - cls * 2187;
        const fmOff = cls * 18;
        const tmOff = tw * 18;
        for (let m = 0; m < 18; m++) {
          const fsP = flipSliceMove[fmOff + m];
          const nCls = fsP >>> 4;
          const nTw = twistConj[twistMove[tmOff + m] * 16 + (fsP & 15)];
          const nIdx = nCls * 2187 + nTw;
          if (p1Prun[nIdx] === 255) {
            p1Prun[nIdx] = nd;
            done++;
            if (nd <= 7) q[tail++] = nIdx;
            const mask = flipSliceSelfSym[nCls];
            if (mask !== 1) {
              for (let s = 1; s < 16; s++) {
                if (mask & (1 << s)) {
                  const sIdx = nCls * 2187 + twistConj[nTw * 16 + s];
                  if (p1Prun[sIdx] === 255) {
                    p1Prun[sIdx] = nd;
                    done++;
                    if (nd <= 7) q[tail++] = sIdx;
                  }
                }
              }
            }
          }
        }
      }
    }
    q = null;
    const twList = new Uint16Array(2187);
    for (let cls = 0; cls < numFSCls; cls++) {
      const cBase = cls * 2187;
      let cnt = 0;
      for (let tw = 0; tw < 2187; tw++) if (p1Prun[cBase + tw] === 8) twList[cnt++] = tw;
      if (cnt === 0) continue;
      const fmOff = cls * 18;
      for (let m = 0; m < 18; m++) {
        const fsP = flipSliceMove[fmOff + m];
        const nCls = fsP >>> 4;
        const nBase = nCls * 2187;
        const msBase = (m * 16 + (fsP & 15)) * 2187;
        const mask = flipSliceSelfSym[nCls];
        if (mask === 1) {
          for (let i = 0; i < cnt; i++) {
            const nIdx = nBase + twistMoveConj[msBase + twList[i]];
            if (p1Prun[nIdx] === 255) { p1Prun[nIdx] = 9; done++; }
          }
        } else {
          for (let i = 0; i < cnt; i++) {
            const nTw = twistMoveConj[msBase + twList[i]];
            if (p1Prun[nBase + nTw] === 255) {
              p1Prun[nBase + nTw] = 9;
              done++;
              for (let s = 1; s < 16; s++) {
                if (mask & (1 << s)) {
                  const sIdx = nBase + twistConj[nTw * 16 + s];
                  if (p1Prun[sIdx] === 255) { p1Prun[sIdx] = 9; done++; }
                }
              }
            }
          }
        }
      }
    }
    const todo = new Uint16Array(2187);
    for (let d = 9; done < P1_TOTAL; d++) {
      const nd = d + 1;
      let added = 0;
      for (let cls = 0; cls < numFSCls; cls++) {
        const cBase = cls * 2187;
        let cnt = 0;
        for (let tw = 0; tw < 2187; tw++) if (p1Prun[cBase + tw] === 255) todo[cnt++] = tw;
        if (cnt === 0) continue;
        const fmOff = cls * 18;
        for (let m = 0; m < 18 && cnt > 0; m++) {
          const fsP = flipSliceMove[fmOff + m];
          const nBase = (fsP >>> 4) * 2187;
          const msBase = (m * 16 + (fsP & 15)) * 2187;
          let write = 0;
          for (let i = 0; i < cnt; i++) {
            const tw = todo[i];
            if (p1Prun[nBase + twistMoveConj[msBase + tw]] === d) {
              p1Prun[cBase + tw] = nd;
              added++;
            } else {
              todo[write++] = tw;
            }
          }
          cnt = write;
        }
      }
      done += added;
      if (added === 0) break;
    }
  }
  flipSliceMove = null;
  twistMoveConj = null;

  // Phase-2 pruning tables: csPrun, usPrun, cuCombPrun (cp x U/D-edge comb), ucCombPrun (udep x U/D-corner comb)
  const uCombMove = new Uint8Array(70 * 10);
  {
    const combToU = new Uint16Array(70);
    for (let u = 0; u < 40320; u++) combToU[udepToComb[u]] = u;
    for (let c = 0; c < 70; c++) {
      const u = combToU[c];
      for (let gi = 0; gi < 10; gi++) uCombMove[c * 10 + gi] = udepToComb[udepMove[u * 10 + gi]];
    }
  }
  const cCombMove = new Uint8Array(70 * 10);
  {
    const combToC = new Uint16Array(70);
    for (let c = 0; c < 40320; c++) combToC[cpToComb[c]] = c;
    for (let c = 0; c < 70; c++) {
      const cp = combToC[c];
      for (let gi = 0; gi < 10; gi++) cCombMove[c * 10 + gi] = cpToComb[cpMove[cp * 18 + G1_MOVES[gi]]];
    }
  }

  function buildPrun2(sizeA, sizeB, moveA, moveB, strideA, strideB, moveIdxs) {
    const total = sizeA * sizeB;
    const dist = new Uint8Array(total).fill(255);
    const q = new Int32Array(total);
    let head = 0;
    let tail = 0;
    dist[0] = 0;
    q[tail++] = 0;
    while (head < tail && tail < total) {
      const idx = q[head++];
      const d = dist[idx] + 1;
      const a = (idx / sizeB) | 0;
      const b = idx - a * sizeB;
      const aOff = a * strideA;
      const bOff = b * strideB;
      for (let k = 0; k < 10; k++) {
        const mk = moveIdxs ? moveIdxs[k] : k;
        const nIdx = moveA[aOff + mk] * sizeB + moveB[bOff + k];
        if (dist[nIdx] === 255) {
          dist[nIdx] = d;
          q[tail++] = nIdx;
          if (tail === total) break;
        }
      }
    }
    return dist;
  }

  const csPrun = buildPrun2(40320, 24, cpMove, slicepMove, 18, 10, G1_MOVES);
  const usPrun = buildPrun2(40320, 24, udepMove, slicepMove, 10, 10, null);
  const cuCombPrun = buildPrun2(40320, 70, cpMove, uCombMove, 18, 10, G1_MOVES);
  const ucCombPrun = buildPrun2(40320, 70, udepMove, cCombMove, 10, 10, null);

  // L1-resident coordinate filters for rem1 === 1 and rem1 === 2
  const twDist1 = new Uint8Array(2187);
  const flDist1 = new Uint8Array(2048);
  const slDist1 = new Uint8Array(495);
  const twDist2 = new Uint8Array(2187);
  const flDist2 = new Uint8Array(2048);
  const slDist2 = new Uint8Array(495);
  twDist1[0] = 1; flDist1[0] = 1; slDist1[0] = 1;
  twDist2[0] = 1; flDist2[0] = 1; slDist2[0] = 1;
  for (let m = 0; m < 18; m++) {
    const t1 = twistMove[m];
    const f1 = flipMove[m];
    const s1 = sliceMove[m];
    twDist1[t1] = 1; flDist1[f1] = 1; slDist1[s1] = 1;
    twDist2[t1] = 1; flDist2[f1] = 1; slDist2[s1] = 1;
    for (let m2 = 0; m2 < 18; m2++) {
      twDist2[twistMove[t1 * 18 + m2]] = 1;
      flDist2[flipMove[f1 * 18 + m2]] = 1;
      slDist2[sliceMove[s1 * 18 + m2]] = 1;
    }
  }

  const P1_NEXT_MOVES = Array.from({ length: 7 }, (_, lastFace) => {
    const arr = [];
    for (let m = 0; m < 18; m++) {
      const f = (m / 3) | 0;
      if (f === lastFace) continue;
      if (lastFace === 3 && f === 0) continue;
      if (lastFace === 4 && f === 1) continue;
      if (lastFace === 5 && f === 2) continue;
      arr.push(m);
    }
    return new Uint8Array(arr);
  });

  const P2_NEXT_MOVES = Array.from({ length: 7 }, (_, lastFace) => {
    const arr = [];
    for (let gi = 0; gi < 10; gi++) {
      const f = (G1_MOVES[gi] / 3) | 0;
      if (f === lastFace) continue;
      if (lastFace === 3 && f === 0) continue;
      if (lastFace === 4 && f === 1) continue;
      if (lastFace === 5 && f === 2) continue;
      arr.push(gi);
    }
    return new Uint8Array(arr);
  });

  const EDGE_PERMS_FLAT = new Uint8Array(18 * 12);
  for (let m = 0; m < 18; m++) EDGE_PERMS_FLAT.set(MOVES_CUBIE[m].ep, m * 12);

  TABLES = {
    getTwist,
    getFlip,
    getSlice,
    encodePerm,
    getSlice4FromEp,
    twistMove,
    flipMove,
    sliceMove,
    cpMove,
    udepMove,
    slicepMove,
    slice4Move,
    slice4ToSlicep,
    cpToComb,
    udepToComb,
    twistConj,
    flipSliceRawToSym,
    p1Prun,
    csPrun,
    usPrun,
    cuCombPrun,
    ucCombPrun,
    twDist1,
    flDist1,
    slDist1,
    twDist2,
    flDist2,
    slDist2,
    P1_NEXT_MOVES,
    P2_NEXT_MOVES,
    EDGE_PERMS_FLAT,
  };
  return TABLES;
}

function solveCubeFacelets(fInput, workBudget) {
  if (isSolvedFacelets(fInput)) return [];

  const T = initTables();
  const {
    getTwist,
    getFlip,
    getSlice,
    encodePerm,
    getSlice4FromEp,
    twistMove,
    flipMove,
    sliceMove,
    cpMove,
    udepMove,
    slicepMove,
    slice4Move,
    slice4ToSlicep,
    cpToComb,
    udepToComb,
    twistConj,
    flipSliceRawToSym,
    p1Prun,
    csPrun,
    usPrun,
    cuCombPrun,
    ucCombPrun,
    twDist1,
    flDist1,
    slDist1,
    twDist2,
    flDist2,
    slDist2,
    P1_NEXT_MOVES,
    P2_NEXT_MOVES,
    EDGE_PERMS_FLAT,
  } = T;

  const views = [];
  for (let r = 0; r < 3; r++) {
    const cmap = ROT_COLOR_MAP[r];
    const src = ROT_SRCS[r];
    const invFaceMap = ROT_INV_FACE_MAP[r];
    const fRot = new Uint8Array(54);
    for (let i = 0; i < 54; i++) fRot[i] = cmap[fInput[src[i]]];
    const cFwd = faceletsToCubie(fRot);
    const cInv = invCubie(cFwd);
    for (const [isInv, c] of [[false, cFwd], [true, cInv]]) {
      const tw = getTwist(c.co);
      const fl = getFlip(c.eo);
      const sl = getSlice(c.ep);
      const fsP = flipSliceRawToSym[fl * 495 + sl];
      const h1 = p1Prun[(fsP >>> 4) * 2187 + twistConj[tw * 16 + (fsP & 15)]];
      views.push({
        isInv,
        invFaceMap,
        tw,
        fl,
        sl,
        cp: encodePerm(c.cp, 8),
        s4: getSlice4FromEp(c.ep),
        ep: c.ep,
        h1,
      });
    }
  }
  views.sort((a, b) => a.h1 - b.h1);

  let bestLen = 999;
  let bestMoves = null;
  let work = 0;
  let viewLimit = 0;

  const p1Moves = new Uint8Array(32);
  const p2Moves = new Uint8Array(32);
  const scratchEp1 = new Uint8Array(12);
  const scratchEp2 = new Uint8Array(12);

  let curView = null;
  let curD1 = 0;
  let curMaxD2 = 0;
  let p2Left = 0;
  let curP2Cap = 0;
  let curStopOnFirst = false;

  function translateAndSave(d1, d2) {
    const view = curView;
    const raw = new Array(d1 + d2);
    if (!view.isInv) {
      for (let i = 0; i < d1; i++) {
        const m = p1Moves[i];
        raw[i] = view.invFaceMap[(m / 3) | 0] * 3 + (m % 3);
      }
      for (let i = 0; i < d2; i++) {
        const m = G1_MOVES[p2Moves[i]];
        raw[d1 + i] = view.invFaceMap[(m / 3) | 0] * 3 + (m % 3);
      }
    } else {
      for (let i = 0; i < d2; i++) {
        const m = G1_MOVES[p2Moves[d2 - 1 - i]];
        raw[i] = view.invFaceMap[(m / 3) | 0] * 3 + (2 - (m % 3));
      }
      for (let i = 0; i < d1; i++) {
        const m = p1Moves[d1 - 1 - i];
        raw[d2 + i] = view.invFaceMap[(m / 3) | 0] * 3 + (2 - (m % 3));
      }
    }
    const out = simplifyMoves(raw);
    if (out.length < bestLen) {
      bestLen = out.length;
      bestMoves = out;
      return true;
    }
    return false;
  }

  function searchP2(cp, udep, slicep, depth, lastFace) {
    if (p2Left <= 0) return false;
    if (depth === curMaxD2) {
      if (cp === 0 && udep === 0 && slicep === 0) {
        return translateAndSave(curD1, depth);
      }
      return false;
    }
    const rem = curMaxD2 - depth;
    const nexts = P2_NEXT_MOVES[lastFace];
    const cpOff = cp * 18;
    const udOff = udep * 10;
    const slOff = slicep * 10;
    for (let i = 0; i < nexts.length; i++) {
      work++;
      p2Left--;
      const gi = nexts[i];
      const m = G1_MOVES[gi];
      const ncp = cpMove[cpOff + m];
      const nsl = slicepMove[slOff + gi];
      if (csPrun[ncp * 24 + nsl] >= rem) {
        if (p2Left <= 0) return false;
        continue;
      }
      const nud = udepMove[udOff + gi];
      if (
        usPrun[nud * 24 + nsl] >= rem ||
        cuCombPrun[ncp * 70 + udepToComb[nud]] >= rem ||
        ucCombPrun[nud * 70 + cpToComb[ncp]] >= rem
      ) {
        if (p2Left <= 0) return false;
        continue;
      }
      p2Moves[depth] = gi;
      if (searchP2(ncp, nud, nsl, depth + 1, (m / 3) | 0)) return true;
      if (p2Left <= 0) return false;
    }
    return false;
  }

  function onG1Hit(d1, lastFace, cp, slice4) {
    const slicep = slice4ToSlicep[slice4];
    let maxD2 = bestLen - 1 - d1;
    if (maxD2 > 18) maxD2 = 18;
    let h2 = csPrun[cp * 24 + slicep];
    if (h2 > maxD2) return false;

    scratchEp1.set(curView.ep);
    let cur = scratchEp1;
    let nxt = scratchEp2;
    for (let i = 0; i < d1; i++) {
      const mOff = p1Moves[i] * 12;
      for (let e = 0; e < 12; e++) nxt[e] = cur[EDGE_PERMS_FLAT[mOff + e]];
      const tmp = cur;
      cur = nxt;
      nxt = tmp;
    }
    let udep = 0;
    for (let i = 0; i < 7; i++) {
      let cnt = 0;
      const pi = cur[i];
      for (let j = i + 1; j < 8; j++) if (cur[j] < pi) cnt++;
      udep = udep * (8 - i) + cnt;
    }

    const hus = usPrun[udep * 24 + slicep];
    if (hus > maxD2) return false;
    if (hus > h2) h2 = hus;
    const hcu = cuCombPrun[cp * 70 + udepToComb[udep]];
    if (hcu > maxD2) return false;
    if (hcu > h2) h2 = hcu;
    const huc = ucCombPrun[udep * 70 + cpToComb[cp]];
    if (huc > maxD2) return false;
    if (huc > h2) h2 = huc;

    if (h2 === 0) return translateAndSave(d1, 0);
    for (let d2 = h2; d2 <= maxD2; d2++) {
      curMaxD2 = d2;
      p2Left = curP2Cap;
      if (searchP2(cp, udep, slicep, 0, d1 > 0 ? lastFace : 6)) return true;
    }
    return false;
  }

  function searchP1(tw, fl, sl, cp, s4, depth, lastFace) {
    if (work >= viewLimit) return false;
    const rem = curD1 - depth;
    if (rem === 0) {
      if (depth > 0 && IS_G1_MOVE[p1Moves[depth - 1]]) return false;
      const found = onG1Hit(depth, lastFace, cp, s4);
      return curStopOnFirst && found;
    }
    const nexts = P1_NEXT_MOVES[lastFace];
    const rem1 = rem - 1;
    const twOff = tw * 18;
    const flOff = fl * 18;
    const slOff = sl * 18;
    const cpOff = cp * 18;
    const s4Off = s4 * 18;

    if (rem1 === 0) {
      for (let i = 0; i < nexts.length; i++) {
        const m = nexts[i];
        if (IS_G1_MOVE[m]) continue;
        work++;
        if (flipMove[flOff + m] !== 0 || twistMove[twOff + m] !== 0 || sliceMove[slOff + m] !== 0) continue;
        p1Moves[depth] = m;
        if (searchP1(0, 0, 0, cpMove[cpOff + m], slice4Move[s4Off + m], depth + 1, (m / 3) | 0)) {
          if (curStopOnFirst) return true;
        }
        if (work >= viewLimit) return false;
      }
      return false;
    }

    if (rem1 === 1) {
      for (let i = 0; i < nexts.length; i++) {
        const m = nexts[i];
        work++;
        const nfl = flipMove[flOff + m];
        if (!flDist1[nfl]) continue;
        const ntw = twistMove[twOff + m];
        if (!twDist1[ntw]) continue;
        const nsl = sliceMove[slOff + m];
        if (!slDist1[nsl]) continue;
        const fsP = flipSliceRawToSym[nfl * 495 + nsl];
        if (p1Prun[(fsP >>> 4) * 2187 + twistConj[ntw * 16 + (fsP & 15)]] > 1) continue;
        p1Moves[depth] = m;
        if (searchP1(ntw, nfl, nsl, cpMove[cpOff + m], slice4Move[s4Off + m], depth + 1, (m / 3) | 0)) {
          if (curStopOnFirst) return true;
        }
        if (work >= viewLimit) return false;
      }
      return false;
    }

    if (rem1 === 2) {
      for (let i = 0; i < nexts.length; i++) {
        const m = nexts[i];
        work++;
        const nfl = flipMove[flOff + m];
        if (!flDist2[nfl]) continue;
        const ntw = twistMove[twOff + m];
        if (!twDist2[ntw]) continue;
        const nsl = sliceMove[slOff + m];
        if (!slDist2[nsl]) continue;
        const fsP = flipSliceRawToSym[nfl * 495 + nsl];
        if (p1Prun[(fsP >>> 4) * 2187 + twistConj[ntw * 16 + (fsP & 15)]] > 2) continue;
        p1Moves[depth] = m;
        if (searchP1(ntw, nfl, nsl, cpMove[cpOff + m], slice4Move[s4Off + m], depth + 1, (m / 3) | 0)) {
          if (curStopOnFirst) return true;
        }
        if (work >= viewLimit) return false;
      }
      return false;
    }

    for (let i = 0; i < nexts.length; i++) {
      const m = nexts[i];
      work++;
      if (work >= viewLimit) return false;
      const ntw = twistMove[twOff + m];
      const nfl = flipMove[flOff + m];
      const nsl = sliceMove[slOff + m];
      const fsP = flipSliceRawToSym[nfl * 495 + nsl];
      if (p1Prun[(fsP >>> 4) * 2187 + twistConj[ntw * 16 + (fsP & 15)]] > rem1) continue;
      p1Moves[depth] = m;
      if (searchP1(ntw, nfl, nsl, cpMove[cpOff + m], slice4Move[s4Off + m], depth + 1, (m / 3) | 0)) {
        if (curStopOnFirst) return true;
      }
      if (work >= viewLimit) return false;
    }
    return false;
  }

  // Pass 1: fast initial solution
  curStopOnFirst = true;
  curP2Cap = 50_000;
  viewLimit = 1e9;
  for (let d1 = views[0].h1; d1 <= 12 && !bestMoves; d1++) {
    for (let vi = 0; vi < 6 && !bestMoves; vi++) {
      const v = views[vi];
      if (d1 < v.h1) continue;
      curView = v;
      curD1 = d1;
      searchP1(v.tw, v.fl, v.sl, v.cp, v.s4, 0, 6);
    }
  }

  // Guaranteed fallback if Pass 1 did not hit within 50k Phase-2 cap
  if (!bestMoves) {
    curP2Cap = 20_000_000;
    for (let d1 = views[0].h1; d1 <= 14 && !bestMoves; d1++) {
      for (let vi = 0; vi < 6 && !bestMoves; vi++) {
        const v = views[vi];
        if (d1 < v.h1) continue;
        curView = v;
        curD1 = d1;
        searchP1(v.tw, v.fl, v.sl, v.cp, v.s4, 0, 6);
      }
    }
  }

  // Pass 2: interleaved progressive deepening across all 6 canonical views
  curStopOnFirst = false;
  curP2Cap = 12_000;

  function effectiveCap() {
    if (bestLen <= EARLY_STOP_LEN) return 0;
    if (bestLen === 15) return Math.min(workBudget, 12_000_000);
    if (bestLen === 16) return Math.min(workBudget, 24_000_000);
    return workBudget;
  }

  for (let d1 = views[0].h1; d1 <= 14 && d1 < bestLen && work < effectiveCap(); d1++) {
    for (let vi = 0; vi < 6 && d1 < bestLen; vi++) {
      const cap = effectiveCap();
      if (work >= cap) break;
      const v = views[vi];
      if (d1 < v.h1) continue;
      const remBudget = cap - work;
      viewLimit = (d1 >= 13) ? work + Math.ceil(remBudget / (6 - vi)) : cap;
      curView = v;
      curD1 = d1;
      searchP1(v.tw, v.fl, v.sl, v.cp, v.s4, 0, 6);
    }
  }

  if (!bestMoves) {
    throw new Error('Solver failed to produce a solution');
  }
  return bestMoves;
}

function parseCliArgs(argv) {
  let inputDir = '/input';
  let outputDir = '/output';
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--input' && i + 1 < argv.length) {
      inputDir = argv[++i];
    } else if (a === '--output' && i + 1 < argv.length) {
      outputDir = argv[++i];
    } else if (!a.startsWith('-')) {
      positional.push(a);
    }
  }
  if (positional.length >= 1) inputDir = positional[0];
  if (positional.length >= 2) outputDir = positional[1];
  return { inputDir, outputDir };
}

function main() {
  const { inputDir, outputDir } = parseCliArgs(process.argv.slice(2));
  if (!fs.existsSync(inputDir)) {
    throw new Error(`Input directory does not exist: ${inputDir}`);
  }
  const entries = fs.readdirSync(inputDir, { withFileTypes: true });
  const ids = entries
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .filter((name) => fs.existsSync(path.join(inputDir, name, 'cube.txt')))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  fs.mkdirSync(outputDir, { recursive: true });

  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const cubePath = path.join(inputDir, id, 'cube.txt');
    const raw = fs.readFileSync(cubePath, 'utf8');
    const fInput = parseFacelets(raw);

    let outStr = '';
    if (!isSolvedFacelets(fInput)) {
      const moves = solveCubeFacelets(fInput, WORK_BUDGET_PER_CUBE);
      const verified = applyMovesFacelets(fInput, moves);
      if (!isSolvedFacelets(verified)) {
        throw new Error(`Internal verification failed for ${id}`);
      }
      outStr = moves.map((m) => MOVE_NAMES[m]).join(' ');
    }

    const outSubdir = path.join(outputDir, id);
    fs.mkdirSync(outSubdir, { recursive: true });
    fs.writeFileSync(path.join(outSubdir, 'solution.txt'), outStr, 'utf8');
  }
}

main();
