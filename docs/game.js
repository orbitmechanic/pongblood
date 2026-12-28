// PONG: ABYSSAL RALLY — renderer.
// The simulation lives in pong.wasm, compiled from Blood (see ../src):
//   state  = a flat f32 array of 64 slots (src/layout.blood)
//   fluid  = a 96x48 wave height field (src/fluid.blood), the water surface
// This file reads both and draws them with Canvas 2D.

const W = 1280, H = 720;
const GW = 160, GH = 90;         // fluid grid (must match src/fluid.blood)

const K = {
  T: 0, PHASE: 1, PHASE_T: 2, RNG: 3,
  PLY_Y: 4, AI_Y: 5, PLY_VY: 6, AI_VY: 7, PLY_H: 8, AI_H: 9,
  BALL_X: 10, BALL_Y: 11, BALL_VX: 12, BALL_VY: 13, BALL_R: 14, SPIN: 15,
  PTS_P: 16, PTS_A: 17, RALLY: 18, BEST: 19, LIVES: 20, DEPTH: 21,
  TARGET: 22, AI_SKILL: 23, AI_RT: 24, AI_TGT: 25, AI_ERR: 26,
  WX: 27, WX_T: 28, WX_DUR: 29, WX_INT: 30, CUR_X: 31, CUR_Y: 32,
  RAIN_T: 33, FEED: 34,
  SCORE: 37, SHIELD: 38, SPEED: 39, LAST_HIT: 40, BANNER_T: 42,
  HITS: 43, WINS: 44, AI_FLAG: 45, UP: 46,
  C1: 56, C2: 57, C3: 58, TIER: 59, LEVEL: 60, XP: 61, RUN: 62, GM: 63,
};

const PH_TITLE = 0, PH_SERVE = 1, PH_PLAY = 2, PH_POINT = 3, PH_CHOICE = 4, PH_OVER = 5;
const PAD_X = 64, PAD_HW = 9, AI_X = 1216;

const UP_NAMES = ["FIN DRIVE","TIDE STRETCH","LEAD CORE","SEA ANCHOR","WARD SHELL","SURGE COIL","TIDE CALL","HARPOON LINE","VORTEX SPIN","PEARL BONUS"];
const UP_GLYPH = ["≫","↕","◉","⚓","✦","⚡","〰","➤","◌","◈"];
const WX_COLOR = ["#7fe9ff","#8dff7a","#b9a2ff","#49d4ff","#4a6f7c","#ff8ad8"];
const WX_LABEL = ["STILL WATER","ACID RAIN","THUNDERSTORM","RIPTIDE","ABYSSAL FOG","MAELSTROM"];

const canvas = document.getElementById("game");
const ctx = canvas.getContext("2d", { alpha: false });

// the water surface is rendered small and scaled up — soft, cheap, and it is
// exactly the resolution the simulation integrates at
const surf = document.createElement("canvas");
surf.width = GW; surf.height = GH;
const sctx = surf.getContext("2d");
const surfImg = sctx.createImageData(GW, GH);

let wasm = null;
let statePtr = 0, strPtr = 0, fluidPtr = 0, fluidLen = 0;
let st = null, fl = null;
let pendingAction = 0;
let keys = {};
let pointerY = null;
let wheelY = 0;                  // scroll-wheel driven target, in canvas units
let wheelActive = 0;
let pointerIdle = 0;   // seconds since the last pointer/wheel event
let lastHit = 0, shake = 0, flash = 0, lightning = 0;
let trail = [];
let sparks = [];
let glints = [];
let time = 0;
let audio = null;

const rnd = (a, b) => a + Math.random() * (b - a);

// ── wasm helpers ─────────────────────────────────────────────────────────────
const dec = new TextDecoder();
function str0(fn, ...args) {
  const n = wasm[fn](...args) >>> 0;
  const bytes = new Uint8Array(wasm.memory.buffer, strPtr, n);
  return dec.decode(bytes);
}
const upDesc = (i) => str0("pg_up_desc", i, strPtr, 255);
const wxName = (i) => str0("pg_wx_name", i, strPtr, 255);
const skillLabel = () => str0("pg_skill_label", statePtr, 64, strPtr, 64);

// ── audio ────────────────────────────────────────────────────────────────────
function beep(freq, dur, type = "square", vol = 0.05) {
  if (!audio) return;
  try {
    const o = audio.createOscillator(), g = audio.createGain();
    o.type = type; o.frequency.value = freq;
    g.gain.setValueAtTime(vol, audio.currentTime);
    g.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + dur);
    o.connect(g).connect(audio.destination);
    o.start(); o.stop(audio.currentTime + dur);
  } catch (e) { /* ignore */ }
}
function initAudio() {
  if (audio) return;
  try { audio = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { audio = null; }
}

// ── boot ─────────────────────────────────────────────────────────────────────
async function boot() {
  const res = await fetch("pong.wasm");
  const bytes = await res.arrayBuffer();
  const { instance } = await WebAssembly.instantiate(bytes, {});
  wasm = instance.exports;

  statePtr = wasm.blood_alloc(64 * 4, 4) >>> 0;
  strPtr = wasm.blood_alloc(256, 1) >>> 0;
  fluidLen = wasm.pg_fluid_len() >>> 0;
  fluidPtr = wasm.blood_alloc(fluidLen * 4, 4) >>> 0;

  st = new Float32Array(wasm.memory.buffer, statePtr, 64);
  fl = new Float32Array(wasm.memory.buffer, fluidPtr, fluidLen);

  wasm.pg_init(statePtr, 64, (Math.random() * 0xffffffff) >>> 0);
  wasm.pg_fluid_clear(fluidPtr, fluidLen);
  seedGlints();

  const lo = document.getElementById("loading");
  if (location.search.includes("shot")) lo.remove(); else { lo.classList.add("hide"); setTimeout(() => lo.remove(), 900); }
  requestAnimationFrame(loop);
}

function seedGlints() {
  for (let i = 0; i < 160; i++) glints.push({ x: rnd(0, W), y: rnd(0, H), s: rnd(0.6, 2.4), ph: rnd(0, 6.28), sp: rnd(0.5, 2.5) });
}

// ── input ────────────────────────────────────────────────────────────────────
window.addEventListener("keydown", (e) => {
  const k = e.key;
  keys[k] = true;
  if (k === " " || k === "Enter") { e.preventDefault(); pendingAction = 1; }
  if (k === "1") pendingAction = 2;
  if (k === "2") pendingAction = 3;
  if (k === "3") pendingAction = 4;
  if (k === "ArrowUp" || k === "ArrowDown") e.preventDefault();
  initAudio();
});
window.addEventListener("keyup", (e) => { keys[e.key] = false; });

function canvasPoint(ev) {
  const r = canvas.getBoundingClientRect();
  return { x: (ev.clientX - r.left) * (W / r.width), y: (ev.clientY - r.top) * (H / r.height) };
}

canvas.addEventListener("pointerdown", (ev) => {
  initAudio();
  const p = canvasPoint(ev);
  pointerY = p.y; wheelY = p.y; pointerIdle = 0;
  const ph = st ? st[K.PHASE] : 0;
  if (ph === PH_CHOICE) {
    const idx = p.x < 480 ? 0 : (p.x < 800 ? 1 : 2);
    pendingAction = 2 + idx;
  } else {
    pendingAction = 1;
  }
  canvas.setPointerCapture?.(ev.pointerId);
});
canvas.addEventListener("pointermove", (ev) => {
  if (ev.pressure === 0 && ev.pointerType === "mouse" && !ev.buttons) return;
  const p = canvasPoint(ev);
  pointerY = p.y; wheelY = p.y; pointerIdle = 0;
});
canvas.addEventListener("pointerup", () => { pointerY = null; });

// Scroll wheel drives the paddle. One notch is a fixed slice of the arena, so
// the feel does not depend on how many wheel events the device fires.
canvas.addEventListener("wheel", (ev) => {
  ev.preventDefault();
  initAudio();
  const unit = ev.deltaMode === 1 ? ev.deltaY * 32 : (ev.deltaMode === 2 ? ev.deltaY * H : ev.deltaY);
  wheelY = Math.max(0, Math.min(H, wheelY + unit * 0.9));
  wheelActive = 1.0;
  pointerY = wheelY;
  pointerIdle = 0;
}, { passive: false });

// ── main loop ────────────────────────────────────────────────────────────────
let last = performance.now();
function loop(now) {
  const dtRaw = (now - last) / 1000;
  last = now;
  const dt = Math.min(0.05, Math.max(0.0001, dtRaw));
  time += dt;

  let input = 0;
  if (keys["ArrowUp"] || keys["w"] || keys["W"]) input -= 1;
  if (keys["ArrowDown"] || keys["s"] || keys["S"]) input += 1;
  // pointer or wheel aiming: only while it is actually being used, so the
  // keyboard still works the moment you stop scrolling
  pointerIdle += dt;
  if (pointerY !== null && pointerIdle < 0.45 && st) {
    const py = st[K.PLY_Y];
    input = Math.max(-1, Math.min(1, (pointerY - py) / 48));
  } else if (pointerY !== null) {
    pointerY = null;
  }
  wheelActive = Math.max(0, wheelActive - dt * 1.4);

  let action = pendingAction;
  pendingAction = 0;
  if (window.__auto && st) {
    const p = st[K.PHASE];
    if (p === PH_TITLE || p === PH_OVER) action = 1;
    else if (p === PH_CHOICE) action = 2 + ((Math.random() * 3) | 0);
    const dy = st[K.BALL_Y] - st[K.PLY_Y];
    input = Math.max(-1, Math.min(1, dy / 40)) || input;
  }

  const ph = wasm.pg_tick(statePtr, 64, fluidPtr, fluidLen, dt, input, action);

  const hit = st[K.LAST_HIT];
  if (hit !== lastHit) {
    if (hit === 1) { shake = 6; beep(520, 0.07, "square", 0.05); burst(st[K.BALL_X], st[K.BALL_Y], "#7ff4ff"); }
    else if (hit === 2) { shake = 5; beep(330, 0.07, "sawtooth", 0.04); burst(st[K.BALL_X], st[K.BALL_Y], "#ff66c4"); }
    else if (hit === 3) { shake = 3; beep(700, 0.04, "triangle", 0.03); burst(st[K.BALL_X], st[K.BALL_Y], "#ffe17a", 10); }
    lastHit = hit;
  }
  const scoreNow = st[K.SCORE];
  if (scoreNow > (loop._lastScore || 0)) { flash = 0.35; beep(880, 0.14, "square", 0.05); }
  loop._lastScore = scoreNow;

  draw(dt, ph);
  requestAnimationFrame(loop);
}

// ── particles ────────────────────────────────────────────────────────────────
function burst(x, y, color, n = 18) {
  for (let i = 0; i < n; i++) {
    const a = rnd(0, Math.PI * 2), sp = rnd(40, 380);
    sparks.push({ x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, life: rnd(0.25, 0.7), max: 0.7, color, size: rnd(1.5, 4) });
  }
}

function updateParticles(dt) {
  for (const g of glints) {
    g.ph += dt * g.sp;
    if (g.ph > 6.28) { g.ph -= 6.28; g.x = rnd(0, W); g.y = rnd(0, H); }
  }
  for (let i = sparks.length - 1; i >= 0; i--) {
    const s = sparks[i];
    s.x += s.vx * dt; s.y += s.vy * dt; s.vx *= 0.96; s.vy *= 0.96; s.life -= dt;
    if (s.life <= 0) sparks.splice(i, 1);
  }
  if (st[K.PHASE] === PH_PLAY) trail.push({ x: st[K.BALL_X], y: st[K.BALL_Y], life: 0.42 });
  for (let i = trail.length - 1; i >= 0; i--) { trail[i].life -= dt; if (trail[i].life <= 0) trail.splice(i, 1); }
  shake = Math.max(0, shake - dt * 26);
  flash = Math.max(0, flash - dt * 2.4);
  lightning = Math.max(0, lightning - dt * 2.2);
}

// ── drawing helpers ──────────────────────────────────────────────────────────
function rr(x, y, w, h, r) {
  ctx.beginPath();
  r = Math.min(r, w / 2, h / 2);
  ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
function glowText(text, x, y, font, fill, glow, blur = 18, align = "center") {
  ctx.font = font; ctx.textAlign = align; ctx.textBaseline = "middle";
  ctx.shadowColor = glow; ctx.shadowBlur = blur; ctx.fillStyle = fill;
  ctx.fillText(text, x, y); ctx.shadowBlur = 0;
}

// ── the water surface: heightfield → shaded pixels ───────────────────────────
// Every frame reads the 96x48 height field the Blood sim integrates and turns it
// into a normal-mapped, sun-lit patch of moving water. Light direction is from
// the upper left, so the swell reads as a real surface, not a texture.
function paintSurface(t) {
  const d = surfImg.data;
  const n = GW * GH;
  const warm = st ? (st[K.WX] === 2 ? 0.55 : 1.0) : 1.0;
  for (let i = 0; i < n; i++) {
    const h = fl[i];
    const x = i % GW, y = (i / GW) | 0;
    const hl = x > 0 ? fl[i - 1] : 0;
    const hr = x < GW - 1 ? fl[i + 1] : 0;
    const hu = y > 0 ? fl[i - GW] : 0;
    const hd = y < GH - 1 ? fl[i + GW] : 0;
    // slope of the surface: a bigger gain makes the swell read at this scale
    const dx = (hr - hl) * 26.0;
    const dy = (hd - hu) * 26.0;

    const nx = -dx, ny = -dy, nz = 1;
    const inv = 1 / Math.sqrt(nx * nx + ny * ny + 1);
    const nxn = nx * inv, nyn = ny * inv, nzn = nz * inv;

    // key light low and to the upper left (a sun near the horizon)
    const lx = -0.52, ly = -0.62, lz = 0.58;
    const diff = Math.max(0, nxn * lx + nyn * ly + nzn * lz);

    // half vector for a tight specular
    const hxv = lx, hyv = ly, hzv = lz + 1;
    const hlen = Math.sqrt(hxv * hxv + hyv * hyv + hzv * hzv);
    const ndh = Math.max(0, (nxn * hxv + nyn * hyv + nzn * hzv) / hlen);
    const spec = Math.pow(ndh, 16) * 1.6;

    // water body: near-black troughs, teal mid, bright cyan-green crest
    const lum = diff * diff;
    let r = 2 + 70 * lum * warm;
    let g = 14 + 175 * lum;
    let b = 30 + 205 * lum;

    // foam where the surface breaks
    const steep = Math.min(1, Math.max(0, (Math.abs(dx) + Math.abs(dy)) - 0.9) * 0.45);
    r += 240 * steep; g += 245 * steep; b += 245 * steep;

    // specular crest light
    r += 255 * spec; g += 250 * spec; b += 235 * spec;

    const p = i * 4;
    d[p] = Math.max(0, Math.min(255, r));
    d[p + 1] = Math.max(0, Math.min(255, g));
    d[p + 2] = Math.max(0, Math.min(255, b));
    d[p + 3] = 255;
  }
  sctx.putImageData(surfImg, 0, 0);
}

function drawSurface(t) {
  // deep base gradient under the water
  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, "#07202b");
  g.addColorStop(0.5, "#04151d");
  g.addColorStop(1, "#020b10");
  ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);

  paintSurface(t);
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.globalAlpha = 0.96;
  ctx.drawImage(surf, 0, 0, GW, GH, 0, 0, W, H);
  ctx.restore();

  // soft swell lines, drawn over the field to add scale to the water
  ctx.save();
  ctx.globalCompositeOperation = "screen";
  for (let i = 0; i < 5; i++) {
    const yy = 90 + i * 150;
    ctx.strokeStyle = `rgba(150,240,255,${0.05 + 0.02 * Math.sin(t * 0.7 + i)})`;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let x = 0; x <= W; x += 24) {
      const off = Math.sin(x * 0.007 + t * 0.6 + i * 1.3) * 14;
      if (x === 0) ctx.moveTo(x, yy + off); else ctx.lineTo(x, yy + off);
    }
    ctx.stroke();
  }
  ctx.restore();

  // glints high on the wave crests
  for (const gl of glints) {
    const a = Math.max(0, Math.sin(gl.ph)) * 0.35;
    if (a < 0.05) continue;
    ctx.fillStyle = `rgba(220,250,255,${a})`;
    ctx.beginPath(); ctx.arc(gl.x, gl.y, gl.s, 0, 6.2832); ctx.fill();
  }
}

// ── weather overlays ─────────────────────────────────────────────────────────
function drawWeather(t, wx) {
  if (wx === 1) {
    ctx.save();
    ctx.fillStyle = "rgba(70,200,90,0.05)"; ctx.fillRect(0, 0, W, H);
    for (let i = 0; i < 90; i++) {
      const sx = ((i * 137.5 + t * 60) % W), sy = ((i * 91.7 + t * 620) % H);
      ctx.strokeStyle = "rgba(150,255,140,0.35)"; ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(sx - 3, sy + 16); ctx.stroke();
    }
    ctx.restore();
  } else if (wx === 2) {
    ctx.save();
    ctx.fillStyle = "rgba(120,110,220,0.06)"; ctx.fillRect(0, 0, W, H);
    if (lightning <= 0 && Math.random() < 0.008) { lightning = 1; beep(60, 0.35, "sawtooth", 0.07); }
    if (lightning > 0) { ctx.fillStyle = `rgba(220,225,255,${lightning * 0.4})`; ctx.fillRect(0, 0, W, H); }
    for (let i = 0; i < 60; i++) {
      const sx = ((i * 211.3 + t * 140) % W), sy = ((i * 71.1 + t * 780) % H);
      ctx.strokeStyle = "rgba(190,200,255,0.25)"; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(sx - 14, sy + 30); ctx.stroke();
    }
    ctx.restore();
  } else if (wx === 3) {
    const cx = st ? st[K.CUR_X] : 30, cy = st ? st[K.CUR_Y] : 20;
    const ang = Math.atan2(cy, cx);
    ctx.save(); ctx.translate(W / 2, H / 2); ctx.rotate(ang);
    ctx.strokeStyle = "rgba(90,220,255,0.18)"; ctx.lineWidth = 2;
    for (let i = 0; i < 26; i++) {
      const yy = -360 + i * 29;
      const off = ((t * 260 + i * 71) % 1400) - 700;
      ctx.beginPath(); ctx.moveTo(off, yy); ctx.lineTo(off + 130, yy); ctx.stroke();
    }
    ctx.restore();
  } else if (wx === 4) {
    ctx.save();
    const g = ctx.createRadialGradient(W / 2, H / 2, 220, W / 2, H / 2, 900);
    g.addColorStop(0, "rgba(10,50,66,0.0)"); g.addColorStop(1, "rgba(4,22,30,0.72)");
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    ctx.restore();
  } else if (wx === 5) {
    ctx.save();
    ctx.translate(W / 2, H / 2); ctx.rotate(t * 1.1);
    for (let r = 0; r < 5; r++) {
      ctx.strokeStyle = `rgba(255,120,220,${0.14 - r * 0.02})`;
      ctx.lineWidth = 3 + r * 2;
      ctx.beginPath(); ctx.arc(0, 0, 90 + r * 70, 0, 4.2); ctx.stroke();
    }
    ctx.restore();
  }
}

// ── paddles and ball ─────────────────────────────────────────────────────────
// A paddle is a hull clearing the water: bright crest, foam skirt, wake behind it.
function drawPaddle(x, y, h, hw, hue, isAI) {
  const top = y - h / 2;
  ctx.save();

  // foam skirt: sampled from the heightfield in a ring around the paddle
  const gx = Math.max(1, Math.min(GW - 2, Math.round(x / W * GW)));
  const gy = Math.max(1, Math.min(GH - 2, Math.round(y / H * GH)));
  let foam = 0;
  for (let k = -4; k <= 4; k++) {
    const sy = Math.max(0, Math.min(GH - 1, gy + k));
    for (let j = -2; j <= 2; j++) {
      const sx = Math.max(0, Math.min(GW - 1, gx + j));
      const v = Math.abs(fl[sy * GW + sx]);
      if (v > foam) foam = v;
    }
  }
  const fa = Math.min(0.5, foam * 1.15);
  if (fa > 0.02) {
    ctx.globalAlpha = fa;
    ctx.fillStyle = "rgba(210,250,255,1)";
    rr(x - hw - 9, top - 7, hw * 2 + 18, h + 14, hw + 8); ctx.fill();
    ctx.globalAlpha = 1;
  }

  // body
  ctx.shadowColor = hue; ctx.shadowBlur = 26;
  const g = ctx.createLinearGradient(x - hw, 0, x + hw, 0);
  g.addColorStop(0, "#ffffff"); g.addColorStop(0.45, hue); g.addColorStop(1, "rgba(255,255,255,0.9)");
  ctx.fillStyle = g;
  rr(x - hw, top, hw * 2, h, hw); ctx.fill();
  ctx.shadowBlur = 0;

  // wet highlight
  ctx.fillStyle = "rgba(255,255,255,0.7)";
  rr(x - 2, top + 8, 3, h - 16, 1.5); ctx.fill();

  if (isAI) {
    ctx.fillStyle = "#0b0410";
    ctx.beginPath(); ctx.ellipse(x, y, 5, 12, 0, 0, 6.2832); ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.beginPath(); ctx.arc(x, y + Math.sin(time * 3) * 4, 2.6, 0, 6.2832); ctx.fill();
  }
  ctx.restore();
}

function drawBall() {
  const bx = st[K.BALL_X], by = st[K.BALL_Y], r = st[K.BALL_R];
  // wake
  for (let i = 0; i < trail.length; i++) {
    const p = trail[i];
    const a = (p.life / 0.42) * 0.42;
    ctx.fillStyle = `rgba(190,245,255,${a})`;
    ctx.beginPath(); ctx.arc(p.x, p.y, r * (0.3 + 0.7 * (p.life / 0.42)), 0, 6.2832); ctx.fill();
  }
  ctx.save();
  ctx.shadowColor = "#8ff0ff"; ctx.shadowBlur = 32;
  const g = ctx.createRadialGradient(bx - r * 0.3, by - r * 0.3, 1, bx, by, r);
  g.addColorStop(0, "#ffffff"); g.addColorStop(0.5, "#b8f6ff"); g.addColorStop(1, "#2ea7c9");
  ctx.fillStyle = g;
  ctx.beginPath(); ctx.arc(bx, by, r, 0, 6.2832); ctx.fill();
  ctx.restore();
  ctx.fillStyle = "rgba(255,255,255,0.9)";
  ctx.beginPath(); ctx.arc(bx - r * 0.35, by - r * 0.35, r * 0.22, 0, 6.2832); ctx.fill();
}

// ── HUD ──────────────────────────────────────────────────────────────────────
function panel(x, y, w, h, tint = "rgba(4,22,34,0.72)") {
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(x + 12, y); ctx.lineTo(x + w, y); ctx.lineTo(x + w - 12, y + h); ctx.lineTo(x, y + h); ctx.closePath();
  ctx.fillStyle = tint; ctx.fill();
  ctx.strokeStyle = "rgba(110,230,255,0.35)"; ctx.lineWidth = 1.5; ctx.stroke();
  ctx.restore();
}

function drawHUD(ph) {
  const lives = st[K.LIVES], shield = st[K.SHIELD], depth = st[K.DEPTH];
  const score = st[K.SCORE], rally = st[K.RALLY], best = st[K.BEST];
  const wx = st[K.WX] | 0, wxT = st[K.WX_T], wxD = st[K.WX_DUR];
  const skill = st[K.AI_SKILL];

  ctx.save();
  const tg = ctx.createLinearGradient(0, 0, 0, 70);
  tg.addColorStop(0, "rgba(2,12,20,0.85)"); tg.addColorStop(1, "rgba(2,12,20,0)");
  ctx.fillStyle = tg; ctx.fillRect(0, 0, W, 70);
  ctx.restore();

  for (let i = 0; i < 3; i++) {
    const cx = 34 + i * 30, cy = 30;
    const alive = i < lives;
    ctx.save();
    ctx.shadowColor = alive ? "#ff4d6d" : "#22333d"; ctx.shadowBlur = alive ? 16 : 0;
    ctx.fillStyle = alive ? "#ff4d6d" : "rgba(60,90,110,0.5)";
    ctx.beginPath(); ctx.arc(cx, cy, 9, 0, 6.2832); ctx.fill();
    if (alive) { ctx.fillStyle = "rgba(255,255,255,0.85)"; ctx.beginPath(); ctx.arc(cx - 3, cy - 3, 2.6, 0, 6.2832); ctx.fill(); }
    ctx.restore();
  }
  if (shield >= 1) glowText("⬡ " + (shield | 0), 132, 30, "700 15px Orbitron, sans-serif", "#a06bff", "#a06bff", 12, "left");

  glowText("SCORE " + Math.round(score), W / 2, 26, "700 18px Orbitron, sans-serif", "#eaffff", "#5fd8ff", 12);
  glowText("DEPTH " + (depth | 0) + "  ·  RALLY " + (rally | 0) + "  ·  BEST " + (best | 0), W / 2, 50, "600 13px Rajdhani, sans-serif", "#9fe6ff", "#3aa9cf", 6);

  const wc = WX_COLOR[wx] || "#7fe9ff";
  ctx.save(); panel(W - 292, 12, 268, 52); ctx.restore();
  glowText(wxName(wx), W - 36, 32, "700 16px Orbitron, sans-serif", wc, wc, 10, "right");
  ctx.fillStyle = "rgba(255,255,255,0.12)"; ctx.fillRect(W - 270, 46, 230, 5);
  ctx.fillStyle = wc; ctx.fillRect(W - 270, 46, 230 * Math.max(0, 1 - wxT / Math.max(1, wxD)), 5);

  ctx.save(); panel(16, 66, 236, 46); ctx.restore();
  glowText("ADAPTIVE RIVAL", 26, 82, "700 11px Orbitron, sans-serif", "#ff8ad8", "#ff4fa3", 8, "left");
  glowText(skillLabel(), 242, 82, "700 11px Orbitron, sans-serif", "#ffe6f7", "#ff4fa3", 8, "right");
  ctx.fillStyle = "rgba(255,255,255,0.10)"; ctx.fillRect(26, 94, 214, 6);
  const sg = ctx.createLinearGradient(26, 0, 240, 0);
  sg.addColorStop(0, "#4fd4ff"); sg.addColorStop(0.5, "#ffd166"); sg.addColorStop(1, "#ff4d6d");
  ctx.fillStyle = sg; ctx.fillRect(26, 94, 214 * Math.max(0, Math.min(1, skill)), 6);

  let ux = 22;
  for (let i = 0; i < 10; i++) {
    const n = st[K.UP + i] | 0;
    if (n <= 0) continue;
    ctx.save();
    ctx.fillStyle = "rgba(8,30,44,0.8)";
    ctx.strokeStyle = "rgba(110,230,255,0.35)"; ctx.lineWidth = 1;
    rr(ux, H - 46, 74, 30, 4); ctx.fill(); ctx.stroke();
    ctx.restore();
    glowText(UP_GLYPH[i], ux + 16, H - 31, "700 14px Rajdhani, sans-serif", "#9ff0ff", "#5fd8ff", 6);
    glowText("×" + n, ux + 50, H - 31, "700 14px Orbitron, sans-serif", "#ffffff", "#5fd8ff", 6);
    ux += 80;
    if (ux > W - 220) break;
  }
}

// ── title / choice / over screens ────────────────────────────────────────────
function drawTitle(t) {
  ctx.save();
  ctx.fillStyle = "rgba(2,12,20,0.5)"; ctx.fillRect(0, 0, W, H);
  ctx.translate(W / 2, 250); ctx.rotate(t * 0.25);
  for (let i = 0; i < 14; i++) {
    ctx.rotate(Math.PI * 2 / 14);
    ctx.fillStyle = i % 2 ? "rgba(90,220,255,0.07)" : "rgba(255,80,180,0.06)";
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(760, -70); ctx.lineTo(760, 70); ctx.closePath(); ctx.fill();
  }
  ctx.restore();

  glowText("PONG", W / 2, 210, "900 150px Bangers, cursive", "#ffffff", "#4fe3ff", 40);
  glowText("ABYSSAL RALLY", W / 2, 330, "900 64px Bangers, cursive", "#ff7ad1", "#ff2fa0", 30);
  glowText("海面のラリー", W / 2, 392, "700 30px 'Noto Sans JP', sans-serif", "#9fe6ff", "#39c9ff", 14);
  glowText("ON THE WATER SURFACE · ROGUELIKE · ADAPTIVE RIVAL", W / 2, 440, "600 15px Orbitron, sans-serif", "#7fd4e6", "#2c9ec2", 8);

  const pulse = 0.5 + 0.5 * Math.sin(t * 4);
  glowText("PRESS SPACE  /  TAP TO DIVE", W / 2, 528, `700 ${20 + pulse * 4}px Orbitron, sans-serif`, "#ffffff", "#5fe0ff", 18);
  glowText("↑↓ · W S · MOUSE WHEEL · drag   ·   choose 1 2 3", W / 2, 590, "500 15px Rajdhani, sans-serif", "#9fc6d4", "#2c9ec2", 4);
  glowText("SIM CORE WRITTEN IN BLOOD  →  WASM32", W / 2, 668, "600 12px Orbitron, sans-serif", "#ff8ad8", "#ff2fa0", 8);
}

function drawChoice() {
  ctx.save();
  ctx.fillStyle = "rgba(2,12,20,0.72)"; ctx.fillRect(0, 0, W, H);
  ctx.restore();

  glowText("CHOOSE A MUTATION", W / 2, 120, "900 44px Bangers, cursive", "#ffffff", "#4fe3ff", 22);
  glowText("LEVEL " + (st[K.LEVEL] | 0), W / 2, 168, "600 14px Orbitron, sans-serif", "#9fe6ff", "#2c9ec2", 6);

  const ids = [st[K.C1] | 0, st[K.C2] | 0, st[K.C3] | 0];
  const cardW = 320, cardH = 300, gap = 40;
  const total = cardW * 3 + gap * 2;
  const x0 = (W - total) / 2, y0 = 220;

  for (let i = 0; i < 3; i++) {
    const x = x0 + i * (cardW + gap), y = y0;
    const id = ids[i];
    const owned = st[K.UP + id] | 0;
    const hue = i === 0 ? "#4fe3ff" : i === 1 ? "#ffd166" : "#ff7ad1";
    ctx.save();
    ctx.shadowColor = hue; ctx.shadowBlur = 24;
    ctx.fillStyle = "rgba(6,26,38,0.92)";
    rr(x, y, cardW, cardH, 10); ctx.fill();
    ctx.shadowBlur = 0;
    ctx.strokeStyle = hue; ctx.lineWidth = 2.5;
    rr(x, y, cardW, cardH, 10); ctx.stroke();
    ctx.restore();

    glowText(UP_GLYPH[id], x + cardW / 2, y + 60, "700 54px Rajdhani, sans-serif", hue, hue, 20);
    glowText(UP_NAMES[id], x + cardW / 2, y + 128, "700 22px Orbitron, sans-serif", "#ffffff", hue, 12);

    const desc = upDesc(id);
    ctx.font = "500 16px Rajdhani, sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "top";
    ctx.fillStyle = "#bfe7f4";
    wrapText(desc, x + cardW / 2, y + 162, cardW - 48, 22);

    glowText(owned > 0 ? "OWNED ×" + owned : "NEW", x + cardW / 2, y + cardH - 64, "600 13px Orbitron, sans-serif", owned > 0 ? "#8fd6e8" : "#ffd166", owned > 0 ? "#2c9ec2" : "#ffb347", 6);

    ctx.save();
    ctx.fillStyle = hue; ctx.globalAlpha = 0.9;
    rr(x + 14, y + 14, 34, 34, 6); ctx.fill();
    ctx.restore();
    glowText(String(i + 1), x + 31, y + 32, "700 18px Orbitron, sans-serif", "#04121a", "#000", 0);
  }

  glowText("PRESS 1 · 2 · 3  OR TAP A CARD", W / 2, 600, "600 16px Orbitron, sans-serif", "#9fe6ff", "#2c9ec2", 8);
}

function wrapText(text, cx, y, maxW, lh) {
  const words = text.split(" ");
  let line = "", yy = y;
  for (const w of words) {
    const test = line ? line + " " + w : w;
    if (ctx.measureText(test).width > maxW && line) { ctx.fillText(line, cx, yy); yy += lh; line = w; }
    else line = test;
  }
  if (line) ctx.fillText(line, cx, yy);
}

function drawOver(t) {
  ctx.save();
  ctx.fillStyle = "rgba(2,10,18,0.76)"; ctx.fillRect(0, 0, W, H);
  ctx.restore();

  glowText("YOU SANK", W / 2, 220, "900 110px Bangers, cursive", "#ff5a7a", "#ff1f4a", 36);
  glowText("波間に沈む", W / 2, 300, "700 26px 'Noto Sans JP', sans-serif", "#ff9fb2", "#ff1f4a", 10);
  glowText("DEPTH " + (st[K.DEPTH] | 0), W / 2, 370, "700 34px Orbitron, sans-serif", "#ffffff", "#4fe3ff", 16);
  glowText("SCORE " + Math.round(st[K.SCORE]), W / 2, 420, "700 24px Orbitron, sans-serif", "#9fe6ff", "#2c9ec2", 10);
  glowText("BEST RALLY " + (st[K.BEST] | 0) + "   ·   POINTS " + (st[K.PTS_P] | 0), W / 2, 462, "600 16px Orbitron, sans-serif", "#7fd4e6", "#2c9ec2", 6);

  const pulse = 0.5 + 0.5 * Math.sin(t * 4);
  glowText("PRESS SPACE / TAP TO DIVE AGAIN", W / 2, 560, `700 ${18 + pulse * 4}px Orbitron, sans-serif`, "#ffffff", "#5fe0ff", 16);
}

// ── the frame ────────────────────────────────────────────────────────────────
function draw(dt, ph) {
  updateParticles(dt);

  ctx.save();
  if (shake > 0) ctx.translate(rnd(-shake, shake), rnd(-shake, shake));

  const wx = st[K.WX] | 0;
  drawSurface(time);
  drawWeather(time, wx);

  // the pitch line across the surface
  if (ph !== PH_TITLE && ph !== PH_CHOICE && ph !== PH_OVER) {
    ctx.save();
    ctx.setLineDash([14, 16]);
    ctx.lineDashOffset = -time * 40;
    ctx.strokeStyle = "rgba(170,245,255,0.30)"; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(W / 2, 0); ctx.lineTo(W / 2, H); ctx.stroke();
    ctx.restore();
  }

  const showPlay = ph !== PH_TITLE && ph !== PH_OVER;

  if (showPlay) {
    drawPaddle(PAD_X, st[K.PLY_Y], st[K.PLY_H], PAD_HW, "#5fe8ff", false);
    drawPaddle(AI_X, st[K.AI_Y], st[K.AI_H], PAD_HW, "#ff5ac8", true);
    if (ph === PH_PLAY || ph === PH_POINT || ph === PH_SERVE) drawBall();

    for (const s of sparks) {
      const a = Math.max(0, s.life / s.max);
      ctx.save();
      ctx.globalAlpha = a;
      ctx.fillStyle = s.color; ctx.shadowColor = s.color; ctx.shadowBlur = 12;
      ctx.beginPath(); ctx.arc(s.x, s.y, s.size * a, 0, 6.2832); ctx.fill();
      ctx.restore();
    }
  }

  ctx.restore(); // shake

  if (flash > 0) { ctx.fillStyle = `rgba(180,245,255,${flash * 0.5})`; ctx.fillRect(0, 0, W, H); }
  if (showPlay) drawHUD(ph);

  if (ph === PH_TITLE) drawTitle(time);
  if (ph === PH_CHOICE) drawChoice();
  if (ph === PH_OVER) drawOver(time);
  if (ph === PH_SERVE) {
    const p = st[K.PHASE_T] / 1.1;
    glowText("SERVE", W / 2, 150, "900 40px Bangers, cursive", "#ffffff", "#4fe3ff", 18);
    ctx.fillStyle = "rgba(255,255,255,0.9)";
    ctx.fillRect(W / 2 - 60, 178, 120 * Math.max(0, 1 - p), 4);
  }
}

const AUTO = new URLSearchParams(location.search).has("auto");
if (AUTO) window.__auto = true;

boot().catch((err) => {
  const el = document.getElementById("loading");
  el.innerHTML = "<p style='color:#ff7a9a'>FAILED TO LOAD pong.wasm<br><small>" + String(err) + "</small></p>";
  console.error(err);
});
