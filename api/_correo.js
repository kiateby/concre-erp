// ═════════════════════════════════════════════════════════════════════
// Envío de correo desde el servidor, con la API de Gmail y el MISMO robot de Google que ya usa Drive.
// Para que funcione, Google Workspace tiene que autorizar al robot a «enviar correo en nombre de» una cuenta
// (delegación en todo el dominio, solo el permiso gmail.send). Pasos en el documento de la Etapa E.
//
// Variables de entorno en Vercel:
//   GOOGLE_SERVICE_ACCOUNT_JSON   (la misma de Drive)
//   FPROV_CORREO_REMITENTE        la cuenta que figura como remitente, ej. factura@concrecr.com
// Sin librerías: firma con crypto y arma el mensaje MIME a mano.
// ═════════════════════════════════════════════════════════════════════
const crypto = require('crypto');
const b64u = (x) => Buffer.from(x).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');

function cuenta() {
  const crudo = process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '';
  if (!crudo) return { error: 'Falta la variable GOOGLE_SERVICE_ACCOUNT_JSON en Vercel.' };
  let j; try { j = JSON.parse(crudo); } catch (e) { return { error: 'GOOGLE_SERVICE_ACCOUNT_JSON no es un JSON válido.' }; }
  if (!j.client_email || !j.private_key) return { error: 'GOOGLE_SERVICE_ACCOUNT_JSON no trae client_email o private_key.' };
  return { correo: j.client_email, llave: String(j.private_key).replace(/\\n/g, '\n') };
}
const _pases = {};
const SCOPE_ENVIAR = 'https://www.googleapis.com/auth/gmail.send';
const SCOPE_LEER = 'https://www.googleapis.com/auth/gmail.readonly';
// Mover los correos ya tramitados a la carpeta «Facturas tramitadas AAAA» (Kia 29-dic-2026). Solo etiqueta y saca de la bandeja: nunca borra.
const SCOPE_MODIFICAR = 'https://www.googleapis.com/auth/gmail.modify';
async function token(c, sub, scope) {
  scope = scope || SCOPE_ENVIAR;
  const k = sub + '|' + scope; const p = _pases[k];
  if (p && p.vence > Date.now() + 60000) return p.token;
  const ahora = Math.floor(Date.now() / 1000);
  const cab = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const cuerpo = b64u(JSON.stringify({ iss: c.correo, sub, scope, aud: 'https://oauth2.googleapis.com/token', iat: ahora, exp: ahora + 3600 }));
  const firma = b64u(crypto.createSign('RSA-SHA256').update(cab + '.' + cuerpo).sign(c.llave));
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + cab + '.' + cuerpo + '.' + firma, signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    const m = j.error_description || j.error || r.status;
    const e = new Error(/unauthorized_client|unauthorized|not authorized|delegation/i.test(String(j.error || '') + ' ' + String(j.error_description || ''))
      ? 'Google no deja al robot ' + (scope === SCOPE_LEER ? 'leer el correo de ' : scope === SCOPE_MODIFICAR ? 'mover a carpetas los correos de ' : 'enviar correo como ') + sub + ': falta autorizar la delegación en todo el dominio con el permiso ' + scope.split('/').pop() + ' (' + m + ').'
      : 'Google no aceptó las claves del robot para ' + sub + ': ' + m);
    e.falta = 'delegacion'; throw e;
  }
  _pases[k] = { token: j.access_token, vence: Date.now() + (j.expires_in || 3600) * 1000 };
  return j.access_token;
}

const enc = (t) => /^[\x20-\x7E]*$/.test(t) ? t : '=?UTF-8?B?' + Buffer.from(t, 'utf8').toString('base64') + '?=';
const trozos = (b64) => b64.replace(/(.{76})/g, '$1\r\n');

// Arma el mensaje (texto + adjuntos). Se separa para poder probarlo sin red.
function armarMime({ desde, para, asunto, texto, adjuntos }) {
  const lim = 'erp' + crypto.randomBytes(10).toString('hex');
  const cab = ['From: ' + desde, 'To: ' + para.join(', '), 'Subject: ' + enc(asunto), 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="' + lim + '"', ''];
  let cuerpo = '--' + lim + '\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n' + trozos(Buffer.from(texto || '', 'utf8').toString('base64')) + '\r\n';
  for (const a of adjuntos || []) {
    const n = String(a.nombre || 'archivo').replace(/[\r\n"]/g, '');
    cuerpo += '--' + lim + '\r\nContent-Type: ' + (a.mime || 'application/octet-stream') + '; name="' + n + '"\r\nContent-Disposition: attachment; filename="' + n + '"\r\nContent-Transfer-Encoding: base64\r\n\r\n' + trozos(Buffer.from(a.bytes).toString('base64')) + '\r\n';
  }
  return cab.join('\r\n') + '\r\n' + cuerpo + '--' + lim + '--';
}

async function enviar({ para, asunto, texto, adjuntos }) {
  const desde = String(process.env.FPROV_CORREO_REMITENTE || '').trim();
  if (!desde) { const e = new Error('Falta la variable FPROV_CORREO_REMITENTE en Vercel (la cuenta desde la que se envían los correos).'); e.falta = 'FPROV_CORREO_REMITENTE'; throw e; }
  const lista = [...new Set((para || []).map((x) => String(x || '').trim().toLowerCase()).filter((x) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x)))];
  if (!lista.length) throw new Error('No hay a quién enviar el correo (ninguna dirección válida).');
  const c = cuenta(); if (c.error) { const e = new Error(c.error); e.falta = 'GOOGLE_SERVICE_ACCOUNT_JSON'; throw e; }
  const t = await token(c, desde);
  const raw = b64u(armarMime({ desde, para: lista, asunto, texto, adjuntos }));
  const r = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', { method: 'POST',
    headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: JSON.stringify({ raw }), signal: AbortSignal.timeout(30000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const m = (j.error && (j.error.message || j.error.status)) || r.status;
    const e = new Error(/has not been used|disabled|accessNotConfigured/i.test(String(m)) ? 'La API de Gmail no está activada en el proyecto de Google Cloud (' + m + ').' : 'Gmail respondió: ' + m);
    if (/has not been used|disabled|accessNotConfigured/i.test(String(m))) e.falta = 'gmail_api'; throw e;
  }
  return { ok: true, id: j.id, para: lista };
}
module.exports = { enviar, armarMime, cuenta, token, SCOPE_ENVIAR, SCOPE_LEER, SCOPE_MODIFICAR };
