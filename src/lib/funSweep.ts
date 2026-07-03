// Auto-maldición de los que NO sacaron carta. Es la otra mitad del Karma de
// Tabla: el karma le sube la maldición al líder, así que sin esto al líder le
// convenía esconderse (no sacar carta) para esquivarla. Corre en el cron diario
// cuando el día (huso MX) ya cerró.

import { randomUUID } from "crypto";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { funCards } from "@/lib/db/schema";
import { ensureFunPool, getPoolDeckRows, getPoolFunConfig } from "@/lib/db/decks";
import { caparazonPenalty, getDayRankSnapshot, type Pool } from "@/lib/db/queries";
import { fullSchedule, matchDay, pickDailyCard, pickPositionalCard, resolveDeck } from "@/lib/cards";

/**
 * A los que no sacaron carta el `date` cerrado les recalcula su sorteo
 * determinístico (por (prode, jugador, fecha)) y, si les tocaba maldición, se la
 * aplica igual — retroactivo al día, como el motor ya resuelve las cartas de día.
 * Las cartas que NO son maldición se pierden (no las jugaron): sacar carta sigue
 * siendo estrictamente conveniente (te quedás con los buffs y elegís a quién
 * atacar), pero NO sacarla ya no te salva de la maldición que el karma te hace
 * más probable estando primero.
 *
 * Solo para prodes con Karma de Tabla prendido (sin karma no hay sesgo por
 * posición ni incentivo a esconderse, así que no maldecimos a los distraídos) y
 * solo en días con partidos. Idempotente: solo inserta filas de maldición y el
 * índice único (prode, jugador, fecha) corta doble pasada o carrera con un
 * reclamo tardío.
 *
 * Devuelve cuántas maldiciones aplicó.
 */
export async function autoCurseUnclaimed(
  pool: Pool,
  date: string,
  memberIds: string[],
): Promise<number> {
  if (memberIds.length === 0) return 0;

  await ensureFunPool(pool.id); // idempotente: clona el mazo oficial si falta
  const config = await getPoolFunConfig(pool.id);

  const deck = resolveDeck(await getPoolDeckRows(pool.id), config);
  if (deck.length === 0) return 0;
  const hasPositional = deck.some((c) => c.positional);

  // Sin Karma de Tabla NI cartas posicionales no hay nada que aplicarle al que no
  // sacó: sin sesgo por posición no hay incentivo a esconderse. Con cualquiera de
  // los dos sí (el karma le sube la maldición al líder; las posicionales —Caparazón/
  // Golpe— le caen igual al puesto aunque se esconda).
  if (!config.karmaTabla && !hasPositional) return 0;

  // Una maldición de día sin partidos no haría nada y un -5 plano (Ramírez) por no
  // jugar en un día de descanso sería arbitrario: solo barremos días con partidos.
  if (!fullSchedule().some((m) => matchDay(m.kickoff) === date)) return 0;

  // Quién ya tiene carta de ese día (reclamada o ya barrida): no se toca.
  const existing = await db
    .select({ participantId: funCards.participantId })
    .from(funCards)
    .where(and(eq(funCards.poolId, pool.id), eq(funCards.drawDate, date)));
  const claimed = new Set(existing.map((r) => r.participantId));

  // Posición y semilla congeladas del día: las mismas que usó el sorteo de los que
  // sí jugaron, así el barrido reproduce exactamente su resultado (no esquivable).
  const { salt: daySalt, ranks } = await getDayRankSnapshot(pool, date);

  const now = new Date();
  let cursed = 0;
  for (const participantId of memberIds) {
    if (claimed.has(participantId)) continue;
    const seed = { poolId: pool.id, participantId, date, salt: daySalt };
    const pos = ranks.get(participantId);
    // Las posicionales corren primero (con o sin karma); si no pega ninguna y hay
    // karma, va el sorteo normal por rareza.
    const drawn =
      (pos ? pickPositionalCard(seed, deck, pos) : null) ??
      (config.karmaTabla ? pickDailyCard(seed, deck, config, pos) : null);
    // Buffs/ataques/sociales que no jugó: se pierden, no se insertan.
    if (!drawn || drawn.kind !== "curse") continue;
    // Caparazón Azul: congelá el monto contra la tabla al cierre del día.
    const payload =
      drawn.spec.outcome === "frozen_penalty"
        ? { shell: await caparazonPenalty(pool, participantId) }
        : undefined;
    await db
      .insert(funCards)
      .values({
        id: randomUUID(),
        poolId: pool.id,
        participantId,
        drawDate: date,
        cardType: drawn.type,
        cardDefId: drawn.defId,
        status: "played",
        drawnAt: now,
        playedAt: now,
        // Maldición de día → atada al día cerrado; las planas (Ramírez/Caparazón/Golpe) → null.
        effectDate: drawn.window === "day" ? date : null,
        payload: payload ? JSON.stringify(payload) : null,
      })
      .onConflictDoNothing();
    cursed += 1;
  }
  return cursed;
}

/**
 * Cartas que alguien SACÓ pero no jugó a tiempo (quedaron en "held" al cerrar el
 * `date`): se perdieron y quedan MUERTAS. No rebotan ni hacen nada — perder la carta
 * es perderla, listo. Las marca `consumed` (sin `playedAt`): así no entran a la tabla
 * (solo puntúan las `played`) ni al feed, y no se re-procesan.
 *
 * Corre en TODOS los prodes fun. Idempotente: solo toca filas que siguen en "held".
 * Devuelve cuántas cartas mató.
 */
export async function killUnplayedHeld(pool: Pool, date: string): Promise<number> {
  const res = await db
    .update(funCards)
    .set({ status: "consumed" })
    .where(
      and(
        eq(funCards.poolId, pool.id),
        eq(funCards.drawDate, date),
        eq(funCards.status, "held"),
      ),
    );
  return res.rowsAffected ?? 0;
}
