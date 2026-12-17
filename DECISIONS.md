# Design decisions

Booking choices that aren't obvious from reading the code. The code is in `src/booking/`; the tests that prove each point are in `test/booking/`.

## 1. A database constraint prevents double-booking; a per-day lock keeps it fast

A Postgres exclusion constraint (`booking_no_overlap`) refuses any two confirmed bookings for the same barber that overlap in time. That constraint is what guarantees no double-booking. Our code does not check "is it free?" before inserting, because two requests could both pass that check.

Before inserting, each booking also takes a transaction-scoped advisory lock on its shop-local day:

```sql
SELECT pg_advisory_xact_lock(hashtext('booking-day:2027-03-10'));
```

Two bookings for the same day therefore run one after the other, and the second gets an immediate "slot taken" (SQLSTATE 23P01). The lock is safe for two reasons:

- A booking never spans two days, because the shop closes at 22:00.
- Each transaction takes only this one lock, so two transactions can never take locks in opposite orders.

**Trade-off:** bookings for different barbers on the same day also wait for each other. Each wait lasts one short transaction, which is fine for a two-barber shop. A lock per barber per day would let them run in parallel. But a booking for "any barber" tries several barbers, so it would need several locks, and two transactions could take them in opposite orders and deadlock.

## 2. Finding: concurrent inserts deadlock in the exclusion check

The same-second race test (two `createBooking` calls in `Promise.all`, same barber and slot) at first failed with **40P01 (deadlock detected)**, not 23P01. Here is why:

1. Each transaction inserts its row.
2. The exclusion check then finds the other transaction's uncommitted overlapping row and waits for it to finish.
3. Both are now waiting on each other. Postgres breaks the cycle by aborting one, but only after `deadlock_timeout` (1 second by default).

Retrying the aborted insert made the results correct. But each clash still cost a second, and the 20-iteration race test went past its 5-second limit. The day lock (decision 1) stops the deadlock happening at all. The race test file now runs in about 2.4 seconds.

The constraint was correct throughout. One test runs two concurrent inserts that skip our code and the lock, and exactly one gets through. Retrying after a deadlock (up to 5 times) stays in place as a backstop for any write path that skips the lock.

## 3. Bookings are inserted with raw SQL to get a reliable error code

When `prisma.booking.create` hits the exclusion constraint, it throws `PrismaClientUnknownRequestError` with no `code`. The `23P01` appears only inside the message text. A raw `INSERT ... RETURNING id` through `$queryRaw` throws `PrismaClientKnownRequestError` with code `P2010` and `meta.code === '23P01'`. That is a structured field, so it can be checked without matching message text (`src/booking/errors.ts`). After inserting, the code reads the booking back through Prisma, with its barber and service.

Each insert attempt runs inside a savepoint. In Postgres, a failed statement aborts the whole transaction. Rolling back to the savepoint undoes only the failed attempt, so a booking for "any barber" can try the next barber, and a failed reschedule can roll back with the old booking unchanged.

## 4. Times are on a 30-minute grid

Free slots start on the hour and half hour, from 10:00. The last one must end by 22:00 (for a haircut, the last start is 21:30). `createBooking` rejects any other start time with `off_grid`. This also applies to bookings staff add on the diary page, so every booking lines up with the diary's 30-minute rows. Both services last a whole number of half hours (30 and 60 minutes), so the grid leaves no unusable gaps.

## 5. When the customer has no preference, the lowest-id barber goes first

When the customer doesn't name a barber, `createBooking` tries barbers in id order (Ali, then Omar). `getFreeSlots` uses the same order, so the barber shown with a free slot is the one who gets the booking, unless someone else books them first. A reschedule tries the booking's current barber first, then the others.

**Trade-off:** the first barber gets more of the work. Possible improvements are to pick whichever barber has fewer bookings that day, or to let the customer choose.
