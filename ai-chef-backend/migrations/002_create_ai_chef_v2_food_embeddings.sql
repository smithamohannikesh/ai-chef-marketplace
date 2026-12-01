BEGIN;

CREATE TABLE public.ai_chef_v2_food_embeddings (
  food_id bigint PRIMARY KEY
    REFERENCES public.foods(id) ON DELETE CASCADE,
  embedding vector(768) NOT NULL,
  model_name text NOT NULL,
  embedding_format_version text NOT NULL,
  source_name varchar,
  source_description text,
  source_ingredients text[],
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMIT;
