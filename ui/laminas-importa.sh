#!/usr/bin/env bash
#
# Mete las laminas del deck en la interfaz.
#
# POR QUE EXISTE ESTE SCRIPT Y NO SE COPIAN A MANO
# ------------------------------------------------
# PowerPoint nombra lo que exporta segun el idioma de SU interfaz:
# "Slide1.PNG", "Diapositiva1.PNG", "Diapositiva01.png"... y a veces mete las
# imagenes en una subcarpeta con el nombre del deck. Copiar a mano funciona
# una vez; el dia que cambies el deck hay que volver a adivinar.
#
# Deja las laminas en ui/public/laminas/NN.png, con NN de dos digitos, que es
# lo que App.tsx espera.
#
# SOLO TRAE LAS QUE LA INTERFAZ REFERENCIA, Y ESO NO ES POR AHORRAR ESPACIO.
# -------------------------------------------------------------------------
# Este repo es PUBLICO. El deck trae laminas de cierre con la arquitectura de
# referencia de Secure AI Factory -nombres de producto, partners, el stack
# entero-, y subir eso a un repo publico es publicarlo: queda indexado,
# clonable y permanente aunque despues se borre.
#
# La lista de laminas permitidas se LEE de App.tsx, no se escribe aqui. Asi
# hay una sola fuente de verdad: si la interfaz no la usa, no entra. Y encima
# hay un veto explicito para las del cierre, por si algun dia alguien las
# añade al mapa sin pensarlo.
#
# Uso:
#   ./ui/laminas-importa.sh ~/Desktop/CarpetaQueExportoPowerPoint
#   ANCHO=1200 ./ui/laminas-importa.sh ~/Desktop/Carpeta    <- mas chicas
#
# ANCHO: ancho maximo al que se reescalan. 1600 por defecto, que para proyectar
# va de sobra; el PNG original de PowerPoint a 1920 pesa de mas para un repo
# que encima vive en OneDrive.
#
# PORTABLE A BASH 3.2, que es el que trae macOS. Sin `mapfile` y sin `sort -V`:
# los dos son de GNU y aqui no existen.

set -euo pipefail

ORIGEN="${1:-}"
ANCHO="${ANCHO:-1600}"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DESTINO="$DIR/public/laminas"

if [ -z "$ORIGEN" ] || [ ! -d "$ORIGEN" ]; then
  echo "Falta la carpeta que exporto PowerPoint."
  echo ""
  echo "  ./ui/laminas-importa.sh ~/Desktop/MiCarpeta"
  echo ""
  echo "Para generarla: en PowerPoint, Archivo -> Exportar -> formato PNG,"
  echo "marcando \"guardar todas las diapositivas\"."
  exit 1
fi

mkdir -p "$DESTINO"

# Se buscan en profundidad: PowerPoint a veces crea una subcarpeta y mete las
# imagenes ahi dentro.
LISTA="$(mktemp)"
trap 'rm -f "$LISTA"' EXIT
find "$ORIGEN" -type f \
  \( -iname '*.png' -o -iname '*.jpg' -o -iname '*.jpeg' \) | sort > "$LISTA"

TOTAL="$(wc -l < "$LISTA" | tr -d ' ')"
if [ "$TOTAL" -eq 0 ]; then
  echo "No encontre ninguna imagen en '$ORIGEN'."
  echo "Comprueba que PowerPoint exporto ahi, y en formato PNG."
  exit 1
fi

echo "=== Encontradas $TOTAL imagenes"

# LAS PERMITIDAS, leidas del mapa LAMINAS de App.tsx.
# Una sola fuente de verdad: lo que la interfaz no usa, no entra al repo.
PERMITIDAS="$(grep -oE '\{ n: [0-9]+' "$DIR/src/App.tsx" \
  | grep -oE '[0-9]+' | sort -n | uniq | tr '\n' ' ')"
if [ -z "$PERMITIDAS" ]; then
  echo "No pude leer las laminas permitidas de src/App.tsx."
  echo "Sin esa lista no importo nada: el repo es publico y no me voy a"
  echo "arriesgar a meter las laminas de cierre."
  exit 1
fi

# EL VETO. Las del cierre llevan la arquitectura de referencia completa y no
# salen de aqui, aunque alguien las añada al mapa.
VETADAS="5 20 21 22"

permitida() {
  for p in $PERMITIDAS; do
    if [ "$p" = "$1" ]; then
      for v in $VETADAS; do
        [ "$v" = "$1" ] && return 1
      done
      return 0
    fi
  done
  return 1
}

echo "    permitidas (del mapa de App.tsx): $PERMITIDAS"
echo "    vetadas siempre (cierre, propietarias): $VETADAS"

# EL NUMERO SE SACA DEL NOMBRE, NO DEL ORDEN DEL LISTADO.
#
# Numerar del 1 al N segun el orden parece equivalente y no lo es: si exportaste
# solo algunas laminas, o si el listado pone "Slide10" antes de "Slide2", el
# mapeo de App.tsx apuntaria a la lamina equivocada. Y una lamina equivocada en
# vivo es peor que ninguna lamina.
convertidas=0
sin_numero=0
omitidas_pol=0
while IFS= read -r f; do
  [ -z "$f" ] && continue
  base="$(basename "$f")"
  # El ULTIMO grupo de digitos del nombre es el numero de lamina.
  n="$(printf '%s' "$base" | grep -oE '[0-9]+' | tail -1 || true)"
  if [ -z "$n" ]; then
    echo "  omito  $base  (no le encuentro numero de lamina)"
    sin_numero=$((sin_numero + 1))
    continue
  fi
  # 10#$n fuerza base 10: "08" en octal no existe y romperia printf.
  if ! permitida "$((10#$n))"; then
    omitidas_pol=$((omitidas_pol + 1))
    continue
  fi
  nn="$(printf '%02d' "$((10#$n))")"
  salida="$DESTINO/$nn.png"
  # sips viene con macOS: ni dependencias ni instalaciones.
  if command -v sips >/dev/null 2>&1; then
    sips -s format png --resampleWidth "$ANCHO" "$f" --out "$salida" >/dev/null 2>&1 \
      || cp "$f" "$salida"
  else
    cp "$f" "$salida"
  fi
  convertidas=$((convertidas + 1))
done < "$LISTA"

echo ""
echo "=== $convertidas laminas en ui/public/laminas/"
if [ "$sin_numero" -gt 0 ]; then
  echo "    ($sin_numero omitidas por no tener numero en el nombre)"
fi
if [ "$omitidas_pol" -gt 0 ]; then
  echo "    ($omitidas_pol omitidas: la interfaz no las usa o estan vetadas)"
fi
ls -1 "$DESTINO" 2>/dev/null | sort | tr '\n' ' '
echo ""
echo ""
echo "=== Peso"
du -sh "$DESTINO" | awk '{print "    total: " $1}'
echo "    las mas grandes:"
find "$DESTINO" -name '*.png' -exec du -h {} + 2>/dev/null \
  | sort -rh 2>/dev/null | head -3 | sed 's/^/      /' \
  || find "$DESTINO" -name '*.png' -exec du -h {} + 2>/dev/null | head -3 | sed 's/^/      /'
echo ""
echo "Si el total se te hace mucho para el repo, repite con ANCHO mas chico:"
echo "    ANCHO=1200 ./ui/laminas-importa.sh \"$ORIGEN\""
echo ""
echo "Siguiente paso:  cd ui && npm run build"
