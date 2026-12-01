import type { QueryResultRow } from "pg";
import { config } from "../../config";
import { pool } from "../../db";
import { logAiChefV2Event } from "../diagnosticLogger";
import { aiChefV2Config } from "../config";
import { generateFoodQueryEmbedding } from "../services/foodEmbeddingService";
import type { FoodSearchRecord } from "../types/foodTypes";

export type { FoodSearchRecord } from "../types/foodTypes";

export class FoodRepositoryError extends Error {
  readonly code = "FOOD_SEARCH_FAILED";
  readonly cause: unknown;

  constructor(cause: unknown) {
    super("Food search could not be completed");
    this.name = "FoodRepositoryError";
    this.cause = cause;
  }
}

const MAX_CANDIDATE_LIMIT = 100;
const MAX_FOOD_NAME_LENGTH = 200;
const FOOD_EMBEDDING_FORMAT_VERSION = "nomic-search-document-v1";
const KEYWORD_STOP_WORDS = new Set([
  "a",
  "and",
  "dishes",
  "food",
  "for",
  "of",
  "the",
  "with",
]);

export interface SemanticFoodCandidate {
  food: FoodSearchRecord;
  cosineDistance: number;
}

interface SemanticFoodCandidateRow extends FoodSearchRecord, QueryResultRow {
  cosine_distance: number;
}

function validateFoodSearchInput(foodName: string, limit: number): string {
  if (
    typeof foodName !== "string" ||
    !foodName.trim() ||
    foodName.trim().length > MAX_FOOD_NAME_LENGTH
  ) {
    throw new TypeError(
      `foodName must contain 1 to ${MAX_FOOD_NAME_LENGTH} characters`
    );
  }

  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_CANDIDATE_LIMIT
  ) {
    throw new RangeError(
      `limit must be an integer between 1 and ${MAX_CANDIDATE_LIMIT}`
    );
  }

  return foodName.trim();
}

export async function searchFoodsByName(
  foodName: string,
  limit = aiChefV2Config.candidateLimit,
  alternateTerms: readonly string[] = []
): Promise<FoodSearchRecord[]> {
  if (
    typeof foodName !== "string" ||
    !foodName.trim() ||
    foodName.trim().length > MAX_FOOD_NAME_LENGTH
  ) {
    throw new TypeError(
      `foodName must contain 1 to ${MAX_FOOD_NAME_LENGTH} characters`
    );
  }

  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_CANDIDATE_LIMIT
  ) {
    throw new RangeError(
      `limit must be an integer between 1 and ${MAX_CANDIDATE_LIMIT}`
    );
  }

  const keywords = [
    ...new Set(
      [foodName, ...alternateTerms]
        .flatMap(
          (value) =>
            value
              .normalize("NFKC")
              .toLocaleLowerCase("en-US")
              .match(/[\p{L}\p{N}]+/gu) ?? []
        )
        .filter(
          (keyword) => keyword.length > 0 && !KEYWORD_STOP_WORDS.has(keyword)
        )
    ),
  ];

  if (keywords.length === 0) return [];

  try {
    const startedAt = Date.now();
    const result = await pool.query<FoodSearchRecord & QueryResultRow>(
      `SELECT
         foods.id,
         foods.chef_id,
         chefs.name AS chef_name,
         foods.name,
         foods.description,
         foods.price,
         foods.image_key,
         foods.ingredients,
         foods.is_available
       FROM public.foods AS foods
       JOIN public.chefs AS chefs ON chefs.id = foods.chef_id
       WHERE foods.is_available = TRUE
         AND EXISTS (
           SELECT 1
           FROM unnest($1::text[]) AS search_terms(keyword)
           WHERE strpos(
             lower(concat_ws(' ', foods.name, foods.description, array_to_string(foods.ingredients, ' '))),
             search_terms.keyword
           ) > 0
         )
       ORDER BY foods.name, foods.id
       LIMIT $2`,
      [keywords, limit]
    );

    logAiChefV2Event("food_repository_search_completed", {
      tool: "searchFoods",
      success: true,
      durationMs: Date.now() - startedAt,
      resultCount: result.rows.length,
    });
    return result.rows;
  } catch (error) {
    logAiChefV2Event("food_repository_search_failed", {
      tool: "searchFoods",
      success: false,
      errorName: error instanceof Error ? error.name : "UnknownError",
      errorCode: "FOOD_SEARCH_FAILED",
    });
    throw new FoodRepositoryError(error);
  }
}

/** Search current, available marketplace foods using V2 query embeddings. */
export async function searchFoodsBySemanticEmbedding(
  foodName: string,
  limit = aiChefV2Config.candidateLimit
): Promise<SemanticFoodCandidate[]> {
  const normalizedFoodName = validateFoodSearchInput(foodName, limit);
  const startedAt = Date.now();

  try {
    const queryEmbedding = await generateFoodQueryEmbedding(normalizedFoodName);
    const result = await pool.query<SemanticFoodCandidateRow>(
      `SELECT
         foods.id,
         foods.chef_id,
         chefs.name AS chef_name,
         foods.name,
         foods.description,
         foods.price,
         foods.image_key,
         foods.ingredients,
         foods.is_available,
         (v2_embeddings.embedding <=> $1::vector)::float8 AS cosine_distance
       FROM public.ai_chef_v2_food_embeddings AS v2_embeddings
       JOIN public.foods AS foods ON foods.id = v2_embeddings.food_id
       JOIN public.chefs AS chefs ON chefs.id = foods.chef_id
       WHERE foods.is_available = TRUE
         AND v2_embeddings.model_name = $2
         AND v2_embeddings.embedding_format_version = $3
         AND v2_embeddings.source_name IS NOT DISTINCT FROM foods.name
         AND v2_embeddings.source_description IS NOT DISTINCT FROM foods.description
         AND v2_embeddings.source_ingredients IS NOT DISTINCT FROM foods.ingredients
       ORDER BY v2_embeddings.embedding <=> $1::vector ASC, foods.id ASC
       LIMIT $4`,
      [
        JSON.stringify(queryEmbedding),
        config.ollamaEmbeddingModel,
        FOOD_EMBEDDING_FORMAT_VERSION,
        limit,
      ]
    );

    const candidates = result.rows.map((row): SemanticFoodCandidate => {
      const cosineDistance = row.cosine_distance;
      if (
        typeof cosineDistance !== "number" ||
        !Number.isFinite(cosineDistance) ||
        cosineDistance < 0 ||
        cosineDistance > 2
      ) {
        throw new TypeError("Semantic retrieval returned an invalid distance.");
      }

      const { cosine_distance: _distance, ...food } = row;
      return { food, cosineDistance };
    });

    logAiChefV2Event("food_repository_semantic_search_completed", {
      tool: "searchFoods",
      success: true,
      durationMs: Date.now() - startedAt,
      resultCount: candidates.length,
    });
    return candidates;
  } catch (error) {
    logAiChefV2Event("food_repository_semantic_search_failed", {
      tool: "searchFoods",
      success: false,
      durationMs: Date.now() - startedAt,
      errorName: error instanceof Error ? error.name : "UnknownError",
      errorCode: "FOOD_SEARCH_FAILED",
    });
    throw new FoodRepositoryError(error);
  }
}
