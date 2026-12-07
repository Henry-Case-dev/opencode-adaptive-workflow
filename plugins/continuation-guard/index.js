import { Plugin } from '@opencode/plugin';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startGuard } from './runtime.mjs';
const pluginDir=path.dirname(fileURLToPath(import.meta.url));
export default Plugin.define({
  id:'workflow.continuation-guard',
  async setup(ctx){
    let registration;
    const guard=await startGuard(ctx,{pluginDir});
    const dispose=await guard.init();
    // No push notifications, no server-side GUI timer: visible clients pull conditional snapshots.
    if(typeof ctx.rpc?.register==='function')try{
      const {Dashboard}=await import('./rpc.js');
      registration=await ctx.rpc.register(Dashboard,{snapshot:({sessionID,known,detailed})=>guard.dashboard(sessionID,{known,detailed})});
    }catch(e){console.warn('Workflow dashboard RPC unavailable:',String(e?.message??e));}
    return async()=>{await Promise.allSettled([Promise.resolve().then(()=>dispose?.()),Promise.resolve().then(()=>registration?.dispose?.())]);};
  },
});
