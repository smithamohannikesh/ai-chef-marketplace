import {
  evaluateThresholdMetrics,
  EXPECTED_AVAILABLE_FOODS,
  getCatalogMismatchDiagnostics,
  InvalidCalibrationDistanceError,
  LabeledCalibrationQuery,
  RankedFoodCandidate,
  toRankedFoodCandidates,
} from "../aiChefV2/scripts/calibrateSemanticSearch";

jest.mock("../db", () => ({
  pool: {
    query: jest.fn(),
    end: jest.fn(),
  },
}));

jest.mock("../aiChefV2/services/foodEmbeddingService", () => ({
  generateFoodQueryEmbedding: jest.fn(),
}));

describe("AI Chef V2 semantic calibration metrics", () => {
  test("includes the exact distance boundary and excludes candidates above it", () => {
    const queries: LabeledCalibrationQuery[] = [
      { query: "boundary", expectedFoodIds: ["10"] },
    ];
    const candidates = new Map<string, RankedFoodCandidate[]>([
      [
        "boundary",
        [
          { id: "10", name: "Biryani", cosineDistance: 0.25 },
          { id: "11", name: "Other food", cosineDistance: 0.25001 },
        ],
      ],
    ]);

    const metrics = evaluateThresholdMetrics(queries, candidates, 0.25);

    expect(metrics.perQuery[0].results.map((result) => result.id)).toEqual([
      "10",
    ]);
    expect(metrics.perQuery[0].relevantReturnedCount).toBe(1);
    expect(metrics.perQuery[0].irrelevantReturnedCount).toBe(0);
  });

  test.each([NaN, Infinity, -Infinity])(
    "rejects non-finite candidate distances (%s) instead of skipping them",
    (cosineDistance) => {
      const rows = [
        {
          id: "10",
          name: "Biryani",
          cosine_distance: cosineDistance,
        },
      ];

      expect(() => toRankedFoodCandidates("biryani", rows)).toThrow(
        InvalidCalibrationDistanceError
      );
      expect(() =>
        evaluateThresholdMetrics(
          [{ query: "biryani", expectedFoodIds: ["10"] }],
          new Map([
            [
              "biryani",
              [{ id: "10", name: "Biryani", cosineDistance }],
            ],
          ]),
          0.2
        )
      ).toThrow(InvalidCalibrationDistanceError);
    }
  );

  test("reports expected and actual counts, missing IDs, extra IDs, and name mismatches", () => {
    const actualWithoutOneFood = EXPECTED_AVAILABLE_FOODS.filter(
      (food) => food.id !== "10"
    ).map((food) =>
      food.id === "12" ? { ...food, name: "Unexpected name" } : food
    );

    expect(getCatalogMismatchDiagnostics(actualWithoutOneFood)).toEqual({
      expectedFoodCount: 20,
      actualFoodCount: 19,
      missingFoodIds: ["10"],
      unexpectedFoodIds: [],
      nameMismatchFoodIds: ["12"],
    });

    const actualWithUnexpectedFood = [
      ...actualWithoutOneFood,
      { id: "27", name: "Unexpected food" },
    ];
    expect(getCatalogMismatchDiagnostics(actualWithUnexpectedFood)).toEqual({
      expectedFoodCount: 20,
      actualFoodCount: 20,
      missingFoodIds: ["10"],
      unexpectedFoodIds: ["27"],
      nameMismatchFoodIds: ["12"],
    });
  });

  test("calculates pooled precision, standard Precision@10, recall, and irrelevant rate", () => {
    const queries: LabeledCalibrationQuery[] = [
      { query: "positive", expectedFoodIds: ["10", "12"] },
      { query: "negative", expectedFoodIds: [] },
      { query: "second positive", expectedFoodIds: ["19"] },
    ];
    const candidates = new Map<string, RankedFoodCandidate[]>([
      [
        "positive",
        [
          { id: "10", name: "Biryani", cosineDistance: 0.1 },
          { id: "99", name: "Unrelated result", cosineDistance: 0.2 },
        ],
      ],
      [
        "negative",
        [{ id: "15", name: "False positive", cosineDistance: 0.12 }],
      ],
      [
        "second positive",
        [{ id: "19", name: "Mushroom Pasta", cosineDistance: 0.18 }],
      ],
    ]);

    const metrics = evaluateThresholdMetrics(queries, candidates, 0.2);

    expect(metrics.relevantReturnedCount).toBe(2);
    expect(metrics.returnedResultCount).toBe(4);
    expect(metrics.labeledRelevantPairCount).toBe(3);
    expect(metrics.irrelevantReturnedCount).toBe(2);
    expect(metrics.pooledReturnedResultPrecision).toBe(0.5);
    expect(metrics.standardPrecisionAt10).toBe(2 / 30);
    expect(metrics.recallAt10).toBe(2 / 3);
    expect(metrics.irrelevantResultRate).toBe(0.5);
    expect(metrics.perQuery[1]).toMatchObject({
      returnedCount: 1,
      relevantReturnedCount: 0,
      irrelevantReturnedCount: 1,
      precisionAt10: 0,
    });
  });

  test("matches relevance by food ID rather than food name", () => {
    const queries: LabeledCalibrationQuery[] = [
      { query: "same record", expectedFoodIds: ["10"] },
    ];
    const candidates = new Map<string, RankedFoodCandidate[]>([
      [
        "same record",
        [{ id: "10", name: "Database display name", cosineDistance: 0.1 }],
      ],
    ]);

    const metrics = evaluateThresholdMetrics(queries, candidates, 0.2);

    expect(metrics.perQuery[0].results[0].relevant).toBe(true);
    expect(metrics.pooledReturnedResultPrecision).toBe(1);
    expect(metrics.recallAt10).toBe(1);
  });

  test("caps ranked results at 10 before applying the threshold", () => {
    const queries: LabeledCalibrationQuery[] = [
      { query: "top ten", expectedFoodIds: ["11"] },
    ];
    const candidates = new Map<string, RankedFoodCandidate[]>([
      [
        "top ten",
        Array.from({ length: 11 }, (_, index) => ({
          id: String(index + 1),
          name: `Food ${index + 1}`,
          cosineDistance: index / 100,
        })),
      ],
    ]);

    const metrics = evaluateThresholdMetrics(queries, candidates, 1);

    expect(metrics.perQuery[0].returnedCount).toBe(10);
    expect(metrics.perQuery[0].relevantReturnedCount).toBe(0);
    expect(metrics.standardPrecisionAt10).toBe(0);
  });

  test("handles empty result lists and empty relevance labels without division by zero", () => {
    const queries: LabeledCalibrationQuery[] = [
      { query: "no results but expected match", expectedFoodIds: ["10"] },
      { query: "negative with no results", expectedFoodIds: [] },
    ];

    const metrics = evaluateThresholdMetrics(queries, new Map(), 0.2);

    expect(metrics.pooledReturnedResultPrecision).toBeNull();
    expect(metrics.standardPrecisionAt10).toBe(0);
    expect(metrics.recallAt10).toBe(0);
    expect(metrics.irrelevantResultRate).toBeNull();
    expect(metrics.perQuery.map((query) => query.returnedCount)).toEqual([0, 0]);

    const noPositiveLabels = evaluateThresholdMetrics(
      [{ query: "only negative", expectedFoodIds: [] }],
      new Map(),
      0.2
    );
    expect(noPositiveLabels.recallAt10).toBeNull();
  });

  test("rejects thresholds outside cosine distance range", () => {
    expect(() => evaluateThresholdMetrics([], new Map(), -0.01)).toThrow(
      "Threshold must be a finite number from 0 to 2."
    );
    expect(() => evaluateThresholdMetrics([], new Map(), 2.01)).toThrow(
      "Threshold must be a finite number from 0 to 2."
    );
  });
});
