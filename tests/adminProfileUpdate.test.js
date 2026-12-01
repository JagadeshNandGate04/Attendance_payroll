const { test } = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const express = require("express");

test("admin can update only their own name and login email", async () => {
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "admin-profile-test-secret";
  const password = "test-password";
  const users = [
    { id: 1, name: "Admin", email: "admin@example.com", role: "ADMIN", status: "ACTIVE", password_hash: await bcrypt.hash(password, 4) },
    { id: 2, name: "Employee", email: "Employee@example.com", role: "EMPLOYEE", status: "ACTIVE", password_hash: await bcrypt.hash(password, 4) },
    { id: 3, name: "Other admin", email: "other@example.com", role: "ADMIN", status: "ACTIVE", password_hash: await bcrypt.hash(password, 4) },
  ];
  function db(table) {
    assert.equal(table, "users");
    const predicates = [];
    let update;
    const query = {
      where(values) {
        predicates.push((user) => Object.entries(values).every(([key, value]) => user[key] === value));
        return query;
      },
      whereRaw(sql, bindings) {
        assert.equal(sql, "LOWER(email) = ?");
        predicates.push((user) => user.email.toLowerCase() === bindings[0]);
        return query;
      },
      whereNot(key, value) {
        predicates.push((user) => user[key] !== value);
        return query;
      },
      async first() {
        return users.find((user) => predicates.every((predicate) => predicate(user)));
      },
      update(values) {
        update = values;
        return query;
      },
      async returning(columns) {
        const user = users.find((item) => predicates.every((predicate) => predicate(item)));
        if (!user) return [];
        Object.assign(user, update);
        return [Object.fromEntries(columns.map((column) => [column, user[column]]))];
      },
    };
    return query;
  }
  db.fn = { now: () => new Date() };
  const databasePath = require.resolve("../src/config/database");
  const previousDatabase = require.cache[databasePath];
  require.cache[databasePath] = { id: databasePath, filename: databasePath, loaded: true, exports: db };
  let server;
  try {
    const app = express();
    app.use(express.json());
    app.use("/api/v1/admin", require("../src/routes/adminRoutes"));
    app.use("/api/v1/auth", require("../src/routes/authRoutes"));
    server = await new Promise((resolve) => {
      const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    const token = (id) => jwt.sign({ id }, process.env.JWT_SECRET);
    async function request(path, method, body, auth) {
      const response = await fetch(base + path, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
        },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    }
    const patch = (body, auth = token(1)) => request("/admin/profile", "PATCH", body, auth);
    const originalLogin = await request("/auth/admin/login", "POST", { email: "admin@example.com", password });
    assert.equal(originalLogin.status, 200);

    assert.equal((await patch({ name: "No token" }, "")).status, 401);
    assert.equal((await patch({ name: "Employee" }, token(2))).status, 403);
    for (const body of [
      {}, { name: "" }, { name: 12 }, { name: "x".repeat(101) },
      { email: null }, { email: "bad" }, { email: `${"x".repeat(145)}@a.test` },
      { role: "ADMIN" }, { name: "Valid", id: 3 },
    ]) {
      assert.equal((await patch(body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await patch({ name: "Not saved", email: " EMPLOYEE@example.com " })).status, 409);
    assert.equal(users[0].name, "Admin");
    assert.equal((await patch({ name: " New Name " })).body.data.user.name, "New Name");
    assert.equal((await patch({ email: " ADMIN@example.com " })).status, 200);
    const result = await patch({ name: " Updated ", email: " NEW@Example.com " });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.data.user, { id: 1, name: "Updated", email: "new@example.com" });
    assert.equal(users[2].name, "Other admin");
    assert.equal(users[2].email, "other@example.com");
    assert.equal((await request("/auth/admin/login", "POST", { email: "admin@example.com", password })).status, 401);
    const login = await request("/auth/admin/login", "POST", { email: "new@example.com", password });
    assert.equal(login.status, 200);
    assert.equal(login.body.data.user.name, "Updated");
    assert.equal("password_hash" in login.body.data.user, false);
    const refresh = await request("/auth/refresh", "POST", { refresh_token: originalLogin.body.data.refresh_token });
    assert.equal(refresh.status, 200);
    assert.equal(jwt.verify(refresh.body.data.token, process.env.JWT_SECRET).email, "new@example.com");
    assert.equal((await patch({ name: "Still authorized" }, originalLogin.body.data.token)).status, 200);
    users[0].status = "INACTIVE";
    assert.equal((await patch({ name: "Inactive" })).status, 401);
  } finally {
    if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (previousDatabase) require.cache[databasePath] = previousDatabase;
    else delete require.cache[databasePath];
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  }
});
