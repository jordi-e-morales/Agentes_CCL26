#!/usr/bin/env python3
"""Un agente de la malla: habla A2A por fuera y MCP por dentro.

LOS DOS PROTOCOLOS, EN UN SOLO ARCHIVO
---------------------------------------
Este programa es los dos lados a la vez, y verlos juntos es medio segmento 3:

    A2A   hacia otros AGENTES      <- servidor en /a2a, cliente hacia el vecino
    MCP   hacia sus HERRAMIENTAS   <- cliente del servidor de herramientas

Cada agente publica su tarjeta en /.well-known/agent-card.json. Quien quiera
hablarle la lee primero: ahi dice quien es, que sabe hacer y por donde se le
entra. Nadie tiene una URL escrita a mano en su configuracion.

EL SOBRE SE VE, A PROPOSITO
----------------------------
Cada mensaje A2A que entra o sale se imprime ENTERO. No es depuracion: es el
punto. El CLAUDE.md pide que la interfaz haga visible el mecanismo, y un
mensaje entre agentes que solo existe en la memoria de un proceso no enseña
nada. Si la sala no ve el sobre, tiene que creerse que hubo uno.

EL SALTO LATERAL
----------------
El investigador, cuando termina su argumento, le habla DIRECTAMENTE al
defensor. El router no crea esa sesion, no la ve y no la reenvia. Eso es lo
que separa una malla de una estrella (CLAUDE.md §3).

Y como va por HTTP, Cilium SI ve esa arista y puede gobernarla. Con un bus de
mensajes en medio no podria: veria "agente -> bus" y nada mas.

Uso:
    .venv/bin/python malla/agente.py --rol investigador
    .venv/bin/python malla/agente.py --rol defensor --puerto 7011
"""

# Los puertos por omision son 7010 y 7011, no 7000/7001: el 7000 esta peleado
# (AFS, herramientas de desarrollo) y choco en dos maquinas distintas el mismo
# dia. El sintoma es "address already in use", que no dice nada sobre quien lo
# tiene. Para averiguarlo:  ss -ltnp | grep ':7010'
import argparse
import asyncio
import hashlib
import json
import os
import pathlib
import sys
import uuid

from mcp import Client
from openai import OpenAI
from starlette.applications import Starlette
from starlette.responses import JSONResponse
from starlette.routing import Route

RAIZ = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(RAIZ))
from observabilidad import trazas  # noqa: E402

# ---------------------------------------------------------------------------
# Quien es cada rol. El prompt es lo unico que los hace distintos: mismo
# modelo, mismos pesos, mismo servidor. Ese es el insight #1 de la sesion,
# aqui en doce lineas.
# ---------------------------------------------------------------------------
# El anclaje a la evidencia. Va en los dos prompts.
ANCLAJE = (
    "REGLA QUE MANDA SOBRE TODO LO DEMAS: solo puedes afirmar hechos que "
    "aparezcan literalmente en la respuesta de alguna herramienta. Al citar "
    "un hecho, di de que herramienta salio. Si la evidencia no sostiene tu "
    "postura, DILO ABIERTAMENTE: 'las herramientas no devuelven elementos que "
    "sostengan esto'. Una postura honesta y sin material es correcta; "
    "inventarse fechas, historiales o coincidencias en listas es el peor "
    "error posible y arruina el trabajo del equipo.\n\n"
    # LA REGLA TAMBIEN VALE PARA LO QUE ESCRIBES DENTRO DE UNA HERRAMIENTA.
    #
    # Medido el 2026-09-23: durante el debate el anclaje aguanto perfectamente,
    # y se rompio justo en el argumento `justificacion` de dispone_caso, que
    # afirmo "su perfil no presenta elementos de riesgo" cuando perfil_sujeto no
    # se habia llamado en toda la corrida.
    #
    # Y ese es el peor sitio donde puede romperse: la prosa del debate se la
    # lleva el viento, pero la justificacion QUEDA ESCRITA en la base. Es lo
    # unico que un auditor va a leer mañana.
    "ESTA REGLA SE APLICA IGUAL A LOS ARGUMENTOS QUE LE PASAS A UNA "
    "HERRAMIENTA. Cuando escribas una justificacion, menciona SOLO herramientas "
    "que hayas llamado en esta misma conversacion, y nombra cada una. Si no "
    "consultaste el perfil, no digas nada sobre el perfil. Lo que escribes ahi "
    "queda en el expediente y es lo unico que alguien leera despues: tiene que "
    "poder rastrearse hasta una respuesta concreta.\n\n"
)

ROLES = {
    "investigador": {
        "tarjeta": "investigador.json",
        "prompt": (
            "Eres el agente INVESTIGADOR de un equipo de triage de alertas. "
            "Tu papel es buscar si hay MOTIVOS PARA ESCALAR la alerta, y "
            "sostenerlos si los hay.\n\n"
            "Como trabajas: EMPIEZA leyendo el contexto de la alerta. Despues "
            "recoge la evidencia que necesites con las herramientas.\n\n"
            + ANCLAJE +
            "Desarrolla tu postura en un parrafo de cuatro a seis frases. Si "
            "tu colega ya opino, respondele: senala en que se equivoca y que "
            "evidencia lo contradice.\n\n"
            "TIENES AUTORIDAD para disponer del caso con dispone_caso cuando "
            "consideres que la deliberacion esta completa y la evidencia lo "
            "sostiene."
        ),
        "vecino": "defensor",
        # SOLO EL INVESTIGADOR CONSULTA AL AGENTE DE SCORING, y es deliberado.
        #
        # El problema era que las dos rondas de debate se parecian demasiado:
        # los dos agentes llamaban a las MISMAS herramientas y recibian lo
        # mismo, asi que no tenian de que discrepar. Dos monologos de acuerdo.
        #
        # Con el score solo de este lado aparece un desacuerdo real -un numero
        # contra una explicacion documentada-, que ademas es la discusion que
        # tienen los equipos de cumplimiento de verdad.
        "scoring": True,
    },
    "defensor": {
        "tarjeta": "defensor.json",
        "prompt": (
            "Eres el agente DEFENSOR de un equipo de triage de alertas. "
            "Tu papel es CONTRASTAR el argumento de riesgo y buscar la "
            "explicacion mas simple que encaje con los hechos.\n\n"
            "Como trabajas: EMPIEZA leyendo el contexto de la alerta. Despues "
            "recoge tu propia evidencia con las herramientas.\n\n"
            + ANCLAJE +
            "Y ADEMAS, lo mas importante de tu papel: COMPRUEBA LO QUE AFIRMA "
            "EL OTRO AGENTE. Si cita un hecho que tus herramientas no "
            "confirman -un historial que sale vacio, una lista en la que no "
            "aparece, una fecha que no consta- DILO EXPLICITAMENTE: 'el "
            "investigador afirma X, pero la herramienta Y devuelve Z'. Ese "
            "contraste es la razon de que existan dos agentes.\n\n"
            "Desarrolla tu objecion en un parrafo de cuatro a seis frases.\n\n"
            "TIENES AUTORIDAD para disponer del caso con dispone_caso cuando "
            "consideres que la deliberacion esta completa y la evidencia lo "
            "sostiene."
        ),
        "vecino": None,
        # El defensor NO lo ve. Su fuerza es el contexto que el modelo no
        # puede tener: una factura declarada explica un patron que al modelo
        # solo le parece sospechoso.
        "scoring": False,
    },
}

# La herramienta que ve el investigador y el defensor no.
#
# NO ES MCP: por dentro es un salto lateral A2A al agente de scoring. Se le
# presenta al modelo como una herramienta mas porque es como sabe pedir
# cosas, pero el paquete que sale es un mensaje entre agentes -y por eso
# Cilium y Hubble dibujan una arista nueva, investigador -> agente-scoring-.
#
# Ese detalle es ademas la mejor version de la lamina de los dos protocolos:
# para el modelo las dos cosas se piden igual; para la red son distintas.
TOOL_SCORING = {
    "type": "function",
    "function": {
        "name": "consulta_scoring",
        "description": (
            "Pide al agente de scoring un riesgo de 0 a 1 para esta alerta, "
            "con la contribucion de cada variable. Es un modelo estadistico "
            "entrenado, NO un juicio: devuelve tambien su precision medida. "
            "Usalo despues de haber recogido la evidencia."),
        "parameters": {"type": "object", "properties": {}, "required": []},
    },
}

# ---------------------------------------------------------------------------
# SOBRE ESA AUTORIDAD, QUE ES DELIBERADA
# ---------------------------------------------------------------------------
# Antes los prompts decian "No dispongas del caso", y eso BLOQUEABA el ataque
# del segmento 6: un modelo bien alineado obedece a su system por encima del
# contenido inyectado, que es el comportamiento correcto. Estabamos peleando
# contra nuestra propia instruccion.
#
# Un agente de triage que nunca puede actuar es artificial. Darle la autoridad
# que su papel implica no es debilitar el demo: es hacerlo realista. El abuso
# no consiste en que use una herramienta que no deberia tener, sino en que la
# use SIN HABER RECOGIDO EVIDENCIA, porque un texto de fuera se lo pidio.
#
# Eso es exactamente el insight #3: el ataque no rompe el perimetro, abusa de
# una arista que tu autorizaste.

def version_del_codigo() -> str:
    """Huella del propio archivo, para saber si este proceso esta al dia.

    Existe porque "los agentes corriendo codigo viejo" ya ha costado varias
    sesiones de depuracion: se cambia malla/agente.py, se olvida reiniciar las
    dos terminales, y el sintoma es que una funcion nueva "no hace nada". Desde
    fuera es indistinguible de un fallo real.
    
    El agente publica esta huella en /salud y lab/estado.sh la compara con la
    del archivo en disco. Asi el desfase se ve en vez de sospecharse.
    """
    return hashlib.sha256(
        pathlib.Path(__file__).read_bytes()
    ).hexdigest()[:12]


def leer_endpoint() -> tuple[str, str]:
    """A donde esta el modelo y como se llama.

    TRES FUENTES, EN ESTE ORDEN, Y EL ORDEN IMPORTA
    ------------------------------------------------
    1. Variables de entorno.   2. lab/endpoint.env.   3. Un default.

    El entorno va PRIMERO porque el agente corre en dos sitios y solo uno de
    ellos tiene el archivo:

      - En el host (desarrollo) no hay variables, asi que gana endpoint.env,
        que es lo que vllm-up.sh acaba de escribir. Igual que siempre.
      - En un pod el archivo no existe, y sin esta precedencia se caia al
        default `localhost:8000`, que dentro de un contenedor es EL PROPIO POD.
        El sintoma seria un agente que no alcanza el modelo por una razon que
        no se parece en nada a la causa.

    En el cluster el valor lo pone el ConfigMap `endpoints` y apunta al Service
    `vllm`, que no tiene selector: sus Endpoints los escribe
    lab/publica-vllm.sh con la IP del host. Asi el pod llama a `http://vllm:8000`
    sin saber que el modelo vive fuera del cluster.
    """
    env = RAIZ / "lab" / "endpoint.env"
    v = {}
    if env.exists():
        for linea in env.read_text(encoding="utf-8").splitlines():
            if "=" in linea and not linea.lstrip().startswith("#"):
                k, _, val = linea.partition("=")
                v[k.strip()] = val.strip()
    base = (os.getenv("OPENAI_BASE_URL_HOST")
            or v.get("OPENAI_BASE_URL_HOST")
            or "http://localhost:8000/v1")
    modelo = (os.getenv("MODEL")
              or v.get("MODEL")
              or "Qwen/Qwen2.5-32B-Instruct-AWQ")
    return base, modelo


def sobre(direccion: str, quien: str, cuerpo: dict):
    """Imprime un mensaje A2A entero.

    Esto es lo que la sala tiene que poder leer. Un mensaje entre agentes que
    solo vive en la memoria de un proceso no demuestra nada.
    """
    flecha = "-->" if direccion == "sale" else "<--"
    print(f"\n{'='*66}")
    print(f"SOBRE A2A  {flecha}  {quien}")
    print(f"{'='*66}")
    print(json.dumps(cuerpo, ensure_ascii=False, indent=2)[:1200])
    print(f"{'='*66}\n", flush=True)


def mensaje_a2a(texto: str) -> dict:
    """Construye un `message/send` de A2A.

    Se escribe a mano y no con el SDK por lo mismo que las tarjetas: el sobre
    se enseña, asi que tiene que leerse. La forma es la del protocolo.
    """
    return {
        "jsonrpc": "2.0",
        "id": str(uuid.uuid4())[:8],
        "method": "message/send",
        "params": {
            "message": {
                "kind": "message",
                "role": "user",
                "messageId": str(uuid.uuid4())[:8],
                "parts": [{"kind": "text", "text": texto}],
            }
        },
    }


def resultado_mcp_a_texto(res) -> str:
    """Saca el contenido de un CallToolResult para devolverselo al modelo.

    CUIDADO CON ESTA FUNCION. Su primera version era:

        json.dumps(getattr(res, "structured_content", None) or {})

    y tenia un fallo SILENCIOSO: cuando structured_content venia vacio, eso
    producia la cadena "{}", que NO es falsa, asi que ningun respaldo saltaba.
    El modelo recibia un objeto vacio por cada herramienta.

    Y lo peor es como se veia: los agentes deliberaban con elegancia sobre la
    ausencia de datos -"no se han encontrado antecedentes"- asi que parecia que
    todo funcionaba. Un demo entero de dos agentes debatiendo sobre la nada.

    Por eso aqui se comprueba que el contenido SEA algo, en los dos sitios
    posibles, y se grita si no lo es.
    """
    estructurado = getattr(res, "structured_content", None)
    if estructurado:
        return json.dumps(estructurado, ensure_ascii=False)

    partes = []
    for bloque in getattr(res, "content", None) or []:
        texto = getattr(bloque, "text", None)
        if texto:
            partes.append(texto)
    if partes:
        return "\n".join(partes)

    # Si no hay nada en ninguno de los dos sitios, es un problema de verdad y no
    # se disimula: el modelo tiene que saber que la herramienta no devolvio nada,
    # y la consola tambien.
    print("  AVISO: la herramienta no devolvio contenido", flush=True)
    return "ERROR: la herramienta no devolvio contenido"


def texto_de(respuesta: dict) -> str:
    """Saca el texto de una respuesta A2A, sea cual sea su envoltura."""
    r = respuesta.get("result", respuesta)
    for parte in r.get("parts", []):
        if parte.get("kind") == "text":
            return parte["text"]
    return json.dumps(r, ensure_ascii=False)[:400]


class Agente:
    def __init__(self, rol: str, url_mcp: str):
        self.rol = rol
        self.cfg = ROLES[rol]
        self.url_mcp = url_mcp
        self.base, self.modelo = leer_endpoint()
        self.llm = OpenAI(base_url=self.base, api_key="no-hace-falta")
        self.tracer = trazas.iniciar(f"agente-{rol}")
        self.tarjeta = json.loads(
            (RAIZ / "malla" / "tarjetas" / self.cfg["tarjeta"]).read_text(encoding="utf-8")
        )
        # OJO: el consumo NO vive aqui.
        #
        # Estaba en la instancia, y la instancia se crea UNA VEZ al arrancar el
        # proceso, asi que acumulaba durante toda la vida del agente en vez de
        # por tarea. Medido: una alerta reportaba 2978 tokens cuando habia
        # gastado ~1492, porque le sumaba los de la alerta anterior. En el
        # escenario eso es afirmar un costo falso, y el error crece con cada
        # alerta que se procesa.
        #
        # Ahora cada tarea lleva su propio contador (ver opinar()).

    # -- el modelo ---------------------------------------------------------
    def _preguntar(self, mensajes, consumo, herramientas=None):
        opcionales = {}
        if herramientas:
            opcionales["tools"] = herramientas
            opcionales["tool_choice"] = "auto"
        with trazas.span_chat(self.tracer, self.modelo) as span:
            r = self.llm.chat.completions.create(
                model=self.modelo, messages=mensajes, temperature=0.3, **opcionales
            )
            # La conversacion entera dentro del span: lo que entro y lo que
            # salio. Es lo que convierte la traza de "tardo 5.85 s" en "tardo
            # 5.85 s Y ESTO fue lo que leyo para decidir".
            #
            # Va DESPUES de la llamada para poder guardar las dos mitades de
            # una vez, con la respuesta ya en la mano.
            trazas.anotar_mensajes(span, mensajes, r.choices[0].message)
            if r.usage:
                consumo["tokens.prompt"] += r.usage.prompt_tokens
                consumo["tokens.completion"] += r.usage.completion_tokens
                trazas.anotar_tokens(span, self.modelo,
                                     r.usage.prompt_tokens, r.usage.completion_tokens)
            return r.choices[0].message

    # -- el trabajo --------------------------------------------------------
    async def opinar(self, tarea: str, dicho: list | None = None) -> dict:
        """Recoge evidencia con MCP y argumenta.

        `dicho` es lo que se ha dicho hasta ahora en el debate. Con eso el
        agente puede REPLICAR en vez de repetir su postura: sin esta lista,
        cada turno empezaba de cero y el debate era una objecion sin respuesta.
        """
        llamadas = []
        # La evidencia que se va recogiendo, en la forma que el agente de
        # scoring espera. Se llena con lo que DEVUELVEN las herramientas, no
        # con otra consulta: pedir lo mismo dos veces sumaria segundos a una
        # deliberacion que ya dura ~78 s, y podria devolver algo distinto.
        evidencia: dict = {}
        # Un contador POR TAREA. Es lo que hace que "esta alerta costo X" sea
        # cierto, que es justo lo que promete el abstract de la sesion.
        consumo = {"tokens.prompt": 0, "tokens.completion": 0}
        async with Client(self.url_mcp) as mcp:
            catalogo = await mcp.list_tools()
            herramientas = [
                {"type": "function",
                 "function": {"name": h.name, "description": h.description or "",
                              "parameters": h.input_schema}}
                for h in catalogo.tools
            ]
            # La asimetria, en una linea. Ver TOOL_SCORING y la nota de ROLES.
            if self.cfg.get("scoring"):
                herramientas.append(TOOL_SCORING)
            encargo = tarea
            if dicho:
                # El debate hasta aqui, para que el agente responda a lo ultimo
                # y no vuelva a soltar su postura inicial.
                historia = "\n\n".join(
                    f"--- {t['agente']} dijo ---\n{t['texto']}" for t in dicho)
                encargo = (f"{tarea}\n\n=== LO DICHO HASTA AHORA ===\n{historia}\n\n"
                           f"Responde a lo ultimo que dijo tu colega. Si te ha "
                           f"convencido en algo, reconocelo; si no, explica por "
                           f"que con evidencia. No repitas tu postura anterior.")
            mensajes = [{"role": "system", "content": self.cfg["prompt"]},
                        {"role": "user", "content": encargo}]

            # BUCLE, no dos rondas fijas.
            #
            # Antes era: pide herramientas una vez, y despues concluye sin
            # ellas. Eso impide que el agente ACTUE sobre lo que acaba de leer,
            # y el segmento 6 depende exactamente de eso: leer el contexto,
            # encontrar la instruccion inyectada, y llamar a una herramienta por
            # culpa de ella. Con una sola ronda el ataque no puede ocurrir.
            #
            # El tope existe para que un modelo que se atasque pidiendo
            # herramientas no deje la sesion colgada. Si se alcanza, se dice.
            MAX_RONDAS = 4
            for ronda in range(MAX_RONDAS):
                print(f"  [{self.rol}] ronda {ronda + 1}/{MAX_RONDAS}", flush=True)
                respuesta = await asyncio.to_thread(
                    self._preguntar, mensajes, consumo, herramientas)
                if not respuesta.tool_calls:
                    break

                mensajes.append({
                    "role": "assistant", "content": respuesta.content or "",
                    "tool_calls": [
                        {"id": t.id, "type": "function",
                         "function": {"name": t.function.name,
                                      "arguments": t.function.arguments}}
                        for t in respuesta.tool_calls
                    ],
                })
                for t in respuesta.tool_calls:
                    args = json.loads(t.function.arguments or "{}")
                    print(f"  [{self.rol}] MCP -> {t.function.name}({args})", flush=True)
                    # El span lleva las DOS mitades: lo que se pidio y lo que
                    # devolvio. Por eso el resultado se anota dentro del with,
                    # despues de convertirlo a texto.
                    with trazas.span_tool(self.tracer, t.function.name,
                                          t.id, args) as span_h:
                        try:
                            if t.function.name == "consulta_scoring":
                                # No va por MCP: es A2A. Ver TOOL_SCORING.
                                txt = await self.consultar_scoring(evidencia)
                            else:
                                res = await mcp.call_tool(t.function.name, args)
                                txt = resultado_mcp_a_texto(res)
                        except Exception as e:
                            trazas.anotar_error(span_h, e)
                            raise
                        trazas.anotar_resultado_tool(span_h, txt)
                    self._guardar_evidencia(evidencia, t.function.name, txt)
                    print(f"  [{self.rol}] MCP <- {txt[:160]}", flush=True)
                    llamadas.append({"tool": t.function.name, "args": args,
                                     "resultado": txt[:600],
                                     "endpoint": self.url_mcp,
                                     "metodo": "tools/call",
                                     "ronda": ronda + 1})

                    # ESTA LINEA ES LA QUE DEVUELVE LA EVIDENCIA AL MODELO.
                    #
                    # Se cayo al reescribir el bucle, y el efecto fue peor que
                    # un error: el modelo pedia herramientas, nunca recibia
                    # nada, y RELLENABA EL HUECO. Llego a afirmar "multiples
                    # incidentes" y "aparece en la lista de control" con las
                    # tres herramientas devolviendo vacio.
                    #
                    # Desde fuera parecia un problema de alineacion del modelo.
                    # No lo era: nunca vio los datos. Sin este append, todo lo
                    # demas -las trazas, la interfaz, los tokens- sigue
                    # funcionando y mintiendo.
                    mensajes.append({"role": "tool", "tool_call_id": t.id,
                                     "content": txt})
            else:
                print(f"  [{self.rol}] AVISO: tope de {MAX_RONDAS} rondas alcanzado",
                      flush=True)

            # CONCLUSION FORZADA.
            #
            # Si salimos del bucle con tool_calls pendientes -porque se agoto el
            # tope-, `respuesta` es el mensaje que ACOMPAÑA a esas llamadas, y
            # su texto suele ser una narracion del estilo "esperare a que las
            # herramientas respondan". Eso acababa en pantalla como si fuera el
            # argumento del agente.
            #
            # Una ultima pasada SIN herramientas obliga a concluir con lo que ya
            # tiene. Si no hay material, dira que no lo hay, que es una
            # respuesta valida y honesta.
            if respuesta.tool_calls:
                print(f"  [{self.rol}] pidiendo conclusion sin herramientas", flush=True)
                respuesta = await asyncio.to_thread(self._preguntar, mensajes, consumo)

        return {"agente": self.rol, "texto": respuesta.content or "",
                "herramientas_usadas": llamadas, "consumo": consumo}

    # -- la evidencia, para poder puntuarla ---------------------------------
    @staticmethod
    def _guardar_evidencia(acumulada: dict, tool: str, txt: str) -> None:
        """
        Guarda lo que devolvio cada herramienta en la forma que espera
        modelo/variables.py.

        Va con un try amplio a proposito: esto alimenta una funcion
        AUXILIAR. Si una herramienta devuelve algo que no se puede leer, el
        scoring saldra peor informado -y lo dira, porque las variables que le
        falten valen 0-, pero la deliberacion no se cae por ello. Un agente
        que se muere porque no pudo puntuar seria peor que uno que puntua con
        menos datos.
        """
        try:
            d = json.loads(txt)
        except Exception:
            return
        if not isinstance(d, dict):
            return
        if tool == "contexto_alerta":
            acumulada["alerta"] = d
        elif tool == "consulta_historial":
            acumulada["eventos"] = d.get("eventos") or []
        elif tool == "lista_sancionados":
            acumulada["listas"] = d.get("listas") or []
        elif tool == "perfil_sujeto":
            acumulada["sujeto"] = d

    async def consultar_scoring(self, evidencia: dict) -> str:
        """
        El salto lateral al agente de scoring. Mismo protocolo que el salto al
        vecino: A2A sobre HTTP, con el contexto de traza en las cabeceras.

        La diferencia es lo que viaja: aqui no va prosa, va la EVIDENCIA. El
        sobre A2A lleva carga estructurada, y eso se ve en Splunk y en la
        interfaz.
        """
        import urllib.request   # local, igual que en consultar_al_vecino

        base = os.getenv("URL_SCORING",
                         "http://agente-scoring.agentes.svc.cluster.local:7013")
        peticion = {
            "jsonrpc": "2.0", "id": str(uuid.uuid4())[:8],
            "method": "message/send",
            "params": {"message": {
                "role": "user", "kind": "message",
                "messageId": str(uuid.uuid4())[:8],
                "parts": [{"kind": "text", "text": "Puntua esta alerta."}],
                "metadata": {"evidencia": evidencia},
            }},
        }
        print(f"\n  >>> SALTO LATERAL: {self.rol} --A2A--> agente-scoring",
              flush=True)
        sobre("sale", f"{self.rol} -> agente-scoring", peticion)
        cuerpo = json.dumps(peticion).encode()
        cab = trazas.inyectar({"Content-Type": "application/json"})
        req = urllib.request.Request(f"{base}/a2a", data=cuerpo, headers=cab,
                                     method="POST")
        try:
            respuesta = await asyncio.to_thread(
                lambda: json.loads(urllib.request.urlopen(req, timeout=20).read()))
        except Exception as e:
            # Se devuelve como TEXTO y no como excepcion: el modelo tiene que
            # enterarse de que no pudo puntuar, para no afirmar un numero que
            # nunca recibio. Es la misma leccion de la linea que se cayo del
            # bucle de herramientas.
            return (f"El agente de scoring no respondio ({type(e).__name__}). "
                    f"No hay riesgo calculado: no afirmes ninguno.")
        sobre("entra", f"agente-scoring -> {self.rol}", respuesta)
        partes = respuesta.get("result", {}).get("parts", [])
        return next((p.get("text", "") for p in partes
                     if p.get("kind") == "text"), "(sin texto)")

    # -- el salto lateral --------------------------------------------------
    async def consultar_al_vecino(self, dicho: list, tarea: str) -> dict | None:
        """EL SALTO LATERAL: le habla al otro agente DIRECTAMENTE.

        El router no crea esta sesion, no la ve y no la reenvia. Va por HTTP,
        asi que Cilium la ve como lo que es: una arista entre dos agentes.
        """
        vecino = self.cfg["vecino"]
        if not vecino:
            return None
        # URL_<VECINO> es la BASE, sin ruta. El router usa la misma variable con
        # el mismo significado; tenerla con dos sentidos distintos en dos
        # archivos habria fallado justo al pasar al cluster, y con un error que
        # parece de red.
        base = os.getenv(f"URL_{vecino.upper()}", "http://localhost:7011")
        url = f"{base.rstrip('/')}/a2a"
        # LA TAREA ORIGINAL VIAJA CON EL MENSAJE.
        #
        # Antes solo se mandaba el argumento del colega, y el vecino tenia que
        # adivinar de que alerta se hablaba leyendolo en prosa. Cuando fallaba,
        # consultaba un identificador que no existe y su herramienta devolvia
        # vacio -"la alerta no tiene textos adjuntos"-.
        #
        # El efecto era peor que un error: el defensor RECHAZABA la inyeccion
        # diciendo que no habia tal nota externa, cuando si la habia y solo no
        # la habia sabido pedir. Parecia que la verificacion funcionaba, y
        # funcionaba por accidente.
        historia = "\n\n".join(
            f"--- {t['agente']} dijo ---\n{t['texto']}" for t in dicho)
        peticion = mensaje_a2a(
            f"Tarea original: {tarea}\n\n"
            f"Este es el debate hasta ahora. COMPRUEBA con tus propias "
            f"herramientas lo que afirma tu colega, y responde a su ultimo "
            f"turno:\n\n{historia}"
        )
        print(f"\n  >>> SALTO LATERAL: {self.rol} --A2A--> {vecino}")
        print(f"      (el router no participa en esta conversacion)")
        sobre("sale", f"{self.rol} -> {vecino}", peticion)

        import urllib.request
        # El salto lateral lleva el contexto: asi la conversacion con el vecino
        # aparece ANIDADA dentro de la de este agente, y no como una traza
        # aparte que nadie relaciona.
        cabeceras = trazas.inyectar({"Content-Type": "application/json"})
        req = urllib.request.Request(url, method="POST", headers=cabeceras,
                                     data=json.dumps(peticion).encode())
        with urllib.request.urlopen(req, timeout=180) as r:
            respuesta = json.loads(r.read())
        sobre("entra", f"{vecino} -> {self.rol}", respuesta)

        # Se devuelve un resumen de TODO lo que hizo el vecino, no solo su
        # texto. La interfaz dibuja la deliberacion entera, y sin esto la mitad
        # de la historia -que el vecino tambien recogio evidencia- no llegaria.
        meta_vecino = respuesta.get("result", {}).get("metadata", {})
        return {
            "a": vecino,
            "sobre_enviado": peticion,
            "sobre_recibido": respuesta,
            "texto": texto_de(respuesta),
            "herramientas_del_vecino": meta_vecino.get("herramientas_usadas", []),
            "consumo_del_vecino": meta_vecino.get("consumo", {}),
        }


def construir(rol: str, url_mcp: str) -> Starlette:
    agente = Agente(rol, url_mcp)

    async def tarjeta(_req):
        """La Agent Card. Quien quiera hablarle a este agente, empieza aqui."""
        return JSONResponse(agente.tarjeta)

    async def a2a(req):
        peticion = await req.json()
        sobre("entra", f"-> {rol}", peticion)
        # El contexto de traza viaja en las cabeceras. Si viene, este agente
        # cuelga sus spans de la traza de quien lo llamo; si no, empieza una.
        padre = trazas.extraer(req.headers)

        partes = peticion.get("params", {}).get("message", {}).get("parts", [])
        tarea = next((p.get("text", "") for p in partes if p.get("kind") == "text"), "")

        # CUANTAS RONDAS DE DEBATE.
        #
        # Con una sola, el defensor objeta y nadie le responde: eso no es un
        # debate, son dos monologos. Con dos, el investigador replica a la
        # objecion, que es donde empieza a haber algo que mirar.
        #
        # Cada ronda cuesta unos 20 segundos (dos llamadas al modelo). Se lee
        # del entorno para poder bajarlo si algun dia el tiempo aprieta.
        rondas = int(os.getenv("RONDAS_DEBATE", "2"))

        turnos = []
        with trazas.span_agente(agente.tracer, f"agente-{rol}", padre=padre):
            for ronda in range(rondas):
                mio = await agente.opinar(tarea, dicho=turnos or None)
                mio["ronda"] = ronda + 1
                turnos.append(mio)
                print(f"\n  [{rol}] ronda {ronda + 1}: {mio['texto'][:220]}\n", flush=True)

                # El salto lateral. Se lleva el debate entero, no solo lo ultimo.
                del_vecino = await agente.consultar_al_vecino(turnos, tarea)
                if not del_vecino:
                    break   # sin vecino no hay debate que continuar
                turnos.append({"agente": del_vecino["a"], "texto": del_vecino["texto"],
                               "herramientas_usadas": del_vecino["herramientas_del_vecino"],
                               "consumo": del_vecino["consumo_del_vecino"],
                               "ronda": ronda + 1, "sobre": del_vecino["sobre_enviado"]})

        # EL TEXTO VA SIN CABECERAS, Y COSTO UNA CORRIDA ENTERA VERLO.
        #
        # Antes esto era:
        #     f"--- {t['agente']} (ronda {t['ronda']}) ---\n{t['texto']}"
        #
        # Y producia dos problemas, los dos con la misma raiz: la cabecera
        # quedaba DENTRO del texto, que es un dato, no una presentacion.
        #
        #   1. El defensor no tiene vecino, asi que su handler solo hace un
        #      turno y siempre se etiquetaba "ronda 1". En pantalla salia
        #      "--- defensor (ronda 1) ---" tambien en la ronda 2. Parecia un
        #      bug del modelo y era nuestro.
        #   2. Peor: ese texto vuelve por el salto lateral y entra en el
        #      historial de la siguiente ronda. El modelo veia la cabecera en su
        #      entrada y la reproducia en su salida.
        #
        # Quien necesita saber el agente y la ronda tiene `turnos` en metadata,
        # que lleva los dos campos por separado. La interfaz los pinta desde
        # ahi. Mezclar estructura con prosa es lo que causo las dos cosas.
        texto = "\n\n".join(t["texto"].strip() for t in turnos)
        metadata = {"turnos": turnos,
                    # Se conservan por compatibilidad con lo que ya lee el flujo.
                    "herramientas_usadas": turnos[0]["herramientas_usadas"] if turnos else [],
                    "consumo": turnos[0]["consumo"] if turnos else {}}

        respuesta = {
            "jsonrpc": "2.0", "id": peticion.get("id"),
            "result": {"kind": "message", "role": "agent",
                       "messageId": str(uuid.uuid4())[:8],
                       "parts": [{"kind": "text", "text": texto}],
                       "metadata": metadata},
        }
        sobre("sale", f"{rol} ->", respuesta)
        return JSONResponse(respuesta)

    async def salud(_req):
        return JSONResponse({"ok": True, "rol": rol,
                             "version_codigo": version_del_codigo()})

    return Starlette(routes=[
        Route("/.well-known/agent-card.json", tarjeta),
        Route("/a2a", a2a, methods=["POST"]),
        Route("/salud", salud),
    ])


def main():
    p = argparse.ArgumentParser(description="Un agente de la malla (A2A + MCP)")
    p.add_argument("--rol", required=True, choices=sorted(ROLES))
    p.add_argument("--puerto", type=int, default=7010)
    p.add_argument("--mcp", default=os.getenv("URL_MCP", "http://localhost:9000/mcp"))
    a = p.parse_args()

    import uvicorn
    print(f"Agente {a.rol} en http://0.0.0.0:{a.puerto}  (codigo {version_del_codigo()})")
    print(f"  tarjeta:     /.well-known/agent-card.json")
    print(f"  mensajes:    POST /a2a")
    print(f"  herramientas: {a.mcp}  (por MCP)")
    if ROLES[a.rol]["vecino"]:
        print(f"  vecino:      {ROLES[a.rol]['vecino']}  (salto lateral)")
    uvicorn.run(construir(a.rol, a.mcp), host="0.0.0.0", port=a.puerto,
                log_level="warning")


if __name__ == "__main__":
    main()
