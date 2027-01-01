import {
  DEFAULT_MODEL,
  FORMER_DEFAULT_MODEL,
  getEmbeddingModel,
  settleOn,
  type TextRole,
  toModelInput,
} from './models.js';

const OLLAMA_URL = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
const OLLAMA_TIMEOUT_MS = Number(process.env.OLLAMA_TIMEOUT_MS) || 10_000;

/**
 * A client class for interacting with the Ollama API with timeouts and resilience.
 */
export class OllamaClient {
  /**
   * Directly queries the Ollama /api/embed API using light native fetch with AbortSignal timeout.
   *
   * @param text The input text to be embedded
   * @param role What the text is embedded for, because many models tell queries and memories apart
   * @returns A promise resolving with an array of embeddings as numbers
   */
  public static async getEmbedding(text: string, role: TextRole = 'memory'): Promise<number[]> {
    const url = `${OLLAMA_URL}/api/embed`;
    const model = getEmbeddingModel();

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          input: toModelInput(text.trim(), role, model),
        }),
        signal: AbortSignal.timeout(OLLAMA_TIMEOUT_MS),
      });

      const isMissing = response.status === 404 && model === DEFAULT_MODEL;
      if (isMissing && (await OllamaClient.fallBackToFormerDefault())) {
        return OllamaClient.getEmbedding(text, role);
      }
      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Ollama API error (${response.status}): ${errorText}`);
      }

      const data = (await response.json()) as {
        model: string;
        embeddings: number[][];
      };

      if (!data.embeddings || data.embeddings.length === 0) {
        throw new Error('Ollama API returned an empty embedding array');
      }
      // A request at the same time may have settled on the other default
      if (!settleOn(model)) return OllamaClient.getEmbedding(text, role);

      // /api/embed returns an array of embeddings (since it can take array input)
      return data.embeddings[0];
    } catch (error: any) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        console.error(`[Ollama] Embedding request timed out after ${OLLAMA_TIMEOUT_MS}ms:`, url);
      } else {
        console.error('[Ollama] Failed to fetch embedding:', error);
      }
      throw error;
    }
  }

  /**
   * Uses the default of earlier versions if Ollama has only that one of the two, so that an update
   * changes nothing for those who installed it.
   */
  private static async fallBackToFormerDefault(): Promise<boolean> {
    const models = await OllamaClient.listModels().catch((): string[] => []);
    if (!models.includes(FORMER_DEFAULT_MODEL) || !settleOn(FORMER_DEFAULT_MODEL)) return false;
    console.error(
      `[Ollama] ${DEFAULT_MODEL} is not installed. Using ${FORMER_DEFAULT_MODEL}, the default of earlier versions.`
    );
    return true;
  }

  /** Returns the names of all installed models. */
  public static async listModels(): Promise<string[]> {
    const response = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(2_000) });
    const { models } = (await response.json()) as { models: { name: string }[] };
    return models.map(({ name }) => name);
  }

  /**
   * Directly queries the Ollama /api/generate API for local LLM inference with AbortSignal timeout.
   *
   * @param prompt The input text for generation
   * @param system Optional, specifies the system model to use
   * @returns A promise resolving with generated text as a string
   */
  public static async generateText(prompt: string, system?: string): Promise<string> {
    const url = `${OLLAMA_URL}/api/generate`;
    const model = process.env.LLM_MODEL || 'llama3.2';

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: model,
          prompt: prompt,
          system: system,
          stream: false,
        }),
        signal: AbortSignal.timeout(OLLAMA_TIMEOUT_MS),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Ollama API error (${response.status}): ${errorText}`);
      }

      const data = (await response.json()) as {
        response: string;
      };

      return data.response.trim();
    } catch (error: any) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        console.error(`[Ollama] Generation timed out after ${OLLAMA_TIMEOUT_MS}ms:`, url);
      } else {
        console.error('[Ollama] Failed to generate text:', error);
      }
      throw error;
    }
  }
}
