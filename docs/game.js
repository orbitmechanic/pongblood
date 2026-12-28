// PONG: ABYSSAL RALLY — renderer.
//
// Two layers:
//   #gl    a WebGL2 fragment shader draws the water surface. It is NOT a
//          simulation: the Blood core publishes a ring buffer of ripple
//          sources (x, y, birth, strength) and the shader evaluates expanding,
//          rapidly decaying rings analytically per pixel. Cheap and local.
//   #game  a transparent Canvas2D layer on top: paddles, ball, HUD, screens.
//
// The simulation itself (physics, weather, upgrades, rival) is pong.wasm.

const W = 1280, H = 720;
const RIP_MAX = 32, RIP_STRIDE = 4;

const K = {
  T: 0, PHASE: 1, PHASE_T: 2, RNG: 3,
  PLY_Y: 4, AI_Y: 5, PLY_VY: 6, AI_VY: 7, PLY_H: 8, AI_H: 9,
  BALL_X: 10, BALL_Y: 11, BALL_VX: 12, BALL_VY: 13, BALL_R: 14, SPIN: 15,
  PTS_P: 16, PTS_A: 17, RALLY: 18, BEST: 19, LIVES: 20, DEPTH: 21,
  TARGET: 22, AI_SKILL: 23, AI_RT: 24, AI_TGT: 25, AI_ERR: 26,
  WX: 27, WX_T: 28, WX_DUR: 29, WX_INT: 30, CUR_X: 31, CUR_Y: 32,
  RAIN_T: 33, FEED: 34, RIP_IDX: 35, WAKE_T: 36,
  SCORE: 37, SHIELD: 38, SPEED: 39, LAST_HIT: 40, PAD_T: 41, BANNER_T: 42,
  HITS: 43, WINS: 44, AI_FLAG: 45, UP: 46,
  C1: 56, C2: 57, C3: 58, TIER: 59, LEVEL: 60, XP: 61, RUN: 62, GM: 63,
};

const PH_TITLE = 0, PH_SERVE = 1, PH_PLAY = 2, PH_POINT = 3, PH_CHOICE = 4, PH_OVER = 5;
const PAD_X = 64, PAD_HW = 9, AI_X = 1216;

const UP_NAMES = ["FIN DRIVE","TIDE STRETCH","LEAD CORE","SEA ANCHOR","WARD SHELL","SURGE COIL","TIDE CALL","HARPOON LINE","VORTEX SPIN","PEARL BONUS"];
const UP_GLYPH = ["≫","↕","◉","⚓","✦","⚡","〰","➤","◌","◈"];
const WX_COLOR = ["#7fe9ff","#8dff7a","#b9a2ff","#49d4ff","#4a6f7c","#ff8ad8"];

const glCanvas = document.getElementById("gl");
const canvas = document.getElementById("game");
const ctx = canvas.getContext("2d");           // transparent overlay

let wasm = null;
let statePtr = 0, strPtr = 0, ripPtr = 0, ripLen = 0;
let st = null, rp = null;
let pendingAction = 0;
let keys = {};
let pointerY = null;
let wheelY = 0;
let pointerIdle = 0;
let lastHit = 0, shake = 0, flash = 0, lightning = 0;
let trail = [];
let sparks = [];
let glints = [];
let fish = [];      // small tropical fish, aimless drift
let mantas = [];    // manta rays gliding under the surface
let seaT = 0;       // independent ambient clock for the sea life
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

// ── WebGL2 water ─────────────────────────────────────────────────────────────
const VS = `#version 300 es
in vec2 a_pos;
void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }
`;

const FS = `#version 300 es
precision highp float;
out vec4 outColor;

uniform vec2  u_res;      // arena size in world units (1280,720)
uniform float u_time;     // sim time
uniform float u_wx;       // weather id
uniform vec2  u_cur;      // riptide direction
uniform vec4  u_rip[${RIP_MAX}];    // x, y, birth, strength
uniform vec2  u_ripdir[${RIP_MAX}]; // direction normal (0,0 = unobstructed)

const float RING_SPEED = 300.0;
const float RING_LIFE  = 0.60;
const float RING_FREQ  = 0.085;

// the shore break — must match src/waves.blood
const float WAVE_SPEED = 96.0;
const float WAVE_LEN   = 300.0;

float baseNoise(vec2 p, float t) {
  float n = 0.0;
  n += sin(p.x * 0.021 + p.y * 0.013 + t * 0.9) * 0.30;
  n += sin(p.x * 0.008 - p.y * 0.024 - t * 0.7 + 1.7) * 0.30;
  n += sin(p.x * 0.045 + p.y * 0.031 + t * 1.3 + 0.6) * 0.14;
  n += sin(p.x * 0.090 - p.y * 0.058 - t * 1.9) * 0.07;
  return n;
}

// Shallow sun-caustic network that wobbles over the sand.
float caustic(vec2 p, float t) {
  float c = 0.0;
  c += sin(p.x * 0.031 + sin(p.y * 0.021 + t * 0.9) * 2.3);
  c += sin(p.y * 0.027 + sin(p.x * 0.019 - t * 0.7) * 2.1);
  c += sin((p.x + p.y) * 0.023 + sin(p.x * 0.013 + t * 0.5) * 1.7);
  return pow(clamp(1.0 - abs(c) * 0.62, 0.0, 1.0), 4.0);
}

void main() {
  vec2 p = vec2(gl_FragCoord.x / u_res.x, 1.0 - gl_FragCoord.y / u_res.y) * u_res;

  // ── the sand bed under the water ───────────────────────────────────────────
  float blotch = sin(p.x * 0.0071 + 1.3) * sin(p.y * 0.0092 - 0.7);
  blotch += 0.5 * sin(p.x * 0.023 + p.y * 0.017);
  vec3 sand = mix(vec3(0.84, 0.66, 0.36), vec3(0.58, 0.42, 0.22), clamp(0.5 + 0.5 * blotch, 0.0, 1.0));
  sand += vec3(0.09, 0.08, 0.05) * caustic(p, u_time);
  // pebbly grain
  sand += vec3(0.05) * sin(p.x * 0.91 + p.y * 0.77) * sin(p.x * 0.53 - p.y * 0.61);

  // ── the shore break: knee-high crests rolling toward the beach (bottom) ────
  float bend = sin(p.x * 0.0041 + u_time * 0.30) * 0.20 + sin(p.x * 0.0091 - u_time * 0.22) * 0.08;
  float wphase = (p.y - WAVE_SPEED * u_time) / WAVE_LEN + bend;
  float wH = sin(wphase * 6.28318);                        // -1..1, crest at 1
  float wSlope = cos(wphase * 6.28318) * (6.28318 / WAVE_LEN);

  // ── surface normal: wave face + light chop + analytic rings ────────────────
  float baseAmp = (u_wx > 2.5 && u_wx < 3.5) ? 0.35 : 0.22;
  float e = 7.0;
  float nx = (baseNoise(p + vec2(e, 0.0), u_time) - baseNoise(p - vec2(e, 0.0), u_time)) * baseAmp;
  float ny = (baseNoise(p + vec2(0.0, e), u_time) - baseNoise(p - vec2(0.0, e), u_time)) * baseAmp;

  // the wave face tilts the surface
  ny += wSlope * 6.0;

  for (int i = 0; i < ${RIP_MAX}; i++) {
    vec4 s = u_rip[i];
    if (s.w <= 0.0) continue;
    float age = u_time - s.z;
    if (age < 0.0 || age > RING_LIFE) continue;
    vec2 d = p - s.xy;
    // a ripple thrown against a wall only spreads into the arena
    vec2 nd = u_ripdir[i];
    if (dot(nd, nd) > 0.001 && dot(d, nd) < 0.0) continue;
    float dist = length(d) + 0.0001;
    float radius = age * RING_SPEED;
    float q = dist - radius;
    if (abs(q) > 90.0) continue;
    float env = s.w * exp(-age * 7.0);
    float w = 14.0 + age * 26.0;
    float g = exp(-(q * q) / (w * w));
    float dh = env * g * (-2.0 * q / (w * w) * cos(q * RING_FREQ) - RING_FREQ * sin(q * RING_FREQ));
    vec2 dir = d / dist;
    nx += dir.x * dh * 9.0;
    ny += dir.y * dh * 9.0;
  }

  nx = clamp(nx, -2.2, 2.2);
  ny = clamp(ny, -2.4, 2.4);
  vec3 n = normalize(vec3(-nx, -ny, 1.0));

  // tropical noon sun, high and to the upper left
  vec3 L = normalize(vec3(-0.42, -0.52, 0.74));
  float diff = max(dot(n, L), 0.0);
  vec3 Hh = normalize(L + vec3(0.0, 0.0, 1.0));
  float spec = pow(max(dot(n, Hh), 0.0), 42.0) * 1.0;

  // ── water body over the sand ───────────────────────────────────────────────
  float lum = diff * diff;
  vec3 shallow = vec3(0.07, 0.56, 0.62);
  vec3 deepw   = vec3(0.02, 0.30, 0.47);
  vec3 wc = mix(deepw, shallow, smoothstep(0.0, 0.85, lum));

  // shallower (more sand shows) toward the beach at the bottom
  float depth = mix(0.88, 0.30, smoothstep(0.15, 0.95, p.y / u_res.y));
  vec3 col = mix(sand, wc, depth * (0.78 + 0.22 * smoothstep(0.0, 1.0, lum)));

  // the wave face catches sunlight; its back sits in shade


  // whitecap: a continuous thin crest line with broken foam riding on it
  float crestMask = smoothstep(0.955, 1.0, wH);
  float breakUp = 0.5 + 0.5 * sin(p.x * 0.045 + u_time * 1.8) * sin(p.x * 0.0131 - u_time * 0.6 + 1.3);
  breakUp = pow(clamp(breakUp, 0.0, 1.0), 1.4);
  float foam = crestMask * (0.30 + 0.70 * breakUp);
  col = mix(col, vec3(0.98, 1.0, 1.0), clamp(foam * 0.80, 0.0, 0.65));

  // the trough just behind the crest sits in shade
  float trough = smoothstep(-0.9, -0.25, wH) * (1.0 - smoothstep(-0.25, 0.3, wH));
  col *= 1.0 - 0.16 * trough;

  // foam where rings break steeply
  float steep = clamp((abs(nx) + abs(ny)) * 0.26, 0.0, 1.0);
  col = mix(col, vec3(0.95, 1.0, 1.0), pow(steep, 2.0) * 0.22);

  // sun glint
  col += vec3(1.0, 0.99, 0.93) * spec;

  // a hint of atmosphere
  col += vec3(0.02, 0.06, 0.05) * smoothstep(0.6, 0.0, p.y / u_res.y);

  outColor = vec4(col, 1.0);
}
`;

let gl = null, glProg = null, glRipLoc = null, glRipDirLoc = null, glTimeLoc = null, glWxLoc = null, glCurLoc = null;

function initGL() {
  gl = glCanvas.getContext("webgl2", { antialias: false, alpha: false, powerPreference: "high-performance" });
  if (!gl) return false;
  const compile = (type, src) => {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src); gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
    return sh;
  };
  const vs = compile(gl.VERTEX_SHADER, VS);
  const fs = compile(gl.FRAGMENT_SHADER, FS);
  glProg = gl.createProgram();
  gl.attachShader(glProg, vs); gl.attachShader(glProg, fs); gl.linkProgram(glProg);
  if (!gl.getProgramParameter(glProg, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(glProg));
  gl.useProgram(glProg);

  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(glProg, "a_pos");
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

  glTimeLoc = gl.getUniformLocation(glProg, "u_time");
  glWxLoc = gl.getUniformLocation(glProg, "u_wx");
  glCurLoc = gl.getUniformLocation(glProg, "u_cur");
  glRipLoc = gl.getUniformLocation(glProg, "u_rip");
  glRipDirLoc = gl.getUniformLocation(glProg, "u_ripdir");
  gl.uniform2f(gl.getUniformLocation(glProg, "u_res"), W, H);
  return true;
}

const ripUniform = new Float32Array(RIP_MAX * 4);
const ripDirUniform = new Float32Array(RIP_MAX * 2);

// The Blood ring buffer is 6 floats per source: x, y, birth, strength, nx, ny.
function packRipples() {
  ripUniform.fill(0);
  ripDirUniform.fill(0);
  if (!rp) return;
  for (let i = 0; i < RIP_MAX; i++) {
    const b = i * 6;
    ripUniform[i * 4] = rp[b];
    ripUniform[i * 4 + 1] = rp[b + 1];
    ripUniform[i * 4 + 2] = rp[b + 2];
    ripUniform[i * 4 + 3] = rp[b + 3];
    ripDirUniform[i * 2] = rp[b + 4];
    ripDirUniform[i * 2 + 1] = rp[b + 5];
  }
}

function drawWater() {
  if (!gl || !glProg) return;
  gl.viewport(0, 0, glCanvas.width, glCanvas.height);
  gl.useProgram(glProg);
  gl.uniform1f(glTimeLoc, st ? st[K.T] : time);
  gl.uniform1f(glWxLoc, st ? st[K.WX] : 0);
  gl.uniform2f(glCurLoc, st ? st[K.CUR_X] : 0, st ? st[K.CUR_Y] : 0);
  packRipples();
  gl.uniform4fv(glRipLoc, ripUniform);
  gl.uniform2fv(glRipDirLoc, ripDirUniform);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
}

// ── boot ─────────────────────────────────────────────────────────────────────
async function boot() {
  const res = await fetch("pong.wasm");
  const bytes = await res.arrayBuffer();
  const { instance } = await WebAssembly.instantiate(bytes, {});
  wasm = instance.exports;

  statePtr = wasm.blood_alloc(64 * 4, 4) >>> 0;
  strPtr = wasm.blood_alloc(256, 1) >>> 0;
  ripLen = wasm.pg_ripple_len() >>> 0;
  ripPtr = wasm.blood_alloc(ripLen * 4, 4) >>> 0;

  st = new Float32Array(wasm.memory.buffer, statePtr, 64);
  rp = new Float32Array(wasm.memory.buffer, ripPtr, ripLen);

  wasm.pg_init(statePtr, 64, (Math.random() * 0xffffffff) >>> 0);
  wasm.pg_ripple_clear(ripPtr, ripLen, statePtr, 64);
  fastForward();
  try { initGL(); } catch (e) { console.warn("water shader failed:", e); gl = null; glProg = null; }
  seedGlints();
  seedSeaLife();

  const lo = document.getElementById("loading");
  if (location.search.includes("shot")) lo.remove(); else { lo.classList.add("hide"); setTimeout(() => lo.remove(), 900); }
  requestAnimationFrame(loop);
}

function seedSeaLife() {
  for (let i = 0; i < 14; i++) fish.push(newFish(true));
  for (let i = 0; i < 3; i++) mantas.push(newManta(true));
}

function newFish(any) {
  const dir = Math.random() < 0.5 ? 1 : -1;
  return {
    x: any ? rnd(0, W) : (dir > 0 ? -40 : W + 40),
    y: rnd(60, H - 60),
    vx: dir * rnd(22, 58),
    vy: 0,
    s: rnd(0.55, 1.3),
    ph: rnd(0, 6.28),
    hue: rnd(24, 52),          // warm tropical: yellows/oranges
    hue2: rnd(150, 190),       // plus cyan tangs
    kind: Math.random() < 0.5 ? 0 : 1,
    wig: rnd(5, 11),
  };
}

function newManta(any) {
  const dir = Math.random() < 0.5 ? 1 : -1;
  return {
    x: any ? rnd(0, W) : (dir > 0 ? -160 : W + 160),
    y: rnd(120, H - 140),
    vx: dir * rnd(14, 26),
    vy: rnd(-6, 6),
    s: rnd(0.65, 1.15),
    ph: rnd(0, 6.28),
    flap: rnd(0.7, 1.3),
    bank: rnd(-0.15, 0.15),
  };
}

function seedGlints() {
  for (let i = 0; i < 90; i++) glints.push({ x: rnd(0, W), y: rnd(0, H), s: rnd(0.5, 1.8), ph: rnd(0, 6.28), sp: rnd(0.5, 2.2) });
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

// Scroll wheel drives the paddle; one notch is a fixed slice of the arena.
canvas.addEventListener("wheel", (ev) => {
  ev.preventDefault();
  initAudio();
  const unit = ev.deltaMode === 1 ? ev.deltaY * 32 : (ev.deltaMode === 2 ? ev.deltaY * H : ev.deltaY);
  wheelY = Math.max(0, Math.min(H, wheelY + unit * 0.9));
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

  // pointer/wheel aiming only while it is actually being used
  pointerIdle += dt;
  if (pointerY !== null && pointerIdle < 0.45 && st) {
    const py = st[K.PLY_Y];
    input = Math.max(-1, Math.min(1, (pointerY - py) / 48));
  } else if (pointerY !== null) {
    pointerY = null;
  }

  let action = pendingAction;
  pendingAction = 0;
  if (window.__auto && st) {
    const p = st[K.PHASE];
    if (p === PH_TITLE || p === PH_OVER) action = 1;
    else if (p === PH_CHOICE) action = 2 + ((Math.random() * 3) | 0);
    const dy = st[K.BALL_Y] - st[K.PLY_Y];
    input = Math.max(-1, Math.min(1, dy / 40)) || input;
  }

  wasm.pg_tick(statePtr, 64, ripPtr, ripLen, dt, input, action);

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

  draw(dt);
  requestAnimationFrame(loop);
}

// ── particles ────────────────────────────────────────────────────────────────
function burst(x, y, color, n = 18) {
  for (let i = 0; i < n; i++) {
    const a = rnd(0, Math.PI * 2), sp = rnd(40, 380);
    sparks.push({ x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, life: rnd(0.25, 0.7), max: 0.7, color, size: rnd(1.5, 4) });
  }
}

// Throw a small fan of droplets in a direction (dx, dy) from a point.
function spray(x, y, dx, dy, n, spread) {
  for (let i = 0; i < n; i++) {
    const a = Math.atan2(dy, dx) + (Math.random() - 0.5) * spread;
    const sp = rnd(70, 330);
    sparks.push({
      x, y,
      vx: Math.cos(a) * sp + dx * rnd(10, 60),
      vy: Math.sin(a) * sp + dy * rnd(10, 60),
      life: rnd(0.14, 0.34), max: 0.34,
      color: "rgba(255,255,255,0.9)", size: rnd(1.2, 3.2), spray: true,
    });
  }
}

function updateParticles(dt) {
  // paddle motion throws surf: shells of droplets ahead of the leading edge
  if (st && st[K.PHASE] === PH_PLAY) {
    const pvy = st[K.PLY_VY];
    if (Math.abs(pvy) > 110 && Math.random() < 0.55) {
      const sgn = pvy > 0 ? 1 : -1;
      spray(PAD_X + PAD_HW + 3, st[K.PLY_Y] + sgn * st[K.PLY_H] * 0.40, 0.35 * Math.sign(pvy), sgn, 2, 1.5);
      spray(PAD_X + PAD_HW + 1, st[K.PLY_Y] - sgn * st[K.PLY_H] * 0.15, 0.2 * Math.sign(pvy), -sgn * 0.4, 1, 1.3);
      spray(PAD_X - 7, st[K.PLY_Y], -0.5, -sgn * 0.5, 1, 1.2);
    }
    const avy = st[K.AI_VY];
    if (Math.abs(avy) > 110 && Math.random() < 0.45) {
      const sgn2 = avy > 0 ? 1 : -1;
      spray(AI_X - PAD_HW - 3, st[K.AI_Y] + sgn2 * st[K.AI_H] * 0.40, -0.35 * Math.sign(avy), sgn2, 2, 1.5);
      spray(AI_X - PAD_HW - 1, st[K.AI_Y] - sgn2 * st[K.AI_H] * 0.15, -0.2 * Math.sign(avy), -sgn2 * 0.4, 1, 1.3);
    }
  }
  for (const g of glints) {
    g.ph += dt * g.sp;
    if (g.ph > 6.28) { g.ph -= 6.28; g.x = rnd(0, W); g.y = rnd(0, H); }
  }
  for (let i = sparks.length - 1; i >= 0; i--) {
    const s = sparks[i];
    s.x += s.vx * dt; s.y += s.vy * dt; s.vx *= 0.96; s.vy *= 0.96; s.life -= dt;
    if (s.life <= 0) sparks.splice(i, 1);
  }
  // ── sea life: aimless wandering, slow vertical drift, full-width wrap ──
  seaT += dt;
  for (const f of fish) {
    f.ph += dt * f.wig;
    f.x += f.vx * dt;
    f.y += Math.sin(seaT * 0.5 + f.ph * 0.35) * 16 * dt;
    if (f.y < 40) f.y = 40; if (f.y > H - 40) f.y = H - 40;
    if (f.vx > 0 && f.x > W + 50) Object.assign(f, newFish(false));
    if (f.vx < 0 && f.x < -50) { Object.assign(f, newFish(false)); f.x = W + 45; f.vx = -Math.abs(f.vx); }
  }
  for (const m of mantas) {
    m.ph += dt * m.flap;
    m.x += m.vx * dt;
    m.y += Math.sin(seaT * 0.22 + m.ph * 0.25) * 10 * dt + m.vy * dt;
    // bank gently against the drift
    m.bank = Math.cos(seaT * 0.22 + m.ph * 0.25) * 0.10;
    if (m.y < 120) m.y = 120; if (m.y > H - 130) m.y = H - 130;
    if (m.vx > 0 && m.x > W + 190) Object.assign(m, newManta(false));
    if (m.vx < 0 && m.x < -190) { Object.assign(m, newManta(false)); m.x = W + 185; m.vx = -Math.abs(m.vx); }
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

// ── weather overlays (on the 2D layer) ───────────────────────────────────────
function drawWeather(t, wx) {
  if (wx === 1) {
    ctx.save();
    ctx.fillStyle = "rgba(70,200,90,0.04)"; ctx.fillRect(0, 0, W, H);
    for (let i = 0; i < 90; i++) {
      const sx = ((i * 137.5 + t * 60) % W), sy = ((i * 91.7 + t * 620) % H);
      ctx.strokeStyle = "rgba(150,255,140,0.30)"; ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(sx - 3, sy + 16); ctx.stroke();
    }
    ctx.restore();
  } else if (wx === 2) {
    ctx.save();
    ctx.fillStyle = "rgba(120,110,220,0.05)"; ctx.fillRect(0, 0, W, H);
    if (lightning <= 0 && Math.random() < 0.008) { lightning = 1; beep(60, 0.35, "sawtooth", 0.07); }
    if (lightning > 0) { ctx.fillStyle = `rgba(220,225,255,${lightning * 0.4})`; ctx.fillRect(0, 0, W, H); }
    for (let i = 0; i < 60; i++) {
      const sx = ((i * 211.3 + t * 140) % W), sy = ((i * 71.1 + t * 780) % H);
      ctx.strokeStyle = "rgba(190,200,255,0.22)"; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(sx - 14, sy + 30); ctx.stroke();
    }
    ctx.restore();
  } else if (wx === 3) {
    const cx = st ? st[K.CUR_X] : 30, cy = st ? st[K.CUR_Y] : 20;
    const ang = Math.atan2(cy, cx);
    ctx.save(); ctx.translate(W / 2, H / 2); ctx.rotate(ang);
    ctx.strokeStyle = "rgba(90,220,255,0.14)"; ctx.lineWidth = 2;
    for (let i = 0; i < 26; i++) {
      const yy = -360 + i * 29;
      const off = ((t * 260 + i * 71) % 1400) - 700;
      ctx.beginPath(); ctx.moveTo(off, yy); ctx.lineTo(off + 130, yy); ctx.stroke();
    }
    ctx.restore();
  } else if (wx === 4) {
    ctx.save();
    const g = ctx.createRadialGradient(W / 2, H / 2, 220, W / 2, H / 2, 900);
    g.addColorStop(0, "rgba(10,50,66,0.0)"); g.addColorStop(1, "rgba(4,22,30,0.66)");
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    ctx.restore();
  } else if (wx === 5) {
    // maelstrom: a few broken arcs only — the water itself carries the motion
    ctx.save();
    ctx.translate(W / 2, H / 2); ctx.rotate(t * 0.8);
    for (let r = 0; r < 4; r++) {
      const st0 = r * 1.3 + t * 0.6;
      ctx.strokeStyle = `rgba(255,140,225,${0.07 - r * 0.012})`;
      ctx.lineWidth = 2.5 + r * 2;
      ctx.beginPath(); ctx.arc(0, 0, 120 + r * 88, st0, st0 + 1.5); ctx.stroke();
    }
    ctx.restore();
  }
}

// ── sea life: soft, seen *through* the water (drawn on the 2D layer over the shader) ──
function drawSeaLife() {
  ctx.save();
  // fish
  for (const f of fish) {
    const wig = Math.sin(f.ph);
    ctx.save();
    ctx.translate(f.x, f.y);
    ctx.scale(f.vx >= 0 ? f.s : -f.s, f.s);
    ctx.globalAlpha = 0.42;
    if (f.kind === 0) {
      // slender tang body + tail
      ctx.fillStyle = `hsl(${f.hue2},70%,52%)`;
      ctx.beginPath();
      ctx.ellipse(0, 0, 16, 7, 0, 0, 6.2832);
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(-14, 0); ctx.lineTo(-25, -6 + wig * 1.6); ctx.lineTo(-25, 6 + wig * 1.6);
      ctx.closePath(); ctx.fill();
      // dorsal stripe
      ctx.fillStyle = "rgba(255,255,255,0.30)";
      ctx.beginPath(); ctx.ellipse(2, -1, 9, 2.2, 0, 0, 6.2832); ctx.fill();
    } else {
      // round orange clown-ish fish
      ctx.fillStyle = `hsl(${f.hue},85%,56%)`;
      ctx.beginPath();
      ctx.ellipse(0, 0, 12, 9.5, 0, 0, 6.2832);
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(-11, 0); ctx.lineTo(-20, -7 + wig * 1.4); ctx.lineTo(-20, 7 + wig * 1.4);
      ctx.closePath(); ctx.fill();
      // white bands
      ctx.fillStyle = "rgba(255,255,255,0.42)";
      ctx.fillRect(-2, -9, 3.5, 18);
      ctx.fillRect(6, -7, 2.5, 14);
    }
    ctx.restore();
  }
  // manta rays
  for (const m of mantas) {
    ctx.save();
    ctx.translate(m.x, m.y);
    ctx.scale(m.vx >= 0 ? m.s : -m.s, m.s);
    ctx.rotate(m.bank);
    ctx.globalAlpha = 0.26;
    const wing = Math.sin(m.ph);               // flap phase
    const spanY = 40 + wing * 5;               // wing tips rise/fall a little
    ctx.fillStyle = "rgb(16,44,70)";
    ctx.beginPath();
    // diamond body: wide leading wings, tapered tail
    ctx.moveTo(46, 0);                          // nose (forward = +x)
    ctx.quadraticCurveTo(18, -spanY, -6, -spanY * 0.55);
    ctx.quadraticCurveTo(-22, -8, -34, 0);
    ctx.quadraticCurveTo(-22, 8, -6, spanY * 0.55);
    ctx.quadraticCurveTo(18, spanY, 46, 0);
    ctx.closePath(); ctx.fill();
    // tail whip
    ctx.strokeStyle = "rgba(16,44,70,0.9)"; ctx.lineWidth = 2.4;
    ctx.beginPath(); ctx.moveTo(-34, 0);
    ctx.quadraticCurveTo(-58, wing * 3, -78, wing * 5);
    ctx.stroke();
    // cephalic horns
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(44, -3); ctx.lineTo(56, -5); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(44, 3); ctx.lineTo(56, 5); ctx.stroke();
    ctx.restore();
  }
  ctx.restore();
}

// ── paddles and ball ─────────────────────────────────────────────────────────
function drawPaddle(x, y, h, hw, hue, isAI) {
  const top = y - h / 2;
  // shadow cast on the water
  ctx.save();
  ctx.fillStyle = "rgba(4,30,40,0.28)";
  rr(x - hw + 4, top + 5, hw * 2, h, hw); ctx.fill();
  ctx.restore();
  ctx.save();
  ctx.shadowColor = "rgba(3,40,55,0.9)"; ctx.shadowBlur = 10;
  ctx.shadowOffsetY = 2;
  const g = ctx.createLinearGradient(x - hw, 0, x + hw, 0);
  g.addColorStop(0, "#ffffff"); g.addColorStop(0.45, hue); g.addColorStop(1, "rgba(255,255,255,0.9)");
  ctx.fillStyle = g;
  rr(x - hw, top, hw * 2, h, hw); ctx.fill();
  ctx.shadowBlur = 0;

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
  for (let i = 0; i < trail.length; i++) {
    const p = trail[i];
    const a = (p.life / 0.42) * 0.42;
    ctx.fillStyle = `rgba(190,245,255,${a})`;
    ctx.beginPath(); ctx.arc(p.x, p.y, r * (0.3 + 0.7 * (p.life / 0.42)), 0, 6.2832); ctx.fill();
  }
  // soft contact shadow on the sand below, for contrast against bright water
  ctx.save();
  ctx.fillStyle = "rgba(4,30,40,0.30)";
  ctx.beginPath(); ctx.arc(bx + 3, by + 4, r * 1.25, 0, 6.2832); ctx.fill();
  ctx.restore();
  ctx.save();
  ctx.shadowColor = "#0b5e78"; ctx.shadowBlur = 32;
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
  ctx.fillStyle = "rgba(2,12,20,0.42)"; ctx.fillRect(0, 0, W, H);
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
  glowText("COURT-SIZED WATER SURFACE · ROGUELIKE · ADAPTIVE RIVAL", W / 2, 440, "600 15px Orbitron, sans-serif", "#7fd4e6", "#2c9ec2", 8);

  const pulse = 0.5 + 0.5 * Math.sin(t * 4);
  glowText("PRESS SPACE  /  TAP TO DIVE", W / 2, 528, `700 ${20 + pulse * 4}px Orbitron, sans-serif`, "#ffffff", "#5fe0ff", 18);
  glowText("↑↓ · W S · MOUSE WHEEL · drag   ·   choose 1 2 3", W / 2, 590, "500 15px Rajdhani, sans-serif", "#9fc6d4", "#2c9ec2", 4);
  glowText("SIM CORE WRITTEN IN BLOOD  →  WASM32", W / 2, 668, "600 12px Orbitron, sans-serif", "#ff8ad8", "#ff2fa0", 8);
}

function drawChoice() {
  ctx.save();
  ctx.fillStyle = "rgba(2,12,20,0.70)"; ctx.fillRect(0, 0, W, H);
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
    ctx.fillStyle = "rgba(6,26,38,0.94)";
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
  ctx.fillStyle = "rgba(2,10,18,0.74)"; ctx.fillRect(0, 0, W, H);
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
function draw(dt) {
  updateParticles(dt);
  const ph = st[K.PHASE];
  const wx = st[K.WX] | 0;

  // 1) GPU water
  drawWater();

  // 2) overlay — the 2D layer is transparent, so it must be cleared every frame
  ctx.clearRect(0, 0, W, H);
  ctx.save();
  if (shake > 0) ctx.translate(rnd(-shake, shake), rnd(-shake, shake));

  drawWeather(time, wx);
  drawSeaLife();

  if (ph !== PH_TITLE && ph !== PH_CHOICE && ph !== PH_OVER) {
    ctx.save();
    ctx.setLineDash([14, 16]);
    ctx.lineDashOffset = -time * 40;
    ctx.strokeStyle = "rgba(200,250,255,0.28)"; ctx.lineWidth = 3;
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
      ctx.globalAlpha = a * (s.spray ? 0.85 : 1);
      ctx.fillStyle = s.color;
      if (s.spray) {
        // a droplet: a tiny streak along its velocity
        const sp = Math.hypot(s.vx, s.vy) || 1;
        ctx.strokeStyle = "rgba(255,255,255,0.9)";
        ctx.lineWidth = s.size * 1.5 * a;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(s.x, s.y);
        ctx.lineTo(s.x - (s.vx / sp) * 3.5 * a, s.y - (s.vy / sp) * 3.5 * a);
        ctx.stroke();
      } else {
        ctx.shadowColor = s.color; ctx.shadowBlur = 12;
        ctx.beginPath(); ctx.arc(s.x, s.y, s.size * a, 0, 6.2832); ctx.fill();
      }
      ctx.restore();
    }
  }
  ctx.restore();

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

const QS = new URLSearchParams(location.search);
if (QS.has("auto")) window.__auto = true;
// ?t=SECONDS fast-forwards the sim once at boot so a screenshot can land
// mid-rally without burning real time on a software renderer.
function fastForward() {
  const target = parseFloat(QS.get("t")) || 0;
  if (!target) return;
  const steps = Math.min(4000, Math.round(target * 60));
  for (let i = 0; i < steps; i++) {
    const p = st[K.PHASE];
    let act = 0;
    if (p === PH_TITLE || p === PH_OVER) act = 1;
    else if (p === PH_CHOICE) act = 2 + ((Math.random() * 3) | 0);
    const dy = st[K.BALL_Y] - st[K.PLY_Y];
    const inp = Math.max(-1, Math.min(1, dy / 40));
    wasm.pg_tick(statePtr, 64, ripPtr, ripLen, 1 / 60, inp, act);
    // let the paddle drag its spray along, so a screenshot catches it
    const pvy = st[K.PLY_VY];
    if (Math.abs(pvy) > 110 && Math.random() < 0.55) {
      const sgn = pvy > 0 ? 1 : -1;
      spray(PAD_X + PAD_HW + 3, st[K.PLY_Y] + sgn * st[K.PLY_H] * 0.40, 0.35 * Math.sign(pvy), sgn, 2, 1.5);
      spray(PAD_X + PAD_HW + 1, st[K.PLY_Y] - sgn * st[K.PLY_H] * 0.15, 0.2 * Math.sign(pvy), -sgn * 0.4, 1, 1.3);
      spray(PAD_X - 7, st[K.PLY_Y], -0.5, -sgn * 0.5, 1, 1.2);
    }
    const avy = st[K.AI_VY];
    if (Math.abs(avy) > 110 && Math.random() < 0.45) {
      const sgn2 = avy > 0 ? 1 : -1;
      spray(AI_X - PAD_HW - 3, st[K.AI_Y] + sgn2 * st[K.AI_H] * 0.40, -0.35 * Math.sign(avy), sgn2, 2, 1.5);
      spray(AI_X - PAD_HW - 1, st[K.AI_Y] - sgn2 * st[K.AI_H] * 0.15, -0.2 * Math.sign(avy), -sgn2 * 0.4, 1, 1.3);
    }
    // keep only what the last ~20 sim steps would have left alive
    if (sparks.length > 60) sparks.splice(0, sparks.length - 60);
    for (const sp of sparks) sp.life -= 1 / 60;
    for (let k = sparks.length - 1; k >= 0; k--) if (sparks[k].life <= 0) sparks.splice(k, 1);
  }
}

boot().catch((err) => {
  const el = document.getElementById("loading");
  el.innerHTML = "<p style='color:#ff7a9a'>FAILED TO LOAD pong.wasm<br><small>" + String(err) + "</small></p>";
  console.error(err);
});
