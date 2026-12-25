-- Give the app's own server-side reads room to finish on a busy database.
--
-- service_role had no limit of its own, so it inherited the API connection
-- role's 8 seconds. This instance is small and its speed varies: the same
-- read of a 4 MB table has been measured at 10 ms and at 400 ms. A month-end
-- recalculation makes a few whole-history reads, and when they landed on a
-- slow moment they were cancelled at 8 seconds and the close refused.
--
-- Only service_role changes -- the key held by the server, never a browser.
-- Signed-in users and anonymous requests keep their existing limits.
alter role service_role set statement_timeout = '25s';
notify pgrst, 'reload config';
