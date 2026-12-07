// ══════════════════════════════════════════════════════════════════════════════
// /api/fprov-drive — carpetas de Google Drive para Facturas de Proveedores
//
// El «robot» (cuenta de servicio de Google) crea y encuentra carpetas dentro de
// la unidad compartida «Facturas ERP». Nada de esto toca GTI ni la base.
//
//   POST /api/fprov-drive  {accion:'probar'}                      (solo superadmin)
//        → comprueba que las claves sirven y que el robot ve la unidad.
//   POST /api/fprov-drive  {accion:'empresa', nombre:'CONCRE'}    (solo superadmin)
//        → crea (o encuentra) la carpeta de esa empresa dentro de la raíz.
//   POST /api/fprov-drive  {accion:'dia', empresaCarpeta:'<id>', tipo:'Simplificado'|'Electronicas', fecha:'AAAA-MM-DD'}
//        → crea (o encuentra) <empresa>/<tipo>/<AAAA-MM>/<DD> y devuelve el id.
//          (lo usarán las etapas siguientes al guardar archivos)
//   POST /api/fprov-drive  {accion:'copiar', id:'<fprov_simplificado.id>'}     (Etapa C)
//        → copia las fotos y el PDF de una factura escaneada a
//          <empresa>/Simplificado/<AAAA-MM>/<DD> (por la fecha de la factura).
//          Solo quien la subió o el superadmin. Se puede repetir: lo ya copiado no se sube otra vez.
//
// Variables de entorno en Vercel (NUNCA en el index.html ni en el chat):
//   GOOGLE_SERVICE_ACCOUNT_JSON   el contenido completo del archivo .json del robot
//   FPROV_DRIVE_RAIZ              el id de la unidad compartida (o de una carpeta dentro de ella)
//   SUPABASE_JWT_SECRET           la que ya usa /api/login
//
// Sin librerías: firma el pase de Google con el módulo crypto de Node.
// ══════════════════════════════════════════════════════════════════════════════
const crypto = require('crypto');
const S = require('./_sesion');
const G = require('./_gti');            // solo para leer la base con la llave de servicio
const OD = require('./_onedrive');      // copia a OneDrive (7-dic-2026); no cambia nada de lo de Google

const BUCKET_FPROV = 'documentos';   // el mismo almacén privado donde el escáner guarda las fotos

const SCOPE = 'https://www.googleapis.com/auth/drive';
const API = 'https://www.googleapis.com/drive/v3/files';
const CARPETA = 'application/vnd.google-apps.folder';
const ESPERA_MS = 15000;

const b64u = (x) => Buffer.from(x).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');

function cuenta() {
  const crudo = process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '';
  if (!crudo) return { error: 'Falta la variable GOOGLE_SERVICE_ACCOUNT_JSON en Vercel.' };
  let j;
  try { j = JSON.parse(crudo); } catch (e) { return { error: 'GOOGLE_SERVICE_ACCOUNT_JSON no es un JSON válido (pegue el archivo completo).' }; }
  if (!j.client_email || !j.private_key) return { error: 'GOOGLE_SERVICE_ACCOUNT_JSON no trae client_email o private_key.' };
  return { correo: j.client_email, llave: String(j.private_key).replace(/\\n/g, '\n') };
}

let _pase = { token: null, vence: 0 };
async function token(c) {
  if (_pase.token && _pase.vence > Date.now() + 60000) return _pase.token;
  const ahora = Math.floor(Date.now() / 1000);
  const cab = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const cuerpo = b64u(JSON.stringify({ iss: c.correo, scope: SCOPE, aud: 'https://oauth2.googleapis.com/token', iat: ahora, exp: ahora + 3600 }));
  const firma = b64u(crypto.createSign('RSA-SHA256').update(cab + '.' + cuerpo).sign(c.llave));
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + cab + '.' + cuerpo + '.' + firma,
    signal: AbortSignal.timeout(ESPERA_MS),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error('Google no aceptó las claves del robot: ' + (j.error_description || j.error || r.status));
  _pase = { token: j.access_token, vence: Date.now() + (j.expires_in || 3600) * 1000 };
  return _pase.token;
}

async function drive(c, metodo, ruta, query, cuerpo) {
  const t = await token(c);
  const url = API + ruta + '?supportsAllDrives=true&' + (query || '');
  const r = await fetch(url, {
    method: metodo,
    headers: Object.assign({ Authorization: 'Bearer ' + t }, cuerpo ? { 'Content-Type': 'application/json' } : {}),
    body: cuerpo ? JSON.stringify(cuerpo) : undefined,
    signal: AbortSignal.timeout(ESPERA_MS),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const m = (j.error && (j.error.message || j.error.status)) || r.status;
    const e = new Error('Drive respondió: ' + m); e.status = r.status; throw e;
  }
  return j;
}

// Sube un archivo a una carpeta (subida multipart: metadatos + contenido en una sola llamada)
async function subir(c, padre, nombre, mime, bytes) {
  const t = await token(c);
  const limite = 'erp' + crypto.randomBytes(8).toString('hex');
  const meta = JSON.stringify({ name: nombre, parents: [padre] });
  const cuerpo = Buffer.concat([
    Buffer.from('--' + limite + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + meta + '\r\n--' + limite + '\r\nContent-Type: ' + mime + '\r\n\r\n'),
    Buffer.from(bytes), Buffer.from('\r\n--' + limite + '--'),
  ]);
  const r = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name', {
    method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'multipart/related; boundary=' + limite }, body: cuerpo,
    signal: AbortSignal.timeout(25000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error('Drive respondió: ' + ((j.error && (j.error.message || j.error.status)) || r.status)); e.status = r.status; throw e; }
  return j;
}

// Reemplaza el contenido de un archivo que ya existe en Drive (así el Excel del mes se actualiza en el mismo archivo)
async function reemplazar(c, id, mime, bytes) {
  const t = await token(c);
  const r = await fetch('https://www.googleapis.com/upload/drive/v3/files/' + encodeURIComponent(id) + '?uploadType=media&supportsAllDrives=true&fields=id,name', {
    method: 'PATCH', headers: { Authorization: 'Bearer ' + t, 'Content-Type': mime }, body: bytes, signal: AbortSignal.timeout(25000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error('Drive respondió: ' + ((j.error && (j.error.message || j.error.status)) || r.status)); e.status = r.status; throw e; }
  return j;
}

// Baja un archivo del almacén privado de Supabase con la llave de servicio
async function bajar(bucket, ruta) {
  const r = await fetch((process.env.SUPABASE_URL || '') + '/storage/v1/object/' + bucket + '/' + ruta.split('/').map(encodeURIComponent).join('/'), {
    headers: { apikey: process.env.SUPABASE_SERVICE_KEY || '', Authorization: 'Bearer ' + (process.env.SUPABASE_SERVICE_KEY || '') },
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error('No se pudo leer ' + ruta + ' del almacén (' + r.status + ')');
  return Buffer.from(await r.arrayBuffer());
}

const limpioNombre = (t) => String(t == null ? '' : t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\w.\-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

// Copia las imágenes de una factura escaneada. Idempotente: lo que ya está en Drive no se vuelve a subir.
async function copiar(c, ses, id) {
  if (!/^[\w\-]{6,80}$/.test(String(id || ''))) return { status: 400, ok: false, error: 'Factura no válida.' };
  const r = (await G.sbGet('fprov_simplificado', 'id=eq.' + encodeURIComponent(id) + '&limit=1'))[0];
  if (!r) return { status: 200, ok: false, error: 'No se encontró la factura.' };
  if (r.usuario_id !== ses.erp_uid && ses.erp_rol !== 'superadmin') return { status: 403, ok: false, error: 'Solo quien subió la factura o el superadmin.' };
  const imgs = Array.isArray(r.imagenes) ? r.imagenes.filter((x) => x && x.path) : [];
  if (!imgs.length) return { status: 200, ok: false, error: 'La factura no tiene fotos guardadas.' };
  const cfg = (await G.sbGet('fprov_config', 'empresa_id=eq.' + encodeURIComponent(r.empresa_id) + '&limit=1'))[0] || {};
  if (!cfg.drive_carpeta_id) return { status: 200, ok: false, error: 'La carpeta de Drive de la empresa todavía no se ha creado (⚙ Configuración).' };
  const fecha = String(r.fecha_factura || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return { status: 200, ok: false, error: 'La factura no tiene fecha.' };

  const previo = (r.drive && typeof r.drive === 'object') ? r.drive : {};
  const fecPrev = (r.fec_drive && typeof r.fec_drive === 'object') ? r.fec_drive : {};
  // La carpeta de esta factura: la que ya tenía (las viejas siguen en la del día, sin mezclar), la de su FEC, o una subcarpeta nueva
  let d;
  if (previo.carpeta_id || fecPrev.carpeta_id) d = { id: previo.carpeta_id || fecPrev.carpeta_id };
  else {
    const t = await asegurar(c, cfg.drive_carpeta_id, 'Simplificado');
    const m = await asegurar(c, t.id, fecha.slice(0, 7));
    const dia = await asegurar(c, m.id, fecha.slice(8, 10));
    d = await carpetaFactura(c, dia.id, r.proveedor_nombre || r.proveedor_nombre_comercial || r.proveedor_cedula, r.consecutivo);
  }

  const hechos = Array.isArray(previo.archivos) ? previo.archivos.slice() : [];
  const base = fecha + '_' + (limpioNombre(r.proveedor_cedula) || 'sin-cedula') + '_' + (limpioNombre(r.consecutivo) || 'sin-numero');
  const falta = imgs.filter((x) => !hechos.some((h) => h.path === x.path));
  const errores = [];
  for (let i = 0; i < falta.length; i += 3) {
    await Promise.all(falta.slice(i, i + 3).map(async (x) => {
      try {
        const esPdf = x.tipo === 'pdf' || /\.pdf$/i.test(x.path);
        const nombre = base + (esPdf ? '.pdf' : '_foto-' + (x.pagina || (imgs.indexOf(x) + 1)) + '.jpg');
        const f = await subir(c, d.id, nombre, esPdf ? 'application/pdf' : 'image/jpeg', await bajar(BUCKET_FPROV, x.path));
        hechos.push({ path: x.path, id: f.id, nombre });
      } catch (e) { errores.push(String(e.message || e).slice(0, 200)); }
    }));
  }
  const drive = Object.assign({}, previo, { carpeta_id: d.id, archivos: hechos, copiado_en: errores.length ? previo.copiado_en || null : new Date().toISOString(), error: errores.length ? errores[0] : null });
  await G.sbPatch('fprov_simplificado', 'id=eq.' + encodeURIComponent(id), { drive }).catch(() => {});
  return { status: 200, ok: !errores.length, copiados: hechos.length, de: imgs.length, carpetaId: d.id, error: errores.length ? 'No se pudieron copiar ' + errores.length + ' archivo(s): ' + errores[0] : undefined };
}

// Subcarpeta de UNA factura dentro de la carpeta del día (Kia, 7-dic-2026): «<proveedor>_N-<número>».
// Así las facturas de un mismo día no quedan mezcladas. asegurar() la encuentra si ya existe.
function nombreCarpetaFactura(proveedor, numero) {
  return (limpioNombre(proveedor) || 'sin-proveedor') + '_N-' + (String(numero == null ? '' : numero).replace(/[^\w\-]+/g, '').slice(-20) || 'sin-numero');
}
async function carpetaFactura(c, diaId, proveedor, numero) {
  return asegurar(c, diaId, nombreCarpetaFactura(proveedor, numero));
}

const q = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

// Busca una carpeta por nombre dentro de otra; si no existe, la crea.
async function asegurar(c, padre, nombre) {
  const lista = await drive(c, 'GET', '',
    'corpora=allDrives&includeItemsFromAllDrives=true&fields=files(id,name)&pageSize=5&q='
    + encodeURIComponent("'" + q(padre) + "' in parents and name = '" + q(nombre) + "' and mimeType = '" + CARPETA + "' and trashed = false"));
  if (lista.files && lista.files.length) return { id: lista.files[0].id, nueva: false };
  const f = await drive(c, 'POST', '', 'fields=id', { name: nombre, mimeType: CARPETA, parents: [padre] });
  return { id: f.id, nueva: true };
}

const LIMPIO = /^[\wÁÉÍÓÚÑáéíóúñ .\-]{1,60}$/;

async function operar(body, rol, ses) {
  const c = cuenta();
  if (c.error) return { status: 200, ok: false, error: c.error, falta: 'GOOGLE_SERVICE_ACCOUNT_JSON' };
  const raiz = process.env.FPROV_DRIVE_RAIZ || '';
  if (!raiz) return { status: 200, ok: false, error: 'Falta la variable FPROV_DRIVE_RAIZ en Vercel (el id de la unidad compartida).', falta: 'FPROV_DRIVE_RAIZ' };
  const accion = String((body && body.accion) || '');
  const esSA = rol === 'superadmin';

  if (accion === 'probar') {
    if (!esSA) return { status: 403, ok: false, error: 'Solo el superadmin.' };
    // 1) Las claves sirven y el robot ve la raíz
    let info;
    try { info = await drive(c, 'GET', '/' + encodeURIComponent(raiz), 'fields=id,name,mimeType,capabilities(canAddChildren)'); }
    catch (e) {
      if (e.status === 404) return { status: 200, ok: false, error: 'El robot no ve esa unidad. Falta agregarlo como miembro de «Facturas ERP» (rol Administrador de contenido), o el id de FPROV_DRIVE_RAIZ está mal.', robot: c.correo };
      return { status: 200, ok: false, error: e.message, robot: c.correo };
    }
    const puede = !(info.capabilities && info.capabilities.canAddChildren === false);
    return { status: 200, ok: puede, robot: c.correo, raiz: { id: info.id, nombre: info.name },
      error: puede ? undefined : 'El robot ve la unidad pero no puede crear carpetas. Su rol debe ser «Administrador de contenido».' };
  }

  if (accion === 'empresa') {
    if (!esSA) return { status: 403, ok: false, error: 'Solo el superadmin.' };
    const nombre = String(body.nombre || '').trim();
    if (!LIMPIO.test(nombre)) return { status: 400, ok: false, error: 'Nombre de empresa no válido.' };
    const f = await asegurar(c, raiz, nombre);
    return { status: 200, ok: true, carpetaId: f.id, nueva: f.nueva };
  }

  if (accion === 'dia') {
    const emp = String(body.empresaCarpeta || '');
    const tipo = String(body.tipo || '');
    const fecha = String(body.fecha || '');
    if (!/^[\w\-]{10,80}$/.test(emp)) return { status: 400, ok: false, error: 'Falta la carpeta de la empresa.' };
    if (!['Simplificado', 'Electronicas'].includes(tipo)) return { status: 400, ok: false, error: 'Tipo no válido.' };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return { status: 400, ok: false, error: 'Fecha no válida (AAAA-MM-DD).' };
    const t = await asegurar(c, emp, tipo);
    const m = await asegurar(c, t.id, fecha.slice(0, 7));
    const d = await asegurar(c, m.id, fecha.slice(8, 10));
    return { status: 200, ok: true, carpetaId: d.id, mesId: m.id };
  }

  if (accion === 'copiar') {
    if (!ses || !ses.erp_uid) return { status: 401, ok: false, error: 'Falta iniciar sesión.' };
    return await copiar(c, ses, String(body.id || ''));
  }

  return { status: 400, ok: false, error: 'Acción desconocida.' };
}

// Página sencilla para la vuelta de Microsoft (la ve el superadmin en el navegador)
function pagina(res, ok, texto) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  const t = String(texto).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  return res.status(200).send('<!DOCTYPE html><meta charset="utf-8"><title>OneDrive · ERP CONCRE</title>'
    + '<div style="font-family:system-ui,sans-serif;max-width:520px;margin:60px auto;padding:24px;border:1px solid #ddd;border-radius:12px">'
    + '<h2 style="margin-top:0">' + (ok ? '✅ OneDrive conectado' : '⚠ No se pudo conectar OneDrive') + '</h2><p>' + t + '</p>'
    + '<p style="color:#666">Puede cerrar esta pestaña y volver al ERP.</p></div>');
}

// Todo lo de OneDrive. Devuelve true si atendió la petición.
async function oneDrive(req, res, body) {
  const qy = req.query || {};
  // 1) La vuelta de Microsoft después de que el superadmin autoriza (GET con ?code=…&state=… o ?error=…)
  if (req.method === 'GET' && (qy.code || qy.error) && qy.state) {
    const st = S.verificar(String(qy.state), process.env.SUPABASE_JWT_SECRET || '');
    if (!st || st.p !== 'onedrive') { pagina(res, false, 'El enlace venció o no es válido. Vuelva a pulsar «Conectar OneDrive» en el ERP.'); return true; }
    if (qy.error) { pagina(res, false, 'Microsoft respondió: ' + String(qy.error_description || qy.error).slice(0, 300)); return true; }
    try { const r = await OD.canjearCodigo(String(qy.code)); pagina(res, true, 'La copia se guardará en el OneDrive de ' + (r.cuenta || 'la cuenta autorizada') + '.'); }
    catch (e) { pagina(res, false, String((e && e.message) || e)); }
    return true;
  }
  // 2) El reloj externo (cron-job.org): ?accion=onedrive&llave=…
  const accion = String((body && body.accion) || qy.accion || '');
  const llave = process.env.FPROV_LLAVE_CRON || '';
  if (accion === 'onedrive' && llave && S.igual(String(qy.llave || req.headers['x-llave'] || ''), llave)) {
    res.status(200).json(await OD.sincronizar(module.exports));
    return true;
  }
  // 3) Botones del superadmin
  if (!/^onedrive_/.test(accion)) return false;
  const ses = S.sesionDe(req);
  if (!ses) { res.status(401).json({ ok: false, error: 'Falta iniciar sesión.' }); return true; }
  if (ses.erp_rol !== 'superadmin') { res.status(403).json({ ok: false, error: 'Solo el superadmin.' }); return true; }
  try {
    if (accion === 'onedrive_estado') { res.status(200).json(Object.assign({ ok: true }, await OD.estadoPublico())); return true; }
    if (accion === 'onedrive_url') {
      const cfg = OD.config();
      if (cfg.error) { res.status(200).json({ ok: false, error: cfg.error }); return true; }
      const state = S.firmar({ p: 'onedrive', erp_uid: ses.erp_uid, exp: Math.floor(Date.now() / 1000) + 900 }, process.env.SUPABASE_JWT_SECRET || '');
      res.status(200).json({ ok: true, url: OD.urlAutorizar(state) }); return true;
    }
    if (accion === 'onedrive_copiar') { res.status(200).json(await OD.sincronizar(module.exports)); return true; }
    res.status(400).json({ ok: false, error: 'Acción desconocida.' }); return true;
  } catch (e) { res.status(200).json({ ok: false, error: String((e && e.message) || e) }); return true; }
}

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  let _cuerpo = req.body;
  if (typeof _cuerpo === 'string') { try { _cuerpo = JSON.parse(_cuerpo); } catch (e) { _cuerpo = {}; } }
  if (await oneDrive(req, res, _cuerpo || {})) return;
  const ses = S.sesionDe(req);
  if (!ses) return res.status(401).json({ ok: false, error: 'Falta iniciar sesión.' });
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Use POST.' });
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  try {
    const out = await operar(body || {}, ses.erp_rol, ses);
    return res.status(out.status || 200).json(out);
  } catch (e) {
    return res.status(200).json({ ok: false, error: String((e && e.message) || e) });
  }
}

module.exports = handler;
module.exports.operar = operar;
module.exports.asegurar = asegurar;
module.exports.cuenta = cuenta;
module.exports.subir = subir;
module.exports.bajar = bajar;
module.exports.reemplazar = reemplazar;
module.exports.limpioNombre = limpioNombre;
module.exports.carpetaFactura = carpetaFactura;
module.exports.nombreCarpetaFactura = nombreCarpetaFactura;
module.exports.tokenGoogle = token;
