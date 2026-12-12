-- Products keep the model name beside their description's vector too, for the
-- same reason passages do: two models' vectors are not comparable, so a
-- search must not silently compare an old vector with a new question.
ALTER TABLE products ADD COLUMN description_embedding_model text;
