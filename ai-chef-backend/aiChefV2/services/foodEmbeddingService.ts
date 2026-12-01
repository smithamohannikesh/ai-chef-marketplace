import { config } from "../../config";

const EMBEDDING_DIMENSIONS = 768;
const REQUEST_TIMEOUT_MS = 120_000;

export interface FoodEmbeddingDocumentInput {
  name: string;
  description?: string | null;
  ingredients?: readonly string[] | null;
}

export type FoodEmbeddingErrorCode =
  | "INVALID_INPUT"
  | "TIMEOUT"
  | "CANCELLED"
  | "NETWORK_ERROR"
  | "HTTP_ERROR"
  | "INVALID_JSON"
  | "INVALID_EMBEDDING";

export class FoodEmbeddingServiceError extends Error {
  constructor(
    message: string,
    readonly code: FoodEmbeddingErrorCode
  ) {
    super(message);
    this.name = "FoodEmbeddingServiceError";
  }
}

interface OllamaEmbeddingResponse {
  embedding?: unknown;
}

/**
 * Produces the stable V2 document text: Food, optional Description, then
 * optional comma-separated Ingredients, each on its own line.
 */
function formatFoodDocument(food: FoodEmbeddingDocumentInput): string {
  if (!food || typeof food !== "object" || typeof food.name !== "string") {
    throw new FoodEmbeddingServiceError(
      "A food name is required to generate an embedding.",
      "INVALID_INPUT"
    );
  }

  const name = food.name.trim();
  if (!name) {
    throw new FoodEmbeddingServiceError(
      "A food name is required to generate an embedding.",
      "INVALID_INPUT"
    );
  }

  if (
    food.description !== undefined &&
    food.description !== null &&
    typeof food.description !== "string"
  ) {
    throw new FoodEmbeddingServiceError(
      "Food description must be text.",
      "INVALID_INPUT"
    );
  }

  if (
    food.ingredients !== undefined &&
    food.ingredients !== null &&
    (!Array.isArray(food.ingredients) ||
      !food.ingredients.every((ingredient) => typeof ingredient === "string"))
  ) {
    throw new FoodEmbeddingServiceError(
      "Food ingredients must be a list of text values.",
      "INVALID_INPUT"
    );
  }

  const description = food.description?.trim();
  const ingredients = (food.ingredients ?? [])
    .map((ingredient) => ingredient.trim())
    .filter(Boolean);

  return [
    `Food: ${name}`,
    ...(description ? [`Description: ${description}`] : []),
    ...(ingredients.length > 0
      ? [`Ingredients: ${ingredients.join(", ")}`]
      : []),
  ].join("\n");
}

function getAbortCode(
  operationSignal: AbortSignal | undefined,
  timeoutSignal: AbortSignal
): "TIMEOUT" | "CANCELLED" | undefined {
  if (timeoutSignal.aborted) return "TIMEOUT";
  if (operationSignal?.aborted) return "CANCELLED";
  return undefined;
}

function throwIfAborted(
  operationSignal: AbortSignal | undefined,
  timeoutSignal: AbortSignal
): void {
  const code = getAbortCode(operationSignal, timeoutSignal);
  if (code === "TIMEOUT") {
    throw new FoodEmbeddingServiceError(
      "The Ollama embedding request timed out.",
      code
    );
  }
  if (code === "CANCELLED") {
    throw new FoodEmbeddingServiceError(
      "The Ollama embedding request was cancelled.",
      code
    );
  }
}

async function requestEmbedding(
  prompt: string,
  operationSignal?: AbortSignal
): Promise<number[]> {
  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const requestController = new AbortController();
  const abortFromOperation = () =>
    requestController.abort(operationSignal?.reason);
  const abortFromTimeout = () => requestController.abort(timeoutSignal.reason);

  if (operationSignal?.aborted) {
    abortFromOperation();
  } else {
    operationSignal?.addEventListener("abort", abortFromOperation, {
      once: true,
    });
  }
  if (timeoutSignal.aborted) {
    abortFromTimeout();
  } else {
    timeoutSignal.addEventListener("abort", abortFromTimeout, { once: true });
  }

  try {
    throwIfAborted(operationSignal, timeoutSignal);

    let response: Response;
    try {
      response = await fetch(
        `${config.ollamaUrl.replace(/\/$/, "")}/api/embeddings`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: config.ollamaEmbeddingModel,
            prompt,
          }),
          signal: requestController.signal,
        }
      );
    } catch {
      throwIfAborted(operationSignal, timeoutSignal);
      throw new FoodEmbeddingServiceError(
        "Could not connect to the Ollama embedding service.",
        "NETWORK_ERROR"
      );
    }

    throwIfAborted(operationSignal, timeoutSignal);
    if (!response.ok) {
      throw new FoodEmbeddingServiceError(
        "The Ollama embedding request failed.",
        "HTTP_ERROR"
      );
    }

    let data: OllamaEmbeddingResponse;
    try {
      data = (await response.json()) as OllamaEmbeddingResponse;
    } catch {
      throwIfAborted(operationSignal, timeoutSignal);
      throw new FoodEmbeddingServiceError(
        "Ollama returned an invalid embedding response.",
        "INVALID_JSON"
      );
    }

    throwIfAborted(operationSignal, timeoutSignal);
    if (
      !data ||
      typeof data !== "object" ||
      !Array.isArray(data.embedding) ||
      data.embedding.length !== EMBEDDING_DIMENSIONS ||
      !data.embedding.every(
        (value): value is number =>
          typeof value === "number" && Number.isFinite(value)
      )
    ) {
      throw new FoodEmbeddingServiceError(
        `Ollama must return exactly ${EMBEDDING_DIMENSIONS} finite numeric embedding values.`,
        "INVALID_EMBEDDING"
      );
    }

    return data.embedding;
  } finally {
    operationSignal?.removeEventListener("abort", abortFromOperation);
    timeoutSignal.removeEventListener("abort", abortFromTimeout);
  }
}

/** Generate a V2 Nomic document embedding from a food record snapshot. */
export async function generateFoodDocumentEmbedding(
  food: FoodEmbeddingDocumentInput,
  signal?: AbortSignal
): Promise<number[]> {
  return requestEmbedding(`search_document: ${formatFoodDocument(food)}`, signal);
}

/** Generate a V2 Nomic query embedding from the user's search text. */
export async function generateFoodQueryEmbedding(
  query: string,
  signal?: AbortSignal
): Promise<number[]> {
  if (typeof query !== "string" || !query.trim()) {
    throw new FoodEmbeddingServiceError(
      "A non-empty search query is required to generate an embedding.",
      "INVALID_INPUT"
    );
  }

  return requestEmbedding(`search_query: ${query.trim()}`, signal);
}
