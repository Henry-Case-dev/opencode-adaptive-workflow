import { Plugin } from '@opencode/plugin';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startGuard } from './runtime.mjs';
const pluginDir=path.dirname(fileURLToPath(import.meta.url));
export default Plugin.define({
  id:'workflow.continuation-guard',
  async setup(ctx){
    let registration;
    const guard=await startGuard(ctx,{pluginDir,onChange:()=>registration?.events.emit('changed',{})});
    const dispose=await guard.init();
    // Experimental GUI RPC is optional on older hosts; core execution never depends on it.
    if(typeof ctx.rpc?.register==='function')try{
      const {Dashboard}=await import('./rpc.js');
      registration=await ctx.rpc.register(Dashboard,{snapshot:({sessionID})=>guard.dashboard(sessionID)});
    }catch(e){console.warn('Workflow dashboard RPC unavailable:',String(e?.message??e));}
    return async()=>{await Promise.allSettled([Promise.resolve().then(()=>dispose?.()),Promise.resolve().then(()=>registration?.dispose?.())]);};
  },
});
