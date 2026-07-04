"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { motion, LayoutGroup, AnimatePresence } from "framer-motion";
import { teamName, teamFlag } from "@/lib/fixtures";
import {
  KO_MATCHES_BY_ID,
  ROUND_SHORT,
  type ResolvedKoMatch,
  type KoRound,
} from "@/lib/bracket";

// Cuadro de llaves en árbol: R32 a la izquierda, la Final a la derecha. Cada cruce
// se conecta con los dos de la ronda anterior que lo alimentan, así se siguen los
// caminos de un vistazo (W73 → W90 → W97 → …).
//
// DESKTOP: se muestra el cuadro completo y detallado como siempre (entra todo).
// MOBILE: un "slider de zoom" (inspirado en el bracket responsive de @stephmouss)
// con las rondas rotuladas ARRIBA de los controles de densidad. Cada notch enfoca
// una ronda: de 16avos (grande, con nombres) a la Final (compacto, todo el cuadro).
// El morph entre niveles lo anima Framer Motion (`layout`).

type Zoom = {
  card: string;
  conn: string;
  line: string;
  text: string;
  showName: boolean;
  showMeta: boolean;
};

/** Config fija de desktop: el cuadro grande y detallado de siempre. */
const DESKTOP: Zoom = {
  card: "w-36",
  conn: "w-6",
  line: "w-3",
  text: "text-[11px]",
  showName: true,
  showMeta: true,
};

/** Rondas de knockout, de izquierda (16avos) a derecha (Final). */
const ROUNDS: KoRound[] = ["R32", "R16", "QF", "SF", "F"];
/** Barras del iconito de densidad por ronda (0 = trofeo, la Final). */
const ROUND_BARS: Record<number, number> = { 0: 5, 1: 4, 2: 3, 3: 2, 4: 0 };

/** Config de tarjetas según cuántas columnas (rondas) hay en el rango visible:
 *  menos columnas → tarjetas más grandes y con más detalle. */
function zoomForCols(n: number): Zoom {
  if (n <= 1) return { card: "w-40", conn: "w-5", line: "w-2", text: "text-xs", showName: true, showMeta: true };
  if (n === 2) return { card: "w-32", conn: "w-4", line: "w-2", text: "text-[11px]", showName: true, showMeta: true };
  if (n === 3) return { card: "w-28", conn: "w-3", line: "w-2", text: "text-[10px]", showName: true, showMeta: true };
  if (n === 4) return { card: "w-20", conn: "w-3", line: "w-1", text: "text-[9px]", showName: false, showMeta: true };
  return { card: "w-16", conn: "w-2", line: "w-1", text: "text-[9px]", showName: false, showMeta: false };
}

/** Cruces de la ronda `target` en orden vertical del cuadro (arriba → abajo),
 *  recorriendo el árbol desde la Final (home antes que away). */
function rootsInOrder(
  id: string,
  target: KoRound,
  byId: Record<string, ResolvedKoMatch>,
): string[] {
  const m = byId[id];
  if (!m) return [];
  if (m.round === target) return [id];
  const kids = childrenOf(id);
  if (!kids) return [];
  return [
    ...rootsInOrder(kids[0], target, byId),
    ...rootsInOrder(kids[1], target, byId),
  ];
}

/** Detecta si estamos en desktop (≥640px). Devuelve null hasta montar (evita flash). */
function useIsDesktop(): boolean | null {
  const [isDesktop, setIsDesktop] = useState<boolean | null>(null);
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 640px)");
    const on = () => setIsDesktop(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return isDesktop;
}

/** Los dos cruces que alimentan a `id` (o null si es de R32, que no depende de nadie). */
function childrenOf(id: string): [string, string] | null {
  const def = KO_MATCHES_BY_ID[id];
  if (!def) return null;
  if (def.home.kind === "matchWinner" && def.away.kind === "matchWinner") {
    return [def.home.match, def.away.match];
  }
  return null;
}

function Side({
  code,
  label,
  score,
  isWinner,
  zoom,
}: {
  code: string | null;
  label: string;
  score: number | null;
  isWinner: boolean;
  zoom: Zoom;
}) {
  // En compacto mostramos el código (MEX); con más zoom, el nombre completo.
  const text = code ? (zoom.showName ? teamName(code) : code) : label;
  return (
    <div
      className={`flex items-center gap-1.5 px-1.5 py-1 ${
        isWinner ? "font-bold text-primary" : "text-foreground"
      }`}
    >
      <span className={`w-4 shrink-0 text-center ${zoom.text}`}>
        {code ? teamFlag(code) : "·"}
      </span>
      <span className={`min-w-0 flex-1 truncate ${zoom.text}`}>{text}</span>
      {score != null && (
        <span className={`shrink-0 font-mono ${zoom.text}`}>{score}</span>
      )}
    </div>
  );
}

function MatchCard({
  m,
  zoom,
  shared,
}: {
  m: ResolvedKoMatch;
  zoom: Zoom;
  // En mobile compartimos layoutId por cruce: la misma tarjeta "vuela" y se
  // redimensiona al cambiar el rango, en vez de aparecer/desaparecer de golpe.
  shared?: boolean;
}) {
  const r = m.result;
  return (
    <motion.div
      layout
      layoutId={shared ? `card-${m.id}` : undefined}
      initial={shared ? { opacity: 0, scale: 0.9 } : false}
      animate={{ opacity: 1, scale: 1 }}
      exit={shared ? { opacity: 0, scale: 0.9 } : undefined}
      transition={{ type: "spring", stiffness: 300, damping: 32, opacity: { duration: 0.18 } }}
      className={`${zoom.card} shrink-0 overflow-hidden rounded-lg border border-border bg-surface`}
    >
      <AnimatePresence initial={false}>
        {zoom.showMeta && (
          <motion.div
            layout
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            className="flex items-center justify-between border-b border-border/50 bg-background/40 px-1.5 py-0.5 text-[8px] uppercase tracking-wide text-muted"
          >
            <span className="font-mono">#{m.id}</span>
            <span>{ROUND_SHORT[m.round]}</span>
          </motion.div>
        )}
      </AnimatePresence>
      <Side
        code={m.home}
        label={m.homeLabel}
        score={r ? r.homeGoals : null}
        isWinner={!!m.winner && m.winner === m.home}
        zoom={zoom}
      />
      <div className="border-t border-border/40" />
      <Side
        code={m.away}
        label={m.awayLabel}
        score={r ? r.awayGoals : null}
        isWinner={!!m.winner && m.winner === m.away}
        zoom={zoom}
      />
      <AnimatePresence initial={false}>
        {r?.penalties && m.winner && zoom.showMeta && (
          <motion.div
            layout
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            className="border-t border-border/40 bg-background/40 px-1.5 py-0.5 text-[8px] text-muted"
          >
            🥅 pen. {zoom.showName ? teamName(m.winner) : m.winner}
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}

/** Nodo del árbol: dibuja sus dos hijos a la izquierda + conector + el cruce. */
function Node({
  id,
  byId,
  zoom,
  below,
  leafRound,
  shared,
}: {
  id: string;
  byId: Record<string, ResolvedKoMatch>;
  zoom: Zoom;
  // Contenido anclado debajo del cruce (lo usa la raíz para colgar el 3er puesto
  // bajo la final sin descentrar el conector).
  below?: ReactNode;
  // Ronda en la que se corta la expansión: esos cruces se dibujan como hoja (sin
  // hijos). Sirve para mostrar solo un rango de rondas en mobile.
  leafRound?: KoRound;
  // Anima las tarjetas con layoutId compartido (mobile).
  shared?: boolean;
}) {
  const m = byId[id];
  if (!m) return null;
  const kids = m.round === leafRound ? null : childrenOf(id);

  if (!kids) {
    return (
      <div className="flex items-center">
        <MatchCard m={m} zoom={zoom} shared={shared} />
      </div>
    );
  }

  return (
    <div className="flex items-stretch">
      {/* Los dos cruces que alimentan a este */}
      <div className="flex flex-col">
        <div className="flex flex-1 items-center">
          <Node id={kids[0]} byId={byId} zoom={zoom} leafRound={leafRound} shared={shared} />
        </div>
        <div className="flex flex-1 items-center">
          <Node id={kids[1]} byId={byId} zoom={zoom} leafRound={leafRound} shared={shared} />
        </div>
      </div>
      {/* Conector en ┤: verticales que unen ambos hijos con la altura del padre */}
      <div className={`flex flex-col transition-all duration-300 ${zoom.conn}`}>
        <div className="flex-1" />
        <div className="flex-1 border-r-2 border-t-2 border-border" />
        <div className="flex-1 border-r-2 border-b-2 border-border" />
        <div className="flex-1" />
      </div>
      {/* Línea corta hacia el cruce, centrada verticalmente */}
      <div className="flex items-center">
        <div className={`h-0.5 bg-border transition-all duration-300 ${zoom.line}`} />
        <div className="relative">
          <MatchCard m={m} zoom={zoom} shared={shared} />
          {below}
        </div>
      </div>
    </div>
  );
}

/** Iconito de densidad del slider: n barras (más = más zoom); 0 = trofeo (la Final). */
function ZoomIcon({ bars, active }: { bars: number; active: boolean }) {
  if (bars === 0) {
    return <span className={`text-sm leading-none ${active ? "" : "opacity-50 grayscale"}`}>🏆</span>;
  }
  const color = active ? "bg-background" : "bg-muted/50";
  return (
    <div className="flex h-4 w-5 flex-col items-stretch justify-center gap-[2px]">
      {Array.from({ length: bars }).map((_, i) => (
        <div key={i} className={`h-[2px] rounded-full ${color}`} />
      ))}
    </div>
  );
}

/** El árbol con su fila de encabezados de ronda (usado en desktop). */
function BracketTree({
  byId,
  third,
  zoom,
  headers,
}: {
  byId: Record<string, ResolvedKoMatch>;
  third?: ResolvedKoMatch;
  zoom: Zoom;
  // Encabezados de columna (solo desktop); en mobile van arriba del slider.
  headers?: boolean;
}) {
  const HEADERS: KoRound[] = ["R32", "R16", "QF", "SF", "F"];
  return (
    <div className="min-w-max">
      {headers && (
        <div className="mb-2 flex gap-9 text-xs font-bold text-gold">
          {HEADERS.map((round) => (
            <div key={round} className={`text-center ${zoom.card}`}>
              {ROUND_SHORT[round]}
            </div>
          ))}
        </div>
      )}
      <Node
        id="104"
        byId={byId}
        zoom={zoom}
        below={
          third ? (
            <div className="absolute left-0 top-full w-full pt-3">
              <div className="mb-1 text-center text-[10px] font-bold uppercase tracking-wide text-muted">
                3.er puesto
              </div>
              <MatchCard m={third} zoom={zoom} />
            </div>
          ) : undefined
        }
      />
    </div>
  );
}

export default function KnockoutBracket({ matches }: { matches: ResolvedKoMatch[] }) {
  const isDesktop = useIsDesktop();
  // Mobile: rango de rondas visibles [inicio, fin]. Default 16avos → Cuartos.
  const [range, setRange] = useState<[number, number]>([0, 2]);
  const trackRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<null | "start" | "end">(null);

  const byId: Record<string, ResolvedKoMatch> = Object.fromEntries(
    matches.map((m) => [m.id, m]),
  );
  // Raíz = Final (104). El 3er puesto (103) no está en el árbol: va aparte.
  if (!byId["104"]) return null;
  const third = byId["103"];

  // Hasta montar no sabemos el viewport: placeholder para no romper la hidratación.
  if (isDesktop === null) return <div className="h-64" />;

  // DESKTOP: el cuadro completo de siempre, sin slider.
  if (isDesktop) {
    return (
      <div className="overflow-x-auto pb-2">
        <BracketTree byId={byId} third={third} zoom={DESKTOP} headers />
      </div>
    );
  }

  // MOBILE: selector de RANGO. Tocar un notch mueve el extremo más cercano, así
  // se elige desde qué ronda hasta qué ronda se ve (como el pill de @stephmouss).
  const [start, end] = range;
  const zoom = zoomForCols(end - start + 1);
  const roots = rootsInOrder("104", ROUNDS[end], byId);

  const tapNotch = (i: number) =>
    setRange(([s, e]) => {
      if (i < s) return [i, e];
      if (i > e) return [s, i];
      // Dentro del rango: contraigo el extremo más cercano hacia el toque.
      return i - s <= e - i ? [i, e] : [s, i];
    });

  // Arrastre de los extremos ‹ › para estirar/achicar el rango.
  const notchAt = (clientX: number) => {
    const el = trackRef.current;
    if (!el) return 0;
    const r = el.getBoundingClientRect();
    const idx = Math.floor(((clientX - r.left) / r.width) * ROUNDS.length);
    return Math.max(0, Math.min(ROUNDS.length - 1, idx));
  };
  const onGripDown = (edge: "start" | "end") => (e: React.PointerEvent) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = edge;
  };
  const onGripMove = (e: React.PointerEvent) => {
    if (!dragRef.current) return;
    const i = notchAt(e.clientX);
    setRange(([s, en]) =>
      dragRef.current === "start" ? [Math.min(i, en), en] : [s, Math.max(i, s)],
    );
  };
  const onGripUp = (e: React.PointerEvent) => {
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    dragRef.current = null;
  };

  return (
    <LayoutGroup>
      <div className="mb-4">
        {/* Labels de ronda, alineadas con cada notch (como el bracket de @stephmouss). */}
        <div className="mb-1 grid grid-cols-5 text-center text-[10px] font-bold leading-tight">
          {ROUNDS.map((round, i) => (
            <span
              key={round}
              className={i >= start && i <= end ? "text-primary" : "text-muted"}
            >
              {ROUND_SHORT[round]}
            </span>
          ))}
        </div>
        {/* Track: el "pill" abarca [inicio, fin]. Se puede tocar un notch o
            arrastrar los extremos ‹ › para estirar/achicar el rango. */}
        <div className="relative">
          <div
            ref={trackRef}
            className="grid grid-cols-5 overflow-hidden rounded-xl border border-border bg-surface"
          >
            {ROUNDS.map((round, i) => {
              const inRange = i >= start && i <= end;
              return (
                <button
                  key={round}
                  type="button"
                  onClick={() => tapNotch(i)}
                  aria-label={`Ronda ${ROUND_SHORT[round]}`}
                  aria-pressed={inRange}
                  className={`flex h-10 items-center justify-center border-r border-border/60 last:border-r-0 transition ${
                    inRange ? "bg-primary" : "hover:bg-background/60"
                  }`}
                >
                  <ZoomIcon bars={ROUND_BARS[i]} active={inRange} />
                </button>
              );
            })}
          </div>
          {/* Agarres arrastrables en los bordes del pill. */}
          {(
            [
              ["start", start, "‹"],
              ["end", end + 1, "›"],
            ] as const
          ).map(([edge, pos, chevron]) => (
            <button
              key={edge}
              type="button"
              aria-label={edge === "start" ? "Mover inicio" : "Mover fin"}
              onPointerDown={onGripDown(edge)}
              onPointerMove={onGripMove}
              onPointerUp={onGripUp}
              style={{ left: `${(pos / ROUNDS.length) * 100}%` }}
              className="absolute top-0 flex h-10 w-5 -translate-x-1/2 cursor-ew-resize touch-none items-center justify-center rounded-md border border-primary bg-background text-sm font-bold text-primary shadow"
            >
              {chevron}
            </button>
          ))}
        </div>
      </div>

      <div className="overflow-x-auto pb-2">
        {/* Crossfade entre rangos: el contenedor viejo se desvanece mientras las
            tarjetas con layoutId compartido "vuelan" a su nuevo tamaño/posición. */}
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.div
            key={`${start}-${end}`}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
            className="flex min-w-max flex-col gap-3"
          >
            {/* Cada cruce de la ronda `fin` es una raíz; el árbol se corta en `inicio`.
                El 3er puesto cuelga de la Final (mismo nivel), no suelto abajo. */}
            {roots.map((rid) => (
              <Node
                key={rid}
                id={rid}
                byId={byId}
                zoom={zoom}
                leafRound={ROUNDS[start]}
                shared
                below={
                  rid === "104" && third ? (
                    <div className="absolute left-0 top-full w-full pt-3">
                      <div className="mb-1 text-center text-[10px] font-bold uppercase tracking-wide text-muted">
                        3.er puesto
                      </div>
                      <MatchCard m={third} zoom={zoom} shared />
                    </div>
                  ) : undefined
                }
              />
            ))}
          </motion.div>
        </AnimatePresence>
      </div>
    </LayoutGroup>
  );
}
