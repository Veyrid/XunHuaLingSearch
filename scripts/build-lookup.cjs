'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {gzipSync,gunzipSync}=require('node:zlib');
const {readData}=require('./packed-data.cjs');
const D=require('../dist/dynasties.js');
const {directory,parseCatalog,positions,sourcesInOrder,excludedIds,fast}=require('../dist/lookup.js');

function encode(values){
  const bytes=Buffer.allocUnsafe(values.length*5);
  let i=0;
  for(let v of values){
    assert.ok(Number.isSafeInteger(v)&&v>=0&&v<2**32);
    while(v>=128){bytes[i++]=(v&127)|128;v>>>=7;}
    bytes[i++]=v;
  }
  return bytes.subarray(0,i);
}

// Sorting source rows first gives the same order as filtering sources,
// ordering each candidate's sources, then sorting by its first source.
function collect(data,m,n){
  const rows=[],ranks=m.dynastyLabels.map(d=>D.describe(d).rank);
  const compare=(a,b)=>ranks[a.d]-ranks[b.d]||a.id-b.id||
    (a.u<b.u?-1:a.u>b.u?1:a.l<b.l?-1:a.l>b.l?1:0);
  for(const chunk of m.chunks){
    if(chunk.mode!=='strict'||!chunk.lengths.every(k=>k===n))continue;
    const {pairs,poems}=readData(data,chunk.file);
    assert.equal(pairs.length,chunk.strictPairs);
    for(const [u,l,i] of pairs){
      const [id,d]=poems[i];
      rows.push({u,l,id,d});
    }
  }
  rows.sort(compare);
  const ids=new Map(),records=[],order=[];
  let prev=0;
  for(const {u,l,id,d} of rows){
    // Both lines have the same known width in code points.
    const text=u+l;
    let row=ids.get(text);
    if(row===undefined){
      row=records.length;ids.set(text,row);
      records.push({u,l,sources:[]});
    }
    const sources=records[row].sources;
    if(sources.length&&sources.at(-2)===id)continue;
    sources.push(id,d);
    const delta=row-prev;
    order.push((delta<0?-2*delta-1:2*delta)*ranks.length+d);
    prev=row;
  }
  return {records,order,rows};
}

function postings(records,n){
  const lists=new Map();
  for(let id=0;id<records.length;id++){
    const {u,l}=records[id];
    let p=0;
    for(const c of u+l){
      if(!lists.has(c))lists.set(c,[]);
      const a=lists.get(c),position=id*16+p++;
      a.push(position-(a.last||0));
      a.last=position;
    }
    assert.equal(p,2*n);
  }
  return [...lists].sort((a,b)=>b[1].length-a[1].length);
}

async function build(data,root,m,n,{pageSize=512,groupBytes=24000}={}){
  const base=await directory(m,n),folder=path.join(root,base);
  fs.mkdirSync(folder,{recursive:true});
  let size=0;
  const write=(name,raw)=>{
    const packed=gzipSync(raw);
    fs.writeFileSync(path.join(folder,name+'.bin'),packed);
    size+=packed.length;
  };
  const read=name=>gunzipSync(fs.readFileSync(path.join(folder,name+'.bin')));
  const {records,order,rows}=collect(data,m,n);
  assert.ok(records.length>0);
  const groups=[];
  let bytes=0,block=[],names=[];
  function flush(){
    if(!bytes)return;
    write('c'+groups.length,Buffer.concat(block));
    groups.push(names);
    bytes=0;block=[];names=[];
  }
  for(const [c,list] of postings(records,n)){
    const encoded=encode(list);
    if(encoded.length>=groupBytes)flush();
    block.push(encoded);names.push([c,encoded.length]);bytes+=encoded.length;
    if(bytes>=groupBytes)flush();
  }
  flush();
  write('order',encode(order));
  const meta=[];
  for(const chunk of m.metadataChunks){
    for(const [title,author,label,collection,id] of readData(data,chunk.file).poems){
      meta[id]=[title,author,collection,label];
    }
  }
  function display({u,l,sources}){
    const [title,author,collection]=meta[sources[0]];
    return [u,l,title,author,collection,...sources];
  }
  for(let first=0;first<records.length;first+=pageSize){
    const page=records.slice(first,first+pageSize).map(display);
    const name='p'+first/pageSize;
    write(name,JSON.stringify(page));
    assert.deepEqual(JSON.parse(read(name)),page);
  }

  // Read back every emitted posting and prove both character and position
  // coverage, including supplementary-plane Han characters.
  const catalog=JSON.stringify({length:n,rows:records.length,pageSize,files:groups});
  const {entries}=parseCatalog(Buffer.from(catalog),n);
  const coverage=new Uint16Array(records.length);
  const chars=[];
  let file=-1,part;
  for(const [c,entry] of entries){
    const rank=chars.length,ids=[];
    if(file!==entry.file){file=entry.file;part=read('c'+file);}
    positions(part.subarray(entry.offset,entry.offset+entry.len),n,records.length,(id,mask)=>{
      if(rank<fast.prefixes)ids.push(id);
      assert.ok(!(coverage[id]&mask));
      coverage[id]|=mask;
      const {u,l}=records[id];
      for(let bits=mask;bits;bits&=bits-1){
        const p=31-Math.clz32(bits&-bits),line=p<n?u:l;
        const letter=line.length===n?line[p%n]:Array.from(line)[p%n];
        assert.equal(letter,c);
      }
    });
    if(rank>=fast.prefixes)continue;
    // IDs are already unique and ordered by earliest source, even if a
    // character occurs more than once on either line.
    const prefix=ids.slice(0,fast.limit).map(id=>[id,...display(records[id])]);
    chars.push([c,ids.length,prefix.at(-1)[0]]);
    write(fast.prefix(rank),JSON.stringify(prefix));
    assert.deepEqual(JSON.parse(read(fast.prefix(rank))),prefix);
    if(rank<fast.exclusions){
      write(fast.exclusion(rank),encode(ids.map((id,i)=>id-(ids[i-1]||0))));
      let j=0;
      excludedIds(read(fast.exclusion(rank)),records.length,id=>assert.equal(id,ids[j++]));
      assert.equal(j,ids.length);
    }
  }
  assert.ok(coverage.every(mask=>mask===(1<<(2*n))-1));
  // Match every source in order against the full input, skipping only
  // identical poem IDs for a couplet, just as engine.addCandidate does.
  let i=0;
  const cursors=new Uint32Array(records.length);
  sourcesInOrder(read('order'),records.length,m.dynastyLabels.length,(id,d)=>{
    const {u,l,sources}=records[id],cursor=cursors[id],poem=sources[cursor];
    const row=rows[i++];
    assert.ok(row.u===u&&row.l===l&&row.id===poem&&row.d===d&&sources[cursor+1]===d);
    assert.equal(meta[poem][3],m.dynastyLabels[d]);
    cursors[id]+=2;
    while(i<rows.length&&rows[i].id===poem&&rows[i].u===u&&rows[i].l===l)i++;
  });
  assert.equal(i,rows.length);
  assert.ok(records.every((r,id)=>cursors[id]===r.sources.length));
  write('catalog',catalog);
  return {length:n,sourceRows:i,couplets:records.length,characters:entries.size,bytes:size,folder,guide:{base,chars}};
}

function readGuide(root){
  const html=fs.readFileSync(path.join(root,'index.html'),'utf8');
  return JSON.parse(html.match(/<script id="lookup-guide" type="application\/json">([^<]*)<\/script>/)[1]);
}
module.exports={build,readGuide};
if(require.main===module){
  const root=path.resolve(__dirname,'../dist'),data=path.join(root,'data');
  const m=JSON.parse(fs.readFileSync(path.join(data,'manifest.json'),'utf8'));
  (async()=>{
    assert.equal(m.format,4);
    const guides={};
    for(const n of [5,7]){
      const {folder,guide,...stats}=await build(data,root,m,n);
      guides[n]=guide;
      console.log(stats);
    }
    const entry=path.join(root,'index.html'),html=fs.readFileSync(entry,'utf8');
    const next=html.replace(/(<script id="lookup-guide" type="application\/json">)[^<]*/,
      (_,open)=>open+JSON.stringify(guides).replaceAll('<','\\u003c'));
    if(next!==html)fs.writeFileSync(entry,next);
    assert.deepEqual(readGuide(root),guides);
  })().catch(e=>{console.error(e);process.exitCode=1;});
}
