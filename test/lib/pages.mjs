// Fixture pages for the e2e suites (registered on the fixture server).
const page = (title, body, script = "") =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="margin:0;font:14px sans-serif">${body}<script>${script}</script></body></html>`;

export function registerPages(srv) {
  // rAF / visibility probe
  srv.html(
    "/raf",
    page(
      "RAF",
      `<h1 id="h">raf page</h1><div id="c"></div><button id="b" style="position:fixed;left:20px;top:80px;width:200px;height:50px" onclick="window.clicks++">count</button>
       <input id="i" style="position:fixed;left:20px;top:150px;width:200px">`,
      `window.clicks=0;window.raf=0;(function l(){window.raf++;requestAnimationFrame(l)})();
       window.vis=[];document.addEventListener('visibilitychange',()=>window.vis.push(document.visibilityState));
       window.moves=0;document.addEventListener('mousemove',()=>window.moves++);`
    )
  );

  // static page (no animation, no timers)
  srv.html("/static", page("STATIC", `<h1>Static page</h1><p id="p">Nothing moves here.</p><div style="height:2600px;background:linear-gradient(#fff,#cde)"></div><p id="bottom">BOTTOM MARK</p>`));

  // forms
  srv.html(
    "/form",
    page(
      "FORM",
      `<form id="f" onsubmit="event.preventDefault();window.submitted=(window.submitted||0)+1">
        <label>Name <input id="name" name="name" placeholder="Your name"></label><br>
        <label>Email <input id="email" type="email" value="old@example.com"></label><br>
        <label>Password <input id="pw" type="password" value="s3cret-value"></label><br>
        <label>Amount <input id="amount" inputmode="numeric"></label><br>
        <label>Date <input id="date" type="date"></label><br>
        <label>Notes <textarea id="notes" rows="3">old notes</textarea></label><br>
        <label>Month <select id="month"><option value="">--</option><option value="1">Januari</option><option value="2">Februari</option><option value="3">Maret</option></select></label><br>
        <label><input id="agree" type="checkbox"> I agree</label><br>
        <input id="ro" readonly value="locked"><input id="dis" disabled value="off"><br>
        <div id="ce" contenteditable="true" style="border:1px solid #999;min-height:40px;width:300px">old rich</div>
        <div id="wrap" style="border:1px solid #ccc;padding:8px;width:300px"><span>Wrapped field</span> <input id="inner"></div>
        <button id="send" type="submit">Kirim</button>
        <button id="disabledBtn" type="button" disabled>Tidak aktif</button>
      </form>`,
      `// a "framework" model that only trusts real user input
       window.model={};window.trusted={};window.untrusted={};window.changes={};
       for (const el of document.querySelectorAll('input,textarea,select,[contenteditable]')) {
         el.addEventListener('input', (e) => { const k = el.id; if (e.isTrusted) { window.model[k] = el.isContentEditable ? el.innerText : el.value; window.trusted[k] = (window.trusted[k]||0)+1; } else window.untrusted[k] = (window.untrusted[k]||0)+1; });
         el.addEventListener('change', () => { window.changes[el.id] = (window.changes[el.id]||0)+1; });
       }
       // masked amount: digits only, thousands separators
       const amount = document.getElementById('amount');
       amount.addEventListener('input', () => { const d = amount.value.replace(/\\D/g,''); amount.value = d.replace(/\\B(?=(\\d{3})+(?!\\d))/g,'.'); });`
    )
  );

  // click targets
  srv.html(
    "/click",
    page(
      "CLICK",
      `<div id="sticky" style="position:fixed;top:0;left:0;right:0;height:60px;background:#345;color:#fff;z-index:5">sticky header</div>
       <div style="height:80px"></div>
       <button id="plain" onclick="log('plain',event)">Simpan dan lanjutkan</button>
       <button id="exact" onclick="log('exact',event)">Simpan</button>
       <a id="lnk" href="#frag" onclick="log('lnk',event)">Edit profil</a>
       <span id="plainEdit" onclick="log('plainEdit',event)">Edit</span>
       <my-item id="custom" onclick="log('custom',event)">Kemarin</my-item>
       <div role="menuitem" id="mi" onclick="log('mi',event)"><span>7 hari terakhir</span></div>
       <button id="realonly" style="display:block;margin-top:12px">Only real clicks</button>
       <div id="covered" style="position:relative;width:200px;height:40px;margin-top:12px"><button id="under" onclick="log('under',event)" style="width:200px;height:40px">Under overlay</button><div id="overlay" style="position:absolute;inset:0;background:rgba(200,0,0,.3)" onclick="log('overlay',event)"></div></div>
       <button id="hiddenBtn" style="display:none" onclick="log('hiddenBtn',event)">Hidden one</button>
       <button id="nbsp" onclick="log('nbsp',event)">Sign&nbsp;in</button>
       <a id="pretty" href="#p" onclick="log('pretty',event)">
         Log
         in
       </a>
       <button id="br" onclick="log('br',event)">Save<br>changes</button>
       <button id="dbl" ondblclick="log('dbl',event)">Double me</button>
       <button id="ctx" oncontextmenu="event.preventDefault();log('ctx',event)">Right me</button>
       <div style="height:1800px"></div>
       <button id="far" onclick="log('far',event)">Far below</button>
       <div style="height:600px"></div>`,
      `window.events=[];function log(id,e){window.events.push({id,trusted:e.isTrusted,detail:e.detail,btn:e.button,x:Math.round(e.clientX),y:Math.round(e.clientY),shift:e.shiftKey,ctrl:e.ctrlKey});}
       // a widget that ignores synthetic clicks (like Gmail's menus)
       document.getElementById('realonly').addEventListener('mousedown',(e)=>{ if(e.isTrusted) window.events.push({id:'realonly',trusted:true}); });`
    )
  );

  // hover / drag
  srv.html(
    "/hover",
    page(
      "HOVER",
      `<div id="row" style="margin:40px;padding:10px;width:300px;border:1px solid #999">Row <button id="pencil" style="visibility:hidden" onclick="window.pencilClicks=(window.pencilClicks||0)+1">Edit row</button></div>
       <div id="track" style="margin:40px;width:400px;height:20px;background:#ddd;position:relative"><div id="knob" style="position:absolute;left:0;top:-5px;width:30px;height:30px;background:#36c"></div></div>`,
      `window.enters=0;const row=document.getElementById('row');const pen=document.getElementById('pencil');
       row.addEventListener('mouseenter',()=>{window.enters++;pen.style.visibility='visible'});row.addEventListener('mouseleave',()=>{pen.style.visibility='hidden'});
       const knob=document.getElementById('knob');let drag=null;window.knobX=0;
       knob.addEventListener('mousedown',(e)=>{drag={x:e.clientX,left:knob.offsetLeft}});
       document.addEventListener('mousemove',(e)=>{if(drag){const l=Math.max(0,Math.min(370,drag.left+e.clientX-drag.x));knob.style.left=l+'px';window.knobX=l}});
       document.addEventListener('mouseup',()=>{drag=null});`
    )
  );

  // keyboard
  srv.html(
    "/keys",
    page(
      "KEYS",
      `<input id="k" value="hello world" style="width:300px"><textarea id="ta" rows="4" style="width:300px"></textarea>`,
      `window.keys=[];document.addEventListener('keydown',(e)=>window.keys.push((e.ctrlKey?'C-':'')+(e.shiftKey?'S-':'')+(e.altKey?'A-':'')+(e.metaKey?'M-':'')+e.key+'/'+e.code));`
    )
  );

  // dialogs
  srv.html(
    "/dialog",
    page(
      "DIALOG",
      `<button id="alert" onclick="alert('halo dari alert');window.afterAlert=true">alert</button>
       <button id="confirm" onclick="window.answer=confirm('Hapus item ini?')">confirm</button>
       <button id="prompt" onclick="window.answer=prompt('Nama?','default')">prompt</button>
       <button id="later" onclick="setTimeout(()=>{window.answer=confirm('Tertunda?')},300)">later</button>
       <p id="t">dialog page</p>`
    )
  );
  srv.html(
    "/unload",
    page("UNLOAD", `<button id="b" style="width:200px;height:80px">touch me</button><p>unsaved changes</p>`, `window.addEventListener('beforeunload',(e)=>{e.preventDefault();e.returnValue='x'});`)
  );
  srv.html("/alert-on-load", page("ONLOAD", `<p>loads then alerts</p>`, `alert('alert while loading');`));

  // shadow DOM + same-origin iframe
  srv.html(
    "/shadow",
    page(
      "SHADOW",
      `<open-box id="ob"></open-box><closed-box id="cb"></closed-box><iframe id="fr" src="/frame-inner" style="width:400px;height:120px;margin:10px;border:2px solid #888"></iframe>`,
      `window.hits=[];
       customElements.define('open-box', class extends HTMLElement { connectedCallback(){ const r=this.attachShadow({mode:'open'}); r.innerHTML='<button id="ob-btn">Open shadow button</button><input id="ob-in" placeholder="shadow input">'; r.getElementById('ob-btn').onclick=()=>window.hits.push('open'); } });
       customElements.define('closed-box', class extends HTMLElement { connectedCallback(){ const r=this.attachShadow({mode:'closed'}); r.innerHTML='<button id="cb-btn">Closed shadow button</button><p>closed shadow text</p>'; r.getElementById('cb-btn').onclick=()=>window.hits.push('closed'); } });`
    )
  );
  srv.html("/frame-inner", page("INNER", `<button id="fb" onclick="parent.hits.push('frame')">Frame button</button><input id="fi" placeholder="frame input"><p>text inside frame</p>`));

  // scrolling: app shell with an inner pane
  srv.html(
    "/pane",
    page(
      "PANE",
      `<div style="height:100vh;display:flex;flex-direction:column"><div style="height:50px;background:#eee">toolbar</div>
       <div id="main" style="flex:1;overflow:auto"><div style="height:3000px"><p id="top">pane top</p><p id="deep" style="margin-top:2500px">pane deep</p></div></div></div>`
    )
  );

  // delayed content (wait_for)
  srv.html(
    "/slow",
    page(
      "SLOW",
      `<p id="status">Memuat…</p><div id="spinner">loading spinner</div>`,
      `setTimeout(()=>{document.getElementById('status').textContent='Selesai dimuat';document.getElementById('spinner').remove();const b=document.createElement('button');b.id='ready';b.textContent='Siap';document.body.appendChild(b);window.ready=true},1200);
       setTimeout(()=>{history.pushState({},'','/slow?step=2')},1500);`
    )
  );

  // uploads
  srv.html(
    "/upload",
    page(
      "UPLOAD",
      `<input type="file" id="one" onchange="rec('one',this)"><input type="file" id="many" multiple onchange="rec('many',this)">
       <label id="lbl" for="hid">Pilih berkas</label><input type="file" id="hid" style="display:none" onchange="rec('hid',this)">
       <button id="picker" onclick="const i=document.createElement('input');i.type='file';i.onchange=()=>rec('dyn',i);i.click()">Unggah (dynamic input)</button>`,
      `window.up={};function rec(k,i){window.up[k]={n:(window.up[k]?window.up[k].n:0)+1,files:[...i.files].map(f=>({name:f.name,size:f.size}))};}`
    )
  );

  // lazily rendered content: only renders while visible (rAF driven), like virtual grids
  srv.html(
    "/lazy",
    page(
      "LAZY",
      `<div id="grid">skeleton</div>`,
      `let n=0;function tick(){ if(n<40){ n++; const r=document.createElement('div'); r.className='row'; r.setAttribute('role','row'); r.textContent='Baris '+n; document.getElementById('grid').appendChild(r); requestAnimationFrame(tick);} else { window.done=true; } } requestAnimationFrame(()=>{document.getElementById('grid').textContent='';tick()});`
    )
  );

  // navigation chain
  srv.html("/a", page("PAGE-A", `<a id="toB" href="/b">to B</a>`));
  srv.html("/b", page("PAGE-B", `<p>second</p>`));
  // DOM complete, but the load event never comes (an image that never answers)
  srv.html("/hang", page("HANG", `<p id="early">early content</p><img src="/never.png">`));
  // the HTML itself never ends: the document stays "loading" forever
  srv.route("/stream", (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.write("<!doctype html><title>STREAM</title><body><p id='early'>streamed early content</p>" + " ".repeat(2048));
  });
  srv.route("/never.png", () => {
    /* never answers */
  });
}
