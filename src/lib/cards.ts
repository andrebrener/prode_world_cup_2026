// Modo Diversión — motor de cartas v2 (solo server / lógica pura).
//
// No hay cron: el "azar" del sorteo diario es determinístico por
// (prode, participante, fecha) — reclamar solo persiste el resultado, y refrescar
// la página no re-sortea. El día cambia a medianoche de America/Mexico_City
// (misma convención que el deadline de pronósticos).
//
// Las cartas NUNCA tocan pronósticos (son globales entre prodes): todos los
// efectos se resuelven al calcular la tabla del prode (queries.getLeaderboard).
//
// Las cartas de día valen para TODA su jornada (huso de México): cubren todos
// los partidos del día, hayan arrancado o no al jugarla. El día al que se atan
// se fija al jugarlas (bindDay) y queda guardado; el efecto se recalcula siempre
// sobre los resultados actuales (puede aplicar retroactivo dentro del día).

import { createHash } from "crypto";
import { MATCHES, SCORING, teamName, teamFlag } from "./fixtures";
import { KO_MATCHES, KO_MATCHES_BY_ID, ROUND_LABEL, koKickoff } from "./bracket";
import {
  CARD_CATALOG,
  RARITY_WEIGHTS,
  ALL_CARDS,
  DEFAULT_DECK,
  DEFAULT_FUN_CONFIG,
  HELD_PLAY_WINDOW_MS,
  LATE_CLAIM_PENALTY,
  type CardDef,
  type CardRarity,
  type CardType,
  type FunConfig,
  type FunMatchOption,
  type PositionalDraw,
} from "./cardCatalog";

/** IDs de partidos de eliminatoria (para distinguir el piso de puntos por fase). */
const KO_IDS = new Set(KO_MATCHES.map((m) => m.id));

/** Piso de puntos de un partido: lo que da acertar el resultado (3 grupos / 4 eliminatoria). */
const matchFloor = (id: string): number =>
  KO_IDS.has(id) ? SCORING.knockout.winner : SCORING.outcome;

export const FUN_TZ = "America/Mexico_City";

/** Fecha (yyyy-mm-dd) del "día de sorteo" actual, en el huso del torneo. */
export function funToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: FUN_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

// ---------- Sorteo diario determinístico ----------

function roll(parts: string[], max: number): number {
  const h = createHash("sha256").update(parts.join("|")).digest();
  // 32 bits alcanzan: el sesgo de módulo es despreciable para max chicos.
  return h.readUInt32BE(0) % max;
}

/** Elige un elemento de un balde de forma uniforme (todas las cartas, misma chance). */
function pickFromBucket<T>(options: T[], parts: string[]): T {
  return options[roll([...parts, "carta"], options.length)];
}

// ---------- Mazo de un prode: carta sorteable ----------

/**
 * Carta resuelta del mazo de un prode: la MECÁNICA (spec/kind/target/window/…)
 * viene del registro en código, lo cosmético (nombre/emoji/descripción/rareza)
 * de la fila del mazo, y `defId` apunta a esa fila (para guardarla en fun_cards).
 */
export type DrawnCard = CardDef & { defId: string; restrictedTargetId: string | null };

/** Fila del mazo tal como vive en la DB (lo que necesita resolveDeck). */
export type DeckRow = {
  id: string;
  mechanic: string;
  name: string;
  emoji: string;
  description: string;
  rarity: string;
  /** Blanco fijo (config del admin): si está, la carta solo se le tira a esta persona. */
  restrictedTargetId?: string | null;
};

/**
 * Pisa el PositionalDraw del catálogo con los valores configurables del prode:
 * Remontada (últimos N), Golpe al Podio (del 2º al Nº puesto) y la probabilidad
 * (1 en X) de las tres posicionales. minPlayers se deriva para que siempre quede al
 * menos un jugador fuera del rango. El resto del draw (fromBottom, etc.) no se toca.
 */
function applyPositionalConfig(card: DrawnCard, cfg: FunConfig): PositionalDraw | undefined {
  const p = card.positional;
  if (!p) return undefined;
  const pc = cfg.positional;
  switch (card.type) {
    case "caparazon":
      return { ...p, oddsDenom: pc.caparazonOdds };
    case "golpe":
      // Del 2º (rank 1) hasta el Nº puesto (rank N-1), contando desde arriba.
      return {
        ...p,
        ranks: Array.from({ length: Math.max(0, pc.golpePodioN - 1) }, (_, i) => i + 1),
        minPlayers: pc.golpePodioN,
        oddsDenom: pc.golpeOdds,
      };
    case "remontada":
      // Los últimos N, contando desde el fondo (rank 0 = último).
      return {
        ...p,
        ranks: Array.from({ length: pc.remontadaBottomN }, (_, i) => i),
        minPlayers: pc.remontadaBottomN + 1,
        oddsDenom: pc.remontadaOdds,
      };
    default:
      return p;
  }
}

/**
 * Resuelve filas del mazo con su mecánica del registro. Ignora mecánicas
 * desconocidas. Aplica la config posicional del prode (puestos + probabilidad de las
 * cartas posicionales); sin config usa los valores oficiales del catálogo.
 */
export function resolveDeck(rows: DeckRow[], config: FunConfig = DEFAULT_FUN_CONFIG): DrawnCard[] {
  const out: DrawnCard[] = [];
  for (const r of rows) {
    const base = CARD_CATALOG[r.mechanic as CardType];
    if (!base) continue;
    const card: DrawnCard = {
      ...base,
      name: r.name,
      emoji: r.emoji,
      description: r.description,
      rarity: r.rarity as CardRarity,
      defId: r.id,
      restrictedTargetId: r.restrictedTargetId ?? null,
    };
    card.positional = applyPositionalConfig(card, config);
    out.push(card);
  }
  return out;
}

// "extra" va al final pero nunca se sortea por acá: las posicionales se excluyen del
// balde por rareza (ver pickDailyCard), así que el sorteo normal nunca cae en "extra".
const RARITY_ORDER: CardRarity[] = ["comun", "rara", "legendaria", "maldicion", "extra"];

/**
 * Cuánto encogen las rarezas neutrales (común/rara) hacia los extremos de la tabla,
 * para hacerle lugar al boost de maldición/legendaria. 0 = no se tocan (el sesgo
 * vive solo en leg/mal y casi no se siente porque común domina); 1 = se anulan en
 * el extremo.
 */
const KARMA_NEUTRAL_SHRINK = 0.25;

/**
 * Cuánto se inclina el eje legendaria/maldición por posición. 1 = el viejo
 * comportamiento brutal (líder: maldición ×2 y legendaria ANULADA del todo); 0 =
 * sin sesgo en ese eje. Lo bajamos a 0.5 porque anularle la legendaria al líder
 * hacía que sacar carta fuera -EV puro (todo downside, nada que ganar) y convenía
 * NO jugar para no comerte la maldición. Con 0.5 el líder conserva un tiro a
 * legendaria (~5%) y la maldición sube con tope (~27%, no ~30%+): sacar carta
 * vuelve a ser una apuesta, no un autocastigo. (La otra mitad del arreglo es el
 * auto-maldición de los que no sacan, ver funSweep.ts.)
 */
const KARMA_LEGMAL_STRENGTH = 0.5;

/**
 * Karma de CARTAS: cuánto inclina el eje leg/mal el haberse beneficiado de la timba
 * (cartas + racha). El sorteo recibe un `luckScore` en [-1, 1] = cuánto se infló el
 * jugador con la capa Fun (Total − Puro) RELATIVO al grupo: +1 = el que más se
 * benefició, -1 = al que más lo perjudicó, 0 = en la media. Va sumado al sesgo de
 * tabla (no lo reemplaza): así el puntero que llegó por timba se come más maldición
 * que el que llegó por buen ojo (Puro alto, luckScore bajo). 0 = sin sesgo por
 * cartas. Simétrico con el de tabla.
 */
const KARMA_CARDS_STRENGTH = 0.5;

/**
 * Tope del tilt combinado (tabla + cartas). Sin tope, un puntero MUY inflado por
 * cartas llegaría a tilt 1 y le anularía la legendaria del todo (puro downside, el
 * problema que KARMA_LEGMAL_STRENGTH vino a arreglar). Con 0.9: incluso en el peor
 * caso conserva ~10% de su legendaria (sigue siendo una apuesta) y la maldición no
 * pasa de ×1.9.
 */
const KARMA_TILT_CAP = 0.9;

/**
 * Karma: sesga los pesos de rareza por posición de tabla Y por cuánto se benefició
 * de las cartas/racha (luckScore, ver arriba). `rank` es 0-based (0 = 1ro de la
 * tabla) sobre `total` jugadores. Gradiente parejo de tabla: hacia el líder sube
 * maldición y baja legendaria; hacia el último al revés; el medio queda igual. A eso
 * se le SUMA el eje de cartas (el inflado por timba → más maldición). Las neutrales
 * (común/rara) se achican según la fuerza del sesgo combinado para que se sienta (si
 * no, común se come casi toda la probabilidad). El eje leg/mal va atenuado por las
 * STRENGTH y con tope KARMA_TILT_CAP para que nunca quede puro downside. Con 1
 * jugador y sin sesgo de cartas no hay karma.
 */
export function karmaWeights(
  weights: Record<CardRarity, number>,
  rank: number,
  total: number,
  luckScore = 0, // [-1, 1] relativo al grupo; 0 = sin sesgo por cartas
): Record<CardRarity, number> {
  if (total <= 1 && luckScore === 0) return weights;
  const t = total > 1 ? Math.max(0, Math.min(1, rank / (total - 1))) : 0.5; // 0 = arriba, 1 = abajo
  const sTable = total > 1 ? 1 - 2 * t : 0; // +1 líder, -1 último, 0 medio
  const tiltTable = sTable * KARMA_LEGMAL_STRENGTH; // eje leg/mal por posición, atenuado
  const tiltCards = Math.max(-1, Math.min(1, luckScore)) * KARMA_CARDS_STRENGTH; // por timba
  const tilt = Math.max(-KARMA_TILT_CAP, Math.min(KARMA_TILT_CAP, tiltTable + tiltCards)); // suma con tope
  // Neutrales: se achican con la fuerza del sesgo combinado. Calibrado para que con
  // solo karma de tabla en el extremo (|tilt| = KARMA_LEGMAL_STRENGTH) el encogido
  // sea exactamente KARMA_NEUTRAL_SHRINK, como antes.
  const shrink = Math.max(0, 1 - KARMA_NEUTRAL_SHRINK * (Math.abs(tilt) / KARMA_LEGMAL_STRENGTH));
  return {
    comun: Math.max(0, weights.comun * shrink),
    rara: Math.max(0, weights.rara * shrink),
    legendaria: Math.max(0, weights.legendaria * (1 - tilt)),
    maldicion: Math.max(0, weights.maldicion * (1 + tilt)),
    // "extra" no participa del sorteo por rareza: el karma no lo toca.
    extra: Math.max(0, weights.extra),
  };
}

/**
 * Sorteo diario sobre el mazo de un prode. Determinístico por (pool, jugador, fecha).
 * Un solo nivel: sortea una rareza según los pesos de config y después una carta
 * uniforme dentro de esa rareza. Las sociales (apodo/foto/mensaje/borrón) NO tienen
 * tramo aparte: son cartas comunes más, se sortean por su rareza como cualquier otra.
 * Respeta el enable/disable (el deck ya viene filtrado) y tolera baldes vacíos (un
 * prode puede deshabilitar toda una rareza). Devuelve null si el mazo quedó vacío.
 *
 * Si `config.karmaTabla` está prendido y se pasa `pos` (posición en la tabla), los
 * pesos de rareza se sesgan por posición Y por `pos.luckScore` (cuánto se benefició
 * de cartas/racha relativo al grupo; ver karmaWeights). Sin `pos`, o con el karma
 * apagado, usa los pesos tal cual.
 */
export function pickDailyCard(
  seed: { poolId: string; participantId: string; date: string; salt?: string | null },
  deck: DrawnCard[],
  config: FunConfig,
  pos?: { rank: number; total: number; luckScore?: number },
): DrawnCard | null {
  if (deck.length === 0) return null;
  // La semilla del día (si hay snapshot) entra al seed: el sorteo deja de ser
  // pre-calculable días antes sin perder reproducibilidad (queda guardada).
  const parts = seed.salt
    ? [seed.poolId, seed.participantId, seed.date, seed.salt]
    : [seed.poolId, seed.participantId, seed.date];
  const pickFrom = (opts: DrawnCard[]) => pickFromBucket(opts, parts);

  // Pesos de rareza: con karma prendido y posición conocida, sesgados por la tabla
  // (posición) y por la timba (luckScore).
  const weights =
    config.karmaTabla && pos
      ? karmaWeights(config.weights, pos.rank, pos.total, pos.luckScore ?? 0)
      : config.weights;

  // Las posicionales (Caparazón/Golpe) NO entran al balde por rareza: tienen su
  // propia compuerta por puesto (pickPositionalCard). Acá se las saca del sorteo.
  const normal = deck.filter((c) => !c.positional);
  if (normal.length === 0) return null;

  // Sorteo por rareza, solo entre las rarezas presentes y con sus pesos de config.
  const present = RARITY_ORDER.filter((r) => normal.some((c) => c.rarity === r));
  if (present.length === 0) return null;
  const total = present.reduce((a, r) => a + (weights[r] ?? 0), 0);
  let rarity: CardRarity;
  if (total > 0) {
    let acc = roll([...parts, "rareza"], total);
    rarity = present[present.length - 1];
    for (const r of present) {
      acc -= weights[r] ?? 0;
      if (acc < 0) {
        rarity = r;
        break;
      }
    }
  } else {
    // Todos los pesos presentes en 0: repartí parejo entre las rarezas presentes.
    rarity = present[roll([...parts, "rareza"], present.length)];
  }
  return pickFrom(normal.filter((c) => c.rarity === rarity));
}

/**
 * Sorteo POSICIONAL: la carta que le cae a `pos.rank` (si alguna). Determinístico
 * por (prode, jugador, fecha, mecánica). Para cada carta posicional del mazo cuyo
 * `ranks` incluya el puesto del jugador (y con el prode al menos en `minPlayers`),
 * tira 1/`oddsDenom`; devuelve la primera que pega, en orden de mazo. Independiente
 * de los pesos de rareza y del Karma de Tabla. null si no le toca ninguna.
 *
 * Corre ANTES de pickDailyCard: si pega, reemplaza la carta normal del día. Como
 * son maldiciones, el que no reclama igual se las come (funSweep.autoCurseUnclaimed).
 */
export function pickPositionalCard(
  seed: { poolId: string; participantId: string; date: string; salt?: string | null },
  deck: DrawnCard[],
  pos: { rank: number; total: number },
): DrawnCard | null {
  // Misma semilla del día que pickDailyCard: la compuerta posicional (Caparazón/
  // Golpe/Remontada) deja de ser pre-calculable, pero reclamo y barrido —que usan
  // la misma fila guardada— siguen dando idéntico, así que no se puede esquivar.
  const parts = seed.salt
    ? [seed.poolId, seed.participantId, seed.date, seed.salt]
    : [seed.poolId, seed.participantId, seed.date];
  for (const card of deck) {
    const p = card.positional;
    if (!p) continue;
    if (pos.total < p.minPlayers) continue;
    // `fromBottom`: el puesto se mide desde el fondo (0 = último). Si no, desde arriba.
    const effRank = p.fromBottom ? pos.total - 1 - pos.rank : pos.rank;
    if (!p.ranks.includes(effRank)) continue;
    if (roll([...parts, "posicional", card.type], p.oddsDenom) === 0) return card;
  }
  return null;
}

/** Mazo oficial ya resuelto (para el wrapper de back-compat y los tests). */
const DEFAULT_DECK_RESOLVED: DrawnCard[] = resolveDeck(
  DEFAULT_DECK.map((d) => ({ id: d.mechanic, ...d })),
);

/**
 * Carta del día con el mazo y la config OFICIALES (kbarulo). Determinística.
 * Para el sorteo real por prode, usá pickDailyCard con el mazo y la config del prode.
 */
export function dailyCard(poolId: string, participantId: string, date: string): DrawnCard {
  return pickDailyCard({ poolId, participantId, date }, DEFAULT_DECK_RESOLVED, DEFAULT_FUN_CONFIG)!;
}

/** Probabilidad efectiva de cada carta en el sorteo diario (sobre 100), con el mazo oficial. */
export function cardOdds(): Record<CardType, number> {
  const odds = {} as Record<CardType, number>;

  // Un solo nivel: cada rareza pesa weight/total y se reparte uniforme entre sus cartas.
  // Las posicionales no entran al balde por rareza (tienen su propia compuerta), así
  // que quedan fuera de estas odds.
  const totalWeight = Object.values(RARITY_WEIGHTS).reduce((a, b) => a + b, 0);
  for (const rarity of Object.keys(RARITY_WEIGHTS) as CardRarity[]) {
    const options = ALL_CARDS.filter((c) => c.rarity === rarity && !c.positional);
    for (const c of options) {
      odds[c.type] = (100 * RARITY_WEIGHTS[rarity]) / (totalWeight * options.length);
    }
  }
  return odds;
}

/**
 * Resultado random del Caldeador para un partido. Determinístico por
 * (carta, partido) — no cambia entre refreshes. Goles con distribución
 * futbolera: 0 y 1 frecuentes, 4 es milagro.
 */
export function caldeadorScore(
  cardId: string,
  matchId: string,
): { homeGoals: number; awayGoals: number } {
  const GOAL_WEIGHTS = [28, 34, 22, 11, 5]; // 0..4
  const pick = (salt: string) => {
    const n = roll([cardId, matchId, salt], 100);
    let acc = 0;
    for (let g = 0; g < GOAL_WEIGHTS.length; g++) {
      acc += GOAL_WEIGHTS[g];
      if (n < acc) return g;
    }
    return 0;
  };
  return { homeGoals: pick("local"), awayGoals: pick("visitante") };
}

/** Pronóstico random completo del Caldeador para un cruce de llaves. */
export function caldeadorKoPred(
  cardId: string,
  matchId: string,
  home: string,
  away: string,
): { homeGoals: number; awayGoals: number; advance: string } {
  const s = caldeadorScore(cardId, matchId);
  const advance =
    s.homeGoals > s.awayGoals
      ? home
      : s.awayGoals > s.homeGoals
        ? away
        : roll([cardId, matchId, "penales"], 2) === 0
          ? home
          : away;
  return { ...s, advance };
}

// ---------- Calendario unificado (grupos + llaves) ----------

export type ScheduledMatch = { id: string; kickoff: string };

// El calendario es estático (fixtures + KO_SCHEDULE son constantes): lo armamos una
// sola vez. Lo consultan el sorteo, el barrido y —por carta— el motor de puntos.
let SCHEDULE_CACHE: ScheduledMatch[] | null = null;

/** Todos los partidos del torneo (72 de grupos + 32 de llaves) ordenados por kickoff. */
export function fullSchedule(): ScheduledMatch[] {
  if (SCHEDULE_CACHE) return SCHEDULE_CACHE;
  const group: ScheduledMatch[] = MATCHES.map((m) => ({ id: m.id, kickoff: m.kickoff }));
  const ko: ScheduledMatch[] = KO_MATCHES.flatMap((m) => {
    const k = koKickoff(m.id);
    return k ? [{ id: m.id, kickoff: k }] : [];
  });
  SCHEDULE_CACHE = [...group, ...ko].sort(
    (a, b) =>
      new Date(a.kickoff).getTime() - new Date(b.kickoff).getTime() ||
      a.id.localeCompare(b.id),
  );
  return SCHEDULE_CACHE;
}

/**
 * Kickoff (ms epoch) del primer partido de un día (huso MX), o null si ese día no
 * tiene partidos. `fullSchedule()` viene ordenado por kickoff, así que el primero
 * que caiga en el día es el más temprano.
 */
export function firstKickoffOfDay(
  date: string,
  schedule: ScheduledMatch[] = fullSchedule(),
): number | null {
  const m = schedule.find((s) => matchDay(s.kickoff) === date);
  return m ? new Date(m.kickoff).getTime() : null;
}

/**
 * ¿El día (yyyy-mm-dd, huso MX) tiene algún partido? En un día de descanso no hay
 * carta: no se puede sacar (y el barrido tampoco maldice a nadie, ver funSweep).
 */
export function hasMatchesOnDay(
  date: string,
  schedule: ScheduledMatch[] = fullSchedule(),
): boolean {
  return schedule.some((s) => matchDay(s.kickoff) === date);
}

/** Día calendario siguiente a un yyyy-mm-dd (aritmética pura, sin huso). */
function nextCalendarDay(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

/**
 * Días de descanso (sin partidos, huso MX) del torneo hasta `today` inclusive,
 * desde el primer día con partido en adelante. Para marcarlos en el libro de pases:
 * los días de descanso no tienen jugadas, así que sin esto no aparecerían.
 */
export function restDaysUntil(
  today: string,
  schedule: ScheduledMatch[] = fullSchedule(),
): string[] {
  const matchDays = new Set(schedule.map((s) => matchDay(s.kickoff)));
  const first = [...matchDays].sort()[0];
  if (!first || today < first) return [];
  const out: string[] = [];
  for (let d = first; d <= today; d = nextCalendarDay(d)) {
    if (!matchDays.has(d)) out.push(d);
  }
  return out;
}

/**
 * Día (yyyy-mm-dd, huso MX) desde el que rige la regla anti-cagón. Antes de esta fecha
 * sacar tarde no penalizaba (ni existía la regla), así que NO reclasificamos las cartas
 * viejas: si lo hiciéramos, ~50 cartas de todo el torneo comerían un -5 retroactivo
 * injusto (las sacaron cuando era gratis). Solo cuenta de acá en adelante.
 */
export const ANTI_CAGON_START_DAY = "2026-07-03";

/**
 * ¿La carta se reclamó tarde? = se sacó el MISMO día MX de su sorteo y DESPUÉS de que
 * arrancó el primer partido de esa jornada. El "mismo día" descarta las cartas que
 * inserta el barrido nocturno (auto-maldición/autotiro), cuyo `drawnAt` cae la mañana
 * siguiente y no son un reclamo tardío del jugador. Y solo desde `ANTI_CAGON_START_DAY`:
 * lo sacado antes del lanzamiento no se penaliza retroactivamente.
 */
export function claimedLate(
  drawDate: string,
  drawnAt: Date,
  schedule: ScheduledMatch[] = fullSchedule(),
): boolean {
  if (drawDate < ANTI_CAGON_START_DAY) return false;
  if (funToday(drawnAt) !== drawDate) return false;
  const first = firstKickoffOfDay(drawDate, schedule);
  return first != null && drawnAt.getTime() >= first;
}

/** ¿Se venció la ventana de 10 min para jugar una carta que salió pidiendo elección? */
export function heldExpired(drawnAt: Date, now: Date = new Date()): boolean {
  return now.getTime() - drawnAt.getTime() > HELD_PLAY_WINDOW_MS;
}

/**
 * Partidos elegibles para el Honguito: los del DÍA al que se ata la carta (hoy
 * si quedan partidos, si no el próximo día con partidos) que todavía no
 * arrancaron, con etiqueta legible (equipos en grupos, ronda en eliminatoria).
 */
export function pickableMatches(now: Date = new Date()): FunMatchOption[] {
  const matchById = new Map(MATCHES.map((m) => [m.id, m]));
  const schedule = fullSchedule();
  const day = bindDay(now, schedule);
  if (!day) return [];
  return schedule
    .filter((m) => new Date(m.kickoff).getTime() > now.getTime() && matchDay(m.kickoff) === day)
    .map((m) => {
      const g = matchById.get(m.id);
      if (g) {
        return {
          id: m.id,
          label: `${teamFlag(g.homeCode)} ${teamName(g.homeCode)} vs ${teamName(g.awayCode)} ${teamFlag(g.awayCode)}`,
          sub: `Grupo ${g.group}`,
          kickoff: m.kickoff,
        };
      }
      const ko = KO_MATCHES_BY_ID[m.id];
      return {
        id: m.id,
        label: ko ? ROUND_LABEL[ko.round] : `Partido ${m.id}`,
        sub: "Eliminatoria",
        kickoff: m.kickoff,
      };
    });
}

/** Próximo partido que todavía no arrancó (las cartas de partido apuntan acá). */
export function nextMatchAfter(
  now: Date,
  schedule: ScheduledMatch[] = fullSchedule(),
): ScheduledMatch | null {
  return schedule.find((m) => new Date(m.kickoff).getTime() > now.getTime()) ?? null;
}

/**
 * Día (yyyy-mm-dd, huso MX) de un partido del calendario. Los kickoffs vienen
 * con offset de la sede; acá los normalizamos al huso del torneo.
 */
export function matchDay(kickoffIso: string): string {
  return funToday(new Date(kickoffIso));
}

/** Partidos de un día que todavía no arrancaron a la hora dada. */
export function dayMatchesAfter(
  date: string,
  now: Date,
  schedule: ScheduledMatch[] = fullSchedule(),
): ScheduledMatch[] {
  return schedule.filter(
    (m) => matchDay(m.kickoff) === date && new Date(m.kickoff).getTime() > now.getTime(),
  );
}

/**
 * Día al que se ata una carta de día: hoy si todavía quedan partidos por
 * arrancar; si no, el próximo día con partidos. (Con jugada obligada no puede
 * haber cartas muertas por reclamar de noche.)
 */
export function bindDay(now: Date, schedule: ScheduledMatch[] = fullSchedule()): string | null {
  const today = funToday(now);
  if (dayMatchesAfter(today, now, schedule).length > 0) return today;
  const next = nextMatchAfter(now, schedule);
  return next ? matchDay(next.kickoff) : null;
}

// ---------- Jugar una carta: validación ----------

export type PlayInput = {
  cardType: CardType;
  ownerId: string;
  /** Víctima, para target "other". */
  targetId: string | null;
  now: Date;
  memberIds: string[];
  /** id del Anulo mufa activo de la víctima, si tiene (solo ataques bloqueables). */
  targetShieldCardId: string | null;
  /** id del Espejito rebotín activo de la víctima, si tiene. */
  targetMirrorCardId: string | null;
  /** Partido elegido por el dueño (solo cartas con input "partido", ej. Honguito). */
  chosenMatchId?: string | null;
  schedule?: ScheduledMatch[];
};

export type PlayOutcome =
  | {
      ok: true;
      effectMatchId: string | null;
      effectDate: string | null;
      /** El ataque dio contra un Anulo mufa secreto de la víctima: se anula. */
      blocked: boolean;
      /** El ataque dio contra un Espejito secreto: rebota al que lo tiró. */
      reflected: boolean;
    }
  | { ok: false; error: string };

// Sin regla de 1 efecto: los efectos STACKEAN en orden de jugada (los ceros
// ganan siempre). Con jugada obligada y mazo random nadie arma pile-ons a
// propósito. Las defensas son del día: un Anulo mufa cubre TODOS los ataques de
// su jornada sin gastarse (no hace falta apilar escudos).
export function resolvePlay(input: PlayInput): PlayOutcome {
  const def = CARD_CATALOG[input.cardType];
  if (!def) return { ok: false, error: "Carta desconocida." };
  if (def.kind === "curse") return { ok: false, error: "Las maldiciones se aplican solas." };

  if (def.target === "other") {
    if (!input.targetId) return { ok: false, error: "Elegí una víctima." };
    if (input.targetId === input.ownerId)
      return { ok: false, error: "No te podés atacar a vos mismo." };
    if (!input.memberIds.includes(input.targetId))
      return { ok: false, error: "La víctima no está en este prode." };
  } else if (input.targetId && input.targetId !== input.ownerId) {
    return { ok: false, error: "Esta carta no lleva víctima." };
  }

  // Las defensas son SECRETAS: a alguien con escudo/espejito puesto hoy igual le
  // podés tirar (no figura como intocable). El ataque SALE y se resuelve en el
  // acto contra su defensa — un espejito lo rebota al que lo tiró, un escudo lo
  // anula. El que tira se entera recién al tirarla; el grupo, cuando ve el rebote
  // en el libro de pases. (Las sociales —apodo/foto/micrófono— no son ataques: la
  // defensa no las toca.) La defensa retroactiva (ataques YA recibidos) se sigue
  // resolviendo al jugar la defensa, en executePlay.
  let blocked = false;
  let reflected = false;
  if (
    def.kind === "attack" &&
    def.blockable &&
    input.targetId &&
    input.targetId !== input.ownerId
  ) {
    if (input.targetMirrorCardId) reflected = true;
    else if (input.targetShieldCardId) blocked = true;
  }

  const bound = bindWindow(def, input);
  if (!bound.ok) return bound;
  return { ok: true, effectMatchId: bound.effectMatchId, effectDate: bound.effectDate, blocked, reflected };
}

/** Tipos de ataque bloqueables: contra estos saltan escudo y espejito. */
export const BLOCKABLE_ATTACKS: CardType[] = ALL_CARDS.filter(
  (d) => d.kind === "attack" && d.blockable,
).map((d) => d.type);

/** Fila mínima de un ataque recibido, para el matching de la defensa retroactiva. */
export type RetroAttackRow = {
  id: string;
  cardType: CardType;
  status: string;
  reflected: boolean;
  effectDate: string | null;
  playedAt: Date | null;
  targetParticipantId: string | null;
};

/**
 * Ataques que una defensa (escudo/espejito) de `jornada` jugada por `defenderId`
 * anula/rebota retroactivamente: bloqueables, dirigidos a él, en estado "played",
 * todavía no rebotados, de esa misma jornada. La jornada de un ataque es su
 * effectDate; los instantáneos sin día (pedo) se atan por la jornada en que se
 * jugaron (bindDay del playedAt). Pura y determinística (sin tocar DB).
 */
export function retroDefenseTargets(
  rows: RetroAttackRow[],
  defenderId: string,
  jornada: string,
  schedule: ScheduledMatch[] = fullSchedule(),
): string[] {
  const blockable = new Set<CardType>(BLOCKABLE_ATTACKS);
  return rows
    .filter((c) => {
      if (c.targetParticipantId !== defenderId) return false;
      if (c.status !== "played") return false;
      if (c.reflected) return false; // ya rebotado: no se toca de nuevo
      if (!blockable.has(c.cardType)) return false;
      const aj = c.effectDate ?? (c.playedAt ? bindDay(c.playedAt, schedule) : null);
      return aj === jornada;
    })
    .map((c) => c.id);
}

/** Ata la carta a su ventana: próximo partido, o próximo día con partidos. */
function bindWindow(
  def: CardDef,
  input: PlayInput,
):
  | { ok: true; effectMatchId: string | null; effectDate: string | null }
  | { ok: false; error: string } {
  const schedule = input.schedule ?? fullSchedule();

  if (def.window === "match") {
    // El Honguito (input "partido") se ata al partido que el dueño eligió, siempre
    // que sea del DÍA de la carta y no haya arrancado. Sin elección, cae al
    // próximo partido como las demás.
    if (def.input === "partido" && input.chosenMatchId) {
      const chosen = schedule.find((m) => m.id === input.chosenMatchId);
      if (!chosen) return { ok: false, error: "Ese partido no existe." };
      if (new Date(chosen.kickoff).getTime() <= input.now.getTime())
        return { ok: false, error: "Ese partido ya arrancó. Elegí uno que no haya empezado." };
      const day = bindDay(input.now, schedule);
      if (day && matchDay(chosen.kickoff) !== day)
        return { ok: false, error: "El honguito va a un partido del día de la carta." };
      return { ok: true, effectMatchId: chosen.id, effectDate: null };
    }
    const next = nextMatchAfter(input.now, schedule);
    if (!next) return { ok: false, error: "No quedan partidos por jugarse." };
    return { ok: true, effectMatchId: next.id, effectDate: null };
  }

  if (def.window === "day") {
    // La carta de día vale para el día en que se juega (= su día de sorteo),
    // siempre. No rolea al próximo día con partidos: si los de hoy ya arrancaron,
    // igual aplica a ellos. Así nunca se apilan dos cartas de día en la misma
    // jornada (un solo sorteo por día ⇒ un solo efecto de día por día).
    return { ok: true, effectMatchId: null, effectDate: funToday(input.now) };
  }

  return { ok: true, effectMatchId: null, effectDate: null };
}

// ---------- Resolución de efectos sobre los puntos ----------

export type PlayedCardEffect = {
  id: string;
  cardType: CardType;
  ownerId: string;
  targetId: string | null;
  effectMatchId: string | null;
  effectDate: string | null;
  reflected: boolean;
  playedAt: Date;
  /**
   * Alcance de día configurado por el admin en la carta del mazo (cardDefs.dayScope),
   * para las cartas negativas de ventana "day". "first_of_day" = el efecto pega solo
   * al primer partido de la jornada en vez de a todos. Ausente / "all_of_day" = default
   * (todos los partidos del día). Lo respetan los outcomes que barren el día (zero_day,
   * steal_day_points) vía `scopedDayIds`.
   */
  dayScope?: "first_of_day" | "all_of_day";
  /**
   * Monto congelado que vive en el payload de la carta, no en el spec. Lo usan los
   * outcomes que calculan su monto al jugarse: `frozen_penalty` (Caparazón Azul, lo
   * resta), `frozen_delta` (Baño de realidad, lo suma con signo) y `frozen_swap`
   * (Game is game, D = total víctima − total dueño: se lo suma al dueño y se lo resta
   * a la víctima). Ausente en el resto de las cartas.
   */
  flatPenalty?: number;
  /**
   * La carta se reclamó tarde (después de que arrancó el primer partido de su día de
   * sorteo): se le descuenta un plano al dueño (monto configurable por prode, ver
   * `opts.lateClaimPenalty`). Lo deriva `toEffect` con `claimedLate`.
   */
  late?: boolean;
};

/** matchId → puntos del miembro en ese partido. */
export type MatchPointsMap = Record<string, number>;

export type StreakOverride = "protect" | "skip" | "break";

export type FunEffects = {
  /** Puntos por partido DESPUÉS de aplicar cartas (por miembro). */
  points: Record<string, MatchPointsMap>;
  /** Ajustes planos (robos, snapshots, maldiciones de puntos): ±puntos por miembro. */
  flat: Record<string, number>;
  /**
   * Robo desglosado por partido, para mostrarlo en la vista por partido (el ladrón
   * ve "+X robado a Fulano" en cada partido del que sacó tajada). Clave
   * `${ladrónId}:${matchId}` → lista de {victimId, amount}. Solo robos reales
   * (no el autotiro, que es daño propio). El total coincide con el flat del ladrón.
   */
  stolen: Record<string, { victimId: string; amount: number }[]>;
  /** Delta total por cartas (modificadores + planos) por miembro, para mostrar. */
  delta: Record<string, number>;
  /**
   * Delta partido en dos, para distinguir "tus cartas" de "lo que te mandaron":
   * - `selfDelta`: lo que movieron las cartas que jugaste vos (buffs, maldiciones
   *   propias, robos a otros, el lado bueno de un swap/pedo) — todo lo que te tocó
   *   por tu propia mano. Los ataques rebotados (espejito) vuelven al que los tiró,
   *   así que cuentan como suyos acá.
   * - `atkDelta`: lo que te movieron los ataques de OTROS sobre tu puntaje (mufa,
   *   caído, robo, el lado feo de un swap/pedo que te tiraron). `selfDelta + atkDelta
   *   === delta`.
   */
  selfDelta: Record<string, number>;
  atkDelta: Record<string, number>;
  /** Partidos a los que el VAR sumó +2, por miembro (puede haber varios VAR). */
  varAppliedTo: Record<string, string[]>;
  /** Overrides de racha por miembro (filtro/caído). */
  streakOverrides: Record<string, Record<string, StreakOverride>>;
};

/** A quién le pega el efecto de una carta (los rebotes vuelven al que la tiró). */
export function affectedIdOf(card: PlayedCardEffect): string {
  const def = CARD_CATALOG[card.cardType];
  if (def?.kind === "attack" && card.targetId) {
    return card.reflected ? card.ownerId : card.targetId;
  }
  return card.ownerId;
}

/**
 * Aplica las cartas jugadas sobre los puntos base por partido.
 * Pura: no toca la base; las cartas bloqueadas no deben venir en `cards`.
 * El Caldeador NO pasa por acá: se aplica antes, al construir la base
 * (reemplaza pronósticos, no puntos).
 */
export function applyCardEffects(opts: {
  cards: PlayedCardEffect[];
  base: Record<string, MatchPointsMap>;
  /** Partidos CON resultado, ordenados por kickoff. */
  matchOrder: string[];
  kickoffById: Record<string, string>;
  /**
   * Puntos (selfAmount) configurables por prode para las posicionales planas
   * (Remontada/Golpe): si la carta está acá, pisa el selfAmount del catálogo. Ausente
   * = se usa el valor oficial del spec.
   */
  flatAmounts?: Partial<Record<CardType, number>>;
  /**
   * Puntos que cuesta reclamar la carta tarde (configurable por prode). Se le descuenta
   * a cada carta con `late`. Ausente = el default del catálogo (LATE_CLAIM_PENALTY).
   */
  lateClaimPenalty?: number;
}): FunEffects {
  const points: Record<string, MatchPointsMap> = {};
  for (const [member, map] of Object.entries(opts.base)) points[member] = { ...map };

  const flat: Record<string, number> = {};
  const stolen: Record<string, { victimId: string; amount: number }[]> = {};
  const varAppliedTo: Record<string, string[]> = {};
  const streakOverrides: Record<string, Record<string, StreakOverride>> = {};
  const add = (m: Record<string, number>, k: string, v: number) => {
    m[k] = (m[k] ?? 0) + v;
  };

  // Atribución del delta: cada cambio de puntos que provoca una carta va al bolsillo
  // del afectado, separado en "carta propia" (afectado === dueño, incluye rebotes que
  // vuelven al que la tiró) vs "ataque recibido" (afectado ≠ dueño). La suma de los
  // dos por miembro reconstruye `delta`. Se llama en cada mutación con su marginal.
  const selfDelta: Record<string, number> = {};
  const atkDelta: Record<string, number> = {};
  const attribute = (card: PlayedCardEffect, affected: string, amount: number) => {
    if (!amount) return;
    add(affected === card.ownerId ? selfDelta : atkDelta, affected, amount);
  };
  const override = (member: string, matchId: string, kind: StreakOverride) => {
    (streakOverrides[member] ??= {})[matchId] = kind;
  };
  const map = (id: string) => (points[id] ??= {});

  // Partidos (con resultado) del día de la carta. Cubre TODA la jornada, hayan
  // arrancado o no al jugarla: una carta de día vale para todos sus partidos.
  const dayIds = (card: PlayedCardEffect): string[] =>
    opts.matchOrder.filter((id) => {
      const k = opts.kickoffById[id];
      return k != null && matchDay(k) === card.effectDate;
    });

  // Primer partido (con resultado) del día de la carta, en orden de kickoff.
  // Es a donde apuntan doblete/diego/mufa/yapa: el primero de la jornada, sin
  // importar el momento en que se jugó la carta.
  const firstOfDay = (card: PlayedCardEffect): string | null => dayIds(card)[0] ?? null;

  // Partidos del día acotados por el alcance que el admin le puso a la carta del mazo:
  // si es "first_of_day", el efecto pega solo al primer partido de la jornada; si no,
  // a todos (default). Lo usan los outcomes negativos que barren el día.
  const scopedDayIds = (card: PlayedCardEffect): string[] => {
    if (card.dayScope === "first_of_day") {
      const id = firstOfDay(card);
      return id ? [id] : [];
    }
    return dayIds(card);
  };

  // Orden estable por playedAt para que la resolución sea determinística.
  const sortedCards = [...opts.cards].sort((a, b) => a.playedAt.getTime() - b.playedAt.getTime());
  // Las cartas sacadas TARDE (después del primer partido) no valen: no aplican efecto
  // — EXCEPTO las maldiciones, que son inesquivables y te caen igual (como si no la
  // sacaras). Los buffs/ataques/sociales tardíos se filtran de todos los pases de
  // efecto; el descuento por reclamo tardío corre aparte, sobre `sortedCards`.
  const cards = sortedCards.filter(
    (c) => !c.late || CARD_CATALOG[c.cardType]?.kind === "curse",
  );

  // ---- Pase 1: modificadores de partido y de día (los ceros pisan al final) ----
  const zeroings: { member: string; matchId: string; card: PlayedCardEffect }[] = [];

  for (const card of cards) {
    const def = CARD_CATALOG[card.cardType];
    if (!def) continue; // tipo desconocido (catálogo viejo): se ignora.
    const affected = affectedIdOf(card);
    const spec = def.spec;
    switch (spec.outcome) {
      case "multiply_match": {
        // Multiplica los puntos (floor) del/los partido(s) del scope. Cubre
        // honguito (chosen ×2), doblete (first ×2), diego (first ×3),
        // cábala (all ×2) y mufa (first ×0.5 → la mitad para abajo).
        // affected ya resuelve self vs víctima (y los rebotes).
        const m = map(affected);
        const ids =
          spec.scope === "all_of_day"
            ? dayIds(card)
            : spec.scope === "chosen"
              ? card.effectMatchId
                ? [card.effectMatchId]
                : []
              : (() => {
                  const id = firstOfDay(card);
                  return id ? [id] : [];
                })();
        for (const id of ids)
          if (id in m) {
            const before = m[id];
            m[id] = Math.floor(m[id] * spec.factor);
            attribute(card, affected, m[id] - before);
          }
        break;
      }
      case "bonus_if_scored": {
        // +amount al primer partido del día solo si ahí sumaste (>0). La Yapa.
        const m = map(affected);
        const id = firstOfDay(card);
        if (id && (m[id] ?? 0) > 0) {
          m[id] += spec.amount;
          attribute(card, affected, spec.amount);
        }
        break;
      }
      case "floor_match_points": {
        // Piso de puntos: en cada partido del día sumás al menos lo de acertar
        // el resultado (3 grupos / 4 eliminatoria), pegues o falles. Si ya tenías
        // más, te lo quedás. Pero el piso NO te blinda la racha: un partido que
        // fallaste (base 0) suma los puntos del piso para el puntaje, pero corta
        // la racha igual que cualquier 0 (override "break"). Costillar.
        const m = map(affected);
        for (const id of dayIds(card)) {
          const scored = (m[id] ?? 0) > 0;
          const before = m[id] ?? 0;
          m[id] = Math.max(before, matchFloor(id));
          attribute(card, affected, m[id] - before);
          if (!scored) override(affected, id, "break");
        }
        break;
      }
      case "zero_day": {
        // 0 puntos en el día. `streak` decide el destino de la racha:
        //  - protect_on_hit: los partidos que IGUAL hubiese acertado la mantienen (caído).
        //  - skip: el día no cuenta ni a favor ni en contra (filtro).
        //  - none: solo el cero, la racha se corta sola (maldiciones nemo/heladera/matambrito).
        const m = map(affected);
        for (const id of scopedDayIds(card)) {
          if (spec.streak === "protect_on_hit") {
            if ((m[id] ?? 0) > 0) override(affected, id, "protect");
          } else if (spec.streak === "skip") {
            override(affected, id, "skip");
          }
          zeroings.push({ member: affected, matchId: id, card });
        }
        break;
      }
      case "streak_shield": {
        // Fernet de Fernemo: tu racha aguanta los ceros de ese día entero. Marca
        // cada partido del día como "protect"; computeStreak solo lo usa cuando
        // el partido quedó en 0 (si sumaste, la racha corre normal). No se gasta.
        for (const id of dayIds(card)) override(affected, id, "protect");
        break;
      }
      // var_bonus → pase 2. steal_day_points → pase 3. flat_points → pase 4.
      // shield (escudo/espejito) → se resuelve al jugarse el ataque (bloquea/rebota
      // todos los del día, sin consumirse). upstream_forecast (caldeador/piedrambre)
      // → dan vuelta el pronóstico al armar la base (getLeaderboard).
      // champion_points (saibamba) → en queries, vive en los extras.
      // social_overlay/clear_social → no tocan puntos.
      default:
        break;
    }
  }

  // Los ceros ganan siempre (una maldición pisa una cábala). El marginal que borra
  // (lo que el afectado tenía al momento de la anulación) se le carga a la carta que
  // lo dejó en cero: si te lo tiró otro es ataque, si fue tu propia maldición es propio.
  for (const z of zeroings) {
    const m = map(z.member);
    if (z.matchId in m) {
      attribute(z.card, z.member, -m[z.matchId]);
      m[z.matchId] = 0;
    }
  }

  // ---- Pase 2: VAR (+amount a TODOS los partidos del día donde sumaste; varios
  //      VAR el mismo día no apilan sobre el mismo partido) ----
  for (const card of cards) {
    const spec = CARD_CATALOG[card.cardType]?.spec;
    if (spec?.outcome !== "var_bonus") continue;
    const m = map(card.ownerId);
    const used = (varAppliedTo[card.ownerId] ??= []);
    for (const id of dayIds(card)) {
      if ((m[id] ?? 0) > 0 && !used.includes(id)) {
        m[id] += spec.amount;
        attribute(card, card.ownerId, spec.amount);
        used.push(id);
      }
    }
  }

  // ---- Pase 3: Matambre de cerdo — robo de los puntos del día (ya modificados) ----
  for (const card of cards) {
    const spec = CARD_CATALOG[card.cardType]?.spec;
    if (spec?.outcome !== "steal_day_points" || !card.targetId) continue;
    const ids = scopedDayIds(card);
    if (ids.length === 0) continue;
    // Si rebotó en un espejito, el robo se invierte: la víctima le afana al dueño.
    const stealer = card.reflected ? card.targetId : card.ownerId;
    const victim = card.reflected ? card.ownerId : card.targetId;
    const vm = map(victim);
    let loot = 0;
    const perMatch: { matchId: string; amount: number }[] = [];
    for (const id of ids) {
      const got = vm[id] ?? 0;
      loot += got;
      if (got > 0) perMatch.push({ matchId: id, amount: got });
      if (id in vm) vm[id] = 0;
    }
    // La víctima pierde sus puntos del día: ataque recibido (o daño propio si fue
    // autotiro, donde víctima === dueño y `attribute` lo manda a las propias).
    attribute(card, victim, -loot);
    // Autotiro (ataque sacado y no jugado, reflejado contra sí mismo): el robo se
    // vuelve daño puro — perdés tus puntos del día y no van a ningún lado.
    if (stealer !== victim) {
      add(flat, stealer, loot);
      attribute(card, stealer, loot);
      // Desglose por partido para la vista por partido (solo lo que dio tajada).
      for (const { matchId, amount } of perMatch) {
        (stolen[`${stealer}:${matchId}`] ??= []).push({ victimId: victim, amount });
      }
    }
  }

  // ---- Pase 4: planos (puntos directos, robo plano, maldición de plata) ----
  // flat_points: selfAmount al dueño; si hay victimAmount + víctima, también a
  // ella (con rebote invertido). Cubre papas (+5), speed (+2), ramirez (−5) y
  // pedo (+5 dueño / −5 víctima).
  for (const card of cards) {
    const spec = CARD_CATALOG[card.cardType]?.spec;
    if (spec?.outcome !== "flat_points") continue;
    // El admin puede pisar el selfAmount de las posicionales planas (Remontada/Golpe);
    // el resto (papas/speed/ramirez/pedo) usa el del catálogo.
    const selfAmount = opts.flatAmounts?.[card.cardType] ?? spec.selfAmount;
    if (spec.victimAmount != null && card.targetId) {
      const to = card.reflected ? card.targetId : card.ownerId;
      const from = card.reflected ? card.ownerId : card.targetId;
      // Autotiro contra sí mismo: solo el daño (victimAmount), no la parte buena.
      if (to === from) {
        add(flat, to, spec.victimAmount);
        attribute(card, to, spec.victimAmount);
      } else {
        add(flat, to, selfAmount);
        attribute(card, to, selfAmount);
        add(flat, from, spec.victimAmount);
        attribute(card, from, spec.victimAmount);
      }
    } else {
      add(flat, card.ownerId, selfAmount);
      attribute(card, card.ownerId, selfAmount);
    }
  }

  // ---- Pase 5: Caparazón Azul — penalización congelada (monto en la propia carta) ----
  // El monto se calculó al caer (igualar al líder con el último) y viaja en
  // card.flatPenalty; acá solo se descuenta. Siempre al dueño (es maldición self).
  for (const card of cards) {
    const spec = CARD_CATALOG[card.cardType]?.spec;
    if (spec?.outcome !== "frozen_penalty") continue;
    add(flat, card.ownerId, -(card.flatPenalty ?? 0));
    attribute(card, card.ownerId, -(card.flatPenalty ?? 0));
  }

  // ---- Baño de realidad — ajuste plano congelado (monto en la propia carta) ----
  // El monto (Puro − total propio, ± según corresponda) se calculó al jugarse y viaja
  // en card.flatPenalty; acá solo se suma al dueño, dejándolo con su Puro de ese
  // instante. Es self, así que affectedIdOf devuelve al dueño.
  for (const card of cards) {
    const spec = CARD_CATALOG[card.cardType]?.spec;
    if (spec?.outcome !== "frozen_delta") continue;
    add(flat, affectedIdOf(card), card.flatPenalty ?? 0);
    attribute(card, affectedIdOf(card), card.flatPenalty ?? 0);
  }

  // ---- Game is game — swap CONGELADO de totales (monto en la propia carta) ----
  // D = total de la víctima − total del dueño, congelado al jugarse, viaja en
  // card.flatPenalty. Aplicado: el dueño += D (queda con el total que tenía la
  // víctima) y la víctima −= D (queda con el del dueño). Un espejito lo invierte (le
  // pega al que lo tiró). Sin víctima o sin monto (un autotiro nunca congela el swap),
  // queda en no-op.
  // Es una carta de ATAQUE: tanto lo que suma como lo que resta el swap cuenta como
  // 💥 ataque (atkDelta) para ambos lados —incluido el dueño—, no como 🃏 carta propia.
  for (const card of cards) {
    const spec = CARD_CATALOG[card.cardType]?.spec;
    if (spec?.outcome !== "frozen_swap" || !card.targetId) continue;
    const d = card.flatPenalty ?? 0;
    const ownerD = card.reflected ? -d : d;
    const targetD = card.reflected ? d : -d;
    add(flat, card.ownerId, ownerD);
    if (ownerD) add(atkDelta, card.ownerId, ownerD);
    add(flat, card.targetId, targetD);
    if (targetD) add(atkDelta, card.targetId, targetD);
  }

  // ---- Reclamo tardío: descuento plano al que sacó la carta después del primer
  //      partido del día (por cagón). La carta no valió (se saltea arriba); acá solo
  //      cae el descuento. El monto lo fija el prode; es daño propio. ----
  const lateAmt = opts.lateClaimPenalty ?? LATE_CLAIM_PENALTY;
  if (lateAmt > 0) {
    for (const card of sortedCards) {
      if (!card.late) continue;
      add(flat, card.ownerId, -lateAmt);
      attribute(card, card.ownerId, -lateAmt);
    }
  }

  const delta: Record<string, number> = {};
  const members = new Set([...Object.keys(opts.base), ...Object.keys(flat)]);
  for (const id of members) {
    const after = Object.values(points[id] ?? {}).reduce((a, b) => a + b, 0);
    const before = Object.values(opts.base[id] ?? {}).reduce((a, b) => a + b, 0);
    delta[id] = after - before + (flat[id] ?? 0);
  }

  return { points, flat, stolen, delta, selfDelta, atkDelta, varAppliedTo, streakOverrides };
}
