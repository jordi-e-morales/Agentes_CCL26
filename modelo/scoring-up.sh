#!/usr/bin/env bash
#
# Compila la imagen del agente de scoring, la carga en kind y lo despliega.
#
# Idempotente: se puede repetir. Cada cambio en modelo/*.py pide volver a
# correrlo, porque el codigo -y el modelo entrenado- viven DENTRO de la imagen.
#
# Uso:
#   ./modelo/scoring-up.sh
#   ./modelo/scoring-up.sh --logs

set -uo pipefail
RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLUSTER=agentes
IMAGEN=ccl26/scoring:dev
NS=agentes

log() { echo ""; echo "=== $1"; }

if [ "${1:-}" = "--logs" ]; then
  exec kubectl -n "$NS" logs -f deploy/agente-scoring
fi

cd "$RAIZ"

log "Compilando $IMAGEN"
# El entrenamiento corre DENTRO de la compilacion. Si falla, no hay imagen:
# preferible a desplegar un modelo viejo sin enterarse.
docker build -f modelo/Dockerfile -t "$IMAGEN" . || {
  echo "  FALLO la compilacion. Si fue el entrenamiento, se ve arriba."; exit 1; }

log "Cargando la imagen en kind"
kind load docker-image "$IMAGEN" --name "$CLUSTER" || exit 1

log "Desplegando"
kubectl apply -f modelo/00-scoring.yaml || exit 1
# Siempre rollout restart: kubectl apply NO reinicia nada si el manifiesto no
# cambio, y aqui lo que cambia es la imagen con el mismo tag. Sin esto el pod
# se queda con el codigo anterior y no da ningun error -el fallo que este
# repo ya conoce de cinco veces-.
kubectl -n "$NS" rollout restart deploy/agente-scoring >/dev/null
kubectl -n "$NS" rollout status deploy/agente-scoring --timeout=120s || exit 1

log "Comprobando"
kubectl -n "$NS" get pods -l app=agente-scoring \
  -o custom-columns='POD:.metadata.name,ESTADO:.status.phase,LISTO:.status.containerStatuses[0].ready' \
  --no-headers | sed 's/^/  /'
echo ""
echo "  Su tarjeta, que es lo que el descubrimiento lee:"
echo "    kubectl -n $NS exec deploy/agente-scoring -- python -c \\"
echo "      \"import urllib.request;print(urllib.request.urlopen('http://localhost:7013/.well-known/agent-card.json').read().decode())\""
echo ""
echo "  Las metricas del modelo que quedo dentro de la imagen:"
echo "    ./modelo/scoring-up.sh --logs"
