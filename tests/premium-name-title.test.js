// Regression test for the verified-account player name title.
// Run with: node tests/premium-name-title.test.js
// Covers: account identity (premium Microsoft role only, exact name), and that the shared
// cosmetics name path (nameplates, chat, room list) applies the gold title consistently.
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const ACCOUNT_SRC = fs.readFileSync(path.join(ROOT, 'src/js/account.js'), 'utf8');
const COS_SRC = fs.readFileSync(path.join(ROOT, 'src/js/cosmetics.js'), 'utf8');
const MARK = '\uE000';

function makeCtx() {
  class MenuScreen {}
  class NameScreen {}
  class FormScreen {}
  const draws = [];
  const Font = {
    img: null, atlas: null, index: new Map(), adv: new Array(4096).fill(18),
    cache: new Map(), emo: null, emoImg: null, noEmo: false,
    cell: 16, cols: 16,
    init() {},
    charW(c) {
      if (c === '\uFE0F' || c === '\u200D' || c === '\uFE0E') return 0;
      const i = this.index.get(c);
      return i !== undefined ? this.adv[i] / 2 : c.charCodeAt(0) < 128 ? 6 : 9;
    },
    width(str) {
      let w = 0;
      for (const c of String(str)) w += this.charW(c);
      return w;
    },
    render(str, color) {
      draws.push({ str: String(str), color });
      return { width: Math.max(1, Math.ceil(this.width(str) * 2) + 2), height: 16 };
    },
    drawRaw(ctx, str, x, y, color) {
      this.render(str, color);
      return x + this.width(str);
    },
    draw(ctx, str, x, y, color) {
      return this.drawRaw(ctx, str, x, y, color);
    },
    center() {},
  };
  const canvas = () => ({
    width: 0, height: 0,
    getContext: () => ({ imageSmoothingEnabled: false, drawImage() {} }),
  });
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    TextEncoder, TextDecoder, btoa, atob, Blob, performance,
    crypto: require('crypto').webcrypto,
    fetch: async () => { throw new Error('unexpected network'); },
    location: { href: 'http://localhost/', protocol: 'http:' },
    navigator: { userAgent: 'node' },
    document: { createElement: canvas, addEventListener() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    Image: class {},
    MenuScreen, NameScreen, FormScreen,
    Font, FONT_MC: { cell: 16, cols: 16 },
    Skins: { preview: () => null },
    Capes: {}, UI: {}, game: null, Game: class {},
    playerName: s => s,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.addEventListener = () => {};
  vm.createContext(sandbox);
  vm.runInContext(ACCOUNT_SRC + '\n;globalThis.Account = Account;', sandbox);
  vm.runInContext(COS_SRC + '\n;globalThis.Cosmetics = Cosmetics;', sandbox);
  return { sandbox, Font, draws };
}

function setRole(ctx, role) {
  vm.runInContext('Account.roles = ' + JSON.stringify(role ? [role] : []) +
    '; Account.currentId = ' + JSON.stringify(role ? role.id : null) + ';', ctx);
}
const premium = name => ({ id: 'r1', provider: 'microsoft', name, uuid: 'a'.repeat(32) });
const skin = name => ({ id: 'r2', provider: 'littleskin', name, uuid: 'b'.repeat(32) });
const offline = name => ({ id: 'r3', provider: 'offline', name, uuid: 'c'.repeat(32) });

const { sandbox, Font, draws } = makeCtx();
const Cosmetics = sandbox.Cosmetics;
const game = {
  player: { type: 'player', name: 'llllce' },
  entities: [],
  net: { name: 'llllce', looks: new Map() },
  settings: { cosShow: 'all' },
};

// --- identity: only a premium Microsoft role named exactly lllce ---
setRole(sandbox, premium('llllce'));
assert.strictEqual(vm.runInContext('Account.isPremiumNamed("llllce")', sandbox), true);
assert.strictEqual(vm.runInContext('Account.isPremiumNamed("llllce ")', sandbox), false);
assert.strictEqual(vm.runInContext('Account.isPremiumNamed("Llllce")', sandbox), false);
setRole(sandbox, skin('llllce'));
assert.strictEqual(vm.runInContext('Account.isPremiumNamed("llllce")', sandbox), false);
setRole(sandbox, offline('llllce'));
assert.strictEqual(vm.runInContext('Account.isPremiumNamed("llllce")', sandbox), false);
setRole(sandbox, premium('other'));
assert.strictEqual(vm.runInContext('Account.isPremiumNamed("llllce")', sandbox), false);
setRole(sandbox, null);
assert.strictEqual(vm.runInContext('Account.isPremiumNamed("llllce")', sandbox), false);

// --- name display: chat / room list path (preName) and nameplate path (tagName) ---
sandbox.game = game;
setRole(sandbox, premium('llllce'));
assert.strictEqual(Cosmetics.preName(game, 'llllce'), MARK + 'llllce', 'chat / room list must carry the title');
assert.strictEqual(Cosmetics.tagName(game, game.player, 'llllce'), MARK + 'llllce', 'nameplate must carry the title');
assert.strictEqual(Cosmetics.preName(game, 'someone'), 'someone', 'other names must not carry the title');
setRole(sandbox, skin('llllce'));
assert.strictEqual(Cosmetics.preName(game, 'llllce'), 'llllce', 'LittleSkin names must not carry the title');
assert.strictEqual(Cosmetics.tagName(game, game.player, 'llllce'), 'llllce');
setRole(sandbox, offline('llllce'));
assert.strictEqual(Cosmetics.preName(game, 'llllce'), 'llllce', 'offline names must not carry the title');
setRole(sandbox, premium('other'));
assert.strictEqual(Cosmetics.preName(game, 'llllce'), 'llllce');

// --- rendering: gold title is painted as text, and the marker occupies its real width ---
setRole(sandbox, premium('llllce'));
assert.strictEqual(Font.width(MARK), Font.width('[开发者]'), 'marker width must match the painted title');
assert.strictEqual(Font.width(MARK + 'llllce'), Font.width('[开发者]llllce'));
draws.length = 0;
Font.render(MARK + 'llllce', '#FFFFFF');
assert.ok(draws.some(d => d.str === '[开发者]' && d.color === '#FFD83D'),
  'title must be drawn in gold, independent of the base text colour');

console.log('premium-name-title: all checks passed');
