'use strict';

const state = {
  devices: [],
  defaults: { toleranceKw: 0.02, batchCount: 20 },
};

const $ = (sel) => document.querySelector(sel);
const el = (tag, attrs = {}, children = []) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined) node.setAttribute(k, v);
  }
  for (const c of [].concat(children)) if (c) node.appendChild(c);
  return node;
};

const fmt = (n, d = 4) => (Number.isFinite(n) ? n.toFixed(d) : '—');

// ---------- device rows ----------
function renderDevices() {
  const wrap = $('#device-rows');
  wrap.textContent = '';
  // Mark names that appear more than once (the whole point: same label,
  // different eras).
  const counts = {};
  for (const d of state.devices) counts[d.name] = (counts[d.name] || 0) + 1;

  state.devices.forEach((dev, i) => {
    const nameInput = el('input', { type: 'text', value: dev.name, placeholder: '设备名称' });
    nameInput.addEventListener('input', () => {
      state.devices[i].name = nameInput.value;
      // Re-render badges only; full re-render would drop focus.
      updateDupBadges();
    });
    const capInput = el('input', { type: 'number', value: dev.ratedCapacityKw, step: '0.1', min: '0' });
    capInput.addEventListener('input', () => {
      state.devices[i].ratedCapacityKw = parseFloat(capInput.value);
    });
    const dateInput = el('input', { type: 'date', value: dev.effectiveFrom });
    dateInput.addEventListener('input', () => {
      state.devices[i].effectiveFrom = dateInput.value;
    });

    const nameLabel = el('label', {}, [el('span', { text: '名称' }), nameInput]);
    const badge = el('span', { class: 'dup-badge', text: '重名' });
    badge.style.display = (counts[dev.name] || 0) > 1 ? '' : 'none';
    // Attach badge next to the name input.
    nameLabel.appendChild(badge);

    const row = el('div', { class: 'device-row' }, [
      nameLabel,
      el('label', {}, [el('span', { text: '额定容量 (kW)' }), capInput]),
      el('label', {}, [el('span', { text: '生效日期' }), dateInput]),
      el(
        'button',
        {
          type: 'button',
          class: 'remove',
          text: '移除',
          onclick: () => {
            if (state.devices.length <= 1) return;
            state.devices.splice(i, 1);
            renderDevices();
          },
        }
      ),
    ]);
    wrap.appendChild(row);
  });
  updateDupBadges();
}

function updateDupBadges() {
  const counts = {};
  for (const d of state.devices) counts[d.name] = (counts[d.name] || 0) + 1;
  // Badges are rendered in the same order as state.devices, so match by index
  // rather than a cached name (which goes stale when the user edits a name).
  document.querySelectorAll('.dup-badge').forEach((b, i) => {
    const dev = state.devices[i];
    b.style.display = dev && (counts[dev.name] || 0) > 1 ? '' : 'none';
  });
}

// ---------- SVG line chart ----------
function lineChart(series, { width = 520, height = 240 } = {}) {
  const pad = { l: 44, r: 12, t: 14, b: 26 };
  const w = width - pad.l - pad.r;
  const h = height - pad.t - pad.b;
  let maxY = 0;
  let n = 0;
  for (const s of series) for (const p of s.points) {
    maxY = Math.max(maxY, p.y);
    n = Math.max(n, p.x);
  }
  maxY = Math.ceil(maxY * 1.1) || 1;
  const maxX = n || 24;
  const sx = (x) => pad.l + (x / maxX) * w;
  const sy = (y) => pad.t + h - (y / maxY) * h;

  const parts = [];
  // axes
  parts.push(`<line x1="${pad.l}" y1="${pad.t + h}" x2="${pad.l + w}" y2="${pad.t + h}" stroke="#2a3a4b"/>`);
  parts.push(`<line x1="${pad.l}" y1="${pad.t}" x2="${pad.l}" y2="${pad.t + h}" stroke="#2a3a4b"/>`);
  // y grid
  const ticks = 4;
  for (let i = 0; i <= ticks; i++) {
    const yv = (maxY / ticks) * i;
    const y = sy(yv);
    parts.push(`<line x1="${pad.l}" y1="${y}" x2="${pad.l + w}" y2="${y}" stroke="#233140" stroke-dasharray="3 4"/>`);
    parts.push(`<text x="${pad.l - 8}" y="${y + 4}" fill="#8ba0b5" font-size="10" text-anchor="end">${yv.toFixed(1)}</text>`);
  }
  // x ticks (hours)
  for (let hx = 0; hx <= maxX; hx += 6) {
    const x = sx(hx);
    parts.push(`<text x="${x}" y="${pad.t + h + 16}" fill="#8ba0b5" font-size="10" text-anchor="middle">${hx}h</text>`);
  }

  for (const s of series) {
    const pts = s.points.map((p) => `${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join(' ');
    parts.push(
      `<polyline points="${pts}" fill="none" stroke="${s.color}" stroke-width="${s.width || 2}" ${
        s.dash ? 'stroke-dasharray="5 4"' : ''
      } opacity="${s.opacity || 1}"/>`
    );
  }
  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="power curve">${parts.join('')}</svg>`;
}

function renderCharts(curves) {
  const wrap = $('#charts');
  wrap.textContent = '';
  for (const series of curves) {
    const seriesLines = [
      {
        color: '#5be39b',
        dash: true,
        width: 3,
        opacity: 0.7,
        points: series.points.map((p) => ({ x: p.hour, y: p.truthKw })),
      },
      {
        color: '#4ea3ff',
        width: 2,
        points: series.points.map((p) => ({ x: p.hour, y: p.mixedKw })),
      },
      {
        color: '#ffb454',
        width: 2,
        dash: true,
        points: series.points.map((p) => ({ x: p.hour, y: p.centKw })),
      },
    ];
    const card = el('div', { class: 'chart-card' });
    card.innerHTML = `<h3>${series.name} <small>· ${series.capacityKw} kW · 自 ${series.effectiveFrom}</small></h3>${lineChart(
      seriesLines
    )}`;
    wrap.appendChild(card);
  }
}

// ---------- tables ----------
function validationTable(rows) {
  const head = ['日期', '小时', '设备容量', '真值 kW', '预测 kW', '偏差 kW'];
  const thead = `<thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead>`;
  const body = rows
    .map((r) => {
      const ok = r.absError <= state.defaults.toleranceKw;
      const eraOld = r.era === 'old';
      return `<tr>
        <td>${r.date}</td>
        <td>${r.hour}:00</td>
        <td>${r.capacityKw} kW <span class="era-tag ${eraOld ? 'old' : 'new'}">${eraOld ? '旧' : '新'}</span></td>
        <td>${fmt(r.trueKw, 4)}</td>
        <td>${fmt(r.predictedKw, 4)}</td>
        <td class="${ok ? 'ok' : 'no'}">${fmt(r.absError, 5)}</td>
      </tr>`;
    })
    .join('');
  return `${thead}<tbody>${body}</tbody>`;
}

function compareTable(result) {
  const rows = result.comparison.rows;
  const head = ['日期', '小时', '混训 kW', '集中 kW', '差值 kW'];
  const thead = `<thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead>`;
  const body = rows
    .map(
      (r) => `<tr>
      <td>${r.date}</td>
      <td>${r.hour}:00</td>
      <td>${fmt(r.mixedKw, 4)}</td>
      <td>${fmt(r.centKw, 4)}</td>
      <td class="${r.diff <= state.defaults.toleranceKw ? 'ok' : 'no'}">${fmt(r.diff, 5)}</td>
    </tr>`
    )
    .join('');
  return `${thead}<tbody>${body}</tbody>`;
}

// ---------- summary ----------
function renderSummary(result) {
  const m = $('#metrics');
  m.textContent = '';
  const mk = (k, v, cls, foot) => {
    const node = el('div', { class: 'metric' }, [
      el('div', { class: 'k', text: k }),
      el('div', { class: `v ${cls || ''}`, text: v }),
      foot ? el('div', { class: 'foot', text: foot }) : null,
    ]);
    m.appendChild(node);
  };
  mk(
    '混训最大偏差',
    `${fmt(result.mixed.summary.maxAbs, 5)} kW`,
    result.mixed.summary.withinTolerance ? 'good' : 'bad',
    result.mixed.summary.withinTolerance ? '≤ 0.02 kW 达标' : '超过 0.02 kW'
  );
  mk(
    '集中最大偏差',
    `${fmt(result.centralized.summary.maxAbs, 5)} kW`,
    result.centralized.summary.withinTolerance ? 'good' : 'bad',
    result.centralized.summary.withinTolerance ? '≤ 0.02 kW 达标' : '超过 0.02 kW'
  );
  mk('混训 vs 集中 最大差', `${fmt(result.comparison.maxDiff, 6)} kW`, '', '两法结果应几乎一致');

  const t = $('#timing');
  t.textContent = '';
  t.appendChild(
    el('div', {
      html: `总耗时 <code>${result.timing.totalMs.toFixed(0)} ms</code>（混训 <code>${result.timing.mixedMs.toFixed(
        0
      )} ms</code> · 集中 <code>${result.timing.centralizedMs.toFixed(0)} ms</code>）· ${result.config.batchCount} 个训练批次`,
    })
  );

  const w = $('#workers');
  w.textContent = '';
  for (const worker of result.workers) {
    w.appendChild(
      el('div', {
        class: 'w',
        html: `进程 #${worker.workerId} · PID <code>${worker.pid}</code> · 处理批次 <code>${worker.batchesProcessed}</code> · 样本 <code>${worker.samplesProcessed}</code> · 月份 ${worker.months.join('、')}`,
      })
    );
  }
}

// ---------- run ----------
async function runTraining() {
  const errBox = $('#error');
  errBox.hidden = true;
  const status = $('#status');
  const btn = $('#train');
  btn.disabled = true;
  status.className = 'status busy';
  status.textContent = '两个进程训练中…';

  try {
    const res = await fetch('/api/train', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        devices: state.devices,
        seed: parseInt($('#seed').value, 10) || 0,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);

    renderSummary(data);
    renderCharts(data.curves);
    $('#mixed-table').innerHTML = validationTable(data.mixed.rows);
    $('#cent-table').innerHTML = validationTable(data.centralized.rows);
    $('#compare-table').innerHTML = compareTable(data);

    ['#summary-panel', '#chart-panel', '#validation-panel', '#compare-panel'].forEach((s) => {
      $(s).hidden = false;
    });
    status.className = 'status';
    status.textContent = '完成';
  } catch (e) {
    errBox.hidden = false;
    errBox.textContent = e.message;
    status.className = 'status';
    status.textContent = '失败';
  } finally {
    btn.disabled = false;
  }
}

async function init() {
  try {
    const res = await fetch('/api/defaults');
    const data = await res.json();
    state.defaults = { toleranceKw: data.toleranceKw, batchCount: data.batchCount };
    state.devices = data.devices.map((d) => ({
      name: d.name,
      ratedCapacityKw: d.ratedCapacityKw,
      effectiveFrom: d.effectiveFrom,
    }));
  } catch (e) {
    state.devices = [
      { name: 'INV-01', ratedCapacityKw: 8, effectiveFrom: '2024-01-01' },
      { name: 'INV-01', ratedCapacityKw: 12, effectiveFrom: '2024-07-01' },
    ];
  }
  renderDevices();
  $('#add-device').addEventListener('click', () => {
    state.devices.push({ name: 'INV-01', ratedCapacityKw: 10, effectiveFrom: '2024-01-01' });
    renderDevices();
  });
  $('#train').addEventListener('click', runTraining);
}

document.addEventListener('DOMContentLoaded', init);
