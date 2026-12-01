import "dotenv/config";
import type { QueryResultRow } from "pg";
import { config } from "../../config";
import { pool } from "../../db";
import { aiChefV2Config } from "../config";
import { generateFoodQueryEmbedding } from "../services/foodEmbeddingService";

export const EXPECTED_EMBEDDING_MODEL = "nomic-embed-text";
export const EMBEDDING_FORMAT_VERSION = "nomic-search-document-v1";
export const CALIBRATION_THRESHOLDS = [0.2, 0.25, 0.3, 0.35] as const;
export const CALIBRATION_LIMIT = 10;

export interface LabeledCalibrationQuery {
  query: string;
  expectedFoodIds: readonly string[];
}

export interface RankedFoodCandidate {
  id: string;
  name: string;
  cosineDistance: number;
}

export interface CatalogMismatchDiagnostics {
  expectedFoodCount: number;
  actualFoodCount: number;
  missingFoodIds: string[];
  unexpectedFoodIds: string[];
  nameMismatchFoodIds: string[];
}

export interface PerQueryThresholdMetrics {
  query: string;
  expectedRelevantCount: number;
  returnedCount: number;
  relevantReturnedCount: number;
  irrelevantReturnedCount: number;
  precisionAt10: number;
  results: Array<RankedFoodCandidate & { relevant: boolean }>;
}

export interface ThresholdCalibrationMetrics {
  threshold: number;
  pooledReturnedResultPrecision: number | null;
  standardPrecisionAt10: number | null;
  recallAt10: number | null;
  irrelevantResultRate: number | null;
  relevantReturnedCount: number;
  returnedResultCount: number;
  labeledRelevantPairCount: number;
  irrelevantReturnedCount: number;
  standardPrecisionDenominator: number;
  perQuery: PerQueryThresholdMetrics[];
}

export const EVALUATION_QUERIES: readonly LabeledCalibrationQuery[] = [
  { query: "Kerala Chicken Dum Biryani", expectedFoodIds: ["10"] },
  {
    query: "slow-cooked Kerala chicken rice with aromatic spices",
    expectedFoodIds: ["10"],
  },
  {
    query: "creamy mushroom pasta with parmesan and garlic",
    expectedFoodIds: ["19"],
  },
  {
    query: "vegetarian rice and vegetable dishes",
    expectedFoodIds: ["12", "26"],
  },
  {
    query: "noodles chicken",
    expectedFoodIds: ["1", "4", "8", "11"],
  },
  { query: "seafood dishes", expectedFoodIds: ["15", "22"] },
  { query: "laptop charger", expectedFoodIds: [] },
  { query: "beef ramen", expectedFoodIds: [] },
];

export const EXPECTED_AVAILABLE_FOOD_IDS = [
  "1",
  "2",
  "3",
  "4",
  "8",
  "10",
  "11",
  "12",
  "15",
  "16",
  "17",
  "18",
  "19",
  "20",
  "21",
  "22",
  "23",
  "24",
  "25",
  "26",
] as const;

export const EXPECTED_AVAILABLE_FOODS = [
  { id: "1", name: "Chicken noodles" },
  { id: "2", name: "crispy fried croquettes" },
  { id: "3", name: "waffle ice cream sandwich" },
  { id: "4", name: "Chicken noodles" },
  { id: "8", name: "Spicy Chicken noodles" },
  { id: "10", name: "Kerala Chicken Dum Biryani" },
  { id: "11", name: "Chicken Noodles" },
  { id: "12", name: "Kerala Vegetable Pulao" },
  { id: "15", name: "Kerala Fish Curry" },
  { id: "16", name: "Butter Chicken Masala" },
  { id: "17", name: "Chicken Alfredo Pasta" },
  { id: "18", name: "Chicken Tikka Pizza" },
  { id: "19", name: "Creamy Mushroom Pasta" },
  { id: "20", name: "French Chicken Cordon Bleu" },
  { id: "21", name: "French Ratatouille" },
  { id: "22", name: "French Garlic Butter Prawns" },
  { id: "23", name: "Classic French Chocolate Mousse" },
  { id: "24", name: "Classic Tiramisu" },
  { id: "25", name: "Mediterranean Greek Salad" },
  { id: "26", name: "Kerala Appam with Vegetable Stew" },
] as const;

export class CalibrationPreflightError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CalibrationPreflightError";
  }
}

export class InvalidCalibrationDistanceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidCalibrationDistanceError";
  }
}

interface FoodIdRow extends QueryResultRow {
  id: string;
  name: string;
}

interface EmbeddingCheckRow extends QueryResultRow {
  id: string;
  model_name: string | null;
  embedding_format_version: string | null;
  dimensions: number | null;
  snapshot_is_current: boolean;
}

export interface DistanceRow extends QueryResultRow {
  id: string;
  name: string;
  cosine_distance: number | string;
}

export function getCatalogMismatchDiagnostics(
  actualFoods: readonly Pick<FoodIdRow, "id" | "name">[]
): CatalogMismatchDiagnostics {
  const expectedById = new Map<string, string>(
    EXPECTED_AVAILABLE_FOODS.map((food) => [food.id, food.name])
  );
  const actualById = new Map(actualFoods.map((food) => [String(food.id), food.name]));
  const actualIds = new Set(actualById.keys());

  return {
    expectedFoodCount: EXPECTED_AVAILABLE_FOODS.length,
    actualFoodCount: actualFoods.length,
    missingFoodIds: [...expectedById.keys()].filter((id) => !actualIds.has(id)),
    unexpectedFoodIds: [...actualIds].filter((id) => !expectedById.has(id)),
    nameMismatchFoodIds: [...expectedById].flatMap(([id, expectedName]) =>
      actualById.has(id) && actualById.get(id) !== expectedName ? [id] : []
    ),
  };
}

export function toRankedFoodCandidates(
  query: string,
  rows: readonly DistanceRow[]
): RankedFoodCandidate[] {
  return rows.map((row) => {
    const cosineDistance = Number(row.cosine_distance);
    if (!Number.isFinite(cosineDistance)) {
      throw new InvalidCalibrationDistanceError(
        `Invalid cosine distance for food ID ${row.id} on query "${query}": distance must be finite.`
      );
    }

    return {
      id: String(row.id),
      name: row.name,
      cosineDistance,
    };
  });
}

const FIND_AVAILABLE_FOODS_SQL = `
  SELECT id::text AS id, name
  FROM public.foods
  WHERE is_available = TRUE
  ORDER BY id`;

const CHECK_CURRENT_EMBEDDINGS_SQL = `
  SELECT
    foods.id::text AS id,
    embeddings.model_name,
    embeddings.embedding_format_version,
    vector_dims(embeddings.embedding) AS dimensions,
    embeddings.source_name IS NOT DISTINCT FROM foods.name
      AND embeddings.source_description IS NOT DISTINCT FROM foods.description
      AND embeddings.source_ingredients IS NOT DISTINCT FROM foods.ingredients
      AS snapshot_is_current
  FROM public.foods AS foods
  LEFT JOIN public.ai_chef_v2_food_embeddings AS embeddings
    ON embeddings.food_id = foods.id
  WHERE foods.is_available = TRUE
  ORDER BY foods.id`;

/** Diagnostic SQL mirrors V2 retrieval eligibility, but returns distances uncut. */
const FIND_RANKED_CANDIDATES_SQL = `
  SELECT
    foods.id::text AS id,
    foods.name,
    (embeddings.embedding <=> $1::vector)::float8 AS cosine_distance
  FROM public.ai_chef_v2_food_embeddings AS embeddings
  JOIN public.foods AS foods ON foods.id = embeddings.food_id
  JOIN public.chefs AS chefs ON chefs.id = foods.chef_id
  WHERE foods.is_available = TRUE
    AND embeddings.model_name = $2
    AND embeddings.embedding_format_version = $3
    AND embeddings.source_name IS NOT DISTINCT FROM foods.name
    AND embeddings.source_description IS NOT DISTINCT FROM foods.description
    AND embeddings.source_ingredients IS NOT DISTINCT FROM foods.ingredients
  ORDER BY embeddings.embedding <=> $1::vector ASC, foods.id ASC
  LIMIT $4`;

/**
 * Apply one cutoff to the same distance-ranked top-10 candidates. Empty result
 * lists have zero standard Precision@10; metrics with an empty denominator are null.
 */
export function evaluateThresholdMetrics(
  queries: readonly LabeledCalibrationQuery[],
  candidatesByQuery: ReadonlyMap<string, readonly RankedFoodCandidate[]>,
  threshold: number
): ThresholdCalibrationMetrics {
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 2) {
    throw new RangeError("Threshold must be a finite number from 0 to 2.");
  }

  let relevantReturnedCount = 0;
  let returnedResultCount = 0;
  let labeledRelevantPairCount = 0;
  let irrelevantReturnedCount = 0;

  const perQuery = queries.map((query) => {
    const expectedIds = new Set(query.expectedFoodIds.map(String));
    labeledRelevantPairCount += expectedIds.size;

    const candidates = [...(candidatesByQuery.get(query.query) ?? [])];
    const invalidCandidate = candidates.find(
      (candidate) => !Number.isFinite(candidate.cosineDistance)
    );
    if (invalidCandidate) {
      throw new InvalidCalibrationDistanceError(
        `Invalid cosine distance for food ID ${invalidCandidate.id} on query "${query.query}": distance must be finite.`
      );
    }

    const rankedTopTen = candidates
      .sort(
        (left, right) =>
          left.cosineDistance - right.cosineDistance ||
          left.id.localeCompare(right.id, undefined, { numeric: true })
      )
      .slice(0, CALIBRATION_LIMIT);

    const results = rankedTopTen
      .filter((candidate) => candidate.cosineDistance <= threshold)
      .map((candidate) => ({
        ...candidate,
        relevant: expectedIds.has(String(candidate.id)),
      }));

    const queryRelevantCount = results.filter((result) => result.relevant).length;
    const queryIrrelevantCount = results.length - queryRelevantCount;
    relevantReturnedCount += queryRelevantCount;
    returnedResultCount += results.length;
    irrelevantReturnedCount += queryIrrelevantCount;

    return {
      query: query.query,
      expectedRelevantCount: expectedIds.size,
      returnedCount: results.length,
      relevantReturnedCount: queryRelevantCount,
      irrelevantReturnedCount: queryIrrelevantCount,
      precisionAt10: queryRelevantCount / CALIBRATION_LIMIT,
      results,
    };
  });

  const standardPrecisionDenominator = CALIBRATION_LIMIT * queries.length;
  return {
    threshold,
    pooledReturnedResultPrecision:
      returnedResultCount > 0 ? relevantReturnedCount / returnedResultCount : null,
    standardPrecisionAt10:
      standardPrecisionDenominator > 0
        ? relevantReturnedCount / standardPrecisionDenominator
        : null,
    recallAt10:
      labeledRelevantPairCount > 0
        ? relevantReturnedCount / labeledRelevantPairCount
        : null,
    irrelevantResultRate:
      returnedResultCount > 0
        ? irrelevantReturnedCount / returnedResultCount
        : null,
    relevantReturnedCount,
    returnedResultCount,
    labeledRelevantPairCount,
    irrelevantReturnedCount,
    standardPrecisionDenominator,
    perQuery,
  };
}

async function verifyCalibrationData(): Promise<void> {
  const database = await pool.query<{ database_name: string }>(
    "SELECT current_database() AS database_name"
  );
  if (database.rows[0]?.database_name !== "ai_chef_marketplace") {
    throw new CalibrationPreflightError(
      "Current database is not ai_chef_marketplace; calibration stopped."
    );
  }

  const table = await pool.query<{ exists: boolean }>(
    "SELECT to_regclass($1) IS NOT NULL AS exists",
    ["public.ai_chef_v2_food_embeddings"]
  );
  if (!table.rows[0]?.exists) {
    throw new CalibrationPreflightError(
      "The V2 food embeddings table is missing; calibration stopped."
    );
  }

  if (config.ollamaEmbeddingModel !== EXPECTED_EMBEDDING_MODEL) {
    throw new CalibrationPreflightError(
      `Configured embedding model must be ${EXPECTED_EMBEDDING_MODEL}; calibration stopped.`
    );
  }

  const foods = await pool.query<FoodIdRow>(FIND_AVAILABLE_FOODS_SQL);
  const catalogDiagnostics = getCatalogMismatchDiagnostics(foods.rows);
  if (
    catalogDiagnostics.expectedFoodCount !==
      catalogDiagnostics.actualFoodCount ||
    catalogDiagnostics.missingFoodIds.length > 0 ||
    catalogDiagnostics.unexpectedFoodIds.length > 0 ||
    catalogDiagnostics.nameMismatchFoodIds.length > 0
  ) {
    throw new CalibrationPreflightError(
      `Catalog mismatch: expected food count ${catalogDiagnostics.expectedFoodCount}; actual food count ${catalogDiagnostics.actualFoodCount}; missing food IDs [${catalogDiagnostics.missingFoodIds.join(", ")}]; unexpected food IDs [${catalogDiagnostics.unexpectedFoodIds.join(", ")}]; food IDs with name mismatches [${catalogDiagnostics.nameMismatchFoodIds.join(", ")}]. Calibration stopped.`
    );
  }

  const embeddings = await pool.query<EmbeddingCheckRow>(
    CHECK_CURRENT_EMBEDDINGS_SQL
  );
  const expectedIds = new Set<string>(EXPECTED_AVAILABLE_FOOD_IDS);
  const validRows = embeddings.rows.filter(
    (row) =>
      expectedIds.has(String(row.id)) &&
      row.model_name === EXPECTED_EMBEDDING_MODEL &&
      row.embedding_format_version === EMBEDDING_FORMAT_VERSION &&
      row.dimensions === 768 &&
      row.snapshot_is_current
  );
  if (validRows.length !== EXPECTED_AVAILABLE_FOOD_IDS.length) {
    const validIds = new Set(validRows.map((row) => String(row.id)));
    const invalidIds = EXPECTED_AVAILABLE_FOOD_IDS.filter(
      (id) => !validIds.has(id)
    );
    throw new CalibrationPreflightError(
      `V2 embeddings are missing or stale for food IDs: ${invalidIds.join(", ")}.`
    );
  }

  const labeledIds = new Set(
    EVALUATION_QUERIES.flatMap((query) => query.expectedFoodIds)
  );
  const missingLabels = [...labeledIds].filter((id) => !expectedIds.has(id));
  if (missingLabels.length > 0) {
    throw new CalibrationPreflightError(
      `Labeled food IDs are absent from the expected catalog: ${missingLabels.join(", ")}.`
    );
  }
}

/** Run read-only V2 threshold calibration; importing this module does not run it. */
export async function runSemanticSearchCalibration(): Promise<void> {
  try {
    await verifyCalibrationData();

    const candidatesByQuery = new Map<string, RankedFoodCandidate[]>();
    for (const item of EVALUATION_QUERIES) {
      const embedding = await generateFoodQueryEmbedding(item.query);
      const result = await pool.query<DistanceRow>(FIND_RANKED_CANDIDATES_SQL, [
        JSON.stringify(embedding),
        EXPECTED_EMBEDDING_MODEL,
        EMBEDDING_FORMAT_VERSION,
        CALIBRATION_LIMIT,
      ]);

      candidatesByQuery.set(
        item.query,
        toRankedFoodCandidates(item.query, result.rows)
      );
    }

    console.log(
      JSON.stringify({
        event: "semantic_calibration_catalog_verified",
        database: "ai_chef_marketplace",
        availableFoodCount: EXPECTED_AVAILABLE_FOOD_IDS.length,
        model: EXPECTED_EMBEDDING_MODEL,
        embeddingFormatVersion: EMBEDDING_FORMAT_VERSION,
        currentConfiguredThreshold: aiChefV2Config.maxCosineDistance,
        queryCount: EVALUATION_QUERIES.length,
        labeledRelevantPairCount: EVALUATION_QUERIES.reduce(
          (count, query) => count + new Set(query.expectedFoodIds).size,
          0
        ),
      })
    );

    for (const threshold of CALIBRATION_THRESHOLDS) {
      console.log(
        JSON.stringify(
          evaluateThresholdMetrics(
            EVALUATION_QUERIES,
            candidatesByQuery,
            threshold
          )
        )
      );
    }
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  void runSemanticSearchCalibration().catch((error: unknown) => {
    console.error(
      JSON.stringify({
        event: "semantic_calibration_failed",
        reason:
          error instanceof CalibrationPreflightError ||
          error instanceof InvalidCalibrationDistanceError
            ? error.message
            : "Calibration stopped because a required check or query failed.",
      })
    );
    process.exitCode = 1;
  });
}
