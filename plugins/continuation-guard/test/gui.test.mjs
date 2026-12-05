import {test} from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs/promises';import vm from 'node:vm';
class Node{constructor(tag){this.tag=tag;this.children=[];this.style={};this.textContent='';this.listeners={};this.scrollTop=0;}append(...n){this.children.push(...n)}replaceChildren(...n){this.children=n}addEventListener(k,v){const old=this.listeners[k];this.listeners[k]=old?(...a)=>{old(...a);v(...a)}:v}get text(){return [this.textContent,...this.children.map(n=>n.text)].join('\n')}}
const pause=ms=>new Promise(r=>setTimeout(r,ms));
test('Native GUI: structured state, directory routing, event coalescing, stale snapshot, cleanup',async()=>{
const source=await fs.readFile(new URL('../gui-experimental.cjs',import.meta.url),'utf8'),mod={exports:{}},registered={},cleanups=[];let calls=0,unsub=0,handler,opened,fail=false;
const row={id:'A',title:'Исправление загрузки',priority:'P0',status:'BUILDING',statusText:'Разработка',closed:false,description:'Проверить отправку',result:'Исправлен обработчик',worker:{role:'Разработчик',state:'running',stateText:'Исполняется',startedAt:0}};
const d={schema:1,sessionID:'ses_a',at:100000,backend:'sqlite',available:true,progress:{done:1,total:2},active:[row],rows:[row],answer:{text:'Доставка исправлена'},recent:[],recentResults:['Исправлена загрузка'],production:['2.58.313'],usage:{cacheRead:100},diagnostics:{executeCalls:3,executeSuccess:2,executeFailures:1},revision:'abc'};
const client={rpc:()=>({snapshot:async({sessionID},options)=>{assert.equal(sessionID,'ses_a');assert.equal(options?.location?.directory,'C:/Code/project');calls++;if(fail)throw Error('rpc.not_found');return {text:'legacy',usage:'cache read 100',dashboard:JSON.stringify(d)}},events:{on:(name,fn)=>{handler=fn;return()=>{unsub++}}}})};
const require=id=>{if(id==='@opencode/plugin/gui')return {Plugin:{define:x=>x},Panel:'Panel',MenuItem:'MenuItem',Command:'Command'};if(id==='@opencode/plugin/rpc')return {Rpc:{define:x=>x}};if(id==='solid-js')return {createEffect:f=>f(),onCleanup:f=>cleanups.push(f)};throw Error(id)};
vm.runInNewContext(source,{module:mod,require,document:{createElement:t=>new Node(t)},setTimeout,clearTimeout});const session={id:'ses_a',directory:'C:/Code/project',server:{id:'local',client}};mod.exports.default.setup({id:'workflow.continuation-guard',client,sessions:{current:()=>session},layout:{open:(...a)=>opened=a},add:(k,v)=>registered[k]=v});assert.ok(registered.Panel);registered.MenuItem().run();assert.equal(opened[0],'workflow.continuation-guard:main');const node=registered.Panel.render({session});await pause(0);assert.match(node.text,/Исправление загрузки/);assert.match(node.text,/Доставка исправлена/);assert.match(node.text,/Исправлен обработчик/);const descendants=n=>[n,...n.children.flatMap(descendants)];assert.doesNotMatch(node.text,/Cache read: 100/);const diagnostic=descendants(node).find(n=>n.tag==='details'&&n.children[0]?.textContent==='Техническая информация');diagnostic.open=true;diagnostic.listeners.toggle();assert.match(node.text,/Cache read: 100/);const bar=descendants(node).find(n=>n.tag==='progress');assert.equal(bar.value,1);assert.equal(bar.max,2);assert.equal(descendants(node).filter(n=>n.tag==='table').length,0);handler({location:{directory:'C:/Code/other'}});await pause(450);assert.equal(calls,1);for(let i=0;i<30;i++)handler({location:{directory:'c:\\code\\project'}});await pause(450);assert.equal(calls,2);fail=true;handler({location:{directory:'C:/Code/project'}});await pause(450);assert.equal(calls,3);assert.match(node.text,/rpc.not_found/);assert.match(node.text,/Исправление загрузки/);cleanups.forEach(f=>f());assert.equal(unsub,1);handler({location:{directory:'C:/Code/project'}});await pause(450);assert.equal(calls,3);});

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

test('GUI hotfix: pinned tab is independent of per-session open state; snapshots never cross routes',async()=>{
 const source=await fs.readFile(new URL('../gui-experimental.cjs',import.meta.url),'utf8'),mod={exports:{}},registered={},effects=[],cleanups=[];
 const requests=[];let session,handler,unsub=0;
 const client={rpc:()=>({snapshot:({sessionID})=>new Promise((resolve,reject)=>requests.push({sessionID,resolve,reject})),events:{on:(name,fn)=>{handler=fn;return()=>{unsub++}}}})};
 const mkSession=(id,directory='C:/Code/project')=>({id,directory,server:{id:'local',client}});
 const snapshot=(id,title='Первый проект')=>({dashboard:JSON.stringify({schema:1,sessionID:id,at:100000,available:true,progress:{done:1,total:2},active:[],rows:[],focus:{title},recent:[]})});
 const require=id=>id==='@opencode/plugin/gui'?{Plugin:{define:x=>x},Panel:'Panel',MenuItem:'MenuItem',Command:'Command'}:id==='@opencode/plugin/rpc'?{Rpc:{define:x=>x}}:id==='solid-js'?{createEffect:f=>{effects.push(f);f()},onCleanup:f=>cleanups.push(f)}:(()=>{throw Error(id)})();
 vm.runInNewContext(source,{module:mod,require,document:{createElement:t=>new Node(t)},setTimeout,clearTimeout});
 session=mkSession('a');mod.exports.default.setup({id:'workflow.continuation-guard',client,sessions:{current:()=>session},layout:{open:()=>{}},add:(k,v)=>registered[k]=v});
 const panel=registered.Panel;const tab=panel.list({open:[]})[0];assert.equal(tab.pinned,true);assert.equal(tab.closable,false);assert.equal(panel.list({open:['main']})[0],tab);
 const node=panel.render({get session(){return session}});requests[0].resolve(snapshot('a'));await pause(0);assert.match(node.text,/Первый проект/);
 // Transient route removal does not destroy a valid snapshot or start a request.
 session=undefined;effects[0]();assert.match(node.text,/Первый проект/);assert.match(node.text,/Переключение сессии/);assert.equal(requests.length,1);
 session=mkSession('a');effects[0]();assert.match(node.text,/Первый проект/);assert.equal(requests.length,2);
 // A late response from A cannot appear in B; B has no cached data yet.
 session=mkSession('b','C:/Code/other');effects[0]();assert.doesNotMatch(node.text,/Первый проект/);requests[1].resolve(snapshot('a','Опоздавший снимок'));await pause(450);assert.equal(requests[2].sessionID,'b');assert.doesNotMatch(node.text,/Опоздавший снимок/);
 requests[2].resolve(snapshot('b','Второй проект'));await pause(0);assert.match(node.text,/Второй проект/);
 session=mkSession('a');effects[0]();assert.match(node.text,/Первый проект/);assert.doesNotMatch(node.text,/Второй проект/);
 requests[3].resolve(snapshot('a','Обновлённый проект'));await pause(0);assert.match(node.text,/Обновлённый проект/);
 cleanups.forEach(f=>f());assert.ok(unsub>=3);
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
