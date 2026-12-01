import { pool } from "../db";
import { generateFoodDocumentEmbedding } from "../aiChefV2/services/foodEmbeddingService";
import {
  FOOD_EMBEDDING_FORMAT_VERSION,
  runFoodEmbeddingBackfill,
} from "../aiChefV2/scripts/backfillFoodEmbeddings";

jest.mock("../db", () => ({
  pool: {
    query: jest.fn(),
    end: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock("../aiChefV2/services/foodEmbeddingService", () => ({
  generateFoodDocumentEmbedding: jest.fn(),
}));

const mockQuery = pool.query as jest.Mock;
const mockPoolEnd = pool.end as jest.Mock;
const mockGenerateEmbedding = generateFoodDocumentEmbedding as jest.Mock;

const foods = [
  {
    id: 11,
    name: "Chicken Noodles",
    description: "Savory noodles",
    ingredients: ["chicken", "noodles"],
  },
  {
    id: 12,
    name: "Kerala Biryani",
    description: null,
    ingredients: null,
  },
];

describe("AI Chef V2 food embedding backfill", () => {
  let infoSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    process.exitCode = 0;
    mockQuery.mockReset();
    mockPoolEnd.mockReset().mockResolvedValue(undefined);
    mockGenerateEmbedding.mockReset();
    infoSpy = jest.spyOn(console, "info").mockImplementation(() => {});
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    infoSpy.mockRestore();
    errorSpy.mockRestore();
    process.exitCode = 0;
  });

  test("defaults to dry-run with no embedding requests or database writes", async () => {
    mockQuery.mockResolvedValueOnce({ rows: foods });

    const summary = await runFoodEmbeddingBackfill([]);

    expect(summary).toEqual({
      mode: "dry-run",
      candidateFoodIds: ["11", "12"],
      processedCount: 0,
      failedFoodIds: [],
    });
    expect(mockGenerateEmbedding).not.toHaveBeenCalled();
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(mockQuery.mock.calls[0][0]).toMatch(/SELECT[\s\S]*FROM public\.foods/);
    expect(mockPoolEnd).toHaveBeenCalledTimes(1);
  });

  test("apply mode embeds each stale food sequentially and upserts V2 snapshots", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: foods })
      .mockResolvedValue({ rows: [], rowCount: 1 });
    mockGenerateEmbedding
      .mockResolvedValueOnce([0.1, 0.2])
      .mockResolvedValueOnce([0.3, 0.4]);

    const summary = await runFoodEmbeddingBackfill(["--apply"]);

    expect(summary).toEqual({
      mode: "apply",
      candidateFoodIds: ["11", "12"],
      processedCount: 2,
      failedFoodIds: [],
    });
    expect(mockGenerateEmbedding.mock.calls).toEqual([
      [{ name: foods[0].name, description: foods[0].description, ingredients: foods[0].ingredients }],
      [{ name: foods[1].name, description: foods[1].description, ingredients: foods[1].ingredients }],
    ]);

    const firstUpsert = mockQuery.mock.calls[1];
    expect(firstUpsert[0]).toContain(
      "INSERT INTO public.ai_chef_v2_food_embeddings"
    );
    expect(firstUpsert[0]).toContain("ON CONFLICT (food_id) DO UPDATE");
    expect(firstUpsert[0]).toContain("updated_at = now()");
    expect(firstUpsert[0]).not.toMatch(/created_at\s*=/i);
    expect(firstUpsert[1]).toEqual([
      11,
      "[0.1,0.2]",
      expect.any(String),
      FOOD_EMBEDDING_FORMAT_VERSION,
      foods[0].name,
      foods[0].description,
      foods[0].ingredients,
    ]);
    expect(mockPoolEnd).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(0);
  });

  test("candidate query skips current records and selects missing or outdated snapshots", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const summary = await runFoodEmbeddingBackfill([]);
    const [sql, parameters] = mockQuery.mock.calls[0];

    expect(summary.candidateFoodIds).toEqual([]);
    expect(sql).toContain("v2_embeddings.food_id IS NULL");
    expect(sql).toContain("v2_embeddings.model_name IS DISTINCT FROM $1");
    expect(sql).toContain(
      "v2_embeddings.embedding_format_version IS DISTINCT FROM $2"
    );
    expect(sql).toContain(
      "v2_embeddings.source_name IS DISTINCT FROM foods.name"
    );
    expect(sql).toContain(
      "v2_embeddings.source_description IS DISTINCT FROM foods.description"
    );
    expect(sql).toContain(
      "v2_embeddings.source_ingredients IS DISTINCT FROM foods.ingredients"
    );
    expect(parameters[1]).toBe(FOOD_EMBEDDING_FORMAT_VERSION);
    expect(mockGenerateEmbedding).not.toHaveBeenCalled();
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  test("continues after an individual failure, reports its ID, and sets a failing exit code", async () => {
    const threeFoods = [...foods, { ...foods[0], id: 13, name: "Soup" }];
    mockQuery
      .mockResolvedValueOnce({ rows: threeFoods })
      .mockResolvedValue({ rows: [], rowCount: 1 });
    mockGenerateEmbedding
      .mockResolvedValueOnce([0.1])
      .mockRejectedValueOnce(new Error("sensitive internal Ollama details"))
      .mockResolvedValueOnce([0.3]);

    const summary = await runFoodEmbeddingBackfill(["--apply"]);

    expect(summary.failedFoodIds).toEqual(["12"]);
    expect(summary.processedCount).toBe(2);
    expect(mockGenerateEmbedding).toHaveBeenCalledTimes(3);
    expect(mockQuery).toHaveBeenCalledTimes(3);
    expect(process.exitCode).toBe(1);
    expect(infoSpy.mock.calls.map(([line]) => String(line)).join("\n")).toContain(
      '"foodId":"12"'
    );
    expect(infoSpy.mock.calls.map(([line]) => String(line)).join("\n")).not.toContain(
      "sensitive internal Ollama details"
    );
  });

  test("continues after an upsert failure and does not log database details", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: foods })
      .mockRejectedValueOnce(new Error("sensitive database connection detail"))
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });
    mockGenerateEmbedding
      .mockResolvedValueOnce([0.1, 0.2])
      .mockResolvedValueOnce([0.3, 0.4]);

    const summary = await runFoodEmbeddingBackfill(["--apply"]);

    expect(summary.failedFoodIds).toEqual(["11"]);
    expect(summary.processedCount).toBe(1);
    expect(mockGenerateEmbedding).toHaveBeenCalledTimes(2);
    expect(mockQuery).toHaveBeenCalledTimes(3);
    expect(process.exitCode).toBe(1);

    const output = [infoSpy, errorSpy]
      .flatMap((spy) => spy.mock.calls.map(([line]) => String(line)))
      .join("\n");
    expect(output).toContain('"foodId":"11"');
    expect(output).not.toContain("sensitive database connection detail");
  });

  test("does not begin the next embedding until the previous upsert completes", async () => {
    let signalFirstUpsertStarted!: () => void;
    let completeFirstUpsert!: () => void;
    const firstUpsertStarted = new Promise<void>((resolve) => {
      signalFirstUpsertStarted = resolve;
    });

    mockQuery
      .mockResolvedValueOnce({ rows: foods })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            signalFirstUpsertStarted();
            completeFirstUpsert = () => resolve({ rows: [], rowCount: 1 });
          })
      )
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });
    mockGenerateEmbedding
      .mockResolvedValueOnce([0.1, 0.2])
      .mockResolvedValueOnce([0.3, 0.4]);

    const backfill = runFoodEmbeddingBackfill(["--apply"]);
    await firstUpsertStarted;

    expect(mockGenerateEmbedding).toHaveBeenCalledTimes(1);
    expect(mockQuery).toHaveBeenCalledTimes(2);

    completeFirstUpsert();
    const summary = await backfill;

    expect(summary.processedCount).toBe(2);
    expect(mockGenerateEmbedding).toHaveBeenCalledTimes(2);
    expect(mockQuery).toHaveBeenCalledTimes(3);
  });

  test("writes only to the V2 embedding table and never changes V1 embeddings", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [foods[0]] })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });
    mockGenerateEmbedding.mockResolvedValueOnce([0.5]);

    await runFoodEmbeddingBackfill(["--apply"]);

    const writeSql = String(mockQuery.mock.calls[1][0]);
    expect(writeSql).toMatch(/^\s*INSERT INTO public\.ai_chef_v2_food_embeddings/i);
    expect(writeSql).not.toMatch(/INSERT\s+INTO\s+public\.foods/i);
    expect(writeSql).not.toMatch(/UPDATE\s+public\.foods/i);
    expect(writeSql).not.toContain("foods.embedding");
  });

  test("rejects unsupported arguments and still closes the pool", async () => {
    await expect(runFoodEmbeddingBackfill(["--force"])).rejects.toThrow(
      "Unsupported command-line arguments"
    );
    expect(mockQuery).not.toHaveBeenCalled();
    expect(mockPoolEnd).toHaveBeenCalledTimes(1);
  });

  test("dry-run output does not include food content", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [foods[0]] });

    await runFoodEmbeddingBackfill([]);

    const output = infoSpy.mock.calls.map(([line]) => String(line)).join("\n");
    expect(output).toContain('"candidateFoodIds":["11"]');
    expect(output).not.toContain(foods[0].name);
    expect(output).not.toContain(foods[0].description);
    expect(output).not.toContain("chicken,noodles");
  });
});
