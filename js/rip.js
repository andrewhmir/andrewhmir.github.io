/* ==========================================================================
   rip.js — a tornado of torn paper that follows the cursor.

   The front painting is a sheet of paper. As the pointer moves, the sheet is
   torn open along the path: a ragged cream rim (the paper's torn edge) opens
   first, and behind it a second sheet of paper is torn a little deeper, so the
   painting underneath shows through. When the pointer stops or leaves, the
   tear closes from the tail — the top painting comes back.

   Layering, as the shader draws it:
       1. the front painting            (this file's `top` image)
       2. a paper layer                 (procedural cream + fibres, in-shader)
       3. the painting underneath       (this file's `under` image)

   The whole thing is one WebGL fragment shader: a union-of-circles distance
   field built from the pointer samples, warped by two octaves of value noise
   so the tear line never looks like a circle, then shaded as three layers.
   No textures are generated per frame and no canvas 2D readback happens, so it
   holds 60 fps on a laptop.

   Usage
   -----
     var tear = TornPaper.create(containerEl, {
       top:     ['files/painting-hero.avif', // the sheet that gets torn
                 'files/painting-hero.webp',
                 'files/painting-hero.jpg'],
       under:   'files/fisherman.jpg',       // what the tear reveals
       topPos:  [0.5, 0.58],                 // like background-position
       underPos:[0.5, 0.5],
       size:    0.11,                        // tear radius ÷ min(w, h)
       life:    1.15,                        // seconds until a tear fully heals
       paper:   13,                          // paper rim width, CSS px
       zIndex:  -1                           // sit behind the panel's copy
     });

   `top` and `under` take one URL or a list in preference order (AVIF, WebP,
   JPEG): the first one the browser can decode is used, so the hero can reuse
   the exact file its CSS already chose — and cached — instead of shipping the
   painting twice.

   The container must be a stacking context whose background is hidden or
   transparent (see README.md). `tear.destroy()` removes everything.

   Touch: on coarse pointers the tear is sized up, the raster cap and trail
   sample count are lowered, and the container gets `touch-action: pan-y` so a
   vertical swipe still scrolls the page while a horizontal swipe tears. A tap
   opens a hole at the finger; extra fingers and scroll-cancelled strokes are
   ignored. Pass `touchAction: 'none'` on a non-scrolling, full-screen panel.

   No dependencies. WebGL1. Falls back silently: if WebGL or the shader fails,
   `create` returns null and the page keeps whatever fallback art it has.
   ========================================================================== */

(function (global) {
  'use strict';

  var MAX_POINTS = 40;

  var VERT = [
    'attribute vec2 aPos;',
    'varying vec2 vUv;',
    'void main() {',
    '  vUv = aPos * 0.5 + 0.5;',
    '  gl_Position = vec4(aPos, 0.0, 1.0);',
    '}'
  ].join('\n');

  var FRAG = [
    '#ifdef GL_FRAGMENT_PRECISION_HIGH',
    'precision highp float;',
    '#else',
    'precision mediump float;',
    '#endif',
    '',
    'varying vec2 vUv;',
    '',
    'uniform vec2  uRes;       /* canvas size in CSS px */',
    'uniform float uTime;      /* seconds since start */',
    'uniform float uLife;      /* seconds until a tear heals */',
    'uniform float uPaperW;    /* paper rim width, CSS px */',
    'uniform float uSeed;',
    'uniform vec3  uPaperCol;',
    'uniform sampler2D uTop;',
    'uniform sampler2D uBottom;',
    'uniform vec4  uTopRect;   /* cover-fit: x, y, w, h in CSS px */',
    'uniform vec4  uBotRect;',
    'uniform vec4  uPts[' + MAX_POINTS + ']; /* x, y, birth(s), radius */',
    'uniform int   uCount;',
    '',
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
    '}',
    '',
    '/* Union of the pointer samples, each a circle that grows in fast and then',
    '   shrinks away as it ages, so the tear closes from its tail. */',
    'float tearDist(vec2 p) {',
    '  float raw = 4096.0;',
    '  for (int i = 0; i < ' + MAX_POINTS + '; i++) {',
    '    if (i >= uCount) break;',
    '    vec4 pt = uPts[i];',
    '    float age = uTime - pt.z;',
    '    float t = clamp(age / uLife, 0.0, 1.0);',
    '    float grow = smoothstep(0.0, 0.03, age);',
    '    float keep = 1.0 - smoothstep(0.62, 1.0, t);',
    '    float r = pt.w * grow * (0.08 + 0.92 * keep);',
    '    raw = min(raw, length(p - pt.xy) - r);',
    '  }',
    '  return raw;',
    '}',
    '',
    '/* The paper layer: warm stock, mottled, with long fibres running through it. */',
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
    '  vec3 cTop = texture2D(uTop, (p - uTopRect.xy) / uTopRect.zw).rgb;',
    '',
    '  /* Warp the pointer field itself so the whole tear wanders like a hand',
    '     pulled it, instead of tracing the pointer exactly. */',
    '  vec2 warp = vec2(fbm(p * 0.0034 + 2.0), fbm(p * 0.0034 + 9.0)) - 0.5;',
    '  float raw = tearDist(p + warp * 46.0);',
    '  if (raw > 220.0) { gl_FragColor = vec4(cTop, 1.0); return; }',
    '',
    '  vec3 cBot = texture2D(uBottom, (p - uBotRect.xy) / uBotRect.zw).rgb;',
    '',
    '  /* The tear line: the union field, pushed around by three bands of noise.',
    '     Broad for the shape, ridged for the bites, fine for the fibres. */',
    '  float n1 = fbm(p * vec2(0.0060, 0.0100) + uSeed);',
    '  float n2 = fbm(p * vec2(0.0300, 0.0400) + uSeed + 41.0);',
    '  float n3 = fbm(p * vec2(0.1100, 0.1400) + uSeed + 5.0);',
    '  float e1 = raw + (n1 - 0.5) * 36.0 + (n2 - 0.5) * 13.0 + (n3 - 0.5) * 5.0;',
    '',
    '  /* The paper sheet below is torn a little deeper, on its own ragged line. */',
    '  float m1 = fbm(p * vec2(0.0070, 0.0115) + uSeed + 27.0);',
    '  float m2 = fbm(p * vec2(0.0330, 0.0450) + uSeed + 13.0);',
    '  float m3 = fbm(p * vec2(0.1200, 0.1500) + uSeed + 17.0);',
    '  float e2 = raw + uPaperW + (m1 - 0.5) * 26.0 + (m2 - 0.5) * 10.0 + (m3 - 0.5) * 4.0;',
    '',
    '  /* Three edges, three layers: the front painting is mounted on a sheet of',
    '     paper (band A), below it is a second sheet (band B), below that the',
    '     painting. Each torn edge is its own noisy line. */',
    '  float b2 = e1 + 3.2 + (fbm(p * vec2(0.060, 0.080) + uSeed + 55.0) - 0.5) * 7.0;',
    '',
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
    '  vec3 stock = paperTex(p);',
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
    '  vec3 topC = cTop;',
    '  /* a thin peeled-fibre lip on the front sheet, just inside the tear */',
    '  float lip = (1.0 - smoothstep(0.0, 1.6, e1)) * mFront;',
    '  topC = mix(topC, vec3(0.95, 0.92, 0.84), 0.38 * lip);',
    '  topC *= 1.0 - 0.12 * exp(-max(e1, 0.0) / 14.0) * mFront;',
    '',
    '  vec3 botC = cBot;',
    '  /* contact shadow of the paper edge on the painting underneath */',
    '  float shPaper  = exp(-max(-e2, 0.0) / 9.0) * mBot;',
    '  float shFront2 = exp(-max(-e1, 0.0) / 90.0) * mBot;',
    '  botC *= 1.0 - 0.45 * shPaper;',
    '  botC *= 1.0 - 0.12 * shFront2;',
    '',
    '  vec3 col = topC * mFront + paperA * mBandA + paperB * mBandB + botC * mBot;',
    '  gl_FragColor = vec4(col, 1.0);',
    '}'
  ].join('\n');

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
      top: null,
      under: null,
      topPos: [0.5, 0.5],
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
        alpha: false,
        depth: false,
        stencil: false,
        premultipliedAlpha: false,
        preserveDrawingBuffer: false,
        powerPreference: 'high-performance'
      }) || canvas.getContext('experimental-webgl', {
        antialias: false, alpha: false, depth: false, stencil: false
      });
    } catch (err) { gl = null; }

    if (!gl) {
      canvas.parentNode && canvas.parentNode.removeChild(canvas);
      if (o.onError) o.onError('WebGL unavailable');
      return null;
    }

    var program;
    try {
      program = link(gl, VERT, FRAG);
    } catch (err) {
      canvas.parentNode && canvas.parentNode.removeChild(canvas);
      if (o.onError) o.onError(err);
      return null;
    }

    gl.useProgram(program);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);

    var buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
      -1, -1, 1, -1, -1, 1, 1, 1
    ]), gl.STATIC_DRAW);
    var aPos = gl.getAttribLocation(program, 'aPos');
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

    var U = {};
    ['uRes', 'uTime', 'uLife', 'uPaperW', 'uSeed', 'uPaperCol',
      'uTop', 'uBottom', 'uTopRect', 'uBotRect', 'uPts', 'uCount'
    ].forEach(function (name) {
      U[name] = gl.getUniformLocation(program, name);
    });
    if (U.uPts === null) U.uPts = gl.getUniformLocation(program, 'uPts[0]');

    /* ---- options → uniforms -------------------------------------------- */

    var paperRgb = hexToRgb(o.paperColor);
    gl.uniform3f(U.uPaperCol, paperRgb[0], paperRgb[1], paperRgb[2]);
    gl.uniform1f(U.uSeed, o.seed * 1.7);
    gl.uniform1f(U.uLife, o.life);
    gl.uniform1f(U.uPaperW, o.paper);
    gl.uniform1i(U.uTop, 0);
    gl.uniform1i(U.uBottom, 1);
    gl.uniform1i(U.uCount, 0);

    /* ---- state ---------------------------------------------------------- */

    var ptsBuf = new Float32Array(MAX_POINTS * 4);
    var points = [];            // live: { x, y, t (birth s), r }
    var stillPts = null;        // set by renderStill()
    var fixedTime = null;       // set by renderStill(); null = wall clock
    var t0 = (global.performance && global.performance.now)
      ? global.performance.now() : Date.now();
    var cw = 0, ch = 0, dpr = 1, baseR = 90;
    var topImg = null, underImg = null;
    var topTex = null, underTex = null;
    var ready = false, destroyed = false;
    var rafId = 0, running = false;
    var last = null;            // last live pointer sample
    var lastEvent = null;
    var activePointer = null;   // pointerId of the finger that owns the stroke
    var visible = true;         // IntersectionObserver state

    function now() {
      return (global.performance && global.performance.now)
        ? global.performance.now() : Date.now();
    }

    function clock() {
      return fixedTime !== null ? fixedTime : (now() - t0) / 1000;
    }

    /* ---- size and cover rectangles ------------------------------------- */

    function dprCap() {
      var d = Math.min(global.devicePixelRatio || 1, o.maxDpr);
      /* keep the raster under a sane pixel budget on 4K / HiDPI screens */
      if (cw * ch * d * d > o.maxPixels) {
        d = Math.max(1, Math.sqrt(o.maxPixels / (cw * ch)));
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
      if (!topImg || !underImg) return;
      var r = coverRect(topImg, o.topPos);
      gl.uniform4f(U.uTopRect, r[0], r[1], r[2], r[3]);
      r = coverRect(underImg, o.underPos);
      gl.uniform4f(U.uBotRect, r[0], r[1], r[2], r[3]);
    }

    function recalcBaseR() {
      var scale = coarse ? (o.touchScale || 1) : 1;
      baseR = Math.max(coarse ? 52 : 40,
        Math.min(160, Math.min(cw, ch) * o.size * scale));
    }

    function resize(force) {
      var rect = container.getBoundingClientRect();
      var w = Math.max(1, Math.round(rect.width));
      var h = Math.max(1, Math.round(rect.height));
      var d = dprCap();
      var changed = force || cw !== w || ch !== h || dpr !== d ||
        canvas.width !== Math.round(w * d) ||
        canvas.height !== Math.round(h * d);
      cw = w; ch = h; dpr = d;
      recalcBaseR();
      if (!changed) return false;
      canvas.width = Math.round(w * d);
      canvas.height = Math.round(h * d);
      gl.viewport(0, 0, canvas.width, canvas.height);
      updateRects();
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

    var pendingImages = 2;

    function imageDone() {
      pendingImages--;
      if (pendingImages > 0) return;
      if (!topImg || !underImg) {
        if (o.onError) o.onError('could not load the paintings');
        return;
      }
      topTex = makeTexture(gl.TEXTURE0);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, topImg);

      underTex = makeTexture(gl.TEXTURE1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, underImg);

      ready = true;
      canvas.style.visibility = 'visible';
      updateRects();
      draw();
      if (o.onReady) o.onReady(api);
    }

    /* `source` is one URL or a list in preference order. The first candidate the
       browser can decode wins; a failed decode falls through to the next, which
       is the same AVIF -> WebP -> JPEG order css/styles.css already uses. */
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

    pickImage(o.top, function (img) { topImg = img; imageDone(); });
    pickImage(o.under, function (img) { underImg = img; imageDone(); });

    /* ---- drawing -------------------------------------------------------- */

    function buildUniforms() {
      var list = points;
      var n = Math.min(list.length, pointCap);
      var start = list.length - n;
      for (var i = 0; i < n; i++) {
        var pt = list[start + i];
        var k = i * 4;
        ptsBuf[k] = pt.x;
        ptsBuf[k + 1] = pt.y;
        ptsBuf[k + 2] = pt.t;
        ptsBuf[k + 3] = pt.r;
      }
      gl.uniform4fv(U.uPts, ptsBuf);
      gl.uniform1i(U.uCount, n);
    }

    function draw() {
      if (!ready || destroyed) return;
      gl.uniform2f(U.uRes, cw, ch);
      gl.uniform1f(U.uTime, clock());
      buildUniforms();
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    function hasLiveTrail() {
      if (fixedTime !== null) return false;
      if (!points.length) return false;
      var t = clock();
      return (t - points[points.length - 1].t) < o.life;
    }

    function prune() {
      if (fixedTime !== null) return;
      var t = clock();
      while (points.length && (t - points[0].t) > o.life) points.shift();
      if (points.length > pointCap) points.splice(0, points.length - pointCap);
    }

    function snooze() {
      if (running) { global.cancelAnimationFrame(rafId); running = false; }
    }

    function schedule() {
      if (running || destroyed || !visible) return;
      running = true;
      rafId = global.requestAnimationFrame(tick);
    }

    function tick() {
      running = false;
      if (destroyed || !visible) return;
      if (!ready) return;
      prune();
      draw();
      if (hasLiveTrail()) schedule();
    }

    /* ---- pointer -------------------------------------------------------- */

    function localPoint(e, rect) {
      rect = rect || canvas.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    }

    function splat(x, y, meta) {
      meta = meta || {};
      var t = clock();
      var radius = meta.radius || baseR;
      if (meta.age !== undefined) {
        points.push({ x: x, y: y, t: t - meta.age, r: radius });
        if (points.length > pointCap) points.shift();
        if (fixedTime !== null) { draw(); }
        return;
      }
      var prev = last;
      if (!prev) {
        points.push({ x: x, y: y, t: t, r: radius });
        last = { x: x, y: y, time: t };
        schedule();
        return;
      }
      var dx = x - prev.x, dy = y - prev.y;
      var dist = Math.sqrt(dx * dx + dy * dy);
      var spacing = Math.max(16, baseR * 0.30);
      if (dist < 3) { last.x = x; last.y = y; return; }
      var steps = Math.max(1, Math.round(dist / spacing));
      for (var i = 1; i <= steps; i++) {
        var f = i / steps;
        points.push({
          x: prev.x + dx * f,
          y: prev.y + dy * f,
          t: t - (1 - f) * 0.03,
          r: radius
        });
      }
      if (points.length > pointCap) points.splice(0, points.length - pointCap);
      last = { x: x, y: y, time: t };
      schedule();
    }

    function isTouchPointer(e) {
      return e.pointerType === 'touch' || e.pointerType === 'pen';
    }

    /* One pointer sample; a fast flick widens the tear a little. */
    function samplePointer(e, rect) {
      var p = localPoint(e, rect);
      var t = clock();
      var speed = 0;
      if (lastEvent) {
        var dt = Math.max(0.001, t - lastEvent.time);
        var dx = p.x - lastEvent.x, dy = p.y - lastEvent.y;
        speed = Math.sqrt(dx * dx + dy * dy) / dt;
      }
      lastEvent = { x: p.x, y: p.y, time: t };
      var radius = baseR * (0.82 + 0.30 * Math.min(speed / 2200, 1));
      splat(p.x, p.y, { radius: radius });
    }

    function onPointerMove(e) {
      if (reduced) return;
      /* Touch only exists while the finger is down: a second finger and any
         move that is not part of the active stroke are ignored. Mouse and pen
         keep their hover trail. */
      if (isTouchPointer(e) && e.pointerId !== activePointer) return;
      /* Coalesced events keep a 120 Hz screen smooth and cost nothing on a
         60 Hz one (they are just the samples the browser already took). */
      var batch = e.getCoalescedEvents ? e.getCoalescedEvents() : null;
      if (!batch || !batch.length) batch = [e];
      /* one layout read per event, then reuse it for every coalesced sample */
      var rect = canvas.getBoundingClientRect();
      for (var i = 0; i < batch.length; i++) samplePointer(batch[i], rect);
      hideHint();
    }

    /* A tap on a link or button is a navigation, not a smear: let the control
       win so the effect never eats a phone tap. Opt out with data-no-tear. */
    function isInteractiveTarget(node) {
      while (node && node !== container) {
        var tag = node.tagName;
        if (tag === 'A' || tag === 'BUTTON' || tag === 'INPUT' ||
          tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'LABEL' ||
          node.hasAttribute('data-no-tear')) {
          return true;
        }
        node = node.parentNode;
      }
      return false;
    }

    function onPointerDown(e) {
      if (reduced) return;
      if (isInteractiveTarget(e.target)) return;
      if (isTouchPointer(e)) {
        if (activePointer !== null) return;       // ignore extra fingers
        activePointer = e.pointerId;
      }
      var p = localPoint(e);
      var radius = baseR * (e.pointerType === 'touch' ? 1.15 : 0.9);
      /* start a fresh stroke so a tap opens a hole instead of being swallowed
         by the distance check against the previous sample */
      last = null;
      lastEvent = { x: p.x, y: p.y, time: clock() };
      splat(p.x, p.y, { radius: radius });
      hideHint();
    }

    function endStroke(e) {
      if (isTouchPointer(e) && e.pointerId !== activePointer) return;
      /* close on the exact release point: touch move events can trail a frame
         behind the finger */
      if (last) {
        var p = localPoint(e);
        splat(p.x, p.y, { radius: baseR * 0.85 });
      }
      if (isTouchPointer(e)) activePointer = null;
      last = null;
      lastEvent = null;
    }

    function onPointerCancel(e) {
      if (isTouchPointer(e) && e.pointerId !== activePointer) return;
      /* the browser took the gesture for scrolling: drop the stroke, let the
         tear already opened heal */
      if (isTouchPointer(e)) activePointer = null;
      last = null;
      lastEvent = null;
    }

    function onPointerLeave() {
      last = null;
      lastEvent = null;
    }

    var pointerBound = false;
    function bindPointer() {
      if (pointerBound || !o.interactive || reduced) return;
      pointerBound = true;
      container.addEventListener('pointermove', onPointerMove, { passive: true });
      container.addEventListener('pointerdown', onPointerDown, { passive: true });
      container.addEventListener('pointerup', endStroke, { passive: true });
      container.addEventListener('pointerleave', onPointerLeave, { passive: true });
      container.addEventListener('pointercancel', onPointerCancel, { passive: true });
    }

    function hideHint() {
      var hint = document.getElementById('ripHint');
      if (hint) hint.classList.add('is-gone');
    }

    /* ---- resize / visibility ------------------------------------------- */

    var ro = null;
    function onResize() {
      if (resize()) {
        if (ready) draw();
        if (hasLiveTrail()) schedule();
      }
    }
    if (global.ResizeObserver) {
      ro = new ResizeObserver(onResize);
      ro.observe(container);
    }
    global.addEventListener('resize', onResize);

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
          draw();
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
        draw();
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
        if (next.size !== undefined) { o.size = next.size; resize(true); }
        if (next.life !== undefined) { o.life = next.life; gl.uniform1f(U.uLife, o.life); }
        if (next.paper !== undefined) { o.paper = next.paper; gl.uniform1f(U.uPaperW, o.paper); }
        if (next.topPos !== undefined) { o.topPos = next.topPos; updateRects(); }
        if (next.underPos !== undefined) { o.underPos = next.underPos; updateRects(); }
        if (next.paperColor !== undefined) {
          var c = hexToRgb(next.paperColor);
          gl.uniform3f(U.uPaperCol, c[0], c[1], c[2]);
        }
        if (ready) draw();
      },

      getMetrics: function () {
        return { width: cw, height: ch, radius: baseR, dpr: dpr };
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
          radius: baseR,
          size: o.size,
          maxDpr: o.maxDpr,
          maxPoints: pointCap,
          points: points.length,
          running: running,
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
        points = (list || []).map(function (p) {
          return { x: p.x, y: p.y, t: -(p.age || 0), r: p.radius || baseR };
        });
        draw();
      },

      /* Back to the live pointer trail. */
      resume: function () {
        fixedTime = null;
        points = [];
        last = null;
        lastEvent = null;
        draw();
      },

      destroy: function () {
        destroyed = true;
        if (running) { global.cancelAnimationFrame(rafId); running = false; }
        if (ro) ro.disconnect();
        global.removeEventListener('resize', onResize);
        global.document.removeEventListener('visibilitychange', onVisibility);
        container.removeEventListener('pointermove', onPointerMove);
        container.removeEventListener('pointerdown', onPointerDown);
        container.removeEventListener('pointerup', endStroke);
        container.removeEventListener('pointerleave', onPointerLeave);
        container.removeEventListener('pointercancel', onPointerCancel);
        if (io) io.disconnect();
        canvas.removeEventListener('webglcontextlost', onContextLost);
        if (gl) {
          if (topTex) gl.deleteTexture(topTex);
          if (underTex) gl.deleteTexture(underTex);
          gl.deleteBuffer(buffer);
          gl.deleteProgram(program);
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
    resize();
    draw();

    return api;
  }

  global.TornPaper = { create: create, MAX_POINTS: MAX_POINTS };
})(window);
