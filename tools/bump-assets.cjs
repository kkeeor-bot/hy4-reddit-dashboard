/**
 * Stamp every local JS/CSS reference in index.html and admin.html with a
 * content hash, and record a build id on <html data-build="...">.
 *
 * Why: GitHub Pages serves static assets with `Cache-Control: max-age=600`.
 * Without a versioned URL, a browser can keep an old app.js while the new
 * index.html has already landed. The mismatch silently breaks rendering.
 * A content hash changes the URL exactly when the file changes, so the old
 * cached copy can never be reused.
 *
 * Run before every commit:  node tools/bump-assets.cjs
 * The script is idempotent (running it twice produces the same output).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const PAGES = ['index.html', 'admin.html'];
const ASSET_RE = /((?:src|href)=")((?:assets|vendor)\/[^"?]+)(?:\?v=[^"]*)?(")/g;

function read(rel) { return fs.readFileSync(path.join(ROOT, rel)); }
function write(rel, s) { fs.writeFileSync(path.join(ROOT, rel), s, 'utf8'); }
function hash(rel) {
  return crypto.createHash('sha256').update(read(rel)).digest('hex').slice(0, 10);
}

// Collect every referenced asset from both pages first, so the build id is
// derived from the complete set rather than from whichever page is processed first.
const assets = new Set();
PAGES.forEach(function (page) {
  const s = fs.readFileSync(path.join(ROOT, page), 'utf8');
  let m;
  ASSET_RE.lastIndex = 0;
  while ((m = ASSET_RE.exec(s))) assets.add(m[2]);
});

const versions = {};
[...assets].sort().forEach(function (rel) { versions[rel] = hash(rel); });

// Include the HTML itself (minus the markers this script writes) so that a
// markup-only change also produces a new build id and triggers the self-heal.
function htmlFingerprint(page) {
  let s = fs.readFileSync(path.join(ROOT, page), 'utf8');
  s = s.replace(/\s+data-build="[^"]*"/g, '')
       .replace(/((?:assets|vendor)\/[^"?]+)\?v=[^"]*/g, '$1');
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 10);
}
const build = crypto.createHash('sha256')
  .update(Object.keys(versions).sort().map(function (k) { return k + ':' + versions[k]; }).join('|') +
          '|' + PAGES.map(htmlFingerprint).join('|'))
  .digest('hex').slice(0, 8);

PAGES.forEach(function (page) {
  let s = fs.readFileSync(path.join(ROOT, page), 'utf8');
  ASSET_RE.lastIndex = 0;
  s = s.replace(ASSET_RE, function (all, open, rel, close) {
    return open + rel + '?v=' + versions[rel] + close;
  });
  s = s.replace(/<html([^>]*)>/, function (all, attrs) {
    const clean = attrs.replace(/\s+data-build="[^"]*"/g, '');
    return '<html' + clean + ' data-build="' + build + '">';
  });
  write(page, s);
  console.log(page + ' -> build ' + build);
});

Object.keys(versions).forEach(function (rel) {
  console.log('  ' + rel + '  v=' + versions[rel]);
});
