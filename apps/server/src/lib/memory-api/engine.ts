/** The memory engine, connected to our database, our model key and our vector service. */
import { config } from '@clude/shared/config';
import { getDb } from '@clude/shared/core/database';
import { generateEmbeddings, generateQueryEmbedding, isEmbeddingEnabled } from '@clude/shared/core/embeddings';
import { claudeFacts, MemoryEngine, MemoryError, supabaseStore } from '@clude/memory-engine';

const EMBEDDING_TIMEOUT_MS = 15_000;
/** The shared cache of question vectors looks at this many characters only. */
const CACHED_LENGTH = 500;

let engine: MemoryEngine | undefined;

export function memoryEngine(): MemoryEngine {
  return (engine ??= new MemoryEngine({
    store: supabaseStore({ rpc: (fn, args) => getDb().rpc(fn, args) }),
    findFacts: claudeFacts({
      apiKey: config.memoryApi.anthropicApiKey,
      model: config.memoryApi.model,
      ...(config.memoryApi.anthropicBaseUrl ? { baseURL: config.memoryApi.anthropicBaseUrl } : {}),
    }),
    embed: (texts) => inTime(generateEmbeddings(texts)),
    embedQuery: (text) =>
      inTime(text.length <= CACHED_LENGTH ? generateQueryEmbedding(text) : generateEmbeddings([text]).then(([vector]) => vector)),
  }));
}

/** The environment variables that are missing. The API answers 503 until the list is empty. */
export function missingSettings(): string[] {
  return [
    ...(config.memoryApi.anthropicApiKey ? [] : ['MEMORY_API_ANTHROPIC_KEY']),
    ...(isEmbeddingEnabled() ? [] : ['EMBEDDING_PROVIDER and EMBEDDING_API_KEY']),
  ];
}

/** The shared embedding helper has no time limit of its own. */
async function inTime<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new MemoryError('unavailable', 'The service that compares meanings took too long')),
      EMBEDDING_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
