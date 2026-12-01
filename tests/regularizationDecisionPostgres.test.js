const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const knexFactory = require("knex");
const { getLocalDayBounds } = require("../src/utils/attendanceStatus");

test("regularization approval persists punches and recomputes attendance", {
  skip: !process.env.TEST_DATABASE_URL && "Set TEST_DATABASE_URL to an isolated PostgreSQL database",
}, async () => {
  const schema = `regularization_test_${crypto.randomBytes(8).toString("hex")}`;
  const adminDb = knexFactory({ client: "pg", connection: process.env.TEST_DATABASE_URL });
  let db;
  const databasePath = require.resolve("../src/config/database");
  const previousDatabase = require.cache[databasePath];
  try {
    await adminDb.raw("CREATE SCHEMA ??", [schema]);
    db = knexFactory({ client: "pg", connection: process.env.TEST_DATABASE_URL, searchPath: [schema] });
    for (const migration of [
      "20260817104609_create_initial_schema",
      "20261104064126_create_notifications",
      "20261106094743_create_attendance_lop_adjustments",
      "20261113093000_create_workday_swaps",
      "20261113043442_rename_shutdown_date_to_holiday_date",
      "20261116000000_add_holiday_employee_scope",
      "20261124000000_add_leave_period",
    ]) await require(`../migrations/${migration}`).up(db);

    require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: db };
    const service = require("../src/services/RegularizationService");
    const [admin, employee] = await db("users").insert([
      { emp_code: "ADM", name: "Admin", email: "adm@test.invalid", role: "ADMIN", status: "ACTIVE", date_of_joining: "2020-01-01" },
      { emp_code: "EMP", name: "Employee", email: "emp@test.invalid", role: "EMPLOYEE", status: "ACTIVE", date_of_joining: "2020-01-01" },
    ]).returning("*");
    await db("settings").insert({ key: "weekly_off_days", value: JSON.stringify([]) });
    const date = "2026-11-02";
    const { start } = getLocalDayBounds(date);
    const claimedIn = new Date(start.getTime() + 9 * 3600000);
    const claimedOut = new Date(start.getTime() + 17 * 3600000);
    const [request] = await db("regularization_requests").insert({
      user_id: employee.id, work_date: date, type: "BOTH", claimed_in: claimedIn,
      claimed_out: claimedOut, reason: "Missed punches", status: "PENDING",
    }).returning("*");
    const result = await service.decideAdminRegularization({
      adminId: admin.id, regularizationRequestId: request.id, action: "APPROVE", note: "Reviewed",
    });
    assert.equal(result.data.regularization_request.status, "APPROVED");
    assert.deepEqual(result.data.correction_punches.map((punch) => punch.direction), ["IN", "OUT"]);
    assert.equal(result.data.day_summary.work_min, 480);
    assert.equal((await db("attendance_sessions").where({ user_id: employee.id }).first()).duration_min, 480);
    assert.equal((await db("notifications").where({ user_id: employee.id }).first()).type, "REGULARIZATION_APPROVED");
    assert.equal((await db("audit_log").where({ entity_id: request.id }).first()).action, "REGULARIZATION_APPROVED");
    await assert.rejects(service.decideAdminRegularization({
      adminId: admin.id, regularizationRequestId: request.id, action: "APPROVE", note: "Again",
    }), { code: "REGULARIZATION_NOT_DECIDABLE" });
    assert.equal((await db("correction_punches").where({ regularization_id: request.id })).length, 2);
  } finally {
    if (previousDatabase) require.cache[databasePath] = previousDatabase;
    else delete require.cache[databasePath];
    if (db) await db.destroy();
    await adminDb.raw("DROP SCHEMA IF EXISTS ?? CASCADE", [schema]);
    await adminDb.destroy();
  }
});
