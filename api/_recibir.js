// ═════════════════════════════════════════════════════════════════════════════════
// Etapa D (parte 1): leer el correo de factura@ y registrar las FACTURAS ELECTRÓNICAS RECIBIDAS.
//
// La lectura usa solo el permiso gmail.readonly: no borra, no marca ni contesta ningún correo.
// Aparte (Kia 29-dic-2026), archivarTramitadas() pasa a la carpeta «Facturas tramitadas AAAA» los correos cuyas facturas
// ya terminaron todo el proceso (permiso gmail.modify): solo les pone la etiqueta y los saca de la bandeja. Nunca borra.
// Un correo se guarda únicamente si pasa TODO el filtro:
//   1. trae un XML que es un comprobante electrónico (factura, nota de crédito o nota de débito) con clave de 50 dígitos
//   2. la clave es coherente con el XML (cédula del emisor, consecutivo y tipo de documento)
//   3. el receptor es la cédula de una de nuestras empresas, y el emisor es otro
//   4. Hacienda le aceptó la factura al proveedor (MensajeHacienda con la MISMA clave y Mensaje = 1).
//      Si falta esa respuesta se guarda aparte como «Sin aceptación de Hacienda» (no cuenta hasta que llegue o se apruebe a mano)
//   5. la clave no estaba registrada
// Todo lo demás se IGNORA: no se guarda nada y solo queda anotado, en una línea, en el resumen de la revisión.
// ═════════════════════════════════════════════════════════════════════════════════
const crypto = require('crypto');
const G = require('./_gti');
const D = require('./fprov-drive');
const M = require('./_correo');

const BUCKET = 'fact-comprobantes';
const MAX_XML_POR_CORREO = 6;
const MAX_BYTES_ADJUNTO = 3 * 1024 * 1024;
const MAX_IGNORADOS_EN_RESUMEN = 25;
const UMBRAL_AVISO_DIAS = 3;     // se avisa cuando faltan 3 días hábiles o menos para el plazo
const ESTADO_SIN_ACEPTACION = 'Sin aceptación de Hacienda';
const ESTADO_ESPERA = 'En espera: empresa no activa';

// ── Feriados de Costa Rica (no se trasladan desde 2025). Sirven para contar días hábiles. ──────────────
// 2026: calendario oficial del MTSS.  2027: según la ley (sin traslados). Hay que ampliar la lista cada año.
const FERIADOS = [
  '2026-01-01', '2026-04-02', '2026-04-03', '2026-04-11', '2026-05-01', '2026-07-25', '2026-08-02', '2026-08-15', '2026-08-31', '2026-09-15', '2026-12-01', '2026-12-25',
  '2027-01-01', '2027-03-25', '2027-03-26', '2027-04-11', '2027-05-01', '2027-07-25', '2027-08-02', '2027-08-15', '2027-08-31', '2027-09-15', '2027-12-01', '2027-12-25',
];
const ULTIMO_ANO_CON_FERIADOS = 2027;
const fechaValida = (t) => /^\d{4}-\d{2}-\d{2}$/.test(String(t || ''));
function sumarDias(f, n) { const d = new Date(f + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function esHabil(f) { const d = new Date(f + 'T00:00:00Z').getUTCDay(); return d !== 0 && d !== 6 && FERIADOS.indexOf(f) < 0; }
// Plazo para aceptar o rechazar: los primeros 8 días hábiles del MES SIGUIENTE al de la factura (DGT-R-063-2018).
function plazoAceptacion(fechaEmision) {
  const f = String(fechaEmision || '').slice(0, 10);
  if (!fechaValida(f)) return null;
  let a = Number(f.slice(0, 4)), m = Number(f.slice(5, 7)) + 1;
  if (m === 13) { a++; m = 1; }
  let dia = a + '-' + String(m).padStart(2, '0') + '-01', n = 0;
  for (let i = 0; i < 40; i++) { if (esHabil(dia)) { n++; if (n === 8) return dia; } dia = sumarDias(dia, 1); }
  return null;
}
// Días hábiles que faltan desde hoy hasta el límite (0 = hoy es el último día; negativo = ya pasó)
function habilesRestantes(limite, hoy) {
  if (!fechaValida(limite) || !fechaValida(hoy)) return null;
  if (limite === hoy) return 0;
  const sentido = limite > hoy ? 1 : -1;
  let n = 0, d = hoy;
  for (let i = 0; i < 800 && d !== limite; i++) { d = sumarDias(d, sentido); if (esHabil(d)) n += sentido; }
  return n;
}
const hoyCR = (ahora) => new Date((ahora || new Date()).getTime() - 6 * 3600000).toISOString().slice(0, 10);

// ── Lectura del XML (sin librerías: se busca por nombre de etiqueta, con o sin prefijo de espacio de nombres) ──
const decodificar = (t) => String(t == null ? '' : t).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (x, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (x, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, '&');
function limpiar(xml) { return String(xml || '').replace(/^﻿/, '').replace(/<\?xml[^>]*\?>/g, '').replace(/<!--[\s\S]*?-->/g, ''); }
function raiz(xml) { const m = /<([A-Za-z_][\w.\-]*:)?([A-Za-z_][\w.\-]*)/.exec(limpiar(xml)); return m ? m[2] : ''; }
function bloque(xml, nombre, desde) {
  const re = new RegExp('<(?:[\\w.\\-]+:)?' + nombre + '(?:\\s[^>]*)?>', 'g');
  re.lastIndex = desde || 0;
  const a = re.exec(xml); if (!a) return null;
  const ini = a.index + a[0].length;
  const cierre = new RegExp('</(?:[\\w.\\-]+:)?' + nombre + '\\s*>', 'g'); cierre.lastIndex = ini;
  const b = cierre.exec(xml); if (!b) return null;
  return xml.slice(ini, b.index);
}
const valor = (xml, nombre) => { const b = xml ? bloque(xml, nombre) : null; return b == null ? '' : decodificar(b.replace(/<[^>]*>/g, '')).trim(); };
const soloCifras = (t) => String(t || '').replace(/\D/g, '').replace(/^0+/, '');

const TIPOS_RAIZ = { FacturaElectronica: 'FE', NotaCreditoElectronica: 'NC', NotaDebitoElectronica: 'ND' };
const TIPO_EN_CLAVE = { '01': 'FE', '02': 'ND', '03': 'NC' };
const RAICES_CONOCIDAS = { TiqueteElectronico: 'tiquete', FacturaElectronicaCompra: 'factura de compra', FacturaElectronicaExportacion: 'factura de exportación', ReciboElectronicoPago: 'recibo de pago', MensajeReceptor: 'mensaje receptor' };

// Lee un XML y dice qué es. Nunca lanza: si no sirve devuelve {clase:'otro', motivo}.
function analizarXml(texto) {
  const x = limpiar(texto), r = raiz(x);
  if (!r) return { clase: 'otro', motivo: 'no es un XML' };
  if (r === 'MensajeHacienda') {
    const clave = valor(x, 'Clave').replace(/\s/g, '');
    return { clase: 'respuesta', clave, mensaje: valor(x, 'Mensaje'), detalle: valor(x, 'DetalleMensaje').slice(0, 500), cedulaEmisor: soloCifras(valor(x, 'NumeroCedulaEmisor')), cedulaReceptor: soloCifras(valor(x, 'NumeroCedulaReceptor')) };
  }
  const tipo = TIPOS_RAIZ[r];
  if (!tipo) return { clase: 'otro', motivo: RAICES_CONOCIDAS[r] ? ('es ' + RAICES_CONOCIDAS[r] + ', no una factura recibida') : 'XML que no es un comprobante de Hacienda (' + String(r).slice(0, 40) + ')' };
  const emisor = bloque(x, 'Emisor'), receptor = bloque(x, 'Receptor'), resumen = bloque(x, 'ResumenFactura') || '';
  const moneda = valor(bloque(resumen, 'CodigoTipoMoneda') || resumen, 'CodigoMoneda') || 'CRC';
  const total = Number(valor(resumen, 'TotalComprobante')), impuesto = Number(valor(resumen, 'TotalImpuesto'));
  return {
    clase: 'comprobante', tipo, clave: valor(x, 'Clave').replace(/\s/g, ''), consecutivo: valor(x, 'NumeroConsecutivo'), fecha: valor(x, 'FechaEmision'),
    emisorNombre: valor(emisor, 'Nombre'), emisorCedula: soloCifras(valor(bloque(emisor || '', 'Identificacion'), 'Numero')),
    receptorNombre: valor(receptor, 'Nombre'), receptorCedula: soloCifras(valor(bloque(receptor || '', 'Identificacion'), 'Numero')),
    moneda: String(moneda).toUpperCase().slice(0, 3), total: isFinite(total) ? total : null, impuesto: isFinite(impuesto) ? impuesto : null,
  };
}

// Revisa un comprobante contra las reglas del filtro. Devuelve {ok, motivo, empresa}.
function validarComprobante(c, empresas) {
  if (!/^\d{50}$/.test(c.clave || '')) return { ok: false, motivo: 'la clave no tiene 50 dígitos' };
  if (TIPO_EN_CLAVE[c.clave.slice(29, 31)] !== c.tipo) return { ok: false, motivo: 'el tipo de documento no coincide con la clave' };
  if (soloCifras(c.clave.slice(9, 21)) !== c.emisorCedula) return { ok: false, motivo: 'la cédula del emisor no coincide con la clave' };
  if (c.consecutivo && c.consecutivo !== c.clave.slice(21, 41)) return { ok: false, motivo: 'el consecutivo no coincide con la clave' };
  if (!c.receptorCedula) return { ok: false, motivo: 'no trae receptor' };
  const emp = (empresas || []).find((e) => soloCifras(e.identificacion) && soloCifras(e.identificacion) === c.receptorCedula);
  if (!emp) return { ok: false, motivo: 'el receptor no es una de nuestras empresas (' + c.receptorCedula + ')' };
  if (c.emisorCedula === c.receptorCedula) return { ok: false, motivo: 'el emisor es la misma empresa que recibe' };
  if (!fechaValida(String(c.fecha || '').slice(0, 10))) return { ok: false, motivo: 'fecha de emisión no válida' };
  return { ok: true, empresa: emp };
}

// Con todo lo que trajo un correo, decide qué se guarda. PURA: no toca la red (se prueba sola).
//   xmls = [{nombre, texto}], pdfs = [{nombre, bytes}]
function evaluarAdjuntos(xmls, pdfs, empresas) {
  const out = { comprobantes: [], respuestas: [], ignorados: [], clavesVistas: [] };
  const lista = (xmls || []).map((a) => Object.assign({ nombre: a.nombre, texto: a.texto }, analizarXml(a.texto)));
  for (const a of lista) if (a.clase === 'respuesta') out.respuestas.push(a);
  const comps = lista.filter((a) => a.clase === 'comprobante');
  for (const a of lista) if (a.clase === 'otro') out.ignorados.push((a.nombre || 'XML') + ': ' + a.motivo);
  for (const c of comps) {
    out.clavesVistas.push(c.clave);
    const v = validarComprobante(c, empresas);
    if (!v.ok) { out.ignorados.push((c.nombre || 'XML') + ': ' + v.motivo); continue; }
    const resp = out.respuestas.find((r) => r.clave === c.clave);
    c.empresa = v.empresa;
    c.hacienda = resp ? { mensaje: resp.mensaje, detalle: resp.detalle, aceptada: resp.mensaje === '1', xml: resp.texto } : null;
    if (c.hacienda && !c.hacienda.aceptada) { out.ignorados.push((c.nombre || 'XML') + ': Hacienda no aceptó la factura al proveedor (mensaje ' + (resp.mensaje || '?') + ')'); continue; }
    c.pdf = comps.length === 1 && pdfs && pdfs.length ? pdfs[0] : null;   // con varias facturas en un correo no se sabe cuál PDF es de cuál
    out.comprobantes.push(c);
  }
  return out;
}

// ── Gmail (solo lectura) ──────────────────────────────────────────────────────────────────────
function buzon() { return String(process.env.FPROV_CORREO_BUZON || process.env.FPROV_CORREO_REMITENTE || '').trim(); }
async function gmail(c, ruta, query) {
  const sub = buzon();
  if (!sub) { const e = new Error('Falta la variable FPROV_CORREO_REMITENTE en Vercel (la cuenta cuyo correo se lee, ej. factura@concrecr.com).'); e.falta = 'FPROV_CORREO_REMITENTE'; throw e; }
  const t = await M.token(c, sub, M.SCOPE_LEER);
  const r = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/' + ruta + (query ? '?' + query : ''), { headers: { Authorization: 'Bearer ' + t }, signal: AbortSignal.timeout(20000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const m = (j.error && (j.error.message || j.error.status)) || r.status;
    const e = new Error(/has not been used|disabled|accessNotConfigured/i.test(String(m)) ? 'La API de Gmail no está activada en el proyecto de Google Cloud (' + m + ').'
      : r.status === 403 || r.status === 401 ? 'Google no dejó leer el correo: falta autorizar el permiso gmail.readonly en la delegación (' + m + ').' : 'Gmail respondió: ' + m);
    if (/has not been used|disabled|accessNotConfigured/i.test(String(m))) e.falta = 'gmail_api'; else if (r.status === 403 || r.status === 401) e.falta = 'delegacion';
    e.transitorio = r.status >= 500 || r.status === 429; throw e;
  }
  return j;
}
async function listarIds(c, q, tope) {
  const ids = []; let pagina = '';
  for (let i = 0; i < 5; i++) {
    const j = await gmail(c, 'messages', 'maxResults=100&q=' + encodeURIComponent(q) + (pagina ? '&pageToken=' + encodeURIComponent(pagina) : ''));
    for (const m of j.messages || []) ids.push(m.id);
    pagina = j.nextPageToken || ''; if (!pagina || ids.length >= (tope || 400)) break;
  }
  return ids;   // del más nuevo al más viejo
}
function partes(p, acc) {
  acc = acc || [];
  if (!p) return acc;
  if (p.filename && p.body && (p.body.attachmentId || p.body.data)) acc.push({ nombre: p.filename, mime: String(p.mimeType || '').toLowerCase(), id: p.body.attachmentId || null, data: p.body.data || null, tam: p.body.size || 0 });
  for (const h of p.parts || []) partes(h, acc);
  return acc;
}
const cabecera = (msg, n) => { const h = ((msg.payload && msg.payload.headers) || []).find((x) => String(x.name).toLowerCase() === n); return h ? String(h.value || '') : ''; };
const esXml = (a) => /\.xml$/i.test(a.nombre) || /^(application|text)\/xml$/.test(a.mime);
const esPdf = (a) => /\.pdf$/i.test(a.nombre) || a.mime === 'application/pdf';
const deB64u = (s) => Buffer.from(String(s || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64');
async function bajarAdjunto(c, idMsg, a) {
  if (a.data) return deB64u(a.data);
  const j = await gmail(c, 'messages/' + encodeURIComponent(idMsg) + '/attachments/' + encodeURIComponent(a.id));
  return deB64u(j.data);
}

// Lee un correo y devuelve lo evaluado (sin guardar nada)
async function leerCorreo(c, id, empresas, opc) {
  const msg = await gmail(c, 'messages/' + encodeURIComponent(id), 'format=full');
  const adj = partes(msg.payload), xs = adj.filter(esXml), ps = adj.filter(esPdf);
  const info = { id, de: cabecera(msg, 'from').slice(0, 120), asunto: cabecera(msg, 'subject').slice(0, 120), ms: Number(msg.internalDate) || 0, xmls: xs.length };
  if (!xs.length) return Object.assign(info, { evaluado: { comprobantes: [], respuestas: [], ignorados: ['sin XML adjunto'] } });
  const xmls = [];
  for (const a of xs.slice(0, MAX_XML_POR_CORREO)) {
    if (a.tam > MAX_BYTES_ADJUNTO) { xmls.push({ nombre: a.nombre, texto: '' }); continue; }
    xmls.push({ nombre: a.nombre, texto: (await bajarAdjunto(c, id, a)).toString('utf8') });
  }
  let pdfs = [];
  if (!(opc && opc.sinPdf)) for (const a of ps.slice(0, 1)) if (a.tam <= MAX_BYTES_ADJUNTO) pdfs.push({ nombre: a.nombre, bytes: await bajarAdjunto(c, id, a) });
  return Object.assign(info, { evaluado: evaluarAdjuntos(xmls, pdfs, empresas) });
}

// ── Guardar ──────────────────────────────────────────────────────────────────────────────────
const idRec = () => 'rec' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
const rutaBucket = (emp, clave, nombre) => 'recibidas/' + emp + '/' + clave + '/' + nombre;
function estadoPara(c) {
  if (!c.hacienda || !c.hacienda.aceptada) return ESTADO_SIN_ACEPTACION;
  return c.empresa.activa ? 'Pendiente' : ESTADO_ESPERA;
}
async function evento(emp, id, tipo, detalle) {
  try { await G.sbInsert('fprov_eventos', [{ empresa_id: emp, tabla: 'fprov_recibidas', registro_id: id, tipo, detalle: String(detalle || '').slice(0, 300) }]); } catch (e) { /* la bitácora no frena nada */ }
}
// Otro correo con la misma factura (reenvío del proveedor o la respuesta de Hacienda aparte): se anota para moverlo también
// a «Facturas tramitadas» cuando la factura termine. No cambia nada más de la factura.
async function anotarCorreo(previa, gmailId) {
  if (!previa || !gmailId || previa.gmail_id === gmailId) return;
  const arch = Object.assign({}, previa.archivos || {}), extra = Array.isArray(arch.correos_extra) ? arch.correos_extra.slice() : [];
  if (extra.indexOf(gmailId) >= 0 || extra.length >= 10) return;
  extra.push(gmailId); arch.correos_extra = extra;
  try { await G.sbPatch('fprov_recibidas', 'id=eq.' + encodeURIComponent(previa.id), { archivos: arch }); previa.archivos = arch; } catch (e) { /* no frena la lectura */ }
}
async function guardarComprobante(c, correo) {
  const previa = (await G.sbGet('fprov_recibidas', 'clave=eq.' + encodeURIComponent(c.clave) + '&limit=1'))[0];
  const emp = c.empresa.id, ruta = (n) => rutaBucket(emp, c.clave, n);
  if (previa) {
    await anotarCorreo(previa, correo && correo.id);
    // Ya estaba: solo se aprovecha si estaba apartada y ahora llegó la aceptación de Hacienda
    if (previa.estado === ESTADO_SIN_ACEPTACION && c.hacienda && c.hacienda.aceptada) {
      const arch = Object.assign({}, previa.archivos || {});
      if (c.hacienda.xml) { await G.sbSubir(BUCKET, ruta('respuesta.xml'), Buffer.from(c.hacienda.xml, 'utf8'), 'application/xml'); arch.respuesta = { ruta: ruta('respuesta.xml') }; }
      await G.sbPatch('fprov_recibidas', 'id=eq.' + encodeURIComponent(previa.id), { estado: estadoPara(c), hacienda_emisor: { mensaje: c.hacienda.mensaje, detalle: c.hacienda.detalle, en: new Date().toISOString() }, archivos: arch, actualizado: new Date().toISOString() });
      await evento(emp, previa.id, 'recibida', 'Llegó la aceptación de Hacienda al proveedor; la factura pasa a la lista normal.');
      return { accion: 'actualizada', id: previa.id };
    }
    return { accion: 'ignorada', motivo: 'la clave ya estaba registrada' };
  }
  const archivos = {};
  await G.sbSubir(BUCKET, ruta('factura.xml'), Buffer.from(c.texto, 'utf8'), 'application/xml'); archivos.xml = { ruta: ruta('factura.xml') };
  if (c.hacienda && c.hacienda.xml) { await G.sbSubir(BUCKET, ruta('respuesta.xml'), Buffer.from(c.hacienda.xml, 'utf8'), 'application/xml'); archivos.respuesta = { ruta: ruta('respuesta.xml') }; }
  if (c.pdf) { await G.sbSubir(BUCKET, ruta('factura.pdf'), c.pdf.bytes, 'application/pdf'); archivos.pdf = { ruta: ruta('factura.pdf') }; }
  const fecha = String(c.fecha).slice(0, 10);
  const fila = {
    id: idRec(), empresa_id: emp, clave: c.clave, consecutivo: c.consecutivo || c.clave.slice(21, 41), emisor_cedula: c.emisorCedula, emisor_nombre: c.emisorNombre,
    fecha_emision: c.fecha, moneda: c.moneda, total: c.total, impuesto: c.impuesto, tipo_doc: c.tipo, receptor_cedula: c.receptorCedula, receptor_nombre: c.receptorNombre,
    estado: estadoPara(c), gmail_id: correo.id, archivos, fecha_recepcion: correo.ms ? new Date(correo.ms).toISOString() : new Date().toISOString(), fecha_limite: plazoAceptacion(fecha),
    hacienda_emisor: c.hacienda ? { mensaje: c.hacienda.mensaje, detalle: c.hacienda.detalle, en: new Date().toISOString() } : null,
  };
  const [ins] = await G.sbInsert('fprov_recibidas', [fila]);
  await evento(emp, fila.id, 'recibida', 'Llegó por correo (' + c.tipo + ' ' + fila.consecutivo + ' de ' + (c.emisorNombre || c.emisorCedula) + ') · ' + fila.estado);
  return { accion: 'guardada', id: fila.id, estado: fila.estado, empresa: emp, fila: ins || fila };
}
// Respuesta de Hacienda que llega en un correo aparte, sin la factura
async function guardarRespuesta(r, empresas, correo) {
  if (r.mensaje !== '1') return { accion: 'ignorada', motivo: 'Hacienda no aceptó (mensaje ' + (r.mensaje || '?') + ')' };
  const previa = (await G.sbGet('fprov_recibidas', 'clave=eq.' + encodeURIComponent(r.clave) + '&limit=1'))[0];
  if (!previa) return { accion: 'ignorada', motivo: 'respuesta de Hacienda de una factura que no tenemos' };
  await anotarCorreo(previa, correo && correo.id);
  if (previa.estado !== ESTADO_SIN_ACEPTACION) return { accion: 'ignorada', motivo: 'la factura ya tenía su aceptación' };
  const emp = (empresas || []).find((e) => e.id === previa.empresa_id);
  const arch = Object.assign({}, previa.archivos || {});
  const ruta = rutaBucket(previa.empresa_id, r.clave, 'respuesta.xml');
  await G.sbSubir(BUCKET, ruta, Buffer.from(r.texto, 'utf8'), 'application/xml'); arch.respuesta = { ruta };
  await G.sbPatch('fprov_recibidas', 'id=eq.' + encodeURIComponent(previa.id), { estado: emp && emp.activa === false ? ESTADO_ESPERA : 'Pendiente', hacienda_emisor: { mensaje: r.mensaje, detalle: r.detalle, en: new Date().toISOString() }, archivos: arch, actualizado: new Date().toISOString() });
  await evento(previa.empresa_id, previa.id, 'recibida', 'Llegó la aceptación de Hacienda al proveedor; la factura pasa a la lista normal.');
  return { accion: 'actualizada', id: previa.id };
}

// ── Drive: copia de los archivos de las recibidas (con lo que haya en el almacén) ─────────────────────
async function copiarADrive(c, cfg, fila) {
  if (!cfg || !cfg.drive_carpeta_id) return { espera: true };
  const arch = fila.archivos || {}, prev = arch.drive && typeof arch.drive === 'object' ? arch.drive : {};
  const fecha = String(fila.fecha_emision || '').slice(0, 10);
  if (!fechaValida(fecha)) throw new Error('la factura no tiene fecha');
  // Carpeta de esta factura: la que ya tenía (las viejas siguen en la del día), o una subcarpeta por factura dentro del día (Kia, 7-dic-2026)
  let d;
  if (prev.carpeta_id) d = { id: prev.carpeta_id };
  else {
    const t = await D.asegurar(c, cfg.drive_carpeta_id, 'Electronicas'), m = await D.asegurar(c, t.id, fecha.slice(0, 7)), dia = await D.asegurar(c, m.id, fecha.slice(8, 10));
    d = await D.carpetaFactura(c, dia.id, fila.emisor_nombre || fila.emisor_cedula, fila.consecutivo);
  }
  const base = fecha + '_' + (D.limpioNombre(fila.emisor_cedula) || 'sin-cedula') + '_' + (D.limpioNombre(fila.consecutivo) || 'sin-numero');
  const piezas = [['xml', '.xml', 'application/xml'], ['respuesta', '-respuesta.xml', 'application/xml'], ['pdf', '.pdf', 'application/pdf'],
    ['aceptacion', '-aceptacion.xml', 'application/xml'], ['aceptacion_resp', '-aceptacion-respuesta.xml', 'application/xml']];   // constancia de NUESTRA aceptación (la baja _aceptar.js)
  const nuevo = Object.assign({}, prev, { carpeta_id: d.id }); let error = null;
  for (const [k, ext, mime] of piezas) {
    const a = arch[k]; if (!a || !a.ruta || (prev[k] && prev[k + '_ruta'] === a.ruta)) continue;
    try { const f = await D.subir(c, d.id, base + ext, mime, await D.bajar(BUCKET, a.ruta)); nuevo[k] = f.id; nuevo[k + '_ruta'] = a.ruta; }
    catch (e) { error = String(e.message || e).slice(0, 200); }
  }
  nuevo.error = error; if (!error) nuevo.copiado_en = new Date().toISOString();
  await G.sbPatch('fprov_recibidas', 'id=eq.' + encodeURIComponent(fila.id), { archivos: Object.assign({}, arch, { drive: nuevo }), actualizado: new Date().toISOString() });
  if (error) throw new Error(error);
  return { ok: true };
}
const faltaDrive = (f) => { const a = f.archivos || {}; return !(a.drive && a.drive.copiado_en); };

// ── Plazos: avisos por la campana y por correo ─────────────────────────────────────────────────────
function textoPlazo(emp, filas, tipo, hoy) {
  const n = filas.length;
  const lim = filas.map((f) => f.fecha_limite).sort()[0];
  const dias = habilesRestantes(lim, hoy);
  const titulo = (tipo === 'vencida' ? '⏰ Plazo vencido' : '⏳ Plazo por vencer') + ' · facturas recibidas · ' + (emp.nombre_comercial || emp.id);
  const cola = filas.slice(0, 5).map((f) => '• ' + (f.emisor_nombre || f.emisor_cedula || 'proveedor') + ' N° ' + String(f.consecutivo || '').slice(-10) + ' (' + (f.moneda === 'USD' ? '$' : '₡') + Number(f.total || 0).toLocaleString('es-CR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ')').join('\n');
  const msg = (tipo === 'vencida'
    ? n + (n === 1 ? ' factura recibida pasó' : ' facturas recibidas pasaron') + ' el plazo para aceptarse o rechazarse (venció el ' + lim + ').'
    : n + (n === 1 ? ' factura recibida está' : ' facturas recibidas están') + ' por vencer: el plazo es el ' + lim + (dias === 0 ? ' (hoy es el último día)' : ' (' + dias + (dias === 1 ? ' día hábil' : ' días hábiles') + ').')) + '\n' + cola + (n > 5 ? '\n… y ' + (n - 5) + ' más.' : '') + '\nEntre a Facturas de Proveedores → Electrónicas recibidas.';
  return { titulo, msg };
}
async function avisarPlazos(empresas, destinos, hoy, resumen) {
  const filas = await G.sbGet('fprov_recibidas', 'estado=eq.Pendiente&fecha_limite=not.is.null&order=fecha_limite.asc&limit=500');
  for (const emp of empresas) {
    const mias = filas.filter((f) => f.empresa_id === emp.id);
    for (const tipo of ['vencida', 'cerca']) {
      const grupo = mias.filter((f) => {
        const d = habilesRestantes(f.fecha_limite, hoy); if (d == null) return false;
        const ya = f.alerta_plazo;
        return tipo === 'vencida' ? (d < 0 && ya !== 'vencida') : (d >= 0 && d <= UMBRAL_AVISO_DIAS && !ya);
      });
      if (!grupo.length) continue;
      const a = textoPlazo(emp, grupo, tipo, hoy); let llego = 0;
      for (const u of destinos) {
        try { await G.sbInsert('notificaciones', [{ id: 'n' + Date.now() + Math.floor(Math.random() * 1e6), uid: u.id, icon: tipo === 'vencida' ? '⏰' : '⏳', title: a.titulo, msg: a.msg, read: false, created_at: new Date().toISOString() }]); llego++; }
        catch (e) { resumen.errores.push('campana: ' + String(e.message || e).slice(0, 120)); }
      }
      const correos = destinos.map((u) => u.email).filter(Boolean);
      if (correos.length) { try { await M.enviar({ para: correos, asunto: a.titulo, texto: a.msg }); resumen.correos++; } catch (e) { resumen.errores.push('correo: ' + String(e.message || e).slice(0, 160)); } }
      if (llego) {
        for (const f of grupo) await G.sbPatch('fprov_recibidas', 'id=eq.' + encodeURIComponent(f.id), { alerta_plazo: tipo, alerta_plazo_en: new Date().toISOString() }).catch(() => {});
        resumen.avisos_plazo += grupo.length;
      }
    }
  }
}

// ── La revisión completa ──────────────────────────────────────────────────────────────────────
// opc: { t0, presupuesto (ms), maxCorreos, ahora }
async function revisarCorreo(opc) {
  opc = opc || {};
  const t0 = opc.t0 || Date.now(), presupuesto = opc.presupuesto != null ? opc.presupuesto : 7000, maxCorreos = opc.maxCorreos || Number(process.env.FPROV_MAX_CORREOS) || 8;
  const resumen = { revisados: 0, guardadas: 0, actualizadas: 0, sin_aceptacion: 0, duplicadas: 0, ignorados: [], n_ignorados: 0, pendientes: 0, drive: 0, drive_pendiente: 0, avisos_plazo: 0, correos: 0, errores: [], falta: null, en: new Date().toISOString() };
  const c = D.cuenta(); if (c.error) { resumen.errores.push(c.error); resumen.falta = 'GOOGLE_SERVICE_ACCOUNT_JSON'; return resumen; }
  let est = (await G.sbGet('fprov_correo_estado', 'id=eq.principal&limit=1'))[0];
  if (!est) {
    const desde = new Date(new Date(hoyCR(opc.ahora) + 'T00:00:00-06:00').getTime()).toISOString();
    est = (await G.sbInsert('fprov_correo_estado', [{ id: 'principal', desde }]))[0];
  }
  const empresas = await G.sbGet('fact_empresas', 'select=id,nombre_comercial,identificacion,activa&order=orden.asc');
  const cfgs = await G.sbGet('fprov_config', 'select=empresa_id,drive_carpeta_id');
  const sa = (await G.sbGet('usuarios', 'rol=eq.superadmin&select=id,email,nombre,estado')).filter((u) => String(u.estado || 'activo').trim().toLowerCase() === 'activo');
  let cursor = Number(est.cursor_ms) || 0, cursorIds = Array.isArray(est.cursor_ids) ? est.cursor_ids.slice() : [];
  const desdeMs = new Date(est.desde).getTime();
  const base = Math.max(desdeMs, cursor ? cursor - 2000 : 0);

  try {
    const ids = (await listarIds(c, 'has:attachment filename:xml -in:sent -in:drafts after:' + Math.floor(base / 1000))).reverse();   // del más viejo al más nuevo
    let hechos = 0;
    for (const id of ids) {
      if (cursorIds.indexOf(id) >= 0) continue;
      if (hechos >= maxCorreos || Date.now() - t0 >= presupuesto * 0.8) { resumen.pendientes++; continue; }
      let correo;
      try { correo = await leerCorreo(c, id, empresas); }
      catch (e) { resumen.errores.push('Correo ' + id + ': ' + String(e.message || e).slice(0, 160)); if (e.falta) resumen.falta = e.falta; resumen.pendientes += 1; break; }
      if (correo.ms && correo.ms < desdeMs) { continue; }   // llegó antes de «desde»: no se lee
      hechos++; resumen.revisados++;
      const ev = correo.evaluado, anotar = (m) => { resumen.n_ignorados++; if (resumen.ignorados.length < MAX_IGNORADOS_EN_RESUMEN) resumen.ignorados.push({ de: correo.de, asunto: correo.asunto, motivo: m }); };
      let fallo = false;
      for (const motivo of ev.ignorados) anotar(motivo);
      for (const comp of ev.comprobantes) {
        try {
          const r = await guardarComprobante(comp, correo);
          if (r.accion === 'guardada') {
            resumen.guardadas++; if (r.estado === ESTADO_SIN_ACEPTACION) resumen.sin_aceptacion++;
            const cfg = cfgs.find((x) => x.empresa_id === r.empresa);
            if (cfg && cfg.drive_carpeta_id && Date.now() - t0 < presupuesto * 0.85) { try { await copiarADrive(c, cfg, r.fila); resumen.drive++; } catch (e) { resumen.drive_pendiente++; } } else resumen.drive_pendiente++;
          } else if (r.accion === 'actualizada') resumen.actualizadas++;
          else { resumen.duplicadas++; anotar(r.motivo); }
        } catch (e) { fallo = true; resumen.errores.push('Guardar ' + String(comp.clave).slice(-12) + ': ' + String(e.message || e).slice(0, 160)); }
      }
      {   // respuestas de Hacienda que llegaron SIN su factura (la factura se guardó antes, o no es nuestra y ya quedó anotada arriba)
        for (const resp of ev.respuestas.filter((x) => ev.clavesVistas.indexOf(x.clave) < 0)) {
          try { const r = await guardarRespuesta(resp, empresas, correo); if (r.accion === 'actualizada') resumen.actualizadas++; else anotar(r.motivo); }
          catch (e) { fallo = true; resumen.errores.push('Respuesta ' + String(resp.clave).slice(-12) + ': ' + String(e.message || e).slice(0, 160)); }
        }
      }
      if (fallo) { resumen.pendientes++; break; }   // un fallo al guardar no deja avanzar el cursor: se reintenta en la próxima revisión
      if (correo.ms > cursor) { cursor = correo.ms; cursorIds = [id]; } else if (correo.ms === cursor) cursorIds.push(id);
    }
  } catch (e) { resumen.errores.push(String(e.message || e).slice(0, 220)); if (e.falta) resumen.falta = e.falta; }

  // Mantenimiento barato: empresas que se activaron, copias a Drive que faltan y avisos de plazo
  try {
    for (const emp of empresas.filter((e) => e.activa)) await G.sbPatch('fprov_recibidas', 'empresa_id=eq.' + encodeURIComponent(emp.id) + '&estado=eq.' + encodeURIComponent(ESTADO_ESPERA), { estado: 'Pendiente', actualizado: new Date().toISOString() });
    let n = 0;
    const sinDrive = (await G.sbGet('fprov_recibidas', 'order=creado.desc&limit=200')).filter(faltaDrive);
    for (const f of sinDrive) {
      const cfg = cfgs.find((x) => x.empresa_id === f.empresa_id);
      if (!cfg || !cfg.drive_carpeta_id) continue;
      if (n >= 4 || Date.now() - t0 > presupuesto * 0.9) { resumen.drive_pendiente++; continue; }
      n++; try { await copiarADrive(c, cfg, f); resumen.drive++; } catch (e) { resumen.errores.push('Drive ' + String(f.consecutivo).slice(-10) + ': ' + String(e.message || e).slice(0, 120)); }
    }
    await avisarPlazos(empresas, sa, hoyCR(opc.ahora), resumen);
  } catch (e) { resumen.errores.push('mantenimiento: ' + String(e.message || e).slice(0, 160)); }

  try { await G.sbPatch('fprov_correo_estado', 'id=eq.principal', { cursor_ms: cursor || null, cursor_ids: cursorIds, resumen, revisado_en: new Date().toISOString() }); } catch (e) { resumen.errores.push('No se pudo guardar el avance: ' + String(e.message || e).slice(0, 100)); }
  return resumen;
}

// ── Correos ya tramitados → carpeta «Facturas tramitadas AAAA» (Kia 29-dic-2026) ─────────────────────────
// Una factura está tramitada cuando: Hacienda confirmó la aceptación, ya está en las carpetas (Drive → OneDrive),
// ya se bajó la constancia de la aceptación y ya se imprimió (si le tocaba imprimirse sola). Solo entonces su correo
// recibe la etiqueta del año en curso y sale de la bandeja principal. Si un correo trae varias facturas, se mueve cuando
// TODAS terminaron. Nunca se borra un correo. Lo que no es factura, o lo que está «Para revisar», se queda en la bandeja.
const nombreEtiqueta = (ahora) => 'Facturas tramitadas ' + hoyCR(ahora).slice(0, 4);
async function gmailMod(c, ruta, metodo, cuerpo) {
  const sub = buzon();
  if (!sub) { const e = new Error('Falta la variable FPROV_CORREO_REMITENTE en Vercel.'); e.falta = 'FPROV_CORREO_REMITENTE'; throw e; }
  let t; try { t = await M.token(c, sub, M.SCOPE_MODIFICAR); } catch (e) { if (e.falta === 'delegacion') e.falta = 'delegacion_modificar'; throw e; }
  const r = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/' + ruta, { method: metodo || 'GET', headers: Object.assign({ Authorization: 'Bearer ' + t }, cuerpo ? { 'Content-Type': 'application/json' } : {}), body: cuerpo ? JSON.stringify(cuerpo) : undefined, signal: AbortSignal.timeout(20000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const m = (j.error && (j.error.message || j.error.status)) || r.status;
    const e = new Error(r.status === 403 || r.status === 401 ? 'Google no dejó mover el correo: falta autorizar el permiso gmail.modify en la delegación (' + m + ').' : 'Gmail respondió: ' + m);
    e.status = r.status; if (r.status === 403 || r.status === 401) e.falta = 'delegacion_modificar'; throw e;
  }
  return j;
}
async function etiquetaId(c, nombre) {
  const j = await gmailMod(c, 'labels');
  const ya = (j.labels || []).find((l) => String(l.name || '').trim().toLowerCase() === nombre.toLowerCase());
  if (ya) return ya.id;
  const n = await gmailMod(c, 'labels', 'POST', { name: nombre, labelListVisibility: 'labelShow', messageListVisibility: 'show' });
  return n.id;
}
// ¿Le toca imprimirse sola? (la misma regla del trabajo diario: impresión encendida, aceptada por el ERP después de «imprimir desde»)
function seImprimeSola(f, cfg) {
  const a = f.aceptacion || {};
  if (!cfg || !cfg.imprimir_auto || !cfg.imprimir_desde || !String(cfg.correo_impresora || '').trim()) return false;
  return !!a.confirmada_en && !a.por_portal && new Date(a.confirmada_en).getTime() >= new Date(cfg.imprimir_desde).getTime();
}
function tramitada(f, cfg) {
  if (!f || f.estado !== 'Aceptada') return false;
  const a = f.aceptacion || {}, ar = f.archivos || {};
  if (!(ar.drive && ar.drive.copiado_en)) return false;                                                     // carpetas
  if (a.consecutivo && !ar.aceptacion_resp && (Number(a.constancia_intentos) || 0) < 5) return false;     // constancia de la aceptación
  if (!f.impresa && seImprimeSola(f, cfg)) return false;                                                    // impresión
  return true;
}
async function archivarTramitadas(opc) {
  opc = opc || {};
  const t0 = opc.t0 || Date.now(), presupuesto = opc.presupuesto != null ? opc.presupuesto : 6000, tope = opc.max || 20;
  const res = { movidos: 0, facturas: 0, pendientes: 0, etiqueta: nombreEtiqueta(opc.ahora), errores: [], falta: null };
  const c = D.cuenta(); if (c.error) { res.errores.push(c.error); res.falta = 'GOOGLE_SERVICE_ACCOUNT_JSON'; return res; }
  const cfgs = await G.sbGet('fprov_config', 'select=empresa_id,imprimir_auto,imprimir_desde,correo_impresora');
  const cfgDe = (f) => cfgs.find((x) => x.empresa_id === f.empresa_id);
  const sel = '&select=id,empresa_id,gmail_id,estado,impresa,aceptacion,archivos';
  const listas = (await G.sbGet('fprov_recibidas', 'gmail_id=not.is.null&estado=eq.Aceptada&order=actualizado.asc&limit=400' + sel))
    .filter((f) => !(f.archivos || {}).correo_archivado && tramitada(f, cfgDe(f)));
  if (!listas.length) return res;
  // Correos de esas facturas; un correo con varias facturas espera a que TODAS estén tramitadas
  const ids = [...new Set(listas.map((f) => f.gmail_id))];
  const todas = [];
  for (let i = 0; i < ids.length; i += 50) (await G.sbGet('fprov_recibidas', 'gmail_id=in.(' + ids.slice(i, i + 50).map((x) => encodeURIComponent(x)).join(',') + ')' + sel)).forEach((f) => todas.push(f));
  const porCorreo = {}; todas.forEach((f) => { (porCorreo[f.gmail_id] = porCorreo[f.gmail_id] || []).push(f); });
  let lab = null;
  for (const gid of ids) {
    const grupo = porCorreo[gid] || [];
    if (!grupo.length || !grupo.every((f) => (f.archivos || {}).correo_archivado || tramitada(f, cfgDe(f)))) continue;
    if (res.movidos >= tope || Date.now() - t0 > presupuesto) { res.pendientes++; continue; }
    try {
      if (!lab) lab = await etiquetaId(c, res.etiqueta);
      const correos = [gid];
      grupo.forEach((f) => ((f.archivos || {}).correos_extra || []).forEach((x) => { if (correos.indexOf(x) < 0) correos.push(x); }));
      const nota = [];
      for (const m of correos) {
        try { await gmailMod(c, 'messages/' + encodeURIComponent(m) + '/modify', 'POST', { addLabelIds: [lab], removeLabelIds: ['INBOX'] }); res.movidos++; }
        catch (e) { if (e.status === 404) nota.push('el correo ' + m + ' ya no existe'); else throw e; }
      }
      for (const f of grupo) {
        if ((f.archivos || {}).correo_archivado) continue;
        const arch = Object.assign({}, f.archivos || {}, { correo_archivado: { etiqueta: res.etiqueta, en: new Date().toISOString(), correos, nota: nota.join('; ') || null } });
        await G.sbPatch('fprov_recibidas', 'id=eq.' + encodeURIComponent(f.id), { archivos: arch });
        await evento(f.empresa_id, f.id, 'correo_tramitado', 'Correo pasado a «' + res.etiqueta + '»' + (nota.length ? ' (' + nota.join('; ') + ')' : ''));
        res.facturas++;
      }
    } catch (e) {
      res.errores.push(String(e.message || e).slice(0, 200)); if (e.falta) { res.falta = e.falta; break; }
    }
  }
  return res;
}

// Prueba SIN guardar nada: lee los últimos correos con XML y cuenta qué haría el filtro con cada uno
async function probarLectura(opc) {
  opc = opc || {};
  const c = D.cuenta(); if (c.error) { const e = new Error(c.error); e.falta = 'GOOGLE_SERVICE_ACCOUNT_JSON'; throw e; }
  const empresas = await G.sbGet('fact_empresas', 'select=id,nombre_comercial,identificacion,activa&order=orden.asc');
  const ids = (await listarIds(c, 'has:attachment filename:xml -in:sent -in:drafts newer_than:' + (opc.dias || 30) + 'd', 30)).slice(0, opc.max || 6);
  const filas = [];
  for (const id of ids) {
    const x = await leerCorreo(c, id, empresas, { sinPdf: true }), ev = x.evaluado;
    const previa = ev.comprobantes.length ? (await G.sbGet('fprov_recibidas', 'clave=eq.' + encodeURIComponent(ev.comprobantes[0].clave) + '&select=id&limit=1'))[0] : null;
    filas.push({ de: x.de, asunto: x.asunto, fecha: x.ms ? new Date(x.ms).toISOString() : '', xmls: x.xmls,
      guardaria: ev.comprobantes.map((k) => ({ tipo: k.tipo, empresa: k.empresa.nombre_comercial, proveedor: k.emisorNombre, consecutivo: k.consecutivo, total: k.total, moneda: k.moneda,
        estado: previa ? 'ya registrada' : estadoPara(k), limite: plazoAceptacion(String(k.fecha).slice(0, 10)) })),
      ignoraria: ev.ignorados });
  }
  return { ok: true, buzon: buzon(), correos: filas, nota: 'Prueba: no se guardó nada.' };
}

module.exports = { archivarTramitadas, tramitada, seImprimeSola, nombreEtiqueta, anotarCorreo, revisarCorreo, probarLectura, analizarXml, validarComprobante, evaluarAdjuntos, plazoAceptacion, habilesRestantes, esHabil, FERIADOS, ULTIMO_ANO_CON_FERIADOS, hoyCR,
  guardarComprobante, guardarRespuesta, copiarADrive, avisarPlazos, textoPlazo, estadoPara, partes, raiz, bloque, ESTADO_SIN_ACEPTACION, ESTADO_ESPERA, UMBRAL_AVISO_DIAS, BUCKET };
