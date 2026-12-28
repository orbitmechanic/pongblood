# PONG: ABYSSAL RALLY

An underwater roguelike Pong written in **Blood** — the systems language from
Anomaly (the OpenCode team) — compiled to freestanding `wasm32` and played in
the browser.

The whole game simulation (physics, weather, upgrades, the adaptive rival,
scoring, run structure) is Blood. `docs/game.js` only reads the flat `f32`
state array the wasm exposes and draws it with Canvas 2D.

## Play

**Live:** https://orbitmechanic.github.io/pongblood/

## What it does

- **Underwater arena** — 1280×720, depth-cued, sediment, light shafts, fish.
- **Tropical water** — a sandy bed under a turquoise surface, with a shore
  break rolling toward the beach and knee-high crests that shove the ball off
  its line (see `src/waves.blood`).
- **Surf and spray** — the paddles plough a wake and throw droplets as they
  move; a paddle hit, wall bounce or ball wake emits a ripple source the GPU
  shader evaluates as an expanding, decaying ring.
- **Weather** — five systems roll in and out every 9–20 s: acid rain,
  thunderstorm, riptide, abyssal fog, maelstrom. They push the ball and your
  paddle around unless you've bought the upgrades that resist them.
- **Sea life** — fish and manta rays drift across the arena, drawn under the
  surface.
- **Roguelike run** — 3 lives, gain depth on every point you take, then pick
  1 of 3 mutations from a pool of 10.
- **Upgrades** — Fin Drive, Tide Stretch, Lead Core, Sea Anchor, Ward Shell,
  Surge Coil, Tide Call, Harpoon Line, Vortex Spin, Pearl Bonus.
- **Adaptive rival** — `ai_skill` starts at 0.45 and drifts every point: up
  when you win the point (faster reactions, smaller aim error, faster paddle),
  down when you lose one. The HUD shows the live skill bar and its label
  (LULLED → PATIENT → HUNTING → RELENTLESS → APEX).
- **Anime art** — gutters, glow, kanji subtitles, scanline overlay, title-slam.

## Build

Requires the Blood toolchain (`https://blood-lang.org/install.sh`), Clang 16+
and `wasm-ld` (LLD 23).

```sh
export PATH="$HOME/.blood/bin:$PATH"
cd src
blood check
blood test
blood build pong.main --emit cdylib --target wasm32-unknown-unknown -o ../docs/pong.wasm
```

## Run locally

```sh
cd docs
python3 -m http.server 8000
# open http://localhost:8000
```

## Files

```
src/            the Blood simulation
  layout.blood    arena constants + the flat state slot map
  util.blood      clamp, xorshift rng packed into an f32 slot
  weather.blood   weather roll + per-body forces
  waves.blood     the shore-break wave train (height, slope, force)
  ripples.blood   ripple source ring buffer (x, y, birth, strength, nx, ny)
  upgrades.blood  the 10 mutations and the stats they drive
  ai.blood        the adaptive rival (prediction, aim error, skill drift)
  game.blood      the tick loop: phases, paddle/ball physics, scoring
  main.blood      @export shims (pg_init, pg_tick, string getters)
  tests.blood     blood test assertions
docs/            the browser host
  game.js         Canvas 2D renderer reading the wasm state
  index.html, style.css
  pong.wasm       the compiled Blood module
```
