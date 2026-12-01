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
//
// Cómo se usa (dos pasos por variante):
//   1) /api/fprov-probar-iva?llave=LA_PALABRA&variante=sin_nodo
//        → emite y devuelve el consecutivo que dio GTI.
//   2) esperar ~1 minuto y abrir
//      /api/fprov-probar-iva?llave=LA_PALABRA&consecutivo=<el de arriba>
//        → dice si Hacienda lo aceptó o lo rechazó, y por qué.
//
// LA_PALABRA es el valor de GTI_LLAVE_PRUEBA en Vercel (la misma de gti-probar-usuarios).
// NUNCA emite en producción: el ambiente va escrito aquí. Nunca imprime usuarios ni claves.
// ══════════════════════════════════════════════════════════════════════════════
const G = require('./_gti');
const P = require('./_gti_payload');

const AMBIENTE = 'pruebas';
const VARIANTES = ['sin_nodo', 'tarifa10', 'tarifa11'];

const hoyCR = () => new Date(Date.now() - 6 * 3600000).toISOString().slice(0, 10);

// El documento de prueba: igual al que arma /api/fprov-emitir, con CONCRE como vendedor
// (en pruebas el vendedor debe ser un contribuyente inscrito con esa actividad, como la FEC-2).
function documentoPrueba(emp) {
  const ced = String(emp.identificacion || '').replace(/\D/g, '');
  const act = String(emp.actividad_economica || '').split('.')[0].replace(/\D/g, '');
  const hoy = hoyCR();
  const total = 1000;
  const doc = {
    id: 'prueba-iva', empresa_id: emp.id, tipo_doc: 'FEC', consecutivo: 'FEC-' + String(Date.now()).slice(-6), fecha: hoy,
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

// Aplica la variante al JSON ya armado
function aplicarVariante(cuerpo, variante) {
  const L = cuerpo.Documentos[0].Lineas[0];
  if (variante === 'sin_nodo') { delete L.Impuestos; return cuerpo; }
  const tarifa = variante === 'tarifa10' ? 10 : 11;
  L.Impuestos = [{ CodigoImp: P.IMP_IVA, PorcentajeImp: 0, MontoImp: 0, CodigoTarifa: tarifa }];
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
    const cred = G.credenciales(empresaId, AMBIENTE, null);

    // Paso 2: ¿qué dijo Hacienda?
    const cons = String((req.query && req.query.consecutivo) || '').replace(/\D/g, '');
    if (cons) {
      const r = await G.llamarGTI(cred, P.METODOS.estado, { consecutivo: cons });
      const e = P.leerEstado(r.datos);
      return res.status(200).json({ ok: true, ambiente: AMBIENTE, consecutivo: cons, http: r.status, estado: e.estado, codigo: e.codigo, mensaje: e.mensaje,
        lectura: e.estado === 'aceptado' ? 'ACEPTADA: esta forma de escribir «sin IVA» sirve.'
          : e.estado === 'rechazado' || e.estado === 'error' ? 'RECHAZADA: esta forma NO sirve. Mande este mensaje.' : 'Todavía en proceso: espere un minuto y abra este mismo enlace otra vez.',
        respuesta_de_gti: G.sinSecretos(r.datos) });
    }

    // Paso 1: emitir la prueba
    const variante = String((req.query && req.query.variante) || 'sin_nodo');
    if (VARIANTES.indexOf(variante) < 0) return res.status(400).json({ ok: false, error: 'variante debe ser una de: ' + VARIANTES.join(', ') });
    const emp = (await G.sbGet('fact_empresas', 'id=eq.' + encodeURIComponent(empresaId) + '&limit=1'))[0];
    if (!emp) return res.status(404).json({ ok: false, error: 'No existe la empresa ' + empresaId });

    const { doc, lineas } = documentoPrueba(emp);
    const cuerpo = aplicarVariante(P.armar(doc, lineas, null, emp, cred, {}), variante);
    const r = await G.llamarGTI(cred, P.METODOS.emitir, { cuerpo });
    const e = P.leerEmision(r.datos);
    return res.status(200).json({
      ok: r.ok && !!e.consecutivo, ambiente: AMBIENTE, variante, http: r.status, consecutivo: e.consecutivo || null, clave: e.clave || null, mensaje: e.mensaje || null,
      siguiente_paso: e.consecutivo ? 'Espere ~1 minuto y abra: /api/fprov-probar-iva?llave=…&consecutivo=' + e.consecutivo : 'GTI no aceptó ni recibir el documento: mande este mensaje.',
      linea_enviada: G.sinSecretos(cuerpo.Documentos[0].Lineas[0]),
      respuesta_de_gti: G.sinSecretos(r.datos),
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String((e && e.message) || e) });
  }
};
module.exports.documentoPrueba = documentoPrueba;
module.exports.aplicarVariante = aplicarVariante;
