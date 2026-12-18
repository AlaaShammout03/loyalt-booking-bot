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
- Every transaction takes its day locks in the same order, and before it changes any booking. A new booking needs one day. A reschedule needs two, the old day and the new one, and takes them sorted by date. (A chat message also holds its customer's lock, always taken first; see decision 12.)

**Why "before it changes any booking" matters.** A reschedule first cancels the old booking, then inserts the new one. It used to take the day lock between those two steps, and that could deadlock. Another customer booking the slot being left held the day lock and waited in the exclusion check for the uncommitted cancel, while the reschedule waited for the day lock. `test/booking/reschedule-race.test.ts` forces that order; it failed with 40P01 until the locks moved to the start.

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
| Not a customer's message (group chat, edit, "pinned"...) | 200 | Nothing to do; a retry wouldn't change that |
| A photo, voice note, sticker... | 200 | Logged as `[photo]`, `[voice]`..., answered with "I can only read text messages" |
| Duplicate | 200 | Already handled |
| Logged | 200 | Reply follows in the background |
| Logging failed (e.g. DB down) | 500 | Nothing has happened yet, so Telegram's retry is safe and the message isn't lost |

Only private chats count. In a group, everyone would share one customer and could cancel each other's bookings.

If working out the reply fails (the database went away, for example), its transaction has rolled back, so nothing was booked or changed. The customer gets "Sorry, something went wrong on our side. Please try again."

**Trade-off:** if sending the reply fails, or the server stops between the 200 and the reply, Telegram won't resend, and a resend would be dropped as a duplicate anyway. The customer gets no answer to that message. Errors are logged.

Background replies are tracked (`src/background.ts`) so tests can wait for them without sleeping, and the server finishes them before it shuts down.

## 9. Outgoing messages are logged after they are sent

`sendAndLog` writes the OUT row only once the channel accepts the message. So the log shows what customers actually received, not what we tried to send.

# Conversation

The code is in `src/conversation/`, `src/understanding/` and `src/messaging/reply.ts`. The tests are in `test/conversation/` and `test/understanding/`.

## 10. The LLM reads the message; our code decides and writes every reply

The LLM's only job is to turn a message into a small JSON object: intent, date, time, am/pm, part of day, service, option number. It runs in JSON mode (`response_format: json_object`), and Zod checks the result. `null` counts as "not given". A date that doesn't exist or a 12-hour time is rejected. Anything else that fails throws `ParseError`. The customer then gets "Sorry, I didn't get that", and their saved state is left alone.

If the LLM doesn't answer at all (down, rate limited, or past the 10-second deadline), rewording wouldn't help. So the reply is different: "Sorry, I can't read messages right now. Please try again in a minute." Numbers and simple commands (decision 11) keep working, because they don't need the LLM.

Everything after that is our code:
- which times are free (`getFreeSlots`)
- which three to offer
- whether a choice is valid
- the booking itself, which the database re-checks

Every reply is a template in `src/conversation/templates.ts`, filled from database rows. A confirmation therefore always names the booking that was actually saved.

The provider is set by `LLM_API_KEY`, `LLM_BASE_URL` and `LLM_MODEL`. Any OpenAI-compatible API with JSON mode works. The default is Groq with `openai/gpt-oss-120b`. The prompt lists the next 14 days with their weekdays, because models are unreliable at working out what date "Saturday" is.

"6" with no am/pm means 18:00. Our code does this conversion, not the LLM: the shop opens at 10:00, so an hour from 1 to 9 can only mean the evening. The exception is when the customer says "am", which the LLM reports separately. "9am" stays 09:00, and the customer is told "We're open 10:00–22:00" rather than offered 21:00.

## 11. Simple commands skip the LLM

Some messages are handled without the LLM. Before matching, the text is lowercased and trimmed, extra spaces are collapsed, and trailing punctuation is removed. It must then match one of these exactly:
- a bare number
- `cancel`, `change`, `reschedule`, `my bookings` and a few variants
- `help`
- `/start`
- greetings: `hi`, `hello`, `hey`, `salam`, `marhaba`, `مرحبا`, `السلام عليكم` and simple variants (`hii`, `Hello!`, `مرحباً`)
- `yes` and `no`, but only while a cancel confirmation is pending

These are the commonest messages, and they can't be misread. They're also instant, and they save LLM quota (Groq's free tier allows 100 requests a day for this model). Anything longer, such as "change to Saturday 7pm", still goes to the LLM.

## 12. One message at a time per customer, in one transaction

Each message is handled inside one transaction that first takes a transaction-scoped advisory lock on the customer:

```sql
SELECT pg_advisory_xact_lock(hashtext('conversation:42'));
```

The state is read, the LLM is called, the booking is made, and the new state is saved, all inside that transaction. So:

- Two quick messages can't both act on the same offers. Two "1"s sent at once book once. The second one sees the cleared state and gets "nothing to choose".
- The second message sees what the first one saved. If "1" arrives while the bot is still working out the offers, it picks from those offers.
- A booking and its state change commit together. A booking can't exist without its offer being cleared, and an offer can't be cleared without its booking existing.

To make this work, the booking functions accept the caller's transaction (`opts.db`). Inside a caller's transaction, their own transaction becomes a savepoint, so a failed reschedule still rolls back cleanly. The reply is sent after the commit.

**Lock order:** the customer lock always comes first, then the day locks: one for a new booking, or two in date order for a reschedule (decision 1). Booking rows are changed only after that. So two message transactions can't deadlock on these locks. Staff bookings take only the day lock.

**Trade-off:** the transaction stays open, holding one database connection, while the LLM reads the message. That is at most 10 seconds: one deadline covers the whole LLM call, with no retries. (The client's own retry would sleep for as long as a 429's `Retry-After` says, up to a minute, still holding the connection.) The next message from the same customer waits for it, which is the point. If one customer sent more messages at once than the pool has connections, other customers would wait until those cleared. At this shop's scale that is acceptable. A bigger deployment would move the LLM call before the lock and accept that two messages might be handled out of order.

## 13. Saved state expires after 30 minutes

Offers, open questions, booking lists and cancel confirmations all expire 30 minutes after they're saved. An old question then can't capture a much later message.

When an expired offer is chosen, by number or by a time on its own ("6pm"), nothing is booked. The customer gets fresh offers for the same request instead. Any other message is treated as new: "book at 6pm" a day later starts a booking, even if the old offers were for moving one. When an expired cancel confirmation gets a "yes", nothing is cancelled.

The expiry time is stored in the state itself, from the injected clock, so tests can control it.

## 14. Cancelling one booking asks first

With one upcoming booking, "cancel" asks "Cancel Haircut with Ali, Wed 10 Mar, 18:00–18:30? Reply yes or no." It cancels only on "yes". If the LLM ever misread a message as a cancel, acting at once would lose a booking, and this costs one extra reply.

A day, a time or a service is no answer to that question, so the bot asks it again: "Please reply yes to cancel …, or no to keep it." A new booking starts only if the customer says so ("book Saturday at 5pm").

With several bookings, the customer picks one by number, and that choice is the confirmation.

## 15. Offers: the requested time plus the nearest ones; a choice takes any free barber

The bot offers at most three times:
- With a time asked for: that time first if it's free, then the nearest free times. On equal distance, the earlier time goes first.
- With a part of day asked for: the first three free times in it. If it's full, the bot says so ("Nothing is free in the evening") and offers the nearest times that day. It says the day is full only when it is.
- Otherwise: the first three free times that day.

A reply that names a time ("6pm") picks that offer if it's on the list. If it isn't, the bot offers times around the new time instead.

**Changing the request.** A different day, part of day or service ("Saturday instead") gets fresh offers too, and everything else stays as it was. A new time and a new part of day replace each other, so "Saturday morning" drops an earlier "6pm". The same goes for the answer to "which day?" or "when would you like to move it?".

The LLM sees one message without the question before it, and it often reads a bare "Saturday at 6pm" as a new booking. So our code decides. While offers or a question are waiting, a bare day or time is always about them. It counts as a separate request only if the customer names a service, or says "book", "booking" or "appointment" when that doesn't fit what's waiting. So during a move, "Saturday at 6pm" changes the move and "book at 6pm" starts a new booking.

Offers show times only, not barbers. A choice books any barber free at that time, so if Ali was taken after the offer but Omar is free, the customer still gets the time they picked. If no barber is free any more, the bot says so and offers fresh times.

When moving a booking, its own slot doesn't count as busy (`getFreeSlots`' `ignoreBookingId`), and its current time isn't offered.

## 16. While a choice is waiting

A "choice" here is a numbered list: offered times, the service question, or a list of bookings to cancel or change.

- **A message that isn't a valid choice** gets "Please reply with a number from 1 to N, or say 'cancel' to start over." The choice stays. This covers an out-of-range number, something like "thanks", and a message the LLM couldn't read. A clear new request, such as "haircut on Saturday at 5", "my bookings", "change" or "help", is still handled as usual, and a new request replaces the waiting choice.
- **A day or time while choosing a booking to change** ("Saturday at 5pm") is where to move it. The bot keeps it, asks "Which booking would you like to move to Sat 19 Dec, 17:00? Reply with a number.", and goes straight to the offers once the customer picks. While choosing one to cancel, a day or time means nothing, so the bot asks for a number again. Neither starts a new booking.
- **"my bookings"** shows its list with dashes, not numbers. The waiting choice stays, so a number can only answer that.
- **"cancel" on its own** (also `/cancel`) clears the waiting choice and cancels no booking. In that moment, "cancel" means "never mind". Anywhere else it means cancel a booking, with the yes/no check from decision 14. Longer forms such as "cancel my booking" always mean the booking.
- **A greeting** works like `/start` (the welcome message), with one difference. If a choice or a cancel confirmation is waiting, the bot keeps it and shows it again under the welcome, so a customer who says "hi" in the middle of booking doesn't lose their offers. An open question such as "Which day would you like?" isn't a choice, so a greeting starts over, the same as `/start`. `/start` itself always starts over.

Expired state (decision 13) counts as nothing waiting.


# Reminders

The code is in `src/reminders/`; the tests are in `test/reminders/`.

## 17. Day-before reminders: claim, then send

Every 15 minutes the job finds confirmed bookings that start tomorrow (by the Dubai date) and have no `reminderSentAt`. It reminds each customer once, through `sendAndLog`, so every reminder is in the message log.

**Claim before sending.** For each booking, the job first runs:

```sql
UPDATE "Booking" SET "reminderSentAt" = now
WHERE id = $1 AND status = 'CONFIRMED' AND "reminderSentAt" IS NULL
```

It sends only if that update changed a row. If two runs overlap, the second UPDATE waits for the first's row lock, then re-checks the WHERE and matches nothing. So the database decides who sends, the same idea as decisions 1 and 6. A booking cancelled between the search and the claim is skipped too. The test for two runs at once holds both runs until both have searched, so they really do race for the claim. It fails if the `IS NULL` condition is removed.

**A failed send releases the claim.** If the send throws, the job sets `reminderSentAt` back to null, but only if it still holds its own claim time. The next run retries.

**Trade-off:** if Telegram delivered the message but the call still failed (a timeout after delivery, or the OUT log write failing), the retry sends a second reminder. A rare duplicate is better than a reminder silently lost. A chat that always fails, for example a customer who blocked the bot, is retried every 15 minutes until 19:45.

**Quiet hours.** Reminders go out only from 10:00 to 20:00 Dubai time. The cron runs at `*/15 10-19 * * *` in Asia/Dubai, and `sendDayBeforeReminders` checks the hour itself as well. So `npm run reminders:run` and the tests follow the same rule. As a result:
- A booking for tomorrow made after 20:00 gets no reminder. By 10:00 the next morning, it is "today".
- Within sending hours, the Dubai date and the UTC date are the same (UTC is 06:00–16:00), but the window is still computed from the Dubai date.

**Only the adapter's channel.** A run reminds only customers on the channel of the adapter it is given. A WhatsApp adapter would get its own run, and customers with no chat (staff-entered, step 7) are left out.

**Reschedules.** A reschedule creates a new booking with no `reminderSentAt`. So moving tomorrow's appointment to another time tomorrow sends a fresh reminder with the new time.

# Staff diary

The code is in `src/routes/diary.ts` and `src/diary/view.ts`; the tests are in `test/diary/`.

## 18. Staff bookings go through createBooking, and walk-ins get their own customer row

The add form calls `createBooking` with `source: STAFF`. Staff therefore get the same day lock, exclusion constraint, opening hours, grid and "not in the past" checks as chat (decisions 1–4). A staff booking blocks that slot for chat, and the other way round.

Each walk-in is a new `Customer` with channel `staff` and a random `externalId`. Matching by name would merge two different people called Ahmed. The customer and the booking are created in one transaction, so a booking that fails ("that time is taken") leaves no customer behind. Staff customers have no chat, so the reminder job, which only reminds its adapter's channel, skips them (decision 17).

## 19. A server-rendered page with no template engine

The page is built from TypeScript template strings with a small `html` tag that escapes every value put into it. A customer's name from Telegram can't inject markup. There's no EJS dependency, no view files to copy into `dist/`, and the compiler checks the page like any other code. The two bits of browser script (the cancel confirm and the refresh) are static: they read what they need from `data-` attributes, so no data is ever written into a script.

Each booking cell carries `data-barber-id` and `data-booking-id`, and each row carries `data-time`. That is how the tests check that a booking sits in the right column and spans the right rows.

## 20. Forms: POST, redirect, then GET, with errors as codes in the URL

Both forms POST and then redirect (303) back to the diary day, so a reload never resubmits. A failure redirects with a code (`error=slot_taken`) and the values that were sent, so the form comes back filled in. The page turns the code into fixed text. Unknown codes show nothing, so a crafted link can't put words on the page.

The page reloads itself every 30 seconds, so a Telegram booking appears without anyone touching it. It skips a reload while the add form has focus or a name typed in, so a half-filled form isn't wiped. The reload goes to the plain day URL, which also clears an old message.

## 21. Cancelling: tell the chat customer after the cancel commits; refuse other sites' forms

Cancel is offered only on bookings that haven't started, the same rule as chat. Once `cancelBooking` has committed, a Telegram customer gets "Your booking for … was cancelled by the shop. Reply to book another time." through `sendAndLog`, so it's in the message log. If Telegram fails, the booking stays cancelled and the page says the customer couldn't be messaged, so staff can call them. This waits for the send rather than running it in the background, because the person at the counter needs to know whether the customer heard.

**Sign-in and forged forms.** The page uses HTTP basic auth (`DIARY_USER`, `DIARY_PASSWORD`), checked in constant time. A browser re-sends basic-auth credentials with any request to the site, including a form another website submits. So POSTs are refused when the browser marks them cross-site (`Sec-Fetch-Site`) or their `Origin` is another host.

**Trade-off:** basic auth has one shared password and no log-out. That suits a single shop's front desk; per-staff logins are listed under next steps.
