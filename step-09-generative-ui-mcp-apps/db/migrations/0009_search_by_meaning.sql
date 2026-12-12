-- Search by meaning (step 8). pgvector adds the vector type and the distance
-- operators to the same Postgres that holds the business rows, so passages and
-- embeddings sit under the same row-level security as everything else. A
-- passage is the unit a search returns and an answer cites: one numbered rule,
-- with its document and line.

CREATE EXTENSION IF NOT EXISTS vector;

-- The fingerprint helper below. convert_to is only STABLE to the planner,
-- though for the fixed UTF8 encoding it always gives the same bytes, so it is
-- wrapped in an IMMUTABLE function (the pattern the book uses: hashing
-- content::bytea instead would read a backslash in the text as an escape).
CREATE FUNCTION app_utf8_sha256(value text) RETURNS bytea
LANGUAGE sql IMMUTABLE STRICT
AS $$ SELECT sha256(convert_to(value, 'UTF8')) $$;

-- Step 6 revoked EXECUTE on functions from the connector, so grant this one:
-- the generated column runs as whoever inserts the passage.
GRANT EXECUTE ON FUNCTION app_utf8_sha256(text) TO sales_connector;

-- One row per policy document a company has loaded. version lets a reload
-- replace the previous copy; that document's passages cascade with it.
CREATE TABLE policy_documents (
    org_id text NOT NULL,
    document_id text NOT NULL,
    title text NOT NULL,
    file text NOT NULL,
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id,document_id),
    CHECK (trim(org_id) <> ''),
    CHECK (trim(document_id) <> ''),
    CHECK (trim(title) <> '')
);

-- One row per passage. The company and the vector share the row on purpose:
-- when an HNSW index is used, the company filter is applied only after the
-- index has picked its candidates, so a separate embeddings table can come
-- back with too few rows for one company (book lesson 19.13). embedded_sha256
-- is the fingerprint of the text the vector was made from, so a rule whose
-- text changed cannot keep a stale embedding.
CREATE TABLE policy_passages (
    org_id text NOT NULL,
    document_id text NOT NULL,
    line integer NOT NULL CHECK (line >= 1),
    content text NOT NULL,
    embedding vector(1024) NOT NULL,
    embedding_model text NOT NULL,
    content_sha256 bytea GENERATED ALWAYS AS (app_utf8_sha256(content)) STORED,
    embedded_sha256 bytea NOT NULL,
    PRIMARY KEY (org_id,document_id,line),
    FOREIGN KEY (org_id,document_id)
        REFERENCES policy_documents(org_id,document_id) ON DELETE CASCADE,
    CHECK (trim(org_id) <> ''),
    CHECK (trim(content) <> ''),
    CHECK (embedded_sha256 = content_sha256)
);

-- Products gain a plain sentence to search by meaning, and a place for its
-- vector. The vector is separate from the text because it comes from a model
-- and must be made again when the text (or the model) changes.
ALTER TABLE products
    ADD COLUMN description text,
    ADD COLUMN description_embedding vector(1024);

UPDATE products
   SET description = CASE product_name
       WHEN 'Coffee'  THEN 'Roasted coffee beans for brewing hot drinks.'
       WHEN 'Tea'     THEN 'Loose tea leaves for hot or iced tea.'
       WHEN 'Cookies' THEN 'Sweet baked cookies, ready to eat.'
       WHEN 'Flour'   THEN 'Milled wheat flour for baking bread and cakes.'
       WHEN 'Rice'    THEN 'Long-grain rice for everyday cooking.'
       WHEN 'Sugar'   THEN 'Refined white sugar for drinks and baking.'
       WHEN 'Milk'    THEN 'Fresh dairy milk, kept refrigerated in cold storage.'
       WHEN 'Bread'   THEN 'Baked bread loaves for sandwiches and toast.'
   END
 WHERE description IS NULL;

-- Row-level security, exactly as in step 6: enabled and forced, one policy
-- for every role, and the company compared with the transaction's setting.
-- No setting means NULL, which matches no row: reads see nothing and writes
-- are refused.
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON policy_documents
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON policy_passages
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE
  ON policy_documents, policy_passages TO sales_connector;
-- Replacing a document deletes its old passages; TRUNCATE is never that.
REVOKE TRUNCATE ON policy_documents, policy_passages FROM sales_connector;

-- Step 6 revoked EXECUTE on functions from the connector, and from PUBLIC for
-- functions made later. pgvector's operators (such as <=>) and the text-to-
-- vector cast are functions too, so the connector would be refused. Grant only
-- the vector extension's own functions, never every function in the schema.
DO $$
DECLARE
  fn regprocedure;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure
      FROM pg_proc p
      JOIN pg_depend d ON d.objid = p.oid AND d.deptype = 'e'
      JOIN pg_extension e ON e.oid = d.refobjid
     WHERE e.extname = 'vector'
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO sales_connector', fn);
  END LOOP;
END $$;

-- Exact search over a few hundred passages is fast and never misses; an HNSW
-- index trades exactness for speed at scale, so it is added in a later step
-- after EXPLAIN and the question set show it matters.
