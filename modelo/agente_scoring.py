"""
El agente de scoring: un agente de la malla que NO tiene modelo de lenguaje.

POR QUE ESTE AGENTE EXISTE, MAS ALLA DE DAR UN NUMERO
------------------------------------------------------
La sesion abre diciendo que un agente no es un modelo: dos agentes sobre los
mismos pesos, distintos por prompt, identidad y permisos. Este lo lleva al
final: no habla con vLLM en absoluto. Es scikit-learn detras de las mismas
tres rutas A2A que los demas.

Para la malla es indistinguible de los otros -publica su Agent Card, recibe
en /a2a, Cilium ve su arista, Splunk dibuja su invoke_agent-. Para quien mire
dentro, no hay ni un token.

SOLO EL INVESTIGADOR LO CONSULTA, Y ESO ES DELIBERADO
-----------------------------------------------------
El problema que este trabajo venia a resolver es que las dos rondas de debate
se parecian demasiado: los dos agentes llamaban a las mismas herramientas y
recibian lo mismo, asi que no tenian de que discrepar.

Dandole el score solo al investigador aparece un desacuerdo real -un numero
contra una explicacion documentada-, que ademas es la discusion que tienen
los equipos de cumplimiento de verdad.

LA PRECISION VA EN LA RESPUESTA, NO SOLO EN LA LAMINA
------------------------------------------------------
El modelo marca 175 falsos positivos por cada 116 aciertos (precision 0.40).
Ese numero viaja con cada score, porque es lo que lo hace honesto: el modelo
SEÑALA, no decide. Es tambien el mejor argumento de por que hacen falta
agentes que investiguen en vez de un umbral automatico.

Uso:  python modelo/agente_scoring.py --puerto 7013
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
import uuid
from pathlib import Path

import joblib
import numpy as np
from starlette.applications import Starlette
from starlette.responses import JSONResponse
from starlette.routing import Route

AQUI = Path(__file__).resolve().parent
sys.path.insert(0, str(AQUI))
sys.path.insert(0, str(AQUI.parent))
import variables as V  # noqa: E402

try:
    from observabilidad import trazas
except Exception:                                    # pragma: no cover
    trazas = None

MODELO = AQUI / "riesgo.joblib"
NOMBRE = "agente-scoring"


class Scoring:
    def __init__(self) -> None:
        if not MODELO.exists():
            raise SystemExit(
                f"No encuentro {MODELO}.\n"
                "Se entrena con:  python modelo/entrena.py\n"
                "(en la imagen lo hace el Dockerfile, con semilla fija)")
        paquete = joblib.load(MODELO)
        self.pipe = paquete["modelo"]
        self.meta = {k: paquete[k] for k in
                     ("version", "metricas", "entrenado", "n", "semilla")}
        self.tracer = trazas.iniciar(NOMBRE) if trazas else None
        pre = paquete["metricas"]["precision"]
        print(f"Modelo {paquete['version']} cargado  "
              f"(AUC {paquete['metricas']['auc']:.3f}, precision {pre:.2f})")

    # -- la explicacion, que aqui es EXACTA y no una aproximacion -----------
    #
    # Con una regresion logistica sobre variables estandarizadas, la
    # contribucion de cada variable es su coeficiente por su valor
    # estandarizado. Sumadas mas el intercepto dan el log-odds exacto.
    #
    # Por eso no hay SHAP ni nada parecido: no hace falta aproximar lo que se
    # puede calcular. Un bosque aleatorio daria quiza mejor AUC y obligaria a
    # anadir una capa de explicacion aproximada encima -que es el
    # meta-argumento del §6 aplicado a los modelos: cada abstraccion que
    # agregas te quita visibilidad-.
    def puntuar(self, alerta: dict, eventos: list, listas: list,
                sujeto: dict | None) -> dict:
        vars_ = V.extraer(alerta, eventos, listas, sujeto)
        x = np.asarray([V.como_vector(vars_)], dtype=float)

        escala = self.pipe.named_steps["escala"]
        lr = self.pipe.named_steps["lr"]
        z = (x - escala.mean_) / escala.scale_
        aportes = (lr.coef_[0] * z[0])

        riesgo = float(self.pipe.predict_proba(x)[0, 1])

        # Comprobacion interna: la suma de las contribuciones mas el
        # intercepto TIENE que dar el log-odds. Si no, algo se desalineo
        # entre el escalador y los coeficientes, y el numero de arriba seria
        # correcto mientras la explicacion miente. Mas vale saberlo.
        logit = float(aportes.sum() + lr.intercept_[0])
        esperado = math.log(riesgo / (1 - riesgo)) if 0 < riesgo < 1 else logit
        coherente = abs(logit - esperado) < 1e-6

        contribuciones = [
            {"variable": n,
             "valor": round(float(vars_[n]), 4),
             "aporte": round(float(a), 4),
             "empuja": "hacia riesgo" if a > 0 else "hacia normal",
             "explicacion": V.EXPLICACION[n]}
            for n, a in sorted(zip(V.NOMBRES, aportes), key=lambda p: -abs(p[1]))
        ]
        return {
            "riesgo": round(riesgo, 4),
            "contribuciones": contribuciones,
            "variables": vars_,
            "modelo": {
                "version": self.meta["version"],
                "algoritmo": "regresion_logistica",
                "entrenado": self.meta["entrenado"],
                "casos_entrenamiento": self.meta["n"],
                "datos": "sinteticos",
                # Lo que hace honesto al numero de arriba.
                "precision_medida": round(self.meta["metricas"]["precision"], 3),
                "recall_medido": round(self.meta["metricas"]["recall"], 3),
                "auc": round(self.meta["metricas"]["auc"], 3),
            },
            "explicacion_coherente": coherente,
        }


def texto_legible(r: dict) -> str:
    """
    Lo que lee la sala. Tiene que entenderse sin saber de modelos, y tiene que
    llevar la precision pegada al numero -separarlos es lo que convierte un
    score en una sentencia-.
    """
    m = r["modelo"]
    pre = m["precision_medida"]
    lineas = [
        f"Riesgo {r['riesgo']:.2f} (modelo {m['version']}, "
        f"precision medida {pre:.2f}: de cada 10 que marca, "
        f"{round(pre*10)} resultan algo).",
        "Lo que mas pesa:",
    ]
    for c in r["contribuciones"][:3]:
        lineas.append(f"  {c['aporte']:+.2f}  {c['variable']} = {c['valor']} "
                      f"— {c['explicacion']}")
    lineas.append("Este modelo SEÑALA, no decide. Entrenado con datos sinteticos.")
    return "\n".join(lineas)


# LA TARJETA SE LEE DEL ARCHIVO, no se escribe aqui.
#
# Vive en malla/tarjetas/ junto a las otras tres por dos motivos: se valida
# sola con malla/valida_tarjetas.py -que hace glob sobre ese directorio- y se
# enseña en pantalla al lado de las demas en el segmento 2. Una tarjeta
# incrustada en el codigo se quedaria fuera de las dos cosas.
TARJETA = json.loads(
    (AQUI.parent / "malla" / "tarjetas" / "scoring.json").read_text(encoding="utf-8"))


def construir() -> Starlette:
    s = Scoring()

    async def tarjeta(_req):
        return JSONResponse(TARJETA)

    async def a2a(req):
        peticion = await req.json()
        params = peticion.get("params", {}).get("message", {})
        # LA EVIDENCIA VIAJA EN EL MENSAJE, no se vuelve a consultar.
        #
        # El investigador ya llamo a las herramientas; pedirlas otra vez
        # duplicaria el trabajo y sumaria segundos a una deliberacion que ya
        # dura ~78 s. Ademas asi el sobre A2A lleva carga de verdad, que es
        # lo que Splunk captura y la sala ve.
        ev = (params.get("metadata") or {}).get("evidencia") or {}

        padre = trazas.extraer(req.headers) if trazas else None
        ctx = (trazas.span_agente(s.tracer, NOMBRE, padre=padre)
               if trazas else _nada())
        with ctx:
            if trazas:
                th = trazas.span_tool(s.tracer, "modelo_riesgo",
                                      str(uuid.uuid4())[:8], ev)
            else:
                th = _nada()
            with th as span:
                r = s.puntuar(ev.get("alerta") or {}, ev.get("eventos") or [],
                              ev.get("listas") or [], ev.get("sujeto"))
                if trazas and span is not None:
                    trazas.anotar_resultado_tool(span, json.dumps(r)[:4000])

        return JSONResponse({
            "jsonrpc": "2.0", "id": peticion.get("id"),
            "result": {"role": "agent", "kind": "message",
                       "messageId": str(uuid.uuid4())[:8],
                       "parts": [{"kind": "text", "text": texto_legible(r)}],
                       "metadata": {"scoring": r}},
        })

    async def salud(_req):
        return JSONResponse({"ok": True, "rol": NOMBRE,
                             "modelo": s.meta["version"],
                             "sin_modelo_de_lenguaje": True})

    return Starlette(routes=[
        Route("/.well-known/agent-card.json", tarjeta),
        Route("/a2a", a2a, methods=["POST"]),
        Route("/salud", salud),
    ])


class _nada:
    def __enter__(self): return None
    def __exit__(self, *a): return False


def main() -> None:
    p = argparse.ArgumentParser(description="Agente de scoring (A2A, sin LLM)")
    p.add_argument("--puerto", type=int, default=int(os.getenv("PUERTO", "7013")))
    a = p.parse_args()
    import uvicorn
    print(f"{NOMBRE} en http://0.0.0.0:{a.puerto}  (sin modelo de lenguaje)")
    uvicorn.run(construir(), host="0.0.0.0", port=a.puerto, log_level="warning")


if __name__ == "__main__":
    main()
