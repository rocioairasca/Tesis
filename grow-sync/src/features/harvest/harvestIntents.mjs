const canonical = value => JSON.stringify(value, (_key, item) => item && !Array.isArray(item) && typeof item==='object'
  ? Object.fromEntries(Object.keys(item).sort().map(k=>[k,item[k]])) : item);
export const intentScope = user => {
  if(!user?.company_id || !user?.id) throw Error('No se pudo identificar empresa y usuario.');
  return `growsync:harvest-intents:v1:${user.company_id}:${user.id}`;
};
export function readIntent(storage, scope) {
  const raw=storage.getItem(scope);
  if(!raw)return null;
  const batch=JSON.parse(raw);
  if(batch.version!==1 || !Array.isArray(batch.items) || batch.items.some(i=>!i.key||!i.payload||!['ready','uncertain','confirmed','rejected'].includes(i.state)))
    throw Error('No se pudo recuperar la intención guardada. Conservá los datos y solicitá revisión antes de reenviar.');
  return batch;
}
const exclusive=(scope,fn)=>{
  if(globalThis.navigator?.locks)return navigator.locks.request(scope,fn);
  if(typeof document!=='undefined')throw Error('Este navegador no permite recuperación segura entre pestañas. Usá un navegador con Web Locks.');
  return fn(); // Node-only synthetic storage tests.
};
function assertScope(scope){
  if(typeof document!=='undefined'){
    const current=intentScope(JSON.parse(localStorage.getItem('user')||'null'));
    if(scope!==current && scope!==current+':closure')throw Error('La sesión cambió. Abrí nuevamente el formulario para recuperar sus propios registros.');
  }
}
export async function prepareIntent(storage,scope,payloads) {
  return exclusive(scope,()=>{
  assertScope(scope);
  const old=readIntent(storage,scope);
  if(old){
    if(canonical(old.items.map(i=>i.payload))!==canonical(payloads))throw Error('Hay una intención guardada con otros datos. Recuperala antes de iniciar una nueva.');
    return old;
  }
  const batch={version:1,items:payloads.map(payload=>({key:crypto.randomUUID(),payload:JSON.parse(JSON.stringify(payload)),state:'ready'}))};
  storage.setItem(scope,JSON.stringify(batch));
  return batch;
  });
}
export async function resumeIntent(storage,scope,send,onChange=()=>{}) {
  // Browser Web Locks serialize mounted forms/tabs for the same logical batch.
  const execute=async()=>{
    const batch=readIntent(storage,scope);
    if(!batch)throw Error('No hay una intención guardada.');
    const persist=()=>{storage.setItem(scope,JSON.stringify(batch));onChange(JSON.parse(JSON.stringify(batch)));};
    for(const item of batch.items){
      if(item.state==='confirmed')continue;
      if(item.state==='rejected')continue;
      item.state='uncertain';persist(); // Persist BEFORE any request, including first attempt.
      try {
        assertScope(scope);
        item.result=await send(item.payload,item.key);
        item.state='confirmed';persist();
      } catch(error){
        // A timeout/5xx/409 is never proof that the transaction did not commit.
        if(error.response?.data?.intent_outcome==='rejected')item.state='rejected';
        else item.state='uncertain';
        persist();throw error;
      }
    }
    if(batch.items.some(i=>i.state==='rejected'))throw Error('Hay un registro rechazado. Revisá el resultado e iniciá una nueva intención explícitamente.');
    return batch;
  };
  return exclusive(scope,execute);
}
export async function clearResolvedIntent(storage,scope) {
  return exclusive(scope,()=>{
  assertScope(scope);
  const batch=readIntent(storage,scope);
  if(batch?.items.some(i=>['ready','uncertain'].includes(i.state)))throw Error('Primero recuperá todos los registros pendientes; no se descartan resultados inciertos.');
  storage.removeItem(scope);
  });
}
