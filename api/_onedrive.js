// ══════════════════════════════════════════════════════════════════════════════
// COPIA A ONEDRIVE (7-dic-2026) — espejo de la unidad compartida «Facturas ERP»
//
// Decisión de Kia: el equipo trabaja en OneDrive (cuenta PERSONAL de Microsoft
// servicioalcliente@concrecr.com). Google Drive queda como está y sirve de respaldo.
//
// Cómo funciona, SIN tocar nada de lo que ya existe:
//   - Nadie cambia la forma en que el ERP guarda en Google Drive.
//   - Un trabajo aparte (cron-job.org → /api/fprov-drive?accion=onedrive&llave=…)
//     busca en Google Drive los archivos nuevos o cambiados desde la última vez
//     (por fecha de modificación) y los copia a OneDrive con la MISMA ruta de
//     carpetas: <ONEDRIVE_CARPETA>/<empresa>/<Simplificado|Electronicas>/<mes>/<día>/archivo
//   - Si OneDrive falla, solo esta copia se detiene; se reintenta en la siguiente corrida.
//   - Interruptor: ONEDRIVE_COPIA = 1 en Vercel. Sin él no copia nada.
//
// Autorización (una sola vez, el superadmin): ⚙ Configuración → «Conectar OneDrive» →
// Microsoft pide entrar con la cuenta y aceptar → vuelve a /api/fprov-drive con un código
// → se guarda el «refresh token» en la tabla erp_onedrive (sin reglas: solo la llave de
// servicio la lee; nunca llega al navegador).
//
// Variables de entorno (Vercel):
//   ONEDRIVE_CLIENT_ID, ONEDRIVE_CLIENT_SECRET   del registro en Azure (Microsoft Entra)
//   ONEDRIVE_COPIA = 1                            enciende la copia
//   ONEDRIVE_CARPETA (opcional)                   carpeta raíz en OneDrive (por defecto «ERP CONCRE - Facturas»)
//   ONEDRIVE_AUTORIDAD (opcional)                 'consumers' (cuentas personales, por defecto)
//   ONEDRIVE_REDIRECT (opcional)                  por defecto https://erp.concrecr.com/api/fprov-drive
// ══════════════════════════════════════════════════════════════════════════════
const G = require('./_gti');

const TABLA = 'erp_onedrive';
const FILA = 'principal';
const SCOPES = 'offline_access Files.ReadWrite User.Read';
const GRAPH = 'https://graph.microsoft.com/v1.0';
const CARPETA_G = 'application/vnd.google-apps.folder';
const MAX_POR_CORRIDA = 40;
const LOTE = 12;                   // archivos que se copian a la vez (Kia pidió 12, 7-dic)
// Vercel Hobby corta a los 10 s: se deja margen para que el último archivo termine (cada uno tarda 1–2 s)
const PRESUPUESTO_MS = () => Number(process.env.ONEDRIVE_PRESUPUESTO_MS) || 4500;
const MAX_FALLOS = 5;              // un archivo que falla 5 veces se salta (queda anotado) para no frenar a los demás
const SIMPLE_MAX = 4 * 1024 * 1024; // hasta 4 MB se sube de una vez; más grande, por partes
const PARTE = 10 * 320 * 1024;      // las partes deben ser múltiplos de 320 KB

const autoridad = () => process.env.ONEDRIVE_AUTORIDAD || 'consumers';
const redirect = () => process.env.ONEDRIVE_REDIRECT || 'https://erp.concrecr.com/api/fprov-drive';
const carpetaRaiz = () => (process.env.ONEDRIVE_CARPETA || 'ERP CONCRE - Facturas').trim();
const encendida = () => process.env.ONEDRIVE_COPIA === '1';

function config() {
  const id = process.env.ONEDRIVE_CLIENT_ID || '', secreto = process.env.ONEDRIVE_CLIENT_SECRET || '';
  if (!id || !secreto) return { error: 'Faltan ONEDRIVE_CLIENT_ID u ONEDRIVE_CLIENT_SECRET en Vercel.' };
  return { id, secreto };
}

// ── Estado guardado (fila única) ──
async function leerEstado() {
  const f = (await G.sbGet(TABLA, 'id=eq.' + FILA + '&limit=1'))[0];
  return f || null;
}
async function guardarEstado(cambios) {
  cambios.actualizado = new Date().toISOString();
  const r = await G.sbPatch(TABLA, 'id=eq.' + FILA, cambios);
  if (!r.length) await G.sbInsert(TABLA, [Object.assign({ id: FILA }, cambios)]);
}

// ── OAuth con Microsoft ──
function urlAutorizar(state) {
  const c = config(); if (c.error) throw new Error(c.error);
  return 'https://login.microsoftonline.com/' + autoridad() + '/oauth2/v2.0/authorize?' + new URLSearchParams({
    client_id: c.id, response_type: 'code', redirect_uri: redirect(), response_mode: 'query',
    scope: SCOPES, state, prompt: 'select_account',
  }).toString();
}

async function _pedirToken(params) {
  const c = config(); if (c.error) throw new Error(c.error);
  const r = await fetch('https://login.microsoftonline.com/' + autoridad() + '/oauth2/v2.0/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(Object.assign({ client_id: c.id, client_secret: c.secreto, scope: SCOPES }, params)).toString(),
    signal: AbortSignal.timeout(12000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    const e = new Error('Microsoft no dio permiso: ' + (j.error_description || j.error || r.status).toString().split('\n')[0].slice(0, 200));
    e.reautorizar = j.error === 'invalid_grant';
    throw e;
  }
  return j;
}

// Canjea el código de la vuelta de Microsoft y guarda la autorización
async function canjearCodigo(code) {
  const j = await _pedirToken({ grant_type: 'authorization_code', code, redirect_uri: redirect() });
  if (!j.refresh_token) throw new Error('Microsoft no entregó la autorización permanente (falta offline_access).');
  let cuenta = '';
  try {
    const r = await fetch(GRAPH + '/me', { headers: { Authorization: 'Bearer ' + j.access_token }, signal: AbortSignal.timeout(8000) });
    const me = await r.json().catch(() => ({}));
    cuenta = me.userPrincipalName || me.mail || me.displayName || '';
  } catch (e) { /* el nombre de la cuenta es solo informativo */ }
  await guardarEstado({ refresh_token: j.refresh_token, cuenta, conectado_en: new Date().toISOString(), error: null });
  _acceso = { token: j.access_token, vence: Date.now() + (j.expires_in || 3600) * 1000 };
  return { cuenta };
}

let _acceso = { token: null, vence: 0 };
async function tokenMs(est) {
  if (_acceso.token && _acceso.vence > Date.now() + 60000) return _acceso.token;
  if (!est || !est.refresh_token) { const e = new Error('OneDrive no está conectado todavía (⚙ Configuración → Conectar OneDrive).'); e.reautorizar = true; throw e; }
  const j = await _pedirToken({ grant_type: 'refresh_token', refresh_token: est.refresh_token });
  // Microsoft puede entregar un refresh token nuevo: se guarda siempre el último
  if (j.refresh_token && j.refresh_token !== est.refresh_token) { est.refresh_token = j.refresh_token; await guardarEstado({ refresh_token: j.refresh_token }); }
  _acceso = { token: j.access_token, vence: Date.now() + (j.expires_in || 3600) * 1000 };
  return _acceso.token;
}

// ── OneDrive: subir por ruta (crea las carpetas que falten; si existe, lo reemplaza) ──
const limpioMs = (s) => String(s || '').replace(/["*:<>?\/\\|#%]/g, '-').replace(/^\s+|[\s.]+$/g, '') || '_';
const rutaMs = (partes) => partes.map(limpioMs).map(encodeURIComponent).join('/');

async function subirMs(t, partes, bytes, mime) {
  const ruta = rutaMs(partes);
  if (bytes.length <= SIMPLE_MAX) {
    const r = await fetch(GRAPH + '/me/drive/root:/' + ruta + ':/content', {
      method: 'PUT', headers: { Authorization: 'Bearer ' + t, 'Content-Type': mime || 'application/octet-stream' }, body: bytes,
      signal: AbortSignal.timeout(20000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error('OneDrive respondió: ' + ((j.error && j.error.message) || r.status)); e.status = r.status; throw e; }
    return j;
  }
  const s = await fetch(GRAPH + '/me/drive/root:/' + ruta + ':/createUploadSession', {
    method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' },
    body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'replace' } }), signal: AbortSignal.timeout(12000),
  });
  const sj = await s.json().catch(() => ({}));
  if (!s.ok || !sj.uploadUrl) { const e = new Error('OneDrive no abrió la subida por partes: ' + ((sj.error && sj.error.message) || s.status)); e.status = s.status; throw e; }
  let fin = null;
  for (let i = 0; i < bytes.length; i += PARTE) {
    const trozo = bytes.subarray(i, Math.min(i + PARTE, bytes.length));
    const r = await fetch(sj.uploadUrl, {   // la dirección de la sesión ya trae su propio permiso: no lleva Authorization
      method: 'PUT', headers: { 'Content-Length': String(trozo.length), 'Content-Range': 'bytes ' + i + '-' + (i + trozo.length - 1) + '/' + bytes.length },
      body: trozo, signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) { const e = new Error('OneDrive cortó la subida por partes (' + r.status + ')'); e.status = r.status; throw e; }
    fin = await r.json().catch(() => ({}));
  }
  return fin || {};
}

// ── Google Drive: qué cambió y de dónde es cada archivo ──
async function gGet(D, c, ruta, query) {
  const t = await D.tokenGoogle(c);
  const r = await fetch('https://www.googleapis.com/drive/v3/files' + ruta + '?supportsAllDrives=true&' + (query || ''), {
    headers: { Authorization: 'Bearer ' + t }, signal: AbortSignal.timeout(12000),
  });
  if (!r.ok) { const j = await r.json().catch(() => ({})); const e = new Error('Drive respondió: ' + ((j.error && j.error.message) || r.status)); e.status = r.status; throw e; }
  return r;
}

// Ruta de carpetas desde la raíz del ERP hasta «id». null si el archivo no está dentro de la raíz.
async function rutaGoogle(D, c, raiz, id, cache, prof) {
  if (id === raiz) return [];
  if (cache[id] !== undefined) return cache[id];
  if ((prof || 0) > 8) return null;
  const f = await (await gGet(D, c, '/' + encodeURIComponent(id), 'fields=id,name,parents')).json();
  const padre = (f.parents || [])[0];
  if (!padre) { cache[id] = null; return null; }   // llegó a la raíz de la unidad sin pasar por la carpeta del ERP
  const arriba = await rutaGoogle(D, c, raiz, padre, cache, (prof || 0) + 1);
  cache[id] = arriba === null ? null : arriba.concat([f.name]);
  return cache[id];
}

// ── La corrida: copia lo nuevo/cambiado desde el cursor ──
// D = el módulo fprov-drive (cuenta, token de Google). Devuelve un resumen; nunca lanza.
async function sincronizar(D, opc) {
  const t0 = Date.now(), res = { ok: true, copiados: 0, saltados: 0, pendientes: false, errores: [] };
  opc = opc || {};
  try {
    if (!encendida() && !opc.forzar) return Object.assign(res, { ok: false, apagada: true, error: 'La copia a OneDrive está apagada (ONEDRIVE_COPIA ≠ 1).' });
    const c = D.cuenta(); if (c.error) return Object.assign(res, { ok: false, error: c.error });
    const raiz = process.env.FPROV_DRIVE_RAIZ || ''; if (!raiz) return Object.assign(res, { ok: false, error: 'Falta FPROV_DRIVE_RAIZ.' });
    const est = await leerEstado();
    if (!est || !est.refresh_token) return Object.assign(res, { ok: false, error: 'OneDrive no está conectado todavía (⚙ Configuración → Conectar OneDrive).' });
    const t = await tokenMs(est);

    const info = await (await gGet(D, c, '/' + encodeURIComponent(raiz), 'fields=id,driveId')).json();
    const driveId = info.driveId || raiz;
    let cursor = est.cursor || '1970-01-01T00:00:00.000Z';
    let idsCursor = Array.isArray(est.cursor_ids) ? est.cursor_ids : [];
    const fallos = (est.fallos && typeof est.fallos === 'object') ? est.fallos : {};
    const saltados = Array.isArray(est.saltados) ? est.saltados.slice(-50) : [];

    const q = "modifiedTime >= '" + cursor + "' and mimeType != '" + CARPETA_G + "' and trashed = false";
    const lista = await (await gGet(D, c, '', 'corpora=drive&driveId=' + encodeURIComponent(driveId) + '&includeItemsFromAllDrives=true&orderBy=modifiedTime&pageSize=' + (MAX_POR_CORRIDA + idsCursor.length + 5)
      + '&fields=files(id,name,parents,modifiedTime,mimeType,size)&q=' + encodeURIComponent(q))).json();
    const archivos = (lista.files || []).filter((f) => !(f.modifiedTime === cursor && idsCursor.includes(f.id)));
    const cache = {};
    let hechos = 0, parar = false;
    // Copia UN archivo. Devuelve 'copiado' | 'saltado'; lanza el error si falla.
    const copiarUno = async (f) => {
      if (/^application\/vnd\.google-apps\./.test(f.mimeType || '')) return 'saltado';   // documentos nativos de Google: no se descargan tal cual
      const carpeta = await rutaGoogle(D, c, raiz, (f.parents || [])[0], cache);
      if (carpeta === null) return 'saltado';                                             // fuera de la carpeta del ERP
      const bytes = Buffer.from(await (await gGet(D, c, '/' + encodeURIComponent(f.id), 'alt=media')).arrayBuffer());
      await subirMs(t, [carpetaRaiz()].concat(carpeta, [f.name]), bytes, f.mimeType);
      return 'copiado';
    };
    // Varios archivos a la vez (LOTE) para copiar más por corrida (Kia, 7-dic). El cursor solo avanza en orden:
    // si uno falla, se para ahí; los que ya se copiaron después de él se vuelven a copiar encima (no se duplican).
    for (let i = 0; i < archivos.length && !parar; i += LOTE) {
      if (hechos >= MAX_POR_CORRIDA || Date.now() - t0 > PRESUPUESTO_MS()) { res.pendientes = true; break; }
      const lote = archivos.slice(i, i + LOTE);
      const resultados = await Promise.all(lote.map((f) => copiarUno(f).then((r) => ({ r }), (e) => ({ e }))));
      for (let k = 0; k < lote.length; k++) {
        const f = lote[k], x = resultados[k];
        if (x.e) {
          const e = x.e, msg = String((e && e.message) || e).slice(0, 200);
          // Caída o permiso vencido (sin respuesta, 401, 429, 5xx): se espera sin límite, como pidió Kia; nunca se salta el archivo por eso.
          const temporal = !e.status || e.status === 401 || e.status === 429 || e.status >= 500;
          if (temporal) { res.errores.push(f.name + ': ' + msg); res.pendientes = true; if (e.reautorizar) res.reautorizar = true; parar = true; break; }
          const n = (fallos[f.id] || 0) + 1;
          const permanente = e.status === 400 || e.status === 413;   // el archivo en sí no se puede subir: reintentar no sirve
          if (n < MAX_FALLOS && !permanente) { fallos[f.id] = n; res.errores.push(f.name + ': ' + msg); res.pendientes = true; parar = true; break; }
          delete fallos[f.id]; saltados.push({ id: f.id, nombre: f.name, error: msg, en: new Date().toISOString() });
          res.errores.push(f.name + ' (se saltó tras ' + n + ' intentos): ' + msg);
        } else {
          if (x.r === 'copiado') res.copiados++; else res.saltados++;
          delete fallos[f.id];
        }
        // adelantar el cursor solo después de copiar (o saltar) el archivo, y en orden
        if (f.modifiedTime === cursor) idsCursor.push(f.id); else { cursor = f.modifiedTime; idsCursor = [f.id]; }
        hechos++;
      }
      // se guarda el avance después de cada lote: si Vercel corta la corrida, lo ya copiado no se repite
      try { await guardarEstado({ cursor, cursor_ids: idsCursor.slice(-200), total_copiados: (Number(est.total_copiados) || 0) + res.copiados }); } catch (e) { /* se guarda al final */ }
    }
    if (archivos.length > hechos && !res.pendientes) res.pendientes = true;
    res.ok = !res.errores.length;
    await guardarEstado({ cursor, cursor_ids: idsCursor.slice(-200), fallos, saltados,
      ultima_corrida: new Date().toISOString(), resumen: { copiados: res.copiados, saltados: res.saltados, pendientes: res.pendientes, ms: Date.now() - t0 },
      error: res.errores.length ? res.errores[0] : null,
      total_copiados: (Number(est.total_copiados) || 0) + res.copiados });
  } catch (e) {
    res.ok = false; res.error = String((e && e.message) || e).slice(0, 300); if (e && e.reautorizar) res.reautorizar = true;
    try { await guardarEstado({ ultima_corrida: new Date().toISOString(), error: res.error }); } catch (e2) { /* sin base no hay donde anotar */ }
  }
  return res;
}

// Lo que ve el superadmin (sin el token)
async function estadoPublico() {
  const est = await leerEstado().catch(() => null);
  return {
    configurada: !config().error, encendida: encendida(), conectada: !!(est && est.refresh_token),
    cuenta: (est && est.cuenta) || '', conectado_en: (est && est.conectado_en) || null,
    ultima_corrida: (est && est.ultima_corrida) || null, resumen: (est && est.resumen) || null,
    total_copiados: (est && est.total_copiados) || 0, error: (est && est.error) || null,
    saltados: ((est && est.saltados) || []).slice(-10), carpeta: carpetaRaiz(),
    // fecha en que vence la clave de Azure (creada el 7-dic-2026 a 24 meses); se cambia con ONEDRIVE_SECRETO_VENCE al renovarla
    secreto_vence: process.env.ONEDRIVE_SECRETO_VENCE || '2028-12-07',
  };
}

module.exports = { _olvidarAcceso: () => { _acceso = { token: null, vence: 0 }; }, urlAutorizar, canjearCodigo, sincronizar, estadoPublico, subirMs, rutaMs, encendida, config, MAX_POR_CORRIDA };
