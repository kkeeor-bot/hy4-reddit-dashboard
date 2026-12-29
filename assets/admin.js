/* HY4 Reddit Dashboard - data workbench
 *
 * One-page console: unlock (or reuse the dashboard session) -> import / correct
 * -> publish from the sticky bar. Every un-published edit is encrypted with the
 * dataset key and kept as a local draft, so a closed tab never loses work.
 */
(function () {
  'use strict';
  var P = window.HY4Pipeline;
  var SESSION_KEY = 'hy4_dash_key';      /* shared with index.html */
  var SESSION_SALT = 'hy4_dash_salt';
  var LS_DRAFT = 'hy4_admin_draft_v1';
  var LS_CRED = 'hy4_admin_cred_v1';
  var LS_SCOPE = 'hy4_admin_scope_v1';

  var state = {
    unlocked: false, ds: null, keyBytes: null, saltBytes: null, blob: '',
    baseline: '', keyById: {}, originals: {},
    selected: {}, expanded: {}, editLimit: 9999,
    draftPending: null, saveTimer: null, credTimer: null,
    lastFile: null, lastImport: null, importBaseline: null, lastParse: null,
    repostSort: (function () { try { return localStorage.getItem('hy4_admin_rpsort_v1') === 'desc' ? 'desc' : 'asc'; } catch (e) { return 'asc'; } })()
  };
  var $ = function (id) { return document.getElementById(id); };
  function updateScopeHint() {
    var v = $('importScope').value;
    $('importScopeHint').textContent = v === 'partial'
      ? '表里出现的记录更新 / 新增，表里没出现的历史记录全部原样保留；适合只导最近几天的局部表'
      : v === 'type'
        ? '仅以本表重建它包含的类型（如只导评论表：表里没有的评论会被删除，发帖记录、删帖追踪原样保留）'
        : '整表替换：新表里没有的记录会被删除，请确认这份表包含全部历史内容';
  }
  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function msg(id, text, cls) { var e = $(id); if (!e) return; e.textContent = text; e.className = 'msg ' + (cls || 'info'); }
  function toast(t) {
    var e = $('toast'); e.textContent = t; e.classList.add('show');
    clearTimeout(e._t); e._t = setTimeout(function () { e.classList.remove('show'); }, 2800);
  }
  function fmt(n) { return (n === null || n === undefined || !isFinite(n)) ? '—' : Number(n).toLocaleString('en-US'); }
  /* Key order must not count as an edit: KPI inputs rebuild byProduct objects
   * in a different property order than the original dataset. */
  function stableStringify(v) {
    if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
    if (v && typeof v === 'object') {
      return '{' + Object.keys(v).sort().map(function (k) {
        return JSON.stringify(k) + ':' + stableStringify(v[k]);
      }).join(',') + '}';
    }
    return JSON.stringify(v === undefined ? null : v);
  }

  /* ---------- manual correction layer ---------- */
  var PRODUCT_OPTS = [
    ['hy4_ga', 'Hy4 正式版'], ['hy4_flash', 'Hy4 Flash'], ['hy4_1_flash', 'Hy4.1 Flash'],
    ['workbuddy', 'WorkBuddy'], ['ama', 'AMA'], ['ama_preheat', 'AMA 预热'], ['other', '其他']
  ];
  var STATUS_OPTS = [['published', '已发布'], ['in_review', '已审核'], ['draft', '草稿']];
  var RET_OPTS = [['retained', '已留存7天'], ['pending', '未满7天'], ['deleted', '已被删']];
  var FIELD_LABEL = {
    productId: '产品', title: '标题', subreddit: '版块', status: '进度',
    retention: '留存状态', publishDate: '发布日期', impressions: '曝光',
    upvotes: 'Upvotes', commentsReceived: '评论数', contentUrl: '发布链接', parentUrl: '原帖链接'
  };
  var DIFF_FIELDS = [
    ['status', '进度'], ['retention', '留存'], ['contentUrl', '发布链接'], ['parentUrl', '原帖链接'],
    ['impressions', '曝光'], ['upvotes', 'Upvotes'], ['commentsReceived', '评论数'],
    ['title', '标题'], ['subreddit', '版块'], ['productId', '产品'], ['publishDate', '日期']
  ];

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
  function snapshotRecords() {
    state.originals = {};
    (state.ds.records || []).forEach(function (r) {
      state.originals[normKey(r)] = JSON.parse(JSON.stringify(r));
    });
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
  /* Dashboard links are only clickable when they start with http(s)://.
   * Accept bare reddit.com/... pastes, but leave half-typed text untouched. */
  function normalizeUrl(v) {
    var s = String(v === null || v === undefined ? '' : v).trim().replace(/[\r\n\t]/g, '');
    if (!s) return '';
    if (/^https?:\/\//i.test(s)) return s;
    if (!/\s/.test(s) && /^(?:www\.|[\w-]+(?:\.[\w-]+)+)(?:\/|:|\?|$)/i.test(s)) {
      return 'https://' + s.replace(/^\/+/, '');
    }
    return s;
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
      case 'contentUrl': {
        var u = normalizeUrl(raw);
        if (rec.contentType === 'post') rec.urls.content = u;
        else { rec.urls.comment = u; rec.urls.content = u; }
        break;
      }
      case 'parentUrl': rec.urls.parent = normalizeUrl(raw); break;
    }
  }
  /* A published record needs at least one usable link. Comments may legitimately
   * carry only the parent-post URL; deleted posts are excluded from the reminder. */
  function hasLink(r) {
    var u = r.urls || {};
    return r.contentType === 'post' ? !!u.content : !!(u.comment || u.parent);
  }
  function isMissingLink(r) {
    return r.status === 'published' && r.retention !== 'deleted' && !hasLink(r);
  }
  function missingLinks() {
    return ((state.ds && state.ds.records) || []).filter(isMissingLink);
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

  /* ---------- unlock / session ---------- */
  async function unlock() {
    var pw = $('adminPw').value;
    if (!pw) { msg('unlockMsg', '请输入当前访问密码', 'err'); return; }
    $('unlockAdmin').disabled = true;
    msg('unlockMsg', '正在解密…', 'info');
    try {
      var blob = await fetchBlob();
      var res = await P.unlock(blob, pw);
      sessionStorage.setItem(SESSION_KEY, res.keyB64);
      sessionStorage.setItem(SESSION_SALT, res.saltB64);
      await enterWorkspace(res.data, blob, P.helpers.b64ToBytes(res.keyB64), P.parseBlob(blob).salt, 'manual');
      $('adminPw').value = '';
    } catch (e) {
      msg('unlockMsg', '✗ ' + (e.message || '解锁失败'), 'err');
    }
    $('unlockAdmin').disabled = false;
  }

  async function trySessionUnlock(blob) {
    var k = sessionStorage.getItem(SESSION_KEY), s = sessionStorage.getItem(SESSION_SALT);
    if (!k || !s) return false;
    try {
      var salt = P.parseBlob(blob).salt;
      if (P.helpers.bytesToB64(salt) !== s) return false;
      var data = await P.decryptWithKeyBytes(blob, P.helpers.b64ToBytes(k));
      await enterWorkspace(data, blob, P.helpers.b64ToBytes(k), salt, 'auto');
      return true;
    } catch (e) { return false; }
  }

  async function enterWorkspace(data, blob, keyBytes, salt, mode) {
    state.blob = blob;
    state.ds = data;
    state.keyBytes = keyBytes;
    state.saltBytes = salt;
    state.unlocked = true;
    state.selected = {}; state.expanded = {};
    $('step1').hidden = true;
    $('topbar').hidden = false;
    $('step2').hidden = false;
    $('stepCorrect').hidden = false;
    $('stepRepost').hidden = false;
    $('stepGoals').hidden = false;
    $('step3').hidden = false;
    initEditFilters();
    buildKeyIndex();
    snapshotRecords();
    fillKpiInputs();
    renderSubTargets();
    preview();
    renderEditTable();
    renderRepostTable();
    /* Baseline is captured AFTER all render helpers run: some of them lazily
     * normalise meta.corrections, which must not look like a user edit. */
    state.baseline = stableStringify(state.ds);
    updateDirty();
    updateSourceLabel();
    msg('unlockMsg', mode === 'auto'
      ? '✓ 已沿用看板登录状态，载入 ' + data.records.length + ' 条记录'
      : '✓ 解锁成功，已载入 ' + data.records.length + ' 条记录', 'ok');
    loadCred();
    checkDraft();
  }

  function updateSourceLabel() {
    var m = state.ds.meta || {};
    var d = (m.data_as_of || (m.generated_at || '').slice(0, 10) || '—');
    $('sourceLabel').textContent = '当前 ' + d + ' · ' + state.ds.records.length + ' 条';
  }

  /* ---------- encrypted draft ---------- */
  function isDirty() { return state.unlocked && stableStringify(state.ds) !== state.baseline; }
  function updateDirty() {
    var d = isDirty();
    $('dirtyLabel').textContent = d ? '有未发布改动' : '无未发布改动';
    $('tbDot').classList.toggle('dirty', d);
    $('tbSub').textContent = d ? '改动仅保存在本机，发布后同步到看板' : '数据与线上一致';
    $('discardBtn').disabled = !d;
  }
  function afterChange() { updateDirty(); scheduleSave(); }
  function scheduleSave() {
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(saveDraft, 700);
  }
  async function saveDraft() {
    if (!state.unlocked || !state.keyBytes || !state.saltBytes) return;
    if (!isDirty()) { localStorage.removeItem(LS_DRAFT); return; }
    try {
      var text = await P.encryptWithKeyBytes({ ds: state.ds, savedAt: Date.now() }, state.keyBytes, state.saltBytes);
      localStorage.setItem(LS_DRAFT, text);
      $('tbSub').textContent = '草稿已自动保存到本机';
    } catch (e) { /* storage full / unavailable: keep working in memory */ }
  }
  async function checkDraft() {
    var text = localStorage.getItem(LS_DRAFT);
    if (!text) return;
    try {
      var d = await P.decryptWithKeyBytes(text, state.keyBytes);
      if (!d || !d.ds || !Array.isArray(d.ds.records)) throw new Error('bad draft');
      if (stableStringify(d.ds) === state.baseline) { localStorage.removeItem(LS_DRAFT); return; }
      state.draftPending = d;
      $('restoreText').textContent = '发现 ' + new Date(d.savedAt).toLocaleString('zh-CN') +
        ' 的未发布草稿（' + d.ds.records.length + ' 条记录）';
      $('restoreBar').hidden = false;
    } catch (e) { localStorage.removeItem(LS_DRAFT); }
  }
  function restoreDraft() {
    var d = state.draftPending; if (!d) return;
    var live = ((state.ds && state.ds.records) || []).length;
    var draftCount = ((d.ds && d.ds.records) || []).length;
    if (live && draftCount < live * 0.6) {
      if (!window.confirm('这份草稿只有 ' + draftCount + ' 条记录，线上有 ' + live + ' 条，恢复会少掉 ' +
        (live - draftCount) + ' 条历史数据。\n\n很可能是之前把「只含最近几天的局部表」当成整表导入留下的。\n\n' +
        '点「取消」保留线上版本（可再点「丢弃」清掉草稿），点「确定」仍要恢复草稿。')) return;
    }
    var suspect = suspectRecords(d.ds && d.ds.records);
    if (suspect.length) {
      if (!window.confirm('⚠ 这份草稿里有 ' + suspect.length + ' 条疑似识别错位的记录（' +
        suspect.slice(0, 3).map(function (r) { return r.id + '：' + recordIssues(r).join('、'); }).join('；') +
        '）。\n\n多半是旧版解析器把表头 / 列顺序读错留下的。\n\n' +
        '点「取消」保留线上版本（建议再点「丢弃」清掉草稿），点「确定」仍要恢复草稿。')) return;
    }
    state.ds = d.ds;
    state.draftPending = null;
    state.lastImport = null;
    $('restoreBar').hidden = true;
    buildKeyIndex(); fillKpiInputs(); renderSubTargets();
    preview(); renderEditTable(); renderRepostTable(); updateDirty(); updateSourceLabel();
    toast('草稿已恢复');
    msg('editMsg', '✓ 已恢复上次未发布的草稿，确认无误后点顶部「发布更新」。', 'ok');
  }
  function discardDraft() {
    localStorage.removeItem(LS_DRAFT);
    state.draftPending = null;
    $('restoreBar').hidden = true;
    toast('草稿已丢弃');
  }
  function discardChanges() {
    if (!isDirty()) return;
    if (!window.confirm('放弃所有未发布改动，恢复到线上版本？')) return;
    state.ds = JSON.parse(state.baseline);
    localStorage.removeItem(LS_DRAFT);
    state.selected = {}; state.expanded = {};
    state.lastImport = null; state.lastFile = null; state.lastParse = null;
    $('parseBox').hidden = true;
    buildKeyIndex(); snapshotRecords(); fillKpiInputs(); renderSubTargets();
    preview(); renderEditTable(); renderRepostTable(); updateDirty(); updateSourceLabel();
    msg('editMsg', '已恢复到线上版本，未发布的改动已清除。', 'info');
    toast('已放弃改动');
  }

  /* ---------- encrypted github credentials ---------- */
  function readCred() {
    return {
      owner: $('ghOwner').value.trim(), repo: $('ghRepo').value.trim(),
      branch: $('ghBranch').value.trim() || 'main', token: $('ghToken').value.trim()
    };
  }
  function updateCredLabel() {
    var saved = !!localStorage.getItem(LS_CRED);
    $('credLabel').textContent = saved ? 'GitHub 配置已记住 · 访问密码' : 'GitHub · 访问密码';
  }
  async function saveCred() {
    if (!$('rememberCred').checked || !state.keyBytes || !state.saltBytes) {
      localStorage.removeItem(LS_CRED); updateCredLabel(); return;
    }
    var c = readCred();
    if (!c.token) return;
    try {
      var text = await P.encryptWithKeyBytes(c, state.keyBytes, state.saltBytes);
      localStorage.setItem(LS_CRED, text);
      updateCredLabel();
    } catch (e) { /* ignore */ }
  }
  async function loadCred() {
    var text = localStorage.getItem(LS_CRED);
    if (!text) { updateCredLabel(); return; }
    try {
      var c = await P.decryptWithKeyBytes(text, state.keyBytes);
      $('ghOwner').value = c.owner || 'kkeeor-bot';
      $('ghRepo').value = c.repo || 'hy4-reddit-dashboard';
      $('ghBranch').value = c.branch || 'main';
      $('ghToken').value = c.token || '';
      $('rememberCred').checked = true;
      updateCredLabel();
    } catch (e) { localStorage.removeItem(LS_CRED); updateCredLabel(); }
  }
  function forgetCred() {
    localStorage.removeItem(LS_CRED);
    $('ghToken').value = '';
    updateCredLabel();
    toast('已清除保存的配置');
  }

  /* ---------- KPI inputs (live, no apply button) ---------- */
  function fillKpiInputs() {
    var k = state.ds.kpi && state.ds.kpi.total || {};
    $('kpiPosts').value = k.posts === null || k.posts === undefined ? '' : k.posts;
    $('kpiComments').value = k.comments === null || k.comments === undefined ? '' : k.comments;
    $('kpiImpMin').value = k.impressions_min ? k.impressions_min / 10000 : '';
    $('kpiImpMax').value = k.impressions_max ? k.impressions_max / 10000 : '';
  }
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
    var map = {};
    ((state.ds && state.ds.kpi && state.ds.kpi.byProduct) || []).forEach(function (k) { map[k.productId] = k; });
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
    $('subTargetNote').innerHTML = '小项合计：发帖 <b>' + fmt(ps) + '</b> / 评论 <b>' + fmt(cs) + '</b>' +
      ' · 总目标：发帖 <b>' + fmt(tp) + '</b> / 评论 <b>' + fmt(tc) + '</b>' +
      (diffs.length ? ' · <b>差额</b> ' + diffs.join(' / ') : ' · 一致') +
      ' · 独立进度卡 <b>' + nChecked + '</b> 个';
  }
  function applyKpiFromInputs(ds) {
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
      /* Preserve the original labels ("hy4", "work buddy", ...) - rewriting
       * them to the display names would look like an edit on every keystroke. */
      var oldBy = (ds.kpi && Array.isArray(ds.kpi.byProduct)) ? ds.kpi.byProduct : [];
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
        var old = oldBy.filter(function (x) { return x.productId === pid; })[0];
        byP.push({ productId: pid, label: (old && old.label) || prod.name, posts: pv, comments: cv });
      });
      ds.kpi.byProduct = byP;
    }
    var featured = collectFeatured();
    if (featured) ds.kpi.featured = featured;
    return ds;
  }
  function onKpiInput() {
    if (!state.unlocked) return;
    applyKpiFromInputs(state.ds);
    updateSubNote();
    preview();
    afterChange();
  }

  /* ---------- parse sanity check ----------
   * A flat incremental sheet once got read with hard-coded column numbers:
   * the link became the title, an Excel date serial became "https://46358",
   * and every row was filed as 草稿 / 其他. Show what was recognized and block
   * those records from being published by accident. */
  var STATUS_TEXT = { published: '已发布', in_review: '已审核', draft: '草稿' };
  var RET_TEXT = { retained: '已留存7天', pending: '未满7天', deleted: '已被删' };
  var PROD_TEXT = {};
  PRODUCT_OPTS.forEach(function (o) { PROD_TEXT[o[0]] = o[1]; });

  function recordIssues(r) {
    var out = [];
    var title = String(r.title || '').trim();
    var ownUrl = String((r.urls && (r.urls.content || r.urls.comment)) || '').trim();
    var url = ownUrl || String((r.urls && r.urls.parent) || '').trim();
    if (/^https?:\/\//i.test(title)) out.push('标题被读成了链接');
    if (/^https?:\/\/\d+(\.\d+)?$/i.test(url)) out.push('链接是数字');
    if (!title) out.push('标题为空');
    /* A draft comment may legitimately carry the parent post link (原帖链接);
     * only an own published link on a draft is suspicious. */
    if (r.status === 'draft' && ownUrl) out.push('草稿却有链接');
    return out;
  }
  function suspectRecords(records) {
    return (records || []).filter(function (r) { return recordIssues(r).length > 0; });
  }
  function shortUrl(u) {
    var s = String(u || '');
    if (!s) return '—';
    return s.replace(/^https?:\/\/(www\.)?/, '').slice(0, 30) + (s.length > 36 ? '…' : '');
  }
  function cellSummary(cells) {
    return (cells || []).slice(0, 6).map(function (c) {
      return (c.col || '?') + (c.name ? '(' + c.name + ')' : '') + '=' + String(c.value || '').slice(0, 40);
    }).join('；');
  }
  function renderParsePreview(diag, records) {
    var box = $('parseBox');
    if (!box) return;
    if (!diag || !records || !records.length) { box.hidden = true; return; }
    var bad = suspectRecords(records);
    var skipped = diag.skippedRows || [], recovered = diag.recoveredRows || [];
    var cols = [];
    Object.keys(diag.columns || {}).forEach(function (k) {
      var v = diag.columns[k]; if (v && cols.indexOf(v) < 0) cols.push(v);
    });
    var rows = records.slice(0, 8).map(function (r) {
      var issues = recordIssues(r);
      var url = String((r.urls && (r.urls.content || r.urls.comment || r.urls.parent)) || '');
      var href = /^https?:\/\//i.test(url) ? url : '#';
      return '<tr' + (issues.length ? ' class="bad"' : '') + '>' +
        '<td>' + (r.source && r.source.row || '—') + '</td>' +
        '<td class="left" title="' + esc(r.title) + '">' + esc(String(r.title || '').slice(0, 32)) + '</td>' +
        '<td>' + (r.contentType === 'comment' ? '评论' : '发帖') + '</td>' +
        '<td>' + esc(PROD_TEXT[r.productId] || r.productId || '—') + '</td>' +
        '<td>' + esc(STATUS_TEXT[r.status] || r.status || '—') + '</td>' +
        '<td>' + esc(r.publishDate || '—') + '</td>' +
        '<td>' + esc(RET_TEXT[r.retention] || r.retention || '—') + '</td>' +
        '<td class="left"><a href="' + esc(href) + '" target="_blank" rel="noopener">' + esc(shortUrl(url)) + '</a></td>' +
        '</tr>';
    }).join('');
    var more = records.length - Math.min(records.length, 8);
    /* Show how the imported rows split across retention states. People usually
     * count "recently published" rows, but 未满7天 is driven by the 留存状态
     * column; a fresh row marked 已被删 lands in the deleted group instead. */
    var rc = { retained: 0, pending: 0, deleted: 0 };
    records.forEach(function (r) {
      if (r.status === 'published' && rc[r.retention] !== undefined) rc[r.retention]++;
    });
    var maxDate = records.reduce(function (m, r) {
      return r.publishDate && r.publishDate > m ? r.publishDate : m;
    }, '');
    var freshDeleted = maxDate ? records.filter(function (r) {
      if (r.status !== 'published' || r.retention !== 'deleted' || !r.publishDate) return false;
      var d = new Date(r.publishDate + 'T00:00:00'), end = new Date(maxDate + 'T00:00:00');
      return isFinite(d) && isFinite(end) && (end - d) / 86400000 < 7;
    }) : [];
    var how = diag.mode === 'flat'
      ? esc(diag.sheet || '工作表') + ' 第 ' + diag.headerRow + ' 行为表头，数据第 ' +
        diag.dataStartRow + '–' + diag.dataEndRow + ' 行 · 按列名读取（' +
        esc(cols.slice(0, 6).join(' / ')) + (cols.length > 6 ? ' …' : '') + '）'
      : '原模板 Posts / Comments 分块 · ' + esc(diag.sheet || '工作表') + ' · 按分块表头读取';
    var skipWarn = (skipped.length || recovered.length)
      ? '<div class="parse-warn">⚠ 数据区共 ' + (diag.dataRowCount || records.length) + ' 行，本次识别 <b>' + records.length + '</b> 条。' +
        (skipped.length
          ? '<div>第 ' + skipped.map(function (x) { return x.row; }).join('、') + ' 行<b>未识别</b>：' +
            '「' + esc(diag.columns && diag.columns.title || '标题') + '」和「' + esc(diag.columns && diag.columns.url || '发布链接') +
            '」两列都读不到值；该行读到的是 ' + esc(cellSummary(skipped[0].cells)) +
            '。请检查内容是否填错列、单元格被合并，或两格都为空。</div>'
          : '') +
        (recovered.length
          ? '<div>第 ' + recovered.map(function (x) { return x.row; }).join('、') +
            ' 行已按整行兜底识别（内容 / 链接不在预期列），请核对列顺序。</div>'
          : '') + '</div>'
      : '';
    var retWarn = freshDeleted.length
      ? '<div class="parse-warn">⚠ 第 ' + freshDeleted.map(function (r) { return r.source && r.source.row; }).join('、') +
        ' 行发布日期离最新一条不到 7 天，但「' + esc(diag.columns && diag.columns.retention || '留存状态') +
        '」列填了「已被删」：这些会计入「已被删」，不会出现在「未满 7 天」里。' +
        '若其实没被删，把该列清空后重新导入即可。</div>'
      : '';
    box.innerHTML =
      '<div class="parse-head">本次识别 <b>' + records.length + '</b> 条' +
        (diag.dataRowCount ? '（数据区 ' + diag.dataRowCount + ' 行）' : '') + ' · ' + how +
        '<div class="dim">按留存状态：未满 7 天 ' + rc.pending + ' · 已留存 7 天 ' + rc.retained +
        ' · 已被删 ' + rc.deleted + '</div></div>' +
      '<div class="parse-scroll"><table class="parse-tbl"><thead><tr>' +
        '<th>行</th><th class="left">标题</th><th>类型</th><th>产品</th><th>进度</th>' +
        '<th>发布日期</th><th>留存</th><th class="left">链接</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table></div>' +
      (more > 0 ? '<div class="dim">…另有 ' + more + ' 条，详见下方「逐条校准」</div>' : '') +
      skipWarn + retWarn +
      (bad.length
        ? '<div class="parse-warn">⚠ ' + bad.length + ' 条疑似识别错位（' +
          esc(bad.slice(0, 3).map(function (r) {
            return r.id + '：' + recordIssues(r).join('、');
          }).join('；')) + '）。请检查表头与列顺序后重新导入，发布时也会再次提醒。</div>'
        : '<div class="parse-ok">✓ 未发现错位迹象：标题、链接、日期、进度都已按列名正确读取</div>');
    box.hidden = false;
  }
  function confirmParseIssues() {
    var bad = suspectRecords(state.ds && state.ds.records);
    var skipped = (state.lastParse && state.lastParse.diag && state.lastParse.diag.skippedRows) || [];
    var parts = [];
    if (skipped.length) {
      parts.push('⚠ 本次导入有 ' + skipped.length + ' 行没被识别：第 ' +
        skipped.slice(0, 5).map(function (x) { return x.row; }).join('、') + ' 行' +
        (skipped.length > 5 ? ' …' : '') +
        '（内容列与链接列都读不到值，可能是填错列、合并单元格或单元格为空）。\n' +
        '「识别明细」里能看到该行实际读到的值，建议检查 Excel 后重新导入。');
    }
    if (bad.length) {
      parts.push('⚠ 当前数据里有 ' + bad.length + ' 条疑似识别错位的记录：\n' +
        bad.slice(0, 5).map(function (r) {
          return '· ' + r.id + '  ' + String(r.title || '').slice(0, 30) + '（' + recordIssues(r).join('、') + '）';
        }).join('\n') + (bad.length > 5 ? '\n· …另有 ' + (bad.length - 5) + ' 条' : '') +
        '\n\n这通常是 Excel 表头或列顺序没被正确识别造成的。');
    }
    if (!parts.length) return true;
    return window.confirm(parts.join('\n\n') +
      '\n\n建议点「取消」，检查表格后重新导入；点「确定」仍要带着现有数据发布。');
  }

  /* ---------- import with diff ---------- */
  function setDataset(ds, note) {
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
    snapshotRecords();
    renderSubTargets();
    preview();
    renderEditTable();
    renderRepostTable();
    updateSourceLabel();
    afterChange();
    msg('dataMsg', '✓ ' + note, 'ok');
  }

  /* ---------- import reconciliation ----------
   * A freshly parsed workbook wins over manual corrections for the same record,
   * but only when that cell actually carries a value. Empty status / retention
   * cells parse to 'draft' / 'pending', so those defaults must not wipe a
   * correction made in the workbench (e.g. an exposure figure typed by hand). */
  function excelHasValue(rec, field) {
    if (field === 'status') return !!rec.status && rec.status !== 'draft';
    if (field === 'retention') return !!rec.retention && rec.retention !== 'pending';
    var v = readField(rec, field);
    return v !== '' && v !== null && v !== undefined;
  }
  function linkKey(r) {
    var u = normalizeUrl(readField(r, 'contentUrl'));
    return u ? r.contentType + '|' + u.toLowerCase() : '';
  }
  /* Title edited but published link unchanged -> still the same record, not
   * "one removed + one added". Only unambiguous (unique on both sides) links. */
  function urlAliases(oldRecs, newRecs) {
    var alias = {}, oByUrl = {}, nByUrl = {}, oKeys = {}, nKeys = {};
    function index(map, r) { var k = linkKey(r); if (k) (map[k] = map[k] || []).push(r); }
    oldRecs.forEach(function (r) { index(oByUrl, r); oKeys[normKey(r)] = 1; });
    newRecs.forEach(function (r) { index(nByUrl, r); nKeys[normKey(r)] = 1; });
    Object.keys(nByUrl).forEach(function (k) {
      if (!oByUrl[k] || oByUrl[k].length !== 1 || nByUrl[k].length !== 1) return;
      var nk = normKey(nByUrl[k][0]), ok = normKey(oByUrl[k][0]);
      if (nk !== ok && !oKeys[nk] && !nKeys[ok]) alias[nk] = ok;
    });
    return alias;
  }
  function reconcileImported(ds, oldCorr, mode, aliases) {
    if (mode === 'keep') {
      var applied = reapplyCorrections(ds, oldCorr);
      return { applied: applied, overridden: 0, kept: 0, cleaned: oldCorr.length };
    }
    ds.meta = ds.meta || {};
    var aliasByOld = {};
    Object.keys(aliases).forEach(function (nk) { aliasByOld[aliases[nk]] = nk; });
    function targetFor(key) {
      var alt = aliasByOld[key];
      for (var i = 0; i < ds.records.length; i++) {
        var k = normKey(ds.records[i]);
        if (k === key || (alt && k === alt)) return ds.records[i];
      }
      return null;
    }
    var cleaned = [], overridden = 0, kept = 0;
    oldCorr.forEach(function (c) {
      var copy = JSON.parse(JSON.stringify(c));
      if (c.deleted) {
        var alt = aliasByOld[c.key];
        ds.records = ds.records.filter(function (r) {
          var k = normKey(r);
          return k !== c.key && (!alt || k !== alt);
        });
        cleaned.push(copy);
        return;
      }
      if (c.isNew && c.record) {
        var dup = ds.records.some(function (r) { return normKey(r) === c.key; });
        if (!dup) ds.records.unshift(JSON.parse(JSON.stringify(c.record)));
        cleaned.push(copy);
        return;
      }
      var target = targetFor(c.key);
      if (!target) { cleaned.push(copy); kept += Object.keys(c.fields || {}).length; return; }
      var fields = {};
      Object.keys(c.fields || {}).forEach(function (f) {
        if (excelHasValue(target, f)) overridden++;
        else { fields[f] = c.fields[f]; writeField(target, f, c.fields[f]); kept++; }
      });
      if (Object.keys(fields).length) { copy.fields = fields; cleaned.push(copy); }
    });
    ds.meta.corrections = cleaned;
    return { applied: kept, overridden: overridden, kept: kept, cleaned: cleaned.length };
  }
  /* ---------- partial (incremental) import ----------
   * A workbook containing only the last few days must NOT wipe the rest of the
   * dataset. Records absent from the file stay exactly as they are; present
   * records overwrite by identity key, while values the new sheet left blank
   * (e.g. impressions typed by hand in the workbench) are carried over. */
  function trackerKey(t) {
    if (t.manualId) return 'm|' + t.manualId;
    return String(t.url || ('t|' + (t.title || '') + '|' + (t.publishDate || '') + '|' + (t.productId || '')));
  }
  /* Repost status / ref / note are workbench-only fields (Excel has no such
   * columns). Never let a fresh import reset an already recorded repost. */
  var TRACKER_KEEP = ['repostStatus', 'repostTitle', 'repostRef', 'note', 'manual', 'manualId'];
  function trackerTitleKey(t) {
    return String(t.title || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, '').slice(0, 70);
  }
  function mergeTracker(oldT, newT) {
    var list = JSON.parse(JSON.stringify(oldT || []));
    if (!newT || !newT.length) return list;
    var map = {}, byTitle = {};
    list.forEach(function (t) {
      map[trackerKey(t)] = t;
      var tk = trackerTitleKey(t);
      if (tk && byTitle[tk] === undefined) byTitle[tk] = t;
    });
    newT.forEach(function (t) {
      var k = trackerKey(t), tk = trackerTitleKey(t), copy = JSON.parse(JSON.stringify(t));
      /* buildTrackerView may have refreshed url / publishDate from the Posts
       * sheet, so the exact key can differ: fall back to normalised title. */
      var old = map[k] || (tk ? byTitle[tk] : null);
      if (old) {
        TRACKER_KEEP.forEach(function (f) {
          if (old[f] !== undefined && old[f] !== null && old[f] !== '') copy[f] = old[f];
        });
        list[list.indexOf(old)] = copy;
        map[k] = copy;
        if (tk) byTitle[tk] = copy;
      } else {
        list.push(copy); map[k] = copy;
        if (tk) byTitle[tk] = copy;
      }
    });
    return list;
  }
  function mergePartial(oldDs, fresh, aliases) {
    var merged = JSON.parse(JSON.stringify(oldDs));
    merged.meta = merged.meta || {};
    var deletedKeys = {};
    ((fresh.meta && fresh.meta.corrections) || []).forEach(function (c) { if (c.deleted) deletedKeys[c.key] = 1; });
    if (Object.keys(deletedKeys).length) {
      merged.records = merged.records.filter(function (r) { return !deletedKeys[normKey(r)]; });
    }
    var recs = merged.records, byKey = {}, byUrl = {}, usedIds = {}, maxSeq = 0;
    recs.forEach(function (r) {
      byKey[normKey(r)] = r; usedIds[r.id] = 1;
      var m = /^[PC](\d+)$/.exec(r.id || ''); if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
      var lk = linkKey(r); if (lk) (byUrl[lk] = byUrl[lk] || []).push(r);
    });
    var stats = { matched: 0, added: 0 };
    fresh.records.forEach(function (nr) {
      var nk = normKey(nr), ok = aliases[nk] || nk;
      var target = byKey[nk] || byKey[ok];
      if (!target) {
        var lk = linkKey(nr);
        if (lk && byUrl[lk] && byUrl[lk].length === 1) target = byUrl[lk][0];
      }
      var copy = JSON.parse(JSON.stringify(nr));
      if (target) {
        copy.id = target.id;
        DIFF_FIELDS.forEach(function (f) {
          if (!excelHasValue(nr, f[0])) writeField(copy, f[0], readField(target, f[0]));
        });
        recs[recs.indexOf(target)] = copy;
        byKey[normKey(copy)] = copy;
        stats.matched++;
      } else {
        var prefix = nr.contentType === 'comment' ? 'C' : 'P';
        do { maxSeq++; copy.id = prefix + String(maxSeq).padStart(4, '0'); } while (usedIds[copy.id]);
        usedIds[copy.id] = 1; recs.push(copy); byKey[nk] = copy;
        stats.added++;
      }
    });
    merged.deletedTracker = mergeTracker(oldDs.deletedTracker, fresh.deletedTracker);
    merged.meta.corrections = (fresh.meta && fresh.meta.corrections) || [];
    merged.meta.source_file = (fresh.meta && fresh.meta.source_file) || oldDs.meta.source_file;
    return { ds: merged, stats: stats };
  }
  /* ---------- type-scoped replacement ----------
   * A workbook may only cover one content type (e.g. the final Comments
   * sheet). That type then becomes authoritative: records of that type which
   * are absent from the file are REMOVED, while every other type (Posts), the
   * deleted/repost tracker and other types' corrections stay untouched.
   * Matched rows keep their existing record id; new rows get the next free id. */
  function mergeTypeReplace(oldDs, fresh, aliases) {
    aliases = aliases || {};
    var merged = JSON.parse(JSON.stringify(oldDs));
    merged.meta = merged.meta || {};
    var types = {}, typeList = [];
    fresh.records.forEach(function (r) {
      if (!types[r.contentType]) { types[r.contentType] = 1; typeList.push(r.contentType); }
    });
    var oldRecs = merged.records || [];
    var oldByKey = {}, usedIds = {}, maxSeq = 0;
    oldRecs.forEach(function (r) {
      var m = /^[PC](\d+)$/.exec(r.id || '');
      if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
      usedIds[r.id] = 1;
      if (types[r.contentType]) oldByKey[normKey(r)] = r;
    });
    var matchedByOldId = {}, added = [];
    fresh.records.forEach(function (nr) {
      var nk = normKey(nr), ok = aliases[nk] || nk;
      var target = oldByKey[nk] || oldByKey[ok];
      var copy = JSON.parse(JSON.stringify(nr));
      if (target) {
        copy.id = target.id;
        matchedByOldId[target.id] = copy;
      } else {
        added.push(copy);
      }
    });
    var out = [], removed = 0;
    oldRecs.forEach(function (r) {
      if (!types[r.contentType]) { out.push(r); return; }
      if (matchedByOldId[r.id]) out.push(matchedByOldId[r.id]);
      else removed++;
    });
    added.forEach(function (r) {
      var prefix = r.contentType === 'comment' ? 'C' : 'P';
      do { maxSeq++; r.id = prefix + String(maxSeq).padStart(4, '0'); } while (usedIds[r.id]);
      usedIds[r.id] = 1;
      out.push(r);
    });
    merged.records = out;
    /* Workbench-only corrections of a replaced type describe values that no
     * longer exist (the sheet is now authoritative); other types keep theirs. */
    merged.meta.corrections = (merged.meta.corrections || []).filter(function (c) {
      return !types[String(c.key || '').split('|')[0]];
    });
    merged.deletedTracker = mergeTracker(oldDs.deletedTracker, fresh.deletedTracker);
    merged.meta.source_file = (fresh.meta && fresh.meta.source_file) || oldDs.meta.source_file;
    return {
      ds: merged,
      stats: {
        matched: Object.keys(matchedByOldId).length, added: added.length, removed: removed,
        types: typeList,
        keptOther: oldRecs.filter(function (r) { return !types[r.contentType]; }).length
      }
    };
  }
  function diffRecords(oldRecs, newRecs, aliases) {
    aliases = aliases || {};
    var om = {}, matchedOld = {}, pairs = [], added = [];
    oldRecs.forEach(function (r) { om[normKey(r)] = r; });
    newRecs.forEach(function (r) {
      var nk = normKey(r), ok = aliases[nk] || nk;
      var o = om[nk] || om[ok];
      if (o) { matchedOld[normKey(o)] = 1; pairs.push({ rec: r, old: o, alias: nk !== ok }); }
      else added.push(r);
    });
    var removed = oldRecs.filter(function (r) { return !matchedOld[normKey(r)]; });
    var changed = [], merged = 0;
    pairs.forEach(function (p) {
      var diffs = [];
      DIFF_FIELDS.forEach(function (f) {
        var a = readField(p.old, f[0]), b = readField(p.rec, f[0]);
        if (String(a === null || a === undefined ? '' : a) !== String(b === null || b === undefined ? '' : b)) {
          diffs.push({ label: f[1], from: a, to: b });
        }
      });
      if (p.alias) merged++;
      if (diffs.length) changed.push({ rec: p.rec, diffs: diffs, alias: p.alias });
    });
    return { added: added, removed: removed, changed: changed, merged: merged, matched: pairs.length };
  }
  function shortRec(r) {
    return '[' + (r.id || '—') + '] ' + String(r.title || r.body || '(无标题)').slice(0, 30);
  }
  function renderDiff(d, recon, mode, keptFeatured, info) {
    info = info || {};
    var partial = info.scope === 'partial';
    var typeScope = info.scope === 'type';
    var typeNames = (info.types || []).map(function (t) { return t === 'comment' ? '评论' : '发帖'; }).join('、');
    var lines = [];
    d.added.slice(0, 6).forEach(function (r) { lines.push('<div class="diff-add">＋ 新增 ' + esc(shortRec(r)) + '</div>'); });
    d.removed.slice(0, 6).forEach(function (r) { lines.push('<div class="diff-del">－ 移除 ' + esc(shortRec(r)) + '</div>'); });
    d.changed.slice(0, 8).forEach(function (c) {
      lines.push('<div class="diff-chg">~ ' + esc(shortRec(c.rec)) +
        (c.alias ? ' <span class="dim">（标题有改动，按相同链接识别为同一条）</span>' : '') + ' · ' +
        c.diffs.map(function (x) { return esc(x.label) + ' ' + esc(x.from === '' || x.from === null ? '空' : x.from) + ' → ' + esc(x.to === '' || x.to === null ? '空' : x.to); }).join('，') + '</div>');
    });
    var more = (d.added.length + d.removed.length + d.changed.length) - lines.length;
    if (more > 0) lines.push('<div class="dim">…另有 ' + more + ' 处变化</div>');
    var head = partial
      ? '<div class="diff-head">局部更新：更新 <b>' + info.updated + '</b> 条 · 新增 <b>' + d.added.length +
        '</b> 条 · 另外 <b>' + info.untouched + '</b> 条历史记录未在本表中，<b>已原样保留</b>' +
        (d.merged ? ' · <b>' + d.merged + '</b> 条按相同链接识别为同一条' : '') + '</div>'
      : typeScope
        ? '<div class="diff-head">按类型替换（' + esc(typeNames) + '）：更新 <b>' + info.updated + '</b> 条 · 新增 <b>' +
          info.replacedAdded + '</b> 条 · 移除表内不存在的 <b>' + info.replacedRemoved + '</b> 条 · 其他类型 <b>' +
          info.keptOther + '</b> 条原样保留</div>'
        : '<div class="diff-head">与上一版相比：新增 <b>' + d.added.length + '</b> 条 · 移除 <b>' + d.removed.length +
          '</b> 条 · <b>' + d.changed.length + '</b> 条字段变化' +
          (d.merged ? ' · <b>' + d.merged + '</b> 条按相同链接识别为同一条' : '') + '</div>';
    var looksPartial = info.newCount < info.oldCount * 0.6;
    var warn = (!partial && !typeScope && d.removed.length)
      ? '<div class="diff-warn">⚠ ' + (looksPartial
          ? '<b>这份表只有 ' + info.newCount + ' 条，线上有 ' + info.oldCount + ' 条，看起来是一份局部表。</b>'
          : '') + '整表替换会移除 <b>' + d.removed.length + '</b> 条历史记录。若只想更新表里这几行：' +
        '<button type="button" class="btn" id="diffFixScope">一键改成局部更新并重新导入</button></div>'
      : '';
    var modeNote = partial
      ? (mode === 'new'
          ? '表里出现的记录以新 Excel 为准（覆盖 <b>' + recon.overridden + '</b> 个手工校正字段）；表里没出现的记录及其手工校正原样保留'
          : '沿用后台手工校正 <b>' + recon.applied + '</b> 条（新 Excel 不覆盖）；表里没出现的记录原样保留')
      : typeScope
        ? '本表仅包含' + esc(typeNames) + '：「' + esc(typeNames) + '」以新表为准重建（更新 ' + info.updated + ' · 新增 ' +
          info.replacedAdded + ' · 移除 ' + info.replacedRemoved + '），其后台手工校正已清除；其他类型记录 / 校正与删帖追踪原样保留'
        : (mode === 'new'
          ? '同名记录以新 Excel 为准：覆盖 <b>' + recon.overridden + '</b> 个手工校正字段，新表未填的 <b>' + recon.kept + '</b> 个字段沿用后台值'
          : '沿用后台手工校正 <b>' + recon.applied + '</b> 条（新 Excel 不覆盖）');
    $('diffBox').innerHTML = warn + head +
      '<div class="diff-sub">' + modeNote +
      ' · 总目标 / 小项目标 · ' + keptFeatured + ' 个独立进度卡' +
      ((partial || typeScope) ? ' · 删帖追踪 ' + info.tracker + ' 条已保留' : '') + '</div>' +
      (lines.length ? '<details><summary>查看变化明细</summary><div class="diff-list">' + lines.join('') + '</div></details>' : '');
    $('diffBox').hidden = false;
  }

  async function handleFile(file) {
    if (!file) return;
    msg('dataMsg', '正在解析 ' + file.name + ' …', 'info');
    $('parseBox').hidden = true;
    try {
      state.lastFile = file;
      state.importBaseline = JSON.parse(JSON.stringify(state.ds));
      var buf = await file.arrayBuffer();
      var wb = XLSX.read(buf, { type: 'array', cellDates: false });
      var fresh = P.parseWorkbook(wb, { sourceName: file.name });
      var diag = fresh.diagnostics || null;
      delete fresh.diagnostics;   /* UI-only metadata must never reach data.enc */
      if (!fresh.records.length) throw new Error('未识别到任何发布记录，请检查模板结构');
      var oldRecs = JSON.parse(JSON.stringify(state.ds.records));
      var oldCorr = (state.ds.meta && state.ds.meta.corrections) || [];
      var mode = $('importMode').value;
      var scope = $('importScope').value;
      var aliases = urlAliases(oldRecs, fresh.records);
      /* Type-scoped replacement treats the sheet as authoritative for the
       * types it contains, so old manual corrections are never re-applied. */
      var recon = scope === 'type'
        ? { applied: 0, overridden: 0, kept: 0, cleaned: 0 }
        : reconcileImported(fresh, oldCorr, mode, aliases);
      var ds = fresh, m = null;
      if (scope === 'partial') {
        m = mergePartial(state.ds, fresh, aliases);
        ds = m.ds;
      } else if (scope === 'type') {
        m = mergeTypeReplace(state.ds, fresh, aliases);
        ds = m.ds;
      }
      var d = diffRecords(oldRecs, ds.records, aliases);
      var untouched = scope === 'partial' ? Math.max(0, oldRecs.length - (m ? m.stats.matched : 0)) : 0;
      state.lastImport = {
        scope: scope, removed: d.removed.length,
        oldCount: oldRecs.length, newCount: fresh.records.length
      };
      var info = {
        scope: scope, untouched: untouched, updated: m ? m.stats.matched : 0,
        oldCount: oldRecs.length, newCount: fresh.records.length,
        tracker: (ds.deletedTracker || []).length,
        types: (m && m.stats && m.stats.types) || [],
        replacedAdded: m && m.stats && m.stats.added !== undefined ? m.stats.added : d.added.length,
        replacedRemoved: m && m.stats && m.stats.removed !== undefined ? m.stats.removed : d.removed.length,
        keptOther: m && m.stats && m.stats.keptOther !== undefined ? m.stats.keptOther : 0
      };
      var fullNote = '解析完成：' + ds.records.length + ' 条记录（发帖 ' +
        ds.records.filter(function (r) { return r.contentType === 'post'; }).length + ' / 评论 ' +
        ds.records.filter(function (r) { return r.contentType === 'comment'; }).length + '），删帖追踪 ' +
        (ds.deletedTracker || []).length + ' 条' +
        (mode === 'new'
          ? '，同名记录已按新 Excel 覆盖（' + recon.overridden + ' 个手工校正字段被取代）'
          : '，已回填 ' + recon.applied + ' 条手工校正') + '。';
      var partialNote = scope === 'partial'
        ? '局部更新完成：本次表内 ' + fresh.records.length + ' 条（更新 ' + m.stats.matched +
          ' / 新增 ' + m.stats.added + '），另外 ' + untouched + ' 条历史记录原样保留，现共 ' + ds.records.length +
          ' 条记录，删帖追踪 ' + (ds.deletedTracker || []).length + ' 条。'
        : '';
      var typeNote = scope === 'type'
        ? '按类型替换完成（' + info.types.map(function (t) { return t === 'comment' ? '评论' : '发帖'; }).join('、') +
          '）：本次表内 ' + fresh.records.length + ' 条（更新 ' + m.stats.matched + ' / 新增 ' + m.stats.added +
          ' / 移除表内不存在的 ' + m.stats.removed + '），其他类型 ' + m.stats.keptOther +
          ' 条原样保留，现共 ' + ds.records.length + ' 条记录，删帖追踪 ' + (ds.deletedTracker || []).length + ' 条。'
        : '';
      setDataset(ds, scope === 'partial' ? partialNote : (scope === 'type' ? typeNote : fullNote));
      renderDiff(d, recon, mode, (collectFeatured() || currentFeatured()).length, info);
      state.lastParse = { diag: diag, count: fresh.records.length, at: Date.now() };
      renderParsePreview(diag, fresh.records);
    } catch (e) {
      $('parseBox').hidden = true;
      msg('dataMsg', '✗ 解析失败：' + (e.message || e), 'err');
    }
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
      '<b>KPI 达成：</b>发帖 <b>' + fmt(t.postRetained) + ' / ' + fmt(t.targetPosts) +
      '（' + p(t.postAchievement) + '）</b>，评论 <b>' + fmt(t.commentRetained) + ' / ' + fmt(t.targetComments) +
      '（' + p(t.commentAchievement) + '）</b>。';
  }

  /* ---------- deleted / repost tracker editor ----------
   * A deleted post is never physically removed: it stays in the tracker with a
   * repost status. The replacement post is a separate record in 逐条校准 and
   * only counts toward KPI once its own 7-day retention is confirmed. */
  var REPOST_OPTS = [['pending', '待补发'], ['reposted', '已补发'], ['dropped', '不补发']];
  var REPOST_TEXT = { pending: '待补发', reposted: '已补发', dropped: '不补发' };
  function repostStatusOf(t) { return t.repostStatus || 'pending'; }
  function repostDateKey(t) {
    var d = String(t.publishDate || '').trim();
    var m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(d);
    if (!m) return '';
    return m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2);
  }
  function updateRepostSortUi() {
    var th = $('rpDateTh'), arrow = $('rpSortArrow');
    if (!th || !arrow) return;
    var asc = state.repostSort === 'asc';
    arrow.textContent = asc ? '↑' : '↓';
    th.title = asc ? '当前：原日期升序（旧 → 新）· 点击改降序' : '当前：原日期降序（新 → 旧）· 点击改升序';
  }
  /* Only the display order changes: each row keeps its original deletedTracker
   * index in data-tid, so edits and deletions still hit the right entry. */
  function sortedRepostRows(list) {
    var dir = state.repostSort === 'desc' ? -1 : 1;
    return list.map(function (t, i) { return { t: t, i: i }; }).sort(function (a, b) {
      var da = repostDateKey(a.t), db = repostDateKey(b.t);
      if (!da && !db) return a.i - b.i;
      if (!da) return 1;            /* undated rows always last, either direction */
      if (!db) return -1;
      if (da === db) return a.i - b.i;
      return (da < db ? -1 : 1) * dir;
    });
  }
  function renderRepostTable() {
    if (!state.ds) return;
    /* Excel's "删帖补发" sheet is a manual log and can lag behind the Posts
     * sheet. Materialise any unlogged deleted Post into deletedTracker so it
     * shows up here and can be edited/published like a normal tracker row.
     * buildTrackerView is idempotent, so repeated renders never duplicate rows.
     * Called from enterWorkspace BEFORE state.baseline is captured: these
     * auto-filled rows are not treated as unsaved user edits. */
    state.ds.deletedTracker = P.buildTrackerView(state.ds);
    updateRepostSortUi();
    var list = state.ds.deletedTracker || [];
    var c = { pending: 0, reposted: 0, dropped: 0 };
    list.forEach(function (t) { c[repostStatusOf(t)]++; });
    $('repostSummary').textContent = '共 ' + list.length + ' 条 · 待补发 ' + c.pending +
      ' · 已补发 ' + c.reposted + ' · 不补发 ' + c.dropped;
    if (!list.length) {
      $('repostBody').innerHTML = '<tr><td colspan="8" class="empty">暂无删帖记录，可点「＋ 补记一条」补登</td></tr>';
      return;
    }
    $('repostBody').innerHTML = sortedRepostRows(list).map(function (row) {
      var t = row.t, i = row.i;
      var st = repostStatusOf(t), manual = !!t.manual;
      var first = manual
        ? '<input class="cell-input rp-input" data-tid="' + i + '" data-f="title" placeholder="原被删帖标题" value="' + esc(t.title || '') + '">' +
          '<input class="cell-input rp-input" data-tid="' + i + '" data-f="batch" placeholder="批次（可留空）" value="' + esc(t.batch || '') + '">'
        : '<div>' + esc(t.title || '—') + '</div><div class="dim">' + esc(t.batch || '—') + '</div>';
      var prod = manual
        ? selectHtml('productId', t.productId || '', [['', '—']].concat(PRODUCT_OPTS))
            .replace('data-field="productId"', 'data-tid="' + i + '" data-f="productId"')
        : esc((PRODUCT_OPTS.filter(function (o) { return o[0] === t.productId; })[0] || [ '', t.productRaw || '—' ])[1]);
      var date = manual
        ? '<input class="cell-input rp-input" data-tid="' + i + '" data-f="publishDate" placeholder="YYYY-MM-DD" value="' + esc(t.publishDate || '') + '">'
        : esc(t.publishDate || '—');
      return '<tr data-row-tid="' + i + '" class="' + (manual ? 'is-new ' : '') + 'rp-' + st + '">' +
        '<td class="left">' + first + '</td>' +
        '<td class="left">' + prod + '</td>' +
        '<td>' + date + '</td>' +
        '<td><select class="rp-select" data-tid="' + i + '" data-f="repostStatus">' +
          REPOST_OPTS.map(function (o) { return '<option value="' + o[0] + '"' + (st === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') +
        '</select></td>' +
        '<td><input class="cell-input rp-input" data-tid="' + i + '" data-f="repostTitle" placeholder="补发后的新标题（标题变了才填）" value="' + esc(t.repostTitle || '') + '"></td>' +
        '<td><input class="cell-input rp-input" data-tid="' + i + '" data-f="repostRef" placeholder="补发链接或记录号（如 P0077）" value="' + esc(t.repostRef || '') + '"></td>' +
        '<td><input class="cell-input rp-input" data-tid="' + i + '" data-f="note" placeholder="角度调整 / 不补发原因" value="' + esc(t.note || '') + '"></td>' +
        '<td class="c-act">' + (manual ? '<button class="btn" data-rpdel="' + i + '" title="删除这条补记">×</button>' : '<span class="dim">—</span>') + '</td>' +
      '</tr>';
    }).join('');
  }
  function onRepostChange(e) {
    var el = e.target;
    if (!el.dataset || el.dataset.f === undefined || el.dataset.tid === undefined) return;
    var i = Number(el.dataset.tid);
    var t = (state.ds && state.ds.deletedTracker || [])[i];
    if (!t) return;
    var f = el.dataset.f;
    t[f] = el.value;
    if (f === 'repostStatus') {
      var tr = el.closest('tr');
      if (tr) tr.className = (t.manual ? 'is-new ' : '') + 'rp-' + el.value;
      msg('repostMsg', el.value === 'reposted'
        ? '已标为「已补发」：标题改过就填「补发后标题」，再填补发链接或新记录号；新帖在「逐条校准」另记一条「已发布」。'
        : el.value === 'dropped'
          ? '已标为「不补发」：这条不再等待补发，也不会计入 KPI。'
          : '已标回「待补发」。', 'info');
    } else if (f === 'repostTitle') {
      msg('repostMsg', '✓ 已记录补发后的新标题。原帖标题保持原样，前台附录会显示「原标题 → 新标题」；补发的新帖仍要在「逐条校准」另记一条。', 'ok');
    } else if (f === 'repostRef' && repostStatusOf(t) === 'reposted') {
      msg('repostMsg', '✓ 已记录补发指向。补发的新帖请在「逐条校准」里另记一条，满 7 天后再改成「已留存7天」。', 'ok');
    } else {
      msg('repostMsg', '✓ 已记录，发布后生效。', 'ok');
    }
    var cc = { pending: 0, reposted: 0, dropped: 0 }, rr = state.ds.deletedTracker || [];
    rr.forEach(function (x) { cc[repostStatusOf(x)]++; });
    $('repostSummary').textContent = '共 ' + rr.length + ' 条 · 待补发 ' +
      cc.pending + ' · 已补发 ' + cc.reposted + ' · 不补发 ' + cc.dropped;
    preview(); afterChange();
  }
  function addRepost() {
    if (!state.ds) return;
    state.ds.deletedTracker = state.ds.deletedTracker || [];
    state.ds.deletedTracker.push({
      manual: true, manualId: 'm' + Date.now() + Math.floor(Math.random() * 1000),
      snapshot: '', group: '', batch: '', title: '', productId: '', productRaw: '',
      subreddit: '', publishDate: '', url: '',
      metrics: { upvotes: null, commentsReceived: null, impressions: null },
      retention: 'deleted', repostStatus: 'pending', repostTitle: '', repostRef: '', note: ''
    });
    $('repostDetails').open = true;
    renderRepostTable(); preview(); afterChange();
    var newIdx = state.ds.deletedTracker.length - 1;
    var inputs = $('repostBody').querySelectorAll('tr[data-row-tid="' + newIdx + '"] input[data-f="title"]');
    if (inputs.length) inputs[0].focus();
    msg('repostMsg', '✓ 已补记一条空白删帖记录，填好标题 / 日期 / 状态即可；原记录删掉了也能补登。', 'ok');
  }
  function deleteRepost(i) {
    var t = (state.ds && state.ds.deletedTracker || [])[i];
    if (!t || !t.manual) return;
    state.ds.deletedTracker.splice(i, 1);
    renderRepostTable(); preview(); afterChange();
    msg('repostMsg', '✓ 已删除这条补记。', 'ok');
  }

  /* ---------- record editor ---------- */
  function initEditFilters() {
    $('eProduct').innerHTML = '<option value="">全部产品 / 活动</option>' +
      PRODUCT_OPTS.map(function (o) { return '<option value="' + o[0] + '">' + esc(o[1]) + '</option>'; }).join('');
    $('bProduct').innerHTML = '<option value="">不改</option>' +
      PRODUCT_OPTS.map(function (o) { return '<option value="' + o[0] + '">' + esc(o[1]) + '</option>'; }).join('');
  }
  function filteredEdit() {
    var fp = $('eProduct').value, ft = $('eType').value, fr = $('eRet').value,
        fs = $('eStatus').value, only = $('eOnly').value,
        q = $('eSearch').value.trim().toLowerCase();
    var cm = correctionsMap();
    return (state.ds.records || []).filter(function (r) {
      if (fp && r.productId !== fp) return false;
      if (ft && r.contentType !== ft) return false;
      if (fr && r.retention !== fr) return false;
      if (fs && r.status !== fs) return false;
      if (only === 'edited' && !cm[state.keyById[r.id] || normKey(r)]) return false;
      if (only === 'missing_url' && !isMissingLink(r)) return false;
      if (q) {
        var hay = (String(r.title || '') + ' ' + String(r.subreddit || '') + ' ' + String(r.id || '') +
          ' ' + String(r.urls && r.urls.content || '') + ' ' + String(r.urls && r.urls.parent || '')).toLowerCase();
        if (hay.indexOf(q) < 0) return false;
      }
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
  /* A persistent, always-visible link column: switching a record from "已审核"
   * to "已发布" must not require hunting inside a collapsed detail row. */
  function linkCellHtml(r) {
    var u = readField(r, 'contentUrl'), miss = isMissingLink(r);
    var open = /^https?:\/\//i.test(u)
      ? '<a class="link-open" href="' + esc(u) + '" target="_blank" rel="noopener noreferrer" title="打开这条发布链接">↗</a>' : '';
    return '<td class="link-cell' + (miss ? ' need' : '') + '">' +
      '<input class="cell-input url' + (miss ? ' need' : '') + '" data-field="contentUrl" value="' + esc(u) +
      '" placeholder="' + (miss ? '⚠ 待补发布链接' : '粘贴 Reddit 链接') +
      '" title="粘贴后按回车或点空白处保存">' + open + '</td>';
  }
  function refreshLinkCell(row, rec) {
    var td = row && row.querySelector ? row.querySelector('td.link-cell') : null;
    if (!td) { updateLinkAlert(); return; }
    var u = readField(rec, 'contentUrl'), miss = isMissingLink(rec);
    var inp = td.querySelector('input');
    td.classList.toggle('need', miss);
    if (inp) {
      inp.classList.toggle('need', miss);
      inp.placeholder = miss ? '⚠ 待补发布链接' : '粘贴 Reddit 链接';
    }
    var old = td.querySelector('a.link-open'); if (old) old.remove();
    if (/^https?:\/\//i.test(u)) {
      td.insertAdjacentHTML('beforeend', '<a class="link-open" href="' + esc(u) +
        '" target="_blank" rel="noopener noreferrer" title="打开这条发布链接">↗</a>');
    }
    updateLinkAlert();
  }
  function updateLinkAlert() {
    var b = $('linkAlert'); if (!b) return;
    var n = missingLinks().length;
    b.hidden = n === 0;
    b.innerHTML = '⚠ 已发布待补链接 <b>' + n + '</b> 条';
    b.title = '筛选出已发布但还没填链接的 ' + n + ' 条记录（不含已删帖）';
  }
  function firstRowById(id) {
    var out = null;
    Array.prototype.forEach.call(document.querySelectorAll('#editBody .rec-row'), function (tr) {
      if (tr.dataset.id === id) out = tr;
    });
    return out;
  }
  function focusLinkFor(id) {
    var tr = firstRowById(id);
    if (!tr) {
      msg('editMsg', '⚠ 已改为「已发布」。这条记录不在当前筛选里，点上方「⚠ 已发布待补链接」即可找到并补链接。', 'warn');
      toast('记得补上发布链接');
      return;
    }
    var inp = tr.querySelector('td.link-cell input');
    if (!inp) return;
    try { inp.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' }); } catch (e) { /* older browsers */ }
    inp.focus(); inp.select();
    msg('editMsg', '⚠ 已改为「已发布」：请在「发布链接」列粘贴 Reddit 链接，回车或点空白处保存。', 'warn');
    toast('记得补上发布链接');
  }
  function detailRow(r, key, c) {
    var changed = c && c.fields ? Object.keys(c.fields).map(function (f) { return FIELD_LABEL[f] || f; }).join('、') : '';
    var src = r.source ? (r.source.sheet || '—') + ' · 第 ' + (r.source.row || '—') + ' 行' : '手工新增';
    var isPost = r.contentType === 'post';
    var grid = '<label>完整标题 / 内容' + inputHtml('title', readField(r, 'title'), 'title') + '</label>' +
      (isPost ? '' : '<label>原帖链接（评论所在的帖子）' + inputHtml('parentUrl', readField(r, 'parentUrl'), 'url') + '</label>') +
      '<div class="rd-hint">' + (isPost
        ? '发布链接填在上方「发布链接」列；前台「发布明细 → 链接」会直接跳转到该帖。'
        : '评论链接填在上方「发布链接」列；这里只填它所属的原帖链接。') + '</div>';
    return '<tr class="detail-row" data-id="' + esc(r.id) + '"><td colspan="12">' +
      '<div class="rec-detail">' +
        '<div class="rd-meta"><b>' + esc(r.id) + '</b> · ' + esc(src) +
          (c ? ' · <span class="rd-changed">已校正：' + esc(changed || (c.isNew ? '新增记录' : '—')) + '</span>' : '') +
          ' · <span class="rd-key">' + esc(key) + '</span></div>' +
        '<div class="rd-grid">' + grid + '</div>' +
        '<div class="rd-actions">' +
          (c ? '<button class="btn" data-revert="1">还原本条</button>' : '<span class="dim">未校正</span>') +
        '</div>' +
      '</div></td></tr>';
  }
  function renderEditTable() {
    if (!state.ds) return;
    var sc = document.querySelector('.edit-scroll');
    var top = sc ? sc.scrollTop : 0;
    var list = filteredEdit(), cm = correctionsMap();
    var shown = list.slice(0, state.editLimit);
    $('eCount').textContent = '匹配 ' + list.length + ' 条 · 已校正 ' + Object.keys(cm).length +
      ' 条 · 待补链接 ' + missingLinks().length + ' 条';
    $('eMoreBtn').hidden = true;
    updateLinkAlert();
    if (!shown.length) {
      $('editBody').innerHTML = '<tr><td colspan="12" class="empty">没有匹配的记录</td></tr>';
      updateBulk();
      return;
    }
    $('editBody').innerHTML = shown.map(function (r) {
      var key = state.keyById[r.id] || normKey(r), c = cm[key];
      var isNew = !!(c && c.isNew);
      var exp = !!state.expanded[r.id], sel = !!state.selected[r.id];
      var main = '<tr class="rec-row ' + (c ? 'edited ' : '') + (isNew ? 'is-new' : '') + '" data-id="' + esc(r.id) + '">' +
        '<td class="c-check"><input type="checkbox" class="row-sel" data-sel="1"' + (sel ? ' checked' : '') +
          '><button class="row-exp' + (exp ? ' open' : '') + '" data-exp="1" title="展开完整标题 / 原帖链接">›</button></td>' +
        '<td>' + inputHtml('publishDate', readField(r, 'publishDate'), 'date') + '</td>' +
        '<td>' + selectHtml('productId', readField(r, 'productId'), PRODUCT_OPTS) + '</td>' +
        '<td class="title-cell">' + (c ? '<i class="edited-dot" title="已校正"></i>' : '') +
          '<span class="type-tag ' + r.contentType + '">' + (r.contentType === 'post' ? '帖' : '评') + '</span>' +
          inputHtml('title', readField(r, 'title'), 'title') + '</td>' +
        '<td>' + inputHtml('subreddit', readField(r, 'subreddit'), 'sub') + '</td>' +
        '<td>' + selectHtml('status', readField(r, 'status'), STATUS_OPTS) + '</td>' +
        linkCellHtml(r) +
        '<td>' + selectHtml('retention', readField(r, 'retention'), RET_OPTS) + '</td>' +
        '<td>' + inputHtml('impressions', readField(r, 'impressions'), 'num') + '</td>' +
        '<td>' + inputHtml('upvotes', readField(r, 'upvotes'), 'num') + '</td>' +
        '<td>' + inputHtml('commentsReceived', readField(r, 'commentsReceived'), 'num') + '</td>' +
        '<td class="c-act"><button class="row-del" data-del="1" title="删除这条记录">✕</button></td>' +
      '</tr>';
      return main + (exp ? detailRow(r, key, c) : '');
    }).join('');
    if (sc) sc.scrollTop = top;
    updateBulk();
  }
  function findRecord(id) {
    for (var i = 0; i < state.ds.records.length; i++) {
      if (state.ds.records[i].id === id) return state.ds.records[i];
    }
    return null;
  }
  function refreshEditCount() {
    $('eCount').textContent = '匹配 ' + filteredEdit().length + ' 条 · 已校正 ' +
      Object.keys(correctionsMap()).length + ' 条 · 待补链接 ' + missingLinks().length + ' 条';
  }
  function markRowEdited(tr, field) {
    var row = tr.classList.contains('detail-row') ? tr.previousElementSibling : tr;
    if (!row || !row.classList.contains('rec-row')) return;
    row.classList.add('edited');
    var cell = row.querySelector('.title-cell');
    if (cell && !cell.querySelector('.edited-dot')) {
      var i = document.createElement('i');
      i.className = 'edited-dot'; i.title = '已校正';
      cell.insertBefore(i, cell.firstChild);
    }
    var input = tr.querySelector('[data-field="' + field + '"]');
    if (input) input.classList.add('cell-changed');
  }
  function needsRerender(field) {
    if ($('eOnly').value === 'edited' || $('eOnly').value === 'missing_url') return true;
    if (field === 'productId' && $('eProduct').value) return true;
    if (field === 'retention' && $('eRet').value) return true;
    if (field === 'status' && $('eStatus').value) return true;
    if ((field === 'title' || field === 'subreddit' || field === 'contentUrl' || field === 'parentUrl') && $('eSearch').value) return true;
    return false;
  }
  function onEditChange(e) {
    var el = e.target;
    if (!el.dataset || !el.dataset.field) return;
    var tr = el.closest('tr'); if (!tr || !tr.dataset.id) return;
    var rec = findRecord(tr.dataset.id); if (!rec) return;
    var field = el.dataset.field, val = el.value;
    if (field === 'contentUrl' || field === 'parentUrl') { val = normalizeUrl(val); el.value = val; }
    writeField(rec, field, val);
    saveCorrection(rec, field, val);
    preview();
    markRowEdited(tr, field);
    var mainRow = tr.classList.contains('detail-row') ? tr.previousElementSibling : tr;
    if (field === 'status' || field === 'contentUrl' || field === 'parentUrl') refreshLinkCell(mainRow || tr, rec);
    refreshEditCount();
    afterChange();
    updateLinkAlert();
    var needLink = (field === 'status' && val === 'published' && isMissingLink(rec));
    var badUrl = (field === 'contentUrl' || field === 'parentUrl') && !!val && !/^https?:\/\//i.test(val);
    if (!needLink) {
      msg('editMsg', badUrl
        ? '⚠ 这不像完整链接（需以 https:// 开头，或为 reddit.com/… 这类域名），前台不会生成可点击跳转。'
        : '✓ 已修改「' + (FIELD_LABEL[field] || field) + '」，上方数字已联动，发布后生效。',
        badUrl ? 'warn' : 'ok');
    }
    if (needsRerender(field)) renderEditTable();
    if (needLink) focusLinkFor(tr.dataset.id);
  }
  function onEditClick(e) {
    var t = e.target;
    var expBtn = t.closest ? t.closest('[data-exp]') : null;
    if (expBtn) {
      var row = expBtn.closest('tr');
      var id = row.dataset.id;
      if (state.expanded[id]) {
        delete state.expanded[id];
        var next = row.nextElementSibling;
        if (next && next.classList.contains('detail-row')) next.remove();
        expBtn.classList.remove('open');
      } else {
        state.expanded[id] = true;
        var rec = findRecord(id);
        var cm = correctionsMap(), key = state.keyById[id] || normKey(rec);
        row.insertAdjacentHTML('afterend', detailRow(rec, key, cm[key]));
        expBtn.classList.add('open');
      }
      return;
    }
    var delBtn = t.closest ? t.closest('[data-del]') : null;
    if (delBtn) {
      if (delBtn.dataset.armed === '1') { deleteRecord(delBtn); return; }
      delBtn.dataset.armed = '1'; delBtn.textContent = '确认?'; delBtn.style.color = 'var(--red)';
      clearTimeout(delBtn._t);
      delBtn._t = setTimeout(function () {
        delBtn.dataset.armed = ''; delBtn.textContent = '✕'; delBtn.style.color = '';
      }, 4000);
      return;
    }
    var revBtn = t.closest ? t.closest('[data-revert]') : null;
    if (revBtn) {
      var drow = revBtn.closest('tr');
      revertRecord(drow.dataset.id);
    }
  }
  function onEditSelect(e) {
    var el = e.target;
    if (!el.classList.contains('row-sel')) return;
    var tr = el.closest('tr');
    if (!tr || !tr.dataset.id) return;
    state.selected[tr.dataset.id] = el.checked;
    updateBulk();
  }
  function selectAll(e) {
    var checked = e.target.checked;
    filteredEdit().forEach(function (r) { state.selected[r.id] = checked; });
    Array.prototype.forEach.call(document.querySelectorAll('#editBody .row-sel'), function (b) { b.checked = checked; });
    updateBulk();
  }
  function updateBulk() {
    var ids = Object.keys(state.selected).filter(function (k) { return state.selected[k]; });
    $('bulkBar').hidden = ids.length === 0;
    if (!ids.length) $('pasteBox').hidden = true;
    $('bulkCount').textContent = '已选 ' + ids.length + ' 条';
    var rows = document.querySelectorAll('#editBody .rec-row');
    var all = rows.length > 0 && Array.prototype.every.call(rows, function (tr) {
      return state.selected[tr.dataset.id];
    });
    $('eAll').checked = all;
  }
  /* ---------- bulk link paste ---------- */
  function selectedRecords() {
    return filteredEdit().filter(function (r) { return !!state.selected[r.id]; });
  }
  function openPaste() {
    var list = selectedRecords();
    if (!list.length) { msg('editMsg', '请先勾选要补链接的记录（表格最左列）', 'err'); return; }
    $('pasteList').innerHTML = list.slice(0, 40).map(function (r, i) {
      return '<span class="pb-item"><b>' + (i + 1) + '</b> ' + esc(r.id) + ' · ' +
        esc(String(r.title || r.body || '').slice(0, 24)) + '</span>';
    }).join('') + (list.length > 40 ? '<span class="pb-item">…共 ' + list.length + ' 条</span>' : '');
    $('pasteUrls').value = '';
    $('pasteNote').textContent = '已选 ' + list.length + ' 条 · 一行对应一条';
    $('pasteBox').hidden = false;
    $('pasteUrls').focus();
  }
  /* Pull the URL out of a line so "title <tab> url" copied from Excel also works. */
  function extractUrl(line) {
    var s = String(line === undefined || line === null ? '' : line).trim();
    if (!s) return '';
    var m = s.match(/https?:\/\/\S+/i) || s.match(/(?:www\.|[\w-]+(?:\.[\w-]+)+)\/\S*/i);
    return m ? m[0] : s;
  }
  function applyPaste() {
    var list = selectedRecords(), lines = $('pasteUrls').value.split(/\r?\n/);
    var n = 0, skip = 0;
    list.forEach(function (rec, i) {
      var raw = extractUrl(lines[i]);
      if (!raw) { skip++; return; }
      writeField(rec, 'contentUrl', raw);
      saveCorrection(rec, 'contentUrl', normalizeUrl(raw));
      n++;
    });
    $('pasteBox').hidden = true;
    $('pasteUrls').value = '';
    state.selected = {};
    preview(); renderEditTable(); afterChange();
    msg('editMsg', '✓ 已为 ' + n + ' 条记录填入发布链接' +
      (skip ? '，' + skip + ' 条空行已跳过' : '') + '。点输入框右侧 ↗ 可核对。', 'ok');
    toast('已填入 ' + n + ' 条链接');
  }
  function jumpToMissingLinks() {
    ['eProduct', 'eType', 'eRet', 'eStatus', 'eSearch'].forEach(function (i) { $(i).value = ''; });
    syncEditTabs();
    $('eOnly').value = 'missing_url';
    renderEditTable();
    $('stepCorrect').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  function confirmMissingLinks() {
    var n = missingLinks().length;
    if (!n) return true;
    var ok = window.confirm('还有 ' + n + ' 条「已发布」记录没填发布链接，看板「发布明细」里这些记录将无法跳转。\n\n点「确定」仍然继续发布；点「取消」返回逐条补链接。');
    if (!ok) { jumpToMissingLinks(); toast('已筛出待补链接的记录'); }
    return ok;
  }
  /* Guard against publishing a small incremental sheet as a full replacement. */
  function confirmDataLoss() {
    var li = state.lastImport;
    if (!li || li.scope !== 'full' || !li.removed) return true;
    var looksPartial = li.newCount < li.oldCount * 0.6;
    return window.confirm(
      (looksPartial ? '⚠ 这份表只有 ' + li.newCount + ' 条，线上原本 ' + li.oldCount + ' 条，看起来是一份局部表。\n\n' : '') +
      '本次是「完整表格 · 替换全部」，会移除 ' + li.removed + ' 条历史记录。\n\n' +
      '若只想更新表里这几行，请点「取消」，把「导入范围」改为「局部更新」后重新导入。\n\n' +
      '点「确定」将按整表替换继续。');
  }

  function applyBulk() {
    var ret = $('bRet').value, prod = $('bProduct').value, st = $('bStatus').value;
    if (!ret && !prod && !st) { msg('editMsg', '请先选择要批量修改的字段', 'err'); return; }
    var ids = Object.keys(state.selected).filter(function (k) { return state.selected[k]; });
    var n = 0;
    ids.forEach(function (id) {
      var rec = findRecord(id); if (!rec) return;
      if (ret) { writeField(rec, 'retention', ret); saveCorrection(rec, 'retention', ret); }
      if (prod) { writeField(rec, 'productId', prod); saveCorrection(rec, 'productId', prod); }
      if (st) { writeField(rec, 'status', st); saveCorrection(rec, 'status', st); }
      n++;
    });
    state.selected = {};
    $('bRet').value = ''; $('bProduct').value = ''; $('bStatus').value = '';
    $('pasteBox').hidden = true;
    preview(); renderEditTable(); afterChange();
    var miss = missingLinks().length;
    msg('editMsg', '✓ 已批量更新 ' + n + ' 条记录，预览数字已联动。' +
      (st === 'published' && miss
        ? ' 现有 ' + miss + ' 条已发布记录待补链接：勾选后点「批量粘贴链接」，或点上方「⚠ 已发布待补链接」逐条补。'
        : ''), 'ok');
    toast('已更新 ' + n + ' 条');
  }
  function deleteRecord(btn) {
    var tr = btn.closest('tr'), id = tr.dataset.id;
    var rec = findRecord(id); if (!rec) return;
    var key = state.keyById[id] || normKey(rec);
    var list = corrections().filter(function (c) { return !(c.isNew && c.key === key); });
    list.push({ key: key, deleted: true });
    state.ds.meta.corrections = list;
    state.ds.records = state.ds.records.filter(function (r) { return r.id !== id; });
    delete state.keyById[id]; delete state.selected[id]; delete state.expanded[id];
    preview(); renderEditTable(); afterChange();
    msg('editMsg', '已删除一条记录（下次上传 Excel 也会保持删除）。发布后生效。', 'ok');
  }
  function revertRecord(id) {
    var rec = findRecord(id); if (!rec) return;
    var key = state.keyById[id] || normKey(rec);
    var orig = state.originals[key];
    state.ds.meta.corrections = corrections().filter(function (c) { return c.key !== key; });
    if (orig) {
      for (var i = 0; i < state.ds.records.length; i++) {
        if (state.ds.records[i].id === id) { state.ds.records[i] = JSON.parse(JSON.stringify(orig)); break; }
      }
    } else {
      state.ds.records = state.ds.records.filter(function (r) { return r.id !== id; });
      delete state.expanded[id]; delete state.selected[id];
    }
    buildKeyIndex();
    preview(); renderEditTable(); afterChange();
    msg('editMsg', '✓ 已还原本条记录到本次载入时的原始值。', 'ok');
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
    ['eProduct', 'eType', 'eRet', 'eStatus', 'eOnly', 'eSearch'].forEach(function (i) { $(i).value = ''; });
    syncEditTabs();
    state.expanded[id] = true;
    preview(); renderEditTable(); afterChange();
    msg('editMsg', '✓ 已新增一条空白发帖记录，已自动展开供填写；请在「发布链接」列补上链接。', 'ok');
    var first = document.querySelector('#editBody .rec-row .cell-input.title');
    if (first) { first.focus(); first.select(); }
  }
  function clearCorrections() {
    state.ds.meta.corrections = [];
    preview(); renderEditTable(); afterChange();
    msg('editMsg', '已清除校正记录：当前数据不变，但下次上传新 Excel 时不再回填这些手工修正。', 'info');
  }
  function syncEditTabs() {
    Array.prototype.forEach.call(document.querySelectorAll('.edit-tab'), function (b) {
      b.classList.toggle('active', (b.getAttribute('data-etype') || '') === ($('eType').value || ''));
    });
  }

  /* ---------- publish ---------- */
  async function buildEncrypted() {
    if (!state.unlocked || !state.ds) throw new Error('请先解锁');
    var ds = applyKpiFromInputs(JSON.parse(JSON.stringify(state.ds)));
    ds.meta.generated_at = new Date().toISOString();
    ds.meta.data_as_of = new Date().toISOString().slice(0, 10);
    var newPw = $('newPw').value;
    if (newPw) {
      if (newPw.length < 8) throw new Error('新密码至少 8 位');
      return { text: await P.encryptJSON(ds, newPw), passwordChanged: true, ds: ds };
    }
    if (!state.keyBytes || !state.saltBytes) throw new Error('密钥缺失，请重新解锁');
    return { text: await P.encryptWithKeyBytes(ds, state.keyBytes, state.saltBytes), passwordChanged: false, ds: ds };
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
    if (state.draftPending) {
      $('pubDetails').open = true;
      msg('pubMsg', '有待恢复的草稿：请先点顶部「恢复草稿」或「丢弃」，再发布。', 'err');
      $('restoreBar').scrollIntoView({ behavior: 'smooth', block: 'center' });
      toast('请先处理未恢复的草稿');
      return;
    }
    await saveCred();
    var token = $('ghToken').value.trim();
    var owner = $('ghOwner').value.trim(), repo = $('ghRepo').value.trim(), branch = $('ghBranch').value.trim() || 'main';
    if (!owner || !repo) { $('pubDetails').open = true; msg('pubMsg', '请填写用户名与仓库名', 'err'); return; }
    if (!token) {
      $('pubDetails').open = true;
      $('ghToken').focus();
      msg('pubMsg', '请填写 GitHub 访问令牌（或点「下载 data.enc」手动替换）', 'err');
      toast('请先填写访问令牌');
      return;
    }
    if (!confirmMissingLinks()) return;
    if (!confirmDataLoss()) return;
    if (!confirmParseIssues()) return;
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
      $('pubDetails').open = true;
      msg('pubMsg', '✓ 已提交到 ' + owner + '/' + repo + '（' + branch + '）。约 30–60 秒后看板自动同步。' +
        (built.passwordChanged ? ' 访问密码已改为新密码，请重新分发给访客。' : ''), 'ok');
      toast('发布成功');
      $('newPw').value = '';
      state.blob = built.text;
      if (built.passwordChanged) {
        state.keyBytes = null; state.saltBytes = null;
        state.unlocked = false;
        $('topbar').hidden = true; $('step2').hidden = true; $('stepCorrect').hidden = true;
        $('stepRepost').hidden = true; $('stepGoals').hidden = true; $('step3').hidden = true; $('step1').hidden = false;
        sessionStorage.removeItem(SESSION_KEY); sessionStorage.removeItem(SESSION_SALT);
        localStorage.removeItem(LS_DRAFT); localStorage.removeItem(LS_CRED);
        msg('unlockMsg', '密码已变更，请用新密码重新进入', 'err');
      } else {
        state.ds = built.ds;
        snapshotRecords();
        localStorage.removeItem(LS_DRAFT);
        updateSourceLabel();
        renderEditTable();
        renderRepostTable();
        state.baseline = stableStringify(state.ds);
        updateDirty();
      }
    } catch (e) {
      $('pubDetails').open = true;
      msg('pubMsg', '✗ ' + (e.message || e), 'err');
    }
    $('publishBtn').disabled = false;
  }
  async function downloadOnly() {
    if (state.draftPending) {
      $('pubDetails').open = true;
      msg('pubMsg', '有待恢复的草稿：请先恢复或丢弃，再下载。', 'err');
      return;
    }
    if (!confirmMissingLinks()) return;
    if (!confirmDataLoss()) return;
    if (!confirmParseIssues()) return;
    try {
      var built = await buildEncrypted();
      download(built.text);
      $('pubDetails').open = true;
      msg('pubMsg', '✓ 已下载 data.enc。请在 GitHub 仓库替换同名文件并提交。' +
        (built.passwordChanged ? ' 访问密码已改为新密码。' : ''), 'ok');
      toast('已下载 data.enc');
    } catch (e) { $('pubDetails').open = true; msg('pubMsg', '✗ ' + (e.message || e), 'err'); }
  }

  /* ---------- boot & events ---------- */
  function wireEvents() {
    try {
      var savedScope = localStorage.getItem(LS_SCOPE);
      if (savedScope === 'full' || savedScope === 'partial' || savedScope === 'type') $('importScope').value = savedScope;
    } catch (err) { /* ignore */ }
    updateScopeHint();
    $('importScope').addEventListener('change', function () {
      updateScopeHint();
      try { localStorage.setItem(LS_SCOPE, $('importScope').value); } catch (err) { /* ignore */ }
    });
    $('diffBox').addEventListener('click', function (e) {
      if (!e.target || e.target.id !== 'diffFixScope' || !state.lastFile) return;
      /* A full replacement already shrank the in-page dataset; restore the
       * pre-import snapshot before re-importing as a partial update. */
      if (state.importBaseline) state.ds = JSON.parse(JSON.stringify(state.importBaseline));
      $('importScope').value = 'partial';
      try { localStorage.setItem(LS_SCOPE, 'partial'); } catch (err) { /* ignore */ }
      updateScopeHint();
      handleFile(state.lastFile);
    });
    $('unlockAdmin').addEventListener('click', unlock);
    $('adminPw').addEventListener('keydown', function (e) { if (e.key === 'Enter') unlock(); });
    $('fileInput').addEventListener('change', function (e) { handleFile(e.target.files[0]); e.target.value = ''; });
    $('importMode').addEventListener('change', function () {
      $('importModeHint').textContent = $('importMode').value === 'new'
        ? '新表中填了的状态、发布链接、数据会覆盖后台手工改过的值；新表留空的字段仍沿用后台补过的内容'
        : '沿用旧规则：后台手工改过的字段优先，新 Excel 的同名内容不会覆盖它们';
    });
    var dz = $('dropZone');
    ['dragenter', 'dragover'].forEach(function (ev) {
      dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.add('drag'); });
    });
    ['dragleave', 'drop'].forEach(function (ev) {
      dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.remove('drag'); });
    });
    dz.addEventListener('drop', function (e) { if (e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]); });

    ['kpiPosts', 'kpiComments', 'kpiImpMin', 'kpiImpMax'].forEach(function (id) {
      $(id).addEventListener('input', onKpiInput);
    });
    $('subTargetBody').addEventListener('input', function (e) {
      if (e.target.classList.contains('sub-input')) onKpiInput();
    });
    $('subTargetBody').addEventListener('change', function (e) {
      if (!e.target.classList.contains('featured-input')) return;
      var s = e.target.parentNode.querySelector('span');
      if (s) s.textContent = e.target.checked ? '显示' : '收起';
      onKpiInput();
    });

    Array.prototype.forEach.call(document.querySelectorAll('.edit-tab'), function (b) {
      b.addEventListener('click', function () {
        $('eType').value = b.getAttribute('data-etype') || '';
        syncEditTabs(); renderEditTable();
      });
    });
    ['eProduct', 'eType', 'eRet', 'eStatus', 'eOnly'].forEach(function (id) {
      $(id).addEventListener('change', renderEditTable);
    });
    $('eSearch').addEventListener('input', renderEditTable);
    $('eAll').addEventListener('change', selectAll);
    $('editBody').addEventListener('change', function (e) { onEditChange(e); onEditSelect(e); });
    $('editBody').addEventListener('click', onEditClick);
    $('editBody').addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && e.target.matches && e.target.matches('input.cell-input')) {
        e.preventDefault(); e.target.blur();
      }
    });
    $('bApply').addEventListener('click', applyBulk);
    $('bPaste').addEventListener('click', openPaste);
    $('pasteApply').addEventListener('click', applyPaste);
    $('pasteCancel').addEventListener('click', function () { $('pasteBox').hidden = true; });
    $('pasteUrls').addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); applyPaste(); }
    });
    $('linkAlert').addEventListener('click', function () {
      jumpToMissingLinks();
      toast('已筛出待补链接的记录');
    });
    $('bCancel').addEventListener('click', function () {
      state.selected = {};
      $('pasteBox').hidden = true;
      Array.prototype.forEach.call(document.querySelectorAll('#editBody .row-sel'), function (b) { b.checked = false; });
      updateBulk();
    });
    $('rpDateTh').addEventListener('click', function () {
      state.repostSort = state.repostSort === 'asc' ? 'desc' : 'asc';
      try { localStorage.setItem('hy4_admin_rpsort_v1', state.repostSort); } catch (e) { /* private mode */ }
      renderRepostTable();
      msg('repostMsg', state.repostSort === 'asc'
        ? '已按原日期升序排列（旧 → 新），无日期的排在最后。'
        : '已按原日期降序排列（新 → 旧），无日期的排在最后。', 'info');
    });
    $('repostBody').addEventListener('change', onRepostChange);
    $('repostBody').addEventListener('click', function (e) {
      var b = e.target && e.target.closest ? e.target.closest('[data-rpdel]') : null;
      if (b) deleteRepost(Number(b.getAttribute('data-rpdel')));
    });
    $('repostAdd').addEventListener('click', addRepost);
    $('eAddBtn').addEventListener('click', addRecord);
    $('eClearBtn').addEventListener('click', clearCorrections);
    $('eMoreBtn').addEventListener('click', function () { state.editLimit += 100; renderEditTable(); });

    $('publishBtn').addEventListener('click', publish);
    $('downloadBtn').addEventListener('click', downloadOnly);
    $('discardBtn').addEventListener('click', discardChanges);
    $('restoreYes').addEventListener('click', restoreDraft);
    $('restoreNo').addEventListener('click', discardDraft);
    $('forgetCred').addEventListener('click', forgetCred);
    $('lockBtn').addEventListener('click', function () {
      sessionStorage.removeItem(SESSION_KEY);
      sessionStorage.removeItem(SESSION_SALT);
      location.reload();
    });
    ['ghOwner', 'ghRepo', 'ghBranch', 'ghToken'].forEach(function (id) {
      $(id).addEventListener('change', function () {
        clearTimeout(state.credTimer);
        state.credTimer = setTimeout(saveCred, 400);
      });
    });
    $('rememberCred').addEventListener('change', saveCred);
    window.addEventListener('beforeunload', function (e) {
      if (isDirty()) { e.preventDefault(); e.returnValue = ''; }
    });
  }

  async function boot() {
    wireEvents();
    var auto = false;
    try {
      var blob = await fetchBlob();
      state.blob = blob;
      auto = await trySessionUnlock(blob);
    } catch (e) {
      msg('unlockMsg', '读取线上数据失败：' + (e.message || e), 'err');
    }
    if (!auto) $('step1').hidden = false;
    document.documentElement.setAttribute('data-admin-ready', '1');
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
