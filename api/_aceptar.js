// ══════════════════════════════════════════════════════════════════════════════
// ACEPTACIÓN AUTOMÁTICA de las facturas electrónicas RECIBIDAS (decisión de Kia, 7-dic-2026):
// «todo automático: solo quiero saber que fue aceptada y tener a la vista las rechazadas para revisarlas».
//
// Estados de fprov_recibidas que usa este archivo (la tabla no tiene reglas sobre «estado»):
//   Pendiente     ya pasó el filtro del correo (_recibir.js): XML válido, a nuestro nombre, Hacienda se la aceptó al proveedor
//   Enviada       el ERP la aceptó en GTI (ProcesaDocumentoDirecto); falta que Hacienda confirme
//   Aceptada      Hacienda confirmó la aceptación (DocumentosProcesados → EstadoHacienda «Aceptado»)
//   Para revisar  algo falló de verdad (GTI no la acepta, Hacienda rechazó la aceptación o falta el XML).
//                 NUNCA se rechaza sola ante Hacienda: una persona la revisa.
//                 Si GTI o Hacienda no responden NO pasa a revisar: se sigue intentando/consultando en cada corrida.
//                 «Ya cargada» (GTI se quedó con ella durante una falla) tampoco es error: se busca en GTI y se termina sola.
// El detalle queda en la columna «aceptacion» (jsonb): consecutivo y clave de la aceptación, ambiente, intentos, error.
//
// Seguridad:
//   · Solo acepta en el GTI del ambiente de la empresa (fact_empresas.gti_ambiente). Si la empresa está en PRUEBAS, NO toca
//     facturas reales (en pruebas Hacienda no las conoce): se saltan, salvo que quien llama pida «pruebas» a propósito.
//   · Producción necesita GTI_URL_RECEPCION_PRODUCCION (la dirección la da GTI; la deducida no existe).
//   · El reloj solo acepta si FPROV_ACEPTAR_AUTO = 1 en Vercel. Antes de eso, el superadmin acepta con el botón (la primera, mirando).
// ══════════════════════════════════════════════════════════════════════════════
const G = require('./_gti');
const RC = require('./_recepcion');

const BUCKET = 'fact-comprobantes';
const MAX_POR_CORRIDA = 8;
const MAX_INTENTOS = 3;
const HORAS_SIN_RESPUESTA = 48;
const COND_IMPUESTO_DEFECTO = 1;   // «Genera crédito IVA» hasta que finanzas defina por categoría
// «Ya cargada» (Kia 29-dic-2026): si una factura se mandó mientras GTI o Hacienda fallaban, GTI pudo quedarse con ella aunque
// no contestara. Al reintentar, GTI responde «Este documento ya ha sido previamente cargado». Eso NO es un error de la factura:
// el sistema busca en GTI cómo quedó (aceptada, pendiente de aceptar, rechazada) y termina el proceso.
const YA_CARGADA = /previamente\s+cargad|ya\s+(ha\s+sido|fue|est[aá])\s+(previamente\s+)?(cargad|procesad|registrad|aceptad)|ya\s+existe/i;
const MAX_RECUPERAR = 3;             // facturas «ya cargadas» que se buscan en GTI por corrida
const MIN_ENTRE_BUSQUEDAS = 50;      // minutos entre una búsqueda y la siguiente de la misma factura
const HORAS_A_REVISAR = 48;          // si en 48 h no aparece en GTI, pasa a «Para revisar» (y se sigue buscando)
const DIAS_BUSCANDO = 10;            // después de 10 días se deja de buscar sola

const ahoraIso = () => new Date().toISOString();
const fechaCR = (ms) => new Date((ms || Date.now()) - 6 * 3600000).toISOString().slice(0, 10);

function ambienteDe(emp) { return emp && emp.gti_ambiente === 'produccion' ? 'produccion' : 'pruebas'; }

// ¿Se puede aceptar en el GTI de esta empresa? Devuelve {ok, motivo, cred}
function listo(emp, opc) {
  const amb = ambienteDe(emp);
  if (amb === 'pruebas' && !(opc && opc.permitirPruebas)) return { ok: false, motivo: 'la empresa está en el ambiente de PRUEBAS de GTI: las facturas reales no se aceptan ahí' };
  if (amb === 'produccion' && !process.env.GTI_URL_RECEPCION_PRODUCCION) return { ok: false, motivo: 'falta GTI_URL_RECEPCION_PRODUCCION en Vercel (la dirección de producción del API de recepción la da GTI)' };
  let cred;
  try { cred = G.credenciales(emp.id, amb, null); } catch (e) { return { ok: false, motivo: String(e.message || e) }; }
  return { ok: true, cred };
}

async function evento(f, tipo, detalle, quien) {
  try { await G.sbInsert('fprov_eventos', [{ empresa_id: f.empresa_id, tabla: 'fprov_recibidas', registro_id: f.id, tipo, detalle: String(detalle || '').slice(0, 300), usuario_id: (quien && quien.id) || null, usuario_nombre: (quien && quien.nombre) || null }]); } catch (e) { /* la bitácora no frena nada */ }
}

// Cambio de estado con candado: solo si la fila sigue en el estado que se leyó (dos corridas a la vez no la procesan dos veces)
async function mover(f, desde, cambios) {
  const r = await G.sbPatch('fprov_recibidas', 'id=eq.' + encodeURIComponent(f.id) + '&estado=eq.' + encodeURIComponent(desde), Object.assign({ actualizado: ahoraIso() }, cambios));
  return Array.isArray(r) && r.length > 0;
}

// Acepta UNA factura Pendiente. Devuelve {resultado: 'enviada'|'para_revisar'|'reintentar'|'saltada', motivo}
async function aceptarUna(f, emp, opc) {
  opc = opc || {};
  const L = listo(emp, opc);
  if (!L.ok) return { resultado: 'saltada', motivo: L.motivo };
  const prev = f.aceptacion || {};
  const intentos = (Number(prev.intentos) || 0) + 1;
  const base = { ambiente: L.cred.ambiente, intentos, ultimo_intento: ahoraIso(), cond_impuesto: opc.condImpuesto || COND_IMPUESTO_DEFECTO };
  const arch = f.archivos || {};
  if (!arch.xml || !arch.xml.ruta) {
    await mover(f, 'Pendiente', { estado: 'Para revisar', aceptacion: Object.assign({}, prev, base, { error: 'La factura no tiene el XML guardado; no se puede aceptar.' }) });
    await evento(f, 'para_revisar', 'Sin XML guardado', opc.quien);
    return { resultado: 'para_revisar', motivo: 'sin XML' };
  }
  const xml = await G.sbBajar(BUCKET, arch.xml.ruta);
  let pdf = null; if (arch.pdf && arch.pdf.ruta) { try { pdf = await G.sbBajar(BUCKET, arch.pdf.ruta); } catch (e) { pdf = null; } }
  let r;
  try {
    r = await RC.procesarDirecto(L.cred, { accion: RC.ACCION.aceptar, detalle: 'Aceptada automáticamente por el ERP', xml, xmlNombre: f.clave + '.xml', pdf, pdfNombre: pdf ? f.clave + '.pdf' : null, condImpuesto: base.cond_impuesto });
  } catch (e) { r = { ok: false, status: 0, error: String(e.message || e) }; }
  const P = RC.leerProceso(r.datos);
  if (r.ok && P.ok) {
    await mover(f, 'Pendiente', { estado: 'Enviada', aceptacion: Object.assign({}, prev, base, { consecutivo: P.consecutivoAceptacion, clave: P.claveAceptacion, enviada_en: ahoraIso(), error: null }) });
    await evento(f, 'enviada', 'Aceptada en GTI (aceptación ' + (P.consecutivoAceptacion || '?') + '); falta la confirmación de Hacienda', opc.quien);
    return { resultado: 'enviada', consecutivo: P.consecutivoAceptacion };
  }
  const msg = r.error || (r.datos && (r.datos.Message || r.datos.Mensaje || r.datos.Respuesta || (r.datos.crudo && 'GTI respondió algo que no es el API'))) || ('GTI respondió ' + r.status);
  const temporal = !r.status || r.status === 429 || r.status >= 500 || /no contestó/i.test(String(msg));
  if (temporal) {   // Kia 7-dic: si GTI o Hacienda están caídos se sigue intentando en cada corrida hasta tener respuesta
    await G.sbPatch('fprov_recibidas', 'id=eq.' + encodeURIComponent(f.id), { aceptacion: Object.assign({}, prev, base, { error: String(msg).slice(0, 300) }), actualizado: ahoraIso() });
    return { resultado: 'reintentar', motivo: String(msg).slice(0, 160) };
  }
  if (YA_CARGADA.test(String(msg))) {   // GTI ya la tiene: no es un error de la factura, se busca cómo quedó y se termina
    const f2 = Object.assign({}, f, { aceptacion: Object.assign({}, prev, base, { ya_cargada: Object.assign({ desde: ahoraIso(), mensaje: String(msg).slice(0, 200) }, prev.ya_cargada || {}) }) });
    return recuperarCargada(f2, emp, Object.assign({}, opc, { sinProcesados: !!opc.procesadosRevisados }), L);
  }
  await mover(f, 'Pendiente', { estado: 'Para revisar', aceptacion: Object.assign({}, prev, base, { error: 'GTI no aceptó la factura: ' + String(msg).slice(0, 280) }) });
  await evento(f, 'para_revisar', 'GTI no la aceptó: ' + String(msg).slice(0, 200), opc.quien);
  return { resultado: 'para_revisar', motivo: String(msg).slice(0, 160) };
}

const esYaCargada = (f) => { const a = f.aceptacion || {}; return !!a.ya_cargada || YA_CARGADA.test(String(a.error || '')); };

// Busca la factura en la lista de «pendientes de aceptar» de GTI. Devuelve {d, idRegistro} | null. Lanza si GTI no contesta.
async function buscarPendiente(cred, f) {
  const fechas = [f.fecha_emision, f.creado, f.fecha_recepcion].map((x) => (x ? new Date(x).getTime() : NaN)).filter((x) => isFinite(x));
  const desde = fechaCR(Math.min.apply(null, fechas.length ? fechas : [Date.now()]) - 2 * 86400000), hasta = fechaCR(Date.now() + 86400000);
  const r = await RC.pendientes(cred, desde, hasta);
  if (!r.ok) { const e = new Error(r.error || ('GTI respondió ' + r.status)); e.temporal = !r.status || r.status === 429 || r.status >= 500; throw e; }
  const lista = Array.isArray(r.datos) ? r.datos : (r.datos && Array.isArray(r.datos.Documentos) ? r.datos.Documentos : []);
  const clave = String(f.clave);
  const d = lista.find((x) => x && typeof x === 'object' && Object.keys(x).some((k) => String(x[k]) === clave));
  if (!d) return null;
  const idRegistro = d.IdRegistro != null ? d.IdRegistro : d.NumRegistro != null ? d.NumRegistro : d.idRegistro != null ? d.idRegistro : d.Id != null ? d.Id : null;
  return { d, idRegistro };
}

// Termina una factura que GTI dice que «ya tiene cargada». Sirve para las Pendiente (al reintentar) y para las que quedaron
// en «Para revisar» por ese motivo (se revisan solas en cada corrida). Nunca la rechaza.
async function recuperarCargada(f, emp, opc, L) {
  opc = opc || {};
  L = L || listo(emp, opc);
  if (!L.ok) return { resultado: 'saltada', motivo: L.motivo };
  const desdeEst = f.estado;
  const prev = f.aceptacion || {};
  const yc = Object.assign({ desde: ahoraIso() }, prev.ya_cargada || {});
  yc.busquedas = (Number(yc.busquedas) || 0) + 1; yc.revisada = ahoraIso();
  const base = Object.assign({}, prev, { ya_cargada: yc });
  // 1) ¿Ya está procesada en GTI (aceptada, parcial o rechazada)?
  if (!opc.sinProcesados) {
    const ya = await yaProcesadas(emp, [f], opc);
    const d = ya[f.clave];
    if (d) {
      const idEst = Number(d.IdEstadoHacienda), est = String(d.EstadoHacienda || '');
      const acep = Object.assign({}, base, { consecutivo: d.ConsecutivoAceptacion || prev.consecutivo || null, enviada_en: d.FechaEmisionAceptacion || prev.enviada_en || ahoraIso(), estado_hacienda: est, recuperada: true, error: null });
      if (idEst === 1 || /^aceptad/i.test(est)) {
        acep.confirmada_en = ahoraIso();
        await mover(f, desdeEst, { estado: 'Aceptada', hacienda_codigo: String(idEst), hacienda_mensaje: est, aceptacion: acep });
        await evento(f, 'aceptada', 'GTI ya la tenía aceptada (se cargó durante una falla de GTI/Hacienda): aceptación ' + (acep.consecutivo || ''), opc.quien);
        return { resultado: 'aceptada' };
      }
      if (d.IdEstadoHacienda === 'otra' || idEst === 3 || /rechaz/i.test(est)) {
        acep.error = (d.IdEstadoHacienda === 'otra' ? est : 'Hacienda rechazó la aceptación') + '. Revise la factura.';
        acep.ya_cargada = Object.assign({}, yc, { resuelta: ahoraIso() });
        if (desdeEst === 'Para revisar') await G.sbPatch('fprov_recibidas', 'id=eq.' + encodeURIComponent(f.id) + '&estado=eq.' + encodeURIComponent('Para revisar'), { aceptacion: acep, actualizado: ahoraIso() });
        else await mover(f, desdeEst, { estado: 'Para revisar', aceptacion: acep });
        await evento(f, 'para_revisar', acep.error, opc.quien);
        return { resultado: 'para_revisar', motivo: acep.error };
      }
      await mover(f, desdeEst, { estado: 'Enviada', aceptacion: acep });   // aceptada en GTI, falta Hacienda: la confirma la próxima corrida
      await evento(f, 'enviada', 'GTI ya la tenía aceptada (aceptación ' + (acep.consecutivo || '?') + '); falta la confirmación de Hacienda', opc.quien);
      return { resultado: 'enviada' };
    }
  }
  // 2) ¿Quedó cargada pero sin aceptar? Se acepta la que GTI ya tiene (no se vuelve a subir)
  let pend = null, fallo = null;
  try { pend = await buscarPendiente(L.cred, f); } catch (e) { fallo = e; }
  if (pend && pend.idRegistro != null) {
    const cond = opc.condImpuesto || prev.cond_impuesto || COND_IMPUESTO_DEFECTO;
    let r;
    try { r = await RC.procesarPendiente(L.cred, { accion: RC.ACCION.aceptar, detalle: 'Aceptada automáticamente por el ERP', idRegistro: pend.idRegistro, clave: f.clave, condImpuesto: cond }); }
    catch (e) { r = { ok: false, status: 0, error: String(e.message || e) }; }
    const P = RC.leerProceso(r.datos);
    if (r.ok && P.ok) {
      await mover(f, desdeEst, { estado: 'Enviada', aceptacion: Object.assign({}, base, { consecutivo: P.consecutivoAceptacion || null, clave: P.claveAceptacion || null, enviada_en: ahoraIso(), cond_impuesto: cond, recuperada: true, error: null }) });
      await evento(f, 'enviada', 'Estaba cargada en GTI sin aceptar: se aceptó la que GTI ya tenía (aceptación ' + (P.consecutivoAceptacion || '?') + '); falta la confirmación de Hacienda', opc.quien);
      return { resultado: 'enviada', consecutivo: P.consecutivoAceptacion };
    }
    const m2 = r.error || (r.datos && (r.datos.Message || r.datos.Mensaje || r.datos.Respuesta)) || ('GTI respondió ' + r.status);
    fallo = { message: 'GTI no aceptó la factura que ya tenía cargada: ' + String(m2).slice(0, 200), temporal: !r.status || r.status === 429 || r.status >= 500 };
  } else if (pend) fallo = { message: 'GTI la tiene pendiente de aceptar pero no dio su número de registro' };
  // 3) No se pudo terminar todavía: se sigue buscando en las próximas corridas
  const horas = (Date.now() - new Date(yc.desde).getTime()) / 3600000;
  const txt = 'GTI dice que la factura ya estaba cargada (se mandó mientras GTI o Hacienda fallaban). '
    + (fallo ? String(fallo.message || fallo).slice(0, 200) + '. ' : 'Todavía no aparece ni aceptada ni pendiente en GTI. ')
    + 'El sistema la sigue buscando sola y, cuando aparezca, termina la aceptación, la impresión, las carpetas y el Excel.';
  if (desdeEst === 'Pendiente' && horas < HORAS_A_REVISAR) {
    await G.sbPatch('fprov_recibidas', 'id=eq.' + encodeURIComponent(f.id) + '&estado=eq.Pendiente', { aceptacion: Object.assign({}, base, { error: txt }), actualizado: ahoraIso() });
    return { resultado: 'reintentar', motivo: 'ya cargada en GTI: buscando cómo quedó' };
  }
  if (desdeEst === 'Pendiente') {
    await mover(f, 'Pendiente', { estado: 'Para revisar', aceptacion: Object.assign({}, base, { error: txt }) });
    await evento(f, 'para_revisar', 'Ya cargada en GTI y no aparece después de ' + HORAS_A_REVISAR + ' h (se sigue buscando)', opc.quien);
    return { resultado: 'para_revisar', motivo: 'ya cargada en GTI, no aparece' };
  }
  await G.sbPatch('fprov_recibidas', 'id=eq.' + encodeURIComponent(f.id) + '&estado=eq.' + encodeURIComponent('Para revisar'), { aceptacion: Object.assign({}, base, { error: txt }) });
  return { resultado: 'sigue', motivo: 'ya cargada en GTI: todavía no aparece' };
}

// Las «Para revisar» que quedaron así solo porque GTI ya las tenía cargadas: se buscan solas (pocas por corrida, cada ~1 h, hasta 10 días)
async function recuperarParaRevisar(emp, opc, tope) {
  const out = { aceptadas: 0, enviadas: 0, para_revisar: 0, siguen: 0 };
  const filas = (await G.sbGet('fprov_recibidas', 'empresa_id=eq.' + encodeURIComponent(emp.id) + '&estado=eq.' + encodeURIComponent('Para revisar') + '&order=actualizado.asc&limit=200'))
    .filter((f) => {
      if (!esYaCargada(f)) return false;
      const yc = (f.aceptacion || {}).ya_cargada || {};
      if (yc.resuelta) return false;
      if (yc.desde && (Date.now() - new Date(yc.desde).getTime()) > DIAS_BUSCANDO * 86400000) return false;
      return !yc.revisada || (Date.now() - new Date(yc.revisada).getTime()) >= MIN_ENTRE_BUSQUEDAS * 60000;
    })
    .sort((a, b) => String(((a.aceptacion || {}).ya_cargada || {}).revisada || '').localeCompare(String(((b.aceptacion || {}).ya_cargada || {}).revisada || '')));
  if (!filas.length) return out;
  const L = listo(emp, opc); if (!L.ok) return out;
  for (const f of filas.slice(0, tope || MAX_RECUPERAR)) {
    const r = await recuperarCargada(f, emp, opc, L);
    if (r.resultado === 'aceptada') out.aceptadas++; else if (r.resultado === 'enviada') out.enviadas++; else if (r.resultado === 'para_revisar') out.para_revisar++; else out.siguen++;
  }
  return out;
}

// Confirma con Hacienda las «Enviada» de una empresa (una consulta por ambiente para todo el rango)
async function confirmarEmpresa(emp, filas, opc) {
  const out = { aceptadas: 0, para_revisar: 0, esperando: 0, errores: [] };
  if (!filas.length) return out;
  const L = listo(emp, opc);
  if (!L.ok) { out.errores.push(L.motivo); return out; }
  // El rango cubre la fecha de la factura Y la del envío: no se sabe con certeza por cuál de las dos filtra GTI
  // (con solo la del envío, una factura del 2-dic aceptada el 7-dic podía quedar fuera y esperar para siempre).
  const fechas = [];
  filas.forEach((f) => [f.fecha_emision, f.aceptacion && f.aceptacion.enviada_en, f.creado, f.actualizado].forEach((x) => { const t = x ? new Date(x).getTime() : NaN; if (isFinite(t)) fechas.push(t); }));
  const desde = fechaCR(Math.min.apply(null, fechas.length ? fechas : [Date.now()]) - 86400000);
  const hasta = fechaCR(Date.now() + 86400000);
  const r = await RC.procesados(L.cred, desde, hasta, RC.ACCION.aceptar);
  if (!r.ok || !Array.isArray(r.datos)) { out.errores.push('No se pudo consultar a GTI: ' + (r.error || ('respuesta ' + r.status))); return out; }
  const porClave = {}; r.datos.forEach((d) => { if (d && d.ClaveNumerica) porClave[String(d.ClaveNumerica)] = d; });
  for (const f of filas) {
    const d = porClave[f.clave], prev = f.aceptacion || {};
    const est = d ? String(d.EstadoHacienda || '') : '', idEst = d ? Number(d.IdEstadoHacienda) : null;
    if (d && (idEst === 1 || /^aceptad/i.test(est))) {
      await mover(f, 'Enviada', { estado: 'Aceptada', hacienda_codigo: String(idEst), hacienda_mensaje: est, aceptacion: Object.assign({}, prev, { confirmada_en: ahoraIso(), estado_hacienda: est, consecutivo: prev.consecutivo || d.ConsecutivoAceptacion || null }) });
      await evento(f, 'aceptada', 'Hacienda confirmó la aceptación ' + (prev.consecutivo || d.ConsecutivoAceptacion || ''), opc && opc.quien);
      out.aceptadas++;
    } else if (d && (idEst === 3 || /rechaz/i.test(est))) {
      await mover(f, 'Enviada', { estado: 'Para revisar', hacienda_codigo: String(idEst), hacienda_mensaje: est, aceptacion: Object.assign({}, prev, { estado_hacienda: est, error: 'Hacienda rechazó la aceptación. Revise la factura y, si hace falta, escale el caso a GTI.' }) });
      await evento(f, 'para_revisar', 'Hacienda rechazó la aceptación', opc && opc.quien);
      out.para_revisar++;
    } else {
      const horas = (Date.now() - new Date(prev.enviada_en || f.actualizado || Date.now()).getTime()) / 3600000;
      // Sin respuesta: se sigue consultando en cada corrida (no pasa a revisar). Pasadas 48 h se anota para avisar.
      if (horas >= HORAS_SIN_RESPUESTA && !prev.atrasada) await G.sbPatch('fprov_recibidas', 'id=eq.' + encodeURIComponent(f.id) + '&estado=eq.Enviada', { aceptacion: Object.assign({}, prev, { atrasada: ahoraIso() }), actualizado: ahoraIso() });
      out.esperando++;
    }
  }
  return out;
}

// Las facturas de la lista que GTI ya tiene procesadas (aceptadas a mano en el portal). Si la consulta falla, se sigue como si nada.
async function yaProcesadas(emp, filas, opc) {
  const out = {};
  if (!filas.length) return out;
  const L = listo(emp, opc); if (!L.ok) return out;
  const fechas = filas.map((f) => new Date(f.fecha_emision || f.creado || Date.now()).getTime()).filter((x) => isFinite(x));
  const desde = fechaCR(Math.min.apply(null, fechas.length ? fechas : [Date.now()]) - 86400000), hasta = fechaCR(Date.now() + 86400000);
  for (const acc of [RC.ACCION.aceptar, RC.ACCION.parcial, RC.ACCION.rechazar]) {
    try { const r = await RC.procesados(L.cred, desde, hasta, acc); if (r.ok && Array.isArray(r.datos)) r.datos.forEach((d) => { if (d && d.ClaveNumerica && acc === RC.ACCION.aceptar) out[String(d.ClaveNumerica)] = d; else if (d && d.ClaveNumerica) out[String(d.ClaveNumerica)] = Object.assign({}, d, { IdEstadoHacienda: 'otra', EstadoHacienda: acc === RC.ACCION.parcial ? 'Aceptada parcialmente en el portal' : 'Rechazada en el portal' }); }); } catch (e) { /* sin este dato se intenta aceptar normal */ }
  }
  return out;
}

// Baja de GTI la constancia de la aceptación (el XML que se mandó a Hacienda y la respuesta de Hacienda) de las ya Aceptadas,
// la guarda en el almacén y la anota en «archivos» para que la copia a Drive la suba junto a la factura.
async function bajarConstancias(emp, opc, tope) {
  let n = 0;
  const filas = await G.sbGet('fprov_recibidas', 'empresa_id=eq.' + encodeURIComponent(emp.id) + '&estado=eq.Aceptada&order=actualizado.desc&limit=50');
  const faltan = filas.filter((f) => { const a = f.aceptacion || {}, ar = f.archivos || {}; return a.consecutivo && !ar.aceptacion_resp && (Number(a.constancia_intentos) || 0) < 5; });
  if (!faltan.length) return 0;
  const L = listo(emp, opc); if (!L.ok) return 0;
  for (const f of faltan.slice(0, tope || 3)) {
    const a = f.aceptacion || {}, arch = Object.assign({}, f.archivos || {});
    const base = 'recibidas/' + f.empresa_id + '/' + f.clave + '/';
    try {
      const env = RC.xmlDe(await RC.consultaXml(L.cred, a.consecutivo, 2));
      const resp = RC.xmlDe(await RC.consultaXml(L.cred, a.consecutivo, 3));
      if (env) { await G.sbSubir(BUCKET, base + 'aceptacion.xml', Buffer.from(env, 'utf8'), 'application/xml'); arch.aceptacion = { ruta: base + 'aceptacion.xml' }; }
      if (resp) { await G.sbSubir(BUCKET, base + 'aceptacion-respuesta.xml', Buffer.from(resp, 'utf8'), 'application/xml'); arch.aceptacion_resp = { ruta: base + 'aceptacion-respuesta.xml' }; }
      if (arch.drive && (env || resp)) arch.drive = Object.assign({}, arch.drive, { copiado_en: null });   // la próxima copia a Drive sube las nuevas
      await G.sbPatch('fprov_recibidas', 'id=eq.' + encodeURIComponent(f.id), { archivos: arch, aceptacion: Object.assign({}, a, { constancia_intentos: (Number(a.constancia_intentos) || 0) + 1 }), actualizado: ahoraIso() });
      if (resp) n++;
    } catch (e) {
      await G.sbPatch('fprov_recibidas', 'id=eq.' + encodeURIComponent(f.id), { aceptacion: Object.assign({}, a, { constancia_intentos: (Number(a.constancia_intentos) || 0) + 1 }) }).catch(() => {});
    }
  }
  return n;
}

// La corrida completa: acepta las Pendiente y confirma las Enviada. opc: {empresa, max, permitirPruebas, quien, condImpuesto}
async function correr(opc) {
  opc = opc || {};
  const res = { enviadas: 0, para_revisar: 0, reintentar: 0, saltadas: [], aceptadas: 0, esperando: 0, errores: [], en: ahoraIso() };
  const filtroEmp = opc.empresa ? '&id=eq.' + encodeURIComponent(opc.empresa) : '';
  const empresas = await G.sbGet('fact_empresas', 'activa=eq.true&select=id,nombre_comercial,identificacion,gti_ambiente' + filtroEmp);
  let cupo = Math.max(0, Math.min(Number(opc.max) || MAX_POR_CORRIDA, MAX_POR_CORRIDA));
  for (const emp of empresas) {
    try {
      const enviadas = await G.sbGet('fprov_recibidas', 'empresa_id=eq.' + encodeURIComponent(emp.id) + '&estado=eq.Enviada&limit=200');
      const c = await confirmarEmpresa(emp, enviadas, opc);
      res.aceptadas += c.aceptadas; res.para_revisar += c.para_revisar; res.esperando += c.esperando; c.errores.forEach((e) => res.errores.push(emp.id + ': ' + e));
      try { res.constancias = (res.constancias || 0) + await bajarConstancias(emp, opc, 3); } catch (e) { /* se reintenta en la próxima */ }
      try {   // las que GTI dijo que «ya estaban cargadas»: se busca cómo quedaron y se termina el proceso (Kia 29-dic-2026)
        const rc = await recuperarParaRevisar(emp, opc, MAX_RECUPERAR);
        res.aceptadas += rc.aceptadas; res.enviadas += rc.enviadas; res.recuperadas = (res.recuperadas || 0) + rc.aceptadas + rc.enviadas;
      } catch (e) { res.errores.push(emp.id + ': ya cargadas: ' + G.sinSecretos(String(e.message || e)).slice(0, 160)); }
      if (!cupo) continue;
      const pend = await G.sbGet('fprov_recibidas', 'empresa_id=eq.' + encodeURIComponent(emp.id) + '&estado=eq.Pendiente&order=fecha_limite.asc.nullslast,creado.asc&limit=' + cupo);
      // Las que alguien ya aceptó a mano en el portal de GTI no se vuelven a mandar: se marcan Aceptadas con lo que diga GTI
      const ya = await yaProcesadas(emp, pend, opc);
      for (const f of pend) {
        if (!cupo) break;
        const d = ya[f.clave];
        if (d) {
          const idEst = Number(d.IdEstadoHacienda), est = String(d.EstadoHacienda || '');
          const acep = Object.assign({}, f.aceptacion || {}, { consecutivo: d.ConsecutivoAceptacion || null, enviada_en: d.FechaEmisionAceptacion || ahoraIso(), estado_hacienda: est, por_portal: true });
          if (idEst === 1 || /^aceptad/i.test(est)) { acep.confirmada_en = ahoraIso(); await mover(f, 'Pendiente', { estado: 'Aceptada', hacienda_codigo: String(idEst), hacienda_mensaje: est, aceptacion: acep }); await evento(f, 'aceptada', 'Ya estaba aceptada en GTI (portal): aceptación ' + (d.ConsecutivoAceptacion || ''), opc.quien); res.aceptadas++; }
          else if (d.IdEstadoHacienda === 'otra') { acep.error = est + '. Revise si es correcto.'; await mover(f, 'Pendiente', { estado: 'Para revisar', aceptacion: acep }); await evento(f, 'para_revisar', est, opc.quien); res.para_revisar++; }
          else { await mover(f, 'Pendiente', { estado: 'Enviada', aceptacion: acep }); res.esperando++; }
          continue;
        }
        const r = await aceptarUna(f, emp, Object.assign({}, opc, { procesadosRevisados: true }));
        if (r.resultado === 'saltada') { if (res.saltadas.indexOf(emp.id + ': ' + r.motivo) < 0) res.saltadas.push(emp.id + ': ' + r.motivo); break; }
        cupo--;
        if (r.resultado === 'enviada') res.enviadas++; else if (r.resultado === 'aceptada') res.aceptadas++; else if (r.resultado === 'para_revisar') res.para_revisar++; else res.reintentar++;
      }
    } catch (e) { res.errores.push(emp.id + ': ' + G.sinSecretos(String(e.message || e)).slice(0, 200)); }
  }
  return res;
}

// «Reintentar» desde la lista: una factura Para revisar vuelve a Pendiente (se acepta en la próxima corrida)
async function reintentar(id, quien) {
  const f = (await G.sbGet('fprov_recibidas', 'id=eq.' + encodeURIComponent(id) + '&limit=1'))[0];
  if (!f) return { ok: false, error: 'No se encontró la factura.' };
  if (f.estado !== 'Para revisar') return { ok: false, error: 'Solo se reintentan las facturas «Para revisar».' };
  if (f.aceptacion && f.aceptacion.estado_hacienda && /aceptad/i.test(f.aceptacion.estado_hacienda)) return { ok: false, error: 'Esta factura ya fue aceptada por Hacienda.' };
  const ok = await mover(f, 'Para revisar', { estado: f.aceptacion && f.aceptacion.consecutivo && !/rechaz/i.test(f.aceptacion.estado_hacienda || '') ? 'Enviada' : 'Pendiente', aceptacion: Object.assign({}, f.aceptacion || {}, { intentos: 0, error: null, reintentada_en: ahoraIso() }) });
  await evento(f, 'reintento', 'Se volvió a poner en cola para aceptar', quien);
  return { ok };
}

module.exports = { recuperarCargada, recuperarParaRevisar, esYaCargada, YA_CARGADA, bajarConstancias, correr, aceptarUna, confirmarEmpresa, reintentar, listo, ambienteDe, MAX_POR_CORRIDA, COND_IMPUESTO_DEFECTO };
