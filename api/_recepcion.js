// ══════════════════════════════════════════════════════════════════════════════
// GTI — WEB API DE RECEPCIÓN DE DOCUMENTOS (aceptar / aceptar parcial / rechazar
// las facturas que nos mandan los proveedores). Manual: «Web Api Recepción de
// documentos electrónicos V.1.4.0», enviado por GTI el 2-dic-2026.
//
// Corre SOLO en Vercel. Usa el mismo usuario, clave y número de cuenta generales
// de la empresa que ya usa el API de emisión (GTI_USUARIO_<EMPRESA>, etc.).
// La dirección base se deduce de GTI_URL_PRUEBAS / GTI_URL_PRODUCCION cambiando
// «ApiCargaFactura» por «ApiRecepcionDocs». Si GTI da otra dirección para
// producción, se crea GTI_URL_RECEPCION_PRODUCCION (o _PRUEBAS) y manda esa.
//
// Métodos:
//   pendientes(cred, desde, hasta)            Consulta/PendientesAceptacion       (POST, datos en encabezados)
//   procesados(cred, desde, hasta, accion)    Consulta/DocumentosProcesados       (POST, accion 1/2/3)
//   procesarDirecto(cred, {...})              Aceptacion/ProcesaDocumentoDirecto  (POST: sube XML+PDF y aplica la acción en UNA llamada)
//   procesarPendiente(cred, {...})            Aceptacion/ProcesaPendienteEspecifico (POST: acción sobre uno ya pendiente)
//   consultaXml(cred, consAcep, tipo)         Consulta/ConsultaXML                (1 factura pendiente, 2 XML enviado a Hacienda, 3 respuesta de Hacienda, 4 factura aceptada)
//
// Nunca devuelve ni registra usuario ni clave.
// ══════════════════════════════════════════════════════════════════════════════
const G = require('./_gti');

const ACCION = { aceptar: 1, parcial: 2, rechazar: 3 };
// Cómo se trata el IVA de la factura aceptada (CondImpuesto del manual)
const COND_IMPUESTO = { 1: 'Genera crédito IVA', 2: 'Genera crédito parcial del IVA', 3: 'Bienes de capital', 4: 'Gasto corriente no genera crédito', 5: 'Proporcionalidad' };
const ESPERA_MS = 25000;

function baseRecepcion(cred) {
  const amb = cred.ambiente === 'produccion' ? 'PRODUCCION' : 'PRUEBAS';
  const propia = process.env['GTI_URL_RECEPCION_' + amb];
  if (propia) return String(propia).trim().replace(/\/+$/, '').replace(/\/api$/i, '') + '/api';
  const u = String(cred.url || '').trim().replace(/\/+$/, '');
  const i = u.search(/\/(ApiCargaFactura|ServicioCargaFactura)(\/|$)/i);
  if (i < 0) throw new Error('No se pudo deducir la dirección del API de recepción desde GTI_URL_' + amb + '. Cree GTI_URL_RECEPCION_' + amb + '.');
  return u.slice(0, i) + '/ApiRecepcionDocs/api';
}

function b64(x) {
  if (x == null) return null;
  if (Buffer.isBuffer(x)) return x.toString('base64');
  return Buffer.from(String(x), 'utf8').toString('base64');
}

// Un solo lugar por donde sale todo hacia el API de recepción.
async function _llamar(cred, ruta, { metodo, encabezados, cuerpo }) {
  const url = baseRecepcion(cred) + '/' + ruta;
  const ctl = new AbortController();
  const reloj = setTimeout(() => ctl.abort(), ESPERA_MS);
  try {
    const h = Object.assign({ Accept: 'application/json, */*' }, encabezados || {});
    const init = { method: metodo || 'GET', headers: h, signal: ctl.signal };
    if (cuerpo) { h['Content-Type'] = 'application/json'; init.body = JSON.stringify(cuerpo); }
    const r = await fetch(url, init);
    const txt = await r.text();
    let datos;
    try { datos = txt ? JSON.parse(txt) : null; } catch (e) { datos = { crudo: txt.slice(0, 2000) }; }
    return { ok: r.ok, status: r.status, datos: G.sinSecretos(datos), texto: G.sinSecretos(txt), metodo: ruta };
  } catch (e) {
    return { ok: false, status: 0, datos: null, metodo: ruta, error: e.name === 'AbortError' ? 'GTI no contestó en 25 segundos' : G.sinSecretos(String(e.message || e)) };
  } finally { clearTimeout(reloj); }
}

// GTI contesta 405 a GET (probado el 7-dic): las consultas van por POST, con los datos en los encabezados como dice el manual.
const _cabCons = (cred) => ({ Usuario: String(cred.usuario), Clave: String(cred.clave), NumCuenta: String(cred.cuenta) });

function pendientes(cred, desde, hasta) {
  return _llamar(cred, 'Consulta/PendientesAceptacion', { metodo: 'POST', encabezados: Object.assign(_cabCons(cred), { FechaDesde: desde, FechaHasta: hasta }) });
}

function procesados(cred, desde, hasta, accion, cedulaProveedor) {
  const h = Object.assign(_cabCons(cred), { FechaDesde: desde, FechaHasta: hasta, Accion: String(accion || 1) });
  if (cedulaProveedor) h.Cedula = String(cedulaProveedor).replace(/\D/g, '');
  return _llamar(cred, 'Consulta/DocumentosProcesados', { metodo: 'POST', encabezados: h });
}

function consultaXml(cred, consecutivoAceptacion, tipo) {
  return _llamar(cred, 'Consulta/ConsultaXML', { metodo: 'POST', encabezados: Object.assign(_cabCons(cred), { ConsecutivoAcep: String(consecutivoAceptacion), TipoDocumento: String(tipo || 3) }) });
}

// PDF de una factura recibida (GTI arma uno genérico si el proveedor no mandó PDF). Devuelve Buffer o null.
async function obtenerPdf(cred, claveNumerica) {
  const r = await _llamar(cred, 'Consulta/ObtienePDF', { metodo: 'POST', encabezados: Object.assign(_cabCons(cred), { ClaveNumericaDoc: String(claveNumerica) }) });
  if (!r.ok) return null;
  const t = String(r.texto || '');
  const m = /JVBER[A-Za-z0-9+/=\r\n]{100,}/.exec(t);
  return m ? Buffer.from(m[0].replace(/\s/g, ''), 'base64') : null;
}

// Sube la factura del proveedor (XML obligatorio, PDF opcional) y le aplica la acción en una sola llamada.
function procesarDirecto(cred, o) {
  if (!o || !o.xml) throw new Error('Falta el XML de la factura.');
  const accion = Number(o.accion || 1);
  if (!(accion >= 1 && accion <= 3)) throw new Error('La acción debe ser 1 (aceptar), 2 (parcial) o 3 (rechazar).');
  if (accion !== 1 && !String(o.detalle || '').trim()) throw new Error('Para aceptar parcialmente o rechazar hay que indicar el motivo.');
  const cuerpo = {
    NumCuenta: String(cred.cuenta), UsuarioLogin: String(cred.usuario), ClaveLogin: String(cred.clave),
    AccionAceptacion: accion, DetalleAceptacion: String(o.detalle || '').slice(0, 160),
    XMLDocumento: b64(o.xml), XMLNombre: o.xmlNombre || 'factura.xml',
  };
  if (o.pdf) { cuerpo.PDFDocumento = b64(o.pdf); cuerpo.PDFNombre = o.pdfNombre || 'factura.pdf'; }
  if (o.codActividad) cuerpo.CodActividadCliente = String(o.codActividad);
  if (o.condImpuesto) {
    cuerpo.CondImpuesto = Number(o.condImpuesto);
    if ((cuerpo.CondImpuesto === 3 || cuerpo.CondImpuesto === 5) && o.factor != null) cuerpo.Factor = Number(o.factor);
  }
  return _llamar(cred, 'Aceptacion/ProcesaDocumentoDirecto', { metodo: 'POST', cuerpo });
}

function procesarPendiente(cred, o) {
  const accion = Number(o.accion || 1);
  if (accion !== 1 && !String(o.detalle || '').trim()) throw new Error('Para aceptar parcialmente o rechazar hay que indicar el motivo.');
  return _llamar(cred, 'Aceptacion/ProcesaPendienteEspecifico', { metodo: 'POST', cuerpo: {
    NumCuenta: String(cred.cuenta), Numcuenta: String(cred.cuenta), UsuarioLogin: String(cred.usuario), ClaveLogin: String(cred.clave),
    AccionAceptacion: accion, DetalleAceptacion: String(o.detalle || '').slice(0, 160),
    NumRegistro: o.idRegistro, ClaveDocumento: String(o.clave || '').replace(/\D/g, ''),
    // Cómo se trata el IVA (29-dic-2026): igual que en ProcesaDocumentoDirecto, para que la aceptación de una factura
    // que GTI ya tenía cargada lleve el mismo «Genera crédito IVA» que decidió finanzas.
    ...(o.condImpuesto ? { CondImpuesto: Number(o.condImpuesto) } : {}),
  } });
}

// Lee la respuesta de procesar: {Respuesta:"OK", ClaveDocumento, ConsAceptacion, ClaveAceptacion}
// Saca un XML de lo que devuelva ConsultaXML (puede venir crudo, dentro de un JSON o en base64)
function xmlDe(r) {
  if (!r) return null;
  const prueba = (v) => { if (typeof v !== 'string' || !v.trim()) return null; if (/^\s*</.test(v)) return v; try { const t = Buffer.from(v, 'base64').toString('utf8'); return /^\s*</.test(t) ? t : null; } catch (e) { return null; } };
  const t = String(r.texto || '');
  if (/^\s*</.test(t) && !/<html/i.test(t.slice(0, 200))) return t;
  let j = null; try { j = JSON.parse(t); } catch (e) { j = null; }
  if (typeof j === 'string') return prueba(j);
  if (j && typeof j === 'object') { for (const k of Object.keys(j)) { const x = prueba(j[k]); if (x) return x; } }
  return null;
}

function leerProceso(datos) {
  const d = (Array.isArray(datos) ? datos[0] : datos) || {};
  const resp = String(d.Respuesta || d.respuesta || d.Mensaje || d.mensaje || '');
  const cons = d.ConsAceptacion || d.ConsecutivoAceptacion || null;
  return { ok: /^ok$/i.test(resp.trim()) || !!cons, mensaje: resp, consecutivoAceptacion: cons, claveAceptacion: d.ClaveAceptacion || null, claveDocumento: d.ClaveDocumento || null };
}

module.exports = { obtenerPdf, xmlDe, ACCION, COND_IMPUESTO, baseRecepcion, pendientes, procesados, consultaXml, procesarDirecto, procesarPendiente, leerProceso };
