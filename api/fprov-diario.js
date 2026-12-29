// ════════════════════════════════════════════════════════════════════════
// /api/fprov-diario — Etapa E de Facturas de Proveedores
//
//   GET|POST /api/fprov-diario?llave=…          (el reloj externo, 7:00 am y 3:00 pm de Costa Rica)
//   POST     /api/fprov-diario {accion:'correr'}  (superadmin, botón «Correr ahora»)
//   Ambas corridas (correr y recibir) pasan al final los correos ya tramitados a «Facturas tramitadas AAAA» (29-dic-2026).
//        → por cada empresa activa:
//          1. copia a Drive los archivos de las FEC aceptadas (XML, respuesta de Hacienda y PDF)
//          2. manda a imprimir el PDF de cada FEC aceptada (una sola vez) al correo de la impresora Epson
//          3. avisa por la campana y por correo de las que Hacienda rechazó o dieron error (una sola vez por estado)
//          4. arma el Excel del mes y lo guarda (o lo actualiza) en Drive
//   POST     /api/fprov-diario {accion:'excel', empresa:'concre', mes:'2026-12'}   (cualquier usuario con sesión)
//        → devuelve el Excel del mes para descargar. El superadmin ve todo; los demás, solo lo que ellos escanearon.
//
// Variables de entorno en Vercel (NUNCA en el index.html ni en el chat):
//   FPROV_LLAVE_CRON              una clave larga inventada, la misma que lleva el reloj en su dirección
//   GOOGLE_SERVICE_ACCOUNT_JSON · FPROV_DRIVE_RAIZ      (ya existen, las usa fprov-drive)
//   FPROV_CORREO_REMITENTE        la cuenta de Google Workspace desde la que salen los correos (ej. factura@concrecr.com)
// ════════════════════════════════════════════════════════════════════════
const S = require('./_sesion');
const G = require('./_gti');
const D = require('./fprov-drive');
const M = require('./_correo');
const X = require('./_xlsx');
const R = require('./_recibir');
const A = require('./_aceptar');
const RC = require('./_recepcion');

const BUCKET_FEC = 'fact-comprobantes';
const MAX_COPIAS = 6;         // FEC por empresa y por corrida (el resto queda para la siguiente)
const MAX_IMPRESIONES = 10;   // impresiones por empresa y por corrida: nunca una avalancha de papel
const MAX_INTENTOS_IMPRESION = 3;

const MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
const mesValido = (m) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(m || ''));
const nombreMes = (m) => MESES[Number(m.slice(5, 7)) - 1] + ' ' + m.slice(0, 4);
const mesSiguiente = (m) => { const a = Number(m.slice(0, 4)), n = Number(m.slice(5, 7)); return n === 12 ? (a + 1) + '-01' : a + '-' + String(n + 1).padStart(2, '0'); };
const mesAnterior = (m) => { const a = Number(m.slice(0, 4)), n = Number(m.slice(5, 7)); return n === 1 ? (a - 1) + '-12' : a + '-' + String(n - 1).padStart(2, '0'); };
// Costa Rica es UTC-6 todo el año (no usa horario de verano)
const hoyCR = (ahora) => new Date((ahora || new Date()).getTime() - 6 * 3600000).toISOString().slice(0, 10);

const emisorTxt = (f) => !f.emitido_por ? '' : (f.emisor_tipo === 'gey' && f.usuario_nombre ? f.emitido_por + ' (' + f.usuario_nombre + ')' : f.emitido_por);
const REGIMEN = { simplificado: 'Simplificado', no_indica: 'Sin confirmar', normal: 'Normal', peaje: 'Peaje' };

// ── El Excel ─────────────────────────────────────────────────────────────
const COLUMNAS = [
  { t: 'Fecha factura', ancho: 13, tipo: 'fecha' }, { t: 'Proveedor', ancho: 34 }, { t: 'Nombre comercial', ancho: 26 },
  { t: 'Cédula proveedor', ancho: 17 }, { t: 'N° factura', ancho: 14 }, { t: 'Categoría', ancho: 22 }, { t: 'Moneda', ancho: 9 },
  { t: 'Monto ₡', ancho: 16, tipo: 'monto' }, { t: 'Monto US$', ancho: 14, tipo: 'monto' }, { t: 'Estado', ancho: 13 },
  { t: 'N° de la FEC', ancho: 24 }, { t: 'Emitida por', ancho: 20 }, { t: 'Subida por', ancho: 20 }, { t: 'Régimen', ancho: 14 }, { t: 'Observación', ancho: 46 },
];
function filasExcel(filas, categorias) {
  const nombreCat = (id) => { const c = (categorias || []).find((x) => x && x.id === id); return c ? c.nombre : (id || ''); };
  return filas.map((f) => {
    const usd = String(f.moneda || 'CRC').toUpperCase() === 'USD', monto = f.monto_total == null ? null : Number(f.monto_total);
    return [String(f.fecha_factura || '').slice(0, 10), f.proveedor_nombre || '', f.proveedor_nombre_comercial || '', f.proveedor_cedula || '', f.consecutivo || '',
      nombreCat(f.categoria), usd ? 'USD' : 'CRC', usd ? null : monto, usd ? monto : null, f.estado || '', f.gti_consecutivo || '',
      emisorTxt(f), f.usuario_nombre || '', REGIMEN[f.regimen_estado] || 'Simplificado',   // las anteriores a la detección no traen el dato, pero esta lista ES de régimen simplificado
      (f.estado === 'Rechazada' || f.estado === 'Error') ? String(f.hacienda_mensaje || f.emision_error || '').slice(0, 300) : ''];
  });
}
function crearExcel(mes, filas, categorias) {
  return X.crearXlsx({ hoja: nombreMes(mes), columnas: COLUMNAS, filas: filasExcel(filas, categorias),
    totales: { etiqueta: 'Total de las ACEPTADAS', columnas: [7, 8], si: { columna: 9, valor: 'Aceptada' } } });
}
async function filasDelMes(empresaId, mes, soloUsuario) {
  const q = 'empresa_id=eq.' + encodeURIComponent(empresaId) + '&en_papelera=eq.false&estado=neq.' + encodeURIComponent('Por validar')
    + '&fecha_factura=gte.' + mes + '-01&fecha_factura=lt.' + mesSiguiente(mes) + '-01'
    + (soloUsuario ? '&usuario_id=eq.' + encodeURIComponent(soloUsuario) : '')
    + '&order=fecha_factura.asc,creado.asc&limit=5000';
  return await G.sbGet('fprov_simplificado', q);
}
// ── Excel de las facturas electrónicas RECIBIDAS (régimen normal) ──────────────
const COLUMNAS_REC = [
  { t: 'Fecha factura', ancho: 13, tipo: 'fecha' }, { t: 'Proveedor', ancho: 36 }, { t: 'Cédula proveedor', ancho: 17 }, { t: 'Documento', ancho: 15 },
  { t: 'N° documento', ancho: 24 }, { t: 'Moneda', ancho: 9 }, { t: 'Monto ₡', ancho: 16, tipo: 'monto' }, { t: 'Monto US$', ancho: 14, tipo: 'monto' },
  { t: 'IVA', ancho: 14, tipo: 'monto' }, { t: 'Estado', ancho: 16 }, { t: 'N° de aceptación', ancho: 24 }, { t: 'Fecha aceptación', ancho: 14, tipo: 'fecha' }, { t: 'Observación', ancho: 46 },
];
const ESTADO_REC_TXT = { Pendiente: 'Por aceptar', Enviada: 'Esperando Hacienda' };
function filasExcelRec(filas) {
  return filas.map((f) => {
    const usd = String(f.moneda || 'CRC').toUpperCase() === 'USD', monto = f.total == null ? null : Number(f.total), a = f.aceptacion || {};
    return [String(f.fecha_emision || '').slice(0, 10), f.emisor_nombre || '', f.emisor_cedula || '', { FE: 'Factura', NC: 'Nota de crédito', ND: 'Nota de débito' }[f.tipo_doc] || 'Factura',
      f.consecutivo || '', usd ? 'USD' : 'CRC', usd ? null : monto, usd ? monto : null, f.impuesto == null ? null : Number(f.impuesto), ESTADO_REC_TXT[f.estado] || f.estado || '',
      a.consecutivo || '', (a.por_portal ? a.enviada_en : a.confirmada_en) ? String(a.por_portal ? a.enviada_en : a.confirmada_en).slice(0, 10) : '', f.estado === 'Para revisar' ? String(a.error || '').slice(0, 300) : ''];
  });
}
function crearExcelRec(mes, filas) {
  return X.crearXlsx({ hoja: nombreMes(mes), columnas: COLUMNAS_REC, filas: filasExcelRec(filas),
    totales: { etiqueta: 'Total de las ACEPTADAS', columnas: [6, 7, 8], si: { columna: 9, valor: 'Aceptada' } } });
}
async function filasRecDelMes(empresaId, mes) {
  return await G.sbGet('fprov_recibidas', 'empresa_id=eq.' + encodeURIComponent(empresaId) + '&fecha_emision=gte.' + mes + '-01&fecha_emision=lt.' + mesSiguiente(mes) + '-01&order=fecha_emision.asc,creado.asc&limit=5000');
}
const nombreArchivoExcelRec = (empresa, mes) => 'Facturas-electronicas_' + (D.limpioNombre(empresa) || 'empresa') + '_' + mes + '.xlsx';
async function excelRecDelMes(c, cfg, emp, mes) {
  const filas = await filasRecDelMes(emp.id, mes);
  if (!filas.length) return { mes, tipo: 'recibidas', filas: 0 };
  const bytes = crearExcelRec(mes, filas);
  const t = await D.asegurar(c, cfg.drive_carpeta_id, 'Electronicas');
  const m = await D.asegurar(c, t.id, mes);
  const mapa = (cfg.reporte_drive && typeof cfg.reporte_drive === 'object') ? Object.assign({}, cfg.reporte_drive) : {};
  let id = mapa['rec:' + mes];
  if (id) { try { await D.reemplazar(c, id, MIME_XLSX, bytes); } catch (e) { if (e.status === 404) id = null; else throw e; } }
  if (!id) { const f = await D.subir(c, m.id, 'Reporte_' + nombreArchivoExcelRec(emp.nombre_comercial, mes), MIME_XLSX, bytes); id = f.id; }
  mapa['rec:' + mes] = id; cfg.reporte_drive = mapa;
  return { mes, tipo: 'recibidas', filas: filas.length, id };
}

// Imprime el PDF de una factura RECIBIDA ya aceptada por Hacienda (el del proveedor; si no vino, el que arma GTI)
async function imprimirRecibida(cfg, emp, f) {
  const a = f.aceptacion || {}, arch = f.archivos || {};
  let bytes = null;
  if (arch.pdf && arch.pdf.ruta) bytes = await D.bajar(R.BUCKET, arch.pdf.ruta);
  if (!bytes) { try { bytes = await RC.obtenerPdf(G.credenciales(emp.id, a.ambiente || (emp.gti_ambiente === 'produccion' ? 'produccion' : 'pruebas'), null), f.clave); } catch (e) { bytes = null; } }
  if (!bytes) throw new Error('la factura no tiene PDF y GTI no lo entregó');
  const nombre = 'Factura-' + (D.limpioNombre(f.consecutivo) || f.id) + '_ACEPTADA-' + (D.limpioNombre(a.consecutivo) || '') + '.pdf';
  await M.enviar({ para: [cfg.correo_impresora], asunto: 'Factura ' + (f.consecutivo || '') + ' · ' + (f.emisor_nombre || '') + ' · ACEPTADA',
    texto: 'Factura electrónica recibida, ACEPTADA por Hacienda. Aceptación N° ' + (a.consecutivo || '?') + '.', adjuntos: [{ nombre, mime: 'application/pdf', bytes }] });
  await G.sbPatch('fprov_recibidas', 'id=eq.' + encodeURIComponent(f.id), { impresa: true, impresa_fecha: new Date().toISOString(), aceptacion: Object.assign({}, a, { impresion_error: null }) });
  try { await G.sbInsert('fprov_eventos', [{ empresa_id: f.empresa_id, tabla: 'fprov_recibidas', registro_id: f.id, tipo: 'impresa', detalle: 'PDF enviado a la impresora', usuario_id: 'sistema', usuario_nombre: 'Sistema' }]); } catch (e) { /* bitácora */ }
  return { ok: true };
}

const nombreArchivoExcel = (empresa, mes) => 'Facturas-proveedores_' + (D.limpioNombre(empresa) || 'empresa') + '_' + mes + '.xlsx';
const MIME_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

// ── Pasos del trabajo diario (cada uno devuelve un resumen y NUNCA tumba a los demás) ──
async function copiarFEC(c, cfg, emp, r) {
  const doc = (await G.sbGet('fact_docs', 'id=eq.' + encodeURIComponent(r.fact_doc_id) + '&select=id,xml_path,xml_resp_path,pdf_path&limit=1'))[0];
  if (!doc || (!doc.xml_path && !doc.xml_resp_path && !doc.pdf_path)) return { espera: true };   // GTI todavía no baja los archivos
  const fecha = String(r.fecha_factura || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) throw new Error('la factura no tiene fecha');
  const previo = (r.fec_drive && typeof r.fec_drive === 'object') ? r.fec_drive : {};
  const fotos = (r.drive && typeof r.drive === 'object') ? r.drive : {};
  // Misma carpeta que las fotos de la factura; si no hay, una subcarpeta por factura dentro del día (Kia, 7-dic-2026)
  let d;
  if (previo.carpeta_id || fotos.carpeta_id) d = { id: previo.carpeta_id || fotos.carpeta_id };
  else {
    const t = await D.asegurar(c, cfg.drive_carpeta_id, 'Simplificado');
    const m = await D.asegurar(c, t.id, fecha.slice(0, 7));
    const dia = await D.asegurar(c, m.id, fecha.slice(8, 10));
    d = await D.carpetaFactura(c, dia.id, r.proveedor_nombre || r.proveedor_nombre_comercial || r.proveedor_cedula, r.consecutivo);
  }
  const hechos = Array.isArray(previo.archivos) ? previo.archivos.slice() : [];
  const base = fecha + '_' + (D.limpioNombre(r.proveedor_cedula) || 'sin-cedula') + '_' + (D.limpioNombre(r.consecutivo) || 'sin-numero') + '_FEC-' + (D.limpioNombre(r.gti_consecutivo) || 'sin-numero');
  const piezas = [['xml', doc.xml_path, '.xml', 'application/xml'], ['respuesta', doc.xml_resp_path, '-respuesta.xml', 'application/xml'], ['pdf', doc.pdf_path, '.pdf', 'application/pdf']];
  let nuevos = 0, error = null;
  for (const [k, ruta, ext, mime] of piezas) {
    if (!ruta || hechos.some((h) => h.k === k && h.path === ruta)) continue;
    try { const f = await D.subir(c, d.id, base + ext, mime, await D.bajar(BUCKET_FEC, ruta)); hechos.push({ k, path: ruta, id: f.id, nombre: base + ext }); nuevos++; }
    catch (e) { error = String(e.message || e).slice(0, 200); }
  }
  const fec_drive = Object.assign({}, previo, { carpeta_id: d.id, archivos: hechos, copiado_en: error ? (previo.copiado_en || null) : new Date().toISOString(), error });
  await G.sbPatch('fprov_simplificado', 'id=eq.' + encodeURIComponent(r.id), { fec_drive });
  if (error) throw new Error(error);
  return { nuevos };
}
const faltaCopiar = (r) => {
  const f = (r.fec_drive && typeof r.fec_drive === 'object') ? r.fec_drive : {};
  return !f.copiado_en;
};

async function imprimirFEC(cfg, emp, r) {
  const doc = (await G.sbGet('fact_docs', 'id=eq.' + encodeURIComponent(r.fact_doc_id) + '&select=id,pdf_path&limit=1'))[0];
  if (!doc || !doc.pdf_path) return { espera: true };
  const bytes = await D.bajar(BUCKET_FEC, doc.pdf_path);
  const nombre = 'FEC-' + (D.limpioNombre(r.gti_consecutivo) || r.id) + '.pdf';
  await M.enviar({ para: [cfg.correo_impresora], asunto: 'FEC ' + (r.gti_consecutivo || '') + ' · ' + (r.proveedor_nombre || ''), texto: 'Factura electrónica de compra aceptada por Hacienda.', adjuntos: [{ nombre, mime: 'application/pdf', bytes }] });
  await G.sbPatch('fprov_simplificado', 'id=eq.' + encodeURIComponent(r.id), { impresa: true, impresa_fecha: new Date().toISOString(), impresion_error: null });
  try { await G.sbInsert('fprov_eventos', [{ empresa_id: r.empresa_id, tabla: 'fprov_simplificado', registro_id: r.id, tipo: 'impresa', detalle: 'PDF enviado a la impresora', usuario_id: 'sistema', usuario_nombre: 'Sistema' }]); } catch (e) { /* la bitácora no es esencial */ }
  return { ok: true };
}

function textoAlerta(r, emp) {
  const que = r.estado === 'Rechazada' ? 'Hacienda RECHAZÓ' : 'dio ERROR';
  const motivo = String(r.hacienda_mensaje || r.emision_error || 'sin detalle').replace(/\s+/g, ' ').slice(0, 300);
  return {
    titulo: (r.estado === 'Rechazada' ? '❌ Factura de compra rechazada' : '⚠ Factura de compra con error') + ' · ' + (emp && emp.nombre_comercial || ''),
    msg: 'La factura de compra de ' + (r.proveedor_nombre || r.proveedor_nombre_comercial || 'un proveedor') + ' N° ' + (r.consecutivo || 's/n') + ' (' + (r.moneda === 'USD' ? '$' : '₡') + Number(r.monto_total || 0).toLocaleString('es-CR', { minimumFractionDigits: 2 }) + ') ' + que + '. Motivo: ' + motivo
      + '. Entre a Facturas de Proveedores para corregirla y volver a emitirla.',
  };
}
async function avisar(r, emp, destinos, resumen) {
  const a = textoAlerta(r, emp);
  for (const u of destinos) {   // campana: una notificación por persona
    try { await G.sbInsert('notificaciones', [{ id: 'n' + Date.now() + Math.floor(Math.random() * 1e6), uid: u.id, icon: r.estado === 'Rechazada' ? '❌' : '⚠', title: a.titulo, msg: a.msg, read: false, created_at: new Date().toISOString() }]); resumen.campana++; }
    catch (e) { resumen.errores.push('campana: ' + String(e.message || e).slice(0, 120)); }
  }
  const correos = destinos.map((u) => u.email).filter(Boolean);
  if (correos.length) {
    try { await M.enviar({ para: correos, asunto: a.titulo, texto: a.msg }); resumen.correos += correos.length; }
    catch (e) { resumen.errores.push('correo: ' + String(e.message || e).slice(0, 200)); if (e.falta) resumen.falta = e.falta; }
  }
}

async function excelDelMes(c, cfg, emp, mes, categorias) {
  const filas = await filasDelMes(emp.id, mes, null);
  if (!filas.length) return { mes, filas: 0 };
  const bytes = crearExcel(mes, filas, categorias);
  const t = await D.asegurar(c, cfg.drive_carpeta_id, 'Simplificado');
  const m = await D.asegurar(c, t.id, mes);
  const nombre = 'Reporte_' + nombreArchivoExcel(emp.nombre_comercial, mes);
  const mapa = (cfg.reporte_drive && typeof cfg.reporte_drive === 'object') ? Object.assign({}, cfg.reporte_drive) : {};
  let id = mapa[mes];
  if (id) { try { await D.reemplazar(c, id, MIME_XLSX, bytes); } catch (e) { if (e.status === 404) id = null; else throw e; } }
  if (!id) { const f = await D.subir(c, m.id, nombre, MIME_XLSX, bytes); id = f.id; }
  mapa[mes] = id; cfg.reporte_drive = mapa;
  return { mes, filas: filas.length, id };
}

// ── La corrida completa de una empresa ───────────────────────────────────────────
// Orden por importancia: avisos → impresión → copia a Drive → Excel. Si el tiempo de la función se acaba
// (Vercel Hobby corta a los ~10 s) lo que no alcanzó se hace en la próxima corrida: todo es repetible.
const PRESUPUESTO_MS = () => { const v = process.env.FPROV_PRESUPUESTO_MS; return v != null && v !== '' && isFinite(Number(v)) ? Number(v) : 7000; };
async function correrEmpresa(c, emp, cfg, destinos, ahora, t0) {
  t0 = t0 || Date.now();
  const pasado = (frac) => Date.now() - t0 > PRESUPUESTO_MS() * frac;
  const res = { empresa: emp.id, copiadas: 0, copia_pendiente: 0, impresas: 0, impresion_fallida: 0, impresion_pendiente: 0, alertas: 0, campana: 0, correos: 0, excel: [], errores: [], falta: null };
  if (!cfg.drive_carpeta_id) { res.errores.push('La carpeta de Drive de la empresa no está creada (⚙ Configuración).'); return res; }
  const aceptadas = await G.sbGet('fprov_simplificado', 'empresa_id=eq.' + encodeURIComponent(emp.id) + '&estado=eq.Aceptada&en_papelera=eq.false&fact_doc_id=not.is.null&order=creado.asc&limit=300');

  // 1) Avisos de rechazadas / con error (una sola vez por estado)
  const malas = await G.sbGet('fprov_simplificado', 'empresa_id=eq.' + encodeURIComponent(emp.id) + '&estado=in.(Rechazada,Error)&en_papelera=eq.false&order=creado.asc&limit=100');
  for (const r of malas.filter((x) => x.alerta_estado !== x.estado)) {
    const dest = destinos.slice();
    if (r.usuario_id && !dest.some((u) => u.id === r.usuario_id)) {
      try { const u = (await G.sbGet('usuarios', 'id=eq.' + encodeURIComponent(r.usuario_id) + '&select=id,email,nombre,estado&limit=1'))[0]; if (u && String(u.estado || 'activo').trim().toLowerCase() === 'activo') dest.push(u); } catch (e) { /* sin el dueño */ }
    }
    const c0 = res.campana;
    await avisar(r, emp, dest, res);
    if (res.campana > c0) {   // si nadie recibió el aviso en la campana, se vuelve a intentar en la próxima corrida
      await G.sbPatch('fprov_simplificado', 'id=eq.' + encodeURIComponent(r.id), { alerta_estado: r.estado, alerta_en: new Date().toISOString() }).catch(() => {});
      res.alertas++;
    }
  }

  // 2) Imprimir las FEC aceptadas (solo si la empresa lo tiene encendido, tiene correo de impresora y la FEC es de DESPUÉS de encenderlo)
  if (cfg.imprimir_auto && cfg.imprimir_desde && String(cfg.correo_impresora || '').trim()) {
    const desde = new Date(cfg.imprimir_desde).getTime();
    const porImprimir = aceptadas.filter((x) => !x.impresa && (x.impresion_intentos || 0) < MAX_INTENTOS_IMPRESION && new Date(x.emitido_en || x.creado).getTime() >= desde);
    let p = 0;
    for (const r of porImprimir) {
      if (p >= MAX_IMPRESIONES || pasado(0.7)) { res.impresion_pendiente++; continue; }
      p++;
      try { const o = await imprimirFEC(cfg, emp, r); if (o.ok) res.impresas++; else res.impresion_pendiente++; }
      catch (e) {
        res.impresion_fallida++; res.errores.push('Impresión ' + (r.gti_consecutivo || r.id) + ': ' + String(e.message || e).slice(0, 160));
        if (e.falta) res.falta = e.falta;
        await G.sbPatch('fprov_simplificado', 'id=eq.' + encodeURIComponent(r.id), { impresion_error: String(e.message || e).slice(0, 300), impresion_intentos: (r.impresion_intentos || 0) + 1 }).catch(() => {});
        if (e.falta) break;   // si el correo no está configurado no tiene sentido intentar con las demás
      }
    }
  }

  // 2b) Imprimir las facturas RECIBIDAS que Hacienda ya confirmó como aceptadas (mismas reglas: encendido, correo y fecha)
  if (cfg.imprimir_auto && cfg.imprimir_desde && String(cfg.correo_impresora || '').trim() && !pasado(0.7)) {
    const desdeR = new Date(cfg.imprimir_desde).getTime();
    const recs = (await G.sbGet('fprov_recibidas', 'empresa_id=eq.' + encodeURIComponent(emp.id) + '&estado=eq.Aceptada&impresa=not.is.true&order=actualizado.asc&limit=50'))
      .filter((f) => { const a = f.aceptacion || {}; return a.confirmada_en && !a.por_portal && new Date(a.confirmada_en).getTime() >= desdeR && (Number(a.impresion_intentos) || 0) < MAX_INTENTOS_IMPRESION; });
    let p2 = 0;
    for (const f of recs) {
      if (p2 >= MAX_IMPRESIONES || pasado(0.75)) { res.impresion_pendiente++; continue; }
      p2++;
      try { await imprimirRecibida(cfg, emp, f); res.impresas++; }
      catch (e) {
        res.impresion_fallida++; res.errores.push('Impresión recibida ' + (f.consecutivo || f.id) + ': ' + String(e.message || e).slice(0, 160));
        if (e.falta) res.falta = e.falta;
        const a = f.aceptacion || {};
        await G.sbPatch('fprov_recibidas', 'id=eq.' + encodeURIComponent(f.id), { aceptacion: Object.assign({}, a, { impresion_error: String(e.message || e).slice(0, 300), impresion_intentos: (Number(a.impresion_intentos) || 0) + 1 }) }).catch(() => {});
        if (e.falta) break;
      }
    }
  }

  // 3) FEC a Drive
  let n = 0;
  for (const r of aceptadas.filter(faltaCopiar)) {
    if (n >= MAX_COPIAS || pasado(0.5)) { res.copia_pendiente++; continue; }
    n++;
    try { const o = await copiarFEC(c, cfg, emp, r); if (o.espera) res.copia_pendiente++; else res.copiadas++; }
    catch (e) { res.errores.push('Drive ' + (r.gti_consecutivo || r.id) + ': ' + String(e.message || e).slice(0, 160)); }
  }

  // 4) Excel del mes (y del mes anterior en los primeros 3 días del mes, por si quedó algo por cerrar)
  const hoy = hoyCR(ahora), mes = hoy.slice(0, 7), meses = [mes];
  if (Number(hoy.slice(8, 10)) <= 3) meses.push(mesAnterior(mes));
  // También el mes de cada factura que cambió en los últimos 3 días (10-dic-2026): una factura de noviembre
  // aceptada en diciembre debe quedar en el Excel de NOVIEMBRE (el mes de la factura), no esperar al día 1.
  const mesesSimp = meses.slice(), mesesRec = meses.slice();
  try {
    const desde = new Date(new Date(ahora || Date.now()).getTime() - 3 * 86400000).toISOString();
    const qs = 'empresa_id=eq.' + encodeURIComponent(emp.id) + '&actualizado=gte.' + encodeURIComponent(desde) + '&limit=500';
    (await G.sbGet('fprov_simplificado', qs + '&select=fecha_factura')).forEach((f) => { const m = String(f.fecha_factura || '').slice(0, 7); if (/^\d{4}-\d{2}$/.test(m) && mesesSimp.indexOf(m) < 0) mesesSimp.push(m); });
    (await G.sbGet('fprov_recibidas', qs + '&select=fecha_emision')).forEach((f) => { const m = String(f.fecha_emision || '').slice(0, 7); if (/^\d{4}-\d{2}$/.test(m) && mesesRec.indexOf(m) < 0) mesesRec.push(m); });
  } catch (e) { /* si falla, se hace al menos el mes en curso */ }
  for (const m of mesesSimp.slice(0, 4)) {
    try { res.excel.push(await excelDelMes(c, cfg, emp, m, cfg.categorias)); }
    catch (e) { res.errores.push('Excel ' + m + ': ' + String(e.message || e).slice(0, 160)); }
  }
  for (const m of mesesRec.slice(0, 4)) {
    try { res.excel.push(await excelRecDelMes(c, cfg, emp, m)); }
    catch (e) { res.errores.push('Excel recibidas ' + m + ': ' + String(e.message || e).slice(0, 160)); }
  }
  return res;
}

async function correrTodo(opc) {
  opc = opc || {};
  const c = D.cuenta();
  if (c.error) return { ok: false, error: c.error, falta: 'GOOGLE_SERVICE_ACCOUNT_JSON' };
  const empresas = (await G.sbGet('fact_empresas', 'activa=eq.true&select=id,nombre_comercial,identificacion,gti_ambiente&order=orden.asc'));
  const sa = (await G.sbGet('usuarios', 'rol=eq.superadmin&select=id,email,nombre,estado')).filter((u) => String(u.estado || 'activo').trim().toLowerCase() === 'activo');
  const out = [], t0 = Date.now();
  for (const emp of empresas) {
    const cfg = (await G.sbGet('fprov_config', 'empresa_id=eq.' + encodeURIComponent(emp.id) + '&limit=1'))[0];
    if (!cfg) continue;
    let r;
    try { r = await correrEmpresa(c, emp, cfg, sa, opc.ahora, t0); }
    catch (e) { r = { empresa: emp.id, errores: [String(e.message || e).slice(0, 200)] }; }
    out.push(r);
    try { await G.sbPatch('fprov_config', 'empresa_id=eq.' + encodeURIComponent(emp.id), { diario_en: new Date().toISOString(), diario_resultado: r, reporte_drive: cfg.reporte_drive || {} }); } catch (e) { /* se vuelve a intentar en la próxima corrida */ }
  }
  return { ok: true, empresas: out };
}

// ── Prueba de correo (botones de ⚙ Configuración) ──────────────────────────────────────────
// PDF mínimo de una página, armado a mano con sus posiciones (xref) bien calculadas
function pdfPrueba(linea) {
  const texto = String(linea || 'Prueba de impresion del ERP').replace(/[^\x20-\x7E]/g, '?').replace(/[\\()]/g, ' ');
  const flujo = 'BT /F1 22 Tf 72 700 Td (' + texto + ') Tj 0 -34 Td /F1 12 Tf (Si usted ve esta hoja, el correo y la impresora funcionan.) Tj ET';
  const objs = ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
    '<</Length ' + flujo.length + '>>\nstream\n' + flujo + '\nendstream', '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'];
  let out = '%PDF-1.4\n'; const pos = [];
  objs.forEach((o, i) => { pos.push(out.length); out += (i + 1) + ' 0 obj\n' + o + '\nendobj\n'; });
  const xref = out.length;
  out += 'xref\n0 ' + (objs.length + 1) + '\n0000000000 65535 f \n' + pos.map((x) => String(x).padStart(10, '0') + ' 00000 n \n').join('') +
    'trailer\n<</Size ' + (objs.length + 1) + '/Root 1 0 R>>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(out, 'latin1');
}
async function probarCorreo(ses, body) {
  const hora = new Date(Date.now() - 6 * 3600000).toISOString().replace('T', ' ').slice(0, 16);
  if (body.destino === 'impresora') {
    const empresa = String(body.empresa || '');
    if (!/^[\w\-]{1,60}$/.test(empresa)) return { ok: false, error: 'Empresa no válida.' };
    const cfg = (await G.sbGet('fprov_config', 'empresa_id=eq.' + encodeURIComponent(empresa) + '&select=correo_impresora&limit=1'))[0];
    const dest = cfg && String(cfg.correo_impresora || '').trim();
    if (!dest) return { ok: false, error: 'Esta empresa no tiene el correo de la impresora. Escríbalo, guarde y vuelva a probar.' };
    await M.enviar({ para: [dest], asunto: 'Prueba de impresión del ERP', texto: 'Prueba de impresión del ERP (' + hora + ').', adjuntos: [{ nombre: 'prueba-impresion.pdf', mime: 'application/pdf', bytes: pdfPrueba('Prueba de impresion del ERP ' + hora) }] });
    return { ok: true, enviado_a: dest, imprime: true };
  }
  const u = (await G.sbGet('usuarios', 'id=eq.' + encodeURIComponent(ses.erp_uid) + '&select=email&limit=1'))[0];
  const mi = u && String(u.email || '').trim();
  if (!mi) return { ok: false, error: 'Su usuario no tiene correo en el módulo de Usuarios. Agréguelo y vuelva a probar.' };
  await M.enviar({ para: [mi], asunto: 'Prueba de correo del ERP', texto: 'Si usted lee esto, el ERP ya puede enviar correos (' + hora + ').\n\nAsí le llegarán los avisos de facturas rechazadas o con error.' });
  return { ok: true, enviado_a: mi };
}

// ── Entrada ──────────────────────────────────────────────────────────────
async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) return res.status(500).json({ ok: false, error: 'Faltan SUPABASE_URL o SUPABASE_SERVICE_KEY en Vercel.' });
  let body = req.body; if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  body = body || {};
  const llave = process.env.FPROV_LLAVE_CRON || '';
  const dada = String((req.query && req.query.llave) || (req.headers && req.headers['x-llave']) || '');
  const esReloj = !!llave && (S.igual(dada, llave) || (!!process.env.CRON_SECRET && S.igual(S.portador(req), process.env.CRON_SECRET)));
  const ses = esReloj ? null : S.sesionDe(req);
  if (!esReloj && !ses) return res.status(401).json({ ok: false, error: 'No autorizado.' });
  const accion = String(body.accion || (req.query && req.query.accion) || 'correr');
  try {
    if (accion === 'correr') {
      if (!esReloj && ses.erp_rol !== 'superadmin') return res.status(403).json({ ok: false, error: 'Solo el superadmin.' });
      const todo = await correrTodo();
      if (process.env.FPROV_ACEPTAR_AUTO === '1') { try { todo.aceptacion = await A.correr({}); } catch (e) { todo.aceptacion = { errores: [String(e.message || e).slice(0, 200)] }; } }
      // Correos ya tramitados → carpeta «Facturas tramitadas AAAA» (Kia 29-dic-2026). Nunca frena lo demás.
      try { todo.correos_tramitados = await R.archivarTramitadas({}); } catch (e) { todo.correos_tramitados = { errores: [String(e.message || e).slice(0, 200)] }; }
      return res.status(200).json(todo);
    }
    if (accion === 'recibir') {   // Etapa D: lee el correo de factura@ y registra las facturas electrónicas recibidas
      if (!esReloj && ses.erp_rol !== 'superadmin') return res.status(403).json({ ok: false, error: 'Solo el superadmin.' });
      try {
        const r = await R.revisarCorreo({ presupuesto: PRESUPUESTO_MS() });
        // Aceptación automática (decisión de Kia 7-dic): solo si FPROV_ACEPTAR_AUTO = 1 en Vercel. Antes de eso, solo con el botón del superadmin.
        let aceptacion = null;
        if (process.env.FPROV_ACEPTAR_AUTO === '1') { try { aceptacion = await A.correr({}); } catch (e) { aceptacion = { errores: [String(e.message || e).slice(0, 200)] }; } }
        // Correos ya tramitados → carpeta «Facturas tramitadas AAAA» (Kia 29-dic-2026). Nunca frena lo demás.
        let tramitados = null;
        try { tramitados = await R.archivarTramitadas({}); } catch (e) { tramitados = { errores: [String(e.message || e).slice(0, 200)] }; }
        try { if (tramitados) await G.sbPatch('fprov_correo_estado', 'id=eq.principal', { resumen: Object.assign({}, r, { tramitados }) }); } catch (e) { /* solo informativo */ }
        return res.status(200).json({ ok: !r.falta || r.revisados > 0, resultado: r, aceptacion, tramitados, falta: r.falta || null });
      }
      catch (e) { return res.status(200).json({ ok: false, error: String(e.message || e), falta: e.falta || null }); }
    }
    if (accion === 'probar_lectura') {   // lee los últimos correos con XML y dice qué haría el filtro, SIN guardar nada
      if (!ses || ses.erp_rol !== 'superadmin') return res.status(403).json({ ok: false, error: 'Solo el superadmin.' });
      try { return res.status(200).json(await R.probarLectura({ dias: Number(body.dias) || 30, max: Math.min(Number(body.max) || 6, 10) })); }
      catch (e) { return res.status(200).json({ ok: false, error: String(e.message || e), falta: e.falta || null }); }
    }
    // «Aprobar de todos modos» se quitó (Kia 7-dic): ningún usuario manda facturas a aceptar; las «Sin aceptación de Hacienda» esperan la respuesta.
    // Aceptar facturas recibidas: SOLO el sistema (reloj con FPROV_ACEPTAR_AUTO=1). No hay acción para que un usuario acepte (decisión de Kia 7-dic).
    if (accion === 'probar_correo') {
      if (!ses || ses.erp_rol !== 'superadmin') return res.status(403).json({ ok: false, error: 'Solo el superadmin.' });
      try { return res.status(200).json(await probarCorreo(ses, body)); }
      catch (e) { return res.status(200).json({ ok: false, error: String(e.message || e), falta: e.falta || null }); }
    }
    if (accion === 'excel') {
      if (!ses) return res.status(401).json({ ok: false, error: 'Falta iniciar sesión.' });
      const empresa = String(body.empresa || ''), mes = String(body.mes || '');
      if (!/^[\w\-]{1,60}$/.test(empresa)) return res.status(400).json({ ok: false, error: 'Empresa no válida.' });
      if (!mesValido(mes)) return res.status(400).json({ ok: false, error: 'Mes no válido (AAAA-MM).' });
      const emp = (await G.sbGet('fact_empresas', 'id=eq.' + encodeURIComponent(empresa) + '&select=id,nombre_comercial&limit=1'))[0];
      if (!emp) return res.status(404).json({ ok: false, error: 'No se encontró la empresa.' });
      if (body.tipo === 'recibidas') {   // Excel de las electrónicas recibidas: solo el superadmin (la lista solo la ve él)
        if (ses.erp_rol !== 'superadmin') return res.status(403).json({ ok: false, error: 'Solo el superadmin.' });
        const fr = await filasRecDelMes(empresa, mes);
        if (!fr.length) return res.status(200).json({ ok: false, vacio: true, error: 'No hay facturas electrónicas recibidas de ' + nombreMes(mes) + ' para esta empresa.' });
        res.setHeader('Content-Type', MIME_XLSX);
        res.setHeader('Content-Disposition', 'attachment; filename="' + nombreArchivoExcelRec(emp.nombre_comercial, mes) + '"');
        res.setHeader('X-Filas', String(fr.length));
        return res.status(200).end(crearExcelRec(mes, fr));
      }
      const cfg = (await G.sbGet('fprov_config', 'empresa_id=eq.' + encodeURIComponent(empresa) + '&select=categorias&limit=1'))[0] || {};
      const filas = await filasDelMes(empresa, mes, ses.erp_rol === 'superadmin' ? null : ses.erp_uid);
      if (!filas.length) return res.status(200).json({ ok: false, vacio: true, error: 'No hay facturas de ' + nombreMes(mes) + ' para esta empresa.' });
      const bytes = crearExcel(mes, filas, cfg.categorias);
      res.setHeader('Content-Type', MIME_XLSX);
      res.setHeader('Content-Disposition', 'attachment; filename="' + nombreArchivoExcel(emp.nombre_comercial, mes) + '"');
      res.setHeader('X-Filas', String(filas.length));
      return res.status(200).end(bytes);
    }
    return res.status(400).json({ ok: false, error: 'Acción desconocida.' });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e.message || e) });
  }
}

module.exports = handler;
module.exports.crearExcelRec = crearExcelRec;
module.exports.filasExcelRec = filasExcelRec;
Object.assign(module.exports, { pdfPrueba, probarCorreo, correrEmpresa, correrTodo, crearExcel, filasExcel, filasDelMes, textoAlerta, mesValido, mesAnterior, mesSiguiente, hoyCR, nombreMes, nombreArchivoExcel, faltaCopiar, COLUMNAS });
