import { aiChefV2Config } from "../config";
import { logAiChefV2Event } from "../diagnosticLogger";
import type { SemanticFoodCandidate } from "../repositories/foodRepository";
import {
  FoodRepositoryError,
  searchFoodsByName,
  searchFoodsBySemanticEmbedding,
} from "../repositories/foodRepository";
import type { FoodSearchRecord } from "../types/foodTypes";
import {
  ToolArguments,
  ToolDefinition,
  ToolExecutionResult,
} from "../types/toolTypes";

const DEFAULT_LIMIT = 10;
const MAX_FOOD_NAME_LENGTH = 200;
const MIN_ACCEPTED_SCORE = 45;
const MAX_COSINE_DISTANCE = 2;
const SEMANTIC_DISTANCE_SCALE = 0.5;
const TOKEN_STOP_WORDS = new Set([
  "a",
  "and",
  "available",
  "best",
  "dish",
  "dishes",
  "food",
  "foods",
  "for",
  "find",
  "from",
  "i",
  "me",
  "of",
  "please",
  "recommend",
  "search",
  "show",
  "the",
  "to",
  "want",
  "with",
  "looking",
]);
const ANIMAL_PROTEIN_TERMS = [
  "beef",
  "chicken",
  "fish",
  "ham",
  "lamb",
  "meat",
  "mutton",
  "pork",
  "prawn",
  "prawns",
  "seafood",
  "turkey",
];

type EvidenceField = "name" | "description" | "ingredients";
type VegetarianEvidenceState =
  | "explicit_text"
  | "text_supported_unverified"
  | "insufficient"
  | "conflicting";

interface ConceptAlternative {
  term: string;
  alias: boolean;
}

interface QueryConcept {
  key: string;
  alternatives: ConceptAlternative[];
  required: boolean;
  kind: "standard" | "seafood" | "vegetarian";
}

interface ConceptEvidence {
  strength: number;
  field?: EvidenceField;
  matchedTerm?: string;
}

export interface HybridFoodCandidate {
  food: FoodSearchRecord;
  cosineDistance?: number;
}

export interface HybridFoodCandidateScore {
  food: FoodSearchRecord;
  exactNormalizedName: 0 | 1;
  conceptCoverage: number;
  semanticScore: number;
  corroborationBonus: 0 | 1;
  score: number;
  accepted: boolean;
  rejectionReason?: "constraint_conflict" | "missing_concept" | "low_score";
  vegetarianEvidence?: VegetarianEvidenceState;
  cosineDistance?: number;
}

export const searchFoodsTool: ToolDefinition = {
  type: "function",
  function: {
    name: "searchFoods",
    description:
      "Search available marketplace foods by name. Use this before answering food searches.",
    parameters: {
      type: "object",
      properties: {
        foodName: {
          type: "string",
          description: "A non-empty food name to search for.",
          minLength: 1,
          maxLength: MAX_FOOD_NAME_LENGTH,
        },
      },
      required: ["foodName"],
    },
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFoodSearchRecord(value: unknown): value is FoodSearchRecord {
  return (
    isRecord(value) &&
    (typeof value.id === "number" || typeof value.id === "string") &&
    typeof value.chef_id === "string" &&
    typeof value.chef_name === "string" &&
    typeof value.name === "string" &&
    typeof value.description === "string" &&
    (typeof value.price === "number" || typeof value.price === "string") &&
    typeof value.image_key === "string" &&
    Array.isArray(value.ingredients) &&
    value.ingredients.every((ingredient) => typeof ingredient === "string") &&
    typeof value.is_available === "boolean"
  );
}

function validateToolArguments(
  input: unknown
): { arguments: ToolArguments } | { error: string } {
  if (!isRecord(input)) {
    return { error: "Tool arguments must be an object." };
  }

  const unexpectedArguments = Object.keys(input).filter(
    (key) => key !== "foodName" && key !== "limit"
  );
  if (unexpectedArguments.length > 0) {
    return { error: "Tool arguments contain unsupported fields." };
  }

  const { foodName, limit } = input;
  if (
    typeof foodName !== "string" ||
    !foodName.trim() ||
    foodName.trim().length > MAX_FOOD_NAME_LENGTH
  ) {
    return {
      error: "foodName must be a non-empty string of at most 200 characters.",
    };
  }

  if (
    limit !== undefined &&
    (!Number.isSafeInteger(limit) ||
      (limit as number) < 1 ||
      (limit as number) > 10)
  ) {
    return { error: "limit must be an integer between 1 and 10." };
  }

  return {
    arguments: {
      foodName: foodName.trim(),
      limit: limit === undefined ? DEFAULT_LIMIT : limit,
    },
  };
}

function normalizeText(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function tokenize(value: string): string[] {
  return normalizeText(value)
    .split(" ")
    .filter((token) => token.length > 0);
}

function addConcept(
  concepts: Map<string, QueryConcept>,
  key: string,
  surface: string,
  alternatives: readonly string[] = [],
  kind: QueryConcept["kind"] = "standard"
): void {
  const concept = concepts.get(key) ?? {
    key,
    alternatives: [],
    required: true,
    kind,
  };
  const values: ConceptAlternative[] = [
    { term: surface, alias: false },
    ...alternatives.map((term) => ({ term, alias: true })),
  ];
  for (const value of values) {
    const normalizedTerm = normalizeText(value.term);
    if (
      normalizedTerm &&
      !concept.alternatives.some((existing) => existing.term === normalizedTerm)
    ) {
      concept.alternatives.push({ term: normalizedTerm, alias: value.alias });
    }
  }
  concepts.set(key, concept);
}

export function extractFoodSearchConcepts(foodName: string): QueryConcept[] {
  const words = tokenize(foodName);
  const concepts = new Map<string, QueryConcept>();

  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    const nextWord = words[index + 1];
    if (TOKEN_STOP_WORDS.has(word)) continue;

    if (word === "slow" && nextWord === "cooked") {
      addConcept(
        concepts,
        "slow_cooking",
        "slow cooked",
        ["slow cooking", "dum", "dum cooked", "dum cooking method"]
      );
      index += 1;
      continue;
    }
    if (word === "dum" && nextWord === "cooking") {
      addConcept(
        concepts,
        "slow_cooking",
        "dum cooking method",
        ["slow cooked", "slow cooking", "dum cooked", "dum"]
      );
      if (words[index + 2] === "method") index += 2;
      else index += 1;
      continue;
    }
    if (word === "seafood") {
      addConcept(
        concepts,
        "seafood",
        "seafood",
        ["fish", "prawn", "prawns"],
        "seafood"
      );
      continue;
    }
    if (word === "vegetarian") {
      addConcept(
        concepts,
        "vegetarian",
        "vegetarian",
        ["vegetable", "vegetables"],
        "vegetarian"
      );
      continue;
    }
    if (word === "aromatic" || word === "fragrant") {
      addConcept(
        concepts,
        "aromatic",
        word,
        [word === "aromatic" ? "fragrant" : "aromatic"]
      );
      continue;
    }

    const singular = word.endsWith("ies")
      ? `${word.slice(0, -3)}y`
      : word.endsWith("s") && word.length > 3
        ? word.slice(0, -1)
        : word;
    if (singular === "biriyani") {
      addConcept(concepts, "biryani", word, ["biryani"]);
    } else if (singular === "ramen") {
      addConcept(concepts, "noodles", word, ["noodle", "noodles"]);
    } else if (singular === "noodle") {
      addConcept(concepts, "noodles", word, ["noodle", "noodles"]);
    } else if (singular === "rice") {
      addConcept(concepts, "rice", word, ["basmati rice", "rice flour"]);
    } else {
      addConcept(
        concepts,
        singular,
        word,
        singular === word ? [] : [singular]
      );
    }
  }

  return [...concepts.values()];
}

function termMatches(text: string, term: string): boolean {
  const normalizedText = ` ${normalizeText(text)} `;
  return normalizedText.includes(` ${normalizeText(term)} `);
}

function getVegetarianEvidence(
  food: FoodSearchRecord
): VegetarianEvidenceState {
  const nameAndDescription = `${food.name} ${food.description}`;
  const allText = `${nameAndDescription} ${food.ingredients.join(" ")}`;
  const containsAnimalProtein = ANIMAL_PROTEIN_TERMS.some((term) =>
    termMatches(allText, term)
  );
  if (containsAnimalProtein) return "conflicting";
  if (termMatches(nameAndDescription, "vegetarian")) return "explicit_text";

  const hasVegetableDishText =
    termMatches(food.description, "vegetable") ||
    termMatches(food.description, "vegetables") ||
    termMatches(food.description, "plant based");
  if (hasVegetableDishText && food.ingredients.length > 0) {
    return "text_supported_unverified";
  }

  return "insufficient";
}

function fieldText(food: FoodSearchRecord, field: EvidenceField): string {
  if (field === "name") return food.name;
  if (field === "description") return food.description;
  return food.ingredients.join(" ");
}

function fieldStrength(field: EvidenceField): number {
  if (field === "name") return 1;
  if (field === "ingredients") return 0.8;
  return 0.7;
}

function evidenceForConcept(
  food: FoodSearchRecord,
  concept: QueryConcept
): ConceptEvidence {
  if (concept.kind === "vegetarian") {
    const state = getVegetarianEvidence(food);
    if (state === "explicit_text") {
      return { strength: 0.7, field: "description", matchedTerm: "vegetarian" };
    }
    if (state === "text_supported_unverified") {
      return {
        strength: 0.45,
        field: "description",
        matchedTerm: "vegetable-based text",
      };
    }
    return { strength: 0 };
  }

  let best: ConceptEvidence = { strength: 0 };
  const fields: readonly EvidenceField[] = ["name", "ingredients", "description"];
  for (const field of fields) {
    const text = fieldText(food, field);
    for (const alternative of concept.alternatives) {
      if (!termMatches(text, alternative.term)) continue;
      const strength =
        fieldStrength(field) * (alternative.alias ? 0.9 : 1);
      if (
        strength > best.strength ||
        (strength === best.strength && field === "name")
      ) {
        best = { strength, field, matchedTerm: alternative.term };
      }
    }
  }
  return best;
}

function hasConstraintConflict(
  food: FoodSearchRecord,
  concepts: readonly QueryConcept[]
): boolean {
  const requestedVegetarian = concepts.some(
    (concept) => concept.kind === "vegetarian"
  );
  if (requestedVegetarian && getVegetarianEvidence(food) === "conflicting") {
    return true;
  }

  const requestedProteins = concepts
    .filter((concept) => ["chicken", "beef", "fish", "prawn"].includes(concept.key))
    .map((concept) => concept.key);
  if (requestedProteins.length === 0) return false;

  const text = `${food.name} ${food.description} ${food.ingredients.join(" ")}`;
  const identifiedProteins = ANIMAL_PROTEIN_TERMS.filter((term) =>
    termMatches(text, term)
  );
  return (
    identifiedProteins.length > 0 &&
    !requestedProteins.some((requested) =>
      identifiedProteins.some((identified) => {
        if (requested === "prawn") return identified === "prawn" || identified === "prawns";
        return identified === requested;
      })
    )
  );
}

function isValidSemanticDistance(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_COSINE_DISTANCE
  );
}

export function scoreHybridFoodCandidate(
  foodName: string,
  food: FoodSearchRecord,
  cosineDistance?: number
): HybridFoodCandidateScore {
  if (
    cosineDistance !== undefined &&
    !isValidSemanticDistance(cosineDistance)
  ) {
    throw new TypeError("Semantic retrieval returned an invalid distance.");
  }

  const concepts = extractFoodSearchConcepts(foodName);
  const exactNormalizedName: 0 | 1 =
    normalizeText(foodName) === normalizeText(food.name) ? 1 : 0;
  const evidence = concepts.map((concept) => ({
    concept,
    match: evidenceForConcept(food, concept),
  }));
  const conceptCoverage =
    evidence.length === 0
      ? 0
      : evidence.reduce((total, item) => total + item.match.strength, 0) /
        evidence.length;
  const matchedEvidence = evidence.filter((item) => item.match.field);
  const corroborationBonus: 0 | 1 = matchedEvidence.some((left, index) =>
    matchedEvidence
      .slice(index + 1)
      .some((right) => left.match.field !== right.match.field)
  )
    ? 1
    : 0;
  const semanticScore =
    cosineDistance === undefined
      ? 0
      : Math.max(0, 1 - cosineDistance / SEMANTIC_DISTANCE_SCALE);
  const score =
    100 * exactNormalizedName +
    60 * conceptCoverage +
    20 * semanticScore +
    10 * corroborationBonus;
  const missingRequiredConcept = evidence.some(
    (item) => item.concept.required && item.match.strength === 0
  );
  const conflict = hasConstraintConflict(food, concepts);
  const accepted =
    !conflict &&
    !missingRequiredConcept &&
    score >= MIN_ACCEPTED_SCORE &&
    matchedEvidence.length > 0;
    console.log("\n========== AI CHEF V2: CANDIDATE DEBUG ==========");

console.log("Food:", food.id, food.name);
console.log("User query:", foodName);

console.log(
  "Concept matching:",
  evidence.map((item) => ({
    concept: item.concept.key,
    matched: item.match.strength > 0,
    strength: item.match.strength,
    matchedField: item.match.field ?? "NOT FOUND",
    matchedTerm: item.match.matchedTerm ?? "NONE",
  }))
);

console.log("Concept coverage:", conceptCoverage);
console.log("Semantic score:", semanticScore);
console.log("Corroboration bonus:", corroborationBonus);
console.log("Final score:", score);
console.log("Minimum required score:", MIN_ACCEPTED_SCORE);
console.log("Constraint conflict:", conflict);
console.log("Missing required concept:", missingRequiredConcept);
console.log("ACCEPTED:", accepted);

console.log("=================================================\n");
  const vegetarianConcept = concepts.find(
    (concept) => concept.kind === "vegetarian"
  );

  return {
    food,
    exactNormalizedName,
    conceptCoverage,
    semanticScore,
    corroborationBonus,
    score,
    accepted,
    ...(!accepted
      ? {
          rejectionReason: conflict
            ? "constraint_conflict"
            : missingRequiredConcept
              ? "missing_concept"
              : "low_score",
        }
      : {}),
    ...(vegetarianConcept
      ? { vegetarianEvidence: getVegetarianEvidence(food) }
      : {}),
    ...(cosineDistance === undefined ? {} : { cosineDistance }),
  };
}

export function rankHybridFoodCandidates(
  foodName: string,
  candidates: readonly HybridFoodCandidate[]
): HybridFoodCandidateScore[] {
  const byId = new Map<string, HybridFoodCandidate>();
  for (const candidate of candidates) {
    const id = String(candidate.food.id);
    const existing = byId.get(id);
    if (!existing) {
      byId.set(id, candidate);
      continue;
    }

    byId.set(id, {
      food: existing.food,
      ...(existing.cosineDistance !== undefined
        ? { cosineDistance: existing.cosineDistance }
        : candidate.cosineDistance === undefined
          ? {}
          : { cosineDistance: candidate.cosineDistance }),
    });
  }

  return [...byId.values()]
    .map((candidate) =>
      scoreHybridFoodCandidate(
        foodName,
        candidate.food,
        candidate.cosineDistance
      )
    )
    .filter((candidate) => candidate.accepted)
    .sort(
      (left, right) =>
        right.score - left.score ||
        right.exactNormalizedName - left.exactNormalizedName ||
        right.conceptCoverage - left.conceptCoverage ||
        (left.cosineDistance ?? Number.POSITIVE_INFINITY) -
          (right.cosineDistance ?? Number.POSITIVE_INFINITY) ||
        String(left.food.id).localeCompare(String(right.food.id), undefined, {
          numeric: true,
        })
    );
}

function keywordAlternatives(concepts: readonly QueryConcept[]): string[] {
  return concepts.flatMap((concept) =>
    concept.alternatives.map((alternative) => alternative.term)
  );
}

function failure(
  error: string
): ToolExecutionResult<FoodSearchRecord[]> {
  return {
    toolName: searchFoodsTool.function.name,
    success: false,
    content: error,
    error,
    retrievalStatus: "unavailable",
  };
}

function toCandidate(
  food: FoodSearchRecord,
  cosineDistance?: number
): HybridFoodCandidate {
  return {
    food,
    ...(cosineDistance === undefined ? {} : { cosineDistance }),
  };
}

function vegetarianContextNotes(
  foodName: string,
  foods: readonly FoodSearchRecord[]
): Array<{ foodId: string; status: "explicit_text" | "text_supported_unverified" }> {
  if (!extractFoodSearchConcepts(foodName).some((concept) => concept.kind === "vegetarian")) {
    return [];
  }
  return foods.flatMap((food) => {
    const status = getVegetarianEvidence(food);
    return status === "explicit_text" || status === "text_supported_unverified"
      ? [{ foodId: String(food.id), status }]
      : [];
  });
}

function toolContextContent(
  foods: FoodSearchRecord[],
  retrievalStatus: "complete" | "partial",
  dietaryEvidence: ReturnType<typeof vegetarianContextNotes>
): string {
  if (retrievalStatus === "complete" && dietaryEvidence.length === 0) {
    return JSON.stringify({ foods });
  }
  return JSON.stringify({
    foods,
    ...(retrievalStatus === "partial" ? { retrievalStatus } : {}),
    ...(dietaryEvidence.length > 0 ? { dietaryEvidence } : {}),
  });
}

function isFoodRecordList(value: unknown): value is FoodSearchRecord[] {
  return Array.isArray(value) && value.every(isFoodSearchRecord);
}

function isSemanticCandidateList(
  value: unknown
): value is SemanticFoodCandidate[] {
  return (
    Array.isArray(value) &&
    value.every(
      (candidate) =>
        isRecord(candidate) &&
        isFoodSearchRecord(candidate.food) &&
        isValidSemanticDistance(candidate.cosineDistance)
    )
  );
}

export async function executeSearchFoodsTool(
  input: unknown
): Promise<ToolExecutionResult<FoodSearchRecord[]>> {
  const validated = validateToolArguments(input);
  logAiChefV2Event("tool_arguments_validation", {
    tool: searchFoodsTool.function.name,
    success: !("error" in validated),
    ...("error" in validated ? { validationError: validated.error } : {}),
  });
  if ("error" in validated) return failure(validated.error);

  const foodName = validated.arguments.foodName as string;
  const resultLimit = validated.arguments.limit as number;
  const concepts = extractFoodSearchConcepts(foodName);
  const candidateLimit = aiChefV2Config.candidateLimit;
  const startedAt = Date.now();
  logAiChefV2Event("food_search_tool_started", {
    tool: searchFoodsTool.function.name,
  });

  const [semanticResult, lexicalResult] = await Promise.allSettled([
    searchFoodsBySemanticEmbedding(foodName, candidateLimit),
    searchFoodsByName(
      foodName,
      candidateLimit,
      keywordAlternatives(concepts)
    ),
  ]);

  const semanticSucceeded =
    semanticResult.status === "fulfilled" &&
    isSemanticCandidateList(semanticResult.value);
  const lexicalSucceeded =
    lexicalResult.status === "fulfilled" &&
    isFoodRecordList(lexicalResult.value);

  if (!semanticSucceeded) {
    logAiChefV2Event("semantic_retrieval_unavailable", {
      tool: searchFoodsTool.function.name,
      errorCode: "FOOD_SEARCH_FAILED",
    });
  }
  if (!lexicalSucceeded) {
    logAiChefV2Event("keyword_retrieval_unavailable", {
      tool: searchFoodsTool.function.name,
      errorCode: "FOOD_SEARCH_FAILED",
    });
  }

  if (!semanticSucceeded && !lexicalSucceeded) {
    const errors = [
      ...(semanticResult.status === "rejected" ? [semanticResult.reason] : []),
      ...(lexicalResult.status === "rejected" ? [lexicalResult.reason] : []),
    ];
    const safeError = errors.some((error) => error instanceof FoodRepositoryError)
      ? "Food search is temporarily unavailable."
      : "Food search could not be completed.";
    logAiChefV2Event("food_search_tool_completed", {
      tool: searchFoodsTool.function.name,
      success: false,
      durationMs: Date.now() - startedAt,
      resultCount: 0,
      retrievalStatus: "unavailable",
    });
    return failure(safeError);
  }

  const retrievalStatus =
    semanticSucceeded && lexicalSucceeded ? "complete" : "partial";
  const candidates: HybridFoodCandidate[] = [];
  if (semanticSucceeded) {
    for (const candidate of semanticResult.value) {
      candidates.push(toCandidate(candidate.food, candidate.cosineDistance));
    }
  }
  if (lexicalSucceeded) {
    for (const food of lexicalResult.value) {
      candidates.push(toCandidate(food));
    }
  }

  const ranked = rankHybridFoodCandidates(foodName, candidates);
  const foods = ranked.slice(0, resultLimit).map((candidate) => candidate.food);
  const dietaryEvidence = vegetarianContextNotes(foodName, foods);
  logAiChefV2Event("food_search_tool_completed", {
    tool: searchFoodsTool.function.name,
    success: true,
    durationMs: Date.now() - startedAt,
    resultCount: foods.length,
    retrievalStatus,
  });

  return {
    toolName: searchFoodsTool.function.name,
    success: true,
    content: toolContextContent(foods, retrievalStatus, dietaryEvidence),
    structuredData: foods,
    retrievalStatus,
  };
}
