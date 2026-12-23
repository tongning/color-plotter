const test = require('node:test');
const assert = require('node:assert/strict');
const { flattenCommands, outlineText } = require('../text-fonts.js');

test('flattenCommands closes contours and subdivides curves', () => {
  const lines = flattenCommands([
    { type: 'M', x: 0, y: 0 }, { type: 'L', x: 10, y: 0 },
    { type: 'Q', x1: 10, y1: 10, x: 0, y: 10 }, { type: 'Z' },
    { type: 'M', x: 20, y: 20 }, { type: 'C', x1: 30, y1: 20, x2: 30, y2: 30, x: 20, y: 30 },
  ]);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0][0], lines[0].at(-1), 'closed contour repeats its first point');
  assert.ok(lines[0].length > 4, 'quadratic curve was subdivided');
  assert.ok(lines[1].length > 4, 'cubic curve was subdivided');
});

// A fake opentype Font: unitsPerEm 1000, cap height 700, 'H' is a
// 500x700 box outline, '?' a smaller box, space advance only.
function fakeFont() {
  const box = (w, h) => [
    { type: 'M', x: 0, y: 0 }, { type: 'L', x: w, y: 0 },
    { type: 'L', x: w, y: -h }, { type: 'L', x: 0, y: -h }, { type: 'Z' },
  ];
  const glyphs = {
    H: { index: 1, advanceWidth: 600, commands: box(0.5, 0.7) },
    '?': { index: 2, advanceWidth: 500, commands: box(0.4, 0.7) },
    ' ': { index: 3, advanceWidth: 300, commands: [] },
  };
  return {
    unitsPerEm: 1000,
    tables: { os2: { sCapHeight: 700 } },
    charToGlyph(ch) {
      const glyph = glyphs[ch] || { index: 0, advanceWidth: 500, commands: [] };
      // getPath receives the em size in mm; scale the unit-box commands.
      return { ...glyph, getPath: (x, y, size) => ({
        commands: glyph.commands.map((c) => ({
          ...c,
          x: c.x === undefined ? undefined : c.x * size,
          y: c.y === undefined ? undefined : c.y * size,
        })),
      }) };
    },
    getKerningValue: () => -100,
  };
}

test('outlineText scales cap height to size and lays out advances with kerning', () => {
  const lines = outlineText(fakeFont(), 'HH', 10);
  assert.equal(lines.length, 2);
  const xs = lines.flat().map(([x]) => x), ys = lines.flat().map(([, y]) => y);
  assert.ok(Math.abs(Math.max(...ys) - 10) < 1e-9, 'cap height is the requested size');
  assert.equal(Math.min(...xs), 0);
  assert.equal(Math.min(...ys), 0);
  // Second H starts at advance 600 + kern -100 = 500 units = 500/70 mm.
  const secondMinX = Math.min(...lines[1].map(([x]) => x));
  assert.ok(Math.abs(secondMinX - 500 / 70) < 1e-9);
});

test('outlineText falls back to ? for missing glyphs and skips space ink', () => {
  const lines = outlineText(fakeFont(), 'H H€', 10);
  assert.equal(lines.length, 3, 'space adds no ink, missing glyph becomes ?');
  assert.deepEqual(outlineText(fakeFont(), '   ', 10), []);
  assert.deepEqual(outlineText(null, 'H', 10), []);
});
