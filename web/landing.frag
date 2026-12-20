#version 300 es
precision highp float;
uniform sampler2D distanceMap;
uniform vec3 resolution;
uniform vec4 motion;
out vec4 colourOut;
const vec2 MARK_HALF = vec2(1.075342, 1.0);
const vec2 FIELD_HALF = MARK_HALF + 0.38;

// The *Romacs* landing's mark as a lit object: the R and its crescent
// extruded into a slab with rounded edges, ray marched through the distance
// field in distanceMap. A spiral of sparks
// contracts onto the outline. The crescent rings out through the metal
// and gilds the edges as it releases the ribbons.
//
// Ideas, not code: extruded and rounded distance fields after Inigo
// Quilez's distance-function notes (iquilezles.org/articles/distfunctions),
// a glow after Paper Shaders’ glow border (Apache-2.0).
//
const float FIELD_RANGE = 0.35;
const float DEPTH = 0.14;
const float ROUND = 0.022;
const float CAMERA = 7.0;
const int STEPS = 48;

const vec3 RED = vec3(0.48, 0.006, 0.027);
const vec3 BLUE = vec3(0.004, 0.22, 1.0);

vec3 key_light() { return vec3(1., .73, .72); }

// RG contains the signed distance in two bytes. B selects the crescent.
struct Field { float d; float m; };
Field field(vec2 p) {
    vec2 uv = vec2(p.x, -p.y) / FIELD_HALF * .5 + .5;
    vec3 t = texture(distanceMap, uv).rgb;
    float d = dot(t.rg, vec2(256., 1.) / 257.);
    return Field((d - .5) * 2. * FIELD_RANGE, t.b);
}

vec2 edgeNormal(vec2 p) {
    vec2 e = vec2(.0043, 0.);
    vec2 n = vec2(field(p+e.xy).d - field(p-e.xy).d,
                  field(p+e.yx).d - field(p-e.yx).d);
    return n / max(length(n), 1e-6);
}

// Object to view: yaw about y, then pitch about x.
vec3 turn(vec3 v, float yaw, float pitch) {
    vec3 a = vec3(cos(yaw) * v.x + sin(yaw) * v.z, v.y, -sin(yaw) * v.x + cos(yaw) * v.z);
    return vec3(a.x, cos(pitch) * a.y - sin(pitch) * a.z, sin(pitch) * a.y + cos(pitch) * a.z);
}

vec3 unturn(vec3 v, float yaw, float pitch) {
    vec3 a = vec3(v.x, cos(pitch) * v.y + sin(pitch) * v.z, -sin(pitch) * v.y + cos(pitch) * v.z);
    return vec3(cos(yaw) * a.x - sin(yaw) * a.z, a.y, sin(yaw) * a.x + cos(yaw) * a.z);
}

// The slab of half depth h whose edges are rounded by r: the field eroded by
// r, extruded, then grown by r.
vec2 profile(Field f, float z, float h, float r) {
    // The thin glass inlay sits flush with the front. A deep side wall
    // would project past its pointed ends when the mark turns.
    float depth = mix(h, min(h, 0.012), f.m);
    return vec2(f.d + r, abs(z - (h - depth)) - depth + r);
}

float body(vec3 p, float h, float r) {
    vec2 w = profile(field(p.xy), p.z, h, r);
    return min(max(w.x, w.y), 0.0) + length(max(w, vec2(0.0))) - r;
}

float gaussian(float x) {
    return exp(-x * x);
}

// Work backwards from the screen to the lattice the sparks settle on.
// A radial twist unwinds as the cloud contracts. One cell per fragment,
// independent of the number of sparks or how often the scene was paused.
vec4 whirl(vec2 s, float pixel, float pitch, float t) {
    float loose = 1.0 - smoothstep(0.0, 0.33, t);
    float radius = length(s);
    float angle = loose * (4.7 - 2.85 * radius);
    vec2 axis = vec2(cos(angle), sin(angle));
    vec2 lattice = vec2(dot(s, axis), dot(s, vec2(-axis.y, axis.x))) / (1.0 + loose * 0.20);
    vec2 cell = lattice / pitch;
    vec2 id = floor(cell);
    vec3 seed = fract(vec3(id.xyx) * vec3(0.1031, 0.1030, 0.0973));
    vec3 hash = seed + dot(seed, seed.yzx + 33.33);
    vec3 random = fract((hash.xxy + hash.yzz) * hash.zyx);
    vec2 centre = 0.5 + (random.xy - 0.5) * 0.62;
    Field grain = field((id + centre) * pitch);
    float off = length(fract(cell) - centre) * pitch;
    float size = (0.22 + random.z * random.z * 1.14) * pixel;
    float core = 1.0 - smoothstep(size * 0.4, size + pixel, off);
    float dust = core + 0.22 * gaussian(off / (size * 2.4));
    float edge = exp(-abs(grain.d) * 24.0);
    float density = 1.0 - smoothstep(-0.02, 0.05 + loose * 0.22, grain.d);
    vec3 colour = mix(vec3(1.0, 0.072, 0.028), vec3(0.02, 0.54, 1.0), grain.m);
    vec3 fire = mix(colour, key_light(), random.z * random.z * 0.86);
    float alpha = min(1.0, density * (dust * (0.65 + edge) + edge * 0.15));
    return vec4(fire * alpha, alpha);
}

// Two wavefronts and a short diffraction flare at the sapphire. The same
// travelling phase bends the ribbons and lights the bevel as it passes.
const vec2 STRIKE = vec2(0.34, 0.42);

vec4 resonance(vec2 delta, float wave, float t, float pixel) {
    float ring = gaussian(wave / max(0.007, pixel * 1.1)) + 0.18 * gaussian((wave - 0.17) * 100.0);
    float bloom = gaussian(wave * 17.0) * 0.18;
    float flash = gaussian((t - 0.49) * 25.0);
    float ray = gaussian(delta.y * 85.0) * exp(-abs(delta.x) * 1.55);
    float star = flash * (ray + 1.5 * exp(-length(delta) * 6.0));
    float echo = (0.62 * ring + bloom) * smoothstep(0.45, 0.5, t) * (1.0 - smoothstep(0.52, 0.81, t));
    vec3 colour = mix(vec3(0.018, 0.39, 1.0), vec3(0.82, 0.97, 1.0), min(1.0, star + 0.48 * ring));
    float alpha = min(1.0, echo + star);
    return vec4(colour * alpha, alpha);
}

// Shape the studio reflections along the calligraphic strokes in object
// space. The reflected view slides them over the enamel as the R turns.
vec3 enamel(vec2 p, vec3 ray, float depth) {
    float x = p.x + 0.095 * ray.x;
    float y = p.y + 0.075 * ray.y;
    float shoulder = y - 0.936 + 0.23 * (x - 0.04) * (x - 0.04);
    float crown = gaussian(shoulder * 28.0) * gaussian((x + 0.04) * 1.65);
    float stem = x + 0.58 - 0.23 * y - 0.12 * y * y;
    float pen = gaussian(stem * 18.0) * gaussian((y - 0.13) * 2.2);
    float foot = y + 0.88 - 0.87 * (x - 0.86) * (x - 0.86);
    float kick = gaussian(foot * 19.0) * gaussian((x - 0.44) * 3.8);
    float flash = gaussian((depth - 0.04) * 108.0);
    float serif = gaussian((p.y - 0.818 - 0.1 * x) * 47.0) * gaussian((x + 0.58) * 7.0);
    float line = serif + crown + 0.99 * pen + kick + 0.27 * flash * (1.0 - smoothstep(0.0, 0.6, y));
    float rim = gaussian((depth - 0.048) * 34.0);
    float bounce = 0.091 + 0.23 * rim + 0.15 * gaussian((p.y - p.x - 0.15) * 2.7);
    return RED * bounce + vec3(0.72, 0.014, 0.042) * line
        + key_light() * (0.52 * pow(min(line, 1.0), 12.0));
}

vec3 sapphire(vec2 p, vec3 ray, float depth) {
    float y = p.y + 0.054 * ray.y;
    float lens = smoothstep(0.0, 0.061, depth);
    float x = p.x + 0.12 * ray.x;
    float sky = gaussian((y + 0.38 * x - 0.745) * 24.0);
    float caustic = gaussian((y - 0.56 * x - 0.069) * 16.0);
    float rim = gaussian((depth - 0.011) * 110.0);
    return vec3(0.001, 0.004, 0.047) + BLUE * (0.11 * rim + 0.11 * lens + sky + caustic)
        + vec3(0.65, 0.91, 1.0) * pow(sky, 6.0) * lens
        + vec3(0.01, 0.86, 1.0) * caustic * (0.04 + lens * lens);
}

// Alternate dark and bright studio reflections across the narrow setting.
vec3 gold(vec2 p, vec3 ray, float depth) {
    float band = 0.6 * ray.x + ray.y + 1.7 * p.y - p.x;
    float glint = gaussian((abs(band) - 0.68) * 5.0);
    float lip = gaussian((depth - 0.013) * 250.0);
    return vec3(1.0, 0.39, 0.092) * (0.09 + 0.36 * abs(sin(3.0 * band)) + 0.88 * glint)
        + vec3(1.0, 0.75, 0.38) * (glint * glint + 0.48 * lip);
}

vec3 shade(vec3 p, float h, float r, vec3 eye, float yaw, float pitch,
           float wave, float ignition, float pixel) {
    Field f = field(p.xy);
    vec2 w = profile(f, p.z, h, r);
    vec2 g = vec2(0.0, 1.0);
    if (w.x > 0.0 && w.y > 0.0) {
        g = normalize(w);
    } else if (w.x > w.y) {
        g = vec2(1.0, 0.0);
    }
    float side = p.z >= 0.0 ? 1.0 : -1.0;
    float depth = max(0.0, -f.d);
    vec3 ray = reflect(-eye, turn(vec3(0.0, 0.0, 1.0), yaw, pitch));
    vec3 bevel = turn(normalize(vec3(edgeNormal(p.xy) * g.x, side * g.y)), yaw, pitch);
    vec3 metal = gold(p.xy, reflect(-eye, bevel), depth);
    float setting = 1.0 - smoothstep(0.018 - pixel, 0.018 + pixel, depth);
    float gilded = smoothstep(-0.15, 0.08, wave) * setting;
    vec3 ruby = mix(enamel(p.xy, ray, depth) * (0.32 + 0.68 * g.y), metal, gilded);
    vec3 light = mix(vec3(0.6, 0.04, 0.08), BLUE, f.m) * ignition;
    return mix(ruby, sapphire(p.xy, ray, depth), f.m) + light;
}

vec3 tone(vec3 c) {
    return clamp(c * (2.51 * c + 0.03) / (c * (2.43 * c + 0.59) + 0.14), vec3(0.0), vec3(1.0));
}

vec4 over(vec4 top, vec4 under) {
    return top + under * (1.0 - top.a);
}

// A twist of fine fibres. Project the bundle into one sine grating so
// strand count costs no extra samples. Fade the grating near crossings.
float fibres(float y, float width, float pulse, float pixel) {
    float v = y / width;
    float edge = abs(y) - width;
    float strands = 0.5 + 0.5 * cos(v * 31.41593);
    float woven = strands * strands * smoothstep(7.0, 29.0, width / pixel);
    float veil = (1.0 - smoothstep(0.5, 1.0, abs(v))) * (0.09 + 0.3 * woven);
    float thread = 1.0 / (1.0 + pow(abs(edge) / (pixel * 1.25), 2.0));
    float shine = 0.25 * exp(-abs(edge) * 38.0);
    return (veil + thread * 0.65 + shine) * (0.55 + pulse);
}

// The two wings draw out of the mark in opposite directions. The crest
// carries a glint across the weave once per cycle of the existing light.
vec4 ribbons(vec2 p, float pixel, float phase, vec2 extent, vec3 ink) {
    float x = abs(p.x);
    float mask = smoothstep(0.32, 1.04, x) *
        (1.0 - smoothstep(extent.x * 0.68, extent.x, x)) *
        (1.0 - smoothstep(0.88, 1.23, abs(p.y)));
    if (mask <= 0.0) { return vec4(0.0); }
    float time = phase * 6.2831853;
    float a = p.x * 2.32 - 0.55 * sin(time);
    float b = p.x * 1.8 + 0.7 * cos(time);
    float pulse = pow(0.5 + 0.5 * cos(2.4 * x - time), 7.0);
    float y = p.y - 0.36 * sin(a) - 0.12 * sin(b + time);
    float z = p.y + 0.33 * sin(b) + 0.18 * cos(a - time);
    float front = fibres(y, length(vec2(0.028, 0.28 * sin(a + 0.4))), pulse, pixel);
    float back = fibres(z, length(vec2(0.023, 0.23 * cos(b))), 0.55 * (1.0 - pulse), pixel);
    vec3 hot = mix(ink, vec3(1.0), 0.55 * pulse);
    vec3 cool = mix(ink, BLUE, 0.78);
    float intensity = front + back * 0.73;
    vec3 colour = (front * hot + back * 0.73 * cool) / max(intensity, 1e-4);
    float alpha = mask * min(1.0, intensity) * mix(0.82, 1.0, smoothstep(0.8, 1.75, x));
    return vec4(colour * alpha * smoothstep(0.0, 0.055, alpha), alpha);
}

vec4 mainImage(vec2 fragCoord) {
    float scale = max(resolution.z, 1e-3);
    vec2 size = resolution.xy / scale;
    vec2 q = vec2(fragCoord.x, resolution.y - fragCoord.y) / scale;
    float k = (size.y - 2.0 * size.y * (0.17 / 1.34)) * 0.5;
    vec2 s = vec2(q.x - size.x * 0.5, size.y * 0.5 - q.y) / k;
    float pixel = 1.0 / (k * scale);
    vec2 pitch_px = vec2(5.0, 5.5) * clamp(size.y / 360.0, 0.45, 1.0);
    float assembled = clamp(motion.w, 0.0, 1.0);
    float phase = fract(motion.z);
    float shape = smoothstep(0.38, 0.91, assembled);
    float kick = sin(3.14159265 * shape);
    float yaw = radians(motion.x * shape - 23.0 * kick);
    float pitch = radians(motion.y * shape + 9.0 * kick);
    float h = 0.5 * DEPTH * shape + 0.004;
    vec3 eye_ray = normalize(vec3(s, -CAMERA));
    vec3 origin = unturn(vec3(0.0, 0.0, CAMERA), yaw, pitch);
    vec3 ray = unturn(eye_ray, yaw, pitch);
    vec3 front = origin + ray * ((h - origin.z) / ray.z);
    Field near = field(front.xy);
    float r = min(mix(ROUND, 0.010, near.m), h);

    vec2 extent = size / (2.0 * k);
    vec2 delta = s - STRIKE;
    float wave = (assembled - 0.47) * 8.0 - length(delta);
    float pulse = gaussian(wave * 7.0) * (1.0 - smoothstep(0.75, 0.9, assembled));
    float fuse = assembled + 0.07 * (s.y - s.x) - near.m * 0.05;
    float solid = smoothstep(0.30, 0.47, fuse);
    float ignition = gaussian((fuse - 0.405) * 27.0);
    vec3 ink = pow(vec3(112., 203., 255.) / 255., vec3(2.2));
    // Draw both wings inward to wind up the spiral. The strike sends
    // a taller crest back along them, then the weave falls quiet.
    float incoming = abs(s.x) + 6.0 * assembled - 2.45;
    float pull = gaussian(incoming * 2.3);
    float ripple = pulse * sin(wave * 11.0) - 0.68 * pull * sin(incoming * 6.0);
    vec2 bent = s - vec2(0.0, ripple * 0.48);
    vec4 streams = ribbons(bent, pixel, phase, extent, mix(ink, BLUE, pulse));
    float draw = 0.62 * smoothstep(-0.24, 0.16, wave);
    float strength = max(0.93 * pull, draw + 0.3 * pulse);
    vec3 crest = mix(streams.rgb, vec3(streams.a), 0.33 * max(pulse, pull));
    vec4 layer = vec4(crest, streams.a) * strength;

    if (assembled < 0.9) {
        float fade = 1.0 - smoothstep(0.68, 0.96, max(abs(s.x / extent.x), abs(s.y / extent.y)));
        if (assembled < 0.53) {
            float spacing = max(4.0 * pixel, 1.35 * min(pitch_px.x, pitch_px.y) / k);
            vec4 sparks = whirl(s, pixel, spacing, assembled);
            layer = over(sparks * fade * (1.0 - smoothstep(0.25, 0.45, assembled)), layer);
        }
        float trace = smoothstep(0.19, 0.32, assembled) * (1.0 - solid);
        float edge = exp(-abs(near.d) * 53.0) * max(ignition, 0.62 * trace);
        vec3 rim = mix(vec3(1.0, 0.042, 0.095), BLUE, near.m);
        layer = over(vec4(rim * edge, edge), layer);
        layer = over(resonance(delta, wave, assembled, pixel) * fade, layer);
    }

    // The solid: march the slab within its bounds.
    if (solid > 0.0) {
        vec3 bound = vec3(MARK_HALF.x + 0.06, MARK_HALF.y + 0.06, h + 0.01);
        vec3 safe = mix(ray, vec3(1e-6), lessThan(abs(ray), vec3(1e-6)));
        vec3 t_a = (-bound - origin) / safe;
        vec3 t_b = (bound - origin) / safe;
        float t_near = max(max(min(t_a.x, t_b.x), min(t_a.y, t_b.y)), min(t_a.z, t_b.z));
        float t_far = min(min(max(t_a.x, t_b.x), max(t_a.y, t_b.y)), max(t_a.z, t_b.z));
        // Across the slab the ray moves this far in its plane; the field is
        // a distance, so a ray that starts farther from the mark misses it.
        float across = 2.0 * h * length(ray.xy) / max(abs(ray.z), 1e-3);
        if (t_far > max(t_near, 0.0) && near.d < across + 2.0 * pixel) {
            float t = max(t_near, 0.0);
            float closest = 1e9;
            float closest_t = t;
            bool hit = false;
            for (int i = 0; i < STEPS; i++) {
                float d = body(origin + ray * t, h, r);
                if (d < closest) {
                    closest = d;
                    closest_t = t;
                }
                if (d < 0.25 * pixel) {
                    hit = true;
                    break;
                }
                t += max(d * 0.9, 0.3 * pixel);
                if (t > t_far) { break; }
            }
            float cover = (1.0 - smoothstep(0.25 * pixel, 1.65 * pixel, closest)) * solid;
            if (cover > 0.0) {
                vec3 p = origin + ray * (hit ? t : closest_t);
                vec3 lit = shade(p, h, r, -eye_ray, yaw, pitch, wave, ignition, pixel);
                layer = over(vec4(tone(lit + pulse * (0.045 + near.m * 0.9) * vec3(0.21, 0.74, 1.0)) * cover, cover), layer);
            }
        }
    }
    return layer;
}

void main() {
    vec4 c = mainImage(gl_FragCoord.xy);
    colourOut = vec4(pow(max(c.rgb / max(c.a, .0001), vec3(0.)), vec3(1./2.2)) * c.a, 1.);
}
