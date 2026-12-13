/**
 * Render 3D runtime state shared by the node classes (Render 3D, Bloom): the app (set by
 * installRender3D), a compile epoch, the render_preview size override, CPU reads of
 * control-rate inputs, the size of render targets that follow the output being shown.
 */
import { controlValueOf, readSourceOutput } from '../core/control/ControlRuntime.js';
import { cpuDefault, getControlPlan } from '../core/control/rates.js';
import { clock } from '../core/Clock.js';
import { ShaderPreview } from '../rendering/ShaderPreview.js';
import { quality } from '../rendering/QualityGovernor.js';

export const R3D = {
    app: null,
    epoch: 0,               // bumped on every compile (data edits recompile)
    sizeOverride: null,     // { w, h } while render_preview renders (output size = render size)
    stats: { renders: 0, ms: 0 },
};

const ENV = { u: clock.u, mouse: [0.5, 0.5] };

/** Connection into input `index` of node (plain loop, no allocation). */
export function connAt(node, index) {
    const g = node.graph;
    if (!g) return null;
    const cs = g.connections;
    for (let i = 0; i < cs.length; i++) {
        const c = cs[i];
        if (c.toNode === node && c.toInput === index) return c;
    }
    return null;
}

/**
 * CPU value of input `index`: a control-rate / CPU source cable, else the inline value or
 * the input default (u_time etc.). Numbers only (vectors: first component).
 */
export function cpuInput(node, index, fallback = 0) {
    const input = node.inputs[index];
    if (!input) return fallback;
    const c = connAt(node, index);
    let v;
    if (c) {
        v = controlValueOf(c);
        if (v === undefined) {
            const src = c.fromNode;
            const g = src.graph;
            const plan = g && (g._controlPlan || getControlPlan(g));
            const kind = plan ? plan.kindOf(src) : 'pixel';
            if (kind === 'source' || src.isJSNode) v = readSourceOutput(src, c.fromOutput, ENV);
            else if (src.definition && src.definition.isConstantNode) v = src.data.value;
            else if (src.type === 'Time') v = clock.u.time;
            else v = undefined;
        }
    } else {
        ENV.u = clock.u;
        ENV.mouse[0] = ShaderPreview.mouseX;
        ENV.mouse[1] = ShaderPreview.mouseY;
        v = cpuDefault(node, input, ENV);
    }
    if (Array.isArray(v)) v = v[0];
    if (typeof v === 'boolean') v = v ? 1 : 0;
    v = Number(v);
    return Number.isFinite(v) ? v : fallback;
}

/** Index of an input by name (cached per definition). */
export function inputIndex(node, name) {
    const ins = node.inputs;
    for (let i = 0; i < ins.length; i++) if (ins[i].name === name) return i;
    return -1;
}

/** Size of a texture made by a node output (Feedback, JS / control textures, Render 3D), or null. */
export function textureSizeOf(node, outputIndex) {
    if (!node) return null;
    if (node.isFeedbackNode) {
        const w = node.bufferWidth || node.data.width, h = node.bufferHeight || node.data.height;
        return w && h ? [w, h] : null;
    }
    if ((node.isRender3DNode || node.isBloomNode) && node.targets) return [node.targets.w, node.targets.h];
    if (node.textures && node.outputs[outputIndex]) {
        const t = node.textures.get(node.outputs[outputIndex].name);
        if (t && t.w) return [t.w, t.h];
    }
    return null;
}

// Largest output shown recently (QualityGovernor.outputs), scanned without allocations
const scan = { best: null, prev: null, area: 0, now: 0 };
function scanOutput(o, kind) {
    if (scan.now - o.at > 700) return;
    if (kind === 'previews') { scan.prev = o; return; }
    const a = o.w * o.h * (o.scale || 1) * (o.scale || 1);
    if (a > scan.area) { scan.area = a; scan.best = o; }
}

/**
 * Render size of a node's targets, written into out ([w, h]): the render_preview size while
 * one renders (R3D.sizeOverride), data.width x height when data.size is 'fixed', else the
 * largest output shown recently x its render-quality scale, capped by data.maxSize.
 * curW / curH = the current target size, kept for tiny changes (no realloc churn).
 */
export function targetSizeFor(d, maxTexture, curW, curH, out) {
    let w, h;
    const ov = R3D.sizeOverride;
    const follow = !!ov && d.size !== 'fixed';
    if (follow) { w = ov.w; h = ov.h; }
    else if (d.size === 'fixed') { w = d.width; h = d.height; }
    else {
        scan.now = performance.now();
        quality.outputs.forEach(scanOutput);
        const best = scan.best || scan.prev;
        scan.best = scan.prev = null; scan.area = 0;
        if (best) { w = best.w * (best.scale || 1); h = best.h * (best.scale || 1); }
        else { w = 640; h = 400; }
    }
    const max = Math.min(Math.max(64, d.maxSize || 1920), maxTexture);
    const long = Math.max(w, h);
    if (long > max && !follow) { w = w * max / long; h = h * max / long; }
    w = Math.max(16, Math.min(maxTexture, Math.round(w)));
    h = Math.max(16, Math.min(maxTexture, Math.round(h)));
    // Hysteresis: keep the current size for tiny changes
    if (curW && !follow && Math.abs(curW - w) <= Math.max(2, curW * 0.02) && Math.abs(curH - h) <= Math.max(2, curH * 0.02) && Math.abs(curW / curH - w / h) < 0.01) {
        w = curW; h = curH;
    }
    out[0] = w; out[1] = h;
    return out;
}

/**
 * Register the live values of the uniforms only a node's own programs use (Params,
 * constants in uniform mode), after the registry was rebuilt from the previews.
 */
export function registerOwnUniforms(graph, lists) {
    const app = R3D.app;
    const reg = graph && graph.uniformRegistry;
    const cm = app && app.compilationManager;
    if (!reg || !cm || typeof cm.findNodeByRemappedName !== 'function') return;
    for (const list of lists) {
        if (!list) continue;
        for (const u of list) {
            if (u.feedbackNodeId !== undefined || u.microphoneNodeId !== undefined || u.midiCCNodeId !== undefined || u.type === 'sampler2D') continue;
            if (reg.hasUniform(u.name)) continue;
            const src = cm.findNodeByRemappedName(u.name);
            if (src) reg.registerUniform(u.name, u.type, u.value, src);
        }
    }
}
