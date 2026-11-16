const { getPool, rowToDoc, noStore } = require("./_db");
const { requireUser } = require("./_auth");
const { logActivity } = require("./_activity");

// Each row is keyed by the Sunday's date itself (e.g. "2026-11-08"), not a
// random id, so everyone's answer for that date lives in one place:
// { id: "2026-11-08", responses: { [userId]: "yes" | "no" } }. This table is
// independent of `sundays` — a date can have availability marked before
// anyone has built a set for it (or even if no set ever gets built).
module.exports = async (req, res) => {
  noStore(res);
  let pool;
  try {
    pool = getPool();
  } catch (e) {
    res.status(500).json({ error: e.message });
    return;
  }

  try {
    if (req.method === "GET") {
      if (!requireUser(req, res)) return;
      const { rows } = await pool.query("SELECT id, data FROM availability");
      res.status(200).json(rows.map(rowToDoc));
      return;
    }

    if (req.method === "PATCH") {
      const user = requireUser(req, res);
      if (!user) return;
      const date = req.body && req.body.date;
      if (!date) {
        res.status(400).json({ error: "A date is required." });
        return;
      }
      // The status is always written under the signed-in user's own account
      // id, no matter what the request body claims — nobody can mark
      // someone else available or unavailable. Same guard rail as the
      // per-user annotation merge on PATCH /api/sundays/[id].
      const status = req.body.status === "yes" || req.body.status === "no" ? req.body.status : null;
      const now = new Date().toISOString();
      var row;
      if (status) {
        // Atomic — same reasoning as the per-user annotation save on
        // PATCH /api/sundays/[id]: two people marking their availability
        // for the same date around the same moment must not be able to
        // have one answer silently overwrite the other's. This only ever
        // touches this one user's own key under "responses", computed and
        // written in a single statement with no separate read step for a
        // concurrent write to land in between.
        const { rows } = await pool.query(
          "INSERT INTO availability (id, data) VALUES ($1, jsonb_build_object('date', $1::text, 'responses', jsonb_build_object($2::text, $3::text), 'updatedAt', $4::text)) " +
            "ON CONFLICT (id) DO UPDATE SET data = " +
            "jsonb_set(availability.data, '{responses}', COALESCE(availability.data->'responses', '{}'::jsonb) || jsonb_build_object($2::text, $3::text), true) " +
            "|| jsonb_build_object('updatedAt', $4::text) " +
            "RETURNING data",
          [date, user.id, status, now]
        );
        row = rows[0].data;
      } else {
        // Clearing: remove just this user's key from "responses" (the #-
        // operator deletes one key at a path, atomically, same guarantee
        // as above). If this date never had a row at all, there's nothing
        // to clear.
        const { rows } = await pool.query(
          "UPDATE availability SET data = (data #- array['responses', $2]) || jsonb_build_object('updatedAt', $3::text) WHERE id = $1 RETURNING data",
          [date, user.id, now]
        );
        row = rows.length ? rows[0].data : { date: date, responses: {}, updatedAt: now };
      }
      await logActivity(pool, user, "availability_updated", { date: date, status: status });
      res.status(200).json(Object.assign({ id: date }, row));
      return;
    }

    res.status(405).json({ error: "Method not allowed" });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
