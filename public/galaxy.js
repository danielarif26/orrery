// Memory Galaxy — the vault as a 3D star map.
// Every note a star · every link a constellation line · recent notes burn
// brightest and whitest. Drag to orbit, scroll to zoom, click a star to open
// the note, double-click to pause the slow auto-flight.
(function () {
  const canvas = document.getElementById("galaxy");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");

  const state = {
    nodes: [], links: [],
    yaw: 0.4, pitch: 0.18, dist: 900,
    autoFlight: true,
    dragging: false, lastX: 0, lastY: 0, moved: 0,
    hover: null,
    raf: 0, simTicks: 0,
    W: 0, H: 0, dpr: 1,
    t: 0,
    stats: { stars: 0, links: 0 },
    source: "all", // all | vault | os
  };
  window.__galaxy = state;

  // ---- star sprites (pre-rendered radial glows, bucketed by hue) ----------
  function makeSprite(r, core, halo) {
    const s = document.createElement("canvas");
    const size = r * 8;
    s.width = s.height = size;
    const g = s.getContext("2d");
    const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    grad.addColorStop(0, core);
    grad.addColorStop(0.25, halo);
    grad.addColorStop(1, "rgba(0,0,0,0)");
    g.fillStyle = grad;
    g.fillRect(0, 0, size, size);
    return s;
  }
  // recency buckets: 0 = ancient (dim violet) … 4 = this week (blazing white)
  const SPRITES = [
    makeSprite(6, "rgba(157,124,216,.75)", "rgba(112,80,180,.28)"),
    makeSprite(6, "rgba(180,151,255,.85)", "rgba(130,95,210,.32)"),
    makeSprite(6, "rgba(214,196,255,.95)", "rgba(160,125,235,.38)"),
    makeSprite(6, "rgba(240,233,255,1)",   "rgba(190,160,255,.45)"),
    makeSprite(6, "rgba(255,255,255,1)",   "rgba(215,195,255,.55)"),
  ];
  const KIND_SPRITE = {
    chat:  makeSprite(6, "rgba(79,214,190,.95)", "rgba(60,160,145,.35)"),
    goal:  makeSprite(6, "rgba(255,180,84,.95)", "rgba(200,140,60,.35)"),
    build: makeSprite(6, "rgba(255,180,84,.95)", "rgba(200,140,60,.35)"),
  };

  // ---- background dust (static per resize) --------------------------------
  let dust = [];
  function makeDust() {
    dust = [];
    for (let i = 0; i < 240; i++) {
      dust.push({ x: Math.random() * state.W, y: Math.random() * state.H, r: Math.random() * 1.1 + 0.2, a: Math.random() * 0.5 + 0.08, tw: Math.random() * Math.PI * 2 });
    }
  }

  function resize() {
    const wrap = canvas.parentElement;
    state.dpr = Math.min(devicePixelRatio || 1, 2);
    state.W = wrap.clientWidth; state.H = wrap.clientHeight;
    canvas.width = state.W * state.dpr; canvas.height = state.H * state.dpr;
    ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
    makeDust();
  }

  // ---- data ---------------------------------------------------------------
  async function load(source) {
    state.source = source || state.source;
    const [vault, os] = await Promise.all([
      state.source !== "os" ? fetch("/api/vault/graph").then((r) => r.json()).catch(() => null) : null,
      state.source !== "vault" ? fetch("/api/memory/graph").then((r) => r.json()).catch(() => null) : null,
    ]);
    const nodes = [], links = [];
    const now = Date.now();
    const folderAngle = {};
    let fi = 0;

    if (vault?.nodes) {
      for (const n of vault.nodes) {
        if (!(n.folder in folderAngle)) folderAngle[n.folder] = (fi++ * 2.399963); // golden angle clusters
        nodes.push({
          id: n.id, title: n.title, kind: "note", path: n.path,
          mtime: n.mtime, folder: n.folder, deg: 0,
          _cluster: folderAngle[n.folder],
        });
      }
      for (const e of vault.edges) links.push({ a: e.a, b: e.b });
    }
    if (os?.nodes) {
      for (const n of os.nodes) {
        nodes.push({ id: n.id, title: n.title, kind: n.kind, mtime: n.ts, deg: 0, _cluster: 999 });
      }
      for (const e of os.edges) links.push({ a: e.a, b: e.b });
    }

    const byId = new Map(nodes.map((n) => [n.id, n]));
    state.links = links
      .map((l) => ({ a: byId.get(l.a), b: byId.get(l.b) }))
      .filter((l) => l.a && l.b);
    for (const l of state.links) { l.a.deg++; l.b.deg++; }

    // recency score 0..1 (log-ish over 90 days)
    for (const n of nodes) {
      const age = Math.max(0, now - (n.mtime || 0));
      n.recency = Math.max(0, 1 - age / (90 * 86400_000));
      n.bucket = age < 2 * 86400_000 ? 4 : age < 7 * 86400_000 ? 3 : age < 30 * 86400_000 ? 2 : age < 90 * 86400_000 ? 1 : 0;
      n.r = 1.6 + Math.min(n.deg, 14) * 0.42 + n.recency * 1.4;
      // seed 3D position: cluster direction + jitter sphere
      const ca = n._cluster, cr = 190 + (hash(n.id) % 90);
      n.x = Math.cos(ca) * cr + rnd(n.id, 1) * 150;
      n.y = (rnd(n.id, 2) - 0.5) * 220;
      n.z = Math.sin(ca) * cr + rnd(n.id, 3) * 150;
      n.vx = n.vy = n.vz = 0;
    }
    state.nodes = nodes;
    state.stats = { stars: nodes.length, links: state.links.length };
    state.simTicks = 0;
    updateHud();
  }

  function hash(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h); }
  function rnd(s, salt) { return (hash(s + salt) % 1000) / 1000 - 0.5; }

  // ---- 3D force sim (runs a budget of ticks, then coasts) -----------------
  function simStep() {
    const nodes = state.nodes;
    const n = nodes.length;
    if (!n) return;
    // spring links
    for (const l of state.links) {
      const dx = l.b.x - l.a.x, dy = l.b.y - l.a.y, dz = l.b.z - l.a.z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      const f = (d - 80) * 0.0018;
      const fx = (dx / d) * f, fy = (dy / d) * f, fz = (dz / d) * f;
      l.a.vx += fx; l.a.vy += fy; l.a.vz += fz;
      l.b.vx -= fx; l.b.vy -= fy; l.b.vz -= fz;
    }
    // sampled repulsion (k random pairs per node — O(kn))
    for (let i = 0; i < n; i++) {
      const a = nodes[i];
      for (let s = 0; s < 3; s++) {
        const b = nodes[(i * 7 + s * 131 + state.simTicks) % n];
        if (a === b) continue;
        let dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z;
        const d2 = dx * dx + dy * dy + dz * dz || 1;
        if (d2 < 36000) {
          const f = 420 / d2;
          const d = Math.sqrt(d2);
          a.vx += (dx / d) * f; a.vy += (dy / d) * f; a.vz += (dz / d) * f;
        }
      }
      // gentle center pull, flatten y for disc-galaxy shape
      a.vx -= a.x * 0.0009; a.vy -= a.y * 0.0022; a.vz -= a.z * 0.0009;
      a.vx *= 0.86; a.vy *= 0.86; a.vz *= 0.86;
      a.x += a.vx; a.y += a.vy; a.z += a.vz;
    }
    state.simTicks++;
  }

  // ---- projection ---------------------------------------------------------
  function project(n) {
    const cy = Math.cos(state.yaw), sy = Math.sin(state.yaw);
    const cp = Math.cos(state.pitch), sp = Math.sin(state.pitch);
    let x = n.x * cy - n.z * sy;
    let z = n.x * sy + n.z * cy;
    let y = n.y * cp - z * sp;
    z = n.y * sp + z * cp;
    const scale = 700 / (state.dist + z + 700);
    return { x: state.W / 2 + x * scale, y: state.H / 2 + y * scale, s: scale, z };
  }

  // ---- render loop --------------------------------------------------------
  function frame() {
    state.t += 0.016;
    if (state.autoFlight && !state.dragging) {
      state.yaw += 0.0016; // the slow auto-flight
      state.pitch = 0.18 + Math.sin(state.t * 0.08) * 0.05;
    }
    if (state.simTicks < 260) simStep();

    const { W, H } = state;
    ctx.clearRect(0, 0, W, H);

    // nebula backdrop
    const neb = ctx.createRadialGradient(W * 0.55, H * 0.45, 40, W * 0.55, H * 0.45, Math.max(W, H) * 0.62);
    neb.addColorStop(0, "rgba(88,58,150,.16)");
    neb.addColorStop(0.5, "rgba(46,32,88,.10)");
    neb.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = neb;
    ctx.fillRect(0, 0, W, H);

    // dust twinkle
    for (const d of dust) {
      const a = d.a * (0.7 + 0.3 * Math.sin(state.t * 1.4 + d.tw));
      ctx.fillStyle = `rgba(200,200,235,${a})`;
      ctx.fillRect(d.x, d.y, d.r, d.r);
    }

    // project all
    const P = new Map();
    for (const n of state.nodes) P.set(n.id, project(n));

    // constellation lines
    ctx.lineWidth = 0.7;
    for (const l of state.links) {
      const a = P.get(l.a.id), b = P.get(l.b.id);
      if (!a || !b) continue;
      const glow = Math.max(l.a.recency, l.b.recency);
      ctx.strokeStyle = `rgba(${150 + glow * 70},${130 + glow * 80},${235},${0.05 + glow * 0.14})`;
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    }

    // stars — painter's order back to front
    const order = [...state.nodes].sort((a, b) => P.get(b.id).z - P.get(a.id).z);
    for (const n of order) {
      const p = P.get(n.id);
      const sprite = KIND_SPRITE[n.kind] || SPRITES[n.bucket];
      const tw = 1 + 0.12 * Math.sin(state.t * 2 + hash(n.id) % 7);
      const size = n.r * p.s * 7 * tw;
      ctx.globalAlpha = Math.min(1, 0.35 + p.s);
      ctx.drawImage(sprite, p.x - size / 2, p.y - size / 2, size, size);
    }
    ctx.globalAlpha = 1;

    // labels for the biggest stars
    const labeled = [...state.nodes].sort((a, b) => b.deg - a.deg).slice(0, 7);
    ctx.font = "11px 'IBM Plex Mono', monospace";
    ctx.textAlign = "center";
    for (const n of labeled) {
      const p = P.get(n.id);
      if (p.s < 0.5) continue;
      ctx.fillStyle = "rgba(226,220,245,.78)";
      ctx.fillText(n.title.slice(0, 26), p.x, p.y + n.r * p.s * 4 + 12);
    }

    // hover ring
    if (state.hover) {
      const p = P.get(state.hover.id);
      if (p) {
        ctx.strokeStyle = "rgba(255,255,255,.6)";
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.arc(p.x, p.y, state.hover.r * p.s * 4 + 5, 0, Math.PI * 2); ctx.stroke();
      }
    }

    state.raf = requestAnimationFrame(frame);
  }

  function pick(mx, my) {
    let best = null, bestD = 400;
    for (const n of state.nodes) {
      const p = project(n);
      const d = (p.x - mx) ** 2 + (p.y - my) ** 2;
      const rad = Math.max(10, n.r * p.s * 4 + 6) ** 2;
      if (d < rad && d < bestD) { best = n; bestD = d; }
    }
    return best;
  }

  // ---- interactions -------------------------------------------------------
  canvas.addEventListener("pointerdown", (e) => {
    state.dragging = true; state.moved = 0;
    state.lastX = e.clientX; state.lastY = e.clientY;
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener("pointermove", (e) => {
    if (state.dragging) {
      const dx = e.clientX - state.lastX, dy = e.clientY - state.lastY;
      state.moved += Math.abs(dx) + Math.abs(dy);
      state.yaw += dx * 0.005;
      state.pitch = Math.max(-1.2, Math.min(1.2, state.pitch + dy * 0.004));
      state.lastX = e.clientX; state.lastY = e.clientY;
    } else {
      const rect = canvas.getBoundingClientRect();
      state.hover = pick(e.clientX - rect.left, e.clientY - rect.top);
      canvas.style.cursor = state.hover ? "pointer" : "grab";
    }
  });
  canvas.addEventListener("pointerup", (e) => {
    state.dragging = false;
    if (state.moved < 6) {
      const rect = canvas.getBoundingClientRect();
      const hit = pick(e.clientX - rect.left, e.clientY - rect.top);
      if (hit) openStar(hit); else closeStar();
    }
  });
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    state.dist = Math.max(120, Math.min(2400, state.dist + e.deltaY * 1.6));
  }, { passive: false });
  canvas.addEventListener("dblclick", () => {
    state.autoFlight = !state.autoFlight;
    updateHud();
  });

  async function openStar(n) {
    const det = document.getElementById("memDetail");
    det.hidden = false;
    const when = n.mtime ? new Date(n.mtime).toLocaleString() : "";
    let body = "";
    if (n.kind === "note" && n.path) {
      det.innerHTML = `<div class="mdkind">note · ${escapeHtml(n.folder || "")}</div><h3>${escapeHtml(n.title)}</h3><p>Loading…</p>`;
      const res = await fetch(`/api/vault/note?path=${encodeURIComponent(n.path)}`);
      body = res.ok ? await res.text() : "(could not read note)";
      det.innerHTML = `<div class="mdkind">note · ${escapeHtml(n.folder || "")} · ${n.deg} links</div><h3>${escapeHtml(n.title)}</h3><p>${escapeHtml(body.slice(0, 1600))}</p><small>${when}</small>`;
    } else {
      det.innerHTML = `<div class="mdkind">${escapeHtml(n.kind)}</div><h3>${escapeHtml(n.title)}</h3><small>${when}</small>`;
    }
  }
  function closeStar() { const det = document.getElementById("memDetail"); if (det) det.hidden = true; }
  function escapeHtml(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

  function updateHud() {
    const el = document.getElementById("galaxyStats");
    if (el) el.textContent = `${state.stats.stars} stars · ${state.stats.links} links`;
    const fl = document.getElementById("flightState");
    if (fl) fl.textContent = state.autoFlight ? "✦ auto-flight on — double-click to pause" : "✦ flight paused — double-click to resume";
  }

  // ---- public hooks -------------------------------------------------------
  // Generation token: an async galaxyInit that resolves after the view was left
  // (or after a newer galaxyInit started) must not spawn an orphan RAF loop.
  let gen = 0;
  window.galaxyInit = async function (source) {
    const mine = ++gen;
    resize();
    await load(source);
    if (mine !== gen) return; // superseded or stopped while loading
    cancelAnimationFrame(state.raf);
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) { state.autoFlight = false; simWarm(); }
    frame();
  };
  window.galaxyStop = function () { gen++; cancelAnimationFrame(state.raf); };
  function simWarm() { for (let i = 0; i < 260; i++) simStep(); }
  window.addEventListener("resize", () => { if (document.getElementById("view-galaxy")?.classList.contains("active")) resize(); });
})();
