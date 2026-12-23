/* Outline-font text layout for the text tool.
   Hershey fonts (hershey.js) are single-line strokes; real fonts
   (bundled TeX Gyre Adventor, system fonts via the Local Font Access
   API, or an uploaded .ttf/.otf/.woff) are outlines parsed by the
   vendored opentype.js. This module turns a parsed opentype Font plus
   a string into polylines in millimetres: glyph outlines flattened to
   line segments, laid out left to right with kerning, cap height equal
   to the requested size, ink bounding box top-left at (0, 0) — the same
   convention textStrokes uses for Hershey fonts, so placement, hover
   preview and select-tool handling are shared. */
(function () {
  // Flatten opentype path commands (M/L/C/Q/Z, coordinates already in
  // mm) into polylines. Curves subdivide by control-polygon length so
  // segments stay under ~0.25mm — finer than the pen can show — without
  // exploding point counts on large text. Closed contours repeat their
  // first point at the end so the outline plots as a complete loop.
  function flattenCommands(commands) {
    const polylines = [];
    let current = null, cx = 0, cy = 0;
    const subdivisions = (points) => {
      let length = 0;
      for (let i = 1; i < points.length; i++) {
        length += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
      }
      return Math.min(64, Math.max(2, Math.ceil(length / 0.25)));
    };
    const close = () => {
      if (current && current.length > 1) {
        const first = current[0], last = current[current.length - 1];
        if (Math.hypot(first[0] - last[0], first[1] - last[1]) > 1e-9) current.push([...first]);
        polylines.push(current);
      }
      current = null;
    };
    for (const command of commands) {
      if (command.type === "M") {
        close();
        current = [[command.x, command.y]];
        cx = command.x; cy = command.y;
      } else if (command.type === "L") {
        if (!current) current = [[cx, cy]];
        current.push([command.x, command.y]);
        cx = command.x; cy = command.y;
      } else if (command.type === "Q") {
        if (!current) continue;
        const n = subdivisions([[cx, cy], [command.x1, command.y1], [command.x, command.y]]);
        for (let k = 1; k <= n; k++) {
          const t = k / n, u = 1 - t;
          current.push([
            u * u * cx + 2 * u * t * command.x1 + t * t * command.x,
            u * u * cy + 2 * u * t * command.y1 + t * t * command.y,
          ]);
        }
        cx = command.x; cy = command.y;
      } else if (command.type === "C") {
        if (!current) continue;
        const n = subdivisions([[cx, cy], [command.x1, command.y1], [command.x2, command.y2], [command.x, command.y]]);
        for (let k = 1; k <= n; k++) {
          const t = k / n, u = 1 - t;
          current.push([
            u * u * u * cx + 3 * u * u * t * command.x1 + 3 * u * t * t * command.x2 + t * t * t * command.x,
            u * u * u * cy + 3 * u * u * t * command.y1 + 3 * u * t * t * command.y2 + t * t * t * command.y,
          ]);
        }
        cx = command.x; cy = command.y;
      } else if (command.type === "Z") {
        close();
      }
    }
    close();
    return polylines;
  }

  // Lay out `text` in `font` (a parsed opentype Font) at cap height
  // `sizeMm`. Returns polylines in mm with the ink top-left at (0, 0),
  // or [] when nothing has ink. Characters the font lacks fall back to
  // its '?' glyph, matching the Hershey path.
  function outlineText(font, text, sizeMm) {
    if (!font || !text) return [];
    const capHeight = (font.tables && font.tables.os2 && font.tables.os2.sCapHeight) ||
      Math.round(font.unitsPerEm * 0.7);
    if (!(capHeight > 0)) return [];
    const mmPerUnit = sizeMm / capHeight;
    const emSizeMm = mmPerUnit * font.unitsPerEm;
    const polylines = [];
    let cursorMm = 0, previousGlyph = null;
    for (const ch of text) {
      let glyph = font.charToGlyph(ch);
      if (glyph && glyph.index === 0 && ch !== " ") {
        const fallback = font.charToGlyph("?");
        if (fallback && fallback.index !== 0) glyph = fallback;
      }
      if (!glyph) continue;
      if (previousGlyph && font.getKerningValue) {
        cursorMm += font.getKerningValue(previousGlyph, glyph) * mmPerUnit;
      }
      if (glyph.index !== 0) {
        const commands = glyph.getPath(0, 0, emSizeMm).commands;
        for (const line of flattenCommands(commands)) {
          polylines.push(line.map(([x, y]) => [x + cursorMm, y]));
        }
      }
      cursorMm += (glyph.advanceWidth || 0) * mmPerUnit;
      previousGlyph = glyph;
    }
    if (!polylines.length) return [];
    let minX = Infinity, minY = Infinity;
    for (const line of polylines) for (const [x, y] of line) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
    }
    return polylines.map((line) => line.map(([x, y]) => [x - minX, y - minY]));
  }

  const api = { flattenCommands, outlineText };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else window.PlotterTextFonts = api;
})();
