// Watercolor layer: replaces the poster's top layer (the petals photo, blend Lighten)
// with a live wet-paper painting. Nothing from the photo is drawn: the sheet starts
// blank in the photo's paper tone, already damp. The cursor is not a brush: it sheds
// drops of colour that land just behind it, bloom outward on the wet sheet and are
// carried a little along the direction the cursor was moving.
// It never fully settles: a slow swirl keeps the paint drifting and thin edges fade.
//
// State (all RGBA16F, ping-ponged):
//   water: r = water on the paper, gb = flow velocity (px / frame)
//   pig:   rgb = pigment density (absorbance; colour = paper * exp(-density)),
//          a = how much this spot has been painted (drives granulation)
//
// Per frame: water pass (brush, capillary flow, spread, evaporation, swirl)
//         → pigment pass (deposit with the water, carried by the flow, bleeds, fades)
//         → display (Beer–Lambert, paper granulation, wet sheen).

(() => {
  const canvas = document.querySelector('canvas.layer--petals');
  const PAPER_TEXTURE = 'assets/tracing-paper.jpg';

  // Palette sampled from the petals photo (median colours, sRGB 0–255).
  const PAPER   = [221, 221, 217];
  const MAGENTA = [183,  71, 132];   // layered up it becomes the photo's crimson (126, 16, 66)
  const OCHRE   = [185, 165, 147];
  const density = c => c.map((v, i) => -Math.log(v / PAPER[i]));

  // data-blend="soft-light": no pigment colour; the bloom is drawn as a neutral value around
  // 50% grey and soft-lit onto the poster, so untouched areas show the poster unchanged
  // data-blend="lighten": the bloom is drawn light on black, so only the blooms lighten the poster
  const OVERLAY = ['soft-light', 'lighten'].includes(canvas.dataset.blend) && canvas.dataset.blend;
  const fallback = () => { if (!OVERLAY) canvas.style.background = `rgb(${PAPER})`; };

  const gl = canvas.getContext('webgl2', { antialias: false, premultipliedAlpha: false });
  if (!gl || !gl.getExtension('EXT_color_buffer_float')) return fallback();

  // ---------- generation settings ----------
  // Every value is live-tweakable in the panel (P toggles it). Values persist in
  // localStorage; "Copy" puts the current set on the clipboard as JSON.
  // Defaults = the droplet values tuned in the panel (saved 23 Dec).
  const SCHEMA = [
    ['Droplets'],
    ['dropPx',        'Drop size (px)',           80,     4,    120,  1],
    ['dropSizeVar',   'Drop size variation',      0.38,    0,    1,    0.01],
    ['dropSpacing',   'Px of travel per drop',    75,     5,    300,  1],
    ['dropScatter',   'Scatter (px)',             0,     0,    120,  1],
    ['dropDelay',     'Land delay (ms, trail)',   90,    0,    800,  10],
    ['idleDrip',      'Drips / s while resting',  0.6,    0,    10,   0.1],
    ['dropWater',     'Water per drop',           2.18,    0,    3,    0.01],
    ['load',          'Pigment per drop',         0.6,    0,    3,    0.01],
    ['pressLoad',     'Press multiplier',         3,      1,    8,    0.1],
    ['inherit',       'Follow cursor motion',     0.5,    0,    2,    0.01],
    ['bloomPush',     'Bloom outward',            2,      0,    8,    0.05],
    ['lobes',         'Petal unevenness',         0.8,    0,    2,    0.01],
    ['petals',        'Petal count (approx)',     1.5,      1,    14,   0.5],
    ['hueDrift',      'Ochre ↔ magenta drift',    0.19,   0,    0.3,  0.005],
    ['magentaBias',   'Magenta bias',             0.55,   0,    1,    0.01],
    ['On the site'],
    ['tone',          'Bloom tone (soft light: − dark / + light)', -1, -1, 1,  0.05],
    ['strength',      'Bloom strength',           3,    0,    5,    0.05],
    ['Water'],
    ['canvasWet',     'Canvas wetness (sheet)',   0.12,    0,    1,    0.01],
    ['capillary',     'Rim pull (capillary)',     7,      0,    20,   0.1],
    ['damping',       'Flow damping',             0.841,   0.8,  0.995,0.001],
    ['spread',        'Water spread',             0.24,   0,    0.5,  0.01],
    ['evaporate',     'Drying (keep / frame)',    0.962,  0.94, 0.9995,0.0005],
    ['evaporateConst','Drying (constant)',        0.0034, 0,    0.01, 0.0001],
    ['Pigment'],
    ['bleed',         'Bleed while wet',          0.6,    0,    0.6,  0.01],
    ['granulation',   'Granulation',              0.57,      0,    1.5,  0.01],
    ['Always moving'],
    ['swirl',         'Swirl strength (px/frame)',1.81,   0,    3,    0.01],
    ['swirlScale',    'Swirl size (smaller = bigger eddies)', 2.4, 0.3, 10, 0.1],
    ['swirlSpeed',    'Swirl evolution',          0.525,  0,    0.6,  0.005],
    ['ambient',       'Ambient wetness',          0.34,   0,    1,    0.01],
    ['fade',          'Fade (all)',               0.0038, 0,    0.01, 0.0001],
    ['edgeFade',      'Fade at soft edges',       0.017,   0,    0.03, 0.0005],
  ];
  const STORE = 'thosewhopaintbreath.droplets';
  const DEFAULTS = Object.fromEntries(SCHEMA.filter(r => r.length > 1).map(r => [r[0], r[2]]));
  const T = { ...DEFAULTS, ...(() => { try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch { return {}; } })() };
  const save = () => { try { localStorage.setItem(STORE, JSON.stringify(T)); } catch {} };

  // ---------- GL helpers ----------
  const VERT = `#version 300 es
  in vec2 a_pos; out vec2 v_uv;
  void main(){ v_uv = a_pos * 0.5 + 0.5; gl_Position = vec4(a_pos, 0., 1.); }`;

  const COMMON = `#version 300 es
  precision highp float;
  in vec2 v_uv; out vec4 o;
  uniform vec2 u_texel;     // 1 / sim size
  uniform float u_aspect;   // width / height
  uniform float u_time;     // seconds
  float hash(vec2 p){ p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
  float vnoise(vec2 p){ vec2 i = floor(p), f = fract(p); vec2 u = f * f * (3. - 2. * f);
    return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y); }
  float fbm(vec2 p){ float s = 0., a = .5; for (int i = 0; i < 4; i++){ s += a * vnoise(p); p *= 2.03; a *= .5; } return s; }
  float segDist(vec2 p, vec2 a, vec2 b){ vec2 pa = p - a, ba = b - a;
    float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-8), 0., 1.); return length(pa - ba * h); }
  // divergence-free swirl: curl of an evolving fbm field (unit-ish magnitude)
  vec2 curl(vec2 q, float t){
    const float e = .02; vec2 o = vec2(t, -t * .73);
    float a = fbm(q + vec2(0, e) + o), b = fbm(q - vec2(0, e) + o);
    float c = fbm(q + vec2(e, 0) + o), d = fbm(q - vec2(e, 0) + o);
    return vec2(a - b, -(c - d)) / (2. * e) * .35;
  }
  uniform float u_swirl, u_swirlScale, u_swirlSpeed, u_ambient;
  vec2 swirlAt(vec2 uv){ return curl(uv * vec2(u_aspect, 1.) * u_swirlScale, u_time * u_swirlSpeed) * u_swirl; }
  // cover-fit lookup, same as CSS background-size: cover
  uniform vec2 u_paperScale;
  float paperAt(sampler2D t, vec2 uv){ return texture(t, (uv - .5) * u_paperScale + .5).r; }
  // drops landing this frame: a = (x, y in uv, radius / H, amount), b = (vx, vy px/frame, hue, seed)
  #define MAXD 8
  uniform vec4 u_dropA[MAXD], u_dropB[MAXD]; uniform int u_nDrops; uniform float u_lobes, u_petals;
  float dropAt(vec2 uv, int i, out vec2 dir){
    vec2 d = (uv - u_dropA[i].xy) * vec2(u_aspect, 1.);
    float l = length(d); dir = d / (l + 1e-5);
    float ang = atan(d.y, d.x);
    float seed = u_dropB[i].w;
    float wob = vnoise(vec2(ang / 6.2832 * u_petals + seed * 17., seed)) - .5;  // ragged, petal-ish rim
    float r = u_dropA[i].z * (1. + .35 * wob);
    return smoothstep(r, r * .3, l);
  }
  `;

  const WATER = COMMON + `
  uniform sampler2D u_water, u_paper;
  uniform float u_dropWater, u_inherit, u_bloomPush, u_canvasWet;
  uniform float u_cap, u_damp, u_spread, u_evap, u_evapC;
  void main(){
    vec2 vel0 = texture(u_water, v_uv).gb + swirlAt(v_uv);
    vec4 c = texture(u_water, v_uv - vel0 * u_texel);           // carried by its own flow + the swirl
    float w = c.r; vec2 vel = c.gb;
    float wl = texture(u_water, v_uv - vec2(u_texel.x, 0)).r;
    float wr = texture(u_water, v_uv + vec2(u_texel.x, 0)).r;
    float wd = texture(u_water, v_uv - vec2(0, u_texel.y)).r;
    float wu = texture(u_water, v_uv + vec2(0, u_texel.y)).r;
    vec2 q = v_uv * vec2(u_aspect, 1.);
    float fibre = paperAt(u_paper, v_uv);
    float tooth = fbm(q * 34.);                                   // uneven absorbency → ragged fronts
    w = mix(w, (wl + wr + wd + wu) * .25, u_spread * (.35 + .9 * tooth));
    vel += -vec2(wr - wl, wu - wd) * .5 * u_cap * (.5 + tooth);   // capillary: wet → dry
    vel *= u_damp;
    for (int i = 0; i < MAXD; i++){
      if (i >= u_nDrops) break;
      vec2 dir; float f = dropAt(v_uv, i, dir);
      float amt = u_dropA[i].w;
      float ang = atan(dir.y, dir.x);
      float lobe = vnoise(vec2(ang / 6.2832 * u_petals + u_dropB[i].w * 31., 3.)) - .5;
      w += f * amt * u_dropWater * (.75 + .5 * fibre);
      // the drop's water rushes outward into the wet sheet, unevenly → petals
      vel += dir * f * amt * u_bloomPush * max(0., 1. + u_lobes * lobe * 2.);
      vel += u_dropB[i].xy * f * u_inherit;                        // carried along the cursor's path
    }
    w = max(u_canvasWet, w * u_evap - u_evapC);                   // the sheet itself stays damp
    vel *= smoothstep(0., .04, w);                                 // no flow on dry paper
    float l = length(vel); if (l > 3.) vel *= 3. / l;
    o = vec4(min(w, 2.), vel, 1.);
  }`;

  const PIGMENT = COMMON + `
  uniform sampler2D u_pig, u_water, u_paper;
  uniform float u_load, u_bleed, u_fade, u_edgeFade;
  uniform vec3 u_magenta, u_ochre;   // densities relative to the paper
  void main(){
    vec4 wc = texture(u_water, v_uv);
    float w = wc.r; vec2 vel = wc.gb;
    float mob = smoothstep(.015, .35, w);
    float drift = max(mob, u_ambient);                            // never fully still
    vec2 uv = v_uv - (vel * mob + swirlAt(v_uv) * drift) * u_texel;
    vec4 p = texture(u_pig, uv);
    vec4 avg = (texture(u_pig, uv - vec2(u_texel.x, 0)) + texture(u_pig, uv + vec2(u_texel.x, 0)) +
                texture(u_pig, uv - vec2(0, u_texel.y)) + texture(u_pig, uv + vec2(0, u_texel.y))) * .25;
    vec2 q = v_uv * vec2(u_aspect, 1.);
    p.rgb = mix(p.rgb, avg.rgb, drift * u_bleed * (.4 + fbm(q * 22.)));
    // fade on its own, fastest where the wash is thin (the soft edges)
    float thick = smoothstep(0., .8, max(p.r, max(p.g, p.b)));
    p.rgb *= 1. - (u_fade + u_edgeFade * (1. - thick));
    // each drop carries its own colour, somewhere between ochre and magenta
    for (int i = 0; i < MAXD; i++){
      if (i >= u_nDrops) break;
      vec2 dir; float f = dropAt(v_uv, i, dir);
      p.rgb += mix(u_ochre, u_magenta, u_dropB[i].z) * f * u_dropA[i].w * u_load;
    }
    p.a = max(p.a, mob);
    o = p;
  }`;

  const DISPLAY = COMMON + `
  uniform sampler2D u_pig, u_water, u_paper; uniform float u_gran, u_overlay, u_tone, u_strength; uniform vec3 u_paperColor;
  void main(){
    vec4 p = texture(u_pig, v_uv);
    float w = texture(u_water, v_uv).r;
    float fibre = clamp((paperAt(u_paper, v_uv) - .8) / .2, 0., 1.);
    float g = mix(1., .7 + .6 * (1. - fibre), u_gran * p.a);      // pigment settles in the paper's tooth
    vec3 col;
    if (u_overlay < .5) {                                          // standalone: pigment on its own paper
      col = u_paperColor * exp(-p.rgb * g);
      col *= 1. - .07 * smoothstep(0., .8, w);                     // wet paper reads slightly darker
    } else {                                                       // site: no pigment, only the bloom's value
      float d = dot(p.rgb, vec3(1. / 3.)) * g * u_strength;
      float v = 1. - exp(-d);
      col = u_overlay > 1.5
        ? vec3(v)                                                  // lighten: black = no change, bloom whitens
        : vec3(.5 + u_tone * .5 * v);                              // soft light: 50% grey = no change
    }
    o = vec4(col, 1.);
  }`;

  function shader(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  }
  function program(frag) {
    const p = gl.createProgram();
    gl.attachShader(p, shader(gl.VERTEX_SHADER, VERT));
    gl.attachShader(p, shader(gl.FRAGMENT_SHADER, frag));
    gl.bindAttribLocation(p, 0, 'a_pos');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) { const name = gl.getActiveUniform(p, i).name; u[name] = gl.getUniformLocation(p, name); }
    return { p, u };
  }

  let P;
  try {
    P = { water: program(WATER), pig: program(PIGMENT), show: program(DISPLAY) };
  } catch (e) { console.error(e); return fallback(); }

  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

  function target(w, h) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex, fb };
  }
  const pair = (w, h) => ({ a: target(w, h), b: target(w, h), swap() { [this.a, this.b] = [this.b, this.a]; } });

  function imageTexture(img) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return { tex, aspect: img.naturalWidth / img.naturalHeight };
  }
  const coverScale = (imgAspect, viewAspect) =>
    imgAspect > viewAspect ? [viewAspect / imgAspect, 1] : [1, imgAspect / viewAspect];

  function bindTex(unit, tex, loc) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, tex); gl.uniform1i(loc, unit); }

  // ---------- state ----------
  let W = 0, H = 0, water, pig, paper;
  const pointer = { x: .5, y: .5, inside: false, down: false, travel: 0, vx: 0, vy: 0, last: 0 };
  // drops waiting to land: { x, y (uv), r (frac of H), amount, vx, vy (px/frame), hue, seed, at (ms) }
  let pending = [];
  const MAXD = 8;
  let lastDrip = 0;
  function hueNow(t) {
    const base = .5 + .5 * Math.sin(t / 1000 * T.hueDrift * 6) * Math.sin(t / 1000 * T.hueDrift * 2.3 + 1.7);
    return Math.min(1, Math.max(0, base + (T.magentaBias - .5) * 1.6 + (Math.random() - .5) * .35));
  }
  function shed(x, y, t, big = 1) {
    const ang = Math.random() * Math.PI * 2, rr = Math.sqrt(Math.random()) * T.dropScatter;
    const size = T.dropPx * (1 - T.dropSizeVar * .5 + Math.random() * T.dropSizeVar) * big;
    pending.push({
      x: x + Math.cos(ang) * rr / W, y: y + Math.sin(ang) * rr / H,
      r: size / H, amount: (pointer.down ? T.pressLoad : 1) * (.7 + .6 * Math.random()) * Math.min(big, 2),
      vx: pointer.vx, vy: pointer.vy, hue: hueNow(t), seed: Math.random(),
      at: t + T.dropDelay * (.7 + .6 * Math.random()),
    });
    if (pending.length > 64) pending.splice(0, pending.length - 64);
  }

  function common(prog, t) {
    const u = prog.u;
    gl.uniform2f(u.u_texel, 1 / W, 1 / H);
    gl.uniform1f(u.u_aspect, W / H);
    if (u.u_paperScale) gl.uniform2fv(u.u_paperScale, coverScale(paper.aspect, W / H));
    if (u.u_time) gl.uniform1f(u.u_time, t / 1000);
    if (u.u_swirl) gl.uniform1f(u.u_swirl, T.swirl);
    if (u.u_swirlScale) gl.uniform1f(u.u_swirlScale, T.swirlScale);
    if (u.u_swirlSpeed) gl.uniform1f(u.u_swirlSpeed, T.swirlSpeed);
    if (u.u_ambient) gl.uniform1f(u.u_ambient, T.ambient);
  }

  // Blank sheet: no water, no pigment.
  function reset() {
    pending = [];
    const r = canvas.getBoundingClientRect();
    W = Math.max(2, Math.round(r.width)); H = Math.max(2, Math.round(r.height));
    canvas.width = W; canvas.height = H;
    water = pair(W, H); pig = pair(W, H);
    gl.clearColor(0, 0, 0, 0);
    for (const t of [water.a, water.b, pig.a, pig.b]) { gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb); gl.clear(gl.COLOR_BUFFER_BIT); }
  }

  const magenta = density(MAGENTA), ochre = density(OCHRE), paperColor = PAPER.map(v => v / 255);

  function frame(t) {
    // resting: an occasional drip
    if (pointer.inside && T.idleDrip > 0 && t - pointer.last > 250 && t - lastDrip > 1000 / T.idleDrip) {
      lastDrip = t; shed(pointer.x, pointer.y, t);
    }
    pointer.vx *= .85; pointer.vy *= .85;
    // drops whose time has come land now (up to MAXD per frame)
    const landing = [];
    pending = pending.filter(d => (d.at <= t && landing.length < MAXD) ? (landing.push(d), false) : true);
    const A = new Float32Array(MAXD * 4), B = new Float32Array(MAXD * 4);
    landing.forEach((d, i) => { A.set([d.x, d.y, d.r, d.amount], i * 4); B.set([d.vx, d.vy, d.hue, d.seed], i * 4); });
    const setDrops = prog => {
      gl.uniform4fv(prog.u['u_dropA[0]'], A); gl.uniform4fv(prog.u['u_dropB[0]'], B);
      gl.uniform1i(prog.u.u_nDrops, landing.length);
      gl.uniform1f(prog.u.u_lobes, T.lobes); gl.uniform1f(prog.u.u_petals, T.petals);
    };
    gl.viewport(0, 0, W, H);

    // water
    gl.useProgram(P.water.p); common(P.water, t);
    const u = P.water.u;
    setDrops(P.water);
    gl.uniform1f(u.u_dropWater, T.dropWater); gl.uniform1f(u.u_inherit, T.inherit);
    gl.uniform1f(u.u_bloomPush, T.bloomPush); gl.uniform1f(u.u_canvasWet, T.canvasWet);
    gl.uniform1f(u.u_cap, T.capillary); gl.uniform1f(u.u_damp, T.damping);
    gl.uniform1f(u.u_spread, T.spread); gl.uniform1f(u.u_evap, T.evaporate); gl.uniform1f(u.u_evapC, T.evaporateConst);
    bindTex(0, water.a.tex, u.u_water); bindTex(1, paper.tex, u.u_paper);
    gl.bindFramebuffer(gl.FRAMEBUFFER, water.b.fb); gl.drawArrays(gl.TRIANGLES, 0, 3); water.swap();

    // pigment
    gl.useProgram(P.pig.p); common(P.pig, t);
    const v = P.pig.u;
    setDrops(P.pig);
    gl.uniform1f(v.u_load, T.load);
    gl.uniform1f(v.u_bleed, T.bleed);
    gl.uniform1f(v.u_fade, T.fade);
    gl.uniform1f(v.u_edgeFade, T.edgeFade);
    gl.uniform3fv(v.u_magenta, magenta); gl.uniform3fv(v.u_ochre, ochre);
    bindTex(0, pig.a.tex, v.u_pig); bindTex(1, water.a.tex, v.u_water); bindTex(2, paper.tex, v.u_paper);
    gl.bindFramebuffer(gl.FRAMEBUFFER, pig.b.fb); gl.drawArrays(gl.TRIANGLES, 0, 3); pig.swap();

    // display
    gl.useProgram(P.show.p); common(P.show, t);
    gl.uniform1f(P.show.u.u_gran, T.granulation);
    gl.uniform3fv(P.show.u.u_paperColor, paperColor);
    gl.uniform1f(P.show.u.u_overlay, OVERLAY === 'lighten' ? 2 : OVERLAY ? 1 : 0);
    gl.uniform1f(P.show.u.u_tone, T.tone); gl.uniform1f(P.show.u.u_strength, T.strength);
    bindTex(0, pig.a.tex, P.show.u.u_pig); bindTex(1, water.a.tex, P.show.u.u_water); bindTex(2, paper.tex, P.show.u.u_paper);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.drawArrays(gl.TRIANGLES, 0, 3);

    requestAnimationFrame(frame);
  }

  // ---------- input ----------
  function toUV(e) {
    const r = canvas.getBoundingClientRect();
    return [(e.clientX - r.left) / r.width, 1 - (e.clientY - r.top) / r.height];
  }
  const inPanel = e => e.target instanceof Element && e.target.closest('.wc-panel');
  window.addEventListener('pointermove', e => {
    if (inPanel(e)) { pointer.inside = false; pointer.down = false; return; }
    const [x, y] = toUV(e), t = performance.now();
    if (pointer.inside) {
      const dx = (x - pointer.x) * W, dy = (y - pointer.y) * H, dt = Math.max(1, t - pointer.last) / 16.7;
      pointer.vx = pointer.vx * .5 + .5 * dx / dt; pointer.vy = pointer.vy * .5 + .5 * dy / dt;
      pointer.travel += Math.hypot(dx, dy);
      // shed drops along the path, interpolated so fast moves still leave a trail of them
      const n = Math.min(12, Math.floor(pointer.travel / T.dropSpacing));
      for (let i = 1; i <= n; i++) {
        const k = i / n;
        shed(pointer.x + (x - pointer.x) * k, pointer.y + (y - pointer.y) * k, t);
      }
      pointer.travel -= n * T.dropSpacing;
    }
    pointer.x = x; pointer.y = y; pointer.inside = true; pointer.last = t;
  });
  window.addEventListener('pointerdown', e => {
    if (inPanel(e)) return;
    const [x, y] = toUV(e);
    pointer.x = x; pointer.y = y; pointer.inside = true; pointer.down = true;
    shed(x, y, performance.now(), 1.8);                           // a press drops a big, loaded drop
  });
  window.addEventListener('pointerup', () => { pointer.down = false; });
  window.addEventListener('pointercancel', () => { pointer.down = false; pointer.inside = false; });
  document.documentElement.addEventListener('pointerleave', () => { pointer.inside = false; pointer.down = false; });
  window.addEventListener('blur', () => { pointer.inside = false; pointer.down = false; });
  const typing = e => e.target instanceof Element && e.target.closest('input, textarea');
  window.addEventListener('keydown', e => {
    if (typing(e) || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'r' || e.key === 'R') reset();
    if (e.key === 'p' || e.key === 'P') panel.hidden = !panel.hidden;
  });
  window.addEventListener('dblclick', e => { if (!inPanel(e)) reset(); });
  let resizeTimer;
  window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(reset, 150); });

  // ---------- settings panel ----------
  const decimals = step => Math.max(0, (String(step).split('.')[1] || '').length);
  const panel = document.createElement('aside');
  panel.className = 'wc-panel';
  panel.setAttribute('aria-label', 'Watercolor generation settings');
  const style = document.createElement('style');
  style.textContent = `
    .wc-panel { position: fixed; top: 12px; right: 12px; z-index: 100; width: 280px; max-height: calc(100svh - 24px);
      overflow: auto; padding: 12px 14px; border-radius: 10px; background: rgb(255 255 255 / .82);
      -webkit-backdrop-filter: blur(12px); backdrop-filter: blur(12px); box-shadow: 0 2px 16px rgb(0 0 0 / .12);
      font: 11px/1.3 ui-sans-serif, system-ui, sans-serif; color: #2d2d2d; }
    .wc-panel[hidden] { display: none; }
    .wc-panel h2 { font-size: 11px; font-weight: 600; margin: 12px 0 6px; }
    .wc-panel h2:first-of-type { margin-top: 0; }
    .wc-panel label { display: grid; grid-template-columns: 1fr auto; gap: 2px 8px; margin: 0 0 7px; }
    .wc-panel output { font-variant-numeric: tabular-nums; opacity: .7; }
    .wc-panel input[type=range] { grid-column: 1 / -1; width: 100%; margin: 0; accent-color: #2d2d2d; }
    .wc-panel .wc-actions { display: flex; gap: 6px; margin-top: 10px; }
    .wc-panel button { flex: 1; font: inherit; padding: 5px 0; border: 1px solid #2d2d2d33; border-radius: 6px;
      background: #fff; color: inherit; cursor: pointer; }
    .wc-panel .wc-hint { margin-top: 8px; opacity: .6; }`;
  document.head.appendChild(style);
  const inputs = {};
  for (const row of SCHEMA) {
    if (row.length === 1) { const h = document.createElement('h2'); h.textContent = row[0]; panel.appendChild(h); continue; }
    const [key, label, , min, max, step] = row;
    const l = document.createElement('label');
    const name = document.createElement('span'); name.textContent = label;
    const out = document.createElement('output');
    const input = Object.assign(document.createElement('input'), { type: 'range', min, max, step, value: T[key] });
    const show = () => { out.textContent = Number(T[key]).toFixed(decimals(step)); };
    input.addEventListener('input', () => { T[key] = parseFloat(input.value); show(); save(); });
    show();
    inputs[key] = { input, show };
    l.append(name, out, input);
    panel.appendChild(l);
  }
  const actions = document.createElement('div'); actions.className = 'wc-actions';
  const button = (text, fn) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = text; b.addEventListener('click', fn); actions.appendChild(b); return b; };
  const copy = button('Copy', async () => {
    const out = Object.fromEntries(Object.keys(DEFAULTS).map(k => [k, T[k]]));
    try { await navigator.clipboard.writeText(JSON.stringify(out, null, 2)); copy.textContent = 'Copied'; }
    catch { copy.textContent = 'Copy failed'; }
    setTimeout(() => { copy.textContent = 'Copy'; }, 1200);
  });
  button('Defaults', () => {
    Object.assign(T, DEFAULTS); save();
    for (const k in inputs) { inputs[k].input.value = T[k]; inputs[k].show(); }
  });
  button('Clear sheet', () => reset());
  panel.appendChild(actions);
  const hint = document.createElement('p'); hint.className = 'wc-hint';
  hint.textContent = 'P hide/show · R or double-click clear · click drops a big drop';
  panel.appendChild(hint);
  if (canvas.dataset.panel === 'hidden') panel.hidden = true;   // the site starts clean; P opens it
  document.body.appendChild(panel);

  // ---------- start ----------
  const img = new Image();
  img.onload = () => { paper = imageTexture(img); reset(); requestAnimationFrame(frame); };
  img.onerror = e => { console.error(e); fallback(); };
  img.src = PAPER_TEXTURE;
})();
