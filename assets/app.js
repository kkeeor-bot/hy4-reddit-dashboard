/* HY4 Reddit Dashboard - view layer */
(function () {
  'use strict';
  var P = window.HY4Pipeline;
  var SESSION_KEY = 'hy4_dash_key';
  var SESSION_SALT = 'hy4_dash_salt';
  var DATA_URL = 'data.enc';
  var state = { ds: null, agg: null, keyBytes: null, blob: '', detailLimit: 25 };

  var $ = function (id) { return document.getElementById(id); };
  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function fmt(n) {
    if (n === null || n === undefined || !isFinite(n)) return '—';
    return Number(n).toLocaleString('en-US');
  }
  function pct(x, d) {
    if (x === null || x === undefined || !isFinite(x)) return '—';
    return (x * 100).toFixed(d === undefined ? 1 : d) + '%';
  }
  function shortDate(iso) { return iso ? iso.slice(5).replace('-', '/') : '—'; }
  function rateClass(x) {
    if (x === null || !isFinite(x)) return '';
    return x >= 0.7 ? 'rate-good' : (x >= 0.4 ? 'rate-warn' : 'rate-bad');
  }
  function rateColor(x) {
    if (x === null || !isFinite(x)) return '#94a3b8';
    return x >= 1 ? '#12925b' : (x >= 0.7 ? '#2f6bff' : (x >= 0.4 ? '#d98a1c' : '#d84550'));
  }
  function toast(msg) {
    var t = $('toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(t._timer); t._timer = setTimeout(function () { t.classList.remove('show'); }, 2600);
  }
  function safeHref(u) { return /^https?:\/\//i.test(u || '') ? esc(u) : ''; }
  function extLink(u, label) {
    var h = safeHref(u);
    return h ? '<a class="ext" href="' + h + '" target="_blank" rel="noopener noreferrer">' + label + ' ↗</a>' : '<span class="num-dim">—</span>';
  }
  function badge(ret, status) {
    if (status === 'in_review') return '<span class="badge review">已审核待发布</span>';
    if (ret === 'retained') return '<span class="badge retained">已留存 7 天</span>';
    if (ret === 'deleted') return '<span class="badge deleted">已被删</span>';
    return '<span class="badge pending">未满 7 天</span>';
  }

  async function fetchBlob() {
    var r = await fetch(DATA_URL + '?v=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) throw new Error('数据文件读取失败 (HTTP ' + r.status + ')');
    return (await r.text()).trim();
  }

  /* ---------- unlock flow ---------- */
  async function trySessionUnlock(blob) {
    var k = sessionStorage.getItem(SESSION_KEY), s = sessionStorage.getItem(SESSION_SALT);
    if (!k || !s) return null;
    var parts;
    try { parts = P.parseBlob(blob); } catch (e) { return null; }
    if (P.helpers.bytesToB64(parts.salt) !== s) { sessionStorage.clear(); return null; }
    try {
      var data = await P.decryptWithKeyBytes(blob, P.helpers.b64ToBytes(k));
      return { data: data, keyBytes: P.helpers.b64ToBytes(k) };
    } catch (e) { sessionStorage.clear(); return null; }
  }

  function showGate(message) {
    $('dashboard').hidden = true;
    $('gate').hidden = false;
    $('gateError').textContent = message || '';
    $('pw').value = '';
    setTimeout(function () { $('pw').focus(); }, 60);
  }

  async function unlockWithPassword(blob, pw) {
    var res = await P.unlock(blob, pw);
    sessionStorage.setItem(SESSION_KEY, res.keyB64);
    sessionStorage.setItem(SESSION_SALT, res.saltB64);
    state.keyBytes = P.helpers.b64ToBytes(res.keyB64);
    state.blob = blob;
    render(res.data);
  }

  async function boot() {
    var blob;
    try { blob = await fetchBlob(); }
    catch (e) { showGate('无法读取加密数据：' + e.message); return; }
    var res = await trySessionUnlock(blob);
    if (res) {
      state.keyBytes = res.keyBytes; state.blob = blob;
      render(res.data);
    } else {
      state.blob = blob;
      showGate('');
    }
  }

  async function doUnlock() {
    var pw = $('pw').value;
    if (!pw) { $('gateError').textContent = '请输入访问密码'; return; }
    var btn = $('unlockBtn'); btn.disabled = true; btn.textContent = '解密中…';
    $('gateError').textContent = '';
    try {
      var blob = state.blob || await fetchBlob();
      await unlockWithPassword(blob, pw);
    } catch (e) {
      $('gateError').textContent = e.message || '解锁失败';
      $('gateCard').classList.remove('shake');
      void $('gateCard').offsetWidth;
      $('gateCard').classList.add('shake');
      btn.disabled = false; btn.textContent = '进入看板';
      return;
    }
    btn.disabled = false; btn.textContent = '进入看板';
  }

  async function refresh(silent) {
    try {
      var blob = await fetchBlob();
      if (blob === state.blob) { if (!silent) toast('已是最新数据'); return; }
      var parts = P.parseBlob(blob);
      var s = sessionStorage.getItem(SESSION_SALT);
      if (!state.keyBytes || P.helpers.bytesToB64(parts.salt) !== s) {
        sessionStorage.clear(); state.blob = blob;
        showGate('数据已更新，请重新输入访问密码');
        return;
      }
      var ds = await P.decryptWithKeyBytes(blob, state.keyBytes);
      state.blob = blob;
      render(ds);
      toast('数据已自动更新');
    } catch (e) { if (!silent) toast('刷新失败：' + e.message); }
  }

  /* ---------- render ---------- */
  function render(ds) {
    state.ds = ds;
    state.agg = P.aggregate(ds);
    $('gate').hidden = true;
    $('dashboard').hidden = false;
    $('stampDate').textContent = ds.meta.data_as_of || '—';
    $('subTitle').textContent = 'Tencent · Reddit · ' + (ds.meta.project || 'Hy4 UGC');
    renderKPI(state.agg.totals);
    renderMainTable(state.agg);
    renderRetentionBars(state.agg);
    renderWeekChart(state.agg.byWeek);
    renderTracker(ds);
    initFilters(ds);
    renderDetail();
    renderFoot(ds);
  }

  function renderKPI(t) {
    var impProgress = (t.impTargetMin && t.impressionsRetained) ? Math.min(1, t.impressionsRetained / t.impTargetMin) : 0;
    var cards = [
      { label: '发帖 · 实际发布', value: fmt(t.posts), unit: '条',
        meta: 'KPI <b>' + fmt(t.targetPosts) + '</b> 条 · 达成 <b>' + pct(t.postCompletion) + '</b>',
        bar: Math.min(1, t.postCompletion || 0), cls: '' },
      { label: '评论 · 实际发布', value: fmt(t.comments), unit: '条',
        meta: 'KPI <b>' + fmt(t.targetComments) + '</b> 条 · 达成 <b>' + pct(t.commentCompletion) + '</b>',
        bar: Math.min(1, t.commentCompletion || 0), cls: 'accent-purple' },
      { label: '已留存 7 天', value: fmt(t.retained), unit: '条',
        meta: '留存率 <b>' + pct(t.retentionRate) + '</b> · 共 ' + fmt(t.published) + ' 条已发布',
        bar: t.retentionRate || 0, cls: 'accent-green' },
      { label: '已被删 / 过滤', value: fmt(t.deleted), unit: '条',
        meta: '删帖率 <b>' + pct(t.deleteRate) + '</b> · 待观察 ' + fmt(t.pending) + ' 条',
        bar: t.deleteRate || 0, cls: 'accent-red' },
      { label: '留存帖曝光', value: fmt(t.impressionsRetained), unit: 'views',
        meta: '目标 <b>' + fmt(t.impTargetMin) + '–' + fmt(t.impTargetMax) + '</b> · 进度 <b>' + pct(impProgress) + '</b>',
        bar: impProgress, cls: '' },
      { label: '待跟进', value: fmt(t.pending + t.inReview), unit: '条',
        meta: '观察中 <b>' + fmt(t.pending) + '</b> · 待发布 <b>' + fmt(t.inReview) + '</b> · 待补发 <b>' + fmt(t.trackerPending) + '</b>',
        bar: Math.min(1, (t.pending + t.inReview) / Math.max(1, t.published)), cls: 'accent-amber' }
    ];
    $('kpiGrid').innerHTML = cards.map(function (c) {
      return '<div class="kpi ' + c.cls + '">' +
        '<div class="label">' + c.label + '</div>' +
        '<div class="value">' + c.value + '<span class="unit">' + c.unit + '</span></div>' +
        '<div class="meta">' + c.meta + '</div>' +
        '<div class="bar"><i style="width:' + (Math.max(0, c.bar) * 100).toFixed(1) + '%"></i></div>' +
      '</div>';
    }).join('');
  }

  function renderMainTable(agg) {
    var rows = agg.rows, html = '';
    var seen = {};
    agg.products.forEach(function (p) {
      var list = rows.filter(function (r) { return r.productId === p.id; });
      if (!list.length) return;
      list.forEach(function (r, i) {
        var isPost = r.contentType === 'post';
        var cr = r.completionRate;
        html += '<tr class="' + (i === 0 ? 'product-start ' : '') + (r.actual === 0 ? 'zero-row' : '') + '">';
        if (i === 0) {
          html += '<td rowspan="' + list.length + '" style="vertical-align:middle;background:#fcfdff">' +
            '<div class="prod-cell"><span class="dot" style="background:' + r.color + '"></span>' +
            '<b>' + esc(r.productName) + '</b></div></td>';
        }
        html += '<td class="left"><span class="type-tag ' + r.contentType + '">' + (isPost ? '发帖' : '评论') + '</span></td>';
        html += '<td>' + (r.target === null ? '<span class="num-dim">—</span>' : '<b>' + fmt(r.target) + '</b>') + '</td>';
        html += '<td class="num-strong">' + fmt(r.actual) + (r.inReview ? ' <span class="num-dim" style="font-size:10.5px">(+' + r.inReview + '待发)</span>' : '') + '</td>';
        html += '<td>' + (cr === null ? '<span class="num-dim">—</span>' :
          '<span class="mini-bar"><span class="track"><i style="width:' + Math.min(100, cr * 100).toFixed(0) + '%;background:' + rateColor(cr) + '"></i></span>' +
          '<b class="' + rateClass(cr) + '">' + pct(cr, 0) + '</b></span>') + '</td>';
        html += '<td class="rate-good">' + (r.retained || '<span class="num-dim">0</span>') + '</td>';
        html += '<td style="color:var(--amber);font-weight:600">' + (r.pending || '<span class="num-dim">0</span>') + '</td>';
        html += '<td style="color:var(--red);font-weight:600">' + (r.deleted || '<span class="num-dim">0</span>') + '</td>';
        html += '<td class="' + rateClass(r.retentionRate) + '">' + pct(r.retentionRate) + '</td>';
        html += '<td>' + (isPost && r.impressionsRetained ? '<b>' + fmt(r.impressionsRetained) + '</b>' : '<span class="num-dim">—</span>') + '</td>';
        html += '<td>' + (isPost && r.avgImpressions ? fmt(r.avgImpressions) : '<span class="num-dim">—</span>') + '</td>';
        html += '</tr>';
      });
    });

    var t = agg.totals;
    html += '<tr class="total-row">' +
      '<td colspan="2"><b>全部合计</b> <span class="num-dim" style="font-weight:400">发帖 + 评论</span></td>' +
      '<td>' + fmt(t.targetTotal) + '</td>' +
      '<td>' + fmt(t.published) + '</td>' +
      '<td>' + pct(t.targetTotal ? t.published / t.targetTotal : null) + '</td>' +
      '<td>' + fmt(t.retained) + '</td><td>' + fmt(t.pending) + '</td><td>' + fmt(t.deleted) + '</td>' +
      '<td>' + pct(t.retentionRate) + '</td><td>' + fmt(t.impressionsRetained) + '</td><td>—</td></tr>';
    $('mainBody').innerHTML = html;
  }

  function renderRetentionBars(agg) {
    var byP = {};
    agg.rows.forEach(function (r) {
      if (!byP[r.productId]) byP[r.productId] = { name: r.productName, color: r.color, retained: 0, pending: 0, deleted: 0 };
      byP[r.productId].retained += r.retained;
      byP[r.productId].pending += r.pending;
      byP[r.productId].deleted += r.deleted;
    });
    var html = '';
    agg.products.forEach(function (p) {
      var v = byP[p.id]; if (!v) return;
      var tot = v.retained + v.pending + v.deleted;
      if (!tot) return;
      var w = function (n) { return (n / tot * 100).toFixed(1) + '%'; };
      html += '<div class="bar-row">' +
        '<div class="name"><span class="dot" style="background:' + v.color + '"></span>' + esc(v.name) + '</div>' +
        '<div class="stack">' +
          '<span class="s-retained" style="width:' + w(v.retained) + '"></span>' +
          '<span class="s-pending" style="width:' + w(v.pending) + '"></span>' +
          '<span class="s-deleted" style="width:' + w(v.deleted) + '"></span>' +
        '</div>' +
        '<div class="figs"><b>' + v.retained + '</b> / ' + v.pending + ' / ' + v.deleted +
          ' <span style="color:var(--muted)">· ' + tot + '</span></div>' +
      '</div>';
    });
    $('retentionBars').innerHTML = html || '<p class="panel-sub">暂无数据</p>';
  }

  function renderWeekChart(weeks) {
    if (!weeks.length) { $('weekChart').innerHTML = '<p class="panel-sub">暂无数据</p>'; return; }
    var max = Math.max.apply(null, weeks.map(function (w) { return w.published; })) || 1;
    var html = '';
    weeks.slice(-8).forEach(function (w) {
      var h1 = Math.round(w.published / max * 108), h2 = Math.round(w.retained / max * 108);
      html += '<div class="chart-col">' +
        '<div class="val">' + w.published + '</div>' +
        '<div class="chart-bars">' +
          '<span class="pub" style="height:' + Math.max(2, h1) + 'px"></span>' +
          '<span class="ret" style="height:' + Math.max(2, h2) + 'px"></span>' +
        '</div>' +
        '<div class="lab">' + shortDate(w.week) + ' 周</div>' +
      '</div>';
    });
    $('weekChart').innerHTML = html;
  }

  function renderTracker(ds) {
    var list = ds.deletedTracker || [];
    $('trackerHint').textContent = list.length + ' 条删帖记录 · ' + (ds.deletedTracker[0] ? ds.deletedTracker[0].snapshot : '') + ' 快照';
    if (!list.length) { $('trackerBody').innerHTML = '<tr><td colspan="8" class="empty">暂无删帖记录</td></tr>'; return; }
    $('trackerBody').innerHTML = list.map(function (t) {
      var prod = (P.PRODUCTS.filter(function (p) { return p.id === t.productId; })[0] || { name: t.productRaw });
      return '<tr>' +
        '<td class="left" style="font-size:11.5px;color:var(--text-2)">' + esc(t.batch || '—') + '</td>' +
        '<td class="left"><span class="prod-cell"><span class="dot" style="background:' + (prod.color || '#94a3b8') + '"></span>' + esc(prod.name) + '</span></td>' +
        '<td class="left title-cell">' + esc(t.title || '—') + '</td>' +
        '<td class="left" style="font-size:11.5px">' + esc(t.subreddit || '—') + '</td>' +
        '<td>' + shortDate(t.publishDate) + '</td>' +
        '<td>' + (t.metrics && t.metrics.impressions ? fmt(t.metrics.impressions) : '<span class="num-dim">—</span>') + '</td>' +
        '<td class="left"><span class="badge deleted">已被删 · 待补发</span></td>' +
        '<td class="left">' + extLink(t.url, '原帖') + '</td>' +
      '</tr>';
    }).join('');
  }

  /* ---------- detail table ---------- */
  function initFilters(ds) {
    var sel = $('fProduct');
    var current = sel.value;
    var used = {};
    ds.records.forEach(function (r) { used[r.productId] = 1; });
    sel.innerHTML = '<option value="">全部产品</option>' + P.PRODUCTS.filter(function (p) { return used[p.id]; })
      .map(function (p) { return '<option value="' + p.id + '">' + esc(p.name) + '</option>'; }).join('');
    sel.value = current;
  }

  function filteredRecords() {
    var ds = state.ds;
    var fp = $('fProduct').value, ft = $('fType').value, fs = $('fStatus').value,
        fr = $('fRetention').value, q = $('fSearch').value.trim().toLowerCase();
    return ds.records.filter(function (r) {
      if (fp && r.productId !== fp) return false;
      if (ft && r.contentType !== ft) return false;
      if (fs && r.status !== fs) return false;
      if (fr && !(r.status === 'published' && r.retention === fr)) return false;
      if (q) {
        var hay = (r.title + ' ' + r.body + ' ' + r.subreddit + ' ' + r.productRaw).toLowerCase();
        if (hay.indexOf(q) < 0) return false;
      }
      return true;
    }).sort(function (a, b) {
      return (b.publishDate || '').localeCompare(a.publishDate || '') || b.id.localeCompare(a.id);
    });
  }

  function renderDetail() {
    var all = filteredRecords();
    var shown = all.slice(0, state.detailLimit);
    $('detailCount').textContent = '共 ' + all.length + ' 条 · 显示 ' + shown.length + ' 条';
    if (!shown.length) { $('detailBody').innerHTML = '<tr><td colspan="11" class="empty">没有匹配的记录</td></tr>'; $('moreBox').hidden = true; return; }
    $('detailBody').innerHTML = shown.map(function (r) {
      var prod = (P.PRODUCTS.filter(function (p) { return p.id === r.productId; })[0] || { name: r.productRaw, color: '#94a3b8' });
      var isPost = r.contentType === 'post';
      var title = r.title || r.body || '—';
      var mainUrl = isPost ? r.urls.content : (r.urls.comment || r.urls.parent);
      var linkHtml = '';
      if (isPost) linkHtml = extLink(r.urls.content, '原帖');
      else linkHtml = extLink(r.urls.comment || r.urls.parent, '评论') + (r.urls.parent ? ' / ' + extLink(r.urls.parent, '原帖') : '');
      var t = title.length > 132 ? title.slice(0, 132) + '…' : title;
      var titleHtml = mainUrl ? '<a href="' + safeHref(mainUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(t) + '</a>' : esc(t);
      return '<tr>' +
        '<td class="left">' + shortDate(r.publishDate) + '</td>' +
        '<td class="left"><span class="prod-cell"><span class="dot" style="background:' + prod.color + '"></span>' + esc(prod.name) + '</span></td>' +
        '<td class="left"><span class="type-tag ' + r.contentType + '">' + (isPost ? '发帖' : '评论') + '</span></td>' +
        '<td class="left title-cell">' + titleHtml + '</td>' +
        '<td class="left" style="font-size:11.5px">' + (r.subreddit ? esc(r.subreddit) : '<span class="num-dim">—</span>') + '</td>' +
        '<td class="left">' + (r.status === 'published' ? '<span class="badge retained" style="background:#eef3ff;color:#2f6bff">已发布</span>' : '<span class="badge review">已审核</span>') + '</td>' +
        '<td class="left">' + badge(r.retention, r.status) + '</td>' +
        '<td>' + (isPost && r.metrics.impressions !== null ? fmt(r.metrics.impressions) : '<span class="num-dim">—</span>') + '</td>' +
        '<td>' + (isPost && r.metrics.upvotes !== null ? fmt(r.metrics.upvotes) : '<span class="num-dim">—</span>') + '</td>' +
        '<td>' + (isPost && r.metrics.commentsReceived !== null ? fmt(r.metrics.commentsReceived) : '<span class="num-dim">—</span>') + '</td>' +
        '<td class="left">' + linkHtml + '</td>' +
      '</tr>';
    }).join('');
    $('moreBox').hidden = all.length <= state.detailLimit;
  }

  function renderFoot(ds) {
    var t = state.agg.totals;
    var k = ds.kpi.byProduct.map(function (x) { return x.label + ' ' + x.posts + '/' + x.comments; }).join('、');
    var monthly = (ds.kpi.monthlyComments || []).map(function (m) { return m.month + '月 ' + m.comments + ' 条评论'; }).join('、');
    $('footNote').innerHTML =
      '<b>统计口径</b>' +
      '<ul>' +
      '<li>实际发布数只计入进度为「已发布」的记录；「已审核」为待发布，单独展示不计入。</li>' +
      '<li>留存率 = 已留存 7 天 ÷ (已留存 7 天 + 已被删)，排除发布未满 7 天的观察中样本，避免留存率随时间虚高/虚低。</li>' +
      '<li>曝光（Total Impressions）仅发帖有数据；卡片与表格中的「留存帖曝光」只汇总已留存 7 天的帖子。全部已发布帖累计曝光（含被删帖删前快照）为 <b>' + fmt(t.impressionsAll) + '</b>。</li>' +
      '<li>累计互动：Upvotes <b>' + fmt(t.upvotes) + '</b>，帖子收到评论 <b>' + fmt(t.commentsReceived) + '</b>。</li>' +
      '<li>KPI 拆解沿用模板口径：<b>' + esc(k) + '</b>（发帖/评论），总目标 ' + fmt(t.targetPosts) + ' 帖 + ' + fmt(t.targetComments) + ' 评论，曝光目标 ' + fmt(t.impTargetMin) + '–' + fmt(t.impTargetMax) + '。Hy4 Flash、AMA 系列在模板中未单独设目标，显示为「—」；如需调整请在后台修改 KPI 配置。' + (monthly ? ' 月度评论目标：' + esc(monthly) + '。' : '') + '</li>' +
      '<li>数据来源：' + esc(ds.meta.source_file || '—') + ' · 生成时间 ' + esc((ds.meta.generated_at || '').slice(0, 19).replace('T', ' ')) + ' UTC · 页面每次打开 / 刷新都会重新拉取加密数据文件，更新 Excel 并发布后看板自动同步。</li>' +
      '</ul>';
  }

  /* ---------- events ---------- */
  document.addEventListener('DOMContentLoaded', function () {
    $('unlockBtn').addEventListener('click', doUnlock);
    $('pw').addEventListener('keydown', function (e) { if (e.key === 'Enter') doUnlock(); });
    $('refreshBtn').addEventListener('click', function () { refresh(false); });
    $('lockBtn').addEventListener('click', function () {
      sessionStorage.clear(); location.reload();
    });
    ['fProduct', 'fType', 'fStatus', 'fRetention'].forEach(function (id) {
      $(id).addEventListener('change', function () { state.detailLimit = 25; renderDetail(); });
    });
    $('fSearch').addEventListener('input', function () { state.detailLimit = 25; renderDetail(); });
    $('moreBtn').addEventListener('click', function () { state.detailLimit += 25; renderDetail(); });
    boot();
    /* silent auto-sync every 2 minutes while the page stays open */
    setInterval(function () { if (state.keyBytes) refresh(true); }, 120000);
    /* re-sync when the tab becomes visible again */
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && state.keyBytes) refresh(true);
    });
  });
})();
