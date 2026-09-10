#!/bin/bash
# Empaqueta un .pkg para Mac que:
#   1. Copia el binario nativo a /Library/Application Support/<Brand>Print/
#      (rutas system-wide para que aplique a todos los usuarios).
#   2. En postinstall registra el Native Messaging Host para Chrome y Edge
#      en el HOME del usuario que instaló (cada usuario de la Mac usa el
#      mismo binario).
#
# Uso:
#   ./build_pkg_mac.sh mitienda 0.11.1
#   ./build_pkg_mac.sh mitienda /path/al/binario/mitienda-print 0.11.1
#
# Sin ruta al binario lo baja del release publicado, que es lo que conviene:
# asi el .pkg entrega exactamente los mismos bytes que la flota se
# autoinstala. Compilar uno aparte era lo que dejaba al instalador clavado
# en una version vieja — ver bajar_binario_del_release.sh.
#
# Output: dist/<Brand>PrintAgent-X.Y.Z.pkg

set -euo pipefail

AQUI="$(cd "$(dirname "$0")" && pwd)"
BRAND="${1:-}"

# Segundo argumento: si parece una version (1.2.3) es la version y el binario
# se baja; si es una ruta, se usa esa. Compatible con como se venia llamando.
if [[ "${2:-}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  VERSION="$2"
  BINARY_SRC=""
else
  BINARY_SRC="${2:-}"
  VERSION="${3:-0.10.4}"
fi

if [[ -z "$BRAND" ]]; then
  echo "Uso: $0 <mitienda|canchaya> <version | ruta_al_binario> [version]"
  exit 1
fi

if [[ -z "$BINARY_SRC" ]]; then
  BINARY_SRC="$(mktemp -d)/agente"
  "$AQUI/bajar_binario_del_release.sh" "$BRAND" "$VERSION" mac "$BINARY_SRC"
fi

case "$BRAND" in
  mitienda)
    DISPLAY="Mi Tienda Print"
    BUNDLE_ID="ar.mitiendapos.print.agent"
    INSTALL_DIR_REL="MiTiendaPrint"
    BINARY_NAME="mitienda-print"
    ;;
  canchaya)
    DISPLAY="CanchaYa Print"
    BUNDLE_ID="ar.canchaya.print.agent"
    INSTALL_DIR_REL="CanchaYaPrint"
    BINARY_NAME="canchaya-print"
    ;;
  *)
    echo "Brand invalido: $BRAND"
    exit 1
    ;;
esac

ROOT="$(cd "$(dirname "$0")" && pwd)"
BUILD_DIR="$ROOT/build/$BRAND"
PAYLOAD_DIR="$BUILD_DIR/payload"
SCRIPTS_DIR="$BUILD_DIR/scripts"
OUT_DIR="$ROOT/dist"

rm -rf "$BUILD_DIR"
mkdir -p "$PAYLOAD_DIR/Library/Application Support/$INSTALL_DIR_REL"
mkdir -p "$SCRIPTS_DIR"
mkdir -p "$OUT_DIR"

# 1. Payload: el binario va a /Library/Application Support/<Brand>Print/
cp "$BINARY_SRC" "$PAYLOAD_DIR/Library/Application Support/$INSTALL_DIR_REL/$BINARY_NAME"
chmod 755 "$PAYLOAD_DIR/Library/Application Support/$INSTALL_DIR_REL/$BINARY_NAME"

# 1b. Firma del binario con el Developer ID.
#
# Sin esto el binario sale ad-hoc y macOS lo trata como software sin
# identificar: "No se abrió canchaya-print — Apple no pudo verificar que no
# contenga software malicioso", con un botón que dice "Mover al basurero".
# El comerciante no va a pelearse con eso.
#
# Firmar es la mitad: para que el cartel no aparezca hace falta ADEMÁS
# notarizar (scripts/sign-and-notarize.sh en el repo del agente), que necesita
# la contraseña de aplicación de Apple. Sin ella se firma igual, que es
# requisito de la notarización y ya deja el binario identificado.
# Se usa el HASH del certificado y no el nombre: hay dos "Developer ID
# Application: Juan Manuel Binda" en el llavero y codesign corta con
# "ambiguous (matches ... and ...)". El hash es uno solo.
# La identidad de firma que dura MAS, no la primera que aparece.
#
# En el llavero puede haber varias con el mismo nombre —una vieja y una G2— y
# `head -1` agarra cualquiera. El 10/09/2026 firmamos todo con la que vence en
# febrero de 2027 teniendo al lado una valida hasta 2031: no rompe nada hoy y
# en febrero deja de firmar sin avisar.
identidad_que_dura_mas() {
  local patron="$1" hash fin epoch mejor="" mejor_epoch=0
  for hash in $(security find-identity -v 2>/dev/null | grep "$patron" | awk '{print $2}'); do
    fin="$(security find-certificate -Z -p -a 2>/dev/null \
      | awk -v h="$hash" 'BEGIN{RS="SHA-1 hash: "} index($0,h)==1{print}' \
      | sed -n '/BEGIN CERT/,/END CERT/p' \
      | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)"
    [ -z "$fin" ] && continue
    epoch="$(date -j -f "%b %e %T %Y %Z" "$fin" +%s 2>/dev/null || echo 0)"
    if [ "$epoch" -gt "$mejor_epoch" ]; then mejor_epoch="$epoch"; mejor="$hash"; fi
  done
  echo "$mejor"
}

FIRMA="$(identidad_que_dura_mas "Developer ID Application")"
if [ -n "$FIRMA" ]; then
  echo "==> Firmando con: $FIRMA"
  codesign --sign "$FIRMA" --options runtime --timestamp --force \
    "$PAYLOAD_DIR/Library/Application Support/$INSTALL_DIR_REL/$BINARY_NAME"
  codesign --verify --verbose \
    "$PAYLOAD_DIR/Library/Application Support/$INSTALL_DIR_REL/$BINARY_NAME"
else
  echo "!! Sin identidad Developer ID: el .pkg sale sin firmar y macOS lo va a bloquear." >&2
fi

# 2. Postinstall: registra el NM host. Importante: $HOME en postinstall
# refiere al usuario que esta instalando (no a root) → registramos en su
# carpeta personal de Chrome. Si la Mac tiene varios usuarios, cada uno
# tiene que ejecutar el postinstall (corre auto con el pkg).
cat > "$SCRIPTS_DIR/postinstall" <<POSTINSTALL
#!/bin/bash
set -e

# IDs FIJOS calculados de la "key" RSA del manifest de la extension Chrome.
# Como la key esta hardcodeada, el ID NO cambia entre dev/prod ni entre
# instalaciones — siempre es el mismo. Por eso no hay que pedirle nada al
# cliente.
# El primero es el de la Chrome Web Store, el segundo el de la version
# descomprimida (que la "key" del manifest fija). Hacen falta los dos: la key
# se strippea al subir a la Store y Google asigna otro id, asi que autorizando
# solo uno la mitad de las instalaciones no puede imprimir.
EXT_IDS_MITIENDA="llphfjljdecjaicjfoghfdidjjeceomc mjjbahhakjijjaebjifddiocmmoilflo"
EXT_IDS_CANCHAYA="jjlbdkegpbhclnkjldeaepgfgpkigled nblbfplhkfcmmpilpamdcholgjkjpflg"

BRAND="$BRAND"
HOST_NAME="$BUNDLE_ID"
case "\$BRAND" in
  mitienda) HOST_NAME="ar.mitiendapos.print"; EXT_IDS="\$EXT_IDS_MITIENDA" ;;
  canchaya) HOST_NAME="ar.canchaya.print";    EXT_IDS="\$EXT_IDS_CANCHAYA" ;;
esac

BINARY_PATH="/Library/Application Support/$INSTALL_DIR_REL/$BINARY_NAME"

# Detectar el HOME del usuario real (no root). Si el pkg corre con sudo,
# \$HOME puede ser /var/root — usamos USER_HOME del entorno o getent.
TARGET_USER="\${USER:-\$(stat -f '%Su' /dev/console)}"
USER_HOME=\$(eval echo "~\$TARGET_USER")

ORIGENES_JSON=""
for id in \$EXT_IDS; do
  [ -n "\$ORIGENES_JSON" ] && ORIGENES_JSON="\${ORIGENES_JSON}, "
  ORIGENES_JSON="\${ORIGENES_JSON}\"chrome-extension://\${id}/\""
done

# Chrome.
CHROME_DIR="\$USER_HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
mkdir -p "\$CHROME_DIR"
cat > "\$CHROME_DIR/\$HOST_NAME.json" <<EOF
{
  "name": "\$HOST_NAME",
  "description": "$DISPLAY Native Messaging Host",
  "path": "\$BINARY_PATH",
  "type": "stdio",
  "allowed_origins": [\$ORIGENES_JSON]
}
EOF
chown "\$TARGET_USER" "\$CHROME_DIR/\$HOST_NAME.json"

# Edge (Chromium, mismo API).
EDGE_DIR="\$USER_HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts"
mkdir -p "\$EDGE_DIR"
cp "\$CHROME_DIR/\$HOST_NAME.json" "\$EDGE_DIR/\$HOST_NAME.json"
chown "\$TARGET_USER" "\$EDGE_DIR/\$HOST_NAME.json"

# Brave (Chromium).
BRAVE_DIR="\$USER_HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
mkdir -p "\$BRAVE_DIR"
cp "\$CHROME_DIR/\$HOST_NAME.json" "\$BRAVE_DIR/\$HOST_NAME.json"
chown "\$TARGET_USER" "\$BRAVE_DIR/\$HOST_NAME.json"

echo "$DISPLAY Native Messaging Host registrado para \$TARGET_USER"
exit 0
POSTINSTALL
chmod +x "$SCRIPTS_DIR/postinstall"

# 3. pkgbuild
PKG_OUT="$OUT_DIR/${INSTALL_DIR_REL}Agent-${VERSION}.pkg"
pkgbuild \
  --root "$PAYLOAD_DIR" \
  --scripts "$SCRIPTS_DIR" \
  --identifier "$BUNDLE_ID" \
  --version "$VERSION" \
  --install-location "/" \
  "$PKG_OUT"

# 4. Firma del instalador. Es otra identidad que la del binario: los .pkg se
# firman con "Developer ID Installer", no con "Application".
FIRMA_PKG="$(identidad_que_dura_mas "Developer ID Installer")"
if [ -n "$FIRMA_PKG" ]; then
  echo "==> Firmando el instalador con: $FIRMA_PKG"
  productsign --sign "$FIRMA_PKG" "$PKG_OUT" "$PKG_OUT.firmado"
  mv "$PKG_OUT.firmado" "$PKG_OUT"
  echo "    Falta notarizar. Firmado NO alcanza: macOS igual muestra"
  echo "    \"Apple no pudo verificar\" en todo lo que se descarga."
  echo "      xcrun notarytool submit \"$PKG_OUT\" --apple-id ... --wait"
  echo "      xcrun stapler staple \"$PKG_OUT\""
  echo "    Las credenciales estan en canchaya-print-agent/.env"
else
  echo "!! Sin identidad Developer ID Installer: el .pkg sale sin firmar." >&2
fi

echo ""
echo "✓ $PKG_OUT"
echo "  Doble click para instalar. El postinstall registra el NM host"
echo "  para Chrome, Edge y Brave del usuario actual."
