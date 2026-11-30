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

async function operar(body, rol) {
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

  return { status: 400, ok: false, error: 'Acción desconocida.' };
}

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const ses = S.sesionDe(req);
  if (!ses) return res.status(401).json({ ok: false, error: 'Falta iniciar sesión.' });
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Use POST.' });
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  try {
    const out = await operar(body || {}, ses.erp_rol);
    return res.status(out.status || 200).json(out);
  } catch (e) {
    return res.status(200).json({ ok: false, error: String((e && e.message) || e) });
  }
}

module.exports = handler;
module.exports.operar = operar;
module.exports.asegurar = asegurar;
