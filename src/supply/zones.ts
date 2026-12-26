/**
 * Recursive CTE body (use after `WITH RECURSIVE`) mapping every location under a zone to its nearest zone,
 * zones included (a zone maps to itself). `$1` is the workspace id.
 */
export const ZONE_TREE = `
  zt AS (
    SELECT id AS loc, id AS zone FROM scm_locations WHERE workspace_id = $1 AND kind = 'zone' AND deleted_at IS NULL
    UNION ALL
    SELECT c.id, zt.zone FROM scm_locations c JOIN zt ON c.parent_id = zt.loc WHERE c.kind <> 'zone' AND c.deleted_at IS NULL
  )`;
