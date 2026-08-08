// Branding centralizado. El build script reemplaza esto por la variante del
// brand que se está empaquetando (Mi Tienda o CanchaYa).
//
// Durante development (carga descomprimida) leemos directamente la const
// BRAND de aca. Para production, el build script genera dos paquetes:
//   dist/mitienda/  → BRAND = "mitienda"
//   dist/canchaya/  → BRAND = "canchaya"
//
// El nombre del source de los mensajes window.postMessage es
// `${BRAND}-print` para que el POS pueda discriminar (si un cliente
// instala ambas extensiones, cada POS solo responde a la suya).

// Default para development: Mi Tienda. Cambialo a "canchaya" si vas a
// debuggear contra el POS de CanchaYa local.
export const BRAND = "mitienda"

export const BRANDS = {
  mitienda: {
    display_name: "Mi Tienda Print",
    source_id: "mitienda-print",
    default_server: "https://mitiendapos.com.ar",
    // Nombre del Native Messaging Host. El binario nativo registra un
    // manifest en este nombre — Chrome lo busca cuando la extension hace
    // connectNative(NATIVE_HOST). Convencion: dominio invertido + ".print".
    native_host: "ar.mitiendapos.print",
    // Carpeta donde el MSI deja el binario y el JSON, bajo %LOCALAPPDATA%.
    // Tiene que coincidir con INSTALL_DIR de installers/build_installer_win_msi.sh:
    // la usamos para decirle al cajero donde mirar cuando falla el host.
    install_dir: "MiTiendaPrint",
    color: "#f97316", // orange-500
    color_hover: "#ea580c",
    // Color del texto ARRIBA del color de marca. No se puede asumir blanco:
    // el lime de CanchaYa con texto blanco no se lee.
    on_color: "#ffffff"
  },
  canchaya: {
    display_name: "CanchaYa Print",
    source_id: "canchaya-print",
    default_server: "https://canchaya.ar",
    native_host: "ar.canchaya.print",
    install_dir: "CanchaYaPrint",
    color: "#BEFF00", // lime
    color_hover: "#a8e300",
    on_color: "#111827"
  }
}

export const CURRENT_BRAND = BRANDS[BRAND]
