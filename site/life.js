// The page's backdrop: the app's Life scene (packages/ui/src/life.ts), cut down. Conway's Life in
// dim, mirrored katakana on a board as tall as the page, so the board scrolls with the sections
// while it evolves on its own clock. Where it thins out below a slowly wandering target, a drop of
// rain falls and plants a seed where it lands; where it holds still too long, it erodes. Its colour
// walks green to amber to flannel down the page, the way a context window fills.
(() => {
  const canvas = document.getElementById("life");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const CELL = 22;
  const STEP_MS = 150;
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  const GLYPHS = Array.from({ length: 56 }, (_, i) => String.fromCharCode(0xff66 + i));
  const STOPS = [[95, 184, 122], [217, 164, 65], [217, 119, 87]];

  let cols = 0, rows = 0, alive, heat, age, glyph, drops = [];
  let dpr = 1, width = 0, height = 0, t = 0;

  const at = (x, y) => y * cols + x;
  const rnd = (n) => Math.floor(Math.random() * n);

  function colour(y) {
    const f = Math.min(1, Math.max(0, y / Math.max(1, rows - 1))) * (STOPS.length - 1);
    const i = Math.min(STOPS.length - 2, Math.floor(f)), k = f - i;
    return STOPS[i].map((c, j) => Math.round(c + (STOPS[i + 1][j] - c) * k));
  }

  function build() {
    const nc = Math.ceil(innerWidth / CELL), nr = Math.ceil(document.documentElement.scrollHeight / CELL);
    if (nc === cols && nr === rows) return;
    const old = { cols, rows, alive, heat, age };
    cols = nc; rows = nr;
    alive = new Uint8Array(cols * rows); heat = new Float32Array(cols * rows); age = new Uint16Array(cols * rows);
    glyph = Uint8Array.from({ length: cols * rows }, () => rnd(GLYPHS.length));
    if (old.alive) {
      for (let y = 0; y < Math.min(rows, old.rows); y++) for (let x = 0; x < Math.min(cols, old.cols); x++) {
        alive[at(x, y)] = old.alive[y * old.cols + x];
        heat[at(x, y)] = old.heat[y * old.cols + x];
      }
    } else for (let i = 0; i < alive.length; i++) if (Math.random() < 0.05) alive[i] = 1;
  }

  // The density each band of the page aims for: a few percent, swelling and ebbing in a wave
  // that drifts down the page over a minute or so.
  const target = (y) => 0.025 + 0.05 * (0.5 + 0.5 * Math.sin(t / 420 - (y * CELL) / 700));

  const SEEDS = [
    [[1, 0], [2, 1], [0, 2], [1, 2], [2, 2]], // glider
    [[1, 0], [2, 0], [0, 1], [1, 1], [1, 2]], // R-pentomino
    [[0, 0], [1, 0], [2, 0], [2, 1], [1, 2]], // glider, the other way
    [[0, 1], [1, 1], [2, 1], [1, 0], [3, 2], [4, 2]],
  ];
  function plant(cx, cy) {
    for (const [dx, dy] of SEEDS[rnd(SEEDS.length)]) {
      const x = (cx + dx) % cols, y = cy + dy;
      if (y >= 0 && y < rows) alive[at(x, y)] = 1;
    }
  }

  function step() {
    t++;
    const next = new Uint8Array(cols * rows);
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        let n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= rows) continue;
          for (let dx = -1; dx <= 1; dx++) if (dx || dy) n += alive[yy * cols + ((x + dx + cols) % cols)];
        }
        const i = at(x, y);
        const live = alive[i] ? n === 2 || n === 3 : n === 3;
        age[i] = live && alive[i] ? age[i] + 1 : 0;
        // Still life wears away, so the board never freezes.
        next[i] = live && !(age[i] > 40 && Math.random() < 0.04) ? 1 : 0;
        heat[i] = next[i] ? 1 : heat[i] * 0.82;
      }
    }
    alive = next;

    // Bands of 16 rows that fall short of their target call for rain.
    for (let y0 = 0; y0 < rows; y0 += 16) {
      let n = 0;
      const y1 = Math.min(rows, y0 + 16);
      for (let i = y0 * cols; i < y1 * cols; i++) n += alive[i];
      if (n / ((y1 - y0) * cols) < target(y0 + 8) && Math.random() < 0.35 && drops.length < 40) {
        const land = y0 + rnd(y1 - y0);
        drops.push({ x: rnd(cols), y: Math.max(0, land - 6 - rnd(10)), land });
      }
    }
    drops = drops.filter((d) => {
      d.y++;
      if (d.y < rows) heat[at(d.x, d.y)] = Math.max(heat[at(d.x, d.y)], 0.9);
      if (d.y < d.land) return true;
      plant(d.x, d.land);
      return false;
    });
  }

  function resize() {
    dpr = Math.min(2, devicePixelRatio || 1);
    width = innerWidth; height = innerHeight;
    canvas.width = Math.round(width * dpr); canvas.height = Math.round(height * dpr);
    build();
    draw();
  }

  function draw() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.font = `${CELL - 6}px ui-monospace, Menlo, Consolas, monospace`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const top = scrollY;
    const y0 = Math.max(0, Math.floor(top / CELL)), y1 = Math.min(rows, Math.ceil((top + height) / CELL) + 1);
    for (let y = y0; y < y1; y++) {
      const [r, g, b] = colour(y);
      const py = y * CELL - top + CELL / 2;
      for (let x = 0; x < cols; x++) {
        const h = heat[at(x, y)];
        if (h < 0.04) continue;
        ctx.fillStyle = `rgb(${r} ${g} ${b} / ${(alive[at(x, y)] ? 0.2 : 0.16 * h).toFixed(3)})`;
        ctx.save();
        ctx.translate(x * CELL + CELL / 2, py);
        ctx.scale(-1, 1);
        ctx.fillText(GLYPHS[glyph[at(x, y)]], 0, 0);
        ctx.restore();
      }
    }
    for (const d of drops) {
      const py = d.y * CELL - top + CELL / 2;
      if (py < -CELL || py > height + CELL) continue;
      const [r, g, b] = colour(d.y);
      ctx.fillStyle = `rgb(${r} ${g} ${b} / .5)`;
      ctx.fillText(GLYPHS[glyph[at(d.x, Math.min(rows - 1, d.y))]], d.x * CELL + CELL / 2, py);
    }
  }

  let timer = 0, queued = false;
  function tick() {
    step();
    draw();
  }
  function run() {
    clearInterval(timer);
    if (still.matches) {
      for (let i = 0; i < 60; i++) step();
      drops = [];
      draw();
    } else if (!document.hidden) timer = setInterval(tick, STEP_MS);
  }

  addEventListener("scroll", () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => ((queued = false), draw()));
  }, { passive: true });
  addEventListener("resize", resize);
  new ResizeObserver(() => document.documentElement.scrollHeight / CELL > rows + 1 && resize()).observe(document.body);
  document.addEventListener("visibilitychange", run);
  still.addEventListener("change", run);
  resize();
  run();
})();
