ALTER TABLE community_reactions DROP CONSTRAINT IF EXISTS community_reactions_reaction_type_check;
ALTER TABLE community_reactions DROP COLUMN IF EXISTS reaction_type;
