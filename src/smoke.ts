import { pool } from "./db";

(async () => {
  const r = await pool.query("SELECT count(*) FROM users");
  console.log("users:", r.rows[0].count);
  await pool.end();
})();