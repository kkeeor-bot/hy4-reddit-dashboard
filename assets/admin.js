/* HY4 Reddit Dashboard - data update console */
(function () {
  'use strict';
  var P = window.HY4Pipeline;
  var state = { unlocked: false, ds: null, keyBytes: null, saltBytes: null, blob: '', kpiDirty: false };
  var $ = function (id) { return document.getElementById(id); };

  function msg(id, text, cls) { var e = $(id); e.textContent = text; e.className = 'msg ' + (cls || 'info'); }
  function toast(t) {
    var e = $('toast'); e.textContent = t; e.classList.add('show');
    clearTimeout(e._t); e._t = setTimeout(function () { e.classList.remove('show'); }, 2800);
  }
  function fmt(n) { return (n === null || n === undefined || !isFinite(n)) ? '—' : Number(n).toLocaleString('en-US'); }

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
      $('step2').hidden = false; $('step3').hidden = false;
      msg('unlockMsg', '✓ 解锁成功，已载入 ' + state.ds.records.length + ' 条记录', 'ok');
      fillKpiInputs();
      preview();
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
    state.kpiDirty = false;
  }

  /* ---------- step 2 : load data ---------- */
  function applyKpiFromInputs(ds) {
    if (!state.kpiDirty) return ds;
    var t = ds.kpi.total;
    var p = Number($('kpiPosts').value), c = Number($('kpiComments').value);
    var lo = Number($('kpiImpMin').value), hi = Number($('kpiImpMax').value);
    if ($('kpiPosts').value !== '' && isFinite(p)) t.posts = p;
    if ($('kpiComments').value !== '' && isFinite(c)) t.comments = c;
    if ($('kpiImpMin').value !== '' && isFinite(lo)) t.impressions_min = Math.round(lo * 10000);
    if ($('kpiImpMax').value !== '' && isFinite(hi)) t.impressions_max = Math.round(hi * 10000);
    return ds;
  }

  function setDataset(ds, note) {
    applyKpiFromInputs(ds);
    ds.meta.generated_at = new Date().toISOString();
    ds.meta.data_as_of = new Date().toISOString().slice(0, 10);
    state.ds = ds;
    preview();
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
      setDataset(ds, '解析完成：' + ds.records.length + ' 条记录（发帖 ' +
        ds.records.filter(function (r) { return r.contentType === 'post'; }).length + ' / 评论 ' +
        ds.records.filter(function (r) { return r.contentType === 'comment'; }).length + '），删帖追踪 ' +
        ds.deletedTracker.length + ' 条。请核对下方预览数字。');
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
    msg('dataMsg', '✓ KPI 目标已更新（发布后生效）', 'ok');
  }

  function keepData() {
    setDataset(JSON.parse(JSON.stringify(state.ds)), '沿用当前数据，可继续修改密码或 KPI');
  }

  function preview() {
    if (!state.ds) return;
    var a = P.aggregate(state.ds), t = a.totals;
    $('sTotal').textContent = fmt(state.ds.records.length);
    $('sPub').textContent = fmt(t.published);
    $('sRet').textContent = fmt(t.retained);
    $('sDel').textContent = fmt(t.deleted);
    $('sImp').textContent = fmt(t.impressionsRetained);
  }

  /* mark KPI inputs as user-edited */
  function markDirty() { state.kpiDirty = true; }

  /* ---------- step 3 : encrypt & publish ---------- */
  async function buildEncrypted() {
    if (!state.unlocked || !state.ds) throw new Error('请先完成第 1 步解锁');
    var ds = JSON.parse(JSON.stringify(state.ds));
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
      $(id).addEventListener('input', markDirty);
    });
    $('publishBtn').addEventListener('click', publish);
    $('downloadBtn').addEventListener('click', downloadOnly);
  });
})();
