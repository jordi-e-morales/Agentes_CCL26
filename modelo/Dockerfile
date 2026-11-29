# El agente de scoring, como imagen. SEPARADA de la de los agentes, a proposito.
#
# POR QUE NO VA EN LA IMAGEN DE LOS AGENTES
# ------------------------------------------
# Dos razones, y la segunda importa mas que la primera.
#
#   1. scikit-learn arrastra numpy y scipy: mas de 100 MB que los otros tres
#      agentes no usan. Meterlo ahi alarga cada `./malla/agentes-up.sh`.
#
#   2. Dice algo cierto sobre el diseño. La imagen de los agentes existe para
#      demostrar el insight #1 -tres agentes, una imagen, solo cambia el
#      argumento-. Este agente no encaja ahi porque NO comparte nada: ni
#      codigo, ni dependencias, ni modelo de lenguaje. Meterlo dentro
#      debilitaria justo el argumento que esa imagen sirve para enseñar.
#
# La imagen base es la misma, python:3.13-slim, y eso no es casualidad: fija
# el interprete en /usr/local/bin/python3.13, que es la ruta que mira la
# TracingPolicy de Tetragon. Un agente con otro interprete se quedaria fuera
# de la politica de kernel sin que nada avisara.
FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

COPY modelo/requirements.txt /app/modelo/requirements.txt
RUN pip install --no-cache-dir --upgrade pip && \
    pip install --no-cache-dir -r /app/modelo/requirements.txt

COPY modelo/variables.py       /app/modelo/variables.py
COPY modelo/entrena.py         /app/modelo/entrena.py
COPY modelo/agente_scoring.py  /app/modelo/agente_scoring.py
COPY malla/tarjetas/           /app/malla/tarjetas/
COPY observabilidad/           /app/observabilidad/

ENV PYTHONPATH=/app

# EL MODELO SE ENTRENA AQUI, EN LA COMPILACION. No se versiona el .joblib.
#
# Tres cosas salen de esta linea:
#   - El repo no carga binarios, que envejecen sin que nadie lo note.
#   - La semilla esta fija, asi que la imagen es reproducible: misma entrada,
#     mismos coeficientes, mismas metricas.
#   - El entrenamiento corre de verdad en cada compilacion. Si algun dia
#     dejara de funcionar, la imagen no se construye -en vez de servir un
#     modelo viejo en silencio, que es el fallo que este repo ya conoce-.
RUN python /app/modelo/entrena.py --n 4000 --semilla 20261127

EXPOSE 7013

RUN useradd --create-home --uid 10001 agente
USER 10001

ENTRYPOINT ["python", "/app/modelo/agente_scoring.py", "--puerto", "7013"]
