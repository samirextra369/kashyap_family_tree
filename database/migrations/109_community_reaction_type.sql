-- COM-03 / D-09: reaction type per row. Existing rows are likes.
ALTER TABLE community_reactions
  ADD COLUMN IF NOT EXISTS reaction_type VARCHAR(20) NOT NULL DEFAULT 'LIKE';
ALTER TABLE community_reactions
  DROP CONSTRAINT IF EXISTS community_reactions_reaction_type_check;
ALTER TABLE community_reactions
  ADD CONSTRAINT community_reactions_reaction_type_check CHECK (reaction_type IN ('LIKE', 'NAMASTE'));
