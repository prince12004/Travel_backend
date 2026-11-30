import { HttpStatus } from "@nestjs/common";
import { Prisma, type PrismaClient } from "@prisma/client";
import { AppError } from "../common/http";

/** One room type for one night: `date` is YYYY-MM-DD. */
export interface Hold { roomId: string; date: string; rooms: number }

type Tx = Prisma.TransactionClient;

const night = (date: string) => new Date(`${date}T00:00:00Z`);

/** Thrown when another request changed the same record first; withRetry runs the work again. */
export class ConcurrentChange extends Error {}

/**
 * Creates any missing room-night rows (with the room's default inventory).
 * Runs outside the booking transaction: in MongoDB a duplicate-key error aborts
 * the whole transaction, so a concurrent insert is simply ignored here instead.
 */
export async function ensureNights(db: PrismaClient, holds: Hold[]) {
  for (const hold of holds) {
    const where = { roomId_date: { roomId: hold.roomId, date: night(hold.date) } };
    if (await db.roomInventory.findUnique({ where, select: { id: true } })) continue;
    const room = await db.room.findUnique({ where: { id: hold.roomId }, select: { inventory: true } });
    if (!room) continue;
    try {
      await db.roomInventory.create({ data: { roomId: hold.roomId, date: night(hold.date), total: room.inventory } });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
    }
  }
}

/**
 * Applies a change to one night with compare-and-set, so a concurrent change
 * to the same row is never overwritten (it raises ConcurrentChange instead).
 */
async function adjust(tx: Tx, hold: Hold, change: (row: { total: number; booked: number; held: number; closed: boolean }) => { booked?: number; held?: number }) {
  const row = await tx.roomInventory.findUnique({ where: { roomId_date: { roomId: hold.roomId, date: night(hold.date) } } });
  if (!row) return false;
  const next = change(row);
  const result = await tx.roomInventory.updateMany({ where: { id: row.id, booked: row.booked, held: row.held }, data: next });
  if (result.count !== 1) throw new ConcurrentChange();
  return true;
}

/** Reserves room-nights. Fails, holding nothing, if any night is closed or sold out. */
export async function reserveNights(tx: Tx, holds: Hold[]) {
  for (const hold of holds) {
    const soldOut = () => new AppError(`Sorry, that room just sold out for ${hold.date}. Please choose other dates.`, HttpStatus.CONFLICT, "SOLD_OUT");
    const found = await adjust(tx, hold, (row) => {
      if (row.closed || row.total - row.booked - row.held < hold.rooms) throw soldOut();
      return { held: row.held + hold.rooms };
    });
    if (!found) throw soldOut();
  }
}

/** Gives back unpaid holds. */
export async function releaseHeld(tx: Tx, holds: Hold[]) {
  for (const hold of holds) await adjust(tx, hold, (row) => ({ held: Math.max(row.held - hold.rooms, 0) }));
}

/** Converts holds into booked room-nights once payment is received. */
export async function commitHeld(tx: Tx, holds: Hold[]) {
  for (const hold of holds) await adjust(tx, hold, (row) => ({ held: Math.max(row.held - hold.rooms, 0), booked: row.booked + hold.rooms }));
}

/** Returns paid room-nights to sale after a cancellation. */
export async function releaseBooked(tx: Tx, holds: Hold[]) {
  for (const hold of holds) await adjust(tx, hold, (row) => ({ booked: Math.max(row.booked - hold.rooms, 0) }));
}

/**
 * Runs a transaction, retrying when MongoDB reports a write conflict (P2034)
 * or another booking changed the same night first.
 */
export async function withRetry<T>(run: () => Promise<T>, attempts = 8): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      const retryable = error instanceof ConcurrentChange || (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034");
      if (!retryable) throw error;
      if (attempt >= attempts) throw new AppError("Lots of people are booking right now. Please try again.", HttpStatus.CONFLICT, "BUSY");
      // Exponential backoff with jitter so competing requests spread out.
      await new Promise((resolve) => setTimeout(resolve, Math.min(1000, 25 * 2 ** attempt) * (0.5 + Math.random())));
    }
  }
}
