// Regression test: poplar_planks must work in every recipe that accepts "any planks".
// Run with: node tests/poplar-planks-recipes.test.js
//
// The vanilla tool/weapon recipes in this game use the #wooden_tool_materials tag
// (NOT #planks). The 26.3 poplar patch added poplar_planks to #planks but originally
// forgot #wooden_tool_materials, so sticks worked but wooden tools/weapons/shield did not.
//
// This test loads the real recipedata.js / itemdata.js and the real crafting functions
// (itemIds / loadRecipes / matchRecipe) out of blocks.js, then crafts with poplar planks
// and with an old plank (oak) to prove both work and that no id collision regressed.
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const RECIPE_SRC = fs.readFileSync(path.join(ROOT, 'src/js/recipedata.js'), 'utf8');
const ITEM_SRC = fs.readFileSync(path.join(ROOT, 'src/js/itemdata.js'), 'utf8');
const BLOCKS_SRC = fs.readFileSync(path.join(ROOT, 'src/js/blocks.js'), 'utf8');

function slice(src, startMark, endMark, what) {
  const a = src.indexOf(startMark);
  assert.notStrictEqual(a, -1, what + ' start marker not found');
  const b = src.indexOf(endMark, a);
  assert.notStrictEqual(b, -1, what + ' end marker not found');
  return src.slice(a, b);
}

const matchRecipeSrc = slice(BLOCKS_SRC, 'function matchRecipe(grid, w) {', '\nconst SMELTING = {};', 'matchRecipe');
const itemIdsSrc = slice(BLOCKS_SRC, 'function itemIds(v) {', '\n(function loadRecipes() {', 'itemIds');
const loadRecipesSrc = slice(
  BLOCKS_SRC,
  '(function loadRecipes() {',
  '\n// furnaces of each kind',
  'loadRecipes'
);

const sandbox = {
  console,
  self: {},
  Set,
  Object,
  Array,
  Math,
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

// Real data files: itemdata.js defines self.ITEM_DATA, recipedata.js defines self.RECIPE_DATA
// (including the poplar tag patch at the end of that file).
vm.runInContext(ITEM_SRC, sandbox, { filename: 'itemdata.js' });
vm.runInContext(RECIPE_SRC, sandbox, { filename: 'recipedata.js' });

// Mirror blocks.js item registration closely enough for tag -> id resolution:
// explicit ids first, then auto ids from 256 for items without one.
vm.runInContext(
  [
    'var RECIPE_DATA = self.RECIPE_DATA;',
    'var ITEM_DATA = self.ITEM_DATA;',
    'var RECIPES = [];',
    'var SMELTING = {};',
    'var COOKING = { smelting: SMELTING, blasting: {}, smoking: {}, campfire_cooking: {} };',
    'var STONECUTTING = {};',
    'var SMITHING = [];',
    'var ITEMS = [];',
    'var ITEM_KEY = {};',
    'var ITEM_ID_OF = {};',
    'for (var d of self.ITEM_DATA || []) if (d.id !== undefined) ITEM_ID_OF[d.key] = d.id;',
    'var nextItem = 256;',
    'for (var d of self.ITEM_DATA || []) {',
    '  var id = ITEM_ID_OF[d.key] !== undefined ? ITEM_ID_OF[d.key] : nextItem++;',
    '  if (!ITEMS[id]) ITEMS[id] = Object.assign({}, d, { id: id });',
    '  ITEM_KEY[d.key] = id;',
    '}',
    'var ITEM_BY_ID = {};',
    'for (const k in ITEM_KEY) ITEM_BY_ID[ITEM_KEY[k]] = k;',
  ].join('\n'),
  sandbox
);

// Real crafting functions, then run the real recipe loader.
vm.runInContext(
  matchRecipeSrc + '\n' + itemIdsSrc + '\n' + loadRecipesSrc,
  sandbox,
  { filename: 'blocks.js (crafting functions)' }
);

function idOf(key) {
  const id = sandbox.ITEM_KEY[key];
  assert.notStrictEqual(id, undefined, 'no item id for ' + key);
  return id;
}

// Craft a shaped grid (array of item keys|null, w columns) through the real matchRecipe.
function craft(keys, w) {
  const grid = keys.map(k => (k ? { id: idOf(k) } : null));
  const r = sandbox.matchRecipe(grid, w);
  return r ? { key: sandbox.ITEM_BY_ID[r.result], count: r.count } : null;
}

const P = 'poplar_planks';
const O = 'oak_planks';
const S = 'stick';
const I = 'iron_ingot';
const N = null;

// Every recipe that should accept any plank: (name, grid, width, expected result key)
const CASES = [
  ['stick', [P, P], 1, 'stick'],
  ['wooden_sword', [P, P, S], 1, 'wooden_sword'],
  ['wooden_pickaxe', [P, P, P, N, S, N, N, S, N], 3, 'wooden_pickaxe'],
  ['wooden_axe', [P, P, P, S, N, S], 2, 'wooden_axe'],
  ['wooden_shovel', [P, S, S], 1, 'wooden_shovel'],
  ['wooden_hoe', [P, P, N, S, N, S], 2, 'wooden_hoe'],
  ['wooden_spear', [N, N, P, N, S, N, S, N, N], 3, 'wooden_spear'],
  ['shield', [P, I, P, P, P, P, N, P, N], 3, 'shield'],
];

// 1) poplar_planks is in BOTH generic plank tags.
assert.ok(
  sandbox.self.RECIPE_DATA.tags.planks.includes(P),
  'poplar_planks must be in #planks (sticks, beds, smithing table ...)'
);
assert.ok(
  sandbox.self.RECIPE_DATA.tags.wooden_tool_materials.includes(P),
  'poplar_planks must be in #wooden_tool_materials (wooden tools, weapons, shield)'
);

// 2) Real crafting with poplar_planks.
for (const [name, grid, w, expected] of CASES) {
  const got = craft(grid, w);
  assert.deepStrictEqual(got && got.key, expected, 'poplar_planks -> ' + name + ' failed: ' + JSON.stringify(got));
}

// 3) Old planks still work (no regression).
for (const [name, grid, w, expected] of CASES) {
  const oakGrid = grid.map(k => (k === P ? O : k));
  const got = craft(oakGrid, w);
  assert.deepStrictEqual(got && got.key, expected, 'oak_planks -> ' + name + ' failed: ' + JSON.stringify(got));
}

// 4) No item-id collision: poplar_planks / poplar_door must not share the id of
// stick or any other item (the hotfix3 regression).
const ids = [P, 'poplar_door', S, 'wooden_sword', 'wooden_pickaxe', 'wooden_axe',
  'wooden_shovel', 'wooden_hoe', 'wooden_spear', 'shield'].map(idOf);
assert.strictEqual(new Set(ids).size, ids.length, 'poplar item id collided with another item id: ' + ids.join(','));

console.log('poplar plank recipes: ' + CASES.length + ' poplar + ' + CASES.length + ' oak crafts OK; tags OK; ids unique');
