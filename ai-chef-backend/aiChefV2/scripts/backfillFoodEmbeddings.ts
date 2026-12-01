import type { QueryResultRow } from "pg";
import { config } from "../../config";
import { pool } from "../../db";
import { generateFoodDocumentEmbedding } from "../services/foodEmbeddingService";
import type { FoodEmbeddingDocumentInput } from "../services/foodEmbeddingService";

export const FOOD_EMBEDDING_FORMAT_VERSION = "nomic-search-document-v1";

type FoodId = number | string;

interface FoodRow extends QueryResultRow {
  id: FoodId;
  name: string;
  description: string | null;
  ingredients: string[] | null;
}

export interface FoodEmbeddingBackfillSummary {
  mode: "dry-run" | "apply";
  candidateFoodIds: string[];
  processedCount: number;
  failedFoodIds: string[];
}

const FIND_STALE_FOODS_SQL = `
  SELECT
    foods.id,
    foods.name,
    foods.description,
    foods.ingredients
  FROM public.foods AS foods
  LEFT JOIN public.ai_chef_v2_food_embeddings AS v2_embeddings
    ON v2_embeddings.food_id = foods.id
  WHERE v2_embeddings.food_id IS NULL
     OR v2_embeddings.model_name IS DISTINCT FROM $1
     OR v2_embeddings.embedding_format_version IS DISTINCT FROM $2
     OR v2_embeddings.source_name IS DISTINCT FROM foods.name
     OR v2_embeddings.source_description IS DISTINCT FROM foods.description
     OR v2_embeddings.source_ingredients IS DISTINCT FROM foods.ingredients
  ORDER BY foods.id`;

const UPSERT_V2_EMBEDDING_SQL = `
  INSERT INTO public.ai_chef_v2_food_embeddings (
    food_id,
    embedding,
    model_name,
    embedding_format_version,
    source_name,
    source_description,
    source_ingredients,
    updated_at
  )
  VALUES ($1, $2::vector, $3, $4, $5, $6, $7, now())
  ON CONFLICT (food_id) DO UPDATE SET
    embedding = EXCLUDED.embedding,
    model_name = EXCLUDED.model_name,
    embedding_format_version = EXCLUDED.embedding_format_version,
    source_name = EXCLUDED.source_name,
    source_description = EXCLUDED.source_description,
    source_ingredients = EXCLUDED.source_ingredients,
    updated_at = now()`;

function parseApplyMode(args: string[]): boolean {
  if (args.length === 0) return false;
  if (args.length === 1 && args[0] === "--apply") return true;
  throw new Error("Unsupported command-line arguments. Use only --apply.");
}

function toDocumentInput(food: FoodRow): FoodEmbeddingDocumentInput {
  return {
    name: food.name,
    description: food.description,
    ingredients: food.ingredients,
  };
}

function logEvent(event: string, fields: Record<string, unknown>): void {
  console.info(
    JSON.stringify({
      component: "ai-chef-v2",
      event,
      ...fields,
    })
  );
}

/** Find foods needing embeddings and optionally reconcile them in sequence. */
export async function runFoodEmbeddingBackfill(
  args: string[] = process.argv.slice(2)
): Promise<FoodEmbeddingBackfillSummary> {
  try {
    const apply = parseApplyMode(args);
    const candidates = await pool.query<FoodRow>(FIND_STALE_FOODS_SQL, [
      config.ollamaEmbeddingModel,
      FOOD_EMBEDDING_FORMAT_VERSION,
    ]);
    const candidateFoodIds = candidates.rows.map((food) => String(food.id));

    if (!apply) {
      logEvent("food_embedding_backfill_dry_run", {
        candidateCount: candidates.rows.length,
        candidateFoodIds,
      });
      return {
        mode: "dry-run",
        candidateFoodIds,
        processedCount: 0,
        failedFoodIds: [],
      };
    }

    const failedFoodIds: string[] = [];
    let processedCount = 0;

    for (const food of candidates.rows) {
      const foodId = String(food.id);
      try {
        const embedding = await generateFoodDocumentEmbedding(
          toDocumentInput(food)
        );

        await pool.query(UPSERT_V2_EMBEDDING_SQL, [
          food.id,
          JSON.stringify(embedding),
          config.ollamaEmbeddingModel,
          FOOD_EMBEDDING_FORMAT_VERSION,
          food.name,
          food.description,
          food.ingredients,
        ]);
        processedCount += 1;
      } catch {
        failedFoodIds.push(foodId);
        logEvent("food_embedding_backfill_item_failed", { foodId });
      }
    }

    if (failedFoodIds.length > 0) {
      process.exitCode = 1;
    }

    logEvent("food_embedding_backfill_completed", {
      candidateCount: candidates.rows.length,
      processedCount,
      failedFoodIds,
    });

    return {
      mode: "apply",
      candidateFoodIds,
      processedCount,
      failedFoodIds,
    };
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  void runFoodEmbeddingBackfill().catch(() => {
    console.error(
      JSON.stringify({
        component: "ai-chef-v2",
        event: "food_embedding_backfill_failed",
      })
    );
    process.exitCode = 1;
  });
}
