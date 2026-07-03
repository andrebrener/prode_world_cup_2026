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

/** Niveles del slider mobile: de 16avos (zoom in) a la Final (todo el cuadro). */
const MOBILE_LEVELS: (Zoom & { round: KoRound; label: string; bars: number })[] = [
  { round: "R32", label: "16avos", card: "w-32", conn: "w-4", line: "w-2", text: "text-[11px]", showName: true, showMeta: true, bars: 5 },
  { round: "R16", label: "Octavos", card: "w-28", conn: "w-4", line: "w-2", text: "text-[10px]", showName: true, showMeta: true, bars: 4 },
  { round: "QF", label: "Cuartos", card: "w-24", conn: "w-3", line: "w-2", text: "text-[10px]", showName: false, showMeta: true, bars: 3 },
  { round: "SF", label: "Semis", card: "w-20", conn: "w-3", line: "w-2", text: "text-[9px]", showName: false, showMeta: false, bars: 2 },
  { round: "F", label: "Final", card: "w-14", conn: "w-2", line: "w-1", text: "text-[9px]", showName: false, showMeta: false, bars: 0 },
];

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

function MatchCard({ m, zoom }: { m: ResolvedKoMatch; zoom: Zoom }) {
  const r = m.result;
  return (
    <motion.div
      layout
      data-round={m.round}
      transition={{ type: "spring", stiffness: 320, damping: 34 }}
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
}: {
  id: string;
  byId: Record<string, ResolvedKoMatch>;
  zoom: Zoom;
  // Contenido anclado debajo del cruce (lo usa la raíz para colgar el 3er puesto
  // bajo la final sin descentrar el conector).
  below?: ReactNode;
}) {
  const m = byId[id];
  if (!m) return null;
  const kids = childrenOf(id);

  if (!kids) {
    return (
      <div className="flex items-center">
        <MatchCard m={m} zoom={zoom} />
      </div>
    );
  }

  return (
    <div className="flex items-stretch">
      {/* Los dos cruces que alimentan a este */}
      <div className="flex flex-col">
        <div className="flex flex-1 items-center">
          <Node id={kids[0]} byId={byId} zoom={zoom} />
        </div>
        <div className="flex flex-1 items-center">
          <Node id={kids[1]} byId={byId} zoom={zoom} />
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
          <MatchCard m={m} zoom={zoom} />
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
  // Mobile arranca en 16avos (zoom in, como el video). Desktop no lo usa.
  const [levelIdx, setLevelIdx] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);

  const level = MOBILE_LEVELS[levelIdx];

  // En mobile, al cambiar de ronda hacemos scroll para centrar esa columna.
  useEffect(() => {
    if (isDesktop !== false) return;
    const c = scrollRef.current;
    if (!c) return;
    const el = c.querySelector(`[data-round="${level.round}"]`) as HTMLElement | null;
    if (!el) return;
    const cRect = c.getBoundingClientRect();
    const eRect = el.getBoundingClientRect();
    const delta = eRect.left - cRect.left - (c.clientWidth - eRect.width) / 2;
    c.scrollBy({ left: delta, behavior: "smooth" });
  }, [levelIdx, isDesktop, level.round]);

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

  // MOBILE: slider con rondas rotuladas arriba de los controles de densidad.
  return (
    <LayoutGroup>
      <div className="mb-4">
        {/* Labels de ronda, alineadas con cada notch (como el bracket de @stephmouss). */}
        <div className="mb-1 grid grid-cols-5 gap-1 text-center text-[10px] font-bold leading-tight">
          {MOBILE_LEVELS.map((l, i) => (
            <span key={l.round} className={i === levelIdx ? "text-primary" : "text-muted"}>
              {l.label}
            </span>
          ))}
        </div>
        {/* Track de densidad con el notch activo resaltado (el "handle"). */}
        <div className="grid grid-cols-5 gap-1 rounded-xl border border-border bg-surface p-1">
          {MOBILE_LEVELS.map((l, i) => (
            <button
              key={l.round}
              type="button"
              onClick={() => setLevelIdx(i)}
              aria-label={`Ver ${l.label}`}
              aria-pressed={i === levelIdx}
              className={`flex h-9 items-center justify-center rounded-lg transition ${
                i === levelIdx ? "bg-primary shadow-sm" : "hover:bg-background/60"
              }`}
            >
              <ZoomIcon bars={l.bars} active={i === levelIdx} />
            </button>
          ))}
        </div>
      </div>

      <div ref={scrollRef} className="overflow-x-auto pb-2">
        <BracketTree byId={byId} third={third} zoom={level} />
      </div>
    </LayoutGroup>
  );
}
