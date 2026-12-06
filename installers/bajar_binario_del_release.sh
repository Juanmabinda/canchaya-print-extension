#!/bin/bash
# Baja el binario del agente YA PUBLICADO en el release y lo deja donde se le
# pida. Lo usan los instaladores en vez de compilar el suyo.
#
#   ./bajar_binario_del_release.sh mitienda 0.11.1 win /tmp/mitienda-print.exe
#   ./bajar_binario_del_release.sh canchaya 0.11.1 mac /tmp/canchaya-print
#
# Por que bajar y no compilar
# ---------------------------
# Los instaladores compilaban su propio binario con sus propios ldflags, y esos
# ldflags NO inyectaban `main.version`. El binario quedaba reportando "dev", y
# `shouldSkipAutoupdate()` saltea todo lo que diga "dev": cada maquina instalada
# por MSI o .pkg nunca se autoactualizaba. Por eso el instalador venia clavado
# en 0.10.16 mientras el server servia 0.11.0, y por eso nadie se enteraba —
# no hay error, simplemente no pasa nada.
#
# Bajando el asset publicado el instalador entrega EXACTAMENTE los mismos bytes
# que la flota se autoinstala, version incluida. Y de paso no se puede empaquetar
# un instalador de una version que no se publico: si el asset no esta, esto falla.
set -euo pipefail

BRAND="${1:-}"
VERSION="${2:-}"
PLATAFORMA="${3:-}"
DESTINO="${4:-}"

if [[ -z "$BRAND" || -z "$VERSION" || -z "$PLATAFORMA" || -z "$DESTINO" ]]; then
  echo "Uso: $0 <mitienda|canchaya> <version> <win|win-x86|mac> <destino>" >&2
  exit 1
fi

REPO_RELEASE="${REPO_RELEASE:-Juanmabinda/canchaya-print-extension}"
TAG="${TAG_RELEASE:-v0.1.10}"

case "$BRAND" in
  mitienda) PREFIJO="MiTiendaPrint" ;;
  canchaya) PREFIJO="CanchaYaPrint" ;;
  *) echo "Marca desconocida: $BRAND" >&2; exit 1 ;;
esac

case "$PLATAFORMA" in
  win) ASSET="$PREFIJO-$VERSION-win.exe" ;;
  win-x86) ASSET="$PREFIJO-$VERSION-win-x86.exe" ;;
  mac) ASSET="$PREFIJO-$VERSION-mac" ;;
  *) echo "Plataforma desconocida: $PLATAFORMA" >&2; exit 1 ;;
esac

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "==> Bajando $ASSET del release $TAG"
if ! gh release download "$TAG" --repo "$REPO_RELEASE" --pattern "$ASSET" --dir "$TMP" --clobber; then
  echo "" >&2
  echo "No esta publicado $ASSET." >&2
  echo "Publica el release primero:" >&2
  echo "  cd ~/juanma/canchaya-print-agent && ./scripts/publicar-release.sh $VERSION" >&2
  exit 1
fi

# Que el binario diga la version que decimos: si alguien subio el asset
# equivocado al release, el instalador saldria mintiendo y el sintoma seria
# otra vez una flota que no se mueve.
if ! grep -qa "$VERSION" "$TMP/$ASSET"; then
  echo "El binario bajado no tiene '$VERSION' adentro — asset equivocado en el release?" >&2
  exit 1
fi

mkdir -p "$(dirname "$DESTINO")"
cp "$TMP/$ASSET" "$DESTINO"
chmod 755 "$DESTINO"
ls -la "$DESTINO"
