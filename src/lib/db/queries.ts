import { randomUUID } from "crypto";
import { db } from "./index";
import {
  participants,
  matchPredictions,
  extraPredictions,
  matchResults,
  tournamentResult,
  bracketMeta,
  knockoutPredictions,
  knockoutResults,
  pools,
  poolMembers,
  funCards,
  cardDefs,
  poolFunConfig,
  poolDayRank,
} from "./schema";
import { eq, and, inArray, sql } from "drizzle-orm";
import {
  matchPoints,
  extraPoints,
  knockoutPoints,
  knockoutResultPoints,
  saiBambaBonus,
  type ExtraPick,
  type KoReal,
} from "../scoring";
import type { Score } from "../scoring";
import { resolveBracket, koKickoff, type KoResult, type ResolvedKoMatch } from "../bracket";
import { allGroupStandings } from "../standings";
import { MATCHES } from "../fixtures";
import {
  CARD_CATALOG,
  cardView,
  outcomeLabel,
  pickDecoyMechanic,
  DEFAULT_FUN_CONFIG,
  HELD_PLAY_WINDOW_MS,
  type CardCosmetic,
  type CardDef,
  type CardType,
  type PoolMode,
} from "../cardCatalog";
import {
  applyCardEffects,
  affectedIdOf,
  bindDay,
  caldeadorScore,
  caldeadorKoPred,
  claimedLate,
  firstKickoffOfDay,
  funToday,
  hasMatchesOnDay,
  restDaysUntil,
  heldExpired,
  matchDay,
  type MatchPointsMap,
  type PlayedCardEffect,
  type StreakOverride,
} from "../cards";
import { computeStreak } from "../streaks";

// ---------- Prodes ----------

export type Pool = {
  id: string;
  name: string;
  slug: string;
  code: string;
  isPublic: boolean;
  mode: PoolMode;
  /** Si las generales (campeón, goleador, etc.) se cargan, se muestran y suman. */
  extrasEnabled: boolean;
  /** yyyy-mm-dd (huso del torneo) desde el que suman los partidos. null = desde el principio. */
  startDate: string | null;
  createdBy: string | null;
};

function toPool(row: typeof pools.$inferSelect): Pool {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    code: row.code,
    isPublic: row.isPublic,
    mode: row.mode === "fun" ? "fun" : "normal",
    extrasEnabled: row.extrasEnabled,
    startDate: row.startDate ?? null,
    createdBy: row.createdBy,
  };
}

export async function getPoolBySlug(slug: string): Promise<Pool | null> {
  const rows = await db.select().from(pools).where(eq(pools.slug, slug));
  return rows[0] ? toPool(rows[0]) : null;
}

export async function getPoolByCode(code: string): Promise<Pool | null> {
  const rows = await db.select().from(pools).where(eq(pools.code, code.trim().toLowerCase()));
  return rows[0] ? toPool(rows[0]) : null;
}

/** IDs de los participantes que son miembros de un prode. */
export async function getPoolMemberIds(poolId: string): Promise<string[]> {
  const rows = await db
    .select({ id: poolMembers.participantId })
    .from(poolMembers)
    .where(eq(poolMembers.poolId, poolId));
  return rows.map((r) => r.id);
}

export async function isPoolMember(poolId: string, participantId: string): Promise<boolean> {
  const rows = await db
    .select({ id: poolMembers.participantId })
    .from(poolMembers)
    .where(eq(poolMembers.poolId, poolId));
  return rows.some((r) => r.id === participantId);
}

export type PoolRole = "owner" | "admin" | "player";

/** Rol del participante en el prode (null si no es miembro). */
export async function getPoolRole(
  poolId: string,
  participantId: string,
): Promise<PoolRole | null> {
  const [row] = await db
    .select({ role: poolMembers.role })
    .from(poolMembers)
    .where(and(eq(poolMembers.poolId, poolId), eq(poolMembers.participantId, participantId)));
  return (row?.role as PoolRole | undefined) ?? null;
}

/** ¿Puede gestionar el prode (editar mazo/sorteo, cargar resultados)? owner o admin. */
export async function canManagePool(poolId: string, participantId: string): Promise<boolean> {
  const role = await getPoolRole(poolId, participantId);
  return role === "owner" || role === "admin";
}

/** Miembros del prode con su rol y nombre (para la pantalla de admin). */
export async function getPoolMembersWithRoles(
  poolId: string,
): Promise<{ id: string; name: string; role: PoolRole }[]> {
  const rows = await db
    .select({ id: participants.id, name: participants.name, role: poolMembers.role })
    .from(poolMembers)
    .innerJoin(participants, eq(participants.id, poolMembers.participantId))
    .where(eq(poolMembers.poolId, poolId));
  const order: Record<PoolRole, number> = { owner: 0, admin: 1, player: 2 };
  return rows
    .map((r) => ({ id: r.id, name: r.name, role: (r.role as PoolRole) ?? "player" }))
    .sort((a, b) => order[a.role] - order[b.role] || a.name.localeCompare(b.name, "es"));
}

export type PoolAdminData = {
  deck: {
    id: string;
    mechanic: string;
    name: string;
    emoji: string;
    description: string;
    rarity: string;
    enabled: boolean;
    sortOrder: number;
    effect: string;
    /** self/other: si lleva víctima (para mostrar el selector de blanco fijo). */
    target: "self" | "other";
    /** Blanco fijo: la carta solo se le puede tirar a esta persona (null = a cualquiera). */
    restrictedTargetId: string | null;
    /** Alcance de día (cartas negativas de día): "first_of_day" = solo el primer partido; null = todos. */
    dayScope: string | null;
  }[];
  config: {
    weightComun: number;
    weightRara: number;
    weightLegendaria: number;
    weightMaldicion: number;
    karmaTabla: boolean;
    posRemontadaBottom: number;
    posGolpePodio: number;
    posRemontadaPoints: number;
    posGolpePoints: number;
    posCaparazonOdds: number;
    posGolpeOdds: number;
    posRemontadaOdds: number;
    lateClaimPenalty: number;
  };
  members: { id: string; name: string; role: PoolRole }[];
};

/** Todo lo que la pantalla de admin necesita: mazo (incl. deshabilitadas), config y miembros. */
export async function getPoolAdmin(poolId: string): Promise<PoolAdminData> {
  const [deckRows, cfgRows, members] = await Promise.all([
    db.select().from(cardDefs).where(eq(cardDefs.poolId, poolId)).orderBy(cardDefs.sortOrder),
    db.select().from(poolFunConfig).where(eq(poolFunConfig.poolId, poolId)),
    getPoolMembersWithRoles(poolId),
  ]);
  const cfg = cfgRows[0];
  return {
    deck: deckRows.map((d) => ({
      id: d.id,
      mechanic: d.mechanic,
      name: d.name,
      emoji: d.emoji,
      description: d.description,
      rarity: d.rarity,
      enabled: d.enabled,
      sortOrder: d.sortOrder,
      effect: CARD_CATALOG[d.mechanic as CardType]
        ? outcomeLabel(CARD_CATALOG[d.mechanic as CardType].spec, CARD_CATALOG[d.mechanic as CardType].target)
        : "—",
      target: CARD_CATALOG[d.mechanic as CardType]?.target ?? "self",
      restrictedTargetId: d.restrictedTargetId,
      dayScope: d.dayScope,
    })),
    config: {
      weightComun: cfg?.weightComun ?? DEFAULT_FUN_CONFIG.weights.comun,
      weightRara: cfg?.weightRara ?? DEFAULT_FUN_CONFIG.weights.rara,
      weightLegendaria: cfg?.weightLegendaria ?? DEFAULT_FUN_CONFIG.weights.legendaria,
      weightMaldicion: cfg?.weightMaldicion ?? DEFAULT_FUN_CONFIG.weights.maldicion,
      karmaTabla: cfg?.karmaTabla ?? DEFAULT_FUN_CONFIG.karmaTabla,
      posRemontadaBottom: cfg?.posRemontadaBottom ?? DEFAULT_FUN_CONFIG.positional.remontadaBottomN,
      posGolpePodio: cfg?.posGolpePodio ?? DEFAULT_FUN_CONFIG.positional.golpePodioN,
      posRemontadaPoints: cfg?.posRemontadaPoints ?? DEFAULT_FUN_CONFIG.positional.remontadaPoints,
      posGolpePoints: cfg?.posGolpePoints ?? DEFAULT_FUN_CONFIG.positional.golpePoints,
      posCaparazonOdds: cfg?.posCaparazonOdds ?? DEFAULT_FUN_CONFIG.positional.caparazonOdds,
      posGolpeOdds: cfg?.posGolpeOdds ?? DEFAULT_FUN_CONFIG.positional.golpeOdds,
      posRemontadaOdds: cfg?.posRemontadaOdds ?? DEFAULT_FUN_CONFIG.positional.remontadaOdds,
      lateClaimPenalty: cfg?.lateClaimPenalty ?? DEFAULT_FUN_CONFIG.lateClaimPenalty,
    },
    members,
  };
}

export type PoolSummary = Pool & { memberCount: number };

/** Prodes a los que pertenece un participante, con cantidad de miembros. */
export async function getUserPools(participantId: string): Promise<PoolSummary[]> {
  const memberRows = await db
    .select({ poolId: poolMembers.poolId })
    .from(poolMembers)
    .where(eq(poolMembers.participantId, participantId));
  const ids = memberRows.map((r) => r.poolId);
  if (ids.length === 0) return [];
  const poolRows = await db.select().from(pools).where(inArray(pools.id, ids));
  const counts = await memberCounts(ids);
  return poolRows
    .map((p) => ({ ...toPool(p), memberCount: counts[p.id] ?? 0 }))
    .sort((a, b) => a.name.localeCompare(b.name, "es"));
}

/**
 * Fechas de inicio de todos los prodes del participante. Para el cierre global de
 * pronósticos: como valen en todos sus prodes, cierra el más temprano de todos.
 */
export async function getParticipantPoolStartDates(
  participantId: string,
): Promise<(string | null)[]> {
  const memberRows = await db
    .select({ poolId: poolMembers.poolId })
    .from(poolMembers)
    .where(eq(poolMembers.participantId, participantId));
  const ids = memberRows.map((r) => r.poolId);
  if (ids.length === 0) return [];
  const rows = await db
    .select({ startDate: pools.startDate })
    .from(pools)
    .where(inArray(pools.id, ids));
  return rows.map((r) => r.startDate ?? null);
}

/** Prodes públicos (para el listado de la home). */
export async function getPublicPools(): Promise<PoolSummary[]> {
  const poolRows = await db.select().from(pools).where(eq(pools.isPublic, true));
  const ids = poolRows.map((p) => p.id);
  const counts = await memberCounts(ids);
  return poolRows
    .map((p) => ({ ...toPool(p), memberCount: counts[p.id] ?? 0 }))
    .sort((a, b) => b.memberCount - a.memberCount || a.name.localeCompare(b.name, "es"));
}

async function memberCounts(poolIds: string[]): Promise<Record<string, number>> {
  if (poolIds.length === 0) return {};
  const rows = await db
    .select({ poolId: poolMembers.poolId, n: sql<number>`count(*)` })
    .from(poolMembers)
    .where(inArray(poolMembers.poolId, poolIds))
    .groupBy(poolMembers.poolId);
  return Object.fromEntries(rows.map((r) => [r.poolId, Number(r.n)]));
}

export async function getResultsMap(): Promise<Record<string, Score>> {
  const rows = await db.select().from(matchResults);
  return Object.fromEntries(
    rows.map((r) => [r.matchId, { homeGoals: r.homeGoals, awayGoals: r.awayGoals }]),
  );
}

export async function getTournamentResult(): Promise<ExtraPick> {
  const rows = await db
    .select()
    .from(tournamentResult)
    .where(eq(tournamentResult.id, 1));
  const row = rows[0];
  return {
    champion: row?.champion ?? null,
    runnerUp: row?.runnerUp ?? null,
    topScorer: row?.topScorer ?? null,
    figure: row?.figure ?? null,
  };
}

export async function getParticipant(id: string) {
  const rows = await db.select().from(participants).where(eq(participants.id, id));
  return rows[0] ?? null;
}

export async function getParticipantPredictions(id: string) {
  const rows = await db
    .select()
    .from(matchPredictions)
    .where(eq(matchPredictions.participantId, id));
  const map: Record<string, Score> = {};
  for (const r of rows) map[r.matchId] = { homeGoals: r.homeGoals, awayGoals: r.awayGoals };
  return map;
}

export async function getParticipantExtras(id: string): Promise<ExtraPick> {
  const rows = await db
    .select()
    .from(extraPredictions)
    .where(eq(extraPredictions.participantId, id));
  const row = rows[0];
  return {
    champion: row?.champion ?? null,
    runnerUp: row?.runnerUp ?? null,
    topScorer: row?.topScorer ?? null,
    figure: row?.figure ?? null,
  };
}

/** Overlays sociales activos sobre un jugador (apodo, foto trucha, micrófono). */
export type FunOverlay = {
  nickname?: { text: string; byName: string };
  avatar?: { dataUrl: string; byName: string };
  message?: { text: string; byName: string };
};

/** Info extra de cada fila en prodes modo Diversión. */
export type FunLeaderboardInfo = {
  /** Delta total por cartas (modificadores + planos + snapshots). cartas + ataques. */
  cardDelta: number;
  /**
   * 🃏 cartas: lo que movieron TUS cartas (lo que te tocó por tu propia mano: buffs,
   * maldiciones propias, robos a otros, el lado bueno de un swap/pedo, Sai Bamba).
   */
  cardSelfDelta: number;
  /**
   * 💥 ataques: lo que te movieron los ataques de OTROS (mufa, caído, robo, Caldeador,
   * el lado feo de un swap/pedo que te tiraron). Negativo cuando te perjudicaron.
   */
  attackDelta: number;
  streakCurrent: number;
  streakBest: number;
  streakBonus: number;
  /** Partidos en 0 salvados (Fernet de Fernemo o cartas de día). */
  protectedMatchIds: string[];
  /**
   * Defensas/buffs del día activos del jugador (escudo / espejito / aguante / var
   * cuya jornada es hoy o futura). Llevan el nombre/emoji del mazo del prode
   * (re-skin), no los del catálogo.
   */
  activeDayCards: { cardType: CardType; name: string; emoji: string; rarity: CardCosmetic["rarity"] }[];
  /** Efectos pendientes: atados a un partido sin jugar o al día en curso. */
  pendingEffects: {
    cardType: CardType;
    name: string;
    emoji: string;
    matchId: string | null;
    day: string | null;
    fromName: string | null;
  }[];
  /** Apodo / foto trucha / micrófono colgados sobre este jugador. */
  overlay?: FunOverlay;
  /** Total "puro": solo resultados reales, sin cartas ni hitos de racha. */
  pureTotal: number;
};

export type LeaderboardRow = {
  id: string;
  name: string;
  avatar: string | null;
  matchPoints: number;
  koPoints: number;
  extraPoints: number;
  total: number;
  exactCount: number;
  predictionsCount: number;
  /** Solo en prodes modo Diversión. */
  fun?: FunLeaderboardInfo;
};

/** Construye la base de puntos + la resolución de cartas de un prode. Compartido
 *  por getLeaderboard (la tabla) y getResolvedMatchPoints (el push de resultados). */
async function computePoolScores(pool: Pool) {
  const poolId = pool.id;
  const memberIds = await getPoolMemberIds(poolId);

  const [people, allPreds, allExtras, allKoPreds, results, tourney, bracket] =
    await Promise.all([
      db.select().from(participants).where(inArray(participants.id, memberIds)),
      db.select().from(matchPredictions),
      db.select().from(extraPredictions),
      db.select().from(knockoutPredictions),
      getResultsMap(),
      getTournamentResult(),
      getBracketState(),
    ]);

  const koPredsByPerson: Record<
    string,
    Record<string, { homeGoals: number; awayGoals: number; advance: string }>
  > = {};
  for (const k of allKoPreds) {
    (koPredsByPerson[k.participantId] ??= {})[k.matchId] = {
      homeGoals: k.homeGoals,
      awayGoals: k.awayGoals,
      advance: k.advance,
    };
  }

  const predsByPerson: Record<string, Record<string, Score>> = {};
  const countByPerson: Record<string, number> = {};
  for (const p of allPreds) {
    (predsByPerson[p.participantId] ??= {})[p.matchId] = {
      homeGoals: p.homeGoals,
      awayGoals: p.awayGoals,
    };
    countByPerson[p.participantId] = (countByPerson[p.participantId] ?? 0) + 1;
  }
  const extrasByPerson: Record<string, ExtraPick> = {};
  for (const e of allExtras) {
    extrasByPerson[e.participantId] = {
      champion: e.champion,
      runnerUp: e.runnerUp,
      topScorer: e.topScorer,
      figure: e.figure,
    };
  }

  // Cartas del prode (solo modo Diversión): se traen antes porque el Caldeador
  // reemplaza pronósticos al construir la base de puntos.
  const funCardRows =
    pool.mode === "fun"
      ? await db.select().from(funCards).where(eq(funCards.poolId, poolId))
      : [];

  // (miembro, partido) → id de la carta Caldeador que le pisa el pronóstico, y el
  // dueño que la jugó (para atribuir el swing del pronóstico: ataque si te lo tiró
  // otro, propio si rebotó y volvió al que la tiró).
  const caldeadoBy: Record<string, string> = {};
  const caldeadorOwnerBy: Record<string, string> = {};
  for (const c of funCardRows) {
    if (c.cardType !== "caldeador" || c.status !== "played" || !c.playedAt || !c.effectDate)
      continue;
    const affected = c.reflected ? c.participantId : c.targetParticipantId;
    if (!affected) continue;
    for (const id of Object.keys(results)) {
      const k = KICKOFF_BY_ID[id];
      if (k && matchDay(k) === c.effectDate) {
        caldeadoBy[`${affected}:${id}`] = c.id;
        caldeadorOwnerBy[`${affected}:${id}`] = c.participantId;
      }
    }
    for (const km of bracket.matches) {
      const k = koKickoff(km.id);
      if (km.result && k && matchDay(k) === c.effectDate) {
        caldeadoBy[`${affected}:${km.id}`] = c.id;
        caldeadorOwnerBy[`${affected}:${km.id}`] = c.participantId;
      }
    }
  }

  // (miembro, partido) → id de la Piedrambre que le da vuelta el marcador del día
  // (2-1 cuenta como 1-2). Misma mecánica upstream que el Caldeador, pero es una
  // maldición self: te toca a vos al reclamar la carta del día (no muta el
  // pronóstico guardado, global entre prodes; solo recalcula la base de este prode).
  const flippedBy: Record<string, string> = {};
  for (const c of funCardRows) {
    if (c.cardType !== "piedrambre" || c.status !== "played" || !c.playedAt || !c.effectDate)
      continue;
    const affected = c.participantId; // maldición self: siempre el dueño
    if (!affected) continue;
    for (const id of Object.keys(results)) {
      const k = KICKOFF_BY_ID[id];
      if (k && matchDay(k) === c.effectDate) {
        flippedBy[`${affected}:${id}`] = c.id;
      }
    }
    for (const km of bracket.matches) {
      const k = koKickoff(km.id);
      if (km.result && k && matchDay(k) === c.effectDate) {
        flippedBy[`${affected}:${km.id}`] = c.id;
      }
    }
  }

  // Fecha de arranque del prode: los partidos de días anteriores no suman (su
  // resultado ya estaba cuando el prode arrancó, no se podían cambiar). null =
  // desde el principio. Se compara contra el día del torneo de cada kickoff.
  const startDate = pool.startDate;
  const countsForPool = (matchId: string): boolean => {
    if (!startDate) return true;
    const k = kickoffOf(matchId);
    return !k || matchDay(k) >= startDate;
  };

  // Puntos por partido por miembro (todo partido CON resultado tiene entrada,
  // aunque sea 0). Es la base sobre la que el modo Diversión aplica cartas.
  const groupResultIds = new Set(Object.keys(results));
  const ptsByMember: Record<string, MatchPointsMap> = {};
  const exactByMember: Record<string, number> = {};
  // Puntos "puros" (pronósticos reales, sin Caldeador): para la columna sin cartas.
  const pureByMember: Record<string, number> = {};
  // Swing de los pronósticos dados vuelta (base − puro), partido en "propio" (Piedrambre,
  // maldición tuya) vs "ataque" (Caldeador que te tiró otro). Alimenta el 🃏/💥 de la tabla.
  const flipSelfByMember: Record<string, number> = {};
  const flipAtkByMember: Record<string, number> = {};
  // Llaves donde el jugador solo sumó por el +2 de penales (erró el resultado pero
  // acertó quién pasa): para la racha NO es acertar el partido, así que cortan la
  // racha aunque tengan puntos. memberId → matchId → "break".
  const streakBreaksByMember: Record<string, Record<string, StreakOverride>> = {};
  for (const person of people) {
    const preds = predsByPerson[person.id] ?? {};
    const koPreds = koPredsByPerson[person.id] ?? {};
    const m: MatchPointsMap = {};
    let exact = 0;
    let pure = 0;
    let flipSelf = 0;
    let flipAtk = 0;
    // El swing de un partido caldeado es ataque salvo que el Caldeador haya rebotado
    // y vuelto al que lo tiró (owner === afectado): ahí es daño de la propia carta.
    const flip = (matchId: string, delta: number) => {
      if (!delta) return;
      const owner = caldeadorOwnerBy[`${person.id}:${matchId}`];
      if (owner && owner !== person.id) flipAtk += delta;
      else flipSelf += delta;
    };
    for (const [matchId, real] of Object.entries(results)) {
      if (!countsForPool(matchId)) continue;
      const caldeador = caldeadoBy[`${person.id}:${matchId}`];
      const flipped = flippedBy[`${person.id}:${matchId}`];
      const purePts = matchPoints(preds[matchId], real);
      pure += purePts;
      // Caldeador pisa el pronóstico con uno random; la Piedrambre da vuelta el
      // que quede en juego (el real, o el del Caldeador si stackean).
      let pred = caldeador ? caldeadorScore(caldeador, matchId) : preds[matchId];
      if (pred && flipped) pred = { homeGoals: pred.awayGoals, awayGoals: pred.homeGoals };
      m[matchId] = caldeador || flipped ? matchPoints(pred, real) : purePts;
      flip(matchId, m[matchId] - purePts);
      if (purePts === 5) exact++;
    }
    for (const km of bracket.matches) {
      if (!km.result || !km.home || !km.away) continue;
      if (!countsForPool(km.id)) continue;
      const caldeador = caldeadoBy[`${person.id}:${km.id}`];
      const flipped = flippedBy[`${person.id}:${km.id}`];
      const purePts = knockoutPoints(koPreds[km.id], km.result as KoReal);
      pure += purePts;
      let pred = caldeador ? caldeadorKoPred(caldeador, km.id, km.home, km.away) : koPreds[km.id];
      if (pred && flipped) pred = { ...pred, homeGoals: pred.awayGoals, awayGoals: pred.homeGoals };
      m[km.id] =
        caldeador || flipped
          ? knockoutPoints(pred, km.result as KoReal)
          : purePts;
      flip(km.id, m[km.id] - purePts);
      // Sumó algo pero el resultado lo erró → fue solo el +2 de penales: corta la racha.
      if (m[km.id] > 0 && knockoutResultPoints(pred, km.result as KoReal) === 0) {
        (streakBreaksByMember[person.id] ??= {})[km.id] = "break";
      }
    }
    ptsByMember[person.id] = m;
    exactByMember[person.id] = exact;
    pureByMember[person.id] = pure;
    flipSelfByMember[person.id] = flipSelf;
    flipAtkByMember[person.id] = flipAtk;
  }

  const defsById = pool.mode === "fun" ? await loadDefsById(poolId) : (new Map() as DefsById);
  const flat =
    pool.mode === "fun"
      ? await loadFlatAmounts(poolId)
      : { amounts: {}, lateClaimPenalty: DEFAULT_FUN_CONFIG.lateClaimPenalty };
  const fun =
    pool.mode === "fun"
      ? resolveFun(
          funCardRows,
          ptsByMember,
          bracket,
          people,
          defsById,
          flat.amounts,
          flat.lateClaimPenalty,
          streakBreaksByMember,
        )
      : null;

  return {
    people,
    ptsByMember,
    pureByMember,
    flipSelfByMember,
    flipAtkByMember,
    exactByMember,
    countByPerson,
    extrasByPerson,
    tourney,
    groupResultIds,
    funCardRows,
    defsById,
    fun,
  };
}

/** Todos los partidos (grupos + llaves) de una fecha, jugados o no. */
function matchIdsOnDay(effectDate: string, bracket: BracketState): string[] {
  const withKickoff: { id: string; k: string }[] = [];
  for (const [mid, k] of Object.entries(KICKOFF_BY_ID)) {
    if (matchDay(k) === effectDate) withKickoff.push({ id: mid, k });
  }
  for (const km of bracket.matches) {
    const k = koKickoff(km.id);
    if (k && matchDay(k) === effectDate) withKickoff.push({ id: km.id, k });
  }
  // Ordenados por kickoff para que "el primer partido del día" sea estable.
  withKickoff.sort((a, b) => new Date(a.k).getTime() - new Date(b.k).getTime() || a.id.localeCompare(b.id));
  return withKickoff.map((m) => m.id);
}

/**
 * Partidos cuyos puntos quedan anulados para un jugador por un bloqueo/robo que le
 * pega TODO el día (zero_day / robo del día): `${pid}:${matchId}` para cada partido
 * de la jornada, jugado o no. Sirve para avisar "no suma" antes de que haya resultado.
 * Las cartas bloqueadas no entran (status !== "played").
 */
function computeAnnulledMatches(
  funCardRows: FunCardRow[],
  bracket: BracketState,
  defsById: DefsById,
): Record<string, true> {
  const annulled: Record<string, true> = {};
  for (const c of funCardRows) {
    if (c.status !== "played" || !c.playedAt || !c.effectDate) continue;
    const spec = CARD_CATALOG[c.cardType as CardType]?.spec;
    if (spec?.outcome !== "zero_day" && spec?.outcome !== "steal_day_points") continue;
    const effect = toEffect(c, defsById);
    // Sacada tarde y no-maldición: no vale, no anula nada. (Una maldición tardía sí
    // cae igual, así que su anulación de día se mantiene.)
    if (effect.late && CARD_CATALOG[c.cardType as CardType]?.kind !== "curse") continue;
    const affected = affectedIdOf(effect);
    if (!affected) continue;
    // Si el admin acotó la carta al primer partido, solo ese suma a la anulación.
    const dayMatches = matchIdsOnDay(c.effectDate, bracket);
    const ids = effect.dayScope === "first_of_day" ? dayMatches.slice(0, 1) : dayMatches;
    for (const mid of ids) annulled[`${affected}:${mid}`] = true;
  }
  return annulled;
}

/**
 * Puntos por partido por miembro DESPUÉS de aplicar las cartas (`resolved`), más
 * la base sin cartas (`base`). Lo usa el push de resultados para avisar lo que
 * REALMENTE sumaste en este prode (multiplicadores, VAR, robos, ceros, etc.).
 * `annulled` marca los partidos del día con puntos anulados (bloqueo/robo), incluso
 * sin resultado todavía, para mostrar el "no suma" de antemano.
 */
export async function getResolvedMatchPoints(pool: Pool): Promise<{
  base: Record<string, MatchPointsMap>;
  resolved: Record<string, MatchPointsMap>;
  annulled: Record<string, true>;
  // `${ladrónId}:${matchId}` → robos de ese partido (víctima + monto), para que el
  // ladrón vea de quién y cuánto sacó en la vista por partido.
  stolen: Record<string, { victimId: string; amount: number }[]>;
  // memberId → matchId → bonus de racha cobrado en ese partido.
  streak: Record<string, Record<string, number>>;
}> {
  const [s, bracket] = await Promise.all([computePoolScores(pool), getBracketState()]);
  const resolved: Record<string, MatchPointsMap> = {};
  for (const p of s.people)
    resolved[p.id] = s.fun?.effects.points[p.id] ?? s.ptsByMember[p.id] ?? {};
  const annulled = computeAnnulledMatches(s.funCardRows, bracket, s.defsById);
  return {
    base: s.ptsByMember,
    resolved,
    annulled,
    stolen: s.fun?.effects.stolen ?? {},
    streak: s.fun?.streakBonusByMatch ?? {},
  };
}

/** Tabla de un prode: calcula puntos de cada miembro contra los resultados reales. */
export async function getLeaderboard(pool: Pool, viewerId?: string): Promise<LeaderboardRow[]> {
  const {
    people,
    ptsByMember,
    pureByMember,
    flipSelfByMember,
    flipAtkByMember,
    exactByMember,
    countByPerson,
    extrasByPerson,
    tourney,
    groupResultIds,
    funCardRows,
    fun,
  } = await computePoolScores(pool);
  if (people.length === 0) return [];

  // Sai Bamba: el vidente es ÚNICO. Si varios la jugaron, solo cobra el último
  // que la jugó (se la "roba" al anterior); los previos no suman los puntos.
  const lastSaibamba = funCardRows
    .filter((c) => c.cardType === "saibamba" && c.status === "played" && c.playedAt)
    .sort((a, b) => a.playedAt!.getTime() - b.playedAt!.getTime())
    .at(-1);
  const saibambaIds = new Set(
    lastSaibamba ? [lastSaibamba.participantId] : [],
  );

  const rows: LeaderboardRow[] = people.map((person) => {
    const pts = (fun?.effects.points[person.id] ?? ptsByMember[person.id]) ?? {};
    let mp = 0;
    let kp = 0;
    for (const [matchId, p] of Object.entries(pts)) {
      if (groupResultIds.has(matchId)) mp += p;
      else kp += p;
    }
    // Generales apagadas en este prode: no suman (ni la Sai Bamba, que cobra sobre el campeón).
    const extras = extrasByPerson[person.id] ?? {};
    const ep = pool.extrasEnabled ? extraPoints(extras, tourney) : 0;
    const saibamba =
      pool.extrasEnabled && saibambaIds.has(person.id) ? saiBambaBonus(extras, tourney) : 0;

    const funInfo = fun?.infoByMember[person.id];
    const flat = fun?.effects.flat[person.id] ?? 0;
    const streakBonus = funInfo?.streakBonus ?? 0;
    const pure = pureByMember[person.id] ?? 0;
    // 🃏 cartas (propias) vs 💥 ataques (de otros). El efecto de las cartas sobre el
    // Puro = swing de pronósticos dados vuelta (flip*) + modificadores/planos
    // (selfDelta/atkDelta) + Sai Bamba (carta propia). Los dos lados suman cardDelta.
    const selfDelta = fun?.effects.selfDelta[person.id] ?? 0;
    const atkDelta = fun?.effects.atkDelta[person.id] ?? 0;
    const cardSelfDelta = selfDelta + (flipSelfByMember[person.id] ?? 0) + saibamba;
    const attackDelta = atkDelta + (flipAtkByMember[person.id] ?? 0);

    return {
      id: person.id,
      name: person.name,
      avatar: person.avatar ?? null,
      matchPoints: mp,
      koPoints: kp,
      extraPoints: ep,
      total: mp + kp + ep + flat + streakBonus + saibamba,
      exactCount: exactByMember[person.id] ?? 0,
      predictionsCount: countByPerson[person.id] ?? 0,
      ...(funInfo
        ? {
            fun: {
              ...funInfo,
              // Las defensas (escudo/espejito) son secretas: no se muestran como
              // badge en la fila de otro. El dueño sí ve las suyas.
              activeDayCards:
                person.id === viewerId
                  ? funInfo.activeDayCards
                  : funInfo.activeDayCards.filter(
                      (s) => s.cardType !== "escudo" && s.cardType !== "espejito",
                    ),
              // 🃏 mide TODO lo que las cartas movieron sobre el Puro (puntos
              // reales sin cartas): efectos en cancha (mp+kp − pure) + flat +
              // saibamba. Clave medir contra `pure` y no contra la base que ya
              // tiene horneados el Caldeador/Piedrambre — si no, el swing de esas
              // dos cartas se perdía y Puro + 🃏 + ⚡ no cerraba con el Total.
              cardDelta: mp + kp - pure + flat + saibamba,
              cardSelfDelta,
              attackDelta,
              pureTotal: pure + ep,
            },
          }
        : {}),
    };
  });

  return rows.sort((a, b) => b.total - a.total || b.exactCount - a.exactCount || a.name.localeCompare(b.name));
}

/**
 * Caparazón Azul: cuántos puntos restarle a `participantId` (el líder) para dejarlo
 * IGUALADO con el último de la tabla, sobre el estado actual. Se calcula al caer la
 * carta y se congela (no se recalcula después). 0 si no hay con quién compararse o
 * si ya está en el fondo.
 */
export async function caparazonPenalty(pool: Pool, participantId: string): Promise<number> {
  const rows = await getLeaderboard(pool);
  if (rows.length < 2) return 0;
  const mine = rows.find((r) => r.id === participantId);
  if (!mine) return 0;
  const last = rows[rows.length - 1];
  return Math.max(0, mine.total - last.total);
}

/**
 * Baño de realidad: ajuste plano (con signo) que deja a `participantId` con su Puro
 * (puntos reales sin cartas) sobre el estado ACTUAL. Positivo si las cartas lo
 * perjudicaron (sube), negativo si lo inflaron (baja). Se calcula al jugar la carta y
 * se congela en su payload (no se recalcula). 0 si no hay con qué compararse.
 */
export async function realityDelta(pool: Pool, participantId: string): Promise<number> {
  const rows = await getLeaderboard(pool);
  const mine = rows.find((r) => r.id === participantId);
  if (!mine) return 0;
  const pureTotal = mine.fun?.pureTotal ?? mine.total;
  return pureTotal - mine.total;
}

/**
 * Game is game: el monto del swap de totales entre `ownerId` y `targetId` sobre el
 * estado ACTUAL. D = total de la víctima − total del dueño. Aplicado, deja al dueño
 * con el total de la víctima (+D) y a la víctima con el del dueño (−D). Se calcula al
 * jugar la carta y se congela en su payload (no se recalcula). 0 si falta alguno.
 */
export async function swapDelta(
  pool: Pool,
  ownerId: string,
  targetId: string,
): Promise<number> {
  const rows = await getLeaderboard(pool);
  const mine = rows.find((r) => r.id === ownerId);
  const theirs = rows.find((r) => r.id === targetId);
  if (!mine || !theirs) return 0;
  return theirs.total - mine.total;
}

/**
 * Piso de la escala para normalizar el luck del karma de cartas. Si el grupo entero
 * se movió poco con la timba (máx. desvío < este piso), el sesgo por cartas queda
 * tenue (nadie se infló desproporcionadamente, no hay a quién castigar). En puntos.
 */
const KARMA_CARDS_MIN_SCALE = 10;

/**
 * Posición de cada jugador AL ARRANQUE del día (para el karma). Se congela una sola
 * vez por (prode, fecha): la primera llamada del día calcula la tabla actual y la
 * persiste; las siguientes (de cualquier jugador) reusan ese snapshot. Así el sesgo
 * no depende de quién reclamó primero ni de la propia carta del que reclama
 * (pickDailyCard corre antes de jugarla).
 *
 * Congela también `luck` = cuánto se benefició cada uno de la capa Fun (Total − Puro
 * = cartas + racha). Al leer lo normaliza contra el grupo (media y desvío del día,
 * con piso KARMA_CARDS_MIN_SCALE) → `luckScore` en [-1, 1]: +1 el más inflado por
 * timba, -1 al que más lo perjudicó, 0 en la media.
 *
 * Congela además una `salt` aleatoria del día (la misma para todas las filas): se
 * mintea al crear el snapshot y entra al seed del sorteo (ver pickDailyCard /
 * pickPositionalCard) para que el resultado no sea pre-calculable días antes. Como
 * queda guardada y es idéntica para el reclamo y el barrido de fin de día, el
 * sorteo sigue siendo reproducible y la maldición no se esquiva no reclamando.
 *
 * Devuelve `{ salt, ranks }`, con ranks = mapa participantId → { rank (0-based),
 * total, luckScore }. `salt` es null en snapshots viejos (pre-migración).
 */
export async function getDayRankSnapshot(
  pool: Pool,
  date: string,
): Promise<{
  salt: string | null;
  ranks: Map<string, { rank: number; total: number; luckScore: number }>;
}> {
  const read = async () =>
    db
      .select({
        participantId: poolDayRank.participantId,
        rank: poolDayRank.rank,
        total: poolDayRank.total,
        luck: poolDayRank.luck,
        seed: poolDayRank.seed,
      })
      .from(poolDayRank)
      .where(and(eq(poolDayRank.poolId, pool.id), eq(poolDayRank.date, date)));

  let snap = await read();
  if (snap.length === 0) {
    // Primer reclamo del día en este prode: congelá la tabla actual.
    const rows = await getLeaderboard(pool);
    if (rows.length > 0) {
      // Semilla del día: una sola, random, compartida por todas las filas. Si dos
      // reclamos corren a la par, gana el primero (onConflictDoNothing) y su salt
      // es la que persiste; el re-read de abajo devuelve esa, idéntica para todos.
      const salt = randomUUID();
      await db
        .insert(poolDayRank)
        .values(
          rows.map((r, i) => ({
            poolId: pool.id,
            date,
            participantId: r.id,
            rank: i,
            total: rows.length,
            // Lo que la timba (cartas + racha) le sumó/restó al Puro. Sin fun info,
            // pureTotal = total → luck 0 (no se benefició ni se perjudicó).
            luck: Math.round(r.total - (r.fun?.pureTotal ?? r.total)),
            seed: salt,
          })),
        )
        .onConflictDoNothing();
    }
    // Releé: si otro reclamo ganó la carrera, mandan sus filas (mismo día).
    snap = await read();
  }

  // Normalización del luck contra el grupo del día → luckScore en [-1, 1].
  const lucks = snap.map((r) => r.luck);
  const mean = lucks.length ? lucks.reduce((a, b) => a + b, 0) / lucks.length : 0;
  const maxAbsDev = lucks.reduce((m, l) => Math.max(m, Math.abs(l - mean)), 0);
  const scale = Math.max(maxAbsDev, KARMA_CARDS_MIN_SCALE);
  return {
    // Todas las filas comparten la misma salt; null si el snapshot es pre-migración.
    salt: snap[0]?.seed ?? null,
    ranks: new Map(
      snap.map((r) => [
        r.participantId,
        {
          rank: r.rank,
          total: r.total,
          luckScore: Math.max(-1, Math.min(1, (r.luck - mean) / scale)),
        },
      ]),
    ),
  };
}

// ---------- Modo Diversión ----------

/** Kickoff de cualquier partido del torneo (grupos o llaves). */
const KICKOFF_BY_ID: Record<string, string> = Object.fromEntries(
  MATCHES.map((m) => [m.id, m.kickoff]),
);

function kickoffOf(matchId: string): string | null {
  return KICKOFF_BY_ID[matchId] ?? koKickoff(matchId);
}

type FunCardRow = typeof funCards.$inferSelect;

/** defId → cosmético del mazo del prode (re-skin) + blanco fijo + alcance de día del admin. */
export type DefsById = Map<
  string,
  CardCosmetic & { restrictedTargetId: string | null; dayScope: string | null }
>;

/** Carga las defs del mazo de un prode indexadas por id (para resolver el display). */
async function loadDefsById(poolId: string): Promise<DefsById> {
  const rows = await db
    .select({
      id: cardDefs.id,
      name: cardDefs.name,
      emoji: cardDefs.emoji,
      description: cardDefs.description,
      rarity: cardDefs.rarity,
      restrictedTargetId: cardDefs.restrictedTargetId,
      dayScope: cardDefs.dayScope,
    })
    .from(cardDefs)
    .where(eq(cardDefs.poolId, poolId));
  return new Map(
    rows.map((r) => [
      r.id,
      {
        ...r,
        rarity: r.rarity as CardCosmetic["rarity"],
        restrictedTargetId: r.restrictedTargetId,
        dayScope: r.dayScope,
      },
    ]),
  );
}

/**
 * Puntos (selfAmount) configurables del prode para las posicionales planas: pisan el
 * valor del catálogo al puntuar (Remontada suma, Golpe resta). Sin fila → defaults.
 */
async function loadFlatAmounts(
  poolId: string,
): Promise<{ amounts: Partial<Record<CardType, number>>; lateClaimPenalty: number }> {
  const [row] = await db
    .select({
      remontada: poolFunConfig.posRemontadaPoints,
      golpe: poolFunConfig.posGolpePoints,
      late: poolFunConfig.lateClaimPenalty,
    })
    .from(poolFunConfig)
    .where(eq(poolFunConfig.poolId, poolId));
  return {
    amounts: {
      remontada: row?.remontada ?? DEFAULT_FUN_CONFIG.positional.remontadaPoints,
      golpe: row?.golpe ?? DEFAULT_FUN_CONFIG.positional.golpePoints,
    },
    lateClaimPenalty: row?.late ?? DEFAULT_FUN_CONFIG.lateClaimPenalty,
  };
}

/**
 * Resuelve el CardDef de DISPLAY de una carta jugada: mecánica del registro +
 * cosmético del mazo del prode (si la carta apunta a una def). Fallback al catálogo.
 */
function viewOf(
  c: { cardType: string; cardDefId: string | null },
  defsById: DefsById,
): CardDef | null {
  return cardView(c.cardType, c.cardDefId ? (defsById.get(c.cardDefId) ?? null) : null);
}

/** mechanic → cosmético + enabled del mazo del prode (para el señuelo de defensas). */
type DeckByMechanic = Map<string, { name: string; emoji: string; enabled: boolean }>;

async function loadDeckByMechanic(poolId: string): Promise<DeckByMechanic> {
  const rows = await db
    .select({
      mechanic: cardDefs.mechanic,
      name: cardDefs.name,
      emoji: cardDefs.emoji,
      enabled: cardDefs.enabled,
    })
    .from(cardDefs)
    .where(eq(cardDefs.poolId, poolId));
  return new Map(rows.map((r) => [r.mechanic, { name: r.name, emoji: r.emoji, enabled: r.enabled }]));
}

type FunResolution = {
  effects: ReturnType<typeof applyCardEffects>;
  // pureTotal se completa en getLeaderboard (acá no hay extras ni puntos puros).
  // cardSelfDelta/attackDelta/pureTotal los arma getLeaderboard (necesitan el Puro y
  // el swing de pronósticos, que viven fuera del motor de cartas).
  infoByMember: Record<
    string,
    Omit<FunLeaderboardInfo, "pureTotal" | "cardSelfDelta" | "attackDelta">
  >;
  // Bonus de racha por (miembro → partido), para mostrarlo en la vista por partido.
  streakBonusByMatch: Record<string, Record<string, number>>;
};

/** Payload JSON de las cartas sociales (apodo/mensaje/imagen). */
function parsePayload(raw: string | null): Record<string, string> | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// Doblete/Diego/Mufa/Yapa pasaron de "próximo partido" a "primer partido del
// día". Las jugadas viejas guardaron effectMatchId; las reinterpretamos como el
// día de ese partido (el motor ya resuelve el primero de la jornada).
const DAY_FIRST_MATCH_CARDS = new Set<CardType>(["doblete", "diego", "mufa", "yapa"]);

function toEffect(c: FunCardRow, defsById: DefsById): PlayedCardEffect {
  let effectMatchId = c.effectMatchId;
  let effectDate = c.effectDate;
  if (!effectDate && effectMatchId && DAY_FIRST_MATCH_CARDS.has(c.cardType as CardType)) {
    const k = kickoffOf(effectMatchId);
    if (k) {
      effectDate = matchDay(k);
      effectMatchId = null;
    }
  }
  // Montos CONGELADOS que viven en el payload: el Caparazón Azul (`{ shell }`), el
  // Baño de realidad (`{ reality }`, ya con signo) y Game is game (`{ swap }`, D =
  // total víctima − total dueño). Los tres llegan al motor como flatPenalty; cada
  // outcome (frozen_penalty / frozen_delta / frozen_swap) lo usa a su manera.
  const frozen = parsePayload(c.payload);
  const shell = frozen?.shell;
  const reality = frozen?.reality;
  const swap = frozen?.swap;
  const flatPenalty =
    shell != null
      ? Number(shell)
      : reality != null
        ? Number(reality)
        : swap != null
          ? Number(swap)
          : null;
  // Alcance de día del admin (cardDefs.dayScope): solo "first_of_day" cambia algo
  // (acota el barrido del día al primer partido); el resto es el default de todos.
  const dayScope = c.cardDefId ? defsById.get(c.cardDefId)?.dayScope : null;
  // Reclamo tardío: la sacó después de que arrancó el primer partido de su día (por
  // cagón) → −puntos al dueño. Se deriva del drawnAt; el monto lo pone applyCardEffects.
  const late = claimedLate(c.drawDate, c.drawnAt);
  return {
    id: c.id,
    cardType: c.cardType as CardType,
    ownerId: c.participantId,
    targetId: c.targetParticipantId,
    effectMatchId,
    effectDate,
    reflected: c.reflected,
    playedAt: c.playedAt!,
    ...(dayScope === "first_of_day" ? { dayScope } : {}),
    ...(flatPenalty != null ? { flatPenalty } : {}),
    ...(late ? { late: true } : {}),
  };
}

/**
 * Resuelve cartas + rachas de un prode Diversión sobre los puntos base.
 * Sin estado: todo se deriva de las cartas jugadas y los resultados actuales.
 * (El Caldeador ya vino aplicado en la base, en getLeaderboard.)
 */
function resolveFun(
  cards: FunCardRow[],
  ptsByMember: Record<string, MatchPointsMap>,
  bracket: BracketState,
  people: { id: string; name: string }[],
  defsById: DefsById,
  // Puntos configurables de las posicionales planas (Remontada/Golpe): pisan el spec.
  flatAmounts: Partial<Record<CardType, number>>,
  // Puntos que cuesta reclamar la carta tarde (configurable por prode).
  lateClaimPenalty: number,
  // Cortes de racha estructurales (no de cartas): llaves que solo sumaron por el
  // +2 de penales. Se mergean con los overrides de cartas (las cartas ganan).
  streakBreaks: Record<string, Record<string, StreakOverride>> = {},
): FunResolution {
  const played = cards.filter((c) => c.status === "played" && c.playedAt);
  // Carta jugada por id, para resolver su nombre/emoji del mazo del prode.
  const rowById = new Map(played.map((c) => [c.id, c]));
  const nameById = Object.fromEntries(people.map((p) => [p.id, p.name]));
  const today = funToday();

  // Partidos con resultado, ordenados por kickoff (grupos + llaves).
  const resolvedIds = [...Object.keys(ptsByMember[people[0]?.id] ?? {})].filter((id) =>
    kickoffOf(id),
  );
  resolvedIds.sort(
    (a, b) =>
      new Date(kickoffOf(a)!).getTime() - new Date(kickoffOf(b)!).getTime() ||
      a.localeCompare(b),
  );
  const kickoffById = Object.fromEntries(resolvedIds.map((id) => [id, kickoffOf(id)!]));

  const playedEffects = played.map((c) => toEffect(c, defsById));

  const effects = applyCardEffects({
    cards: playedEffects,
    base: ptsByMember,
    matchOrder: resolvedIds,
    kickoffById,
    flatAmounts,
    lateClaimPenalty,
  });

  // Partidos ya jugados (con resultado): un efecto atado a otro partido sigue pendiente.
  const hasResult = new Set(resolvedIds);

  // Overlays sociales activos: el último de cada tipo por víctima (status played;
  // el Borrón los pasa a consumed al jugarse).
  const overlayByMember: Record<string, FunOverlay> = {};
  const socialKinds: Record<string, keyof FunOverlay> = {
    apodo: "nickname",
    foto: "avatar",
    microfono: "message",
  };
  for (const c of [...played].sort((a, b) => a.playedAt!.getTime() - b.playedAt!.getTime())) {
    const kind = socialKinds[c.cardType];
    if (!kind || !c.targetParticipantId) continue;
    // Si rebotó en un Espejito, el apodo/foto/mensaje se lo come el que lo tiró.
    const victim = c.reflected ? c.participantId : c.targetParticipantId;
    const payload = parsePayload(c.payload);
    const byName = c.reflected
      ? `${nameById[c.targetParticipantId] ?? "—"} (espejito)`
      : (nameById[c.participantId] ?? "—");
    const overlay = (overlayByMember[victim] ??= {});
    if (kind === "nickname" && payload?.apodo)
      overlay.nickname = { text: payload.apodo, byName };
    if (kind === "avatar" && payload?.imagen)
      overlay.avatar = { dataUrl: payload.imagen, byName };
    if (kind === "message" && payload?.mensaje)
      overlay.message = { text: payload.mensaje, byName };
  }

  const infoByMember: FunResolution["infoByMember"] = {};
  const streakBonusByMatch: Record<string, Record<string, number>> = {};
  // Defensas/buffs del día (escudo, espejito, aguante, var): se muestran como
  // "activos" mientras su jornada sea hoy o futura; nunca van a pendingEffects.
  const dayDefenses = new Set<CardType>(["escudo", "espejito", "aguante", "var"]);
  for (const person of people) {
    const mine = played.filter((c) => c.participantId === person.id);

    // El Fernet de Fernemo (aguante) protege la racha vía overrides de día
    // (applyCardEffects → "protect"), no como protección suelta del próximo 0.
    const streak = computeStreak({
      points: effects.points[person.id] ?? {},
      matchOrder: resolvedIds,
      kickoffById,
      // Corte por +2-de-penales primero; un override de carta (Fernet protege,
      // filtro saltea) pisa al estructural si la jugaron sobre ese partido.
      overrides: {
        ...streakBreaks[person.id],
        ...effects.streakOverrides[person.id],
      },
    });
    if (Object.keys(streak.bonusByMatch).length > 0)
      streakBonusByMatch[person.id] = streak.bonusByMatch;

    const activeDayCards: FunLeaderboardInfo["activeDayCards"] = [];
    const dayCardView = (type: CardType) => {
      const card = mine.find((c) => c.cardType === type);
      const v = (card ? viewOf(card, defsById) : CARD_CATALOG[type]) ?? CARD_CATALOG[type];
      return { cardType: type, name: v?.name ?? type, emoji: v?.emoji ?? "🃏", rarity: v?.rarity ?? "comun" };
    };
    const activeDay = (type: CardType) =>
      mine.some((c) => c.cardType === type && c.effectDate != null && c.effectDate >= today);
    if (activeDay("escudo")) activeDayCards.push(dayCardView("escudo"));
    if (activeDay("espejito")) activeDayCards.push(dayCardView("espejito"));
    if (activeDay("aguante")) activeDayCards.push(dayCardView("aguante"));
    if (activeDay("var")) activeDayCards.push(dayCardView("var"));

    // Efectos pendientes que afectan a esta persona: atados a un partido sin
    // resultado, o al día en curso. Las defensas del día van en activeDayCards.
    const pendingEffects = playedEffects
      .filter((c) => {
        if (dayDefenses.has(c.cardType)) return false;
        if (affectedIdOf(c) !== person.id) return false;
        if (c.effectMatchId) {
          if (hasResult.has(c.effectMatchId)) return false;
          // hasResult sólo trae partidos que puntúan para este prode; uno anterior
          // al startDate queda afuera. Si su día ya pasó, la carta igual venció.
          const k = kickoffOf(c.effectMatchId);
          return !(k && matchDay(k) < today);
        }
        if (c.effectDate) return c.effectDate >= today;
        return false;
      })
      .map((c) => {
        const row = rowById.get(c.id);
        const v = row ? viewOf(row, defsById) : CARD_CATALOG[c.cardType];
        return {
          cardType: c.cardType,
          name: v?.name ?? c.cardType,
          emoji: v?.emoji ?? "🃏",
          matchId: c.effectMatchId,
          day: c.effectDate,
          fromName:
            CARD_CATALOG[c.cardType]?.kind === "attack" && c.ownerId !== person.id
              ? (nameById[c.ownerId] ?? null)
              : null,
        };
      });

    infoByMember[person.id] = {
      cardDelta: effects.delta[person.id] ?? 0,
      streakCurrent: streak.current,
      streakBest: streak.best,
      streakBonus: streak.bonus,
      protectedMatchIds: streak.protectedMatchIds,
      activeDayCards,
      pendingEffects,
      ...(overlayByMember[person.id] ? { overlay: overlayByMember[person.id] } : {}),
    };
  }

  return { effects, infoByMember, streakBonusByMatch };
}

export type HeldCard = {
  id: string;
  def: CardDef;
  drawDate: string;
  /** Blanco fijo del admin (si la carta solo se le puede tirar a una persona). */
  restrictedTargetId: string | null;
  /** Momento en que se vence la ventana para jugarla (drawnAt + 10 min). */
  expiresAt: Date;
};

export type FunFeedItem = {
  id: string;
  at: Date;
  /** Día (yyyy-mm-dd, huso MX) en que se jugó — para agrupar el historial. */
  day: string;
  ownerName: string;
  targetName: string | null;
  cardType: CardType;
  /** Nombre/emoji del mazo del prode (re-skin), no los del catálogo. */
  name: string;
  emoji: string;
  /** true si el ataque rebotó contra un Anulo mufa. */
  blocked: boolean;
  /** true si rebotó en un Espejito y volvió al que la tiró. */
  reflected: boolean;
  /** true si fue un autotiro: sacó el ataque y no se lo jugó a nadie, le rebotó solo. */
  backfire: boolean;
  /** true si NO sacó la carta del día anterior y el barrido se la aplicó solo. */
  auto: boolean;
  /** true si la sacó tarde (post primer partido): la perdió, solo comió el descuento. */
  late: boolean;
  /** true si fue una maldición que le tocó al reclamar. */
  curse: boolean;
  /** Detalle social (el apodo puesto, el mensaje fijado). */
  detail: string | null;
  /**
   * Solo para el dueño de una defensa secreta: la carta real que está detrás del
   * señuelo. El resto (y un screenshot) ve la legendaria falsa; el dueño ve una
   * nota privada con la verdadera.
   */
  secretReal?: { name: string; emoji: string };
};

export type FunState = {
  today: string;
  /** Ya reclamó la carta de hoy en este prode. */
  claimedToday: boolean;
  canClaim: boolean;
  /** Día de descanso: hoy no hay partidos, así que no hay carta para sacar. */
  noMatchesToday: boolean;
  /** Carta sin resolver (pidió víctima/apodo/foto al salir): bloquea el sorteo. */
  pending: HeldCard | null;
  /**
   * Ya arrancó el primer partido de hoy y todavía no reclamaste: la podés sacar igual,
   * pero te cuesta `lateClaimPenalty` puntos (llegaste tarde). false si ya reclamaste
   * o si no hay partidos hoy.
   */
  lateClaim: boolean;
  /** Cuántos puntos cuesta reclamar tarde en este prode (para el cartel). */
  lateClaimPenalty: number;
  /**
   * Sacaste una carta que pedía elección y se te venció la ventana de 10 min sin
   * jugarla: la perdiste. Guarda el nombre/emoji para el cartel (null si no aplica).
   */
  lostHeld: { name: string; emoji: string } | null;
  /** Carta que el visitante ya sacó hoy (para poder compartirla tras recargar). */
  myCardToday:
    | (Pick<CardDef, "name" | "emoji" | "rarity" | "description"> & {
        curse: boolean;
        /** La sacó tarde: la perdió (solo comió el descuento). */
        lost: boolean;
      })
    | null;
  /** Historial completo de jugadas, más nuevas primero (la UI agrupa por día). */
  feed: FunFeedItem[];
  /**
   * Días de descanso (sin partidos) del torneo hasta hoy: no tienen jugadas, así que
   * la UI los intercala en el libro de pases con un cartel de "día de descanso".
   */
  restDays: string[];
};

// 15 personas × ~1 jugada/día × 39 días ≈ 600, más maldiciones y bloqueos:
// margen amplio para no truncar el historial a mitad de torneo.
const FEED_LIMIT = 1500;

/** Estado del modo Diversión para el visitante: mano, sorteo del día y actividad. */
export async function getFunState(pool: Pool, viewerId: string): Promise<FunState> {
  const [cards, memberIds, defsById, deckByMechanic, flat] = await Promise.all([
    db.select().from(funCards).where(eq(funCards.poolId, pool.id)),
    getPoolMemberIds(pool.id),
    loadDefsById(pool.id),
    loadDeckByMechanic(pool.id),
    loadFlatAmounts(pool.id),
  ]);
  const people = memberIds.length
    ? await db.select().from(participants).where(inArray(participants.id, memberIds))
    : [];
  const nameById = Object.fromEntries(people.map((p) => [p.id, p.name]));

  const now = new Date();
  const today = funToday(now);
  const mine = cards.filter((c) => c.participantId === viewerId);

  // La "held" del DÍA (a lo sumo una: índice único por prode/día). Es un ataque/social
  // que pediste y no resolviste. Solo vive la jornada en que la sacaste (una held de
  // otro día está vencida) y ADEMÁS tenés 10 min desde que la sacaste para jugarla:
  //  - dentro de la ventana → `pending` (reabre el modal, bloquea el sorteo).
  //  - pasados los 10 min → la perdiste (`lostHeld`, cartel): el barrido nocturno la
  //    termina de resolver (autotiro si era ataque).
  const heldToday = mine.find(
    (c) => c.status === "held" && c.drawDate === today && CARD_CATALOG[c.cardType as CardType],
  );
  const heldDef = heldToday
    ? (viewOf(heldToday, defsById) ?? CARD_CATALOG[heldToday.cardType as CardType])
    : null;
  const heldGone = heldToday ? heldExpired(heldToday.drawnAt, now) : false;

  const pending: HeldCard | null =
    heldToday && heldDef && !heldGone
      ? {
          id: heldToday.id,
          def: heldDef,
          drawDate: heldToday.drawDate,
          restrictedTargetId: heldToday.cardDefId
            ? (defsById.get(heldToday.cardDefId)?.restrictedTargetId ?? null)
            : null,
          expiresAt: new Date(heldToday.drawnAt.getTime() + HELD_PLAY_WINDOW_MS),
        }
      : null;

  const lostHeld =
    heldToday && heldDef && heldGone ? { name: heldDef.name, emoji: heldDef.emoji } : null;

  const claimedToday = mine.some((c) => c.drawDate === today);

  // Día de descanso (sin partidos): no hay carta. No se puede sacar (el barrido
  // tampoco maldice esos días, ver funSweep). El día cambia a la medianoche de MX.
  const noMatchesToday = !hasMatchesOnDay(today);

  // Reclamo tardío: el primer partido de hoy ya arrancó y todavía no sacaste carta.
  // La podés sacar igual, pero te va a costar `lateClaimPenalty` puntos (por cagón).
  const firstKick = firstKickoffOfDay(today);
  const lateClaim = !claimedToday && firstKick != null && now.getTime() >= firstKick;

  // Carta de hoy del visitante (para compartirla aunque ya haya recargado).
  const myTodayCard = mine.find((c) => c.drawDate === today);
  const myTodayDef = myTodayCard
    ? (viewOf(myTodayCard, defsById) ?? CARD_CATALOG[myTodayCard.cardType as CardType])
    : null;
  // La sacó tarde y NO era maldición → la perdió (cartel también tras recargar). Una
  // maldición tardía le cayó igual: se muestra normal (no como "perdida").
  const myTodayLate =
    myTodayCard != null &&
    myTodayDef?.kind !== "curse" &&
    claimedLate(myTodayCard.drawDate, myTodayCard.drawnAt);
  const myCardToday = myTodayDef
    ? {
        name: myTodayDef.name,
        emoji: myTodayDef.emoji,
        rarity: myTodayDef.rarity,
        description: myTodayDef.description,
        curse: myTodayDef.kind === "curse",
        lost: myTodayLate,
      }
    : null;

  // Las defensas (escudo/espejito) son SECRETAS mientras dura su jornada: para
  // TODOS (también el dueño, por si saca un screenshot) se muestran con un SEÑUELO
  // — una legendaria auto-buff del mazo, con su efecto y todo, indistinguible de
  // una jugada real — así no se nota el hueco ni se sabe quién está protegido. Al
  // dueño le sumamos una nota privada con la carta real (para que no se confunda).
  // Cuando un ataque la dispara, el rebote/bloqueo del ATAQUE sí aparece en el acto
  // (eso revela que la tenía); y recién al día siguiente aparece "la original".
  //
  // El secreto dura hasta el reset de las 0hs de México (cuando `today` avanza),
  // igual que el badge de la tabla — NO hasta que arranca el último partido (eso
  // haría `bindDay` y revelaría antes de tiempo).
  const feed: FunFeedItem[] = cards
    .filter((c) => c.status !== "held" && c.playedAt)
    .sort((a, b) => b.playedAt!.getTime() - a.playedAt!.getTime())
    .slice(0, FEED_LIMIT)
    .map((c) => {
      const isDefense = c.cardType === "escudo" || c.cardType === "espejito";
      const secretToday = isDefense && c.effectDate != null && c.effectDate >= today;

      const ownerName = nameById[c.participantId] ?? "—";

      // Señuelo: mostramos una carta falsa (cosmético del mazo), nunca la defensa
      // real. Usamos el señuelo GUARDADO al jugarla (estable); si es una defensa
      // vieja sin señuelo guardado, lo derivamos del id (mismo algoritmo). Al dueño
      // le adjuntamos la real como nota privada.
      if (secretToday) {
        const stored = parsePayload(c.payload)?.decoy;
        const decoyMech =
          typeof stored === "string" && CARD_CATALOG[stored as CardType]
            ? (stored as CardType)
            : pickDecoyMechanic(c.id);
        const cos = deckByMechanic.get(decoyMech);
        const real = viewOf(c, defsById) ?? CARD_CATALOG[c.cardType as CardType];
        return {
          id: c.id,
          at: c.playedAt!,
          day: funToday(c.playedAt!),
          ownerName,
          targetName: null,
          cardType: decoyMech,
          name: cos?.name ?? CARD_CATALOG[decoyMech].name,
          emoji: cos?.emoji ?? CARD_CATALOG[decoyMech].emoji,
          blocked: false,
          reflected: false,
          backfire: false,
          auto: false,
          late: false,
          curse: false, // el pool de señuelos es todo positivo: nunca maldición
          detail: null,
          ...(c.participantId === viewerId && real
            ? { secretReal: { name: real.name, emoji: real.emoji } }
            : {}),
        };
      }

      const def = viewOf(c, defsById) ?? CARD_CATALOG[c.cardType as CardType];
      const payload = parsePayload(c.payload);
      const detail =
        c.cardType === "apodo"
          ? (payload?.apodo ?? null)
          : c.cardType === "microfono"
            ? (payload?.mensaje ?? null)
            : null;
      // El día en que se jugó (para agrupar). Una jugada a mano siempre cae el día
      // que se sacó; si el día de jugada NO coincide con el de sorteo, fue el barrido
      // del cron: autotiro (reflejado a sí mismo) o auto-maldición (no la sacó).
      const playedDay = funToday(c.playedAt!);
      const backfire = c.reflected && c.targetParticipantId === c.participantId;
      const auto = playedDay !== c.drawDate && !backfire;
      // Sacada tarde: la perdió (no valió), solo comió el descuento. Las maldiciones
      // tardías NO cuentan como "perdidas" (le cayeron igual): narran normal.
      const late = claimedLate(c.drawDate, c.drawnAt) && def?.kind !== "curse";
      return {
        id: c.id,
        at: c.playedAt!,
        day: playedDay,
        ownerName,
        targetName: c.targetParticipantId ? (nameById[c.targetParticipantId] ?? "—") : null,
        cardType: c.cardType as CardType,
        name: def?.name ?? c.cardType,
        emoji: def?.emoji ?? "🃏",
        blocked: c.status === "blocked",
        reflected: c.reflected,
        // Autotiro: reflejado y apuntado a sí mismo (lo marca el barrido del cron).
        backfire,
        // Auto-maldición: cayó por un día ya cerrado que no reclamó (le cayó sola).
        auto,
        late,
        curse: def?.kind === "curse",
        detail,
      };
    });

  return {
    today,
    claimedToday,
    canClaim: !claimedToday && !pending && !noMatchesToday,
    noMatchesToday,
    pending,
    lateClaim,
    lateClaimPenalty: flat.lateClaimPenalty,
    lostHeld,
    myCardToday,
    feed,
    restDays: restDaysUntil(today),
  };
}

export type PlayContext = {
  memberIds: string[];
  /** Tabla actual (para resolver target y mostrar nombres). */
  rows: LeaderboardRow[];
  /** id del escudo secreto activo de la víctima (si tiene): anula el ataque. */
  targetShieldCardId: string | null;
  /** id del espejito secreto activo de la víctima (si tiene): rebota el ataque. */
  targetMirrorCardId: string | null;
};

/** Contexto para jugar una carta: tabla actual + defensas de la víctima. */
export async function getPlayContext(
  pool: Pool,
  ownerId: string,
  targetId: string | null,
): Promise<PlayContext> {
  const [rows, cards, memberIds] = await Promise.all([
    getLeaderboard(pool),
    db.select().from(funCards).where(eq(funCards.poolId, pool.id)),
    getPoolMemberIds(pool.id),
  ]);

  // Las defensas son del día: un escudo/espejito protege contra los ataques de su
  // misma jornada (effectDate === la jornada del ataque) y NO se consume, así que
  // frena todos los del día. La jornada del ataque es la de jugarlo ahora.
  const jornada = bindDay(new Date());
  const dayShield = (memberId: string, type: CardType) =>
    cards
      .filter(
        (c) =>
          c.participantId === memberId &&
          c.cardType === type &&
          c.status === "played" &&
          c.effectDate != null &&
          c.effectDate === jornada,
      )
      .sort((a, b) => (a.playedAt?.getTime() ?? 0) - (b.playedAt?.getTime() ?? 0))[0]?.id ??
    null;

  return {
    memberIds,
    rows,
    targetShieldCardId: targetId ? dayShield(targetId, "escudo") : null,
    targetMirrorCardId: targetId ? dayShield(targetId, "espejito") : null,
  };
}

export type MatchPredictionRow = {
  id: string;
  name: string;
  homeGoals: number;
  awayGoals: number;
  // Caldeador: marcador al azar (ya con el flip de la Piedrambre aplicado si hubo) que
  // le pisó el pronóstico. Presente solo si la víctima recibió la carta ese día.
  caldeado?: { homeGoals: number; awayGoals: number };
  // Piedrambre: su pronóstico se computa dado vuelta.
  flipped?: boolean;
};

/**
 * Cartas que pisan los pronósticos del día (modo Diversión), por (jugador, partido):
 *  - caldeadoBy[`${pid}:${matchId}`] = id de la carta Caldeador (resultado al azar).
 *  - flippedBy contiene `${pid}:${matchId}` si la Piedrambre lo dio vuelta.
 * En prodes normales no hay funCards, así que devuelve mapas vacíos.
 */
async function loadForecastOverrides(
  poolId: string,
  bracket: BracketState,
): Promise<{ caldeadoBy: Record<string, string>; flippedBy: Set<string> }> {
  const caldeadoBy: Record<string, string> = {};
  const flippedBy = new Set<string>();
  const cards = await db.select().from(funCards).where(eq(funCards.poolId, poolId));
  // El Caldeador/Piedrambre pisa TODOS los partidos del día (jugados o no), para
  // que el marcador al azar se vea también antes de que haya resultado.
  for (const c of cards) {
    if (c.status !== "played" || !c.playedAt || !c.effectDate) continue;
    if (c.cardType === "caldeador") {
      const affected = c.reflected ? c.participantId : c.targetParticipantId;
      if (!affected) continue;
      for (const mid of matchIdsOnDay(c.effectDate, bracket)) caldeadoBy[`${affected}:${mid}`] = c.id;
    } else if (c.cardType === "piedrambre") {
      for (const mid of matchIdsOnDay(c.effectDate, bracket)) flippedBy.add(`${c.participantId}:${mid}`);
    }
  }
  return { caldeadoBy, flippedBy };
}

/** Pronósticos de los miembros del prode agrupados por partido (matchId → filas). */
export async function getPredictionsByMatch(
  poolId: string,
  isFun = false,
): Promise<Record<string, MatchPredictionRow[]>> {
  const memberIds = await getPoolMemberIds(poolId);
  if (memberIds.length === 0) return {};
  const [people, preds] = await Promise.all([
    db.select().from(participants).where(inArray(participants.id, memberIds)),
    db.select().from(matchPredictions),
  ]);
  const nameById: Record<string, string> = Object.fromEntries(
    people.map((p) => [p.id, p.name]),
  );
  const byMatch: Record<string, MatchPredictionRow[]> = {};
  for (const p of preds) {
    if (!(p.participantId in nameById)) continue;
    (byMatch[p.matchId] ??= []).push({
      id: p.participantId,
      name: nameById[p.participantId] ?? "—",
      homeGoals: p.homeGoals,
      awayGoals: p.awayGoals,
    });
  }
  // Modo Diversión: pisar los pronósticos con el Caldeador / Piedrambre.
  if (isFun) {
    const bracket = await getBracketState();
    const { caldeadoBy, flippedBy } = await loadForecastOverrides(poolId, bracket);
    for (const [matchId, rows] of Object.entries(byMatch)) {
      for (const row of rows) {
        const cId = caldeadoBy[`${row.id}:${matchId}`];
        const flip = flippedBy.has(`${row.id}:${matchId}`);
        if (!cId && !flip) continue;
        let eff: Score = cId
          ? caldeadorScore(cId, matchId)
          : { homeGoals: row.homeGoals, awayGoals: row.awayGoals };
        if (flip) eff = { homeGoals: eff.awayGoals, awayGoals: eff.homeGoals };
        if (cId) row.caldeado = { homeGoals: eff.homeGoals, awayGoals: eff.awayGoals };
        if (flip) row.flipped = true;
      }
    }
  }
  for (const rows of Object.values(byMatch)) {
    rows.sort((a, b) => a.name.localeCompare(b.name, "es"));
  }
  return byMatch;
}

export async function getParticipantCount(poolId: string): Promise<number> {
  const ids = await getPoolMemberIds(poolId);
  return ids.length;
}

/** Total de jugadores en toda la plataforma (para la portada). */
export async function getTotalParticipantCount(): Promise<number> {
  const rows = await db.select({ id: participants.id }).from(participants);
  return rows.length;
}

export type MatchDetail = {
  id: string;
  group: string;
  homeCode: string;
  awayCode: string;
  date: string;
  pred: { home: number; away: number } | null;
  real: { home: number; away: number } | null;
  points: number;
  // Caldeador: marcador al azar que le reemplazó el pronóstico (con eso se puntúa).
  caldeado?: { home: number; away: number };
  // Piedrambre: su pronóstico se computó dado vuelta.
  flipped?: boolean;
};

export type KoDetail = {
  id: string;
  round: string;
  home: string | null;
  away: string | null;
  homeLabel: string;
  awayLabel: string;
  pred: { home: number; away: number; advance: string } | null;
  real: { home: number; away: number; penalties: boolean } | null;
  winner: string | null;
  points: number;
  caldeado?: { home: number; away: number; advance: string };
  flipped?: boolean;
};

export type ParticipantDetail = {
  name: string;
  extras: ExtraPick;
  realExtras: ExtraPick;
  matches: MatchDetail[];
  ko: KoDetail[];
  bracketGenerated: boolean;
};

/**
 * Detalle completo de pronósticos de un participante (para el drawer de la tabla).
 * Con `poolId` (modo Diversión) aplica el Caldeador y la Piedrambre: muestra el
 * marcador al azar que le vomitaron y puntúa como en la tabla.
 */
export async function getParticipantDetail(
  id: string,
  poolId?: string,
): Promise<ParticipantDetail | null> {
  const person = await getParticipant(id);
  if (!person) return null;

  const [preds, extras, koPreds, results, tourney, bracket] = await Promise.all([
    getParticipantPredictions(id),
    getParticipantExtras(id),
    getParticipantKoPredictions(id),
    getResultsMap(),
    getTournamentResult(),
    getBracketState(),
  ]);

  // Cartas que le pisan los pronósticos a este jugador en este prode (modo Diversión).
  const { caldeadoBy, flippedBy } = poolId
    ? await loadForecastOverrides(poolId, bracket)
    : { caldeadoBy: {} as Record<string, string>, flippedBy: new Set<string>() };

  const { MATCHES } = await import("../fixtures");
  const matches: MatchDetail[] = MATCHES.map((m) => {
    const p = preds[m.id];
    const r = results[m.id];
    const cId = caldeadoBy[`${id}:${m.id}`];
    const flip = flippedBy.has(`${id}:${m.id}`);
    // Pronóstico efectivo: el random del Caldeador (si hay), luego dado vuelta por
    // la Piedrambre (si aplica). Mismo orden que la tabla.
    let eff: Score | undefined = cId ? caldeadorScore(cId, m.id) : p;
    if (eff && flip) eff = { homeGoals: eff.awayGoals, awayGoals: eff.homeGoals };
    return {
      id: m.id,
      group: m.group,
      homeCode: m.homeCode,
      awayCode: m.awayCode,
      date: m.date,
      pred: p ? { home: p.homeGoals, away: p.awayGoals } : null,
      real: r ? { home: r.homeGoals, away: r.awayGoals } : null,
      points: cId || flip ? matchPoints(eff, r) : matchPoints(p, r),
      ...(cId && eff ? { caldeado: { home: eff.homeGoals, away: eff.awayGoals } } : {}),
      ...(flip ? { flipped: true } : {}),
    };
  });

  const ko: KoDetail[] = bracket.matches.map((m) => {
    const p = koPreds[m.id];
    const cId = caldeadoBy[`${id}:${m.id}`];
    const flip = flippedBy.has(`${id}:${m.id}`);
    let eff =
      cId && m.home && m.away ? caldeadorKoPred(cId, m.id, m.home, m.away) : p;
    if (eff && flip) eff = { ...eff, homeGoals: eff.awayGoals, awayGoals: eff.homeGoals };
    const pts =
      eff && m.result
        ? knockoutPoints(eff, m.result as KoReal)
        : 0;
    return {
      id: m.id,
      round: m.round,
      home: m.home,
      away: m.away,
      homeLabel: m.homeLabel,
      awayLabel: m.awayLabel,
      pred: p ? { home: p.homeGoals, away: p.awayGoals, advance: p.advance } : null,
      real: m.result
        ? { home: m.result.homeGoals, away: m.result.awayGoals, penalties: m.result.penalties }
        : null,
      winner: m.winner,
      points: pts,
      ...(cId && eff
        ? { caldeado: { home: eff.homeGoals, away: eff.awayGoals, advance: eff.advance } }
        : {}),
      ...(flip ? { flipped: true } : {}),
    };
  });

  return {
    name: person.name,
    extras,
    realExtras: tourney,
    matches,
    ko,
    bracketGenerated: bracket.generated,
  };
}

// ---------- Llaves / eliminatorias ----------

export async function getKnockoutResultsMap(): Promise<Record<string, KoResult>> {
  const rows = await db.select().from(knockoutResults);
  return Object.fromEntries(
    rows.map((r) => [
      r.matchId,
      {
        homeGoals: r.homeGoals,
        awayGoals: r.awayGoals,
        penalties: r.penalties,
        penWinner: r.penWinner ?? null,
      },
    ]),
  );
}

export type BracketState = {
  generated: boolean;
  matches: ResolvedKoMatch[];
};

/** Estado del cuadro: si fue generado, devuelve los cruces resueltos (con resultados). */
export async function getBracketState(): Promise<BracketState> {
  const [metaRows, koResults, groupResults] = await Promise.all([
    db.select().from(bracketMeta).where(eq(bracketMeta.id, 1)),
    getKnockoutResultsMap(),
    getResultsMap(),
  ]);
  const meta = metaRows[0];
  if (!meta) return { generated: false, matches: [] };

  const r32 = JSON.parse(meta.r32Json) as Record<string, { home: string; away: string }>;
  const standings = allGroupStandings(groupResults);
  return { generated: true, matches: resolveBracket(r32, koResults, standings) };
}

export async function getParticipantKoPredictions(
  id: string,
): Promise<Record<string, { homeGoals: number; awayGoals: number; advance: string }>> {
  const rows = await db
    .select()
    .from(knockoutPredictions)
    .where(eq(knockoutPredictions.participantId, id));
  const map: Record<string, { homeGoals: number; awayGoals: number; advance: string }> = {};
  for (const r of rows)
    map[r.matchId] = { homeGoals: r.homeGoals, awayGoals: r.awayGoals, advance: r.advance };
  return map;
}

export type KoPredictionRow = {
  id: string;
  name: string;
  homeGoals: number;
  awayGoals: number;
  advance: string;
  // Caldeador: pronóstico al azar (ya con el flip de la Piedrambre si hubo) que le pisó
  // el cruce. Presente solo si la víctima recibió la carta ese día.
  caldeado?: { homeGoals: number; awayGoals: number; advance: string };
  // Piedrambre: el marcador se computa dado vuelta.
  flipped?: boolean;
};

/** Pronósticos de knockout de los miembros del prode, agrupados por cruce. */
export async function getKoPredictionsByMatch(
  poolId: string,
  isFun = false,
): Promise<Record<string, KoPredictionRow[]>> {
  const memberIds = await getPoolMemberIds(poolId);
  if (memberIds.length === 0) return {};
  const [people, preds] = await Promise.all([
    db.select().from(participants).where(inArray(participants.id, memberIds)),
    db.select().from(knockoutPredictions),
  ]);
  const nameById: Record<string, string> = Object.fromEntries(
    people.map((p) => [p.id, p.name]),
  );
  const byMatch: Record<string, KoPredictionRow[]> = {};
  for (const p of preds) {
    if (!(p.participantId in nameById)) continue;
    (byMatch[p.matchId] ??= []).push({
      id: p.participantId,
      name: nameById[p.participantId] ?? "—",
      homeGoals: p.homeGoals,
      awayGoals: p.awayGoals,
      advance: p.advance,
    });
  }
  // Modo Diversión: pisar los pronósticos con el Caldeador / Piedrambre (igual que en grupos).
  if (isFun) {
    const bracket = await getBracketState();
    const homeAway: Record<string, { home: string | null; away: string | null }> =
      Object.fromEntries(bracket.matches.map((m) => [m.id, { home: m.home, away: m.away }]));
    const { caldeadoBy, flippedBy } = await loadForecastOverrides(poolId, bracket);
    for (const [matchId, rows] of Object.entries(byMatch)) {
      const ha = homeAway[matchId];
      for (const row of rows) {
        const cId = caldeadoBy[`${row.id}:${matchId}`];
        const flip = flippedBy.has(`${row.id}:${matchId}`);
        if (!cId && !flip) continue;
        let eff =
          cId && ha?.home && ha?.away
            ? caldeadorKoPred(cId, matchId, ha.home, ha.away)
            : { homeGoals: row.homeGoals, awayGoals: row.awayGoals, advance: row.advance };
        if (flip) eff = { ...eff, homeGoals: eff.awayGoals, awayGoals: eff.homeGoals };
        if (cId && ha?.home && ha?.away) row.caldeado = { ...eff };
        if (flip) row.flipped = true;
      }
    }
  }
  for (const rows of Object.values(byMatch)) rows.sort((a, b) => a.name.localeCompare(b.name, "es"));
  return byMatch;
}
