/* Build data.enc from the source workbook.
 * Usage: node tools/build.cjs "<path-to-xlsx>" "<password>" [output]
 * The plaintext data.json is NEVER committed - only the encrypted data.enc is.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const XLSX = require('../vendor/xlsx.full.min.js');
const P = require('../assets/pipeline.js');

const src = process.argv[2];
const password = process.argv[3];
const out = process.argv[4] || path.join(__dirname, '..', 'data.enc');

if (!src || !password) {
  console.error('Usage: node tools/build.cjs "<xlsx>" "<password>" [output]');
  process.exit(1);
}

(async () => {
  const wb = XLSX.read(fs.readFileSync(src), { type: 'buffer', cellDates: false });
  const ds = P.parseWorkbook(wb, { sourceName: path.basename(src) });
  const agg = P.aggregate(ds);

  console.log('--- parse check ---');
  console.log('records            :', ds.records.length);
  console.log('  posts            :', ds.records.filter(r => r.contentType === 'post').length);
  console.log('  comments         :', ds.records.filter(r => r.contentType === 'comment').length);
  console.log('  published        :', ds.records.filter(r => r.status === 'published').length);
  console.log('  in_review        :', ds.records.filter(r => r.status === 'in_review').length);
  console.log('  retained/deleted/pending :',
    ds.records.filter(r => r.status === 'published' && r.retention === 'retained').length, '/',
    ds.records.filter(r => r.status === 'published' && r.retention === 'deleted').length, '/',
    ds.records.filter(r => r.status === 'published' && r.retention === 'pending').length);
  console.log('deleted tracker    :', ds.deletedTracker.length);
  console.log('kpi total          :', JSON.stringify(ds.kpi.total));
  console.log('kpi by product     :', JSON.stringify(ds.kpi.byProduct));
  console.log('monthly comments   :', JSON.stringify(ds.kpi.monthlyComments));
  console.log('date range         :',
    ds.records.map(r => r.publishDate).filter(Boolean).sort()[0], '->',
    ds.records.map(r => r.publishDate).filter(Boolean).sort().slice(-1)[0]);
  console.log('--- aggregate check ---');
  console.log('totals             :', JSON.stringify(agg.totals, null, 2));
  console.log('rows               :');
  agg.rows.forEach(r => console.log('  ', r.productName, r.contentType,
    'kpi=' + r.target, 'actual=' + r.actual, 'ret=' + r.retained,
    'del=' + r.deleted, 'pend=' + r.pending, 'impRet=' + r.impressionsRetained));
  console.log('weeks              :', agg.byWeek.length);

  // Plaintext snapshot is written OUTSIDE the repository on purpose - never commit it.
  fs.writeFileSync(path.join(os.tmpdir(), 'hy4-dashboard-plain.json'), JSON.stringify(ds, null, 2), 'utf8');
  const enc = await P.encryptJSON(ds, password);
  fs.writeFileSync(out, enc + '\n', 'utf8');
  console.log('--- written ---', out, enc.length, 'chars');
})().catch(e => { console.error('BUILD FAILED:', e); process.exit(1); });
