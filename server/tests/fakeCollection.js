const mongoose = require("mongoose");

const { MongoClient, MongoServerError } = mongoose.mongo;

// Stands in for a MongoDB collection in offline tests. It supports only what the
// app uses, and throws on anything it does not understand, so a test cannot pass
// by accident.
const exactly = (a, b) => String(a) === String(b);
const ignoringCase = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

const matches = (doc, filter, same = exactly) =>
  Object.entries(filter).every(([field, wanted]) => {
    if (field === "$or") return wanted.some((part) => matches(doc, part, same));
    if (wanted?.$in) return wanted.$in.some((value) => same(doc[field], value));
    if (wanted?.$ne) return !same(doc[field], wanted.$ne);
    if (field.startsWith("$") || (wanted && Object.keys(wanted).some((key) => key.startsWith("$")))) {
      throw new Error("fakeCollection does not support this filter");
    }
    return same(doc[field], wanted);
  });

const compare = (a, b) => {
  const [x, y] = [a, b].map((v) => (v instanceof Date ? v.getTime() : String(v)));
  return x < y ? -1 : x > y ? 1 : 0;
};

const sorted = (docs, sort) => {
  const order = sort instanceof Map ? [...sort] : Object.entries(sort ?? {});
  return [...docs].sort((a, b) => {
    for (const [field, direction] of order) {
      const result = compare(a[field], b[field]) * direction;
      if (result !== 0) return result;
    }
    return 0;
  });
};

// Every collection in use: Model -> { docs, versions, holders }. "versions" counts
// the changes to each record, and "holders" says which transaction is changing it.
const stores = new Map();

// The error MongoDB sends when two transactions change the same record. The label
// tells the driver to start the transaction again.
const conflict = () =>
  new MongoServerError({
    message: "WriteConflict",
    code: 112,
    errorLabels: ["TransientTransactionError"],
  });

// A private copy of all records, taken at the start. Changes are made to the copy
// and reach the real records only on commit.
class FakeTransaction {
  constructor() {
    this.busy = false; // true while an operation is running
    this.changes = [];
    this.held = [];
    this.origins = new Map();
    this.views = new Map();
    for (const store of stores.values()) {
      const view = store.docs.map((doc) => {
        const copy = { ...doc };
        this.origins.set(copy, { doc, version: store.versions.get(doc) });
        return copy;
      });
      this.views.set(store, view);
    }
  }

  // Refuses to change a record that somebody else changed first.
  claim(store, copy) {
    const { doc, version } = this.origins.get(copy) ?? {};
    if (!doc) return undefined; // created in this same transaction
    const holder = store.holders.get(doc);
    if ((holder && holder !== this) || store.versions.get(doc) !== version) throw conflict();
    store.holders.set(doc, this);
    this.held.push([store, doc]);
    return doc;
  }

  insert(store, doc) {
    const copy = { ...doc };
    this.views.get(store).push(copy);
    this.changes.push(() => store.docs.push(copy));
  }

  update(store, copy, values) {
    const doc = this.claim(store, copy);
    Object.assign(copy, values);
    if (doc) this.changes.push(() => this.touch(store, Object.assign(doc, values)));
  }

  remove(store, copy) {
    const doc = this.claim(store, copy);
    const view = this.views.get(store);
    view.splice(view.indexOf(copy), 1);
    this.changes.push(() => {
      store.docs.splice(store.docs.indexOf(doc ?? copy), 1);
      if (doc) this.touch(store, doc);
    });
  }

  touch(store, doc) {
    store.versions.set(doc, (store.versions.get(doc) ?? 0) + 1);
  }

  finish(save) {
    if (save) for (const change of this.changes) change();
    for (const [store, doc] of this.held) store.holders.delete(doc);
  }
}

// Makes transactions work on the fake collections. The session is a real one from
// the driver, so its withTransaction() and its rules for trying again are tested too.
// Only the steps that would contact a server are replaced; the client never connects.
// Returns a list of what happened. Its "sessions" property lists the sessions, and
// each error put in its "failCommits" property makes one commit fail.
const fakeTransactions = () => {
  const log = Object.assign([], { sessions: [], failCommits: [] });
  const client = new MongoClient("mongodb://tests-must-not-connect.invalid");

  mongoose.connection.startSession = async () => {
    const session = client.startSession();
    log.sessions.push(session);
    const startTransaction = session.startTransaction.bind(session);
    const endSession = session.endSession.bind(session);
    const finish = (save, state) => {
      session.fake.finish(save);
      session.fake = null;
      session.transaction.transition(state);
    };
    return Object.assign(session, {
      startTransaction: (options) => {
        startTransaction(options);
        log.push("start");
        log.options = options;
        session.fake = new FakeTransaction();
      },
      commitTransaction: async () => {
        log.push("commit");
        if (session.fake.busy) {
          finish(false, "TRANSACTION_ABORTED");
          throw new MongoServerError({ message: "Committed before every step had finished" });
        }
        const error = log.failCommits.shift();
        if (!error) return finish(true, "TRANSACTION_COMMITTED");
        // With this label the result is unknown, so the driver only commits again.
        if (!error.hasErrorLabel("UnknownTransactionCommitResult")) {
          finish(false, "TRANSACTION_ABORTED");
        }
        throw error;
      },
      abortTransaction: async () => {
        log.push("abort");
        finish(false, "TRANSACTION_ABORTED");
      },
      endSession: async () => {
        log.push("end");
        await endSession();
      },
    });
  };
  return log;
};

// Makes "Model" use "docs", which writes change. "unique" names a field that has a
// unique index. Returns a list that records each query made. Its "writes" property
// lists the name of each write attempted, and "sessions" lists the session given to
// each operation (undefined if there was none).
const fakeCollection = (Model, docs, { unique } = {}) => {
  const store = { docs, versions: new WeakMap(), holders: new Map() };
  stores.set(Model, store);
  const queries = [];
  queries.writes = [];
  queries.sessions = [];

  // Runs one operation in the caller's transaction, or else in one of its own.
  const run = async (options, work) => {
    queries.sessions.push(options?.session);
    if (options?.session) {
      const transaction = options.session.fake;
      if (!transaction) throw new Error("This transaction has already ended");
      // MongoDB does not support parallel steps in one transaction. A real step takes
      // time, so each one lasts until the next turn, and must not overlap another.
      if (transaction.busy) throw new Error("Steps in a transaction must run one at a time");
      transaction.busy = true;
      try {
        const result = work(transaction, transaction.views.get(store));
        await new Promise((resolve) => setImmediate(resolve));
        return result;
      } finally {
        transaction.busy = false;
      }
    }
    const own = new FakeTransaction();
    let done = false;
    try {
      const result = work(own, own.views.get(store));
      done = true;
      return result;
    } finally {
      own.finish(done);
    }
  };

  const find = (filter, options = {}) =>
    run(options, (transaction, view) => {
      queries.push(filter);
      const { sort, skip = 0, limit, collation } = options;
      if (collation && collation.strength !== 2) throw new Error("Unsupported collation");
      const same = collation ? ignoringCase : exactly;
      const found = sorted(view.filter((doc) => matches(doc, filter, same)), sort);
      return found.slice(skip, limit ? skip + limit : undefined).map((doc) => ({ ...doc }));
    });
  const checkUnique = (view, changed, original) => {
    if (!unique || !view.some((doc) => doc !== original && doc[unique] === changed[unique])) return;
    throw Object.assign(new Error("E11000 duplicate key"), {
      code: 11000,
      keyPattern: { [unique]: 1 },
    });
  };

  Model.collection.find = (filter, options) => ({
    toArray: async () => find(filter, options),
  });
  Model.collection.findOne = async (filter, options) => (await find(filter, options))[0] ?? null;
  Model.collection.countDocuments = async (filter, options) =>
    (await find(filter, options)).length;

  Model.collection.insertOne = async (doc, options) =>
    run(options, (transaction, view) => {
      queries.writes.push("insertOne");
      checkUnique(view, doc);
      transaction.insert(store, doc);
      return { acknowledged: true, insertedId: doc._id };
    });
  Model.collection.findOneAndUpdate = async (filter, { $set, ...others }, options) =>
    run(options, (transaction, view) => {
      queries.writes.push("findOneAndUpdate");
      if (Object.keys(others).length > 0 || options.upsert || options.returnDocument !== "after") {
        throw new Error("fakeCollection does not support this update");
      }
      const doc = view.find((candidate) => matches(candidate, filter));
      if (!doc) return null;
      checkUnique(view, { ...doc, ...$set }, doc);
      transaction.update(store, doc, $set);
      return { ...doc };
    });
  // Supports only setting fields and adding to number fields.
  Model.collection.updateOne = async (filter, { $inc = {}, $set = {}, ...others }, options) =>
    run(options, (transaction, view) => {
      queries.writes.push("updateOne");
      if (Object.keys(others).length > 0 || options.upsert) {
        throw new Error("fakeCollection does not support this update");
      }
      const doc = view.find((candidate) => matches(candidate, filter));
      if (!doc) return { acknowledged: true, matchedCount: 0, modifiedCount: 0 };
      const added = Object.entries($inc).map(([field, by]) => [field, (doc[field] ?? 0) + by]);
      transaction.update(store, doc, { ...$set, ...Object.fromEntries(added) });
      return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
    });
  Model.collection.deleteOne = async (filter, options) =>
    run(options, (transaction, view) => {
      queries.writes.push("deleteOne");
      const doc = view.find((candidate) => matches(candidate, filter));
      if (doc) transaction.remove(store, doc);
      return { acknowledged: true, deletedCount: doc ? 1 : 0 };
    });
  return queries;
};

module.exports = Object.assign(fakeCollection, { fakeTransactions });
