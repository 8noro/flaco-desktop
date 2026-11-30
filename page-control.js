'use strict';
// Scripts que se evalúan DENTRO de la página (la web o la pantalla sin conexión) para leer y controlar el reproductor.
// Nada de lo que llega de la API local se pega como texto en estos scripts: solo números y booleanos ya saneados, por JSON.stringify.
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const bool = (v) => (v === undefined || v === null || v === '' ? undefined : v === true || v === 'true' || v === '1' || v === 1 || v === 'on');
const id31 = (v) => { const n = Math.trunc(Number(v)); return n > 0 && n < 2 ** 31 ? n : 0; };
const idList = (v) => (Array.isArray(v) ? v : String(v == null ? '' : v).split(/[^0-9]+/)).slice(0, 200).map(id31).filter(Boolean);

class ApiError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }

// Estado completo para /v1/status. Funciona en la web (S, A(), store) y en la pantalla sin conexión (S, A()).
const READ_FULL_JS = `(()=>{try{
  if(typeof S==='undefined'||typeof A!=='function')return null;
  const a=A(),t=S.cur,q=Array.isArray(S.queue)?S.queue:[];
  return{id:t?t.id:0,title:t?t.title:'',artist:t?t.artist:'',album:t?t.album:'',album_id:t?t.album_id:0,artist_id:t?(t.artist_id||0):0,year:t?(t.year||0):0,
   dur:(a&&isFinite(a.duration)&&a.duration)||(t&&t.dur)||0,pos:a?(a.currentTime||0):0,playing:!!a&&!a.paused&&!!a.src,
   vol:typeof S.vol==='number'?S.vol:(a?a.volume:1),shuffle:!!S.shuffle,repeat:S.repeat|0,liked:!!(t&&S.liked&&S.liked.has&&S.liked.has(t.id)),
   idx:typeof S.idx==='number'?S.idx:-1,qlen:q.length,jam:!!S.jam,me:S.me?String(S.me.name||S.me.id||''):'',theme:(S.cfg&&S.cfg.theme)||''}
}catch(e){return null}})()`;

const QUEUE_JS = `(()=>{try{const q=Array.isArray(S.queue)?S.queue:[];
  return{idx:typeof S.idx==='number'?S.idx:-1,tracks:q.slice(0,500).map(t=>({id:t.id,title:t.title||'',artist:t.artist||'',album:t.album||'',album_id:t.album_id||0,dur:t.dur||0}))}
}catch(e){return{idx:-1,tracks:[]}}})()`;

// Cada operación devuelve el texto JS a evaluar. Se lanza ApiError si los argumentos no sirven.
const OPS = {
  play: () => `(()=>{if(!S.cur)return{error:'No hay nada en la cola'};if(A().paused)toggle();return{ok:true}})()`,
  pause: () => `(()=>{if(!A().paused)toggle();return{ok:true}})()`,
  toggle: () => `(()=>{if(!S.cur)return{error:'No hay nada en la cola'};toggle();return{ok:true}})()`,
  next: () => `(()=>{next();return{ok:true}})()`,
  prev: () => `(()=>{prev();return{ok:true}})()`,

  seek: (a) => {
    const q = { position: a.position === undefined ? null : num(a.position, null), delta: a.delta === undefined ? null : num(a.delta, null), percent: a.percent === undefined ? null : num(a.percent, null) };
    if (q.position === null && q.delta === null && q.percent === null) throw new ApiError('Falta position, delta o percent');
    return `(()=>{const q=${JSON.stringify(q)},a=A(),d=(isFinite(a.duration)&&a.duration)||(S.cur&&S.cur.dur)||0;
      let t=q.position!==null?q.position:q.percent!==null?d*q.percent/100:(a.currentTime||0)+q.delta;
      t=Math.max(0,d?Math.min(t,Math.max(0,d-0.5)):t);
      if(typeof seekTo==='function')seekTo(t);else a.currentTime=t;return{ok:true,pos:t}})()`;
  },

  volume: (a) => {
    const q = { volume: a.volume === undefined ? null : num(a.volume, null), delta: a.delta === undefined ? null : num(a.delta, null), mute: bool(a.mute) };
    if (q.volume === null && q.delta === null && q.mute === undefined) throw new ApiError('Falta volume (0 a 1), delta o mute');
    return `(()=>{const q=${JSON.stringify(q)};
      const cur=typeof S.vol==='number'?S.vol:A().volume;
      if(q.mute!==undefined){const b=document.querySelector('[data-act=mute]');if((q.mute&&cur>0)||(!q.mute&&cur===0)){if(b)b.click();else if(typeof setVol==='function')setVol(q.mute?0:.9,false);else A().volume=q.mute?0:.9}return{ok:true,vol:typeof S.vol==='number'?S.vol:A().volume}}
      const v=Math.max(0,Math.min(1,q.volume!==null?q.volume:cur+q.delta));
      if(typeof setVol==='function')setVol(v);else A().volume=v;
      const r=document.getElementById('vol');if(r)r.value=v;try{if(typeof ui!=='undefined'&&ui.ctl)ui.ctl()}catch(e){}
      return{ok:true,vol:v}})()`;
  },

  shuffle: (a) => {
    const on = bool(a.on);
    return `(()=>{const want=${JSON.stringify(on === undefined ? null : on)};if(S.jam)return{error:'El modo aleatorio no está disponible dentro de un jam'};
      const w=want===null?!S.shuffle:want;
      if(w!==!!S.shuffle){
        if(typeof buildOrder==='function'&&typeof store!=='undefined'){S.shuffle=w;store.set('shuffle',w);buildOrder(w?S.idx:null);try{ui.ctl();ui.panel()}catch(e){}}
        else if(typeof toggleShuffle==='function')toggleShuffle();else return{error:'No disponible acá'}}
      return{ok:true,shuffle:!!S.shuffle}})()`;
  },

  repeat: (a) => {
    let m = a.mode;
    const map = { off: 0, none: 0, no: 0, all: 1, queue: 1, one: 2, track: 2, 0: 0, 1: 1, 2: 2 };
    if (m !== undefined && !(String(m).toLowerCase() in map)) throw new ApiError('mode: off, all o one');
    m = m === undefined ? null : map[String(m).toLowerCase()];
    return `(()=>{if(typeof store==='undefined')return{error:'No disponible sin conexión'};const m=${JSON.stringify(m)};
      S.repeat=m===null?((S.repeat|0)+1)%3:m;store.set('repeat',S.repeat);try{ui.ctl()}catch(e){}return{ok:true,repeat:S.repeat}})()`;
  },

  like: (a) => {
    const on = bool(a.on);
    return `(async()=>{if(typeof toggleLike!=='function')return{error:'No disponible sin conexión'};if(!S.cur)return{error:'No hay nada sonando'};
      const want=${JSON.stringify(on === undefined ? null : on)},id=S.cur.id,has=S.liked.has(id);
      if(want===null||want!==has)await toggleLike(id);return{ok:true,liked:S.liked.has(id)}})()`;
  },

  'play-track': (a) => {
    const ids = a.ids !== undefined ? idList(a.ids) : idList(a.id);
    if (!ids.length) throw new ApiError('Falta id (o ids)');
    const start = Math.max(0, Math.min(Math.trunc(num(a.start, 0)), ids.length - 1));
    return `(async()=>{if(typeof setQueue!=='function'||typeof api!=='function')return{error:'No disponible sin conexión'};
      const ids=${JSON.stringify(ids)};let ts;
      try{ts=ids.length===1?[await api('/api/track/'+ids[0])]:await api('/api/tracks?ids='+ids.join(','))}catch(e){return{error:'No encontré ese tema'}}
      if(!ts||!ts.length)return{error:'No encontré ese tema'};setQueue(ts,Math.min(${start},ts.length-1));return{ok:true,n:ts.length}})()`;
  },

  'play-album': (a) => {
    const id = id31(a.id);
    if (!id) throw new ApiError('Falta id');
    return `(async()=>{if(typeof playAlbum!=='function')return{error:'No disponible sin conexión'};
      try{await playAlbum(${id},${bool(a.shuffle) ? 'true' : 'false'})}catch(e){return{error:'No encontré ese álbum'}}return{ok:true}})()`;
  },

  'play-playlist': (a) => {
    const id = id31(a.id);
    if (!id) throw new ApiError('Falta id');
    return `(async()=>{if(typeof setQueue!=='function'||typeof api!=='function')return{error:'No disponible sin conexión'};
      let d;try{d=await api('/api/playlist/${id}')}catch(e){return{error:'No encontré esa playlist'}}
      const tr=(d&&d.tracks)||[];if(!tr.length)return{error:'La playlist está vacía'};
      const sh=${bool(a.shuffle) ? 'true' : 'false'};if(sh){S.shuffle=true;store.set('shuffle',true);try{ui.ctl()}catch(e){}}
      setQueue(tr,sh?Math.random()*tr.length|0:0);return{ok:true,n:tr.length}})()`;
  },

  'queue-add': (a) => {
    const ids = a.ids !== undefined ? idList(a.ids) : idList(a.id);
    if (!ids.length) throw new ApiError('Falta id (o ids)');
    return `(async()=>{if(typeof qAdd!=='function'||typeof api!=='function')return{error:'No disponible sin conexión'};
      let ts;try{ts=await api('/api/tracks?ids='+${JSON.stringify(ids.join(','))})}catch(e){return{error:'No encontré ese tema'}}
      if(!ts||!ts.length)return{error:'No encontré ese tema'};qAdd(ts,${bool(a.next) ? 'true' : 'false'});return{ok:true,n:ts.length}})()`;
  },
};

function buildControl(op, args) {
  const f = Object.prototype.hasOwnProperty.call(OPS, op) ? OPS[op] : null;
  if (!f) throw new ApiError('Operación desconocida: ' + String(op).slice(0, 40), 404);
  return f(args && typeof args === 'object' ? args : {});
}

module.exports = { READ_FULL_JS, QUEUE_JS, buildControl, ApiError, OPS };
