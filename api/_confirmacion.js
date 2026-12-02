// ═════════════════════════════════════════════════════════════════════════════════
// Etapa D (parte 2): armar el documento de CONFIRMACIÓN de una factura recibida
//   TipoDoc 5 = aceptación · 6 = aceptación parcial · 7 = rechazo
//
// El manual de GTI trae los códigos (Tabla 1) pero NO los campos que lleva cada uno: las tablas solo tienen
// columnas para FE, ND, NC, TE, FEC, FEE y REP. Por eso aquí hay VARIAS formas candidatas, de la más simple a la
// más completa, y solo se prueban en el GTI de PRUEBAS (/api/fprov-probar-iva?confirmacion=5…). GTI contesta qué
// campo falta o sobra, y con eso se va afinando hasta que Hacienda acepte. Cuando una forma funcione se deja
// como la única y se usa en producción.
//
// Los nombres de los campos que NO están en el manual salen del mensaje de aceptación de Hacienda (MensajeReceptor):
// Clave, FechaEmisionDoc, Mensaje (1 aceptado · 2 parcial · 3 rechazado), DetalleMensaje, MontoTotalImpuesto,
// CondicionImpuesto, MontoTotalImpuestoAcreditar, MontoTotalDeGastoAplicable, TotalFactura. GTI ignora lo que no conoce,
// así que mandarlos de más no daña.
// ═════════════════════════════════════════════════════════════════════════════════
const P = require('./_gti_payload');

const TIPO_CONFIRMACION = { 5: { mensaje: 1, nombre: 'Aceptación' }, 6: { mensaje: 2, nombre: 'Aceptación parcial' }, 7: { mensaje: 3, nombre: 'Rechazo' } };
const VARIANTES = ['1', '2', '3'];
const solo = (t) => String(t == null ? '' : t).trim();
const cifras = (t) => solo(t).replace(/\D/g, '');

// rec: fila de fprov_recibidas · emp: fila de fact_empresas · opc: {numCuenta, motivo, condicionImpuesto, impuestoAcreditar, gastoAplicable}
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
  const total = Number(rec.total) || 0, impuesto = Number(rec.impuesto) || 0;
  const monedaCod = P.MONEDA[solo(rec.moneda).toUpperCase()] || P.MONEDA.CRC;
  const fecha = P.fechaGTI(rec.fecha_emision);

  const Encabezado = {
    TipoDoc: Number(tipo),
    Sucursal: Number(emp && emp.casa_matriz) || 1,
    Terminal: Number(emp && emp.punto_venta) || 1,
    CondicionVenta: 1,
    Moneda: monedaCod,
    SituacionEnvio: 1,
    CodigoActividad: /^\d+$/.test(actividad) ? actividad + '.0' : actividad,
    FechaFactura: fecha,
    // GTI exige el apartado de medios de pago en todo documento (lo contestó así la prueba del 1-dic-2026)
    MedioPagos: [{ TipoMedioPago: '1', TotalMedioPago: Math.round(total * 100) / 100 }],
  };
  const Referencia = {
    TipoDocRef: rec.tipo_doc === 'NC' ? P.TIPO_DOC_REF.NC : rec.tipo_doc === 'ND' ? P.TIPO_DOC_REF.ND : P.TIPO_DOC_REF.FE,
    NumeroRef: solo(rec.clave),
    FechaRef: fecha,
    AccionRef: P.ACCION_REF.otro_documento,
    RazonNota: motivo || 'Aceptado',
    UsaClaveExterna: true,
  };
  const documento = { Encabezado, Referencia, Extra: { EsVersion4_4: true } };

  if (variante === '2' || variante === '3') {
    // El «receptor» de este documento es el proveedor que emitió la factura
    Encabezado.Receptor = { TipoIdentificacion: cifras(rec.emisor_cedula).length === 9 ? 1 : 2, NumeroIdentificacion: cifras(rec.emisor_cedula), Nombre: solo(rec.emisor_nombre).slice(0, 100) };
    documento.Totales = { TotalImpuesto: Math.round(impuesto * 100) / 100, TotalMontoImpuesto: Math.round(impuesto * 100) / 100, TotalComprobante: Math.round(total * 100) / 100 };
  }
  if (variante === '3') {
    // Los nombres del MensajeReceptor de Hacienda, por si GTI los espera tal cual
    documento.Confirmacion = {
      Clave: solo(rec.clave), FechaEmisionDoc: fecha, Mensaje: t.mensaje, DetalleMensaje: motivo,
      MontoTotalImpuesto: Math.round(impuesto * 100) / 100,
      CondicionImpuesto: solo(opc.condicionImpuesto) || '01',
      MontoTotalImpuestoAcreditar: Math.round((opc.impuestoAcreditar != null ? Number(opc.impuestoAcreditar) : impuesto) * 100) / 100,
      MontoTotalDeGastoAplicable: Math.round((opc.gastoAplicable != null ? Number(opc.gastoAplicable) : total - impuesto) * 100) / 100,
      TotalFactura: Math.round(total * 100) / 100,
      NumeroCedulaEmisor: cifras(rec.emisor_cedula),
      NumeroCedulaReceptor: cifras(emp && emp.identificacion),
    };
  }
  return { NumCuenta: numCuenta, Documentos: [documento] };
}

module.exports = { armarConfirmacion, TIPO_CONFIRMACION, VARIANTES };
