/* HY4 Reddit Dashboard - data update console */
(function () {
  'use strict';
  var P = window.HY4Pipeline;
  var state = {
    unlocked: false, ds: null, keyBytes: null, saltBytes: null, blob: '',
    kpiDirty: false, keyById: {}, editLimit: 20
  };
  var $ = function (id) { return document.getElementById(id); };
  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function msg(id, text, cls) { var e = $(id); e.textContent = text; e.className = 'msg ' + (cls || 'info'); }
  function toast(t) {
    var e = $('toast'); e.textContent = t; e.classList.add('show');
    clearTimeout(e._t); e._t = setTimeout(function () { e.classList.remove('show'); }, 2800);
  }
  function fmt(n) { return (n === null || n === undefined || !isFinite(n)) ? '—' : Number(n).toLocaleString('en-US'); }

  /* ---------- manual correction layer ----------
   * Corrections are stored in meta.corrections and re-applied whenever a new
   * Excel file is parsed, so a fixed cell is never silently overwritten.
   * key = contentType + normalized original title (stable across re-parsing).
   */
  var PRODUCT_OPTS = [
    ['hy4_ga', 'Hy4 正式版'], ['hy4_flash', 'Hy4 Flash'], ['workbuddy', 'WorkBuddy'],
    ['ama', 'AMA'], ['ama_preheat', 'AMA 预热'], ['other', '其他']
  ];
  var STATUS_OPTS = [['published', '已发布'], ['in_review', '已审核'], ['draft', '草稿']];
  var RET_OPTS = [['retained', '已留存7天'], ['pending', '未满7天'], ['deleted', '已被删']];
  var FIELD_LABEL = {
    productId: '产品', title: '标题', subreddit: '版块', status: '进度',
    retention: '留存状态', publishDate: '发布日期', impressions: '曝光',
    upvotes: 'Upvotes', commentsReceived: '评论数', contentUrl: '内容链接', parentUrl: '原帖链接'
  };

  function normKey(r) {
    var base = String(r.title || r.body || '').toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5]/g, '').slice(0, 70);
    if (!base) base = 'row' + (r.source && r.source.row || 0) + '_' + (r.publishDate || '') + '_' + (r.subreddit || '');
    return (r.contentType || '') + '|' + base;
  }
  function buildKeyIndex() {
    state.keyById = {};
    (state.ds.records || []).forEach(function (r) { state.keyById[r.id] = normKey(r); });
  }
  function corrections() {
    if (!state.ds.meta) state.ds.meta = {};
    if (!Array.isArray(state.ds.meta.corrections)) state.ds.meta.corrections = [];
    return state.ds.meta.corrections;
  }
  function correctionsMap() {
    var m = {}; corrections().forEach(function (c) { m[c.key] = c; }); return m;
  }
  function toNumOrNull(v) {
    if (v === '' || v === null || v === undefined) return null;
    var n = Number(String(v).replace(/[,，\s]/g, ''));
    return isFinite(n) ? n : null;
  }
  function readField(rec, field) {
    switch (field) {
      case 'productId': return rec.productId;
      case 'title': return rec.title || '';
      case 'subreddit': return rec.subreddit || '';
      case 'status': return rec.status;
      case 'retention': return rec.retention;
      case 'publishDate': return rec.publishDate || '';
      case 'impressions': return rec.metrics && rec.metrics.impressions !== null && rec.metrics.impressions !== undefined ? rec.metrics.impressions : '';
      case 'upvotes': return rec.metrics && rec.metrics.upvotes !== null && rec.metrics.upvotes !== undefined ? rec.metrics.upvotes : '';
      case 'commentsReceived': return rec.metrics && rec.metrics.commentsReceived !== null && rec.metrics.commentsReceived !== undefined ? rec.metrics.commentsReceived : '';
      case 'contentUrl': return rec.contentType === 'post' ? (rec.urls && rec.urls.content || '') : (rec.urls && rec.urls.comment || '');
      case 'parentUrl': return rec.urls && rec.urls.parent || '';
      default: return '';
    }
  }
  function writeField(rec, field, raw) {
    if (!rec.metrics) rec.metrics = { upvotes: null, commentsReceived: null, impressions: null };
    if (!rec.urls) rec.urls = { content: '', parent: '', comment: '' };
    switch (field) {
      case 'productId':
        rec.productId = raw;
        PRODUCT_OPTS.forEach(function (o) { if (o[0] === raw) rec.productRaw = o[1]; });
        break;
      case 'title':
        rec.title = String(raw || '');
        if (rec.contentType === 'comment') rec.body = String(raw || '');
        break;
      case 'subreddit': rec.subreddit = String(raw || ''); break;
      case 'status': rec.status = raw; break;
      case 'retention': rec.retention = raw; break;
      case 'publishDate': rec.publishDate = raw || null; break;
      case 'impressions': rec.metrics.impressions = toNumOrNull(raw); break;
      case 'upvotes': rec.metrics.upvotes = toNumOrNull(raw); break;
      case 'commentsReceived': rec.metrics.commentsReceived = toNumOrNull(raw); break;
      case 'contentUrl':
        if (rec.contentType === 'post') rec.urls.content = String(raw || '');
        else { rec.urls.comment = String(raw || ''); rec.urls.content = String(raw || ''); }
        break;
      case 'parentUrl': rec.urls.parent = String(raw || ''); break;
    }
  }
  function applyFields(rec, fields) {
    Object.keys(fields || {}).forEach(function (f) { writeField(rec, f, fields[f]); });
  }
  function saveCorrection(rec, field, raw) {
    var key = state.keyById[rec.id] || normKey(rec);
    var list = corrections(), item = null;
    for (var i = 0; i < list.length; i++) { if (list[i].key === key && !list[i].deleted) { item = list[i]; break; } }
    if (!item) { item = { key: key, fields: {} }; list.push(item); }
    item.fields[field] = raw;
    if (item.isNew && item.record) writeField(item.record, field, raw);
  }
  function reapplyCorrections(newDs, list) {
    if (!list || !list.length) return 0;
    newDs.meta = newDs.meta || {};
    newDs.meta.corrections = JSON.parse(JSON.stringify(list));
    var applied = 0;
    list.forEach(function (c) {
      if (c.deleted) {
        var before = newDs.records.length;
        newDs.records = newDs.records.filter(function (r) { return normKey(r) !== c.key; });
        if (newDs.records.length < before) applied++;
        return;
      }
      var target = null;
      for (var i = 0; i < newDs.records.length; i++) {
        if (normKey(newDs.records[i]) === c.key) { target = newDs.records[i]; break; }
      }
      if (!target && c.isNew && c.record) {
        var dup = newDs.records.some(function (r) { return normKey(r) === c.key; });
        if (!dup) { newDs.records.unshift(JSON.parse(JSON.stringify(c.record))); applied++; }
        return;
      }
      if (target && c.fields) { applyFields(target, c.fields); applied++; }
    });
    return applied;
  }

  async function fetchBlob() {
    var r = await fetch('data.enc?v=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) throw new Error('读取 data.enc 失败 (HTTP ' + r.status + ')');
    return (await r.text()).trim();
  }

  /* ---------- step 1 : unlock ---------- */
  async function unlock() {
    var pw = $('adminPw').value;
    if (!pw) { msg('unlockMsg', '请输入当前访问密码', 'err'); return; }
    $('unlockAdmin').disabled = true;
    msg('unlockMsg', '正在解密…', 'info');
    try {
      var blob = await fetchBlob();
      var res = await P.unlock(blob, pw);
      state.blob = blob;
      state.ds = res.data;
      state.keyBytes = P.helpers.b64ToBytes(res.keyB64);
      state.saltBytes = P.parseBlob(blob).salt;
      state.unlocked = true;
      $('step2').hidden = false; $('stepCorrect').hidden = false; $('step3').hidden = false;
      msg('unlockMsg', '✓ 解锁成功，已载入 ' + state.ds.records.length + ' 条记录', 'ok');
      initEditFilters();
      buildKeyIndex();
      fillKpiInputs();
      preview();
      renderEditTable();
    } catch (e) {
      msg('unlockMsg', '✗ ' + (e.message || '解锁失败'), 'err');
    }
    $('unlockAdmin').disabled = false;
  }

  function fillKpiInputs() {
    var k = state.ds.kpi && state.ds.kpi.total || {};
    $('kpiPosts').value = k.posts === null || k.posts === undefined ? '' : k.posts;
    $('kpiComments').value = k.comments === null || k.comments === undefined ? '' : k.comments;
    $('kpiImpMin').value = k.impressions_min ? k.impressions_min / 10000 : '';
    $('kpiImpMax').value = k.impressions_max ? k.impressions_max / 10000 : '';
    renderSubTargets();
    state.kpiDirty = false;
  }

  /* Flexible per-product sub-targets. They are only an internal allocation:
   * they may be changed freely and need not add up to the fixed overall target. */
  function currentFeatured() {
    var f = state.ds && state.ds.kpi && state.ds.kpi.featured;
    return Array.isArray(f) ? f.slice() : P.FEATURED_PRODUCTS.slice();
  }
  function collectFeatured() {
    var boxes = document.querySelectorAll('.featured-input');
    if (!boxes.length) return null;
    var out = [];
    Array.prototype.forEach.call(boxes, function (b) {
      if (b.checked) out.push(b.getAttribute('data-pid'));
    });
    return out;
  }
  function renderSubTargets() {
    var map = {}, labels = {};
    ((state.ds && state.ds.kpi && state.ds.kpi.byProduct) || []).forEach(function (k) {
      map[k.productId] = k; labels[k.productId] = k.label;
    });
    var featured = currentFeatured();
    $('subTargetBody').innerHTML = P.PRODUCTS.map(function (p) {
      var k = map[p.id] || {};
      var pv = (k.posts === null || k.posts === undefined) ? '' : k.posts;
      var cv = (k.comments === null || k.comments === undefined) ? '' : k.comments;
      var on = featured.indexOf(p.id) >= 0;
      return '<tr' + (map[p.id] ? '' : ' class="sub-empty"') + '>' +
        '<td class="left"><span class="prod-cell"><span class="dot" style="background:' + p.color + '"></span>' +
        esc(p.name) + '</span></td>' +
        '<td><input class="sub-input" type="number" min="0" data-pid="' + p.id + '" data-kind="posts" value="' + pv + '" placeholder="—"></td>' +
        '<td><input class="sub-input" type="number" min="0" data-pid="' + p.id + '" data-kind="comments" value="' + cv + '" placeholder="—"></td>' +
        '<td><label class="featured-check"><input class="featured-input" type="checkbox" data-pid="' + p.id + '"' +
          (on ? ' checked' : '') + '><span>' + (on ? '显示' : '收起') + '</span></label></td>' +
        '</tr>';
    }).join('');
    updateSubNote();
  }

  function updateSubNote() {
    var ps = 0, cs = 0;
    Array.prototype.forEach.call(document.querySelectorAll('.sub-input'), function (i) {
      var v = Number(i.value);
      if (i.value !== '' && isFinite(v)) { if (i.getAttribute('data-kind') === 'posts') ps += v; else cs += v; }
    });
    var tp = Number($('kpiPosts').value) || 0, tc = Number($('kpiComments').value) || 0;
    var dp = tp - ps, dc = tc - cs;
    function diffText(d, label) {
      if (!d) return '';
      return label + ' ' + (d > 0 ? '+' : '') + d + (d > 0 ? ' 未分配额度' : ' 超额分配');
    }
    var diffs = [diffText(dp, '发帖'), diffText(dc, '评论')].filter(Boolean);
    var nChecked = document.querySelectorAll('.featured-input:checked').length;
    $('subTargetNote').innerHTML = '小项合计：发帖 <b>' + fmt(ps) + '</b> 篇 / 评论 <b>' + fmt(cs) + '</b> 条' +
      ' · 全项目总目标：发帖 <b>' + fmt(tp) + '</b> / 评论 <b>' + fmt(tc) + '</b>' +
      (diffs.length ? ' · <b>差额</b> ' + diffs.join(' / ') + '（不影响总目标；看板 KPI 达成率按「已留存 7 天 ÷ 目标」计算，实际发布不计入）'
        : ' · 当前小项与总目标一致') +
      ' · 单独进度卡 <b>' + nChecked + '</b> 个产品（未勾选的在表格与留存图中默认收起，数据不删除）';
  }

  /* ---------- step 2 : load data ---------- */
  function applyKpiFromInputs(ds) {
    if (!state.kpiDirty) return ds;
    if (!ds.kpi) ds.kpi = { total: {}, byProduct: [], monthlyComments: [] };
    if (!ds.kpi.total) ds.kpi.total = {};
    var t = ds.kpi.total;
    var p = Number($('kpiPosts').value), c = Number($('kpiComments').value);
    var lo = Number($('kpiImpMin').value), hi = Number($('kpiImpMax').value);
    if ($('kpiPosts').value !== '' && isFinite(p)) t.posts = p;
    if ($('kpiComments').value !== '' && isFinite(c)) t.comments = c;
    if ($('kpiImpMin').value !== '' && isFinite(lo)) t.impressions_min = Math.round(lo * 10000);
    if ($('kpiImpMax').value !== '' && isFinite(hi)) t.impressions_max = Math.round(hi * 10000);

    var inputs = document.querySelectorAll('.sub-input');
    if (inputs.length) {
      var byP = [], seen = {};
      Array.prototype.forEach.call(inputs, function (i) {
        var pid = i.getAttribute('data-pid');
        if (seen[pid]) return;
        seen[pid] = 1;
        var pi = document.querySelector('.sub-input[data-pid="' + pid + '"][data-kind="posts"]');
        var ci = document.querySelector('.sub-input[data-pid="' + pid + '"][data-kind="comments"]');
        var pv = (pi && pi.value !== '' && isFinite(Number(pi.value))) ? Number(pi.value) : null;
        var cv = (ci && ci.value !== '' && isFinite(Number(ci.value))) ? Number(ci.value) : null;
        if (pv === null && cv === null) return;
        var prod = P.PRODUCTS.filter(function (x) { return x.id === pid; })[0] || { name: pid };
        byP.push({ productId: pid, label: prod.name, posts: pv, comments: cv });
      });
      ds.kpi.byProduct = byP;
    }
    var featured = collectFeatured();
    if (featured) ds.kpi.featured = featured;
    return ds;
  }

  function setDataset(ds, note) {
    /* checkbox state and KPI inputs survive a fresh Excel upload */
    var featured = collectFeatured() || currentFeatured();
    applyKpiFromInputs(ds);
    if (!ds.kpi) ds.kpi = { total: {}, byProduct: [], monthlyComments: [] };
    ds.kpi.featured = featured;
    if (!ds.meta) ds.meta = {};
    ds.meta.generated_at = new Date().toISOString();
    ds.meta.data_as_of = new Date().toISOString().slice(0, 10);
    state.ds = ds;
    fillKpiInputs();
    buildKeyIndex();
    preview();
    renderEditTable();
    msg('dataMsg', '✓ ' + note, 'ok');
  }

  async function handleFile(file) {
    if (!file) return;
    msg('dataMsg', '正在解析 ' + file.name + ' …', 'info');
    try {
      var buf = await file.arrayBuffer();
      var wb = XLSX.read(buf, { type: 'array', cellDates: false });
      var ds = P.parseWorkbook(wb, { sourceName: file.name });
      if (!ds.records.length) throw new Error('未识别到任何发布记录，请检查模板结构');
      var oldCorr = (state.ds && state.ds.meta && state.ds.meta.corrections) || [];
      var nBack = reapplyCorrections(ds, oldCorr);
      setDataset(ds, '解析完成：' + ds.records.length + ' 条记录（发帖 ' +
        ds.records.filter(function (r) { return r.contentType === 'post'; }).length + ' / 评论 ' +
        ds.records.filter(function (r) { return r.contentType === 'comment'; }).length + '），删帖追踪 ' +
        ds.deletedTracker.length + ' 条' +
        (nBack ? '，已自动回填 ' + nBack + ' 条先前的手工校正' : '') + '。请核对下方预览数字。');
    } catch (e) {
      msg('dataMsg', '✗ 解析失败：' + (e.message || e), 'err');
    }
  }

  function loadJson() {
    $('jsonEditor').value = JSON.stringify(state.ds, null, 2);
    msg('dataMsg', '已载入当前数据 JSON，可直接编辑后点击「应用编辑框 JSON」', 'info');
  }

  function applyJson() {
    try {
      var ds = JSON.parse($('jsonEditor').value);
      if (!ds || !Array.isArray(ds.records)) throw new Error('缺少 records 数组');
      if (!ds.meta) ds.meta = {};
      if (!ds.kpi) ds.kpi = { total: {}, byProduct: [], monthlyComments: [] };
      if (!ds.kpi.total) ds.kpi.total = {};
      if (!ds.deletedTracker) ds.deletedTracker = [];
      setDataset(ds, '已应用编辑框中的 JSON，共 ' + ds.records.length + ' 条记录');
    } catch (e) {
      msg('dataMsg', '✗ JSON 有误：' + (e.message || e), 'err');
    }
  }

  function applyKpi() {
    state.kpiDirty = true;
    var ds = JSON.parse(JSON.stringify(state.ds));
    applyKpiFromInputs(ds);
    state.ds = ds;
    preview();
    renderEditTable();
    updateSubNote();
    msg('dataMsg', '✓ 总目标、共用曝光目标、分产品小项目标与单独进度卡设置已更新（发布后生效）', 'ok');
  }

  function keepData() {
    setDataset(JSON.parse(JSON.stringify(state.ds)), '沿用当前数据，可继续修改密码或 KPI');
  }

  function preview() {
    if (!state.ds) return;
    var a = P.aggregate(state.ds), t = a.totals;
    $('sTotal').textContent = fmt(state.ds.records.length);
    $('sPosts').textContent = fmt(t.posts);
    $('sComments').textContent = fmt(t.comments);
    $('sRet').textContent = fmt(t.retained);
    $('sDel').textContent = fmt(t.deleted);
    $('sImp').textContent = fmt(t.impressionsRetained);
    var p = function (x) { return (x === null || !isFinite(x)) ? '—' : (x * 100).toFixed(1) + '%'; };
    $('kpiAchieveNote').innerHTML =
      '<b>KPI 达成（只认留存 7 天）：</b>发帖 <b>' + fmt(t.postRetained) + ' / ' + fmt(t.targetPosts) +
      '（' + p(t.postAchievement) + '）</b>，评论 <b>' + fmt(t.commentRetained) + ' / ' + fmt(t.targetComments) +
      '（' + p(t.commentAchievement) + '）</b>。上方「发帖发布 / 评论发布」为过程量，<b>不计入 KPI</b>；' +
      '未满 7 天为观察中，满 7 天且未被删后才计入。';
  }

  /* ---------- inline record editor ---------- */
  function initEditFilters() {
    $('eProduct').innerHTML = '<option value="">全部产品</option>' +
      PRODUCT_OPTS.map(function (o) { return '<option value="' + o[0] + '">' + esc(o[1]) + '</option>'; }).join('');
  }
  function filteredEdit() {
    var fp = $('eProduct').value, ft = $('eType').value, fr = $('eRet').value,
        only = $('eOnly').value, q = $('eSearch').value.trim().toLowerCase();
    var cm = correctionsMap();
    return (state.ds.records || []).filter(function (r) {
      if (fp && r.productId !== fp) return false;
      if (ft && r.contentType !== ft) return false;
      if (fr && r.retention !== fr) return false;
      if (only === 'edited' && !cm[state.keyById[r.id] || normKey(r)]) return false;
      if (q && (String(r.title || '') + ' ' + String(r.subreddit || '')).toLowerCase().indexOf(q) < 0) return false;
      return true;
    }).sort(function (a, b) {
      return (b.publishDate || '').localeCompare(a.publishDate || '');
    });
  }
  function selectHtml(field, value, opts) {
    return '<select class="cell-select" data-field="' + field + '">' +
      opts.map(function (o) {
        return '<option value="' + o[0] + '"' + (String(value) === o[0] ? ' selected' : '') + '>' + esc(o[1]) + '</option>';
      }).join('') + '</select>';
  }
  function inputHtml(field, value, cls) {
    return '<input class="cell-input ' + cls + '" data-field="' + field + '" value="' + esc(value) + '">';
  }
  function renderEditTable() {
    if (!state.ds) return;
    var list = filteredEdit(), cm = correctionsMap();
    var shown = list.slice(0, state.editLimit);
    $('eCount').textContent = '匹配 ' + list.length + ' 条 · 显示 ' + shown.length +
      ' 条 · 校正记录 ' + Object.keys(cm).length + ' 条';
    $('eMoreBtn').hidden = list.length <= state.editLimit;
    if (!shown.length) {
      $('editBody').innerHTML = '<tr><td colspan="14" class="empty">没有匹配的记录</td></tr>';
      return;
    }
    $('editBody').innerHTML = shown.map(function (r) {
      var key = state.keyById[r.id] || normKey(r), c = cm[key];
      var isNew = !!(c && c.isNew);
      var badge = c
        ? '<span class="badge manual">' + (isNew ? '新增' : '已校正') + '</span>'
        : '<span class="num-dim" style="font-size:10.5px">原始</span>';
      return '<tr class="' + (c ? 'edited ' : '') + (isNew ? 'is-new' : '') + '" data-id="' + esc(r.id) + '">' +
        '<td class="left">' + badge + '</td>' +
        '<td>' + inputHtml('publishDate', readField(r, 'publishDate'), 'date') + '</td>' +
        '<td>' + selectHtml('productId', readField(r, 'productId'), PRODUCT_OPTS) + '</td>' +
        '<td class="left"><span class="type-tag ' + r.contentType + '">' + (r.contentType === 'post' ? '发帖' : '评论') + '</span></td>' +
        '<td>' + inputHtml('title', readField(r, 'title'), 'title') + '</td>' +
        '<td>' + inputHtml('subreddit', readField(r, 'subreddit'), '') + '</td>' +
        '<td>' + selectHtml('status', readField(r, 'status'), STATUS_OPTS) + '</td>' +
        '<td>' + selectHtml('retention', readField(r, 'retention'), RET_OPTS) + '</td>' +
        '<td>' + inputHtml('impressions', readField(r, 'impressions'), 'num') + '</td>' +
        '<td>' + inputHtml('upvotes', readField(r, 'upvotes'), 'num') + '</td>' +
        '<td>' + inputHtml('commentsReceived', readField(r, 'commentsReceived'), 'num') + '</td>' +
        '<td>' + inputHtml('contentUrl', readField(r, 'contentUrl'), 'url') + '</td>' +
        '<td>' + inputHtml('parentUrl', readField(r, 'parentUrl'), 'url') + '</td>' +
        '<td class="left"><button class="row-del" data-del="1" title="删除这条记录">✕</button></td>' +
      '</tr>';
    }).join('');
  }
  function findRecord(id) {
    for (var i = 0; i < state.ds.records.length; i++) {
      if (state.ds.records[i].id === id) return state.ds.records[i];
    }
    return null;
  }
  function onEditChange(e) {
    var el = e.target;
    if (!el.dataset || !el.dataset.field) return;
    var tr = el.closest('tr'); if (!tr) return;
    var rec = findRecord(tr.dataset.id); if (!rec) return;
    var field = el.dataset.field, val = el.value;
    writeField(rec, field, val);
    saveCorrection(rec, field, val);
    preview();
    var sc = document.querySelector('.edit-scroll'), top = sc ? sc.scrollTop : 0;
    renderEditTable();
    if (sc) sc.scrollTop = top;
    msg('editMsg', '✓ 已修改「' + (FIELD_LABEL[field] || field) + '」，上方预览数字已联动。发布后才会上线。', 'ok');
  }
  function onEditClick(e) {
    var btn = e.target.closest ? e.target.closest('[data-del]') : null;
    if (!btn) return;
    if (btn.dataset.armed === '1') { deleteRecord(btn); return; }
    btn.dataset.armed = '1'; btn.textContent = '确认?'; btn.style.color = 'var(--red)';
    clearTimeout(btn._t);
    btn._t = setTimeout(function () {
      btn.dataset.armed = ''; btn.textContent = '✕'; btn.style.color = '';
    }, 4000);
  }
  function deleteRecord(btn) {
    var tr = btn.closest('tr'), id = tr.dataset.id;
    var rec = findRecord(id); if (!rec) return;
    var key = state.keyById[id] || normKey(rec);
    var list = corrections().filter(function (c) { return !(c.isNew && c.key === key); });
    list.push({ key: key, deleted: true });
    state.ds.meta.corrections = list;
    state.ds.records = state.ds.records.filter(function (r) { return r.id !== id; });
    delete state.keyById[id];
    preview(); renderEditTable();
    msg('editMsg', '已删除一条记录（下次上传 Excel 也会保持删除）。发布后生效。', 'ok');
  }
  function addRecord() {
    var id = 'M' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    var rec = {
      id: id, contentType: 'post', productId: 'hy4_ga', productRaw: 'Hy4 正式版',
      title: '（新增记录 - 请填写标题）', body: '', subreddit: '', status: 'published',
      reviewDate: null, publishDate: new Date().toISOString().slice(0, 10),
      urls: { content: '', parent: '', comment: '' },
      metrics: { upvotes: null, commentsReceived: null, impressions: null },
      retention: 'pending', source: { sheet: 'manual', row: 0, block: 'Manual' }
    };
    state.ds.records.unshift(rec);
    var key = normKey(rec); state.keyById[id] = key;
    corrections().push({ key: key, isNew: true, fields: {}, record: JSON.parse(JSON.stringify(rec)) });
    ['eProduct', 'eType', 'eRet', 'eOnly', 'eSearch'].forEach(function (i) { $(i).value = ''; });
    syncEditTabs();
    state.editLimit = Math.max(state.editLimit, 20);
    preview(); renderEditTable();
    msg('editMsg', '✓ 已新增一条空白发帖记录，请在上表中填写标题、版块、留存状态与曝光。', 'ok');
  }
  function clearCorrections() {
    state.ds.meta.corrections = [];
    preview(); renderEditTable();
    msg('editMsg', '已清除校正记录：当前显示的数据不变，但下次上传新 Excel 时不再回填这些手工修正。', 'info');
  }

  /* mark KPI inputs as user-edited */
  function markDirty() { state.kpiDirty = true; }
  function syncEditTabs() {
    Array.prototype.forEach.call(document.querySelectorAll('.edit-tab'), function (b) {
      b.classList.toggle('active', (b.getAttribute('data-etype') || '') === ($('eType').value || ''));
    });
  }

  /* ---------- step 3 : encrypt & publish ---------- */
  async function buildEncrypted() {
    if (!state.unlocked || !state.ds) throw new Error('请先完成第 1 步解锁');
    var ds = applyKpiFromInputs(JSON.parse(JSON.stringify(state.ds)));
    ds.meta.generated_at = new Date().toISOString();
    ds.meta.data_as_of = new Date().toISOString().slice(0, 10);
    var newPw = $('newPw').value;
    if (newPw) {
      if (newPw.length < 8) throw new Error('新密码至少 8 位');
      return { text: await P.encryptJSON(ds, newPw), passwordChanged: true };
    }
    if (!state.keyBytes || !state.saltBytes) throw new Error('密钥缺失，请重新解锁');
    return { text: await P.encryptWithKeyBytes(ds, state.keyBytes, state.saltBytes), passwordChanged: false };
  }

  function download(text) {
    var blob = new Blob([text + '\n'], { type: 'text/plain;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'data.enc';
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  async function publish() {
    var token = $('ghToken').value.trim();
    var owner = $('ghOwner').value.trim(), repo = $('ghRepo').value.trim(), branch = $('ghBranch').value.trim() || 'main';
    if (!owner || !repo) { msg('pubMsg', '请填写用户名与仓库名', 'err'); return; }
    if (!token) { msg('pubMsg', '请填写 GitHub 访问令牌（或改用「仅下载 data.enc」）', 'err'); return; }
    $('publishBtn').disabled = true;
    msg('pubMsg', '正在加密并提交…', 'info');
    try {
      var built = await buildEncrypted();
      var base = 'https://api.github.com/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repo) + '/contents/data.enc';
      var headers = {
        'Authorization': 'Bearer ' + token,
        'Accept': 'application/vnd.github+json',
        'Content-Type': 'application/json'
      };
      var getRes = await fetch(base + '?ref=' + encodeURIComponent(branch) + '&t=' + Date.now(), { headers: headers, cache: 'no-store' });
      var sha = null;
      if (getRes.ok) { var j = await getRes.json(); sha = j.sha; }
      else if (getRes.status !== 404) {
        var ej = await getRes.json().catch(function () { return {}; });
        throw new Error('读取仓库文件失败：HTTP ' + getRes.status + ' ' + (ej.message || ''));
      }
      var body = {
        message: 'chore(data): update encrypted dashboard dataset ' + new Date().toISOString().slice(0, 19).replace('T', ' '),
        content: P.helpers.bytesToB64(new TextEncoder().encode(built.text + '\n')),
        branch: branch
      };
      if (sha) body.sha = sha;
      var put = await fetch(base, { method: 'PUT', headers: headers, body: JSON.stringify(body) });
      var out = await put.json().catch(function () { return {}; });
      if (!put.ok) throw new Error('提交失败：HTTP ' + put.status + ' ' + (out.message || ''));
      msg('pubMsg', '✓ 已提交到 ' + owner + '/' + repo + '（' + branch + '）。GitHub Pages 约 30–60 秒后生效，看板刷新即自动更新。' +
        (built.passwordChanged ? ' 访问密码已改为新密码，请重新分发给访客。' : ''), 'ok');
      toast('发布成功');
      $('newPw').value = '';
      if (built.passwordChanged) {
        /* salt changed -> old session key is no longer valid; force a clean re-unlock */
        state.blob = built.text;
        state.keyBytes = null; state.saltBytes = null;
        state.unlocked = false;
        $('step2').hidden = true; $('step3').hidden = true;
        msg('unlockMsg', '密码已变更，请用新密码重新验证后再继续操作', 'err');
        $('adminPw').value = '';
        $('newPw').value = '';
      } else {
        state.blob = built.text;
      }
    } catch (e) {
      msg('pubMsg', '✗ ' + (e.message || e), 'err');
    }
    $('publishBtn').disabled = false;
  }

  async function downloadOnly() {
    try {
      var built = await buildEncrypted();
      download(built.text);
      msg('pubMsg', '✓ 已下载 data.enc。请在 GitHub 仓库中用它替换同名文件（Commit 后看板自动更新）。' +
        (built.passwordChanged ? ' 访问密码已改为新密码。' : ''), 'ok');
    } catch (e) { msg('pubMsg', '✗ ' + (e.message || e), 'err'); }
  }

  document.addEventListener('DOMContentLoaded', function () {
    $('unlockAdmin').addEventListener('click', unlock);
    $('adminPw').addEventListener('keydown', function (e) { if (e.key === 'Enter') unlock(); });
    $('fileInput').addEventListener('change', function (e) { handleFile(e.target.files[0]); });
    var dz = $('dropZone');
    ['dragenter', 'dragover'].forEach(function (ev) {
      dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.add('drag'); });
    });
    ['dragleave', 'drop'].forEach(function (ev) {
      dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.remove('drag'); });
    });
    dz.addEventListener('drop', function (e) { if (e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]); });
    $('keepDataBtn').addEventListener('click', keepData);
    $('loadJsonBtn').addEventListener('click', loadJson);
    $('applyJsonBtn').addEventListener('click', applyJson);
    $('applyKpiBtn').addEventListener('click', applyKpi);
    ['kpiPosts', 'kpiComments', 'kpiImpMin', 'kpiImpMax'].forEach(function (id) {
      $(id).addEventListener('input', function () { markDirty(); updateSubNote(); });
    });
    $('subTargetBody').addEventListener('input', function (e) {
      if (!e.target.classList.contains('sub-input')) return;
      markDirty(); updateSubNote();
    });
    $('subTargetBody').addEventListener('change', function (e) {
      if (!e.target.classList.contains('featured-input')) return;
      var s = e.target.parentNode.querySelector('span');
      if (s) s.textContent = e.target.checked ? '显示' : '收起';
      markDirty(); updateSubNote();
    });
    Array.prototype.forEach.call(document.querySelectorAll('.edit-tab'), function (b) {
      b.addEventListener('click', function () {
        $('eType').value = b.getAttribute('data-etype') || '';
        syncEditTabs();
        state.editLimit = 20; renderEditTable();
      });
    });
    ['eProduct', 'eType', 'eRet', 'eOnly'].forEach(function (id) {
      $(id).addEventListener('change', function () { state.editLimit = 20; renderEditTable(); });
    });
    $('eSearch').addEventListener('input', function () { state.editLimit = 20; renderEditTable(); });
    $('eMoreBtn').addEventListener('click', function () { state.editLimit += 20; renderEditTable(); });
    $('editBody').addEventListener('change', onEditChange);
    $('editBody').addEventListener('click', onEditClick);
    $('eAddBtn').addEventListener('click', addRecord);
    $('eClearBtn').addEventListener('click', clearCorrections);
    $('publishBtn').addEventListener('click', publish);
    $('downloadBtn').addEventListener('click', downloadOnly);
  });
})();
