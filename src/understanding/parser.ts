import { DateTime } from 'luxon';
import OpenAI from 'openai';
import { SHOP_TZ } from '../booking/time';
import { intentSchema, type Intent } from './intent';

/**
 * Turns a customer's message into an Intent. Throws ParseError if the message
 * can't be understood, ParserUnavailableError if it couldn't be read at all.
 */
export interface MessageParser {
  parse(text: string, ctx: { now: Date }): Promise<Intent>;
}

/** The model answered, but not with a usable intent. Rewording may help. */
export class ParseError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ParseError';
  }
}

/** No answer from the model (down, rate limited, too slow). Only waiting helps. */
export class ParserUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ParserUnavailableError';
  }
}

/** The part of the OpenAI client we call, so tests can pass a stub. */
export interface ChatClient {
  chat: {
    completions: {
      create(
        body: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
        options: { signal: AbortSignal },
      ): Promise<{
        choices: { message: { content: string | null } }[];
      }>;
    };
  };
}

export interface LlmParserOptions {
  apiKey: string;
  baseURL: string;
  model: string;
  /** For tests: use this client in place of a real one. */
  client?: ChatClient;
  /** For tests: a shorter deadline. */
  deadlineMs?: number;
}

/**
 * The longest one message may wait for the LLM, from request to full answer.
 * The conversation holds a database connection meanwhile, so this is a hard
 * limit. There are no retries: on a 429 the client would first sleep for as
 * long as Retry-After says, up to a minute.
 */
const DEADLINE_MS = 10_000;

/** How many days ahead the prompt spells out, so the model never does date arithmetic. */
const DAYS_LISTED = 14;

/**
 * Reads a message with any OpenAI-compatible chat API (Groq by default) in
 * JSON mode, then validates the result with Zod. The model only fills in
 * fields; it never writes reply text and never decides anything.
 */
export class LlmParser implements MessageParser {
  private readonly client: ChatClient;
  private readonly model: string;
  private readonly deadlineMs: number;

  constructor(options: LlmParserOptions) {
    this.model = options.model;
    this.deadlineMs = options.deadlineMs ?? DEADLINE_MS;
    this.client =
      options.client ?? new OpenAI({ apiKey: options.apiKey, baseURL: options.baseURL, maxRetries: 0 });
  }

  async parse(text: string, ctx: { now: Date }): Promise<Intent> {
    let content: string | null | undefined;
    try {
      const completion = await this.client.chat.completions.create(
        {
          model: this.model,
          response_format: { type: 'json_object' },
          temperature: 0,
          messages: [
            { role: 'system', content: systemPrompt(ctx.now) },
            { role: 'user', content: text },
          ],
        },
        { signal: AbortSignal.timeout(this.deadlineMs) },
      );
      content = completion.choices[0]?.message.content;
    } catch (err) {
      // Groq answers 400 with this code when the model's output wasn't JSON.
      if (err instanceof OpenAI.APIError && err.code === 'json_validate_failed') {
        throw new ParseError('LLM returned invalid JSON', { cause: err });
      }
      throw new ParserUnavailableError('LLM request failed', { cause: err });
    }

    if (!content) throw new ParseError('LLM returned no content');

    let json: unknown;
    try {
      json = JSON.parse(content);
    } catch (err) {
      throw new ParseError('LLM returned invalid JSON', { cause: err });
    }

    const parsed = intentSchema.safeParse(json);
    if (!parsed.success) {
      throw new ParseError(`LLM JSON does not match the intent shape: ${parsed.error.message}`);
    }
    return parsed.data;
  }
}

export function systemPrompt(now: Date): string {
  const today = DateTime.fromJSDate(now, { zone: SHOP_TZ }).startOf('day');
  const days = Array.from({ length: DAYS_LISTED }, (_, i) => {
    const day = today.plus({ days: i });
    const note = i === 0 ? ' (today)' : i === 1 ? ' (tomorrow)' : '';
    return `- ${day.toFormat('cccc')} ${day.toISODate()}${note}`;
  }).join('\n');

  return `You read messages sent to a barbershop's booking chat and extract what the customer wants.
Reply with one JSON object only. No other text.

Keys ("intent" is always required; leave out any other key the message does not give; never guess):
- "intent": one of
  "book" (wants an appointment),
  "reschedule" (wants to move an existing appointment),
  "cancel" (wants to cancel an appointment),
  "my_bookings" (asks what appointments they have),
  "choose_option" (picks one of the numbered options they were offered, e.g. "the second one"),
  "other" (anything else, including just naming a service, a day or a time).
- "date": "YYYY-MM-DD". Resolve words like "tomorrow" or "Saturday" with the calendar below. A weekday name means its next date on or after today.
- "time": "HH:mm", 24-hour. Convert "6pm" to "18:00". If no am/pm is given, write the hour as said (e.g. "at 6" -> "06:00").
- "ampm": "am" or "pm", only together with "time" and only if the customer says which ("9am", "9 in the morning" -> "am"; "6pm" -> "pm"). Leave it out for "at 6" or "18:00".
- "window": "morning", "afternoon" or "evening", only if the customer names a part of the day and no exact time.
- "service": "haircut" or "haircut_beard" (a haircut with a beard trim). Only if the customer names it.
- "optionNumber": a positive integer, only with intent "choose_option".

The shop is in Dubai. Calendar:
${days}

Example: "can I get a haircut tomorrow at 6pm?" -> {"intent":"book","date":"${today.plus({ days: 1 }).toISODate()}","time":"18:00","ampm":"pm","service":"haircut"}`;
}
