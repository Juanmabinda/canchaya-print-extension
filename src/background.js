// Service worker de la extension de impresion.
//
// Vive entre 3 mundos:
//   1) UI del popup (popup.html → mensajes via chrome.runtime.sendMessage)
//   2) Web del POS (content.js → mensajes via chrome.runtime.sendMessage
//      forwardeados desde window.postMessage del POS)
//   3) Chrome printing API (chrome.printing.* — listar impresoras, submitJob)
//
// chrome.storage.local guarda el agent_token + el printer_uid configurado.
// El servidor reconoce este token igual que al agente Go (mismo endpoint
// /api/agent_pair para canjear codigo → token).

import { CURRENT_BRAND } from "./brand.js"

const STORAGE_KEYS = {
  TOKEN: "agent_token",
  CLUB_ID: "club_id",
  CLUB_NAME: "club_name",
  PRIMARY_PRINTER: "primary_printer_device_id",
  SERVER: "server_url"
}

const DEFAULT_SERVER = CURRENT_BRAND.default_server

// === Mensajeria ===
//
// Entrada desde popup.html o content.js. type discrimina la accion:
//   - "PAIR_AGENT" → canjear codigo de 6 chars por agent_token
//   - "LIST_PRINTERS" → devolver impresoras del SO (chrome.printing)
//   - "SET_PRIMARY_PRINTER" → guardar device_id elegido en storage
//   - "PRINT_TEST" → submitJob a la primary printer con un texto fijo
//   - "PRINT_JOB" → submitJob con payload arbitrario (desde el POS)
//   - "GET_STATUS" → token presente, primary printer, etc.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handler = MESSAGE_HANDLERS[msg?.type]
  if (!handler) {
    sendResponse({ ok: false, error: `Tipo desconocido: ${msg?.type}` })
    return
  }
  // Devolvemos true para mantener el canal abierto y poder responder async.
  // Sin esto, sendResponse despues de un await NO llega al caller.
  handler(msg, sender).then(sendResponse).catch((e) => {
    sendResponse({ ok: false, error: e?.message || String(e) })
  })
  return true
})

// === Background polling (chrome.alarms) ===
//
// El consumer JS del POS solo polea pending mientras hay una pestaña
// abierta. Para clubes con varias PCs donde alguna cierra el browser,
// agregamos un alarm que despierta el service worker cada 30s y polea
// el endpoint /api/extension/pending (auth por Bearer token). Asi no
// se pierden jobs aunque ninguna pestaña este abierta.
//
// chrome.alarms minimum periodInMinutes en MV3 = 0.5 (30s).
const ALARM_NAME = "ext-print-bg-poll"

chrome.runtime.onInstalled.addListener(() => setupBackgroundPolling())
chrome.runtime.onStartup.addListener(() => setupBackgroundPolling())

async function setupBackgroundPolling() {
  await chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 })
  console.debug(`[${CURRENT_BRAND.id}-print] background polling armado (cada 30s)`)
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== ALARM_NAME) return
  await backgroundTick()
})

let _bgInFlight = false
let _lastHeartbeatAt = 0
async function backgroundTick() {
  if (_bgInFlight) return
  _bgInFlight = true
  try {
    const storage = await chrome.storage.local.get([STORAGE_KEYS.TOKEN, STORAGE_KEYS.SERVER])
    const token = storage[STORAGE_KEYS.TOKEN]
    const baseUrl = (storage[STORAGE_KEYS.SERVER] || DEFAULT_SERVER).replace(/\/$/, "")
    if (!token) return // no pareada — nada que hacer

    // Heartbeat cada 60s: reporta impresoras del SO al server para que la
    // UI las muestre Online en modo extension (no hay agente WS).
    const now = Date.now()
    if (now - _lastHeartbeatAt > 60_000) {
      _lastHeartbeatAt = now
      sendHeartbeat(baseUrl, token).catch((e) => console.debug(`[ext-bg] heartbeat err:`, e?.message || e))
    }

    const res = await fetch(`${baseUrl}/api/extension/pending`, {
      method: "GET",
      headers: { "Accept": "application/json", "Authorization": `Bearer ${token}` }
    })
    if (!res.ok) {
      console.warn(`[ext-bg] pending fallo: HTTP ${res.status}`)
      return
    }
    const { jobs } = await res.json()
    if (!jobs?.length) return

    console.info(`[ext-bg] ${jobs.length} job(s) — procesando desde background`)
    for (const job of jobs) {
      try {
        const payload = job.payload || {}
        const printTarget = payload.print_target || null
        const nm_type = job.document_type === "shelf_label" ? "PRINT_LABEL" : "PRINT_COMANDA"
        await handlePrintJob({ nm_type, job_payload: payload, print_target: printTarget })
        // Marcar impreso server-side. Mismo endpoint API que el de la pestaña.
        await fetch(`${baseUrl}/api/extension/mark_printed/${job.id}`, {
          method: "POST",
          headers: { "Accept": "application/json", "Authorization": `Bearer ${token}` }
        })
      } catch (e) {
        console.error(`[ext-bg] job ${job.id} fallo:`, e?.message || e)
      }
    }
  } catch (e) {
    console.warn(`[ext-bg] tick error:`, e?.message || e)
  } finally {
    _bgInFlight = false
  }
}

async function sendHeartbeat(baseUrl, token) {
  // Enumerar impresoras del SO via el binario nativo. Si esto falla
  // (binario no instalado), igual mandamos heartbeat vacio — el server
  // sabe que la extension esta viva pero no ve ninguna impresora.
  let printers = []
  try {
    const resp = await nmSend({ type: "LIST_PRINTERS" })
    if (resp?.printers) {
      printers = resp.printers.filter((p) => !isVirtualPrinter(p))
                              .map((p) => ({ name: p.name }))
    }
  } catch (e) {
    console.debug(`[ext-bg] heartbeat LIST_PRINTERS err:`, e?.message || e)
  }

  // Version del binario nativo. En modo extension no hay websocket, asi que
  // este heartbeat es el UNICO lugar donde el server puede enterarse de que
  // version corre el local. Sin ella la pantalla de Impresoras no puede decir
  // quien necesita actualizar, y el QR de la cuenta no se imprime en el
  // ticket: el server solo lo manda cuando sabe que el agente sabe rotularlo.
  //
  // Va en su propio try: si el binario no esta instalado, el heartbeat tiene
  // que salir igual — el server necesita saber que la extension esta viva.
  let agentVersion = null
  try {
    const pong = await nmSend({ type: "PING" })
    agentVersion = pong?.version || null
  } catch (e) {
    console.debug(`[ext-bg] heartbeat PING err:`, e?.message || e)
  }

  await fetch(`${baseUrl}/api/extension/heartbeat`, {
    method: "POST",
    headers: { "Accept": "application/json", "Content-Type": "application/json", "Authorization": `Bearer ${token}` },
    body: JSON.stringify({ printers, agent_version: agentVersion })
  })
}

const MESSAGE_HANDLERS = {
  PAIR_AGENT: handlePairAgent,
  LIST_PRINTERS: handleListPrinters,
  SET_PRIMARY_PRINTER: handleSetPrimaryPrinter,
  PRINT_TEST: handlePrintTest,
  PRINT_JOB: handlePrintJob,
  GET_STATUS: handleGetStatus
}

async function handlePairAgent({ code, server }) {
  const baseUrl = (server || DEFAULT_SERVER).replace(/\/$/, "")
  // Pareo one-shot via /api/extension/pair/claim. El POS admin genera el
  // codigo (que vive 10 min en cache asociado al club), la extension lo
  // canjea aca y recibe el token del club.
  const url = `${baseUrl}/api/extension/pair/claim`
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json" },
    body: JSON.stringify({ code })
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(data?.error || `Pareo falló (${res.status})`)
  }
  if (!data?.token) throw new Error("Respuesta sin token")
  await chrome.storage.local.set({
    [STORAGE_KEYS.TOKEN]: data.token,
    [STORAGE_KEYS.CLUB_ID]: data.club_id,
    [STORAGE_KEYS.CLUB_NAME]: data.club_name,
    [STORAGE_KEYS.SERVER]: baseUrl
  })

  // Y el agente, si esta instalado, se queda con el MISMO token.
  //
  // Antes pedia su propio pareo: un codigo de 6 letras que el agente manda a
  // escribir en "Configuracion -> Impresoras -> Conectar agente", y ese campo
  // no existe en ninguna pantalla. Con el agente sin token, el trabajo de las
  // camaras —ir a buscar a la tarjeta lo que el FTP pierde— no corria nunca y
  // nada lo decia (Padel Pro, 01/12/2026: agente instalado, club sin token).
  //
  // El agente lo guarda en su archivo e instala el autostart, porque eso no
  // puede vivir aca: Chrome lo levanta para imprimir y lo mata al cerrar el
  // puerto, y bajar un partido son 30 minutos con el club cerrado.
  //
  // No puede romper el pareo: en ChromeOS no hay binario nativo y la
  // extension imprime igual por el navegador.
  let agente = null
  try {
    const r = await nmSend({ type: "GUARDAR_TOKEN", token: data.token })
    agente = r?.type === "TOKEN_OK"
      ? { ok: true, autostart: !!r.autostart }
      : { ok: false, error: r?.error || "el agente no contesto" }
  } catch (e) {
    agente = { ok: false, error: String(e?.message || e) }
  }

  return { ok: true, club_id: data.club_id, club_name: data.club_name, agente }
}

async function handleListPrinters() {
  // chrome.printing solo existe en ChromeOS. En Win/Mac/Linux usamos el
  // binario nativo via chrome.runtime.connectNative — el binario enumera
  // las impresoras del SO y nos devuelve el array. Filtramos virtuales.
  const resp = await nmSend({ type: "LIST_PRINTERS" })
  if (resp?.type === "ERROR") throw new Error(resp.error || "list printers error")
  const printers = (resp?.printers || []).filter((p) => !isVirtualPrinter(p))
  return { ok: true, printers: printers.map((p) => ({ id: p.name, name: p.name, description: p.manufacturer || "" })) }
}

function isVirtualPrinter(p) {
  const name = (p.name || "").toLowerCase()
  return [
    "microsoft print to pdf",
    "microsoft xps document writer",
    "onenote",
    "fax",
    "anydesk printer",
    "save as pdf"
  ].some((needle) => name.includes(needle))
}

async function handleSetPrimaryPrinter({ device_id, role }) {
  if (!device_id) throw new Error("device_id requerido")
  await chrome.storage.local.set({ [STORAGE_KEYS.PRIMARY_PRINTER]: device_id })

  // Reportarlo al server para que se cree/upsert un Printer record. Sin esto
  // el flujo de auto-imprimir del POS (Kiosk::PrintComanda) no encuentra a
  // quien encolar — el server no sabe que la extension tiene una impresora
  // configurada. Es analogo al `devices_discovered` que manda el agente Go
  // por WebSocket.
  try {
    await reportPrinterToServer({ printerName: device_id, role: role || "mostrador" })
  } catch (e) {
    // No bloqueamos el guardado local si el reporte falla — el cajero igual
    // puede usar la prueba. Solo loggeamos.
    console.warn("[extension] upsert_printer fallo:", e?.message || e)
  }

  return { ok: true }
}

async function reportPrinterToServer({ printerName, role }) {
  const { [STORAGE_KEYS.TOKEN]: token, [STORAGE_KEYS.SERVER]: baseUrl } =
    await chrome.storage.local.get([STORAGE_KEYS.TOKEN, STORAGE_KEYS.SERVER])
  if (!token) throw new Error("Sin token — pareo no completado")
  const url = `${(baseUrl || DEFAULT_SERVER).replace(/\/$/, "")}/api/extension/upsert_printer`
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json" },
    body: JSON.stringify({ token, role, printer_name: printerName })
  })
  if (!res.ok) {
    const data = await res.json().catch(() => ({}))
    throw new Error(data?.error || `upsert fallo (${res.status})`)
  }
}

async function handlePrintTest() {
  const { [STORAGE_KEYS.PRIMARY_PRINTER]: printerName, [STORAGE_KEYS.CLUB_NAME]: clubName } =
    await chrome.storage.local.get([STORAGE_KEYS.PRIMARY_PRINTER, STORAGE_KEYS.CLUB_NAME])
  if (!printerName) throw new Error("Configurá una impresora primaria primero")

  // Texto plano: el binario nativo lo encode con ESC/POS basico (init,
  // texto, LF, feed, cut). Mismo path que un PRINT_RAW pero con plantilla
  // local — confirma que la cadena extension → native app → printer va.
  const text = `\n*** PRUEBA ***\n${clubName || CURRENT_BRAND.display_name}\n${new Date().toLocaleString("es-AR")}\n\nSi ves esto, la extension funciona.\n\n\n\n`
  const bytes = encodeMinimalEscPos(text)
  return submitRawPrint(printerName, bytes)
}

async function handlePrintJob(msg) {
  const { device_id, content, escpos_base64, pdf_base64, nm_type, job_payload, print_target } = msg
  const storage = await chrome.storage.local.get([STORAGE_KEYS.PRIMARY_PRINTER])

  // Si viene print_target del server (Printer record con connection=lan o usb)
  // se lo pasamos crudo al binario — el ruteo USB/LAN lo decide ahi (cross
  // platform, mismo flow Mac/Win). Si NO viene print_target (test print del
  // popup), fallback a primary_printer del storage como impresora del SO.
  const target = print_target || (() => {
    const name = device_id || storage[STORAGE_KEYS.PRIMARY_PRINTER]
    if (!name) return null
    return { kind: "system", name }
  })()
  if (!target) throw new Error("Sin impresora destino")

  // Camino A: el server nos pasa el payload del PrintJob tal cual (comanda /
  // shelf_label). El binario nativo tiene los encoders ESC/POS full y
  // ademas el ruteo USB/LAN. Le reenviamos el JSON + print_target.
  if (nm_type === "PRINT_COMANDA" || nm_type === "PRINT_LABEL") {
    return nmSendAndUnwrap({
      type: nm_type,
      print_target: target,
      job: job_payload || {}
    })
  }

  // Camino B (legacy): bytes raw o texto plano. Tambien lleva print_target
  // para que PRINT_RAW pueda ir a LAN o USB segun corresponda.
  let bytes
  if (escpos_base64) {
    bytes = escpos_base64
  } else if (content) {
    bytes = encodeMinimalEscPos(content)
  } else if (pdf_base64) {
    throw new Error("PDF printing — no soportado todavia (proxima version)")
  } else {
    throw new Error("Sin contenido a imprimir")
  }
  return submitRawPrintWithTarget(target, bytes)
}

async function nmSendAndUnwrap(msg) {
  const resp = await nmSend(msg)
  if (resp?.type === "PRINT_OK") return { ok: true, bytes: resp.bytes }
  throw new Error(resp?.error || `print fallo (${resp?.type || "sin respuesta"})`)
}

// Encoder minimal de ESC/POS: solo texto + alimentaciones + corte.
// Suficiente para tests. Encoder completo (codepage, alineaciones, qr,
// barcode, bold, double-height) vendra en Fase 2.
function encodeMinimalEscPos(text) {
  const lines = text.replace(/\r/g, "").split("\n")
  const ESC = 0x1b, GS = 0x1d
  const bytes = []
  // Init printer
  bytes.push(ESC, 0x40)
  for (const line of lines) {
    for (let i = 0; i < line.length; i++) bytes.push(line.charCodeAt(i) & 0xff)
    bytes.push(0x0a) // LF
  }
  // Feed + cut
  bytes.push(0x0a, 0x0a, 0x0a, 0x0a)
  bytes.push(GS, 0x56, 0x00) // GS V 0 = full cut
  // Convertir array a base64 sin pasar por Uint8Array intermedio explicito.
  let bin = ""
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin)
}

// Envia PRINT_RAW al binario nativo via Native Messaging. Acepta target
// tipo {kind:"system",name} | {kind:"network",host,port}; el binario
// rutea. Mantenemos un wrapper printerName por nombre para el test del
// popup que solo conoce el nombre de la impresora del SO.
async function submitRawPrint(printerName, b64) {
  return submitRawPrintWithTarget({ kind: "system", name: printerName }, b64)
}

async function submitRawPrintWithTarget(target, b64) {
  const resp = await nmSend({
    type: "PRINT_RAW",
    print_target: target,
    b64
  })
  if (resp?.type === "PRINT_OK") {
    return { ok: true, bytes: resp.bytes }
  }
  throw new Error(resp?.error || "Print falló")
}

// nmSend: invoca el binario nativo y le manda un mensaje, espera la
// respuesta y cierra. Cada nmSend levanta un proceso (Chrome reusa hasta
// ~30s si el binario sigue vivo, pero como nosotros mandamos un mensaje y
// cerramos, cada llamada es un round-trip simple).
// Traduce los errores de Native Messaging de Chrome a algo accionable.
//
// Chrome devuelve strings en ingles y sin contexto. El 2026-07-30, en Lo Del
// Cholo, el popup mostraba "Specified native messaging host not found." — con
// eso nadie deduce que lo que faltaba era la carpeta del binario (el registro
// estaba, apuntando a un JSON borrado). Se fueron 2h y una sesion de AnyDesk
// en llegar a algo que la extension ya sabia.
//
// Ojo con la diferencia entre los dos errores principales:
//  - "not found"  => no hay registro, o el JSON al que apunta no existe.
//  - "forbidden"  => el registro y el JSON estan, pero el ID de esta extension
//                    no figura en allowed_origins. Pasa al cargarla
//                    descomprimida desde otra carpeta: el ID cambia.
// Son problemas distintos y la solucion no se parece, por eso no los
// unificamos en un mensaje generico.
function diagnoseNativeError(raw) {
  const msg = String(raw || "")
  const host = CURRENT_BRAND.native_host
  const dir = `%LOCALAPPDATA%\\${CURRENT_BRAND.install_dir}`

  if (/not found/i.test(msg)) {
    return `No se encuentra la app de impresión (${host}). ` +
      `Revisá que exista la carpeta ${dir} con el programa adentro. ` +
      `Si la carpeta no está, reinstalá la app desde el panel: Configuración → Impresoras.`
  }
  if (/forbidden/i.test(msg)) {
    return `La app de impresión está instalada pero no tiene permiso para esta extensión ` +
      `(ID ${chrome.runtime.id}). Pasa cuando se reinstala la extensión desde otra carpeta. ` +
      `Reinstalá la app desde Configuración → Impresoras.`
  }
  if (/failed to start/i.test(msg)) {
    return `La app de impresión está registrada pero no arranca. ` +
      `Puede que el antivirus haya borrado el programa de ${dir}. Reinstalala desde Configuración → Impresoras.`
  }
  if (/exited|closed|cerrado/i.test(msg)) {
    return `La app de impresión se cerró sola. Probá de nuevo; si sigue, reinstalala desde Configuración → Impresoras.`
  }
  return `${msg} (host: ${host})`
}

// Cuanto esperamos a que la app conteste antes de dar la vuelta por perdida.
//
// `connectNative` resuelve cuando la app contesta y rechaza cuando el port se
// cierra, pero no hay un tercer camino: la app que arranca y NO contesta deja
// la promesa colgada para siempre, y arriba el boton se queda en
// "Imprimiendo..." sin decir nada.
//
// Pasa de verdad en Mac. Si el binario no esta notarizado, macOS no lo mata:
// abre un cartel que dice "Apple no pudo verificar que no contenga software
// malicioso" y espera. Si ese cartel sale en una pantalla que nadie esta
// mirando —la computadora de la cocina— el port nunca se cierra y el cajero
// ve el spinner girando hasta que cierra el popup (Juanma, 02/11/2026).
//
// 30 segundos: una termica por USB contesta en menos de dos, y queda margen
// de sobra para la primera impresion del dia, que arranca el proceso.
const ESPERA_MAXIMA_MS = 30000

function nmSend(msg) {
  return new Promise((resolve, reject) => {
    let port
    try {
      port = chrome.runtime.connectNative(CURRENT_BRAND.native_host)
    } catch (e) {
      return reject(new Error(diagnoseNativeError(e?.message || e)))
    }
    let settled = false
    const reloj = setTimeout(() => {
      if (settled) return
      settled = true
      try { port.disconnect() } catch {}
      reject(new Error(
        "La app de impresión no contestó. Si es una Mac, fijate si quedó un " +
        "cartel de macOS esperando permiso para abrirla; si es Windows, " +
        "reinstalala desde Configuración → Impresoras."))
    }, ESPERA_MAXIMA_MS)
    port.onMessage.addListener((response) => {
      if (settled) return
      settled = true
      clearTimeout(reloj)
      try { port.disconnect() } catch {}
      resolve(response)
    })
    port.onDisconnect.addListener(() => {
      if (settled) return
      settled = true
      clearTimeout(reloj)
      // Este es el camino que dispara el "Specified native messaging host not
      // found": Chrome no rechaza el connectNative, abre el port y lo cierra
      // enseguida con el error en lastError.
      const err = chrome.runtime.lastError?.message || "native port cerrado sin respuesta"
      reject(new Error(diagnoseNativeError(err)))
    })
    try {
      port.postMessage(msg)
    } catch (e) {
      settled = true
      clearTimeout(reloj)
      reject(e)
    }
  })
}

async function handleGetStatus() {
  const data = await chrome.storage.local.get(Object.values(STORAGE_KEYS))
  const paired = !!data[STORAGE_KEYS.TOKEN]
  const primary = data[STORAGE_KEYS.PRIMARY_PRINTER] || null

  // Self-heal: si el cajero configuró la impresora ANTES de que existiera el
  // upsert al server, la primera vez que abra el popup post-update se
  // sincroniza solo. Idempotente — el server hace find_or_initialize_by(role).
  if (paired && primary) {
    reportPrinterToServer({ printerName: primary, role: "mostrador" }).catch((e) => {
      console.warn("[extension] self-heal upsert fallo:", e?.message || e)
    })
  }

  return {
    ok: true,
    paired,
    club_id: data[STORAGE_KEYS.CLUB_ID] || null,
    club_name: data[STORAGE_KEYS.CLUB_NAME] || null,
    primary_printer: primary,
    server: data[STORAGE_KEYS.SERVER] || DEFAULT_SERVER
  }
}

