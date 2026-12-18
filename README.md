# Barbershop booking bot

A Telegram bot that books appointments for a barbershop with two barbers, Ali and Omar. Staff see the same bookings on a web page.

**Demo:** _recording link to be added_

1. [What it does](#1-what-it-does)
2. [How to run it](#2-how-to-run-it)
3. [Data model](#3-data-model)
4. [Decisions](#4-decisions)
5. [Tests](#5-tests)
6. [Where I used AI](#6-where-i-used-ai)
7. [Known limits and what I'd do next](#7-known-limits-and-what-id-do-next)

## 1. What it does

The shop is open daily from 10:00 to 22:00, Dubai time. It offers a haircut (30 min) and a haircut + beard (60 min).

```text
Customer  haircut tomorrow at 6
Bot       Free times for Haircut on Wed 10 Mar:
          1. 18:00
          2. 17:30
          3. 18:30
          Reply with a number.
Customer  1
Bot       Booked: Haircut with Ali, Wed 10 Mar, 18:00–18:30. Reply "change" or "cancel" anytime.
```

- **Book, change or cancel by message.** Customers can write freely ("Saturday evening", "Saturday instead") or use short commands ("my bookings", "change", "cancel").
- **A reminder the day before**, sent between 10:00 and 20:00.
- **No double-booking**, even when two customers choose the same time in the same second.
- **A message delivered twice is handled once**, so it can't book twice.
- **A staff diary** at `/diary`: one day at a time, a column per barber, with bookings added or cancelled by hand. A chat customer is told when the shop cancels.
- **A log of every message**, in and out, in the database.

## 2. How to run it

You need Node 22.12 or later (22 or 24 LTS) and Docker.

```bash
git clone https://github.com/AlaaShammout03/loyalt-booking-bot.git
cd loyalt-booking-bot
npm install
cp .env.example .env
npm run db:up            # PostgreSQL 16 on 127.0.0.1:5433
```

Fill in the empty values in `.env`:

| Variable | Value |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | From [@BotFather](https://t.me/BotFather) |
| `TELEGRAM_WEBHOOK_SECRET` | Any random string of letters, digits, `_` and `-` |
| `LLM_API_KEY` | A free key from [Groq](https://console.groq.com/keys), or change the `LLM_*` values to use another OpenAI-compatible API |
| `DIARY_PASSWORD` | At least 8 characters |

Then create the tables, add the barbers and services, and start the server:

```bash
npm run migrate:deploy
npm run seed
npm run dev              # http://localhost:3000
```

**To see only the diary,** put any word in the Telegram and LLM values. Open <http://localhost:3000/diary> and sign in as `staff` with your `DIARY_PASSWORD`.

**To chat with the bot,** Telegram needs a public HTTPS address. With [ngrok](https://ngrok.com/download), in two more terminals:

```bash
ngrok http 3000
npm run telegram:webhook -- https://<your-id>.ngrok-free.app
```

Then send your bot a message.

**To send reminders now** instead of waiting for the 15-minute schedule, run `npm run reminders:run`. It follows the same rules: only tomorrow's bookings, once each, between 10:00 and 20:00 Dubai time.

## 3. Data model

The schema is in [prisma/schema.prisma](prisma/schema.prisma).

| Table | What it holds |
| --- | --- |
| `Barber` | The two barbers |
| `Service` | Name and length in minutes |
| `Customer` | One per chat, or one per walk-in added by staff |
| `Booking` | Barber, customer, service, start and end, status (confirmed or cancelled), source (chat or staff), and when the reminder was sent |
| `Message` | Every message in and out; the channel and message id are unique together |
| `ConversationState` | What the bot is waiting for from a customer, such as the times it just offered |

`Booking` also has an exclusion constraint that Prisma can't express, so it is raw SQL in the [migration](prisma/migrations/20261217094458_init_schema/migration.sql).

## 4. Decisions

These are the main ones. [DECISIONS.md](DECISIONS.md) has the reasoning and trade-offs for all of them.

- **The database prevents double-booking.** Checking that a time is free and then inserting isn't enough, because two requests can both pass the check. A Postgres exclusion constraint refuses overlapping confirmed bookings for the same barber. A lock per day makes clashing requests queue instead of deadlocking.
- **The duplicate check is an insert.** Each message is saved before anything else happens, under a unique id. A second copy fails to insert, and the bot ignores it.
- **One message at a time per customer.** A per-customer lock makes two quick messages run in order, so they can't both change the conversation.
- **The LLM reads, our code decides.** The LLM only turns a message into a small JSON object (intent, day, time, service), which is validated with Zod. Our code finds the free times, checks the choice and makes the booking.
- **Replies are templates filled from the database.** The LLM never writes to the customer, so a confirmation always names a booking that was saved.
- **Simple messages skip the LLM.** Numbers, "cancel", "my bookings" and greetings are handled in code. They keep working when the LLM is down.
- **"6" means 18:00**, because the shop is closed at 6 in the morning. "9am" stays 09:00 and gets "We're open 10:00–22:00."
- **Times are on a 30-minute grid.** Both services fit it, and so do the diary's rows.
- **All dates are Dubai dates.** Times are stored with their time zone, and "tomorrow" always means tomorrow in Dubai.
- **Telegram sits behind an adapter.** WhatsApp would be a new adapter and a new route, with no change to the booking code.

The code is laid out the same way:

| Folder | What's in it |
| --- | --- |
| [src/booking](src/booking) | Free times, and creating, moving and cancelling bookings |
| [src/conversation](src/conversation) | What to reply, given the message and what the bot is waiting for |
| [src/understanding](src/understanding) | The LLM call and its validation |
| [src/channels](src/channels), [src/messaging](src/messaging) | Telegram, the message log, sending replies |
| [src/reminders](src/reminders) | The day-before job |
| [src/routes](src/routes), [src/diary](src/diary) | The webhook and the diary page |

## 5. Tests

```bash
npm run db:up
npm test
npm run typecheck
```

The 333 tests take under a minute. They run against a real Postgres database, `booking_test`, which is separate from the development one. The LLM and Telegram are faked, so the tests need no keys.

| Rule | Covered by |
| --- | --- |
| Two customers choosing the same barber and time at once: exactly one gets it | [race.test.ts](test/booking/race.test.ts) |
| The database refuses an overlap even if our code is bypassed | [race.test.ts](test/booking/race.test.ts), [create-booking.test.ts](test/booking/create-booking.test.ts) |
| The same message delivered twice books once | [telegram.test.ts](test/webhook/telegram.test.ts) |
| Opening hours, past times, the grid, back-to-back bookings | [create-booking.test.ts](test/booking/create-booking.test.ts) |
| A failed move keeps the old booking | [reschedule-booking.test.ts](test/booking/reschedule-booking.test.ts) |
| A move and a new booking at the same moment don't deadlock | [reschedule-race.test.ts](test/booking/reschedule-race.test.ts) |
| Whole conversations, including changes of mind | [test/conversation](test/conversation) |
| Two reminder runs at once send one reminder | [day-before.test.ts](test/reminders/day-before.test.ts) |
| Staff bookings follow the same rules as chat | [diary.test.ts](test/diary/diary.test.ts) |

**On Windows,** if every test file fails with "Vitest failed to find the runner" or "Cannot read properties of undefined (reading 'config')", the terminal was opened with a lowercase drive letter (`c:\`). Run `cd` with the capital letter (`C:\...`) and try again.

## 6. Where I Used AI

**During development:** I used Claude for planning and Claude Code for implementation. I worked out the approach and developed a step-by-step plan with Claude ([PLAN.md](PLAN.md)). After finalizing the plan, I moved to Claude Code and built the project one step at a time.

For each step, I reviewed Claude Code's proposed implementation plan before approving it, pushed back or adjusted the scope where needed (for example, adding quiet hours to reminders and deciding which audit findings to address), and tested the result myself before moving on.

Claude Code wrote most of the code, tests, and documentation. Towards the end, I asked it to review the entire project as a strict senior developer. I then evaluated its findings and decided which issues to fix and which to document as known limitations.

Testing the bot directly through Telegram also uncovered bugs that automated tests had missed. For example, replying "Saturday at 5pm" while choosing which booking to change unexpectedly started a new booking instead.

**While it runs:** An LLM (`openai/gpt-oss-120b` through Groq by default) converts each customer message into structured data, as described in [Decisions](#4-decisions). It does not make booking decisions or generate customer-facing replies.

## 7. Known limits and what I'd do next

**Messages and reminders**
- If the server stops right after logging a message, that message gets no reply. If sending a reply fails, the booking may be saved without the customer seeing the confirmation. I'd add a processing status and an outbox so both can be recovered.
- Reminders can be sent twice if Telegram delivers them but the request times out before confirmation. They can also be missed if the server crashes between marking a reminder as sent and actually sending it.
- Bookings made for the following day after the last daily reminder run (19:45) do not receive a reminder.
- Two quick replies from the same customer can be delivered out of order. Messages are processed in order, but replies are sent after processing.

**Conversations and bookings**
- Customers cannot change the service for an existing booking through the conversation. They must cancel and make a new booking.
- Customers cannot choose a barber, and the bot does not explain this if they request one. Ali is given priority, resulting in an uneven distribution of bookings.
- Relative dates such as "tomorrow" are calculated when the message is processed, not when it is received. A message sent just before midnight could therefore be interpreted as referring to the wrong day. The booking offer always displays the actual date.
- On Saturday evenings, "Saturday at 6pm" is interpreted as today, even if 18:00 has already passed.

**Staff and abuse prevention**
- Staff cannot add walk-in customers who are already waiting or being served because past booking times are rejected.
- There are no limits on how many bookings a customer can make or how far ahead they can book. Incoming messages are also not rate-limited.
- The staff diary uses a single shared password, has no limit on sign-in attempts, and does not include a date picker. It also does not store customer phone numbers.

**Future improvements**

Beyond addressing the limitations above, I'd extend the system with a WhatsApp adapter, barber selection, individual staff accounts, a cancellation policy, multi-shop support, and loyalty points for repeat visits.