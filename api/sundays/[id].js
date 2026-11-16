const { getPool, rowToDoc, noStore } = require("../_db");
const { requireUser } = require("../_auth");
const { logActivity } = require("../_activity");

// Spacing drags between songs and each account's own private annotations
// both auto-save on every little change, so a PATCH carrying only these
// isn't worth a line in the Activity Log — everything else about a Sunday
// (its date, leader, song list/order) still gets logged.
const QUIET_SUNDAY_PATCH_KEYS = { gaps: 1, annotationsByUser: 1 };
function isQuietSundayPatch(body) {
  const keys = Object.keys(body || {});
  return keys.length > 0 && keys.every(function (k) { return QUIET_SUNDAY_PATCH_KEYS[k]; });
}

module.exports = async (req, res) => {
  noStore(res);
  let pool;
  try {
    pool = getPool();
  } catch (e) {
    res.status(500).json({ error: e.message });
    return;
  }

  const id = req.query.id;

  try {
    if (req.method === "PATCH") {
      const user = requireUser(req, res);
      if (!user) return;
      const bodyKeys = Object.keys(req.body || {});

      // The common case — saving just this user's own annotations (notes,
      // shapes, arrows, drawings) — is handled as a single atomic jsonb
      // update instead of the read-then-write below. Two people (or the
      // same person on two devices, e.g. a phone and a laptop both open to
      // the same set) saving around the same moment used to be able to
      // silently lose one of the two saves: both would read the row before
      // either write landed, so whichever UPDATE committed last would
      // overwrite the other with its own (now-stale) copy of the row —
      // including the OTHER save's otherwise-untouched data, since that
      // stale copy was taken before the other save happened. Doing the
      // merge inside the database itself, in one statement, removes that
      // gap: this write only ever touches this one user's own key under
      // annotationsByUser, so it can't clobber a concurrent save to a
      // different key, no matter how the two requests are timed or
      // reordered in flight.
      if (bodyKeys.length === 1 && bodyKeys[0] === "annotationsByUser") {
        const mine = (req.body.annotationsByUser || {})[user.id];
        if (mine === undefined) { res.status(400).json({ error: "Missing this user's annotations." }); return; }
        const { rows } = await pool.query(
          "UPDATE sundays SET data = " +
            "jsonb_set(data, '{annotationsByUser}', COALESCE(data->'annotationsByUser', '{}'::jsonb) || jsonb_build_object($2::text, $3::jsonb), true) " +
            "|| jsonb_build_object('updatedAt', $4::text) " +
            "WHERE id = $1 RETURNING data",
          [id, user.id, JSON.stringify(mine), new Date().toISOString()]
        );
        if (!rows.length) { res.status(404).json({ error: "Sunday log not found" }); return; }
        // Quiet by design (see QUIET_SUNDAY_PATCH_KEYS below) — private
        // annotations saving on every small change isn't Activity Log
        // material.
        res.status(200).json(Object.assign({ id: id }, rows[0].data));
        return;
      }

      const { rows } = await pool.query("SELECT data FROM sundays WHERE id = $1", [id]);
      if (!rows.length) { res.status(404).json({ error: "Sunday log not found" }); return; }
      const existing = rows[0].data;
      const merged = Object.assign({}, existing, req.body, { updatedAt: new Date().toISOString() });
      // gaps (spacing drags between songs) is the other field that
      // auto-saves on every small change; it isn't per-user like
      // annotationsByUser, so the plain Object.assign above is fine for it.
      await pool.query("UPDATE sundays SET data = $2::jsonb WHERE id = $1", [id, JSON.stringify(merged)]);
      if (!isQuietSundayPatch(req.body)) await logActivity(pool, user, "sunday_updated", merged.date || "");
      res.status(200).json(Object.assign({ id: id }, merged));
      return;
    }

    if (req.method === "DELETE") {
      const user = requireUser(req, res);
      if (!user) return;
      const { rows } = await pool.query("SELECT data FROM sundays WHERE id = $1", [id]);
      await pool.query("DELETE FROM sundays WHERE id = $1", [id]);
      await logActivity(pool, user, "sunday_deleted", (rows.length && rows[0].data.date) || "");
      res.status(200).json({ ok: true });
      return;
    }

    res.status(405).json({ error: "Method not allowed" });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
