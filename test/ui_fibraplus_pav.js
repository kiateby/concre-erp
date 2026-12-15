// FibraPlus54 — bloques de pavimento: pantalla, informe detallado e informe tradicional.
// Uso: node test/ui_fibraplus_pav.js [carpeta de salida]
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path');
const SAL = process.argv[2] || '/home/claude/fp/sal';
const PLOTLY = '/home/claude/fp/package/plotly.min.js';
const ICONIC = JSON.parse(fs.readFileSync('/home/claude/fp/iconic.json', 'utf8'));
(async () => {
  fs.mkdirSync(SAL, { recursive: true });
  const b = await chromium.launch(); const ctx = await b.newContext({ viewport: { width: 1500, height: 1000 } }); const p = await ctx.newPage();
  const errs = []; const guard = [];
  await p.exposeFunction('__up', (x) => guard.push(x));
  await p.addInitScript(() => {
    function q(tabla){ const c={tabla,ops:[]}; const o=new Proxy({}, {get:(t,k)=>{ if(k==='then') return (r)=>{ const up=c.ops.find(x=>x[0]==='upsert'||x[0]==='insert'); if(up) window.__up(JSON.stringify({tabla,row:up[1]})); r({data:[],error:null}); }; return (...a)=>{ c.ops.push([k,...a]); return o; }; }}); return o; }
    window.supabase={createClient:()=>new Proxy({}, {get:(t,k)=> k==='from'?q:(k==='rpc'?(()=>Promise.resolve({data:null,error:null})):(()=>new Proxy(function(){},{get:()=>()=>Promise.resolve({data:null,error:null})})))})};
  });
  p.on('pageerror', e => errs.push('PAGE: ' + e.message)); p.on('dialog', d => d.accept());
  p.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|net::/.test(m.text())) errs.push('CONSOLE: ' + m.text().slice(0, 300)); });
  await ctx.route('**/*', (r) => { const u = r.request().url();
    if (u.startsWith('file:')) return r.continue();
    if (/plotly/.test(u)) return r.fulfill({ status: 200, contentType: 'application/javascript', body: fs.readFileSync(PLOTLY) });
    return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }); });
  await p.goto('file:///home/claude/repo/index.html'); await p.waitForTimeout(1500);
  const abrir = async (params, tab) => p.evaluate(async ([params, tab]) => {
    try { SESSION = { id: 'sa', rol: 'superadmin', role: 'superadmin', nombre: 'Kia Teby' }; } catch (e) {}
    const root = document.getElementById('sec-fibraplus'); let x = root; while (x) { if (x.style) x.style.display = 'block'; x = x.parentElement; }
    window._fp54ProjCache = window._fp54ProjCache || [];
    if (params) window._fp54Pendiente = { tab: tab || 'cp', params: JSON.parse(JSON.stringify(params)) };
    initFibraPlus54(); await new Promise(r => setTimeout(r, 1800));
    return root.innerText.length;
  }, [params, tab]);
  const informe = async (nombre, tipo, sel) => {
    await p.evaluate(([tipo, sel]) => { const s = [...document.querySelectorAll(sel + ' select')].find(x => [...x.options].some(o => o.value === 'tradicional')); s.value = tipo; s.dispatchEvent(new Event('change')); }, [tipo, sel]);
    const [pop] = await Promise.all([ctx.waitForEvent('page', { timeout: 60000 }), p.evaluate((sel) => { [...document.querySelectorAll(sel + ' button')].find(x => /Exportar PDF/.test(x.textContent)).click(); }, sel)]);
    await pop.waitForLoadState('load'); await pop.waitForTimeout(800);
    const html = await pop.content(); fs.writeFileSync(path.join(SAL, nombre + '.html'), html);
    await pop.emulateMedia({ media: 'print' });
    await pop.pdf({ path: path.join(SAL, nombre + '.pdf'), format: 'A4', printBackground: true, margin: { top: '10mm', bottom: '10mm', left: '10mm', right: '10mm' } });
    const txt = await pop.evaluate(() => document.body.innerText); await pop.close();
    return { html, txt };
  };
  const out = {};
  // 1) Proyecto por omisión (bloques apagados): el informe tradicional no debe traer nada nuevo
  out.len0 = await abrir(null);
  const t0 = await informe('base_tradicional', 'tradicional', '#sec-fibraplus .fp-modpane.active');
  out.base_trad_sin_bloques = !/AASHTO|Camión|Winkler|dovela/i.test(t0.txt.replace(/Con dovelas Diamond.*$/m, ''));
  out.base_trad_secciones = (t0.txt.match(/^\d+\. [A-ZÁÉÍÓÚÑ ]{6,}/gm) || []).slice(0, 12);
  const d0 = await informe('base_detallado', 'detallado', '#sec-fibraplus .fp-modpane.active');
  out.base_det_portada = /Memoria de cálculo de losa de concreto sobre terreno/.test(d0.txt);
  // 2) Iconic
  out.lenI = await abrir(ICONIC, 'cp');
  out.kpi = await p.evaluate(() => document.querySelector('#sec-fibraplus .kpi-grid').innerText.replace(/\n+/g, ' | ').slice(0, 300));
  // abre los cuatro desplegables de pavimento y la pestaña de resultados
  out.xpd = await p.evaluate(async () => { const hs = [...document.querySelectorAll('#sec-fibraplus .xpd-hdr')].filter(h => /camión|Tránsito|Capacidad del terreno|Dovelas y transferencia|Datos de la memoria/i.test(h.textContent)); hs.forEach(h => h.click()); await new Promise(r => setTimeout(r, 400)); return hs.map(h => h.textContent.replace('▾', '').trim() + ':' + h.parentElement.querySelectorAll('input,select,textarea').length); });
  await p.evaluate(async () => { const t = [...document.querySelectorAll('#sec-fibraplus .fp-modpane.active *')].find(x => x.children.length === 0 && /Pavimento$/.test(x.textContent) && /🛣/.test(x.textContent)); t.click(); await new Promise(r => setTimeout(r, 900)); });
  await p.screenshot({ path: path.join(SAL, 'pantalla_iconic.png'), fullPage: true });
  out.resumen = await p.evaluate(async () => { const t = [...document.querySelectorAll('#sec-fibraplus .fp-modpane.active *')].find(x => x.children.length === 0 && /Resumen$/.test(x.textContent)); t.click(); await new Promise(r => setTimeout(r, 900)); return [...document.querySelectorAll('#sec-fibraplus .fp-modpane.active table.vt tr')].map(tr => [...tr.children].map(c => c.textContent.trim()).filter((x, i) => i === 0 || i >= 3).join(' · ')); });
  await p.screenshot({ path: path.join(SAL, 'pantalla_iconic_resumen.png'), fullPage: true });
  const dI = await informe('iconic_detallado', 'detallado', '#sec-fibraplus .fp-modpane.active');
  out.iconic_det = { portada: /Memoria de cálculo de pavimento de concreto/.test(dI.txt), secciones: (dI.txt.match(/^\d+\. [A-ZÁÉÍÓÚÑ0-9,—\- ]{6,}/gm) || []), figs: (dI.txt.match(/Figura \d+\./g) || []).length, sahe: /sahe/i.test(dI.txt), simbolos: (dI.txt.match(/§| — | · /g) || []).length };
  const tI = await informe('iconic_tradicional', 'tradicional', '#sec-fibraplus .fp-modpane.active');
  out.iconic_trad = { secciones: (tI.txt.match(/^\d+\. [A-ZÁÉÍÓÚÑ0-9,—\- ]{6,}/gm) || []), sahe: /sahe/i.test(tI.txt) };
  // 3) Guardar el proyecto: debe ir completo a la nube
  await p.evaluate(async () => { [...document.querySelectorAll('#sec-fibraplus .fp-modpane.active button')].find(x => /Guardar proyecto|Guardar cambios/.test(x.textContent)).click(); await new Promise(r => setTimeout(r, 600)); });
  const g = guard.map(x => JSON.parse(x)).filter(x => x.row && x.row.clave === 'fp54_proyectos').pop();
  out.guardado = g ? { n: g.row.valor.length, nombre: g.row.valor[0].name, g5: g.row.valor[0].params.g5_activa, alts: g.row.valor[0].params.g6_alts.length, veh: g.row.valor[0].params.g7_veh.length, tipo: g.row.valor[0].params.informe_tipo } : null;
  // 4) Entrepiso: informe detallado y tradicional
  await p.evaluate(async () => { [...document.querySelectorAll('#sec-fibraplus .fp-modtab')].find(x => /Entrepiso/.test(x.textContent)).click(); await new Promise(r => setTimeout(r, 900)); });
  await p.evaluate(() => { [...document.querySelectorAll('#sec-fibraplus .fp-modpane')].forEach(x => x.classList.toggle('pv-visible', x.style.display !== 'none')); });
  const e1 = await informe('ep_detallado', 'detallado', '#sec-fibraplus .fp-modpane.pv-visible');
  out.ep_det = /Memoria de cálculo de entrepiso/.test(e1.txt);
  out.errs = errs;
  console.log(JSON.stringify(out, null, 1));
  await b.close();
})();
