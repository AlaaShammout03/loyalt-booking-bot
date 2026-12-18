# LoyalT booking bot: build plan

Turrino assessment. Due **Saturday 5:00 PM**. Chat bot that books a barbershop's appointments.

## The brief, in short

- 2 barbers. Open 10:00 to 22:00, Asia/Dubai (UTC+4, no daylight saving).
- Services: Haircut 30 min, Haircut + beard 60 min.
- Customer messages, bot offers free times, books the one picked, confirms.
- Customer can change or cancel by message.
- Reminder the day before.
- Never two customers on the same barber at the same time, even in the same second.
- The same incoming message delivered twice must not book twice.
- Staff diary page: one day, a column per barber, add or cancel by hand.
- Real database, with a log of every message.
- AI may read the message. **Our code decides and checks the booking.** A reply never confirms a time that is not free.
- Deliver: repo, README, tests for the booking rules, live demo or 3-minute recording.

## Stack

| Part | Choice | Why |
| --- | --- | --- |
| Runtime | Node 22.12+, TypeScript | Their stack; types catch mistakes |
| Server | Express | Their stack |
| Database | PostgreSQL 16 in Docker Compose | Their stack; exclusion constraints |
| ORM | Prisma | Their stack |
| Channel | Telegram bot via webhook, behind a channel adapter | Fastest to set up; adapter lets WhatsApp (Twilio) plug in later |
| Message reading | LLM with JSON output, validated with Zod | Handles "tomorrow at 6", "Saturday evening" |
| Time zones | Luxon | Clean Asia/Dubai handling |
| Reminders | node-cron job | Simple, runs in the same process |
| Diary page | Server-rendered HTML (escaping template strings) + small forms | No frontend build or template engine needed |
| Tests | Vitest + Supertest, against a real test database | Race tests need real Postgres |

## Data model (Prisma)

```prisma
model Barber {
  id       Int       @id @default(autoincrement())
  name     String
  bookings Booking[]
}

model Service {
  id          Int       @id @default(autoincrement())
  name        String
  durationMin Int
  bookings    Booking[]
}

model Customer {
  id         Int       @id @default(autoincrement())
  channel    String    // "telegram", later "whatsapp"
  externalId String    // chat id or phone number
  name       String?
  bookings   Booking[]
  messages   Message[]
  state      ConversationState?
  @@unique([channel, externalId])
}

enum BookingStatus { CONFIRMED CANCELLED }
enum BookingSource { CHAT STAFF }

model Booking {
  id             Int           @id @default(autoincrement())
  barberId       Int
  customerId     Int
  serviceId      Int
  startsAt       DateTime      @db.Timestamptz
  endsAt         DateTime      @db.Timestamptz
  status         BookingStatus @default(CONFIRMED)
  source         BookingSource @default(CHAT)
  reminderSentAt DateTime?     @db.Timestamptz
  createdAt      DateTime      @default(now())
  barber   Barber   @relation(fields: [barberId], references: [id])
  customer Customer @relation(fields: [customerId], references: [id])
  service  Service  @relation(fields: [serviceId], references: [id])
  @@index([barberId, startsAt])
}

enum Direction { IN OUT }

model Message {
  id                Int       @id @default(autoincrement())
  channel           String
  externalMessageId String?   // set for incoming messages
  direction         Direction
  customerId        Int?
  text              String
  createdAt         DateTime  @default(now())
  customer Customer? @relation(fields: [customerId], references: [id])
  @@unique([channel, externalMessageId])
}

model ConversationState {
  customerId Int      @id
  step       String   // e.g. "AWAITING_SLOT_CHOICE"
  data       Json     // offered slots, service, booking being changed
  updatedAt  DateTime @updatedAt
  customer   Customer @relation(fields: [customerId], references: [id])
}
```

## The two hard rules

### Rule 4: no double-booking, even in the same second

Checking "is it free?" and then inserting is not enough: two requests can both pass the check. The database itself must refuse the second booking.

Add a raw SQL migration (Prisma cannot express this in the schema):

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;

ALTER TABLE "Booking"
  ADD CONSTRAINT booking_no_overlap
  EXCLUDE USING gist (
    "barberId" WITH =,
    tstzrange("startsAt", "endsAt", '[)') WITH &&
  )
  WHERE (status = 'CONFIRMED');
```

- `[)` means end time is exclusive, so 10:00–10:30 and 10:30–11:00 do not clash.
- Cancelled bookings are ignored, so their slot frees up.
- On insert, catch Postgres error `23P01` (exclusion violation). Reply: "Sorry, that time was just taken," and offer fresh slots.
- Code still checks availability first, for good replies. The constraint is the final guarantee.

### Rule 5: same message twice must not book twice

- Incoming message → insert into `Message` first, with `(channel, externalMessageId)` unique.
- If the insert fails with Prisma `P2002` (duplicate), it was already handled: return 200 and do nothing.
- Telegram and WhatsApp both resend when they don't get a 200 quickly, so this is a real risk.

## Booking logic (all in our own code)

`src/booking/` holds pure functions plus database calls:

- `getFreeSlots(date, serviceId, window?)`: 30-minute grid from 10:00. A slot is valid when it starts in the future, ends by 22:00, and at least one barber has no overlapping confirmed booking. Returns slots with the barber that will take them.
- `createBooking(customerId, serviceId, startsAt, barberId?)`: computes `endsAt` from the service, validates hours, inserts, maps `23P01` to a "slot taken" result. If no barber is given, try each free one.
- `cancelBooking(bookingId)`: sets status to CANCELLED.
- `rescheduleBooking(bookingId, newStart)`: in one transaction, cancel the old one and create the new one. If the new one fails, the old one stays.

## Understanding messages

1. LLM turns the text into JSON, validated with Zod:
   `{ intent: "book" | "reschedule" | "cancel" | "my_bookings" | "choose_option" | "other", date?: "YYYY-MM-DD", time?: "HH:mm", window?: "morning" | "afternoon" | "evening", service?: "haircut" | "haircut_beard", optionNumber?: number }`
2. Pass today's date in Dubai time to the LLM, so "tomorrow" and "Saturday" resolve correctly.
3. Code fills gaps by asking: no service → ask which one; no date → ask when.
4. "6" with no am/pm → 18:00, because the shop is closed at 6 am. Note this in the README.
5. Windows: morning 10–12, afternoon 12–17, evening 17–22.
6. **Replies are templates filled from database data. The LLM never writes a confirmation.**
7. If the LLM fails or returns invalid JSON, fall back to: "Sorry, I didn't get that. Try: 'Haircut tomorrow at 6pm'."

### Conversation flow

- "Can I come tomorrow at 6?" → ask service if missing → if 18:00 is free, offer it plus the nearest 2 alternatives as numbered options → save them in `ConversationState`.
- Customer replies "1" or "6pm" → re-check that the slot is free → create booking → "Booked: Haircut with Ali, Thu 17 Dec, 18:00–18:30. Reply 'change' or 'cancel' anytime."
- "Cancel" → if they have one upcoming booking, ask "Cancel …? Reply yes or no", then cancel on yes. If several, list them numbered and ask which.
- Bare numbers and simple commands ("cancel", "change", "my bookings", "help") are handled in code, without the LLM.
- "Change to Saturday evening" → offer slots → choose → reschedule.

## Channel adapter

```ts
interface ChannelAdapter {
  parseIncoming(req: Request): { externalMessageId: string; from: string; text: string; name?: string } | null;
  send(to: string, text: string): Promise<void>;
}
```

- `POST /webhook/telegram` uses the Telegram adapter.
- WhatsApp later = a new adapter and route; booking logic stays unchanged.
- Log every outgoing message in `Message` too (direction OUT).

## Reminders

- node-cron every 15 minutes: find CONFIRMED bookings starting tomorrow (Dubai date) with `reminderSentAt` null.
- For each one, an `updateMany ... where reminderSentAt is null` claims it before sending, so two runs can't send twice.

## Staff diary page

- `GET /diary?date=YYYY-MM-DD` (default today, Dubai time).
- Grid: rows every 30 minutes from 10:00 to 22:00, one column per barber. A booking spans its rows and shows customer and service.
- "Add booking" form: barber, service, time, customer name. Uses `createBooking`, so the same rules apply.
- "Cancel" button on each booking.
- Protect it with a simple password from `.env` (basic auth).

## Tests (Vitest, real test database)

- [ ] Overlapping booking for the same barber is rejected
- [ ] Back-to-back bookings (10:00–10:30, then 10:30) are allowed
- [ ] **Same-second race:** two `createBooking` calls in `Promise.all` for the same barber and slot → exactly one succeeds
- [ ] **Duplicate message:** the same webhook payload posted twice → one booking, one inbound message row
- [ ] Before 10:00, after 22:00, and a 60-min service at 21:30 are rejected
- [ ] Times in the past are rejected
- [ ] Cancelled booking frees its slot
- [ ] Reschedule keeps the old booking if the new slot fails
- [ ] Free-slot search skips taken slots and uses the other barber when one is busy
- [x] Parser: mock the LLM; invalid JSON falls back safely

## Build order

1. **Setup:** repo, TypeScript, Express, Docker Compose Postgres, Prisma, Vitest. Commit.
2. **Schema:** models, the exclusion-constraint migration, a seed with 2 barbers and 2 services. Commit.
3. **Booking core and its tests.** This is the most important step; do it before any chat. Commit.
4. **Webhook:** Telegram adapter, message log, duplicate protection, plus tests. Commit.
5. **Message understanding and conversation flow.** Commit.
6. **Reminders.** Commit.
7. **Diary page.** Commit.
8. **README, recording, optional deploy** (Railway or Render plus Neon Postgres).


## README sections

1. What it does (with a short demo GIF or link to the recording)
2. How to run it (Docker, `.env`, migrate, seed, Telegram webhook with ngrok)
3. Data model (the tables above, one line each)
4. Decisions: exclusion constraint, idempotent webhook, LLM reads but code decides, template replies, "6" means 18:00, 30-minute grid, Dubai time zone
5. Tests: how to run them, what they cover
6. Where I used AI: Claude Code for scaffolding and specific parts, an LLM for message parsing at runtime; all code reviewed and tested by me
7. What I'd do next: WhatsApp adapter, barber preference, staff login, cancellation policy, multi-shop (LoyalT tenants), loyalty points per visit