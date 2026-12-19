const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const versionAssets = require('./version-assets.cjs');
const {dataFiles} = require('./packed-data.cjs');
const {directory,parseCatalog,fast} = require('../dist/lookup.js');
const {readGuide} = require('./build-lookup.cjs');
const {gunzipSync} = require('node:zlib');
const root = path.resolve(__dirname, '../dist');
const files = new Map();
function walk(directory, prefix = '') {
  for (const entry of fs.readdirSync(directory, {withFileTypes:true})) {
    const relative = prefix + entry.name, absolute = path.join(directory, entry.name);
    const stat = fs.lstatSync(absolute);
    assert.ok(!stat.isSymbolicLink(), `发布目录不能包含符号链接：${relative}`);
    assert.ok(!entry.name.startsWith('.'), `隐藏文件不会由当前工作流发布：${relative}`);
    if (stat.isDirectory()) walk(absolute, relative + '/');
    else { assert.ok(stat.isFile() && stat.nlink === 1, `仅发布普通文件：${relative}`); files.set(relative, stat.size); }
  }
}
walk(root);
const size = [...files.values()].reduce((a,b) => a+b, 0);
assert.ok(size <= 1_000_000_000, `站点超过 1 GB：${size} 字节`);
for (const file of files.keys()) assert.ok(files.get(file) < 100_000_000, `单文件接近 GitHub Git 文件上限：${file}`);
const required = ['index.html','数据来源.md','data/LICENSE-chinese-poetry.txt','data/LICENSE-werneror-poetry.txt','vendor/LICENSE-opencc-js.txt','vendor/THIRD_PARTY_LICENSES.md','vendor/LICENSES/Apache-2.0.txt'];
for (const file of required) assert.ok(files.get(file) > 0, `缺少发布文件：${file}`);
// Compare exact names from the directory listing, including on Windows.
function checkReference(reference, owner) {
  if (/^(?:https?:|data:|#)/i.test(reference)) return;
  assert.ok(!/^(?:\/|\\|[a-z]+:)/i.test(reference), `资源必须使用相对路径：${owner} -> ${reference}`);
  const relative = path.posix.normalize(path.posix.join(path.posix.dirname(owner), decodeURIComponent(reference.split(/[?#]/)[0])));
  assert.ok(files.has(relative), `资源缺失或大小写不符：${owner} -> ${reference}`);
}
for (const file of ['index.html','couplets.js']) {
  const source = fs.readFileSync(path.join(root,file),'utf8');
  for (const match of source.matchAll(/(?:src|href)="([^"$]+)"/g)) checkReference(match[1],file);
}
versionAssets({root, check:true});
const manifest = JSON.parse(fs.readFileSync(path.join(root,'data/manifest.json'),'utf8'));
const chunks = [...manifest.chunks,...manifest.bodyChunks,...(manifest.metadataChunks||[]),...manifest.chunks.flatMap(c=>[c.originalFile,c.evidenceFile].filter(Boolean).map(file=>({file})))];
assert.equal(new Set(chunks.map(c=>c.file)).size,chunks.length,'分块文件名不能重复');
for (const chunk of chunks) { assert.equal(path.posix.basename(chunk.file),chunk.file); assert.ok(files.has('data/'+chunk.file),`缺少词库：${chunk.file}`); }
const expectedData = new Set(['manifest.js','manifest.json','LICENSE-chinese-poetry.txt','LICENSE-werneror-poetry.txt',...dataFiles(manifest)]);
for (const file of files.keys()) if(file.startsWith('data/')) assert.ok(expectedData.has(file.slice(5)),`发布目录存在未使用的数据：${file}`);
async function checkLookup() {
  const expected = new Set();
  const guides = readGuide(root);
  for (const n of [5,7]) {
    const base = await directory(manifest,n);
    const catalog = gunzipSync(fs.readFileSync(path.join(root,base,'catalog.bin')));
    const {rows,pageSize,entries} = parseCatalog(catalog,n);
    assert.equal(guides[n].base,base);
    assert.deepEqual(guides[n].chars.map(([c])=>c),[...entries.keys()].slice(0,fast.prefixes));
    for (const [i,[,count,last]] of guides[n].chars.entries()) {
      assert.ok(Number.isInteger(count)&&count>0&&count<=rows);
      assert.ok(Number.isInteger(last)&&last>=Math.min(count,fast.limit)-1&&last<rows);
      expected.add(base+fast.prefix(i)+'.bin');
      if(i<fast.exclusions)expected.add(base+fast.exclusion(i)+'.bin');
    }
    expected.add(base+'catalog.bin');
    expected.add(base+'order.bin');
    for (const {file} of entries.values()) expected.add(base+'c'+file+'.bin');
    for (let i=0;i<Math.ceil(rows/pageSize);i++) expected.add(base+'p'+i+'.bin');
  }
  for (const file of expected) assert.ok(files.get(file)>0,`缺少索引：${file}`);
  for (const file of files.keys()) if (file.startsWith('lookup/')) assert.ok(expected.has(file),`存在旧索引：${file}`);
  console.log(`Pages 检查通过：${files.size} 个文件，${size.toLocaleString('en-US')} 字节（${(size/1_000_000).toFixed(1)} MB），发布目录 dist。`);
}
checkLookup().catch(e=>{console.error(e);process.exitCode=1;});
