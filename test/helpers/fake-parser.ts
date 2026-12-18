import type { Customer } from '@prisma/client';
import { prisma } from '../../src/db';
import { replyTo } from '../../src/messaging/reply';
import type { Intent } from '../../src/understanding/intent';
import { ParserUnavailableError, type MessageParser } from '../../src/understanding/parser';
import { NOW } from './db';

interface Gate {
  /** Resolves once parse() has been called with the gated text. */
  started: Promise<void>;
  /** Lets that parse() call finish. */
  release: () => void;
}

/**
 * Stands in for the LLM: returns the intent set up for a text, or throws.
 * Records every call, and can hold a call open (gate) to test concurrency.
 */
export class FakeParser implements MessageParser {
  readonly calls: string[] = [];
  private readonly answers = new Map<string, Intent | Error>();
  private readonly gates = new Map<string, { opened: () => void; wait: Promise<void> }>();

  constructor(private readonly fallback?: Intent) {}

  on(text: string, intent: Intent): this {
    this.answers.set(text, intent);
    return this;
  }

  fail(text: string, error: Error = new ParserUnavailableError('LLM is down')): this {
    this.answers.set(text, error);
    return this;
  }

  gate(text: string): Gate {
    let started!: () => void;
    let release!: () => void;
    const startedPromise = new Promise<void>((r) => (started = r));
    const wait = new Promise<void>((r) => (release = r));
    this.gates.set(text, { opened: started, wait });
    return { started: startedPromise, release };
  }

  async parse(text: string): Promise<Intent> {
    this.calls.push(text);
    const gate = this.gates.get(text);
    if (gate) {
      gate.opened();
      await gate.wait;
    }
    const answer = this.answers.get(text) ?? this.fallback;
    if (!answer) throw new Error(`FakeParser: no intent set up for "${text}"`);
    if (answer instanceof Error) throw answer;
    return answer;
  }
}

/** say(text, now?) sends one message from the customer and returns the bot's reply. */
export function chat(customer: Customer, parser: MessageParser) {
  return (text: string, now: Date = NOW) => replyTo(customer, text, { parser, now: () => now });
}

export function stateOf(customerId: number) {
  return prisma.conversationState.findUnique({ where: { customerId } });
}

export function minutesAfter(instant: Date, minutes: number): Date {
  return new Date(instant.getTime() + minutes * 60_000);
}
