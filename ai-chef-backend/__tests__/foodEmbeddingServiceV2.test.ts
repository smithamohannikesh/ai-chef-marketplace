import { config } from "../config";
import {
  FoodEmbeddingServiceError,
  generateFoodDocumentEmbedding,
  generateFoodQueryEmbedding,
} from "../aiChefV2/services/foodEmbeddingService";

function ollamaResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: jest.fn().mockResolvedValue(body),
  } as unknown as Response;
}

const validEmbedding = Array.from({ length: 768 }, (_, index) => index / 768);

describe("AI Chef V2 food embedding service", () => {
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    fetchSpy = jest.spyOn(global, "fetch");
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("sends a query with the search_query prefix and shared Ollama config", async () => {
    fetchSpy.mockResolvedValueOnce(ollamaResponse({ embedding: validEmbedding }));

    await expect(generateFoodQueryEmbedding("  chicken biryani  ")).resolves.toEqual(
      validEmbedding
    );

    expect(fetchSpy).toHaveBeenCalledWith(
      `${config.ollamaUrl.replace(/\/$/, "")}/api/embeddings`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          model: config.ollamaEmbeddingModel,
          prompt: "search_query: chicken biryani",
        }),
      })
    );
  });

  test("formats food documents consistently with search_document prefix", async () => {
    fetchSpy.mockResolvedValueOnce(ollamaResponse({ embedding: validEmbedding }));

    await generateFoodDocumentEmbedding({
      name: " Chicken Noodles ",
      description: " Savory noodles ",
      ingredients: [" chicken ", "noodles", "  "],
    });

    const [, request] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(request.body as string)).toEqual({
      model: config.ollamaEmbeddingModel,
      prompt:
        "search_document: Food: Chicken Noodles\nDescription: Savory noodles\nIngredients: chicken, noodles",
    });
  });

  test.each([
    ["blank query", () => generateFoodQueryEmbedding("  ")],
    [
      "blank food name",
      () => generateFoodDocumentEmbedding({ name: "  " }),
    ],
  ])("rejects %s before making an HTTP request", async (_label, call) => {
    await expect(call()).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("omits empty optional document sections", async () => {
    fetchSpy.mockResolvedValueOnce(ollamaResponse({ embedding: validEmbedding }));

    await generateFoodDocumentEmbedding({
      name: "Soup",
      description: " ",
      ingredients: [],
    });

    const [, request] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(request.body as string).prompt).toBe(
      "search_document: Food: Soup"
    );
  });

  test.each([
    ["wrong dimension", Array(767).fill(0)],
    ["string value", [...validEmbedding.slice(0, 767), "1"]],
    ["infinite value", [...validEmbedding.slice(0, 767), Infinity]],
    ["NaN value", [...validEmbedding.slice(0, 767), NaN]],
  ])("rejects embedding with %s", async (_label, embedding) => {
    fetchSpy.mockResolvedValueOnce(ollamaResponse({ embedding }));

    await expect(generateFoodQueryEmbedding("soup")).rejects.toMatchObject({
      code: "INVALID_EMBEDDING",
    });
  });

  test("reports network failures separately", async () => {
    fetchSpy.mockRejectedValueOnce(new Error("private connection detail"));

    await expect(generateFoodQueryEmbedding("soup")).rejects.toMatchObject({
      name: "FoodEmbeddingServiceError",
      code: "NETWORK_ERROR",
      message: "Could not connect to the Ollama embedding service.",
    });
  });

  test("reports HTTP failures without exposing response details", async () => {
    fetchSpy.mockResolvedValueOnce(ollamaResponse({ secret: "not exposed" }, 503));

    await expect(generateFoodQueryEmbedding("soup")).rejects.toMatchObject({
      code: "HTTP_ERROR",
      message: "The Ollama embedding request failed.",
    });
  });

  test("reports malformed JSON separately", async () => {
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: jest.fn().mockRejectedValue(new Error("private parse detail")),
    } as unknown as Response);

    await expect(generateFoodQueryEmbedding("soup")).rejects.toMatchObject({
      code: "INVALID_JSON",
    });
  });

  test("reports caller cancellation separately", async () => {
    const operation = new AbortController();
    fetchSpy.mockImplementationOnce(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new Error("aborted")),
            { once: true }
          );
        })
    );

    const result = generateFoodQueryEmbedding("soup", operation.signal);
    operation.abort();

    await expect(result).rejects.toMatchObject({ code: "CANCELLED" });
  });

  test("reports request timeout separately", async () => {
    const timeout = new AbortController();
    jest.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    fetchSpy.mockImplementationOnce(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new Error("aborted")),
            { once: true }
          );
        })
    );

    const result = generateFoodQueryEmbedding("soup");
    timeout.abort(new DOMException("timeout", "TimeoutError"));

    await expect(result).rejects.toMatchObject({
      code: "TIMEOUT",
      message: "The Ollama embedding request timed out.",
    });
  });

  test("does not include food or query text in service errors", async () => {
    fetchSpy.mockRejectedValueOnce(new Error("private transport detail"));
    let caught: unknown;
    try {
      await generateFoodDocumentEmbedding({ name: "Secret menu item" });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(FoodEmbeddingServiceError);
    expect(String(caught)).not.toContain("Secret menu item");
    expect(String(caught)).not.toContain("private transport detail");
  });
});
