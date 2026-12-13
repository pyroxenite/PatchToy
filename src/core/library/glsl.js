/**
 * Shared GLSL function library for the built-in node library.
 *
 * Every function is prefixed `pt_` and has a unique name (GLSL overloads would
 * collide with the compiler's per-name de-duplication). Node definitions never
 * list dependencies by hand: `collectLibrary(code)` scans generated code for
 * `pt_*` identifiers and returns the needed functions in dependency order, so
 * each shared function is emitted exactly once per shader.
 *
 * Functions may reference the built-in uniforms (u_resolution, u_time, ...);
 * the node helper detects those and declares them.
 */

export const GLSL_LIB = {
    // ------------------------------------------------------------------
    // Coordinates
    // ------------------------------------------------------------------

    /** Aspect-correct UV: (0.5, 0.5) at the center, short axis spans [0, 1]. */
    pt_uv: `vec2 pt_uv() {
    vec2 uv = gl_FragCoord.xy / u_resolution;
    float aspect = u_resolution.x / u_resolution.y;
    if (aspect > 1.0) {
        uv.x = (uv.x - 0.5) * aspect + 0.5;
    } else {
        uv.y = (uv.y - 0.5) / aspect + 0.5;
    }
    return uv;
}`,

    /** Stretched UV: (0,0) bottom-left, (1,1) top-right. */
    pt_uvStretch: `vec2 pt_uvStretch() {
    return gl_FragCoord.xy / u_resolution;
}`,

    /** Centered coordinates: (0,0) at the center, y spans [-1, 1]. */
    pt_centeredUV: `vec2 pt_centeredUV() {
    return (2.0 * gl_FragCoord.xy - u_resolution) / u_resolution.y;
}`,

    pt_rot2: `mat2 pt_rot2(float a) {
    float c = cos(a);
    float s = sin(a);
    return mat2(c, s, -s, c);
}`,

    /**
     * Inverse perspective map of the quad a (bottom-left), b (bottom-right), c (top-right),
     * d (top-left): the unit-square coordinates of p (xy) and 1 inside the quad, 0 outside (z).
     */
    pt_quadInverse: `vec3 pt_quadInverse(vec2 p, vec2 a, vec2 b, vec2 c, vec2 d) {
    vec2 s = a - b + c - d;
    vec2 d1 = b - c;
    vec2 d2 = d - c;
    float den = d1.x * d2.y - d2.x * d1.y;
    if (abs(den) < 1e-9) return vec3(p, 0.0);
    float g = (s.x * d2.y - d2.x * s.y) / den;
    float h = (d1.x * s.y - s.x * d1.y) / den;
    mat3 m = mat3(b.x - a.x + g * b.x, b.y - a.y + g * b.y, g,
                  d.x - a.x + h * d.x, d.y - a.y + h * d.y, h,
                  a.x, a.y, 1.0);
    if (abs(determinant(m)) < 1e-12) return vec3(p, 0.0);
    vec3 q = inverse(m) * vec3(p, 1.0);
    vec2 uv = q.xy / q.z;
    float inside = step(0.0, q.z) * step(0.0, uv.x) * step(uv.x, 1.0) * step(0.0, uv.y) * step(uv.y, 1.0);
    return vec3(uv, inside);
}`,

    /** Rodrigues rotation of p around axis by angle (radians). */
    pt_rotateAxis: `vec3 pt_rotateAxis(vec3 p, vec3 axis, float angle) {
    vec3 k = length(axis) > 1e-6 ? normalize(axis) : vec3(0.0, 1.0, 0.0);
    float c = cos(angle);
    float s = sin(angle);
    return p * c + cross(k, p) * s + k * dot(k, p) * (1.0 - c);
}`,

    // ------------------------------------------------------------------
    // Hashes (Dave Hoskins, "Hash without Sine", MIT)
    // ------------------------------------------------------------------

    pt_hash11: `float pt_hash11(float p) {
    p = fract(p * 0.1031);
    p *= p + 33.33;
    p *= p + p;
    return fract(p);
}`,

    pt_hash12: `float pt_hash12(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
}`,

    pt_hash13: `float pt_hash13(vec3 p3) {
    p3 = fract(p3 * 0.1031);
    p3 += dot(p3, p3.zyx + 31.32);
    return fract((p3.x + p3.y) * p3.z);
}`,

    pt_hash22: `vec2 pt_hash22(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.xx + p3.yz) * p3.zy);
}`,

    pt_hash33: `vec3 pt_hash33(vec3 p3) {
    p3 = fract(p3 * vec3(0.1031, 0.1030, 0.0973));
    p3 += dot(p3, p3.yxz + 33.33);
    return fract((p3.xxy + p3.yxx) * p3.zyx);
}`,

    // ------------------------------------------------------------------
    // Noise. pt_perlin2 / pt_perlin3 / pt_simplex2 / pt_fbm2 return ~[-1, 1].
    // ------------------------------------------------------------------

    pt_valueNoise2: `float pt_valueNoise2(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    float a = pt_hash12(i);
    float b = pt_hash12(i + vec2(1.0, 0.0));
    float c = pt_hash12(i + vec2(0.0, 1.0));
    float d = pt_hash12(i + vec2(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}`,

    pt_grad2: `float pt_grad2(vec2 cell, vec2 offset, vec2 f) {
    float a = 6.2831853 * pt_hash12(cell + offset);
    return dot(vec2(cos(a), sin(a)), f - offset);
}`,

    pt_perlin2: `float pt_perlin2(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
    float a = pt_grad2(i, vec2(0.0, 0.0), f);
    float b = pt_grad2(i, vec2(1.0, 0.0), f);
    float c = pt_grad2(i, vec2(0.0, 1.0), f);
    float d = pt_grad2(i, vec2(1.0, 1.0), f);
    return 1.4142 * mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}`,

    pt_grad3: `float pt_grad3(vec3 cell, vec3 offset, vec3 f) {
    vec3 g = normalize(pt_hash33(cell + offset) * 2.0 - 1.0 + vec3(1e-6));
    return dot(g, f - offset);
}`,

    pt_perlin3: `float pt_perlin3(vec3 p) {
    vec3 i = floor(p);
    vec3 f = fract(p);
    vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
    float n000 = pt_grad3(i, vec3(0.0, 0.0, 0.0), f);
    float n100 = pt_grad3(i, vec3(1.0, 0.0, 0.0), f);
    float n010 = pt_grad3(i, vec3(0.0, 1.0, 0.0), f);
    float n110 = pt_grad3(i, vec3(1.0, 1.0, 0.0), f);
    float n001 = pt_grad3(i, vec3(0.0, 0.0, 1.0), f);
    float n101 = pt_grad3(i, vec3(1.0, 0.0, 1.0), f);
    float n011 = pt_grad3(i, vec3(0.0, 1.0, 1.0), f);
    float n111 = pt_grad3(i, vec3(1.0, 1.0, 1.0), f);
    float x00 = mix(n000, n100, u.x);
    float x10 = mix(n010, n110, u.x);
    float x01 = mix(n001, n101, u.x);
    float x11 = mix(n011, n111, u.x);
    return 1.1547 * mix(mix(x00, x10, u.y), mix(x01, x11, u.y), u.z);
}`,

    // Simplex noise 2D (Ashima Arts / Stefan Gustavson, MIT)
    pt_permute3: `vec3 pt_permute3(vec3 x) {
    return mod(((x * 34.0) + 1.0) * x, 289.0);
}`,

    pt_simplex2: `float pt_simplex2(vec2 v) {
    const vec4 C = vec4(0.211324865405187, 0.366025403784439, -0.577350269189626, 0.024390243902439);
    vec2 i = floor(v + dot(v, C.yy));
    vec2 x0 = v - i + dot(i, C.xx);
    vec2 i1 = (x0.x > x0.y) ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
    vec4 x12 = x0.xyxy + C.xxzz;
    x12.xy -= i1;
    i = mod(i, 289.0);
    vec3 p = pt_permute3(pt_permute3(i.y + vec3(0.0, i1.y, 1.0)) + i.x + vec3(0.0, i1.x, 1.0));
    vec3 m = max(0.5 - vec3(dot(x0, x0), dot(x12.xy, x12.xy), dot(x12.zw, x12.zw)), 0.0);
    m = m * m;
    m = m * m;
    vec3 x = 2.0 * fract(p * C.www) - 1.0;
    vec3 h = abs(x) - 0.5;
    vec3 ox = floor(x + 0.5);
    vec3 a0 = x - ox;
    m *= 1.79284291400159 - 0.85373472095314 * (a0 * a0 + h * h);
    vec3 g;
    g.x = a0.x * x0.x + h.x * x0.y;
    g.yz = a0.yz * x12.xz + h.yz * x12.yw;
    return 130.0 * dot(m, g);
}`,

    pt_fbm2: `float pt_fbm2(vec2 p, int octaves, float lacunarity, float gain) {
    float sum = 0.0;
    float amp = 0.5;
    float norm = 0.0;
    mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
    for (int i = 0; i < 12; i++) {
        if (i >= octaves) break;
        sum += amp * pt_perlin2(p);
        norm += amp;
        p = rot * p * lacunarity + vec2(17.13, 9.71);
        amp *= gain;
    }
    return sum / max(norm, 1e-4);
}`,

    /** x: distance to nearest point (F1), y: F2 - F1 (cell edges), z: cell id in [0, 1]. */
    pt_voronoi2: `vec3 pt_voronoi2(vec2 p, float jitter) {
    vec2 n = floor(p);
    vec2 f = fract(p);
    float d1 = 8.0;
    float d2 = 8.0;
    float id = 0.0;
    for (int j = -1; j <= 1; j++) {
        for (int i = -1; i <= 1; i++) {
            vec2 g = vec2(float(i), float(j));
            vec2 o = 0.5 + (pt_hash22(n + g) - 0.5) * jitter;
            vec2 r = g + o - f;
            float d = dot(r, r);
            if (d < d1) {
                d2 = d1;
                d1 = d;
                id = pt_hash12(n + g);
            } else if (d < d2) {
                d2 = d;
            }
        }
    }
    d1 = sqrt(d1);
    d2 = sqrt(d2);
    return vec3(d1, d2 - d1, id);
}`,

    /** Inigo Quilez style two-level domain warp; returns the warped point. */
    pt_domainWarp2: `vec2 pt_domainWarp2(vec2 p, float strength, int octaves) {
    vec2 q = vec2(pt_fbm2(p, octaves, 2.0, 0.5), pt_fbm2(p + vec2(5.2, 1.3), octaves, 2.0, 0.5));
    vec2 r = vec2(pt_fbm2(p + strength * q + vec2(1.7, 9.2), octaves, 2.0, 0.5),
                  pt_fbm2(p + strength * q + vec2(8.3, 2.8), octaves, 2.0, 0.5));
    return p + strength * r;
}`,

    // Ordered dithering thresholds in [0, 1)
    pt_bayer2: `float pt_bayer2(vec2 a) {
    a = floor(a);
    return fract(a.x / 2.0 + a.y * a.y * 0.75);
}`,

    pt_bayer4: `float pt_bayer4(vec2 a) {
    return pt_bayer2(0.5 * a) * 0.25 + pt_bayer2(a);
}`,

    // ------------------------------------------------------------------
    // 2D signed distance functions (Inigo Quilez, MIT)
    // ------------------------------------------------------------------

    pt_sdBox2: `float pt_sdBox2(vec2 p, vec2 b) {
    vec2 d = abs(p) - b;
    return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
}`,

    pt_sdSegment: `float pt_sdSegment(vec2 p, vec2 a, vec2 b) {
    vec2 pa = p - a;
    vec2 ba = b - a;
    float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-8), 0.0, 1.0);
    return length(pa - ba * h);
}`,

    pt_sdEqTriangle: `float pt_sdEqTriangle(vec2 p, float r) {
    const float k = 1.7320508;
    p.x = abs(p.x) - r;
    p.y = p.y + r / k;
    if (p.x + k * p.y > 0.0) p = vec2(p.x - k * p.y, -k * p.x - p.y) / 2.0;
    p.x -= clamp(p.x, -2.0 * r, 0.0);
    return -length(p) * sign(p.y);
}`,

    pt_sdHexagon: `float pt_sdHexagon(vec2 p, float r) {
    const vec3 k = vec3(-0.866025404, 0.5, 0.577350269);
    p = abs(p);
    p -= 2.0 * min(dot(k.xy, p), 0.0) * k.xy;
    p -= vec2(clamp(p.x, -k.z * r, k.z * r), r);
    return length(p) * sign(p.y);
}`,

    /** n points; m in [2, n] (2 = spiky star, n = regular polygon). */
    pt_sdStar: `float pt_sdStar(vec2 p, float r, float n, float m) {
    n = max(n, 2.0);
    m = clamp(m, 2.0, n);
    float an = 3.141593 / n;
    float en = 3.141593 / m;
    vec2 acs = vec2(cos(an), sin(an));
    vec2 ecs = vec2(cos(en), sin(en));
    float bn = mod(atan(p.x, p.y), 2.0 * an) - an;
    p = length(p) * vec2(cos(bn), abs(sin(bn)));
    p -= r * acs;
    p += ecs * clamp(-dot(p, ecs), 0.0, r * acs.y / ecs.y);
    return length(p) * sign(p.x);
}`,

    /** Polynomial smooth minimum (k = blend radius). */
    pt_smin: `float pt_smin(float a, float b, float k) {
    k = max(k, 1e-5);
    float h = max(k - abs(a - b), 0.0) / k;
    return min(a, b) - h * h * k * 0.25;
}`,

    pt_smax: `float pt_smax(float a, float b, float k) {
    return -pt_smin(-a, -b, k);
}`,

    /** normalize() that returns vec3(0) for a zero vector (GLSL leaves that undefined, e.g. normals on raymarch misses). */
    pt_safeNormalize: `vec3 pt_safeNormalize(vec3 v) {
    float l = length(v);
    return l > 0.0 ? v / l : vec3(0.0);
}`,

    // ------------------------------------------------------------------
    // Hyperbolic space H3 (hyperboloid model, Minkowski signature +++-).
    // Points are vec4(x, y, z, w) with x^2 + y^2 + z^2 - w^2 = -1, the origin is (0, 0, 0, 1).
    // "Exponential coordinates" at the origin: a vec3 whose direction is the geodesic direction
    // and whose length is the hyperbolic distance, so straight rays from the origin are geodesics
    // with arc length = Euclidean length (the stock Raymarch then marches true hyperbolic distances).
    // ------------------------------------------------------------------

    /** Exponential coordinates -> hyperboloid point. */
    pt_hypExp: `vec4 pt_hypExp(vec3 p) {
    float r = length(p);
    vec3 d = r > 1e-7 ? p / r : vec3(0.0);
    return vec4(sinh(r) * d, cosh(r));
}`,

    /** Hyperboloid point -> exponential coordinates at the origin. */
    pt_hypLog: `vec3 pt_hypLog(vec4 X) {
    float l = length(X.xyz);
    return l > 1e-7 ? X.xyz * (asinh(l) / l) : vec3(0.0);
}`,

    /** The hyperbolic translation that moves the origin to pt_hypExp(v), applied to X. */
    pt_hypBoost: `vec4 pt_hypBoost(vec4 X, vec3 v) {
    float d = length(v);
    if (d < 1e-7) return X;
    vec3 u = v / d;
    float ux = dot(u, X.xyz);
    return vec4(X.xyz + ((cosh(d) - 1.0) * ux + sinh(d) * X.w) * u, cosh(d) * X.w + sinh(d) * ux);
}`,

    /**
     * Folds X into the base cell of the order-5 cubic honeycomb {4,3,5} (cubes, five around
     * every edge; Klein faces x, y, z = +-A) by Lorentz reflections in the cell faces. C is
     * reflected along (the camera), n counts the reflections.
     */
    pt_hypFold435: `vec4 pt_hypFold435(vec4 X, inout vec4 C, inout float n) {
    const float A = 0.48586827;
    const float K = 1.14412281; // 1 / sqrt(1 - A^2)
    for (int it = 0; it < 32; it++) {
        bool moved = false;
        for (int j = 0; j < 3; j++) {
            for (int k = 0; k < 2; k++) {
                float s = k == 0 ? 1.0 : -1.0;
                vec4 N = vec4(j == 0 ? s : 0.0, j == 1 ? s : 0.0, j == 2 ? s : 0.0, A) * K;
                float d = dot(X.xyz, N.xyz) - X.w * N.w;
                if (d > 1e-6) {
                    X -= 2.0 * d * N;
                    C -= 2.0 * (dot(C.xyz, N.xyz) - C.w * N.w) * N;
                    n += 1.0;
                    moved = true;
                }
            }
        }
        if (!moved) break;
    }
    return X;
}`,

    /** Hyperbolic distances from X (inside the {4,3,5} base cell) to its nearest and second nearest faces. */
    pt_hypWalls435: `vec2 pt_hypWalls435(vec4 X) {
    const float A = 0.48586827;
    const float K = 1.14412281;
    vec3 a = abs(X.xyz);
    vec3 g = asinh(max((A * X.w - a) * K, vec3(0.0)));
    float m1 = min(g.x, min(g.y, g.z));
    float m3 = max(g.x, max(g.y, g.z));
    return vec2(m1, g.x + g.y + g.z - m1 - m3);
}`,

    /** Sierpinski tetrahedron (KIFS), half-size 1 before scaling; trap = orbit trap for colouring. */
    pt_sdSierpinski: `float pt_sdSierpinski(vec3 p, float size, float iters, out float trap) {
    float sz = max(size, 1e-4);
    vec3 z = p / sz;
    float s = 1.0;
    trap = 1e9;
    for (int i = 0; i < 12; i++) {
        if (float(i) >= iters) break;
        if (z.x + z.y < 0.0) z.xy = -z.yx;
        if (z.x + z.z < 0.0) z.xz = -z.zx;
        if (z.y + z.z < 0.0) z.zy = -z.yz;
        z = z * 2.0 - vec3(1.0);
        s *= 2.0;
        trap = min(trap, dot(z, z));
    }
    trap = sqrt(min(trap, 1e8));
    return (max(abs(z.x + z.y) - z.z, abs(z.x - z.y) + z.z) - 1.0) / sqrt(3.0) / s * sz;
}`,

    /** Menger sponge, half-size 1 before scaling. */
    pt_sdMenger: `float pt_sdMenger(vec3 p, float size, float iters) {
    float sz = max(size, 1e-4);
    vec3 z = p / sz;
    vec3 q = abs(z) - vec3(1.0);
    float d = length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0);
    float s = 1.0;
    for (int m = 0; m < 8; m++) {
        if (float(m) >= iters) break;
        vec3 a = mod(z * s, 2.0) - 1.0;
        s *= 3.0;
        vec3 r = abs(1.0 - 3.0 * abs(a));
        float da = max(r.x, r.y);
        float db = max(r.y, r.z);
        float dc = max(r.z, r.x);
        d = max(d, (min(da, min(db, dc)) - 1.0) / s);
    }
    return d * sz;
}`,

    // ------------------------------------------------------------------
    // 3D signed distance functions (Inigo Quilez, MIT)
    // ------------------------------------------------------------------

    pt_sdBox3: `float pt_sdBox3(vec3 p, vec3 b) {
    vec3 q = abs(p) - b;
    return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0);
}`,

    pt_sdTorus: `float pt_sdTorus(vec3 p, float major, float minor) {
    vec2 q = vec2(length(p.xz) - major, p.y);
    return length(q) - minor;
}`,

    pt_sdCapsule: `float pt_sdCapsule(vec3 p, vec3 a, vec3 b, float r) {
    vec3 pa = p - a;
    vec3 ba = b - a;
    float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-8), 0.0, 1.0);
    return length(pa - ba * h) - r;
}`,

    pt_sdCylinder: `float pt_sdCylinder(vec3 p, float h, float r) {
    vec2 d = abs(vec2(length(p.xz), p.y)) - vec2(r, h);
    return min(max(d.x, d.y), 0.0) + length(max(d, 0.0));
}`,

    /** Camera ray direction from eye `ro` looking at `ta`, vertical fov in degrees. p = centered coords. */
    pt_cameraRayDir: `vec3 pt_cameraRayDir(vec3 ro, vec3 ta, float fovDeg, vec2 p) {
    vec3 ww = normalize(ta - ro + vec3(0.0, 0.0, 1e-6));
    vec3 up = abs(ww.y) > 0.999 ? vec3(0.0, 0.0, 1.0) : vec3(0.0, 1.0, 0.0);
    vec3 uu = normalize(cross(ww, up));
    vec3 vv = cross(uu, ww);
    float f = 1.0 / tan(radians(clamp(fovDeg, 1.0, 179.0)) * 0.5);
    return normalize(p.x * uu + p.y * vv + f * ww);
}`,

    // ------------------------------------------------------------------
    // Color
    // ------------------------------------------------------------------

    pt_hsv2rgb: `vec3 pt_hsv2rgb(vec3 c) {
    vec3 rgb = clamp(abs(mod(c.x * 6.0 + vec3(0.0, 4.0, 2.0), 6.0) - 3.0) - 1.0, 0.0, 1.0);
    return c.z * mix(vec3(1.0), rgb, c.y);
}`,

    pt_rgb2hsv: `vec3 pt_rgb2hsv(vec3 c) {
    vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
    vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
    vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
    float d = q.x - min(q.w, q.y);
    float e = 1.0e-10;
    return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
}`,

    pt_luma: `float pt_luma(vec3 c) {
    return dot(c, vec3(0.2126, 0.7152, 0.0722));
}`,

    /** ACES filmic tonemapping curve (Krzysztof Narkowicz fit). */
    pt_aces: `vec3 pt_aces(vec3 x) {
    const float a = 2.51;
    const float b = 0.03;
    const float c = 2.43;
    const float d = 0.59;
    const float e = 0.14;
    return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}`,
};

/** Return the distinct `pt_*` identifiers referenced in a code string. */
function libraryRefs(code) {
    return [...new Set(code.match(/\bpt_[A-Za-z0-9_]+/g) || [])].filter(name => GLSL_LIB[name]);
}

/**
 * Collect every library function referenced (transitively) by `code`,
 * dependencies first. Returns a GLSL source string ('' if none).
 */
export function collectLibrary(code) {
    const ordered = [];
    const seen = new Set();
    const visit = (name) => {
        if (seen.has(name)) return;
        seen.add(name);
        for (const dep of libraryRefs(GLSL_LIB[name])) {
            if (dep !== name) visit(dep);
        }
        ordered.push(name);
    };
    for (const name of libraryRefs(code)) visit(name);
    return ordered.map(name => GLSL_LIB[name]).join('\n\n');
}
