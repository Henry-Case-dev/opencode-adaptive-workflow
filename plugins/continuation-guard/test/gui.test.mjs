import {test} from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs/promises';import vm from 'node:vm';
class Node{constructor(tag){this.tag=tag;this.children=[];this.style={};this.textContent='';this.listeners={};this.scrollTop=0;}append(...n){this.children.push(...n)}replaceChildren(...n){this.children=n}addEventListener(k,v){const old=this.listeners[k];this.listeners[k]=old?(...a)=>{old(...a);v(...a)}:v}get text(){return [this.textContent,...this.children.map(n=>n.text)].join('\n')}}
const pause=ms=>new Promise(r=>setTimeout(r,ms));
// A deterministic clock verifies RPC cadence independently of elapsed wall time.
function clock(){let seq=0,now=0;const jobs=new Map();return {setTimeout(fn,ms){const id=++seq;jobs.set(id,{fn,at:now+ms});return id;},clearTimeout:id=>jobs.delete(id),async advance(ms){const end=now+ms;for(;;){const next=[...jobs.entries()].sort((a,b)=>a[1].at-b[1].at)[0];if(!next||next[1].at>end)break;now=next[1].at;jobs.delete(next[0]);next[1].fn();await pause(0);}now=end;},get count(){return jobs.size;},get now(){return now;}};}
const sample=(id='a',title='Исправление загрузки')=>({schema:1,sessionID:id,at:100000,backend:'sqlite',available:true,progress:{done:1,total:2},active:[],rows:[],focus:{title},recent:[],answer:{text:'Доставка исправлена'}});
const wrapSnapshot=(d,revision='r1')=>({dashboard:JSON.stringify(d),revision,at:d.at});
async function mountHarness(client,{session,visibility=true}={}){
 const source=await fs.readFile(new URL('../gui-experimental.cjs',import.meta.url),'utf8'),mod={exports:{}},registered={},effects=[],cleanups=[],observers=[],timers=clock();let current=session,shown=visibility,opened;
 const doc={visibilityState:'visible',createElement:t=>{const n=new Node(t);n.getClientRects=()=>shown?[{}]:[];return n;},addEventListener(){},removeEventListener(){}};
 const require=id=>id==='@opencode/plugin/gui'?{Plugin:{define:x=>x},Panel:'Panel',MenuItem:'MenuItem',Command:'Command'}:id==='@opencode/plugin/rpc'?{Rpc:{define:x=>x}}:id==='solid-js'?{createEffect:f=>{effects.push(f);f();},onCleanup:f=>cleanups.push(f)}:(()=>{throw Error(id)})();
 class Observer{constructor(fn){this.fn=fn;observers.push(this);}observe(){}disconnect(){this.closed=true;}}
 vm.runInNewContext(source,{module:mod,require,document:doc,IntersectionObserver:Observer,Date:class extends Date{static now(){return timers.now;}},setTimeout:timers.setTimeout,clearTimeout:timers.clearTimeout});
 mod.exports.default.setup({id:'workflow.continuation-guard',client,sessions:{current:()=>current},layout:{open:(...a)=>opened=a},add:(k,v)=>registered[k]=v});
 return {panel:registered.Panel,registered,timers,observers,render:()=>registered.Panel.render({get session(){return current;}}),switch(s){current=s;effects.forEach(f=>f());},show(v){shown=v;observers.filter(o=>!o.closed).forEach(o=>o.fn([{isIntersecting:v}]));},close(){cleanups.forEach(f=>f());},get opened(){return opened;}};
}
const mk=(client,id='a',directory='C:/Code/project')=>({id,directory,server:{id:'local',client}});

test('Native GUI: automatic visible conditional pull, no event subscription, hidden view makes no RPC, unchanged body is retained',async()=>{
 let calls=[],subscriptions=0,fail=false,rev='r1';const row={id:'A',title:'Исправление загрузки',priority:'P0',status:'BUILDING',statusText:'Разработка',closed:false,description:'Проверить отправку',result:'Исправлен обработчик',worker:{role:'Разработчик',state:'running',stateText:'Исполняется',startedAt:0}};
 const data={...sample(),active:[row],rows:[row],usage:{cacheRead:100},diagnostics:{executeCalls:3,executeSuccess:2,executeFailures:1}};
 const client={rpc:()=>({snapshot:async(args,options)=>{calls.push(args);assert.equal(options.location.directory,'C:/Code/project');if(fail)throw Error('rpc.not_found');if(args.known===rev)return {unchanged:true,revision:rev,at:200000};return wrapSnapshot(data,rev);},events:{on(){subscriptions++;throw Error('must not subscribe');}}})};
 const h=await mountHarness(client,{session:mk(client)});try{h.registered.MenuItem().run();assert.equal(h.opened[0],'workflow.continuation-guard:main');const node=h.render();await pause(0);assert.equal(calls.length,1);assert.equal(subscriptions,0);assert.match(node.text,/Исправление загрузки/);assert.match(node.text,/Доставка исправлена/);assert.match(node.text,/Исправлен обработчик/);
 const body=node.children[1],stable=body.children[0];await h.timers.advance(5000);assert.equal(calls.length,2);assert.equal(calls[1].known,'r1');assert.equal(body.children[0],stable);assert.match(node.text,/Проверено/);
 h.show(false);await h.timers.advance(60000);assert.equal(calls.length,2);assert.equal(h.timers.count,0);h.show(true);await pause(0);assert.equal(calls.length,3);assert.equal(body.children[0],stable);
 // Technical detail expansion requests the detailed projection on the next pull.
 const descendants=n=>[n,...n.children.flatMap(descendants)];const detail=descendants(node).find(n=>n.tag==='details'&&n.children[0]?.textContent==='Техническая информация');detail.open=true;detail.listeners.toggle();rev='r2';await h.timers.advance(5000);assert.equal(calls.at(-1).detailed,true);assert.match(node.text,/Cache read: 100/);
 fail=true;await h.timers.advance(5000);assert.match(node.text,/rpc.not_found/);assert.match(node.text,/Исправление загрузки/);const count=calls.length;h.close();await h.timers.advance(60000);assert.equal(calls.length,count);assert.ok(h.observers.every(o=>o.closed));}finally{h.close();}
});

test('Native GUI opened while hidden waits without creating RPC',async()=>{let calls=0;const client={rpc:()=>({snapshot:async()=>{calls++;return wrapSnapshot(sample());}})};const h=await mountHarness(client,{session:mk(client),visibility:false});try{const node=h.render();await h.timers.advance(60000);assert.equal(calls,0);h.show(true);await pause(0);assert.equal(calls,1);assert.match(node.text,/Исправление загрузки/);}finally{h.close();}});

test('v7.3 queue opens readable details before raw legacy source, preserves full authored description',async()=>{
 const source=await fs.readFile(new URL('../gui-experimental.cjs',import.meta.url),'utf8'),mod={exports:{}};
 const require=id=>id==='@opencode/plugin/gui'?{Plugin:{define:x=>x}}:id==='@opencode/plugin/rpc'?{Rpc:{define:x=>x}}:id==='solid-js'?{}:(()=>{throw Error(id)})();
 vm.runInNewContext(source+'\nmodule.exports.rowCard=rowCard;', {module:mod,require,document:{createElement:t=>new Node(t)}});
 const sourceText='Карта PM f21644b4: 261 обязательная строка (UR-01..UR-30). ARCHITECT_REQUIRED до Builder; контракт 4359b966. '+ 'Технический текст '.repeat(40);
 const row={id:'UNIFIED-REPLY',title:'Единый ответ: маршруты, время и расписание',description:sourceText,result:'candidate 5e4460e, RED 2',priority:'P0',status:'READY',statusText:'Готово к назначению',outsideFocus:true};
 const state={open:new Map(),rowsById:new Map()};const d={at:100000};const card=mod.exports.rowCard(row,d,state);
 const descendants=n=>[n,...n.children.flatMap(descendants)];const find=(n,label)=>descendants(n).find(x=>x.tag==='details'&&x.children[0]?.textContent===label);
 assert.doesNotMatch(card.text,/f21644b4|candidate 5e4460e/);
 const details=find(card,'Подробности поручения');details.open=true;details.listeners.toggle();assert.match(card.text,/Зачем это нужно/);assert.match(card.text,/К поручению вернутся после текущего направления/);assert.doesNotMatch(card.text,/f21644b4|candidate 5e4460e/);
 const raw=find(details,'Технические данные и исходное описание');raw.open=true;raw.listeners.toggle();assert.ok(card.text.includes(sourceText));assert.match(card.text,/candidate 5e4460e/);
 const goal='Пользователь сможет получать понятные ответы о времени. '+ 'Дополнительная информация о назначении функции. '.repeat(8);
 const authored=mod.exports.rowCard({...row,displayGoal:goal,displayResult:'Ответы проверены локально; обновление ещё не установлено.'},d,{open:new Map(),rowsById:new Map()});
 const detail=find(authored,'Подробности поручения');detail.open=true;detail.listeners.toggle();assert.ok(authored.text.includes(goal.trim()));assert.match(authored.text,/обновление ещё не установлено/);assert.doesNotMatch(authored.text,/f21644b4/);
 const done=mod.exports.rowCard({...row,closed:true,status:'DONE',statusText:'Закрыто',description:'Цель — улучшить ответы.',result:''},d,{open:new Map(),rowsById:new Map()},{mode:'recent'});assert.match(done.text,/Понятный итог пока не записан/);assert.doesNotMatch(done.text,/Цель — улучшить ответы/);
});

test('GUI pinned tab and routes: stale response cannot cross projects; prior snapshots retained during transient route loss',async()=>{
 const requests=[];const client={rpc:()=>({snapshot:({sessionID})=>new Promise(resolve=>requests.push({sessionID,resolve}))})};const h=await mountHarness(client,{session:mk(client,'a')});try{
 const tab=h.panel.list({open:[]})[0];assert.equal(tab.pinned,true);assert.equal(tab.closable,false);
 const node=h.render();requests[0].resolve(wrapSnapshot(sample('a','Первый проект')));await pause(0);assert.match(node.text,/Первый проект/);
 h.switch(undefined);assert.match(node.text,/Первый проект/);assert.equal(requests.length,1);
 h.switch(mk(client,'a'));assert.equal(requests.length,2);h.switch(mk(client,'b','C:/Code/other'));assert.doesNotMatch(node.text,/Первый проект/);
 requests[1].resolve(wrapSnapshot(sample('a','Опоздавший снимок')));await pause(0);await h.timers.advance(0);assert.equal(requests[2].sessionID,'b');assert.doesNotMatch(node.text,/Опоздавший снимок/);
 requests[2].resolve(wrapSnapshot(sample('b','Второй проект')));await pause(0);assert.match(node.text,/Второй проект/);h.switch(mk(client,'a'));assert.match(node.text,/Первый проект/);assert.doesNotMatch(node.text,/Второй проект/);
 requests[3].resolve(wrapSnapshot(sample('a','Обновлённый проект'),'r2'));await pause(0);assert.match(node.text,/Обновлённый проект/);
 }finally{h.close();}
});

test('GUI hotfix: malformed, unavailable and render-failing snapshots retain last valid body; recovery succeeds',async()=>{
 const source=await fs.readFile(new URL('../gui-experimental.cjs',import.meta.url),'utf8'),mod={exports:{}},registered={},cleanups=[];let value;
 const base={schema:1,sessionID:'a',at:100000,available:true,progress:{done:1,total:2},active:[],rows:[],focus:{title:'Сохранённая задача'},recent:[]};
 const client={rpc:()=>({snapshot:async()=>value,events:{on:()=>()=>{}}})};const session={id:'a',directory:'C:/project',server:{id:'local',client}};
 const require=id=>id==='@opencode/plugin/gui'?{Plugin:{define:x=>x},Panel:'Panel',MenuItem:'MenuItem',Command:'Command'}:id==='@opencode/plugin/rpc'?{Rpc:{define:x=>x}}:id==='solid-js'?{createEffect:f=>f(),onCleanup:f=>cleanups.push(f)}:(()=>{throw Error(id)})();
 vm.runInNewContext(source,{module:mod,require,document:{createElement:t=>new Node(t)},setTimeout,clearTimeout});mod.exports.default.setup({id:'workflow.continuation-guard',client,sessions:{current:()=>session},layout:{open:()=>{}},add:(k,v)=>registered[k]=v});
 value={dashboard:JSON.stringify(base)};const node=registered.Panel.render({session});await pause(0);const body=node.children[1],stable=body.children[0],refresh=node.children[0].children[0];
 for(const invalid of [{dashboard:'not JSON'},{dashboard:JSON.stringify({...base,sessionID:'wrong'})},{dashboard:JSON.stringify({...base,available:false})},{dashboard:JSON.stringify({...base,active:[null]})}]){value=invalid;refresh.listeners.click();await pause(0);assert.equal(body.children[0],stable);assert.match(node.text,/Сохранённая задача/);assert.match(node.text,/показан прошлый снимок/);}
 value={dashboard:JSON.stringify({...base,focus:{title:'Новая задача'}})};refresh.listeners.click();await pause(0);assert.notEqual(body.children[0],stable);assert.match(node.text,/Новая задача/);assert.doesNotMatch(node.text,/показан прошлый снимок/);cleanups.forEach(f=>f());
});

test('GUI child route is canonical; simultaneous panels coalesce; automatic pull backs off after failure',async()=>{
 const requests=[];const root='C:/Code/project',worktree='C:/worktrees/child';let fail=false;
 const client={rpc:()=>({snapshot:async(args,options)=>{requests.push([args.sessionID,options.location.directory]);if(args.sessionID==='child')return {text:'',usage:'',route:JSON.stringify({sessionID:'root',directory:root})};if(fail)throw Error('Transport: network error');return wrapSnapshot(sample('root','Общий проект'));}})};
 const h=await mountHarness(client,{session:mk(client,'root',root)});try{const a=h.render(),b=h.render();await pause(0);assert.equal(requests.length,1);assert.match(a.text,/Общий проект/);assert.match(b.text,/Общий проект/);
 h.switch(mk(client,'child',worktree));await pause(0);assert.deepEqual(requests,[['root',root],['child',worktree],['root',root]]);assert.match(a.text,/Общий проект/);assert.match(b.text,/Общий проект/);
 fail=true;const before=requests.length;await h.timers.advance(5000);assert.equal(requests.length,before+1);assert.match(b.text,/показан прошлый снимок/);assert.match(b.text,/Общий проект/);await h.timers.advance(5000);assert.equal(requests.length,before+2);await h.timers.advance(9999);assert.equal(requests.length,before+2);h.show(false);await h.timers.advance(60000);assert.equal(requests.length,before+2);
 }finally{h.close();}
});

test('v7.7 GUI distinguishes unbound, interrupted, pending acceptance and historic closure',async()=>{
 const source=await fs.readFile(new URL('../gui-experimental.cjs',import.meta.url),'utf8'),mod={exports:{}};
 const require=id=>id==='@opencode/plugin/gui'?{Plugin:{define:x=>x}}:id==='@opencode/plugin/rpc'?{Rpc:{define:x=>x}}:id==='solid-js'?{}:(()=>{throw Error(id)})();
 vm.runInNewContext(source+'\nmodule.exports.taskStatus=taskStatus;', {module:mod,require,document:{createElement:t=>new Node(t)}});
 assert.match(mod.exports.taskStatus({worker:{state:'unbound'}}),/без привязанной/);
 assert.match(mod.exports.taskStatus({worker:{state:'interrupted'}}),/прервано/);
 assert.match(mod.exports.taskStatus({acceptance:'pending'}),/приёмка не подтверждена/);
 assert.match(mod.exports.taskStatus({acceptance:'recorded',external:true}),/неблокирующее наблюдение/);
 assert.match(mod.exports.taskStatus({acceptance:'historical-unverified',closed:true,statusText:'Закрыто ранее; приёмка отдельно не записана'}),/ранее/);
});
