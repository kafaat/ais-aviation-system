// One-off diagnostic for PR #407: run the forensic audit's
// payment_history_duplicate_intent statements against a LIKE-copied
// fixture schema and print the native MySQL error projection
// (code / errno / SQLSTATE / message) for several bisecting variants.
// Read-only apart from the disposable ais_diag_* database it creates.
import mysql from "mysql2/promise";

const url = new URL(process.env.DATABASE_URL);
const source = url.pathname.slice(1);
const options = {
  host: url.hostname,
  port: Number(url.port || 3306),
  user: decodeURIComponent(url.username),
  password: decodeURIComponent(url.password),
  timezone: "Z",
  multipleStatements: false,
};

const base =
  "SELECT SHA2(stripePaymentIntentId, 256) AS recordId FROM payments WHERE stripePaymentIntentId IS NOT NULL GROUP BY stripePaymentIntentId HAVING COUNT(*) > 1";
const variants = [
  ["A_original_count", `SELECT /*+ MAX_EXECUTION_TIME(5000) */ COUNT(*) AS total FROM (${base}) findings`],
  ["B_original_rows", `SELECT /*+ MAX_EXECUTION_TIME(5000) */ recordId FROM (${base}) findings ORDER BY recordId LIMIT 50`],
  ["C_no_hint_count", `SELECT COUNT(*) AS total FROM (${base}) findings`],
  ["D_no_derived", base],
  ["E_no_sha2", "SELECT COUNT(*) AS total FROM (SELECT stripePaymentIntentId AS recordId FROM payments WHERE stripePaymentIntentId IS NOT NULL GROUP BY stripePaymentIntentId HAVING COUNT(*) > 1) findings"],
  ["F_no_having", "SELECT COUNT(*) AS total FROM (SELECT SHA2(stripePaymentIntentId, 256) AS recordId FROM payments WHERE stripePaymentIntentId IS NOT NULL GROUP BY stripePaymentIntentId) findings"],
  ["G_sha2_in_group", "SELECT COUNT(*) AS total FROM (SELECT SHA2(stripePaymentIntentId, 256) AS recordId FROM payments WHERE stripePaymentIntentId IS NOT NULL GROUP BY SHA2(stripePaymentIntentId, 256) HAVING COUNT(*) > 1) findings"],
  ["H_any_value", "SELECT COUNT(*) AS total FROM (SELECT ANY_VALUE(SHA2(stripePaymentIntentId, 256)) AS recordId FROM payments WHERE stripePaymentIntentId IS NOT NULL GROUP BY stripePaymentIntentId HAVING COUNT(*) > 1) findings"],
  ["J_group_first_hash_outside", "SELECT COUNT(*) AS total FROM (SELECT SHA2(d.stripePaymentIntentId, 256) AS recordId FROM (SELECT stripePaymentIntentId FROM payments WHERE stripePaymentIntentId IS NOT NULL GROUP BY stripePaymentIntentId HAVING COUNT(*) > 1) d) findings"],
  ["K_group_first_hash_outside_rows", "SELECT recordId FROM (SELECT SHA2(d.stripePaymentIntentId, 256) AS recordId FROM (SELECT stripePaymentIntentId FROM payments WHERE stripePaymentIntentId IS NOT NULL GROUP BY stripePaymentIntentId HAVING COUNT(*) > 1) d) findings ORDER BY recordId LIMIT 50"],
  ["L_version_with_update", "SHOW GLOBAL VARIABLES WHERE Variable_name = 'version_with_update'"],
  ["I_passenger_count_control", "SELECT COUNT(*) AS total FROM (SELECT b.id AS recordId FROM bookings b LEFT JOIN passengers p ON p.bookingId = b.id GROUP BY b.id, b.numberOfPassengers HAVING COUNT(p.id) <> b.numberOfPassengers) findings"],
];

function project(error) {
  return {
    code: error?.code ?? null,
    errno: error?.errno ?? null,
    sqlState: error?.sqlState ?? null,
    sqlMessage: error?.sqlMessage ?? error?.message ?? null,
  };
}

async function run(connection, label, sql) {
  try {
    const [rows] = await connection.query(sql);
    const [warnings] = await connection.query("SHOW WARNINGS");
    console.log(JSON.stringify({ variant: label, ok: true, rows, warnings }));
  } catch (error) {
    console.log(JSON.stringify({ variant: label, ok: false, ...project(error), sql }));
  }
}

const admin = await mysql.createConnection(options);
const name = `ais_diag_${Date.now().toString(16)}`;
try {
  const [[version]] = await admin.query("SELECT @@version AS version, @@version_comment AS comment, @@SESSION.sql_mode AS sqlMode");
  console.log(JSON.stringify({ server: version }));
  await admin.query(`CREATE DATABASE \`${name}\``);
  for (const table of ["payments", "bookings", "passengers"])
    await admin.query(`CREATE TABLE \`${name}\`.\`${table}\` LIKE \`${source}\`.\`${table}\``);
  const connection = await mysql.createConnection({ ...options, database: name });
  try {
    const [[create]] = await connection.query("SHOW CREATE TABLE payments");
    console.log(JSON.stringify({ createTable: create["Create Table"] }));

    console.log("== phase 1: empty fixture, REPEATABLE READ + START TRANSACTION READ ONLY (as the audit)");
    await connection.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await connection.query("START TRANSACTION READ ONLY");
    for (const [label, sql] of variants) await run(connection, label, sql);
    await connection.rollback();

    console.log("== phase 2: empty fixture, autocommit, no read-only transaction");
    for (const [label, sql] of variants) await run(connection, label, sql);

    console.log("== phase 3: seeded duplicate intent, audit transaction");
    for (const intent of ["pi_dup", "pi_dup", "pi_single", null])
      await connection.query(
        "INSERT INTO payments (bookingId, amount, currency, method, provider, status, stripePaymentIntentId) VALUES (1, 100, 'SAR', 'card', 'stripe', 'completed', ?)",
        [intent]
      );
    await connection.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await connection.query("START TRANSACTION READ ONLY");
    for (const [label, sql] of variants) await run(connection, label, sql);
    await connection.rollback();
  } finally {
    await connection.end();
  }
} finally {
  await admin.query(`DROP DATABASE IF EXISTS \`${name}\``);
  await admin.end();
}
