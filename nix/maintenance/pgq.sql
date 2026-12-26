-- Exercise the queue tables and the native insertion path together.
DO $$ BEGIN PERFORM pgq.create_queue('events'); END $$;


SELECT
  pgq.insert_event ('events', 'created', 'payload') > 0;