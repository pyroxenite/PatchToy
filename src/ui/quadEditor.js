/**
 * Corner editor for Trapezoid params (paramKinds 'trapezoid'), shared by the canvas
 * node (ParamNode) and the Parameters panel (ParamsPanel). Pure geometry plus one
 * canvas-2D draw function; callers map pointer positions into the editor rect.
 *
 * Corners are [blx, bly, brx, bry, trx, try, tlx, tly] in uv units (y up); the
 * unchanged frame is the unit square. The editor shows MIN..MAX on both axes.
 *
 * Gestures: drag a corner (Shift mirrors its left/right partner: a symmetric
 * trapezoid), drag inside the quad to move it, double-click to reset.
 */
import { COLORS } from './theme.js';

export const QUAD_IDENTITY = [0, 0, 1, 0, 1, 1, 0, 1];
export const QUAD_MIN = -0.25;
export const QUAD_MAX = 1.25;
const HANDLE_HIT = 9;
const MIRROR = [1, 0, 3, 2]; // bl <-> br, tr <-> tl

export function quadCorners(v) {
    return Array.isArray(v) && v.length >= 8 && v.slice(0, 8).every(Number.isFinite) ? v.slice(0, 8) : [...QUAD_IDENTITY];
}

const clampQ = v => Math.round(Math.max(QUAD_MIN, Math.min(QUAD_MAX, v)) * 1000) / 1000;

/** uv -> point in rect r ({x, y, w, h}) and back. */
export function quadToRect(r, u, v) {
    const s = QUAD_MAX - QUAD_MIN;
    return [r.x + (u - QUAD_MIN) / s * r.w, r.y + (1 - (v - QUAD_MIN) / s) * r.h];
}

export function rectToQuad(r, x, y) {
    const s = QUAD_MAX - QUAD_MIN;
    return [QUAD_MIN + (x - r.x) / r.w * s, QUAD_MIN + (1 - (y - r.y) / r.h) * s];
}

/** Unit square -> quad perspective map (the inverse of the shader's pt_quadInverse). */
export function quadMap(c) {
    const [x0, y0, x1, y1, x2, y2, x3, y3] = c;
    const sx = x0 - x1 + x2 - x3, sy = y0 - y1 + y2 - y3;
    const dx1 = x1 - x2, dx2 = x3 - x2, dy1 = y1 - y2, dy2 = y3 - y2;
    const den = dx1 * dy2 - dx2 * dy1;
    const g = Math.abs(den) < 1e-9 ? 0 : (sx * dy2 - dx2 * sy) / den;
    const h = Math.abs(den) < 1e-9 ? 0 : (dx1 * sy - sx * dy1) / den;
    const a = x1 - x0 + g * x1, b = x3 - x0 + h * x3;
    const d = y1 - y0 + g * y1, e = y3 - y0 + h * y3;
    return (u, v) => {
        const w = g * u + h * v + 1;
        return [(a * u + b * v + x0) / w, (d * u + e * v + y0) / w];
    };
}

/** Index of the corner handle under (x, y) in rect r, or -1. */
export function quadCornerAt(r, c, x, y) {
    let best = -1, bestD = HANDLE_HIT;
    for (let k = 0; k < 4; k++) {
        const [px, py] = quadToRect(r, c[2 * k], c[2 * k + 1]);
        const dist = Math.hypot(px - x, py - y);
        if (dist <= bestD) { best = k; bestD = dist; }
    }
    return best;
}

export function quadContains(r, c, x, y) {
    const pts = [0, 1, 2, 3].map(k => quadToRect(r, c[2 * k], c[2 * k + 1]));
    let inside = false;
    for (let i = 0, j = 3; i < 4; j = i++) {
        const [xi, yi] = pts[i], [xj, yj] = pts[j];
        if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
}

/**
 * Start a drag at (x, y) in rect r. Returns null when the press hits neither a corner
 * nor the quad, else { corner, at(x, y, shiftKey) -> new corners }.
 */
export function quadDrag(r, corners, x, y) {
    const start = quadCorners(corners);
    const corner = quadCornerAt(r, start, x, y);
    if (corner < 0 && !quadContains(r, start, x, y)) return null;
    const [u0, v0] = rectToQuad(r, x, y);
    return {
        corner,
        at(px, py, shiftKey) {
            const [u, v] = rectToQuad(r, px, py);
            const c = [...start];
            if (corner >= 0) {
                c[2 * corner] = u;
                c[2 * corner + 1] = v;
                if (shiftKey) {
                    const m = MIRROR[corner];
                    c[2 * m] = 1 - u;
                    c[2 * m + 1] = v;
                }
            } else {
                // Move the whole quad, stopping at the editor's edge so its shape is kept
                const xs = [0, 2, 4, 6].map(i => start[i]), ys = [1, 3, 5, 7].map(i => start[i]);
                const du = Math.max(QUAD_MIN - Math.min(...xs), Math.min(QUAD_MAX - Math.max(...xs), u - u0));
                const dv = Math.max(QUAD_MIN - Math.min(...ys), Math.min(QUAD_MAX - Math.max(...ys), v - v0));
                for (let k = 0; k < 4; k++) {
                    c[2 * k] += du;
                    c[2 * k + 1] += dv;
                }
            }
            return c.map(clampQ);
        }
    };
}

export function quadCursor(r, corners, x, y, dragging = false) {
    if (dragging) return 'grabbing';
    const c = quadCorners(corners);
    if (quadCornerAt(r, c, x, y) >= 0) return 'grab';
    return quadContains(r, c, x, y) ? 'move' : 'default';
}

function rgba(hex, a) {
    const m = /^#([0-9a-f]{6})$/i.exec(hex);
    if (!m) return hex;
    const n = parseInt(m[1], 16);
    return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

/**
 * Draw the editor content (reference square, quad, perspective grid, handles) in
 * rect r. The background is the caller's. active = highlighted corner index or -1.
 */
export function drawQuadEditor(ctx, r, corners, { color = COLORS.accent, active = -1, handleColor = COLORS.text } = {}) {
    const c = quadCorners(corners);
    const S = (u, v) => quadToRect(r, u, v);
    ctx.save();
    ctx.beginPath();
    ctx.rect(r.x + 1, r.y + 1, r.w - 2, r.h - 2);
    ctx.clip();

    const [sx0, sy0] = S(0, 1);
    const [sx1, sy1] = S(1, 0);
    ctx.strokeStyle = COLORS.borderStrong;
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.strokeRect(Math.round(sx0) + 0.5, Math.round(sy0) + 0.5, Math.round(sx1 - sx0), Math.round(sy1 - sy0));
    ctx.setLineDash([]);

    const pts = [0, 1, 2, 3].map(k => S(c[2 * k], c[2 * k + 1]));
    const outline = () => {
        ctx.beginPath();
        pts.forEach(([px, py], k) => (k ? ctx.lineTo(px, py) : ctx.moveTo(px, py)));
        ctx.closePath();
    };
    outline();
    ctx.fillStyle = rgba(color, 0.14);
    ctx.fill();

    const map = quadMap(c);
    ctx.strokeStyle = rgba(color, 0.35);
    ctx.beginPath();
    for (let i = 1; i < 4; i++) {
        const t = i / 4;
        for (const [a, b] of [[map(t, 0), map(t, 1)], [map(0, t), map(1, t)]]) {
            const [ax, ay] = S(a[0], a[1]);
            const [bx, by] = S(b[0], b[1]);
            ctx.moveTo(ax, ay);
            ctx.lineTo(bx, by);
        }
    }
    ctx.stroke();

    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    outline();
    ctx.stroke();
    ctx.restore();

    ctx.save();
    pts.forEach(([px, py], k) => {
        ctx.beginPath();
        ctx.arc(px, py, k === active ? 5.5 : 4, 0, Math.PI * 2);
        ctx.fillStyle = k === active ? handleColor : color;
        ctx.fill();
        ctx.strokeStyle = COLORS.nodeBody;
        ctx.lineWidth = 1.5;
        ctx.stroke();
    });
    ctx.restore();
}
