const DEFAULT_MAX_COSINE_DISTANCE = 0.2;
const MIN_COSINE_DISTANCE = 0;
const MAX_COSINE_DISTANCE = 2;
const DEFAULT_CANDIDATE_LIMIT = 50;
const MIN_CANDIDATE_LIMIT = 1;
const MAX_CANDIDATE_LIMIT = 100;

function readMaxCosineDistance(): number {
  const configuredValue = process.env.AI_CHEF_V2_MAX_COSINE_DISTANCE;
  if (configuredValue === undefined) return DEFAULT_MAX_COSINE_DISTANCE;

  const value = Number(configuredValue);
  if (
    configuredValue.trim() === "" ||
    !Number.isFinite(value) ||
    value < MIN_COSINE_DISTANCE ||
    value > MAX_COSINE_DISTANCE
  ) {
    throw new Error(
      "AI_CHEF_V2_MAX_COSINE_DISTANCE must be a finite number from 0 to 2."
    );
  }

  return value;
}

function readCandidateLimit(): number {
  const configuredValue = process.env.AI_CHEF_V2_CANDIDATE_LIMIT;
  if (configuredValue === undefined) return DEFAULT_CANDIDATE_LIMIT;

  const value = Number(configuredValue);
  if (
    configuredValue.trim() === "" ||
    !Number.isSafeInteger(value) ||
    value < MIN_CANDIDATE_LIMIT ||
    value > MAX_CANDIDATE_LIMIT
  ) {
    throw new Error(
      `AI_CHEF_V2_CANDIDATE_LIMIT must be an integer from ${MIN_CANDIDATE_LIMIT} to ${MAX_CANDIDATE_LIMIT}.`
    );
  }

  return value;
}

export const aiChefV2Config = {
  maxCosineDistance: readMaxCosineDistance(),
  candidateLimit: readCandidateLimit(),
};
