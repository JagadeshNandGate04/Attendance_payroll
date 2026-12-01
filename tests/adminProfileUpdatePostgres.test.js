const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const knexFactory = require("knex");

test("admin profile update uses PostgreSQL and checks duplicate emails", {
  skip: !process.env.TEST_DATABASE_URL && "Set TEST_DATABASE_URL to an isolated PostgreSQL database",
}, async () => {
  const schema = `admin_update_test_${crypto.randomBytes(8).toString("hex")}`;
  const adminDb = knexFactory({ client: "pg", connection: process.env.TEST_DATABASE_URL });
  let db;
  const databasePath = require.resolve("../src/config/database");
  const previousDatabase = require.cache[databasePath];
  try {
    await adminDb.raw("CREATE SCHEMA ??", [schema]);
    db = knexFactory({ client: "pg", connection: process.env.TEST_DATABASE_URL, searchPath: [schema] });
    await require("../migrations/20260817104609_create_initial_schema").up(db);
    const [admin, employee] = await db("users").insert([
      { emp_code: "A1", name: "Admin", email: "admin@example.com", role: "ADMIN", status: "ACTIVE", date_of_joining: "2020-01-01" },
      { emp_code: "E1", name: "Employee", email: "Employee@example.com", role: "EMPLOYEE", status: "ACTIVE", date_of_joining: "2020-01-01" },
    ]).returning("*");
    require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: db };
    const service = require("../src/services/adminService");
    await assert.rejects(
      service.updateProfile({ adminId: admin.id, fields: { name: "Rejected", email: "employee@example.com" } }),
      { code: "DUPLICATE_EMAIL" }
    );
    const result = await service.updateProfile({
      adminId: admin.id,
      fields: { name: " New Admin ", email: " NEW@example.com " },
    });
    assert.deepEqual(result.data.user, { id: admin.id, name: "New Admin", email: "new@example.com" });
    assert.equal((await db("users").where({ id: employee.id }).first()).email, "Employee@example.com");
  } finally {
    if (previousDatabase) require.cache[databasePath] = previousDatabase;
    else delete require.cache[databasePath];
    if (db) await db.destroy();
    await adminDb.raw("DROP SCHEMA IF EXISTS ?? CASCADE", [schema]);
    await adminDb.destroy();
  }
});
