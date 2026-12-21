// Regression test for guest multiplayer audio.
// Run with: node tests/guest-audio.test.js
// Covers: event table / sha1 cache readiness, positional attenuation from Sound.listener,
// and the Sound.listener update on the NetClient / local-room guest tick path.
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const AUDIO_SRC = fs.readFileSync(path.join(ROOT, 'src/js/audio.js'), 'utf8');
const GAME_SRC = fs.readFileSync(process.env.VOXEL_GAME_SRC || path.join(ROOT, 'src/js/game.js'), 'utf8');

function makeAudioContext(withPack = true) {
  const events = {
    'ui.button.click': [{ name: 'ui/button/click1', weight: 1 }],
    'block.stone.step': [{ name: 'step/stone1', weight: 1 }],
  };
  const bytes = Uint8Array.from([1, 2, 3, 4]).buffer;
  const buf = {
    length: 100,
    numberOfChannels: 1,
    duration: 0.01,
    sampleRate: 44100,
    getChannelData: () => new Float32Array(100),
  };
  const started = [];
  const scripts = [];
  const fetched = [];

  class Gain {
    constructor() { this.gain = { value: 0 }; }
    connect() {}
  }
  class Source {
    constructor() { this.playbackRate = { value: 1 }; }
    start() { started.push(this.buffer); }
    connect() {}
  }
  class Ctx {
    constructor() {
      this.state = 'running';
      this.sampleRate = 44100;
      this.destination = {};
    }
    createGain() { return new Gain(); }
    createBuffer() { return buf; }
    createBufferSource() { return new Source(); }
    createStereoPanner() { return { pan: { value: 0 }, connect() {} }; }
    decodeAudioData(_ab, ok) { ok(buf); }
    resume() { return Promise.resolve(); }
    suspend() { return Promise.resolve(); }
  }

  const cache = {
    match: async () => null,
    put: async () => {},
  };
  const win = {
    AudioContext: Ctx,
  };
  if (withPack) win.SOUNDS = { events, files: null };
  const sandbox = {
    console: { warn() {}, log() {}, error() {} },
    window: win,
    location: { protocol: 'http:' },
    navigator: {},
    performance: { now: () => 0 },
    self: { caches: { open: async () => cache } },
    caches: { open: async () => cache },
    fetch: async url => {
      fetched.push(String(url));
      if (String(url).startsWith('sounds/sfx/')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'audio/mp4' },
          clone() { return this; },
          arrayBuffer: async () => bytes,
        };
      }
      throw new Error('unexpected network fetch: ' + url);
    },
    atob: s => Buffer.from(s, 'base64').toString('binary'),
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    clamp: (v, a, b) => Math.max(a, Math.min(b, v)),
    document: {
      head: { appendChild: el => scripts.push(el.src) },
      createElement: tag => ({
        tag,
        src: '',
        style: {},
        setAttribute() {},
        play: () => Promise.resolve(),
      }),
      addEventListener() {},
    },
  };
  sandbox.globalThis = sandbox;
  // In a browser `window === globalThis`; audio.js reads both window.SOUNDS and bare SOUNDS.
  if (withPack) sandbox.SOUNDS = win.SOUNDS;
  vm.createContext(sandbox);
  vm.runInContext(AUDIO_SRC + '\n;globalThis.__Sound = Sound;', sandbox);
  return { Sound: sandbox.__Sound, started, scripts, fetched };
}

// Pull the real Game.tick body out of the source so the test exercises the shipped code.
function gameTickSource() {
  const head = '\n  tick() {';
  const start = GAME_SRC.indexOf(head);
  assert.notStrictEqual(start, -1, 'Game.tick not found');
  const marker = '\n  // Chunks next to the player';
  const end = GAME_SRC.indexOf(marker, start);
  assert.notStrictEqual(end, -1, 'Game.tick end marker not found');
  const close = GAME_SRC.lastIndexOf('\n  }', end);
  return GAME_SRC.slice(start + head.length, close);
}

function runGameTick(Sound) {
  const player = {
    pos: [321, 64, -77],
    eye: () => 1.6,
    yaw: 0.25,
    inv: { slots: [] },
    prev: [],
    loadedHere: () => true,
    savePrev() {},
    tick() {},
    respawnGround: false,
  };
  const game = {
    world: { time: 0 },
    state: 'play',
    ui: { screen: null },
    tickCount: 0,
    frameA: 0,
    tickFov() {},
    tickSleep: () => false,
    worldTime: 0,
    net: null,
    timeRate: null,
    player,
    dim: 'overworld',
    weatherTimer: 999,
    weather: 0,
    readInput: () => ({}),
    tickPlayerBody() {},
    recheckBarrels() {},
    handleInteraction() {},
    p2pGuest: { tick() {} },
    guard: (_name, fn) => fn(),
    respawnSettle() {},
  };
  // eslint-disable-next-line no-new-func
  const tick = new Function('Sound', 'Stats', 'knownStack', 'clamp', gameTickSource());
  tick.call(game, Sound, { add() {} }, s => s, (v, a, b) => Math.max(a, Math.min(b, v)));
  return player;
}

(async () => {
  const { Sound, started, scripts, fetched } = makeAudioContext();
  Sound.loadPack();
  Sound.init();
  assert.strictEqual(Sound.packReady, true, 'event table must be attached');
  for (let i = 0; i < 20 && Sound.buffers.size < 2; i++) await new Promise(res => setImmediate(res));
  assert.ok(Sound.buffers.size >= 2, 'sounds must decode from the on-demand URL fetch');
  assert.ok(fetched.some(u => /^sounds\/sfx\/.+\.m4a$/.test(u)),
    'sounds are fetched on demand from sounds/sfx/<name>.m4a');

  Sound.listener = { x: 0, y: 1.6, z: 0, yaw: 0 };
  started.length = 0;
  assert.strictEqual(Sound.ev('block.stone.step', [1, 1, 1]), true);
  assert.strictEqual(started.length, 1, 'nearby positional sound must play');

  // The broken guest case: listener is still at (0,0,0) while the player is far away.
  Sound.listener = { x: 0, y: 1.6, z: 0, yaw: 0 };
  started.length = 0;
  Sound.ev('block.stone.step', [501, 1, 501]);
  assert.strictEqual(started.length, 0, 'far positional sound must be attenuated');

  started.length = 0;
  Sound.ev('ui.button.click', null);
  assert.strictEqual(started.length, 1, 'UI sound must not depend on player position');

  // The bug: p2p guest / NetClient ticks return before the old listener assignment at
  // the end of Game.tick, leaving listener at (0,0,0) for the whole session.
  const player = runGameTick(Sound);
  assert.deepStrictEqual(Sound.listener, {
    x: player.pos[0],
    y: player.pos[1] + 1.6,
    z: player.pos[2],
    yaw: player.yaw,
  }, 'guest tick must update the audio listener before its early return');

  started.length = 0;
  Sound.ev('block.stone.step', [player.pos[0] + 1, player.pos[1], player.pos[2]]);
  assert.strictEqual(started.length, 1, 'guest footsteps / block sounds must play at the player');

  // Repeated loadPack from room init must not append a second event-table script.
  const second = makeAudioContext(false);
  second.Sound.loadPack();
  second.Sound.loadPack();
  assert.strictEqual(second.scripts.filter(s => /sound_events\.js|sounds\.js/.test(s)).length, 1);

  console.log('guest-audio: all checks passed');
})().catch(e => {
  console.error(e);
  process.exitCode = 1;
});
