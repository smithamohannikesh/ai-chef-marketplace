import {
  FoodRepositoryError,
  searchFoodsByName,
  searchFoodsBySemanticEmbedding,
} from "../aiChefV2/repositories/foodRepository";
import {
  executeSearchFoodsTool,
  rankHybridFoodCandidates,
  scoreHybridFoodCandidate,
  searchFoodsTool,
} from "../aiChefV2/tools/foodSearchTool";
import type { FoodSearchRecord } from "../aiChefV2/types/foodTypes";

jest.mock("../aiChefV2/repositories/foodRepository", () => ({
  FoodRepositoryError: class FoodRepositoryError extends Error {},
  searchFoodsBySemanticEmbedding: jest.fn(),
  searchFoodsByName: jest.fn(),
}));

const mockSearchFoodsBySemanticEmbedding =
  searchFoodsBySemanticEmbedding as jest.Mock;
const mockSearchFoodsByName = searchFoodsByName as jest.Mock;
let infoSpy: jest.SpyInstance;

function foodRecord(
  id: number | string,
  name: string,
  description: string,
  ingredients: string[]
): FoodSearchRecord {
  return {
    id,
    chef_id: "chef-1",
    chef_name: "Chef A",
    name,
    description,
    price: "12.50",
    image_key: `${id}.jpg`,
    ingredients,
    is_available: true,
  };
}

function semantic(food: FoodSearchRecord, cosineDistance = 0.1) {
  return { food, cosineDistance };
}

function readLogs(): Array<Record<string, unknown>> {
  return infoSpy.mock.calls.map(
    ([entry]) => JSON.parse(String(entry)) as Record<string, unknown>
  );
}

function serializedLogs(): string {
  return infoSpy.mock.calls.map(([entry]) => String(entry)).join("\n");
}

describe("AI Chef V2 hybrid searchFoods tool", () => {
  beforeEach(() => {
    mockSearchFoodsBySemanticEmbedding.mockReset().mockResolvedValue([]);
    mockSearchFoodsByName.mockReset().mockResolvedValue([]);
    infoSpy = jest.spyOn(console, "info").mockImplementation(() => {});
  });

  afterEach(() => {
    infoSpy.mockRestore();
  });

  test("defines the required searchFoods schema and retains the default result limit", async () => {
    expect(searchFoodsTool.function.name).toBe("searchFoods");
    expect(searchFoodsTool.function.parameters.required).toEqual(["foodName"]);
    expect(searchFoodsTool.function.parameters.properties.foodName).toMatchObject({
      type: "string",
      minLength: 1,
    });
    expect(searchFoodsTool.function.parameters.properties).not.toHaveProperty("limit");

    const result = await executeSearchFoodsTool({ foodName: "biryani" });
    expect(mockSearchFoodsBySemanticEmbedding).toHaveBeenCalledWith("biryani", 50);
    expect(mockSearchFoodsByName).toHaveBeenCalledWith("biryani", 50, ["biryani"]);
    expect(result.retrievalStatus).toBe("complete");
    expect(readLogs()).toContainEqual(expect.objectContaining({
      event: "tool_arguments_validation",
      tool: "searchFoods",
      success: true,
    }));
    expect(readLogs()).toContainEqual(expect.objectContaining({
      event: "food_search_tool_completed",
      success: true,
      retrievalStatus: "complete",
      resultCount: 0,
    }));
    expect(serializedLogs()).not.toContain("biryani");
  });

  test("uses the validated caller limit for final records while retrieving a bounded candidate pool", async () => {
    const foods = Array.from({ length: 4 }, (_, index) =>
      foodRecord(
        index + 1,
        `Chicken noodles ${index + 1}`,
        "Chicken noodles with vegetables.",
        ["chicken", "noodles"]
      )
    );
    mockSearchFoodsBySemanticEmbedding.mockResolvedValueOnce(
      foods.map((food, index) => semantic(food, 0.1 + index / 100))
    );
    mockSearchFoodsByName.mockResolvedValueOnce(foods);

    const result = await executeSearchFoodsTool({
      foodName: "chicken noodles",
      limit: 3,
    });

    expect(mockSearchFoodsBySemanticEmbedding).toHaveBeenCalledWith(
      "chicken noodles",
      50
    );
    expect(mockSearchFoodsByName).toHaveBeenCalledWith(
      "chicken noodles",
      50,
      ["chicken", "noodles", "noodle"]
    );
    expect(result.structuredData).toHaveLength(3);
  });

  test("runs both retrieval methods, merges by ID and returns verified records", async () => {
    const exact = foodRecord(
      10,
      "Kerala Chicken Dum Biryani",
      "Chicken biryani cooked with fragrant basmati rice and aromatic spices using dum cooking.",
      ["chicken", "basmati rice", "garam masala"]
    );
    const duplicateFromLexical = { ...exact, chef_name: "Different duplicate" };
    const second = foodRecord(
      11,
      "Chicken Biryani",
      "Chicken biryani with rice.",
      ["chicken", "rice"]
    );
    mockSearchFoodsBySemanticEmbedding.mockResolvedValueOnce([
      semantic(exact, 0.12),
    ]);
    mockSearchFoodsByName.mockResolvedValueOnce([duplicateFromLexical, second]);

    const result = await executeSearchFoodsTool({ foodName: "chicken biryani" });

    expect(mockSearchFoodsBySemanticEmbedding).toHaveBeenCalledTimes(1);
    expect(mockSearchFoodsByName).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      success: true,
      retrievalStatus: "complete",
      structuredData: [second, exact],
      content: JSON.stringify({ foods: [second, exact] }),
    });
  });

  test("returns complete with an empty result when both retrievals succeed empty", async () => {
    const result = await executeSearchFoodsTool({ foodName: "unlisted snack" });

    expect(result).toEqual({
      toolName: "searchFoods",
      success: true,
      content: JSON.stringify({ foods: [] }),
      structuredData: [],
      retrievalStatus: "complete",
    });
  });

  test("returns partial with an empty result if one method fails and the other succeeds empty", async () => {
    mockSearchFoodsBySemanticEmbedding.mockRejectedValueOnce(
      new FoodRepositoryError("private semantic detail")
    );

    const result = await executeSearchFoodsTool({ foodName: "unlisted snack" });

    expect(result).toEqual({
      toolName: "searchFoods",
      success: true,
      content: JSON.stringify({ foods: [], retrievalStatus: "partial" }),
      structuredData: [],
      retrievalStatus: "partial",
    });
  });

  test("keeps semantic-only candidates and reports partial when lexical retrieval fails", async () => {
    const food = foodRecord(
      10,
      "Kerala Chicken Dum Biryani",
      "Chicken biryani with fragrant rice and spices cooked using dum method.",
      ["chicken", "basmati rice"]
    );
    mockSearchFoodsBySemanticEmbedding.mockResolvedValueOnce([
      semantic(food, 0.18),
    ]);
    mockSearchFoodsByName.mockRejectedValueOnce(new Error("private SQL detail"));

    const result = await executeSearchFoodsTool({
      foodName: "slow-cooked Kerala chicken rice with aromatic spices",
    });

    expect(result.success).toBe(true);
    expect(result.retrievalStatus).toBe("partial");
    expect(result.structuredData).toEqual([food]);
    expect(JSON.parse(result.content)).toMatchObject({
      foods: [food],
      retrievalStatus: "partial",
    });
    expect(serializedLogs()).not.toContain("private SQL detail");
  });

  test("keeps lexical-only candidates with Q equal to zero when semantic retrieval fails", async () => {
    const food = foodRecord(
      1,
      "Chicken noodles",
      "Chicken noodles with vegetables.",
      ["chicken", "noodles"]
    );
    mockSearchFoodsBySemanticEmbedding.mockRejectedValueOnce(
      new FoodRepositoryError("private embedding detail")
    );
    mockSearchFoodsByName.mockResolvedValueOnce([food]);

    const result = await executeSearchFoodsTool({ foodName: "noodles chicken" });
    const scored = scoreHybridFoodCandidate("noodles chicken", food);

    expect(result.success).toBe(true);
    expect(result.retrievalStatus).toBe("partial");
    expect(result.structuredData).toEqual([food]);
    expect(scored.semanticScore).toBe(0);
    expect(serializedLogs()).not.toContain("noodles chicken");
    expect(serializedLogs()).not.toContain("private embedding detail");
  });

  test("does not award the maximum semantic score when distance is missing", () => {
    const food = foodRecord(
      10,
      "Kerala Chicken Biryani",
      "Chicken biryani with rice.",
      ["chicken", "rice"]
    );
    const withoutDistance = scoreHybridFoodCandidate("chicken biryani", food);
    const zeroDistance = scoreHybridFoodCandidate("chicken biryani", food, 0);

    expect(withoutDistance.semanticScore).toBe(0);
    expect(zeroDistance.semanticScore).toBe(1);
    expect(withoutDistance.score).toBeLessThan(zeroDistance.score);
  });

  test.each([NaN, Infinity, -Infinity, -0.01, 2.01])(
    "rejects invalid semantic distance %s and uses successful lexical retrieval",
    async (cosineDistance) => {
      const food = foodRecord(
        4,
        "Chicken noodles",
        "Chicken noodles with vegetables.",
        ["chicken", "noodles"]
      );
      mockSearchFoodsBySemanticEmbedding.mockResolvedValueOnce([
        semantic(food, cosineDistance),
      ]);
      mockSearchFoodsByName.mockResolvedValueOnce([food]);

      const result = await executeSearchFoodsTool({ foodName: "chicken noodles" });

      expect(result.success).toBe(true);
      expect(result.retrievalStatus).toBe("partial");
      expect(result.structuredData).toEqual([food]);
    }
  );

  test("uses exact normalized name without applying aliases to exact-name scoring", () => {
    const food = foodRecord(
      10,
      "Kerala Chicken Dum Biryani",
      "Chicken biryani cooked with basmati rice.",
      ["chicken", "rice"]
    );
    const score = scoreHybridFoodCandidate("chicken biriyani", food, 0.1);

    expect(score.exactNormalizedName).toBe(0);
    expect(score.conceptCoverage).toBeGreaterThan(0);
    expect(score.accepted).toBe(true);
    expect(
      scoreHybridFoodCandidate("Kerala Chicken Dum Biryani", food).exactNormalizedName
    ).toBe(1);
  });

  test("uses OR for seafood alternatives and AND for the separate chicken constraint", () => {
    const fish = foodRecord(
      15,
      "Kerala Fish Curry",
      "Fish curry with coconut milk.",
      ["fish", "coconut milk"]
    );
    const prawns = foodRecord(
      22,
      "French Garlic Butter Prawns",
      "Prawns with garlic butter.",
      ["prawns", "garlic"]
    );
    const chickenPrawns = foodRecord(
      30,
      "Chicken Prawns Curry",
      "Chicken and prawns curry.",
      ["chicken", "prawns"]
    );

    expect(
      rankHybridFoodCandidates("seafood", [
        { food: fish },
        { food: prawns },
      ]).map((candidate) => candidate.food.id)
    ).toEqual([15, 22]);
    expect(
      rankHybridFoodCandidates("seafood chicken", [
        { food: fish },
        { food: prawns },
        { food: chickenPrawns },
      ]).map((candidate) => candidate.food.id)
    ).toEqual([30]);
  });

  test("scores strongest evidence once and awards corroboration only across concepts", () => {
    const repeatedEvidence = foodRecord(
      1,
      "Chicken noodles",
      "Chicken noodles cooked with vegetables.",
      ["chicken", "noodles"]
    );
    const splitEvidence = foodRecord(
      2,
      "Chicken stew",
      "Served with noodles.",
      ["chicken"]
    );

    const repeated = scoreHybridFoodCandidate("Chicken noodles", repeatedEvidence);
    const split = scoreHybridFoodCandidate("chicken noodles", splitEvidence);

    expect(repeated.conceptCoverage).toBe(1);
    expect(repeated.corroborationBonus).toBe(0);
    expect(repeated.score).toBe(160);
    expect(split.conceptCoverage).toBe(0.85);
    expect(split.corroborationBonus).toBe(1);
    expect(split.score).toBe(61);
  });

  test("applies the approved rules to the eight labeled catalog queries", () => {
    const catalog = {
      biryani: foodRecord(
        10,
        "Kerala Chicken Dum Biryani",
        "Traditional Kerala-style chicken biryani cooked with fragrant basmati rice, caramelized onions, fresh herbs and aromatic spices using the dum cooking method.",
        ["Chicken", "Basmati rice", "Onions", "Ghee", "Mint", "Coriander", "Garam masala", "Ginger", "Garlic"]
      ),
      noodles1: foodRecord(1, "Chicken noodles", "Rich Italian flavors", ["chicken", "noodles", "carrot", "cabbage", "garlic"]),
      noodles4: foodRecord(4, "Chicken noodles", "Chicken noodles cooked with vegetables, garlic and mild spices.", ["chicken", "noodles", "carrot", "garlic"]),
      noodles8: foodRecord(8, "Spicy Chicken noodles", "Spicy Chicken noodles cooked with vegetables, garlic and mild Kerala spices.", ["chicken", "noodles", "carrot", "garlic"]),
      noodles11: foodRecord(11, "Chicken Noodles", "Indo-Chinese chicken noodles stir-fried with tender chicken pieces, fresh vegetables, garlic, soy sauce and mild spices.", ["Chicken", "Noodles", "Carrot", "Capsicum", "Cabbage", "Garlic"]),
      chickenCurry: foodRecord(16, "Butter Chicken Masala", "Creamy chicken curry with aromatic spices.", ["chicken", "tomatoes", "garam masala"]),
      chickenPasta: foodRecord(17, "Chicken Alfredo Pasta", "Creamy Italian pasta tossed with grilled chicken, parmesan cheese and garlic.", ["pasta", "chicken", "parmesan", "garlic"]),
      vegetablePulao: foodRecord(12, "Kerala Vegetable Pulao", "Fragrant basmati rice cooked with mixed vegetables and spices. A vegetarian rice dish.", ["basmati rice", "carrot", "green peas", "beans"]),
      vegetableAppam: foodRecord(26, "Kerala Appam with Vegetable Stew", "Soft fermented rice pancakes served with a mild coconut milk vegetable stew containing potatoes, carrots, green peas and aromatic spices.", ["rice flour", "coconut milk", "potatoes", "carrots", "green peas"]),
      fishCurry: foodRecord(15, "Kerala Fish Curry", "Traditional Kerala fish curry prepared with fresh fish and coconut milk.", ["fish", "coconut milk", "kokum"]),
      prawns: foodRecord(22, "French Garlic Butter Prawns", "Juicy prawns sautéed in garlic butter sauce.", ["prawns", "butter", "garlic"]),
      mushroomPasta: foodRecord(19, "Creamy Mushroom Pasta", "Italian pasta with sautéed mushrooms, garlic, fresh cream and parmesan cheese.", ["pasta", "mushrooms", "fresh cream", "parmesan", "garlic"]),
      ratatouille: foodRecord(21, "French Ratatouille", "Traditional French vegetable dish made with zucchini, eggplant and tomatoes.", ["zucchini", "eggplant", "tomatoes"]),
      salad: foodRecord(25, "Mediterranean Greek Salad", "Fresh vegetarian salad with cucumber, tomatoes, olives and feta cheese.", ["cucumber", "tomatoes", "feta cheese"]),
      mousse: foodRecord(23, "Classic French Chocolate Mousse", "Chocolate dessert.", ["chocolate", "cream"]),
    };

    const rank = (
      query: string,
      candidates: Array<{ food: FoodSearchRecord; cosineDistance: number }>
    ) => rankHybridFoodCandidates(query, candidates).map(({ food }) => food.id);

    expect(rank("Kerala Chicken Dum Biryani", [semantic(catalog.biryani, 0.105)])).toEqual([10]);
    expect(
      rank("slow-cooked Kerala chicken rice with aromatic spices", [
        semantic(catalog.biryani, 0.2142),
        semantic(catalog.vegetablePulao, 0.2677),
        semantic(catalog.vegetableAppam, 0.2688),
        semantic(catalog.fishCurry, 0.2992),
        semantic(catalog.chickenCurry, 0.3298),
        semantic(catalog.noodles11, 0.343),
      ])
    ).toEqual([10]);
    expect(
      rank("noodles chicken", [
        semantic(catalog.noodles11, 0.182),
        semantic(catalog.noodles4, 0.1971),
        semantic(catalog.noodles8, 0.2124),
        semantic(catalog.noodles1, 0.2471),
        semantic(catalog.chickenPasta, 0.3319),
      ])
    ).toEqual([11, 4, 8, 1]);
    expect(
      rank("vegetarian rice and vegetable dishes", [
        semantic(catalog.vegetablePulao, 0.2503),
        semantic(catalog.vegetableAppam, 0.2641),
        semantic(catalog.ratatouille, 0.349),
        semantic(catalog.noodles11, 0.3497),
        semantic(catalog.salad, 0.3529),
      ])
    ).toEqual([12, 26]);
    expect(
      rank("seafood dishes", [
        semantic(catalog.fishCurry, 0.323),
        semantic(catalog.prawns, 0.3423),
      ])
    ).toEqual([15, 22]);
    expect(
      rank("creamy mushroom pasta with parmesan and garlic", [
        semantic(catalog.mushroomPasta, 0.1467),
        semantic(catalog.chickenPasta, 0.3102),
      ])
    ).toEqual([19]);
    expect(
      rank("laptop charger", [
        semantic(catalog.vegetableAppam, 0.5204),
        semantic(catalog.vegetablePulao, 0.5209),
        semantic(catalog.salad, 0.5661),
        semantic(catalog.noodles11, 0.5881),
      ])
    ).toEqual([]);
    expect(
      rank("beef ramen", [
        semantic(catalog.noodles11, 0.4029),
        semantic(catalog.vegetableAppam, 0.4185),
        semantic(catalog.chickenCurry, 0.4289),
      ])
    ).toEqual([]);
  });

  test("distinguishes explicit and text-supported unverified vegetarian records", async () => {
    const explicit = foodRecord(
      12,
      "Kerala Vegetable Pulao",
      "Basmati rice with mixed vegetables; a mildly spiced vegetarian rice dish.",
      ["basmati rice", "carrot", "peas"]
    );
    const unverified = foodRecord(
      26,
      "Kerala Appam with Vegetable Stew",
      "Rice pancakes served with a vegetable stew containing potatoes and peas.",
      ["rice flour", "potatoes", "peas", "coconut milk"]
    );
    const chicken = foodRecord(
      17,
      "Chicken Alfredo Pasta",
      "Pasta with grilled chicken and vegetables.",
      ["chicken", "pasta"]
    );
    mockSearchFoodsBySemanticEmbedding.mockResolvedValueOnce([
      semantic(explicit, 0.25),
      semantic(unverified, 0.26),
      semantic(chicken, 0.1),
    ]);
    mockSearchFoodsByName.mockResolvedValueOnce([explicit, unverified, chicken]);

    const result = await executeSearchFoodsTool({
      foodName: "vegetarian rice and vegetable dishes",
    });

    expect(result.structuredData).toEqual([explicit, unverified]);
    expect(JSON.parse(result.content).dietaryEvidence).toEqual([
      { foodId: "12", status: "explicit_text" },
      { foodId: "26", status: "text_supported_unverified" },
    ]);
    expect(scoreHybridFoodCandidate(
      "vegetarian rice and vegetable dishes",
      explicit
    ).vegetarianEvidence).toBe("explicit_text");
    expect(scoreHybridFoodCandidate(
      "vegetarian rice and vegetable dishes",
      unverified
    ).vegetarianEvidence).toBe("text_supported_unverified");
  });

  test("rejects semantic-only candidates without textual or category evidence", () => {
    const unrelated = foodRecord(
      23,
      "Chocolate Mousse",
      "Chocolate dessert.",
      ["chocolate", "cream"]
    );
    expect(
      rankHybridFoodCandidates("laptop charger", [
        { food: unrelated, cosineDistance: 0.1 },
      ])
    ).toEqual([]);
  });

  test("sorts ties by stable food ID and caps returned records at ten", async () => {
    const foods = Array.from({ length: 12 }, (_, index) =>
      foodRecord(
        index + 1,
        `Chicken special ${index + 1}`,
        "Chicken dish.",
        ["chicken"]
      )
    );
    mockSearchFoodsBySemanticEmbedding.mockResolvedValueOnce(
      foods.map((food) => semantic(food, 0.1))
    );
    mockSearchFoodsByName.mockResolvedValueOnce([]);

    const result = await executeSearchFoodsTool({ foodName: "chicken" });

    expect(result.structuredData).toHaveLength(10);
    expect(result.structuredData?.map((food) => food.id)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
  });

  test.each([
    null,
    [],
    {},
    { foodName: "   " },
    { foodName: 42 },
    { foodName: "biryani", limit: 0 },
    { foodName: "biryani", limit: null },
    { foodName: "biryani", limit: "5" },
    { foodName: "biryani", limit: 11 },
    { foodName: "biryani", limit: 1.5 },
    { foodName: "biryani", extra: true },
  ])("rejects invalid tool input %j without retrieval", async (input) => {
    const result = await executeSearchFoodsTool(input);

    expect(result).toMatchObject({
      toolName: "searchFoods",
      success: false,
      retrievalStatus: "unavailable",
      error: expect.any(String),
    });
    expect(mockSearchFoodsBySemanticEmbedding).not.toHaveBeenCalled();
    expect(mockSearchFoodsByName).not.toHaveBeenCalled();
    expect(readLogs()).toContainEqual(expect.objectContaining({
      event: "tool_arguments_validation",
      tool: "searchFoods",
      success: false,
      validationError: expect.any(String),
    }));
  });

  test("both retrieval failures preserve the safe response and redact details", async () => {
    const uniquePhrase = "amber-orbit-pasta-583104";
    mockSearchFoodsBySemanticEmbedding.mockRejectedValueOnce(
      new FoodRepositoryError("semantic raw error details")
    );
    mockSearchFoodsByName.mockRejectedValueOnce(
      new FoodRepositoryError("keyword raw error details")
    );

    const result = await executeSearchFoodsTool({ foodName: uniquePhrase });

    expect(result).toEqual({
      toolName: "searchFoods",
      success: false,
      content: "Food search is temporarily unavailable.",
      error: "Food search is temporarily unavailable.",
      retrievalStatus: "unavailable",
    });
    expect(serializedLogs()).not.toContain(uniquePhrase);
    expect(serializedLogs()).not.toContain("semantic raw error details");
    expect(serializedLogs()).not.toContain("keyword raw error details");
  });
});

