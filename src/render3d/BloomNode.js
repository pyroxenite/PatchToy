/**
 * Bloom node: HDR bloom of its `in` sub-graph, this frame (no Feedback delay).
 *
 * Shares the Render 3D runtime (src/render3d): it compiles with the Render 3D nodes
 * (Render3DManager.compileAll), renders lazily the first time a consumer binds one of its
 * textures in a frame (textureOwner / liveTexture, see FeedbackRenderer.injectFeedbackTextures),
 * follows the size of the output being shown (targetSizeFor) and saves / restores the GL
 * state around its passes (GLStateGuard), so it can run in the middle of another
 * renderer's uniform setup. Laziness means a Bloom nobody shows costs nothing; a Bloom
 * only needed by hidden SceneSwitcher scenes is skipped like their Feedback passes.
 *
 * Passes (RGBA16F, RGBA8 where float targets are unavailable):
 *   scene      the compiled `in` sub-graph, full size              (compiled, bl_ctl.x = 0)
 *   params     threshold, knee, intensity, radius into a 1x1 texel (same program, bl_ctl.x = 1):
 *              connected inputs are GLSL (Params, ScenePresence, Time... never recompile),
 *              unconnected ones the live data values (bl_data)
 *   down       13-tap downsample chain, up to 6 levels; the first level applies the
 *              Karis average (no fireflies) and the soft-knee threshold
 *   up         9-tap tent upsample, accumulated coarse to fine (radius = scatter)
 *   composite  color = in + bloom * intensity, bloom = the bloom alone (MRT)
 */
import { LibraryNode } from '../nodes/LibraryNode.js';
import { TypeRegistry } from '../core/TypeRegistry.js';
import { clock } from '../core/Clock.js';
import { sceneGates, feedbackPassActive } from '../core/scenes.js';
import { programCache, quadBuffer } from '../rendering/glResources.js';
import { R3D, targetSizeFor, registerOwnUniforms } from './runtime.js';
import { inputConn, uniformValues } from './compile.js';
import { GLStateGuard, bindProgramUniforms, glCaps } from './gl.js';

const MAX_LEVELS = 6;
const SCALARS = ['threshold', 'knee', 'intensity', 'radius'];
const DEFAULTS = { threshold: 1, knee: 0.5, intensity: 0.8, radius: 0.6 };
// Data fields read every render (set_node_data / inline fields: no recompile)
export const BLOOM_RUNTIME_KEYS = new Set([...SCALARS, 'maxSize']);
// rgba8 fallback: the parameter texel stores value / 16
const PARAM_SCALE_8 = 16;

function label(node) {
    return `Bloom #${node.id}`;
}

// ----------------------------------------------------------------------
// Compile: the `in` sub-graph and the connected parameters, one program
// ----------------------------------------------------------------------

/**
 * Generate the scene / params program of a Bloom node with the app's ShaderCompiler.
 * Returns { vs, fs, uniforms, errors, warnings, errorNodeIds, connected }.
 */
export function compileBloom(node, graph, compiler) {
    const res = { vs: null, fs: null, uniforms: [], errors: [], warnings: [], errorNodeIds: [], connected: [] };
    const savedQuiet = compiler.quiet;
    compiler.quiet = true; // errors are reported on the node (CompilationManager / compile tool)
    try {
        compiler.reset();
        compiler.compileRoot = node;
        let color = 'vec4(0.0)';
        const c = inputConn(graph, node, 'in');
        if (c) {
            const src = compiler.resolveConnection(c, graph, node);
            if (src && src.type === 'sampler2D') {
                compiler.addUniform('u_resolution');
                color = `texture(${src.value}, gl_FragCoord.xy / u_resolution)`;
            } else if (src && TypeRegistry.isStruct(src.type)) {
                compiler.addError(`${label(node)}.in: expected a colour (vec4 / vec3 / float) or a texture, got ${src.type}`, node.id);
            } else if (src) {
                color = compiler.convertForInput(src.value, src.type, 'vec4', node);
            }
        }
        const params = SCALARS.map((name, i) => {
            const pc = inputConn(graph, node, name);
            if (!pc) return `bl_data.${'xyzw'[i]}`;
            res.connected.push(name);
            const src = compiler.resolveConnection(pc, graph, node);
            if (!src) return '0.0';
            return `float(${compiler.convertForInput(src.value, src.type, 'float', node)})`;
        });
        // bl_ctl = (pass: 0 scene / 1 params, params encode scale, 0, 0); values set per render
        compiler.addUniform({ name: 'bl_ctl', type: 'vec4', value: [0, 1, 0, 0] });
        compiler.addUniform({ name: 'bl_data', type: 'vec4', value: [1, 0.5, 0.8, 0.6] });
        if (compiler.errors.length) {
            res.errors.push(...compiler.errors.map(e => (e.startsWith(label(node)) ? e : `${label(node)}: ${e}`)));
            if (compiler.errorNodeId !== null && compiler.errorNodeId !== undefined) res.errorNodeIds.push(compiler.errorNodeId);
            return res;
        }
        res.fs = compiler.buildFragmentShader(`(bl_ctl.x < 0.5 ? ${color} : vec4(${params.join(', ')}) * bl_ctl.y)`);
        res.vs = compiler.getVertexShader();
        res.uniforms = uniformValues(compiler);
        res.warnings = compiler.warnings.slice();
    } catch (e) {
        console.error('[bloom] compile failed', e);
        res.errors.push(`${label(node)}: ${e.message}`);
    } finally {
        compiler.quiet = savedQuiet;
        compiler.reset();
    }
    return res;
}

// ----------------------------------------------------------------------
// Fixed passes (one set per context)
// ----------------------------------------------------------------------

const PASS_VS = `#version 300 es
in vec2 a_position;
out vec2 v_uv;
void main() {
    v_uv = a_position * 0.5 + 0.5;
    gl_Position = vec4(a_position, 0.0, 1.0);
}`;

const PASS_HEAD = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_params;
uniform float u_pscale;
// threshold, knee, intensity, radius (written by the params pass)
vec4 blParams() {
    return texelFetch(u_params, ivec2(0), 0) * u_pscale;
}
vec3 blTent(sampler2D t, vec2 uv, vec2 px) {
    vec3 s = texture(t, uv).rgb * 4.0;
    s += (texture(t, uv + vec2(px.x, 0.0)).rgb + texture(t, uv - vec2(px.x, 0.0)).rgb +
          texture(t, uv + vec2(0.0, px.y)).rgb + texture(t, uv - vec2(0.0, px.y)).rgb) * 2.0;
    s += texture(t, uv + px).rgb + texture(t, uv - px).rgb +
         texture(t, uv + vec2(px.x, -px.y)).rgb + texture(t, uv - vec2(px.x, -px.y)).rgb;
    return s * (1.0 / 16.0);
}
`;

// 13-tap downsample (Jimenez 2014): five overlapping 2x2 boxes
const DOWN_FS = `${PASS_HEAD}
uniform sampler2D u_src;
uniform vec2 u_texel;
uniform float u_prefilter;
out vec4 o_color;
vec3 tap(float x, float y) {
    return texture(u_src, v_uv + vec2(x, y) * u_texel).rgb;
}
float karis(vec3 c) {
    return 1.0 / (1.0 + dot(c, vec3(0.2126, 0.7152, 0.0722)));
}
void main() {
    vec3 a = tap(-2.0, 2.0), b = tap(0.0, 2.0), c = tap(2.0, 2.0);
    vec3 d = tap(-2.0, 0.0), e = tap(0.0, 0.0), f = tap(2.0, 0.0);
    vec3 g = tap(-2.0, -2.0), h = tap(0.0, -2.0), k = tap(2.0, -2.0);
    vec3 j = tap(-1.0, 1.0), l = tap(1.0, 1.0), m = tap(-1.0, -1.0), n = tap(1.0, -1.0);
    vec3 g0 = (j + l + m + n) * 0.25;
    vec3 g1 = (a + b + d + e) * 0.25;
    vec3 g2 = (b + c + e + f) * 0.25;
    vec3 g3 = (d + e + g + h) * 0.25;
    vec3 g4 = (e + f + h + k) * 0.25;
    vec3 col;
    if (u_prefilter > 0.5) {
        // Karis average: a single very bright texel does not flicker
        float w0 = 0.5 * karis(g0), w1 = 0.125 * karis(g1), w2 = 0.125 * karis(g2), w3 = 0.125 * karis(g3), w4 = 0.125 * karis(g4);
        col = (g0 * w0 + g1 * w1 + g2 * w2 + g3 * w3 + g4 * w4) / (w0 + w1 + w2 + w3 + w4);
        // NaN / Inf in the scene must not spread over the frame
        if (!(abs(col.r) + abs(col.g) + abs(col.b) < 1e20)) col = vec3(0.0);
        col = max(col, vec3(0.0));
        // Soft-knee threshold: knee = softness as a fraction of the threshold
        vec4 P = blParams();
        float thr = max(P.x, 0.0);
        float knee = thr * clamp(P.y, 0.0, 1.0) + 1e-5;
        float br = max(col.r, max(col.g, col.b));
        float rq = clamp(br - thr + knee, 0.0, 2.0 * knee);
        rq = rq * rq / (4.0 * knee);
        col *= max(rq, br - thr) / max(br, 1e-5);
    } else {
        col = g0 * 0.5 + (g1 + g2 + g3 + g4) * 0.125;
    }
    o_color = vec4(col, 1.0);
}`;

// Tent upsample of the coarser level, blended over this level (scatter = radius)
const UP_FS = `${PASS_HEAD}
uniform sampler2D u_low;
uniform sampler2D u_high;
uniform vec2 u_texel;
out vec4 o_color;
void main() {
    float scatter = mix(0.05, 0.95, clamp(blParams().w, 0.0, 1.0));
    o_color = vec4(mix(texture(u_high, v_uv).rgb, blTent(u_low, v_uv, u_texel), scatter), 1.0);
}`;

const COMPOSITE_FS = `${PASS_HEAD}
uniform sampler2D u_scene;
uniform sampler2D u_bloom;
uniform vec2 u_texel;
layout(location = 0) out vec4 o_color;
layout(location = 1) out vec4 o_bloom;
void main() {
    vec4 sc = texture(u_scene, v_uv);
    vec3 b = blTent(u_bloom, v_uv, u_texel) * max(blParams().z, 0.0);
    o_color = vec4(sc.rgb + b, max(sc.a, clamp(max(b.r, max(b.g, b.b)), 0.0, 1.0)));
    o_bloom = vec4(b, 1.0);
}`;

const fixedPrograms = new WeakMap();

/** The down / up / composite programs of a context (null when they fail to link). */
function bloomPrograms(gl) {
    let p = fixedPrograms.get(gl);
    if (p !== undefined) return p;
    const link = (fs) => {
        const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
        const vs = sh(gl.VERTEX_SHADER, PASS_VS), f = sh(gl.FRAGMENT_SHADER, fs);
        const prog = gl.createProgram();
        gl.attachShader(prog, vs); gl.attachShader(prog, f);
        gl.bindAttribLocation(prog, 0, 'a_position');
        gl.linkProgram(prog);
        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
            console.error('[bloom] pass failed to link:', gl.getShaderInfoLog(f) || gl.getProgramInfoLog(prog));
            gl.deleteShader(vs); gl.deleteShader(f); gl.deleteProgram(prog);
            return null;
        }
        gl.deleteShader(vs); gl.deleteShader(f);
        const L = { program: prog };
        const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
        for (let i = 0; i < n; i++) {
            const info = gl.getActiveUniform(prog, i);
            if (info) L[info.name] = gl.getUniformLocation(prog, info.name);
        }
        return L;
    };
    const down = link(DOWN_FS), up = link(UP_FS), composite = link(COMPOSITE_FS);
    p = down && up && composite ? { down, up, composite } : null;
    fixedPrograms.set(gl, p);
    return p;
}

// ----------------------------------------------------------------------
// Render targets
// ----------------------------------------------------------------------

/** scene, mip chain (down + up), params texel, output textures (color, bloom). */
class BloomTargets {
    constructor(gl) {
        this.gl = gl;
        this.w = 0;
        this.h = 0;
        this.key = '';
        this.float = false;
        this.forceRGBA8 = false;
        this.scene = null;
        this.params = null;
        this.mips = [];
        this.ups = [];
        this.out = null;        // framebuffer: color (+ bloom)
        this.tex = { color: null, bloom: null };
        this.bytes = 0;
    }

    /** Number of downsample levels for a w x h scene (the smallest level is at least 2 px). */
    static levels(w, h) {
        let n = 0;
        let s = Math.min(w, h);
        while (n < MAX_LEVELS && s >= 4) { s = Math.floor(s / 2); n++; }
        return Math.max(1, n);
    }

    /** (Re)allocate for w x h (bloom: also the bloom-only texture). True when (re)created. */
    ensure(w, h, bloom) {
        const key = `${w}x${h}|${bloom ? 1 : 0}`;
        if (key === this.key && this.out) return false;
        this.release();
        this.key = key;
        this.w = w;
        this.h = h;
        const gl = this.gl;
        this.float = glCaps(gl).floatRT && !this.forceRGBA8;
        const fmt = this.float ? [gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT] : [gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE];
        const texture = (tw, th, filter) => {
            const tex = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.texImage2D(gl.TEXTURE_2D, 0, fmt[0], tw, th, 0, fmt[1], fmt[2], null);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            return tex;
        };
        const target = (tw, th, filter = gl.LINEAR) => {
            const tex = texture(tw, th, filter);
            const fbo = gl.createFramebuffer();
            gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
            return { tex, fbo, w: tw, h: th };
        };
        this.scene = target(w, h);
        this.params = target(1, 1, gl.NEAREST);
        let lw = w, lh = h;
        const n = BloomTargets.levels(w, h);
        for (let i = 0; i < n; i++) {
            lw = Math.max(1, Math.floor(lw / 2));
            lh = Math.max(1, Math.floor(lh / 2));
            this.mips.push(target(lw, lh));
            if (i < n - 1) this.ups.push(target(lw, lh));
        }
        // Outputs: color (attachment 0) and, when wired, bloom (attachment 1) in one framebuffer
        const color = target(w, h);
        this.tex.color = color.tex;
        this.out = color.fbo;
        if (bloom) {
            this.tex.bloom = texture(w, h, gl.LINEAR);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, this.tex.bloom, 0);
            gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
        }
        this.ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.bindTexture(gl.TEXTURE_2D, null);
        if (!this.ok && this.float) {
            // A float target the driver can't render to: fall back to rgba8
            console.warn('[bloom] rgba16f framebuffer is incomplete, falling back to rgba8');
            this.forceRGBA8 = true;
            this.key = '';
            return this.ensure(w, h, bloom);
        }
        let px = w * h * (bloom ? 3 : 2);
        for (const t of [...this.mips, ...this.ups]) px += t.w * t.h;
        this.bytes = px * (this.float ? 8 : 4);
        return true;
    }

    release() {
        const gl = this.gl;
        if (!gl) return;
        const free = (t) => { if (!t) return; gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fbo); };
        free(this.scene);
        free(this.params);
        for (const t of this.mips) free(t);
        for (const t of this.ups) free(t);
        if (this.tex.color) gl.deleteTexture(this.tex.color);
        if (this.tex.bloom) gl.deleteTexture(this.tex.bloom);
        if (this.out) gl.deleteFramebuffer(this.out);
        this.scene = this.params = this.out = null;
        this.mips = [];
        this.ups = [];
        this.tex.color = this.tex.bloom = null;
        this.key = '';
        this.bytes = 0;
    }
}

/** Draw the fullscreen quad into fbo (w x h). */
function drawQuad(gl, loc, fbo, w, h) {
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbo);
    gl.viewport(0, 0, w, h);
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer(gl));
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
}

// ----------------------------------------------------------------------
// Node
// ----------------------------------------------------------------------

export class BloomNode extends LibraryNode {
    constructor(id, type, x, y) {
        super(id, type, x, y);
        this.isBloomNode = true;
        this.targets = null;
        this.compiled = null;
        this.compileErrors = [];
        this.program = null;   // ProgramCache entry of the scene / params program
        this.guard = null;
        this.wants = { bloom: false };
        this.stats = { w: 0, h: 0, levels: 0, ms: 0, renders: 0, frame: -1, links: 0 };
        this._size = [0, 0];
        this._stampFrame = -1;
        this._stampTime = NaN;
        this._stampBeat = NaN;
        this._stampEpoch = -1;
        this._stampOv = null;
        this._rendering = false;
        this._gates = null;
        this._ctl = null;
        this._dataU = null;
    }

    /** Inline fields of the parameters: live values (no recompile), saved like uniform edits. */
    rebuildTextInputs() {
        super.rebuildTextInputs();
        for (const k of SCALARS) {
            const ti = this.textInputs && this.textInputs[k];
            if (!ti) continue;
            ti.onChange = (v) => {
                const num = parseFloat(v);
                if (Number.isNaN(num)) return;
                this.data[k] = num;
                const g = this.graph;
                if (g && g.onUniformValueChanged) g.onUniformValueChanged(this);
                if (g && g.render) g.render();
            };
        }
    }

    isInErrorState() {
        return !!(this.hasError || (this.compileErrors && this.compileErrors.length));
    }

    getHeaderIcon() {
        return 'feedback';
    }

    /** Value of a parameter field (data, else its default). */
    param(name) {
        const v = Number(this.data[name]);
        return Number.isFinite(v) ? v : DEFAULTS[name];
    }

    // ------------------------------------------------------------------ compile

    /** Generate + link the scene / params program (CompilationManager.compile, or on first use). */
    compile() {
        const app = R3D.app;
        if (!app || !this.graph) return null;
        const gl = app.sharedGL;
        // The previous program is released after the new one is acquired: an unchanged source relinks nothing
        const prev = this.program;
        this.program = null;
        const res = compileBloom(this, this.graph, app.shaderCompiler);
        this.compiled = res;
        this.compileErrors = res.errors.slice();
        this._gates = this.graph.nodes.some(n => n.isSceneSwitcher) ? sceneGates(this.graph) : null;
        // The bloom-only texture exists while that output is wired (getTexture also asks for it)
        this.wants.bloom = this.graph.connections.some(c => c.fromNode === this && this.outputs[c.fromOutput] && this.outputs[c.fromOutput].name === 'bloom');
        if (res.fs && gl) {
            // Textures of the compiled uniforms (Feedback, JS, image Params, Render 3D, other Blooms)
            const fr = app.feedbackRenderer;
            if (fr) fr.injectFeedbackTextures({ uniformValues: res.uniforms }, gl);
            for (const u of res.uniforms) {
                if (u.jsTextureNodeId === this.id) {
                    this.compileErrors.push(`${label(this)}.in samples this Bloom's own output: route it through a Feedback node (previous frame)`);
                    u.textureOwner = null; u.texture = null;
                }
            }
            const cache = programCache(gl);
            const entry = cache.acquire(res.vs, res.fs);
            if (entry.fresh) this.stats.links++;
            if (entry.status !== 'ready') {
                const err = entry.error || { stage: 'link', log: 'program failed to link' };
                const log = String(err.log || '').split('\n').filter(Boolean).slice(0, 3).join(' | ');
                this.compileErrors.push(`${label(this)}: ${err.stage} shader: ${log}`);
                console.warn(`[bloom] program failed (${err.stage}):\n${err.log}`);
                cache.release(entry);
            } else {
                this.program = entry;
            }
        }
        if (prev && gl) programCache(gl).release(prev);
        this._ctl = res.uniforms.find(u => u.name === 'bl_ctl') || null;
        this._dataU = res.uniforms.find(u => u.name === 'bl_data') || null;
        this.registerUniforms();
        this._stampEpoch = -1;
        return res;
    }

    releaseProgram() {
        if (this.program && R3D.app && R3D.app.sharedGL) programCache(R3D.app.sharedGL).release(this.program);
        this.program = null;
        this.compiled = null;
    }

    /** Live values of the uniforms only this program uses (Params, constants in uniform mode). */
    registerUniforms() {
        if (this.compiled) registerOwnUniforms(this.graph, [this.compiled.uniforms]);
    }

    // ------------------------------------------------------------------ textures (consumers)

    /** Texture of an output (created at the current size; consumers re-resolve with liveTexture). */
    getTexture(gl, key) {
        if (key === 'bloom') this.wants.bloom = true;
        this.ensureTargets(gl);
        return this.targets ? this.targets.tex[key] || this.targets.tex.color : null;
    }

    /** This frame's texture of an output: renders first when needed. */
    liveTexture(key) {
        if (!this.targets) return null;
        this.renderIfNeeded();
        return this.targets.tex[key] || null;
    }

    ensureTargets(gl) {
        if (!this.targets) this.targets = new BloomTargets(gl);
        const t = this.targets;
        const s = targetSizeFor(this.data, glCaps(gl).maxTexture, t.w, t.h, this._size);
        t.ensure(s[0], s[1], this.wants.bloom);
    }

    isFresh() {
        return this._stampFrame === clock.frame && this._stampTime === clock.u.time && this._stampBeat === clock.u.beatTime &&
            this._stampEpoch === R3D.epoch && this._stampOv === R3D.sizeOverride;
    }

    /** Needed this frame? False only when every path to a Preview goes through hidden scenes. */
    sceneActive() {
        return !this._gates || feedbackPassActive(this, this._gates, this.graph);
    }

    renderIfNeeded() {
        if (this._rendering || this.isFresh() || !this.sceneActive()) return;
        this._stampFrame = clock.frame;
        this._stampTime = clock.u.time;
        this._stampBeat = clock.u.beatTime;
        this._stampEpoch = R3D.epoch;
        this._stampOv = R3D.sizeOverride;
        try {
            this.render();
        } catch (e) {
            if (!this._warned) { this._warned = true; console.warn(`[bloom] ${label(this)}: render failed`, e); }
        }
    }

    // ------------------------------------------------------------------ render

    render() {
        const app = R3D.app;
        if (!app || !app.sharedGL || !this.graph) return;
        const gl = app.sharedGL;
        if (!this.compiled) this.compile();
        const e = this.program;
        const P = bloomPrograms(gl);
        if (!e || !P) return;
        const t0 = performance.now();
        this._rendering = true;
        if (!this.guard) this.guard = new GLStateGuard(gl);
        const guard = this.guard;
        guard.begin();
        try {
            // (re)allocations bind textures on the active unit: make it unit 0, restored by the guard
            guard.bindTexture(0, null);
            this.ensureTargets(gl);
            const T = this.targets;
            const W = T.w, H = T.h;
            const pscale = T.float ? 1 : PARAM_SCALE_8;
            gl.disable(gl.BLEND);
            gl.disable(gl.DEPTH_TEST);
            gl.disable(gl.CULL_FACE);
            gl.disable(gl.SCISSOR_TEST);
            gl.bindVertexArray(null);

            // ---------------- scene + params (the compiled program)
            if (this._ctl) { const v = this._ctl.value; v[0] = 0; v[1] = 1 / pscale; }
            if (this._dataU) {
                const v = this._dataU.value;
                v[0] = this.param('threshold'); v[1] = this.param('knee'); v[2] = this.param('intensity'); v[3] = this.param('radius');
            }
            gl.useProgram(e.program);
            bindProgramUniforms(gl, e.uniforms, this.compiled.uniforms, this.graph.uniformRegistry, guard, W, H, this.graph, 1);
            // (a texture bound above may have rendered another node: our program is back, targets are set below)
            const loc = e.aPosition >= 0 ? e.aPosition : 0;
            drawQuad(gl, loc, T.scene.fbo, W, H);
            if (e.uniforms.bl_ctl) gl.uniform4f(e.uniforms.bl_ctl, 1, 1 / pscale, 0, 0);
            drawQuad(gl, loc, T.params.fbo, 1, 1);

            // ---------------- downsample chain (first level: Karis average + soft threshold)
            let L = P.down;
            gl.useProgram(L.program);
            gl.uniform1i(L.u_src, 0);
            gl.uniform1i(L.u_params, 1);
            gl.uniform1f(L.u_pscale, pscale);
            guard.bindTexture(1, T.params.tex);
            let src = T.scene;
            for (let i = 0; i < T.mips.length; i++) {
                const dst = T.mips[i];
                guard.bindTexture(0, src.tex);
                gl.uniform2f(L.u_texel, 1 / src.w, 1 / src.h);
                gl.uniform1f(L.u_prefilter, i === 0 ? 1 : 0);
                drawQuad(gl, 0, dst.fbo, dst.w, dst.h);
                src = dst;
            }

            // ---------------- upsample, coarse to fine
            L = P.up;
            gl.useProgram(L.program);
            gl.uniform1i(L.u_low, 0);
            gl.uniform1i(L.u_params, 1);
            gl.uniform1i(L.u_high, 2);
            gl.uniform1f(L.u_pscale, pscale);
            let low = T.mips[T.mips.length - 1];
            for (let i = T.ups.length - 1; i >= 0; i--) {
                const dst = T.ups[i];
                guard.bindTexture(0, low.tex);
                guard.bindTexture(2, T.mips[i].tex);
                gl.uniform2f(L.u_texel, 1 / low.w, 1 / low.h);
                drawQuad(gl, 0, dst.fbo, dst.w, dst.h);
                low = dst;
            }

            // ---------------- composite: color = in + bloom, bloom alone
            L = P.composite;
            gl.useProgram(L.program);
            gl.uniform1i(L.u_scene, 0);
            gl.uniform1i(L.u_params, 1);
            gl.uniform1i(L.u_bloom, 2);
            gl.uniform1f(L.u_pscale, pscale);
            guard.bindTexture(0, T.scene.tex);
            guard.bindTexture(2, low.tex);
            gl.uniform2f(L.u_texel, 1 / low.w, 1 / low.h);
            drawQuad(gl, 0, T.out, W, H);

            const st = this.stats;
            st.w = W; st.h = H; st.levels = T.mips.length;
            st.renders++;
        } finally {
            guard.end();
            this._rendering = false;
        }
        const ms = performance.now() - t0;
        this.stats.ms = this.stats.ms ? this.stats.ms * 0.9 + ms * 0.1 : ms;
        this.stats.frame = clock.frame;
    }

    // ------------------------------------------------------------------ lifecycle

    describe() {
        const s = this.stats;
        const t = this.targets;
        return {
            size: [s.w, s.h], levels: s.levels, format: t ? (t.float ? 'rgba16f' : 'rgba8') : null,
            gpu_mb: t ? +(t.bytes / 1048576).toFixed(1) : 0, cpu_ms: +s.ms.toFixed(2), renders: s.renders,
            program_links: s.links,
            params: Object.fromEntries(SCALARS.map(k => [k, this.compiled && this.compiled.connected.includes(k) ? 'connected' : this.param(k)])),
            errors: this.compileErrors.length ? this.compileErrors.slice() : undefined,
            warnings: this.compiled && this.compiled.warnings.length ? this.compiled.warnings.slice() : undefined,
        };
    }

    cleanup() {
        this.releaseProgram();
        if (this.targets) this.targets.release();
        this.targets = null;
    }
}
