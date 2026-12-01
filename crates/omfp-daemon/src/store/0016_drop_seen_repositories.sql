-- The daemon no longer knows repositories (D-11): a workspace is a folder, so the repositories seen in workspaces,
-- once offered when adding one, are not recorded any more.

DROP TABLE IF EXISTS seen_repositories;
