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
 *     progress cards, retention charts and the detail table.
 *  5. Deleted-post tracking is an appendix at the very bottom of the page.
 *  6. AMA / AMA 预热 are campaign buckets, not products: hidden by default and
 *     labelled "活动" in the UI. The detail table supports column sorting and
 *     an "总互动" column (upvotes + comments received, posts only).
 */
(function () {
  'use strict';

  /* Guard against a stale cached index.html paired with a newer app.js:
     one cache-busting reload repairs the mismatch, and the session flag
     prevents a reload loop if the HTML really is that old. */
  if (!document.getElementById('fSort')) {
    if (!sessionStorage.getItem('hy4_dom_fix')) {
      sessionStorage.setItem('hy4_dom_fix', '1');
      location.replace(location.pathname + '?_fix=' + Date.now());
      return;
    }
  }

  var P = window.HY4Pipeline;
  var SESSION_KEY = 'hy4_dash_key';
  var SESSION_SALT = 'hy4_dash_salt';
  var DATA_URL = 'data.enc';
  var state = {
    ds: null, agg: null, keyBytes: null, blob: '',
    detailLimit: 25, detailType: 'post', showLegacy: false,
    sortKey: 'date', sortDir: 'desc'
  };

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
    renderGoals(state.agg.totals);
    renderProductCards(state.agg);
    renderRetentionBars('post', state.agg);
    renderRetentionBars('comment', state.agg);
    renderTracker(ds);
    initFilters(ds);
    renderDetail();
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
        sub: '达成 <b>' + pct(t.postAchievement) + '</b>（' + fmt(t.postRetained) + ' ÷ ' + fmt(t.targetPosts) + '）· 还差 <b>' + fmt(t.postGap) + '</b> 篇',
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
        sub: '达成 <b>' + pct(t.commentAchievement) + '</b>（' + fmt(t.commentRetained) + ' ÷ ' + fmt(t.targetComments) + '）· 还差 <b>' + fmt(t.commentGap) + '</b> 条',
        bar: Math.min(1, t.commentAchievement || 0),
        foot: [
          { k: '实际发布·过程', v: fmt(t.comments) },
          { k: '未满 7 天', v: fmt(t.commentPending), cls: 'a' },
          { k: '已被删', v: fmt(t.commentDeleted), cls: 'r' },
          { k: '待发布', v: fmt(t.commentInReview) }
        ]
      },
      {
        cls: 'impressions', kind: '👁 留存帖曝光 · 仅 Post', chip: '全项目共用目标',
        value: fmt(t.impressionsRetained), unit: 'views',
        sub: '共用目标 <b>' + fmt(t.impTargetMin) + ' – ' + fmt(t.impTargetMax) + '</b> · 进度 <b>' + pct(impProgress) + '</b>',
        bar: impProgress,
        foot: [
          { k: '已留存 7 天帖', v: fmt(t.postRetained) },
          { k: '有曝光数据', v: fmt(countRetainedImpressions()) },
          { k: '篇均曝光', v: t.postRetained ? fmt(Math.round(t.impressionsRetained / Math.max(1, countRetainedImpressions()))) : '—' },
          { k: '留存帖 Upvotes', v: fmt(t.upvotesRetained) }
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
    var rate = hasTarget
      ? '<span class="rate" style="color:' + rateColor(r.achievementRate) + '">' + pct(r.achievementRate, 0) + '</span>'
      : '<span class="rate muted">未设目标</span>';
    var metrics =
      pmetric('实际发布', fmt(r.actual)) +
      pmetric('未满 7 天', fmt(r.pending), 'a') +
      pmetric('已被删', fmt(r.deleted), 'r') +
      pmetric('留存率', pct(r.retentionRate, 1)) +
      (isPost
        ? '<div class="wide"><span class="k">留存帖曝光</span><b>' +
            (r.impressionsRetained ? fmt(r.impressionsRetained) : '—') + '</b></div>'
        : '<div class="wide"><span class="k">待发布</span><b>' + fmt(r.inReview || 0) + '</b></div>');
    return '<div class="pblock ' + type + '">' +
      '<div class="pblock-head"><span class="tag">' +
        (isPost ? '📝 Post · 发帖' : '💬 Comment · 评论') + '</span>' +
        '<span class="target">小项目标 ' + (hasTarget ? fmt(target) + ' ' + unit : '未设置') + '</span></div>' +
      '<div class="pmain"><span class="big">' + fmt(r.retained) + '</span>' +
        '<span class="of">已留存 7 天 · 目标 ' + (hasTarget ? fmt(target) : '—') + ' ' + unit +
        (r.inReview ? ' · +' + r.inReview + ' 待发布' : '') + '</span>' + rate + '</div>' +
      '<div class="pbar"><i style="width:' + (Math.max(0, ratio) * 100).toFixed(1) + '%"></i></div>' +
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
          '<span class="pshort">' + esc(prod.short) + '</span></div>' +
        pcardBlock(pr, 'post', t.targetPosts) +
        pcardBlock(cr, 'comment', t.targetComments) +
      '</article>';
    }).filter(Boolean).join('');
    $('productGrid').innerHTML = html || '<p class="panel-sub">暂无重点产品数据</p>';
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

  /* Appendix order: 待补发 → 不补发 → 已补发; newest date first inside each
   * group. Undated rows go last within their own group. Stable by view index. */
  var TRACKER_STATUS_ORDER = { pending: 0, dropped: 1, reposted: 2 };
  function trackerDateKey(t) {
    var m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(String((t && t.publishDate) || '').trim());
    return m ? m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2) : '';
  }
  function sortTracker(list) {
    return list.map(function (t, i) { return { t: t, i: i }; }).sort(function (a, b) {
      var sa = TRACKER_STATUS_ORDER[a.t.repostStatus || 'pending'],
          sb = TRACKER_STATUS_ORDER[b.t.repostStatus || 'pending'];
      if (sa === undefined) sa = 0;
      if (sb === undefined) sb = 0;
      if (sa !== sb) return sa - sb;
      var da = trackerDateKey(a.t), db = trackerDateKey(b.t);
      if (da === db) return a.i - b.i;
      if (!da) return 1;
      if (!db) return -1;
      return da < db ? 1 : -1;
    }).map(function (x) { return x.t; });
  }
  function renderTracker(ds) {
    /* 附录覆盖全部被删 Post：Excel 台账 + 主表里尚未登记的条目自动同步 */
    var list = sortTracker(P.buildTrackerView(ds));
    var c = { pending: 0, reposted: 0, dropped: 0 };
    list.forEach(function (t) { c[t.repostStatus || 'pending']++; });
    $('trackerSummary').textContent = '共 ' + list.length + ' 条 · 待补发 ' + c.pending +
      ' · 已补发 ' + c.reposted + ' · 不补发 ' + c.dropped;
    if (!list.length) { $('trackerBody').innerHTML = '<tr><td colspan="7" class="empty">暂无删帖记录</td></tr>'; return; }
    $('trackerBody').innerHTML = list.map(function (t) {
      var prod = (P.PRODUCTS.filter(function (p) { return p.id === t.productId; })[0] || { name: t.productRaw });
      var st = t.repostStatus || 'pending';
      var badge = st === 'reposted' ? '<span class="badge reposted">已补发</span>'
        : st === 'dropped' ? '<span class="badge review">不补发</span>'
          : '<span class="badge deleted">已被删 · 待补发</span>';
      var ref = String(t.repostRef || '').trim();
      var refHtml = ref ? (/^https?:\/\//i.test(ref)
        ? ' · ' + extLink(ref, '补发')
        : ' · 补发 <b>' + esc(ref) + '</b>') : '';
      var noteHtml = t.note ? '<div class="dim" style="margin-top:3px">' + esc(t.note) + '</div>' : '';
      var newTitle = String(t.repostTitle || '').trim();
      var newTitleHtml = newTitle ? '<div class="tracker-new-title">↳ 补发改为 ' + esc(newTitle) + '</div>' : '';
      return '<tr>' +
        '<td class="left"><span class="prod-cell"><span class="dot" style="background:' + (prod.color || '#94a3b8') + '"></span>' + esc(prod.name) + '</span></td>' +
        '<td class="left title-cell">' + esc(t.title || '—') + newTitleHtml + '</td>' +
        '<td class="left" style="font-size:11.5px">' + esc(t.subreddit || '—') + '</td>' +
        '<td>' + shortDate(t.publishDate) + '</td>' +
        '<td>' + (t.metrics && t.metrics.impressions ? fmt(t.metrics.impressions) : '<span class="num-dim">—</span>') + '</td>' +
        '<td class="left">' + badge + noteHtml + '</td>' +
        '<td class="left">' + extLink(t.url, '原帖') + refHtml + '</td>' +
      '</tr>';
    }).join('');
  }

  /* ---------- detail table (tabbed by content type) ---------- */
  function initFilters(ds) {
    var sel = $('fProduct');
    var current = sel.value;
    var used = {};
    ds.records.forEach(function (r) { used[r.productId] = 1; });
    sel.innerHTML = '<option value="">全部产品 / 活动</option>' + P.PRODUCTS.filter(function (p) { return used[p.id]; })
      .map(function (p) { return '<option value="' + p.id + '">' + esc(p.name) + '</option>'; }).join('');
    sel.value = current;
  }

  function metricNum(m, k) {
    var v = m ? m[k] : null;
    return (v === null || v === undefined || !isFinite(v)) ? null : Number(v);
  }
  /* Upvotes + 收到的评论数 = 总互动；两者都没采集时返回 null（不是 0） */
  function engagementOf(r) {
    var u = metricNum(r.metrics, 'upvotes'), c = metricNum(r.metrics, 'commentsReceived');
    if (u === null && c === null) return null;
    return (u || 0) + (c || 0);
  }
  function effectiveSortKey() {
    return state.detailType === 'post' ? state.sortKey : 'date';
  }
  function sortValue(r, key) {
    if (key === 'date') return r.publishDate || '';
    if (key === 'engagement') return engagementOf(r);
    if (key === 'impressions') return metricNum(r.metrics, 'impressions');
    if (key === 'upvotes') return metricNum(r.metrics, 'upvotes');
    if (key === 'comments') return metricNum(r.metrics, 'commentsReceived');
    return null;
  }
  function sortRecords(list, key, dir) {
    var d = dir === 'asc' ? 1 : -1;
    return list.slice().sort(function (a, b) {
      var va = sortValue(a, key), vb = sortValue(b, key);
      var na = va === null || va === undefined || va === '';
      var nb = vb === null || vb === undefined || vb === '';
      if (na && nb) return b.id.localeCompare(a.id);
      if (na) return 1;                       /* 未采集的空值永远排最后 */
      if (nb) return -1;
      var cmp = typeof va === 'string' ? va.localeCompare(vb) : (va - vb);
      return (cmp ? cmp * d : 0) || b.id.localeCompare(a.id);
    });
  }

  function filteredRecords() {
    var ds = state.ds;
    var fp = $('fProduct').value, fs = $('fStatus').value,
        fr = $('fRetention').value, q = $('fSearch').value.trim().toLowerCase();
    var list = ds.records.filter(function (r) {
      if (r.contentType !== state.detailType) return false;
      if (fp && r.productId !== fp) return false;
      if (fs && r.status !== fs) return false;
      if (fr && !(r.status === 'published' && r.retention === fr)) return false;
      if (q) {
        var hay = (r.title + ' ' + r.body + ' ' + r.subreddit + ' ' + r.productRaw).toLowerCase();
        if (hay.indexOf(q) < 0) return false;
      }
      return true;
    });
    return sortRecords(list, effectiveSortKey(), state.sortDir);
  }

  var POST_HEAD = [
    { label: '发布日期', key: 'date', left: true },
    { label: '产品 / 活动', left: true },
    { label: '标题 / 内容摘要', left: true },
    { label: 'Subreddit', left: true },
    { label: '进度', left: true },
    { label: '留存状态', left: true },
    { label: '曝光', key: 'impressions' },
    { label: 'Upvotes', key: 'upvotes' },
    { label: '评论数', key: 'comments' },
    { label: '总互动', key: 'engagement' },
    { label: '链接', left: true }
  ];
  var COMMENT_HEAD = [
    { label: '发布日期', key: 'date', left: true },
    { label: '产品 / 活动', left: true },
    { label: '评论内容摘要', left: true },
    { label: 'Subreddit', left: true },
    { label: '进度', left: true },
    { label: '留存状态', left: true },
    { label: '评论链接', left: true },
    { label: '原帖链接', left: true }
  ];

  function syncSortUI() {
    var sel = $('fSort'), isPost = state.detailType === 'post', key = effectiveSortKey();
    Array.prototype.forEach.call(sel.options, function (o) {
      o.disabled = !isPost && o.value !== 'date';
    });
    sel.value = key;
    var desc = state.sortDir === 'desc';
    $('fSortDir').textContent = key === 'date'
      ? (desc ? '↓ 最新在前' : '↑ 最早在前')
      : (desc ? '↓ 从高到低' : '↑ 从低到高');
    $('fSortDir').setAttribute('aria-label', desc ? '当前降序，点击改为升序' : '当前升序，点击改为降序');
  }

  function renderDetail() {
    var isPost = state.detailType === 'post';
    var heads = isPost ? POST_HEAD : COMMENT_HEAD;
    var activeKey = effectiveSortKey();
    $('detailHead').innerHTML = '<tr>' + heads.map(function (h) {
      var sortable = !!h.key, active = sortable && h.key === activeKey;
      return '<th class="' + (h.left ? 'left ' : '') + (sortable ? 'sortable ' : '') +
        (active ? 'sort-active' : '') + '"' +
        (sortable ? ' data-sort="' + h.key + '" title="点击按此列排序"' : '') + '>' +
        esc(h.label) + (active ? '<span class="sort-arrow">' + (state.sortDir === 'desc' ? '↓' : '↑') + '</span>' : '') +
        '</th>';
    }).join('') + '</tr>';
    Array.prototype.forEach.call(document.querySelectorAll('.detail-tab'), function (b) {
      b.classList.toggle('active', b.getAttribute('data-type') === state.detailType);
    });
    syncSortUI();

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
        var eng = engagementOf(r);
        var impRaw = r.metrics.impressions;
        var impDim = impRaw !== null && impRaw !== undefined &&
          !(r.status === 'published' && r.retention === 'retained');
        html += '<td' + (impDim ? ' class="imp-excluded"' : '') + '>' +
          (impRaw !== null && impRaw !== undefined ? fmt(impRaw) : '<span class="num-dim">—</span>') + '</td>' +
          '<td>' + (r.metrics.upvotes !== null && r.metrics.upvotes !== undefined ? fmt(r.metrics.upvotes) : '<span class="num-dim">—</span>') + '</td>' +
          '<td>' + (r.metrics.commentsReceived !== null && r.metrics.commentsReceived !== undefined ? fmt(r.metrics.commentsReceived) : '<span class="num-dim">—</span>') + '</td>' +
          '<td>' + (eng === null ? '<span class="num-dim">—</span>' : '<b class="eng-cell">' + fmt(eng) + '</b>') + '</td>' +
          '<td class="left">' + extLink(r.urls.content, '原帖') + '</td>';
      } else {
        html += '<td class="left">' + extLink(r.urls.comment, '评论') + '</td>' +
          '<td class="left">' + extLink(r.urls.parent, '原帖') + '</td>';
      }
      return html + '</tr>';
    }).join('');
    $('moreBox').hidden = all.length <= state.detailLimit;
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
      b.textContent = state.showLegacy ? '－ 隐藏 AMA 等活动' : '＋ 显示 AMA 等活动';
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
    $('fSort').addEventListener('change', function () {
      var next = this.value;
      if (next !== state.sortKey) state.sortDir = 'desc';   /* 换字段默认从高到低 / 最新在前 */
      state.sortKey = next;
      state.detailLimit = 25;
      renderDetail();
    });
    $('fSortDir').addEventListener('click', function () {
      state.sortDir = state.sortDir === 'desc' ? 'asc' : 'desc';
      state.detailLimit = 25;
      renderDetail();
    });
    $('detailHead').addEventListener('click', function (e) {
      var th = e.target.closest('th[data-sort]');
      if (!th) return;
      var key = th.getAttribute('data-sort');
      if (key === effectiveSortKey()) state.sortDir = state.sortDir === 'desc' ? 'asc' : 'desc';
      else { state.sortKey = key; state.sortDir = 'desc'; }
      state.detailLimit = 25;
      renderDetail();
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
