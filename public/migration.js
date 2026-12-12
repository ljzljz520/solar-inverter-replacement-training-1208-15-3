'use strict';

// 设备履历迁入页交互：页签切换、80 条台账加载、待认池认领、冲突核验补齐、
// 双站混推核验表、幂等重导、凭据弹窗、批量签发与 30 万扫描。
// 整个文件包在 IIFE 里，避免与 app.js 的顶层 $/el/state 等绑定冲突。
(function () {
  const qs = (sel, root = document) => root.querySelector(sel);
  const qsa = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const STATUS_LABEL = {
    pending_claim: '待认池',
    archived: '已归档待迁入',
    ready: '已认领·待签发',
    model_running: '模型重跑中',
    model_failed: '模型未通过',
    blocked_review: '冲突待核验',
    issued: '已签发履历',
  };
  const STATUS_CLASS = {
    pending_claim: 'st-pending',
    archived: 'st-archived',
    ready: 'st-ready',
    blocked_review: 'st-blocked',
    issued: 'st-issued',
    model_failed: 'st-failed',
  };

  const migState = {
    stats: null,
    records: [],
    pending: [],
    conflicts: [],
    inference: null,
    seedBatch: null,
    filters: { stationId: '', status: '', q: '' },
    loaded: false,
  };

  function h(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k === 'html') node.innerHTML = v;
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : v);
    }
    for (const c of [].concat(children)) {
      if (c === null || c === undefined || c === false) continue;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return node;
  }

  function fmt(n, d = 4) {
    return Number.isFinite(Number(n)) ? Number(n).toFixed(d) : '—';
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  async function api(path, options = {}) {
    const res = await fetch(path, {
      headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
      ...options,
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.details = data.details || [];
      err.code = data.code;
      throw err;
    }
    return data;
  }

  let toastTimer = null;
  function toast(msg, kind = 'ok') {
    const box = qs('#mig-toast');
    box.hidden = false;
    box.className = `mig-toast ${kind}`;
    box.textContent = msg;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { box.hidden = true; }, 5200);
  }

  function showError(msg, details = []) {
    const box = qs('#mig-error');
    box.hidden = false;
    box.innerHTML = esc(msg) + (details.length
      ? '<ul>' + details.map((d) => `<li>${esc(d)}</li>`).join('') + '</ul>'
      : '');
  }
  function clearError() {
    qs('#mig-error').hidden = true;
    qs('#mig-error').textContent = '';
  }

  // ---------------- 页签 ----------------
  function switchTab(name) {
    const training = name === 'training';
    qs('#tab-training').classList.toggle('active', training);
    qs('#tab-migration').classList.toggle('active', !training);
    qs('#tab-training').setAttribute('aria-selected', String(training));
    qs('#tab-migration').setAttribute('aria-selected', String(!training));
    qs('#view-training').hidden = !training;
    qs('#view-migration').hidden = training;
    if (!training && !migState.loaded) loadAll();
  }

  // ---------------- 统计卡 ----------------
  function metricCard(k, v, cls = '', foot = '') {
    return h('div', { class: 'metric' }, [
      h('div', { class: 'k', text: k }),
      h('div', { class: `v ${cls}`, text: v }),
      foot ? h('div', { class: 'foot', text: foot }) : null,
    ]);
  }

  function renderStats() {
    const s = migState.stats;
    if (!s) return;
    const wrap = qs('#mig-stats');
    wrap.textContent = '';
    wrap.appendChild(metricCard('换机记录', `${s.recordCount} 条`, '', `覆盖 ${s.stationCount} 家电站 · ${s.roofArchiveCount} 个屋顶-年份归档位`));
    wrap.appendChild(metricCard('物理设备（按机身 SN）', `${s.physicalDeviceCount} 台`, 'good', '序列号是唯一实物身份，重复导入不增生'));
    wrap.appendChild(metricCard('待认池', `${s.pendingCount} 条`, s.pendingCount ? 'bad' : 'good', '缺移交日期，认领后才可迁入'));
    wrap.appendChild(metricCard('已签发履历', `${s.issuedCount} 份`, s.issuedCount === s.recordCount ? 'good' : '', '模型重跑跑通才签发'));
    wrap.appendChild(metricCard('冲突待核验', `${s.openConflictCount} 组`, s.openConflictCount ? 'bad' : 'good', s.resolvedConflictCount ? `已解除 ${s.resolvedConflictCount} 组` : '同号异批须查装机单时间窗'));
    wrap.appendChild(metricCard('验收照片凭据', `${s.photoCount} 张`, '', '支持按旧机身序号独立调阅'));
  }

  // ---------------- 待认池 ----------------
  function renderPending() {
    const table = qs('#mig-pending-table');
    qs('#mig-pending-count').textContent = String(migState.pending.length);
    if (migState.pending.length === 0) {
      table.innerHTML = '<thead><tr><th>待认池已清空</th></tr></thead><tbody><tr><td class="empty">所有缺移交日期的记录均已补填并认领</td></tr></tbody>';
      return;
    }
    const head = ['记录', '电站 / 屋顶（归档年）', '号签', '机身序列号 / 批次', '移交日期', '操作'];
    const rows = migState.pending.map((r) => `<tr>
      <td>${esc(r.id)}</td>
      <td class="left">${esc(r.stationName || r.stationId)} · ${esc(r.roofName || r.roofId)}<br><span class="muted">归档 ${r.archiveYear} 年</span></td>
      <td><span class="label-tag">${esc(r.label)}</span></td>
      <td class="left"><code>${esc(r.serialNo)}</code><br><span class="muted">${esc(r.batch || '—')}</span></td>
      <td>
        <input type="date" class="claim-date" data-id="${esc(r.id)}" value="" aria-label="移交日期" />
      </td>
      <td><button type="button" class="small primary" data-claim="${esc(r.id)}">补日期并认领</button></td>
    </tr>`).join('');
    table.innerHTML = `<thead><tr>${head.map((x) => `<th>${x}</th>`).join('')}</tr></thead><tbody>${rows}</tbody>`;
  }

  async function claimRecord(id, dateInput) {
    const date = dateInput ? dateInput.value : '';
    if (!date) { showError('请先选择移交日期'); return; }
    clearError();
    try {
      await api('/api/migration/claim', { method: 'POST', body: { recordId: id, handoverDate: date } });
      toast(`${id} 已补填移交日期 ${date}，移出待认池`);
      await loadAll();
    } catch (e) {
      showError(`认领失败：${e.message}`, e.details);
    }
  }

  // ---------------- 冲突卡片与核验补齐表单 ----------------
  function inferenceByRecord(conflict) {
    const map = new Map();
    for (const inf of conflict.inference || []) map.set(inf.recordId, inf);
    return map;
  }

  function renderConflicts() {
    const wrap = qs('#mig-conflicts');
    const openCount = migState.conflicts.filter((c) => c.status === 'open').length;
    const countPill = qs('#mig-conflict-count');
    countPill.textContent = String(openCount);
    countPill.classList.toggle('warn', openCount > 0);
    countPill.classList.toggle('ok', openCount === 0);
    wrap.textContent = '';
    if (migState.conflicts.length === 0) {
      wrap.appendChild(h('div', { class: 'conflict-ok', text: '没有同号异批冲突：所有记录均可按日期/序列号正常迁入。' }));
      return;
    }
    for (const c of migState.conflicts) {
      const infMap = inferenceByRecord(c);
      const card = h('div', { class: `conflict-card ${c.status === 'resolved' ? 'resolved' : 'open'}` });
      card.appendChild(h('div', { class: 'conflict-head' }, [
        h('span', { class: `conflict-badge ${c.status}`, text: c.status === 'open' ? '待核验 · 禁止直接迁入' : '已核验解除' }),
        h('strong', { text: `${c.id} · 机号 ${c.label} · 迁入交接日 ${c.handoverDate}` }),
      ]));
      card.appendChild(h('p', { class: 'conflict-reason', text: c.reason }));

      const memberRows = c.members.map((m) => {
        const inf = infMap.get(m.recordId);
        const capDefault = m.ratedCapacityKw || (inf ? inf.inferredCapacityKw : '');
        const tierDefault = m.ratedTier || (inf ? inf.inferredRatedTier : '');
        return h('tr', { class: 'conflict-member' }, [
          h('td', { text: m.recordId }),
          h('td', { class: 'left' }, [h('code', { text: m.serialNo }), h('br'), h('span', { class: 'muted', text: m.batch })]),
          h('td', { text: `${m.stationId} / ${m.roofId} / ${m.archiveYear}` }),
          h('td', { class: 'left' }, [
            h('span', { class: 'muted', text: m.installOrder ? `${m.installOrder.orderNo}（窗 ${m.installOrder.windowStart} ~ ${m.installOrder.windowEnd}，装机 ${m.installOrder.installedDate}）` : '无装机单' }),
          ]),
          h('td', {}, [
            h('input', { type: 'number', class: 'cf-cap', 'data-record': m.recordId, value: capDefault, step: '1', min: '1', title: '补齐历史额定容量(kW)' }),
            inf && !m.ratedCapacityKw ? h('div', { class: 'inf-hint', text: `混批推断 ${inf.estimatedCapacityKw}→${inf.inferredCapacityKw} kW（${inf.method}）` }) : null,
          ]),
          h('td', {}, [h('input', { type: 'text', class: 'cf-tier', 'data-record': m.recordId, value: tierDefault, placeholder: 'T10' })]),
          h('td', {}, [h('input', { type: 'date', class: 'cf-final-date', 'data-record': m.recordId, value: c.handoverDate })]),
          h('td', {}, [h('input', { type: 'text', class: 'cf-field', 'data-record': m.recordId, value: m.fieldWork ? m.fieldWork.workNo : '', placeholder: '实地动工记录号' })]),
        ]);
      });
      const memberTable = h('table', { class: 'conflict-table' }, [
        h('thead', {}, [h('tr', {}, ['记录', '机身序列号 / 批次', '归档位置', '装机单时间窗', '额定容量 kW（补齐）', '设备档位', '最终履历日期', '实地动工记录'].map((x) => h('th', { text: x })))]),
        h('tbody', {}, memberRows),
      ]);
      card.appendChild(memberTable);

      if (c.status === 'open') {
        const form = h('div', { class: 'resolve-form' });
        form.appendChild(h('div', { class: 'form-grid' }, [
          labelInput('装机单号', 'cf-io-order', `IO-VERIFY-${c.id}`),
          labelInput('装机单时间窗起', 'cf-io-start', c.members[0].installOrder ? c.members[0].installOrder.windowStart : '', 'date'),
          labelInput('装机单时间窗止', 'cf-io-end', c.members[c.members.length - 1].installOrder ? c.members[c.members.length - 1].installOrder.windowEnd : '', 'date'),
          labelInput('核查日期', 'cf-checked-at', new Date().toISOString().slice(0, 10), 'date'),
          labelInput('使用的训练模型', 'cf-model', 'harmonic6-normal-eq/migration-v1'),
          labelInput('核验人', 'cf-by', '维修主管'),
        ]));
        const errBox = h('div', { class: 'error cf-form-error', hidden: true });
        form.appendChild(errBox);
        form.appendChild(h('div', { class: 'controls' }, [
          h('button', {
            type: 'button', class: 'primary', text: '核对装机单时间窗 · 补齐并按独推参照解除',
            onclick: () => resolveConflict(c.id, card, errBox),
          }),
          h('span', { class: 'status', text: '解除后需点上方「重跑模型并签发履历」逐台出履历' }),
        ]));
        card.appendChild(form);
      } else {
        const r = c.resolution || {};
        card.appendChild(h('div', { class: 'resolved-note', html:
          `核验人 <strong>${esc(r.verifiedBy || '—')}</strong> · 装机单 <code>${esc((r.installOrderVerification || {}).orderNo || '—')}</code> · ` +
          `模型 <code>${esc(r.trainingModelId || '—')}</code> · 基准 <code>${esc(r.basis || 'serial-independent-reference')}</code> · ` +
          `未生成虚假换机关系：${r.fabricatedSwapCreated === false ? '是' : '否'}` }));
      }
      wrap.appendChild(card);
    }
  }

  function labelInput(label, cls, value, type = 'text') {
    return h('label', { class: 'form-field' }, [
      h('span', { text: label }),
      h('input', { type, class: cls, value }),
    ]);
  }

  async function resolveConflict(conflictId, card, errBox) {
    errBox.hidden = true;
    clearError();
    const members = qsa('.conflict-member', card).map((tr) => ({
      recordId: qs('.cf-cap', tr).dataset.record,
      ratedCapacityKw: Number(qs('.cf-cap', tr).value),
      ratedTier: qs('.cf-tier', tr).value.trim(),
      finalDate: qs('.cf-final-date', tr).value,
      fieldWorkNo: qs('.cf-field', tr).value.trim(),
      label: migState.conflicts.find((c) => c.id === conflictId).label,
    }));
    const payload = {
      installOrderVerification: {
        orderNo: qs('.cf-io-order', card).value.trim(),
        windowStart: qs('.cf-io-start', card).value,
        windowEnd: qs('.cf-io-end', card).value,
        checkedAt: qs('.cf-checked-at', card).value,
      },
      trainingModelId: qs('.cf-model', card).value.trim(),
      verifiedBy: qs('.cf-by', card).value.trim(),
      note: '已核对两批次装机单时间窗不重叠，确认为两台不同实物，补齐档位后按旧机身独推参照更新',
      members,
    };
    try {
      await api(`/api/migration/conflicts/${encodeURIComponent(conflictId)}/resolve`, { method: 'POST', body: payload });
      toast(`冲突 ${conflictId} 已核验解除：两台机身将分别按独推参照签发履历`);
      await loadAll();
      loadEvaluation(true);
    } catch (e) {
      errBox.hidden = false;
      errBox.innerHTML = esc(`核验未通过：${e.message}`) + (e.details.length ? '<ul>' + e.details.map((d) => `<li>${esc(d)}</li>`).join('') + '</ul>' : '');
    }
  }

  // ---------------- 双站核验表 ----------------
  function renderInference(report) {
    migState.inference = report;
    qs('#mig-inference-panel').hidden = false;
    const sum = qs('#mig-inference-summary');
    sum.textContent = '';
    const ok = report.withinTolerance;
    sum.appendChild(metricCard('每台峰值最大差', `${fmt(report.maxDiffKw, 6)} kW`, ok ? 'good' : 'bad', `阈值 < ${report.toleranceKw} kW（${report.strictLessThan ? '严格小于' : ''}）`));
    sum.appendChild(metricCard('阈值判定', ok ? '达标' : '超标', ok ? 'good' : 'bad', `共 ${report.rowCount} 台逆变器`));
    sum.appendChild(metricCard('损失档不一致', `${report.tierMismatches} 台`, report.tiersIdentical ? 'good' : 'bad', `迁移前后档别完全一致：${report.tiersIdentical ? '是' : '否'}`));
    sum.appendChild(metricCard('混训样本行', `${report.mixedModel.sampleRows}`, '', `两站 ${report.mixedModel.stationCounts['ST-A']}/${report.mixedModel.stationCounts['ST-B']} · 旧/新 ${report.mixedModel.generationCounts.old}/${report.mixedModel.generationCounts.new}`));
    sum.appendChild(metricCard('推断缺档机身', `${report.inferredMissingTiers.length} 台`, report.inferredMissingTiers.length ? '' : 'good', '由其他站混批峰值反推并吸附标准档'));
    sum.appendChild(metricCard('核验耗时', `${report.elapsedMs} ms`, '', `模型 ${report.mixedModel.modelId} ${report.mixedModel.modelVersion}`));

    const head = ['记录', '机身序列号', '电站/屋顶', '号签', '容量 kW（来源）', '混推峰值 kW', '独推峰值 kW', '差值 kW', '混推档', '独推档', '一致'];
    const body = report.rows.map((r) => {
      const diffOk = r.diffKw < report.toleranceKw;
      const src = r.capacitySource === 'inferred-from-other-stations' ? '混批推断' : '机身铭牌';
      return `<tr class="${r.tierMatch && diffOk ? '' : 'row-bad'}">
        <td>${esc(r.recordId)}</td>
        <td class="left"><code>${esc(r.serialNo)}</code></td>
        <td>${esc(r.stationId)} / ${esc(r.roofId)}</td>
        <td><span class="label-tag">${esc(r.label)}</span></td>
        <td>${fmt(r.capacityKw, 0)} <span class="muted">(${src})</span></td>
        <td>${fmt(r.mixedPeakKw, 4)}</td>
        <td>${fmt(r.soloPeakKw, 4)}</td>
        <td class="${diffOk ? 'ok' : 'no'}">${fmt(r.diffKw, 5)}</td>
        <td>${esc(r.lossTierMixed)}</td>
        <td>${esc(r.lossTierSolo)}</td>
        <td class="${r.tierMatch ? 'ok' : 'no'}">${r.tierMatch ? '一致' : '不一致'}</td>
      </tr>`;
    }).join('');
    qs('#mig-inference-table').innerHTML =
      `<thead><tr>${head.map((x) => `<th>${x}</th>`).join('')}</tr></thead><tbody>${body}</tbody>`;
  }

  async function loadEvaluation(silent) {
    if (!silent) {
      const btn = qs('#mig-eval');
      btn.disabled = true;
      btn.textContent = '双站混推核验中…';
    }
    try {
      const report = await api('/api/migration/evaluate', { method: 'POST', body: {} });
      renderInference(report);
      toast(`双站核验完成：最大峰值差 ${report.maxDiffKw.toFixed(5)} kW，档别不一致 ${report.tierMismatches} 台`);
    } catch (e) {
      showError(`双站核验失败：${e.message}`, e.details);
    } finally {
      const btn = qs('#mig-eval');
      btn.disabled = false;
      btn.textContent = '运行双站混推核验';
    }
  }

  // ---------------- 记录表 + 凭据弹窗 ----------------
  function renderRecords() {
    const table = qs('#mig-records-table');
    const rows = migState.records;
    const head = ['记录', '电站 / 屋顶·年', '号签', '机身序列号 / 批次', '额定档', '移交日期', '状态', '履历', '凭据'];
    const body = rows.map((r) => `<tr>
      <td>${esc(r.id)}</td>
      <td class="left">${esc(r.stationId)} · ${esc(r.roofId)}<br><span class="muted">${esc(r.archiveYear)} 年归档</span></td>
      <td><span class="label-tag">${esc(r.label)}</span>${r.conflictId ? '<span class="conflict-mini">冲突</span>' : ''}</td>
      <td class="left"><code>${esc(r.serialNo)}</code><br><span class="muted">${esc(r.batch || '—')}</span></td>
      <td>${r.ratedCapacityKw ? `${fmt(r.ratedCapacityKw, 0)} kW / ${esc(r.ratedTier || '—')}` : '<span class="no">缺档位</span>'}</td>
      <td>${r.handoverDate ? esc(r.handoverDate) : '<span class="st-pending-text">未填</span>'}</td>
      <td><span class="status-pill ${STATUS_CLASS[r.status] || ''}">${STATUS_LABEL[r.status] || r.status}</span></td>
      <td>${r.dossierId ? `<code class="dossier-id">${esc(r.dossierId)}</code>` : '—'}</td>
      <td><button type="button" class="small ghost" data-cred="${esc(r.serialNo)}">调阅凭据</button></td>
    </tr>`).join('');
    table.innerHTML = `<thead><tr>${head.map((x) => `<th>${x}</th>`).join('')}</tr></thead><tbody>${body || '<tr><td class="empty" colspan="9">没有匹配记录</td></tr>'}</tbody>`;
  }

  async function openCredentials(serialNo) {
    const modal = qs('#cred-modal');
    const body = qs('#cred-body');
    qs('#cred-title').textContent = `老机器凭据 · ${serialNo}`;
    body.innerHTML = '<p class="muted">正在独立调阅机身凭据…</p>';
    modal.hidden = false;
    try {
      const { credentials: c } = await api(`/api/migration/credentials/${encodeURIComponent(serialNo)}`);
      const photos = (c.acceptancePhotos || []).map((p) => h('figure', { class: 'photo-card' }, [
        p.dataUrl ? h('img', { src: p.dataUrl, alt: p.kind || p.name, class: 'photo-thumb' }) : h('div', { class: 'photo-thumb photo-missing', text: '无图片' }),
        h('figcaption', {}, [h('strong', { text: p.kind || p.name }), h('br'), h('span', { class: 'muted', text: `${p.name} · ${p.takenAt || ''}` })]),
      ]));
      const kv = (k, v) => h('div', { class: 'cred-kv' }, [h('span', { class: 'cred-k', text: k }), h('span', { class: 'cred-v', html: v == null || v === '' ? '—' : v })]);
      body.textContent = '';
      body.appendChild(h('div', { class: 'cred-grid' }, [
        kv('机号 / 号签', esc(c.label)),
        kv('机身序列号', `<code>${esc(c.serialNo)}</code>`),
        kv('序列批次', esc(c.batch || '—')),
        kv('电站', esc(`${c.stationName || c.stationId}（${c.stationId}）`)),
        kv('当年屋顶', esc(`${c.roofName || c.roofId}（${c.roofId}）`)),
        kv('归档年份', String(c.archiveYear)),
        kv('归档索引键', `<code>${esc(c.archiveKey)}</code>`),
        kv('历史额定容量/档位', c.ratedCapacityKw ? `${c.ratedCapacityKw} kW / ${esc(c.ratedTier || '—')}` : (c.inferredCapacityKw ? `缺档·混批推断 ${c.inferredCapacityKw} kW（待核验）` : '缺档位')),
        kv('移交日期', c.handoverDate ? esc(c.handoverDate) : '<span class="st-pending-text">未填（待认池）</span>'),
        kv('装机单时间窗', c.installOrder ? `${esc(c.installOrder.orderNo)}：${esc(c.installOrder.windowStart)} ~ ${esc(c.installOrder.windowEnd)}（装机 ${esc(c.installOrder.installedDate)}）` : '—'),
        kv('实地动工记录', c.fieldWork ? `${esc(c.fieldWork.workNo)} · ${esc(c.fieldWork.date || '')} · ${esc(c.fieldWork.crew || '')}` : '—'),
        kv('关联履历', c.dossiers.length ? c.dossiers.map((d) => `<code>${esc(d.dossierId)}</code>（${esc(d.lossTierAfter)} · ${esc(d.finalDate)}）`).join('<br>') : '尚未签发'),
      ]));
      body.appendChild(h('h4', { class: 'photo-title', text: `验收照片（${photos.length}）` }));
      body.appendChild(h('div', { class: 'photo-grid' }, photos));
    } catch (e) {
      body.innerHTML = `<p class="error">凭据调阅失败：${esc(e.message)}</p>`;
    }
  }

  function closeCredentials() { qs('#cred-modal').hidden = true; }

  // ---------------- 扫描 ----------------
  async function runScan() {
    const panel = qs('#mig-scan-panel');
    const out = qs('#mig-scan-result');
    panel.hidden = false;
    out.innerHTML = '<p class="muted">正在生成并扫描 300,000 条历史履历…</p>';
    try {
      const r = await api('/api/migration/history-scan?n=300000');
      out.innerHTML = `
        <div class="scan-result ${r.withinBudget ? 'pass' : 'fail'}">
          <div class="scan-big">${r.elapsedMs.toFixed(1)} <small>ms</small></div>
          <div class="scan-meta">
            <div>扫描条目 <strong>${r.scanned.toLocaleString()}</strong> · 完整核验 <strong>${r.verified.toLocaleString()}</strong></div>
            <div>吞吐 <strong>${r.throughputPerSec.toLocaleString()}</strong> 条/秒 · 预算 ${r.budgetMs} ms（4 核）</div>
            <div>异常：日期 ${r.issues.badDate} · 档别 ${r.issues.badLossTier} · 状态 ${r.issues.badStatus} · 缺模型 ${r.issues.missingModel} · 重复 SN 条目 ${r.issues.duplicateSerial}</div>
            <div class="scan-verdict">${r.withinBudget ? 'PASS：4 核 2 秒内扫完 30 万条' : 'FAIL：超出 2 秒预算'}</div>
          </div>
        </div>`;
    } catch (e) {
      out.innerHTML = `<p class="error">扫描失败：${esc(e.message)}</p>`;
    }
  }

  // ---------------- 数据加载与动作 ----------------
  async function loadAll() {
    const [state, records, pending, conflicts] = await Promise.all([
      api('/api/migration/state'),
      api('/api/migration/records'),
      api('/api/migration/pending'),
      api('/api/migration/conflicts'),
    ]);
    migState.stats = state.stats;
    migState.records = records.records;
    migState.pending = pending.pending;
    migState.conflicts = conflicts.conflicts;
    migState.loaded = true;
    renderStats();
    renderPending();
    renderConflicts();
    renderRecords();
  }

  async function reloadRecordsOnly() {
    const [state, records, pending, conflicts] = await Promise.all([
      api('/api/migration/state'),
      api(`/api/migration/records?stationId=${encodeURIComponent(migState.filters.stationId)}&status=${encodeURIComponent(migState.filters.status)}&q=${encodeURIComponent(migState.filters.q)}`),
      api('/api/migration/pending'),
      api('/api/migration/conflicts'),
    ]);
    migState.stats = state.stats;
    migState.records = records.records;
    migState.pending = pending.pending;
    migState.conflicts = conflicts.conflicts;
    renderStats();
    renderPending();
    renderConflicts();
    renderRecords();
  }

  async function reimportSeed() {
    clearError();
    try {
      if (!migState.seedBatch) migState.seedBatch = await api('/api/migration/seed-batch');
      const batch = migState.seedBatch;
      const report = await api('/api/migration/import', {
        method: 'POST',
        body: { batchId: batch.batchId, records: batch.records },
      });
      const r = report.report;
      toast(`幂等导入：收到 ${r.received} · 新增记录 ${r.insertedRecords} · 重复跳过 ${r.skippedRecords} · 新建实物 ${r.devicesCreated} · 台账实物总数 ${r.physicalDeviceCount}（导两次不增生）`,
        r.devicesCreated === 0 ? 'ok' : 'warn');
      await loadAll();
    } catch (e) {
      showError(`重复导入失败：${e.message}`, e.details);
    }
  }

  async function importFile(file) {
    clearError();
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const payload = Array.isArray(parsed) ? { records: parsed } : parsed;
      const report = await api('/api/migration/import', { method: 'POST', body: payload });
      const r = report.report;
      toast(`文件导入完成：新增记录 ${r.insertedRecords} · 重复跳过 ${r.skippedRecords} · 新建实物 ${r.devicesCreated} · 实物总数 ${r.physicalDeviceCount}`);
      await loadAll();
    } catch (e) {
      showError(`文件导入失败：${e.message}`, e.details);
    }
  }

  async function migrateAll() {
    clearError();
    const btn = qs('#mig-migrate');
    btn.disabled = true;
    btn.textContent = '模型重跑与签发中…';
    try {
      const r = await api('/api/migration/migrate', { method: 'POST', body: {} });
      const already = r.alreadyIssuedCount || 0;
      const skipNote = already ? `；${already} 份已有履历幂等跳过` : '';
      if (r.blockedCount > 0) {
        showError(`本次新签发 ${r.issuedCount} 份履历${skipNote}；${r.blockedCount} 条被拦截（多为未解除的同号异批冲突或待认记录）`,
          r.blocked.map((b) => `${b.recordId}（${b.serialNo || '—'}）：${b.message}`));
        toast(`新签发 ${r.issuedCount} 份，拦截 ${r.blockedCount} 条${already ? `，幂等跳过 ${already}` : ''}`, 'warn');
      } else {
        toast(`本次新签发 ${r.issuedCount} 份${skipNote}，模型重跑全部通过`);
      }
      await loadAll();
      loadEvaluation(true);
    } catch (e) {
      showError(`迁入签发失败：${e.message}`, e.details);
    } finally {
      btn.disabled = false;
      btn.textContent = '重跑模型并签发履历';
    }
  }

  function bindEvents() {
    qs('#tab-training').addEventListener('click', () => switchTab('training'));
    qs('#tab-migration').addEventListener('click', () => switchTab('migration'));
    qs('#mig-eval').addEventListener('click', () => loadEvaluation(false));
    qs('#mig-migrate').addEventListener('click', migrateAll);
    qs('#mig-reimport').addEventListener('click', reimportSeed);
    qs('#mig-scan').addEventListener('click', runScan);
    qs('#mig-import-file').addEventListener('click', () => qs('#mig-file-input').click());
    qs('#mig-file-input').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) importFile(file);
      e.target.value = '';
    });
    qs('#cred-close').addEventListener('click', closeCredentials);
    qs('#cred-modal').addEventListener('click', (e) => { if (e.target === qs('#cred-modal')) closeCredentials(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeCredentials(); });

    // 待认池认领（事件委托）。
    qs('#mig-pending-table').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-claim]');
      if (!btn) return;
      const id = btn.dataset.claim;
      const input = qs(`.claim-date[data-id="${CSS.escape(id)}"]`);
      claimRecord(id, input);
    });

    // 凭据调阅（事件委托）。
    qs('#mig-records-table').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-cred]');
      if (btn) openCredentials(btn.dataset.cred);
    });

    // 筛选。
    qs('#mig-filter-station').addEventListener('change', (e) => { migState.filters.stationId = e.target.value; reloadRecordsOnly(); });
    qs('#mig-filter-status').addEventListener('change', (e) => { migState.filters.status = e.target.value; reloadRecordsOnly(); });
    let searchTimer = null;
    qs('#mig-search').addEventListener('input', (e) => {
      migState.filters.q = e.target.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(reloadRecordsOnly, 250);
    });
  }

  async function init() {
    bindEvents();
    try {
      await loadAll();
    } catch (e) {
      showError(`迁入台账加载失败：${e.message}`);
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
