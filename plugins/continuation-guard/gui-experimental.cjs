/* Native OpenCode Desktop panel. Responsive DOM, no model, no external dependencies. */
const {Plugin,Panel,MenuItem,Command}=require('@opencode/plugin/gui');
const {Rpc}=require('@opencode/plugin/rpc');
const {createEffect,onCleanup}=require('solid-js');
const Dashboard=Rpc.define({id:'workflow.continuation-guard.dashboard',methods:{snapshot:{input:{type:'object',properties:{sessionID:{type:'string'}},required:['sessionID'],additionalProperties:false},output:{type:'object',properties:{text:{type:'string'},usage:{type:'string'},dashboard:{type:'string'}},required:['text','usage'],additionalProperties:false}}},events:{changed:{schema:{type:'object',additionalProperties:false}}}});
const border='1px solid rgba(128,128,128,.25)',muted='opacity:.72;font-size:12px;line-height:1.45';
function el(tag,text,css=''){const n=document.createElement(tag);if(text!=null)n.textContent=String(text);n.style.cssText='box-sizing:border-box;min-width:0;'+css;return n;}
const wrap='white-space:pre-wrap;overflow-wrap:anywhere;word-break:normal;line-height:1.48';
const block=(tag,text)=>el(tag,text,wrap+';margin:4px 0');
const small=text=>el('div',text,muted+';overflow-wrap:anywhere');
function title(text){return el('h3',text,'font-size:13px;font-weight:650;margin:0 0 7px;line-height:1.4');}
function section(text){const n=el('section',null,'border-top:'+border+';padding:13px 0 3px');n.append(title(text));return n;}
function chip(text,tone='neutral'){const colors={good:'rgba(62,157,101,.15)',warn:'rgba(215,160,52,.16)',bad:'rgba(210,77,77,.14)',neutral:'rgba(128,128,128,.13)'};return el('span',text,'display:inline-block;padding:3px 6px;border-radius:4px;background:'+colors[tone]+';font-size:11px;line-height:1.3;max-width:100%;overflow-wrap:anywhere');}
function chips(...children){const n=el('div',null,'display:flex;align-items:center;flex-wrap:wrap;gap:5px;margin:5px 0');n.append(...children);return n;}
function metric(label,v){const n=el('div',null,'padding:8px 0');if(v&&Number.isFinite(v.done)&&Number.isFinite(v.total)&&v.total>0){const pct=100*v.done/v.total;n.append(small(label),el('div',`${v.done} / ${v.total} · ${pct.toFixed(1)}%`,'font-weight:650;font-size:15px;margin:4px 0'));const bar=el('progress',null,'display:block;width:100%;height:7px;accent-color:#54a970');bar.value=v.done;bar.max=v.total;n.append(bar);}else n.append(small(label),block('div','Нет подтверждённого подсчёта'));return n;}
function date(t){if(!Number.isFinite(t))return '';return new Date(t).toLocaleString('ru-RU',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'});}
function duration(t,now){if(!Number.isFinite(t)||!Number.isFinite(now)||t>now)return '';const m=Math.floor((now-t)/60000);return m<60?`${m} мин`:`${Math.floor(m/60)} ч ${m%60} мин`;}
function listText(parent,values,empty){const vals=Array.isArray(values)?values.filter(v=>typeof v==='string'&&v.trim()):[];if(!vals.length){if(empty)parent.append(small(empty));return;}if(vals.length===1){parent.append(block('p',vals[0]));return;}for(const v of vals){const n=el('div',null,'display:grid;grid-template-columns:9px minmax(0,1fr);gap:4px;margin:5px 0');n.append(el('span','•'),block('div',v));parent.append(n);}}
function details(label,key,state,initial=false){const n=el('details',null,'margin:7px 0;max-width:100%');n.open=state.open.has(key)?state.open.get(key):initial;n.append(el('summary',label,'cursor:pointer;line-height:1.5;font-weight:550;overflow-wrap:anywhere'));n.addEventListener('toggle',()=>{if(n.isConnected!==false)state.open.set(key,n.open);});return n;}
// A display projection is not a translator: show authored Russian paraphrases or
// intelligible existing text; retain originals, never manufacture a result.
function plain(v){return typeof v==='string'?v.replace(/\*\*([^*]+)\*\*/g,'$1').replace(/`([^`]+)`/g,'$1').replace(/^\s*#{1,6}\s+/gm,'').trim():'';}
function russian(v){const t=plain(v);const ru=t.match(/[А-Яа-яЁё]+/g)?.length??0;const latin=t.match(/[A-Za-z]+/g)?.length??0;return ru>0&&ru>=latin&&t;}
function brief(v,n=230){const t=plain(v);if(t.length<=n)return t;const i=t.lastIndexOf(' ',n);return t.slice(0,i>n*.65?i:n)+'…';}
function lazyDetails(label,key,state,build,initial=false){const n=details(label,key,state,initial);let built=false;function fill(){if(n.open&&!built){built=true;build(n);}}n.addEventListener('toggle',fill);fill();return n;}
function originals(parent,label,key,state,values){const rows=values.filter(([,v])=>typeof v==='string'&&v.trim());if(!rows.length)return;parent.append(lazyDetails(label,key,state,n=>{for(const [k,v] of rows)n.append(small(k),block('div',v));}));}
function humanList(parent,values,state,key,{limit=3,empty=''}={}){const vals=(values??[]).filter(v=>typeof v==='string'&&v.trim());const readable=vals.filter(v=>humanText(v,{legacy:true}));for(const v of readable.slice(0,limit))parent.append(block('p',brief(v,260)));if(!readable.length&&empty)parent.append(small(empty));if(vals.some(v=>!humanText(v,{legacy:true})||plain(v).length>260)||readable.length>limit)originals(parent,'Подробности из журнала',key,state,vals.map(v=>['Запись',v]));}
function statusTone(r){return r.reconcile||r.blocker||r.blockedBy?.length||/FAILED|BLOCKED|NEEDS_FIXES/.test(r.status)?'warn':r.closed&&!r.external?'good':'neutral';}
// Legacy text is not necessarily a user-facing explanation just because it is Russian.
// Only use a short, clean original as a fallback; never guess from technical fragments.
function humanText(v,{legacy=false}={}){const t=russian(v);if(!t)return '';if(legacy&&(t.length>400||t.split('\n').length>4||/(?:\b[0-9a-f]{7,40}\b|\b[A-Z][A-Z0-9]+(?:[-_][A-Z0-9]+){1,}\b|\b(?:commit|candidate|worktree|source.ref|review.ref|postdeploy|preprod|workflow\.db|merge|stems_shared|RED|GREEN|ARCHITECT_REQUIRED)\b|(?:plans|services|tests|web)\/|§)/i.test(t)))return '';return t;}
function rowTitle(r){return russian(r.title)||russian(r.originalTitle)||'Поручение без русского названия';}
function taskExplanation(r){const goal=humanText(r.displayGoal)||humanText(r.description,{legacy:true});const result=humanText(r.displayResult)||humanText(r.result,{legacy:true});return {goal,result};}
function taskNext(r){if(r.reconcile)return 'Нужно сверить, действительно ли изменение доставлено.';if(r.external)return 'Осталось подтвердить результат в реальных условиях.';if(r.optional)return 'Основная работа завершена; осталось наблюдение.';if(r.closed)return 'Поручение закрыто по реестру.';if(r.blockedBy?.length||r.blocker||/BLOCKED|WAITING|FAILED/.test(r.status))return 'Сначала необходимо устранить препятствие.';if(r.worker)return taskStatus(r)+'.';if(r.outsideFocus)return 'К поручению вернутся после текущего направления.';if(r.status==='READY_TO_SHIP')return 'Следующий шаг — доставка готового изменения.';if(r.status==='REVIEW')return 'Следующий шаг — независимая проверка.';if(r.status==='NEEDS_FIXES')return 'Нужно исправить замечания проверяющего.';if(r.ready)return 'Можно назначить исполнителя.';return taskStatus(r)+'.';}
function readableField(n,label,value){if(!value)return;n.append(small(label),block('div',value));}
function taskStatus(r){if(r.reconcile)return 'Нужно подтвердить доставку';if(r.external)return 'Доставка записана, проверка ещё не подтверждена';if(r.optional)return 'Наблюдение после выполнения';if(r.worker){const w=r.worker;if(w.state==='running')return w.role==='Проверяющий'?'Проверяется':w.role==='Выпуск'?'Выпускается':'Выполняется';if(['succeeded','terminal-unreconciled','quiescent'].includes(w.state))return 'Исполнитель завершил ход; результат ещё не принят';if(['failed','interrupted'].includes(w.state))return 'Исполнение прервано или завершилось ошибкой';if(w.state==='permission-wait')return 'Исполнитель ждёт разрешения';if(w.state==='silence-unverified')return 'Нет свежих событий; состояние не подтверждено';return 'Исполнитель назначен; ход не подтверждён';}if(r.outsideFocus&&!r.closed)return 'Запланировано после текущего направления';if(r.ready)return 'Готово к следующему шагу';return r.statusText??'Состояние не указано';}
function rowCard(r,d,state,{expanded=false,mode='queue'}={}){
 const n=el('article',null,'border:'+border+';border-radius:8px;padding:10px 11px;margin:7px 0;max-width:100%;overflow:hidden');
 const t=rowTitle(r),{goal,result}=taskExplanation(r),key=`task:${r.id}:${mode}`;
 n.append(el('div',brief(t,160),wrap+';font-size:13px;font-weight:650'));
 const tags=[chip(taskStatus(r),statusTone(r))];if(r.priority==='P0')tags.push(chip('Срочно'));else if(r.priority&&r.priority!=='—')tags.push(chip(r.priority));n.append(chips(...tags));
 if(r.worker){const w=r.worker,age=duration(w.startedAt,d.at);n.append(small(`${w.role}${age?' · назначен '+age+' назад':''}`));}
 else if(mode==='active')n.append(small('Работа указана в реестре, исполнитель не подтверждён.'));
 const recent=mode.startsWith('recent');
 if(!recent&&goal&&plain(goal)!==t)n.append(block('div',brief(goal,expanded?260:180)));
 if(result){n.append(small('Что получилось'),block('div',brief(result,expanded?300:180)));}
 else if(recent)n.append(small('Понятный итог пока не записан.'));
 else if(!goal)n.append(small('Дополнительное пояснение пока не записано.'));
 const reason=humanText(r.blocker,{legacy:true}),next=humanText(r.blockerNext,{legacy:true});
 const dependencies=(r.blockedBy??[]).map(id=>state.rowsById?.has(id)?rowTitle(state.rowsById.get(id)):'Другое поручение (название недоступно)');
 if(r.blocker)n.append(block('div',reason?'Что мешает: '+brief(reason,220):'Есть препятствие; точная причина в технических данных.'));
 if(dependencies.length)n.append(small('Нужно дождаться: '+brief(dependencies.join('; '),220)));
 if(next)n.append(block('div','Что дальше: '+brief(next,220)));
 if(recent&&r.completedAt)n.append(small('Запись завершения: '+date(r.completedAt)));
 n.append(lazyDetails('Подробности поручения',key,state,detail=>{
   if(t.length>160)readableField(detail,'Название',t);
   readableField(detail,'Зачем это нужно',goal|| (t!=='Поручение без русского названия'?t:'Пока нет понятного названия или цели.'));
   readableField(detail,'Что уже сделано',result||(r.closed?'Поручение закрыто по реестру; подробный понятный итог не записан.':'Понятный результат ещё не записан.'));
   readableField(detail,'Текущее состояние',taskStatus(r));
   readableField(detail,'Что дальше',next||taskNext(r));
   if(r.blocker)readableField(detail,'Что мешает',reason||'Причина записана техническим языком.');
   if(dependencies.length){detail.append(small('От каких поручений зависит'));listText(detail,dependencies,'');}
   const id=[Number.isFinite(r.position)?`№ ${r.position}`:null,r.prefix&&r.prefix!==r.id?r.prefix:null,r.id].filter(Boolean).join(' · ');
   originals(detail,'Технические данные и исходное описание',key+':raw',state,[['Идентификатор',id],['Приоритет',r.priority],['Название',r.title],['Исходное название',r.originalTitle!==r.title?r.originalTitle:''],['Пояснение',r.displayGoal],['Исходное описание',r.description],['Понятный результат',r.displayResult],['Исходный результат',r.result],['Причина препятствия',r.blocker],['Следующее действие',r.blockerNext],['Зависимости',r.blockedBy?.join(', ')],['Состояние исполнителя',r.worker?`${r.worker.stateText??''} · ${r.worker.id??''}`:'']]);
 }));return n;
}
function pagedCards(parent,rows,d,state,mode,key,{size=12,expanded=false}={}){const wrap=el('div');parent.append(wrap);let count=Math.min(rows.length,state.pages?.get(key)??size);function draw(){wrap.replaceChildren();for(const r of rows.slice(0,count))wrap.append(rowCard(r,d,state,{expanded,mode}));if(count<rows.length){const b=el('button',`Показать ещё (${rows.length-count})`,'width:100%;border:'+border+';padding:7px;border-radius:6px;cursor:pointer;font:inherit');b.type='button';b.addEventListener('click',()=>{count=Math.min(rows.length,count+size);state.pages?.set(key,count);draw();});wrap.append(b);}}draw();}
function renderLegacy(target,text){target.replaceChildren();let table=null,heads=null;for(const line of String(text??'').split('\n')){
 if(!line.trim()){table=null;heads=null;continue;}
 if(line.startsWith('|')){if(/^\|[ :|\-]+\|$/.test(line))continue;const values=line.slice(1,-1).split(/(?<!\\)\|/).map(x=>x.trim().replaceAll('\\|','|').replaceAll('**',''));if(!table){table=el('div');heads=values;target.append(table);continue;}const item=el('div',null,'border:'+border+';padding:8px;margin:5px 0;border-radius:6px');values.forEach((v,i)=>item.append(small(heads[i]??''),block('div',v)));table.append(item);continue;}
 table=null;heads=null;const m=line.match(/(\d+)\/(\d+) \(([\d.]+)%\) \[[#-]+\]/);if(m){target.append(metric(line.split(':')[0],{done:Number(m[1]),total:Number(m[2])}));continue;}target.append(block('p',line.replaceAll('**','')));
 }}
function renderDashboard(target,d,state){
 target.replaceChildren();state.rowsById=new Map([...d.rows,...d.active,...(d.recent??[])].map(r=>[r.id,r]));state.latest=d;
 const top=el('div',null,'padding:5px 0 10px');
 top.append(el('h2','Ход разработки','font-size:18px;font-weight:650;margin:0 0 5px'),small(d.available?'Состояние по списку поручений':'Данные недоступны'));
 if(d.available){top.append(metric('Выполнено поручений',d.progress));if(!d.registrationComplete)top.append(small('Подсчёт только по доступным зарегистрированным поручениям.'));}else top.append(block('p','Список поручений недоступен. Прогресс не подтверждён.'));
 if(d.focus){top.append(small('Главное направление сейчас'),block('div',rowTitle(d.focus)));if(d.focus.reason)originals(top,'Почему выбран этот приоритет','focus',state,[['Причина',d.focus.reason],['ID',d.focus.id]]);}
 const assigned=d.active.filter(r=>r.worker),running=assigned.filter(r=>r.worker.state==='running').length,open=d.progress?d.progress.total-d.progress.done:null;
 top.append(chips(chip(`Назначено: ${assigned.length}`),chip(`Видна работа: ${running}`),chip(`Осталось: ${open??'н/д'}`)));if(assigned.length>running)top.append(small(`У ${assigned.length-running} назначений нет подтверждения текущей работы.`));target.append(top);
 const human=d.human?.length===1&&d.human[0].toLowerCase()==='none'?null:d.human;
 if(human?.length){const attention=section('Нужно ваше участие');humanList(attention,human,state,'human',{empty:'Требуется уточнение; исходная запись в подробностях.'});target.append(attention);}
 const current=section('Что делают сейчас');
 const active=[...d.active].sort((a,b)=>Number(b.worker?.state==='running')-Number(a.worker?.state==='running')||Number(!!b.worker)-Number(!!a.worker));
 if(d.current?.some(v=>humanText(v,{legacy:true})))humanList(current,d.current,state,'current-preview',{limit:1});
 if(active.length){for(const r of active.slice(0,2))current.append(rowCard(r,d,state,{expanded:true,mode:'active'}));if(active.length>2)current.append(lazyDetails(`Другие текущие поручения (${active.length-2})`,'active-rest',state,n=>pagedCards(n,active.slice(2),d,state,'active','active-pages',{expanded:true})));}
 else humanList(current,d.task,state,'current-task',{empty:'В реестре нет подтверждённых активных назначений.'});
 if(d.lanes?.length||d.current?.some(v=>!humanText(v,{legacy:true})))current.append(lazyDetails('Общий план текущих работ','current-notes',state,n=>humanList(n,[...(d.current??[]).filter(v=>!humanText(v,{legacy:true})),...(d.lanes??[])],state,'current-original',{empty:'Пока есть только техническая запись.'})));
 if(d.orphans?.length)current.append(lazyDetails(`Другие наблюдаемые исполнители (${d.orphans.length})`,'orphans',state,n=>{for(const a of d.orphans)n.append(block('div',`${a.role??'Агент'} — ${a.stateText}`),small(a.id));}));target.append(current);
 const done=section('Что уже получилось');const recent=d.recent??[];const checkpoint=d.recentResults?.length?d.recentResults:d.lastCompleted;
 if(recent.length){for(const r of recent.slice(0,2))done.append(rowCard(r,d,state,{expanded:true,mode:'recent-preview'}));}
 else humanList(done,checkpoint,state,'recent-preview',{limit:3,empty:'Новые результаты пока не записаны.'});
 if(recent.length&&checkpoint?.length)done.append(lazyDetails('Последняя сводка результатов','checkpoint-results',state,n=>humanList(n,checkpoint,state,'checkpoint-results-raw',{limit:6,empty:'Пока есть только технические записи.'})));
 if(recent.length)done.append(lazyDetails(`Завершённые поручения (${recent.length})`,'recent',state,n=>pagedCards(n,recent,d,state,'recent','recent-pages',{expanded:true})));target.append(done);
 const release=section('Что установлено на сервере');
 const version=(d.production??[]).map(v=>String(v).match(/^\s*(?:(?:версия|production|prod)\s*[:=]?\s*)?(v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?)(?=\s|$|[;,])/i)?.[1]).find(Boolean);
 if(version)release.append(el('div',version,'font-size:16px;font-weight:650;margin:3px 0'),small('Последняя записанная версия, не новая проверка сервера.'));
 else humanList(release,d.production,state,'production-preview',{limit:1,empty:'Версия пока не подтверждена в записи.'});
 if((d.production?.length??0)+(d.deployment?.length??0)>0)originals(release,'Подробности выпуска','production-raw',state,[...(d.production??[]).map(v=>['Сервер',v]),...(d.deployment??[]).map(v=>['Доставка',v])]);target.append(release);
 const next=section('Что будет дальше');humanList(next,d.next,state,'next-text',{empty:''});
 if(!d.next?.some(v=>humanText(v,{legacy:true}))){const stateText={runnable:'Есть поручения, готовые к следующему шагу.',awaiting_children:'Ожидаются результаты назначенных исполнителей.',none:'Следующее действие не записано.',waiting_external:'Зафиксировано внешнее ожидание.',blocked:'Зафиксировано препятствие.'};const text=(d.nextExecution??[]).map(x=>stateText[x.toLowerCase()]??humanText(x,{legacy:true})).filter(Boolean);listText(next,text,'Следующее действие пока не записано.');}
 const ready=d.rows.filter(r=>r.ready&&!r.worker);if(ready.length)next.append(lazyDetails(`Готовы к следующему шагу (${ready.length})`,'ready',state,n=>pagedCards(n,ready,d,state,'ready','ready-pages')));
 humanList(next,d.barriers,state,'barrier-notes',{empty:''});const blocked=d.rows.filter(r=>!r.closed&&(r.blocker||r.blockedBy?.length||/BLOCKED|WAITING|FAILED/.test(r.status)));if(blocked.length)next.append(lazyDetails(`Есть зависимости или препятствия (${blocked.length})`,'blockers',state,n=>pagedCards(n,blocked,d,state,'blocked','blocked-pages')));else if(!d.barriers?.length)next.append(small('Явные препятствия в доступном списке не указаны.'));
 if(!human?.length)next.append(small(d.human?.length?'Сейчас ваше участие не требуется.':'Не записано, нужно ли ваше участие.'));target.append(next);
 const answer=section('Последний ответ оркестратора');if(d.answer?.text){if(d.answer.at)answer.append(small(date(d.answer.at)));const t=plain(d.answer.text);answer.append(block('div',brief(t,250)));if(t.length>250)answer.append(lazyDetails('Прочитать ответ полностью','last-answer',state,n=>n.append(block('div',t))));}else answer.append(small('В этой сессии пока нет доступного ответа.'));target.append(answer);
 const queueDetail=lazyDetails(`Вся очередь и записи для проверки (${d.rows.length})`,'queue',state,queue=>{
 const search=el('input',null,'width:100%;padding:7px 8px;border:'+border+';border-radius:6px;background:transparent;color:inherit;font:inherit;margin:7px 0');search.type='search';search.placeholder='Поиск по названию или ID';search.value=state.query;search.setAttribute?.('aria-label','Поиск поручений');const filters=el('div',null,'display:flex;flex-wrap:wrap;gap:5px;margin:4px 0 7px');const items=el('div');const buttons=[];const modes=[['all','Все'],['active','В работе'],['ready','Готовы'],['blocked','Препятствия'],['external','Нужна проверка'],['outside','После текущего направления']];
 function redraw(reset=false){if(reset)state.pages?.delete('queue-pages');const q=state.query.trim().toLowerCase(),mode=state.filter;const rows=d.rows.filter(r=>(!q||[r.id,r.prefix,r.title,r.originalTitle,r.displayGoal,r.displayResult,r.description,r.result,r.statusText].some(v=>String(v??'').toLowerCase().includes(q)))&&(mode==='all'||mode==='active'&&d.active.some(a=>a.id===r.id)||mode==='ready'&&r.ready||mode==='blocked'&&(r.blocker||r.blockedBy?.length||r.reconcile||/BLOCKED|WAITING|FAILED/.test(r.status))||mode==='external'&&(r.external||r.optional||r.reconcile)||mode==='outside'&&r.outsideFocus));items.replaceChildren(small(d.available?`Найдено: ${rows.length} из ${d.rows.length}`:'Очередь не подтверждена.'));pagedCards(items,rows,d,state,'queue','queue-pages');if(!rows.length&&d.available)items.append(small('Нет поручений по выбранному фильтру.'));for(const [key,b] of buttons){b.style.background=key===state.filter?'rgba(128,128,128,.24)':'transparent';b.setAttribute?.('aria-pressed',String(key===state.filter));}}
 for(const [key,label] of modes){const b=el('button',label,'border:'+border+';border-radius:5px;padding:5px 7px;cursor:pointer;font:inherit;font-size:11px');b.type='button';b.addEventListener('click',()=>{state.filter=key;redraw(true);});buttons.push([key,b]);filters.append(b);}search.addEventListener('input',()=>{state.query=search.value;redraw(true);});queue.append(search,filters,items);redraw();});target.append(queueDetail);
 if(d.pending?.length||d.conflictingIds?.length||d.malformedCount){const warn=section('Неполные записи');warn.append(small('Некоторые поручения требуют сверки; они не считаются выполненными автоматически.'));for(const p of d.pending??[])warn.append(block('div',`Поручение ${p.id}: ${p.targets?.join(', ')||'цели не согласованы'}`));if(d.conflictingIds?.length)warn.append(block('div','Конфликтующие ID: '+d.conflictingIds.join(', ')));if(d.malformedCount)warn.append(small(`Записей без ID: ${d.malformedCount}`));target.append(warn);}
 const diagnostic=lazyDetails('Техническая информация','diagnostics',state,diagnostic=>{const d=state.latest;
 if(d.delivery?.recorded!=null)diagnostic.append(small(`Записей доставки: ${d.delivery.recorded}; исторически закрыто: ${d.delivery.historical??'н/д'}`));
 if(d.maps?.hasMaps){diagnostic.append(title('Этапы и требования по картам'));if(d.maps.state==='available'){diagnostic.append(metric('Этапы',d.maps.stages),metric('Требования',d.maps.requirements));}else diagnostic.append(small(d.maps.state==='calculating'?'Локальный подсчёт выполняется; основные данные не зависят от него.':'Детальный подсчёт не подтверждён.'));if(d.maps.partial)diagnostic.append(small('Карты охватывают не все поручения.'));}
 const u=d.usage;diagnostic.append(title('Токены выбранной сессии'));if(u)diagnostic.append(block('div',`Вход: ${u.input??'н/д'} · выход: ${u.output??'н/д'}\nCache read: ${u.cacheRead??'н/д'} · cache write: ${u.cacheWrite??'н/д'}`));else diagnostic.append(small('Нативная статистика пока не получена.'));
 const g=d.diagnostics;diagnostic.append(title('Code Mode и ошибки'));if(g){diagnostic.append(block('div',`Наблюдаемые вызовы execute: ${g.executeCalls??0}\nУспехи execute: ${g.executeSuccess??0} · ошибки: ${g.executeFailures??0}\nПовторы модели: ${g.retries??0} · события rate limit / quota: ${g.rateLimits??0}`));if(g.last)diagnostic.append(small(`${date(g.last.at)} · ${g.last.tool??g.last.event} · ${g.last.category}`));}else diagnostic.append(small('События execute и ошибки пока не наблюдались; это не доказательство отсутствия Code Mode.'));if(d.childDiagnostics?.some(a=>a.last)){const dd=details('Ошибки дочерних сессий','child-diagnostics',state);for(const a of d.childDiagnostics.filter(a=>a.last))dd.append(small(`${a.id} · ${a.last.category} · ${date(a.last.at)}`));diagnostic.append(dd);}diagnostic.append(small('Отдельные вызовы модели Reporter отключены. Ревизия: '+String(d.revision??'').slice(0,12)));});target.append(diagnostic);
}
function directoryOf(session){return session?.location?.directory??session?.directory;}
function sessionKey(session){return JSON.stringify([session?.server?.id??null,session?.id??null,directoryOf(session)??null]);}
function sameDirectory(a,b){if(typeof a!=='string'||typeof b!=='string')return false;const normalize=s=>{const p=s.replaceAll('\\','/').replace(/\/+$/,'');return /^[a-z]:\//i.test(p)?p.toLowerCase():p;};return normalize(a)===normalize(b);}
// Keep the panel mounted across session routing. The data cache is scoped by
// server, session and directory, and never substitutes another session's data.
function view(ctx,props,cache=new Map()){
 const box=el('div',null,'height:100%;width:100%;max-width:100%;overflow:auto;overflow-x:hidden;padding:12px 14px;font-size:13px;line-height:1.45');
 const row=el('div',null,'display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:8px');const refresh=el('button','Обновить','padding:5px 10px;border:'+border+';border-radius:5px;cursor:pointer;font:inherit');refresh.type='button';const status=small('Чтение…'),body=el('div',null,'width:100%;min-width:0');row.append(refresh,status);box.append(row,body);
 let epoch=0,cleanup=()=>{},busy=false,dirty=false,disposed=false,timer=null,rendered=false,lastKey=null,lastSignature=null,routeReady=false;
 const freshState=()=>({open:new Map(),pages:new Map(),query:'',filter:'all'});let state=freshState();
 function validSession(s){return !!(s?.id&&directoryOf(s));}
 function signature(d){const show=state.open.get('diagnostics');return JSON.stringify({...d,at:Math.floor(d.at/60000),usage:show?d.usage:null,diagnostics:show?d.diagnostics:null,childDiagnostics:show?d.childDiagnostics:null});}
 function show(d){const sig=signature(d);if(rendered&&sig===lastSignature){state.latest=d;return;}
   const scroll=box.scrollTop,oldInput=document.activeElement,focused=oldInput?.type==='search'&&box.contains?.(oldInput);const selection=focused?[oldInput.selectionStart,oldInput.selectionEnd]:null;
   // Build off-screen. A malformed snapshot or render failure must not clear a good report.
   const staged=el('div'),oldLatest=state.latest,oldRows=state.rowsById;try{renderDashboard(staged,d,state);}catch(err){state.latest=oldLatest;state.rowsById=oldRows;throw err;}
   body.replaceChildren(staged);state.latest=d;
   if(focused){const input=body.querySelector?.('input[type=search]');input?.focus({preventScroll:true});if(selection?.every(Number.isInteger))try{input?.setSelectionRange(...selection);}catch{}}
   box.scrollTop=scroll;lastSignature=sig;rendered=true;
 }
 function remember(key,d){cache.delete(key);cache.set(key,{d,state,scroll:box.scrollTop});while(cache.size>12)cache.delete(cache.keys().next().value);}
 function schedule(){if(disposed||!routeReady)return;if(busy){dirty=true;return;}if(timer!==null)return;timer=setTimeout(()=>{timer=null;void load();},400);}
 async function load(){if(disposed||!routeReady)return;if(busy){dirty=true;return;}if(timer!==null){clearTimeout(timer);timer=null;}const session=props.session;if(!validSession(session))return;busy=true;const e=++epoch,sessionID=session.id,key=sessionKey(session),directory=directoryOf(session);const current=()=>e===epoch&&!disposed&&routeReady&&sessionKey(props.session)===key;
 try{
   if(!rendered)status.textContent='Чтение…';const client=session.server?.client??ctx.client;const r=await client.rpc(Dashboard).snapshot({sessionID},{location:{directory}});if(!current())return;
   let d=null;try{if(r?.dashboard)d=JSON.parse(r.dashboard);}catch{}
   if(d?.schema!==1||d.sessionID!==sessionID||!Array.isArray(d.rows)||!Array.isArray(d.active)||!Number.isFinite(d.at))throw Error('Получен неполный или неподходящий снимок');
   if(d.available===false&&rendered&&state.latest?.available!==false)throw Error('Реестр временно недоступен');
   show(d);if(d.available!==false)remember(key,d);status.textContent=d.available===false?'Реестр недоступен':'Обновлено '+date(d.at);
 }catch(err){if(current()){const detail=String(err?.message??err??'Неизвестная ошибка').replace(/[\r\n]+/g,' ').slice(0,400);status.textContent=rendered?'Обновление не удалось; показан прошлый снимок':'Нет подтверждённых данных';if(!rendered){const msg=/verified primary/i.test(detail)?'Отчёт доступен в основной сессии проекта. Вернитесь к оркестратору, чтобы увидеть ход разработки.':'Панель временно недоступна. Попробуйте обновить снимок.';body.replaceChildren(block('p',msg),small(detail));}else status.textContent+=' · '+detail;}}
 finally{busy=false;if(dirty&&!disposed){dirty=false;schedule();}}}
 refresh.addEventListener('click',()=>void load());
 createEffect(()=>{const session=props.session;if(!validSession(session)){
   if(!routeReady)return;routeReady=false;epoch++;cleanup();cleanup=()=>{};if(timer!==null){clearTimeout(timer);timer=null;}status.textContent=rendered?'Переключение сессии; показан предыдущий снимок':'Ожидание сессии';return;
 }const key=sessionKey(session),directory=directoryOf(session);if(routeReady&&key===lastKey)return;routeReady=true;epoch++;cleanup();cleanup=()=>{};if(timer!==null){clearTimeout(timer);timer=null;}
   if(key!==lastKey){if(lastKey&&rendered&&state.latest?.available!==false)remember(lastKey,state.latest);lastKey=key;const previous=cache.get(key);state=previous?.state??freshState();rendered=false;lastSignature=null;if(previous){try{show(previous.d);box.scrollTop=previous.scroll;status.textContent='Показан сохранённый снимок; обновляется…';}catch{body.replaceChildren();status.textContent='Чтение…';}}else{body.replaceChildren();status.textContent='Чтение…';}}
   try{const client=session.server?.client??ctx.client;cleanup=client.rpc(Dashboard).events.on('changed',event=>{if(routeReady&&sessionKey(props.session)===key&&sameDirectory(event?.location?.directory,directory))schedule();});}catch{}void load();
 });
 onCleanup(()=>{disposed=true;epoch++;if(timer!==null)clearTimeout(timer);if(lastKey&&rendered&&state.latest?.available!==false)remember(lastKey,state.latest);cleanup();});return box;
}
module.exports.default=Plugin.define({setup(ctx){const cache=new Map();const tab={id:'main',title:'Разработка',pinned:true,closable:false,draggable:false};const open=()=>{const session=ctx.sessions.current();if(session)ctx.layout.open(`${ctx.id}:main`,session,{tab:'select'});};ctx.add(Panel,{id:'main',region:'side',width:520,list:()=>[tab],render:props=>view(ctx,props,cache)});ctx.add(MenuItem,()=>({menu:'session.panel',id:'open-workflow',title:'Состояние разработки',icon:'status',run:open}));ctx.add(Command,{id:'open-workflow',title:'Состояние разработки',run:open});}});
