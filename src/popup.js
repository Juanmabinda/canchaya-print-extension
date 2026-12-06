// Logica del popup. Habla solo con el service worker via chrome.runtime.sendMessage.

import { CURRENT_BRAND } from "./brand.js"

const $ = (id) => document.getElementById(id)

// Nombre y colores salen de brand.js, que es el unico archivo que el build
// parchea. Antes estaban escritos a mano aca al lado, en popup.html, y los DOS
// paquetes publicados en la Chrome Web Store abrian el mismo popup con la
// misma marca y el mismo naranja. Reportado 2026-08-08 instalando desde la
// tienda. build.js ahora falla si un archivo nombra a la marca ajena.
function aplicarMarca() {
  document.title = CURRENT_BRAND.display_name
  $("brand-name").textContent = CURRENT_BRAND.display_name

  const raiz = document.documentElement.style
  raiz.setProperty("--brand", CURRENT_BRAND.color)
  raiz.setProperty("--brand-hover", CURRENT_BRAND.color_hover)
  raiz.setProperty("--on-brand", CURRENT_BRAND.on_color)
}

// Hosts validos del POS. Cuando el popup se abre, leemos la URL de la tab
// activa y, si matchea, usamos ese origen como server: el cajero no tiene que
// elegir entre prod y staging a mano.
//
// Salen del manifest, que ya es por brand, en vez de una lista escrita aca.
// Escrita a mano tenia los dominios de los dos productos, asi que cada
// paquete se daba por valido en el POS del otro — y ademas habia que
// acordarse de tocarla cada vez que cambian los host_permissions.
const POS_HOSTS = (chrome.runtime.getManifest().host_permissions || [])
  .map((patron) => { try { return new URL(patron.replace(/\*$/, "")).host } catch { return null } })
  .filter(Boolean)

let detectedServer = null  // origen autodetectado, null si no hay tab POS

// OJO: esto anda SIN el permiso "tabs", y por eso ese permiso ya no está en el
// manifest. Chrome expone `tab.url` cuando la extension tiene un host_permission
// que matchea esa pestaña — y los tenemos justo para los dominios del POS, que
// son los unicos que nos importan. En cualquier otra pestaña `tab.url` viene
// vacio y caemos en el `return null` de abajo, que es lo mismo que pasaba antes.
//
// Se saco porque Chrome traduce "tabs" como "Leer el historial de navegacion"
// en el cartel de permisos: para una extension que solo imprime, eso asusta al
// comerciante y le suma mala reputacion en la tienda.
//
// IMPRIMIR NO PASA POR ACA. Los pedidos entran por el content script, que se
// inyecta segun content_scripts.matches y se comunica con la pagina por
// postMessage — otro mecanismo, que no depende del permiso "tabs". Da igual si
// el ticket sale de Ventas, de Reservas o de una etiqueta de gondola: todas son
// paginas del mismo host del POS. Esta funcion es solo para autodetectar el
// servidor al parear, y si fallara, el peor caso es que haya que elegirlo a
// mano en el popup.
async function detectServerFromActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    if (!tab?.url) return null
    const u = new URL(tab.url)
    if (POS_HOSTS.includes(u.host)) return `${u.protocol}//${u.host}`
    return null
  } catch {
    return null
  }
}

async function refreshStatus() {
  const s = await chrome.runtime.sendMessage({ type: "GET_STATUS" })
  if (!s?.ok) return
  $("status-pill").classList.toggle("online", s.paired)
  $("status-pill").classList.toggle("offline", !s.paired)
  $("status-pill").textContent = s.paired ? "Conectada" : "No conectada"

  $("pair-section").hidden = s.paired
  $("paired-section").hidden = !s.paired
  $("printer-section").hidden = !s.paired

  $("club-name").textContent = s.club_name || `Club #${s.club_id || "?"}`

  if (!s.paired) return

  // Si ya hay impresora vinculada: mostrarla directo + botones Test/Cambiar.
  // No enumeramos impresoras al abrir (CUPS la primera vez tarda 5-10s en
  // Mac — frustante si el cajero solo abrio el popup para verificar el
  // estado).
  if (s.primary_printer) {
    $("printer-current").hidden = false
    $("printer-picker").hidden = true
    $("printer-current-name").textContent = s.primary_printer
    $("printer-status").textContent = ""
  } else {
    // Primera vez: ir directo al picker. Disparamos LIST_PRINTERS automatico.
    $("printer-current").hidden = true
    $("printer-picker").hidden = false
    await loadPrinters(null)
  }
}

async function loadPrinters(preselectId) {
  // Spinner mientras el binario nativo arranca + enumera impresoras. En
  // Mac la primera vez CUPS auto-crea la cola USB en raw mode lo que puede
  // tardar 5-10s; en Win es instantaneo. Mostramos feedback claro.
  const sel = $("printer-select"), saveBtn = $("save-printer-btn"),
        refreshBtn = $("refresh-printers-btn"),
        loading = $("printer-loading"),
        status = $("printer-status")
  loading.hidden = false
  sel.hidden = true; saveBtn.hidden = true; refreshBtn.hidden = true
  status.textContent = ""

  const r = await chrome.runtime.sendMessage({ type: "LIST_PRINTERS" })

  loading.hidden = true
  sel.hidden = false; saveBtn.hidden = false; refreshBtn.hidden = false

  sel.innerHTML = '<option value="">— elegí una —</option>'
  if (!r?.ok) {
    status.textContent = `Error: ${r?.error || "no se pudo listar"}`
    status.className = "small err"
    return
  }
  r.printers.forEach((p) => {
    const opt = document.createElement("option")
    opt.value = p.id
    opt.textContent = p.name + (p.is_default ? " (default)" : "")
    if (p.id === preselectId) opt.selected = true
    sel.appendChild(opt)
  })
  status.textContent = `${r.printers.length} impresora${r.printers.length === 1 ? "" : "s"} detectada${r.printers.length === 1 ? "" : "s"}`
  status.className = "small muted"
}

$("pair-btn").addEventListener("click", async () => {
  const code = $("code").value.trim().toUpperCase()
  if (!code) {
    $("pair-status").textContent = "Pegá el código primero"
    $("pair-status").className = "small err"
    return
  }
  $("pair-status").textContent = "Conectando…"
  $("pair-status").className = "small muted"
  // detectedServer viene del auto-detect de la tab activa al cargar el
  // popup. Si es null (no hay tab del POS abierta) el background usa
  // CURRENT_BRAND.default_server (prod).
  const r = await chrome.runtime.sendMessage({ type: "PAIR_AGENT", code, server: detectedServer })
  if (r?.ok) {
    $("pair-status").textContent = `OK — ${r.club_name || "club #" + r.club_id}`
    $("pair-status").className = "small ok"
    await refreshStatus()
  } else {
    $("pair-status").textContent = r?.error || "Falló el pareo"
    $("pair-status").className = "small err"
  }
})

$("unpair-btn").addEventListener("click", async () => {
  await chrome.storage.local.clear()
  await refreshStatus()
})

$("save-printer-btn").addEventListener("click", async () => {
  const id = $("printer-select").value
  if (!id) {
    $("printer-status").textContent = "Elegí una impresora primero"
    $("printer-status").className = "small err"
    return
  }
  const r = await chrome.runtime.sendMessage({ type: "SET_PRIMARY_PRINTER", device_id: id })
  if (r?.ok) {
    // Volver a la vista "vinculada" — el cajero NO quiere quedarse en el
    // picker despues de elegir.
    $("printer-current-name").textContent = id
    $("printer-current").hidden = false
    $("printer-picker").hidden = true
    $("printer-status").textContent = "Guardada"
    $("printer-status").className = "small ok"
  } else {
    $("printer-status").textContent = `Error: ${r?.error}`
    $("printer-status").className = "small err"
  }
})

$("change-printer-btn").addEventListener("click", async () => {
  // Cambiar = abrir el picker (no destruye la primary actual; solo se sobreescribe
  // al darle Guardar). El boton refresh dentro del picker permite re-enumerar.
  $("printer-current").hidden = true
  $("printer-picker").hidden = false
  $("printer-status").textContent = ""
  // Auto-busca al entrar al picker. Si el cajero cerro/abrio el popup despues
  // de enchufar otra impresora, va a aparecer sin tener que clickear refresh.
  await loadPrinters(null)
})

$("refresh-printers-btn").addEventListener("click", async () => {
  await loadPrinters(null)
})

$("test-btn").addEventListener("click", async () => {
  $("printer-status").innerHTML = '<span class="spinner"></span> Imprimiendo…'
  $("printer-status").className = "small muted"
  const r = await chrome.runtime.sendMessage({ type: "PRINT_TEST" })
  if (r?.ok) {
    $("printer-status").textContent = `✓ Impreso${r.bytes ? ` (${r.bytes} bytes)` : ""}`
    $("printer-status").className = "small ok"
  } else {
    $("printer-status").textContent = `Error: ${r?.error || "no se pudo imprimir"}`
    $("printer-status").className = "small err"
  }
})

async function init() {
  // Primero la marca: es sincronica y evita que el popup se vea un instante
  // con el nombre vacio mientras se resuelven los await de abajo.
  aplicarMarca()

  detectedServer = await detectServerFromActiveTab()
  if (detectedServer) {
    $("detected-server").textContent = `📡 ${new URL(detectedServer).host}`
    $("detected-server").className = "small ok"
  } else {
    $("detected-server").textContent = "Abrí una pestaña del POS para detectar el server"
  }
  await refreshStatus()
}

init()
