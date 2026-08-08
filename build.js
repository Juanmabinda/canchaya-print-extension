#!/usr/bin/env node
// Build script — genera dist/mitienda/ y dist/canchaya/ a partir de src/.
//
// Para cada brand:
//   1. Copia todos los archivos de src/ a dist/{brand}/
//   2. Renombra manifest.{brand}.json → manifest.json (descarta los otros)
//   3. Reemplaza el placeholder `const BRAND = "mitienda"` en brand.js y
//      content.js por el brand que toca.
//
// Uso:  node build.js
//
// Después de buildear: subir dist/mitienda/ y dist/canchaya/ por separado
// al Chrome Web Store (cada uno es un producto independiente).

const fs = require("fs")
const path = require("path")

const SRC = path.join(__dirname, "src")
const DIST = path.join(__dirname, "dist")
const BRANDS = ["mitienda", "canchaya"]

function rmrf(p) {
  if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true })
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name)
    const d = path.join(dst, entry.name)
    if (entry.isDirectory()) copyDir(s, d)
    else fs.copyFileSync(s, d)
  }
}

function build(brand) {
  const out = path.join(DIST, brand)
  rmrf(out)
  copyDir(SRC, out)

  // Manifest: usar el del brand correcto y descartar los demás.
  const target = brand === "mitienda" ? "manifest.json" : `manifest.${brand}.json`
  if (target !== "manifest.json") {
    fs.copyFileSync(path.join(out, target), path.join(out, "manifest.json"))
  }
  for (const f of fs.readdirSync(out)) {
    if (f.startsWith("manifest.") && f !== "manifest.json") {
      fs.rmSync(path.join(out, f))
    }
  }

  // El campo `key` fija el ID de la extension. Es OBLIGATORIO para el paquete
  // que instalamos a mano ("Cargar descomprimida"): sin el, Chrome deriva el
  // ID de la carpeta y cambia en cada maquina, mientras que el manifest del
  // native messaging host autoriza un ID fijo en allowed_origins. El
  // resultado es "Access to the specified native messaging host is
  // forbidden" y la extension no puede imprimir.
  //
  // Pasó en Minimercado El Tero el 2026-07-31: la extension quedo con ID
  // mlboiemcipenibcnhoepdplemookpbah en vez de mjjbahhakjijjaebjifddiocmmoilflo.
  //
  // Solo se strippea para subir al Chrome Web Store, que rechaza el upload si
  // el manifest lleva `key` ("No se admite el campo key en el archivo de
  // manifesto", verificado 2026-06-09). Para eso: node build.js --store
  const paraStore = process.argv.includes("--store")
  if (paraStore) {
    const manifestPath = path.join(out, "manifest.json")
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
    delete manifest.key
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n")
  }

  // Patchear BRAND en brand.js y content.js (que tienen un default hardcoded).
  for (const f of ["brand.js", "content.js"]) {
    const p = path.join(out, f)
    if (!fs.existsSync(p)) continue
    const txt = fs.readFileSync(p, "utf8")
    const patched = txt.replace(/const BRAND = "mitienda"/g, `const BRAND = "${brand}"`)
                       .replace(/export const BRAND = "mitienda"/g, `export const BRAND = "${brand}"`)
    fs.writeFileSync(p, patched)
  }

  verificarMarca(brand, out)

  console.log(`✓ ${brand} → ${path.relative(__dirname, out)}/`)
}

// Rastros del OTRO brand en el paquete. Lo que el build patchea es una lista
// de archivos escrita a mano, asi que cualquier archivo nuevo con la marca
// escrita adentro sale mal y no se nota hasta instalarlo.
//
// Paso: popup.html tenia "Mi Tienda Print" y el naranja #f97316 hardcodeados.
// Los DOS paquetes publicados en la Chrome Web Store abrian un popup que
// decia Mi Tienda, tambien el de CanchaYa. Descubierto el 2026-08-08
// instalando desde la tienda, con las dos ya publicadas.
const RASTROS = {
  mitienda: [ "CanchaYa", "canchaya", "#BEFF00", "#beff00" ],
  canchaya: [ "Mi Tienda", "mitienda", "#f97316", "#ea580c" ]
}

// brand.js lleva la tabla con los dos brands a proposito — es la fuente de
// verdad. El resto del paquete no tiene por que nombrar al otro.
const EXENTOS = new Set([ "brand.js" ])

function verificarMarca(brand, dir) {
  const problemas = []

  const recorrer = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name)
      if (entry.isDirectory()) { recorrer(p); continue }
      if (EXENTOS.has(entry.name)) continue
      if (!/\.(js|html|json|css)$/.test(entry.name)) continue

      const txt = fs.readFileSync(p, "utf8")
      for (const rastro of RASTROS[brand]) {
        if (txt.includes(rastro)) {
          problemas.push(`  ${path.relative(dir, p)} menciona "${rastro}"`)
        }
      }
    }
  }
  recorrer(dir)

  if (problemas.length) {
    console.error(`\n✗ El paquete de ${brand} tiene rastros del otro brand:\n${problemas.join("\n")}\n`)
    console.error("La marca tiene que salir de brand.js (CURRENT_BRAND), no estar escrita en el archivo.")
    process.exit(1)
  }
}

rmrf(DIST)
BRANDS.forEach(build)
console.log("\nPara subir al Chrome Web Store:")
console.log("  cd dist/mitienda && zip -r ../mitienda-print-extension.zip .")
console.log("  cd dist/canchaya && zip -r ../canchaya-print-extension.zip .")
