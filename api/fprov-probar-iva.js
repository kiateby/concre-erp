// ══════════════════════════════════════════════════════════════════════════════
// PRUEBA DEL «SIN IVA» EN LA FACTURA DE COMPRA — solo en el GTI de PRUEBAS
//
// Las facturas del régimen simplificado salen SIN IVA. En el JSON de GTI eso se
// puede escribir de varias maneras, y solo GTI/Hacienda dicen cuál aceptan. Esta
// sonda emite en el ambiente de PRUEBAS (cuenta 5662, nada real) una factura de
// compra de ₡1.000 con cada variante y devuelve qué contestó GTI:
//
//   variante=sin_nodo   la línea no lleva nodo de impuestos (lo que usa el ERP hoy)
//   variante=tarifa10   nodo de IVA con tarifa 0 %, CodigoTarifa 10 (exenta)
//   variante=tarifa11   nodo de IVA con tarifa 0 %, CodigoTarifa 11 (0 % sin derecho a crédito)
//   variante=dimex / dimex11   factura de venta con receptor DIMEX (verifica que Hacienda lo acepta)
//   variante=nosujeto11 / nosujeto10   igual, pero el monto va en «Total No Sujeto» y no en «Total Exento»
//                       (así sale la FEC real que Kia emitió desde el portal de GTI)
//
// Cómo se usa (dos pasos por variante):
//   1) /api/fprov-probar-iva?llave=LA_PALABRA            (emite las tres variantes de la referencia: ref_numero, ref_ceros, ref_letras)
//        → devuelve los consecutivos que dio GTI.  (también variante=sin_nodo|tarifa10|tarifa11 para una sola)
//   2) esperar ~1 minuto y abrir
//      /api/fprov-probar-iva?llave=LA_PALABRA&consecutivo=<los de arriba, separados por coma>
//        → dice si Hacienda lo aceptó o lo rechazó, y por qué.
//
// LA_PALABRA es el valor de GTI_LLAVE_PRUEBA en Vercel (la misma de gti-probar-usuarios).
// NUNCA emite en producción: el ambiente va escrito aquí. Nunca imprime usuarios ni claves.
// ══════════════════════════════════════════════════════════════════════════════
const G = require('./_gti');
const P = require('./_gti_payload');
const C = require('./_confirmacion');
const PT = require('./_portal');
const RC = require('./_recepcion');

const AMBIENTE = 'pruebas';
// Número de la factura del proveedor en la «Referencia» de la FEC. El ERP manda hoy un consecutivo inventado de 20 dígitos;
// la FEC 1488 que Kia hizo en el portal lleva el número real del proveedor (18304). Variantes (todas con el IVA ya aceptado, nosujeto11):
//   ref_numero  NumeroRef = '18304'   (solo dígitos, corto, como la FEC 1488)
//   ref_ceros   NumeroRef = '0846'    (dígitos con ceros a la izquierda, como la factura real de Pollos Don Miguel)
//   ref_letras  NumeroRef = 'A-0846'  (con letra y guion: hay proveedores que numeran así)
const VARIANTES_REF = { ref_numero: '18304', ref_ceros: '0846', ref_letras: 'A-0846' };
// Receptor con DIMEX (factura electrónica normal, TipoDoc 1, IVA 13 %). La ficha se pasa a propósito con el tipo «1 Física»
// (como estaba guardado el DIMEX de Juan Flores) para comprobar que el ERP corrige el tipo y GTI/Hacienda lo aceptan.
//   variante=dimex    DIMEX de 12 dígitos      variante=dimex11   DIMEX de 11 dígitos
//   (opcional &ident=NUMERO para probar con un DIMEX real; si no, se usa uno inventado)
const VARIANTES_DIMEX = { dimex: '155800000001', dimex11: '15580000001' };
// Total del medio de pago (10-dic-2026): la factura 1007 de MONTEDES (₡449 999,98 + 13 %) dio el error 195
// «El campo TotalMedioPago no se colocó o es inválido». El IVA exacto es 58 499,9974; el ERP lo redondea a 58 500,00.
// Se emite en PRUEBAS una factura igual con tres formas, para ver cuál acepta GTI:
//   medio_actual  como lo manda hoy el ERP (IVA y totales a 2 decimales)            → debería repetir el error
//   medio_5dec    IVA, totales y medio de pago con 5 decimales (58 499,9974 / 508 499,9774)
//   medio_solo    todo como hoy, solo el medio de pago con 5 decimales
const VARIANTES_MEDIO = ['medio_actual', 'medio_5dec', 'medio_solo'];
const VARIANTES = VARIANTES_MEDIO.concat(['sin_nodo', 'tarifa10', 'tarifa11', 'nosujeto11', 'nosujeto10'], Object.keys(VARIANTES_REF), Object.keys(VARIANTES_DIMEX));
// «sin_nodo» ya se probó el 30-nov: GTI contestó «Los Impuestos son obligatorios».
// La factura de compra real que Kia emitió desde el portal de GTI (FEC 1488, CONCRE producción) sale con
// «Total No Sujeto», no con «Total Exento»: por eso se prueban también las variantes «nosujeto»,
// que además de la tarifa mueven el monto de los totales de «exento» a «no sujeto».
// (el IVA «no sujeto» ya quedó resuelto el 30-nov; ahora lo que se prueba por defecto es la referencia)
const TODAS = Object.keys(VARIANTES_REF);

const hoyCR = () => new Date(Date.now() - 6 * 3600000).toISOString().slice(0, 10);

// El documento de prueba: igual al que arma /api/fprov-emitir, con CONCRE como vendedor
// (en pruebas el vendedor debe ser un contribuyente inscrito con esa actividad, como la FEC-2).
function documentoPrueba(emp, n) {
  const ced = String(emp.identificacion || '').replace(/\D/g, '');
  const act = String(emp.actividad_economica || '').split('.')[0].replace(/\D/g, '');
  const hoy = hoyCR();
  const total = 1000;
  const doc = {
    id: 'prueba-iva', empresa_id: emp.id, tipo_doc: 'FEC', consecutivo: 'FEC-' + String(Date.now()).slice(-5) + (n || 0), fecha: hoy,
    cliente_nombre: emp.razon_social || emp.nombre_comercial || 'CONCRE', cliente_tipo_ident: ced.length === 9 ? 1 : 2, cliente_identificacion: ced, cliente_actividad: act,
    cliente_correo: '', cliente_telefono: '', cliente_cod_pais: '506', cliente_correos_copia: [],
    moneda: 'CRC', tipo_cambio: 0, iva_pct: 0, cond_venta: '01', medio_pago: '01',
    notas: 'PRUEBA del código sin IVA (no es una compra real)', ref_razon: 'Factura N° PRUEBA de proveedor del régimen simplificado, del ' + hoy.split('-').reverse().join('/'),
    subtotal: total, descuento_total: 0, impuesto_total: 0, total: total,
  };
  const linea = { id: 'l1', doc_id: doc.id, orden: 0, codigo: '', descripcion: 'Prueba de compra sin IVA', unidad: 'Unid', cabys: '6332000000000',
    cantidad: 1, precio_unitario: total, descuento_pct: 0, descuento_monto: 0, iva_pct: 0, subtotal: total, impuesto: 0, total: total };
  return { doc, lineas: [linea] };
}

// Factura electrónica de venta con un receptor DIMEX (₡1.000 + 13 % de IVA)
function documentoDimex(emp, n, ident) {
  const hoy = hoyCR();
  const doc = {
    id: 'prueba-dimex', empresa_id: emp.id, tipo_doc: 'FE', consecutivo: 'FE-' + String(Date.now()).slice(-5) + (n || 0), fecha: hoy,
    cliente_nombre: 'CLIENTE PRUEBA DIMEX', fact_cliente_id: 'prueba', moneda: 'CRC', tipo_cambio: 0, iva_pct: 13, cond_venta: '01', medio_pago: '01',
    notas: 'PRUEBA de receptor con DIMEX (no es una venta real)', subtotal: 1000, descuento_total: 0, impuesto_total: 130, total: 1130,
  };
  const linea = { id: 'l1', doc_id: doc.id, orden: 0, codigo: '', descripcion: 'Prueba de receptor DIMEX', unidad: 'Unid', cabys: '6332000000000',
    cantidad: 1, precio_unitario: 1000, descuento_pct: 0, descuento_monto: 0, iva_pct: 13, subtotal: 1000, impuesto: 130, total: 1130 };
  const cliente = { id: 'prueba', nombre: 'CLIENTE PRUEBA DIMEX', tipo_identificacion: 1, identificacion: ident, correo: 'prueba@concrecr.com' };
  return { doc, lineas: [linea], cliente };
}

// Igual que la factura 1007: un servicio de ₡449 999,98 con 13 % de IVA
function documentoMedio(emp, n, ident) {
  const d = documentoDimex(emp, n, ident);
  d.doc.notas = 'PRUEBA del total del medio de pago (no es una venta real)';
  d.doc.subtotal = 449999.98; d.doc.impuesto_total = 58500; d.doc.total = 508499.98;
  Object.assign(d.lineas[0], { descripcion: 'Prueba total medio de pago', cabys: '5475000000000', precio_unitario: 449999.98, subtotal: 449999.98, impuesto: 58500, total: 508499.98 });
  return d;
}
const r5 = (x) => Math.round(x * 100000) / 100000;

// Aplica la variante al JSON ya armado
function aplicarVariante(cuerpo, variante) {
  const d = cuerpo.Documentos[0], L = d.Lineas[0];
  if (VARIANTES_MEDIO.indexOf(variante) >= 0) {
    if (variante === 'medio_actual') return cuerpo;
    const base = L.PrecioUnitario * L.Cantidad, imp = r5(base * 0.13), total = r5(base + imp);
    if (variante === 'medio_5dec') {
      L.Impuestos[0].MontoImp = imp;
      d.Totales.TotalImpuesto = imp; d.Totales.TotalMontoImpuesto = imp; d.Totales.TotalComprobante = total;
    }
    d.Encabezado.MedioPagos[0].TotalMedioPago = total;
    return cuerpo;
  }
  if (variante === 'sin_nodo') { delete L.Impuestos; return cuerpo; }
  if (VARIANTES_REF[variante] != null) {
    cuerpo = aplicarVariante(cuerpo, 'nosujeto11');
    d.Referencia.NumeroRef = VARIANTES_REF[variante];
    return cuerpo;
  }
  const tarifa = /10$/.test(variante) ? 10 : 11;
  L.Impuestos = [{ CodigoImp: P.IMP_IVA, PorcentajeImp: 0, MontoImp: 0, CodigoTarifa: tarifa }];
  if (/^nosujeto/.test(variante)) {
    // El monto pasa de «exento» a «no sujeto». GTI nombra las columnas en estilo propio (TotalMercaExenta,
    // TotalServExento…); como no se sabe el nombre exacto de la de «no sujeto» se mandan los dos estilos
    // (el deserializador de GTI ignora el que no conoce) y GTI dice cuál falta si se equivoca.
    const T = d.Totales, m = T.TotalExento;
    delete T.TotalExento; delete T.TotalServExento; delete T.TotalMercaExenta;
    T.TotalNoSujeto = m;
    if (P.esServicioLinea(L.Codigo, L.UnidadMedida)) T.TotalServNoSujeto = m;
    else { T.TotalMercaNoSujeta = m; T.TotalMercNoSujeta = m; }
  }
  return cuerpo;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const llave = process.env.GTI_LLAVE_PRUEBA || '';
  if (!llave) return res.status(500).json({ ok: false, error: 'Falta crear la variable GTI_LLAVE_PRUEBA en Vercel (una palabra cualquiera).' });
  if (String((req.query && req.query.llave) || '') !== llave) return res.status(401).json({ ok: false, error: 'Llave incorrecta.' });
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) return res.status(500).json({ ok: false, error: 'Faltan SUPABASE_URL o SUPABASE_SERVICE_KEY en Vercel.' });

  try {
    const empresaId = String((req.query && req.query.empresa) || 'concre');
    let cred = G.credenciales(empresaId, AMBIENTE, null);

    // Paso 2: ¿qué dijo Hacienda? (acepta uno o varios consecutivos separados por coma)
    const lista = String((req.query && req.query.consecutivo) || '').split(',').map((x) => x.replace(/\D/g, '')).filter(Boolean).slice(0, 4);
    if (lista.length) {
      const out = [];
      for (const cons of lista) {
        const r = await G.llamarGTI(cred, P.METODOS.estado, { consecutivo: cons });
        const e = P.leerEstado(r.datos);
        out.push({ consecutivo: cons, http: r.status, estado: e.estado, codigo: e.codigo, mensaje: e.mensaje,
          lectura: e.estado === 'aceptado' ? 'ACEPTADA: esta forma de escribir «sin IVA» sirve.'
            : e.estado === 'rechazado' || e.estado === 'error' ? 'RECHAZADA: esta forma NO sirve.' : 'Todavía en proceso: espere un minuto y abra este mismo enlace otra vez.' });
      }
      if (lista.length === 1) return res.status(200).json(Object.assign({ ok: true, ambiente: AMBIENTE }, out[0]));
      return res.status(200).json({ ok: true, ambiente: AMBIENTE, resultados: out });
    }

    // Etapa D (parte 2): confirmación de una factura RECIBIDA (TipoDoc 5 aceptación · 6 parcial · 7 rechazo), SOLO en pruebas.
    //   /api/fprov-probar-iva?llave=…&confirmacion=5[&variante=1|2|3|todas][&clave=<50 dígitos>][&motivo=texto]
    // Toma los datos de una factura recibida real (la que se indique, o la primera «Por aceptar») y los manda al GTI de PRUEBAS.
    // No cambia nada en fprov_recibidas.
    // Etapa D (parte 2): robot del portal web de GTI, paso 1 = entrar al portal de PRUEBAS y LEER la pantalla de Aceptación (no cambia nada).
    //   /api/fprov-probar-iva?llave=…&portal=leer
    // Usa el mismo usuario y clave del API (GTI_USUARIO_<EMPRESA> / GTI_CLAVE_<EMPRESA>). Si el portal pide la cédula en vez del correo,
    // se agrega la variable GTI_PORTAL_ID_<EMPRESA> (nunca por la dirección). Nunca devuelve usuario, clave ni cookies.
    // ── API DE RECEPCIÓN (aceptar facturas de proveedores), SOLO en PRUEBAS ──────────────────────────────
    //   1) &recepcion=emitir                     emite en pruebas una factura de ₡1.000 + IVA dirigida a la PROPIA empresa
    //   2) esperar ~1 minuto: &recepcion=aceptar&doc=<consecutivo de 20 dígitos del paso 1>
    //        baja el XML de esa factura y la ACEPTA con ProcesaDocumentoDirecto (crédito de IVA)
    //   3) &recepcion=procesados   (y &recepcion=pendientes)   lista lo aceptado/pendiente desde el día 1 del mes
    //   &recepcion=xml&acep=<consecutivo de aceptación>&tipo=3   XML de respuesta de Hacienda de la aceptación
    if (req.query && req.query.recepcion) {
      const modo = String(req.query.recepcion);
      // &ambiente=produccion SOLO para CONSULTAR (pendientes / procesados): no emite ni acepta nada real.
      // Sirve para confirmar la dirección de producción del API de recepción sin pedírsela a GTI.
      if (String(req.query.ambiente || '') === 'produccion') {
        if (modo !== 'pendientes' && modo !== 'procesados' && modo !== 'sondear') return res.status(400).json({ ok: false, error: 'En producción esta prueba solo consulta (pendientes o procesados). No emite ni acepta.' });
        cred = G.credenciales(empresaId, 'produccion', null);
      }
      const hoy = hoyCR(), desde = String(req.query.desde || hoy.slice(0, 8) + '01'), hasta = String(req.query.hasta || hoy);
      const base = (() => { try { return RC.baseRecepcion(cred); } catch (e) { return String(e.message || e); } })();
      if (modo === 'emitir') {
        const emp = (await G.sbGet('fact_empresas', 'id=eq.' + encodeURIComponent(empresaId) + '&limit=1'))[0];
        if (!emp) return res.status(404).json({ ok: false, error: 'No existe la empresa ' + empresaId });
        const ced = String(emp.identificacion || '').replace(/\D/g, '');
        const d = documentoDimex(emp, 9, ced);
        d.doc.cliente_nombre = emp.razon_social || emp.nombre_comercial || 'CONCRE'; d.doc.notas = 'PRUEBA de aceptación de facturas recibidas (no es una venta real)';
        d.cliente = { id: 'prueba', nombre: d.doc.cliente_nombre, tipo_identificacion: ced.length === 9 ? 1 : 2, identificacion: ced, correo: 'prueba@concrecr.com' };
        d.lineas[0].descripcion = 'Prueba de aceptación de gasto';
        const cuerpo = P.armar(d.doc, d.lineas, d.cliente, emp, cred, {});
        const r = await G.llamarGTI(cred, P.METODOS.emitir, { cuerpo });
        const e = P.leerEmision(r.datos);
        return res.status(200).json({ ok: r.ok && !!e.consecutivo, ambiente: AMBIENTE, paso: 'emitir', consecutivo: e.consecutivo || null, mensaje: e.mensaje || null,
          receptor_enviado: G.sinSecretos(cuerpo.Documentos[0].Encabezado && cuerpo.Documentos[0].Encabezado.Receptor || null), respuesta_de_gti: G.sinSecretos(r.datos),
          siguiente_paso: e.consecutivo ? 'Espere ~1 minuto y abra: /api/fprov-probar-iva?llave=…&recepcion=aceptar&doc=' + e.consecutivo : 'GTI no recibió la factura de prueba: mande este resultado.' });
      }
      if (modo === 'aceptar') {
        const cons = String(req.query.doc || '').replace(/\D/g, '');
        if (cons.length !== 20) return res.status(400).json({ ok: false, error: 'Falta &doc= con el consecutivo de 20 dígitos que dio el paso «emitir».' });
        const est = P.leerEstado((await G.llamarGTI(cred, P.METODOS.estado, { consecutivo: cons })).datos);
        if (est.estado !== 'aceptado') return res.status(200).json({ ok: false, ambiente: AMBIENTE, paso: 'esperar', estado_de_la_factura: est.estado, mensaje: est.mensaje, lectura: 'Hacienda todavía no aceptó la factura de prueba (o la rechazó). Espere un minuto y abra este mismo enlace otra vez.' });
        const rx = await G.llamarGTI(cred, P.METODOS.xmlEnviado, { consecutivo: cons });
        const s = String((rx.datos && (rx.datos.xml || rx.datos.Datos || rx.datos.datos)) || '');
        let xml = /^\s*</.test(s) ? s : (() => { try { const t = Buffer.from(s, 'base64').toString('utf8'); return /^\s*</.test(t) ? t : ''; } catch (e) { return ''; } })();
        if (!xml) return res.status(200).json({ ok: false, ambiente: AMBIENTE, paso: 'bajar_xml', http: rx.status, error: 'No se pudo bajar el XML de la factura de prueba.', respuesta_de_gti: G.sinSecretos(rx.datos) });
        const clave = (/<Clave>(\d{50})<\/Clave>/.exec(xml) || [])[1] || null;
        let r;
        try { r = await RC.procesarDirecto(cred, { accion: 1, detalle: 'Prueba de aceptación automática', xml, xmlNombre: (clave || cons) + '.xml', condImpuesto: String(req.query.cond || '1') }); }
        catch (e) { return res.status(200).json({ ok: false, ambiente: AMBIENTE, paso: 'aceptar', error: G.sinSecretos(String(e.message || e)) }); }
        const L = RC.leerProceso(r.datos);
        return res.status(200).json({ ok: r.ok && L.ok, ambiente: AMBIENTE, paso: 'aceptar', direccion_api_recepcion: base, http: r.status, error_de_red: r.error || null, clave_factura: clave,
          consecutivo_aceptacion: L.consecutivoAceptacion, clave_aceptacion: L.claveAceptacion, respuesta_de_gti: r.datos,
          siguiente_paso: L.ok ? 'Espere ~1 minuto y abra: /api/fprov-probar-iva?llave=…&recepcion=procesados' : 'GTI no aceptó la factura: mande este resultado completo.' });
      }
      // &recepcion=sondear&ambiente=produccion — SOLO LECTURA: prueba varias direcciones posibles del API de recepción
      // con la consulta de pendientes y dice cuál contesta como API (JSON) y cuál devuelve la página de error de GTI.
      if (modo === 'sondear') {
        const hostE = (() => { try { return new URL(cred.url).origin; } catch (e) { return 'https://www.facturaelectronica.cr'; } })();
        const cands = [hostE + '/ApiRecepcionDocs/api', hostE + '/ApiRecepcionDocumentos/api', hostE + '/AplicacionFE/ApiRecepcionDocs/api', hostE + '/ApiRecepcion/api', hostE + '/ApiRecepcionDocs/ApiRecepcionDocs/api', 'https://facturaelectronica.cr/ApiRecepcionDocs/api', 'https://gticr.com/AplicacionFE/ApiRecepcionDocs/api', 'https://www.gticr.com/AplicacionFE/ApiRecepcionDocs/api'];
        const txtDe = (t) => { const tit = (/<title>([^<]*)/i.exec(t) || [])[1] || ''; const h = (t.match(/<h[1-6][^>]*>([^<]{1,120})</gi) || []).map((x) => x.replace(/<[^>]+>/g, '').trim()).filter(Boolean); return (tit + ' | ' + h.join(' | ')).slice(0, 300); };
        const out = [];
        for (const b0 of cands) {
          try {
            const r = await fetch(b0 + '/Consulta/PendientesAceptacion', { method: 'POST', headers: { Accept: 'application/json', Usuario: String(cred.usuario), Clave: String(cred.clave), NumCuenta: String(cred.cuenta), FechaDesde: desde, FechaHasta: hasta }, signal: AbortSignal.timeout(12000) });
            const t = await r.text();
            const esJson = /^\s*[[{]/.test(t);
            out.push({ direccion: b0, http: r.status, contesta_como_api: esJson, respuesta: esJson ? G.sinSecretos((() => { try { return JSON.parse(t); } catch (e) { return t.slice(0, 300); } })()) : txtDe(t) });
          } catch (e) { out.push({ direccion: b0, http: 0, error: String(e.message || e).slice(0, 160) }); }
        }
        // control: un método que NO existe en el API de emisión, para comparar el tipo de error
        try { const r = await fetch(G.baseDocumentos(cred.url) + '/MetodoQueNoExiste', { method: 'POST', signal: AbortSignal.timeout(12000) }); const t = await r.text(); out.push({ control_api_emision_metodo_inexistente: true, http: r.status, respuesta: /^\s*[[{]/.test(t) ? G.sinSecretos(t.slice(0, 300)) : txtDe(t) }); } catch (e) { /* sin control */ }
        const buena = out.find((x) => x.contesta_como_api && x.http < 400);
        return res.status(200).json({ ok: !!buena, ambiente: cred.ambiente, paso: 'sondear', direccion_que_funciona: buena ? buena.direccion : null, resultados: out });
      }
      if (modo === 'procesados' || modo === 'pendientes') {
        const out = {};
        if (modo === 'pendientes') out.pendientes = await RC.pendientes(cred, desde, hasta);
        else for (const a of [1, 2, 3]) out[{ 1: 'aceptados', 2: 'parciales', 3: 'rechazados' }[a]] = await RC.procesados(cred, desde, hasta, a);
        Object.keys(out).forEach((k) => { if (out[k]) delete out[k].texto; });
        return res.status(200).json({ ok: Object.keys(out).every((k) => out[k].ok), ambiente: cred.ambiente || AMBIENTE, paso: modo, direccion_api_recepcion: base, desde, hasta, resultados: out });
      }
      if (modo === 'xml') {
        const acep = String(req.query.acep || '').replace(/\D/g, '');
        if (!acep) return res.status(400).json({ ok: false, error: 'Falta &acep= con el consecutivo de aceptación.' });
        const r = await RC.consultaXml(cred, acep, String(req.query.tipo || '3'));
        const d = r.datos;
        return res.status(200).json({ ok: r.ok, ambiente: AMBIENTE, paso: 'xml', http: r.status, respuesta_de_gti: typeof d === 'object' ? JSON.parse(JSON.stringify(d, (k, v) => typeof v === 'string' && v.length > 3000 ? v.slice(0, 3000) + '…' : v)) : d });
      }
      return res.status(400).json({ ok: false, error: 'recepcion debe ser emitir, aceptar, procesados, pendientes o xml.' });
    }

    if (req.query && req.query.portal) {
      const suf = String(empresaId || 'concre').toUpperCase().replace(/[^A-Z0-9]/g, '');
      const idPortal = process.env['GTI_PORTAL_ID_' + suf] || cred.usuario;
      const usaIdPropio = !!process.env['GTI_PORTAL_ID_' + suf];
      let ent;
      try { ent = await PT.entrar(AMBIENTE, idPortal, cred.clave); }
      catch (e) { return res.status(200).json({ ok: false, ambiente: AMBIENTE, paso: 'entrar', error: G.sinSecretos(String(e.message || e)) }); }
      if (!ent.ok) return res.status(200).json({ ok: false, ambiente: AMBIENTE, paso: 'entrar', motivo: ent.motivo, http: ent.http || null, id_usado: usaIdPropio ? 'GTI_PORTAL_ID_' + suf : 'el usuario del API (GTI_USUARIO_' + suf + ')',
        pista: usaIdPropio ? null : 'Si el portal pide la cédula y no el correo, cree en Vercel la variable GTI_PORTAL_ID_' + suf + ' con el número de identificación y vuelva a intentar.' });
      let lectura, salio = false, carga = null, bandeja = null, htmlFinal = null, urlFinal = null;
      try { lectura = await PT.leerAceptacion(AMBIENTE, ent.ses); }
      catch (e) { lectura = { error: G.sinSecretos(String(e.message || e)) }; }
      htmlFinal = lectura && lectura.html; urlFinal = lectura && lectura.url;
      // pasos 2 y 3 (solo si se piden), siempre en el portal de PRUEBAS, con UNA factura recibida:
      //   &portal=cargar&clave=<50 dígitos>      sube XML+PDF y la busca en «Pendiente»
      //   &portal=aceptar&clave=…&detalle=texto  además la selecciona, la acepta con el detalle y la busca en «Aceptados»
      let aceptacion = null;
      const modo = String(req.query.portal);
      // &portal=estado&clave=…  SOLO LECTURA: busca la factura en Pendiente, Aceptados, Parcial y Rechazados y devuelve las filas y los encabezados. No sube ni acepta nada.
      if (modo === 'estado' && lectura && lectura.es_la_pantalla) {
        try {
          const clave = String(req.query.clave || '').replace(/\D/g, '');
          const cons = clave.length === 50 ? clave.slice(21, 41) : '';
          const hoy = hoyCR().split('-').reverse().join('-');
          const estados = { 0: 'pendiente', 1: 'aceptados', 2: 'parcial', 3: 'rechazados' }; const out = {};
          for (const k of Object.keys(estados)) {
            const b = await PT.buscarBandeja(ent.ses, htmlFinal, urlFinal, k, '01-11-2026', hoy);
            if (b.html) { htmlFinal = b.html; urlFinal = b.url || urlFinal; }
            out[estados[k]] = { ok: b.ok, encabezados: b.encabezados, filas: (b.filas || []).filter((f) => !cons || f.celdas.join(' ').indexOf(cons) >= 0), mensajes: b.mensajes };
          }
          carga = { ok: true, solo_lectura: true, consecutivo_buscado: cons || '(todos)', estados: out };
        } catch (e) { carga = { ok: false, error: G.sinSecretos(String(e.message || e)) }; }
      }
      if ((modo === 'cargar' || modo === 'aceptar') && lectura && lectura.es_la_pantalla) {
        try {
          const clave = String(req.query.clave || '').replace(/\D/g, '');
          const q = 'empresa_id=eq.' + encodeURIComponent(empresaId) + (clave ? '&clave=eq.' + encodeURIComponent(clave) : '&estado=eq.Pendiente&order=creado.asc') + '&limit=1';
          const rec = (await G.sbGet('fprov_recibidas', q))[0];
          const hoy = hoyCR().split('-').reverse().join('-');
          const buscar = async (estado) => { const b = await PT.buscarBandeja(ent.ses, htmlFinal, urlFinal, estado, '01-11-2026', hoy); if (b.html) { htmlFinal = b.html; urlFinal = b.url || urlFinal; } return b; };
          const suya = (b) => (b.filas || []).find((f) => f.celdas.join(' ').indexOf(String(rec.consecutivo)) >= 0);
          if (!rec) carga = { ok: false, motivo: 'No se encontró la factura recibida.' };
          else {
            let b0 = modo === 'aceptar' ? await buscar(0) : null;
            if (b0 && suya(b0)) { carga = { ok: true, ya_estaba_en_la_bandeja: true, factura: { proveedor: rec.emisor_nombre, consecutivo: rec.consecutivo, total: rec.total } }; }
            else {
              const arch = rec.archivos || {};
              if (!arch.xml || !arch.xml.ruta) carga = { ok: false, motivo: 'La factura no tiene el XML guardado.' };
              else {
                const xml = await G.sbBajar('fact-comprobantes', arch.xml.ruta);
                const pdf = arch.pdf && arch.pdf.ruta ? await G.sbBajar('fact-comprobantes', arch.pdf.ruta) : null;
                const nom = String(rec.clave);
                const c = await PT.cargarDocumento(ent.ses, htmlFinal, urlFinal, { nombre: nom + '.xml', contenido: xml }, pdf ? { nombre: nom + '.pdf', contenido: pdf } : null);
                carga = { ok: c.ok, http: c.http, mensajes_del_portal: c.mensajes, factura: { proveedor: rec.emisor_nombre, consecutivo: rec.consecutivo, total: rec.total }, subio_pdf: !!pdf };
                if (c.html) { htmlFinal = c.html; urlFinal = c.url || urlFinal; }
              }
            }
            if (carga && carga.ok !== false) {
              const b = await buscar(0);
              bandeja = { ok: b.ok, http: b.http, pendientes: b.filas, sin_documentos: b.sin_documentos };
              if (modo === 'aceptar') {
                const fila = suya(b);
                if (!fila || !fila.casilla) aceptacion = { ok: false, motivo: 'La factura no apareció en la bandeja de pendientes, no se puede aceptar.' };
                else {
                  const detalle = String(req.query.detalle || 'Prueba de aceptación automática').slice(0, 160);
                  const a = await PT.accionSobreFacturas(ent.ses, htmlFinal, urlFinal, [fila.casilla], 'aceptar', detalle);
                  aceptacion = { ok: a.ok, paso: a.paso, http: a.http, motivo: a.motivo || null, mensajes_del_portal: a.mensajes, detalle_enviado: detalle };
                  if (a.html) { htmlFinal = a.html; urlFinal = a.url || urlFinal; }
                  const ba = await buscar(1);
                  aceptacion.en_aceptados = (ba.filas || []).filter((f) => f.celdas.join(' ').indexOf(String(rec.consecutivo)) >= 0);
                  const bp = await buscar(0);
                  aceptacion.sigue_pendiente = !!suya(bp);
                }
              }
            }
          }
        } catch (e) { carga = carga || { ok: false }; carga.error = G.sinSecretos(String(e.message || e)); }
      }
      if (htmlFinal) salio = await PT.salir(ent.ses, htmlFinal, urlFinal);
      if (lectura) { delete lectura.html; delete lectura.url; }
      return res.status(200).json({ ok: !!(lectura && lectura.es_la_pantalla) && (carga ? carga.ok !== false : true) && (aceptacion ? aceptacion.ok !== false : true), ambiente: AMBIENTE, paso: aceptacion ? 'aceptar' : (carga ? 'cargar' : 'leer_aceptacion'), id_usado: usaIdPropio ? 'GTI_PORTAL_ID_' + suf : 'el usuario del API', sesion_cerrada: salio, carga, bandeja_pendientes: bandeja, aceptacion, pantalla: carga ? undefined : lectura });
    }

    // Etapa D (parte 2): ¿existe otro método de GTI para las confirmaciones? Solo lectura de la ayuda de GTI y pedidos de prueba a PRUEBAS.
    //   /api/fprov-probar-iva?llave=…&buscar_metodos=1[&clave=…]
    if (req.query && req.query.buscar_metodos) {
      const base = G.baseDocumentos(cred.url), raiz = base.replace(/\/api\/Documentos$/i, '');
      const leer = async (url, init) => { try { const r = await fetch(url, Object.assign({ signal: AbortSignal.timeout(12000) }, init || {})); const t = await r.text(); return { http: r.status, texto: t }; } catch (e) { return { http: 0, texto: String(e.message || e) }; } };
      const ayuda = [];
      for (const ruta of ['/Help', '/api/Help', '/swagger/ui/index', '/swagger/docs/v1', '/swagger/v1/swagger.json', '/api/Documentos', '/api']) {
        const r = await leer(raiz + ruta);
        const metodos = Array.from(new Set((r.texto.match(/api\/Documentos\/[A-Za-z]+/g) || []).concat(r.texto.match(/"(?:operationId|path)"\s*:\s*"[^"]{3,80}"/g) || []))).slice(0, 60);
        ayuda.push({ ruta, http: r.http, metodos_que_aparecen: metodos, inicio: r.http === 200 ? r.texto.replace(/\s+/g, ' ').slice(0, 200) : undefined });
      }
      const emp = (await G.sbGet('fact_empresas', 'id=eq.' + encodeURIComponent(empresaId) + '&limit=1'))[0];
      const rec = (await G.sbGet('fprov_recibidas', 'empresa_id=eq.' + encodeURIComponent(empresaId) + '&estado=eq.Pendiente&order=creado.asc&limit=1'))[0];
      const probados = [];
      if (emp && rec) {
        const cuerpo = C.armarConfirmacion('5', rec, emp, '1', { numCuenta: cred.cuenta });
        for (const ruta of ['CargarConfirmacion', 'CargarMensajeReceptor', 'ConfirmarDocumento', 'CargarRecepcion', 'CargarDocumentoRecibido', 'AceptarDocumento', 'CargarAceptacion', 'RecepcionDocumento', 'CargarMensaje', 'ConfirmarComprobante', 'CargarConfirmacionDocumento', 'ConfirmarRecepcion', 'AceptarComprobante', 'CargarRespuesta']) {
          const r = await G.llamarGTI(cred, { ruta, verbo: 'POST', cuerpo: true, respuesta: 'json' }, { cuerpo });
          probados.push({ ruta, http: r.status, respuesta: r.datos ? JSON.stringify(G.sinSecretos(r.datos)).slice(0, 220) : (r.error || null) });
        }
      }
      return res.status(200).json({ ok: true, ambiente: AMBIENTE, ayuda_de_gti: ayuda, metodos_probados: probados });
    }

    if (req.query && req.query.confirmacion) {
      const tipo = String(req.query.confirmacion);
      if (!C.TIPO_CONFIRMACION[tipo]) return res.status(400).json({ ok: false, error: 'confirmacion debe ser 5, 6 o 7.' });
      const emp = (await G.sbGet('fact_empresas', 'id=eq.' + encodeURIComponent(empresaId) + '&limit=1'))[0];
      if (!emp) return res.status(404).json({ ok: false, error: 'No existe la empresa ' + empresaId });
      const clave = String(req.query.clave || '').replace(/\D/g, '');
      const q = 'empresa_id=eq.' + encodeURIComponent(empresaId) + (clave ? '&clave=eq.' + encodeURIComponent(clave) : '&estado=eq.Pendiente&order=creado.asc') + '&limit=1';
      const rec = (await G.sbGet('fprov_recibidas', q))[0];
      if (!rec) return res.status(404).json({ ok: false, error: 'No se encontró la factura recibida' + (clave ? ' con esa clave.' : ' «Por aceptar».') });
      const vv = String(req.query.variante || 'todas');
      if (vv !== 'todas' && vv !== C.CONTROL && C.VARIANTES.indexOf(vv) < 0) return res.status(400).json({ ok: false, error: 'variante debe ser «todas», 1 a 5 o «ctrl».' });
      const salida = [];
      for (const v of (vv === 'todas' ? C.VARIANTES : [vv])) {
        let cuerpo; try { cuerpo = C.armarConfirmacion(tipo, rec, emp, v, { numCuenta: cred.cuenta, motivo: req.query.motivo || (tipo === '5' ? '' : 'Prueba') }); }
        catch (e) { salida.push({ variante: v, ok: false, error: String(e.message || e) }); continue; }
        const r = await G.llamarGTI(cred, P.METODOS.emitir, { cuerpo });
        const e = P.leerEmision(r.datos);
        salida.push({ variante: v, ok: r.ok && !!e.consecutivo, http: r.status, consecutivo: e.consecutivo || null, mensaje: e.mensaje || null,
          respuesta_de_gti: G.sinSecretos(r.datos), enviado: G.sinSecretos(cuerpo.Documentos[0]) });
      }
      const cons = salida.filter((x) => x.consecutivo).map((x) => x.consecutivo);
      return res.status(200).json({ ok: cons.length > 0, ambiente: AMBIENTE, tipo_documento: Number(tipo), factura: { proveedor: rec.emisor_nombre, consecutivo: rec.consecutivo, total: rec.total }, resultados: salida,
        siguiente_paso: cons.length ? 'Espere ~1 minuto y abra: /api/fprov-probar-iva?llave=…&consecutivo=' + cons.join(',') : 'GTI no recibió ninguna variante: mande este resultado completo.' });
    }

    // Paso 1: emitir la prueba (una variante, o «todas» = las dos con nodo de impuestos)
    const variante = String((req.query && req.query.variante) || 'todas');
    if (variante !== 'todas' && variante !== 'medio' && VARIANTES.indexOf(variante) < 0) return res.status(400).json({ ok: false, error: 'variante debe ser «todas» o una de: ' + VARIANTES.join(', ') });
    const emp = (await G.sbGet('fact_empresas', 'id=eq.' + encodeURIComponent(empresaId) + '&limit=1'))[0];
    if (!emp) return res.status(404).json({ ok: false, error: 'No existe la empresa ' + empresaId });

    const lanzar = async (v, n) => {
      let cuerpo;
      if (VARIANTES_MEDIO.indexOf(v) >= 0) {
        const d = documentoMedio(emp, n, String((req.query && req.query.ident) || '').replace(/\D/g, '') || VARIANTES_DIMEX.dimex);
        cuerpo = aplicarVariante(P.armar(d.doc, d.lineas, d.cliente, emp, cred, {}), v);
      } else if (VARIANTES_DIMEX[v]) {
        const ident = String((req.query && req.query.ident) || '').replace(/\D/g, '') || VARIANTES_DIMEX[v];
        const d = documentoDimex(emp, n, ident);
        cuerpo = P.armar(d.doc, d.lineas, d.cliente, emp, cred, {});
      } else {
        const { doc, lineas } = documentoPrueba(emp, n);
        cuerpo = aplicarVariante(P.armar(doc, lineas, null, emp, cred, {}), v);
      }
      const r = await G.llamarGTI(cred, P.METODOS.emitir, { cuerpo });
      const e = P.leerEmision(r.datos);
      return { variante: v, ok: r.ok && !!e.consecutivo, http: r.status, consecutivo: e.consecutivo || null, mensaje: e.mensaje || null,
        linea_enviada: G.sinSecretos(cuerpo.Documentos[0].Lineas[0]), totales_enviados: cuerpo.Documentos[0].Totales, medio_pago_enviado: cuerpo.Documentos[0].Encabezado && cuerpo.Documentos[0].Encabezado.MedioPagos, receptor_enviado: G.sinSecretos(cuerpo.Documentos[0].Encabezado && cuerpo.Documentos[0].Encabezado.Receptor || null), referencia_enviada: G.sinSecretos(cuerpo.Documentos[0].Referencia || null), respuesta_de_gti: G.sinSecretos(r.datos) };
    };
    const vs = variante === 'todas' ? TODAS : (variante === 'medio' ? VARIANTES_MEDIO : [variante]);
    const res1 = [];
    for (let i = 0; i < vs.length; i++) res1.push(await lanzar(vs[i], i + 1));
    const cons = res1.filter((x) => x.consecutivo).map((x) => x.consecutivo);
    return res.status(200).json({
      ok: cons.length > 0, ambiente: AMBIENTE, emitidas: res1,
      siguiente_paso: cons.length ? 'Espere ~1 minuto y abra: /api/fprov-probar-iva?llave=…&consecutivo=' + cons.join(',') : 'GTI no aceptó ni recibir los documentos: mande este mensaje.',
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String((e && e.message) || e) });
  }
};
module.exports.documentoPrueba = documentoPrueba;
module.exports.documentoDimex = documentoDimex;
module.exports.aplicarVariante = aplicarVariante;
