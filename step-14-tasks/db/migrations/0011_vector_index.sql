-- An approximate nearest-neighbour index for search by meaning. Exact scan
-- (no index) always returns the true nearest passages but reads every vector;
-- HNSW finds almost-nearest ones quickly at a cost in storage and recall.
-- vector_cosine_ops matches pgvector's <=> cosine distance used by the query.
-- Only added after EXPLAIN showed a sequential scan + sort; at a few hundred
-- passages it would not be faster.
CREATE INDEX policy_passages_embedding_hnsw
    ON policy_passages USING hnsw (embedding vector_cosine_ops);

-- policy_passages inherits row-level security; an index can't leak rows across
-- companies because Postgres applies it inside the same policy-checked scan.

-- find_products searches products.description_embedding; a second HNSW index
-- on that column would serve it, and is added when the catalog grows past a
-- few hundred products per company. Keep this migration to one index per
-- question set: EXPLAIN says whether it is used.
