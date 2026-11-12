// Floor-plan drawing: a view transform for the room frame (mm, +y up) and the primitives the main
// view and the room editor share.
import { MM_PER_FT } from "/shared/units.js";

export const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

export class View {
  s = 1; ox = 0; oy = 0;
  // Fit points into the canvas, leaving `inset` = {left, right, top, bottom} pixels free.
  fit(points, w, h, inset = {}) {
    const { left = 48, right = 48, top = 48, bottom = 48 } = inset;
    const xs = points.map((p) => p.x), ys = points.map((p) => p.y);
    const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
    this.s = Math.min((w - left - right) / (maxX - minX || 1), (h - top - bottom) / (maxY - minY || 1));
    this.ox = left + (w - left - right) / 2 - (this.s * (minX + maxX)) / 2;
    this.oy = top + (h - top - bottom) / 2 + (this.s * (minY + maxY)) / 2;
  }
  toS(p) { return [this.ox + this.s * p.x, this.oy - this.s * p.y]; }
  toW([sx, sy]) { return { x: (sx - this.ox) / this.s, y: (this.oy - sy) / this.s }; }
}

// 1 m grid, or 1 ft (5 ft when 1 ft would be too dense), with a line through the room origin.
export function gridStep(view, imperial) {
  if (!imperial) return 1000;
  return view.s * MM_PER_FT >= 14 ? MM_PER_FT : 5 * MM_PER_FT;
}

export function drawGrid(ctx, view, w, h, step) {
  const px = view.s * step;
  if (px < 6) return;
  const [ox, oy] = view.toS({ x: 0, y: 0 });
  ctx.strokeStyle = css("--line"); ctx.lineWidth = 1; ctx.beginPath();
  for (let x = ox - Math.ceil(ox / px) * px; x <= w; x += px) { ctx.moveTo(Math.round(x) + 0.5, 0); ctx.lineTo(Math.round(x) + 0.5, h); }
  for (let y = oy - Math.ceil(oy / px) * px; y <= h; y += px) { ctx.moveTo(0, Math.round(y) + 0.5); ctx.lineTo(w, Math.round(y) + 0.5); }
  ctx.stroke();
}

export function pathPoly(ctx, view, poly) {
  ctx.beginPath();
  poly.forEach((p, i) => ctx[i ? "lineTo" : "moveTo"](...view.toS(p)));
  ctx.closePath();
}

// Sensor marker: base on the sensor's position, tip pointing the way it faces.
export function drawSensor(ctx, view, pose, color) {
  const [x, y] = view.toS(pose), ang = -pose.phi;   // screen y is flipped
  const px = -Math.sin(ang), py = Math.cos(ang);
  ctx.fillStyle = color; ctx.beginPath();
  ctx.moveTo(x + 13 * Math.cos(ang), y + 13 * Math.sin(ang));
  ctx.lineTo(x + 6 * px, y + 6 * py); ctx.lineTo(x - 6 * px, y - 6 * py); ctx.closePath(); ctx.fill();
}

export function drawScale(ctx, view, h, step, imperial) {
  const m = view.s * step;
  ctx.strokeStyle = css("--muted"); ctx.lineWidth = 1; ctx.beginPath();
  ctx.moveTo(16, h - 16); ctx.lineTo(16 + m, h - 16);
  ctx.moveTo(16, h - 20); ctx.lineTo(16, h - 12); ctx.moveTo(16 + m, h - 20); ctx.lineTo(16 + m, h - 12);
  ctx.stroke();
  ctx.fillStyle = css("--muted"); ctx.font = "11px -apple-system, sans-serif";
  ctx.fillText(imperial ? Math.round(step / MM_PER_FT) + " ft" : step / 1000 + " m", 22 + m, h - 12);
}

export function prepareCanvas(canvas) {
  const ctx = canvas.getContext("2d"), dpr = devicePixelRatio || 1, w = canvas.clientWidth, h = canvas.clientHeight;
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) { canvas.width = w * dpr; canvas.height = h * dpr; }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = css("--bg"); ctx.fillRect(0, 0, w, h);
  return { ctx, w, h };
}
