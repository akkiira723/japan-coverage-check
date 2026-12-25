'use strict';

// ---------- 定数 ----------
const SEASON_COLORS = ['#ff7eb6', '#35d07f', '#ff9f1c', '#ffffff']; // 春 夏 秋 冬
const PREF_SHORT = ['北海道', '青森', '岩手', '宮城', '秋田', '山形', '福島', '茨城', '栃木', '群馬', '埼玉', '千葉', '東京', '神奈川',
  '新潟', '富山', '石川', '福井', '山梨', '長野', '岐阜', '静岡', '愛知', '三重', '滋賀', '京都', '大阪', '兵庫', '奈良', '和歌山',
  '鳥取', '島根', '岡山', '広島', '山口', '徳島', '香川', '愛媛', '高知', '福岡', '佐賀', '長崎', '熊本', '大分', '宮崎', '鹿児島', '沖縄'];
const PREF_GROUPS = [
  ['北海道', [1]], ['東北', [2, 3, 4, 5, 6, 7]], ['関東', [8, 9, 10, 11, 12, 13, 14]],
  ['中部', [15, 16, 17, 18, 19, 20, 21, 22, 23]], ['近畿', [24, 25, 26, 27, 28, 29, 30]],
  ['中国', [31, 32, 33, 34, 35]], ['四国', [36, 37, 38, 39]], ['九州沖縄', [40, 41, 42, 43, 44, 45, 46, 47]],
];
const MIN_CELL = 3.1e-5;      // 範囲モードの最小セル（約1km、ワールド座標）
const MAX_CELLS = 550000;     // 範囲モードのグリッド上限
const SIGMA = 1.6;            // ぼかし（セル単位）
const KR = 5;                 // カーネル半径（セル）
const PAD = 8;                // グリッド外周の余白（セル）
const MIN_COMPONENT = 60;     // これ未満の飛び地は周囲に吸収（外れ値対策）

// ---------- 座標変換（Web メルカトル、0..1 のワールド座標） ----------
const wx = lng => (lng + 180) / 360;
const wy = lat => { const s = Math.sin(lat * Math.PI / 180); return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI); };
const unwx = x => x * 360 - 180;
const unwy = y => Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180 / Math.PI;

function turbo(t) { // Google Turbo カラーマップの多項式近似
  t = Math.max(0, Math.min(1, t));
  const r = 34.61 + t * (1172.33 - t * (10793.56 - t * (33300.12 - t * (38394.49 - t * 14825.05))));
  const g = 23.31 + t * (557.33 + t * (1225.33 - t * (3574.96 - t * (1073.77 + t * 707.56))));
  const b = 27.2 + t * (3211.1 - t * (15327.97 - t * (27814 - t * (22569.18 - t * 6838.66))));
  const c = v => Math.max(0, Math.min(255, Math.round(v)));
  return `rgb(${c(r)},${c(g)},${c(b)})`;
}
function rgba(color, a) {
  if (color[0] === '#') {
    const v = parseInt(color.slice(1), 16);
    return `rgba(${v >> 16},${(v >> 8) & 255},${v & 255},${a})`;
  }
  if (color.startsWith('hsl(')) return color.replace('hsl(', 'hsla(').replace(')', `,${a})`);
  return color.replace('rgb(', 'rgba(').replace(')', `,${a})`);
}

// ---------- 状態 ----------
const state = { regionType: 'all', regionId: null, dim: 'season', mode: 'area', base: 'dark' };
let N = 0, WX, WY, PREF, POWER, HEADING, PANO, YMS;
let DIMS = {};          // key -> {label, cats:[{label,color}], of:TypedArray, on:Uint8Array}
let REGIONS = { pref: new Map(), power: new Map() }; // id -> rings[] (Float64Array [x,y,...])
let META = null;
let map, canvas, ctx;
const areaCache = new Map();
const $ = s => document.querySelector(s);

function inRegionFn() {
  if (state.regionType === 'pref' && state.regionId != null) { const id = state.regionId; return i => PREF[i] === id; }
  if (state.regionType === 'power' && state.regionId != null) { const id = state.regionId; return i => POWER[i] === id; }
  return null;
}

// ---------- データ読み込み ----------
async function load() {
  const j = u => fetch(u, { cache: 'no-cache' }).then(r => { if (!r.ok) throw new Error(u + ' ' + r.status); return r.json(); });
  const [meta, pts, prefGeo, powerGeo] = await Promise.all([
    j('data/meta.json'), j('data/points.json'), j('data/prefectures.json'), j('data/power.json')]);
  META = meta;
  N = pts.n; YMS = pts.yms; PANO = pts.pano;
  WX = new Float64Array(N); WY = new Float64Array(N);
  for (let i = 0; i < N; i++) { WX[i] = wx(pts.lng[i] / 1e5); WY[i] = wy(pts.lat[i] / 1e5); }
  PREF = Uint8Array.from(pts.pref); POWER = Uint8Array.from(pts.power); HEADING = Uint16Array.from(pts.heading);

  const years = [...new Set(YMS.map(v => Math.floor(v / 100)))].sort((a, b) => a - b);
  const yearIdx = new Map(years.map((y, i) => [y, i]));
  const ymOf = Uint16Array.from(pts.ym);
  const yearOf = new Uint8Array(N), monthOf = new Uint8Array(N);
  for (let i = 0; i < N; i++) { const v = YMS[ymOf[i]]; yearOf[i] = yearIdx.get(Math.floor(v / 100)); monthOf[i] = v % 100 - 1; }
  const mIndex = v => Math.floor(v / 100) * 12 + v % 100 - 1;
  const m0 = mIndex(YMS[0]), m1 = mIndex(YMS[YMS.length - 1]);
  // 時系列の色: 古→新のグラデーション。地点の多い時期（直近の年）ほど色の幅を広く割り当てる
  const timeColors = (of, n, linear) => {
    const cnt = new Float64Array(n); for (let i = 0; i < N; i++) cnt[of[i]]++;
    let acc = 0; const out = [];
    for (let c = 0; c < n; c++) { const mid = (acc + cnt[c] / 2) / N; acc += cnt[c]; out.push(turbo(0.07 + 0.86 * (0.3 * linear(c) + 0.7 * mid))); }
    return out;
  };
  const yearColors = timeColors(yearOf, years.length, c => c / Math.max(1, years.length - 1));
  const ymColors = timeColors(ymOf, YMS.length, c => (mIndex(YMS[c]) - m0) / Math.max(1, m1 - m0));
  const mk = (label, cats, of) => ({ label, cats, of, on: new Uint8Array(cats.length).fill(1) });
  DIMS = {
    season: mk('季節', meta.seasons.map((s, i) => ({ label: s, color: SEASON_COLORS[i] })), Uint8Array.from(pts.season)),
    year: mk('年代', years.map((y, i) => ({ label: y + '年', color: yearColors[i] })), yearOf),
    month: mk('月', Array.from({ length: 12 }, (_, m) => ({ label: (m + 1) + '月', color: `hsl(${(210 + m * 30) % 360},85%,${m % 2 ? 62 : 52}%)` })), monthOf),
    ym: mk('年月', YMS.map((v, i) => ({ label: `${Math.floor(v / 100)}年${v % 100}月`, year: Math.floor(v / 100), month: v % 100, color: ymColors[i] })), ymOf),
  };

  const toRings = geom => {
    const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
    const rings = [];
    for (const poly of polys) for (const ring of poly) {
      const a = new Float64Array(ring.length * 2);
      for (let k = 0; k < ring.length; k++) { a[2 * k] = wx(ring[k][0]); a[2 * k + 1] = wy(ring[k][1]); }
      rings.push(a);
    }
    return rings;
  };
  for (const f of prefGeo.features) REGIONS.pref.set(f.properties.id, toRings(f.geometry));
  for (const f of powerGeo.features) REGIONS.power.set(f.properties.id, toRings(f.geometry));

  const d = new Date(meta.sourceCreatedAt);
  const p2 = v => String(v).padStart(2, '0');
  $('#data-info').textContent =
    `データ作成日時: ${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())} ／ ${N.toLocaleString()} 地点`;
}

// ---------- 範囲モード: 優勢カテゴリの領域を計算 ----------
function computeArea() {
  const key = `${state.dim}|${state.regionType}|${state.regionId}`;
  if (areaCache.has(key)) return areaCache.get(key);
  const dim = DIMS[state.dim], of = dim.of, nc = dim.cats.length, inR = inRegionFn();

  let minX = 2, maxX = -1, minY = 2, maxY = -1, cnt = 0;
  for (let i = 0; i < N; i++) {
    if (inR && !inR(i)) continue;
    const x = WX[i], y = WY[i]; cnt++;
    if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  const result = { shapes: new Array(nc).fill(null), winner: null, w: 0, h: 0, x0: 0, y0: 0, cell: 1 };
  if (!cnt) { areaCache.set(key, result); return result; }

  const cell = Math.max(MIN_CELL, Math.sqrt((maxX - minX) * (maxY - minY) / MAX_CELLS));
  const w = Math.ceil((maxX - minX) / cell) + 2 * PAD + 1, h = Math.ceil((maxY - minY) / cell) + 2 * PAD + 1;
  const x0 = minX - PAD * cell, y0 = minY - PAD * cell;

  // カテゴリ順に地点を並べる（計数ソート）
  const start = new Int32Array(nc + 1);
  for (let i = 0; i < N; i++) if (!inR || inR(i)) start[of[i] + 1]++;
  for (let c = 0; c < nc; c++) start[c + 1] += start[c];
  const fill = start.slice(0, nc), cells = new Int32Array(cnt);
  for (let i = 0; i < N; i++) {
    if (inR && !inR(i)) continue;
    cells[fill[of[i]]++] = Math.floor((WY[i] - y0) / cell) * w + Math.floor((WX[i] - x0) / cell);
  }

  // ガウスカーネル
  const kw = 2 * KR + 1, K = new Float32Array(kw * kw);
  for (let dy = -KR; dy <= KR; dy++) for (let dx = -KR; dx <= KR; dx++)
    K[(dy + KR) * kw + dx + KR] = Math.exp(-(dx * dx + dy * dy) / (2 * SIGMA * SIGMA));
  const threshold = Math.exp(-4 / (2 * SIGMA * SIGMA)); // 1 地点で半径2セル程度が「撮影あり」になる

  const scratch = new Float32Array(w * h), best = new Float32Array(w * h), total = new Float32Array(w * h);
  const winner = new Int16Array(w * h).fill(-1);
  for (let c = 0; c < nc; c++) {
    if (start[c] === start[c + 1]) continue;
    let bx0 = w, bx1 = 0, by0 = h, by1 = 0;
    for (let p = start[c]; p < start[c + 1]; p++) {
      const ci = cells[p], gx = ci % w, gy = (ci - gx) / w;
      if (gx < bx0) bx0 = gx; if (gx > bx1) bx1 = gx; if (gy < by0) by0 = gy; if (gy > by1) by1 = gy;
      for (let dy = -KR; dy <= KR; dy++) {
        let o = (gy + dy) * w + gx - KR, k = (dy + KR) * kw;
        for (let dx = 0; dx < kw; dx++) scratch[o++] += K[k++];
      }
    }
    bx0 -= KR; bx1 += KR; by0 -= KR; by1 += KR;
    for (let y = by0; y <= by1; y++) {
      const row = y * w;
      for (let o = row + bx0, e = row + bx1; o <= e; o++) {
        const v = scratch[o];
        if (v === 0) continue;
        total[o] += v;
        if (v > best[o]) { best[o] = v; winner[o] = c; }
      }
      scratch.fill(0, row + bx0, row + bx1 + 1);
    }
  }
  for (let o = 0; o < w * h; o++) if (total[o] < threshold) winner[o] = -1;

  absorbSmallComponents(winner, w, h);

  // カテゴリごとの輪郭を抽出
  const bb = new Int32Array(nc * 4);
  for (let c = 0; c < nc; c++) { bb[4 * c] = w; bb[4 * c + 2] = h; bb[4 * c + 1] = -1; bb[4 * c + 3] = -1; }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const c = winner[y * w + x];
    if (c < 0) continue;
    if (x < bb[4 * c]) bb[4 * c] = x; if (x > bb[4 * c + 1]) bb[4 * c + 1] = x;
    if (y < bb[4 * c + 2]) bb[4 * c + 2] = y; if (y > bb[4 * c + 3]) bb[4 * c + 3] = y;
  }
  const P = 3;
  for (let c = 0; c < nc; c++) {
    if (bb[4 * c + 1] < 0) continue;
    const ox = bb[4 * c] - P, oy = bb[4 * c + 2] - P;
    const bw = bb[4 * c + 1] - bb[4 * c] + 1 + 2 * P, bh = bb[4 * c + 3] - bb[4 * c + 2] + 1 + 2 * P;
    const mask = new Float32Array(bw * bh);
    for (let y = P; y < bh - P; y++) for (let x = P; x < bw - P; x++)
      if (winner[(y + oy) * w + x + ox] === c) mask[y * bw + x] = 1;
    smooth(mask, bw, bh); smooth(mask, bw, bh);
    const mp = d3.contours().size([bw, bh]).thresholds([0.5])(mask)[0];
    const rings = [];
    for (const poly of mp.coordinates) for (const ring of poly) {
      if (ring.length < 4) continue;
      const pts = chaikin(ring);
      const a = new Float64Array(pts.length * 2);
      let rx0 = 2, rx1 = -1, ry0 = 2, ry1 = -1;
      for (let k = 0; k < pts.length; k++) {
        const X = x0 + (pts[k][0] + ox) * cell, Y = y0 + (pts[k][1] + oy) * cell;
        a[2 * k] = X; a[2 * k + 1] = Y;
        if (X < rx0) rx0 = X; if (X > rx1) rx1 = X; if (Y < ry0) ry0 = Y; if (Y > ry1) ry1 = Y;
      }
      rings.push({ a, rx0, rx1, ry0, ry1 });
    }
    result.shapes[c] = rings;
  }
  Object.assign(result, { winner, w, h, x0, y0, cell });
  if (areaCache.size > 12) areaCache.delete(areaCache.keys().next().value);
  areaCache.set(key, result);
  return result;
}

// 3x3 の二項フィルタ（[1,2,1]/4 を縦横に）
function smooth(a, w, h) {
  const t = new Float32Array(a.length);
  for (let y = 0; y < h; y++) for (let x = 1; x < w - 1; x++) { const o = y * w + x; t[o] = (a[o - 1] + 2 * a[o] + a[o + 1]) / 4; }
  for (let y = 1; y < h - 1; y++) for (let x = 0; x < w; x++) { const o = y * w + x; a[o] = (t[o - w] + 2 * t[o] + t[o + w]) / 4; }
}

function chaikin(ring) { // 閉じたリングの角を丸める
  const n = ring.length - 1, out = [];
  for (let i = 0; i < n; i++) {
    const p = ring[i], q = ring[i + 1];
    out.push([0.75 * p[0] + 0.25 * q[0], 0.75 * p[1] + 0.25 * q[1]], [0.25 * p[0] + 0.75 * q[0], 0.25 * p[1] + 0.75 * q[1]]);
  }
  return out;
}

// 他カテゴリに囲まれた小さな飛び地（通り忘れの道など）を周囲のカテゴリに吸収する
function absorbSmallComponents(winner, w, h) {
  const label = new Int32Array(w * h).fill(-1), stack = new Int32Array(w * h);
  const votes = new Map();
  let next = 0;
  for (let s = 0; s < w * h; s++) {
    if (winner[s] < 0 || label[s] >= 0) continue;
    const c = winner[s], id = next++, members = [];
    let top = 0, emptyEdges = 0, otherEdges = 0;
    votes.clear();
    stack[top++] = s; label[s] = id;
    while (top) {
      const o = stack[--top], x = o % w;
      if (members.length <= MIN_COMPONENT) members.push(o);
      const nb = [x > 0 ? o - 1 : -1, x < w - 1 ? o + 1 : -1, o - w, o + w];
      for (const q of nb) {
        if (q < 0 || q >= w * h) continue;
        const v = winner[q];
        if (v === c) { if (label[q] < 0) { label[q] = id; stack[top++] = q; } }
        else if (v < 0) emptyEdges++;
        else { otherEdges++; votes.set(v, (votes.get(v) || 0) + 1); }
      }
    }
    if (members.length > MIN_COMPONENT || otherEdges < emptyEdges * 0.67 || !votes.size) continue;
    let bestC = -1, bestV = 0;
    for (const [v, k] of votes) if (k > bestV) { bestV = k; bestC = v; }
    // members は MIN_COMPONENT 以下なので全セルを保持している
    for (const o of members) winner[o] = bestC;
  }
}

// ---------- 描画 ----------
function view() {
  const size = map.getSize(), scale = 256 * Math.pow(2, map.getZoom());
  const origin = map.getPixelOrigin(), tl = map.containerPointToLayerPoint([0, 0]);
  return { size, scale, ox: origin.x + tl.x, oy: origin.y + tl.y, tl };
}
function pointRadius() { return Math.max(1.3, Math.min(7, 1.3 + (map.getZoom() - 5.5) * 0.62)); }

function render() {
  if (!map || !N) return;
  const v = view(), dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(v.size.x * dpr) || canvas.height !== Math.round(v.size.y * dpr)) {
    canvas.width = Math.round(v.size.x * dpr); canvas.height = Math.round(v.size.y * dpr);
    canvas.style.width = v.size.x + 'px'; canvas.style.height = v.size.y + 'px';
  }
  L.DomUtil.setPosition(canvas, v.tl);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, v.size.x, v.size.y);

  const regionRings = state.regionId != null && state.regionType !== 'all' ? REGIONS[state.regionType].get(state.regionId) : null;
  if (regionRings) { // 選択地域の外を暗くする
    ctx.fillStyle = state.base === 'dark' ? 'rgba(0,0,0,.55)' : 'rgba(30,36,48,.45)';
    ctx.fillRect(0, 0, v.size.x, v.size.y);
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fillStyle = '#000';
    tracePath(regionRings, v); ctx.fill('evenodd');
    ctx.globalCompositeOperation = 'source-over';
  }

  if (state.mode === 'area') drawArea(v); else drawPoints(v);

  if (regionRings) {
    ctx.strokeStyle = state.base === 'dark' ? 'rgba(255,255,255,.8)' : 'rgba(20,30,50,.8)';
    ctx.lineWidth = 1.2; ctx.setLineDash([5, 4]);
    tracePath(regionRings, v); ctx.stroke(); ctx.setLineDash([]);
  }
}

function tracePath(rings, v) {
  ctx.beginPath();
  for (const a of rings) {
    ctx.moveTo(a[0] * v.scale - v.ox, a[1] * v.scale - v.oy);
    for (let k = 2; k < a.length; k += 2) ctx.lineTo(a[k] * v.scale - v.ox, a[k + 1] * v.scale - v.oy);
    ctx.closePath();
  }
}

function drawArea(v) {
  const area = computeArea(), dim = DIMS[state.dim];
  const vx0 = v.ox / v.scale, vx1 = (v.ox + v.size.x) / v.scale, vy0 = v.oy / v.scale, vy1 = (v.oy + v.size.y) / v.scale;
  ctx.lineJoin = 'round';
  for (let c = 0; c < dim.cats.length; c++) {
    const rings = area.shapes[c];
    if (!rings || !dim.on[c]) continue;
    const color = dim.cats[c].color, white = color === '#ffffff';
    ctx.beginPath();
    let any = false;
    for (const r of rings) {
      if (r.rx1 < vx0 || r.rx0 > vx1 || r.ry1 < vy0 || r.ry0 > vy1) continue;
      any = true;
      const a = r.a;
      ctx.moveTo(a[0] * v.scale - v.ox, a[1] * v.scale - v.oy);
      for (let k = 2; k < a.length; k += 2) ctx.lineTo(a[k] * v.scale - v.ox, a[k + 1] * v.scale - v.oy);
      ctx.closePath();
    }
    if (!any) continue;
    ctx.fillStyle = rgba(color, white ? 0.5 : 0.42);
    ctx.fill('evenodd');
    ctx.strokeStyle = white && state.base === 'light' ? 'rgba(70,80,95,.9)' : rgba(color, 0.95);
    ctx.lineWidth = 1.4;
    ctx.stroke();
  }
}

function drawPoints(v) {
  const dim = DIMS[state.dim], of = dim.of, on = dim.on, inR = inRegionFn();
  const colors = dim.cats.map(c => c.color);
  const r = pointRadius(), w = v.size.x + r, hgt = v.size.y + r;
  const outline = r >= 3.2;
  ctx.strokeStyle = 'rgba(0,0,0,.65)'; ctx.lineWidth = 0.8;
  let last = -1;
  for (let i = 0; i < N; i++) {
    const c = of[i];
    if (!on[c] || (inR && !inR(i))) continue;
    const x = WX[i] * v.scale - v.ox, y = WY[i] * v.scale - v.oy;
    if (x < -r || y < -r || x > w || y > hgt) continue;
    if (c !== last) { ctx.fillStyle = colors[c]; last = c; }
    if (r < 2) ctx.fillRect(x - r, y - r, 2 * r, 2 * r);
    else { ctx.beginPath(); ctx.arc(x, y, r, 0, 6.2832); ctx.fill(); if (outline) ctx.stroke(); }
  }
}

// ---------- マウス操作 ----------
function pickPoint(cp) {
  const v = view(), dim = DIMS[state.dim], inR = inRegionFn();
  const tol = pointRadius() + 4;
  let bestI = -1, bestD = tol * tol;
  for (let i = 0; i < N; i++) {
    const dx = WX[i] * v.scale - v.ox - cp.x;
    if (dx > tol || dx < -tol) continue;
    const dy = WY[i] * v.scale - v.oy - cp.y, d = dx * dx + dy * dy;
    if (d < bestD && dim.on[dim.of[i]] && (!inR || inR(i))) { bestD = d; bestI = i; }
  }
  return bestI;
}
function pickArea(cp) {
  const v = view(), area = computeArea();
  if (!area.winner) return -1;
  const gx = Math.floor(((cp.x + v.ox) / v.scale - area.x0) / area.cell), gy = Math.floor(((cp.y + v.oy) / v.scale - area.y0) / area.cell);
  if (gx < 0 || gy < 0 || gx >= area.w || gy >= area.h) return -1;
  const c = area.winner[gy * area.w + gx];
  return c >= 0 && DIMS[state.dim].on[c] ? c : -1;
}
function describe(i) {
  const ym = DIMS.ym.cats[DIMS.ym.of[i]], season = DIMS.season.cats[DIMS.season.of[i]].label;
  return `${ym.label}（${season}）・${META.prefectures[PREF[i] - 1]}`;
}
function streetViewUrl(i) {
  const lat = unwy(WY[i]).toFixed(6), lng = unwx(WX[i]).toFixed(6);
  let u = `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${lat},${lng}&heading=${HEADING[i]}`;
  if (PANO[i]) u += `&pano=${encodeURIComponent(PANO[i])}`;
  return u;
}
function setupMouse() {
  const tip = $('#tooltip');
  let pending = null;
  const hide = () => { tip.hidden = true; map.getContainer().style.cursor = ''; };
  map.on('mousemove', e => {
    pending = e.containerPoint;
    requestAnimationFrame(() => {
      if (!pending) return;
      const cp = pending; pending = null;
      let text = null, clickable = false;
      if (state.mode === 'points') {
        const i = pickPoint(cp);
        if (i >= 0) { text = describe(i) + ' — クリックでストリートビュー'; clickable = true; }
      } else {
        const c = pickArea(cp);
        if (c >= 0) text = `この付近は ${DIMS[state.dim].cats[c].label} の撮影が優勢`;
      }
      if (!text) return hide();
      tip.textContent = text; tip.style.left = cp.x + 'px'; tip.style.top = cp.y + 'px'; tip.hidden = false;
      map.getContainer().style.cursor = clickable ? 'pointer' : '';
    });
  });
  map.on('mouseout movestart', () => { pending = null; hide(); });
  map.on('click', e => {
    if (state.mode !== 'points') return;
    const i = pickPoint(e.containerPoint);
    if (i >= 0) window.open(streetViewUrl(i), '_blank', 'noopener');
  });
}

// ---------- UI ----------
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

function bindSeg(id, key, after) {
  const box = $(id);
  const sync = () => box.querySelectorAll('button').forEach(b => {
    b.classList.toggle('on', b.dataset.v === state[key]); b.setAttribute('aria-pressed', b.dataset.v === state[key]);
  });
  box.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b || state[key] === b.dataset.v) return;
    state[key] = b.dataset.v; sync(); after();
  });
  sync();
}

function buildRegionList() {
  const box = $('#region-list'); box.textContent = '';
  const add = (parent, id, label) => {
    const b = el('button', 'region-btn' + (state.regionId === id ? ' on' : ''), label);
    b.setAttribute('aria-pressed', state.regionId === id);
    b.addEventListener('click', () => { state.regionId = state.regionId === id ? null : id; buildRegionList(); onRegionChange(); });
    parent.appendChild(b);
  };
  if (state.regionType === 'pref') {
    for (const [name, ids] of PREF_GROUPS) {
      const g = el('div', 'region-group'); g.appendChild(el('span', null, name));
      const d = el('div'); ids.forEach(id => add(d, id, PREF_SHORT[id - 1])); g.appendChild(d); box.appendChild(g);
    }
  } else if (state.regionType === 'power') {
    const d = el('div', 'power-list'); META.powers.forEach((name, id) => add(d, id, name)); box.appendChild(d);
  }
}

function onRegionChange() {
  const inR = inRegionFn();
  if (inR) {
    const xs = [], ys = [];
    for (let i = 0; i < N; i++) if (inR(i)) { xs.push(WX[i]); ys.push(WY[i]); }
    if (xs.length) {
      xs.sort((a, b) => a - b); ys.sort((a, b) => a - b);
      const q = (a, p) => a[Math.min(a.length - 1, Math.floor(a.length * p))];
      map.fitBounds([[unwy(q(ys, 0.98)), unwx(q(xs, 0.02))], [unwy(q(ys, 0.02)), unwx(q(xs, 0.98))]], { padding: [40, 40], maxZoom: 11 });
    }
  } else if (state.regionType === 'all') {
    map.fitBounds(JAPAN_BOUNDS);
  }
  buildCats(); render();
}

function buildCats() {
  const dim = DIMS[state.dim], inR = inRegionFn(), box = $('#cats');
  const counts = new Int32Array(dim.cats.length);
  for (let i = 0; i < N; i++) if (!inR || inR(i)) counts[dim.of[i]]++;
  $('#cats-title').textContent = `${dim.label}の候補（押すと表示を切替）`;
  box.textContent = '';
  const chip = (c, label) => {
    const b = el('button', 'chip' + (dim.on[c] ? '' : ' off') + (counts[c] ? '' : ' empty'));
    b.setAttribute('aria-pressed', !!dim.on[c]);
    b.title = `${dim.cats[c].label}: ${counts[c].toLocaleString()} 地点`;
    const sw = el('i'); sw.style.background = dim.cats[c].color; b.appendChild(sw);
    b.appendChild(document.createTextNode(label));
    if (state.dim !== 'ym') b.appendChild(el('small', null, counts[c].toLocaleString()));
    b.addEventListener('click', () => { dim.on[c] = dim.on[c] ? 0 : 1; buildCats(); render(); });
    return b;
  };
  if (state.dim !== 'ym') { dim.cats.forEach((cat, c) => box.appendChild(chip(c, cat.label))); return; }
  const byYear = new Map();
  dim.cats.forEach((cat, c) => { if (counts[c]) { if (!byYear.has(cat.year)) byYear.set(cat.year, []); byYear.get(cat.year).push(c); } });
  for (const [year, ids] of byYear) {
    const row = el('div', 'ym-year');
    const yb = el('button', 'year', year + '年'); yb.title = 'この年をまとめて切替';
    yb.addEventListener('click', () => { const v = ids.some(c => dim.on[c]) ? 0 : 1; ids.forEach(c => dim.on[c] = v); buildCats(); render(); });
    row.appendChild(yb);
    const d = el('div'); ids.forEach(c => d.appendChild(chip(c, dim.cats[c].month + '月'))); row.appendChild(d);
    box.appendChild(row);
  }
}

function updateModeHint() {
  $('#mode-hint').textContent = state.mode === 'area'
    ? '撮影が最も多い候補ごとに地域を曲線で囲みます。周囲と異なる少数の地点（外れ値）は無視されます。'
    : '撮影地点を点で表示します。点をクリックするとストリートビューを新しいタブで開きます。';
}

const JAPAN_BOUNDS = [[24.0, 123.5], [45.6, 146.0]];
let tiles;
function applyBase() { const m = $('#map'); m.classList.toggle('dark', state.base === 'dark'); m.classList.toggle('light', state.base === 'light'); }

async function main() {
  map = L.map('map', { zoomSnap: 0.5, zoomDelta: 0.5, minZoom: 4, maxZoom: 18, preferCanvas: false, worldCopyJump: false });
  map.fitBounds(JAPAN_BOUNDS);
  tiles = L.tileLayer('https://cyberjapandata.gsi.go.jp/xyz/pale/{z}/{x}/{y}.png', {
    minZoom: 4, maxNativeZoom: 18, maxZoom: 18,
    attribution: '<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank" rel="noopener">国土地理院</a>',
  }).addTo(map);
  applyBase();
  canvas = L.DomUtil.create('canvas', 'cov-layer leaflet-zoom-hide', map.getPanes().overlayPane);
  ctx = canvas.getContext('2d');

  try { await load(); }
  catch (err) { $('#loading').textContent = 'データの読み込みに失敗しました: ' + err.message; throw err; }

  bindSeg('#region-type', 'regionType', () => { state.regionId = null; buildRegionList(); onRegionChange(); });
  bindSeg('#dim', 'dim', () => { buildCats(); render(); });
  bindSeg('#mode', 'mode', () => { updateModeHint(); render(); });
  bindSeg('#base', 'base', () => { applyBase(); render(); });
  $('#cats-all').addEventListener('click', () => { DIMS[state.dim].on.fill(1); buildCats(); render(); });
  $('#cats-none').addEventListener('click', () => { DIMS[state.dim].on.fill(0); buildCats(); render(); });
  buildRegionList(); buildCats(); updateModeHint(); setupMouse();

  let raf = 0;
  const schedule = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; render(); }); };
  map.on('move zoomend resize viewreset', schedule);
  $('#loading').hidden = true;
  render();
}
main();
