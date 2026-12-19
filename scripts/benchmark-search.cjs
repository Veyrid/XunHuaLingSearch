// Read-only CLI measurements of the real search pipeline, not browser timings.
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const E=require('../dist/engine.js'),S=require('../dist/search.js');
const {createLookup}=require('../dist/lookup.js');
const {readGuide}=require('./build-lookup.cjs');
const {gunzipSync,gzipSync}=require('node:zlib');
const folder=path.resolve(__dirname,'../dist/data'),manifest=JSON.parse(fs.readFileSync(path.join(folder,'manifest.json'),'utf8'));
function session(){
  const cache=new Map();let reads=0,bytes=0;
  async function load(file){
    if(cache.has(file)){const value=cache.get(file);cache.delete(file);cache.set(file,value);return value;}
    const text=fs.readFileSync(path.join(folder,file),'utf8');reads++;bytes+=Buffer.byteLength(text);
    let value;vm.runInNewContext(text,{window:{POETRY_REGISTER(name,data){assert.equal(name,file);value=data;}}});
    cache.set(file,value);while(cache.size>24)cache.delete(cache.keys().next().value);return value;
  }
  load.has=file=>cache.has(file);
  const engine=S.createSearcher({manifest,load});
  return {async run(name,query){const r0=reads,b0=bytes,t=performance.now(),result=await engine.run(query);return {result,measurement:{name,ms:Math.round(performance.now()-t),fileReads:reads-r0,bytesRead:bytes-b0,results:result.items.length,...result.stats}};}};
}
const describe=items=>items.map(item=>[item.upper,item.lower,item.sources.map(p=>[p[2],p[4]])]);
async function firstPage(query,reference,verifyAll=false){
  let requests=0,bytes=0,previewBytes=0,preview;
  const lookup=createLookup(manifest,async name=>{
    const raw=fs.readFileSync(path.resolve(folder,'..',name));
    requests++;bytes+=raw.length;
    if(name.includes('/first'))previewBytes+=raw.length;
    return gunzipSync(raw);
  },readGuide(path.resolve(folder,'..')));
  const current=()=>true,t=performance.now();
  const result=await lookup.run(E.compile(query),query,current,{onFirstPage:items=>{preview=items;}});
  if(preview)assert.deepEqual(describe(preview),describe(reference.slice(0,20)));
  const rows=result.length?await result.page(0,20,current):[];
  const extra=new Set(rows.filter(r=>r.sources[0][0]===null).map(r=>Math.floor(r.sources[0][4]/manifest.metadataChunkSize)));
  for(const id of extra){
    bytes+=gzipSync(fs.readFileSync(path.join(folder,manifest.metadataChunks[id].file))).length;
    requests++;
  }
  const ms=Math.round(performance.now()-t);
  assert.equal(result.length,reference.length);
  assert.deepEqual(describe(rows),describe(reference.slice(0,20)));
  const stats={query,requests,bytes,ms,results:result.length,previewBytes:preview?previewBytes:0};
  if(verifyAll){
    assert.equal(preview?.length,20);
    assert.ok(previewBytes<60000&&bytes<750000&&requests<=11);
    for(let start=0;start<result.length;start+=20){
      const items=await result.page(start,20,current);
      assert.deepEqual(describe(items),describe(reference.slice(start,start+20)));
    }
    stats.verifiedPages=Math.ceil(result.length/20);
  }
  return stats;
}
async function main(){
  const report=[];
  for(const length of [5,7])for(const dynasty of [null,'汉','唐','宋','明','清']){
    const chunks=S.selectChunks(manifest,E.compile({lengths:[length,length]}),new Set(dynasty?[dynasty]:[]),'strict');
    report.push({length,dynasty:dynasty||'不限',chunks:chunks.length,bytes:chunks.reduce((n,c)=>n+fs.statSync(path.join(folder,c.file)).size,0)});
  }
  const chain=session(),base={lengths:[5,5],required:{all:'明月'},pairingMode:'strict'};
  const start=await chain.run('五言包含明月，首次检索',base);
  const narrow={...base,exact:[{line:'upper',chars:'月',positions:'4'}]};
  const refined=await chain.run('继续指定上句第4字为月',narrow);
  const fresh=await session().run('同一条件独立重扫，对照完整性',narrow);
  assert.equal(refined.result.stats.method,'refine');assert.equal(refined.measurement.fileReads,0);
  assert.deepEqual(describe(refined.result.items),describe(fresh.result.items));
  const seven={lengths:[7,7],required:{all:'浩荡离愁'},pairingMode:'strict'};
  const byDynasty={...seven,dynasties:['清']};
  const qing=await session().run('清代七言包含浩荡离愁',byDynasty);
  assert.ok(qing.result.items.some(i=>i.upper==='浩荡离愁白日斜'&&i.lower==='吟鞭东指即天涯'));
  assert.ok(qing.result.items.every(i=>i.sources.every(p=>['清','明末清初'].includes(p[2]))));
  const allSeven=await session().run('七言包含浩荡离愁',seven);
  const indexed=[];
  for(const [query,scan] of [[base,start],[narrow,fresh],[seven,allSeven],[byDynasty,qing]]){
    indexed.push(await firstPage(query,scan.result.items));
  }
  const complex={lengths:[7,7],pairingMode:'strict',excluded:{all:'年 江 春 人 水 海 生'},
    misplaced:[{line:'lower',chars:'月',positions:'4'},{line:'upper',chars:'月',positions:'7'},{line:'upper',chars:'见',positions:'6'}]};
  const full=await session().run('七言错位和整副排除',complex);
  indexed.push(await firstPage(complex,full.result.items,true));
  console.log(JSON.stringify({note:'Node CLI, no network or DOM. Scan sizes are uncompressed. Indexed sizes include compressed first-page data and any extra metadata estimated with gzip.',coverage:report,measurements:[start,refined,fresh,qing,allSeven].map(r=>r.measurement),indexed,reuseMatchesFreshScan:true},null,2));
}
main().catch(error=>{console.error(error);process.exitCode=1;});
