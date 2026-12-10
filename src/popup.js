'use strict';
const api = globalThis.browser ?? globalThis.chrome;
const D = globalThis.TP_DEFAULTS;
const form = document.getElementById('f');

const LIMITS = {
  defaultSpeed: [0.25, 16],
  speedStep: [0.01, 1],
  defaultBoost: [100, 600],
  cinemaOpacity: [0.3, 1],
};

function fill(s) {
  for (const [k, v] of Object.entries(s)) {
    const el = form.elements[k];
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = !!v;
    else el.value = v;
  }
}

function read(el) {
  if (el.type === 'checkbox') return el.checked;
  const n = parseFloat(el.value);
  const [lo, hi] = LIMITS[el.name] || [-Infinity, Infinity];
  if (!Number.isFinite(n)) return D[el.name];
  return Math.min(hi, Math.max(lo, n));
}

form.addEventListener('change', (e) => {
  const el = e.target;
  if (!(el.name in D)) return;
  const v = read(el);
  if (el.type !== 'checkbox') el.value = v;
  api.storage.sync.set({ [el.name]: v });
});

form.addEventListener('submit', (e) => e.preventDefault());

document.getElementById('reset').addEventListener('click', async () => {
  await api.storage.sync.set({ ...D });
  fill(D);
});

api.storage.sync.get(D).then(fill);
