const APP='yogai-app-v1', MODEL='yogai-models-v1';
const CORE=["./", "./arduino-mount.mjs", "./biosense-core.mjs", "./biosense/biosense-core.mjs", "./biosense/biosense-ui.mjs", "./biosense/pulse-stabilizer.mjs", "./continuous-controller.mjs", "./continuous-protocol.mjs", "./icons/icon-192.png", "./icons/icon-512.png", "./index.html", "./manifest.webmanifest", "./myhealth/myhealth-ui.mjs", "./person-centre.mjs", "./pose-smoother.mjs", "./pulse-stabilizer.mjs", "./tracker/arduino-mount.mjs", "./tracker/continuous-controller-slow.mjs", "./tracker/continuous-controller.mjs", "./tracker/continuous-mount.mjs", "./tracker/continuous-protocol.mjs", "./tracker/person-centre.mjs", "./tracker/travel-estimate.mjs", "./travel-estimate.mjs", "./voice/index-hook.js", "./voice/voice-ui.mjs"], MODEL_URLS=["https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_heavy/float16/1/pose_landmarker_heavy.task", "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task", "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs", "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm/vision_wasm_internal.js", "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm/vision_wasm_internal.wasm", "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm/vision_wasm_nosimd_internal.js", "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm/vision_wasm_nosimd_internal.wasm"], PREFIXES=["https://cdn.jsdelivr.net/", "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/", "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm/", "https://fonts.googleapis.com/", "https://fonts.gstatic.com/", "https://storage.googleapis.com/mediapipe-models/", "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/", "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_heavy/float16/1/"];
const isHeavy=(u)=>{const p=u.split('?')[0]; return p.endsWith('.task')||PREFIXES.some(x=>p.startsWith(x));};
self.addEventListener('install',e=>{e.waitUntil(caches.open(APP).then(c=>Promise.allSettled(CORE.map(u=>c.add(new Request(u,{cache:'reload'}))))).then(()=>self.skipWaiting()));});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k.startsWith('yogai-app-')&&k!==APP).map(k=>caches.delete(k)))).then(()=>self.clients.claim()));});
self.addEventListener('fetch',e=>{
  const r=e.request; if(r.method!=='GET') return;
  const url=r.url;
  if(isHeavy(url)){
    if(r.headers.has('range')) return;
    e.respondWith(caches.open(MODEL).then(async c=>{const hit=await c.match(r); if(hit) return hit; const res=await fetch(r); if(res&&(res.ok||res.type==='opaque')) c.put(r,res.clone()); return res;}));
    return;
  }
  if(new URL(url).origin===location.origin){
    e.respondWith(fetch(r).then(res=>{ if(res.ok){const cp=res.clone(); caches.open(APP).then(c=>c.put(r,cp));} return res;}).catch(async()=>{
      const hit=await caches.match(r); if(hit) return hit;
      if(r.mode==='navigate'){const idx=(await caches.match('./index.html'))||(await caches.match('./')); if(idx) return idx;}
      return Response.error();
    }));
  }
});
async function broadcast(m){(await self.clients.matchAll()).forEach(c=>c.postMessage(m));}
async function cacheAll(){
  const c=await caches.open(MODEL); const urls=MODEL_URLS.map(u=>new URL(u,self.registration.scope).href);
  let done=0, ok=true; broadcast({type:'progress',done:0,total:urls.length});
  for(const u of urls){
    try{ if(!(await c.match(u))){ const res=await fetch(u,{mode:'cors'}); if(!res.ok) throw new Error('bad'); await c.put(u,res); } }catch(_){ ok=false; }
    done++; broadcast({type:'progress',done:done,total:urls.length});
  }
  const a=await caches.open(APP); await Promise.allSettled(CORE.map(u=>a.add(u)));
  broadcast({type:'done',ok:ok});
}
self.addEventListener('message',e=>{ if(e.data&&e.data.type==='CACHE_ALL') e.waitUntil(cacheAll()); });
