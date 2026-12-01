const { test } = require("node:test");
const assert = require("node:assert/strict");

test("regularization decisions recompute attendance in the decision transaction", async () => {
  const date = "2026-11-02";
  let state;
  let recomputations;
  let recomputeError;
  let currentTransaction;

  function makeDb(data) {
    function db(table) {
      let conditions = {};
      let values;
      const query = {
        where(input) { conditions = input; return query; },
        forUpdate() { return query; },
        async first() {
          return data[table].find((row) =>
            Object.entries(conditions).every(([key, value]) => row[key] === value)
          );
        },
        insert(input) {
          values = Array.isArray(input) ? input : [input];
          const inserted = values.map((value) => ({ id: data[table].length + 1, ...value }));
          data[table].push(...inserted);
          return { returning: async () => inserted, then: (resolve) => resolve(inserted) };
        },
        update(input) {
          values = input;
          return query;
        },
        async returning() {
          const rows = data[table].filter((row) =>
            Object.entries(conditions).every(([key, value]) => row[key] === value)
          );
          rows.forEach((row) => Object.assign(row, values));
          return rows;
        },
      };
      return query;
    }
    db.fn = { now: () => "now" };
    return db;
  }
  const db = (table) => makeDb(state)(table);
  db.transaction = async (callback) => {
    const staged = structuredClone(state);
    currentTransaction = makeDb(staged);
    const result = await callback(currentTransaction);
    state = staged;
    return result;
  };
  const dbPath = require.resolve("../src/config/database");
  const attendancePath = require.resolve("../src/services/AttendanceService");
  const servicePath = require.resolve("../src/services/RegularizationService");
  const saved = [dbPath, attendancePath, servicePath].map((path) => require.cache[path]);
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: db };
  require.cache[attendancePath] = {
    id: attendancePath, filename: attendancePath, loaded: true,
    exports: {
      async recomputeDay(userId, workDate, trx) {
        assert.equal(trx, currentTransaction);
        assert.equal(userId, 2);
        assert.equal(workDate, date);
        recomputations++;
        if (recomputeError) throw recomputeError;
        const punches = await trx("correction_punches").first();
        assert.ok(punches, "recomputation sees the inserted correction punches");
        await trx("day_summaries").insert({ user_id: userId, work_date: workDate, status: "PRESENT" });
      },
    },
  };
  delete require.cache[servicePath];
  try {
    const service = require(servicePath);
    const reset = (type, locked = false) => {
      state = {
        regularization_requests: [{
          id: 1, user_id: 2, work_date: date, type, status: "PENDING",
          claimed_in: "2026-11-02T03:30:00Z", claimed_out: "2026-11-02T12:30:00Z", reason: "Missed punch",
        }],
        correction_punches: [],
        day_summaries: locked ? [{ user_id: 2, work_date: date, is_locked: true }] : [],
        audit_log: [],
        notifications: [],
      };
      recomputations = 0;
      recomputeError = null;
    };
    const decide = (action) => service.decideAdminRegularization({
      adminId: 3, regularizationRequestId: 1, action, note: "Reviewed",
    });

    for (const [type, directions] of [
      ["MISSED_IN", ["IN"]], ["MISSED_OUT", ["OUT"]], ["BOTH", ["IN", "OUT"]],
    ]) {
      reset(type);
      const result = await decide("APPROVE");
      assert.equal(recomputations, 1);
      assert.equal(result.data.regularization_request.status, "APPROVED");
      assert.deepEqual(result.data.correction_punches.map((punch) => punch.direction), directions);
      assert.equal(result.data.day_summary.status, "PRESENT");
      assert.equal(state.audit_log[0].action, "REGULARIZATION_APPROVED");
      assert.equal(state.notifications[0].type, "REGULARIZATION_APPROVED");
    }
    reset("BOTH");
    await decide("REJECT");
    assert.equal(recomputations, 0);
    assert.equal(state.regularization_requests[0].status, "REJECTED");
    assert.equal(state.correction_punches.length, 0);
    reset("BOTH", true);
    await assert.rejects(decide("APPROVE"), { code: "MONTH_LOCKED" });
    assert.equal(recomputations, 0);
    assert.equal(state.regularization_requests[0].status, "PENDING");
    reset("BOTH");
    recomputeError = new Error("recomputation failed");
    await assert.rejects(decide("APPROVE"), /recomputation failed/);
    assert.equal(state.regularization_requests[0].status, "PENDING");
    assert.equal(state.correction_punches.length, 0);
    assert.equal(state.audit_log.length, 0);
    assert.equal(state.notifications.length, 0);
  } finally {
    [dbPath, attendancePath, servicePath].forEach((path, index) => {
      if (saved[index]) require.cache[path] = saved[index];
      else delete require.cache[path];
    });
  }
});
