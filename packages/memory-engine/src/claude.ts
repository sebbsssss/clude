import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import { MemoryError } from './errors';
import { buildInstructions, buildMaterial } from './instructions';
import type { FindFacts } from './types';

export const DEFAULT_MODEL = 'claude-haiku-5-5';

const Answer = z.object({
  changes: z.array(
    z.object({
      action: z.enum(['add', 'replace', 'forget']),
      number: z.number().int().nullable(),
      memory: z.string(),
      date: z.string().nullable(),
    }),
  ),
});

export interface ClaudeOptions {
  apiKey: string;
  model?: string;
  /** Only for tests and gateways. */
  baseURL?: string;
}

/** Room for the model's thinking plus a long list of facts. Not a cost: only used tokens are billed. */
const MAX_TOKENS = 6_000;
/** When the caller sets no limit of its own. */
const LONGEST_WAIT_MS = 60_000;

/** Asks Claude what a conversation changes. Retries of busy or broken connections happen in the SDK. */
export function claudeFacts(options: ClaudeOptions): FindFacts {
  const client = new Anthropic({
    apiKey: options.apiKey,
    ...(options.baseURL ? { baseURL: options.baseURL } : {}),
    maxRetries: 2,
  });
  const model = options.model ?? DEFAULT_MODEL;

  return async (request) => {
    // One limit for all tries together. A model that is slow now would be slow again, and cost again.
    const signal = request.signal ?? AbortSignal.timeout(LONGEST_WAIT_MS);
    // A second try only for an answer that came back in the wrong form.
    for (let attempt = 1; ; attempt++) {
      let response: Anthropic.Message;
      try {
        response = await client.messages.create(
          {
            model,
            max_tokens: MAX_TOKENS,
            // The rules are the same for every customer, so they are read from the cache on busy days.
            system: [{ type: 'text', text: buildInstructions(request), cache_control: { type: 'ephemeral' } }],
            messages: [{ role: 'user', content: buildMaterial(request) }],
            output_config: { effort: 'low', format: zodOutputFormat(Answer) },
          },
          { signal },
        );
      } catch (err) {
        throw new MemoryError('unavailable', 'The model that reads conversations did not answer', { cause: err });
      }

      const { input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens } = response.usage;
      request.onTokens?.({
        inputTokens: input_tokens + (cache_creation_input_tokens ?? 0) + (cache_read_input_tokens ?? 0),
        outputTokens: output_tokens,
      });

      if (response.stop_reason === 'refusal') {
        throw new MemoryError('declined', 'The model declined to read this conversation');
      }
      if (response.stop_reason === 'max_tokens') {
        throw new MemoryError('too_long', 'Too many facts for one call. Split the conversation into smaller parts');
      }
      if (response.stop_reason === 'end_turn') {
        const answer = parseAnswer(response);
        if (answer) return answer.changes;
      }
      if (attempt >= 2) {
        throw new MemoryError('unavailable', `The model gave no usable answer (${response.stop_reason})`);
      }
    }
  };
}

function parseAnswer(response: Anthropic.Message): z.infer<typeof Answer> | null {
  // Thinking comes first, so the answer is the last text block, not the first block.
  let text: string | null = null;
  for (const block of response.content) if (block.type === 'text') text = block.text;
  if (text === null) return null;
  try {
    const parsed = Answer.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
