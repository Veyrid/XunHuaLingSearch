'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),zlib=require('node:zlib');
const {build}=require('../scripts/build-lookup.cjs');
const {readData}=require('../scripts/packed-data.cjs');
const {createLookup}=require('../dist/lookup.js');
const S=require('../dist/search.js'),E=require('../dist/engine.js');
const current=()=>true;
const key=items=>items.map(i=>[i.upper,i.lower,i.sources.map(p=>[p[2],p[4]])]);

async function fixture(t,n=5){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'poetry-lookup-'));
  t.after(()=>{
    assert.equal(path.dirname(root),path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('poetry-lookup-'));
    fs.rmSync(root,{recursive:true});
  });
  const write=(file,value)=>fs.writeFileSync(path.join(root,file),
    'window.POETRY_REGISTER('+JSON.stringify(file)+','+JSON.stringify(value)+');');
  const dynastyLabels=['清','唐','明末清初','汉','唐 / 宋'];
  const poems=dynastyLabels.map((d,i)=>['题'+i,'作者'+i,d,'选集',i,'body.js',i]);
  const pairs=n===5?[
    ['床前明月光','疑是地上霜',0],['床前明月光','疑是地上霜',1],
    ['床前明月光','疑是地上霜',1],['举头望明月','低头思故乡',1],
    ['山山皆秋色','树树是斜晖',2],['海上生明月','天涯共此时',4],
    ['𠀀月春风起','江上月明时',0],['山山皆秋色','树树是斜晖',3],
    ['上月月如水','下月月如山',2],['明月照高楼','流光正徘徊',3]
  ]:[
    ['仍怜一夜春风急','开尽瑶池万树花',1],['浩荡离愁白日斜','吟鞭东指即天涯',0],
    ['忽如一夜春风来','千树万树梨花开',1],['春风又绿江南岸','明月何时照我还',1]
  ];
  const chunk={file:'strict.js',lengths:[n,n],mode:'strict',pairs:pairs.length,strictPairs:pairs.length};
  const m={format:4,chunks:[chunk],dynastyLabels,metadataChunkSize:5,
    metadataChunks:[{file:'metadata.js',firstId:0,poems:5}]};
  write('strict.js',{poems:poems.map(p=>[p[4],dynastyLabels.indexOf(p[2])]),pairs});
  write('metadata.js',{poems});
  await build(root,root,m,n,{pageSize:2,groupBytes:9});
  const calls=[];
  const lookup=createLookup(m,async name=>{
    calls.push(path.basename(name));
    return zlib.gunzipSync(fs.readFileSync(path.join(root,name)));
  });
  const baseline=S.createSearcher({manifest:m,load:async f=>readData(root,f)});
  const search=async (conditions={})=>{
    const query={lengths:[n,n],pairingMode:'strict',...conditions},compiled=E.compile(query);
    assert.deepEqual(compiled.errors,[]);
    assert.ok(lookup.supports(compiled,query,false));
    const result=await lookup.run(compiled,query,current);
    const items=[];
    for(let i=0;i<result.length;i+=3)items.push(...await result.page(i,3,current));
    const full=await baseline.run(query);
    assert.equal(result.length,full.items.length);
    assert.deepEqual(key(items),key(full.items));
    return items;
  };
  return {pairs,search,lookup,baseline,calls};
}

function guess(pair,answer,mode){
  const [upper,lower]=pair;
  const states=E.feedback(answer[0]+answer[1],upper+lower,mode),n=Array.from(upper).length;
  return {upper,lower,states:[states.slice(0,n),states.slice(n)]};
}

test('按符合条件的最早出处排序，同一首只算一次，跨朝代版本可查看全文',async t=>{
  const {search,baseline}=await fixture(t);
  for(const dynasties of [[],['唐'],['明'],['清'],['清','宋'],['宋','汉','明'],['先秦']]){
    const rows=await search({dynasties});
    for(const row of rows){
      const full=await baseline.resolvePoems(row.sources);
      for(const p of full)assert.equal(p[5],'body.js');
      if(row.sources[0][0]!==null)assert.deepEqual(row.sources[0],full[0].slice(0,5));
    }
  }
});

test('跨句计数、补充平面汉字、分句包含排除、多个位置、无索引汉字',async t=>{
  const {search}=await fixture(t);
  for(const q of [
    {required:{all:'月月',upper:'月',lower:'月'}},
    {required:{all:'𠀀'},excluded:{lower:'风'}},
    {required:{all:'雾'}},{excluded:{all:'雾'}},
    {exact:[{line:'lower',chars:'树',positions:'1,2'}]},
    {misplaced:[{line:'upper',chars:'月明',positions:'1,2,3'}],excluded:{lower:'水'}},
    {exact:[{line:'upper',chars:'月',positions:'2,3'}],misplaced:[{line:'lower',chars:'上',positions:'1 2'}]}
  ])await search(q);
});

for(const n of [5,7])test(n+' 言整轮反馈与全扫描一致，包括全灰、黄灰同字、绿字优先、逐字模式和多轮',async t=>{
  const {pairs,search}=await fixture(t,n);
  const guesses=n===5?[...pairs,['月月明月光','疑是地上霜']]:[...pairs,['千树万树梨花开','散入珠帘湿罗幕']];
  for(const mode of ['presence','wordle'])for(const answer of pairs)for(const first of guesses){
    const rounds=[guess(first,answer,mode)];
    await search({rounds,duplicateMode:mode});
    await search({rounds:[...rounds,guess(pairs[0],answer,mode)],duplicateMode:mode});
  }
});

test('按页读取，重复翻页复用数据，过期请求返回空，原文和宽松模式用完整检索',async t=>{
  const {lookup,calls}=await fixture(t);
  const compiled=E.compile({lengths:[5,5]}),query={pairingMode:'strict'};
  assert.equal(lookup.supports(compiled,query,true),false);
  assert.equal(lookup.supports(compiled,{pairingMode:'adjacent'},false),false);
  assert.equal(lookup.supports(E.compile({lengths:[5,7]}),query,false),false);
  const result=await lookup.run(compiled,query,current);
  assert.deepEqual(calls,['catalog.bin']);
  await result.page(0,2,current);await result.page(0,2,current);
  await result.page(4,2,current);
  assert.deepEqual(calls,['catalog.bin','p0.bin','p2.bin']);
  assert.equal(await result.page(2,2,()=>false),null);
  assert.equal(await lookup.run(compiled,query,()=>false),null);
});
