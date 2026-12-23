/* Color Plotter browser application. */

// Servo angles for pen down/up. The dwell after each move is configurable
// (admin panel, "Servo delay", stored in localStorage); 25ms is the default.
// A 0ms delay omits the dwell entirely.
const PEN_DOWN_SERVO = "M280 P0 S168";
const PEN_UP_SERVO = "M280 P0 S150";
const DEFAULT_SERVO_DELAY_MS = 25;
function servoDelayMs() {
  return safeNumber($("#servoDelay").value, DEFAULT_SERVO_DELAY_MS, 0);
}

// How thick strokes look on the preview canvas, in CSS pixels. Preview
// only — the pen itself is 1.6mm wide and the G-code is unaffected.
// (Admin panel, "Pen preview thickness", stored in localStorage.)
const DEFAULT_PREVIEW_STROKE_WIDTH_PX = 1.35;
function previewStrokeWidthPx() {
  return safeNumber($("#previewStrokeWidth").value, DEFAULT_PREVIEW_STROKE_WIDTH_PX, 0.5);
}

// The pen is 1.6mm wide, so a link shorter than this hides under the pen's
// own width at the joints. Consecutive same-marker strokes closer than
// this stay connected instead of lifting, travelling, and lowering.
// 2.0mm was tried and backed out: links that long show as stray lines.
// 0.75mm connects only strokes that genuinely touch; measured hatch gaps
// (median 1.85mm) mostly lift, which is the price of invisible links.
const CONNECT_MAX_MM = 0.75;

// True when the pen can stay down between two strokes: it is already down,
// and the next stroke starts within CONNECT_MAX_MM of where the pen is.
// The caller also requires the same tool and no shared split id: a tool
// change always lifts, and pieces cut from one line share a split id
// whose gap is occluded, off the bed, or erased.
function canConnect(penIsDown, penPosition, nextStart) {
  return penIsDown && !!penPosition && distance(penPosition, nextStart) <= CONNECT_MAX_MM;
}

// A split id marks pieces cut from one line by clipping or erasing: the
// gap between them is occluded, off the bed, or erased, so the pen must
// lift instead of drawing a link across it. Pieces share the id of the
// cut that separated them; the prefix keeps each cutter's ids distinct
// from the import's "hlr-" ids.
let splitSeq = 0;
function tagSplitPieces(pieces, prefix) {
  if (pieces.length < 2) return pieces;
  const id = `${prefix}-${++splitSeq}`;
  for (const piece of pieces) {
    if (!piece.splitIds) piece.splitIds = [];
    piece.splitIds.push(id);
  }
  return pieces;
}
function sharesSplit(a, b) {
  return !!a && !!b && !!a.splitIds && !!b.splitIds && a.splitIds.some((id) => b.splitIds.includes(id));
}
const JOB_START = ["M280 P0 S150", "G4 P60", "G28 ; home axes with the pen lifted"];
// The end of the job is built in generateGcode (it needs the bed height for
// the park move), not a constant: drop the tool, park top-left quickly, then
// disable the motors. No homing at the end — the start of the job already
// homed, and parking is faster than re-homing.

const MARKER_PALETTE_KEY = "colorPlotter.markerPalette.v2";
// Legacy key from the earlier single-pen plotter app, which shared this
// prefix. localStorage is per-origin, so both apps read the same keys
// when served from the same host/port or the same GitHub Pages user site.
// Only the palette migrates: it is color-plotter-only (the earlier app
// has no palette), so carrying it over cannot import its state. Settings,
// drawings, and selfie keys deliberately do NOT migrate — they start fresh
// under the new prefix.
const LEGACY_MARKER_PALETTE_KEY = "smallPlotter.markerPalette.v2";
let markerPalette = PlotterColor.DEFAULT_PALETTE.slice();
try {
  let saved = JSON.parse(localStorage.getItem(MARKER_PALETTE_KEY));
  if (!Array.isArray(saved) || saved.length !== 8 || !saved.every(PlotterColor.isColor)) {
    const legacy = JSON.parse(localStorage.getItem(LEGACY_MARKER_PALETTE_KEY));
    if (Array.isArray(legacy) && legacy.length === 8 && legacy.every(PlotterColor.isColor)) {
      saved = legacy;
      try { localStorage.setItem(MARKER_PALETTE_KEY, JSON.stringify(saved)); } catch { /* private mode */ }
      try { localStorage.removeItem(LEGACY_MARKER_PALETTE_KEY); } catch { /* private mode */ }
    }
  }
  if (Array.isArray(saved) && saved.length === 8 && saved.every(PlotterColor.isColor)) markerPalette = saved;
} catch { /* use factory palette */ }
let activeMarker = 0;
const toolForStroke = (stroke) => PlotterColor.nearestTool(stroke.color || markerPalette[0], markerPalette);
const inkForStroke = (stroke) => markerPalette[toolForStroke(stroke)];
const SOURCE_SIZE = 480; // px; square raster used for selfie squiggling
const ERASER_RADIUS = 0.025; // normalized canvas radius (about 12px on a 480px canvas)
const DEFAULT_SQUIGGLE_LIMITS = { lines: 60, amp: 3 };
const SELFIE_SQUIGGLE_LIMITS = { lines: 45, amp: 1.5 };
const FILL_RASTER = 480; // px; offscreen raster the fill tool flood-fills
const FILL_SPACING = 2.5; // px between hatch lines on that raster (~0.7mm on the default bed; the scanline step is round(spacing * sqrt(2)), so 2.5 is the smallest increase over 2 that changes anything)
const FILL_EDGE_GAP = -0.5; // px along a hatch line between its endpoint and the shape edge: negative extends past the edge, into the outline (Cura-style skin overlap, ~20% of the spacing)
const FILL_CONNECT_MAX = 4 * FILL_SPACING; // px along the boundary a hatch connector may run before the pen lifts instead (Cura-style: short wall-hugging links only)
const PLOT_FILENAME = "color-plotter.gcode";
const SAVED_DRAWINGS_KEY = "colorPlotter.savedDrawings.v1";
const APP_SETTINGS_KEY = "colorPlotter.settings.v1";
const PERSISTED_SETTING_IDS = [
  "duetEndpoint", "workWidth", "workHeight", "drawFeed", "travelFeed",
  "servoDelay", "previewStrokeWidth", "startAfterUpload", "gallerySort",
];

const state = {
  strokes: [],
  activeStroke: null,
  textPreview: null, // ghost text strokes under the cursor (text tool)
  textPreviewPoint: null, // last hover point, so edits refresh the preview
  undoStack: [],
  redoStack: [],
  canvasWidth: 0,
  canvasHeight: 0,
  sourceImage: null, // ImageData driving the squiggle sliders
  previewGcode: "",
  toastTimer: null,
  sendInProgress: false,
  drawingTool: "pencil",
  shapeStart: null,
  eraserStartStrokes: null,
  eraserLastPoint: null,
  eraserChanged: false,
  galleryDrawing: null,
  galleryCopyDirty: false,
  premadeSource: null,
  selection: [], // strokes currently selected with the select tool
  selectDrag: null, // in-progress move/resize drag, or null
  groupFrames: {}, // per-group selection-box frame {angle, cxMm, cyMm, wMm, hMm}, so the box stays rotated with the group, PowerPoint-style. A group with no frame is unrotated and its box is its axis-aligned bounds.
  importSeq: 0, // counts imports, for unique group ids
  galleryDrawings: [],
  galleryDeleteMode: false,
  adminUnlocked: false,
  selfieSize: "3:4",
  selfieOriginal: null, // last capture as taken
  selfieRemoved: null, // background-removed copy of it, computed on demand
  selfieRemovalPromise: null, // in-flight/cached removal for the current capture
};

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => Array.from(document.querySelectorAll(selector));
const canvas = $("#drawCanvas");
const ctx = canvas.getContext("2d");
const plottingBed = $("#plottingBed");
const drawButton = $("#drawButton");
const undoButton = $("#undoButton");
const redoButton = $("#redoButton");
const clearButton = $("#clearButton");
const adminButton = $("#adminButton");
const adminPanel = $("#adminPanel");
const gcodeButton = $("#gcodeButton");
const downloadButton = $("#downloadButton");
const gcodePanel = $("#gcodePanel");
const squigglePanel = $("#squigglePanel");
const cameraVideo = $("#cameraVideo");
const snapButton = $("#snapButton");
const saveDrawingButton = $("#saveDrawingButton");
const toast = $("#toast");

function restoreAppSettings() {
  let stored;
  try { stored = JSON.parse(localStorage.getItem(APP_SETTINGS_KEY)); } catch { return; }
  if (!stored || typeof stored !== "object") return;
  for (const id of PERSISTED_SETTING_IDS) {
    const input = document.getElementById(id);
    if (!input || !(id in stored)) continue;
    if (input.type === "checkbox") input.checked = Boolean(stored[id]);
    else input.value = String(stored[id]);
  }
  // The stored settings are never rewritten here: what the user saved
  // is what loads. The orientation is derived from the Width/Height,
  // not stored separately, so it can never disagree with the bed.
}

function saveAppSettings() {
  const settings = {};
  for (const id of PERSISTED_SETTING_IDS) {
    const input = document.getElementById(id);
    if (input) settings[id] = input.type === "checkbox" ? input.checked : input.value;
  }
  try { localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(settings)); }
  catch (error) { logLine("APP", `could not save settings: ${error.message || error}`); }
}

restoreAppSettings();
// Sync the servo-delay and preview-thickness labels with the restored
// values (the static HTML says 25 ms and 1.35 px).
$("#servoDelayValue").textContent = `${servoDelayMs()} ms`;
$("#previewStrokeWidthValue").textContent = `${previewStrokeWidthPx()} px`;

function safeNumber(value, fallback, minimum = 0) {
  const number = Number(value);
  return Number.isFinite(number) && number >= minimum ? number : fallback;
}

function dimensions() {
  return {
    width: safeNumber($("#workWidth").value, 118, 1),
    height: safeNumber($("#workHeight").value, 118, 1),
  };
}

// The orientation is derived from the bed dimensions, never stored
// separately: the shorter dimension is the width in portrait and the
// height in landscape. Deriving it means the buttons can never
// disagree with the bed — there is no separate setting to drift.
function bedOrientation() {
  const { width, height } = dimensions();
  return width > height ? "landscape" : "portrait";
}

// The physical bed the plotter draws on. The machine's bed is a fixed
// portrait rectangle; which of the two dimensions is shorter only
// decides how it is displayed, never the coordinates sent to the
// plotter. So the physical bed is always the portrait orientation of
// the Width/Height inputs. The G-code, the import fit, and all the
// geometry that works in millimetres use this, so toggling the view
// can never change the plotted coordinates.
function physicalBed() {
  const { width, height } = dimensions();
  return width <= height ? { width, height } : { width: height, height: width };
}

// The bed as drawn on screen: exactly the Width/Height inputs, so the
// canvas is portrait when the width is the shorter dimension and
// landscape when the height is.
function displayDimensions() {
  return dimensions();
}

// Normalized point (in the physical portrait frame) -> screen pixels on
// the canvas. Landscape view turns the paper 90° counter-clockwise, so
// a point (x, y) lands at (y, 1 - x) of the display bed. Counter-
// clockwise is the turn that undoes the old bed toggle's clockwise
// rotation of the drawing: a drawing the toggle turned to fit the
// portrait bed appears upright in landscape view. Turning it clockwise
// instead put that drawing upside down, which read as the Portrait and
// Landscape buttons being flipped the wrong way around.
function projectPoint(point) {
  if (bedOrientation() === "landscape") {
    return { x: point.y * state.canvasWidth, y: (1 - point.x) * state.canvasHeight };
  }
  return { x: point.x * state.canvasWidth, y: point.y * state.canvasHeight };
}

// Screen pixels on the canvas -> normalized point in the physical
// portrait frame. The inverse of projectPoint, so drawing and selecting
// in landscape view land on the same strokes as in portrait.
function unprojectPoint(screenPoint) {
  if (bedOrientation() === "landscape") {
    return { x: 1 - screenPoint.y / state.canvasHeight, y: screenPoint.x / state.canvasWidth };
  }
  return { x: screenPoint.x / state.canvasWidth, y: screenPoint.y / state.canvasHeight };
}

function feeds() {
  return {
    draw: safeNumber($("#drawFeed").value, 18000, 1),
    travel: safeNumber($("#travelFeed").value, 30000, 1),
  };
}

function formatMm(number, precision = 2) {
  return Number(number.toFixed(precision)).toString();
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function plotPoint(point) {
  const { width, height } = physicalBed();
  // Canvas Y grows down; machines normally home to the lower-left origin.
  return { x: point.x * width, y: (1 - point.y) * height };
}

function strokeLength(stroke) {
  let total = 0;
  for (let i = 1; i < stroke.length; i += 1) total += distance(plotPoint(stroke[i - 1]), plotPoint(stroke[i]));
  return total;
}

// Ramer–Douglas–Peucker removes redundant pointer samples while retaining corners.
function simplifyStroke(points, tolerance = 0.0012) {
  if (points.length < 3) return points;
  const start = points[0];
  const end = points[points.length - 1];
  const lineLength = distance(start, end);
  let furthestDistance = 0;
  let furthestIndex = 0;

  for (let i = 1; i < points.length - 1; i += 1) {
    const point = points[i];
    const pointDistance = lineLength === 0
      ? distance(point, start)
      : Math.abs((end.y - start.y) * point.x - (end.x - start.x) * point.y + end.x * start.y - end.y * start.x) / lineLength;
    if (pointDistance > furthestDistance) {
      furthestDistance = pointDistance;
      furthestIndex = i;
    }
  }

  if (furthestDistance > tolerance) {
    const left = simplifyStroke(points.slice(0, furthestIndex + 1), tolerance);
    const right = simplifyStroke(points.slice(furthestIndex), tolerance);
    return left.slice(0, -1).concat(right);
  }
  return [start, end];
}

function flattenFreehand(points) {
  // Sample the same quadratic-midpoint curve the renderer draws, so the
  // plotted path matches the smooth line on screen instead of the raw
  // pointer polygon. The raw polygon is what made hand-drawn lines
  // choppy: every jitter point is a junction the plotter has to slow
  // down for. The sampled curve has only gentle direction changes.
  if (points.length < 3) return points.slice();
  const pts = [points[0]];
  const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  let cur = points[0];
  for (let i = 1; i < points.length - 1; i++) {
    const ctrl = points[i];
    const end = mid(points[i], points[i + 1]);
    const len = distance(end, cur);
    // Sample so consecutive samples are ~0.4mm apart on the default bed.
    const n = Math.max(2, Math.ceil(len / 0.0035));
    for (let k = 1; k <= n; k++) {
      const t = k / n, u = 1 - t;
      pts.push({
        x: u * u * cur.x + 2 * u * t * ctrl.x + t * t * end.x,
        y: u * u * cur.y + 2 * u * t * ctrl.y + t * t * end.y,
      });
    }
    cur = end;
  }
  pts.push(points[points.length - 1]);
  return pts;
}

function smoothStroke(points) {
  // Simplify first so the curve follows real corners, not pointer jitter;
  // then sample the same quadratic-midpoint curve the renderer draws, so
  // the plotted path matches the smooth line on screen instead of the raw
  // pointer polygon (which is what made hand-drawn lines choppy: every
  // jitter point is a junction the plotter has to slow down for). The
  // final pass drops the near-collinear samples. This replaces the old
  // Chaikin corner-cutting, which rounded corners but still left the path
  // as a polygon of the raw points (and shrank real corners).
  return simplifyStroke(flattenFreehand(simplifyStroke(points)), 0.0004);
}

// Circle through three points (circumcenter). Null when collinear.
// Points are in mm, so the direction below matches what the firmware sees.
function circleThrough(a, b, c) {
  const d = 2 * (a.x * (b.y - c.y) + b.x * (c.y - a.y) + c.x * (a.y - b.y));
  if (Math.abs(d) < 1e-9) return null;
  const a2 = a.x * a.x + a.y * a.y;
  const b2 = b.x * b.x + b.y * b.y;
  const c2 = c.x * c.x + c.y * c.y;
  const x = (a2 * (b.y - c.y) + b2 * (c.y - a.y) + c2 * (a.y - b.y)) / d;
  const y = (a2 * (c.x - b.x) + b2 * (a.x - c.x) + c2 * (b.x - a.x)) / d;
  return { x, y, r: Math.hypot(a.x - x, a.y - y) };
}

// Signed angle from `from` to `to` around `center`, in (-PI, PI].
// Positive = counterclockwise in mm space (X right, Y up).
function arcAngle(center, from, to) {
  const a1 = Math.atan2(from.y - center.y, from.x - center.x);
  const a2 = Math.atan2(to.y - center.y, to.x - center.x);
  let d = a2 - a1;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d <= -Math.PI) d += 2 * Math.PI;
  return d;
}

// True when the arc from angle a1 sweeping `signedAngle` radians stays
// inside `bounds`. An arc can bulge outside the bed even when its
// endpoints are inside (the fit tolerance lets it stray up to 0.1mm), and
// RRF rejects the move with "intermediate position outside machine
// limits". The x/y extrema of a circle sit at cardinal angles, so check
// the endpoints plus any cardinal angle the sweep passes through.
function arcStaysInBounds(center, radius, a1, signedAngle, bounds) {
  if (!bounds) return true;
  const TAU = Math.PI * 2;
  const inB = (x, y) => x >= bounds.minX && x <= bounds.maxX && y >= bounds.minY && y <= bounds.maxY;
  const pt = (a) => ({ x: center.x + radius * Math.cos(a), y: center.y + radius * Math.sin(a) });
  const p1 = pt(a1), p2 = pt(a1 + signedAngle);
  if (!inB(p1.x, p1.y) || !inB(p2.x, p2.y)) return false;
  const distTo = (target) => {
    let d = target - a1;
    if (signedAngle > 0) { while (d < 0) d += TAU; }
    else { while (d > 0) d -= TAU; }
    return Math.abs(d);
  };
  for (const c of [0, Math.PI / 2, Math.PI, 3 * Math.PI / 2]) {
    if (distTo(c) <= Math.abs(signedAngle) + 1e-9) {
      const p = pt(c);
      if (!inB(p.x, p.y)) return false;
    }
  }
  // Belt and braces: sample along the sweep too, so a bulge between the
  // cardinal angles (or a rounding shift in the emitted centre) can't
  // slip an arc outside the bed.
  const steps = Math.max(8, Math.ceil(Math.abs(signedAngle) * radius / 0.5));
  for (let s = 1; s < steps; s++) {
    const p = pt(a1 + signedAngle * s / steps);
    if (!inB(p.x, p.y)) return false;
  }
  return true;
}

// Convert a polyline (mm) into line/arc moves. A run of points becomes
// one G2/G3 arc when a circular arc through the run's endpoints stays
// within `tolerance` of every point in the run and inside `bounds`.
// Arcs have no internal junctions, so RepRapFirmware can hold speed
// through them instead of braking at every short segment — which is what
// makes curves sound choppy at a high speed override, where the plotter
// is acceleration-limited and short segments never reach the target feed.
// Straight runs stay G1 lines.
function fitArcs(points, tolerance = 0.1, bounds = null) {
  const moves = [];
  let i = 0;
  // Cap the longest-run search: trying every run to the end of the stroke
  // is O(n^2) attempts, and on a jagged 20k-point TSP stroke each attempt
  // ran the (sampling) bounds check before the radial check ever got a
  // say — measured >150s for one stroke. A 64-point run already covers
  // any arc the firmware can use; longer smooth runs just become a few
  // more G2/G3 moves. The cheap radial/sagitta checks run first and the
  // sampling bounds check only runs for a run that already fits.
  const MAX_RUN = 64;
  while (i < points.length - 1) {
    let best = null;
    // Longest run first, shrink until one fits.
    for (let j = Math.min(points.length - 1, i + MAX_RUN); j > i + 1; j--) {
      const circle = circleThrough(points[i], points[Math.floor((i + j) / 2)], points[j]);
      if (!circle || circle.r < 0.5 || circle.r > 500) continue;
      const angle = arcAngle(circle, points[i], points[j]);
      if (Math.abs(angle) >= Math.PI) continue; // firmware takes the minor arc
      let ok = true;
      let epsR = 0; // max radial deviation of the run's vertices from the circle
      for (let k = i + 1; k < j; k++) {
        const radial = Math.abs(Math.hypot(points[k].x - circle.x, points[k].y - circle.y) - circle.r);
        if (radial > tolerance) { ok = false; break; }
        epsR = Math.max(epsR, radial);
        // Points must progress monotonically along the arc, same direction.
        if (Math.sign(arcAngle(circle, points[i], points[k])) !== Math.sign(angle)
          || Math.sign(arcAngle(circle, points[k], points[j])) !== Math.sign(angle)) { ok = false; break; }
      }
      // Exact per-segment sagitta bound (Safonova & Rossignac 2003: a
      // vertex-only check cannot bound the arc against the polyline).
      // For each consecutive pair, the sagitta s_i = R(1-cos(delta_i/2))
      // is the arc's max distance from that segment's chord, and the
      // vertices sit up to epsR off the circle, so the arc stays within
      // s_i + epsR of the polyline. Accept only if that is within
      // tolerance (with the usual 10% headroom) for every sub-segment.
      // This is O(n), exact, and needs no sampling; it automatically
      // rejects the long-chord case that bulged 14.8mm off the polyline.
      if (ok) {
        for (let k = i; k < j; k++) {
          const b1 = Math.atan2(points[k].y - circle.y, points[k].x - circle.x);
          const b2 = Math.atan2(points[k + 1].y - circle.y, points[k + 1].x - circle.x);
          let d = b2 - b1;
          if (angle < 0 && d > 0) d -= 2 * Math.PI;
          if (angle > 0 && d < 0) d += 2 * Math.PI;
          const s = circle.r * (1 - Math.cos(Math.abs(d) / 2));
          if (s + epsR > tolerance * 0.9) { ok = false; break; }
        }
      }
      // The radial check alone is not enough: it only puts the vertices
      // near the circle, but the arc between two vertices can bulge far
      // off the straight segment joining them, which is what rounds off
      // polygonal shapes like the bunny. So check the arc's intermediate
      // positions directly: the midpoint of the arc between each
      // consecutive pair must stay within the same tolerance of the
      // polyline. Measure against the closest of the nearby segments,
      // not just the segment the midpoint sits on — near a corner the
      // arc can be closest to an adjacent segment, and measuring only
      // its own segment lets the true deviation exceed the tolerance by
      // ~0.01mm. That bounds the arc to the polyline itself, not just to
      // its vertices.
      if (ok) {
        const distToSeg = (px, py, a, b) => {
          const dx = b.x - a.x, dy = b.y - a.y;
          const len2 = dx * dx + dy * dy;
          let t = len2 ? ((px - a.x) * dx + (py - a.y) * dy) / len2 : 0;
          t = Math.max(0, Math.min(1, t));
          return Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy));
        };
        // Sample the arc at several points along each sub-arc, not just
        // its midpoint: the distance to the polyline can peak off-centre
        // (near a vertex the closest segment changes), so a midpoint-only
        // check lets the true deviation exceed the tolerance by ~0.01mm.
        for (let k = i; k < j && ok; k++) {
          const a = points[k], b = points[k + 1];
          const a1 = Math.atan2(a.y - circle.y, a.x - circle.x);
          const a2 = Math.atan2(b.y - circle.y, b.x - circle.x);
          let d = a2 - a1;
          if (angle < 0 && d > 0) d -= 2 * Math.PI;
          if (angle > 0 && d < 0) d += 2 * Math.PI;
          for (const f of [0.25, 0.5, 0.75]) {
            const ang = a1 + d * f;
            const px = circle.x + circle.r * Math.cos(ang);
            const py = circle.y + circle.r * Math.sin(ang);
            let dist = distToSeg(px, py, a, b);
            if (k > i) dist = Math.min(dist, distToSeg(px, py, points[k - 1], a));
            if (k + 2 <= j) dist = Math.min(dist, distToSeg(px, py, b, points[k + 2]));
            // The samples are discrete, so the true peak between them can
            // sit a hair above the sampled values; leave 10% headroom so
            // the actual deviation stays within the stated tolerance.
            if (dist > tolerance * 0.9) { ok = false; break; }
          }
        }
      }
      // Bounds last: arcStaysInBounds samples along the sweep, so it only
      // runs for a run that already fits the polyline. It used to run
      // before the radial check, which made every rejected long run pay
      // for a full sweep sample.
      if (ok) {
        const a1 = Math.atan2(points[i].y - circle.y, points[i].x - circle.x);
        if (!arcStaysInBounds(circle, circle.r, a1, angle, bounds)) ok = false;
      }
      if (ok) { best = { end: j, center: circle, clockwise: angle < 0 }; break; }
    }
    if (best) {
      moves.push({ type: "arc", to: points[best.end], center: best.center, clockwise: best.clockwise });
      i = best.end;
    } else {
      moves.push({ type: "line", to: points[i + 1] });
      i += 1;
    }
  }
  return moves;
}

function cloneStroke(stroke) {
  const copy = stroke.map((point) => ({ x: point.x, y: point.y }));
  if (stroke.shape) copy.shape = true;
  if (stroke.squiggle) copy.squiggle = true;
  if (stroke.group) copy.group = stroke.group;
  if (PlotterColor.isColor(stroke.color)) copy.color = stroke.color;
  if (stroke.splitIds) copy.splitIds = [...stroke.splitIds];
  return copy;
}

function cloneStrokes(strokes) {
  return strokes.map(cloneStroke);
}

function serializeStrokes(strokes) {
  return strokes.map((stroke) => ({
    points: stroke.map((point) => ({ x: point.x, y: point.y })),
    shape: Boolean(stroke.shape),
    ...(stroke.group ? { group: stroke.group } : {}),
    ...(PlotterColor.isColor(stroke.color) ? { color: stroke.color } : {}),
    ...(Array.isArray(stroke.splitIds) && stroke.splitIds.length ? { splitIds: [...stroke.splitIds] } : {}),
  }));
}

function deserializeStrokes(strokes) {
  if (!Array.isArray(strokes)) return [];
  return strokes.map((savedStroke) => {
    const stroke = (savedStroke.points || []).map((point) => ({ x: Number(point.x), y: Number(point.y) }));
    if (savedStroke.shape) stroke.shape = true;
    if (typeof savedStroke.group === "string" && savedStroke.group) stroke.group = savedStroke.group;
    if (PlotterColor.isColor(savedStroke.color)) stroke.color = savedStroke.color;
    if (Array.isArray(savedStroke.splitIds)) {
      const ids = savedStroke.splitIds.filter((id) => typeof id === "string");
      if (ids.length) stroke.splitIds = ids;
    }
    return stroke;
  }).filter((stroke) => stroke.length > 0);
}

/* ---------- views ---------- */

const views = {
  splash: $("#viewSplash"),
  draw: $("#viewDraw"),
  selfie: $("#viewSelfie"),
  premade: $("#viewPremade"),
};

function showView(name) {
  for (const [viewName, element] of Object.entries(views)) element.classList.toggle("hidden", viewName !== name);
  if (name === "selfie") startCamera();
  else stopCamera();
  if (name === "draw") fitBedToSpace();
  if (name === "premade") {
    loadPremades();
    loadGallery();
  }
}

/* ---------- drawing canvas ---------- */

function normalizedEventPoint(event) {
  const bounds = canvas.getBoundingClientRect();
  const screenPoint = {
    x: event.clientX - bounds.left,
    y: event.clientY - bounds.top,
  };
  const point = unprojectPoint(screenPoint);
  return {
    x: Math.max(0, Math.min(1, point.x)),
    y: Math.max(0, Math.min(1, point.y)),
  };
}

// The bed's aspect ratio follows the drawing area settings, so a rectangle
// on screen plots with the same proportions on the machine. Inline style
// overrides the square default in styles.css.
function updateBedAspect() {
  const { width, height } = displayDimensions();
  plottingBed.style.aspectRatio = `${width} / ${height}`;
  syncOrientationUI();
  fitBedToSpace();
}

function resizeCanvas() {
  const rect = plottingBed.getBoundingClientRect();
  if (!rect.width) return; // view is hidden
  const ratio = Math.max(window.devicePixelRatio || 1, 1);
  canvas.width = Math.round(rect.width * ratio);
  canvas.height = Math.round(rect.height * ratio);
  canvas.style.width = `${rect.width}px`;
  canvas.style.height = `${rect.height}px`;
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  state.canvasWidth = rect.width;
  state.canvasHeight = rect.height;
  render();
}

// Size the bed to fill the screen's available space while keeping the bed's
// aspect ratio, so the canvas uses the screen instead of a fixed 540px box.
// The canvas backing store follows automatically in resizeCanvas (backing
// pixels = CSS pixels × devicePixelRatio), so a bigger bed stays crisp.
function fitBedToSpace() {
  const area = document.querySelector(".draw-area");
  if (!area || !plottingBed) return;
  const areaRect = area.getBoundingClientRect();
  if (!areaRect.width) return; // draw view is hidden
  const markerRail = area.querySelector(".marker-panel");
  const toolsRail = area.querySelector("#drawingTools");
  const railsWidth = (markerRail ? markerRail.getBoundingClientRect().width : 0)
    + (toolsRail ? toolsRail.getBoundingClientRect().width : 0)
    + 24; // the two 12px gaps in the draw-area row
  const availW = Math.max(0, areaRect.width - railsWidth);
  // Available height: from the draw-area top to the bottom of the viewport,
  // so the whole bed stays on screen. Use the document position of the top
  // so the size is stable while scrolling.
  const areaTopDoc = areaRect.top + window.scrollY;
  const availH = Math.max(0, window.innerHeight - areaTopDoc - 24);
  const { width: bedW, height: bedH } = displayDimensions();
  const scale = Math.min(availW / bedW, availH / bedH);
  const w = Math.max(1, Math.floor(bedW * scale));
  const h = Math.max(1, Math.floor(bedH * scale));
  // Only touch the DOM when the size actually changed, so the ResizeObserver
  // on the draw view (which fires when the bed resizes the view) converges.
  if (plottingBed.style.width !== `${w}px` || plottingBed.style.height !== `${h}px`) {
    plottingBed.style.width = `${w}px`;
    plottingBed.style.height = `${h}px`;
    resizeCanvas();
  }
}

// The bed is not necessarily square, so x and y scale separately.
// height defaults to size for the square offscreen rasters (fill mask,
// previews), which work in normalized coordinates. `project` maps a
// normalized point to target pixels: the offscreen rasters pass nothing
// (a plain scale), the main canvas passes projectPoint so the drawing
// turns with the paper in landscape view.
function drawStrokeOn(targetContext, size, stroke, lineWidth = 1.35, height = size, project = null) {
  if (!stroke.length) return;
  const toPoint = project || ((point) => ({ x: point.x * size, y: point.y * height }));
  targetContext.strokeStyle = inkForStroke(stroke);
  targetContext.lineWidth = lineWidth;
  targetContext.lineJoin = "round";
  targetContext.lineCap = "round";
  targetContext.beginPath();
  if (stroke.length === 1) {
    targetContext.fillStyle = inkForStroke(stroke);
    const point = toPoint(stroke[0]);
    targetContext.arc(point.x, point.y, Math.max(.68, lineWidth / 2), 0, Math.PI * 2);
    targetContext.fill();
    return;
  }
  if (stroke.shape) {
    const start = toPoint(stroke[0]);
    targetContext.moveTo(start.x, start.y);
    for (let index = 1; index < stroke.length; index += 1) {
      const point = toPoint(stroke[index]);
      targetContext.lineTo(point.x, point.y);
    }
    targetContext.stroke();
    return;
  }
  // Quadratic curves through segment midpoints keep the live line smooth.
  const start = toPoint(stroke[0]);
  targetContext.moveTo(start.x, start.y);
  for (let i = 1; i < stroke.length - 1; i += 1) {
    const mid = toPoint({ x: (stroke[i].x + stroke[i + 1].x) / 2, y: (stroke[i].y + stroke[i + 1].y) / 2 });
    const point = toPoint(stroke[i]);
    targetContext.quadraticCurveTo(point.x, point.y, mid.x, mid.y);
  }
  const last = toPoint(stroke[stroke.length - 1]);
  targetContext.lineTo(last.x, last.y);
  targetContext.stroke();
}

function drawStroke(stroke) {
  drawStrokeOn(ctx, state.canvasWidth, stroke, previewStrokeWidthPx(), state.canvasHeight, projectPoint);
}

function render() {
  ctx.clearRect(0, 0, state.canvasWidth, state.canvasHeight);
  state.strokes.forEach((stroke) => drawStroke(stroke));
  if (state.activeStroke) drawStroke(state.activeStroke);
  // Ghost preview of where the text will land (text tool hover).
  if (state.textPreview) {
    ctx.save();
    ctx.globalAlpha = 0.45;
    ctx.setLineDash([5, 4]);
    for (const stroke of state.textPreview) drawStroke(stroke);
    ctx.restore();
  }
  // Selection box with resize handles, like an image in a doc. The box
  // is drawn in the group's own frame, so it turns with the group when
  // the group is rotated instead of staying upright.
  const geom = selectionGeometry();
  if (geom) {
    ctx.save();
    ctx.strokeStyle = "#2563eb";
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    geom.corners.forEach((corner, index) => {
      if (index === 0) ctx.moveTo(corner.x, corner.y);
      else ctx.lineTo(corner.x, corner.y);
    });
    ctx.closePath();
    ctx.stroke();
    ctx.setLineDash([]);
    for (const handle of geom.handles) {
      ctx.fillStyle = "#ffffff";
      ctx.strokeStyle = "#2563eb";
      ctx.lineWidth = 1.5;
      ctx.fillRect(handle.x - 5, handle.y - 5, 10, 10);
      ctx.strokeRect(handle.x - 5, handle.y - 5, 10, 10);
    }
    // Rotation handle: a circle joined to the box by a line, with a
    // curved arrow inside it.
    const rot = geom.rotation;
    if (rot) {
      ctx.strokeStyle = "#2563eb";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(rot.edgeX, rot.edgeY);
      ctx.lineTo(rot.x, rot.y);
      ctx.stroke();
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(rot.x, rot.y, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      // 270-degree clockwise arc, with an arrowhead at its end.
      const r = 3.2, a0 = Math.PI * 0.5, a1 = Math.PI * 2;
      ctx.beginPath();
      ctx.arc(rot.x, rot.y, r, a0, a1);
      ctx.stroke();
      const ex = rot.x + r * Math.cos(a1), ey = rot.y + r * Math.sin(a1);
      const tx = -Math.sin(a1), ty = Math.cos(a1);
      const bx = ex - tx * 3, by = ey - ty * 3;
      const px = -ty, py = tx;
      ctx.fillStyle = "#2563eb";
      ctx.beginPath();
      ctx.moveTo(ex, ey);
      ctx.lineTo(bx + px * 1.8, by + py * 1.8);
      ctx.lineTo(bx - px * 1.8, by - py * 1.8);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }
}

function updateUi() {
  const hasStrokes = state.strokes.length > 0;
  const squiggleMode = Boolean(state.sourceImage);
  // Saved gallery drawings are opened as editable working copies. Their
  // original records remain untouched unless this copy is explicitly saved,
  // which always creates a new drawing ID.
  const readonly = squiggleMode;
  drawButton.disabled = !hasStrokes;
  undoButton.disabled = readonly || !state.undoStack.length;
  redoButton.disabled = readonly || !state.redoStack.length;
  clearButton.disabled = readonly || !hasStrokes;
  downloadButton.disabled = !hasStrokes;
  saveDrawingButton.disabled = readonly || !hasStrokes;
  saveDrawingButton.classList.toggle("hidden", readonly);
  $("#drawingTools").classList.toggle("hidden", readonly);
  $(".canvas-actions").classList.toggle("hidden", readonly);
  plottingBed.classList.toggle("readonly", readonly);
  // Squiggle jobs carry thousands of points; only build the preview text
  // while the panel is actually showing it.
  if (gcodePanel.classList.contains("open")) refreshGcodePreview();
}

function refreshGcodePreview() {
  state.previewGcode = state.strokes.length ? generateGcode() : "";
  $("#gcodePreview").textContent = state.previewGcode || "Start drawing to see the generated G-code.";
  const artworkLength = state.strokes.reduce((sum, stroke) => sum + strokeLength(stroke), 0);
  $("#gcodeMeta").textContent = state.previewGcode ? `${state.previewGcode.split("\n").length} lines · ${formatMm(artworkLength, 1)} mm drawing` : "No G-code yet";
}

/* ---------- gcode ---------- */

function penUp(lines) {
  lines.push(PEN_UP_SERVO);
  const delay = servoDelayMs();
  if (delay > 0) lines.push(`G4 P${delay}`);
}
function penDown(lines) {
  lines.push(PEN_DOWN_SERVO);
  const delay = servoDelayMs();
  if (delay > 0) lines.push(`G4 P${delay}`);
}

function plotReadyStroke(stroke) {
  // Squiggle lines are already smooth sine curves — rounding them again only
  // bloats the job. Shape strokes also keep their exact corners/curves.
  return stroke.squiggle || stroke.shape ? simplifyStroke(stroke, 0.0004) : smoothStroke(stroke);
}

// Order strokes greedily by proximity so travel moves stay short: starting
// from the first stroke in the group's original order (the pen position is
// unknown after a tool change), repeatedly take the remaining stroke whose
// start or end is closest to the pen. Returns a new array; the input and
// its strokes are not modified. Reversal is left to the caller, which
// reverses a stroke when its end faces the pen; this function assumes the
// stroke is drawn from its nearer end, so the pen ends at the far end.
function orderByNearestNeighbour(strokes) {
  if (strokes.length <= 1) return strokes.slice();
  const entries = strokes.map((stroke) => ({
    stroke,
    start: plotPoint(stroke[0]),
    end: plotPoint(stroke[stroke.length - 1]),
    used: false,
  }));
  // Spatial bucket grid over the endpoints. The old version scanned every
  // remaining stroke for each pick (and spliced the array): O(S^2), 12.8s
  // for 20k stipple strokes. Buckets keep the same greedy rule — always
  // the nearest unused endpoint — but the search only visits cells near
  // the pen. Rings expand until the next ring's closest possible point is
  // farther than the best already found, so the pick is still the exact
  // nearest neighbour, not an approximation.
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const e of entries) {
    for (const p of [e.start, e.end]) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
  }
  const side = Math.max(2, Math.min(256, Math.ceil(Math.sqrt(entries.length * 2))));
  const cell = Math.max((maxX - minX) / side, (maxY - minY) / side, 1e-9);
  const cols = Math.max(1, Math.ceil((maxX - minX) / cell) + 1);
  const rows = Math.max(1, Math.ceil((maxY - minY) / cell) + 1);
  const buckets = new Map();
  const cellOf = (p) => ({
    cx: Math.max(0, Math.min(cols - 1, Math.floor((p.x - minX) / cell))),
    cy: Math.max(0, Math.min(rows - 1, Math.floor((p.y - minY) / cell))),
  });
  entries.forEach((e, i) => {
    for (const key of new Set([cellOf(e.start), cellOf(e.end)].map((c) => c.cy * cols + c.cx))) {
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(i);
    }
  });
  const ordered = [];
  // First stroke: no known pen position, keep the group's original order.
  let current = entries[0];
  current.used = true;
  ordered.push(current.stroke);
  let pen = current.end;
  let remaining = entries.length - 1;
  while (remaining > 0) {
    const penCell = cellOf(pen);
    let best = null;
    let bestDistance = Infinity;
    let bestFromStart = true;
    // Examine rings around the pen cell. A cell at Chebyshev distance k
    // can hold a point no closer than (k-1)*cell, so once the best found
    // beats that bound for the next ring, no farther cell can win.
    for (let ring = 0; ; ring++) {
      for (let cy = penCell.cy - ring; cy <= penCell.cy + ring; cy++) {
        if (cy < 0 || cy >= rows) continue;
        for (let cx = penCell.cx - ring; cx <= penCell.cx + ring; cx++) {
          if (cx < 0 || cx >= cols) continue;
          if (Math.max(Math.abs(cx - penCell.cx), Math.abs(cy - penCell.cy)) !== ring) continue;
          const bucket = buckets.get(cy * cols + cx);
          if (!bucket) continue;
          for (const i of bucket) {
            const e = entries[i];
            if (e.used) continue;
            const toStart = distance(pen, e.start);
            if (toStart < bestDistance) { bestDistance = toStart; best = e; bestFromStart = true; }
            const toEnd = distance(pen, e.end);
            if (toEnd < bestDistance) { bestDistance = toEnd; best = e; bestFromStart = false; }
          }
        }
      }
      if (best && bestDistance <= ring * cell) break;
      if (ring > cols + rows) break; // unreachable: a best always exists while remaining > 0
    }
    current = best;
    current.used = true;
    ordered.push(current.stroke);
    remaining--;
    // The caller draws from the nearer end, so the pen ends at the far end.
    // (On a tie the caller draws from the start, matching the <= here.)
    pen = bestFromStart ? current.end : current.start;
  }
  return ordered;
}

// G-code cache: refreshGcodePreview() calls generateGcode() on every
// updateUi() while the panel is open, and Draw/Download call it again —
// rebuilding a 20k-point job from scratch every time. Fingerprint the
// inputs (stroke points/colors/flags, bed, feeds, palette) with a cheap
// FNV-1a pass and return the cached job when nothing changed. The header
// date freezes at the first build; it is only a comment.
let gcodeCache = { fingerprint: null, text: "" };
function gcodeFingerprint() {
  const { width, height } = physicalBed();
  const { draw, travel } = feeds();
  let h = 2166136261 >>> 0;
  const mix = (v) => { h ^= v >>> 0; h = Math.imul(h, 16777619) >>> 0; };
  mix(Math.round(width * 1000)); mix(Math.round(height * 1000));
  mix(Math.round(draw)); mix(Math.round(travel));
  mix(servoDelayMs());
  for (const c of markerPalette.join("")) mix(c.charCodeAt(0));
  mix(state.strokes.length);
  for (const stroke of state.strokes) {
    mix(stroke.length);
    if (stroke.color) for (const c of stroke.color) mix(c.charCodeAt(0));
    if (stroke.shape) mix(1);
    if (stroke.squiggle) mix(2);
    if (stroke.splitIds) for (const id of stroke.splitIds) for (const c of id) mix(c.charCodeAt(0));
    for (const p of stroke) { mix(Math.round(p.x * 1e6)); mix(Math.round(p.y * 1e6)); }
  }
  return h >>> 0;
}

// A select drag may hang a group partly off the bed; only the on-bed
// part plots. Clip each stroke to the [0,1] bed (a one-point tap passes
// through when it is on the bed and is dropped when it is off it) and
// copy the stroke's flags onto each piece, so the job never gets
// negative or beyond-bed coordinates.
function clipStrokeToBed(stroke) {
  if (stroke.length === 1) {
    const p = stroke[0];
    return p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1 ? [stroke] : [];
  }
  const pieces = PlotterColor.clipPolyline(stroke).map((piece) => {
    if (stroke.shape) piece.shape = true;
    if (stroke.squiggle) piece.squiggle = true;
    if (stroke.group) piece.group = stroke.group;
    if (PlotterColor.isColor(stroke.color)) piece.color = stroke.color;
    if (stroke.splitIds) piece.splitIds = [...stroke.splitIds];
    return piece;
  });
  // A stroke the bed clips into pieces leaves an off-bed gap between
  // them; tag the pieces so the job lifts instead of linking across it.
  return tagSplitPieces(pieces, "bed");
}

function generateGcode() {
  const { width, height } = physicalBed();
  const { draw, travel } = feeds();
  const fingerprint = gcodeFingerprint();
  if (gcodeCache.fingerprint === fingerprint) return gcodeCache.text;  const date = new Date().toISOString();
  const lines = [
    "; Generated by Color Plotter",
    `; ${date}`,
    `; Drawing area: ${formatMm(width)} x ${formatMm(height)} mm`,
    `; Strokes: ${state.strokes.length}`,
    "G90 ; absolute positioning",
    ...JOB_START,
  ];

  // Group by the physical marker after color matching. Keep first-use tool
  // order and the original path order within each group, without editing the
  // canvas strokes or undo history.
  const toolGroups = new Map();
  for (const stroke of state.strokes) {
    const tool = toolForStroke(stroke);
    if (!toolGroups.has(tool)) toolGroups.set(tool, []);
    toolGroups.get(tool).push(stroke);
  }
  // Within each tool group, order strokes by proximity so the pen travels
  // to the nearest remaining stroke instead of jumping across the bed in
  // import order. Tool grouping still comes first: a marker change costs
  // far more than any travel move.
  const groupedStrokes = Array.from(toolGroups.values(), (group) => orderByNearestNeighbour(group)).flat();
  // Crop off-bed parts here, not on the canvas: the canvas keeps the
  // whole group (so it can be dragged back), the job only plots what is
  // on the paper.
  const clippedStrokes = groupedStrokes.flatMap(clipStrokeToBed);

  let penPosition = null;
  let selectedTool = null;
  let penIsDown = false;
  let prevStroke = null;
  // The feedrate is modal: emit it only when it changes (travel <-> draw),
  // not on every line. Repeating F on every short segment bloats the job
  // and starves the planner, which is what makes curves sound choppy.
  let lastFeed = null;
  const feedSuffix = (feed) => {
    const value = Math.round(feed);
    if (value === lastFeed) return "";
    lastFeed = value;
    return ` F${value}`;
  };
  clippedStrokes.forEach((originalStroke, index) => {
    const tool = toolForStroke(originalStroke);
    if (tool !== selectedTool) {
      if (penIsDown) penUp(lines);
      lines.push("M400 ; finish moves before changing marker", `T${tool} ; marker ${markerPalette[tool]}`);
      penUp(lines);
      selectedTool = tool;
      penPosition = null; // tool-change macros may move the carriage
      penIsDown = false;
      prevStroke = null;
    }
    let stroke = plotReadyStroke(originalStroke);
    // Start each stroke at whichever end is nearer the pen, instead of always
    // travelling back to the same edge. Squiggle lines already did this
    // (serpentine-style); now every stroke does, which is what makes the
    // nearest-neighbour ordering above pay off.
    if (penPosition && stroke.length > 1) {
      const toStart = distance(penPosition, plotPoint(stroke[0]));
      const toEnd = distance(penPosition, plotPoint(stroke[stroke.length - 1]));
      if (toEnd < toStart) stroke = stroke.slice().reverse();
    }
    const first = plotPoint(stroke[0]);
    // When the next stroke starts very close to where the pen is, keep the
    // pen down and draw a short link to it instead of lifting, travelling,
    // and lowering. The link is sub-millimetre, so it hides under the pen's
    // own width at the joints. Never link across a tool change — a
    // different colour — or across a split: pieces cut from one line share
    // a split id, and the gap between them is occluded, off the bed, or
    // erased, so the pen lifts instead.
    if (tool === selectedTool && !sharesSplit(prevStroke, originalStroke) && canConnect(penIsDown, penPosition, first)) {
      lines.push(`; stroke ${index + 1} (connected)`);
      lines.push(`G1 X${formatMm(first.x, 4)} Y${formatMm(first.y, 4)}${feedSuffix(draw)}`);
    } else {
      if (penIsDown) penUp(lines);
      lines.push(`; stroke ${index + 1}`);
      lines.push(`G0 X${formatMm(first.x)} Y${formatMm(first.y)}${feedSuffix(travel)}`);
      penDown(lines);
      penIsDown = true;
    }

    // A tap still receives a short down/up sequence without a potentially zero move.
    // Curved runs go out as G2/G3 arcs (I/J = center offset from the
    // current position) so the firmware holds speed through them instead
    // of braking at every short line segment; straight runs stay G1.
    // Arcs are emitted at 4 decimal places: RRF 3.6.2+ aborts the job
    // ("final radius not equal to initial radius") when the start and end
    // radii differ by more than 0.05mm in FDM mode (0.0022mm in CNC), and
    // 2-decimal rounding of I/J can push a fit arc over that line.
    // Round the draw points to the emission precision (4 decimals) before
    // fitting arcs, and emit every draw move at that precision. An arc's
    // centre must be equidistant from the start and end points as the
    // firmware sees them; fitting on unrounded points while a preceding
    // G1 lands on a 2-decimal position lets the radii drift apart and
    // trips RRF's radius check. At 4 decimals the drift is ~0.0001mm,
    // far under RRF's 0.05mm FDM / 0.0022mm CNC limit.
    const mmPoints = stroke.map(plotPoint).map((p) => ({ x: Number(formatMm(p.x, 4)), y: Number(formatMm(p.y, 4)) }));
    const bounds = { minX: 0, minY: 0, maxX: width, maxY: height };
    let cur = mmPoints[0];
    for (const move of fitArcs(mmPoints, 0.1, bounds)) {
      if (move.type === "arc") {
        const g = move.clockwise ? "G2" : "G3";
        lines.push(`${g} X${formatMm(move.to.x, 4)} Y${formatMm(move.to.y, 4)} I${formatMm(move.center.x - cur.x, 4)} J${formatMm(move.center.y - cur.y, 4)}${feedSuffix(draw)}`);
      } else {
        lines.push(`G1 X${formatMm(move.to.x, 4)} Y${formatMm(move.to.y, 4)}${feedSuffix(draw)}`);
      }
      cur = move.to;
    }
    penPosition = mmPoints[mmPoints.length - 1];
    prevStroke = originalStroke;
    // The pen stays down here; the next stroke decides whether to connect
    // to it or lift, and the end of the job lifts it.
  });
  if (penIsDown) penUp(lines);

  // End of job: drop the tool, park at the top-left corner quickly, then
  // disable the motors. No homing here — the start of the job already
  // homed, and parking is faster than re-homing.
  lines.push(
    "T-1",
    `G0 X0 Y${formatMm(height)} F${Math.round(travel)}`,
    "M84",
    "; End of Color Plotter job"
  );
  const text = `${lines.join("\n")}\n`;
  gcodeCache = { fingerprint, text };
  return text;
}

/* ---------- application log ---------- */

const logBuffer = [];

function logLine(level, ...parts) {
  const time = new Date().toISOString().slice(11, 23);
  const text = parts.map((part) => (typeof part === "string" ? part : JSON.stringify(part))).join(" ");
  logBuffer.push(`[${time}] ${level.padEnd(6)} ${text}`);
  if (logBuffer.length > 500) logBuffer.shift();
  $("#logsMeta").textContent = `${logBuffer.length} entries`;
  const output = $("#logsOutput");
  if (!output.classList.contains("hidden")) {
    output.textContent = logBuffer.join("\n");
    output.scrollTop = output.scrollHeight;
  }
}

for (const level of ["warn", "error"]) {
  const original = console[level].bind(console);
  console[level] = (...args) => { logLine(level.toUpperCase(), ...args); original(...args); };
}
window.addEventListener("error", (event) => logLine("ERROR", `${event.message} @ ${event.filename}:${event.lineno}`));
window.addEventListener("unhandledrejection", (event) => logLine("ERROR", "Unhandled rejection:", String(event.reason)));

/* ---------- toast + status ---------- */

function showToast(message, type = "") {
  clearTimeout(state.toastTimer);
  toast.textContent = message;
  toast.className = `toast show ${type}`.trim();
  state.toastTimer = setTimeout(() => { toast.className = "toast"; }, 4300);
  logLine(type === "error" ? "ERROR" : "TOAST", message);
}

function setMachineStatus(message, mode = "") {
  $("#statusText").textContent = message;
  $("#machineStatus").className = `machine-status ${mode}`.trim();
  logLine("STATUS", message);
}

/* ---------- Duet upload ---------- */

const duetTransportModes = new Map();
let duetRequestSequence = 0;

function requestDescription(url) {
  const safeUrl = new URL(url, window.location.href);
  if (safeUrl.searchParams.has("password")) safeUrl.searchParams.set("password", "[redacted]");
  if (safeUrl.searchParams.has("gcode")) {
    const gcode = safeUrl.searchParams.get("gcode") || "";
    safeUrl.searchParams.set("gcode", `[${gcode.length} chars]`);
  }
  return `${safeUrl.origin}${safeUrl.pathname}${safeUrl.search}`;
}

function isSameOrigin(target) {
  return window.location.protocol !== "file:" && target.origin === window.location.origin;
}

async function readDuetResponse(response) {
  const text = await response.text();
  if (!text) return {};
  try { return JSON.parse(text); } catch { return text; }
}

function baseUrlFromEndpoint() {
  let input = $("#duetEndpoint").value.trim().replace(/\/+$/, "");
  if (!input) throw new Error("Enter your Duet board address first.");
  if (!/^https?:\/\//i.test(input)) input = `http://${input}`;
  let url;
  try { url = new URL(input); } catch { throw new Error("Enter a complete address, e.g. http://192.168.1.42"); }
  if (!/^https?:$/.test(url.protocol)) throw new Error("The board address must start with http:// or https://");
  // The rr_* paths are appended automatically; tolerate a pasted /rr_upload.
  url.pathname = url.pathname.replace(/\/rr_upload$/, "");
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

function autoFileName() {
  return PLOT_FILENAME;
}

async function requestDuet(url, options = {}) {
  const target = new URL(url, window.location.href);
  const method = (options.method || "GET").toUpperCase();
  const sameOrigin = isSameOrigin(target);
  const requestId = ++duetRequestSequence;
  const idempotent = options.idempotent ?? method === "GET";
  const maxAttempts = options.maxAttempts || (idempotent ? 3 : 1);
  const fetchOptions = { ...options };
  delete fetchOptions.maxAttempts;
  delete fetchOptions.idempotent;

  // Probe CORS with an idempotent GET before any upload. When M586 permits
  // this page's origin we can read and validate Duet responses. A direct
  // file:// page usually falls back to an opaque request instead.
  let mode = sameOrigin ? "same-origin" : duetTransportModes.get(target.origin);
  let probingCors = !mode && idempotent;
  if (!mode) mode = probingCors ? "cors" : "no-cors";

  for (let attempt = 1; ; attempt += 1) {
    const startedAt = performance.now();
    logLine("NET", `#${requestId} ${method} ${requestDescription(target)} mode=${mode} attempt=${attempt}/${maxAttempts}`);
    try {
      const response = await fetch(target.href, {
        ...fetchOptions,
        mode,
        credentials: sameOrigin ? "same-origin" : "omit",
        cache: "no-store",
      });
      const elapsed = Math.round(performance.now() - startedAt);
      if (!sameOrigin) duetTransportModes.set(target.origin, mode);
      probingCors = false;
      if (response.type === "opaque") {
        logLine("NET", `#${requestId} dispatched; opaque response after ${elapsed}ms`);
        return { opaque: true };
      }
      logLine("NET", `#${requestId} HTTP ${response.status} after ${elapsed}ms`);
      if (!response.ok) throw new Error(`Duet returned HTTP ${response.status}`);
      return await readDuetResponse(response);
    } catch (error) {
      const elapsed = Math.round(performance.now() - startedAt);
      logLine("NET", `#${requestId} failed after ${elapsed}ms: ${error.name || "Error"}: ${error.message || error}`);

      // A CORS failure and a network failure are both exposed as TypeError.
      // Falling back is safe here because probes are GET-only. POST and M32
      // are never speculatively repeated by this helper.
      if (!sameOrigin && probingCors && mode === "cors") {
        probingCors = false;
        mode = "no-cors";
        duetTransportModes.set(target.origin, mode);
        logLine("NET", `#${requestId} readable CORS unavailable; switching this board to opaque transport`);
        continue;
      }
      if (attempt >= maxAttempts) throw error;
      const backoffMs = 350 * attempt;
      logLine("NET", `#${requestId} retrying idempotent request in ${backoffMs}ms`);
      await wait(backoffMs);
    }
  }
}

async function connectToDuet(baseUrl) {
  const password = $("#duetPassword").value;
  if (!password) {
    logLine("NET", "warming Duet connection via rr_upload");
    return requestDuet(`${baseUrl}/rr_upload`, { method: "GET" });
  }
  const url = new URL(`${baseUrl}/rr_connect`);
  url.searchParams.set("password", password);
  logLine("NET", "authenticating passworded Duet session via rr_connect");
  const result = await requestDuet(url, { method: "GET" });
  if (!result.opaque && Number(result.err) !== 0) throw new Error("Duet rejected that password.");
  return result;
}

let crc32Table;

function crc32(bytes) {
  if (!crc32Table) {
    crc32Table = Array.from({ length: 256 }, (_, value) => {
      let crc = value;
      for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xEDB88320 : 0);
      return crc >>> 0;
    });
  }
  let crc = 0xFFFFFFFF;
  for (const byte of bytes) crc = (crc >>> 8) ^ crc32Table[(crc ^ byte) & 0xFF];
  return ((crc ^ 0xFFFFFFFF) >>> 0).toString(16).padStart(8, "0");
}

function gcodeUploadPayload(gcode) {
  const bytes = new TextEncoder().encode(gcode);
  return {
    body: new Blob([bytes], { type: "text/plain" }),
    byteLength: bytes.byteLength,
    crc32: crc32(bytes),
  };
}

async function verifyUploadedFile(baseUrl, filename, expectedBytes, jobId, options = {}) {
  const attempts = options.attempts || 16;
  // Opaque responses cannot expose file size. Use a conservative, size-aware
  // settle window in addition to the serialized firmware request barriers.
  const opaqueSettleMs = options.opaqueSettleMs
    ?? Math.min(12000, 1500 + Math.ceil(expectedBytes / 100000) * 500);
  const statusUrl = new URL(`${baseUrl}/rr_upload`);
  statusUrl.searchParams.set("_", Date.now());
  const fileInfoUrl = new URL(`${baseUrl}/rr_fileinfo`);
  fileInfoUrl.searchParams.set("name", `0:/gcodes/${filename}`);
  fileInfoUrl.searchParams.set("_", Date.now());

  // GET /rr_upload is the firmware's documented last-upload result. Besides
  // returning that result, it acts as a request barrier after the POST.
  const uploadStatus = await requestDuet(statusUrl, { method: "GET" });
  if (!uploadStatus.opaque && uploadStatus.err !== undefined && Number(uploadStatus.err) !== 0) {
    throw new Error("Duet reported that the upload did not finish successfully.");
  }

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    fileInfoUrl.searchParams.set("_", `${Date.now()}-${attempt}`);
    const info = await requestDuet(fileInfoUrl, { method: "GET" });
    if (info.opaque) {
      // We cannot inspect cross-origin JSON without M586 CORS permission. The
      // POST, upload-status GET, and file-info GET are deliberately serialized,
      // then given a final SD-card settle window before M32 is dispatched.
      logLine("UPLOAD", `${jobId} verification response is opaque; waiting ${opaqueSettleMs}ms before start`);
      await wait(opaqueSettleMs);
      fileInfoUrl.searchParams.set("_", `${Date.now()}-barrier`);
      await requestDuet(fileInfoUrl, { method: "GET" });
      logLine("UPLOAD", `${jobId} opaque upload barrier completed`);
      return { confirmed: false, opaque: true };
    }

    const actualBytes = Number(info.size);
    logLine("UPLOAD", `${jobId} verify ${attempt}/${attempts}: err=${info.err} size=${Number.isFinite(actualBytes) ? actualBytes : "unknown"}/${expectedBytes}`);
    if (Number(info.err) === 0 && actualBytes === expectedBytes) {
      logLine("UPLOAD", `${jobId} upload confirmed by rr_fileinfo`);
      return { confirmed: true, opaque: false };
    }
    if (attempt < attempts) await wait(250);
  }
  throw new Error(`Upload did not verify at ${expectedBytes} bytes; the job was not started.`);
}

async function uploadGcode(baseUrl, filename, gcode, jobId) {
  const payload = gcodeUploadPayload(gcode);
  const deleteUrl = new URL(`${baseUrl}/rr_delete`);
  deleteUrl.searchParams.set("name", `0:/gcodes/${filename}`);
  const uploadUrl = new URL(`${baseUrl}/rr_upload`);
  uploadUrl.searchParams.set("name", `0:/gcodes/${filename}`);
  uploadUrl.searchParams.set("time", new Date().toISOString().slice(0, 19));
  uploadUrl.searchParams.set("crc32", payload.crc32);
  logLine("UPLOAD", `${jobId} prepared ${payload.byteLength} bytes crc32=${payload.crc32}`);

  // The filename is intentionally stable. Remove the previous job before the
  // new POST so rr_fileinfo cannot mistake an equally-sized old file for the
  // upload currently being finalized.
  try {
    const deleted = await requestDuet(deleteUrl, { method: "GET" });
    logLine("UPLOAD", `${jobId} previous fixed-name job ${deleted.opaque ? "delete dispatched" : "cleared or absent"}`);
  } catch (error) {
    logLine("UPLOAD", `${jobId} could not pre-clear old file: ${error.message || error}`);
  }

  // One recovery attempt handles a stale Firefox keep-alive connection. It
  // uses the same fixed filename and CRC, so a complete first attempt is
  // replaced with identical bytes and a partial attempt is repaired.
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const startedAt = performance.now();
    try {
      logLine("UPLOAD", `${jobId} POST attempt ${attempt}/2 started`);
      const result = await requestDuet(uploadUrl, { method: "POST", body: payload.body, maxAttempts: 1 });
      const elapsed = Math.round(performance.now() - startedAt);
      logLine("UPLOAD", `${jobId} POST attempt ${attempt}/2 completed after ${elapsed}ms (${result.opaque ? "opaque" : "readable"} response)`);
      if (!result.opaque && result.err !== undefined && Number(result.err) !== 0) {
        throw new Error("Duet reported an upload error (the CRC or file write failed).");
      }
      setMachineStatus("Finalizing upload…", "is-busy");
      const verification = await verifyUploadedFile(baseUrl, filename, payload.byteLength, jobId);
      return { ...verification, byteLength: payload.byteLength, crc32: payload.crc32 };
    } catch (error) {
      logLine("UPLOAD", `${jobId} POST attempt ${attempt}/2 failed: ${error.name || "Error"}: ${error.message || error}`);
      if (attempt >= 2) {
        if (error.name === "TypeError") throw new Error("The board reset the upload connection twice. The job was not started; check the board network and try again.");
        throw error;
      }
      setMachineStatus("Recovering upload…", "is-busy");
      await wait(700);
      try {
        const recovered = await verifyUploadedFile(baseUrl, filename, payload.byteLength, jobId, { attempts: 3, opaqueSettleMs: 500 });
        if (recovered.confirmed) {
          logLine("UPLOAD", `${jobId} first POST succeeded despite its lost response`);
          return { ...recovered, byteLength: payload.byteLength, crc32: payload.crc32 };
        }
      } catch (verificationError) {
        logLine("UPLOAD", `${jobId} recovery check did not confirm the file: ${verificationError.message || verificationError}`);
      }
      logLine("UPLOAD", `${jobId} retrying the same filename and CRC after connection recovery`);
    }
  }
  throw new Error("Upload failed.");
}

async function testConnection() {
  let baseUrl;
  try { baseUrl = baseUrlFromEndpoint(); } catch (error) { showToast(error.message, "error"); return; }
  const button = $("#testButton");
  button.disabled = true;
  setMachineStatus("Checking…", "is-busy");
  try {
    const result = await connectToDuet(baseUrl);
    setMachineStatus(result.opaque ? "Request dispatched" : "Duet reachable", result.opaque ? "" : "is-connected");
    showToast(result.opaque ? "Request sent to Duet. A direct page cannot read the board's CORS response." : "Duet is reachable.");
  } catch (error) {
    setMachineStatus("Connection failed");
    showToast(error.message || "Could not reach the Duet.", "error");
  } finally { button.disabled = false; }
}

async function sendToPlotter() {
  if (!state.strokes.length) return;
  if (state.sendInProgress) {
    logLine("JOB", "ignored duplicate Draw click while a job is in progress");
    return;
  }
  let baseUrl;
  try { baseUrl = baseUrlFromEndpoint(); } catch (error) { showToast(error.message, "error"); return; }
  const filename = autoFileName();
  const gcode = generateGcode();
  // Only an unchanged gallery drawing earns a popularity print. Once edited,
  // the canvas is an independent draft and must not mutate the source record.
  const galleryDrawingForPrint = state.galleryDrawing && !state.galleryCopyDirty
    ? { ...state.galleryDrawing }
    : null;
  const jobId = filename.replace(/\.gcode$/, "");
  logLine("JOB", `${jobId} queued: ${gcode.split("\n").length} lines, ${state.strokes.length} strokes, ${Math.round(gcode.length / 1024)} KB, start=${$("#startAfterUpload").checked}`);

  state.sendInProgress = true;
  drawButton.disabled = true;
  drawButton.querySelector(".draw-button-word").textContent = "Sending…";
  setMachineStatus("Uploading job…", "is-busy");
  try {
    await connectToDuet(baseUrl);
    // rr_upload expects the raw G-code in the POST body — not multipart form data.
    const upload = await uploadGcode(baseUrl, filename, gcode, jobId);

    if ($("#startAfterUpload").checked) {
      setMachineStatus("Starting job…", "is-busy");
      // M32 launches the uploaded SD-card job. Supplying it via rr_gcode keeps
      // the file upload itself compatible with RepRapFirmware's raw POST API.
      // RRF's M32 takes the filename as a plain quoted string — a P parameter
      // makes it look for a file literally named `P"…"`.
      const runUrl = new URL(`${baseUrl}/rr_gcode`);
      runUrl.searchParams.set("gcode", `M32 "0:/gcodes/${filename}"`);
      logLine("JOB", `${jobId} dispatching M32 after upload ${upload.confirmed ? "confirmation" : "barrier"}`);
      // M32 is intentionally sent once. Retrying after a reset could restart an
      // already-running plot; the warm-up and upload barriers avoid the stale
      // connection that used to make Firefox lose this request.
      let runResult;
      try {
        runResult = await requestDuet(runUrl, { method: "GET", idempotent: false, maxAttempts: 1 });
      } catch (error) {
        logLine("JOB", `${jobId} M32 response lost: ${error.name || "Error"}: ${error.message || error}`);
        throw new Error("The board's start response was lost. Do not click Draw again until you check Duet Web Control; the job may already be running.");
      }
      if (!runResult.opaque && runResult.err && runResult.err !== 0) throw new Error("Duet could not start the uploaded job.");
      logLine("JOB", `${jobId} M32 ${runResult.opaque ? "dispatched with opaque response" : "accepted"}`);
      setMachineStatus("Job started", "is-connected");
      showToast(upload.opaque ? `${filename} uploaded; start command dispatched.` : `${filename} verified and started.`);
      void recordGalleryPrint(galleryDrawingForPrint);
    } else {
      setMachineStatus("Job uploaded", "is-connected");
      showToast(upload.opaque ? `${filename} uploaded after completion barrier.` : `${filename} verified in 0:/gcodes/.`);
    }
  } catch (error) {
    logLine("JOB", `${jobId} failed: ${error.name || "Error"}: ${error.message || error}`);
    setMachineStatus("Send failed");
    showToast(error.message || "Could not send the drawing to the Duet.", "error");
  } finally {
    state.sendInProgress = false;
    drawButton.querySelector(".draw-button-word").textContent = "🖨️ Draw it!";
    drawButton.disabled = state.strokes.length === 0;
  }
}

function downloadGcode() {
  if (!state.strokes.length) return;
  const filename = autoFileName();
  const blob = new Blob([generateGcode()], { type: "text/plain;charset=utf-8" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
  URL.revokeObjectURL(link.href);
  showToast(`Saved ${filename}.`);
}

/* ---------- freehand input ---------- */

function snapshot() {
  state.undoStack.push(state.strokes.slice());
  if (state.undoStack.length > 50) state.undoStack.shift();
  state.redoStack = [];
}

function markGalleryCopyEdited() {
  if (!state.galleryDrawing || state.galleryCopyDirty) return;
  state.galleryCopyDirty = true;
  logLine("GALLERY", `working copy of ${state.galleryDrawing.id} changed; source drawing will not be updated`);
}

/* ---------- select tool: move/resize/rotate imported groups and placed text ---------- */

// Each import tags its strokes with one group id, so the select tool can
// grab the whole import as one object, like an image in a doc. Placed
// text blocks get their own prefix so they stay separate from imports,
// but they are selectable and transformable exactly like imports.
function nextGroupId(prefix = "import") {
  state.importSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${state.importSeq}`;
}

function groupBBox(strokes) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const stroke of strokes) for (const point of stroke) {
    if (point.x < minX) minX = point.x;
    if (point.x > maxX) maxX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.y > maxY) maxY = point.y;
  }
  if (!Number.isFinite(minX)) return null;
  return { minX, minY, maxX, maxY };
}

// The live selection, pruned to strokes still on the pane (undo/redo and
// loads replace state.strokes, which would leave stale references).
function selectionStrokes() {
  state.selection = state.selection.filter((stroke) => state.strokes.includes(stroke));
  return state.selection;
}

function clearSelection() {
  state.selection = [];
  state.selectDrag = null;
}

function selectStrokes(strokes) {
  state.selection = strokes.filter((stroke) => state.strokes.includes(stroke));
  state.selectDrag = null;
  render();
}

function groupOf(stroke) {
  return stroke.group ? state.strokes.filter((other) => other.group === stroke.group) : [stroke];
}

// Undo needs a deep copy here: a move/resize rewrites the selected
// strokes' points in place, so the shallow slice snapshot() takes would
// be mutated along with the live strokes. The entry also carries the
// bed size and the per-group selection-box frames (captureUndoState),
// so undoing a rotate or a bed-orientation toggle restores the box
// angle too.
function snapshotDeep() {
  state.undoStack.push(captureUndoState());
  if (state.undoStack.length > 50) state.undoStack.shift();
  state.redoStack = [];
}

function distanceToStroke(point, stroke) {
  let best = Infinity;
  for (let i = 0; i < stroke.length; i++) {
    const a = stroke[i];
    const b = stroke[i + 1] || a;
    const dx = b.x - a.x, dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    const t = lenSq ? Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lenSq)) : 0;
    const dist = Math.hypot(point.x - (a.x + dx * t), point.y - (a.y + dy * t));
    if (dist < best) best = dist;
  }
  return best;
}

// Selection grabs imported SVG paths and placed text blocks: freehand
// strokes and shapes are not objects to move around. Ungrouped strokes
// on top are skipped, so clicking through a scribble onto an import or
// a text block still selects the group underneath.
function selectableStrokeAt(point) {
  const threshold = 0.015;
  for (let i = state.strokes.length - 1; i >= 0; i--) {
    const stroke = state.strokes[i];
    if (!stroke.group || !(stroke.group.startsWith("import-") || stroke.group.startsWith("text-"))) continue;
    if (distanceToStroke(point, stroke) <= threshold) return stroke;
  }
  return null;
}

// The selection's rotation, in radians: the live angle while a drag is
// in progress, otherwise the angle stored for the selected group
// (0 when the group was never rotated).
function selectionAngle() {
  const drag = state.selectDrag;
  if (drag && drag.frame) return drag.frame.angle;
  const strokes = selectionStrokes();
  const group = strokes.length ? strokes[0].group : null;
  const frame = group ? state.groupFrames[group] : null;
  return frame ? frame.angle : 0;
}

// The selection box in the group's own frame, PowerPoint-style: the
// frame stored for the group (its angle, centre, and size in mm),
// projected to screen pixels. A group with no frame is unrotated and
// its box is the axis-aligned bounds of its strokes. While a drag is
// in progress the drag's live frame is used, so the box turns, moves,
// and grows with the group as it is dragged. The frame is stored
// explicitly (rather than derived from the points) because a move
// after a rotation leaves the points alone unable to say where the
// box's centre went.
function selectionGeometry() {
  const strokes = selectionStrokes();
  if (!strokes.length) return null;
  const { width, height } = physicalBed();
  const box = groupBBox(strokes);
  if (!box) return null;
  const drag = state.selectDrag;
  let frame = drag && drag.frame ? drag.frame : null;
  if (!frame) {
    const group = strokes[0].group;
    frame = group ? state.groupFrames[group] : null;
  }
  let cxMm, cyMm, wMm, hMm, angle;
  if (frame) {
    ({ cxMm, cyMm, wMm, hMm, angle } = frame);
  } else {
    cxMm = ((box.minX + box.maxX) / 2) * width;
    cyMm = ((box.minY + box.maxY) / 2) * height;
    wMm = (box.maxX - box.minX) * width;
    hMm = (box.maxY - box.minY) * height;
    angle = 0;
  }
  const cos = Math.cos(angle), sin = Math.sin(angle);
  // Local (u, v) in mm relative to the centre -> screen pixels, through
  // the display projection so the box turns with the paper in landscape
  // view instead of staying upright.
  const toScreen = (u, v) => projectPoint({
    x: (cxMm + u * cos - v * sin) / width,
    y: (cyMm + u * sin + v * cos) / height,
  });
  const hw = wMm / 2, hh = hMm / 2;
  const handles = [
    { id: "nw", ...toScreen(-hw, -hh) },
    { id: "n", ...toScreen(0, -hh) },
    { id: "ne", ...toScreen(hw, -hh) },
    { id: "e", ...toScreen(hw, 0) },
    { id: "se", ...toScreen(hw, hh) },
    { id: "s", ...toScreen(0, hh) },
    { id: "sw", ...toScreen(-hw, hh) },
    { id: "w", ...toScreen(-hw, 0) },
  ];
  const corners = [handles[0], handles[2], handles[4], handles[6]];
  const topY = Math.min(...corners.map((c) => c.y));
  const bottomY = Math.max(...corners.map((c) => c.y));
  // The handle sits 24 px beyond the top edge in the box's own frame,
  // flipping below the box when there is no room above it on the bed.
  const above = topY >= 32;
  // 24 screen px along the box's local up-axis, in mm: the local
  // v-axis runs down the display's vertical in portrait and across its
  // horizontal in landscape, so the scale swaps with the view.
  const viewSpan = bedOrientation() === "landscape" ? state.canvasWidth : state.canvasHeight;
  const offMm = 24 * height / Math.max(1, viewSpan);
  const edge = above ? handles[1] : handles[5];
  const rot = above ? toScreen(0, -hh - offMm) : toScreen(0, hh + offMm);
  return {
    box, angle, cxMm, cyMm, wMm, hMm,
    centre: toScreen(0, 0),
    handles, corners,
    rotation: { id: "rotate", x: rot.x, y: rot.y, edgeX: edge.x, edgeY: edge.y },
  };
}

// Selection handles in canvas pixels: corners scale both axes, edges one.
// Their positions follow the rotated box, so a rotated group keeps its
// handles on its own corners and edges.
function selectionHandles() {
  const geom = selectionGeometry();
  return geom ? geom.handles : [];
}

// Rotation handle, PowerPoint-style: a circle beyond the top edge of the
// selection (in the box's own frame), joined to it by a short line.
// Dragging it rotates the group about the centre of its bounding box.
function rotationHandle() {
  const geom = selectionGeometry();
  return geom ? geom.rotation : null;
}

function handleAt(screenPoint) {
  const rot = rotationHandle();
  if (rot && Math.abs(screenPoint.x - rot.x) <= 9 && Math.abs(screenPoint.y - rot.y) <= 9) return "rotate";
  for (const handle of selectionHandles()) {
    if (Math.abs(screenPoint.x - handle.x) <= 8 && Math.abs(screenPoint.y - handle.y) <= 8) return handle.id;
  }
  return null;
}

// Resize cursors follow the handle's outward direction on screen, so a
// rotated handle still points the way it resizes.
function handleCursor(handle) {
  if (handle === "rotate") return "grab";
  const geom = selectionGeometry();
  if (!geom) return "move";
  const pos = geom.handles.find((h) => h.id === handle);
  if (!pos) return "move";
  const deg = (Math.atan2(pos.y - geom.centre.y, pos.x - geom.centre.x) * 180 / Math.PI + 360) % 180;
  if (deg < 22.5 || deg >= 157.5) return "ew-resize";
  if (deg < 67.5) return "nwse-resize";
  if (deg < 112.5) return "ns-resize";
  return "nesw-resize";
}

// Start a move (handle null), resize, or rotate drag. The drag replays
// from the strokes as they were when the drag started, so every
// pointermove is an exact transform of the original, not an accumulation
// of deltas.
function beginSelectDrag(point, handle) {
  const strokes = selectionStrokes();
  const geom = selectionGeometry();
  if (!geom) return false;
  const box = geom.box;
  // Snapshot here, not in the caller: every drag starts from a deep
  // copy of the pre-drag pane, so undo restores it exactly.
  snapshotDeep();
  const { width, height } = physicalBed();
  const group = strokes[0].group;
  // The drag carries its own live copy of the group's box frame, so
  // the box turns, moves, and grows with the group while it is
  // dragged; endSelectDrag stores it back. A group with no frame is
  // unrotated, so a rotate or resize drag starts from its
  // axis-aligned bounds; a move needs no frame at all, since the
  // bounds follow the points.
  let frame = group ? state.groupFrames[group] : null;
  if (!frame && handle) frame = { angle: 0, cxMm: geom.cxMm, cyMm: geom.cyMm, wMm: geom.wMm, hMm: geom.hMm };
  // Rotation pivots on the centre of the bounding box, in mm so the
  // angle is true on screen even when the bed isn't square.
  const pivot = handle === "rotate"
    ? { x: geom.cxMm, y: geom.cyMm }
    : null;
  state.selectDrag = {
    handle,
    startPoint: point,
    box,
    angle: frame ? frame.angle : 0,
    baseAngle: frame ? frame.angle : 0,
    frame: frame ? { ...frame } : null,
    frameStart: frame ? { ...frame } : null,
    // Anchor is the corner/edge opposite the grabbed handle, in the
    // box's own frame (local mm relative to the centre); a move has no
    // anchor, and a rotation pivots on the centre instead. Resizing
    // scales along the box's own axes, so a rotated group keeps its
    // rotation while it grows.
    anchorLocal: handle && handle !== "rotate" ? resizeAnchorLocal(geom, handle) : null,
    pivot,
    startAngle: pivot ? Math.atan2(point.y * height - pivot.y, point.x * width - pivot.x) : 0,
    orig: strokes.map((stroke) => stroke.map((p) => ({ x: p.x, y: p.y }))),
  };
  return true;
}

// Opposite corner/edge of the grabbed handle, in local mm relative to
// the box centre: the anchor a resize scales about.
function resizeAnchorLocal(geom, handle) {
  const hw = geom.wMm / 2, hh = geom.hMm / 2;
  const ax = handle.includes("w") ? hw : handle.includes("e") ? -hw : 0;
  const ay = handle.includes("n") ? hh : handle.includes("s") ? -hh : 0;
  return { x: ax, y: ay };
}

function updateSelectDrag(point, shift = false) {
  const drag = state.selectDrag;
  if (!drag) return;
  const strokes = selectionStrokes();
  const { width, height } = physicalBed();
  if (drag.handle === "rotate") {
    // Rotate about the pivot, replayed from the drag-start points.
    // Shift snaps the rotation to the nearest 15 degrees. The live
    // angle is kept on the drag so the selection box turns with the
    // group while it is dragged; endSelectDrag stores it per group.
    let delta = Math.atan2(point.y * height - drag.pivot.y, point.x * width - drag.pivot.x) - drag.startAngle;
    delta = Math.atan2(Math.sin(delta), Math.cos(delta));
    if (shift) {
      const step = Math.PI / 12;
      delta = Math.round(delta / step) * step;
    }
    drag.angle = drag.baseAngle + delta;
    if (drag.frame) drag.frame.angle = drag.angle;
    const cos = Math.cos(delta), sin = Math.sin(delta);
    strokes.forEach((stroke, index) => {
      const orig = drag.orig[index];
      for (let i = 0; i < stroke.length; i++) {
        const ox = orig[i].x * width - drag.pivot.x, oy = orig[i].y * height - drag.pivot.y;
        stroke[i].x = (drag.pivot.x + ox * cos - oy * sin) / width;
        stroke[i].y = (drag.pivot.y + ox * sin + oy * cos) / height;
      }
    });
    return;
  }
  let dx = 0, dy = 0, sx = 1, sy = 1;
  if (!drag.handle) {
    // Move: the group may hang off the bed, as long as part of it stays
    // on — at least 10% of its own width/height (and at least ~1% of the
    // bed, so a hairline still counts as on the page).
    const minOverlapX = Math.max(0.1 * (drag.box.maxX - drag.box.minX), 0.01);
    const minOverlapY = Math.max(0.1 * (drag.box.maxY - drag.box.minY), 0.01);
    dx = Math.max(minOverlapX - drag.box.maxX, Math.min(1 - minOverlapX - drag.box.minX, point.x - drag.startPoint.x));
    dy = Math.max(minOverlapY - drag.box.maxY, Math.min(1 - minOverlapY - drag.box.minY, point.y - drag.startPoint.y));
    // The live frame follows the move, so the box tracks the group.
    if (drag.frame) {
      drag.frame.cxMm = drag.frameStart.cxMm + dx * width;
      drag.frame.cyMm = drag.frameStart.cyMm + dy * height;
    }
  } else {
    // Resize about the anchor, in the box's own frame: the pointer is
    // brought into local mm (relative to the centre, un-rotated), the
    // scale is worked out there, and each point is scaled about the
    // anchor in that frame and rotated back. Corners scale uniformly
    // (the axis that moved most wins); edges stretch one axis only.
    // The scale never flips or vanishes (0.05–10x), and the group may
    // grow off the bed as long as a strip of it stays on — if the
    // candidate scale would push it fully off, back off toward no change.
    const cos = Math.cos(drag.frameStart.angle), sin = Math.sin(drag.frameStart.angle);
    const toLocal = (px, py) => {
      const dx = px - drag.frameStart.cxMm, dy = py - drag.frameStart.cyMm;
      return { x: dx * cos + dy * sin, y: -dx * sin + dy * cos };
    };
    const anchor = drag.anchorLocal;
    const pointer = toLocal(point.x * width, point.y * height);
    const axisScale = (pointerValue, anchorValue, low, high) => {
      if (anchorValue === low) return (pointerValue - anchorValue) / (high - anchorValue);
      if (anchorValue === high) return (anchorValue - pointerValue) / (anchorValue - low);
      return 1;
    };
    const rawSx = axisScale(pointer.x, anchor.x, -drag.frameStart.wMm / 2, drag.frameStart.wMm / 2);
    const rawSy = axisScale(pointer.y, anchor.y, -drag.frameStart.hMm / 2, drag.frameStart.hMm / 2);
    const limitScale = (s) => Math.max(0.05, Math.min(10, s));
    if (drag.handle.length === 2) {
      const s = Math.abs(rawSx - 1) >= Math.abs(rawSy - 1) ? rawSx : rawSy;
      sx = limitScale(s);
      sy = limitScale(s);
    } else if (drag.handle === "e" || drag.handle === "w") {
      sx = limitScale(rawSx);
    } else {
      sy = limitScale(rawSy);
    }
    // The scaled box's corners, back in world mm, for the on-bed check.
    const scaledCorners = (testSx, testSy) => {
      const corners = [];
      for (const [cu, cv] of [[-drag.frameStart.wMm / 2, -drag.frameStart.hMm / 2], [drag.frameStart.wMm / 2, -drag.frameStart.hMm / 2], [drag.frameStart.wMm / 2, drag.frameStart.hMm / 2], [-drag.frameStart.wMm / 2, drag.frameStart.hMm / 2]]) {
        const su = anchor.x + (cu - anchor.x) * testSx;
        const sv = anchor.y + (cv - anchor.y) * testSy;
        corners.push({
          x: (drag.frameStart.cxMm + su * cos - sv * sin) / width,
          y: (drag.frameStart.cyMm + su * sin + sv * cos) / height,
        });
      }
      return corners;
    };
    const staysOnBed = (corners) => {
      const minX = Math.min(...corners.map((c) => c.x)), maxX = Math.max(...corners.map((c) => c.x));
      const minY = Math.min(...corners.map((c) => c.y)), maxY = Math.max(...corners.map((c) => c.y));
      return Math.min(maxX, 1) - Math.max(minX, 0) >= 0.05
        && Math.min(maxY, 1) - Math.max(minY, 0) >= 0.05;
    };
    if (!staysOnBed(scaledCorners(sx, sy)) && staysOnBed(scaledCorners(1, 1))) {
      let lo = 0, hi = 1; // t: 0 = candidate scale, 1 = no change (passes)
      for (let i = 0; i < 12; i++) {
        const mid = (lo + hi) / 2;
        if (staysOnBed(scaledCorners(1 + (sx - 1) * mid, 1 + (sy - 1) * mid))) hi = mid; else lo = mid;
      }
      sx = 1 + (sx - 1) * hi;
      sy = 1 + (sy - 1) * hi;
    }
    // The live frame follows the resize: the box grows about the
    // anchor in its own frame, so its centre shifts with it.
    if (drag.frame) {
      const f = drag.frameStart;
      const lu = anchor.x * (1 - sx);
      const lv = anchor.y * (1 - sy);
      drag.frame.wMm = f.wMm * sx;
      drag.frame.hMm = f.hMm * sy;
      drag.frame.cxMm = f.cxMm + lu * cos - lv * sin;
      drag.frame.cyMm = f.cyMm + lu * sin + lv * cos;
    }
  }
  strokes.forEach((stroke, index) => {
    const orig = drag.orig[index];
    for (let i = 0; i < stroke.length; i++) {
      const ox = orig[i].x * width, oy = orig[i].y * height;
      let nx, ny;
      if (!drag.handle) {
        // Move: translate in world mm.
        nx = ox + dx * width;
        ny = oy + dy * height;
      } else {
        // Resize: scale about the anchor in the box's own frame.
        const f = drag.frameStart;
        const cos = Math.cos(f.angle), sin = Math.sin(f.angle);
        const lx = (ox - f.cxMm) * cos + (oy - f.cyMm) * sin;
        const ly = -(ox - f.cxMm) * sin + (oy - f.cyMm) * cos;
        const su = drag.anchorLocal.x + (lx - drag.anchorLocal.x) * sx;
        const sv = drag.anchorLocal.y + (ly - drag.anchorLocal.y) * sy;
        nx = f.cxMm + su * cos - sv * sin;
        ny = f.cyMm + su * sin + sv * cos;
      }
      // No clamp to [0,1]: points may sit off the bed, and only the
      // on-bed part plots (generateGcode clips). The move/resize clamps
      // above are what keep part of the group on the page.
      stroke[i].x = nx / width;
      stroke[i].y = ny / height;
    }
  });
}

function endSelectDrag() {
  const drag = state.selectDrag;
  // A finished drag stores the group's box frame back, so the box
  // keeps the group's new angle, position, and size when it is
  // selected again later (and undo, which restores the pre-drag
  // snapshot, restores the old frame with it).
  if (drag && drag.frame) {
    const strokes = selectionStrokes();
    const group = strokes.length ? strokes[0].group : null;
    if (group) {
      const angle = Math.atan2(Math.sin(drag.frame.angle), Math.cos(drag.frame.angle));
      state.groupFrames[group] = { ...drag.frame, angle };
    }
  }
  state.selectDrag = null;
  render();
  updateUi();
}

function deleteSelection() {
  const strokes = selectionStrokes();
  if (!strokes.length) return;
  snapshotDeep();
  markGalleryCopyEdited();
  state.strokes = state.strokes.filter((stroke) => !strokes.includes(stroke));
  clearSelection();
  render();
  updateUi();
}

// Arrow keys nudge the selection, PowerPoint-style: 0.2 mm, or 2 mm
// with Shift. The move is clamped like a drag so the group can't be
// nudged entirely off the bed.
function nudgeSelection(dxMm, dyMm) {
  const strokes = selectionStrokes();
  const box = groupBBox(strokes);
  if (!box) return;
  const { width, height } = physicalBed();
  const minOverlapX = Math.max(0.1 * (box.maxX - box.minX), 0.01);
  const minOverlapY = Math.max(0.1 * (box.maxY - box.minY), 0.01);
  const dx = Math.max(minOverlapX - box.maxX, Math.min(1 - minOverlapX - box.minX, dxMm / width));
  const dy = Math.max(minOverlapY - box.maxY, Math.min(1 - minOverlapY - box.minY, dyMm / height));
  if (!dx && !dy) return;
  snapshotDeep();
  markGalleryCopyEdited();
  for (const stroke of strokes) for (const point of stroke) { point.x += dx; point.y += dy; }
  // The live frame follows the move, so the box tracks the group — a
  // nudge used to move the drawing out of its own selection box,
  // because the frame centre never moved with the strokes.
  const movedGroups = new Set(strokes.map((s) => s.group).filter(Boolean));
  for (const group of movedGroups) {
    const frame = state.groupFrames[group];
    if (frame) { frame.cxMm += dx * width; frame.cyMm += dy * height; }
  }
  render();
  updateUi();
}

function addPoint(event) {
  const point = normalizedEventPoint(event);
  const last = state.activeStroke[state.activeStroke.length - 1];
  if (!last || distance(last, point) > 0.0014) state.activeStroke.push(point);
}

// Shift-hold constraint for the shape tools, computed in mm so a square
// is square on the bed (and on screen) even when the bed isn't square.
// rectangle/ellipse drag to a square/circle; lines snap to the nearest of
// 8 directions (0/45/90/... deg), preserving the drag length. `start` and
// `end` are normalized canvas points; width/height are the bed size in mm.
function shiftConstrain(tool, start, end, width, height) {
  const sx = start.x * width, sy = start.y * height;
  const ex = end.x * width, ey = end.y * height;
  const dx = ex - sx, dy = ey - sy;
  let cx, cy;
  if (tool === "line") {
    const len = Math.hypot(dx, dy);
    if (len === 0) return end;
    const snapped = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
    cx = sx + len * Math.cos(snapped);
    cy = sy + len * Math.sin(snapped);
  } else {
    // rectangle / ellipse: square bounding box, side = the longer drag
    // axis, extending in the drag direction.
    const side = Math.max(Math.abs(dx), Math.abs(dy));
    cx = sx + (dx >= 0 ? side : -side);
    cy = sy + (dy >= 0 ? side : -side);
  }
  return { x: cx / width, y: cy / height };
}

function shapeStroke(tool, start, end, shift = false) {
  if (shift && (tool === "line" || tool === "rectangle" || tool === "ellipse")) {
    const { width, height } = physicalBed();
    end = shiftConstrain(tool, start, end, width, height);
  }
  let points;
  if (tool === "line") {
    points = [start, end];
  } else if (tool === "rectangle") {
    points = [
      start,
      { x: end.x, y: start.y },
      end,
      { x: start.x, y: end.y },
      start,
    ];
  } else {
    const centerX = (start.x + end.x) / 2;
    const centerY = (start.y + end.y) / 2;
    const radiusX = Math.abs(end.x - start.x) / 2;
    const radiusY = Math.abs(end.y - start.y) / 2;
    points = Array.from({ length: 65 }, (_, index) => {
      const angle = index / 64 * Math.PI * 2;
      return { x: centerX + Math.cos(angle) * radiusX, y: centerY + Math.sin(angle) * radiusY };
    });
  }
  points.shape = true;
  points.color = markerPalette[activeMarker];
  return points;
}

// Convert a string to plotter strokes using a vendored Hershey single-line
// font (`font` is one entry of PlotterHershey.fonts). `sizeMm` is the cap
// height in mm; the text's top-left lands at `origin` (normalized). Each
// Hershey stroke becomes one app stroke (shape=true, so it is plotted as
// drawn, not freehand-smoothed). Characters are laid out left to right by
// their advance; an unknown character falls back to '?' then a space.
function textStrokes(text, font, sizeMm, origin, width, height) {
  if (!font || !text) return [];
  const hGlyph = font["H"];
  let capH = 21;
  if (hGlyph && hGlyph.s.length) {
    const ys = hGlyph.s.flat().map((point) => point[1]);
    if (ys.length) capH = Math.max(...ys) - Math.min(...ys);
  }
  if (!(capH > 0)) capH = 21;
  const scale = sizeMm / capH; // mm per Hershey unit
  const laidOut = [];
  let penX = 0;
  for (const ch of text) {
    const glyph = font[ch] || font["?"];
    if (!glyph) { penX += 16; continue; }
    for (const stroke of glyph.s) {
      laidOut.push(stroke.map(([x, y]) => [x + penX - glyph.l, y]));
    }
    penX += glyph.a;
  }
  if (!laidOut.length) return [];
  let minX = Infinity, minY = Infinity;
  for (const stroke of laidOut) for (const [x, y] of stroke) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
  }
  return laidOut.map((stroke) => {
    const points = stroke.map(([x, y]) => ({
      x: origin.x + (x - minX) * scale / width,
      y: origin.y + (y - minY) * scale / height,
    }));
    points.shape = true;
    return points;
  });
}

// Rotate normalized strokes 90° clockwise as seen on screen, around
// a normalized centre, working in millimetres so the non-square bed
// doesn't skew the turn. When text is placed in landscape view the
// paper is turned, so text laid out the usual way (left-to-right in
// the portrait frame) would read vertically on screen; turning it
// clockwise in the portrait frame makes it read horizontally.
function rotateStrokesCW(strokes, centre) {
  const { width, height } = physicalBed();
  const cx = centre.x * width, cy = centre.y * height;
  for (const stroke of strokes) {
    for (const point of stroke) {
      const mx = point.x * width, my = point.y * height;
      point.x = (cx - (my - cy)) / width;
      point.y = (cy + (mx - cx)) / height;
    }
  }
  return strokes;
}

// Outline fonts for the text tool: bundled TeX Gyre Adventor (GUST Font
// License, vendor/GUST-FONT-LICENSE.txt), system fonts through the Local
// Font Access API (Chrome/Edge desktop, permission-gated), and uploaded
// font files as the everywhere fallback. All parse through the vendored
// opentype.js, loaded lazily on first use so line-font-only sessions
// never pay for it. Parsed fonts cache by select value; loading is
// async, so the preview is null until the font arrives and then
// refreshes in place.
const BUNDLED_OUTLINE_FONTS = {
  "adventor": "vendor/texgyreadventor-regular.otf",
  "adventor-bold": "vendor/texgyreadventor-bold.otf",
  "adventor-italic": "vendor/texgyreadventor-italic.otf",
  "adventor-bolditalic": "vendor/texgyreadventor-bolditalic.otf",
};
const outlineFontCache = new Map(); // select value -> { font, promise }
let systemFontData = null; // FontData[] from queryLocalFonts, once granted
let uploadedFontSeq = 0;
let lastTextFontValue = "futural";
let opentypePromise = null;

function isOutlineFontValue(value) {
  return value in BUNDLED_OUTLINE_FONTS || value.startsWith("system:") || value.startsWith("upload:");
}

function ensureOpentype() {
  if (window.opentype) return Promise.resolve(window.opentype);
  if (!opentypePromise) {
    opentypePromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "vendor/opentype.min.js";
      script.onload = () => resolve(window.opentype);
      script.onerror = () => { opentypePromise = null; reject(new Error("Could not load the font parser.")); };
      document.head.append(script);
    });
  }
  return opentypePromise;
}

async function parseOutlineFont(buffer) {
  const opentype = await ensureOpentype();
  return opentype.parse(buffer);
}

function refreshTextPreview() {
  if (state.drawingTool !== "text" || !state.textPreviewPoint) return;
  state.textPreview = textPreviewStrokes(state.textPreviewPoint);
  render();
}

// The parsed font for a select value, or null while it loads (the load
// refreshes the preview when it lands). Uploaded fonts are already
// parsed and stored in the cache by the upload handler.
function outlineFontFor(value) {
  const cached = outlineFontCache.get(value);
  if (cached) return cached.font;
  const entry = { font: null, promise: null };
  outlineFontCache.set(value, entry);
  entry.promise = (async () => {
    let buffer;
    if (value in BUNDLED_OUTLINE_FONTS) {
      const response = await fetch(BUNDLED_OUTLINE_FONTS[value]);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      buffer = await response.arrayBuffer();
    } else if (value.startsWith("system:")) {
      const fontData = (systemFontData || []).find((f) => f.postscriptName === value.slice(7));
      if (!fontData) throw new Error("That system font is no longer available.");
      buffer = await (await fontData.blob()).arrayBuffer();
    } else {
      throw new Error("Unknown font.");
    }
    entry.font = await parseOutlineFont(buffer);
    refreshTextPreview();
    return entry.font;
  })().catch((error) => {
    outlineFontCache.delete(value);
    showToast(`Could not load that font: ${error.message || error}`, "error");
    return null;
  });
  return null;
}

// Hatched-fill outline text: rasterize the glyph outlines onto the fill
// raster in bed coordinates and run the same connected hatch the SVG
// importer uses, plus the outlines themselves as the perimeter. Cached
// by text/font/size/bed and translated to the hover point, so moving
// the mouse does not re-rasterize on every move.
let hatchedTextCache = null;
function hatchedOutlineStrokes(polylinesMm, origin, width, height, cacheKey) {
  if (hatchedTextCache && hatchedTextCache.key === cacheKey) {
    const dx = origin.x - hatchedTextCache.origin.x;
    const dy = origin.y - hatchedTextCache.origin.y;
    return hatchedTextCache.strokes.map((stroke) => {
      const points = stroke.map((point) => ({ x: point.x + dx, y: point.y + dy }));
      points.shape = true;
      return points;
    });
  }
  const outlines = polylinesMm.map((line) => line.map(([x, y]) => ({
    x: origin.x + x / width,
    y: origin.y + y / height,
  })));
  const size = FILL_RASTER;
  const raster = document.createElement("canvas");
  raster.width = size;
  raster.height = size;
  const context = raster.getContext("2d", { willReadFrequently: true });
  context.beginPath();
  for (const line of outlines) {
    context.moveTo(line[0].x * size, line[0].y * size);
    for (let i = 1; i < line.length; i++) context.lineTo(line[i].x * size, line[i].y * size);
    context.closePath();
  }
  context.fillStyle = "#000";
  context.fill("evenodd");
  const data = context.getImageData(0, 0, size, size).data;
  const mask = new Uint8Array(size * size);
  const alpha = new Uint8Array(size * size);
  for (let i = 0; i < mask.length; i++) {
    mask[i] = data[i * 4 + 3] > 127 ? 1 : 0;
    alpha[i] = data[i * 4 + 3];
  }
  const strokes = [];
  for (const path of svgFillStrokes(mask, outlines, alpha, 127)) {
    path.shape = true;
    strokes.push(path);
  }
  for (const line of outlines) {
    line.shape = true;
    strokes.push(line);
  }
  hatchedTextCache = { key: cacheKey, origin: { ...origin }, strokes };
  // Return copies: placed strokes get group/color assigned and may be
  // dragged, which must not mutate the cache.
  return strokes.map((stroke) => {
    const points = stroke.map((point) => ({ ...point }));
    points.shape = true;
    return points;
  });
}

function outlineTextStrokes(text, value, sizeMm, origin, width, height) {
  const font = outlineFontFor(value);
  if (!font || !window.PlotterTextFonts) return [];
  const polylinesMm = window.PlotterTextFonts.outlineText(font, text, sizeMm);
  if (!polylinesMm.length) return [];
  if ($("#textFill").value === "hatched") {
    return hatchedOutlineStrokes(polylinesMm, origin, width, height,
      JSON.stringify([value, text, sizeMm, width, height]));
  }
  return polylinesMm.map((line) => {
    const points = line.map(([x, y]) => ({
      x: origin.x + x / width,
      y: origin.y + y / height,
    }));
    points.shape = true;
    return points;
  });
}

// Populate the font menu with the user's installed fonts. Needs the
// Local Font Access API (Chrome/Edge desktop) and its permission
// prompt; anywhere else, uploading a font file is the path.
async function loadSystemFonts() {
  if (!window.queryLocalFonts) {
    showToast("System font access needs Chrome or Edge on desktop. Upload a font file instead.", "error");
    return;
  }
  let fonts;
  try {
    fonts = await window.queryLocalFonts();
  } catch {
    showToast("System font access was not granted. Upload a font file instead.", "error");
    return;
  }
  systemFontData = fonts;
  const group = $("#textFontUserGroup");
  const uploadOption = group.querySelector('option[value="__upload"]');
  group.querySelector('option[value="__system"]')?.remove();
  const seen = new Set();
  const sorted = [...fonts].sort((a, b) =>
    a.family.localeCompare(b.family) || a.style.localeCompare(b.style));
  for (const fontData of sorted) {
    if (!fontData.postscriptName || seen.has(fontData.postscriptName)) continue;
    seen.add(fontData.postscriptName);
    const option = document.createElement("option");
    option.value = `system:${fontData.postscriptName}`;
    option.textContent = fontData.fullName || fontData.postscriptName;
    group.insertBefore(option, uploadOption);
  }
  showToast(`${seen.size} system fonts loaded — pick one from the Font menu.`);
  logLine("TEXT", `loaded ${seen.size} system fonts`);
}

async function loadUploadedFont(file) {
  try {
    const font = await parseOutlineFont(await file.arrayBuffer());
    const name = (font.names && font.names.fullName && font.names.fullName.en) || file.name;
    const value = `upload:${++uploadedFontSeq}`;
    outlineFontCache.set(value, { font, promise: Promise.resolve(font) });
    const group = $("#textFontUserGroup");
    const option = document.createElement("option");
    option.value = value;
    option.textContent = name;
    group.insertBefore(option, group.querySelector('option[value="__upload"]'));
    $("#textFont").value = value;
    lastTextFontValue = value;
    refreshTextPreview();
    showToast(`Font loaded: ${name}`);
  } catch (error) {
    showToast(`Could not read that font file: ${error.message || error}`, "error");
  }
}

// The text strokes that would land at `point` with the current text,
// font, and size inputs, in the active marker color. Null when there is
// nothing to place. Shared by the hover preview and the click-to-place.
function textPreviewStrokes(point) {
  const text = $("#textInput").value;
  if (!text.trim()) return null;
  const fontValue = $("#textFont").value;
  const sizeMm = safeNumber($("#textSize").value, 10, 1);
  const { width, height } = physicalBed();
  const strokes = isOutlineFontValue(fontValue)
    ? outlineTextStrokes(text, fontValue, sizeMm, point, width, height)
    : textStrokes(text, window.PlotterHershey && window.PlotterHershey.fonts[fontValue],
        sizeMm, point, width, height);
  if (!strokes.length) return null;
  // In landscape view the paper is turned, so text laid out
  // left-to-right in the portrait frame would read vertically on
  // screen. Turn it clockwise in the portrait frame so it reads
  // horizontally in landscape view.
  if (bedOrientation() === "landscape") rotateStrokesCW(strokes, point);
  for (const stroke of strokes) stroke.color = markerPalette[activeMarker];
  return strokes;
}

function eraseStrokeAt(stroke, center) {
  if (!stroke.length) return null;
  const sampleSpacing = ERASER_RADIUS / 3;
  const samples = [stroke[0]];
  for (let index = 1; index < stroke.length; index += 1) {
    const start = stroke[index - 1];
    const end = stroke[index];
    const steps = Math.max(1, Math.ceil(distance(start, end) / sampleSpacing));
    for (let step = 1; step <= steps; step += 1) {
      const amount = step / steps;
      samples.push({
        x: start.x + (end.x - start.x) * amount,
        y: start.y + (end.y - start.y) * amount,
      });
    }
  }

  let touched = false;
  let currentPiece = [];
  const pieces = [];
  for (const point of samples) {
    if (distance(point, center) <= ERASER_RADIUS) {
      touched = true;
      if (currentPiece.length) pieces.push(currentPiece);
      currentPiece = [];
    } else {
      currentPiece.push(point);
    }
  }
  if (currentPiece.length) pieces.push(currentPiece);
  if (!touched) return null;
  for (const piece of pieces) {
    if (stroke.shape) piece.shape = true;
    if (stroke.squiggle) piece.squiggle = true;
    if (PlotterColor.isColor(stroke.color)) piece.color = stroke.color;
  }
  // The erased gap between fragments stays empty: tag them so the job
  // lifts instead of linking across where the user erased.
  return tagSplitPieces(pieces, "erase");
}

function eraseAt(point) {
  const nextStrokes = [];
  let changed = false;
  for (const stroke of state.strokes) {
    const pieces = eraseStrokeAt(stroke, point);
    if (pieces === null) nextStrokes.push(stroke);
    else {
      changed = true;
      nextStrokes.push(...pieces);
    }
  }
  if (!changed) return false;
  state.strokes = nextStrokes;
  state.eraserChanged = true;
  markGalleryCopyEdited();
  return true;
}

function eraseTo(point) {
  const start = state.eraserLastPoint || point;
  const steps = Math.max(1, Math.ceil(distance(start, point) / (ERASER_RADIUS / 2)));
  let changed = false;
  for (let step = 1; step <= steps; step += 1) {
    const amount = step / steps;
    changed = eraseAt({
      x: start.x + (point.x - start.x) * amount,
      y: start.y + (point.y - start.y) * amount,
    }) || changed;
  }
  state.eraserLastPoint = point;
  if (changed) {
    render();
    updateUi();
  }
}

function finishErasing(event) {
  if (!state.eraserStartStrokes) return;
  if (event && event.type !== "pointercancel") eraseTo(normalizedEventPoint(event));
  if (event && canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
  if (state.eraserChanged) {
    state.undoStack.push(state.eraserStartStrokes);
    if (state.undoStack.length > 50) state.undoStack.shift();
    state.redoStack = [];
  }
  state.eraserStartStrokes = null;
  state.eraserLastPoint = null;
  state.eraserChanged = false;
  updateUi();
}

/* ---------- fill (diagonal hatch) ---------- */

// Strokes rasterized as region boundaries. Drawn thicker than on screen so
// anti-aliased diagonals can't leak the flood fill. Returns the binary
// covered mask plus the raw alpha, so the hatch can place its endpoints
// at the true (sub-pixel) boundary instead of a pixel staircase.
function fillCoverageMask() {
  const size = FILL_RASTER;
  const raster = document.createElement("canvas");
  raster.width = size;
  raster.height = size;
  const rasterCtx = raster.getContext("2d", { willReadFrequently: true });
  for (const stroke of state.strokes) drawStrokeOn(rasterCtx, size, stroke, 4);
  const { data } = rasterCtx.getImageData(0, 0, size, size);
  const covered = new Uint8Array(size * size);
  const alpha = new Uint8Array(size * size);
  for (let index = 0; index < covered.length; index += 1) {
    alpha[index] = data[index * 4 + 3];
    covered[index] = alpha[index] > 32 ? 1 : 0;
  }
  return { covered, alpha };
}

// 4-connected flood fill from the tapped pixel; returns the region mask, or
// null when the tap landed on a stroke.
function floodRegion(covered, startX, startY) {
  const size = FILL_RASTER;
  const start = startY * size + startX;
  if (covered[start]) return null;
  const inside = new Uint8Array(size * size);
  const stack = [start];
  inside[start] = 1;
  while (stack.length) {
    const index = stack.pop();
    const x = index % size;
    const neighbors = [x > 0 ? index - 1 : -1, x < size - 1 ? index + 1 : -1, index - size, index + size];
    for (const neighbor of neighbors) {
      if (neighbor >= 0 && neighbor < inside.length && !inside[neighbor] && !covered[neighbor]) {
        inside[neighbor] = 1;
        stack.push(neighbor);
      }
    }
  }
  return inside;
}


function hatchStrokes(inside, alpha = null) {
  return PlotterFill.hatchStrokes(inside, FILL_RASTER, FILL_SPACING, FILL_EDGE_GAP, FILL_CONNECT_MAX, alpha);
}


function svgFillStrokes(inside, outlines, alpha, boundary) {
  return PlotterFill.svgFillStrokes(inside, FILL_RASTER, FILL_SPACING, FILL_EDGE_GAP, FILL_CONNECT_MAX, outlines, alpha, boundary);
}

function fillAt(point) {
  const size = FILL_RASTER;
  const x = Math.min(size - 1, Math.floor(point.x * size));
  const y = Math.min(size - 1, Math.floor(point.y * size));
  const { covered, alpha } = fillCoverageMask();
  const inside = floodRegion(covered, x, y);
  // Raster hatch only, with sub-pixel edges: the run endpoints land on
  // the true (anti-aliased) boundary instead of a pixel staircase, so
  // the fill hugs the wall smoothly. No vector path: the raster hatch
  // is the only fill, and it cannot hang on a curved hole boundary.
  let hatch = [];
  if (inside) {
    hatch = hatchStrokes(inside, alpha);
  }
  if (!hatch.length) {
    showToast("Tap an open area to fill it.", "error");
    return;
  }
  snapshot();
  markGalleryCopyEdited();
  for (const stroke of hatch) stroke.color = markerPalette[activeMarker];
  state.strokes = state.strokes.concat(hatch);
  render();
  updateUi();
  logLine("DRAW", `fill added ${hatch.length} hatch lines`);
}

function setDrawingTool(tool) {
  if (!["select", "pencil", "line", "rectangle", "ellipse", "fill", "eraser", "text"].includes(tool)) return;
  state.drawingTool = tool;
  state.textPreview = null;
  state.textPreviewPoint = null;
  const hadSelection = state.selection.length > 0;
  clearSelection();
  canvas.style.cursor = "";
  plottingBed.classList.toggle("using-eraser", tool === "eraser");
  $("#textOptions").classList.toggle("hidden", tool !== "text");
  for (const button of $$('[data-drawing-tool]')) {
    const active = button.dataset.drawingTool === tool;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  }
  if (hadSelection) render();
  logLine("DRAW", `tool=${tool}`);
}

canvas.addEventListener("pointerdown", (event) => {
  if (state.sourceImage) return;
  if (event.button !== undefined && event.button !== 0) return;
  event.preventDefault();
  canvas.setPointerCapture(event.pointerId);
  const point = normalizedEventPoint(event);
  if (state.drawingTool === "select") {
    const bounds = canvas.getBoundingClientRect();
    const screenPoint = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
    const handle = handleAt(screenPoint);
    if (handle) {
      markGalleryCopyEdited();
      if (beginSelectDrag(point, handle)) { canvas.style.cursor = handleCursor(handle); render(); }
      return;
    }
    const hit = selectableStrokeAt(point);
    if (hit) {
      if (!selectionStrokes().includes(hit)) selectStrokes(groupOf(hit));
      markGalleryCopyEdited();
      if (beginSelectDrag(point, null)) { canvas.style.cursor = "move"; render(); }
      return;
    }
    clearSelection();
    render();
    return;
  }
  if (state.drawingTool === "eraser") {
    state.eraserStartStrokes = state.strokes;
    state.eraserLastPoint = point;
    state.eraserChanged = false;
    if (eraseAt(point)) {
      render();
      updateUi();
    }
    return;
  }
  if (state.drawingTool === "fill") {
    fillAt(point);
    return;
  }
  if (state.drawingTool === "text") {
    const text = $("#textInput").value;
    if (!text.trim()) { showToast("Type some text first.", "error"); return; }
    const strokes = textPreviewStrokes(point);
    if (!strokes) { showToast("Nothing to place.", "error"); return; }
    const textGroup = nextGroupId("text");
    for (const stroke of strokes) stroke.group = textGroup;
    state.textPreview = null;
    state.textPreviewPoint = null;
    snapshot();
    markGalleryCopyEdited();
    state.strokes = state.strokes.concat(strokes);
    // Placed text behaves like an import: switch to the select tool with
    // the new block selected, so it can be dragged, resized, and rotated
    // right away with the same handles.
    setDrawingTool("select");
    selectStrokes(strokes);
    render();
    updateUi();
    logLine("DRAW", `text placed ${strokes.length} strokes`);
    return;
  }
  state.shapeStart = point;
  state.activeStroke = state.drawingTool === "pencil" ? [point] : shapeStroke(state.drawingTool, point, point, event.shiftKey);
  state.activeStroke.color = markerPalette[activeMarker];
  updateUi();
  render();
});

canvas.addEventListener("pointermove", (event) => {
  if (state.selectDrag) {
    event.preventDefault();
    updateSelectDrag(normalizedEventPoint(event), event.shiftKey);
    render();
    return;
  }
  // Select tool: hover cursor shows what a click would do.
  if (state.drawingTool === "select" && !state.activeStroke) {
    const bounds = canvas.getBoundingClientRect();
    const handle = handleAt({ x: event.clientX - bounds.left, y: event.clientY - bounds.top });
    canvas.style.cursor = handle ? handleCursor(handle) : selectableStrokeAt(normalizedEventPoint(event)) ? "move" : "";
    return;
  }
  if (state.eraserStartStrokes) {
    event.preventDefault();
    const coalesced = event.getCoalescedEvents ? event.getCoalescedEvents() : [];
    for (const pointEvent of coalesced.length ? coalesced : [event]) eraseTo(normalizedEventPoint(pointEvent));
    return;
  }
  // Text tool: preview where the text will land while hovering.
  if (state.drawingTool === "text" && !state.activeStroke) {
    const point = normalizedEventPoint(event);
    state.textPreviewPoint = point;
    state.textPreview = textPreviewStrokes(point);
    render();
    return;
  }
  if (!state.activeStroke) return;
  event.preventDefault();
  if (state.drawingTool === "pencil") {
    const coalesced = event.getCoalescedEvents ? event.getCoalescedEvents() : [];
    for (const pointEvent of coalesced.length ? coalesced : [event]) addPoint(pointEvent);
  } else {
    const color = state.activeStroke.color;
    state.activeStroke = shapeStroke(state.drawingTool, state.shapeStart, normalizedEventPoint(event), event.shiftKey);
    state.activeStroke.color = color;
  }
  render();
});

function finishStroke(event) {
  if (state.selectDrag) {
    if (event && canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
    endSelectDrag();
    return;
  }
  if (state.eraserStartStrokes) {
    finishErasing(event);
    return;
  }
  if (!state.activeStroke) return;
  if (event && canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
  snapshot();
  markGalleryCopyEdited();
  state.strokes = state.strokes.concat([state.activeStroke]);
  state.activeStroke = null;
  state.shapeStart = null;
  render();
  updateUi();
}

canvas.addEventListener("pointerup", finishStroke);
canvas.addEventListener("pointercancel", finishStroke);
canvas.addEventListener("pointerleave", () => {
  if (state.textPreview || state.textPreviewPoint) {
    state.textPreview = null;
    state.textPreviewPoint = null;
    render();
  }
});

for (const button of $$('[data-drawing-tool]')) {
  button.addEventListener("click", () => setDrawingTool(button.dataset.drawingTool));
}

// The font menu's last two entries are actions, not fonts: loading the
// system font list (permission-gated) and uploading a font file. Both
// revert the menu to the previous font until a real font is picked.
$("#textFont").addEventListener("change", (event) => {
  const value = event.target.value;
  if (value === "__system") {
    event.target.value = lastTextFontValue;
    loadSystemFonts();
  } else if (value === "__upload") {
    event.target.value = lastTextFontValue;
    $("#textFontFile").click();
  } else {
    lastTextFontValue = value;
    if (isOutlineFontValue(value)) outlineFontFor(value);
  }
});
$("#textFontFile").addEventListener("change", (event) => {
  const file = event.target.files[0];
  event.target.value = "";
  if (file) loadUploadedFont(file);
});

// Editing the text, font, or size refreshes the hover preview in place.
for (const input of [$("#textInput"), $("#textFont"), $("#textSize"), $("#textFill")]) {
  input.addEventListener("input", () => {
    if (state.drawingTool !== "text" || !state.textPreviewPoint) return;
    state.textPreview = textPreviewStrokes(state.textPreviewPoint);
    render();
  });
}

function undo() {
  if (!state.undoStack.length) return;
  markGalleryCopyEdited();
  clearSelection();
  state.redoStack.push(captureUndoState());
  restoreUndoState(state.undoStack.pop());
  render();
  updateUi();
}

function redo() {
  if (!state.redoStack.length) return;
  markGalleryCopyEdited();
  clearSelection();
  state.undoStack.push(captureUndoState());
  restoreUndoState(state.redoStack.pop());
  render();
  updateUi();
}

// Undo entries are usually plain stroke arrays (snapshot/snapshotDeep).
// Entries that also changed the bed size — the orientation toggle —
// carry the dimensions too, so undoing one restores the old bed size
// along with the old strokes; without that, the restored strokes would
// be stretched by the new bed.
function captureUndoState() {
  const { width, height } = dimensions();
  const frames = {};
  for (const [group, frame] of Object.entries(state.groupFrames)) frames[group] = { ...frame };
  return { strokes: cloneStrokes(state.strokes), width, height, frames };
}

function restoreUndoState(entry) {
  if (Array.isArray(entry)) { state.strokes = entry; return; }
  state.strokes = entry.strokes;
  if (entry.frames) {
    state.groupFrames = {};
    for (const [group, frame] of Object.entries(entry.frames)) state.groupFrames[group] = { ...frame };
  }
  $("#workWidth").value = entry.width;
  $("#workHeight").value = entry.height;
  updateBedAspect();
  saveAppSettings();
}

function clearDrawing() {
  if (!state.strokes.length) return;
  snapshot();
  markGalleryCopyEdited();
  clearSelection();
  state.strokes = [];
  setSquiggleSource(null);
  render();
  updateUi();
}

/* ---------- squiggle (after mitxela's plotterfun squiggle.js) ---------- */

function squiggleParams() {
  const limits = state.squigglePreset === "selfie" ? {
    lines: Number($("#sqLines").max) || SELFIE_SQUIGGLE_LIMITS.lines,
    amp: Number($("#sqAmp").max) || SELFIE_SQUIGGLE_LIMITS.amp,
  } : DEFAULT_SQUIGGLE_LIMITS;
  return {
    lineCount: Math.min(safeNumber($("#sqLines").value, 40, 1), limits.lines),
    frequency: safeNumber($("#sqFreq").value, 60, 1),
    amplitude: Math.min(safeNumber($("#sqAmp").value, 1.5, 0.1), limits.amp),
    brightness: Number($("#sqBright").value) || 0,
    contrast: Number($("#sqContrast").value) || 0,
    modulation: $("#sqMod").value,
    sizePercent: Math.min(safeNumber($("#sqSize").value, 100, 25), 100),
  };
}

// Brightness/contrast-adjusted darkness (0 = white, 255 = black) per pixel.
function pixelProcessor(image, brightness, contrast) {
  const { data, width } = image;
  const contrastFactor = (259 * (contrast + 255)) / (255 * (259 - contrast));
  return (x, y) => {
    const i = 4 * (Math.floor(x) + Math.floor(y) * width);
    const adjust = (value) => contrastFactor * (value - 128) + 128 + brightness;
    const b = 0.2125 * adjust(data[i]) + 0.7154 * adjust(data[i + 1]) + 0.0721 * adjust(data[i + 2]);
    return Math.max(255 - Math.max(b, 0), 0);
  };
}

// Vertical scanlines drawn as pure sine waves whose local frequency (FM)
// and/or amplitude (AM) follow image darkness. The y step adapts so every
// sine cycle gets at least 8 samples — a fixed step aliases at high
// frequency, which shows up as interference-looking noise, not clean waves.
function squiggleStrokes(image) {
  const { lineCount, frequency, amplitude, brightness, contrast, modulation, sizePercent } = squiggleParams();
  const getPixel = pixelProcessor(image, brightness, contrast);
  const { width, height } = image;
  // Narrow sources (portrait selfies) keep full height and sit centered
  // horizontally; the size slider shrinks the whole plot about the center.
  // Line count, wavelength, and amplitude all track the plotted extent so
  // stroke spacing and wave shape on paper match a full-size full-frame plot.
  const scale = sizePercent / 100;
  const aspect = Math.min(1, width / height);
  const xSpan = aspect * scale;
  const xOffset = (1 - xSpan) / 2;
  const yOffset = (1 - scale) / 2;
  const lineTotal = Math.max(1, Math.round(lineCount * xSpan));
  const spacing = width / lineTotal;
  // The frequency slider counts full sine cycles down a full page at black.
  const omegaMax = (2 * Math.PI * frequency * scale) / height; // rad per px
  const maxPhaseStep = Math.PI / 4;
  const strokes = [];

  // Transparent pixels (removed background) break a scanline into segments
  // so the pen lifts over them instead of drawing a flat line through.
  const alphaAt = (x, y) => image.data[4 * (Math.floor(x) + Math.floor(y) * width) + 3];

  for (let lineIndex = 0; lineIndex < lineTotal; lineIndex += 1) {
    const x = spacing * (lineIndex + 0.5);
    let phase = 0;
    let y = 0;
    let line = [];
    const flushLine = () => {
      if (line.length > 1) {
        line.squiggle = true;
        strokes.push(line);
      }
      line = [];
    };
    while (true) {
      const sampleY = Math.min(y, height - 1);
      const blank = alphaAt(x, sampleY) < 128;
      const z = blank ? 0 : getPixel(x, sampleY);
      if (blank) {
        flushLine();
      } else {
        const zAmp = modulation === "FM" ? 255 : z;
        const r = amplitude * zAmp / lineCount / scale;
        line.push({
          x: xOffset + xSpan * Math.max(0, Math.min(1, (x + Math.sin(phase) * r) / width)),
          y: yOffset + scale * (y / height),
        });
      }
      if (y >= height) break;
      const zFreq = modulation === "AM" ? 255 : z;
      const omega = omegaMax * zFreq / 255;
      const step = omega > 0 ? Math.min(3, Math.max(0.25, maxPhaseStep / omega)) : 3;
      y = Math.min(y + step, height);
      phase += omega * step;
    }
    flushLine();
  }
  return strokes;
}

function setSquiggleSource(image) {
  state.sourceImage = image;
  squigglePanel.classList.toggle("hidden", !image);
  if (image) $("#photoPanel").classList.add("hidden");
  $("#retakeButton").classList.toggle("hidden", !(image && state.squigglePreset === "selfie"));
}

function regenerateSquiggle() {
  if (!state.sourceImage) return;
  state.strokes = squiggleStrokes(state.sourceImage);
  for (const stroke of state.strokes) stroke.color = markerPalette[activeMarker];
  state.undoStack = [];
  state.redoStack = [];
  state.activeStroke = null;
  render();
  updateUi();
}

// Emoji are pure black-on-white; camera shots are soft and mid-gray, so the
// selfie preset trades in extra contrast and finer lines. The selfie factory
// values can be overridden from the admin panel (stored in localStorage).
const SQUIGGLE_PRESETS = {
  premade: { lines: 40, freq: 60, amp: 1.5, bright: 0, contrast: 0, mod: "both", size: 100 },
  selfie: { lines: 45, freq: 90, amp: 1.5, bright: 0, contrast: 40, mod: "AM", size: 100 },
};

const SELFIE_PRESET_KEY = "colorPlotter.selfiePreset";

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function getSelfiePreset() {
  let stored = {};
  try { stored = JSON.parse(localStorage.getItem(SELFIE_PRESET_KEY)) || {}; } catch { /* corrupted store */ }
  const factory = SQUIGGLE_PRESETS.selfie;
  const maxLines = clampNumber(stored.maxLines, 10, DEFAULT_SQUIGGLE_LIMITS.lines, SELFIE_SQUIGGLE_LIMITS.lines);
  const maxAmp = clampNumber(stored.maxAmp, 0.1, DEFAULT_SQUIGGLE_LIMITS.amp, SELFIE_SQUIGGLE_LIMITS.amp);
  return {
    maxLines,
    maxAmp,
    lines: clampNumber(stored.lines, 10, maxLines, factory.lines),
    freq: clampNumber(stored.freq, 20, 100, factory.freq),
    amp: clampNumber(stored.amp, 0.1, maxAmp, factory.amp),
    bright: clampNumber(stored.bright, -100, 100, factory.bright),
    contrast: clampNumber(stored.contrast, -100, 100, factory.contrast),
    mod: ["both", "AM", "FM"].includes(stored.mod) ? stored.mod : factory.mod,
    size: clampNumber(stored.size, 25, 100, factory.size),
  };
}

function applySquigglePreset(name) {
  state.squigglePreset = name;
  const preset = name === "selfie" ? getSelfiePreset() : SQUIGGLE_PRESETS[name];
  const limits = name === "selfie" ? { lines: preset.maxLines, amp: preset.maxAmp } : DEFAULT_SQUIGGLE_LIMITS;
  $("#sqLines").max = String(limits.lines);
  $("#sqAmp").max = String(limits.amp);
  for (const [slider, output, value] of [
    ["#sqLines", "#sqLinesValue", preset.lines], ["#sqFreq", "#sqFreqValue", preset.freq],
    ["#sqAmp", "#sqAmpValue", preset.amp], ["#sqBright", "#sqBrightValue", preset.bright],
    ["#sqContrast", "#sqContrastValue", preset.contrast], ["#sqSize", "#sqSizeValue", preset.size],
  ]) {
    $(slider).value = value;
    $(output).textContent = String(value);
  }
  $("#sqMod").value = preset.mod;
  $("#removeBgRow").classList.toggle("hidden", name !== "selfie");
}

function applySquiggleSource(image, preset = "premade") {
  logLine("APP", `squiggle source set (${preset} preset)`);
  clearGalleryDrawing();
  state.premadeSource = preset === "premade" ? "squiggle" : null;
  applySquigglePreset(preset);
  setSquiggleSource(image);
  showView("draw");
  regenerateSquiggle();
}

for (const [slider, output] of [
  ["#sqLines", "#sqLinesValue"], ["#sqFreq", "#sqFreqValue"], ["#sqAmp", "#sqAmpValue"],
  ["#sqBright", "#sqBrightValue"], ["#sqContrast", "#sqContrastValue"], ["#sqSize", "#sqSizeValue"],
]) {
  $(slider).addEventListener("input", () => {
    $(output).textContent = $(slider).value;
    regenerateSquiggle();
  });
}
$("#sqMod").addEventListener("change", regenerateSquiggle);

$("#sqReset").addEventListener("click", () => {
  applySquigglePreset(state.squigglePreset || "premade");
  regenerateSquiggle();
});

/* ---------- selfie ---------- */

let cameraStream = null;

async function startCamera() {
  $("#cameraError").classList.add("hidden");
  // Load and compile the segmentation model while the visitor lines up their
  // shot, so the first background-removal tap does not pay the cold-start cost.
  warmSegmenter().catch((error) => logLine("SELFIE", `segmenter warm-up failed: ${error.message || error}`));
  if (cameraStream) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    showCameraError("This browser can't open a camera. Try Chrome or Safari over HTTPS.");
    return;
  }
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 960 }, height: { ideal: 960 } },
      audio: false,
    });
    cameraVideo.srcObject = cameraStream;
  } catch {
    showCameraError("Could not open the camera. Check the browser's camera permission and try again.");
  }
}

function stopCamera() {
  if (!cameraStream) return;
  for (const track of cameraStream.getTracks()) track.stop();
  cameraStream = null;
  cameraVideo.srcObject = null;
}

function showCameraError(message) {
  const box = $("#cameraError");
  box.textContent = message;
  box.classList.remove("hidden");
}

// Mirrored center-crop of the live video, matching what the preview shows.
// 3:4 takes a portrait crop: full height, three quarters of the width.
function captureFrame() {
  const video = cameraVideo;
  const srcHeight = Math.min(video.videoWidth, video.videoHeight);
  const srcWidth = state.selfieSize === "3:4" ? srcHeight * 0.75 : srcHeight;
  const sx = (video.videoWidth - srcWidth) / 2;
  const sy = (video.videoHeight - srcHeight) / 2;
  const outWidth = Math.round(SOURCE_SIZE * (srcWidth / srcHeight));
  const frame = document.createElement("canvas");
  frame.width = outWidth;
  frame.height = SOURCE_SIZE;
  const frameCtx = frame.getContext("2d");
  frameCtx.translate(outWidth, 0);
  frameCtx.scale(-1, 1);
  frameCtx.drawImage(video, sx, sy, srcWidth, srcHeight, 0, 0, outWidth, SOURCE_SIZE);
  return frameCtx.getImageData(0, 0, outWidth, SOURCE_SIZE);
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ---------- background removal (on-device ML, vendored TF.js) ---------- */

const REMOVE_BG_KEY = "colorPlotter.removeBackground";
let segmenterPromise = null;
let segmenterWarmupPromise = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = resolve;
    script.onerror = () => reject(new Error(`could not load ${src}`));
    document.head.append(script);
  });
}

// Lazily loads the vendored TF.js runtime and the MediaPipe selfie
// segmentation model. Both arrive via plain script tags with the weights
// embedded, so this works offline and straight from file://.
function loadSegmenter() {
  segmenterPromise ||= (async () => {
    if (!window.tf) await loadScript("vendor/tf.min.js");
    if (!window.SELFIE_MODEL) await loadScript("vendor/selfie-model.js");
    const { modelJson, weightsBase64 } = window.SELFIE_MODEL;
    const binary = atob(weightsBase64);
    const weightData = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) weightData[i] = binary.charCodeAt(i);
    return tf.loadGraphModel({
      load: async () => ({
        modelTopology: modelJson.modelTopology,
        weightSpecs: modelJson.weightsManifest.flatMap((group) => group.weights),
        weightData: weightData.buffer,
      }),
    });
  })();
  segmenterPromise.catch(() => { segmenterPromise = null; }); // allow a retry after a failure
  return segmenterPromise;
}

// Run one dummy inference to initialize the TensorFlow backend and compile the
// model's kernels before a real selfie needs them.
function warmSegmenter() {
  segmenterWarmupPromise ||= (async () => {
    const model = await loadSegmenter();
    await tf.ready();
    const [, inputHeight, inputWidth] = model.inputs[0].shape;
    const outputs = tf.tidy(() => {
      const result = model.predict(tf.zeros([1, inputHeight, inputWidth, 3]));
      return Array.isArray(result) ? result : [result];
    });
    try {
      await Promise.all(outputs.map((output) => output.data()));
    } finally {
      for (const output of outputs) output.dispose();
    }
    return model;
  })();
  segmenterWarmupPromise.catch(() => { segmenterWarmupPromise = null; });
  return segmenterWarmupPromise;
}

// Person-probability mask for the photo, one float (0..1) per pixel.
async function personMask(image) {
  const model = await warmSegmenter();
  const [, inputHeight, inputWidth] = model.inputs[0].shape;
  const maskTensor = tf.tidy(() => {
    const input = tf.image.resizeBilinear(tf.browser.fromPixels(image), [inputHeight, inputWidth])
      .toFloat().div(255).expandDims(0);
    const output = model.predict(input);
    const channels = Array.isArray(output) ? output[0] : output;
    // The model emits [background, person] channels; keep the person one.
    const person = channels.squeeze([0]).slice([0, 0, 1], [-1, -1, 1]);
    return tf.image.resizeBilinear(person, [image.height, image.width]);
  });
  const values = await maskTensor.data();
  maskTensor.dispose();
  return values;
}

// Cached background-removed copy of the current capture, so the panel
// checkbox can flip back and forth without re-running the model.
async function removedSelfieImage() {
  if (state.selfieRemoved) return state.selfieRemoved;
  if (state.selfieRemovalPromise) return state.selfieRemovalPromise;
  const original = state.selfieOriginal;
  if (!original) return null;
  const removalPromise = (async () => {
    const copy = new ImageData(new Uint8ClampedArray(original.data), original.width, original.height);
    if (!(await removeBackground(copy)) || state.selfieOriginal !== original) return null;
    state.selfieRemoved = copy;
    return copy;
  })();
  state.selfieRemovalPromise = removalPromise;
  removalPromise.catch(() => {
    if (state.selfieRemovalPromise === removalPromise) state.selfieRemovalPromise = null;
  });
  return removalPromise;
}

// ML background removal: whites out low person-confidence pixels and marks
// them transparent, which the squiggler skips. Returns false when the mask
// looks untrustworthy (almost nobody or almost no background in frame).
async function removeBackground(image) {
  const mask = await personMask(image);
  const { width, height, data } = image;
  // Insurance against channel-order surprises: the subject sits in the
  // center of a selfie, so the center must outscore the corners.
  const at = (x, y) => mask[Math.floor(y) * width + Math.floor(x)];
  const centerScore = at(width / 2, height / 2) + at(width / 2, height * 0.4) + at(width * 0.4, height / 2);
  const cornerScore = at(2, 2) + at(width - 3, 2) + at(2, height * 0.3);
  const person = (index) => (centerScore >= cornerScore ? mask[index] : 1 - mask[index]);

  let kept = 0;
  for (let index = 0; index < width * height; index += 1) {
    if (person(index) >= 0.5) kept += 1;
  }
  const fraction = kept / (width * height);
  if (fraction < 0.08 || fraction > 0.92) return false;

  for (let index = 0; index < width * height; index += 1) {
    if (person(index) >= 0.5) continue;
    const i = index * 4;
    data[i] = 255;
    data[i + 1] = 255;
    data[i + 2] = 255;
    data[i + 3] = 0;
  }
  return true;
}

async function takeSelfie() {
  if (!cameraStream || cameraVideo.readyState < 2) {
    showToast("The camera isn't ready yet.", "error");
    return;
  }
  snapButton.disabled = true;
  const countdown = $("#countdown");
  countdown.classList.remove("hidden");
  for (const step of ["3", "2", "1"]) {
    countdown.textContent = step;
    countdown.classList.remove("tick");
    void countdown.offsetWidth; // restart the pop animation
    countdown.classList.add("tick");
    await wait(1000);
  }
  countdown.classList.add("hidden");

  const flash = $("#flash");
  flash.classList.add("snap");
  const image = captureFrame();
  state.selfieOriginal = image;
  state.selfieRemoved = null;
  state.selfieRemovalPromise = null;
  // Start removal during the shutter flash even when the toggle is off. The
  // result is cached, making a later first tap use already-started work.
  const removalPromise = removedSelfieImage();
  removalPromise.catch(() => {}); // handled if/when the visitor enables it
  await wait(350);
  flash.classList.remove("snap");
  let source = image;
  if (removeBackgroundToggle.checked) {
    try {
      const removed = await removalPromise;
      if (removed) source = removed;
      else {
        setRemoveBackgroundChecked(false);
        showToast("Couldn't pick out the background — keeping the whole photo.", "error");
      }
    } catch (error) {
      logLine("SELFIE", `background removal failed: ${error.message || error}`);
      setRemoveBackgroundChecked(false);
      showToast("Couldn't pick out the background — keeping the whole photo.", "error");
    }
  }
  snapButton.disabled = false;
  applySquiggleSource(source, "selfie");
}

snapButton.addEventListener("click", takeSelfie);
$("#retakeButton").addEventListener("click", () => showView("selfie"));

const SELFIE_SIZE_KEY = "colorPlotter.selfieSize";

function setSelfieSize(size) {
  state.selfieSize = size;
  $("#cameraWrap").classList.toggle("portrait", size === "3:4");
  for (const button of $$("#selfieSizeToggle button")) {
    button.classList.toggle("active", button.dataset.size === size);
  }
  try { localStorage.setItem(SELFIE_SIZE_KEY, size); } catch { /* private mode */ }
}

for (const button of $$("#selfieSizeToggle button")) {
  button.addEventListener("click", () => setSelfieSize(button.dataset.size));
}

setSelfieSize(localStorage.getItem(SELFIE_SIZE_KEY) === "square" ? "square" : "3:4");

const removeBackgroundToggle = $("#removeBackground");
removeBackgroundToggle.checked = localStorage.getItem(REMOVE_BG_KEY) === "1";

function setRemoveBackgroundChecked(checked) {
  removeBackgroundToggle.checked = checked;
  try { localStorage.setItem(REMOVE_BG_KEY, checked ? "1" : "0"); } catch { /* private mode */ }
}

// Flipping the checkbox re-processes the selfie already on the canvas.
removeBackgroundToggle.addEventListener("change", async () => {
  setRemoveBackgroundChecked(removeBackgroundToggle.checked);
  if (removeBackgroundToggle.checked) {
    warmSegmenter().catch((error) => logLine("SELFIE", `segmenter warm-up failed: ${error.message || error}`));
  }
  const original = state.selfieOriginal;
  if (!state.sourceImage || state.squigglePreset !== "selfie" || !original) return;
  if (!removeBackgroundToggle.checked) {
    setSquiggleSource(original);
    regenerateSquiggle();
    return;
  }
  try {
    const removed = await removedSelfieImage();
    if (state.selfieOriginal !== original || !removeBackgroundToggle.checked) return; // stale toggle
    if (!removed) {
      setRemoveBackgroundChecked(false);
      showToast("Couldn't pick out the background — keeping the whole photo.", "error");
      return;
    }
    setSquiggleSource(removed);
    regenerateSquiggle();
  } catch (error) {
    logLine("SELFIE", `background removal failed: ${error.message || error}`);
    setRemoveBackgroundChecked(false);
    showToast("Couldn't pick out the background — keeping the whole photo.", "error");
  }
});

/* ---------- premade pictures ---------- */

function parsePremadeGcode(gcode) {
  const rawStrokes = [];
  let activeStroke = null;
  let x = null;
  let y = null;
  const usesServoPenControl = /^\s*M280\b/im.test(gcode);
  let penDown = false;
  let marker = 0;

  function finishStroke() {
    if (activeStroke?.length > 1) { activeStroke.color = markerPalette[marker]; rawStrokes.push(activeStroke); }
    activeStroke = null;
  }

  for (const line of gcode.split(/\r?\n/)) {
    const toolMatch = line.match(/^\s*T([0-7])(?:\s|;|$)/i);
    if (toolMatch) { finishStroke(); marker = Number(toolMatch[1]); continue; }
    const servoMatch = line.match(/^\s*M280\b.*?\bS(-?(?:\d+\.?\d*|\.\d+))/i);
    if (usesServoPenControl && servoMatch) {
      const nextPenDown = Number(servoMatch[1]) >= 100;
      if (penDown && !nextPenDown) finishStroke();
      penDown = nextPenDown;
      if (penDown && Number.isFinite(x) && Number.isFinite(y)) activeStroke = [{ x, y }];
      continue;
    }

    const command = line.match(/^\s*(G0|G1)\b/i)?.[1]?.toUpperCase();
    if (!command) continue;
    // G-code permits adjacent addresses, e.g. `G1 X5.88Y10.88F10000`.
    // Do not require a word boundary before Y: the preceding X value ends in
    // a digit, which is also a word character.
    const xMatch = line.match(/X(-?(?:\d+\.?\d*|\.\d+))/i);
    const yMatch = line.match(/Y(-?(?:\d+\.?\d*|\.\d+))/i);
    if (xMatch) x = Number(xMatch[1]);
    if (yMatch) y = Number(yMatch[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const point = { x, y };

    if (usesServoPenControl) {
      if (!penDown) continue;
      if (!activeStroke) activeStroke = [point];
      else {
        const previous = activeStroke[activeStroke.length - 1];
        if (previous.x !== point.x || previous.y !== point.y) activeStroke.push(point);
      }
      continue;
    }

    if (command === "G0") {
      finishStroke();
      activeStroke = [point];
    } else if (activeStroke) {
      const previous = activeStroke[activeStroke.length - 1];
      if (previous.x !== point.x || previous.y !== point.y) activeStroke.push(point);
    }
  }
  finishStroke();
  if (!rawStrokes.length) throw new Error("This G-code does not contain any drawable paths.");

  const points = rawStrokes.flat();
  const minX = Math.min(...points.map((point) => point.x));
  const maxX = Math.max(...points.map((point) => point.x));
  const minY = Math.min(...points.map((point) => point.y));
  const maxY = Math.max(...points.map((point) => point.y));
  const width = maxX - minX;
  const height = maxY - minY;
  const span = Math.max(width, height);
  if (!Number.isFinite(span) || span <= 0) throw new Error("This G-code has invalid coordinates.");
  const offsetX = (span - width) / 2;
  const offsetY = (span - height) / 2;

  return rawStrokes.map((rawStroke) => {
    const stroke = rawStroke.map((point) => ({
      x: (point.x - minX + offsetX) / span,
      // Plotter coordinates grow upward; canvas coordinates grow downward.
      y: 1 - (point.y - minY + offsetY) / span,
    }));
    stroke.shape = true;
    stroke.color = rawStroke.color;
    return stroke;
  });
}

async function openPremade(drawing, button) {
  button.disabled = true;
  logLine("PREMADE", `loading ${drawing.name} preview paths from ${drawing.gcode}`);
  try {
    const response = await fetch(drawing.gcode, { cache: "no-store" });
    if (!response.ok) throw new Error(`${drawing.name} G-code returned HTTP ${response.status}`);
    const gcode = await response.text();
    const strokes = parsePremadeGcode(gcode);
    setSquiggleSource(null);
    clearGalleryDrawing();
    state.premadeSource = drawing.name;
    state.strokes = strokes;
    state.undoStack = [];
    state.redoStack = [];
    state.activeStroke = null;
    setDrawingTool("pencil");
    showView("draw");
    render();
    updateUi();
    logLine("PREMADE", `${drawing.name} loaded: ${strokes.length} G-code paths, ${strokes.reduce((sum, stroke) => sum + stroke.length, 0)} points`);
  } catch (error) {
    logLine("PREMADE", `${drawing.name} load failed: ${error.message || error}`);
    showToast(error.message || `Could not load ${drawing.name}.`, "error");
  } finally {
    button.disabled = false;
  }
}

let premadesLoaded = false;
let premadesLoading = null;

function renderPremades(drawings) {
  const grid = $("#premadeGrid");
  grid.replaceChildren();
  for (const drawing of drawings) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "premade-card premade-image-card";
    button.setAttribute("aria-label", `Open ${drawing.name} premade drawing`);
    if (drawing.thumbnail) {
      const preview = document.createElement("img");
      preview.src = drawing.thumbnail;
      preview.alt = "";
      preview.loading = "lazy";
      button.appendChild(preview);
    } else {
      button.classList.add("premade-missing-thumbnail");
      button.textContent = drawing.name;
    }
    button.addEventListener("click", () => openPremade(drawing, button));
    grid.appendChild(button);
  }
}

async function loadPremades() {
  if (premadesLoaded) return;
  if (premadesLoading) return premadesLoading;
  premadesLoading = (async () => {
    try {
      const result = await galleryRequest("/api/premades");
      renderPremades(Array.isArray(result.drawings) ? result.drawings : []);
      premadesLoaded = true;
    } catch (error) {
      logLine("PREMADE", `could not load asset list: ${error.message || error}`);
      showToast("Built-in pictures are temporarily unavailable.", "error");
    } finally {
      premadesLoading = null;
    }
  })();
  return premadesLoading;
}

/* ---------- saved drawings gallery ---------- */

let galleryLoadSequence = 0;

function createDrawingId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function localDrawings() {
  try {
    const drawings = JSON.parse(localStorage.getItem(SAVED_DRAWINGS_KEY));
    return Array.isArray(drawings) ? drawings : [];
  } catch (error) {
    logLine("GALLERY", `could not read local drawings: ${error.message || error}`);
    return [];
  }
}

function writeLocalDrawings(drawings) {
  try {
    localStorage.setItem(SAVED_DRAWINGS_KEY, JSON.stringify(drawings));
    return true;
  } catch (error) {
    logLine("GALLERY", `could not write local drawings: ${error.message || error}`);
    return false;
  }
}

function upsertLocalDrawing(drawing) {
  const drawings = localDrawings();
  const index = drawings.findIndex((item) => item.id === drawing.id);
  if (index === -1) drawings.push(drawing);
  else drawings[index] = drawing;
  return writeLocalDrawings(drawings);
}

function removeLocalDrawing(id) {
  return writeLocalDrawings(localDrawings().filter((drawing) => drawing.id !== id));
}

async function galleryRequest(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...options.headers,
    },
  });
  let result = {};
  try { result = await response.json(); } catch { /* response had no JSON */ }
  if (!response.ok) throw new Error(result.error || `Gallery returned HTTP ${response.status}`);
  return result;
}

function mergedDrawings(publicDrawings, browserDrawings) {
  const byId = new Map();
  for (const drawing of browserDrawings) byId.set(drawing.id, { ...drawing, localOnly: drawing.localOnly !== false });
  for (const drawing of publicDrawings) byId.set(drawing.id, { ...drawing, localOnly: false });
  const drawings = Array.from(byId.values());
  if ($("#gallerySort").value === "popular") {
    drawings.sort((a, b) => (Number(b.prints) || 0) - (Number(a.prints) || 0) || Date.parse(b.createdAt) - Date.parse(a.createdAt));
  } else {
    drawings.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }
  return drawings;
}

function paintDrawingPreview(previewCanvas, strokes) {
  const previewContext = previewCanvas.getContext("2d");
  const size = previewCanvas.width;
  previewContext.setTransform(1, 0, 0, 1, 0, 0);
  previewContext.clearRect(0, 0, previewCanvas.width, previewCanvas.height);
  previewContext.fillStyle = "#fff";
  previewContext.fillRect(0, 0, previewCanvas.width, previewCanvas.height);
  for (const stroke of strokes) drawStrokeOn(previewContext, size, stroke, Math.max(1.5, size / 210));
}

function galleryDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Saved drawing" : date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function renderGallery() {
  const gallery = $("#savedGallery");
  gallery.replaceChildren();
  for (const drawing of state.galleryDrawings) {
    const card = document.createElement("article");
    card.className = "saved-drawing-card";

    const openButton = document.createElement("button");
    openButton.type = "button";
    openButton.className = "saved-card-open";
    const remixDescription = drawing.remixOf
      ? `, remix of ${drawing.remixOf.name} by ${drawing.remixOf.artist}`
      : "";
    openButton.setAttribute("aria-label", `Open ${drawing.name} by ${drawing.artist}${remixDescription}`);
    const preview = document.createElement("canvas");
    preview.width = 300;
    preview.height = 300;
    paintDrawingPreview(preview, deserializeStrokes(drawing.strokes));
    const copy = document.createElement("span");
    copy.className = "saved-card-copy";
    const title = document.createElement("strong");
    title.textContent = drawing.name;
    const artist = document.createElement("span");
    artist.textContent = `by ${drawing.artist}`;
    const remix = drawing.remixOf && document.createElement("span");
    if (remix) {
      remix.className = "saved-card-remix";
      remix.textContent = `↪ Remix of ${drawing.remixOf.name} by ${drawing.remixOf.artist}`;
    }
    const meta = document.createElement("span");
    meta.className = "saved-card-meta";
    const date = document.createElement("span");
    date.textContent = drawing.localOnly ? "On this browser" : galleryDate(drawing.createdAt);
    const prints = document.createElement("span");
    prints.textContent = `${Number(drawing.prints) || 0} print${Number(drawing.prints) === 1 ? "" : "s"}`;
    meta.append(date, prints);
    copy.append(title, artist);
    if (remix) copy.appendChild(remix);
    copy.appendChild(meta);
    openButton.append(preview, copy);
    openButton.addEventListener("click", () => openGalleryDrawing(drawing));
    card.appendChild(openButton);

    if (state.galleryDeleteMode && state.adminUnlocked) {
      const deleteButton = document.createElement("button");
      deleteButton.type = "button";
      deleteButton.className = "gallery-delete-button";
      deleteButton.textContent = "Delete";
      deleteButton.addEventListener("click", () => deleteGalleryDrawing(drawing));
      card.appendChild(deleteButton);
    }
    gallery.appendChild(card);
  }
  $("#galleryStatus").classList.toggle("hidden", state.galleryDrawings.length > 0);
  if (!state.galleryDrawings.length) $("#galleryStatus").textContent = "No drawings have been saved yet. Make the first one!";
}

async function loadGallery() {
  const sequence = ++galleryLoadSequence;
  $("#galleryStatus").classList.remove("hidden");
  $("#galleryStatus").textContent = "Loading saved drawings…";
  let publicDrawings = [];
  let publicError = null;
  try {
    const result = await galleryRequest(`/api/drawings?sort=${encodeURIComponent($("#gallerySort").value)}`);
    publicDrawings = result.drawings || [];
  } catch (error) {
    publicError = error;
    logLine("GALLERY", `public gallery unavailable: ${error.message || error}`);
  }
  if (sequence !== galleryLoadSequence) return;
  state.galleryDrawings = mergedDrawings(publicDrawings, localDrawings());
  renderGallery();
  if (publicError && !state.galleryDrawings.length) $("#galleryStatus").textContent = "Public drawings are temporarily unavailable.";
  else if (publicError) showToast("Showing drawings saved in this browser; the public gallery is offline.", "error");
}

function updateSavedDrawingBanner() {
  const drawing = state.galleryDrawing;
  $("#savedDrawingBanner").classList.toggle("hidden", !drawing);
  if (!drawing) return;
  $("#savedDrawingAttribution").textContent = `Editing a copy of ${drawing.name} by ${drawing.artist}`;
  const count = Number(drawing.prints) || 0;
  $("#savedDrawingPrints").textContent = `${count} public print${count === 1 ? "" : "s"}`;
}

function clearGalleryDrawing() {
  state.galleryDrawing = null;
  state.galleryCopyDirty = false;
  updateSavedDrawingBanner();
}

function openGalleryDrawing(drawing) {
  state.sourceImage = null;
  state.premadeSource = null;
  squigglePanel.classList.add("hidden");
  state.galleryDrawing = { ...drawing };
  state.galleryCopyDirty = false;
  clearSelection();
  state.strokes = deserializeStrokes(drawing.strokes);
  state.undoStack = [];
  state.redoStack = [];
  state.activeStroke = null;
  $("#retakeButton").classList.add("hidden");
  updateSavedDrawingBanner();
  showView("draw");
  render();
  updateUi();
  logLine("GALLERY", `opened editable copy of ${drawing.id} (${drawing.name} by ${drawing.artist}); original remains unchanged`);
}

async function deleteGalleryDrawing(drawing) {
  if (!state.adminUnlocked || !state.galleryDeleteMode) return;
  if (!window.confirm(`Delete “${drawing.name}” by ${drawing.artist}?`)) return;
  try {
    if (!drawing.localOnly) {
      await galleryRequest(`/api/drawings/${encodeURIComponent(drawing.id)}`, {
        method: "DELETE",
        headers: { "x-admin-password": ADMIN_PASSWORD },
      });
    }
    removeLocalDrawing(drawing.id);
    showToast(`Deleted ${drawing.name}.`);
    await loadGallery();
  } catch (error) {
    showToast(error.message || "Could not delete that drawing.", "error");
  }
}

async function deleteAllGalleryDrawings() {
  if (!state.adminUnlocked) return;
  if (!window.confirm("Are you sure you want to permanently delete ALL saved drawings? This cannot be undone.")) return;
  const button = $("#deleteAllDrawings");
  button.disabled = true;
  try {
    await galleryRequest("/api/drawings", {
      method: "DELETE",
      headers: { "x-admin-password": ADMIN_PASSWORD },
    });
    writeLocalDrawings([]);
    state.galleryDrawings = [];
    renderGallery();
    showToast("All saved drawings were deleted.");
  } catch (error) {
    showToast(error.message || "Could not delete saved drawings.", "error");
  } finally {
    button.disabled = false;
  }
}

function openSaveDrawingModal() {
  if (!state.strokes.length || state.sourceImage) return;
  $("#drawingName").value = "";
  $("#drawerName").value = "";
  $("#savePreviewName").textContent = "Your drawing";
  $("#savePreviewArtist").textContent = "Your name";
  const remixNote = $("#saveRemixNote");
  remixNote.classList.toggle("hidden", !state.galleryDrawing);
  remixNote.textContent = state.galleryDrawing
    ? `↪ This will be saved as a remix of ${state.galleryDrawing.name} by ${state.galleryDrawing.artist}.`
    : "";
  paintDrawingPreview($("#saveDrawingPreview"), state.strokes);
  $("#saveDrawingModal").classList.remove("hidden");
  $("#drawingName").focus();
}

function closeSaveDrawingModal() {
  if ($("#confirmSaveDrawing").classList.contains("saving")) return;
  $("#saveDrawingModal").classList.add("hidden");
}

function updateSaveCaption() {
  $("#savePreviewName").textContent = $("#drawingName").value.trim() || "Your drawing";
  $("#savePreviewArtist").textContent = $("#drawerName").value.trim() || "Your name";
}

async function saveDrawing(event) {
  event.preventDefault();
  const name = $("#drawingName").value.trim();
  const artist = $("#drawerName").value.trim();
  if (!name || !artist) return;
  const button = $("#confirmSaveDrawing");
  button.disabled = true;
  button.classList.add("saving");
  $(".save-submit-label").textContent = "Saving…";
  const draft = {
    // A saved-gallery edit is a fork, never an overwrite. Every save receives
    // a fresh ID so neither localStorage nor the public API can replace the
    // drawing that was opened.
    id: createDrawingId(),
    name,
    artist,
    strokes: serializeStrokes(state.strokes),
    createdAt: new Date().toISOString(),
    prints: 0,
    localOnly: true,
  };
  if (state.galleryDrawing) {
    draft.remixOf = {
      id: state.galleryDrawing.id,
      name: state.galleryDrawing.name,
      artist: state.galleryDrawing.artist,
    };
    logLine("GALLERY", `saving new drawing ${draft.id} from edited copy of ${state.galleryDrawing.id}; source remains unchanged`);
  }
  const savedLocally = upsertLocalDrawing(draft);
  const animationStarted = performance.now();
  let published = null;
  let publishError = null;
  try {
    const result = await galleryRequest("/api/drawings", { method: "POST", body: JSON.stringify(draft) });
    published = { ...result.drawing, localOnly: false };
    upsertLocalDrawing(published);
    logLine("GALLERY", `published ${published.id} (${published.name} by ${published.artist})`);
  } catch (error) {
    publishError = error;
    logLine("GALLERY", `public save failed for ${draft.id}: ${error.message || error}`);
  }
  const remainingAnimation = 650 - (performance.now() - animationStarted);
  if (remainingAnimation > 0) await wait(remainingAnimation);
  button.disabled = false;
  button.classList.remove("saving");
  $(".save-submit-label").textContent = "Save publicly";
  $("#saveDrawingModal").classList.add("hidden");
  if (published) showToast(`${name} by ${artist} is now public.`);
  else if (savedLocally) showToast(`Saved in this browser, but publishing failed: ${publishError?.message || "server unavailable"}`, "error");
  else showToast("The drawing could not be saved.", "error");
}

async function recordGalleryPrint(sourceDrawing = state.galleryCopyDirty ? null : state.galleryDrawing) {
  if (!sourceDrawing) return;
  let drawing = { ...sourceDrawing, prints: (Number(sourceDrawing.prints) || 0) + 1 };
  upsertLocalDrawing(drawing);
  if (state.galleryDrawing?.id === drawing.id) {
    state.galleryDrawing = drawing;
    updateSavedDrawingBanner();
  }
  if (drawing.localOnly) return;
  try {
    const result = await galleryRequest(`/api/drawings/${encodeURIComponent(drawing.id)}/print`, { method: "POST" });
    drawing = { ...result.drawing, localOnly: false };
    upsertLocalDrawing(drawing);
    if (state.galleryDrawing?.id === drawing.id) {
      state.galleryDrawing = drawing;
      updateSavedDrawingBanner();
    }
    logLine("GALLERY", `recorded print for ${drawing.id}`);
  } catch (error) {
    logLine("GALLERY", `could not record print for ${drawing.id}: ${error.message || error}`);
  }
}

saveDrawingButton.addEventListener("click", openSaveDrawingModal);
$("#closeSaveDrawing").addEventListener("click", closeSaveDrawingModal);
$("#cancelSaveDrawing").addEventListener("click", closeSaveDrawingModal);
$("#saveDrawingForm").addEventListener("submit", saveDrawing);
$("#drawingName").addEventListener("input", updateSaveCaption);
$("#drawerName").addEventListener("input", updateSaveCaption);
$("#saveDrawingModal").addEventListener("click", (event) => {
  if (event.target === $("#saveDrawingModal")) closeSaveDrawingModal();
});
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !$("#saveDrawingModal").classList.contains("hidden")) closeSaveDrawingModal();
  // Drawing-tool and marker shortcuts. Only on the draw view, and never
  // while typing in a field, holding a modifier, or with a dialog open.
  // Tools: P pencil, L line, R rectangle, E ellipse, F fill, X eraser,
  // T text. Markers: 1-8 pick T0-T7.
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (views.draw.classList.contains("hidden")) return;
  if (!$("#saveDrawingModal").classList.contains("hidden")) return;
  const target = event.target;
  if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) return;
  const toolKeys = { v: "select", p: "pencil", l: "line", r: "rectangle", e: "ellipse", f: "fill", x: "eraser", t: "text" };
  const key = event.key.toLowerCase();
  if (key === "escape") { if (state.selection.length) { clearSelection(); render(); } return; }
  if ((key === "delete" || key === "backspace") && state.drawingTool === "select") { deleteSelection(); return; }
  if (key.startsWith("arrow") && state.drawingTool === "select" && state.selection.length) {
    event.preventDefault();
    const step = event.shiftKey ? 2 : 0.2;
    // Arrow keys move on screen, not in paper axes: in landscape view
    // the paper is turned, so right and down on screen are different
    // paper directions. The display turns counter-clockwise, so a
    // screen step right is a paper step down, and a screen step down
    // is a paper step left; in portrait view the axes already match.
    const screenDx = key === "arrowright" ? step : key === "arrowleft" ? -step : 0;
    const screenDy = key === "arrowdown" ? step : key === "arrowup" ? -step : 0;
    if (bedOrientation() === "landscape") nudgeSelection(-screenDy, screenDx);
    else nudgeSelection(screenDx, screenDy);
    return;
  }
  if (toolKeys[key]) { setDrawingTool(toolKeys[key]); return; }
  if (/^[1-8]$/.test(key)) {
    activeMarker = Number(key) - 1;
    updateMarkerSelection();
    if (state.sourceImage) regenerateSquiggle();
  }
});
$("#gallerySort").addEventListener("change", loadGallery);
$("#deleteAllDrawings").addEventListener("click", deleteAllGalleryDrawings);

/* ---------- navigation ---------- */

$("#goDraw").addEventListener("click", () => {
  // Freehand mode starts fresh: squiggle strokes have no clear/undo controls.
  if (state.sourceImage || state.galleryDrawing || state.premadeSource) {
    setSquiggleSource(null);
    clearGalleryDrawing();
    state.premadeSource = null;
    state.strokes = [];
    state.undoStack = [];
    state.redoStack = [];
    state.activeStroke = null;
  }
  setDrawingTool("pencil");
  showView("draw");
  updateUi();
});
$("#goSelfie").addEventListener("click", () => showView("selfie"));
$("#goPremade").addEventListener("click", () => showView("premade"));
$("#backFromDraw").addEventListener("click", () => {
  // Back always returns to the main menu, wherever the drawing came
  // from — opening a premade or a saved drawing used to drop back into
  // the premade gallery instead. The session is still abandoned (its
  // source and strokes are cleared, as before); only the destination
  // changes. A plain freehand drawing is left alone, so Draw resumes it.
  if (state.galleryDrawing) {
    clearGalleryDrawing();
    clearSelection();
    state.strokes = [];
  } else if (state.premadeSource) {
    setSquiggleSource(null);
    state.premadeSource = null;
    clearSelection();
    state.strokes = [];
    state.undoStack = [];
    state.redoStack = [];
    state.activeStroke = null;
  }
  showView("splash");
  updateUi();
});
$("#backFromSelfie").addEventListener("click", () => showView("splash"));
$("#backFromPremade").addEventListener("click", () => showView("splash"));

/* ---------- buttons + panels ---------- */

undoButton.addEventListener("click", undo);
redoButton.addEventListener("click", redo);
clearButton.addEventListener("click", clearDrawing);
drawButton.addEventListener("click", sendToPlotter);
downloadButton.addEventListener("click", downloadGcode);
$("#testButton").addEventListener("click", testConnection);

// Keeps casual visitors out of the machine controls. The password lives in
// this client-side script, so it is a speed bump, not real security.
const ADMIN_PASSWORD = "meowl";

function lockAdmin() {
  state.adminUnlocked = false;
  state.galleryDeleteMode = false;
  $("#galleryDeleteMode").checked = false;
  $("#adminPassword").value = "";
  $("#adminLock").classList.remove("hidden");
  $("#adminContent").classList.add("hidden");
  renderGallery();
}

adminButton.addEventListener("click", () => {
  const open = adminPanel.classList.contains("hidden");
  adminPanel.classList.toggle("hidden", !open);
  adminPanel.setAttribute("aria-hidden", String(!open));
  adminButton.setAttribute("aria-expanded", String(open));
  // Every open starts locked. Once an admin explicitly enables gallery delete
  // mode, closing the panel leaves those buttons visible for gallery cleanup;
  // opening Admin again resets and re-locks the controls.
  if (open) {
    lockAdmin();
    $("#adminPassword").focus();
  }
});

function unlockAdmin() {
  if ($("#adminPassword").value !== ADMIN_PASSWORD) {
    $("#adminPassword").value = "";
    showToast("Wrong password.", "error");
    return;
  }
  state.adminUnlocked = true;
  $("#adminLock").classList.add("hidden");
  $("#adminContent").classList.remove("hidden");
}

$("#adminUnlock").addEventListener("click", unlockAdmin);
$("#adminPassword").addEventListener("keydown", (event) => {
  if (event.key === "Enter") unlockAdmin();
});

$("#galleryDeleteMode").addEventListener("change", () => {
  state.galleryDeleteMode = state.adminUnlocked && $("#galleryDeleteMode").checked;
  renderGallery();
});

/* ---------- logs panel ---------- */

const logsPanel = $("#logsPanel");

function lockLogs() {
  $("#logsPassword").value = "";
  $("#logsLock").classList.remove("hidden");
  $("#logsOutput").classList.add("hidden");
}

function unlockLogs() {
  if ($("#logsPassword").value !== ADMIN_PASSWORD) {
    $("#logsPassword").value = "";
    showToast("Wrong password.", "error");
    return;
  }
  $("#logsLock").classList.add("hidden");
  const output = $("#logsOutput");
  output.classList.remove("hidden");
  output.textContent = logBuffer.join("\n") || "No log entries yet.";
  output.scrollTop = output.scrollHeight;
}

$("#logsButton").addEventListener("click", () => {
  const open = !logsPanel.classList.contains("open");
  logsPanel.classList.toggle("open", open);
  logsPanel.setAttribute("aria-hidden", String(!open));
  $("#logsButton").setAttribute("aria-expanded", String(open));
  lockLogs(); // every open starts locked; closing forgets the unlock
  if (open) $("#logsPassword").focus();
});
$("#closeLogs").addEventListener("click", () => $("#logsButton").click());
$("#logsUnlock").addEventListener("click", unlockLogs);
$("#logsPassword").addEventListener("keydown", (event) => {
  if (event.key === "Enter") unlockLogs();
});

/* ---------- drawing area defaults ---------- */

function syncOrientationUI() {
  // The active button follows the bed dimensions, which are the only
  // source of the orientation: whichever dimension is shorter decides.
  const orientation = bedOrientation();
  for (const button of $$("#orientationToggle button")) {
    const active = button.dataset.orientation === orientation;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  }
}

// The toggle swaps Width and Height, so the shorter dimension becomes
// the one the target orientation needs. That is the user's explicit
// action, so the swapped dimensions save like any other edit — the app
// never rewrites them on its own. The drawing never moves and the
// G-code is byte-identical in portrait and landscape, because the
// plotter always draws on the portrait bed (physicalBed), so a toggle
// can never push a coordinate out of bounds or scramble a line. No
// undo entry: the toggle is a view change, not a drawing change.
function setViewOrientation(target) {
  const { width, height } = dimensions();
  if ((target === "landscape") === (width > height)) return;
  $("#workWidth").value = String(height);
  $("#workHeight").value = String(width);
  state.textPreview = null;
  state.textPreviewPoint = null;
  saveAppSettings();
  updateBedAspect();
  render();
  logLine("APP", `view orientation ${target}`);
}

for (const button of $$("#orientationToggle button")) {
  button.addEventListener("click", () => setViewOrientation(button.dataset.orientation));
}

const DRAWING_AREA_DEFAULTS = [["#workWidth", 118], ["#workHeight", 118], ["#drawFeed", 18000], ["#travelFeed", 30000], ["#servoDelay", 25], ["#previewStrokeWidth", 1.35]];

$("#drawingAreaReset").addEventListener("click", () => {
  for (const [selector, value] of DRAWING_AREA_DEFAULTS) $(selector).value = value;
  $("#drawFeedValue").textContent = `${feeds().draw} mm/min`;
  $("#travelFeedValue").textContent = `${feeds().travel} mm/min`;
  $("#servoDelayValue").textContent = `${servoDelayMs()} ms`;
  $("#previewStrokeWidthValue").textContent = `${previewStrokeWidthPx()} px`;
  saveAppSettings();
  syncOrientationUI();
  render();
  updateUi();
  logLine("APP", "drawing area settings reset to defaults");
});

const selfieDefaultInputs = [
  ["#defLines", "lines"], ["#maxLines", "maxLines"],
  ["#defAmp", "amp"], ["#maxAmp", "maxAmp"], ["#defFreq", "freq"],
  ["#defBright", "bright"], ["#defContrast", "contrast"], ["#defMod", "mod"],
  ["#defSize", "size"],
];

function populateSelfieDefaults() {
  const preset = getSelfiePreset();
  $("#defLines").max = String(preset.maxLines);
  $("#defAmp").max = String(preset.maxAmp);
  for (const [selector, key] of selfieDefaultInputs) $(selector).value = String(preset[key]);
}

for (const [selector] of selfieDefaultInputs) {
  $(selector).addEventListener("change", () => {
    const stored = {};
    for (const [inputSelector, key] of selfieDefaultInputs) stored[key] = $(inputSelector).value;
    localStorage.setItem(SELFIE_PRESET_KEY, JSON.stringify(stored));
    populateSelfieDefaults(); // reflect clamped values back into the fields
  });
}

$("#selfieDefaultsReset").addEventListener("click", () => {
  localStorage.removeItem(SELFIE_PRESET_KEY);
  populateSelfieDefaults();
  showToast("Selfie defaults restored to factory values.");
});

populateSelfieDefaults();

gcodeButton.addEventListener("click", () => {
  const open = !gcodePanel.classList.contains("open");
  gcodePanel.classList.toggle("open", open);
  gcodePanel.setAttribute("aria-hidden", String(!open));
  gcodeButton.setAttribute("aria-expanded", String(open));
  if (open) refreshGcodePreview();
});
$("#closeGcode").addEventListener("click", () => gcodeButton.click());

for (const input of [$("#workWidth"), $("#workHeight"), $("#drawFeed"), $("#travelFeed"), $("#servoDelay"), $("#previewStrokeWidth")]) {
  input.addEventListener("input", () => {
    $("#drawFeedValue").textContent = `${feeds().draw} mm/min`;
    $("#travelFeedValue").textContent = `${feeds().travel} mm/min`;
    $("#servoDelayValue").textContent = `${servoDelayMs()} ms`;
    $("#previewStrokeWidthValue").textContent = `${previewStrokeWidthPx()} px`;
    if (input.id === "workWidth" || input.id === "workHeight") updateBedAspect();
    if (input.id === "previewStrokeWidth") render();
    updateUi();
  });
}

for (const id of PERSISTED_SETTING_IDS) {
  const input = document.getElementById(id);
  input.addEventListener(input.type === "checkbox" || input.tagName === "SELECT" ? "change" : "input", saveAppSettings);
}

/* ---------- marker palette and SVG import ---------- */

function updateMarkerSelection() {
  for (const button of $$(".marker-select")) button.setAttribute("aria-pressed", String(Number(button.dataset.marker) === activeMarker));
}

for (let tool = 0; tool < 8; tool++) {
  const slot = document.createElement("label");
  slot.className = "marker-slot";
  const label = document.createElement("span");
  label.textContent = `T${tool}`;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "marker-select";
  button.dataset.marker = tool;
  const chip = document.createElement("span");
  chip.className = "color-chip";
  chip.style.backgroundColor = markerPalette[tool];
  button.prepend(chip);
  button.setAttribute("aria-label", `Draw with marker T${tool} (press ${tool + 1})`);
  button.title = `Draw with marker T${tool} (press ${tool + 1})`;
  button.addEventListener("click", () => {
    activeMarker = tool;
    updateMarkerSelection();
    if (state.sourceImage) regenerateSquiggle();
  });
  const input = document.createElement("input");
  input.type = "color";
  input.value = markerPalette[tool];
  input.setAttribute("aria-label", `Color loaded in T${tool}`);
  input.addEventListener("input", () => {
    markerPalette[tool] = input.value;
    chip.style.backgroundColor = input.value;
    try { localStorage.setItem(MARKER_PALETTE_KEY, JSON.stringify(markerPalette)); } catch { /* private mode */ }
    if (state.sourceImage) regenerateSquiggle();
    else { render(); updateUi(); }
  });
  slot.append(label, input);
  $("#markerConfiguration").append(slot);
  $("#markerPalette").append(button);
}
updateMarkerSelection();

for (const selector of ["#goSvg", "#importSvgButton"]) {
  $(selector).addEventListener("click", () => $("#svgFile").click());
}
// Read an SVG file as text, transparently decompressing .svgz (gzip)
// files, which Inkscape and friends produce and a plain text read would
// hand the importer as binary garbage.
async function readSvgFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("This is a compressed SVG (.svgz) and this browser cannot decompress it. Unzip it first.");
    }
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    return await new Response(stream).text();
  }
  return new TextDecoder().decode(bytes);
}

// Shared by SVG file import and photo-to-sketch conversion: load SVG text
// through the same import path (colour matching, bed fit, undo snapshot).
// File imports are additive (`{ additive: true }`): they land on top of
// whatever is already on the pane instead of clearing it, so several SVGs
// can be collaged. Every import fits the full bed, first or not, stacked
// exactly on top of the last — drag the top one away with the select tool
// to get at the layer underneath. Photo conversion replaces.
async function importSvgText(text, name, options = {}) {
  const { width: bedWidth, height: bedHeight } = physicalBed();
  const importProgress = $("#importProgress");
  // importSvg yields between chunks, so this stays live on big files
  // instead of freezing the tab until the whole import lands.
  const onProgress = (done, total, label) => {
    importProgress.textContent = total > 0 ? `${label}… ${Math.round((done / total) * 100)}%` : `${label}…`;
    importProgress.classList.remove("hidden");
  };
  const parsed = await PlotterColor.importSvg(text, svgFillStrokes, onProgress);
  let imported;
  if (bedOrientation() === "landscape") {
    // In landscape view the paper is turned, so an SVG fitted to the
    // portrait bed would lie on its side on screen. Fit it to the
    // display bed instead, then turn it back into the portrait frame:
    // a display point (lx, ly) is the portrait point (1 - ly, lx).
    // That keeps the import upright in landscape view.
    const { width: dispW, height: dispH } = displayDimensions();
    imported = PlotterColor.fitToBed(parsed, dispW, dispH);
    for (const stroke of imported) for (const point of stroke) {
      const lx = point.x, ly = point.y;
      point.x = 1 - ly;
      point.y = lx;
    }
  } else {
    imported = PlotterColor.fitToBed(parsed, bedWidth, bedHeight);
  }
  const groupId = nextGroupId();
  for (const stroke of imported) stroke.group = groupId;
  // Replace the current artwork only after the complete import succeeds.
  snapshot();
  setSquiggleSource(null);
  const additive = options.additive === true && state.strokes.length > 0;
  if (additive) {
    markGalleryCopyEdited();
    state.premadeSource = null;
    state.strokes = state.strokes.concat(imported);
  } else {
    clearGalleryDrawing();
    state.premadeSource = name;
    state.strokes = imported;
  }
  state.activeStroke = null;
  setDrawingTool("select");
  selectStrokes(imported);
  showView("draw");
  render(); updateUi();
  const tools = new Set(imported.map(toolForStroke));
  // The importer degrades instead of rejecting: say what was dropped or
  // approximated so a missing label/effect is not a silent surprise.
  const notes = [];
  const skippedInfo = imported.skipped;
  if (skippedInfo) {
    const ignored = [];
    const plural = (count, noun) => `${count} ${noun}${count === 1 ? "" : "s"}`;
    if (skippedInfo.text) ignored.push(plural(skippedInfo.text, "text label"));
    const elementCount = Object.values(skippedInfo.elements).reduce((sum, count) => sum + count, 0);
    if (elementCount) ignored.push(plural(elementCount, "unsupported element"));
    if (skippedInfo.invalidPaths) ignored.push(plural(skippedInfo.invalidPaths, "invalid path"));
    if (skippedInfo.paintDropped) ignored.push(plural(skippedInfo.paintDropped, "unresolvable paint"));
    if (ignored.length) notes.push(`ignored ${ignored.join(", ")}`);
    if (skippedInfo.paint) notes.push("gradients/patterns flattened to solid color");
    if (skippedInfo.dashes) notes.push("dashes drawn solid");
    if (skippedInfo.markers) notes.push("arrow markers dropped");
    if (skippedInfo.effects) notes.push("clips/masks/filters ignored");
  } else if (imported.skippedText > 0) {
    notes.push(`ignored ${imported.skippedText} text label${imported.skippedText === 1 ? "" : "s"}`);
  }
  const skipped = notes.length ? `; ${notes.join("; ")}` : "";
  showToast(`${additive ? "Added" : "Imported"} ${name} — ${imported.length} paths, ${tools.size} markers${skipped}`);
  // NOTE: this does not hide #importProgress. The caller hides it last,
  // after re-enabling its own buttons, so the progress line's final
  // mutation happens with the buttons already restored (the browser
  // checks wait on exactly that ordering).
}

$("#svgFile").addEventListener("change", async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  $("#importSvgButton").disabled = true;
  $("#goSvg").disabled = true;
  try {
    await importSvgText(await readSvgFile(file), file.name, { additive: true });
  } catch (error) {
    showToast(error.message || "Could not import this SVG.", "error");
  } finally {
    event.target.value = "";
    $("#importSvgButton").disabled = false;
    $("#goSvg").disabled = false;
    $("#importProgress").classList.add("hidden");
  }
});

/* ---------- photo to sketch ---------- */

$("#goPhoto").addEventListener("click", () => {
  $("#photoPanel").classList.remove("hidden");
  squigglePanel.classList.add("hidden");
  showView("draw");
});

// Conversion runs fully in the browser (photo-sketch.js): the photo
// never leaves the tab, and the resulting stroke-only SVG loads
// through the same import path as a file.
$("#photoConvert").addEventListener("click", async () => {
  const file = $("#photoFile").files[0];
  if (!file) { showToast("Choose a photo first.", "error"); return; }
  const button = $("#photoConvert");
  button.disabled = true;
  const importProgress = $("#importProgress");
  try {
    importProgress.classList.remove("hidden");
    const { svg } = await PhotoSketch.convertImage(file, {
      detail: $("#photoDetail").checked,
      dramatic: $("#photoDramatic").checked,
      adaptive: $("#photoAdaptive").checked,
      shading: $("#photoShading").value,
      density: Number($("#photoDensity").value),
    }, (label) => { importProgress.textContent = label; });
    if (typeof svg !== "string" || !svg.includes("<svg")) throw new Error("Photo conversion returned no sketch.");
    await importSvgText(svg, `${file.name.replace(/\.[^.]+$/, "")} sketch`);
  } catch (error) {
    showToast(error.message || "Could not convert this photo.", "error");
  } finally {
    button.disabled = false;
    importProgress.classList.add("hidden");
  }
});

window.addEventListener("resize", fitBedToSpace);
// Refit when the draw view's layout changes (panels showing/hiding above the
// canvas move the draw area, changing the available height).
if (typeof ResizeObserver !== "undefined") {
  const drawViewObserver = new ResizeObserver(() => fitBedToSpace());
  drawViewObserver.observe($("#viewDraw"));
}
showView("splash");
updateBedAspect();
updateUi();
logLine("APP", `Color Plotter started (${navigator.userAgent}; page=${window.location.protocol})`);
