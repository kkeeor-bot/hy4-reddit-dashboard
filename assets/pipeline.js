/* ============================================================
 * HY4 Reddit Dashboard - shared data pipeline
 * Runs in browser (global XLSX from vendor/) and in Node (require).
 * Responsibilities:
 *   1. parseWorkbook() : raw .xlsx workbook -> normalized dataset
 *   2. aggregate()     : dataset -> every number the dashboard shows
 *   3. encrypt/decrypt : AES-256-GCM + PBKDF2 password protection
 * ============================================================ */
(function (root) {
  'use strict';

  var XLSX = (typeof require === 'function')
    ? require('../vendor/xlsx.full.min.js')
    : root.XLSX;

  /* ---------------- constants ---------------- */
  var PRODUCTS = [
    { id: 'hy4_ga',       name: 'Hy4 正式版',   short: 'HY4',    color: '#2f6bff' },
    { id: 'hy4_flash',    name: 'Hy4 Flash',    short: 'FLASH',  color: '#7c5cff' },
    { id: 'hy4_1_flash',  name: 'Hy4.1 Flash',  short: '4.1F',   color: '#65a30d' },
    { id: 'workbuddy',    name: 'WorkBuddy',    short: 'WB',     color: '#0d9488' },
    { id: 'ama',          name: 'AMA',          short: 'AMA',    color: '#e8912a' },
    { id: 'ama_preheat',  name: 'AMA 预热',     short: 'PRE',    color: '#db5b9c' },
    { id: 'other',        name: '其他',         short: 'OTHER',  color: '#94a3b8' }
  ];
  var PRODUCT_MAP = {};
  PRODUCTS.forEach(function (p) { PRODUCT_MAP[p.id] = p; });

  /* Products that get their own progress card on the dashboard.
   * AMA / AMA 预热 / 其他 are low-volume historical buckets: they stay in the
   * raw data and detail table but do not get standalone blocks by default.
   * The list is overridable per dataset via kpi.featured (admin console). */
  var FEATURED_PRODUCTS = ['hy4_ga', 'hy4_flash', 'workbuddy'];

  var PBKDF2_ITER = 150000;
  var MAGIC = 'HY4DSH02'; // 8 bytes

  /* ---------------- small helpers ---------------- */
  function str(v) { return v === undefined || v === null ? '' : String(v).trim(); }

  function productId(raw) {
    var s = str(raw).toLowerCase().replace(/[\s_\-]/g, '');
    if (s.indexOf('ama') >= 0 && /预热|preheat|warm/.test(s)) return 'ama_preheat';
    if (s.indexOf('ama') >= 0) return 'ama';
    /* Hy4.1 Flash is a separate, not-yet-launched product: check it before the
     * generic "flash" rule so it is never folded into Hy4 Flash. */
    if (/hy4\.?1(?!\d)/.test(s)) return 'hy4_1_flash';
    if (s.indexOf('flash') >= 0) return 'hy4_flash';
    if (/workbuddy|work|buddy|^wb$/.test(s)) return 'workbuddy';
    if (/其他|other/.test(s)) return 'other';
    if (/hy4|hy\b|混元/.test(s)) return 'hy4_ga';
    return 'other';
  }

  function retentionOf(raw) {
    var s = str(raw);
    if (/已被删|已删|过滤|removed|deleted|remove/i.test(s)) return 'deleted';
    if (/已留存|留存7天|retained/i.test(s) && !/未/.test(s)) return 'retained';
    return 'pending';
  }

  function statusOf(raw) {
    var s = str(raw);
    if (/已发布|published|live/i.test(s)) return 'published';
    if (/已审核|送审|审核|review/i.test(s)) return 'in_review';
    return 'draft';
  }

  function cleanSub(raw) {
    var s = str(raw).replace(/[\r\n\t]/g, '').replace(/^["'\s]+|["'\s]+$/g, '');
    if (!s) return '';
    if (/^\d+(\.\d+)?$/.test(s)) return '';   // a metric / Excel serial, not a subreddit
    if (!/^r\//i.test(s)) s = 'r/' + s;
    return s;
  }

  function safeUrl(raw) {
    var s = str(raw).replace(/[\r\n\t]/g, '');
    if (!s) return '';
    if (/^\d+(\.\d+)?$/.test(s)) return '';   // Excel date serial or a metric must never become a URL
    if (!/^https?:\/\//i.test(s)) s = 'https://' + s.replace(/^\/+/, '');
    return /^https?:\/\/[^\s/]+\.[^\s/]+/i.test(s) ? s : '';
  }

  function num(v) {
    if (v === undefined || v === null || v === '' || v === '/' || v === '-') return null;
    var n = Number(String(v).replace(/[,，\s]/g, ''));
    return isFinite(n) ? n : null;
  }

  /* Excel serial (1900 system) -> ISO date, also accepts common text dates */
  function toISODate(v) {
    if (v === undefined || v === null || v === '') return null;
    if (v instanceof Date && !isNaN(v.getTime())) return v.toISOString().slice(0, 10);
    var s = str(v);
    /* Serial dates are often pasted as TEXT ("46358"), not numeric cells. */
    if (typeof v === 'number' || /^\d{5}(\.\d+)?$/.test(s)) {
      var n = Number(v);
      if (n > 20000 && n < 80000) {
        var d = new Date(Math.round((n - 25569) * 86400000));
        return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
      }
    }
    var m = s.match(/(\d{4})[\/\-\.](\d{1,2})[\/\-\.](\d{1,2})/);
    if (m) return m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2);
    m = s.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
    if (m) return '2026-' + ('0' + m[1]).slice(-2) + '-' + ('0' + m[2]).slice(-2);
    return null;
  }

  function weekStart(iso) {
    if (!iso) return null;
    var d = new Date(iso + 'T00:00:00Z');
    if (isNaN(d.getTime())) return null;
    var day = d.getUTCDay(); // 0=Sun
    d.setUTCDate(d.getUTCDate() - ((day + 6) % 7));
    return d.toISOString().slice(0, 10);
  }

  function isoNow() { return new Date().toISOString(); }

  /* ---------------- workbook parsing ---------------- */
  function cell(ws, r, c) {
    var a = XLSX.utils.encode_cell({ r: r, c: c });
    var v = ws[a];
    return v ? v.v : undefined;
  }

  function rowValues(ws, r, maxC) {
    var out = [];
    for (var c = 0; c <= maxC; c++) out.push(cell(ws, r, c));
    return out;
  }

  /** Find column index of a header label inside a header row (0-based). */
  function findCol(ws, r, maxC, test) {
    for (var c = 0; c <= maxC; c++) {
      if (test(str(cell(ws, r, c)))) return c;
    }
    return -1;
  }

  function parseWorkbook(wb, options) {
    options = options || {};
    var sourceName = options.sourceName || 'uploaded.xlsx';
    var sheet = wb.Sheets[wb.SheetNames[0]];
    if (!sheet) throw new Error('工作簿中没有可读取的工作表');
    var range = XLSX.utils.decode_range(sheet['!ref'] || 'A1:Z200');
    var maxR = Math.max(range.e.r, 199), maxC = Math.max(range.e.c, 25);
    var lastRow = range.e.r;

    /* --- locate the two blocks by their banner cells (robust to inserted rows) --- */
    var postsHeader = -1, commentsHeader = -1;
    for (var r = 0; r <= lastRow; r++) {
      var banner = str(cell(sheet, r, 1)); // column B holds the block banners
      if (postsHeader < 0 && /^Posts/i.test(banner)) postsHeader = r;
      if (commentsHeader < 0 && /^Comments/i.test(banner)) commentsHeader = r;
      if (postsHeader < 0 && str(cell(sheet, r, 2)) === '产品' && /Post/i.test(str(cell(sheet, r, 3)))) postsHeader = r;
    }
    /* A plain Sheet1 with one header row has no block banners. Remember that
     * before the fallbacks below assign fake header rows. */
    var bannerFound = postsHeader >= 0 || commentsHeader >= 0;
    if (postsHeader < 0) postsHeader = 1;                 // fallback: row 2
    if (commentsHeader < 0) commentsHeader = Math.max(postsHeader + 1, 47); // fallback: row 48

    /* --- header maps --- */
    function hmap(hr) {
      return {
        product:  findCol(sheet, hr, maxC, function (s) { return s === '产品'; }),
        /* Prefer exact column names. Block banners (col B) contain 内容 / Comments
         * and must never be mistaken for the title column. */
        title: (function () {
          var exact = findCol(sheet, hr, maxC, function (s) {
            return /^Post\s*标题$/i.test(s) || /^评论具体内容$/i.test(s) || /^标题$/i.test(s);
          });
          if (exact >= 0) return exact;
          var loose = findCol(sheet, hr, maxC, function (s) {
            return /标题|内容/i.test(s) && !/Posts|Comments|发帖内容|热帖评论/i.test(s);
          });
          return loose;
        })(),
        status:   findCol(sheet, hr, maxC, function (s) { return /^进度$|状态/i.test(s); }),
        /* url = the record's OWN link (a Post's published link / a Comment's
         * own permalink). 「原帖链接」 is the parent post a comment replies to
         * and belongs to `parent`: comment sheets carry both columns, so the
         * parent link must never be mistaken for the comment's own link. */
        url:      findCol(sheet, hr, maxC, function (s) { return /发布链接|^链接$|评论链接/i.test(s); }),
        parent:   findCol(sheet, hr, maxC, function (s) { return /原帖链接/.test(s); }),
        sub:      findCol(sheet, hr, maxC, function (s) { return /subreddit/i.test(s); }),
        reviewDate:  findCol(sheet, hr, maxC, function (s) { return /审核日期|送审日期/i.test(s); }),
        publishDate: findCol(sheet, hr, maxC, function (s) { return /发布时间|发布日期/i.test(s); }),
        upvotes:  findCol(sheet, hr, maxC, function (s) { return /^Upvotes/i.test(s); }),
        comments: findCol(sheet, hr, maxC, function (s) { return /^Comments$/i.test(s.replace(/\s+$/, '')); }),
        impressions: findCol(sheet, hr, maxC, function (s) { return /Total Impressions|Impressions/i.test(s); }),
        retention: findCol(sheet, hr, maxC, function (s) { return /Retention|留存状态/i.test(s); })
      };
    }
    var pH = hmap(postsHeader), cH = hmap(commentsHeader);
    function pick(hr, h, key, fallback) { return h[key] >= 0 ? h[key] : fallback; }

    var records = [];
    var seq = 0;

    /* --- Flat single-header sheets (e.g. "last 4 days" incremental files) ---
     * These have ONE header row using the same column names as the Posts block,
     * but no "Posts"/"Comments" banners. Earlier versions fell back to hard-coded
     * column numbers, silently reading the link as the title and the date serial
     * as the URL. Detect the header by name and read every column by name. */
    var flat = null, diagnostics = null;
    if (!bannerFound) {
      for (var fr = 0; fr <= Math.min(lastRow, 6); fr++) {
        var fh = hmap(fr);
        if (fh.product >= 0 && fh.title >= 0 && (fh.status >= 0 || fh.url >= 0)) {
          flat = { row: fr, h: fh }; break;
        }
      }
      if (!flat) {
        throw new Error('无法识别表头：请使用原模板，或含「产品 / Post 标题 / 进度 / 发布链接」等列名的表');
      }
    }
    if (flat) {
      var hCol = flat.h;
      var flatIsComment = /评论具体内容/.test(str(cell(sheet, flat.row, hCol.title)));
      var colNames = {};
      ['product', 'title', 'status', 'url', 'parent', 'sub', 'publishDate', 'reviewDate',
        'upvotes', 'comments', 'impressions', 'retention'].forEach(function (k) {
        if (hCol[k] >= 0) colNames[k] = str(cell(sheet, flat.row, hCol[k]))
          .replace(/[\r\n\t]+/g, ' ').trim();
      });
      var lastProd = '', skippedRows = [], recoveredRows = [];
      function probeRow(fr) {
        var out = [];
        for (var fc = 0; fc <= maxC; fc++) {
          var cv = str(cell(sheet, fr, fc));
          if (!cv) continue;
          out.push({ col: XLSX.utils.encode_col(fc), name: str(cell(sheet, flat.row, fc)),
            value: cv.slice(0, 90), raw: cv });
        }
        return out;
      }
      for (var fx = flat.row + 1; fx <= lastRow; fx++) {
        var fProdRaw = str(cell(sheet, fx, hCol.product));
        if (fProdRaw) lastProd = fProdRaw;      // merged product cells: inherit from above
        var fProd = fProdRaw || lastProd;
        var fTitle = str(cell(sheet, fx, hCol.title));
        var fUrl = hCol.url >= 0 ? safeUrl(cell(sheet, fx, hCol.url)) : '';
        var fParentUrl = hCol.parent >= 0 ? safeUrl(cell(sheet, fx, hCol.parent)) : '';
        /* A comment row may legitimately have no own link (draft, or a deleted
         * comment whose link is gone) while its 「原帖链接」 column still carries
         * the parent post. Only rows missing their text, or rows with no link
         * at all and no parent column to rely on, need whole-row recovery. */
        var missingOwn = !fUrl && hCol.parent < 0;
        if (!fTitle || missingOwn) {
          /* A row whose 标题 / 链接 column is empty used to vanish silently (or
           * lose its body). Report such rows and try to recover from other cells
           * (content typed into a different column / merged header). */
          var probe = probeRow(fx);
          var gotText = '', gotUrl = fUrl;
          if (probe.length) {
            probe.forEach(function (p) {
              var v = p.raw;
              if (!gotUrl && /^https?:\/\//i.test(v)) gotUrl = safeUrl(v);
              if (!gotText && v.length >= 15 && !/^https?:\/\//i.test(v) &&
                  !/^\d{4}-\d{1,2}-\d{1,2}/.test(v) && !/^\d+(\.\d+)?$/.test(v) &&
                  !/标题|内容|链接|进度|状态|日期|留存|产品|Upvotes|Impressions|Comments/i.test(p.name)) gotText = v;
            });
          }
          if (!fTitle && gotText) fTitle = gotText;
          var recoveredLink = missingOwn && gotUrl;
          if (missingOwn && gotUrl) fUrl = gotUrl;
          if (gotText || recoveredLink) recoveredRows.push({ row: fx + 1, cells: probe, title: fTitle, url: fUrl });
          if (!fTitle && !fUrl && !fParentUrl) {
            if (probe.length) skippedRows.push({ row: fx + 1, cells: probe });
            continue;
          }
        }
        var fStatus = hCol.status >= 0
          ? statusOf(cell(sheet, fx, hCol.status)) : (fUrl ? 'published' : 'draft');
        var fDate = hCol.publishDate >= 0 ? toISODate(cell(sheet, fx, hCol.publishDate)) : null;
        if (!fDate && hCol.reviewDate >= 0) fDate = toISODate(cell(sheet, fx, hCol.reviewDate));
        var fSub = hCol.sub >= 0 ? cleanSub(cell(sheet, fx, hCol.sub)) : '';
        var fRet = (fStatus === 'published' && hCol.retention >= 0)
          ? retentionOf(cell(sheet, fx, hCol.retention)) : 'pending';
        var fv = function (key) { return hCol[key] >= 0 ? num(cell(sheet, fx, hCol[key])) : null; };
        records.push({
          id: (flatIsComment ? 'C' : 'P') + String(++seq).padStart(4, '0'),
          contentType: flatIsComment ? 'comment' : 'post',
          productId: productId(fProd), productRaw: fProd,
          title: fTitle || fUrl || fParentUrl, body: flatIsComment ? (fTitle || fUrl || fParentUrl) : '',
          subreddit: fSub,
          status: fStatus,
          reviewDate: null, publishDate: fStatus === 'published' ? fDate : null,
          urls: {
            content: fUrl,
            parent: flatIsComment ? fParentUrl : '',
            comment: flatIsComment ? fUrl : ''
          },
          metrics: {
            upvotes: fv('upvotes'), commentsReceived: fv('comments'), impressions: fv('impressions')
          },
          retention: fRet,
          source: { sheet: wb.SheetNames[0], row: fx + 1, block: flatIsComment ? 'Comments' : 'Posts' }
        });
      }
      diagnostics = {
        mode: 'flat', sheet: wb.SheetNames[0], headerRow: flat.row + 1,
        dataRows: records.length, dataRowCount: lastRow - flat.row,
        dataStartRow: flat.row + 2, dataEndRow: lastRow + 1,
        skippedRows: skippedRows, recoveredRows: recoveredRows,
        columns: colNames
      };
    }
    if (!flat) {
    /* --- Posts block --- */
    var pProd = pick(postsHeader, pH, 'product', 2);
    for (var r1 = postsHeader + 1; r1 < Math.min(commentsHeader, lastRow + 1); r1++) {
      var prod = str(cell(sheet, r1, pProd));
      if (!prod || /^Posts|发帖内容/i.test(prod)) continue;
      var title = str(cell(sheet, r1, pick(postsHeader, pH, 'title', 3)));
      if (!title && !prod) continue;
      var st = statusOf(cell(sheet, r1, pick(postsHeader, pH, 'status', 4)));
      var pDateCol = pH.publishDate >= 0 ? pH.publishDate : 7;
      var iso = toISODate(cell(sheet, r1, pDateCol));
      records.push({
        id: 'P' + String(++seq).padStart(4, '0'),
        contentType: 'post',
        productId: productId(prod), productRaw: prod,
        title: title, body: '',
        subreddit: cleanSub(cell(sheet, r1, pick(postsHeader, pH, 'sub', 6))),
        status: st,
        reviewDate: null, publishDate: st === 'published' ? iso : null,
        urls: {
          content: safeUrl(cell(sheet, r1, pick(postsHeader, pH, 'url', 5))),
          parent: '', comment: ''
        },
        metrics: {
          upvotes: num(cell(sheet, r1, pick(postsHeader, pH, 'upvotes', 8))),
          commentsReceived: num(cell(sheet, r1, pick(postsHeader, pH, 'comments', 9))),
          impressions: num(cell(sheet, r1, pick(postsHeader, pH, 'impressions', 10)))
        },
        retention: st === 'published'
          ? retentionOf(cell(sheet, r1, pick(postsHeader, pH, 'retention', 11)))
          : 'pending',
        source: { sheet: wb.SheetNames[0], row: r1 + 1, block: 'Posts' }
      });
    }

    /* --- Comments block --- */
    var cProd = pick(commentsHeader, cH, 'product', 7);
    for (var r2 = commentsHeader + 1; r2 <= lastRow; r2++) {
      var prod2 = str(cell(sheet, r2, cProd));
      if (!prod2 || /^Comments|热帖评论/i.test(prod2)) continue;
      var body = str(cell(sheet, r2, pick(commentsHeader, cH, 'title', 6)));
      var st2 = statusOf(cell(sheet, r2, pick(commentsHeader, cH, 'status', 10)));
      var cReviewCol = cH.reviewDate >= 0 ? cH.reviewDate : 5;
      var cPubCol = cH.publishDate >= 0 ? cH.publishDate : 11;
      var review = toISODate(cell(sheet, r2, cReviewCol));
      var pub = toISODate(cell(sheet, r2, cPubCol)) || review;
      /* 「原帖链接」 column is the parent post; the comment's own link lives in
       * a separate 「链接」 column when the sheet has one (fallback col 8). */
      var parentUrl = safeUrl(cell(sheet, r2, cH.parent >= 0 ? cH.parent : 8));
      var ownUrl = cH.url >= 0 ? cH.url : findCol(sheet, commentsHeader, maxC, function (s) { return /^链接$/.test(s); });
      records.push({
        id: 'C' + String(++seq).padStart(4, '0'),
        contentType: 'comment',
        productId: productId(prod2), productRaw: prod2,
        title: body.split(/[\r\n]/)[0].slice(0, 180), body: body,
        subreddit: '',
        status: st2,
        reviewDate: review, publishDate: st2 === 'published' ? pub : null,
        urls: {
          content: ownUrl >= 0 ? safeUrl(cell(sheet, r2, ownUrl)) : '',
          parent: parentUrl, comment: ownUrl >= 0 ? safeUrl(cell(sheet, r2, ownUrl)) : ''
        },
        metrics: { upvotes: null, commentsReceived: null, impressions: null },
        retention: st2 === 'published'
          ? retentionOf(cell(sheet, r2, pick(commentsHeader, cH, 'retention', 12)))
          : 'pending',
        source: { sheet: wb.SheetNames[0], row: r2 + 1, block: 'Comments' }
      });
    }
    } /* end: template (banner) parsing */
    if (!diagnostics) {
      diagnostics = {
        mode: 'template', sheet: wb.SheetNames[0],
        dataRows: records.length, columns: {}
      };
    }

    /* --- KPI from schedule sheet --- */
    var kpi = {
      total: { posts: null, comments: null, impressions_min: null, impressions_max: null },
      byProduct: [],
      monthlyComments: []
    };
    var sched = null;
    for (var si = 0; si < wb.SheetNames.length; si++) {
      if (/发布排期/.test(wb.SheetNames[si])) { sched = wb.Sheets[wb.SheetNames[si]]; break; }
    }
    if (sched) {
      var srange = XLSX.utils.decode_range(sched['!ref'] || 'A1:M40');
      for (var rr = 0; rr <= Math.min(srange.e.r, 5); rr++) {
        for (var cc = 0; cc <= Math.min(srange.e.c, 12); cc++) {
          var t = str(cell(sched, rr, cc));
          if (/posts?/i.test(t) && /comments?/i.test(t)) {
            var mp = t.match(/(\d+)\s*posts?/i), mc = t.match(/(\d+)\s*comments?/i);
            if (mp) kpi.total.posts = Number(mp[1]);
            if (mc) kpi.total.comments = Number(mc[1]);
            var mv = t.match(/view\s*([\d.]+)\s*w\s*[-–~至]\s*([\d.]+)\s*w/i);
            if (mv) {
              kpi.total.impressions_min = Math.round(Number(mv[1]) * 10000);
              kpi.total.impressions_max = Math.round(Number(mv[2]) * 10000);
            }
          }
        }
      }
      /* product target rows: column K name, L posts, M comments (rows 4..+) */
      var nameCol = -1, postCol = -1, commentCol = -1;
      for (var hr = 0; hr <= Math.min(srange.e.r, 6); hr++) {
        for (var hc = 0; hc <= srange.e.c; hc++) {
          var hv = str(cell(sched, hr, hc));
          if (hv === 'post') postCol = hc;
          if (hv === 'comments') commentCol = hc;
        }
      }
      if (postCol >= 0) nameCol = postCol - 1;
      if (nameCol >= 0) {
        for (var kr = 3; kr <= Math.min(srange.e.r, 24); kr++) {
          var kn = str(cell(sched, kr, nameCol));
          var kp = num(cell(sched, kr, postCol));
          var kc = num(cell(sched, kr, commentCol));
          if (kn && kp !== null && !/时效|备注|送审|图例/.test(kn)) {
            kpi.byProduct.push({ productId: productId(kn), label: kn, posts: kp, comments: kc || 0 });
          }
        }
      }
      var curMonth = null;
      for (var mr = 0; mr <= srange.e.r; mr++) {
        var bTxt = str(cell(sched, mr, 1));
        var mh = bTxt.match(/^(\d{1,2})\s*月$/);
        if (mh) curMonth = Number(mh[1]);
        var mm = bTxt.match(/发完\s*(\d+)\s*条评论/);
        if (mm && curMonth) kpi.monthlyComments.push({ month: curMonth, comments: Number(mm[1]) });
      }
    }

    /* --- deleted / repost tracker --- */
    var tracker = [];
    for (var ti = 0; ti < wb.SheetNames.length; ti++) {
      if (!/删帖补发/.test(wb.SheetNames[ti])) continue;
      var ts = wb.Sheets[wb.SheetNames[ti]];
      var trange = XLSX.utils.decode_range(ts['!ref'] || 'A1:P30');
      var snapshot = str(cell(ts, 1, 1)) || '';
      var lastGroup = '';
      for (var dr = 2; dr <= trange.e.r; dr++) {
        var dp = str(cell(ts, dr, 3));
        var dt = str(cell(ts, dr, 4));
        if (!dp && !dt) continue;
        var g = str(cell(ts, dr, 1));
        if (g) lastGroup = g;
        tracker.push({
          snapshot: snapshot,
          group: g || lastGroup,
          batch: str(cell(ts, dr, 5)),
          productId: productId(dp), productRaw: dp,
          title: dt,
          subreddit: cleanSub(cell(ts, dr, 10)),
          publishDate: toISODate(cell(ts, dr, 11)) || toISODate(cell(ts, dr, 2)),
          url: safeUrl(cell(ts, dr, 8)),
          metrics: {
            upvotes: num(cell(ts, dr, 12)),
            commentsReceived: num(cell(ts, dr, 13)),
            impressions: num(cell(ts, dr, 14))
          },
          retention: retentionOf(cell(ts, dr, 15)),
          /* Excel has no repost columns: status/new-title/ref/note are maintained
           * in the admin workbench and preserved by mergeTracker() on import. */
          repostStatus: 'pending', repostTitle: ''
        });
      }
    }

    return {
      meta: {
        client: 'Tencent', platform: 'Reddit',
        project: 'Hy4 / Hy4 Flash / WorkBuddy / AMA  Reddit UGC 内容投放',
        retention_window_days: 7,
        source_file: sourceName,
        data_as_of: new Date().toISOString().slice(0, 10),
        generated_at: isoNow(),
        note: 'KPI 达成只认「已留存 7 天」：实际发布、发布未满 7 天、已被删、已审核待发布均不计入 KPI，达成率 = 已留存7天 ÷ 目标（总目标 / 小项目标）。Post 发帖与 Comment 评论分开统计；留存率（质量指标）= 已留存7天 ÷ (已留存7天 + 已被删)，排除未满7天的观察中样本；曝光（Impressions）仅统计已留存 7 天的 Post 发帖，Comment 无曝光数据；曝光目标为全部产品共用的单一目标，不按产品拆分；发帖/评论总目标为全项目口径，各产品小项目标可灵活调整。'
      },
      products: PRODUCTS,
      kpi: kpi,
      records: records,
      deletedTracker: tracker,
      /* Non-persistent: the admin console uses this to show what was recognized.
       * mergePartial() starts from the OLD dataset, so it never reaches data.enc. */
      diagnostics: diagnostics
    };
  }

  /* ---------------- deleted / repost tracker view ----------------
   * The Excel "删帖补发" sheet is a manually maintained log, so it can lag
   * behind the Posts sheet: a post marked 已被删 in the main table is not
   * necessarily logged there yet. Build the complete appendix by appending
   * those unlogged deleted Posts (Post only - Comment has no repost flow).
   * Matching: normalised published link first, then normalised title.
   * Pure function: never mutates ds. */
  function trackerNorm(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, '').slice(0, 70);
  }
  function trackerUrlKey(s) {
    return String(s || '').replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
  }
  /* The tracker is a log, not a second copy of the Posts sheet. Fields mirrored
   * from a matching Post record are refreshed on every render so an earlier
   * snapshot can never go stale (e.g. a publishDate filled in later). Excel
   * log columns (snapshot / group / batch) and workbench-only fields
   * (repostStatus / repostTitle / repostRef / note / manual) are never touched. */
  var TRACKER_FROM_RECORD = ['title', 'productId', 'productRaw', 'subreddit', 'publishDate', 'retention'];
  function trackerMetrics(m) {
    m = m || {};
    return {
      upvotes: m.upvotes === undefined ? null : m.upvotes,
      commentsReceived: m.commentsReceived === undefined ? null : m.commentsReceived,
      impressions: m.impressions === undefined ? null : m.impressions
    };
  }
  function trackerFromRecord(r) {
    return {
      auto: true, snapshot: '', group: '', batch: '',
      title: r.title || '', productId: r.productId || '', productRaw: r.productRaw || '',
      subreddit: r.subreddit || '', publishDate: r.publishDate || '',
      url: (r.urls && r.urls.content) || '',
      metrics: trackerMetrics(r.metrics),
      retention: 'deleted', repostStatus: 'pending', repostTitle: '', repostRef: '', note: ''
    };
  }
  function buildTrackerView(ds) {
    var list = JSON.parse(JSON.stringify(ds.deletedTracker || []));
    var byUrl = {}, byTitle = {};
    list.forEach(function (t, i) {
      var uk = trackerUrlKey(t.url), tk = trackerNorm(t.title);
      if (uk && byUrl[uk] === undefined) byUrl[uk] = i;
      if (tk && byTitle[tk] === undefined) byTitle[tk] = i;
    });
    (ds.records || []).forEach(function (r) {
      if (r.contentType !== 'post' || r.retention !== 'deleted') return;
      var url = (r.urls && r.urls.content) || '';
      var uk = trackerUrlKey(url), tk = trackerNorm(r.title);
      var i = (uk && byUrl[uk] !== undefined) ? byUrl[uk] :
        (tk && byTitle[tk] !== undefined ? byTitle[tk] : undefined);
      if (i !== undefined) {
        var t = list[i];
        if (!t.manual) {
          TRACKER_FROM_RECORD.forEach(function (f) { t[f] = r[f] === undefined ? '' : r[f]; });
          if (url) t.url = url;   /* never wipe a logged link when the Post has none */
          t.metrics = trackerMetrics(r.metrics);
        }
        return;
      }
      if (uk) byUrl[uk] = list.length;
      if (tk) byTitle[tk] = list.length;
      list.push(trackerFromRecord(r));
    });
    return list;
  }

  /* ---------------- aggregation ---------------- */
  function aggregate(ds) {
    var tracker = buildTrackerView(ds);
    var kpiByProduct = {};
    (ds.kpi && ds.kpi.byProduct || []).forEach(function (k) { kpiByProduct[k.productId] = k; });
    var pub = ds.records.filter(function (r) { return r.status === 'published'; });

    function blankRow(pid, type) {
      var k = kpiByProduct[pid];
      return {
        productId: pid,
        productName: (PRODUCT_MAP[pid] || { name: pid }).name,
        color: (PRODUCT_MAP[pid] || { color: '#94a3b8' }).color,
        contentType: type,
        target: k ? (type === 'post' ? k.posts : k.comments) : null,
        actual: 0, inReview: 0, retained: 0, pending: 0, deleted: 0,
        impressionsRetained: 0, impressionsAll: 0,
        upvotes: 0, upvotesRetained: 0, commentsReceived: 0, retainedImpCount: 0
      };
    }

    var rows = [];
    ds.products.forEach(function (p) {
      ['post', 'comment'].forEach(function (t) { rows.push(blankRow(p.id, t)); });
    });
    var idx = {};
    rows.forEach(function (r, i) { idx[r.productId + '|' + r.contentType] = i; });

    ds.records.forEach(function (r) {
      var key = r.productId + '|' + r.contentType;
      if (!(key in idx)) return;
      var row = rows[idx[key]];
      if (r.status === 'in_review') { row.inReview++; return; }
      if (r.status !== 'published') return;
      row.actual++;
      if (r.retention === 'retained') row.retained++;
      else if (r.retention === 'deleted') row.deleted++;
      else row.pending++;
      if (r.contentType === 'post') {
        var imp = r.metrics && r.metrics.impressions;
        if (imp !== null && imp !== undefined && isFinite(imp)) {
          row.impressionsAll += imp;
          if (r.retention === 'retained') {
            row.impressionsRetained += imp;
            row.retainedImpCount++;
          }
        }
        if (r.metrics && r.metrics.upvotes) {
          row.upvotes += r.metrics.upvotes;
          if (r.retention === 'retained') row.upvotesRetained += r.metrics.upvotes;
        }
        if (r.metrics && r.metrics.commentsReceived) row.commentsReceived += r.metrics.commentsReceived;
      }
    });

    rows.forEach(function (r) {
      var denom = r.retained + r.deleted;
      r.retentionRate = denom > 0 ? r.retained / denom : null;
      r.deleteRate = denom > 0 ? r.deleted / denom : null;
      /* KPI 达成口径：只有「已留存 7 天」计入。实际发布仅为过程量，
       * 未满 7 天 / 已被删 / 已审核待发布一律不计入目标达成。 */
      var hasTarget = r.target !== null && r.target !== undefined && Number(r.target) > 0;
      r.achievementRate = hasTarget ? r.retained / Number(r.target) : null;
      r.publishRatio = hasTarget ? r.actual / Number(r.target) : null;
      r.completionRate = r.achievementRate; /* 兼容旧引用：统一指向 KPI 达成率 */
      r.avgImpressions = r.retainedImpCount > 0 ? Math.round(r.impressionsRetained / r.retainedImpCount) : null;
    });

    function sum(field) { return rows.reduce(function (a, r) { return a + r[field]; }, 0); }
    var totalRetained = sum('retained'), totalDeleted = sum('deleted'), totalPending = sum('pending');
    var totals = {
      targetPosts: ds.kpi && ds.kpi.total ? ds.kpi.total.posts : null,
      targetComments: ds.kpi && ds.kpi.total ? ds.kpi.total.comments : null,
      posts: rows.filter(function (r) { return r.contentType === 'post'; }).reduce(function (a, r) { return a + r.actual; }, 0),
      comments: rows.filter(function (r) { return r.contentType === 'comment'; }).reduce(function (a, r) { return a + r.actual; }, 0),
      inReview: sum('inReview'),
      retained: totalRetained, pending: totalPending, deleted: totalDeleted,
      impressionsRetained: sum('impressionsRetained'),
      impressionsAll: sum('impressionsAll'),
      upvotes: sum('upvotes'), upvotesRetained: sum('upvotesRetained'),
      commentsReceived: sum('commentsReceived'),
      trackerPending: tracker.filter(function (t) { return (t.repostStatus || 'pending') === 'pending'; }).length,
      trackerReposted: tracker.filter(function (t) { return t.repostStatus === 'reposted'; }).length,
      trackerDropped: tracker.filter(function (t) { return t.repostStatus === 'dropped'; }).length,
      trackerAuto: tracker.filter(function (t) { return t.auto; }).length
    };
    totals.published = totals.posts + totals.comments;
    totals.targetTotal = (totals.targetPosts || 0) + (totals.targetComments || 0);
    totals.retentionRate = (totalRetained + totalDeleted) > 0 ? totalRetained / (totalRetained + totalDeleted) : null;
    totals.deleteRate = (totalRetained + totalDeleted) > 0 ? totalDeleted / (totalRetained + totalDeleted) : null;
    totals.impTargetMin = ds.kpi && ds.kpi.total ? ds.kpi.total.impressions_min : null;
    totals.impTargetMax = ds.kpi && ds.kpi.total ? ds.kpi.total.impressions_max : null;

    /* per-content-type rollups: Post and Comment are always reported separately */
    function sumType(type, field) {
      return rows.filter(function (r) { return r.contentType === type; })
        .reduce(function (a, r) { return a + r[field]; }, 0);
    }
    ['post', 'comment'].forEach(function (type) {
      var p = type === 'post' ? 'post' : 'comment';
      var ret = sumType(type, 'retained'), del = sumType(type, 'deleted');
      totals[p + 'Retained'] = ret;
      totals[p + 'Pending'] = sumType(type, 'pending');
      totals[p + 'Deleted'] = del;
      totals[p + 'InReview'] = sumType(type, 'inReview');
      totals[p + 'RetentionRate'] = (ret + del) > 0 ? ret / (ret + del) : null;
      totals[p + 'DeleteRate'] = (ret + del) > 0 ? del / (ret + del) : null;
    });
    /* KPI achievement is driven by 7-day-retained content, NOT by publish volume.
     * Publishing is an activity metric kept separately as a process indicator. */
    totals.postAchievement = totals.targetPosts ? totals.postRetained / totals.targetPosts : null;
    totals.commentAchievement = totals.targetComments ? totals.commentRetained / totals.targetComments : null;
    totals.postGap = totals.targetPosts ? Math.max(0, totals.targetPosts - totals.postRetained) : null;
    totals.commentGap = totals.targetComments ? Math.max(0, totals.targetComments - totals.commentRetained) : null;
    totals.postCompletion = totals.postAchievement;      /* legacy alias */
    totals.commentCompletion = totals.commentAchievement;/* legacy alias */
    /* sums of the flexible per-product sub-targets (may differ from the fixed overall target) */
    totals.targetPostsSum = rows.filter(function (r) { return r.contentType === 'post' && r.target !== null && r.target !== undefined; })
      .reduce(function (a, r) { return a + r.target; }, 0);
    totals.targetCommentsSum = rows.filter(function (r) { return r.contentType === 'comment' && r.target !== null && r.target !== undefined; })
      .reduce(function (a, r) { return a + r.target; }, 0);

    /* weekly trend, split by content type */
    var weeks = {};
    ds.records.forEach(function (r) {
      if (r.status !== 'published' || !r.publishDate) return;
      var w = weekStart(r.publishDate);
      if (!w) return;
      if (!weeks[w]) weeks[w] = {
        week: w, published: 0, posts: 0, comments: 0,
        postsRetained: 0, commentsRetained: 0, retained: 0, deleted: 0, impressions: 0
      };
      var wk = weeks[w];
      wk.published++;
      var isPost = r.contentType === 'post';
      wk[isPost ? 'posts' : 'comments']++;
      if (r.retention === 'retained') {
        wk.retained++;
        wk[isPost ? 'postsRetained' : 'commentsRetained']++;
      }
      if (r.retention === 'deleted') wk.deleted++;
      /* impressions belong to posts only, and ONLY 7-day-retained ones count */
      if (isPost && r.status === 'published' && r.retention === 'retained' &&
          r.metrics && r.metrics.impressions) wk.impressions += r.metrics.impressions;
    });
    var byWeek = Object.keys(weeks).sort().map(function (k) { return weeks[k]; });

    /* subreddit breakdown (posts only) */
    var subs = {};
    ds.records.forEach(function (r) {
      if (r.status !== 'published' || r.contentType !== 'post' || !r.subreddit) return;
      if (!subs[r.subreddit]) subs[r.subreddit] = { name: r.subreddit, published: 0, retained: 0, deleted: 0, impressions: 0 };
      subs[r.subreddit].published++;
      if (r.retention === 'retained') subs[r.subreddit].retained++;
      if (r.retention === 'deleted') subs[r.subreddit].deleted++;
      if (r.metrics && r.metrics.impressions && r.retention === 'retained') subs[r.subreddit].impressions += r.metrics.impressions;
    });
    var bySubreddit = Object.keys(subs).map(function (k) { return subs[k]; })
      .sort(function (a, b) { return b.impressions - a.impressions || b.published - a.published; });

    return { rows: rows, totals: totals, byWeek: byWeek, bySubreddit: bySubreddit, products: PRODUCTS };
  }

  /* ---------------- crypto ---------------- */
  function bytesToB64(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return (typeof btoa === 'function') ? btoa(s) : Buffer.from(bytes).toString('base64');
  }
  function b64ToBytes(b64) {
    var s = (typeof atob === 'function') ? atob(b64) : Buffer.from(b64, 'base64').toString('binary');
    var out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  function getCrypto() {
    var c = root.crypto || (typeof globalThis !== 'undefined' ? globalThis.crypto : null);
    if (!c || !c.subtle) throw new Error('当前环境不支持 Web Crypto（需 HTTPS 或 localhost）');
    return c;
  }
  function concat(a, b) {
    var out = new Uint8Array(a.length + b.length);
    out.set(a, 0); out.set(b, a.length);
    return out;
  }
  function utf8(s) { return new TextEncoder().encode(s); }

  function parseBlob(text) {
    var blob;
    try { blob = b64ToBytes(String(text).replace(/\s+/g, '')); }
    catch (e) { throw new Error('数据文件损坏'); }
    if (blob.length < 8 + 16 + 12 + 16) throw new Error('数据文件损坏');
    if (new TextDecoder().decode(blob.slice(0, 8)) !== MAGIC) throw new Error('数据文件格式不正确');
    return { salt: blob.slice(8, 24), iv: blob.slice(24, 36), ct: blob.slice(36) };
  }

  async function deriveKeyBytes(password, salt) {
    var c = getCrypto();
    var base = await c.subtle.importKey('raw', utf8(password), 'PBKDF2', false, ['deriveBits']);
    var bits = await c.subtle.deriveBits(
      { name: 'PBKDF2', salt: salt, iterations: PBKDF2_ITER, hash: 'SHA-256' }, base, 256
    );
    return new Uint8Array(bits);
  }

  async function importKey(bytes) {
    return getCrypto().subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
  }

  async function encryptJSON(obj, password) {
    var c = getCrypto();
    var salt = c.getRandomValues(new Uint8Array(16));
    var iv = c.getRandomValues(new Uint8Array(12));
    var key = await importKey(await deriveKeyBytes(password, salt));
    var ct = new Uint8Array(await c.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, utf8(JSON.stringify(obj))));
    return bytesToB64(concat(concat(concat(utf8(MAGIC), salt), iv), ct));
  }

  /** Re-encrypt an object using an already-derived key + the salt from an existing blob. */
  async function encryptWithKeyBytes(obj, keyBytes, salt) {
    var c = getCrypto();
    var iv = c.getRandomValues(new Uint8Array(12));
    var key = await importKey(keyBytes);
    var ct = new Uint8Array(await c.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, utf8(JSON.stringify(obj))));
    return bytesToB64(concat(concat(concat(utf8(MAGIC), salt), iv), ct));
  }

  async function decryptWithKeyBytes(text, keyBytes) {
    var c = getCrypto();
    var p = parseBlob(text);
    var key = await importKey(keyBytes);
    var plain;
    try { plain = await c.subtle.decrypt({ name: 'AES-GCM', iv: p.iv }, key, p.ct); }
    catch (e) { throw new Error('密码不正确'); }
    try { return JSON.parse(new TextDecoder().decode(plain)); }
    catch (e) { throw new Error('数据解析失败'); }
  }

  async function unlock(text, password) {
    var p = parseBlob(text);
    var keyBytes = await deriveKeyBytes(password, p.salt);
    var data = await decryptWithKeyBytes(text, keyBytes);
    return { data: data, keyB64: bytesToB64(keyBytes), saltB64: bytesToB64(p.salt) };
  }

  async function decryptBlob(text, password) {
    return (await unlock(text, password)).data;
  }

  var api = {
    PRODUCTS: PRODUCTS,
    FEATURED_PRODUCTS: FEATURED_PRODUCTS,
    parseWorkbook: parseWorkbook,
    aggregate: aggregate,
    buildTrackerView: buildTrackerView,
    encryptJSON: encryptJSON,
    encryptWithKeyBytes: encryptWithKeyBytes,
    unlock: unlock,
    decryptBlob: decryptBlob,
    decryptWithKeyBytes: decryptWithKeyBytes,
    parseBlob: parseBlob,
    deriveKeyBytes: deriveKeyBytes,
    helpers: {
      productId: productId, retentionOf: retentionOf, statusOf: statusOf,
      toISODate: toISODate, cleanSub: cleanSub, safeUrl: safeUrl, num: num,
      bytesToB64: bytesToB64, b64ToBytes: b64ToBytes
    }
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.HY4Pipeline = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
