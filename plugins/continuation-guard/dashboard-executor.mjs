/** Shared, lazy, demand-driven worker. No synchronous fallback into the OpenCode service. */
import {fileURLToPath} from 'node:url';
const slot=Symbol.for('opencode.lean.dashboard.executor.v1');
const shared=globalThis[slot]??(globalThis[slot]={worker:null,queue:[],current:null,seq:0,idle:null});
function stop(error){const w=shared.worker;shared.worker=null;if(shared.idle!==null)clearTimeout(shared.idle);shared.idle=null;const active=shared.current;shared.current=null;if(active){clearTimeout(active.timer);active.reject(error);}if(w)try{Promise.resolve(w.terminate()).catch(()=>{});}catch{};}
function idle(){shared.worker?.unref?.();if(shared.idle!==null)clearTimeout(shared.idle);shared.idle=setTimeout(()=>{if(!shared.current&&!shared.queue.length)stop(Error('idle'));},60000);shared.idle.unref?.();}
async function worker(){if(shared.worker)return shared.worker;
 // A host without Worker support must lose only the optional panel, never the engineering tools.
 const {Worker}=await import('node:worker_threads');
 const w=new Worker(fileURLToPath(new URL('./dashboard-worker.mjs',import.meta.url)),{execArgv:[]});shared.worker=w;
 w.on('message',msg=>{if(shared.worker!==w||msg?.id!==shared.current?.id)return;const item=shared.current;shared.current=null;clearTimeout(item.timer);if(msg.error)item.reject(Error(msg.error));else item.resolve(msg.result);pump();});
 const failed=e=>{if(shared.worker!==w)return;stop(Error('Изолированный расчёт GUI: '+String(e?.message??e)));pump();};
 w.on('error',failed);w.on('exit',code=>failed('worker exited '+code));return w;
}
async function pump(){if(shared.current)return;if(!shared.queue.length){if(shared.worker)idle();return;}if(shared.idle!==null)clearTimeout(shared.idle);shared.idle=null;const item=shared.queue.shift();shared.current=item;try{const w=await worker();if(shared.current!==item||shared.worker!==w)return;w.ref?.();item.timer=setTimeout(()=>{stop(Error('Истекло время расчёта GUI'));pump();},30000);w.postMessage({id:item.id,request:item.request});}catch(e){stop(e);pump();}}
export function requestDashboard(request){return new Promise((resolve,reject)=>{shared.queue.push({id:++shared.seq,request,resolve,reject,timer:null});pump();});}
