/* HY4 Reddit Dashboard - view layer
 * Reporting rules (agreed with the project owner):
 *  0. ONLY content that survived 7 days counts toward KPI. Publishing is an
 *     activity/process metric, NOT a KPI achievement. KPI achievement rate =
 *     retained(7d) / target. Pending(<7d), deleted, in-review are excluded.
 *  1. Impressions belong to retained POSTS ONLY. Comments have no impression data.
 *  2. One single shared impression target for ALL products - never split per product.
 *  3. Overall targets (60 posts / 25 comments) are fixed at project level;
 *     per-product sub-targets are a flexible internal allocation and may not add up.
 *  4. Post and Comment are reported separately everywhere: goals, per-product
 *     tables, retention charts, weekly chart and the detail table.
 *  5. Deleted-post tracking is an appendix at the very bottom of the page.
 */
(function () {
  'use strict';
  var P = window.HY4Pipeline;
  var SESSION_KEY = 'hy4_dash_key';
  var SESSION_SALT = 'hy4_dash_salt';
  var DATA_URL = 'data.enc';
  var state = { ds: null, agg: null, keyBytes: null, blob: '', detailLimit: 25, detailType: 'post', showLegacy: false };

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
  /* Which products get a standalone progress card. Configurable in the admin
   * console via kpi.featured; falls back to the three main products. */
  function featuredIds() {
    var f = state.ds && state.ds.kpi && state.ds.kpi.featured;
    return Array.isArray(f) ? f : P.FEATURED_PRODUCTS.slice();
  }
  function isVisibleProduct(pid) {
    return state.showLegacy || featuredIds().indexOf(pid) >= 0;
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
  function miniBar(cr) {
    return '<span class="mini-bar"><span class="track"><i style="width:' +
      Math.min(100, cr * 100).toFixed(0) + '%;background:' + rateColor(cr) + '"></i></span>' +
      '<b class="' + rateClass(cr) + '">' + pct(cr, 0) + '</b></span>';
  }
  function numCell(n, cls) {
    return n ? '<span class="' + (cls || '') + '">' + fmt(n) + '</span>' : '<span class="num-dim">0</span>';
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
    renderScope(state.agg.totals);
    renderGoals(state.agg.totals);
    renderProductCards(state.agg);
    renderTypeTable('post', state.agg);
    renderTypeTable('comment', state.agg);
    renderRetentionBars('post', state.agg);
    renderRetentionBars('comment', state.agg);
    renderWeekChart(state.agg.byWeek);
    renderTracker(ds);
    initFilters(ds);
    renderDetail();
    renderFoot(ds);
  }

  function renderScope(t) {
    $('scopeNote').innerHTML =
      '<div class="line"><span class="scope-tag rule-kpi">口径 1 · KPI 达成</span>' +
        '<b>只有发布后留存满 7 天的内容才计入 KPI</b>：<b>实际发布数只是过程量，不计入 KPI</b>；' +
        '未满 7 天（观察中）、已被删、已审核待发布也一律不计入。' +
        '<b>达成率 = 已留存 7 天 ÷ 目标</b>（合计行按全项目总目标、产品行按小项目标）。' +
        '当前达成：发帖 <b>' + fmt(t.postRetained) + ' / ' + fmt(t.targetPosts) + '（' + pct(t.postAchievement) + '）</b>，' +
        '评论 <b>' + fmt(t.commentRetained) + ' / ' + fmt(t.targetComments) + '（' + pct(t.commentAchievement) + '）</b>。</div>' +
      '<div class="line"><span class="scope-tag">口径 2 · 曝光</span>' +
        '<b>曝光（Impressions）仅统计已留存 7 天的 Post 发帖</b>：Comment 评论没有曝光数据，也不参与曝光目标计算。' +
        '全部产品<b>共用同一个曝光目标 ' + fmt(t.impTargetMin) + ' – ' + fmt(t.impTargetMax) + '</b>，不按产品拆分；各产品表格里只展示其贡献量。</div>' +
      '<div class="line"><span class="scope-tag comment">口径 3 · 目标</span>' +
        '全项目总目标：<b>发帖 ' + fmt(t.targetPosts) + ' 篇</b> / <b>评论 ' + fmt(t.targetComments) + ' 条</b>，均按留存 7 天考核。' +
        '各产品「小项目标」只是内部分配额，<b>可灵活调整、允许加总不等于总目标</b>；整体达成率一律按总目标计算。</div>' +
      '<div class="line"><span class="scope-tag">口径 4 · 分开展示</span>' +
        'Post 与 Comment 在总览、产品进度块、分产品表格、留存结构、发布节奏、逐条明细中<b>全程分开统计与展示</b>，不做跨形式合并合计。</div>';
  }

  function goalFoot(items) {
    return '<div class="goal-foot">' + items.map(function (i) {
      return '<div><div class="k">' + i.k + '</div><div class="v ' + (i.cls || '') + '">' + i.v + '</div></div>';
    }).join('') + '</div>';
  }

  function renderGoals(t) {
    var impProgress = (t.impTargetMin && t.impressionsRetained) ? Math.min(1, t.impressionsRetained / t.impTargetMin) : 0;
    var cards = [
      {
        cls: '', kind: '📝 Post · 发帖 KPI 达成', chip: '总目标 ' + fmt(t.targetPosts) + ' 篇',
        value: fmt(t.postRetained), unit: '篇 · 已留存 7 天',
        sub: '<b>仅留存满 7 天计入 KPI</b> · 达成 <b>' + pct(t.postAchievement) + '</b>（' +
             fmt(t.postRetained) + ' ÷ ' + fmt(t.targetPosts) + '）<br>' +
             '实际发布 <b>' + fmt(t.posts) + '</b> 篇为过程量不计入；还差 <b>' + fmt(t.postGap) + '</b> 篇留存',
        bar: Math.min(1, t.postAchievement || 0),
        foot: [
          { k: '实际发布·过程', v: fmt(t.posts) },
          { k: '未满 7 天', v: fmt(t.postPending), cls: 'a' },
          { k: '已被删', v: fmt(t.postDeleted), cls: 'r' },
          { k: '待发布', v: fmt(t.postInReview) }
        ]
      },
      {
        cls: 'comment', kind: '💬 Comment · 评论 KPI 达成', chip: '总目标 ' + fmt(t.targetComments) + ' 条',
        value: fmt(t.commentRetained), unit: '条 · 已留存 7 天',
        sub: '<b>仅留存满 7 天计入 KPI</b> · 达成 <b>' + pct(t.commentAchievement) + '</b>（' +
             fmt(t.commentRetained) + ' ÷ ' + fmt(t.targetComments) + '）<br>' +
             '实际发布 <b>' + fmt(t.comments) + '</b> 条为过程量不计入；还差 <b>' + fmt(t.commentGap) + '</b> 条留存',
        bar: Math.min(1, t.commentAchievement || 0),
        foot: [
          { k: '实际发布·过程', v: fmt(t.comments) },
          { k: '未满 7 天', v: fmt(t.commentPending), cls: 'a' },
          { k: '已被删', v: fmt(t.commentDeleted), cls: 'r' },
          { k: '待发布', v: fmt(t.commentInReview) }
        ]
      },
      {
        cls: 'impressions', kind: '👁 留存帖曝光 · 仅 Post', chip: '全部产品共用目标',
        value: fmt(t.impressionsRetained), unit: 'views',
        sub: '共用目标 <b>' + fmt(t.impTargetMin) + ' – ' + fmt(t.impTargetMax) + '</b> · 进度 <b>' + pct(impProgress) + '</b><br>' +
             '仅 <b>已留存 7 天</b> Post 曝光计入 ÷ 共用目标下限 · <b>Comment 不计入</b>',
        bar: impProgress,
        foot: [
          { k: '计入 KPI 帖数', v: fmt(t.postRetained) },
          { k: '篇均曝光', v: t.postRetained ? fmt(Math.round(t.impressionsRetained / Math.max(1, countRetainedImpressions()))) : '—' },
          { k: '全部帖累计曝光', v: fmt(t.impressionsAll) },
          { k: 'Upvotes', v: fmt(t.upvotes) }
        ]
      }
    ];
    $('goalGrid').innerHTML = cards.map(function (c) {
      return '<div class="goal ' + c.cls + '">' +
        '<div class="goal-head"><span class="kind">' + c.kind + '</span><span class="chip">' + c.chip + '</span></div>' +
        '<div class="goal-big">' + c.value + '<span class="unit">' + c.unit + '</span></div>' +
        '<div class="goal-sub">' + c.sub + '</div>' +
        '<div class="goal-bar"><i style="width:' + (Math.max(0, c.bar) * 100).toFixed(1) + '%"></i></div>' +
        goalFoot(c.foot) + '</div>';
    }).join('');
  }

  function countRetainedImpressions() {
    return state.ds.records.filter(function (r) {
      return r.contentType === 'post' && r.status === 'published' && r.retention === 'retained' &&
        r.metrics && r.metrics.impressions !== null && r.metrics.impressions !== undefined && isFinite(r.metrics.impressions);
    }).length;
  }

  /* ---------- featured product progress cards ---------- */
  function pmetric(k, v, cls) {
    return '<div><span class="k">' + k + '</span><b class="' + (cls || '') + '">' + v + '</b></div>';
  }

  function pcardBlock(r, type, totalTarget) {
    var isPost = type === 'post', unit = isPost ? '篇' : '条';
    var hasTarget = r.target !== null && r.target !== undefined && Number(r.target) > 0;
    var target = hasTarget ? Number(r.target) : null;
    /* KPI 进度只认留存 7 天；发布量留作过程指标 */
    var ratio = hasTarget ? Math.min(1, r.retained / target)
      : (totalTarget ? Math.min(1, r.retained / totalTarget) : 0);
    var share = totalTarget ? r.retained / totalTarget : null;
    var rate = hasTarget
      ? '<span class="rate" style="color:' + rateColor(r.achievementRate) + '">' + pct(r.achievementRate, 0) + '</span>'
      : '<span class="rate muted">未设目标</span>';
    var note = hasTarget
      ? 'KPI 达成 = 已留存 7 天 <b>' + fmt(r.retained) + '</b> ÷ 小项目标 ' + fmt(target) + ' ' + unit +
        '；实际发布 ' + fmt(r.actual) + ' ' + unit + ' 不计入 KPI'
      : '未分配小项目标 · 已留存 7 天 <b>' + fmt(r.retained) + '</b> ' + unit +
        '，占全项目总目标 ' + fmt(totalTarget) + ' ' + unit + ' 的 <b>' + pct(share, 0) +
        '</b>，进度条按此比例显示（非达成率）；实际发布 ' + fmt(r.actual) + ' ' + unit + ' 不计入 KPI';
    var metrics =
      pmetric('实际发布·不计KPI', fmt(r.actual)) +
      pmetric('未满7天·观察中', fmt(r.pending), 'a') +
      pmetric('已被删·不计KPI', fmt(r.deleted), 'r') +
      pmetric('留存率（质量）', pct(r.retentionRate, 1)) +
      (isPost
        ? '<div class="wide"><span class="k">留存帖曝光 · 仅 Post（已留存7天）</span><b>' +
            (r.impressionsRetained ? fmt(r.impressionsRetained) : '—') + '</b></div>'
        : '<div class="wide note"><span class="k">评论无曝光数据，不参与曝光目标计算</span></div>');
    return '<div class="pblock ' + type + '">' +
      '<div class="pblock-head"><span class="tag">' +
        (isPost ? '📝 Post · 发帖' : '💬 Comment · 评论') + '</span>' +
        '<span class="target">小项目标 ' + (hasTarget ? fmt(target) + ' ' + unit : '未设置') + '</span></div>' +
      '<div class="pmain"><span class="big">' + fmt(r.retained) + '</span>' +
        '<span class="of">已留存 7 天 · 目标 ' + (hasTarget ? fmt(target) : '—') + ' ' + unit +
        (r.inReview ? ' · +' + r.inReview + ' 待发布' : '') + '</span>' + rate + '</div>' +
      '<div class="pbar"><i style="width:' + (Math.max(0, ratio) * 100).toFixed(1) + '%"></i></div>' +
      '<div class="prate-note">' + note + '</div>' +
      '<div class="pmetrics">' + metrics + '</div>' +
    '</div>';
  }

  function renderProductCards(agg) {
    var ids = featuredIds(), t = agg.totals;
    var html = ids.map(function (pid) {
      var prod = P.PRODUCTS.filter(function (p) { return p.id === pid; })[0];
      if (!prod) return '';
      var pr = agg.rows.filter(function (r) { return r.productId === pid && r.contentType === 'post'; })[0];
      var cr = agg.rows.filter(function (r) { return r.productId === pid && r.contentType === 'comment'; })[0];
      if (!pr || !cr) return '';
      return '<article class="pcard" style="--pc:' + prod.color + '">' +
        '<div class="pcard-head"><span class="pdot"></span><b>' + esc(prod.name) + '</b>' +
          '<span class="pshort">' + esc(prod.short) + '</span><span class="pchip">单独进度块</span></div>' +
        pcardBlock(pr, 'post', t.targetPosts) +
        pcardBlock(cr, 'comment', t.targetComments) +
      '</article>';
    }).filter(Boolean).join('');
    $('productGrid').innerHTML = html || '<p class="panel-sub">暂无重点产品数据</p>';
    var legacy = P.PRODUCTS.filter(function (p) { return ids.indexOf(p.id) < 0; })
      .map(function (p) { return p.name; }).join(' / ');
    $('productCardNote').innerHTML =
      '<b>读法：</b>每张卡片内 Post 与 Comment <b>各自独立、不合并</b>；' +
      '大数字与 KPI 达成率<b>一律按「已留存 7 天」计算</b>，实际发布仅为过程量、不计入 KPI。' +
      '只有 Post 区块有「留存帖曝光」，它是该产品对<b>全部产品共用曝光目标 ' + fmt(t.impTargetMin) + '–' + fmt(t.impTargetMax) +
      '</b>的贡献量，不是产品自己的目标。' +
      (legacy ? ' <b>' + esc(legacy) + '</b> 属量级较小 / 已结束投放的历史分组，不单独出块；' +
        '历史记录仍可通过上方开关在表格中展开，或在「发布明细」里按产品筛选查看。' : '');
  }

  /* two fully independent per-product tables */
  function renderTypeTable(type, agg) {
    var isPost = type === 'post', t = agg.totals;
    var rows = agg.rows.filter(function (r) { return r.contentType === type && isVisibleProduct(r.productId); });
    var pre = isPost ? 'post' : 'comment';
    var totalTarget = isPost ? t.targetPosts : t.targetComments;
    var totalActual = isPost ? t.posts : t.comments;               /* 过程量，不计入 KPI */
    var totalRetained = t[pre + 'Retained'];                        /* 计入 KPI */
    var html = '';

    rows.forEach(function (r) {
      var blank = r.actual === 0 && !r.target && !r.inReview;
      html += '<tr class="' + (blank ? 'zero-row' : '') + '">' +
        '<td class="left"><span class="prod-cell"><span class="dot" style="background:' + r.color + '"></span>' +
          '<b>' + esc(r.productName) + '</b></span></td>' +
        '<td class="target-cell">' + (r.target === null || r.target === undefined || r.target === '' ?
          '<span class="num-dim">—</span>' : '<b>' + fmt(r.target) + '</b>') + '</td>' +
        '<td class="num-strong">' + numCell(r.retained, 'rate-good') + '</td>' +
        '<td>' + (r.achievementRate === null ? '<span class="num-dim">—</span>' : miniBar(r.achievementRate)) + '</td>' +
        '<td><span class="num-dim">' + fmt(r.actual) + '</span>' +
          (r.inReview ? ' <span class="num-dim" style="font-size:10.5px">(+' + r.inReview + '待发)</span>' : '') + '</td>' +
        '<td>' + numCell(r.pending, 'rate-warn') + '</td>' +
        '<td>' + numCell(r.deleted, 'rate-bad') + '</td>' +
        '<td class="' + rateClass(r.retentionRate) + '">' + pct(r.retentionRate) + '</td>';
      if (isPost) {
        html += '<td>' + (r.impressionsRetained ? '<b>' + fmt(r.impressionsRetained) + '</b>' : '<span class="num-dim">—</span>') + '</td>' +
          '<td>' + (r.avgImpressions ? fmt(r.avgImpressions) : '<span class="num-dim">—</span>') + '</td>';
      }
      html += '</tr>';
    });

    html += '<tr class="total-row">' +
      '<td class="left"><b>全部合计</b> <span class="num-dim" style="font-weight:400">按全项目总目标</span></td>' +
      '<td><b>' + fmt(totalTarget) + '</b></td>' +
      '<td><b class="rate-good">' + fmt(totalRetained) + '</b></td>' +
      '<td><b>' + pct(totalTarget ? totalRetained / totalTarget : null) + '</b></td>' +
      '<td><span class="num-dim">' + fmt(totalActual) + '</span></td>' +
      '<td>' + fmt(t[pre + 'Pending']) + '</td>' +
      '<td>' + fmt(t[pre + 'Deleted']) + '</td>' +
      '<td>' + pct(t[pre + 'RetentionRate']) + '</td>';
    if (isPost) html += '<td><b>' + fmt(t.impressionsRetained) + '</b></td><td>—</td>';
    html += '</tr>';

    $(isPost ? 'postBody' : 'commentBody').innerHTML = html;

    var sub = isPost ? t.targetPostsSum : t.targetCommentsSum;
    var diff = (totalTarget || 0) - sub;
    var unit = isPost ? '篇' : '条';
    $(isPost ? 'postAllocNote' : 'commentAllocNote').innerHTML =
      '小项目标合计 <b>' + fmt(sub) + '</b> ' + unit + ' · 全项目总目标 <b>' + fmt(totalTarget) + '</b> ' + unit + ' · ' +
      (diff === 0 ? '当前一致。' :
        '<span class="warn">差额 ' + (diff > 0 ? '+' : '') + diff + ' ' + unit + '（' +
        (diff > 0 ? '未分配额度' : '超额分配') + '）</span>。') +
      '<b>KPI 达成率 = 已留存 7 天 ÷ 目标</b>（产品行按小项目标、合计行按全项目总目标）；' +
      '<b>实际发布是过程量，不计入 KPI</b>，未满 7 天、已被删、已审核待发布同样不计入。' +
      '「留存率」只是质量指标（已留存 ÷ [已留存 + 已被删]），不是 KPI 达成率。' +
      '小项目标可在后台灵活调整、不影响总目标。' +
      (isPost ? ' 曝光列仅为各产品贡献量，<b>不按产品拆分曝光目标</b>。' : ' <b>评论无曝光数据</b>，不参与曝光目标。') +
      (state.showLegacy ? '' : ' 当前仅列主力产品；<b>合计行为全项目口径（含 AMA 等历史产品）</b>，故可能大于上方可见行之和。');
  }

  function renderRetentionBars(type, agg) {
    var rows = agg.rows.filter(function (r) { return r.contentType === type; });
    var html = '';
    agg.products.forEach(function (p) {
      if (!isVisibleProduct(p.id)) return;
      var r = rows.filter(function (x) { return x.productId === p.id; })[0];
      if (!r) return;
      var tot = r.retained + r.pending + r.deleted;
      if (!tot) return;
      var w = function (n) { return (n / tot * 100).toFixed(1) + '%'; };
      html += '<div class="bar-row">' +
        '<div class="name"><span class="dot" style="background:' + r.color + '"></span>' + esc(r.productName) + '</div>' +
        '<div class="stack">' +
          '<span class="s-retained" style="width:' + w(r.retained) + '"></span>' +
          '<span class="s-pending" style="width:' + w(r.pending) + '"></span>' +
          '<span class="s-deleted" style="width:' + w(r.deleted) + '"></span>' +
        '</div>' +
        '<div class="figs"><b>' + r.retained + '</b> / ' + r.pending + ' / ' + r.deleted +
          ' <span style="color:var(--muted)">· ' + tot + '</span></div>' +
      '</div>';
    });
    $(type === 'post' ? 'postRetBars' : 'commentRetBars').innerHTML = html || '<p class="panel-sub">暂无已发布记录</p>';
  }

  function renderWeekChart(weeks) {
    if (!weeks.length) { $('weekChart').innerHTML = '<p class="panel-sub">暂无数据</p>'; return; }
    var max = 1;
    weeks.slice(-8).forEach(function (w) { max = Math.max(max, w.posts || 0, w.comments || 0); });
    $('weekChart').innerHTML = weeks.slice(-8).map(function (w) {
      var h = function (n) { return Math.max(2, Math.round((n || 0) / max * 108)); };
      return '<div class="chart-col">' +
        '<div class="val">留 ' + (w.postsRetained || 0) + ' / ' + (w.commentsRetained || 0) + '</div>' +
        '<div class="chart-bars">' +
          '<span class="pub-post" style="height:' + h(w.posts) + 'px"></span>' +
          '<span class="ret-post" style="height:' + h(w.postsRetained) + 'px"></span>' +
          '<span class="pub-comment" style="height:' + h(w.comments) + 'px"></span>' +
          '<span class="ret-comment" style="height:' + h(w.commentsRetained) + 'px"></span>' +
        '</div>' +
        '<div class="lab">' + shortDate(w.week) + ' 周</div>' +
      '</div>';
    }).join('');
  }

  function renderTracker(ds) {
    var list = ds.deletedTracker || [];
    $('trackerHint').textContent = list.length + ' 条删帖记录 · ' + (list[0] ? list[0].snapshot : '') + ' 快照 · 仅 Post · 不计入 KPI';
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

  /* ---------- detail table (tabbed by content type) ---------- */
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
    var fp = $('fProduct').value, fs = $('fStatus').value,
        fr = $('fRetention').value, q = $('fSearch').value.trim().toLowerCase();
    return ds.records.filter(function (r) {
      if (r.contentType !== state.detailType) return false;
      if (fp && r.productId !== fp) return false;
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

  var POST_HEAD = ['发布日期', '产品', '标题 / 内容摘要', 'Subreddit', '进度', '留存状态', '曝光', 'Upvotes', '评论数', '链接'];
  var COMMENT_HEAD = ['发布日期', '产品', '评论内容摘要', 'Subreddit', '进度', '留存状态', '评论链接', '原帖链接'];

  function renderDetail() {
    var isPost = state.detailType === 'post';
    var heads = isPost ? POST_HEAD : COMMENT_HEAD;
    $('detailHead').innerHTML = '<tr>' + heads.map(function (h, i) {
      return '<th class="' + (i < 6 || (!isPost && i >= 6) ? 'left' : '') + '">' + h + '</th>';
    }).join('') + '</tr>';
    Array.prototype.forEach.call(document.querySelectorAll('.detail-tab'), function (b) {
      b.classList.toggle('active', b.getAttribute('data-type') === state.detailType);
    });
    $('detailNote').innerHTML = isPost
      ? '当前为 <b>📝 发帖 Posts</b> 明细。<b>只有「已留存 7 天」的记录计入 KPI</b>，已发布但未满 7 天 / 已被删 / 已审核均不计入。曝光 / Upvotes / 评论数<b>仅 Post 发帖有数据</b>；曝光目标只汇总留存帖，且所有产品共用一个目标。'
      : '当前为 <b>💬 评论 Comments</b> 明细。<b>只有「已留存 7 天」的记录计入 KPI</b>；<b>评论没有曝光数据，也不参与曝光目标计算</b>，因此本表不含曝光列；查看曝光请切换到「📝 发帖 Posts」。';

    var all = filteredRecords();
    var shown = all.slice(0, state.detailLimit);
    $('detailCount').textContent = '共 ' + all.length + ' 条 · 显示 ' + shown.length + ' 条';
    if (!shown.length) {
      $('detailBody').innerHTML = '<tr><td colspan="' + heads.length + '" class="empty">没有匹配的记录</td></tr>';
      $('moreBox').hidden = true; return;
    }
    $('detailBody').innerHTML = shown.map(function (r) {
      var prod = (P.PRODUCTS.filter(function (p) { return p.id === r.productId; })[0] || { name: r.productRaw, color: '#94a3b8' });
      var title = r.title || r.body || '—';
      var t = title.length > 132 ? title.slice(0, 132) + '…' : title;
      var mainUrl = isPost ? r.urls.content : (r.urls.comment || r.urls.parent);
      var titleHtml = safeHref(mainUrl)
        ? '<a href="' + safeHref(mainUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(t) + '</a>' : esc(t);
      var html = '<tr>' +
        '<td class="left">' + shortDate(r.publishDate) + '</td>' +
        '<td class="left"><span class="prod-cell"><span class="dot" style="background:' + prod.color + '"></span>' + esc(prod.name) + '</span></td>' +
        '<td class="left title-cell">' + titleHtml + '</td>' +
        '<td class="left" style="font-size:11.5px">' + (r.subreddit ? esc(r.subreddit) : '<span class="num-dim">—</span>') + '</td>' +
        '<td class="left">' + (r.status === 'published' ? '<span class="badge retained" style="background:#eef3ff;color:#2f6bff">已发布</span>' : '<span class="badge review">已审核</span>') + '</td>' +
        '<td class="left">' + badge(r.retention, r.status) + '</td>';
      if (isPost) {
        html += '<td>' + (r.metrics.impressions !== null && r.metrics.impressions !== undefined ? fmt(r.metrics.impressions) : '<span class="num-dim">—</span>') + '</td>' +
          '<td>' + (r.metrics.upvotes !== null && r.metrics.upvotes !== undefined ? fmt(r.metrics.upvotes) : '<span class="num-dim">—</span>') + '</td>' +
          '<td>' + (r.metrics.commentsReceived !== null && r.metrics.commentsReceived !== undefined ? fmt(r.metrics.commentsReceived) : '<span class="num-dim">—</span>') + '</td>' +
          '<td class="left">' + extLink(r.urls.content, '原帖') + '</td>';
      } else {
        html += '<td class="left">' + extLink(r.urls.comment, '评论') + '</td>' +
          '<td class="left">' + extLink(r.urls.parent, '原帖') + '</td>';
      }
      return html + '</tr>';
    }).join('');
    $('moreBox').hidden = all.length <= state.detailLimit;
  }

  function renderFoot(ds) {
    var t = state.agg.totals;
    var subs = (ds.kpi.byProduct || []).map(function (x) {
      return x.label + ' ' + (x.posts === null ? '—' : x.posts) + '/' + (x.comments === null ? '—' : x.comments);
    }).join('、');
    var monthly = (ds.kpi.monthlyComments || []).map(function (m) { return m.month + '月 ' + m.comments + ' 条评论'; }).join('、');
    $('footNote').innerHTML =
      '<b>统计口径</b>' +
      '<ul>' +
      '<li><b>KPI 达成只认「已留存 7 天」</b>：当前发帖 <b>' + fmt(t.postRetained) + ' / ' + fmt(t.targetPosts) +
        '（' + pct(t.postAchievement) + '，还差 ' + fmt(t.postGap) + ' 篇）</b>、评论 <b>' + fmt(t.commentRetained) +
        ' / ' + fmt(t.targetComments) + '（' + pct(t.commentAchievement) + '，还差 ' + fmt(t.commentGap) +
        ' 条）</b>。达成率 = 已留存 7 天 ÷ 目标，合计行按全项目总目标、产品行按小项目标。<b>实际发布数只是过程量，不计入 KPI</b>；' +
        '未满 7 天为观察中（满 7 天且未被删后才计入）、已被删、已审核待发布也一律不计入。</li>' +
      '<li><b>Post 发帖与 Comment 评论全程分开统计</b>：总览卡片、主力产品进度块、分产品表格、留存结构、发布节奏、逐条明细均按内容形式独立呈现，不产生跨形式合并合计。</li>' +
      '<li><b>曝光（Total Impressions）仅统计已留存 7 天的 Post 发帖</b>：Comment 评论没有曝光数据，不参与曝光目标计算，也不出现在评论表格与评论明细中。' +
        '全部已发布帖累计曝光（含被删帖删前快照、未满 7 天帖）为 <b>' + fmt(t.impressionsAll) +
        '</b>，这部分<b>不计入曝光目标</b>。</li>' +
      '<li><b>曝光目标是全部产品共用的同一个目标 ' + fmt(t.impTargetMin) + '–' + fmt(t.impTargetMax) + '</b>，不按产品拆分；分产品表格中的曝光只是各产品对该共用目标的贡献量。达成进度 = 已留存 7 天 Post 曝光之和 ÷ 共用目标下限。</li>' +
      '<li><b>总目标为全项目口径</b>：发帖 <b>' + fmt(t.targetPosts) + '</b> 篇 / 评论 <b>' + fmt(t.targetComments) + '</b> 条，均按留存 7 天考核。分产品小项目标只是内部分配额，<b>可在后台灵活调整、允许加总不等于总目标</b>；当前小项合计发帖 ' + fmt(t.targetPostsSum) + ' / 评论 ' + fmt(t.targetCommentsSum) + '。整体达成率始终按总目标计算。</li>' +
      '<li>实际发布只计入进度为「已发布」的记录，仅用于观察投放节奏与工作量；「已审核」为待发布，单独标注。<b>留存率是质量指标</b> = 已留存 7 天 ÷ (已留存 7 天 + 已被删)，排除发布未满 7 天的观察中样本，<b>与 KPI 达成率不是同一个指标</b>。</li>' +
      '<li>当前小项目标拆解：<b>' + esc(subs) + '</b>（发帖/评论）。Hy4 Flash、AMA 系列如未单独设目标显示「—」；在后台「分产品小项目标」中可直接调整。' + (monthly ? ' 月度评论目标：' + esc(monthly) + '。' : '') + '</li>' +
      '<li><b>主力产品单独进度块</b>：' + esc(featuredIds().map(function (id) {
        var p = P.PRODUCTS.filter(function (x) { return x.id === id; })[0];
        return p ? p.name : id;
      }).join(' / ')) + ' 各有独立卡片，卡内 Post 与 Comment 分开。AMA / AMA 预热 / 其他为量级小或已结束投放的历史分组，默认不单独出块、在分产品表与留存图中收起；<b>历史数据未被删除</b>，可用看板开关展开表格或在「发布明细」按产品筛选查看。哪些产品单独出块可在后台「分产品小项目标」中勾选。</li>' +
      '<li><b>删帖补发追踪为页面最底部的附录</b>：仅涉及 Post 发帖，记录删前快照与补发状态。已删帖<b>不计入 KPI</b>；补发的新帖也须重新留存满 7 天才计入达成。</li>' +
      '<li>累计互动：Upvotes <b>' + fmt(t.upvotes) + '</b>，帖子收到评论 <b>' + fmt(t.commentsReceived) + '</b>（均为 Post 口径，含未留存帖）。</li>' +
      '<li>数据来源：' + esc(ds.meta.source_file || '—') + ' · 生成时间 ' + esc((ds.meta.generated_at || '').slice(0, 19).replace('T', ' ')) + ' UTC · 页面打开 / 刷新 / 每 2 分钟自动拉取加密数据文件，更新数据并发布后看板自动同步。</li>' +
      '</ul>';
  }

  /* ---------- events ---------- */
  document.addEventListener('DOMContentLoaded', function () {
    $('unlockBtn').addEventListener('click', doUnlock);
    $('pw').addEventListener('keydown', function (e) { if (e.key === 'Enter') doUnlock(); });
    $('refreshBtn').addEventListener('click', function () { refresh(false); });
    $('lockBtn').addEventListener('click', function () { sessionStorage.clear(); location.reload(); });
    $('legacyToggle').addEventListener('click', function () {
      state.showLegacy = !state.showLegacy;
      var b = $('legacyToggle');
      b.setAttribute('aria-pressed', String(state.showLegacy));
      b.textContent = state.showLegacy ? '－ 收起 AMA 等历史产品' : '＋ 在表格中显示 AMA 等历史产品';
      renderTypeTable('post', state.agg);
      renderTypeTable('comment', state.agg);
      renderRetentionBars('post', state.agg);
      renderRetentionBars('comment', state.agg);
    });
    Array.prototype.forEach.call(document.querySelectorAll('.detail-tab'), function (b) {
      b.addEventListener('click', function () {
        state.detailType = b.getAttribute('data-type');
        state.detailLimit = 25;
        renderDetail();
      });
    });
    ['fProduct', 'fStatus', 'fRetention'].forEach(function (id) {
      $(id).addEventListener('change', function () { state.detailLimit = 25; renderDetail(); });
    });
    $('fSearch').addEventListener('input', function () { state.detailLimit = 25; renderDetail(); });
    $('moreBtn').addEventListener('click', function () { state.detailLimit += 25; renderDetail(); });
    boot();
    setInterval(function () { if (state.keyBytes) refresh(true); }, 120000);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && state.keyBytes) refresh(true);
    });
  });
})();
