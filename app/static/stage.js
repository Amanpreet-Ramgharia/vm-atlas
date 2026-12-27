'use strict';
// The 3D stage: each VM is a circuit board, each service a chip whose area is the memory it uses.
// Drawn on a plain canvas with an orthographic camera, so no library and no outside code is needed.
const Stage = (() => {
  const W = 10, D = 6.4, T = .26, H = .5, EDGE = .32, FRONT = .95;   // board size, thickness, chip height, margins
  const COLORS = { app: '#3987e5', net: '#d95926', dns: '#199e70', data: '#c98500', sys: '#7f93ac' };
  const canvas = document.createElement('canvas'), g = canvas.getContext('2d');
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  const tip = document.createElement('div');
  tip.className = 'tip'; tip.hidden = true;
  let boards = [], target = 0, p = 0, tiltX = 0, tiltY = 0, wantX = 0, wantY = 0, born = 0, frame = 0, hover = null, w = 0, h = 0, solo = false, onpick = null, onframe = null;

  const mix = (a, b, t) => a + (b - a) * t;
  const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
  const smooth = t => t * t * (3 - 2 * t);
  const shade = (hex, k) => 'rgb(' + [1, 3, 5].map(i => Math.round(clamp(parseInt(hex.slice(i, i + 2), 16) * k, 0, 255))).join(',') + ')';

  // Split a rectangle between items so that area matches value.
  function treemap(items, x, z, a, d) {
    if (!items.length) return [];
    if (items.length === 1) return [{ ...items[0], x, z, a, d }];
    const total = items.reduce((s, i) => s + i.value, 0);
    let half = 0, n = 0;
    while (n < items.length - 1 && (n === 0 || half + items[n].value / 2 < total / 2)) half += items[n++].value;
    const f = half / total;
    return a > d
      ? [...treemap(items.slice(0, n), x, z, a * f, d), ...treemap(items.slice(n), x + a * f, z, a * (1 - f), d)]
      : [...treemap(items.slice(0, n), x, z, a, d * f), ...treemap(items.slice(n), x, z + d * f, a, d * (1 - f))];
  }

  function set(list) {  // [{id, health, received, used, total, free, parts:[{name, value, kind, label}]}]
    boards = list.map(v => {
      const old = boards.find(b => b.id === v.id), width = (W - 2 * EDGE) * clamp(v.used / v.total || 0);
      return { ...v, pulse: old && v.received !== old.received ? performance.now() : old ? old.pulse : 0, usedW: width,
        chips: treemap([...v.parts].sort((a, b) => b.value - a.value), EDGE, EDGE, width, D - EDGE - FRONT) };
    });
    wake();
  }

  // Where board j sits when the story is at step k (0 = the closed stack, 1..n = one board forward).
  function pose(j, k) {
    if (solo) return { y: 0, alpha: j === k - 1 ? 1 : 0 };
    return k === 0 ? { y: ((boards.length - 1) / 2 - j) * 2.15, alpha: 1 } : { y: (k - 1 - j) * 8.5, alpha: j === k - 1 ? 1 : j < k - 1 ? 0 : .16 };
  }

  function draw(now) {
    const dpr = Math.min(devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, canvas.width, canvas.height);
    if (!boards.length || !w) return;
    const k = Math.floor(p), t = smooth(clamp((p - k - .15) / .7)), open = solo ? 1 : clamp(k === 0 ? t : 1);
    const yaw = (43 + 11 * Math.cos(Math.PI * (k + t)) * (solo ? 0 : 1) + tiltX * 7) * Math.PI / 180;
    const pitch = (mix(27, 50, open) + tiltY * 5) * Math.PI / 180;
    const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
    const wide = W * cy + D * sy, tall = (W * sy + D * cy) * sp;
    const shut = Math.min(w * .9 / wide, h * .86 / (tall + (boards.length - 1) * 2.15 * cp)), lone = Math.min(w * .94 / wide, h * .84 / (tall + 1));
    const S = mix(shut, lone, open);
    const at = (x, y, z) => { x -= W / 2; z -= D / 2; return [w / 2 + (x * cy - z * sy) * S, h / 2 - y * cp * S + (x * sy + z * cy) * sp * S]; };
    const face = (pts, fill, line) => {
      g.beginPath(); pts.forEach((q, i) => i ? g.lineTo(q[0], q[1]) : g.moveTo(q[0], q[1])); g.closePath();
      g.fillStyle = fill; g.fill();
      if (line) { g.strokeStyle = line; g.lineWidth = 1; g.stroke(); }
    };
    const top = (x, z, a, d, y) => [at(x, y, z), at(x + a, y, z), at(x + a, y, z + d), at(x, y, z + d)];
    const sides = (x, z, a, d, y0, y1, c) => {
      face([at(x, y1, z + d), at(x + a, y1, z + d), at(x + a, y0, z + d), at(x, y0, z + d)], shade(c, .68));
      face([at(x + a, y1, z), at(x + a, y1, z + d), at(x + a, y0, z + d), at(x + a, y0, z)], shade(c, .48));
    };
    // Text lying on a board, sheared by the same camera.
    const print = (text, x, y, z, height, fill, align = 'left', weight = 600, up = false) => {
      const [ox, oy] = at(x, y, z), f = S * height / 100;
      if (up) g.setTransform(dpr * sy * f, -dpr * cy * sp * f, dpr * cy * f, dpr * sy * sp * f, dpr * ox, dpr * oy);
      else g.setTransform(dpr * cy * f, dpr * sy * sp * f, -dpr * sy * f, dpr * cy * sp * f, dpr * ox, dpr * oy);
      g.font = `${weight} 100px "Avenir Next","Segoe UI",system-ui,sans-serif`; g.textAlign = align; g.textBaseline = 'alphabetic'; g.fillStyle = fill;
      g.fillText(text, 0, 0);
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    const measure = (text, height) => { g.font = '600 100px "Avenir Next","Segoe UI",system-ui,sans-serif'; return g.measureText(text).width * height / 100; };
    g.setTransform(dpr, 0, 0, dpr, 0, 0);

    for (let j = boards.length - 1; j >= 0; j--) {  // lowest board first: the ones above cover it
      const b = boards[j], A = pose(j, k), B = pose(j, Math.min(k + 1, boards.length)), late = (boards.length - 1 - j) * 110;
      const rise = still.matches ? 1 : 1 - Math.pow(1 - clamp((now - born - late) / 750), 3);
      const y = mix(A.y, B.y, t) + (1 - rise) * 5, alpha = mix(A.alpha, B.alpha, t) * rise;
      b.top = null;
      if (alpha < .02 || at(0, y, D / 2)[1] - h > 6 * S || at(W, y + 1, D / 2)[1] < -6 * S) continue;
      g.globalAlpha = alpha;
      sides(0, 0, W, D, y - T, y, '#2d5486');
      face(top(0, 0, W, D, y), '#1c3a62', 'rgba(160,196,240,.35)');
      // Free memory: the empty part of the board, with its sockets.
      const fx = EDGE + b.usedW, fw = W - EDGE - fx, fd = D - EDGE - FRONT;
      if (fw > .3) {
        g.beginPath();
        for (let x = fx + .3; x < fx + fw; x += .5) for (let z = EDGE + .25; z < EDGE + fd; z += .5) { const q = at(x, y, z); g.moveTo(q[0] + 1.1, q[1]); g.arc(q[0], q[1], Math.max(.7, S * .025), 0, 7); }
        g.fillStyle = 'rgba(150,186,230,.4)'; g.fill();
      }
      const gap = .06, chips = b.chips.map((c, i) => {
        const drop = still.matches ? 1 : 1 - Math.pow(1 - clamp((now - born - late - 350 - i * 60) / 520), 3);
        return { c, x: c.x + gap, z: c.z + gap, a: Math.max(.05, c.a - 2 * gap), d: Math.max(.05, c.d - 2 * gap), y: y + (1 - drop) * 2.2, on: drop > .02 };
      }).filter(c => c.on);
      for (const q of chips) sides(q.x, q.z, q.a, q.d, q.y, q.y + H, COLORS[q.c.kind]);
      b.hits = chips.map(q => {
        const lit = hover && hover.b === b && hover.c === q.c, pts = top(q.x, q.z, q.a, q.d, q.y + H);
        face(pts, shade(COLORS[q.c.kind], lit ? 1.25 : 1), lit ? '#fff' : 'rgba(255,255,255,.28)');
        // A name, along the chip or up it, only where it fits and can be read.
        for (const size of [.42, .34, .27]) {
          if (size * S < 8) break;
          const long = measure(q.c.name, size) + .26;
          if (long < q.a && size * 1.6 < q.d) { print(q.c.name, q.x + .13, q.y + H, q.z + size * 1.15, size, '#fff'); break; }
          if (long < q.d && size * 1.6 < q.a && (j === 0 || open > .4)) {  // in the closed stack the board above would cut it off
            print(q.c.name, q.x + size * 1.15, q.y + H, q.z + q.d - .13, size, '#fff', 'left', 600, true); break; }
        }
        return { c: q.c, pts };
      });
      print(b.id, EDGE, y, D - .32, .46, '#fff', 'left', 700);
      print(b.free, W - 1.05, y, D - .32, .4, '#b9cbe2', 'right', 500);
      // Status light. It pulses when a new report comes in.
      const led = at(W - .55, y, D - .48), lc = { good: '#3ddc84', warn: '#fab219', bad: '#ff6b6b' }[b.health] || '#7f93ac', age = (now - b.pulse) / 1400;
      if (b.pulse && age < 1 && !still.matches) { g.beginPath(); g.arc(led[0], led[1], S * (.16 + age * 1.1), 0, 7); g.strokeStyle = lc; g.lineWidth = 2; g.globalAlpha = alpha * (1 - age); g.stroke(); g.globalAlpha = alpha; }
      g.beginPath(); g.arc(led[0], led[1], Math.max(2, S * .15), 0, 7); g.fillStyle = lc; g.fill();
      b.top = top(0, 0, W, D, y); b.seen = alpha;
    }
    g.globalAlpha = 1;
  }

  function loop(now) {
    frame = 0;
    if (!canvas.isConnected) return;
    const f = still.matches ? 1 : .14;
    const aim = still.matches ? Math.round(target) : target;
    p = Math.abs(aim - p) < .001 ? aim : mix(p, aim, f);
    tiltX = mix(tiltX, still.matches ? 0 : wantX, .1); tiltY = mix(tiltY, still.matches ? 0 : wantY, .1);
    draw(now);
    const moving = p !== aim || Math.abs(tiltX - wantX) + Math.abs(tiltY - wantY) > .004 && !still.matches || now - born < 2200 || boards.some(b => now - b.pulse < 1400);
    if (moving) wake();
  }
  const wake = () => { if (!frame) frame = requestAnimationFrame(loop); };  // rests when nothing moves

  const inside = (pts, x, y) => { let c = false; for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) { const [a, b] = pts[i], [d, e] = pts[j]; if ((b > y) !== (e > y) && x < (d - a) * (y - b) / (e - b) + a) c = !c; } return c; };
  function find(e) {
    const r = canvas.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    for (const b of boards) {  // highest board first
      if (!b.top || b.seen < .5) continue;
      const hit = b.hits.find(q => inside(q.pts, x, y));
      if (hit) return { b, c: hit.c, x, y };
      if (inside(b.top, x, y)) return { b, c: null, x, y };
    }
    return null;
  }
  canvas.addEventListener('pointermove', e => {
    const r = canvas.getBoundingClientRect();
    if (e.pointerType === 'mouse') { wantX = clamp((e.clientX - r.left) / r.width * 2 - 1, -1, 1); wantY = clamp((e.clientY - r.top) / r.height * 2 - 1, -1, 1); }
    hover = find(e);
    canvas.style.cursor = hover && onpick ? 'pointer' : '';
    tip.hidden = !(hover && hover.c);
    if (!tip.hidden) {
      const name = document.createElement('b'); name.textContent = hover.c.name;
      tip.replaceChildren(name, hover.c.label);
      tip.style.left = clamp(hover.x, 90, w - 90) + 'px'; tip.style.top = Math.max(60, hover.y) + 'px';
    }
    wake();
  });
  canvas.addEventListener('pointerleave', () => { hover = null; tip.hidden = true; wantX = wantY = 0; wake(); });
  canvas.addEventListener('click', e => { const f = find(e); if (f && onpick) onpick(f.b.id); });
  canvas.setAttribute('role', 'img');
  new ResizeObserver(() => { const r = canvas.getBoundingClientRect(); w = r.width; h = r.height; draw(performance.now()); wake(); }).observe(canvas);
  still.addEventListener('change', wake);

  return {
    canvas, tip, COLORS, set,
    go(x) { if (x !== target) { target = x; wake(); } },
    // solo: only one board, for a VM's own page
    mode(one, step, pick) { onpick = pick; if (one !== solo || !born) { solo = one; p = target = step; born = performance.now(); } else if (one && step !== target) { p = target = step; born = performance.now(); } wake(); },
  };
})();
