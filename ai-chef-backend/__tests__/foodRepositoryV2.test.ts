import { pool } from "../db";
import {
  FoodRepositoryError,
  searchFoodsBySemanticEmbedding,
  searchFoodsByName,
} from "../aiChefV2/repositories/foodRepository";
import { aiChefV2Config } from "../aiChefV2/config";
import { config } from "../config";
import { generateFoodQueryEmbedding } from "../aiChefV2/services/foodEmbeddingService";

jest.mock("../db", () => ({
  pool: {
    query: jest.fn(),
  },
}));

jest.mock("../aiChefV2/services/foodEmbeddingService", () => ({
  generateFoodQueryEmbedding: jest.fn(),
}));

const mockQuery = pool.query as jest.Mock;
const mockGenerateFoodQueryEmbedding = generateFoodQueryEmbedding as jest.Mock;
let infoSpy: jest.SpyInstance;

describe("AI Chef V2 food repository", () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockGenerateFoodQueryEmbedding.mockReset();
    infoSpy = jest.spyOn(console, "info").mockImplementation(() => {});
  });

  afterEach(() => {
    infoSpy.mockRestore();
  });

  test.each([
    {
      query: "  chicken \t\n biryani  ",
      keywords: ["chicken", "biryani"],
      matchingName: "Kerala Chicken Dum Biryani",
      rows: [{ id: 1, name: "Kerala Chicken Dum Biryani", chef_name: "A Chef" }],
    },
    {
      query: "chicken noodles",
      keywords: ["chicken", "noodles"],
      matchingName: "Chicken Hakka Noodles",
      rows: [{ id: 2, name: "Chicken Hakka Noodles", chef_name: "A Chef" }],
    },
    {
      query: "chicken noodles",
      keywords: ["chicken", "noodles"],
      matchingName: "Chicken Dumplings",
      rows: [],
    },
  ])("searches using every normalized keyword: $query", async ({
    query,
    keywords,
    matchingName,
    rows,
  }) => {
    mockQuery.mockResolvedValue({ rows });

    await expect(searchFoodsByName(query)).resolves.toBe(rows);
    expect(
      keywords.every((keyword) =>
        matchingName.toLowerCase().includes(keyword.toLowerCase())
      )
    ).toBe(rows.length > 0);

    const [sql, parameters] = mockQuery.mock.calls[0];
    expect(sql).toContain("FROM unnest($1::text[]) AS search_terms(keyword)");
    expect(sql).toContain("concat_ws(' ', foods.name, foods.description");
    expect(sql).toContain("array_to_string(foods.ingredients, ' ')");
    expect(sql).toContain("strpos(");
    expect(sql).toContain(") > 0");
    expect(sql).toContain("LIMIT $2");
    expect(sql).toContain("WHERE foods.is_available = TRUE");
    expect(sql).toContain("JOIN public.chefs AS chefs ON chefs.id = foods.chef_id");
    expect(parameters).toEqual([keywords, aiChefV2Config.candidateLimit]);
    expect((parameters[0] as string[]).every((keyword) => keyword.length > 0)).toBe(true);
    expect(readLogs()).toContainEqual(expect.objectContaining({
      component: "ai-chef-v2",
      event: "food_repository_search_completed",
      tool: "searchFoods",
      success: true,
      resultCount: rows.length,
      durationMs: expect.any(Number),
      requestId: expect.any(String),
      timestamp: expect.any(String),
    }));
    expect(serializedLogs()).not.toContain(matchingName);
    expect(serializedLogs()).not.toContain(query);
    expect(serializedLogs()).not.toContain(JSON.stringify(rows));
  });

  test("searches aliases across descriptions and ingredients with parameterized terms", async () => {
    const rows = [{ id: 22, name: "French Garlic Butter Prawns" }];
    mockQuery.mockResolvedValueOnce({ rows });

    await expect(
      searchFoodsByName("seafood dishes", 50, ["fish", "prawns"])
    ).resolves.toBe(rows);

    const [sql, parameters] = mockQuery.mock.calls[0];
    expect(sql).toContain("foods.description");
    expect(sql).toContain("array_to_string(foods.ingredients, ' ')");
    expect(sql).toContain("EXISTS (");
    expect(parameters).toEqual([["seafood", "fish", "prawns"], 50]);
    expect(sql).not.toContain("seafood dishes");
  });

  test("rejects invalid names and limits without querying the database", async () => {
    await expect(searchFoodsByName("   ")).rejects.toBeInstanceOf(TypeError);
    await expect(searchFoodsByName("dish", 101)).rejects.toBeInstanceOf(RangeError);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test("wraps database errors without exposing database details in its message", async () => {
    mockQuery.mockRejectedValue(new Error("private database detail"));

    await expect(searchFoodsByName("biryani")).rejects.toMatchObject({
      name: "FoodRepositoryError",
      code: "FOOD_SEARCH_FAILED",
      message: "Food search could not be completed",
    });
  });

  test("performs semantic retrieval with current snapshots and bounded results", async () => {
    const embedding = Array(768).fill(0.25);
    const row = {
        id: 4,
        chef_id: "chef-4",
        chef_name: "A Chef",
        name: "Kerala Chicken Dum Biryani",
        description: "Rice with spices",
        price: "12.50",
        image_key: "food/image",
        ingredients: ["chicken", "rice"],
        is_available: true,
        cosine_distance: 0.18,
      };
    const rows = [row];
    mockGenerateFoodQueryEmbedding.mockResolvedValueOnce(embedding);
    mockQuery.mockResolvedValueOnce({ rows });

    await expect(
      searchFoodsBySemanticEmbedding("  chicken biryani  ", 4)
    ).resolves.toEqual([
      {
        food: {
          id: row.id,
          chef_id: row.chef_id,
          chef_name: row.chef_name,
          name: row.name,
          description: row.description,
          price: row.price,
          image_key: row.image_key,
          ingredients: row.ingredients,
          is_available: row.is_available,
        },
        cosineDistance: 0.18,
      },
    ]);

    expect(mockGenerateFoodQueryEmbedding).toHaveBeenCalledWith(
      "chicken biryani"
    );
    const [sql, parameters] = mockQuery.mock.calls[0];
    expect(sql).toContain(
      "FROM public.ai_chef_v2_food_embeddings AS v2_embeddings"
    );
    expect(sql).toContain("JOIN public.foods AS foods");
    expect(sql).toContain("JOIN public.chefs AS chefs");
    expect(sql).toContain("WHERE foods.is_available = TRUE");
    expect(sql).toContain("v2_embeddings.model_name = $2");
    expect(sql).toContain("v2_embeddings.embedding_format_version = $3");
    expect(sql).toContain(
      "v2_embeddings.source_name IS NOT DISTINCT FROM foods.name"
    );
    expect(sql).toContain(
      "v2_embeddings.source_description IS NOT DISTINCT FROM foods.description"
    );
    expect(sql).toContain(
      "v2_embeddings.source_ingredients IS NOT DISTINCT FROM foods.ingredients"
    );
    expect(sql).toContain("v2_embeddings.embedding <=> $1::vector");
    expect(sql).toContain("cosine_distance");
    expect(sql).toContain("LIMIT $4");
    expect(sql).not.toContain("maxCosineDistance");
    expect(parameters).toEqual([
      JSON.stringify(embedding),
      config.ollamaEmbeddingModel,
      "nomic-search-document-v1",
      4,
    ]);
  });

  test("returns semantic empty results without performing a keyword search", async () => {
    mockGenerateFoodQueryEmbedding.mockResolvedValueOnce(Array(768).fill(0));
    mockQuery.mockResolvedValueOnce({ rows: [] });

    await expect(searchFoodsBySemanticEmbedding("soup")).resolves.toEqual([]);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(mockQuery.mock.calls[0][0]).toContain(
      "FROM public.ai_chef_v2_food_embeddings"
    );
  });

  test("validates semantic input before generating an embedding", async () => {
    await expect(searchFoodsBySemanticEmbedding("  ")).rejects.toBeInstanceOf(
      TypeError
    );
    await expect(
      searchFoodsBySemanticEmbedding("soup", 101)
    ).rejects.toBeInstanceOf(RangeError);
    expect(mockGenerateFoodQueryEmbedding).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  test.each([NaN, Infinity, -Infinity, -0.01, 2.01])(
    "rejects an invalid semantic distance %s safely",
    async (cosine_distance) => {
      mockGenerateFoodQueryEmbedding.mockResolvedValueOnce(Array(768).fill(0));
      mockQuery.mockResolvedValueOnce({
        rows: [
          {
            id: 4,
            chef_id: "chef-4",
            chef_name: "A Chef",
            name: "Food",
            description: "Text",
            price: "12.50",
            image_key: "food/image",
            ingredients: ["rice"],
            is_available: true,
            cosine_distance,
          },
        ],
      });

      await expect(searchFoodsBySemanticEmbedding("food")).rejects.toMatchObject({
        name: "FoodRepositoryError",
        message: "Food search could not be completed",
      });
    }
  );

  test("wraps embedding and vector-query errors without exposing details", async () => {
    mockGenerateFoodQueryEmbedding.mockRejectedValueOnce(
      new Error("private Ollama detail")
    );

    await expect(searchFoodsBySemanticEmbedding("soup")).rejects.toMatchObject({
      name: "FoodRepositoryError",
      code: "FOOD_SEARCH_FAILED",
      message: "Food search could not be completed",
    });
    expect(mockQuery).not.toHaveBeenCalled();
    expect(serializedLogs()).not.toContain("private Ollama detail");

    mockGenerateFoodQueryEmbedding.mockResolvedValueOnce(Array(768).fill(0));
    mockQuery.mockRejectedValueOnce(new Error("private vector SQL detail"));

    await expect(searchFoodsBySemanticEmbedding("soup")).rejects.toBeInstanceOf(
      FoodRepositoryError
    );
    expect(serializedLogs()).not.toContain("private vector SQL detail");
  });

  test("validates V2 distance configuration and defaults to 0.2", () => {
    const original = process.env.AI_CHEF_V2_MAX_COSINE_DISTANCE;

    try {
      delete process.env.AI_CHEF_V2_MAX_COSINE_DISTANCE;
      let defaultConfig: typeof aiChefV2Config | undefined;
      jest.isolateModules(() => {
        defaultConfig = require("../aiChefV2/config").aiChefV2Config;
      });
      expect(defaultConfig?.maxCosineDistance).toBe(0.2);
      expect(defaultConfig?.candidateLimit).toBe(50);

      for (const value of ["0", "2"]) {
        process.env.AI_CHEF_V2_MAX_COSINE_DISTANCE = value;
        let isolatedConfig: typeof aiChefV2Config | undefined;
        jest.isolateModules(() => {
          isolatedConfig = require("../aiChefV2/config").aiChefV2Config;
        });
        expect(isolatedConfig?.maxCosineDistance).toBe(Number(value));
      }

      for (const value of ["-0.01", "2.01", "Infinity", "NaN", " "]) {
        process.env.AI_CHEF_V2_MAX_COSINE_DISTANCE = value;
        expect(() =>
          jest.isolateModules(() => require("../aiChefV2/config"))
        ).toThrow("must be a finite number from 0 to 2");
      }
    } finally {
      if (original === undefined) {
        delete process.env.AI_CHEF_V2_MAX_COSINE_DISTANCE;
      } else {
        process.env.AI_CHEF_V2_MAX_COSINE_DISTANCE = original;
      }
    }
  });
});

function readLogs(): unknown[] {
  return infoSpy.mock.calls.map(([entry]) => JSON.parse(String(entry)));
}

function serializedLogs(): string {
  return infoSpy.mock.calls.map(([entry]) => String(entry)).join("\n");
}
