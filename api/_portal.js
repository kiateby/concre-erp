// ═════════════════════════════════════════════════════════════════════════════════
// Etapa D (parte 2) · «robot» del portal web de GTI (Aceptación de Documentos)
//
// El API de GTI NO tiene método para recibir/aceptar facturas de proveedores (comprobado el 1-dic-2026: el tipo 5/6/7
// da «TipoDoc inválido» y ningún método de recepción existe). Esa función solo está en el portal web, que es ASP.NET
// WebForms: formularios con __VIEWSTATE, sin JSON. Este módulo hace lo que haría una persona: entra con usuario y clave,
// abre la pantalla y envía los formularios. Todo con fetch, sin librerías, y SIN guardar nada.
//
// Estado de la construcción:
//   paso 1 (esta versión): entrar y LEER la pantalla de Aceptación (solo lectura)  ← aquí
//   paso 2: cargar un XML+PDF y aceptarlo, en el portal de PRUEBAS
//   paso 3: producción
//
// Reglas: nunca devuelve ni registra usuario, clave ni cookies; el ambiente lo decide quien llama, nunca el texto de una dirección.
// ═════════════════════════════════════════════════════════════════════════════════

const BASES = {
  pruebas: 'https://pruebas.gticr.com/AplicacionFEPruebas/PaginaWeb',
  produccion: 'https://www.facturaelectronica.cr',
};
const RUTA_LOGIN = { pruebas: '/', produccion: '/' };
const RUTA_ACEPTACION = { pruebas: '/Sistema/Documentos/AceptacionDocumentos', produccion: '/Sistema/Documentos/AceptacionDocumentos' };
const UA = 'Mozilla/5.0 (compatible; CONCRE-ERP/1.0)';

// ── Cookies mínimas (solo nombre=valor; se manda todo lo que GTI puso) ──
function nuevaSesion(base) { return { base, cookies: {} }; }
function guardarCookies(ses, res) {
  let lista = [];
  try { lista = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []; } catch (e) { lista = []; }
  if (!lista.length) { const uno = res.headers.get && res.headers.get('set-cookie'); if (uno) lista = String(uno).split(/,(?=\s*[A-Za-z0-9_.\-]+=)/); }
  for (const c of lista) {
    const par = String(c).split(';')[0];
    const i = par.indexOf('=');
    if (i > 0) { const k = par.slice(0, i).trim(), v = par.slice(i + 1).trim(); if (v === '' || /^deleted$/i.test(v)) delete ses.cookies[k]; else ses.cookies[k] = v; }
  }
}
const cabeceraCookie = (ses) => Object.keys(ses.cookies).map((k) => k + '=' + ses.cookies[k]).join('; ');

// Pide una dirección siguiendo redirecciones a mano (para no perder cookies). Solo dentro del mismo sitio.
async function pedir(ses, url, init, saltos) {
  init = init || {};
  let u = url, intento = 0, metodo = init.method || 'GET', cuerpo = init.body;
  const extra = Object.assign({}, init.headers || {});
  const max = saltos == null ? 6 : saltos;
  const origen = new URL(ses.base).origin;
  for (;;) {
    if (new URL(u).origin !== origen) throw new Error('El portal redirigió a otro sitio; se detiene.');
    const h = Object.assign({ 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,*/*' }, extra);
    const ck = cabeceraCookie(ses); if (ck) h.Cookie = ck;
    const r = await fetch(u, { method: metodo, headers: h, body: cuerpo, redirect: 'manual', signal: AbortSignal.timeout(init.timeout || 9000) });
    guardarCookies(ses, r);
    const loc = r.headers.get('location');
    if (r.status >= 300 && r.status < 400 && loc && intento < max) {
      u = new URL(loc, u).toString(); intento++; metodo = 'GET'; cuerpo = undefined; delete extra['Content-Type'];
      continue;
    }
    return { status: r.status, url: u, html: await r.text() };
  }
}

// ── Lectura del HTML de WebForms (sin librerías) ──
const decodificar = (t) => String(t == null ? '' : t).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
function atributo(tag, nombre) { const m = new RegExp('\\b' + nombre + '\\s*=\\s*("([^"]*)"|\'([^\']*)\')', 'i').exec(tag); return m ? decodificar(m[2] != null ? m[2] : m[3]) : null; }

// Todos los campos con nombre del formulario y su valor actual (lo que el navegador mandaría)
function camposDelFormulario(html) {
  const campos = [];
  const re = /<input\b[^>]*>/gi; let m;
  while ((m = re.exec(html))) {
    const tag = m[0], nombre = atributo(tag, 'name'); if (!nombre) continue;
    const tipo = (atributo(tag, 'type') || 'text').toLowerCase();
    if (tipo === 'submit' || tipo === 'button' || tipo === 'image' || tipo === 'file' || tipo === 'reset') { campos.push({ nombre, tipo, valor: atributo(tag, 'value') || '' }); continue; }
    if ((tipo === 'checkbox' || tipo === 'radio') && !/\bchecked\b/i.test(tag)) { campos.push({ nombre, tipo, valor: null }); continue; }
    campos.push({ nombre, tipo, valor: atributo(tag, 'value') || '' });
  }
  const rs = /<select\b[^>]*name\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)<\/select>/gi;
  while ((m = rs.exec(html))) {
    const sel = /<option\b[^>]*selected[^>]*value\s*=\s*"([^"]*)"|<option\b[^>]*value\s*=\s*"([^"]*)"[^>]*selected/i.exec(m[2]);
    const primera = /<option\b[^>]*value\s*=\s*"([^"]*)"/i.exec(m[2]);
    campos.push({ nombre: decodificar(m[1]), tipo: 'select', valor: sel ? decodificar(sel[1] != null ? sel[1] : sel[2]) : (primera ? decodificar(primera[1]) : '') });
  }
  return campos;
}
// Cuerpo application/x-www-form-urlencoded con los campos ocultos de ASP.NET + los que se pasen
function cuerpoDeFormulario(html, cambios, boton) {
  const p = new URLSearchParams();
  for (const c of camposDelFormulario(html)) {
    if (c.tipo === 'submit' || c.tipo === 'button' || c.tipo === 'image' || c.tipo === 'file' || c.tipo === 'reset') continue;
    if (c.valor === null) continue;
    p.set(c.nombre, c.valor);
  }
  for (const k of Object.keys(cambios || {})) p.set(k, cambios[k]);
  if (boton) p.set(boton.nombre, boton.valor);
  return p.toString();
}
const accionDelFormulario = (html, urlActual) => { const m = /<form\b[^>]*>/i.exec(html); const a = m ? atributo(m[0], 'action') : null; return new URL(a || urlActual, urlActual).toString(); };

// Texto visible aproximado (para mensajes de error del portal)
const textoVisible = (html) => decodificar(String(html).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

// ── Entrar ──
// id = número de identificación (cédula) o lo que acepte el portal; clave = contraseña
async function entrar(ambiente, id, clave) {
  const base = BASES[ambiente]; if (!base) throw new Error('Ambiente no válido.');
  const ses = nuevaSesion(base);
  const pag = await pedir(ses, base + RUTA_LOGIN[ambiente]);
  if (pag.status !== 200) return { ok: false, motivo: 'El portal no abrió la pantalla de ingreso (HTTP ' + pag.status + ').', ses };
  const campoId = (camposDelFormulario(pag.html).find((c) => /txtCedula/i.test(c.nombre)) || {}).nombre;
  const campoClave = (camposDelFormulario(pag.html).find((c) => /txtContrasena/i.test(c.nombre)) || {}).nombre;
  const boton = camposDelFormulario(pag.html).find((c) => /btnIniciarSesion/i.test(c.nombre));
  if (!campoId || !campoClave || !boton) return { ok: false, motivo: 'La pantalla de ingreso cambió: no se encontraron los campos de usuario y clave.', ses };
  if (/class\s*=\s*"[^"]*g-recaptcha|data-sitekey/i.test(pag.html)) return { ok: false, motivo: 'La pantalla de ingreso ahora tiene captcha; un robot no puede entrar.', ses };
  const cuerpo = cuerpoDeFormulario(pag.html, { [campoId]: id, [campoClave]: clave }, boton);
  const res = await pedir(ses, accionDelFormulario(pag.html, pag.url), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: pag.url }, body: cuerpo });
  const dentro = /doPostBack\('ctl00\$lbtnCerraSesion|lbtnCerraSesion/i.test(res.html) || /\/Sistema\/Inicio/i.test(res.url);
  if (!dentro) {
    // Mensaje del portal (sin repetir lo que se envió)
    const t = textoVisible(res.html);
    const msg = (/(contrase[ñn]a|usuario|identificaci[oó]n|credenciales|incorrect|inv[aá]lid|bloquead)[^.]{0,120}/i.exec(t) || [''])[0];
    return { ok: false, motivo: 'El portal no dejó entrar' + (msg ? ': «' + msg.replace(new RegExp(String(clave).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '···') + '»' : '.'), ses, http: res.status };
  }
  return { ok: true, ses, paginaInicio: res };
}

async function salir(ses, html) {
  try {
    const boton = /__doPostBack\('(ctl00\$lbtnCerraSesion[^']*)'/i.exec(html || '');
    if (!boton) return false;
    const cuerpo = cuerpoDeFormulario(html, { __EVENTTARGET: boton[1], __EVENTARGUMENT: '' });
    await pedir(ses, accionDelFormulario(html, ses.base + '/'), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: cuerpo }, 2);
    return true;
  } catch (e) { return false; }
}

// ── Leer la pantalla de Aceptación (solo lectura) ──
async function leerAceptacion(ambiente, ses) {
  const r = await pedir(ses, ses.base + RUTA_ACEPTACION[ambiente]);
  const campos = camposDelFormulario(r.html);
  const nombresCortos = (arr) => arr.map((c) => c.nombre.replace(/^ctl00\$ContentPlaceHolder1\$/, ''));
  const selects = {}; const re = /<select\b[^>]*name\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)<\/select>/gi; let m;
  while ((m = re.exec(r.html))) { const ops = []; const ro = /<option\b[^>]*value\s*=\s*"([^"]*)"[^>]*>([\s\S]*?)<\/option>/gi; let o; while ((o = ro.exec(m[2])) && ops.length < 8) ops.push(decodificar(o[1]) + ':' + textoVisible(o[2])); selects[decodificar(m[1]).replace(/^ctl00\$ContentPlaceHolder1\$/, '')] = ops; }
  return {
    http: r.status, ruta: r.url.replace(ses.base, ''),
    es_la_pantalla: /Aceptaci[oó]n de Documentos/i.test(r.html) && /txtNombreEmisor/i.test(r.html),
    botones: nombresCortos(campos.filter((c) => c.tipo === 'submit' || c.tipo === 'button')),
    campos_de_texto: nombresCortos(campos.filter((c) => c.tipo === 'text')),
    casillas: nombresCortos(campos.filter((c) => c.tipo === 'checkbox')),
    archivos: nombresCortos(campos.filter((c) => c.tipo === 'file')),
    listas: selects,
    tiene_viewstate: campos.some((c) => c.nombre === '__VIEWSTATE'),
    mensaje_sin_documentos: (/No se han cargado documentos para la aceptaci[oó]n/i.exec(r.html) || [null])[0],
    html: r.html,
  };
}

module.exports = { BASES, entrar, salir, leerAceptacion, pedir, camposDelFormulario, cuerpoDeFormulario, accionDelFormulario, textoVisible, nuevaSesion, guardarCookies, atributo };
