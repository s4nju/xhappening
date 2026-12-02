ALTER TABLE submissions
ADD COLUMN story_arc_id uuid REFERENCES story_arcs(id) ON DELETE SET NULL;
