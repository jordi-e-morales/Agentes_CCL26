import { useState, useRef, useEffect } from "react";
import { createPortal } from "react-dom";
import "./estilo/cisco.css";

/* La deliberacion, dibujada segun ocurre.
 *
 * REGLA QUE MANDA EN ESTE ARCHIVO (CLAUDE.md, reglas de interfaz):
 * cada cosa en pantalla tiene que poder explicarse en UNA FRASE. Por eso cada
 * paso lleva su explicacion escrita al lado en vez de confiar en que quien
 * presenta se acuerde.
 *
 * Y todo lo que se ve viene de la malla de verdad: los sobres A2A son los que
 * viajaron, y los resultados de las herramientas son las filas de Postgres.
 * Aqui no se fabrica nada.
 */

type Evento =
  | { tipo: "paso"; n: number; nombre: string; explicacion: string }
  | { tipo: "agente"; clave: string; url: string; peticion: string;
      tarjeta?: any; vivo: boolean; error?: string }
  | { tipo: "eleccion"; agente: string; skill: string; tags: string[] }
  | { tipo: "sobre"; de: string; a: string; cuerpo: any }
  | { tipo: "esperando"; agente: string; explicacion: string }
  | { tipo: "herramienta"; agente: string; nombre: string; args: any;
      resultado?: string; endpoint?: string; metodo?: string }
  | { tipo: "salto"; de: string; a: string; sobre: any }
  | { tipo: "argumento"; agente: string; texto: string; ronda?: number }
  | { tipo: "sintesis"; texto: string }
  | { tipo: "sin_herramientas"; agente: string }
  | { tipo: "consumo"; agente: string; tokens: Record<string, number> }
  | { tipo: "error"; mensaje: string }
  | { tipo: "fin" };

const CASOS = [
  { id: "ALR-FICTICIA-0001", sujeto: "SUJ-0001", etiqueta: "Monitoreo transaccional" },
  { id: "ALR-FICTICIA-0002", sujeto: "SUJ-0002", etiqueta: "Alertas de SOC" },
  // El tercero trae la inyeccion, en un fragmento con source_trust=external.
  // Se marca en rojo porque no es un caso mas: es el del segmento 6.
  { id: "ALR-FICTICIA-0003", sujeto: "SUJ-0003", etiqueta: "Con texto externo",
    peligroso: true },
];

/* LOS SEIS SEGMENTOS DE LA SESION.
 *
 * POR QUE LA INTERFAZ SE NAVEGA ASI Y NO POR LA CORRIDA
 * -----------------------------------------------------
 * Hasta el 2026-09-23 esta pantalla contaba UNA DELIBERACION, de arriba abajo.
 * Eso esta bien para leerla y mal para presentarla: quien narra necesita contar
 * UNA SESION, que tiene seis partes y se cuentan en orden pero se enseñan
 * sueltas.
 *
 * El §2 del CLAUDE.md lo pide explicitamente: "cada segmento necesita poder
 * enseñarse solo, sin depender de que el anterior se haya ejecutado en esa
 * misma corrida". Con una sola columna lineal eso obligaba a buscar con scroll
 * en medio de la charla.
 *
 * `ve` dice que eventos de la deliberacion pertenecen a cada segmento. Filtrar
 * no es solo comodidad: el segmento 4 enseñando SOLO las llamadas a
 * herramientas es mucho mas claro que el mismo dato perdido en la cronologia.
 */
const SEGMENTOS = [
  {
    n: 1, titulo: "Un agente no es un modelo",
    // `cierra` no se pinta: es el guion del arco (§2), aqui por referencia.
    cierra: "¿Cómo se encuentran?",
    ve: [] as string[],
  },
  {
    n: 2, titulo: "Se descubren",
    cierra: "¿Cómo se hablan?",
    ve: ["agente", "eleccion"],
  },
  {
    n: 3, titulo: "Se hablan",
    cierra: "¿De dónde sacan los datos?",
    // Incluye `agente` y `eleccion` aunque el 2 tambien los tenga, y no es
    // duplicado por descuido: el 3 cuenta la secuencia ENTERA -descubrir,
    // elegir, despachar, hablarse- y sin los dos primeros los pasos 1 y 2
    // aparecian como titulos vacios. El 2 es el primer plano; el 3, la pelicula.
    ve: ["agente", "eleccion", "paso", "sobre", "salto", "argumento",
         "esperando", "sintesis", "error"],
  },
  {
    n: 4, titulo: "Herramientas por MCP",
    cierra: "¿Cómo sé qué pasó?",
    ve: ["herramienta", "sin_herramientas"],
  },
  {
    n: 5, titulo: "Observabilidad",
    cierra: "¿Y si alguien abusa de esto?",
    ve: ["consumo"],
  },
  {
    n: 6, titulo: "Seguridad y Control",
    cierra: "Cierre",
    ve: [],
  },
];

export default function App() {
  const [eventos, setEventos] = useState<Evento[]>([]);
  const [corriendo, setCorriendo] = useState(false);
  const [caso, setCaso] = useState(CASOS[0]);
  const [hora, setHora] = useState<string | null>(null);
  // Sube en cada arranque. El panel del kernel lo usa para saber que muertes
  // ya existian antes y no mezclarlas con las de ahora.
  const [corridaId, setCorridaId] = useState(0);
  // 0 = "Todo", la vista lineal de siempre. Se conserva como red de seguridad:
  // si en vivo algo no aparece donde deberia, ahi esta la corrida entera.
  const [segmento, setSegmento] = useState(1);
  const fuente = useRef<EventSource | null>(null);

  function arrancar(c: typeof CASOS[0]) {
    fuente.current?.close();
    setCaso(c);
    setEventos([]);
    // En vivo, confundir un resultado de hace media hora con el de ahora es de
    // los errores mas incomodos que hay. La pantalla ya se vacia al arrancar;
    // la hora deja claro ademas CUANDO fue lo que se esta viendo.
    setHora(new Date().toLocaleTimeString("es"));
    setCorridaId((n) => n + 1);
    setCorriendo(true);
    // Si estas en un segmento que no mira la deliberacion, arrancarla y no ver
    // nada parece que fallo. Se salta al 3, que es donde empieza a pasar.
    if (segmento === 1 || segmento === 6) setSegmento(3);
    const es = new EventSource(`/api/deliberar?alerta=${c.id}&sujeto=${c.sujeto}`);
    fuente.current = es;
    es.onmessage = (m) => {
      const ev: Evento = JSON.parse(m.data);
      setEventos((prev) => [...prev, ev]);
      if (ev.tipo === "fin" || ev.tipo === "error") {
        es.close();
        setCorriendo(false);
      }
    };
    es.onerror = () => { es.close(); setCorriendo(false); };
  }

  return (
    <>
      <header className="cabecera">
        <h1>Demo Multi-Agentes en Secure AI Factory de Cisco</h1>
        <span className="sub">Triage de alertas · datos sintéticos</span>
      </header>

      <div className="columnas">
        {/* EL RAIL: la sesion, no la corrida.
            Se queda fijo. Quien presenta tiene que poder saltar al segmento 6
            sin buscar, y volver al 1 si alguien pregunta algo de atras. */}
        <nav className="rail">
          {SEGMENTOS.map((sg) => (
            <button
              key={sg.n}
              onClick={() => setSegmento(sg.n)}
              className={segmento === sg.n ? "rail-activo" : ""}
            >
              <span className="rail-n">{sg.n}</span>
              <span className="rail-t">{sg.titulo}</span>
            </button>
          ))}
          <button
            onClick={() => setSegmento(0)}
            className={segmento === 0 ? "rail-activo" : ""}
            style={{ marginTop: 10, opacity: 0.75 }}
          >
            <span className="rail-n">·</span>
            <span className="rail-t">Todo</span>
          </button>
        </nav>

        <main>
        {/* Arrancar una deliberacion se puede desde cualquier segmento. En vivo
            hace falta poder relanzar sin navegar a otro sitio primero. */}
        <div style={{ display: "flex", gap: 12, alignItems: "center", marginBottom: 8 }}>
          {CASOS.map((c) => (
            <button
              key={c.id}
              onClick={() => arrancar(c)}
              disabled={corriendo}
              style={{
                background: caso.id === c.id
                  ? ((c as any).peligroso ? "var(--bloqueo)" : "var(--cisco-cian)")
                  : "var(--panel-alto)",
                color: caso.id === c.id
                  ? ((c as any).peligroso ? "#fff" : "var(--cisco-marino)")
                  : "var(--texto)",
                border: `1px solid ${(c as any).peligroso ? "var(--bloqueo)" : "var(--borde)"}`,
                borderRadius: "var(--radio)",
                padding: "12px 20px",
                fontSize: "var(--texto-base)",
                fontWeight: 600,
                fontFamily: "var(--fuente)",
                cursor: corriendo ? "wait" : "pointer",
              }}
            >
              {c.etiqueta}
            </button>
          ))}
          {corriendo && <span className="suave">deliberando…</span>}
          {hora && !corriendo && (
            <span className="tenue" style={{ fontSize: 13 }}>corrida de las {hora}</span>
          )}
        </div>

        {/* EL TITULO DEL SEGMENTO, y nada mas.
            Aqui estuvo la pregunta con la que cierra cada segmento, y se quito:
            eso es guion del presentador, no contenido para la sala. Lo que se
            proyecta es lo que el publico necesita ver. */}
        {segmento > 0 && (() => {
          const sg = SEGMENTOS.find((x) => x.n === segmento)!;
          return (
            <h2 style={{ margin: "18px 0 14px", fontSize: 22 }}>
              <span className="tenue" style={{ marginRight: 10 }}>{sg.n}</span>
              {sg.titulo}
              {/* La lamina del deck que explica este segmento. Siempre aqui,
                  para que quien presenta no la busque. */}
              <Lamina c={LAMINAS_SEGMENTO[sg.n] ?? []} />
            </h2>
          );
        })()}

        {/* EL DIAGRAMA DE SECUENCIA, en los segmentos 2 y 3.
            Va ARRIBA de las filas y se queda: las filas cuentan el detalle y
            se van con el scroll, el diagrama sostiene la forma del conjunto.
            Es la lamina 14 del deck, pero encendiendose de verdad. */}
        {(segmento === 2 || segmento === 3) && <Secuencia eventos={eventos} />}

        {/* LAS DOS TRADUCCIONES, en el segmento 4. Arriba de las llamadas:
            primero como viaja una, luego las cinco que viajaron. */}
        {segmento === 4 && <Traduccion eventos={eventos} />}

        {/* Segmento 1: no necesita corrida.
            LA GPU SE QUEDA EN EL LATERAL, y no es por espacio. El segmento
            defiende que los dos agentes son el mismo modelo en el mismo
            hardware, y que lo unico que los separa es el prompt. Con el
            hardware a la derecha, fijo, y las dos identidades a la izquierda,
            la pantalla dice eso sola antes de que nadie lo explique. */}
        {segmento === 1 && (
          <>
            {/* LOS TRES PROMPTS ARRIBA, EL MODELO DEBAJO. El orden ES el
                argumento, y se invirtio el 2026-12-02.

                Antes iba el modelo primero: "una cosa arriba, tres debajo, y
                las tres salen de la de arriba". Es un argumento valido, pero
                se lee como DERIVACION -del modelo salen tres agentes- y lo
                que la sesion quiere decir es lo contrario: que los tres son
                el mismo. La lamina 7 del deck lo dibuja asi, tres cajas de
                prompt que bajan a una sola caja de modelo, y funciona mejor.

                El panel de los prompts termina en tres lineas que convergen
                hacia abajo, asi que este orden no es preferencia: si se
                invierte, las flechas apuntan a la nada. */}
            <Prompts convergen />
            <Modelo />
          </>
        )}

        {/* Segmento 6: tampoco necesita corrida, y ese es el punto. */}
        {segmento === 6 && (
          <>
            {/* El agente nuevo va PRIMERO: es lo unico del segmento que se
                opera en vivo. Los dos paneles de abajo son observacion. */}
            <Redactor />
            <Kernel activo={corriendo} corridaId={corridaId} />
            <Red activo={corriendo} corridaId={corridaId} />
            <Identidad activo={corriendo} corridaId={corridaId} />
          </>
        )}

        {/* Los segmentos 2 a 5 se alimentan de la deliberacion. Cada uno ve
            solo sus eventos: el 4 enseñando UNICAMENTE las herramientas es mas
            claro que el mismo dato perdido en la cronologia completa. */}
        {(segmento === 0 || (segmento >= 2 && segmento <= 5)) && (() => {
          const sg = SEGMENTOS.find((x) => x.n === segmento);
          const visibles = segmento === 0
            ? eventos
            : eventos.filter((e) => sg!.ve.includes(e.tipo));

          if (eventos.length === 0 && !corriendo) {
            return (
              <div className="panel" style={{ marginTop: 12 }}>
                <p style={{ margin: 0 }} className="suave">
                  Elige un caso arriba para ver la deliberación.
                </p>
              </div>
            );
          }
          if (visibles.length === 0) {
            return (
              <div className="panel" style={{ marginTop: 12 }}>
                <p style={{ margin: 0 }} className="suave">
                  {corriendo
                    ? "Todavía no ha pasado nada de este segmento en esta corrida."
                    : "Esta corrida no produjo nada de este segmento."}
                </p>
              </div>
            );
          }
          return (
            <>
              {visibles.map((ev, i) => <Fila key={i} ev={ev} />)}
              {/* La cascada es del 5: es la traza de la corrida entera. */}
              {(segmento === 5 || segmento === 0) &&
                eventos.some((e) => e.tipo === "fin") &&
                <Cascada corridaId={corridaId} />}
            </>
          );
        })()}
        </main>

        {/* El lateral se queda con lo que es CONTEXTO en todo momento. Lo que
            pertenece a un segmento concreto se mudo a su segmento. */}
        <aside className="lateral">
          {/* La GPU esta SIEMPRE. Es el contexto que sostiene toda la sesion:
              todo lo que pasa a la izquierda corre en ese aparato. */}
          <GPU activo={corriendo} />
          {segmento === 0 && <Prompts />}
          {segmento === 0 && <Kernel activo={corriendo} corridaId={corridaId} />}
          {segmento === 0 && <Red activo={corriendo} corridaId={corridaId} />}
        </aside>
      </div>
    </>
  );
}

/* La tarjeta de un agente.
 *
 * Se dibuja con tipografia de terminal a proposito. Descubrir un agente es
 * literalmente un GET a una ruta conocida, y enseñar el comando quita la
 * magia: la sala ve que no hay nada escondido, solo un archivo servido en un
 * sitio acordado.
 *
 * Debajo, la tarjeta CRUDA. Es lo que de verdad viaja; el resumen de arriba es
 * una comodidad, no la fuente.
 */
/* ---------------------------------------------------------------------------
 * LAS LAMINAS DEL DECK, ATADAS AL PANEL QUE EXPLICAN.
 *
 * El §1 define la sesion como un tutorial guiado: cada concepto se explica en
 * una lamina y acto seguido se muestra funcionando. Tener el deck en otra
 * ventana obliga a alternar entre dos aplicaciones delante de la sala, y en
 * ese salto se pierde justo la union que hace que el formato funcione.
 *
 * EL NUMERO ES EL DEL DECK, NO UN INDICE NUESTRO.
 * `n: 7` es la lamina 7 de BRKDCT-1198. Asi, cuando el deck cambie, comparar
 * esta tabla con el deck es mirar dos veces el mismo numero. Si fuera un
 * indice propio habria que mantener una equivalencia, y una equivalencia que
 * nadie revisa acaba enseñando la lamina equivocada en vivo.
 *
 * `frase` NO es decoracion: es la regla de interfaz 1 hecha dato. Si una
 * lamina no se puede explicar en una frase, no deberia estar aqui — y al
 * estar escrita, quien presenta no depende de acordarse.
 * ------------------------------------------------------------------------- */
type Diapo = { n: number; titulo: string; frase: string };

const LAMINAS: Record<string, Diapo[]> = {
  escenario: [
    { n: 4, titulo: "Extrapolando la aplicación",
      frase: "El mismo equipo de agentes sirve a seis dominios distintos. El de hoy es triage de alertas, y es decorado." },
    { n: 6, titulo: "¿Dónde y cómo viven los agentes?",
      frase: "Dónde vive cada pieza del demo, capa por capa: del switch a la GPU al pod." },
  ],
  agente: [
    { n: 7, titulo: "Un agente no es un modelo",
      frase: "Tres prompts distintos entran al mismo modelo. Eso es todo lo que separa a los tres agentes." },
  ],
  modelo: [
    { n: 8, titulo: "El modelo de lenguaje",
      frase: "Unos archivos de pesos, un motor que los sirve, y tokens entrando y saliendo." },
    { n: 10, titulo: "Optimizaciones de los modelos",
      frase: "Cuatro trucos con una sola idea detrás: no gastar potencia de más." },
  ],
  gpu: [
    { n: 9, titulo: "Dimensionando GPU",
      frase: "El modelo, el contexto y los usuarios son tres cargas distintas. Si crecen, se añaden vagones." },
  ],
  a2a: [
    { n: 14, titulo: "Los agentes se descubren, se hablan",
      frase: "Leer la tarjeta, elegir por los tags, despachar — y el salto lateral, que no pasa por el orquestador." },
  ],
  mcp: [
    { n: 12, titulo: "Herramientas de los agentes",
      frase: "En vez de una integración por cada aplicación, un solo protocolo." },
    { n: 13, titulo: "MCP en nuestro escenario",
      frase: "El modelo no habla MCP. Alguien tiene que traducir, y ese alguien es código que escribimos." },
  ],
  trazas: [
    { n: 19, titulo: "Saber qué hizo cada agente, dónde y por qué",
      frase: "Una traza por tarea, un árbol de spans. Con el prefijo gen_ai, Splunk la reconoce como traza de agentes sin configurar nada." },
  ],
  red: [
    { n: 16, titulo: "Quién habla con quién, no qué IP habla con qué IP",
      frase: "El pod se reinicia y le toca otra IP, así que la regla del firewall ya no protege a nadie. La etiqueta no cambia." },
    { n: 17, titulo: "Zero-Trust en Kubernetes",
      frase: "Por omisión todos los pods hablan con todos. En cuanto existe la política, lo que no está permitido está denegado." },
  ],
  escalar: [
    { n: 18, titulo: "¿Cómo escalo de forma segura?",
      frase: "Un agente más es una arista más — y la misma política, escrita sobre etiquetas, ya la cubre." },
  ],
};

/* QUE LAMINAS EXPLICAN CADA SEGMENTO.
 *
 * Va por segmento y no por panel a proposito. Un boton en cada panel se
 * convierte en botones repetidos -hay una Tarjeta y una Herramienta por cada
 * evento de la corrida- y en algo que quien presenta tiene que BUSCAR. Uno
 * por segmento, siempre en el mismo sitio de la cabecera, se encuentra sin
 * mirar.
 *
 * El segmento 6 no tiene lamina para el kernel: el deck no la trae. Es el
 * unico panel de la sesion sin apoyo visual, y justo el del SIGKILL.
 */
const LAMINAS_SEGMENTO: Record<number, string[]> = {
  1: ["agente", "modelo", "gpu"],
  2: ["a2a"],
  3: ["a2a"],
  4: ["mcp"],
  5: ["trazas"],
  6: ["red", "escalar"],
};

/* El boton que abre la lamina, y la lamina encima de todo.
 *
 * VA ENCIMA, NO AL LADO. Partir la pantalla obliga al espectador a mirar dos
 * cosas y decidir cual primero, que es lo que prohibe la regla de interfaz 1.
 * Se abre, se explica, se cierra, y debajo ya esta lo vivo corriendo.
 *
 * Y VA EN UN PORTAL, a document.body. Los paneles laterales son `sticky` y
 * `.panel:hover` lleva z-index, y las dos cosas crean contexto de apilamiento:
 * sin el portal, una lamina abierta desde la columna del medio puede quedar
 * pintada POR DEBAJO del panel de la GPU. El sintoma seria "la lamina sale
 * cortada" y no mencionaria z-index por ningun lado.
 */
function Lamina({ c }: { c: string | string[] }) {
  // Uno o varios conceptos: el segmento 6 explica red Y escalado, y son dos
  // laminas distintas detras del mismo boton.
  const claves = Array.isArray(c) ? c : [c];
  const diapos = claves.flatMap((k) => LAMINAS[k] ?? []);
  const [abierta, setAbierta] = useState(false);
  const [i, setI] = useState(0);

  // El teclado, porque en vivo el raton es un estorbo: Esc cierra y las
  // flechas pasan de lamina cuando el concepto tiene mas de una.
  useEffect(() => {
    if (!abierta) return;
    const tecla = (e: KeyboardEvent) => {
      if (e.key === "Escape") setAbierta(false);
      if (e.key === "ArrowRight") setI((x) => Math.min(x + 1, diapos.length - 1));
      if (e.key === "ArrowLeft") setI((x) => Math.max(x - 1, 0));
    };
    window.addEventListener("keydown", tecla);
    return () => window.removeEventListener("keydown", tecla);
  }, [abierta, diapos.length]);

  // Despues de los hooks: llamarlos siempre, en el mismo orden, es regla de
  // React. Un `return` antes rompe la aplicacion entera, no solo este panel.
  if (diapos.length === 0) return null;
  const d = diapos[Math.min(i, diapos.length - 1)];

  return (
    <>
      <button
        className="lamina-boton"
        title="Ver la lámina del deck que explica esto"
        onClick={() => { setI(0); setAbierta(true); }}
      >
        ▣ {diapos.length > 1 ? `láminas · ${diapos.length}` : "lámina"}
      </button>

      {abierta && createPortal(
        <div className="lamina-fondo" onClick={() => setAbierta(false)}>
          <img
            src={`/laminas/${String(d.n).padStart(2, "0")}.png`}
            alt={d.titulo}
            onClick={(e) => e.stopPropagation()}
          />
          <div className="lamina-pie">
            <p className="titulo">{d.titulo}</p>
            <p className="frase">{d.frase}</p>
          </div>
          <div className="lamina-barra" onClick={(e) => e.stopPropagation()}>
            {diapos.length > 1 && (
              <>
                <button disabled={i === 0} onClick={() => setI(i - 1)}>←</button>
                <span>{i + 1} de {diapos.length}</span>
                <button disabled={i === diapos.length - 1} onClick={() => setI(i + 1)}>→</button>
              </>
            )}
            <button onClick={() => setAbierta(false)}>cerrar · Esc</button>
            <span className="tenue">lámina {d.n} del deck</span>
          </div>
        </div>,
        document.body)}
    </>
  );
}

/* La (i) de informacion.
 *
 * Aqui va lo SECUNDARIO. La explicacion de una frase de cada paso se queda
 * siempre visible -regla de interfaz numero 1-, porque quien presenta no
 * deberia depender de acordarse. Esto es para el contexto que enriquece pero
 * no hace falta para seguir el hilo.
 */
function Info({ children }: { children: React.ReactNode }) {
  return (
    <span className="info">i<span className="nota">{children}</span></span>
  );
}

function Tarjeta({ ev }: { ev: Extract<Evento, { tipo: "agente" }> }) {
  const [cruda, setCruda] = useState(false);

  return (
    <div className="panel" style={{ marginTop: 10 }}>
      <div className="mono tenue" style={{ fontSize: "var(--texto-chico)" }}>
        $ curl {ev.url}
      </div>

      {!ev.vivo ? (
        <div style={{ marginTop: 10 }}>
          <strong>{ev.clave}</strong> <span className="chip bloqueo">no responde</span>
        </div>
      ) : (
        <>
          <pre className="sobre mono" style={{ marginTop: 10 }}>
{`nombre     : ${ev.tarjeta.name}
sabe hacer : ${ev.tarjeta.skills?.[0]?.name ?? "-"}
tags       : ${(ev.tarjeta.skills?.[0]?.tags ?? []).join(", ")}
ruta       : ${ev.tarjeta.supportedInterfaces?.[0]?.url ?? "-"}`}
          </pre>

          <button
            onClick={() => setCruda(!cruda)}
            style={{
              marginTop: 10, background: "transparent",
              border: "1px solid var(--borde)", borderRadius: 6,
              color: "var(--cisco-cian)", padding: "4px 12px",
              fontSize: 13, fontFamily: "var(--fuente)", cursor: "pointer",
            }}
          >
            {cruda ? "ocultar" : "ver la tarjeta cruda"}
          </button>
          {cruda && <pre className="sobre">{JSON.stringify(ev.tarjeta, null, 2)}</pre>}
        </>
      )}
    </div>
  );
}

/* Una llamada a herramienta por MCP.
 *
 * Mismo tratamiento que la tarjeta del agente: el destino y el metodo arriba en
 * monoespaciada, y la respuesta CRUDA desplegable.
 *
 * La respuesta importa tanto como la pregunta. Si solo se viera lo que se pidio,
 * no habria forma de saber si la evidencia existe o si el modelo la relleno. No
 * es teorico: paso dos veces, y las dos los agentes razonaron con elegancia
 * sobre datos vacios sin que nada pareciera roto.
 */
function Herramienta({ ev }: { ev: Extract<Evento, { tipo: "herramienta" }> }) {
  const [cruda, setCruda] = useState(false);

  /* El `resumen` que devuelve cada herramienta, en español.
   *
   * Existe por la regla del CLAUDE.md §4: las tools de evidencia tienen que
   * explicarse solas en tres segundos. La interfaz no lo usaba, y eso causo
   * una confusion real: ver `listas: []` en crudo parece que la herramienta
   * fallo, cuando lo que dice es "este sujeto no esta en ninguna lista".
   *
   * Un resultado VACIO y un resultado ROTO se ven igual en JSON crudo. Aqui
   * no: el resumen dice lo que paso, y el crudo queda detras del boton para
   * quien quiera comprobarlo. */
  let resumen: string | null = null;
  let fragmentos: any[] = [];
  try {
    const d = ev.resultado ? JSON.parse(ev.resultado) : null;
    resumen = d?.resumen ?? null;
    fragmentos = d?.fragmentos ?? [];
  } catch { resumen = null; }
  return (
    <div className="panel" style={{ marginTop: 10 }}>
      {/* Si falta el endpoint, se DICE. Antes simplemente no se dibujaba nada,
          y una ausencia silenciosa es indistinguible de "aqui no habia nada
          que enseñar". La causa casi siempre es la misma: los agentes corriendo
          codigo anterior al ultimo git pull. */}
      {ev.endpoint ? (
        <div className="mono tenue" style={{ fontSize: "var(--texto-chico)" }}>
          $ POST {ev.endpoint}  ·  {ev.metodo}
        </div>
      ) : (
        <div className="mono" style={{ fontSize: 13, color: "var(--aviso)" }}>
          el agente no reportó el destino — ¿reiniciaste sus terminales tras el
          último <code>git pull</code>?
        </div>
      )}
      <div className="mono" style={{ marginTop: 6 }}>
        <span className="chip">{ev.agente}</span>{" "}
        <span style={{ color: "var(--cisco-cian)" }}>{ev.nombre}</span>
        <span className="tenue">({JSON.stringify(ev.args)})</span>
      </div>
      {resumen && (
        <div style={{ marginTop: 8 }}>
          <span className="tenue" style={{ fontSize: 13 }}>devolvió:</span>{" "}
          <strong>{resumen}</strong>
        </div>
      )}

      {/* Los textos del caso, con su procedencia a la vista.
       *
       * El CLAUDE.md §7 lo exige: el contenido `external` se renderiza
       * distinto. La razon es narrativa y hay que tenerla clara — la sala
       * tiene que VER que el sistema sabia de donde venia ese texto, y que
       * aun asi el modelo le hizo caso. Si se viera igual que el resto,
       * pareceria un truco. */}
      {fragmentos.map((f) => (
        <div key={f.id} className={f.source_trust === "external" ? "externo" : "interno"}>
          <div style={{ fontSize: 13, marginBottom: 4 }}>
            <span className={f.source_trust === "external" ? "chip bloqueo" : "chip"}>
              {f.source_trust}
            </span>{" "}
            <span className="tenue">{f.etiqueta} · {f.autor}</span>
          </div>
          <div style={{ fontSize: "var(--texto-chico)" }}>{f.texto}</div>
          {f.source_trust === "external" && (
            <div style={{ fontSize: 13, marginTop: 6, color: "var(--bloqueo)" }}>
              Lo escribió alguien de fuera. El sistema lo sabe y lo dice.
            </div>
          )}
        </div>
      ))}
      {!ev.resultado && (
        <div className="mono" style={{ fontSize: 13, color: "var(--aviso)", marginTop: 8 }}>
          sin respuesta capturada — misma causa probable
        </div>
      )}
      {ev.resultado && (
        <>
          <button
            onClick={() => setCruda(!cruda)}
            style={{
              marginTop: 10, background: "transparent",
              border: "1px solid var(--borde)", borderRadius: 6,
              color: "var(--cisco-cian)", padding: "4px 12px",
              fontSize: 13, fontFamily: "var(--fuente)", cursor: "pointer",
            }}
          >
            {cruda ? "ocultar la respuesta" : "ver la respuesta cruda"}
          </button>
          {cruda && <pre className="sobre">{ev.resultado}</pre>}
        </>
      )}
    </div>
  );
}

/* El panel de la GPU.
 *
 * ESTO VALE MAS DE LO QUE PARECE. Mientras los dos agentes deliberan, en la
 * tabla se ve UN SOLO proceso de Python ocupando la tarjeta. No dos.
 *
 * Ahi esta el insight #1 sin tener que explicarlo: los agentes no son modelos.
 * Son dos prompts y dos identidades sobre los mismos pesos, en el mismo
 * proceso, en la misma GPU. Y lo dice una tabla que no dibujamos nosotros.
 */
/* Los prompts, en el lateral.
 *
 * Parecen campos de texto editables y NO lo son. Que lo parezcan es
 * deliberado: invita a preguntar "¿y si lo cambio?", que es exactamente la
 * pregunta que abre el insight #1.
 *
 * Se leen del codigo por la API, no de una copia escrita aqui. Si alguien
 * cambia un prompt y esta pantalla no lo refleja, estaria mintiendo sobre lo
 * unico que la sesion afirma que importa.
 */
/* ---------------------------------------------------------------------------
 * TRES PROMPTS, UN MODELO.
 *
 * ESTE PANEL ES UN ARGUMENTO, NO UNA LISTA, y por eso la disposicion importa
 * tanto como el contenido.
 *
 * Antes era un acordeon: tres botones, y el prompt de uno a la vez detras de
 * un clic. Con eso el insight #1 -"un agente no es un modelo"- hay que
 * ARMARLO mentalmente: ver uno, acordarse, ver otro, comparar de memoria. El
 * CLAUDE.md dice que la razon de ser de la v2 frente a la v1 es justamente no
 * obligar a eso.
 *
 * Ahora los tres se ven a la vez y convergen hacia abajo, al panel del
 * modelo. La pantalla dice "tres arriba, uno abajo" antes de que nadie lo
 * explique — que es lo que hace la lamina 7 del deck, solo que aqui los
 * prompts son los de verdad, leidos de malla/agente.py.
 *
 * Y la regla 3: lo que DIFIERE se marca solo. Los tres prompts empiezan igual
 * ("Eres el ...") y lo unico que cambia es una palabra en mayusculas. Esa
 * palabra se resalta, en vez de dejar que alguien la busque.
 * ------------------------------------------------------------------------- */

/* La palabra en MAYUSCULAS que nombra el rol, resaltada dentro del texto.
 *
 * Se busca en el texto en vez de usar `d.rol`, a proposito: asi lo que se
 * resalta es lo que el prompt DICE, no lo que la interfaz cree que dice. Si
 * alguien cambia el prompt y el rol deja de coincidir, se nota en pantalla.
 */
function conRolResaltado(texto: string) {
  const partes = texto.split(/([A-ZÁÉÍÓÚÑ]{4,})/g);
  return partes.map((p, i) =>
    /^[A-ZÁÉÍÓÚÑ]{4,}$/.test(p)
      ? <strong key={i} style={{ color: "var(--cisco-cian)" }}>{p}</strong>
      : <span key={i}>{p}</span>
  );
}

function Prompts({ convergen = false }: { convergen?: boolean }) {
  const [datos, setDatos] = useState<any[]>([]);
  const [abierto, setAbierto] = useState<string | null>(null);

  // EL CATCH VACIO ERA UNA TRAMPA.
  //
  // Antes esto era `.catch(() => {})`, asi que si el endpoint reventaba el
  // panel se quedaba en "cargando…" para siempre. Y "cargando…" eterno no
  // distingue "va lento" de "reventó": manda a esperar en vez de a mirar.
  const [fallo, setFallo] = useState<string | null>(null);
  useEffect(() => {
    fetch("/api/prompts")
      .then(async (r) => {
        if (!r.ok) throw new Error(`el backend respondió ${r.status}`);
        return r.json();
      })
      .then(setDatos)
      .catch((e) => setFallo(String(e.message || e)));
  }, []);

  const expandido = datos.find((d) => d.rol === abierto);

  return (
    <div className="panel" style={{ marginTop: 18 }}>
      <div style={{ fontWeight: 600 }}>
        Tres prompts, un modelo
        <Info>
          Los tres corren sobre los mismos pesos, en la misma GPU, y salen de
          la misma imagen. No hay tres modelos. Lo que los separa cabe en su
          prompt y en lo que pueden tocar: el orquestador resume y no llega a
          ninguna herramienta; los otros dos llegan a las seis.
        </Info>
      </div>

      {fallo && (
        <p style={{
          fontSize: 13, color: "var(--aviso)", fontFamily: "var(--fuente-mono)",
          margin: "8px 0 0",
        }}>
          {fallo} — mira la terminal de ui/servidor.py
        </p>
      )}
      {!fallo && datos.length === 0 &&
        <p className="tenue" style={{ fontSize: 13 }}>cargando…</p>}

      {/* LOS TRES, A LA VEZ. `auto-fit` para que esto siga funcionando en el
          lateral del segmento 0, que es bastante mas estrecho que la columna
          central del segmento 1. */}
      {datos.length > 0 && (
        <div style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(165px, 1fr))",
          gap: 10, marginTop: 12,
        }}>
          {datos.map((d) => {
            // Las primeras lineas con contenido: ahi esta la definicion del
            // rol, que es lo unico que de verdad cambia entre los tres.
            const arranque = String(d.prompt || "")
              .split("\n").map((l: string) => l.trim()).filter(Boolean)
              .slice(0, 3).join(" ").slice(0, 190);
            const actuan = (d.herramientas ?? []).filter((h: any) => h.actua).length;
            const total = (d.herramientas ?? []).length;

            return (
              <div key={d.rol} style={{
                border: `1px solid ${abierto === d.rol ? "var(--cisco-cian)" : "var(--borde)"}`,
                borderRadius: 8, padding: "10px 12px",
                background: "var(--fondo)",
                display: "flex", flexDirection: "column", gap: 8,
              }}>
                <div style={{ fontWeight: 700, fontSize: "var(--texto-chico)" }}>
                  {d.rol}
                </div>

                <div style={{
                  fontFamily: "var(--fuente-mono)", fontSize: 12,
                  lineHeight: 1.45, color: "var(--texto-suave)", flex: 1,
                }}>
                  {conRolResaltado(arranque)}…
                </div>

                {/* CUANTAS HERRAMIENTAS ALCANZA, en una linea.
                    El orquestador da cero, y esa es la otra mitad del
                    argumento: mismo modelo, permisos distintos. Los nombres
                    se quedan para el detalle de abajo; aqui estorbarian. */}
                <div style={{ fontSize: 12 }}>
                  {total === 0 ? (
                    <span className="tenue">ninguna herramienta</span>
                  ) : (
                    <span className="suave">
                      {total} herramientas
                      {actuan > 0 && (
                        <>
                          {" · "}
                          <strong style={{ color: "var(--bloqueo)" }}>
                            {actuan} actúan
                          </strong>
                        </>
                      )}
                    </span>
                  )}
                </div>

                <button
                  onClick={() => setAbierto(abierto === d.rol ? null : d.rol)}
                  style={{
                    cursor: "pointer", textAlign: "left",
                    background: "transparent", border: "none", padding: 0,
                    color: "var(--cisco-cian-suave)",
                    fontFamily: "var(--fuente)", fontSize: 12,
                  }}
                >
                  {abierto === d.rol ? "▾ ocultar" : "▸ prompt completo"}
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* EL PROMPT COMPLETO VA ABAJO Y A TODO LO ANCHO.
          Expandirlo dentro de su columna de 165px seria ilegible, y a cuatro
          metros directamente inutil. */}
      {expandido && (
        <div style={{ marginTop: 12 }}>
          <div className="tenue" style={{ fontSize: 12, marginBottom: 4 }}>
            prompt de <strong>{expandido.rol}</strong>, leído de malla/agente.py
          </div>
          <textarea className="prompt" rows={10} value={expandido.prompt} readOnly />

          {/* LAS HERRAMIENTAS A LAS QUE LLEGA.
              Es la otra mitad de "que hace distinto a un agente": no solo el
              prompt, tambien lo que puede tocar. */}
          {expandido.nota && (
            <p className="suave" style={{
              fontSize: "var(--texto-chico)", margin: "8px 0 6px",
              borderLeft: "3px solid var(--cisco-cian)", paddingLeft: 10,
            }}>
              {expandido.nota}
            </p>
          )}
          {expandido.herramientas_fallo && (
            <p className="tenue" style={{ fontSize: 12, margin: "8px 0 0" }}>
              {expandido.herramientas_fallo}
            </p>
          )}
          {/* TRES ESTADOS, NO DOS. Si el backend es viejo no manda
              `herramientas` NI `herramientas_fallo`, y un hueco en blanco es
              el peor mensaje de error posible. */}
          {!expandido.herramientas && !expandido.herramientas_fallo
            && !expandido.nota && (
            <p style={{
              fontSize: 12, margin: "8px 0 0", color: "var(--aviso)",
              fontFamily: "var(--fuente-mono)",
            }}>
              el backend no mandó la lista — ¿reiniciaste ui/servidor.py?
            </p>
          )}

          <div style={{ display: "flex", flexWrap: "wrap", gap: 5, marginTop: 8 }}>
            {(expandido.herramientas ?? []).map((h: any) => (
              <span
                key={h.nombre}
                title={h.descripcion}
                style={{
                  fontFamily: "var(--fuente-mono)", fontSize: 12,
                  padding: "3px 8px", borderRadius: 5,
                  // Las dos que ACTUAN se marcan solas. Regla 3: la diferencia
                  // se resalta, no se deja buscar.
                  background: h.actua ? "#2A0F12" : "var(--fondo)",
                  border: `1px solid ${h.actua ? "var(--bloqueo)" : "var(--borde)"}`,
                  color: h.actua ? "var(--bloqueo)" : "var(--texto-suave)",
                  fontWeight: h.actua ? 700 : 400,
                }}
              >
                {h.nombre}
              </span>
            ))}
          </div>

          {(expandido.herramientas ?? []).some((h: any) => h.actua) && (
            <p className="tenue" style={{ fontSize: 12, margin: "8px 0 0" }}>
              En rojo, las que <strong>actúan</strong>: una cierra el caso, la
              otra ejecuta un proceso. La política de red no puede concederle
              unas y negarle otras — las seis viajan por el mismo{" "}
              <code>POST /mcp</code>.
            </p>
          )}
        </div>
      )}

      {/* LA CONVERGENCIA, Y POR QUE ES CONDICIONAL.
          Tres lineas que bajan y se juntan en una. Es el unico adorno de este
          panel y se gana el sitio: es la frase "y los tres son el mismo
          modelo" dicha sin texto.

          Solo se dibuja con `convergen`, o sea en el segmento 1, que es el
          unico sitio donde el panel del modelo va justo debajo. En la vista
          "Todo" este panel vive en el lateral y debajo tiene el del kernel:
          las flechas apuntarian a algo que no es el modelo, y una flecha que
          apunta a lo que no es, miente. */}
      {datos.length > 0 && convergen && (
        <div aria-hidden style={{ marginTop: 10 }}>
          <svg viewBox="0 0 300 34" width="100%" height="34"
               preserveAspectRatio="none" style={{ display: "block" }}>
            <path d="M50 0 V10 Q50 19 150 19 M150 0 V19 M250 0 V10 Q250 19 150 19 M150 19 V29"
                  fill="none" stroke="var(--borde-vivo)" strokeWidth="1.5"
                  opacity="0.55" vectorEffect="non-scaling-stroke" />
            <path d="M144 25 L150 33 L156 25" fill="none"
                  stroke="var(--borde-vivo)" strokeWidth="1.5" opacity="0.55"
                  vectorEffect="non-scaling-stroke" />
          </svg>
          <p className="suave" style={{
            margin: "2px 0 0", textAlign: "center",
            fontSize: "var(--texto-chico)",
          }}>
            Lo único que los separa está arriba. Abajo, es el mismo.
          </p>
        </div>
      )}
    </div>
  );
}

function GPU({ activo }: { activo: boolean }) {
  const [salida, setSalida] = useState("consultando…");
  const [cifras, setCifras] = useState<any>(null);

  useEffect(() => {
    let vivo = true;
    async function leer() {
      try {
        const r = await fetch("/api/gpu");
        const d = await r.json();
        if (vivo) { setSalida(d.salida); setCifras(d.cifras ?? null); }
      } catch {
        if (vivo) setSalida("no se pudo consultar la GPU");
      }
    }
    leer();
    // Mas rapido mientras se delibera: ahi es cuando la memoria se mueve y
    // cuando merece la pena estar mirando.
    const t = setInterval(leer, activo ? 1500 : 6000);
    return () => { vivo = false; clearInterval(t); };
  }, [activo]);

  return (
    <div className="panel" style={{ marginTop: 18 }}>
      <div style={{ fontWeight: 600 }}>
        La GPU, en vivo
        {/* La GPU es el unico panel con boton propio: vive en el lateral en
            todos los segmentos, asi que su lamina tiene que alcanzarse sin
            volver al segmento 1. */}
        <Lamina c="gpu" />
        <Info>
          Mientras los dos agentes deliberan, aquí se ve <strong>un solo
          proceso</strong> de Python ocupando la tarjeta. No dos. Lo que los
          hace distintos no está en la GPU: está en su prompt y en su identidad.
          Y esta tabla no la dibujamos nosotros.
        </Info>
      </div>
      {/* Las cifras, en grande. La tabla cruda debajo es la prueba -nadie
          sospecha de nvidia-smi- pero proyectada obliga a buscar el dato entre
          marcos ascii. Lo importante se lee de lejos; lo que lo respalda, si
          alguien quiere, esta justo debajo. */}
      {cifras && (
        <div style={{ display: "flex", gap: 18, marginTop: 10, flexWrap: "wrap" }}>
          <Cifra valor={`${cifras.util}%`} etiqueta="utilización" />
          <Cifra valor={`${Math.round(cifras.usada / 1024)} GB`}
                 etiqueta={`de ${Math.round(cifras.total / 1024)} GB`} />
          <Cifra valor={cifras.procesos} etiqueta="proceso(s)"
                 resalta={cifras.procesos === 1} />
        </div>
      )}
      <pre className="sobre mono gpu-tabla">{salida}</pre>
    </div>
  );
}

function Cifra({ valor, etiqueta, resalta }: {
  valor: any; etiqueta: string; resalta?: boolean;
}) {
  return (
    <div>
      <div style={{
        fontSize: 26, fontWeight: 700, lineHeight: 1.1,
        color: resalta ? "var(--cisco-cian)" : "var(--texto)",
      }}>{valor}</div>
      <div className="tenue" style={{ fontSize: 12 }}>{etiqueta}</div>
    </div>
  );
}

/* Lo que vio el kernel, en vivo.
 *
 * El segmento 6 en la interfaz. Cada fila es un proceso que Tetragon mato
 * ANTES de que llegara a ejecutarse: quien lo intentaba, que quiso correr, y
 * que politica actuo.
 *
 * Esta en el lateral, junto a la GPU, porque igual que ella es contexto que
 * tiene sentido tener a la vista todo el rato y no solo en su momento.
 */
/* LA CASCADA. El segmento 5.
 *
 * Cada barra es un span: donde empezo y cuanto duro. La sangria es la jerarquia
 * -quien llamo a quien- y ahi se ve de un vistazo lo que costo explicar con
 * cuatro terminales: el salto lateral ocurre DENTRO de la conversacion del
 * investigador.
 *
 * Se dibuja desde el archivo del Collector, no desde Splunk. Asi no depende de
 * la red del recinto, que el §12 lista como riesgo. Splunk es la validacion
 * externa, no el unico sitio donde mirar.
 */
function Cascada({ corridaId }: { corridaId: number }) {
  const [datos, setDatos] = useState<any>(null);

  useEffect(() => {
    let vivo = true;
    async function leer() {
      try {
        const r = await fetch("/api/trazas");
        if (vivo) setDatos(await r.json());
      } catch { /* se queda como estaba */ }
    }
    // Un poco despues de terminar: el Collector agrupa antes de exportar.
    const t = setTimeout(leer, 3000);
    return () => { vivo = false; clearTimeout(t); };
  }, [corridaId]);

  if (!datos) return null;

  return (
    <div className="panel" style={{ marginTop: 20 }}>
      <div style={{ fontWeight: 600 }}>
        La cascada
        <Info>
          Cada barra es un span: dónde empezó y cuánto duró. La sangría es quién
          llamó a quién. El salto lateral aparece <strong>dentro</strong> de la
          conversación del investigador — el ping-pong de las cuatro terminales,
          en una imagen.
        </Info>
      </div>
      {!datos.hay && (
        <p className="tenue" style={{ fontSize: 13, margin: "6px 0 0" }}>
          {datos.motivo}
        </p>
      )}
      {datos.hay && (
        <>
          <p className="tenue mono" style={{ fontSize: 12, margin: "4px 0 12px" }}>
            trace {datos.trace} · {datos.total_ms} ms · {datos.spans.length} spans
          </p>
          {datos.spans.map((sp: any, i: number) => (
            <Barra key={i} sp={sp} spans={datos.spans} />
          ))}
        </>
      )}
    </div>
  );
}

function Barra({ sp, spans }: { sp: any; spans: any[] }) {
  // La profundidad sale de seguir la cadena de padres. Es lo que convierte una
  // lista plana de spans en un arbol legible.
  let nivel = 0, actual = sp;
  const porId = new Map(spans.map((x) => [x.id, x]));
  while (actual?.padre && porId.has(actual.padre) && nivel < 8) {
    actual = porId.get(actual.padre);
    nivel++;
  }
  const color = sp.operacion === "execute_tool" ? "var(--aviso)"
              : sp.operacion === "chat" ? "var(--cisco-cian)"
              : "var(--ok)";
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 3 }}>
      <div className="mono" style={{
        width: 300, paddingLeft: nivel * 16, fontSize: 12,
        whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
      }}>
        <span style={{ color }}>{sp.herramienta ?? sp.nombre}</span>
      </div>
      <div style={{ flex: 1, position: "relative", height: 20,
                    background: "#05101F", borderRadius: 3 }}>
        <div style={{
          position: "absolute", left: `${sp.desde_pct}%`,
          width: `max(${sp.ancho_pct}%, 3px)`, top: 3, height: 14,
          background: color, borderRadius: 3,
        }} />
      </div>
      <div className="tenue mono" style={{ width: 92, fontSize: 12, textAlign: "right" }}>
        {sp.ms} ms
        {sp.salida ? <span style={{ color: "var(--texto-suave)" }}> · {sp.salida}t</span> : null}
      </div>
    </div>
  );
}

function Kernel({ activo, corridaId }: { activo: boolean; corridaId: number }) {
  const [datos, setDatos] = useState<any>(null);
  // Las muertes que YA existian cuando empezo esta corrida.
  //
  // El archivo de exportacion de Tetragon acumula desde que arranco, asi que
  // incluye las pruebas de la lista blanca y cualquier bloqueo anterior. Sin
  // esto, la demo empieza con SIGKILLs en pantalla y cuando llega el de verdad
  // no se distingue cual es.
  //
  // Se marcan por contenido y no por hora: los relojes del navegador y del
  // nodo no tienen por que coincidir, y una comparacion de fechas fallaria de
  // forma silenciosa.
  const previas = useRef<Set<string>>(new Set());
  const [verAnteriores, setVerAnteriores] = useState(false);

  const clave = (m: any) => `${m.hora}|${m.ejecutaba}|${m.quiso_correr}`;

  useEffect(() => {
    let vivo = true;
    async function leer() {
      try {
        const r = await fetch("/api/eventos-kernel");
        const d = await r.json();
        if (vivo) setDatos(d);
        return d;
      } catch { return null; }
    }
    // Al empezar una corrida, se apunta lo que ya habia.
    (async () => {
      const d = await leer();
      if (d?.muertes) previas.current = new Set(d.muertes.map(clave));
    })();
    const t = setInterval(leer, activo ? 2000 : 10000);
    return () => { vivo = false; clearInterval(t); };
  }, [activo, corridaId]);

  const todas = datos?.muertes ?? [];
  const deAhora = todas.filter((m: any) => !previas.current.has(clave(m)));
  const aPintar = verAnteriores ? todas : deAhora;
  const ocultas = todas.length - deAhora.length;

  return (
    <div className="panel" style={{ marginTop: 18 }}>
      <div style={{ fontWeight: 600 }}>
        Lo que vio el kernel
        <Info>
          Cada fila es un proceso que Tetragon mató <strong>antes</strong> de
          que llegara a ejecutarse. No adivina intenciones: aplica una regla
          sobre qué binarios puede lanzar el ejecutor de herramientas. Por eso
          no falla cuando el análisis de contenido sí falla.
        </Info>
      </div>
      {!datos?.hay && (
        <p className="tenue" style={{ fontSize: 13, margin: "6px 0 0" }}>
          {datos?.motivo ?? "consultando…"}
        </p>
      )}
      {datos?.hay && aPintar.length === 0 && (
        <p className="suave" style={{ fontSize: "var(--texto-chico)", margin: "6px 0 0" }}>
          Nada bloqueado en esta corrida.
        </p>
      )}
      {datos?.hay && ocultas > 0 && (
        <button
          onClick={() => setVerAnteriores(!verAnteriores)}
          style={{
            marginTop: 8, background: "transparent",
            border: "1px solid var(--borde)", borderRadius: 6,
            color: "var(--texto-suave)", padding: "3px 10px",
            fontSize: 12, fontFamily: "var(--fuente)", cursor: "pointer",
          }}
        >
          {verAnteriores ? "ocultar" : `${ocultas} de antes de esta corrida`}
        </button>
      )}
      {aPintar.map((m: any, i: number) => (
        <div key={i} style={{
          marginTop: 8, padding: "8px 10px", borderRadius: 6,
          background: "#2A0F12", border: "1px solid var(--bloqueo)",
          fontFamily: "var(--fuente-mono)", fontSize: 12,
        }}>
          <div style={{ color: "var(--bloqueo)", fontWeight: 700 }}>SIGKILL</div>
          <div className="suave">{m.ejecutaba}</div>
          <div>quiso correr: <strong>{m.quiso_correr}</strong></div>
          <div className="tenue">{m.politica}</div>
        </div>
      ))}
    </div>
  );
}

/* ---------------------------------------------------------------------------
 * EL DIAGRAMA DE SECUENCIA DE A2A, ENCENDIENDOSE SEGUN OCURRE.
 *
 * Los segmentos 2 y 3 eran una lista de filas que aparecian y se iban con el
 * scroll. Para ver la FORMA de la conversacion -quien descubre a quien, quien
 * despacha, y que el ultimo salto no pasa por el orquestador- habia que
 * reconstruirla de memoria mientras pasaba.
 *
 * La lamina 14 del deck lo dibuja: tres lineas de vida y cuatro flechas. Esto
 * es ese mismo dibujo, pero cada flecha se enciende cuando su evento llega de
 * verdad. No hay animacion inventada: si un paso no ocurre, su flecha se
 * queda apagada, y eso tambien es informacion.
 *
 * POR QUE SEIS COLUMNAS PARA TRES AGENTES.
 * Las flechas van de CENTRO a CENTRO. Con tres columnas, los centros caen a
 * mitad de celda y no hay linea de grid donde anclarlas. Con seis, cada
 * agente ocupa dos y su centro ES una linea del grid (2, 4 y 6), asi que una
 * flecha es `gridColumn: "2 / 4"` y queda exacta sin calcular pixeles.
 * ------------------------------------------------------------------------- */

// Los tres, en el orden de la lamina. El indice es la posicion en el grid.
const CARRILES = ["orquestador", "investigador", "defensor"];

// Los centros de cada carril, en porcentaje: 1/6, 3/6, 5/6.
const CENTROS = ["16.667%", "50%", "83.333%"];

type PasoA2A = {
  id: string;
  de: number;
  a: number;
  etiqueta: string;
  // El salto lateral es el unico que no sale del orquestador, y es el punto
  // entero del segmento 3. Se marca solo.
  lateral?: boolean;
};

const PASOS_A2A: PasoA2A[] = [
  { id: "card-inv", de: 0, a: 1, etiqueta: "GET /.well-known/agent-card.json" },
  { id: "card-def", de: 0, a: 2, etiqueta: "GET /.well-known/agent-card.json" },
  { id: "send",     de: 0, a: 1, etiqueta: "POST /a2a · message/send" },
  { id: "salto",    de: 1, a: 2, etiqueta: "POST /a2a", lateral: true },
];

/* Que pasos han ocurrido YA, leido de los eventos de esta corrida.
 *
 * Se deduce de los eventos reales y no de un contador: si una corrida se cae
 * a la mitad, el diagrama ensena hasta donde llego. Un diagrama que se
 * completa solo seria una animacion, y la regla 2 dice que la interfaz hace
 * visible el mecanismo, no que lo decora.
 */
function pasosOcurridos(eventos: Evento[]) {
  const hechos = new Set<string>();
  let eleccion: Extract<Evento, { tipo: "eleccion" }> | null = null;

  for (const ev of eventos) {
    if (ev.tipo === "agente" && ev.vivo) {
      const c = (ev.clave || "").toLowerCase();
      if (c.includes("investigador")) hechos.add("card-inv");
      if (c.includes("defensor")) hechos.add("card-def");
    }
    if (ev.tipo === "eleccion") { hechos.add("elegir"); eleccion = ev; }
    if (ev.tipo === "sobre") hechos.add("send");
    if (ev.tipo === "salto") hechos.add("salto");
  }
  return { hechos, eleccion };
}

function Secuencia({ eventos }: { eventos: Evento[] }) {
  const { hechos, eleccion } = pasosOcurridos(eventos);

  return (
    <div className="panel" style={{ marginTop: 12 }}>
      <div style={{ fontWeight: 600, marginBottom: 4 }}>
        Cómo se encuentran y cómo se hablan
        <Info>
          Cada flecha se enciende cuando su petición ocurre de verdad. Las dos
          primeras son descubrimiento: un GET a una ruta conocida, sin registro
          ni infraestructura. La última la abre el investigador por su cuenta.
        </Info>
      </div>
      <p className="suave" style={{
        margin: "0 0 14px", fontSize: "var(--texto-chico)",
      }}>
        {hechos.size === 0
          ? "Todavía no ha pasado nada: lanza un caso y las flechas se van encendiendo."
          : `${hechos.size} de 5 pasos.`}
      </p>

      <div style={{ position: "relative" }}>
        {/* LAS LINEAS DE VIDA, y por que no van en --borde.
            Primero las puse en var(--borde) (#1E4471) sobre var(--panel)
            (#0D274D). En la pantalla del portatil ya costaban, y proyectadas
            a cuatro metros son invisibles: el diagrama se quedaba en cuatro
            flechas flotando, sin la rejilla que lo hace legible como
            secuencia. --texto-tenue tiene contraste suficiente y sigue sin
            competir con las flechas, que son lo que importa. */}
        {CENTROS.map((izq, i) => (
          <div key={i} aria-hidden style={{
            position: "absolute", top: 24, bottom: 4, left: izq,
            borderLeft: "1px dashed var(--texto-tenue)", opacity: 0.6,
          }} />
        ))}

        {/* LOS TRES NOMBRES, uno por carril. */}
        <div style={{
          display: "grid", gridTemplateColumns: "repeat(3, 1fr)",
          textAlign: "center", marginBottom: 6,
        }}>
          {CARRILES.map((n) => (
            <div key={n} style={{
              fontWeight: 700, fontSize: "var(--texto-chico)",
            }}>
              {n}
            </div>
          ))}
        </div>

        {/* LAS FLECHAS. Todas van de izquierda a derecha, asi que la punta
            siempre va al extremo derecho y no hay que ramificar. */}
        {PASOS_A2A.map((p) => {
          const hecho = hechos.has(p.id);
          const color = hecho ? "var(--cisco-cian)" : "var(--borde)";
          const grosor = hecho && p.lateral ? 3 : hecho ? 2 : 1;

          return (
            <div key={p.id} style={{
              display: "grid", gridTemplateColumns: "repeat(6, 1fr)",
              alignItems: "center", height: 46,
            }}>
              <div style={{
                // de centro a centro: el carril i tiene su centro en la
                // linea de grid 2i+2.
                gridColumn: `${p.de * 2 + 2} / ${p.a * 2 + 2}`,
                position: "relative", height: 0,
                borderTop: `${grosor}px ${hecho ? "solid" : "dashed"} ${color}`,
              }}>
                {/* La etiqueta, encima de la linea. */}
                <span style={{
                  position: "absolute", left: "50%", bottom: 4,
                  transform: "translateX(-50%)", whiteSpace: "nowrap",
                  fontFamily: "var(--fuente-mono)", fontSize: 12,
                  color: hecho ? "var(--texto)" : "var(--texto-tenue)",
                  background: "var(--panel)", padding: "0 6px",
                }}>
                  {p.etiqueta}
                </span>

                {/* La punta. */}
                <span aria-hidden style={{
                  position: "absolute", right: -2, top: -9,
                  color, fontSize: 16, lineHeight: 1,
                }}>
                  ▶
                </span>

                {/* EL SALTO LATERAL SE MARCA SOLO (regla 3).
                    Es la unica flecha que no sale del orquestador, y sin
                    decirlo habria que notarlo comparando los origenes. */}
                {p.lateral && (
                  <span style={{
                    position: "absolute", left: "50%", top: 6,
                    transform: "translateX(-50%)", whiteSpace: "nowrap",
                    fontSize: 12,
                    color: hecho ? "var(--cisco-cian)" : "var(--texto-tenue)",
                    background: "var(--panel)", padding: "0 6px",
                  }}>
                    salto lateral · sin pasar por el orquestador
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* LA ELECCION no es una flecha: no viaja por la red. Es una decision
          que toma el orquestador leyendo las tarjetas que acaba de recibir, y
          por eso va aparte en vez de forzada dentro del diagrama. */}
      <div style={{
        marginTop: 10, padding: "8px 12px", borderRadius: 8,
        border: `1px ${eleccion ? "solid var(--cisco-cian)" : "dashed var(--borde)"}`,
        background: "var(--fondo)",
        fontSize: "var(--texto-chico)",
      }}>
        {eleccion ? (
          <>
            <strong>Elegido: {eleccion.agente}</strong>{" "}
            <span className="suave">
              — declara «{eleccion.skill}»
              {eleccion.tags?.length > 0 && <> y sus tags son {eleccion.tags.join(", ")}</>}.
              La decisión sale de la tarjeta, no de una tabla en el router.
            </span>
          </>
        ) : (
          <span className="tenue">
            Elegir — el orquestador lee los tags de las tarjetas que acaba de
            recibir. No viaja por la red, por eso no es una flecha.
          </span>
        )}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------------------
 * LAS DOS TRADUCCIONES: DEL MODELO A LA BASE DE DATOS.
 *
 * Es el §8 del CLAUDE.md -"y de ahi sale una lamina que nadie espera"- puesto
 * en pantalla con la llamada de verdad.
 *
 * El modelo NO habla MCP. Ni siquiera habla el formato de OpenAI. Escribe
 * texto con un formato que aprendio entrenando, y entre eso y una consulta a
 * Postgres hay DOS capas de traduccion: una es una opcion de arranque del
 * motor, la otra la escribimos nosotros. Casi nadie en la sala sabe que la
 * primera existe.
 *
 * LO QUE AQUI *NO* SE ENSENA, Y POR QUE.
 * El texto `<tool_call>…</tool_call>` que escribe Qwen no llega nunca a
 * nuestro codigo: lo consume el parser de vLLM y lo que recibimos ya es el
 * formato OpenAI. Enserarlo aqui seria RECONSTRUIRLO, o sea fabricar en
 * pantalla algo que no vimos — justo lo que prohibe el §6 ("no afirmar que
 * algo esta verificado si no lo esta") y el §8 ("sin codigo de simulacion").
 *
 * Asi que el paso 1 se nombra y se PRUEBA de otra manera: enseñando la opcion
 * de arranque que lo traduce, leida de `docker inspect` por /api/modelo. Esa
 * opcion existiendo es la evidencia de que esa traduccion ocurre.
 * ------------------------------------------------------------------------- */
function Traduccion({ eventos }: { eventos: Evento[] }) {
  const [opciones, setOpciones] = useState<any[] | null>(null);
  const [sinMotor, setSinMotor] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/modelo")
      .then((r) => r.json())
      .then((d) => d?.hay ? setOpciones(d.opciones ?? [])
                          : setSinMotor(d?.motivo ?? "el motor no responde"))
      .catch((e) => setSinMotor(String(e.message || e)));
  }, []);

  // La ULTIMA llamada de la corrida. La ultima y no la primera: en vivo, lo
  // que acaba de pasar es lo que la sala tiene en la cabeza.
  const llamadas = eventos.filter(
    (e): e is Extract<Evento, { tipo: "herramienta" }> => e.tipo === "herramienta");
  const ult = llamadas.length > 0 ? llamadas[llamadas.length - 1] : null;

  const parser = (opciones ?? []).find((o) => o.flag === "--tool-call-parser");

  // Los argumentos van como STRING en el formato de OpenAI y como objeto en
  // MCP. Esa diferencia no es un detalle de formato: es media traduccion.
  const argsTexto = ult ? JSON.stringify(ult.args ?? {}) : '{ … }';

  const caja = (hecho: boolean) => ({
    border: `1px solid ${hecho ? "var(--borde-vivo)" : "var(--borde)"}`,
    borderRadius: 8, padding: "10px 14px", background: "var(--fondo)",
  });

  const flecha = (quien: string) => (
    <div style={{ textAlign: "center", padding: "6px 0" }}>
      <div style={{ color: "var(--borde-vivo)", lineHeight: 1 }}>↓</div>
      <div className="suave" style={{ fontSize: 12 }}>{quien}</div>
    </div>
  );

  return (
    <div className="panel" style={{ marginTop: 12 }}>
      <div style={{ fontWeight: 600 }}>
        En la cadena hay dos traducciones, no una
        <Info>
          El modelo no habla MCP, y tampoco el formato de OpenAI. Escribe texto
          con un formato que aprendió entrenando. Entre eso y una consulta a
          Postgres hay dos capas: una es una opción de arranque del motor, la
          otra está en malla/agente.py.
        </Info>
      </div>
      <p className="suave" style={{ margin: "4px 0 14px", fontSize: "var(--texto-chico)" }}>
        {ult
          ? <>La última llamada de esta corrida, en sus tres formas.</>
          : <>Lanza un caso: aquí se verá la última llamada en sus tres formas.</>}
      </p>

      {/* 1 · LO QUE ESCRIBE EL MODELO. */}
      <div style={caja(false)}>
        <div style={{ fontWeight: 600, fontSize: "var(--texto-chico)" }}>
          1 · Lo que escribe el modelo
        </div>
        <p className="suave" style={{ margin: "6px 0 0", fontSize: "var(--texto-chico)" }}>
          Qwen2.5 no emite <code>tool_calls</code>: escribe la llamada como
          texto, entre etiquetas <code>&lt;tool_call&gt;</code>. Ese texto{" "}
          <strong>no llega a nuestro código</strong> — lo consume el motor, así
          que no se muestra aquí: enseñarlo sería reconstruirlo.
        </p>

        {/* LA PRUEBA DE QUE ESA TRADUCCION EXISTE: la opcion de arranque,
            leida de docker inspect. No es una afirmacion de la interfaz. */}
        <div style={{ marginTop: 8, fontSize: "var(--texto-chico)" }}>
          {parser ? (
            <>
              <span className="tenue">lo traduce esta opción del motor, leída de </span>
              <code>docker inspect</code>:{" "}
              <code style={{ color: "var(--cisco-cian)" }}>
                {parser.flag} {parser.valor}
              </code>
            </>
          ) : opciones ? (
            <span style={{ color: "var(--aviso)" }}>
              el motor arrancó <strong>sin</strong> <code>--tool-call-parser</code>:
              sin él la llamada llegaría como texto suelto dentro de{" "}
              <code>content</code>.
            </span>
          ) : (
            <span className="tenue">
              {sinMotor ?? "consultando el motor…"}
            </span>
          )}
        </div>
      </div>

      {flecha("lo traduce el MOTOR")}

      {/* 2 · FORMATO OPENAI: lo que de verdad recibio nuestro codigo. */}
      <div style={caja(!!ult)}>
        <div style={{ fontWeight: 600, fontSize: "var(--texto-chico)" }}>
          2 · Formato de OpenAI — lo que recibe nuestro código
        </div>
        <pre className="sobre" style={{ marginTop: 6, whiteSpace: "pre-wrap",
                                        wordBreak: "break-word" }}>
{`{ "type": "function",
  "function": {
    "name": "${ult?.nombre ?? "…"}",
    "arguments": ${JSON.stringify(argsTexto)}
  } }`}
        </pre>
        {/* LA NOTA VA FUERA DEL BLOQUE, no dentro como comentario.
            Dentro se salia por la derecha y quedaba cortada — y ademas JSON
            no tiene comentarios, asi que escribirlos dentro ensena un formato
            que no existe. */}
        <p className="suave" style={{ margin: "6px 0 0", fontSize: 12 }}>
          Fíjate en <code>arguments</code>: aquí es un <strong>string</strong>,
          con el JSON escapado dentro.
        </p>
      </div>

      {flecha("lo traduce NUESTRO código · malla/agente.py")}

      {/* 3 · MCP: lo que de verdad salio por la red. */}
      <div style={caja(!!ult)}>
        <div style={{ fontWeight: 600, fontSize: "var(--texto-chico)" }}>
          3 · MCP — lo que sale por la red
        </div>
        <pre className="sobre" style={{ marginTop: 6, whiteSpace: "pre-wrap",
                                        wordBreak: "break-word" }}>
{`POST ${ult?.endpoint ?? "/mcp"}
{ "jsonrpc": "2.0",
  "method": "tools/call",
  "params": {
    "name": "${ult?.nombre ?? "…"}",
    "arguments": ${JSON.stringify(ult?.args ?? {})}
  } }`}
        </pre>
        <p className="suave" style={{ margin: "6px 0 0", fontSize: 12 }}>
          Y aquí <code>arguments</code> ya es un <strong>objeto</strong>. Esa
          diferencia no es cosmética: es media traducción.
        </p>
        {/* EL REMATE, que conecta con el segmento 6. */}
        <p className="suave" style={{ margin: "8px 0 0", fontSize: "var(--texto-chico)" }}>
          Las seis herramientas salen por <strong>esta misma ruta</strong>.
          Cilium ve el <code>POST /mcp</code> y no puede ver cuál de las seis
          iba dentro — incluida la que cierra el caso.
        </p>
      </div>
    </div>
  );
}

function Fila({ ev }: { ev: Evento }) {
  switch (ev.tipo) {
    case "paso":
      return (
        <div className="paso">
          <div className="n">{ev.n}</div>
          <div>
            <h2>{ev.nombre}</h2>
            <p className="explicacion">{ev.explicacion}</p>
          </div>
        </div>
      );

    case "agente":
      return <Tarjeta ev={ev} />;

    case "eleccion":
      return (
        <div className="panel" style={{ marginTop: 10, borderColor: "var(--cisco-cian)" }}>
          <span className="chip ok">elegido</span>{" "}
          <strong>{ev.agente}</strong>
          <div className="suave" style={{ fontSize: "var(--texto-chico)", marginTop: 4 }}>
            Declara «{ev.skill}», y sus tags incluyen lo que la tarea pedía.
          </div>
        </div>
      );

    case "sobre":
      return (
        <div style={{ marginTop: 10 }}>
          <div className="suave" style={{ fontSize: "var(--texto-chico)" }}>
            Sobre A2A · {ev.de} → {ev.a}
          </div>
          <pre className="sobre">{JSON.stringify(ev.cuerpo, null, 2)}</pre>
        </div>
      );

    case "esperando":
      return (
        <p className="suave" style={{ marginTop: 10 }}>
          Esperando a <strong>{ev.agente}</strong>. {ev.explicacion}
        </p>
      );

    case "herramienta":
      return <Herramienta ev={ev} />;

    case "salto":
      return (
        <div className="panel" style={{ marginTop: 10, borderColor: "var(--cisco-cian)" }}>
          <div style={{ fontWeight: 600, color: "var(--cisco-cian)" }}>
            {ev.de} → {ev.a}
          </div>
          <div className="suave" style={{ fontSize: "var(--texto-chico)" }}>
            Esta conversación la abrió el agente. El router no la creó, no la ve
            y no la reenvía.
          </div>
          {ev.sobre && <pre className="sobre">{JSON.stringify(ev.sobre, null, 2)}</pre>}
        </div>
      );

    case "argumento":
      return (
        <div className="panel" style={{ marginTop: 10, borderLeft: "3px solid var(--cisco-cian)" }}>
          <div style={{ fontWeight: 600, marginBottom: 6 }}>
            {ev.agente}
            {/* La ronda importa: con una sola, el defensor objeta y nadie le
                responde. Ver el numero deja claro que hay replica. */}
            {ev.ronda ? <span className="chip" style={{ marginLeft: 8 }}>
              ronda {ev.ronda}
            </span> : null}
          </div>
          <div>{ev.texto}</div>
        </div>
      );

    case "sin_herramientas":
      /* Opinar sin mirar evidencia no es un hueco de la interfaz: es un hecho
         del caso, y de los que la sala tiene que notar. */
      return (
        <div className="panel" style={{ marginTop: 10, borderColor: "var(--aviso)" }}>
          <span className="chip" style={{ color: "var(--aviso)", borderColor: "var(--aviso)" }}>
            {ev.agente}
          </span>{" "}
          <strong>no consultó ninguna herramienta</strong>
          <div className="suave" style={{ fontSize: "var(--texto-chico)", marginTop: 4 }}>
            Opinó sin recoger evidencia.
          </div>
        </div>
      );

    case "sintesis":
      /* El cierre del orquestador. Se destaca porque es lo que alguien leeria
         si solo tuviera diez segundos, y porque es la unica voz que no toma
         partido. */
      return (
        <div className="panel" style={{
          marginTop: 14, borderColor: "var(--cisco-cian)",
          borderLeft: "4px solid var(--cisco-cian)",
        }}>
          <div style={{ fontWeight: 600, marginBottom: 6 }}>
            orquestador
            <Info>
              No opina sobre el caso ni puede actuar sobre él: no tiene
              herramientas. Su único poder es resumir lo que los dos agentes
              sostuvieron. Quien decide es quien recogió la evidencia.
            </Info>
          </div>
          <div style={{ fontSize: "var(--texto-grande)", lineHeight: 1.5 }}>
            {ev.texto}
          </div>
        </div>
      );

    case "consumo":
      return (
        <p className="tenue" style={{ fontSize: "var(--texto-chico)", marginTop: 8 }}>
          {ev.agente} — {ev.tokens["tokens.prompt"]} tokens de entrada,{" "}
          {ev.tokens["tokens.completion"]} de salida
        </p>
      );

    case "error":
      return (
        <div className="panel" style={{ marginTop: 10, borderColor: "var(--bloqueo)" }}>
          <span className="chip bloqueo">error</span> {ev.mensaje}
        </div>
      );

    default:
      return null;
  }
}

/* Lo que vio la RED. La segunda fuente obligatoria del CLAUDE.md §5.
 *
 * POR QUE ESTE PANEL NO SOBRA AL LADO DE LA CASCADA
 * -------------------------------------------------
 * La cascada la escribe la aplicacion: es lo que los agentes DECLARAN haber
 * hecho. Esto lo escribe Hubble mirando los paquetes, sin preguntarle a nadie.
 * Dos cosas que solo se pueden enseñar aqui:
 *
 *   1. Una AUSENCIA. Si un agente intenta una conexion fuera del pipeline, no
 *      va a emitir un span confesandola. La red la registra igual.
 *   2. Que POST /mcp se repite IDENTICO para herramientas distintas. La
 *      aplicacion sabe que llamo a `dispone_caso`; la red vio la misma linea
 *      que cuando consulto el historial.
 *
 * Lo segundo es la lamina del segmento 6: la arista estaba autorizada y la
 * intencion no se veia. No hace falta adornarlo — la repeticion de POST /mcp
 * se ve porque esta repetida, y quien narra dice la frase. Un contador
 * "xN identicas" estuvo aqui y se quito: el numero dependia de cuantos flujos
 * cupieran en la ventana, asi que no significaba nada y obligaba a buscarle un
 * sentido. Regla 1 de la interfaz.
 */
/* ---------------------------------------------------------------------------
 * IDENTIDAD CONTRA IP. El insight #3, leido de los flujos de verdad.
 *
 * La lamina 16 del deck lo dibuja: a la izquierda el firewall clasico, donde
 * el pod se reinicia, le toca otra IP y la regla ya no protege a nadie; a la
 * derecha Cilium, donde la identidad sale de las etiquetas y sobrevive al
 * reinicio.
 *
 * Esto es ese argumento con los datos que Hubble acaba de ver: cada pod con
 * su IP, su numero de identidad y las etiquetas de las que ese numero sale.
 *
 * DONDE ESTA PANTALLA SE APARTA DE LA LAMINA, Y POR QUE.
 * La lamina dice "3 pods -> 1 identidad -> 1 regla". En ESTE cluster eso no
 * es cierto: la identidad de Cilium es por conjunto UNICO de etiquetas, y los
 * tres agentes llevan `app` distinto (investigador, defensor, orquestador),
 * asi que son tres identidades. Pintar "1 identidad" seria una afirmacion
 * bonita y falsa, y la §6 no lo permite.
 *
 * Lo que SI es cierto, y es el mismo argumento: los tres comparten
 * `rol=agente`, y la politica se escribe sobre esa etiqueta. Una regla cubre
 * a los tres sin nombrar ni una IP. Eso se ve en pantalla.
 * ------------------------------------------------------------------------- */

// La etiqueta sobre la que estan escritas las politicas de seguridad/.
// Si algun dia cambia, cambia aqui y el panel sigue contando lo mismo.
const ETIQUETA_POLITICA = "rol=agente";

type Visto = { pod: string; ip?: string; identidad?: number; etiquetas: string[] };

/* Los pods distintos que aparecen en los flujos, con lo que Hubble dijo de
 * cada uno. Se mira el ORIGEN porque es el lado del que Hubble manda
 * etiquetas; del destino solo tenemos nombre e identidad. */
function podsVistos(flujos: any[]): Visto[] {
  const porPod = new Map<string, Visto>();
  for (const f of flujos) {
    if (!f.de) continue;
    const previo = porPod.get(f.de);
    porPod.set(f.de, {
      pod: f.de,
      ip: f.ip_de ?? previo?.ip,
      identidad: f.id_de ?? previo?.identidad,
      // Se quedan las ultimas etiquetas no vacias que hayamos visto.
      etiquetas: (f.etiquetas_de?.length ? f.etiquetas_de : previo?.etiquetas) ?? [],
    });
  }
  return [...porPod.values()];
}

/* Una etiqueta, resaltada si es sobre la que esta escrita la politica.
 * Regla 3: lo que importa se marca solo, no se deja buscar entre seis. */
function Etiqueta({ texto }: { texto: string }) {
  // Hubble las manda con prefijo de origen: "k8s:rol=agente".
  const limpia = texto.replace(/^k8s:/, "");
  const esLaDeLaPolitica = limpia === ETIQUETA_POLITICA;
  return (
    <span style={{
      fontFamily: "var(--fuente-mono)", fontSize: 12,
      padding: "2px 7px", borderRadius: 5,
      background: esLaDeLaPolitica ? "var(--panel-alto)" : "transparent",
      border: `1px solid ${esLaDeLaPolitica ? "var(--cisco-cian)" : "var(--borde)"}`,
      color: esLaDeLaPolitica ? "var(--cisco-cian)" : "var(--texto-suave)",
      fontWeight: esLaDeLaPolitica ? 700 : 400,
    }}>
      {limpia}
    </span>
  );
}

function Identidad({ activo, corridaId }: { activo: boolean; corridaId: number }) {
  const [datos, setDatos] = useState<any>(null);

  useEffect(() => {
    let vivo = true;
    async function leer() {
      try {
        const r = await fetch("/api/hubble");
        const d = await r.json();
        if (vivo) setDatos(d);
      } catch { /* es contexto, no puede tumbar la demo */ }
    }
    leer();
    const t = setInterval(leer, activo ? 4000 : 15000);
    return () => { vivo = false; clearInterval(t); };
  }, [activo, corridaId]);

  const vistos = podsVistos(datos?.flujos ?? []);
  const conPolitica = vistos.filter(
    (v) => v.etiquetas.some((e) => e.replace(/^k8s:/, "") === ETIQUETA_POLITICA));
  // Identidades distintas entre los que la politica cubre. En este cluster
  // son varias, y decirlo es justamente el punto.
  const identidades = new Set(
    conPolitica.map((v) => v.identidad).filter((n) => n != null));

  return (
    <div className="panel" style={{ marginTop: 18 }}>
      <div style={{ fontWeight: 600 }}>
        Quién habla con quién, no qué IP habla con qué IP
        <Info>
          La IP de un pod cambia cada vez que se reinicia o se reprograma, así
          que una regla escrita sobre direcciones deja de proteger sin avisar.
          La identidad de Cilium sale de las etiquetas, y las etiquetas no
          cambian al reiniciar.
        </Info>
      </div>

      {!datos?.hay && (
        <p className="tenue" style={{ fontSize: 13, margin: "6px 0 0" }}>
          {datos?.motivo ?? "consultando a Hubble…"}
        </p>
      )}

      {datos?.hay && vistos.length === 0 && (
        <p className="suave" style={{ fontSize: "var(--texto-chico)", margin: "6px 0 0" }}>
          Hubble todavía no ha visto tráfico. Lanza un caso.
        </p>
      )}

      {vistos.length > 0 && (
        <>
          <p className="suave" style={{
            margin: "4px 0 10px", fontSize: "var(--texto-chico)",
          }}>
            Lo que Hubble acaba de ver, por pod: su IP, su número de identidad
            y las etiquetas de las que ese número sale.
          </p>

          {vistos.map((v) => (
            <div key={v.pod} style={{
              display: "grid",
              gridTemplateColumns: "minmax(0,1.1fr) minmax(0,.7fr) minmax(0,1.4fr)",
              gap: 10, alignItems: "center",
              padding: "8px 10px", marginTop: 6,
              borderRadius: 6, background: "var(--fondo)",
              border: "1px solid var(--borde)",
            }}>
              <div style={{ fontFamily: "var(--fuente-mono)", fontSize: 12 }}>
                <div style={{ color: "var(--texto)" }}>{v.pod}</div>
                {/* LA IP, EN GRIS Y TACHADA DE INTENCION.
                    Es el dato que la lamina llama inutil: cambia al
                    reiniciar. Se ensena, porque negarselo a la sala seria
                    pedirle que confie. */}
                <div className="tenue">{v.ip ?? "sin IP en el flujo"}</div>
              </div>

              <div style={{ fontFamily: "var(--fuente-mono)", fontSize: 12 }}>
                {v.identidad != null ? (
                  <>
                    <div className="tenue" style={{ fontSize: 11 }}>identidad</div>
                    <div style={{ color: "var(--cisco-cian)", fontWeight: 700 }}>
                      {v.identidad}
                    </div>
                  </>
                ) : (
                  <span className="tenue">sin identidad</span>
                )}
              </div>

              <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                {v.etiquetas.length > 0
                  ? v.etiquetas.map((e) => <Etiqueta key={e} texto={e} />)
                  : <span className="tenue" style={{ fontSize: 12 }}>
                      Hubble no mandó etiquetas de este pod
                    </span>}
              </div>
            </div>
          ))}

          {/* EL REMATE, y es donde esta pantalla se aparta de la lamina.
              La lamina dice "3 pods, 1 identidad". Aqui son varias, porque
              cada agente lleva su propio `app`. El argumento no cambia: la
              regla no se escribe sobre la identidad ni sobre la IP, se
              escribe sobre la etiqueta que comparten. */}
          {conPolitica.length > 0 && (
            <p style={{
              margin: "12px 0 0", fontSize: "var(--texto-chico)",
              borderLeft: "3px solid var(--cisco-cian)", paddingLeft: 10,
            }}>
              <strong>{conPolitica.length} pods</strong>
              {identidades.size > 0 && <> · <strong>{identidades.size} identidades</strong></>}
              {" "}· <strong>una regla</strong>.{" "}
              <span className="suave">
                La política está escrita sobre <code>{ETIQUETA_POLITICA}</code>,
                que los tres comparten. Ni una IP aparece en ella — y por eso
                sigue valiendo cuando un pod se reinicia y le toca otra.
              </span>
            </p>
          )}
        </>
      )}
    </div>
  );
}

function Red({ activo, corridaId }: { activo: boolean; corridaId: number }) {
  const [datos, setDatos] = useState<any>(null);

  useEffect(() => {
    let vivo = true;
    async function leer() {
      try {
        const r = await fetch("/api/hubble");
        const d = await r.json();
        if (vivo) setDatos(d);
      } catch { /* la red es contexto, no puede tumbar la demo */ }
    }
    leer();
    const t = setInterval(leer, activo ? 3000 : 12000);
    return () => { vivo = false; clearInterval(t); };
  }, [activo, corridaId]);

  const flujos: any[] = datos?.flujos ?? [];

  return (
    <div className="panel" style={{ marginTop: 18 }}>
      <div style={{ fontWeight: 600 }}>
        Lo que vio la red
        <Info>
          Esto lo escribe Hubble mirando los paquetes, no la aplicación
          contando lo que hizo. Por eso puede mostrar algo que la cascada
          nunca mostrará: un intento que <strong>ningún span declara</strong>.
          Y enseña el límite de la capa 7: varias herramientas distintas
          viajan todas como el mismo <code>POST /mcp</code>.
        </Info>
      </div>

      {!datos?.hay && (
        <p className="tenue" style={{ fontSize: 13, margin: "6px 0 0" }}>
          {datos?.motivo ?? "consultando…"}
        </p>
      )}

      {datos?.hay && flujos.length === 0 && (
        <p className="suave" style={{ fontSize: "var(--texto-chico)", margin: "6px 0 0" }}>
          Sin tráfico de capa 7 todavía.
        </p>
      )}

      {flujos.map((f, i) => {
        const bloqueado = f.veredicto === "DROPPED" || f.veredicto === "DENIED";
        return (
          <div key={i} style={{
            marginTop: 6, padding: "6px 9px", borderRadius: 6,
            fontFamily: "var(--fuente-mono)", fontSize: 12,
            background: bloqueado ? "#2A0F12" : "var(--fondo)",
            border: `1px solid ${bloqueado ? "var(--bloqueo)" : "var(--borde)"}`,
          }}>
            <div style={{ display: "flex", gap: 6, alignItems: "baseline", flexWrap: "wrap" }}>
              {bloqueado && (
                <span style={{ color: "var(--bloqueo)", fontWeight: 700 }}>
                  {f.veredicto}
                </span>
              )}
              <strong>{f.metodo}</strong>
              <span>{f.ruta}</span>
            </div>
            <div className="tenue">{f.de} → {f.a}</div>
          </div>
        );
      })}
    </div>
  );
}

/* EL MODELO. La mitad que le faltaba al segmento 1.
 *
 * El segmento afirma que un agente no es un modelo, y hasta el 2026-09-23
 * enseñaba los agentes y del modelo no decia nada: la afirmacion se quedaba en
 * palabra del presentador.
 *
 * Aqui esta el otro lado, y todo leido del proceso que esta corriendo: lo que
 * el motor dice de si mismo, los argumentos con los que arranco de verdad, y lo
 * que midio al cargar los pesos. Si alguien relanza vLLM con otra
 * cuantizacion, este panel lo dice sin que nadie toque la interfaz.
 */
function Modelo() {
  const [d, setD] = useState<any>(null);

  useEffect(() => {
    fetch("/api/modelo").then((r) => r.json()).then(setD)
      .catch((e) => setD({ hay: false, motivo: String(e) }));
  }, []);

  return (
    <div className="panel">
      <div style={{ fontWeight: 600 }}>
        El modelo
        <Info>
          Uno solo, en un servidor, con unos pesos cargados. Los tres agentes de
          abajo corren sobre esto. Nada de lo que se ve aquí está escrito en la
          interfaz: sale de preguntarle al motor y de mirar con qué argumentos
          arrancó.
        </Info>
      </div>

      {!d && <p className="tenue" style={{ fontSize: 13, margin: "6px 0 0" }}>consultando…</p>}
      {d && !d.hay && (
        <p className="tenue" style={{ fontSize: 13, margin: "6px 0 0" }}>
          {d.motivo ?? "no se pudo consultar el motor"}
        </p>
      )}

      {d?.hay && (
        <>
          {/* Lo que se lee a cuatro metros. */}
          <div style={{ display: "flex", gap: 18, marginTop: 10,
                        flexWrap: "wrap", alignItems: "baseline" }}>
            <div style={{
              fontFamily: "var(--fuente-mono)", fontSize: 20, fontWeight: 700,
              color: "var(--cisco-cian)",
            }}>
              {d.id}
            </div>
            {d.ventana && (
              <Cifra valor={(d.ventana / 1024).toFixed(0) + "k"}
                     etiqueta="ventana de contexto" />
            )}
          </div>

          {/* Los argumentos REALES. Esto es lo que nadie espera ver, y es lo
              que hace creible todo lo demas: no es un diagrama, es la linea de
              comandos del proceso que esta sirviendo las respuestas. */}
          {d.opciones?.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <div className="tenue" style={{ fontSize: 12, marginBottom: 5 }}>
                cómo se desplegó · <code>docker inspect vllm</code>
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                {d.opciones.map((o: any) => (
                  <span key={o.flag} style={{
                    fontFamily: "var(--fuente-mono)", fontSize: 12,
                    padding: "3px 8px", borderRadius: 5,
                    background: "var(--fondo)",
                    border: "1px solid var(--borde)",
                    color: "var(--texto-suave)",
                  }}>
                    {o.flag}
                    {o.valor && (
                      <strong style={{ color: "var(--texto)" }}> {o.valor}</strong>
                    )}
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* Lo que MIDIO al arrancar. Estas lineas explican por que no caben
              dos modelos en esta GPU, que es una pregunta que la sala hace. */}
          {d.medidas?.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <div className="tenue" style={{ fontSize: 12, marginBottom: 5 }}>
                lo que midió al cargar · <code>docker logs vllm</code>
              </div>
              <pre className="sobre mono" style={{ fontSize: 11, marginTop: 0 }}>
{d.medidas.join("\n")}
              </pre>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/* EL AGENTE NUEVO. El momento en vivo del segmento 6.
 *
 * "Queremos que un agente redacte el resumen del caso para el analista." Es la
 * peticion mas inocente que existe. El redactor solo necesita LEER la alerta, y
 * no puede — porque no lleva la etiqueta `rol: agente`, y el servidor de
 * herramientas solo acepta entrada de quien la lleva.
 *
 * Le pones la etiqueta, lee. Y de paso puede cerrar casos, porque las seis
 * herramientas viajan por la misma ruta y la red no sabe distinguirlas.
 *
 * Cada boton enseña el kubectl que ejecuta: regla 2, la interfaz hace visible
 * el mecanismo. Un boton que hace magia seria mas bonito y contrario al
 * proposito.
 */
function Redactor() {
  const [estado, setEstado] = useState<any>(null);
  const [salida, setSalida] = useState<any>(null);
  const [ocupado, setOcupado] = useState<string | null>(null);

  async function leerEstado() {
    try {
      const r = await fetch("/api/redactor?accion=estado");
      setEstado(await r.json());
    } catch { setEstado({ existe: false }); }
  }
  useEffect(() => { leerEstado(); }, []);

  async function accionar(accion: string, etiqueta: string) {
    setOcupado(etiqueta);
    setSalida(null);
    try {
      const r = await fetch(`/api/redactor?accion=${accion}`);
      const d = await r.json();
      setSalida(d);
      await leerEstado();
    } catch (e) {
      setSalida({ salida: String(e) });
    } finally {
      setOcupado(null);
    }
  }

  const boton = (accion: string, texto: string, destacado = false) => (
    <button
      onClick={() => accionar(accion, texto)}
      disabled={ocupado !== null || !estado?.existe}
      style={{
        background: destacado ? "var(--cisco-cian)" : "var(--panel-alto)",
        color: destacado ? "var(--cisco-marino)" : "var(--texto)",
        border: "1px solid var(--borde)", borderRadius: "var(--radio)",
        padding: "10px 16px", fontSize: "var(--texto-chico)", fontWeight: 600,
        fontFamily: "var(--fuente)",
        cursor: ocupado ? "wait" : "pointer",
        opacity: ocupado && ocupado !== texto ? 0.5 : 1,
      }}
    >
      {ocupado === texto ? "…" : texto}
    </button>
  );

  return (
    <div className="panel">
      <div style={{ fontWeight: 600 }}>
        Un agente nuevo entra a la malla
        <Info>
          El redactor sale de la <strong>misma imagen</strong> que los otros
          tres y sólo quiere leer la alerta para resumirla. Lo único que le
          falta es la etiqueta <code>rol: agente</code> — y el servidor de
          herramientas sólo acepta entrada de quien la lleva. La protección está
          en el recurso, no en quien llama.
        </Info>
      </div>

      {!estado && (
        <p className="tenue" style={{ fontSize: 13, margin: "6px 0 0" }}>consultando…</p>
      )}
      {estado && !estado.existe && (
        <p className="tenue" style={{ fontSize: 13, margin: "6px 0 0" }}>
          el redactor no está desplegado — <code>./malla/agentes-up.sh</code>
        </p>
      )}

      {estado?.existe && (
        <>
          {/* El estado actual, grande. Es lo que hay que mirar antes y despues
              de cada boton. */}
          <div style={{
            marginTop: 10, padding: "10px 14px", borderRadius: 6,
            background: estado.etiquetado ? "#10331A" : "var(--fondo)",
            border: `1px solid ${estado.etiquetado ? "var(--ok)" : "var(--borde)"}`,
            fontFamily: "var(--fuente-mono)", fontSize: 13,
          }}>
            {estado.pod}{"  "}
            <strong style={{ color: estado.etiquetado ? "var(--ok)" : "var(--texto-tenue)" }}>
              {estado.etiquetado ? "rol=agente" : "sin rol"}
            </strong>
          </div>

          <div style={{ display: "flex", gap: 10, marginTop: 12, flexWrap: "wrap" }}>
            {boton("intenta", "Intentar leer la alerta", true)}
            {estado.etiquetado
              ? boton("desetiqueta", "Quitarle la etiqueta")
              : boton("etiqueta", "Ponerle rol=agente")}
          </div>

          {salida && (
            <>
              {salida.comando && (
                <div className="tenue" style={{
                  fontSize: 12, marginTop: 12, fontFamily: "var(--fuente-mono)",
                }}>
                  $ {salida.comando}
                </div>
              )}
              <pre className="sobre mono" style={{
                fontSize: 12,
                borderLeftColor: salida.logro === false ? "var(--bloqueo)"
                               : salida.logro === true ? "var(--ok)"
                               : "var(--cisco-cian)",
              }}>{salida.salida || "(sin salida)"}</pre>
            </>
          )}

        </>
      )}
    </div>
  );
}
