(function(root){
  'use strict';
  const D=typeof module!=='undefined'&&module.exports?require('./dynasties.js'):root.PoetryDynasties;
  const decoder=new TextDecoder('utf-8',{fatal:true});
  const json=bytes=>JSON.parse(decoder.decode(bytes));
  const check=ok=>{if(!ok)throw Error('检索索引不完整');};
  // Additive files have their own version. Existing catalogs, positions and
  // result pages retain their URLs and can still be used without these files.
  const fast={prefixes:256,exclusions:128,limit:1024,
    prefix:i=>'first1-'+i,exclusion:i=>'exclude1-'+i};

  // Include the versioned source files and the display order in the cache key.
  async function directory(m,n){
    const signature=JSON.stringify([1,n,m.dynastyLabels.map(d=>[d,D.describe(d)]),
      m.chunks.filter(c=>c.mode==='strict'&&c.lengths.every(k=>k===n)).map(c=>c.file),
      m.metadataChunks.map(c=>c.file)]);
    const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(signature)));
    return 'lookup/'+n+'-'+Array.from(digest.slice(0,10),b=>b.toString(16).padStart(2,'0')).join('')+'/';
  }
  async function download(path,optional){
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),optional?5000:15000);
    try{
      const response=await fetch(path,{signal:controller.signal});
      if(!response.ok)throw Error('无法读取索引');
      const stream=response.body.pipeThrough(new DecompressionStream('gzip'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    }finally{clearTimeout(timer);}
  }
  function readNumbers(bytes,visit){
    let x=0,multiplier=1;
    for(const b of bytes){
      x+=(b&127)*multiplier;
      if(b&128){multiplier*=128;check(multiplier<=2**28);}
      else{visit(x);x=0;multiplier=1;}
    }
    check(multiplier===1);
  }
  // Each position is encoded as 16 * unique couplet ID + zero-based offset.
  function positions(bytes,n,size,visit){
    let current=-1,mask=0,pos=0;
    readNumbers(bytes,delta=>{
      pos+=delta;
      const row=Math.floor(pos/16),bit=1<<(pos%16);
      check(row<size&&pos%16<2*n);
      if(row!==current){
        if(current!==-1)visit(current,mask);
        current=row;mask=0;
      }
      check(!(mask&bit));mask|=bit;
    });
    if(current!==-1)visit(current,mask);
  }
  function sourcesInOrder(bytes,size,eras,visit){
    let id=0;
    readNumbers(bytes,value=>{
      const delta=Math.floor(value/eras);
      id+=delta%2?-(delta+1)/2:delta/2;
      check(id>=0&&id<size);
      visit(id,value%eras);
    });
  }
  function excludedIds(bytes,size,visit){
    let id=0,previous=-1,count=0;
    readNumbers(bytes,delta=>{
      id+=delta;
      check(id>previous&&id<size);
      visit(id);previous=id;count++;
    });
    check(count>0);
    return count;
  }
  function parseCatalog(bytes,n){
    const {length,rows,pageSize,files}=json(bytes);
    check(length===n&&Number.isInteger(rows)&&rows>0&&Number.isInteger(pageSize)&&pageSize>0);
    const entries=new Map();
    for(const [file,group] of files.entries()){
      let offset=0;
      for(const [c,len] of group){
        check(!entries.has(c)&&len>0);
        entries.set(c,{file,offset,len});offset+=len;
      }
    }
    return {rows,pageSize,entries};
  }

  function bitCount(x){
    let count=0;
    for(;x;x&=x-1)count++;
    return count;
  }
  // Conditions for one character depend only on its mask across BOTH lines.
  function rulesFor(compiled,n){
    const rules=new Map(),half=(1<<n)-1;
    function add(c,test){
      if(!rules.has(c))rules.set(c,[]);
      rules.get(c).push(test);
    }
    for(const [scope,range] of [['all',(1<<(2*n))-1],['upper',half],['lower',half<<n]]){
      for(const [c,k] of compiled.required[scope])add(c,m=>bitCount(m&range)>=k);
      for(const c of compiled.excluded[scope])add(c,m=>!(m&range));
    }
    for(const [line,start] of [['upper',0],['lower',n]]){
      for(const [pos,c] of compiled.exact[line])add(c,m=>m&(1<<(start+pos-1)));
      for(const [pos,chars] of compiled.forbidden[line]){
        for(const c of chars)add(c,m=>!(m&(1<<(start+pos-1))));
      }
    }
    for(const round of compiled.rounds){
      const guess=Array.from(round.upper+round.lower),expected=round.states.flat();
      for(const c of new Set(guess)){
        let guessed=0;
        const slots=[];
        guess.forEach((letter,i)=>{if(letter===c){guessed|=1<<i;slots.push(i);}});
        add(c,mask=>{
          // Reserve every green before assigning yellows in guess order.
          let left=bitCount(mask&~guessed);
          for(const i of slots){
            let actual=0;
            if(mask&(1<<i))actual=2;
            else if(compiled.duplicateMode==='presence')actual=Number(!!mask);
            else if(left>0){actual=1;left--;}
            if(actual!==expected[i])return false;
          }
          return true;
        });
      }
    }
    return rules;
  }

  async function parallel(values,task,isCurrent){
    let next=0;
    async function worker(){
      while(next<values.length&&isCurrent())await task(values[next++]);
    }
    await Promise.all(Array.from({length:Math.min(values.length,8)},worker));
  }
  function globalExclusions(compiled){
    const absent=new Set(compiled.excluded.all);
    for(const round of compiled.rounds){
      const guess=Array.from(round.upper+round.lower),states=round.states.flat();
      // A gray copy next to a green or yellow copy still needs positions.
      const present=new Set(guess.filter((c,i)=>states[i]!==0));
      for(const c of guess)if(!present.has(c))absent.add(c);
    }
    return absent;
  }
  function choosePrefix(rules,guide){
    const required=[];
    for(const [c,tests] of rules)if(!tests.every(test=>test(0)))required.push(c);
    // Several distinct required characters seldom fill a page in the prefix.
    if(!required.length||required.length>2)return -1;
    let best=-1;
    for(const c of required){
      const index=guide.findIndex(([letter])=>letter===c);
      if(index<0)return -1;
      if(best<0||guide[index][1]<guide[best][1])best=index;
    }
    return best;
  }
  function createLookup(manifest,read=download,guides={}){
    const cache=new Map(),catalogs=new Map();
    function load(path,optional=false){
      if(cache.has(path)){
        const value=cache.get(path);cache.delete(path);cache.set(path,value);
        return value;
      }
      const promise=(async()=>{
        try{return await read(path,optional);}
        catch(error){
          // A prefix is only a shortcut. The normal index is already loading.
          if(optional)throw error;
          if(read===download)await new Promise(resolve=>setTimeout(resolve,300));
          return read(path,false);
        }
      })().catch(e=>{if(cache.get(path)===promise)cache.delete(path);throw e;});
      cache.set(path,promise);
      if(cache.size>80)cache.delete(cache.keys().next().value);
      return promise;
    }
    function supports(compiled,query,original){
      const [n,k]=compiled.lengths;
      return manifest?.format===4&&!original&&query.pairingMode==='strict'&&n===k&&(n===5||n===7);
    }
    async function run(compiled,query,isCurrent,{onFirstPage,count=20}={}){
      const n=compiled.lengths[0],selected=new Set(query.dynasties);
      const base=await directory(manifest,n);
      if(!isCurrent())return null;
      const guide=guides[n]?.base===base?guides[n].chars:[];
      const rules=rulesFor(compiled,n),absent=globalExclusions(compiled);
      const accepted=manifest.dynastyLabels.map(d=>D.accepts(d,selected));
      function item(record){
        const [upper,lower,title,author,collection,...sourcesData]=record;
        check(compiled.matches(upper,lower));
        const sources=[];
        for(let i=0;i<sourcesData.length;i+=2){
          const poem=sourcesData[i],era=sourcesData[i+1];
          if(!accepted[era])continue;
          const label=manifest.dynastyLabels[era];
          sources.push(i===0?[title,author,label,collection,poem]:[null,null,label,null,poem]);
        }
        check(sources.length);
        return {upper,lower,sources};
      }
      // Filtering by dynasty can reorder results by an alternate source.
      const rank=onFirstPage&&!selected.size?choosePrefix(rules,guide):-1;
      const early=new Map();
      let active=true;
      async function preview(){
        const path=base+fast.prefix(rank)+'.bin';
        const records=json(await load(path,true));
        if(!active||!isCurrent())return;
        const [letter,total,last]=guide[rank];
        check(records.length===Math.min(fast.limit,total)&&records[records.length-1][0]===last);
        const matches=new Map();
        let prev=-1;
        for(const [id,...record] of records){
          check(Number.isInteger(id)&&id>prev&&(record[0]+record[1]).includes(letter));
          prev=id;
          if(compiled.matches(record[0],record[1]))matches.set(id,item(record));
        }
        for(const [id,row] of matches)early.set(id,row);
        if(early.size>=count)onFirstPage([...early.values()].slice(0,count));
      }
      const pending=rank>=0?preview().catch(()=>{}):null;
      try{
        const result=await filter({base,n,rules,absent,guide,accepted,ordered:selected.size>0,isCurrent});
        if(!result)return null;
        const {ids,length,pageSize,rows}=result;
        // Cached posting lists can beat a fresh prefix. Its last ID tells us
        // whether it will cover the page before we request ordinary blocks.
        if(pending&&length&&ids[Math.min(count,length)-1]<=guide[rank][2])await pending;
        if(!isCurrent())return null;
        let prefixIndex=0;
        for(const id of early.keys())check(prefixIndex<length&&ids[prefixIndex++]===id);
        async function page(start,count,current){
          const slice=ids.subarray(start,Math.min(start+count,length));
          const parts=new Set();
          for(const id of slice)if(!early.has(id))parts.add(Math.floor(id/pageSize));
          const blocks=new Map();
          await parallel([...parts],async part=>{
            const records=json(await load(base+'p'+part+'.bin'));
            check(records.length===Math.min(pageSize,rows-part*pageSize));
            blocks.set(part,records);
          },current);
          if(!current())return null;
          return Array.from(slice,id=>early.get(id)??item(blocks.get(Math.floor(id/pageSize))[id%pageSize]));
        }
        return {length,page};
      }catch(error){
        // Keep a usable first page even if the catalog or counting failed.
        if(isCurrent())await pending;
        throw error;
      }finally{active=false;}
    }
    async function filter({base,n,rules,absent,guide,accepted,ordered,isCurrent}){
      if(!catalogs.has(n))catalogs.set(n,parseCatalog(await load(base+'catalog.bin'),n));
      const {rows,pageSize,entries}=catalogs.get(n);
      if(!isCurrent())return null;
      const rejected=new Uint8Array(rows),requiredHits=new Uint8Array(rows);
      // At most 14 distinct required characters can fit. Exclusions use a
      // separate flag, so arbitrarily many gray letters cannot wrap a counter.
      let required=0;
      const paths=new Map();
      for(const [c,tests] of rules){
        const requiredChar=!tests.every(test=>test(0));
        if(requiredChar&&(!entries.has(c)||++required>2*n))return {length:0,ids:new Uint32Array(),pageSize,rows};
        if(!entries.has(c))continue;
        const {file,offset,len}=entries.get(c);
        const path=base+'c'+file+'.bin';
        if(!requiredChar&&absent.has(c)&&!cache.has(path)){
          const i=guide.findIndex(([letter])=>letter===c);
          if(i>=0&&i<fast.exclusions){
            paths.set(base+fast.exclusion(i)+'.bin',{excludeCount:guide[i][1]});
            continue;
          }
        }
        if(!paths.has(path))paths.set(path,[]);
        paths.get(path).push({offset,len,requiredChar,tests});
      }
      const order=ordered?load(base+'order.bin'):null;
      const filter=parallel([...paths],async ([path,groups])=>{
        const data=await load(path);
        if(!isCurrent())return;
        if(groups.excludeCount){
          check(excludedIds(data,rows,id=>{rejected[id]=1;})===groups.excludeCount);
          return;
        }
        for(const {offset,len,requiredChar,tests} of groups){
          check(offset+len<=data.length);
          positions(data.subarray(offset,offset+len),n,rows,(id,mask)=>{
            if(!tests.every(test=>test(mask)))rejected[id]=1;
            else if(requiredChar)requiredHits[id]++;
          });
        }
      },isCurrent);
      const [orderBytes]=await Promise.all([order,filter]);
      if(!isCurrent())return null;
      const ids=new Uint32Array(rows);
      let length=0;
      function collect(id){
        if(!rejected[id]&&requiredHits[id]===required){
          ids[length++]=id;
          rejected[id]=1;
        }
      }
      if(orderBytes){
        // Visit sources, not just each couplet's earliest dynasty. The first
        // selected source determines the couplet's order after filtering.
        sourcesInOrder(orderBytes,rows,accepted.length,(id,d)=>{if(accepted[d])collect(id);});
      }else{
        for(let id=0;id<rows;id++)collect(id);
      }
      return {length,ids,pageSize,rows};
    }
    return {supports,run};
  }
  const api={createLookup,directory,parseCatalog,positions,sourcesInOrder,excludedIds,fast};
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
  else root.PoetryLookup=api;
})(typeof globalThis!=='undefined'?globalThis:this);
