// ═════════════════════════════════════════════════════════════════════════════════
// Etapa D (parte 2): armar el documento de CONFIRMACIÓN de una factura recibida
//   TipoDoc 5 = aceptación · 6 = aceptación parcial · 7 = rechazo
//
// El manual de GTI trae los códigos (Tabla 1) pero NO los campos de cada uno. Se descubren probando en el GTI de
// PRUEBAS (/api/fprov-probar-iva?confirmacion=5…): GTI dice qué falta y se agrega. Lo aprendido hasta ahora (1-dic-2026):
//   · exige el apartado Medios de Pago · exige al menos una línea de detalle (Lineas) · exige el nodo Impuestos en la línea
// Por eso el documento se arma con el mismo armador de las facturas (P.armar): una línea resumen con el monto de la
// factura recibida, sus Totales y el Receptor (= el proveedor), y se le cambia TipoDoc y se le agrega la Referencia
// a la clave de 50 dígitos de la factura que se confirma.
//
// Variantes (de la más simple a la más completa; la que funcione será la única):
//   1 · factura-like + Referencia   2 · igual sin Receptor   3 · variante 1 + nodo Confirmacion
//   4 · como la 1 pero TipoDoc en texto «5»   5 · como la 1 pero TipoDoc «05»   ctrl · como la 1 pero TipoDoc 1 (control)
// 1-dic-2026: con todo lo anterior bien armado GTI contestó «No se ha indicado ningún valor válido en (TipoDoc)» para el 5.
// ═════════════════════════════════════════════════════════════════════════════════
const P = require('./_gti_payload');

const TIPO_CONFIRMACION = { 5: { mensaje: 1, nombre: 'Aceptación' }, 6: { mensaje: 2, nombre: 'Aceptación parcial' }, 7: { mensaje: 3, nombre: 'Rechazo' } };
const VARIANTES = ['1', '2', '3', '4', '5'];
const CONTROL = 'ctrl';   // solo a pedido: el mismo documento como factura normal (TipoDoc 1), para saber si el problema es el tipo
const CABYS_RESUMEN = '6332000000000';   // el mismo de las pruebas de compra; la línea resume el monto, no detalla productos
const solo = (t) => String(t == null ? '' : t).trim();
const cifras = (t) => solo(t).replace(/\D/g, '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// rec: fila de fprov_recibidas · emp: fila de fact_empresas · opc: {numCuenta, motivo, condicionImpuesto, impuestoAcreditar, gastoAplicable, tipoCambio}
function armarConfirmacion(tipo, rec, emp, variante, opc) {
  opc = opc || {};
  const t = TIPO_CONFIRMACION[Number(tipo)];
  if (!t) throw new Error('El tipo de confirmación debe ser 5, 6 o 7.');
  if (!/^\d{50}$/.test(solo(rec && rec.clave))) throw new Error('La factura no tiene la clave de 50 dígitos.');
  const numCuenta = Number(cifras(opc.numCuenta));
  if (!numCuenta) throw new Error('No se sabe el número de cuenta de GTI.');
  const actividad = solo(emp && emp.actividad_economica).split('.')[0].replace(/\D/g, '');
  if (!actividad) throw new Error('La empresa no tiene código de actividad económica.');
  const motivo = solo(opc.motivo).slice(0, 160) || (Number(tipo) === 5 ? 'Aceptado' : '');
  if (Number(tipo) !== 5 && !motivo) throw new Error('Una aceptación parcial o un rechazo necesita el motivo escrito.');

  const total = r2(rec.total), impuesto = r2(rec.impuesto), subtotal = r2(total - impuesto);
  if (!(subtotal > 0)) throw new Error('La factura recibida no tiene monto.');
  const moneda = solo(rec.moneda).toUpperCase() === 'USD' ? 'USD' : 'CRC';
  const fecha = P.fechaGTI(rec.fecha_emision);
  const ident = cifras(rec.emisor_cedula);
  const pct = impuesto > 0 ? Math.round(impuesto / subtotal * 100) : 0;

  // Documento «de apoyo» para el armador de facturas: una sola línea con el monto de la recibida
  const doc = { id: 'conf-' + solo(rec.id), empresa_id: emp.id, tipo_doc: 'FE', fecha: solo(rec.fecha_emision), moneda,
    tipo_cambio: moneda === 'USD' ? (Number(opc.tipoCambio) || Number(rec.tipo_cambio) || 0) : 0,
    iva_pct: pct, cond_venta: '01', medio_pago: '01', notas: '', total,
    cliente_nombre: solo(rec.emisor_nombre), cliente_tipo_ident: ident.length === 9 ? 1 : 2, cliente_identificacion: ident };
  const linea = { id: 'l1', doc_id: doc.id, orden: 0, codigo: '', descripcion: ('Factura ' + solo(rec.consecutivo)).slice(0, 100), unidad: 'Unid', cabys: CABYS_RESUMEN,
    cantidad: 1, precio_unitario: subtotal, descuento_pct: 0, descuento_monto: 0, iva_pct: pct };
  const cuerpo = P.armar(doc, [linea], { nombre: solo(rec.emisor_nombre), identificacion: ident, tipo_identificacion: ident.length === 9 ? 1 : 2, correo: 'proveedor@ejemplo.test' }, emp, { cuenta: numCuenta });
  const d = cuerpo.Documentos[0];

  d.Encabezado.TipoDoc = Number(tipo);
  // GTI exige el nodo de Impuestos en la línea de toda confirmación (prueba del 1-dic-2026: «Los Impuestos son obligatorios»);
  // una factura sin IVA lo lleva con tarifa exenta, que es la que va con TotalServExento en los totales.
  for (const l of d.Lineas) if (!l.Impuestos) l.Impuestos = [{ CodigoImp: P.IMP_IVA, PorcentajeImp: 0, MontoImp: 0, CodigoTarifa: P.TARIFA_EXENTA }];
  // El armador exige correo para una venta; aquí el «receptor» es el proveedor y NO se le debe mandar nada desde GTI
  if (d.Encabezado.Receptor) { delete d.Encabezado.Receptor.Correo; delete d.Encabezado.Receptor.Copia; }
  d.Referencia = {
    TipoDocRef: rec.tipo_doc === 'NC' ? P.TIPO_DOC_REF.NC : rec.tipo_doc === 'ND' ? P.TIPO_DOC_REF.ND : P.TIPO_DOC_REF.FE,
    NumeroRef: solo(rec.clave),
    FechaRef: fecha,
    AccionRef: P.ACCION_REF.otro_documento,
    RazonNota: motivo,
    UsaClaveExterna: true,
  };
  if (variante === '2') delete d.Encabezado.Receptor;
  if (variante === '4') d.Encabezado.TipoDoc = String(Number(tipo));
  if (variante === '5') d.Encabezado.TipoDoc = '0' + Number(tipo);
  if (variante === CONTROL) { d.Encabezado.TipoDoc = 1; delete d.Referencia; }
  if (variante === '3') {
    // Los nombres del MensajeReceptor de Hacienda, por si GTI los espera tal cual
    d.Confirmacion = {
      Clave: solo(rec.clave), FechaEmisionDoc: fecha, Mensaje: t.mensaje, DetalleMensaje: motivo,
      MontoTotalImpuesto: impuesto,
      CondicionImpuesto: solo(opc.condicionImpuesto) || '01',
      MontoTotalImpuestoAcreditar: r2(opc.impuestoAcreditar != null ? opc.impuestoAcreditar : impuesto),
      MontoTotalDeGastoAplicable: r2(opc.gastoAplicable != null ? opc.gastoAplicable : subtotal),
      TotalFactura: total,
      NumeroCedulaEmisor: ident,
      NumeroCedulaReceptor: cifras(emp && emp.identificacion),
    };
  }
  return cuerpo;
}

module.exports = { armarConfirmacion, TIPO_CONFIRMACION, VARIANTES, CONTROL, CABYS_RESUMEN };
