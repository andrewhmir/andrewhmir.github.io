/* ==========================================================================
   rip.js — a tornado of torn paper that follows the cursor.

   The front painting is a sheet of paper. As the pointer moves, the sheet is
   torn open along the path: a ragged cream rim (the paper's torn edge) opens
   first, and behind it a second sheet of paper is torn a little deeper, so the
   painting underneath shows through. When the pointer stops or leaves, the
   tear closes from the tail — the top painting comes back.

   Layering, as the shader draws it:
       1. the front painting            (the container's own background art)
       2. a paper layer                 (procedural cream + fibres, in-shader)
       3. the painting underneath       (this file's `under` image)

   How it stays fast
   -----------------
   The canvas is a TRANSPARENT OVERLAY, not a copy of the painting. The front
   sheet is the panel's own CSS art (`.stop::before` on this site), which the
   browser composites for free and keeps perfectly sharp at any resolution. The
   canvas only paints where the tear changes the picture — with premultiplied
   alpha — so most of the viewport is never shaded at all.

   Three more things keep a frame cheap:

     • the tear-edge noise and the warp field are screen-space and static, so
       they are baked once per resize into two small textures instead of
       costing ~2500 ALU per pixel per frame;
     • each pointer sample's radius is computed once in JavaScript (it only
       depends on the sample's age), so the per-pixel loop is a length and a
       min;
     • the canvas is scissored to the dirty union of the trail's circles, and
       only that rectangle is cleared and drawn. A trail touches a fraction of
       the viewport, never all of it.

   On top of that the raster scale backs off if frames actually run long
   (`adaptive`, on by default, never below `minScale`). It scales the TEAR
   only — the painting stays sharp, because the painting is not in the canvas.

   Usage
   -----
     var tear = TornPaper.create(containerEl, {
       under:   'files/fisherman.jpg',   // what the tear reveals
       underPos:[0.5, 0.5],              // like background-position
       size:    0.11,                    // tear radius ÷ min(w, h)
       life:    1.15,                    // seconds until a tear fully heals
       paper:   11,                      // paper rim width, CSS px
       zIndex:  -1                       // sit behind the panel's copy
     });

   The container must paint the front sheet itself (`background-image` on the
   panel or a pseudo-element painted below the canvas) and be a stacking
   context. The canvas is inserted as the first child at `zIndex`; overlays that
   must sit above the tear (a scrim, the copy) paint after it. `tear.destroy()`
   removes everything.

   Touch: on coarse pointers the tear is sized up, the trail sample count is
   lowered, and the container gets `touch-action: pan-y` so a vertical swipe
   still scrolls the page while a horizontal swipe tears. A tap opens a hole at
   the finger; extra fingers and scroll-cancelled strokes are ignored. Pass
   `touchAction: 'none'` on a non-scrolling, full-screen panel.

   Weight
   ------
   The tear is a heavy brush, not a cursor sprite. A pointer sample sets a
   target, and the frame loop walks the brush head toward it with a critically
   damped spring: a flick drags the tear a little behind the hand, a stop lets
   it glide in, and hand tremor is smoothed away. `weight` 0 tracks the pointer
   exactly; 1 (the default) is the heavy hand. It costs two multiply-adds per
   frame, and the tear can never trail more than about one radius behind the
   cursor, so the mark always stays under the pointer.

   Pointer events are captured on `window` and hit-tested against the panel's
   own rectangle, so the tear still happens when the pointer is over something
   that floats on top of the hero — the masthead, the rail, a badge, the copy —
   instead of only over the panel's bare background. A real control (link,
   button, input) still wins a press; a tap is a navigation, not a smear.

   No dependencies. WebGL1, with a slower non-baked fallback if the framebuffer
   bake is unavailable. Falls back silently: if WebGL or the shader fails,
   `create` returns null and the page keeps its painted art.
   ========================================================================== */

(function (global) {
  'use strict';

  var MAX_POINTS = 40;

  /* Past this distance from the nearest pointer sample the pixel is the plain
     painting: the shader's early-out and the JS scissor rect agree on it. */
  var VISIBLE_PAD = 84;
  /* …plus the warp field's reach (46 / 2 px) and a hair of rounding. */
  var DIRTY_PAD = VISIBLE_PAD + 26;

  var VERT = [
    'attribute vec2 aPos;',
    'varying vec2 vUv;',
    'void main() {',
    '  vUv = aPos * 0.5 + 0.5;',
    '  gl_Position = vec4(aPos, 0.0, 1.0);',
    '}'
  ].join('\n');

  var PRECISION = [
    '#ifdef GL_FRAGMENT_PRECISION_HIGH',
    'precision highp float;',
    '#else',
    'precision mediump float;',
    '#endif'
  ].join('\n');

  /* ---- the noise ---------------------------------------------------------
     Pure functions of position and seed, so they can be evaluated once into a
     texture and sampled for a fraction of the cost. */
  var NOISE_GLSL = [
    'float hash21(vec2 p) {',
    '  p = fract(p * vec2(123.34, 456.21));',
    '  p += dot(p, p + 45.32);',
    '  return fract(p.x * p.y);',
    '}',
    '',
    'float vnoise(vec2 p) {',
    '  vec2 i = floor(p);',
    '  vec2 f = fract(p);',
    '  f = f * f * (3.0 - 2.0 * f);',
    '  float a = hash21(i);',
    '  float b = hash21(i + vec2(1.0, 0.0));',
    '  float c = hash21(i + vec2(0.0, 1.0));',
    '  float d = hash21(i + vec2(1.0, 1.0));',
    '  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);',
    '}',
    '',
    'float fbm(vec2 p) {',
    '  float v = 0.0;',
    '  float a = 0.5;',
    '  for (int i = 0; i < 3; i++) {',
    '    v += a * vnoise(p);',
    '    p = p * 2.03 + vec2(17.3, 9.1);',
    '    a *= 0.5;',
    '  }',
    '  return v;',
    '}',
    '',
    '/* Sharp-crested noise: the crease in the middle reads as a paper bite. */',
    'float ridge(vec2 p) {',
    '  return 1.0 - abs(vnoise(p) * 2.0 - 1.0);',
    '}'
  ].join('\n');

  /* ---- the bake pass -----------------------------------------------------
     Once per resize: the tear-edge wobble and the warp field are rendered into
     two textures. R = (e1 wobble + 64) / 128, G = (e2 wobble + 64) / 128,
     B = (b2 wobble + 8) / 16; mode 1 writes the warp as (w + 0.5). */
  var FRAG_BAKE = [
    PRECISION,
    '',
    'varying vec2 vUv;',
    'uniform vec2  uRes;',
    'uniform float uSeed;',
    'uniform int   uMode;',
    '',
    NOISE_GLSL,
    '',
    'void main() {',
    '  vec2 p = vec2(vUv.x, 1.0 - vUv.y) * uRes;',
    '  if (uMode == 0) {',
    '    float n1 = fbm(p * vec2(0.0060, 0.0100) + uSeed);',
    '    float n2 = fbm(p * vec2(0.0300, 0.0400) + uSeed + 41.0);',
    '    float n3 = fbm(p * vec2(0.1100, 0.1400) + uSeed + 5.0);',
    '    float e1 = (n1 - 0.5) * 36.0 + (n2 - 0.5) * 13.0 + (n3 - 0.5) * 5.0;',
    '    float m1 = fbm(p * vec2(0.0070, 0.0115) + uSeed + 27.0);',
    '    float m2 = fbm(p * vec2(0.0330, 0.0450) + uSeed + 13.0);',
    '    float m3 = fbm(p * vec2(0.1200, 0.1500) + uSeed + 17.0);',
    '    float e2 = (m1 - 0.5) * 26.0 + (m2 - 0.5) * 10.0 + (m3 - 0.5) * 4.0;',
    '    float b2 = (fbm(p * vec2(0.060, 0.080) + uSeed + 55.0) - 0.5) * 7.0;',
    '    gl_FragColor = vec4((e1 + 64.0) / 128.0,',
    '                        (e2 + 64.0) / 128.0,',
    '                        (b2 + 8.0) / 16.0,',
    '                        1.0);',
    '  } else {',
    '    vec2 w = vec2(fbm(p * 0.0034 + 2.0), fbm(p * 0.0034 + 9.0)) - 0.5;',
    '    gl_FragColor = vec4(w + 0.5, 0.0, 1.0);',
    '  }',
    '}'
  ].join('\n');

  /* ---- the draw pass -----------------------------------------------------
     Output is premultiplied alpha: the browser composites it over the panel's
     own painting, so the shader never samples or copies the front sheet. */
  function fragDraw(baked) {
    var warp;
    var edges;
    if (baked) {
      warp = [
        '  /* Warp the pointer field itself so the whole tear wanders like a hand',
        '     pulled it, instead of tracing the pointer exactly. */',
        '  vec2 warp = (texture2D(uWarp, uv).xy - 0.5) * 46.0;',
        '  float raw = tearDist(p + warp);'
      ];
      edges = [
        '  vec4 nz = texture2D(uNoise, uv);',
        '  float e1 = raw + (nz.x * 128.0 - 64.0);',
        '  float e2 = raw + uPaperW + (nz.y * 128.0 - 64.0);',
        '',
        '  /* The paper sheet below is torn a little deeper, on its own ragged line. */',
        '  float b2 = e1 + 3.2 + (nz.z * 16.0 - 8.0);'
      ];
    } else {
      warp = [
        '  vec2 warp = vec2(fbm(p * 0.0034 + 2.0), fbm(p * 0.0034 + 9.0)) - 0.5;',
        '  float raw = tearDist(p + warp * 46.0);'
      ];
      edges = [
        '  float n1 = fbm(p * vec2(0.0060, 0.0100) + uSeed);',
        '  float n2 = fbm(p * vec2(0.0300, 0.0400) + uSeed + 41.0);',
        '  float n3 = fbm(p * vec2(0.1100, 0.1400) + uSeed + 5.0);',
        '  float e1 = raw + (n1 - 0.5) * 36.0 + (n2 - 0.5) * 13.0 + (n3 - 0.5) * 5.0;',
        '',
        '  float m1 = fbm(p * vec2(0.0070, 0.0115) + uSeed + 27.0);',
        '  float m2 = fbm(p * vec2(0.0330, 0.0450) + uSeed + 13.0);',
        '  float m3 = fbm(p * vec2(0.1200, 0.1500) + uSeed + 17.0);',
        '  float e2 = raw + uPaperW + (m1 - 0.5) * 26.0 + (m2 - 0.5) * 10.0 + (m3 - 0.5) * 4.0;',
        '',
        '  float b2 = e1 + 3.2 + (fbm(p * vec2(0.060, 0.080) + uSeed + 55.0) - 0.5) * 7.0;'
      ];
    }

    return [
      PRECISION,
      '',
      'varying vec2 vUv;',
      '',
      'uniform vec2  uRes;       /* canvas size in CSS px */',
      'uniform float uPaperW;    /* paper rim width, CSS px */',
      'uniform float uSeed;',
      'uniform vec3  uPaperCol;',
      'uniform sampler2D uBottom;',
      'uniform sampler2D uNoise;  /* baked tear-edge wobble */',
      'uniform sampler2D uWarp;   /* baked warp field */',
      'uniform vec4  uBotRect;    /* cover-fit: x, y, w, h in CSS px */',
      'uniform vec4  uPts[' + MAX_POINTS + ']; /* x, y, radius, unused */',
      'uniform int   uCount;',
      '',
      NOISE_GLSL,
      '',
      '/* Union of the pointer samples, each a circle that grows in fast and then',
      '   shrinks away as it ages, so the tear closes from its tail. The radius',
      '   is already final — JavaScript did the ageing. */',
      'float tearDist(vec2 p) {',
      '  float raw = 4096.0;',
      '  for (int i = 0; i < ' + MAX_POINTS + '; i++) {',
      '    if (i >= uCount) break;',
      '    vec4 pt = uPts[i];',
      '    raw = min(raw, length(p - pt.xy) - pt.z);',
      '  }',
      '  return raw;',
      '}',
      '',
      '/* The paper layer: warm stock, mottled, with fibres running through it. */',
      'vec3 paperTex(vec2 p) {',
      '  float m = fbm(p * vec2(0.018, 0.022) + uSeed + 7.0);',
      '  float g = fbm(p * vec2(0.420, 0.480) + uSeed + 3.0);',
      '  float f = fbm(vec2(p.x * 0.008, p.y * 0.140) + uSeed + 21.0);',
      '  float s = ridge(vec2(p.x * 0.550, p.y * 0.028) + uSeed + 9.0);',
      '  vec3 c = uPaperCol;',
      '  c *= 0.80 + 0.34 * m;',
      '  c *= 0.88 + 0.22 * g;',
      '  c += vec3(0.070, 0.055, 0.040) * (f - 0.5);',
      '  c += vec3(0.045, 0.040, 0.030) * (s - 0.5);',
      '  float q = fbm(p * vec2(0.850, 0.950) + uSeed + 61.0);',
      '  c *= 0.93 + 0.14 * q;',
      '  return c;',
      '}',
      '',
      'void main() {',
      '  vec2 p = vec2(vUv.x, 1.0 - vUv.y) * uRes;',
      '  vec2 uv = vUv;   /* the bake wrote p = (vUv.x, 1 - vUv.y) to this row */',
      ''
    ].concat(warp).concat([
      '  if (raw > ' + VISIBLE_PAD.toFixed(1) + ') { gl_FragColor = vec4(0.0); return; }',
      '',
      ''
    ]).concat(edges).concat([
      '',
      '  /* Three edges, three layers: the front painting is mounted on a sheet of',
      '     paper (band A), below it is a second sheet (band B), below that the',
      '     painting. Each torn edge is its own noisy line. */',
      '  float mFront = smoothstep(-0.8, 0.8, e1);',
      '  float below  = 1.0 - mFront;',
      '  float a2 = smoothstep(-0.8, 0.8, b2);',
      '  float a3 = smoothstep(-0.8, 0.8, e2);',
      '  float mBandA = below * a2;',
      '  float mBandB = below * (1.0 - a2) * a3;',
      '  float mBot   = below * (1.0 - a2) * (1.0 - a3);',
      '',
      '  /* How far into the tear each lower layer sits, in CSS px. */',
      '  float dFront = max(-e1, 0.0);',
      '  float dBack  = max(-b2, 0.0);',
      '  float dPaper = max(e2, 0.0);',
      '',
      '  /* The paper is only visible in the two rims: skip the fibres elsewhere. */',
      '  vec3 stock = vec3(0.0);',
      '  if (mBandA + mBandB > 0.002) stock = paperTex(p);',
      '  /* band A: the painted sheet’s own backing, catching the light */',
      '  vec3 paperA = stock * 1.00;',
      '  paperA += vec3(0.035, 0.030, 0.020) * exp(-dFront / 1.4);',
      '  /* band B: the paper sheet below, in the shadow of the sheet above */',
      '  vec3 paperB = stock * 1.06;',
      '  paperB *= 1.0 - 0.50 * exp(-dBack / 1.1);',
      '  paperB += vec3(0.20, 0.17, 0.125) * exp(-dPaper / 1.3);',
      '  /* the faded top surface of the lower sheet */',
      '  paperB *= 0.96 + 0.10 * smoothstep(0.0, 8.0, dBack);',
      '',
      '  vec3 content = paperA * mBandA + paperB * mBandB;',
      '  if (mBot > 0.002) {',
      '    vec3 botC = texture2D(uBottom, (p - uBotRect.xy) / uBotRect.zw).rgb;',
      '    /* contact shadow of the paper edge on the painting underneath */',
      '    float shPaper  = exp(-max(-e2, 0.0) / 9.0) * mBot;',
      '    float shFront2 = exp(-max(-e1, 0.0) / 90.0) * mBot;',
      '    botC *= 1.0 - 0.45 * shPaper;',
      '    botC *= 1.0 - 0.12 * shFront2;',
      '    content += botC * mBot;',
      '  }',
      '',
      '  /* The front sheet keeps a thin peeled-fibre lip and a soft contact',
      '     shadow. Both are painted as an overlay on the CSS painting instead of',
      '     mixing with a sampled copy of it: alpha does the blending for free. */',
      '  float lip = (1.0 - smoothstep(0.0, 1.6, e1)) * mFront;',
      '  float dark = 0.12 * exp(-max(e1, 0.0) / 14.0) * mFront;',
      '  float dTop = mFront * (1.0 - dark) * (1.0 - 0.38 * lip);',
      '  float alpha = 1.0 - dTop;',
      '  vec3 rgb = content * below + vec3(0.95, 0.92, 0.84) * (0.38 * lip) * (1.0 - dark);',
      '  gl_FragColor = vec4(rgb, alpha);',
      '}'
    ]).join('\n');
  }

  function compile(gl, type, source) {
    var shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      var log = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error('TornPaper shader error: ' + log);
    }
    return shader;
  }

  function link(gl, vsSource, fsSource) {
    var vs = compile(gl, gl.VERTEX_SHADER, vsSource);
    var fs = compile(gl, gl.FRAGMENT_SHADER, fsSource);
    var program = gl.createProgram();
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error('TornPaper link error: ' + gl.getProgramInfoLog(program));
    }
    return program;
  }

  function hexToRgb(hex) {
    var h = String(hex || '#efe4cd').replace('#', '');
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    var n = parseInt(h, 16);
    if (isNaN(n)) n = 0xefe4cd;
    return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255];
  }

  function smoothstep(edge0, edge1, x) {
    var t = (x - edge0) / (edge1 - edge0);
    t = t < 0 ? 0 : (t > 1 ? 1 : t);
    return t * t * (3 - 2 * t);
  }

  function create(container, options) {
    if (!container) throw new Error('TornPaper.create: container is required');

    /* Coarse pointers (phones, tablets) get a bigger tear under the finger, a
       smaller raster and fewer trail samples. Force it with `coarse: true` to
       test the touch tuning on a desktop. */
    var coarse = false;
    if (global.matchMedia) {
      try {
        coarse = global.matchMedia('(pointer: coarse)').matches;
      } catch (err) { coarse = false; }
    }
    if (options && typeof options.coarse === 'boolean') coarse = options.coarse;

    var o = {
      under: null,
      underPos: [0.5, 0.5],
      size: coarse ? 0.15 : 0.11,
      life: 1.15,
      paper: 13,
      paperColor: '#efe4cd',
      seed: 0,
      zIndex: -1,
      maxDpr: coarse ? 1.6 : 2,
      maxPixels: coarse ? 2400000 : 3600000,
      maxPoints: coarse ? 32 : 40,
      touchScale: 1.25,          // touch only: the finger needs a wider tear
      adaptive: true,            // back the raster scale off if frames run long
      minScale: 0.65,
      weight: 1,                 // 0 = track the pointer, 1 = heavy brush
      touchAction: 'pan-y',
      interactive: true,
      respectReducedMotion: true,
      onReady: null,
      onError: null
    };
    for (var key in options) {
      if (Object.prototype.hasOwnProperty.call(options, key)) o[key] = options[key];
    }

    var pointCap = Math.max(8, Math.min(MAX_POINTS, Math.round(o.maxPoints) || MAX_POINTS));

    var reduced = false;
    var motionQuery = null;
    if (o.respectReducedMotion && global.matchMedia) {
      motionQuery = global.matchMedia('(prefers-reduced-motion: reduce)');
      reduced = motionQuery.matches;
    }

    /* ---- the canvas ---------------------------------------------------- */

    var canvas = document.createElement('canvas');
    canvas.className = 'tp-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;' +
      'display:block;pointer-events:none;visibility:hidden;z-index:' + o.zIndex + ';';
    if (global.getComputedStyle(container).position === 'static') {
      container.style.position = 'relative';
    }
    container.insertBefore(canvas, container.firstChild);

    /* With pan-y the browser keeps vertical scrolling and hands horizontal
       gestures to us; a scroll that starts (or a second finger) cancels the
       stroke, which is exactly what we want on a scrolling page. */
    if (o.touchAction && container.style) {
      container.style.touchAction = o.touchAction;
    }

    var gl = null;
    try {
      gl = canvas.getContext('webgl', {
        antialias: false,
        alpha: true,                 /* the painting behind shows through */
        premultipliedAlpha: true,    /* the shader writes premultiplied r,g,b */
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
        powerPreference: 'high-performance'
      }) || canvas.getContext('experimental-webgl', {
        antialias: false, alpha: true, premultipliedAlpha: true,
        depth: false, stencil: false
      });
    } catch (err) { gl = null; }

    if (!gl) {
      canvas.parentNode && canvas.parentNode.removeChild(canvas);
      if (o.onError) o.onError('WebGL unavailable');
      return null;
    }

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 0);

    /* ---- the baked fields, if this GPU can render to a texture --------- */

    var noiseTex = gl.createTexture();
    var warpTex = gl.createTexture();
    var fbo = gl.createFramebuffer();
    var bakeOk = false;

    function prepareTex(tex) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      return tex;
    }

    function sizeTex(tex, w, h) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      return tex;
    }

    if (noiseTex && warpTex && fbo) {
      try {
        prepareTex(noiseTex);
        sizeTex(noiseTex, 2, 2);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0,
          gl.TEXTURE_2D, noiseTex, 0);
        bakeOk = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      } catch (err) { bakeOk = false; }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    var drawProgram = null;
    var bakeProgram = null;
    try {
      drawProgram = link(gl, VERT, fragDraw(bakeOk));
      if (bakeOk) bakeProgram = link(gl, VERT, FRAG_BAKE);
    } catch (err) {
      if (drawProgram) gl.deleteProgram(drawProgram);
      if (bakeOk) {
        gl.deleteTexture(noiseTex);
        gl.deleteTexture(warpTex);
        gl.deleteFramebuffer(fbo);
      }
      canvas.parentNode && canvas.parentNode.removeChild(canvas);
      if (o.onError) o.onError(err);
      return null;
    }

    gl.useProgram(drawProgram);

    /* ---- the full-screen quad ------------------------------------------ */

    var quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
      -1, -1, 1, -1, -1, 1, 1, 1
    ]), gl.STATIC_DRAW);

    /* Vertex attribute state is global in WebGL1, so re-point it per program. */
    function bindQuad(program) {
      var loc = gl.getAttribLocation(program, 'aPos');
      gl.bindBuffer(gl.ARRAY_BUFFER, quad);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    }

    /* Uniforms belong to a program: every uniform write happens with the draw
       program bound, or the value silently goes nowhere (or errors). */
    function useDrawProgram() {
      gl.useProgram(drawProgram);
      bindQuad(drawProgram);
    }

    function findUniforms(program, names) {
      var out = {};
      for (var i = 0; i < names.length; i++) {
        out[names[i]] = gl.getUniformLocation(program, names[i]);
      }
      if (out.uPts === null) out.uPts = gl.getUniformLocation(program, 'uPts[0]');
      return out;
    }

    var U = findUniforms(drawProgram, [
      'uRes', 'uPaperW', 'uSeed', 'uPaperCol', 'uBotRect',
      'uBottom', 'uNoise', 'uWarp', 'uPts', 'uCount'
    ]);
    var BU = bakeProgram ? findUniforms(bakeProgram, ['uRes', 'uSeed', 'uMode']) : null;

    /* ---- options → uniforms -------------------------------------------- */

    var paperRgb = hexToRgb(o.paperColor);
    var seedValue = o.seed * 1.7;
    if (U.uPaperCol) gl.uniform3f(U.uPaperCol, paperRgb[0], paperRgb[1], paperRgb[2]);
    if (U.uSeed) gl.uniform1f(U.uSeed, seedValue);
    if (U.uPaperW) gl.uniform1f(U.uPaperW, o.paper);
    if (U.uBottom) gl.uniform1i(U.uBottom, 0);
    if (U.uNoise) gl.uniform1i(U.uNoise, 1);
    if (U.uWarp) gl.uniform1i(U.uWarp, 2);
    if (U.uCount) gl.uniform1i(U.uCount, 0);

    /* ---- state ---------------------------------------------------------- */

    var ptsBuf = new Float32Array(MAX_POINTS * 4);
    var cap = pointCap;
    var sx = new Float32Array(cap), sy = new Float32Array(cap);
    var st = new Float32Array(cap), sr = new Float32Array(cap);
    var head = 0, count = 0, drawn = 0;
    var stillPts = [];            // [{ x, y, age, radius }] while frozen
    var fixedTime = null;
    var t0 = (global.performance && global.performance.now)
      ? global.performance.now() : Date.now();
    var cw = 0, ch = 0, dpr = 1, baseR = 90;
    var renderScale = 1;
    var underImg = null, underTex = null;
    var ready = false, destroyed = false;
    var rafId = 0, running = false;
    var last = null;              // last tear sample, for stroke continuity
    var activePointer = null;     // the touch pointer that owns the stroke
    /* The weighted brush: the pointer sets `target` and each frame the head
       eases toward it with a critically damped spring. The lag is the weight,
       the damping is the smoothness. */
    var target = { x: 0, y: 0 };
    var brush = { x: 0, y: 0, vx: 0, vy: 0, live: false };
    var pointerInside = false;
    var pointerTouch = false;
    var pressing = false;         // a press owns the stroke until release
    var brushSpeed = 0;           // smoothed head speed in px/s (radius lever)
    var brushLag = 0;             // drawn distance behind the pointer, px
    var viewRect = null;          // cached canvas rect for the pointer hit-test
    var rectDirty = true;
    var rectAt = 0;
    var visible = true;
    var prevDirty = null;         // CSS-px { x0, y0, x1, y1 } of the last frame
    var lastFrame = 0, slowRun = 0, fastRun = 0;
    var hint = null;
    var bakeW = 0, bakeH = 0, warpW = 0, warpH = 0;

    function now() {
      return (global.performance && global.performance.now)
        ? global.performance.now() : Date.now();
    }

    function clock() {
      return fixedTime !== null ? fixedTime : (now() - t0) / 1000;
    }

    function radiusAt(base, age) {
      var u = age / o.life;
      u = u < 0 ? 0 : (u > 1 ? 1 : u);
      var grow = smoothstep(0, 0.03, age);
      var keep = 1 - smoothstep(0.62, 1, u);
      return base * grow * (0.08 + 0.92 * keep);
    }

    /* One physics step for the weighted brush. Critically damped, so it never
       overshoots and never hums: ω is the stiffness, and the response time is
       about 1/ω. Touch gets a stiffer follow so a finger still feels attached
       to the paper; `weight` 0 collapses the spring into a direct follow. */
    function stepBrush(dt) {
      if (!brush.live) return false;
      var w = o.weight;
      w = w < 0 ? 0 : (w > 1 ? 1 : w);
      var omega = pointerTouch ? 58 : 34;
      omega += (140 - omega) * (1 - w);
      var k = omega * omega;
      var damp = 2 * omega;

      /* Fixed-ish substeps keep the explicit integrator stable when a frame is
         long (a hitch, a slow GPU) without making the common 16 ms frame do
         more than one step. */
      var left = Math.min(dt, 0.05);
      while (left > 1e-4) {
        var h = left > 1 / 120 ? 1 / 120 : left;
        var ax = k * (target.x - brush.x) - damp * brush.vx;
        var ay = k * (target.y - brush.y) - damp * brush.vy;
        brush.vx += ax * h;
        brush.vy += ay * h;
        brush.x += brush.vx * h;
        brush.y += brush.vy * h;
        left -= h;
      }

      var dx = target.x - brush.x;
      var dy = target.y - brush.y;
      var lag = Math.sqrt(dx * dx + dy * dy);
      /* The cursor stays inside the tear it is making: a very fast flick may
         drag the head at most about one radius behind the pointer. */
      var maxLag = baseR * 0.85;
      if (lag > maxLag) {
        var s = maxLag / lag;
        brush.x = target.x - dx * s;
        brush.y = target.y - dy * s;
        dx = target.x - brush.x;
        dy = target.y - brush.y;
        lag = maxLag;
      }

      var v = Math.sqrt(brush.vx * brush.vx + brush.vy * brush.vy);
      brushSpeed += (v - brushSpeed) * Math.min(1, dt * 6);

      if (v < 6 && lag < 1) {
        brush.x = target.x;
        brush.y = target.y;
        brush.vx = 0;
        brush.vy = 0;
        brushSpeed = 0;
        brushLag = 0;
        brush.live = false;
      } else {
        brushLag = lag;
      }
      return true;
    }

    /* ---- size and cover rectangles ------------------------------------- */

    function dprCap(w, h) {
      var d = Math.min(global.devicePixelRatio || 1, o.maxDpr);
      /* keep the raster under a sane pixel budget on 4K / HiDPI screens */
      if (w * h * d * d > o.maxPixels) {
        d = Math.max(1, Math.sqrt(o.maxPixels / (w * h)));
      }
      return d;
    }

    function coverRect(img, pos) {
      var iw = img.naturalWidth || img.width;
      var ih = img.naturalHeight || img.height;
      if (!iw || !ih) return [0, 0, cw || 1, ch || 1];
      var s = Math.max((cw || 1) / iw, (ch || 1) / ih);
      var dw = iw * s, dh = ih * s;
      return [(cw - dw) * pos[0], (ch - dh) * pos[1], dw, dh];
    }

    function updateRects() {
      if (!underImg || !U.uBotRect) return;
      useDrawProgram();
      var r = coverRect(underImg, o.underPos);
      gl.uniform4f(U.uBotRect, r[0], r[1], r[2], r[3]);
    }

    function recalcBaseR() {
      var scale = coarse ? (o.touchScale || 1) : 1;
      baseR = Math.max(coarse ? 52 : 40,
        Math.min(160, Math.min(cw, ch) * o.size * scale));
    }

    function applySize() {
      canvas.width = Math.max(1, Math.round(cw * dpr * renderScale));
      canvas.height = Math.max(1, Math.round(ch * dpr * renderScale));
      gl.viewport(0, 0, canvas.width, canvas.height);
    }

    /* Samplers live on fixed units; every bake rebinds the targets, so put the
       draw textures back afterwards. */
    function bindDrawTextures() {
      if (underTex) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, underTex);
      }
      if (bakeOk) {
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, noiseTex);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, warpTex);
      }
    }

    /* ---- baked noise fields -------------------------------------------- */

    function bakeFields() {
      if (!bakeOk || !bakeProgram || !gl) return;
      if (cw < 2 || ch < 2) return;

      gl.disable(gl.SCISSOR_TEST);

      /* The tear-edge wobble needs about a CSS pixel of detail; the warp is a
         ~300 px field, so an eighth of the canvas is plenty. Both are capped so
         a 4K window does not allocate tens of megabytes of texture. */
      var target = 520000;
      var bs = Math.min(1, Math.max(0.28, Math.sqrt(target / (cw * ch))));
      var bw = Math.max(8, Math.round(cw * bs));
      var bh = Math.max(8, Math.round(ch * bs));
      if (bw !== bakeW || bh !== bakeH) {
        sizeTex(prepareTex(noiseTex), bw, bh);
        bakeW = bw; bakeH = bh;
      }
      var ww = Math.max(8, Math.round(cw / 8));
      var wh = Math.max(8, Math.round(ch / 8));
      if (ww !== warpW || wh !== warpH) {
        sizeTex(prepareTex(warpTex), ww, wh);
        warpW = ww; warpH = wh;
      }

      gl.useProgram(bakeProgram);
      bindQuad(bakeProgram);
      if (BU.uRes) gl.uniform2f(BU.uRes, cw, ch);
      if (BU.uSeed) gl.uniform1f(BU.uSeed, seedValue);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);

      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D, noiseTex, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) {
        gl.viewport(0, 0, bakeW, bakeH);
        if (BU.uMode) gl.uniform1i(BU.uMode, 0);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }

      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D, warpTex, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) {
        gl.viewport(0, 0, warpW, warpH);
        if (BU.uMode) gl.uniform1i(BU.uMode, 1);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, canvas.width, canvas.height);
      useDrawProgram();
      bindDrawTextures();
    }

    function resize(force) {
      var rect = container.getBoundingClientRect();
      var w = Math.max(1, Math.round(rect.width));
      var h = Math.max(1, Math.round(rect.height));
      var d = dprCap(w, h);
      var changed = force || cw !== w || ch !== h || dpr !== d;
      cw = w; ch = h; dpr = d;
      recalcBaseR();
      rectDirty = true;
      if (!changed) return false;
      /* the pointer's local coordinates move with the panel: drop any stroke
         that was in flight rather than gliding it to a stale point */
      pointerInside = false;
      brush.live = false;
      last = null;
      applySize();
      prevDirty = null;
      updateRects();
      bakeFields();
      return true;
    }

    /* ---- textures ------------------------------------------------------- */

    /* `unit` matters: bindTexture acts on the active unit, so an unqualified
       bind while the other layer's unit is active silently replaces that layer. */
    function makeTexture(unit) {
      var tex = gl.createTexture();
      gl.activeTexture(unit);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      return tex;
    }

    function imageDone() {
      if (!underImg) {
        if (o.onError) o.onError('could not load the painting');
        return;
      }
      underTex = makeTexture(gl.TEXTURE0);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, underImg);
      ready = true;
      canvas.style.visibility = 'visible';
      useDrawProgram();
      bindDrawTextures();
      updateRects();
      draw(true);
      if (o.onReady) o.onReady(api);
    }

    /* `source` is one URL or a list in preference order. The first candidate the
       browser can decode wins; a failed decode falls through to the next. */
    function pickImage(source, onDone) {
      var list = typeof source === 'string' ? [source] : (source || []);
      if (!list.length) { onDone(null); return; }
      var index = 0;
      function attempt() {
        var img = new Image();
        img.onload = function () { onDone(img); };
        img.onerror = function () {
          index++;
          if (index < list.length) attempt();
          else onDone(null);
        };
        img.src = list[index];
      }
      attempt();
    }

    pickImage(o.under, function (img) { underImg = img; imageDone(); });

    /* ---- the trail ------------------------------------------------------ */

    function pushPoint(x, y, t, r) {
      if (count < cap) {
        var i = (head + count) % cap;
        sx[i] = x; sy[i] = y; st[i] = t; sr[i] = r;
        count++;
      } else {
        sx[head] = x; sy[head] = y; st[head] = t; sr[head] = r;
        head = (head + 1) % cap;
      }
    }

    function prune() {
      if (fixedTime !== null) return;
      var t = clock();
      while (count && (t - st[head]) > o.life) {
        head = (head + 1) % cap;
        count--;
      }
    }

    /* ---- drawing -------------------------------------------------------- */

    function unionBox(a, b) {
      if (!a) return b;
      if (!b) return a;
      return {
        x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0),
        x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1)
      };
    }

    function addCircle(box, x, y, r) {
      var x0 = x - r, y0 = y - r, x1 = x + r, y1 = y + r;
      if (!box) return { x0: x0, y0: y0, x1: x1, y1: y1 };
      if (x0 < box.x0) box.x0 = x0;
      if (y0 < box.y0) box.y0 = y0;
      if (x1 > box.x1) box.x1 = x1;
      if (y1 > box.y1) box.y1 = y1;
      return box;
    }

    /* Fills uPts/uCount and returns the CSS-px box the tear can touch. */
    function buildUniforms() {
      var box = null;
      var n = 0;
      var i, k, idx, r;
      var t = clock();

      if (fixedTime !== null) {
        var start = Math.max(0, stillPts.length - cap);
        for (i = start; i < stillPts.length; i++) {
          var sp = stillPts[i];
          r = radiusAt(sp.radius, sp.age);
          k = n * 4;
          ptsBuf[k] = sp.x; ptsBuf[k + 1] = sp.y; ptsBuf[k + 2] = r; ptsBuf[k + 3] = 0;
          box = addCircle(box, sp.x, sp.y, r + DIRTY_PAD);
          n++;
        }
      } else {
        for (i = 0; i < count; i++) {
          idx = (head + i) % cap;
          r = radiusAt(sr[idx], t - st[idx]);
          k = n * 4;
          ptsBuf[k] = sx[idx]; ptsBuf[k + 1] = sy[idx]; ptsBuf[k + 2] = r;
          ptsBuf[k + 3] = 0;
          box = addCircle(box, sx[idx], sy[idx], r + DIRTY_PAD);
          n++;
        }
      }

      drawn = n;
      if (U.uPts) gl.uniform4fv(U.uPts, ptsBuf);
      if (U.uCount) gl.uniform1i(U.uCount, n);
      return box;
    }

    function deviceBox(css) {
      if (!css) return null;
      var s = dpr * renderScale;
      var x0 = Math.max(0, Math.floor(css.x0 * s));
      var y0 = Math.max(0, Math.floor(css.y0 * s));
      var x1 = Math.min(canvas.width, Math.ceil(css.x1 * s));
      var y1 = Math.min(canvas.height, Math.ceil(css.y1 * s));
      if (x1 <= x0 || y1 <= y0) return null;
      return { x: x0, y: canvas.height - y1, w: x1 - x0, h: y1 - y0 };
    }

    /* `fullClear` is for the frozen/still path and for size changes: the whole
       overlay is blanked, then only the tear's box is drawn. The live path
       blanks just the union of this frame's and last frame's boxes, so a heal
       that shrinks a circle still erases what the larger one painted. */
    function draw(fullClear) {
      if (!ready || destroyed || !underTex) return;

      useDrawProgram();
      if (U.uRes) gl.uniform2f(U.uRes, cw, ch);
      var box = buildUniforms();
      var union = unionBox(box, prevDirty);
      var d = deviceBox(union);

      if (fullClear) {
        gl.disable(gl.SCISSOR_TEST);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        if (!d) { prevDirty = null; return; }
      }
      if (!d) { prevDirty = box; return; }

      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(d.x, d.y, d.w, d.h);
      if (!fullClear) {
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      if (drawn > 0) gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      prevDirty = box;
    }

    function snooze() {
      if (running) { global.cancelAnimationFrame(rafId); running = false; }
      lastFrame = 0;
    }

    function schedule() {
      if (running || destroyed || !visible) return;
      running = true;
      rafId = global.requestAnimationFrame(tick);
    }

    function hasLiveTrail() {
      if (fixedTime !== null) return false;
      if (!count) return false;
      var t = clock();
      return (t - st[(head + count - 1) % cap]) < o.life;
    }

    /* If frames are genuinely running long, render the tear coarser. Scaling
       the canvas only softens the tear (the painting is CSS), so this is a
       quality lever that never touches the hero art. One-off hitches and
       software rasterizers (frames in the hundreds of ms) are ignored. */
    function setRenderScale(s) {
      if (Math.abs(s - renderScale) < 0.02) return;
      renderScale = s;
      applySize();
      prevDirty = null;
      draw(true);
    }

    function adapt(dt) {
      if (!o.adaptive) return;
      if (dt <= 0 || dt > 120) return;
      if (dt > 24) { slowRun += 2; fastRun = 0; }
      else if (dt < 15.5) { fastRun++; slowRun = Math.max(0, slowRun - 1); }
      else { slowRun = Math.max(0, slowRun - 1); fastRun = 0; }

      if (slowRun >= 10 && renderScale > o.minScale) {
        setRenderScale(Math.max(o.minScale, renderScale * 0.85));
        slowRun = 0;
      } else if (fastRun >= 240 && renderScale < 1) {
        setRenderScale(Math.min(1, renderScale / 0.85));
        fastRun = 0;
      }
    }

    function tick() {
      running = false;
      if (destroyed || !visible) return;
      if (!ready) return;
      var t = now();
      var gap = lastFrame ? (t - lastFrame) : 16.7;
      /* A long idle (hidden tab, panel off screen, no frames requested) is not
         a slow frame; a hitch of a few hundred ms is. */
      if (gap < 0 || gap > 250) gap = 16.7;
      adapt(gap);
      lastFrame = t;
      if (stepBrush(gap / 1000)) {
        /* Less speed widening than a cursor sprite: the mark stays a similar
           thickness however hard the hand is thrown, which reads as weight. */
        var radius = baseR * (0.92 + 0.14 * Math.min(brushSpeed / 2200, 1));
        splat(brush.x, brush.y, { radius: radius });
      }
      prune();
      draw(false);
      if (brush.live || hasLiveTrail()) schedule();
    }

    /* ---- pointer -------------------------------------------------------- */

    /* The listeners live on window and this is the hit-test that keeps the
       tear to the panel: an overlay element on top of the hero would otherwise
       swallow the pointer before the panel ever saw it. The rect is cached and
       refreshed on scroll/resize (and at most twice a second), so a move does
       not force a layout read on every pointer event. */
    function canvasRect() {
      var t = now();
      if (!viewRect || rectDirty || (t - rectAt) > 500) {
        viewRect = canvas.getBoundingClientRect();
        rectDirty = false;
        rectAt = t;
      }
      return viewRect;
    }

    function pointerLocal(e) {
      var rect = canvasRect();
      var x = e.clientX - rect.left;
      var y = e.clientY - rect.top;
      return {
        x: x, y: y,
        inside: x >= 0 && y >= 0 && x <= rect.width && y <= rect.height
      };
    }

    function splat(x, y, meta) {
      meta = meta || {};
      var t = clock();
      var radius = meta.radius || baseR;
      if (meta.age !== undefined) {
        pushPoint(x, y, t - meta.age, radius);
        if (fixedTime !== null) {
          stillPts.push({ x: x, y: y, age: meta.age, radius: radius });
          draw(true);
        }
        return;
      }
      var prev = last;
      if (!prev) {
        pushPoint(x, y, t, radius);
        last = { x: x, y: y, time: t };
        schedule();
        return;
      }
      var dx = x - prev.x, dy = y - prev.y;
      var dist = Math.sqrt(dx * dx + dy * dy);
      var spacing = Math.max(16, baseR * 0.30);
      /* Keep `last` on the last point actually emitted: a slow drag then
         leaves a point every few pixels instead of refreshing the anchor under
         itself and never tearing (the old sample-based anchor let a tear fade
         out under a hand moving slower than 3 px per frame). */
      if (dist < 3) return;
      var steps = Math.max(1, Math.round(dist / spacing));
      for (var i = 1; i <= steps; i++) {
        var f = i / steps;
        pushPoint(
          prev.x + dx * f,
          prev.y + dy * f,
          t - (1 - f) * 0.03,
          radius
        );
      }
      last = { x: x, y: y, time: t };
      schedule();
    }

    function isTouchPointer(e) {
      return e.pointerType === 'touch' || e.pointerType === 'pen';
    }

    /* Everything the tear needs from a pointer is a target: the physics loop
       turns the target into smooth, spaced samples. */
    function onPointerMove(e) {
      if (reduced || fixedTime !== null) return;
      /* Touch only exists while the finger is down: a second finger and any
         move that is not part of the active stroke are ignored. Mouse and pen
         keep their hover trail. */
      if (isTouchPointer(e) && e.pointerId !== activePointer) return;
      var p = pointerLocal(e);
      if (!p.inside) {
        if (pointerInside) leave();
        return;
      }
      /* Coalesced events are the samples the browser already took; the newest
         one is where the hand is, and the spring smooths the rest. */
      pointerTouch = isTouchPointer(e);
      if (!pointerInside) {
        /* First sample inside: open the tear under the cursor immediately,
           then let the weighted head take over. */
        pointerInside = true;
        last = null;
        brush.x = p.x; brush.y = p.y;
        brush.vx = 0; brush.vy = 0;
        brushSpeed = 0;
        brushLag = 0;
        target.x = p.x; target.y = p.y;
        brush.live = false;
        splat(p.x, p.y, { radius: baseR * 0.9 });
      } else {
        target.x = p.x;
        target.y = p.y;
        brush.live = true;
        schedule();
      }
      hideHint();
    }

    function leave() {
      pointerInside = false;
      last = null;
      if (brush.live || hasLiveTrail()) schedule();
    }

    /* A tap on a link or button is a navigation, not a smear: let the control
       win so the effect never eats a phone tap. Opt out with data-no-tear. */
    function isInteractiveTarget(node) {
      while (node && node !== container) {
        var tag = node.tagName;
        if (tag === 'A' || tag === 'BUTTON' || tag === 'INPUT' ||
          tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'LABEL') {
          return true;
        }
        if (node.hasAttribute && node.hasAttribute('data-no-tear')) return true;
        node = node.parentNode;
      }
      return false;
    }

    function onPointerDown(e) {
      if (reduced || fixedTime !== null) return;
      var p = pointerLocal(e);
      if (!p.inside) return;
      var touch = isTouchPointer(e);
      if (touch && activePointer !== null) return;       // ignore extra fingers
      /* A real control wins the press; hover moves still tear under it. */
      if (isInteractiveTarget(e.target)) return;
      pointerTouch = touch;
      if (touch) activePointer = e.pointerId;
      pressing = true;
      pointerInside = true;
      /* fresh contact: put the head on the press point, then glide from it */
      last = null;
      brush.x = p.x; brush.y = p.y;
      brush.vx = 0; brush.vy = 0;
      brushSpeed = 0;
      brushLag = 0;
      target.x = p.x; target.y = p.y;
      brush.live = false;
      splat(p.x, p.y, { radius: baseR * (touch ? 1.15 : 0.9) });
      hideHint();
    }

    function endStroke(e) {
      if (fixedTime !== null) return;
      if (isTouchPointer(e) && e.pointerId !== activePointer) return;
      if (!pressing) return;            // the press belonged to a control
      pressing = false;
      /* close on the exact release point: touch move events can trail a frame
         behind the finger */
      var p = pointerLocal(e);
      if (p.inside) {
        target.x = p.x; target.y = p.y;
        splat(p.x, p.y, { radius: baseR * 0.85 });
        brush.x = p.x; brush.y = p.y;
        brush.vx = 0; brush.vy = 0;
        brushSpeed = 0;
        brushLag = 0;
      }
      brush.live = false;
      last = null;
      if (isTouchPointer(e)) {
        pointerInside = false;
        activePointer = null;
      }
      if (!p.inside) pointerInside = false;
    }

    function onPointerCancel(e) {
      if (isTouchPointer(e) && e.pointerId !== activePointer) return;
      /* the browser took the gesture for scrolling: drop the stroke, let the
         tear already opened heal */
      if (isTouchPointer(e)) activePointer = null;
      pressing = false;
      pointerInside = false;
      brush.live = false;
      last = null;
    }

    var pointerBound = false;
    function bindPointer() {
      if (pointerBound || !o.interactive || reduced) return;
      pointerBound = true;
      /* On window, not on the panel: the masthead, the rail and anything else
         that floats over the hero would otherwise eat the pointer. */
      global.addEventListener('pointermove', onPointerMove, { passive: true });
      global.addEventListener('pointerdown', onPointerDown, { passive: true });
      global.addEventListener('pointerup', endStroke, { passive: true });
      global.addEventListener('pointercancel', onPointerCancel, { passive: true });
    }

    function hideHint() {
      if (hint === null) hint = global.document.getElementById('ripHint') || false;
      if (hint) hint.classList.add('is-gone');
    }

    /* ---- resize / visibility ------------------------------------------- */

    var ro = null;
    function onResize() {
      if (resize()) {
        if (ready) draw(true);
        if (hasLiveTrail()) schedule();
      }
    }
    function onScroll() {
      rectDirty = true;
    }
    if (global.ResizeObserver) {
      ro = new ResizeObserver(onResize);
      ro.observe(container);
    }
    global.addEventListener('resize', onResize);
    /* The hero moves with the page: a scroll changes the cached hit-test rect. */
    global.addEventListener('scroll', onScroll, { passive: true });

    /* A full-screen shader scrolled out of view should cost nothing: stop the
       loop while the panel is off screen and redraw when it comes back. */
    var io = null;
    if (global.IntersectionObserver) {
      io = new IntersectionObserver(function (entries) {
        visible = entries[0].isIntersecting;
        if (!visible) {
          snooze();
        } else if (ready) {
          prune();
          draw(true);
          if (hasLiveTrail()) schedule();
        }
      }, { rootMargin: '120px' });
      io.observe(container);
    }

    function onVisibility() {
      if (global.document.hidden) {
        snooze();
      } else if (ready) {
        prune();
        draw(true);
        if (hasLiveTrail()) schedule();
      }
    }
    global.document.addEventListener('visibilitychange', onVisibility);

    function onContextLost(e) {
      e.preventDefault();
      ready = false;
    }

    canvas.addEventListener('webglcontextlost', onContextLost, false);

    /* ---- public API ----------------------------------------------------- */

    var api = {
      canvas: canvas,
      isReady: function () { return ready; },

      snooze: function () { snooze(); },

      wake: function () {
        if (hasLiveTrail()) schedule();
      },

      setOptions: function (next) {
        if (!next) return;
        useDrawProgram();
        if (next.size !== undefined) { o.size = next.size; recalcBaseR(); }
        if (next.life !== undefined) o.life = next.life;
        if (next.paper !== undefined) {
          o.paper = next.paper;
          if (U.uPaperW) gl.uniform1f(U.uPaperW, o.paper);
        }
        if (next.underPos !== undefined) { o.underPos = next.underPos; updateRects(); }
        if (next.paperColor !== undefined) {
          var c = hexToRgb(next.paperColor);
          if (U.uPaperCol) gl.uniform3f(U.uPaperCol, c[0], c[1], c[2]);
        }
        if (next.adaptive !== undefined) o.adaptive = !!next.adaptive;
        if (next.minScale !== undefined) {
          o.minScale = Math.max(0.25, Math.min(1, next.minScale));
        }
        if (next.weight !== undefined) {
          var w = Number(next.weight);
          o.weight = isFinite(w) ? Math.max(0, Math.min(1, w)) : 1;
        }
        /* pin the raster scale (tests, demos, screenshots) */
        if (next.scale !== undefined && ready) {
          var target = Math.max(0.25, Math.min(1, next.scale));
          if (Math.abs(target - renderScale) >= 0.02) {
            renderScale = target;
            applySize();
            prevDirty = null;
          }
        }
        if (ready) draw(true);
      },

      getMetrics: function () {
        return { width: cw, height: ch, radius: baseR, dpr: dpr, scale: renderScale };
      },

      /* Everything the touch tests assert on. */
      getState: function () {
        return {
          ready: ready,
          coarse: coarse,
          visible: visible,
          width: cw,
          height: ch,
          dpr: dpr,
          scale: renderScale,
          radius: baseR,
          size: o.size,
          maxDpr: o.maxDpr,
          maxPoints: pointCap,
          points: fixedTime !== null ? stillPts.length : count,
          running: running,
          weight: o.weight,
          pointerInside: pointerInside,
          brushLive: brush.live,
          drawLag: brushLag,
          lag: pointerInside
            ? Math.sqrt((target.x - brush.x) * (target.x - brush.x) +
              (target.y - brush.y) * (target.y - brush.y))
            : 0,
          activePointer: activePointer,
          touchAction: o.touchAction || null
        };
      },

      /* Add one pointer sample at CSS-pixel coordinates (used by demos). */
      splat: function (x, y, meta) { splat(x, y, meta); hideHint(); },

      /* Render a frozen, deterministic tear — used for stills and screenshots.
         `list` is [{ x, y, age, radius }] in CSS px; ages are seconds. */
      renderStill: function (list) {
        if (running) { global.cancelAnimationFrame(rafId); running = false; }
        fixedTime = 0;
        stillPts = (list || []).map(function (p) {
          return { x: p.x, y: p.y, age: p.age || 0, radius: p.radius || baseR };
        });
        draw(true);
      },

      /* Back to the live pointer trail. */
      resume: function () {
        fixedTime = null;
        count = 0; head = 0;
        stillPts = [];
        last = null;
        pointerInside = false;
        pressing = false;
        brush.live = false;
        brush.vx = 0; brush.vy = 0;
        brushSpeed = 0;
        brushLag = 0;
        prevDirty = null;
        if (ready) draw(true);
      },

      destroy: function () {
        destroyed = true;
        if (running) { global.cancelAnimationFrame(rafId); running = false; }
        if (ro) ro.disconnect();
        global.removeEventListener('resize', onResize);
        global.removeEventListener('scroll', onScroll);
        global.document.removeEventListener('visibilitychange', onVisibility);
        global.removeEventListener('pointermove', onPointerMove);
        global.removeEventListener('pointerdown', onPointerDown);
        global.removeEventListener('pointerup', endStroke);
        global.removeEventListener('pointercancel', onPointerCancel);
        if (io) io.disconnect();
        canvas.removeEventListener('webglcontextlost', onContextLost);
        if (gl) {
          if (underTex) gl.deleteTexture(underTex);
          gl.deleteTexture(noiseTex);
          gl.deleteTexture(warpTex);
          gl.deleteFramebuffer(fbo);
          gl.deleteBuffer(quad);
          gl.deleteProgram(drawProgram);
          if (bakeProgram) gl.deleteProgram(bakeProgram);
          var lose = gl.getExtension('WEBGL_lose_context');
          if (lose) lose.loseContext();
        }
        if (canvas.parentNode) canvas.parentNode.removeChild(canvas);
      }
    };

    if (motionQuery) {
      var onMotionChange = function () {
        reduced = motionQuery.matches;
        if (reduced) api.snooze();
        else bindPointer();
      };
      if (motionQuery.addEventListener) motionQuery.addEventListener('change', onMotionChange);
      else if (motionQuery.addListener) motionQuery.addListener(onMotionChange);
    }

    bindPointer();
    resize(true);
    draw(true);

    return api;
  }

  global.TornPaper = { create: create, MAX_POINTS: MAX_POINTS };
})(window);
