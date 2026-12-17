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

# Webhook and message log

The code is in `src/routes/webhook.ts`, `src/messaging/` and `src/channels/`; the tests are in `test/webhook/`.

## 6. The duplicate check is the insert into Message

Every incoming message is inserted into `Message` before anything else happens to it. The `(channel, externalMessageId)` unique constraint makes a second copy fail with P2002. The webhook then returns 200 and does nothing more. Like the exclusion constraint, this holds even when both copies arrive in the same instant, because the database decides, not a "have I seen this?" check.

The customer upsert and the message insert run in one transaction. When the message turns out to be a duplicate, the transaction rolls back, so a duplicate leaves no trace at all. The upsert is raw `INSERT ... ON CONFLICT`, because two first messages from a new chat could otherwise both try to create the customer.

## 7. A Telegram message's id is "chat id:message id"

Telegram's `message_id` is unique only within one chat, so two customers can both send message 1. `update_id` is unique per bot, but Telegram may restart it at a random number after a week with no updates. The pair `<chat.id>:<message_id>` names the message itself and is the same on every redelivery.

## 8. Reply after acknowledging; 500 only when nothing was logged

Telegram resends an update when it doesn't get a 2xx quickly. So the webhook logs the message, returns 200, and only then works out and sends the reply. Step 5 adds an LLM call to that reply, and it must not make Telegram resend.

| Situation | Status | Why |
| --- | --- | --- |
| Missing or wrong secret header | 401 | Not from Telegram |
| Not a text message (sticker, edit...) | 200 | Nothing to do; a retry wouldn't change that |
| Duplicate | 200 | Already handled |
| Logged | 200 | Reply follows in the background |
| Logging failed (e.g. DB down) | 500 | Nothing has happened yet, so Telegram's retry is safe and the message isn't lost |

**Trade-off:** if the reply fails after the 200, Telegram won't resend, and a resend would be dropped as a duplicate anyway. The customer gets no answer to that message. The error is logged.

Background replies are tracked (`src/background.ts`) so tests can wait for them without sleeping, and the server finishes them before it shuts down.

## 9. Outgoing messages are logged after they are sent

`sendAndLog` writes the OUT row only once the channel accepts the message. So the log shows what customers actually received, not what we tried to send.
