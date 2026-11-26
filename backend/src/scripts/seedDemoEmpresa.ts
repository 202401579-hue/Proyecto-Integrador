import mongoose from 'mongoose';
import dotenv from 'dotenv';
import { conectarDB } from '../config/database';
import Proveedor, { IProveedor } from '../models/Proveedor';
import Pedido, { Puntualidad, TipoProducto } from '../models/Pedido';
import Gateway, { IGateway } from '../models/Gateway';
import Descarga from '../models/Descarga';
import Usuario, { IUsuario } from '../models/Usuario';
import Role from '../models/Role';
import Evento from '../models/Evento';
import { obtenerConfiguracionOperativa } from '../services/configuracionOperativa';
import { generarNumeroPedido } from '../services/numeroPedido';
import { clasificarLlegada } from '../services/puntualidad';
import { calcularVentana, esDiaHabil } from '../services/ventanaHoraria';
import { ZONA_HORARIA_EL_SALVADOR } from '../services/kpis';
import { calcularMinutosEspera, calcularPrioridad, prioridadBaseDe } from '../cola/prioridad';
import { marcarPedidosAusentes } from '../services/controlAusencias';
import { programadaParaPuntualidad } from '../cola/programadaParaPuntualidad';

dotenv.config();

/**
 * Datos de demostración "empresa en marcha" (para la defensa final).
 *
 * A diferencia de seedDemoCola.ts (pensado solo para ensayar el Sprint 6),
 * este script llena TODAS las pantallas a la vez: una semana de historial ya
 * finalizado (para que Indicadores y Bitácora no arranquen en cero) más un
 * estado "de ahora mismo" con bahías ocupadas, cola con prioridad real y
 * pedidos agendados, para that recorrer el Tablero, la Cola y la Agenda se
 * vea como un depósito que lleva días funcionando.
 *
 * Nunca borra nada (ni deleteMany ni drop). Lo que sí hace, en cada
 * corrida, es dar de baja (activo: false) el tramo "de ahora" que haya
 * dejado una corrida anterior de ESTE script antes de volver a sembrarlo,
 * para poder correrlo la mañana de la demo sin acumular bahías ocupadas
 * de ensayos viejos. El historial de la semana, en cambio, se siembra una
 * sola vez (no tiene sentido que seis días de "pasado" cambien cada vez
 * que se corre el script); para rehacerlo hay que pasar --reiniciar-historial.
 */

// --------------------------------------------------------------- argumentos
const argv = process.argv.slice(2);
const tieneFlag = (nombre: string): boolean => argv.includes(`--${nombre}`);
const obtenerNumero = (nombre: string, porDefecto: number): number => {
  const prefijo = `--${nombre}=`;
  const argumento = argv.find((valor) => valor.startsWith(prefijo));
  if (argumento === undefined) return porDefecto;
  const valor = Number(argumento.slice(prefijo.length));
  return Number.isFinite(valor) ? valor : porDefecto;
};

const REINICIAR_HISTORIAL = tieneFlag('reiniciar-historial');
/** Minutos hasta que "lleguen" los dos pedidos pensados para registrar en vivo. */
const MINUTOS_HASTA_LLEGADA = obtenerNumero('en-minutos', 10);

/** Marca de origen (campo usuarioCreacion) de cada tramo, para poder reiniciar uno sin tocar el otro. */
const MARCA_HISTORIAL = 'Seed de demo empresa (historial)';
const MARCA_HOY = 'Seed de demo empresa (hoy)';

const MS_POR_MINUTO = 60 * 1000;
const haceMinutos = (minutos: number, desde: Date): Date => new Date(desde.getTime() - minutos * MS_POR_MINUTO);

const horaElSalvador = (fecha: Date): string =>
  new Intl.DateTimeFormat('es-SV', {
    timeZone: ZONA_HORARIA_EL_SALVADOR,
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(fecha);

// ---------------------------------------------------------------- historial
/**
 * Un pedido por día, seis días hacia atrás (se salta los días no hábiles:
 * un depósito de verdad no abre todos los días). La mezcla de puntualidad y
 * tipo de carga es a mano, no al azar, para que la demo sea siempre la
 * misma y se pueda ensayar.
 */
interface OrdenHistorica {
  diasAtras: number;
  hora: number;
  minuto: number;
  tipoProducto: TipoProducto;
  puntualidad: Puntualidad;
  duracionDescargaMinutos: number;
  minutosEsperaEnBahia: number;
}

const ORDENES_HISTORIA: OrdenHistorica[] = [
  { diasAtras: 1, hora: 8, minuto: 30, tipoProducto: 'general', puntualidad: 'A TIEMPO', duracionDescargaMinutos: 32, minutosEsperaEnBahia: 6 },
  { diasAtras: 1, hora: 11, minuto: 15, tipoProducto: 'general', puntualidad: 'A TIEMPO', duracionDescargaMinutos: 28, minutosEsperaEnBahia: 5 },
  { diasAtras: 1, hora: 14, minuto: 0, tipoProducto: 'construcción', puntualidad: 'TARDÍO', duracionDescargaMinutos: 58, minutosEsperaEnBahia: 10 },
  { diasAtras: 2, hora: 9, minuto: 0, tipoProducto: 'general', puntualidad: 'ANTICIPADO', duracionDescargaMinutos: 35, minutosEsperaEnBahia: 8 },
  { diasAtras: 2, hora: 13, minuto: 30, tipoProducto: 'general', puntualidad: 'A TIEMPO', duracionDescargaMinutos: 30, minutosEsperaEnBahia: 4 },
  { diasAtras: 3, hora: 8, minuto: 45, tipoProducto: 'general', puntualidad: 'A TIEMPO', duracionDescargaMinutos: 40, minutosEsperaEnBahia: 12 },
  { diasAtras: 3, hora: 10, minuto: 30, tipoProducto: 'construcción', puntualidad: 'A TIEMPO', duracionDescargaMinutos: 48, minutosEsperaEnBahia: 7 },
  { diasAtras: 3, hora: 15, minuto: 15, tipoProducto: 'general', puntualidad: 'TARDÍO', duracionDescargaMinutos: 33, minutosEsperaEnBahia: 9 },
  { diasAtras: 4, hora: 9, minuto: 30, tipoProducto: 'general', puntualidad: 'A TIEMPO', duracionDescargaMinutos: 29, minutosEsperaEnBahia: 5 },
  { diasAtras: 4, hora: 12, minuto: 0, tipoProducto: 'general', puntualidad: 'ANTICIPADO', duracionDescargaMinutos: 37, minutosEsperaEnBahia: 6 },
  { diasAtras: 5, hora: 8, minuto: 15, tipoProducto: 'general', puntualidad: 'TARDÍO', duracionDescargaMinutos: 34, minutosEsperaEnBahia: 11 },
  { diasAtras: 5, hora: 11, minuto: 45, tipoProducto: 'general', puntualidad: 'A TIEMPO', duracionDescargaMinutos: 31, minutosEsperaEnBahia: 5 },
  { diasAtras: 5, hora: 14, minuto: 30, tipoProducto: 'construcción', puntualidad: 'A TIEMPO', duracionDescargaMinutos: 62, minutosEsperaEnBahia: 8 },
  { diasAtras: 6, hora: 9, minuto: 15, tipoProducto: 'general', puntualidad: 'A TIEMPO', duracionDescargaMinutos: 27, minutosEsperaEnBahia: 4 },
  { diasAtras: 6, hora: 13, minuto: 0, tipoProducto: 'general', puntualidad: 'A TIEMPO', duracionDescargaMinutos: 36, minutosEsperaEnBahia: 7 }
];

/** El día 4 hacia atrás, además, deja un pedido que nunca llegó (lo marca AUSENTE marcarPedidosAusentes al final). */
const DIAS_ATRAS_AUSENTE = 4;

// --------------------------------------------------------------------- hoy
interface PedidoEnCola {
  tipoProducto: TipoProducto;
  puntualidad: Puntualidad;
  minutosAtras: number; // hace cuánto "llegó" (minutosEnEspera se calcula con esto)
}

const COLA_DE_HOY: PedidoEnCola[] = [
  { tipoProducto: 'general', puntualidad: 'TARDÍO', minutosAtras: 55 },
  { tipoProducto: 'general', puntualidad: 'A TIEMPO', minutosAtras: 35 },
  { tipoProducto: 'general', puntualidad: 'ANTICIPADO', minutosAtras: 18 },
  { tipoProducto: 'construcción', puntualidad: 'A TIEMPO', minutosAtras: 40 }
];

interface BahiaOcupada {
  numeroGateway: number;
  tipoProducto: TipoProducto;
  puntualidad: Puntualidad;
  minutosDesdeLlegada: number;
  minutosDesdeInicioDescarga: number;
}

const OCUPADAS_DE_HOY: BahiaOcupada[] = [
  { numeroGateway: 1, tipoProducto: 'general', puntualidad: 'A TIEMPO', minutosDesdeLlegada: 20, minutosDesdeInicioDescarga: 15 },
  { numeroGateway: 5, tipoProducto: 'construcción', puntualidad: 'A TIEMPO', minutosDesdeLlegada: 30, minutosDesdeInicioDescarga: 22 }
];

/** La bahía que se deja fuera de servicio para la demo de Administrador. */
const NUMERO_GATEWAY_FUERA_DE_SERVICIO = 3;

interface PedidoAgendado {
  diasAdelante: number;
  hora: number;
  minuto: number;
  tipoProducto: TipoProducto;
}

const AGENDADOS_DE_HOY: PedidoAgendado[] = [
  { diasAdelante: 1, hora: 9, minuto: 0, tipoProducto: 'general' },
  { diasAdelante: 1, hora: 13, minuto: 0, tipoProducto: 'construcción' }
];

/** Los dos pedidos para registrar la llegada EN VIVO durante la demo. */
const POR_LLEGAR_DE_HOY: Array<{ tipoProducto: TipoProducto; objetivo: Puntualidad }> = [
  { tipoProducto: 'general', objetivo: 'A TIEMPO' },
  { tipoProducto: 'construcción', objetivo: 'TARDÍO' }
];

const DURACION_VENTANA_MINUTOS = 60;

// -------------------------------------------------------------- utilidades
let indiceGeneral = 0;
const siguienteProveedorGeneral = (proveedores: IProveedor[]): IProveedor =>
  proveedores[indiceGeneral++ % proveedores.length];

interface FilaTabla {
  numeroPedido: string;
  tramo: string;
  tipoProducto: TipoProducto;
  detalle: string;
  cuando: string;
}
const filas: FilaTabla[] = [];
const imprimirTabla = (): void => {
  console.log(
    '  Nº pedido'.padEnd(26) + 'Tramo'.padEnd(12) + 'Tipo'.padEnd(14) + 'Detalle'.padEnd(26) + 'Cuándo (El Salvador)'
  );
  filas.forEach((f) =>
    console.log(
      `  ${f.numeroPedido}`.padEnd(26) + f.tramo.padEnd(12) + f.tipoProducto.padEnd(14) + f.detalle.padEnd(26) + f.cuando
    )
  );
};

// -------------------------------------------------------------------- main
/**
 * Un usuario activo con el rol dado (Sprint 7: el rol ya no es un texto en
 * el usuario, es un documento de Role al que el usuario apunta por id).
 */
const buscarUsuarioPorRol = async (nombreRol: string): Promise<IUsuario | null> => {
  const rol = await Role.findOne({ nombreRol, activo: true });
  if (!rol) return null;
  return Usuario.findOne({ roles: rol._id, activo: true });
};

const sembrar = async (): Promise<void> => {
  await conectarDB();

  const { horario, tolerancias, numeroEquipo } = await obtenerConfiguracionOperativa();
  const ahora = new Date();

  const administrador = await buscarUsuarioPorRol('Administrador');
  const coordinador = await buscarUsuarioPorRol('Coordinador');
  const operador = await buscarUsuarioPorRol('Operador');

  if (!administrador || !coordinador || !operador) {
    console.error(
      '[Seed demo empresa] Falta algún usuario base (Administrador, Coordinador u Operador). Corra "npm run seed" primero. No se creó nada.'
    );
    await mongoose.disconnect();
    process.exitCode = 1;
    return;
  }

  const proveedoresGeneral = await Proveedor.find({ categoria: 'general', activo: true });
  const proveedoresConstruccion = await Proveedor.find({ categoria: 'construcción', activo: true });

  if (proveedoresGeneral.length === 0 || proveedoresConstruccion.length === 0) {
    console.error(
      '[Seed demo empresa] Faltan proveedores activos de "general" y/o "construcción". Corra "npm run seed:demo" primero. No se creó nada.'
    );
    await mongoose.disconnect();
    process.exitCode = 1;
    return;
  }

  const gateways = await Gateway.find({ activo: true });
  if (gateways.length !== 5) {
    console.error(
      `[Seed demo empresa] Se esperaban 5 gateways activos y hay ${gateways.length}. Corra "npm run seed:gateways" primero. No se creó nada.`
    );
    await mongoose.disconnect();
    process.exitCode = 1;
    return;
  }
  const gatewayPorNumero = new Map(gateways.map((g) => [g.numeroGateway, g]));
  const proveedorDe = (tipo: TipoProducto): IProveedor =>
    tipo === 'construcción' ? proveedoresConstruccion[0] : siguienteProveedorGeneral(proveedoresGeneral);

  // ---------------------------------------------------------- 1) historial
  if (REINICIAR_HISTORIAL) {
    const pedidosViejos = await Pedido.find({ usuarioCreacion: MARCA_HISTORIAL }).select('_id');
    if (pedidosViejos.length > 0) {
      const ids = pedidosViejos.map((p) => p._id);
      await Pedido.updateMany({ _id: { $in: ids } }, { activo: false });
      await Descarga.updateMany({ pedidoId: { $in: ids } }, { activo: false });
      console.log(`[Seed demo empresa] --reiniciar-historial: ${ids.length} pedido(s) viejos del historial dados de baja.`);
    }
  }

  const yaHayHistorial = await Pedido.exists({ usuarioCreacion: MARCA_HISTORIAL });

  if (yaHayHistorial && !REINICIAR_HISTORIAL) {
    console.log('[Seed demo empresa] El historial de la semana ya existe; no se vuelve a sembrar (use --reiniciar-historial para rehacerlo).');
  } else {
    let gwGeneralIdx = 0;
    const GATEWAYS_GENERAL = [1, 2, 3, 4];

    for (const orden of ORDENES_HISTORIA) {
      const diaBase = new Date(ahora.getTime());
      diaBase.setDate(diaBase.getDate() - orden.diasAtras);
      diaBase.setHours(orden.hora, orden.minuto, 0, 0);

      if (!esDiaHabil(diaBase, horario)) continue; // el depósito no abre ese día

      const ventana = calcularVentana(diaBase, DURACION_VENTANA_MINUTOS);
      const proveedor = proveedorDe(orden.tipoProducto);
      const numeroGateway =
        orden.tipoProducto === 'construcción' ? 5 : GATEWAYS_GENERAL[gwGeneralIdx++ % GATEWAYS_GENERAL.length];
      const gateway = gatewayPorNumero.get(numeroGateway) as IGateway;

      const pedido = await Pedido.create({
        numeroPedido: await generarNumeroPedido(numeroEquipo),
        proveedorId: proveedor._id,
        tipoProducto: orden.tipoProducto,
        fechaHoraProgramada: ventana.inicio,
        duracionEstimadaMinutos: DURACION_VENTANA_MINUTOS,
        inicioVentana: ventana.inicio,
        finVentana: ventana.fin,
        estado: 'FINALIZADO',
        puntualidad: orden.puntualidad,
        fechaHoraLlegadaReal: diaBase,
        fechaHoraIngresoCola: diaBase,
        minutosEnEspera: orden.minutosEsperaEnBahia,
        prioridadCalculada: prioridadBaseDe(orden.puntualidad),
        usuarioCreacion: MARCA_HISTORIAL
      });

      const inicioDescarga = new Date(diaBase.getTime() + orden.minutosEsperaEnBahia * MS_POR_MINUTO);
      const finDescarga = new Date(inicioDescarga.getTime() + orden.duracionDescargaMinutos * MS_POR_MINUTO);

      const descarga = await Descarga.create({
        gatewayId: gateway._id,
        pedidoId: pedido._id,
        operadorId: coordinador._id,
        fechaHoraInicio: inicioDescarga,
        fechaHoraFin: finDescarga,
        duracionMinutos: orden.duracionDescargaMinutos,
        usuarioCreacion: MARCA_HISTORIAL
      });

      const diferencia = Math.round((diaBase.getTime() - ventana.inicio.getTime()) / MS_POR_MINUTO);

      await Evento.create({
        usuarioId: operador._id,
        pedidoId: pedido._id,
        accion: 'LLEGADA_REGISTRADA',
        detalles: { numeroPedido: pedido.numeroPedido, puntualidad: orden.puntualidad, minutosDeDiferencia: diferencia, inicioVentana: ventana.inicio },
        fechaHora: diaBase,
        usuarioCreacion: operador.nombre
      });
      await Evento.create({
        usuarioId: operador._id,
        pedidoId: pedido._id,
        accion: 'INGRESO_COLA',
        detalles: { numeroPedido: pedido.numeroPedido, puntualidad: orden.puntualidad, prioridadCalculada: pedido.prioridadCalculada },
        fechaHora: diaBase,
        usuarioCreacion: operador.nombre
      });
      const detallesGateway = {
        numeroGateway,
        numeroPedido: pedido.numeroPedido,
        tipoCarga: orden.tipoProducto,
        automatica: false
      };
      await Evento.create({
        usuarioId: coordinador._id,
        pedidoId: pedido._id,
        accion: 'GATEWAY_ASIGNADO',
        detalles: { ...detallesGateway, estadoAnteriorDelPedido: orden.puntualidad },
        fechaHora: inicioDescarga,
        usuarioCreacion: coordinador.nombre
      });
      await Evento.create({
        usuarioId: coordinador._id,
        pedidoId: pedido._id,
        accion: 'DESCARGA_INICIADA',
        detalles: { ...detallesGateway, descargaId: String(descarga._id) },
        fechaHora: inicioDescarga,
        usuarioCreacion: coordinador.nombre
      });
      await Evento.create({
        usuarioId: coordinador._id,
        pedidoId: pedido._id,
        accion: 'DESCARGA_FINALIZADA',
        detalles: { numeroGateway, numeroPedido: pedido.numeroPedido, duracionMinutos: orden.duracionDescargaMinutos, descargaId: String(descarga._id) },
        fechaHora: finDescarga,
        usuarioCreacion: coordinador.nombre
      });

      filas.push({
        numeroPedido: pedido.numeroPedido,
        tramo: 'Historial',
        tipoProducto: orden.tipoProducto,
        detalle: `${orden.puntualidad} · GW${numeroGateway}`,
        cuando: horaElSalvador(diaBase)
      });
    }

    // Un pedido que nunca llegó, para que el indicador de cumplimiento tenga
    // también su porción de AUSENTE. marcarPedidosAusentes() lo convierte al
    // final de este script; no hace falta tocarle el estado a mano.
    const diaAusente = new Date(ahora.getTime());
    diaAusente.setDate(diaAusente.getDate() - DIAS_ATRAS_AUSENTE);
    diaAusente.setHours(10, 0, 0, 0);
    const ventanaAusente = calcularVentana(diaAusente, DURACION_VENTANA_MINUTOS);
    const proveedorAusente = proveedorDe('general');
    const pedidoAusente = await Pedido.create({
      numeroPedido: await generarNumeroPedido(numeroEquipo),
      proveedorId: proveedorAusente._id,
      tipoProducto: 'general',
      fechaHoraProgramada: ventanaAusente.inicio,
      duracionEstimadaMinutos: DURACION_VENTANA_MINUTOS,
      inicioVentana: ventanaAusente.inicio,
      finVentana: ventanaAusente.fin,
      estado: 'PROGRAMADO',
      usuarioCreacion: MARCA_HISTORIAL
    });
    filas.push({
      numeroPedido: pedidoAusente.numeroPedido,
      tramo: 'Historial',
      tipoProducto: 'general',
      detalle: 'nunca llegó → AUSENTE',
      cuando: horaElSalvador(diaAusente)
    });
  }

  // ---------------------------------------------------------------- 2) hoy
  const pedidosHoyViejos = await Pedido.find({ usuarioCreacion: MARCA_HOY }).select('_id');
  if (pedidosHoyViejos.length > 0) {
    const ids = pedidosHoyViejos.map((p) => p._id);
    await Pedido.updateMany({ _id: { $in: ids } }, { activo: false });
    await Descarga.updateMany({ pedidoId: { $in: ids } }, { activo: false });
    console.log(`[Seed demo empresa] ${ids.length} pedido(s) "de ahora" de una corrida anterior dados de baja.`);
  }
  await Gateway.updateMany(
    { usuarioActualizacion: MARCA_HOY },
    { estado: 'LIBRE', usuarioActualizacion: MARCA_HOY }
  );

  // -- 2a) cola con prioridad ya envejecida, lista para mostrar sin tener
  // que esperar ni hacer clic en "Reevaluar prioridades" primero.
  for (const item of COLA_DE_HOY) {
    const llegada = haceMinutos(item.minutosAtras, ahora);
    const ventana = calcularVentana(llegada, DURACION_VENTANA_MINUTOS);
    const proveedor = proveedorDe(item.tipoProducto);
    const minutosEnEspera = calcularMinutosEspera(llegada, ahora);
    const prioridadCalculada = calcularPrioridad(item.puntualidad, minutosEnEspera, 20);

    const pedido = await Pedido.create({
      numeroPedido: await generarNumeroPedido(numeroEquipo),
      proveedorId: proveedor._id,
      tipoProducto: item.tipoProducto,
      fechaHoraProgramada: ventana.inicio,
      duracionEstimadaMinutos: DURACION_VENTANA_MINUTOS,
      inicioVentana: ventana.inicio,
      finVentana: ventana.fin,
      estado: 'EN COLA',
      puntualidad: item.puntualidad,
      fechaHoraLlegadaReal: llegada,
      fechaHoraIngresoCola: llegada,
      minutosEnEspera,
      prioridadCalculada,
      usuarioCreacion: MARCA_HOY
    });

    await Evento.create({
      usuarioId: operador._id,
      pedidoId: pedido._id,
      accion: 'LLEGADA_REGISTRADA',
      detalles: { numeroPedido: pedido.numeroPedido, puntualidad: item.puntualidad, minutosDeDiferencia: Math.round((llegada.getTime() - ventana.inicio.getTime()) / MS_POR_MINUTO), inicioVentana: ventana.inicio },
      fechaHora: llegada,
      usuarioCreacion: operador.nombre
    });
    await Evento.create({
      usuarioId: operador._id,
      pedidoId: pedido._id,
      accion: 'INGRESO_COLA',
      detalles: { numeroPedido: pedido.numeroPedido, puntualidad: item.puntualidad, prioridadCalculada },
      fechaHora: llegada,
      usuarioCreacion: operador.nombre
    });

    filas.push({
      numeroPedido: pedido.numeroPedido,
      tramo: 'Hoy/cola',
      tipoProducto: item.tipoProducto,
      detalle: `${item.puntualidad} · prioridad ${prioridadCalculada}`,
      cuando: horaElSalvador(llegada)
    });
  }

  // -- 2b) dos bahías ya ocupadas, para finalizar en vivo durante la demo.
  for (const ocupada of OCUPADAS_DE_HOY) {
    const llegada = haceMinutos(ocupada.minutosDesdeLlegada, ahora);
    const inicioDescarga = haceMinutos(ocupada.minutosDesdeInicioDescarga, ahora);
    const ventana = calcularVentana(llegada, DURACION_VENTANA_MINUTOS);
    const proveedor = proveedorDe(ocupada.tipoProducto);
    const gateway = gatewayPorNumero.get(ocupada.numeroGateway) as IGateway;

    const pedido = await Pedido.create({
      numeroPedido: await generarNumeroPedido(numeroEquipo),
      proveedorId: proveedor._id,
      tipoProducto: ocupada.tipoProducto,
      fechaHoraProgramada: ventana.inicio,
      duracionEstimadaMinutos: DURACION_VENTANA_MINUTOS,
      inicioVentana: ventana.inicio,
      finVentana: ventana.fin,
      estado: 'DESCARGANDO',
      puntualidad: ocupada.puntualidad,
      fechaHoraLlegadaReal: llegada,
      fechaHoraIngresoCola: llegada,
      minutosEnEspera: 0,
      prioridadCalculada: prioridadBaseDe(ocupada.puntualidad),
      usuarioCreacion: MARCA_HOY
    });

    const descarga = await Descarga.create({
      gatewayId: gateway._id,
      pedidoId: pedido._id,
      operadorId: coordinador._id,
      fechaHoraInicio: inicioDescarga,
      fechaHoraFin: null,
      duracionMinutos: null,
      usuarioCreacion: MARCA_HOY
    });

    await Gateway.updateOne({ _id: gateway._id }, { estado: 'OCUPADO', usuarioActualizacion: MARCA_HOY });

    await Evento.create({
      usuarioId: operador._id,
      pedidoId: pedido._id,
      accion: 'LLEGADA_REGISTRADA',
      detalles: { numeroPedido: pedido.numeroPedido, puntualidad: ocupada.puntualidad, minutosDeDiferencia: Math.round((llegada.getTime() - ventana.inicio.getTime()) / MS_POR_MINUTO), inicioVentana: ventana.inicio },
      fechaHora: llegada,
      usuarioCreacion: operador.nombre
    });
    const detallesGateway = { numeroGateway: ocupada.numeroGateway, numeroPedido: pedido.numeroPedido, tipoCarga: ocupada.tipoProducto, automatica: false };
    await Evento.create({
      usuarioId: coordinador._id,
      pedidoId: pedido._id,
      accion: 'GATEWAY_ASIGNADO',
      detalles: { ...detallesGateway, estadoAnteriorDelPedido: ocupada.puntualidad },
      fechaHora: inicioDescarga,
      usuarioCreacion: coordinador.nombre
    });
    await Evento.create({
      usuarioId: coordinador._id,
      pedidoId: pedido._id,
      accion: 'DESCARGA_INICIADA',
      detalles: { ...detallesGateway, descargaId: String(descarga._id) },
      fechaHora: inicioDescarga,
      usuarioCreacion: coordinador.nombre
    });

    filas.push({
      numeroPedido: pedido.numeroPedido,
      tramo: 'Hoy/ocupa',
      tipoProducto: ocupada.tipoProducto,
      detalle: `GW${ocupada.numeroGateway} DESCARGANDO`,
      cuando: horaElSalvador(inicioDescarga)
    });
  }

  // -- 2c) una bahía fuera de servicio, para la pantalla de Gateways del Administrador.
  const gatewayFuera = gatewayPorNumero.get(NUMERO_GATEWAY_FUERA_DE_SERVICIO) as IGateway;
  await Gateway.updateOne({ _id: gatewayFuera._id }, { estado: 'FUERA DE SERVICIO', usuarioActualizacion: MARCA_HOY });
  await Evento.create({
    usuarioId: administrador._id,
    accion: 'GATEWAY_MANTENIMIENTO',
    detalles: { numeroGateway: NUMERO_GATEWAY_FUERA_DE_SERVICIO, estadoNuevo: 'FUERA DE SERVICIO' },
    fechaHora: haceMinutos(45, ahora),
    usuarioCreacion: administrador.nombre
  });

  // -- 2d) agenda: un par de citas para los próximos días.
  for (const agendado of AGENDADOS_DE_HOY) {
    const fecha = new Date(ahora.getTime());
    fecha.setDate(fecha.getDate() + agendado.diasAdelante);
    fecha.setHours(agendado.hora, agendado.minuto, 0, 0);
    const ventana = calcularVentana(fecha, DURACION_VENTANA_MINUTOS);
    const proveedor = proveedorDe(agendado.tipoProducto);

    const pedido = await Pedido.create({
      numeroPedido: await generarNumeroPedido(numeroEquipo),
      proveedorId: proveedor._id,
      tipoProducto: agendado.tipoProducto,
      fechaHoraProgramada: ventana.inicio,
      duracionEstimadaMinutos: DURACION_VENTANA_MINUTOS,
      inicioVentana: ventana.inicio,
      finVentana: ventana.fin,
      estado: 'PROGRAMADO',
      usuarioCreacion: MARCA_HOY
    });

    filas.push({
      numeroPedido: pedido.numeroPedido,
      tramo: 'Hoy/agenda',
      tipoProducto: agendado.tipoProducto,
      detalle: 'PROGRAMADO',
      cuando: horaElSalvador(ventana.inicio)
    });
  }

  // -- 2e) dos pedidos para registrar la llegada EN VIVO durante la demo.
  const llegadaPrevista = new Date(ahora.getTime() + MINUTOS_HASTA_LLEGADA * MS_POR_MINUTO);
  for (const porLlegar of POR_LLEGAR_DE_HOY) {
    const ventana = programadaParaPuntualidad(porLlegar.objetivo, llegadaPrevista, tolerancias, DURACION_VENTANA_MINUTOS);
    const clasificacion = clasificarLlegada(llegadaPrevista, ventana.inicio, tolerancias);
    if (clasificacion !== porLlegar.objetivo) {
      throw new Error(
        `[Seed demo empresa] El pedido por llegar de ${porLlegar.tipoProducto} debía clasificar ${porLlegar.objetivo} pero da ${clasificacion}.`
      );
    }
    const proveedor = proveedorDe(porLlegar.tipoProducto);

    const pedido = await Pedido.create({
      numeroPedido: await generarNumeroPedido(numeroEquipo),
      proveedorId: proveedor._id,
      tipoProducto: porLlegar.tipoProducto,
      fechaHoraProgramada: ventana.inicio,
      duracionEstimadaMinutos: DURACION_VENTANA_MINUTOS,
      inicioVentana: ventana.inicio,
      finVentana: ventana.fin,
      estado: 'PROGRAMADO',
      usuarioCreacion: MARCA_HOY
    });

    filas.push({
      numeroPedido: pedido.numeroPedido,
      tramo: 'Hoy/porLlegar',
      tipoProducto: porLlegar.tipoProducto,
      detalle: `registrar en ~${MINUTOS_HASTA_LLEGADA} min (${porLlegar.objetivo})`,
      cuando: horaElSalvador(llegadaPrevista)
    });
  }

  // Aplica de una vez el pedido AUSENTE del historial (y cualquier otro que
  // ya haya vencido), en vez de esperar a que alguien liste pedidos.
  const marcadosAusentes = await marcarPedidosAusentes(tolerancias);

  console.log('');
  console.log(`[Seed demo empresa] Listo. ${filas.length} pedidos sembrados/actualizados, ${marcadosAusentes} marcado(s) AUSENTE.`);
  console.log('');
  imprimirTabla();
  console.log('');
  console.log('[Seed demo empresa] Recorrido sugerido para la demo:');
  console.log('  1. Indicadores: ya hay una semana de historial (promedios, volumen diario, cumplimiento, ocupación por muelle).');
  console.log('  2. Bitácora: decenas de eventos repartidos en varios días (probá la paginación).');
  console.log(`  3. Tablero: Gateway 1 y 5 OCUPADO (listos para "Finalizar descarga"), Gateway ${NUMERO_GATEWAY_FUERA_DE_SERVICIO} FUERA DE SERVICIO.`);
  console.log('  4. Cola de espera: 4 pedidos esperando, con prioridades ya distintas por el aging.');
  console.log('  5. Agenda de pedidos: dos citas futuras ya cargadas.');
  console.log(`  6. Caseta de arribos: en ~${MINUTOS_HASTA_LLEGADA} min se puede registrar la llegada de los 2 pedidos "por llegar".`);
  console.log('');
  console.log('[Seed demo empresa] Para refrescar el tramo "de ahora" la mañana de la demo, corra este mismo comando otra vez (no duplica el historial).');

  await mongoose.disconnect();
};

sembrar().catch(async (error) => {
  console.error('[Seed demo empresa] Error:', (error as Error).message);
  await mongoose.disconnect();
  process.exit(1);
});
