const { isDeepStrictEqual } = require("node:util");
const mongoose = require("mongoose");

const { Collection, MongoClient, MongoServerError } = mongoose.mongo;
const DRIVER_METHODS = Object.getOwnPropertyDescriptors(Collection.prototype);

// Stands in for a MongoDB collection in offline tests. It supports only what the
// app uses, and throws on anything it does not understand, so a test cannot pass
// by accident.
// MongoDB never finds a text or a missing field when it is asked for true or false.
const exactly = (a, b) => (typeof b === "boolean" ? a === b : String(a) === String(b));
const ignoringCase = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

// Limits for numbers or dates. MongoDB never finds a text when it is asked for a number,
// or a number when it is asked for a date.
const LIMITS = { $gte: (a, b) => a >= b, $lte: (a, b) => a <= b };
const isLimit = ([name, limit]) =>
  Object.hasOwn(LIMITS, name) && (typeof limit === "number" || limit instanceof Date);
const isWithin = (value, [name, limit]) =>
  (limit instanceof Date ? value instanceof Date : typeof value === "number") &&
  LIMITS[name](value, limit);

const matches = (doc, filter, same = exactly) =>
  Object.entries(filter).every(([field, wanted]) => {
    if (field === "$or") return wanted.some((part) => matches(doc, part, same));
    if (wanted?.$in) return wanted.$in.some((value) => same(doc[field], value));
    if (wanted?.$ne || wanted?.$ne === false) return !same(doc[field], wanted.$ne);
    const limits = Object.entries(wanted ?? {});
    if (limits.length > 0 && limits.every(isLimit)) {
      return limits.every((limit) => isWithin(doc[field], limit));
    }
    if (field.startsWith("$") || (wanted && Object.keys(wanted).some((key) => key.startsWith("$")))) {
      throw new Error("fakeCollection does not support this filter");
    }
    return same(doc[field], wanted);
  });

const compare = (a, b) => {
  const areNumbers = typeof a === "number" && typeof b === "number";
  const simple = (v) => (v instanceof Date ? v.getTime() : areNumbers ? v : String(v));
  const [x, y] = [simple(a), simple(b)];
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

// Leaves out the fields that were not asked for, as MongoDB does. So a test fails if the
// app uses a field that it did not load.
const project = (doc, projection = {}) => {
  const chosen = Object.entries(projection);
  if (!chosen.every(([, value]) => [0, 1].includes(Number(value)))) {
    throw new Error("fakeCollection does not support this projection");
  }
  const others = chosen.filter(([field]) => field !== "_id");
  const listsWanted = others.some(([, value]) => Number(value) === 1);
  const isKept = (field) => {
    if (field in projection) return Number(projection[field]) === 1;
    return field === "_id" || !listsWanted;
  };
  return Object.fromEntries(Object.entries(doc).filter(([field]) => isKept(field)));
};

// Two records with the same text here have the same values in these fields.
const keyOf = (doc, fields) => JSON.stringify(fields.map((field) => String(doc[field] ?? null)));

// Supports only setting whole fields and adding to number fields.
const newValues = (doc, { $inc = {}, $set = {}, ...others }, options) => {
  const fields = [...Object.keys($inc), ...Object.keys($set)];
  const isUnsupported =
    Object.keys(others).length > 0 ||
    options?.upsert ||
    fields.some((field) => field.includes(".")) ||
    Object.keys($inc).some((field) => !["number", "undefined"].includes(typeof doc[field]));
  if (isUnsupported) throw new Error("fakeCollection does not support this update");
  const added = Object.entries($inc).map(([field, by]) => [field, (doc[field] ?? 0) + by]);
  return { ...$set, ...Object.fromEntries(added) };
};

// These aggregation stages write to a collection. MongoDB allows them only as the last
// stage, but here they are found anywhere, also inside another stage's own pipeline.
const WRITE_STAGES = ["$out", "$merge"];
const findWriteStage = (value) => {
  if (value === null || typeof value !== "object") return undefined;
  const stage = WRITE_STAGES.find((name) => Object.hasOwn(value, name));
  if (stage) return stage;
  for (const part of Object.values(value)) {
    const inner = findWriteStage(part);
    if (inner) return inner;
  }
  return undefined;
};

// The type that MongoDB would give a value. It stores whole numbers as "int".
const typeOf = (value) => {
  if (value === undefined) return "missing";
  if (value === null) return "null";
  if (typeof value === "number") {
    const isInt = Number.isInteger(value) && !Object.is(value, -0) && Math.abs(value) < 2 ** 31;
    return isInt ? "int" : "double";
  }
  if (typeof value === "boolean") return "bool";
  if (Array.isArray(value)) return "array";
  if (value instanceof Date) return "date";
  if (value instanceof mongoose.Types.ObjectId) return "objectId";
  return typeof value; // "string" or "object"
};
const isEqual = (a, b) => {
  if (a === b) return true;
  const type = typeOf(a);
  if (type !== typeOf(b)) return false;
  return type === "objectId" ? a.equals(b) : String(a) === String(b);
};
const unsupportedAggregation = () =>
  new Error("fakeCollection does not support this aggregation");

// What each instruction of an aggregation does with "given". "value" works out a part of it,
// and "typed" also refuses a result of another type. MongoDB would refuse those too, or
// order them by type. Only what the simulator uses is supported.
const OPERATORS = {
  $literal: (given) => given,
  $type: (given, value) => typeOf(value(given)),
  $toString: (given, value, typed) => String(typed(given, "int")),
  $concat: (given, value, typed) => given.map((part) => typed(part, "string")).join(""),
  $cond: ([condition, yes, no], value) => value(value(condition) ? yes : no),
  $and: (given, value) => given.every((part) => value(part)),
  $eq: ([a, b], value) => isEqual(value(a), value(b)),
  $gte: ([a, b], value, typed) => typed(a, "int") >= typed(b, "int"),
  $lt: ([a, b], value, typed) => typed(a, "int") < typed(b, "int"),
  $in: ([part, list], value, typed) => {
    const wanted = value(part);
    return typed(list, "array").some((item) => isEqual(item, wanted));
  },
  $indexOfArray: ([list, part], value, typed) => {
    const wanted = value(part);
    return typed(list, "array").findIndex((item) => isEqual(item, wanted));
  },
  $substrCP: ([text, start, length], value, typed) => {
    const from = typed(start, "int");
    return typed(text, "string").slice(from, from + typed(length, "int"));
  },
  $switch: ({ branches, default: other }, value) => {
    const found = branches.find((branch) => value(branch.case));
    return value(found ? found.then : other);
  },
  $let: ({ vars, in: inner }, value) => {
    const names = Object.entries(vars).map(([name, part]) => [name, value(part)]);
    return value(inner, Object.fromEntries(names));
  },
  $reduce: ({ input, initialValue, in: inner }, value, typed) =>
    typed(input, "array").reduce(
      (total, item) => value(inner, { value: total, this: item }),
      value(initialValue)
    ),
};

// A list of plain values is the same for every record, so it is looked through only once.
const plainLists = new WeakMap();
const isPlainList = (list) => {
  if (!plainLists.has(list)) {
    const isPlain = (item) =>
      typeof item === "string"
        ? !item.startsWith("$")
        : !["missing", "object", "array"].includes(typeOf(item));
    plainLists.set(list, list.every(isPlain));
  }
  return plainLists.get(list);
};

// Works out one part of an aggregation, such as { $concat: ["a", "$name"] }. "doc" is the
// record, and "vars" holds the values of names such as "$$this".
const evaluate = (part, doc, vars = {}) => {
  if (typeof part === "string" && part.startsWith("$")) {
    const isVariable = part.startsWith("$$");
    const name = part.slice(isVariable ? 2 : 1);
    if (name.includes(".") || (isVariable && !Object.hasOwn(vars, name))) {
      throw unsupportedAggregation();
    }
    return (isVariable ? vars : doc)[name];
  }
  // As in MongoDB, a missing field in a list becomes null.
  if (Array.isArray(part)) {
    if (isPlainList(part)) return part;
    return part.map((item) => evaluate(item, doc, vars) ?? null);
  }
  if (typeOf(part) !== "object") return part;

  const [[name, given], ...others] = Object.entries(part);
  if (others.length > 0 || !Object.hasOwn(OPERATORS, name)) throw unsupportedAggregation();
  const value = (inner, more) => evaluate(inner, doc, more ? { ...vars, ...more } : vars);
  const typed = (inner, type) => {
    const result = value(inner);
    if (typeOf(result) !== type) throw unsupportedAggregation();
    return result;
  };
  return OPERATORS[name](given, value, typed);
};

// The stages of an aggregation that follow its $match.
const STAGES = {
  $sort: (docs, order) => sorted(docs, order),
  $project: (docs, { _id, ...fields }) => {
    if (_id !== 0) throw unsupportedAggregation();
    return docs.map((doc) =>
      Object.fromEntries(Object.entries(fields).map(([name, part]) => [name, evaluate(part, doc)]))
    );
  },
  // Only one group with everything in it. As in MongoDB, there is none without records.
  $group: (docs, { _id, ...fields }) => {
    const lists = Object.entries(fields);
    if (_id !== null || lists.some(([, part]) => Object.keys(part).join() !== "$push")) {
      throw unsupportedAggregation();
    }
    if (docs.length === 0) return [];
    const collect = ([name, { $push }]) => [name, docs.map((doc) => evaluate($push, doc))];
    return [{ _id, ...Object.fromEntries(lists.map(collect)) }];
  },
};

// Every collection in use: Model -> { docs, versions, holders, uniqueKeys, adding }.
// "versions" counts the changes to each record, and "holders" says which transaction is
// changing it. "uniqueKeys" lists the fields of each unique index, and "adding" says
// which transaction is adding a record with those values.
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
    this.adding = [];
    this.removed = new Set();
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

  // Also refuses a record that somebody else is adding, or added after the start.
  insert(store, doc) {
    const copy = { ...doc };
    for (const fields of store.uniqueKeys) {
      const key = `${fields}: ${keyOf(doc, fields)}`;
      const isTaken = store.docs.some(
        (other) => !this.removed.has(other) && keyOf(other, fields) === keyOf(doc, fields)
      );
      const adder = store.adding.get(key);
      if (isTaken || (adder && adder !== this)) throw conflict();
      store.adding.set(key, this);
      this.adding.push([store, key]);
    }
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
    if (doc) this.removed.add(doc);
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
    for (const [store, key] of this.adding) {
      if (store.adding.get(key) === this) store.adding.delete(key);
    }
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
// unique index, and "uniqueKeys" lists the fields of each unique index with several.
// "indexes" lists the collection's indexes besides the one on _id, as MongoDB describes
// them, or is null if the collection does not exist yet. These only describe: use
// "uniqueKeys" to have duplicates refused.
//
// Returns a list that records each query made. Its "writes" property lists the name of each
// write attempted, and "sessions" lists the session given to each operation (undefined if
// there was none).
const fakeCollection = (Model, docs, { unique, uniqueKeys = [], indexes = [] } = {}) => {
  let allIndexes = indexes && [{ v: 2, key: { _id: 1 }, name: "_id_" }, ...indexes];
  const store = {
    docs,
    versions: new WeakMap(),
    holders: new Map(),
    uniqueKeys: [["_id"], ...(unique ? [[unique]] : []), ...uniqueKeys],
    adding: new Map(),
  };
  stores.set(Model, store);
  const queries = [];
  queries.writes = [];
  queries.sessions = [];

  // Every method the driver has is recorded as a write and refused, unless it is
  // replaced below. So a write that this file does not know about, such as
  // insertMany, cannot go unnoticed, even if the caller ignores the error.
  for (const [name, { value }] of Object.entries(DRIVER_METHODS)) {
    if (name === "constructor" || typeof value !== "function") continue;
    Model.collection[name] = () => {
      queries.writes.push(name);
      throw new Error(`fakeCollection does not support ${name}`);
    };
  }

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
      const { sort, skip = 0, limit, collation, projection } = options;
      if (collation && collation.strength !== 2) throw new Error("Unsupported collation");
      const same = collation ? ignoringCase : exactly;
      const found = sorted(view.filter((doc) => matches(doc, filter, same)), sort);
      const page = found.slice(skip, limit ? skip + limit : undefined);
      return page.map((doc) => project(doc, projection));
    });
  const checkUnique = (view, changed, original) => {
    for (const fields of store.uniqueKeys) {
      const key = keyOf(changed, fields);
      if (!view.some((doc) => doc !== original && keyOf(doc, fields) === key)) continue;
      throw Object.assign(new MongoServerError({ message: "E11000 duplicate key", code: 11000 }), {
        keyPattern: Object.fromEntries(fields.map((field) => [field, 1])),
      });
    }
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
      if (!allIndexes) throw new Error("The collection must be created first");
      checkUnique(view, doc);
      transaction.insert(store, doc);
      return { acknowledged: true, insertedId: doc._id };
    });
  // Changes the first record found, and returns it.
  const change = (transaction, view, filter, update, options) => {
    const doc = view.find((candidate) => matches(candidate, filter));
    const values = newValues(doc ?? {}, update, options);
    if (!doc) return null;
    checkUnique(view, { ...doc, ...values }, doc);
    transaction.update(store, doc, values);
    return doc;
  };
  Model.collection.findOneAndUpdate = async (filter, update, options) =>
    run(options, (transaction, view) => {
      queries.writes.push("findOneAndUpdate");
      if (options.returnDocument !== "after") {
        throw new Error("fakeCollection does not support this update");
      }
      const doc = change(transaction, view, filter, update, options);
      return doc && project(doc, options.projection);
    });
  Model.collection.updateOne = async (filter, update, options) =>
    run(options, (transaction, view) => {
      queries.writes.push("updateOne");
      if (!change(transaction, view, filter, update, options)) {
        return { acknowledged: true, matchedCount: 0, modifiedCount: 0 };
      }
      return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
    });
  Model.collection.deleteOne = async (filter, options) =>
    run(options, (transaction, view) => {
      queries.writes.push("deleteOne");
      const doc = view.find((candidate) => matches(candidate, filter));
      if (doc) transaction.remove(store, doc);
      return { acknowledged: true, deletedCount: doc ? 1 : 0 };
    });

  // Collections and indexes. As in MongoDB, a transaction does not undo these.
  Model.createCollection = async () => {
    queries.writes.push("createCollection");
    allIndexes ??= [{ v: 2, key: { _id: 1 }, name: "_id_" }];
  };
  Model.collection.indexes = async () => {
    if (!allIndexes) throw new MongoServerError({ message: "ns does not exist", code: 26 });
    return allIndexes.map((index) => ({ ...index }));
  };
  // Finds values that several records share.
  const findShared = (fields) => {
    const counts = new Map();
    for (const doc of docs) {
      const values = JSON.stringify(fields.map((field) => String(doc[field] ?? null)));
      counts.set(values, (counts.get(values) ?? 0) + 1);
    }
    return [...counts].filter(([, count]) => count > 1).map(([_id, count]) => ({ _id, count }));
  };
  // Reads the records that a filter finds, and changes them with STAGES. A filter that
  // finds everything is refused, because the app never needs that.
  const readStages = ([{ $match }, ...stages], options) =>
    run(options, (transaction, view) => {
      // Texts are compared exactly here, so other rules cannot be imitated.
      if (options?.collation?.locale !== "simple") throw unsupportedAggregation();
      queries.push($match);
      return stages.reduce((docs, stage) => {
        const [[name, given], ...others] = Object.entries(stage);
        if (others.length > 0 || !Object.hasOwn(STAGES, name)) throw unsupportedAggregation();
        return STAGES[name](docs, given);
      }, view.filter((doc) => matches(doc, $match)));
    });
  // Supports only these two kinds of aggregation.
  Model.collection.aggregate = (pipeline, options) => {
    const writeStage = findWriteStage(pipeline);
    if (writeStage) {
      queries.writes.push(`aggregate ${writeStage}`);
      throw new Error(`fakeCollection does not support aggregate with ${writeStage}`);
    }
    return {
      toArray: async () => {
        const filter = pipeline[0]?.$match ?? {};
        if (Object.keys(filter).length > 0) return readStages(pipeline, options);
        const fields = Object.keys(pipeline[0]?.$group?._id ?? {});
        const supported = [
          {
            $group: {
              _id: Object.fromEntries(fields.map((field) => [field, `$${field}`])),
              count: { $sum: 1 },
            },
          },
          { $match: { count: { $gt: 1 } } },
          { $limit: 1 },
        ];
        if (fields.length === 0 || !isDeepStrictEqual(pipeline, supported)) {
          throw unsupportedAggregation();
        }
        return findShared(fields).slice(0, 1);
      },
    };
  };
  Model.collection.createIndex = async (key, { unique: isUnique, ...others } = {}) => {
    queries.writes.push("createIndex");
    if (Object.keys(others).length > 0) throw new Error("fakeCollection does not support this index");
    if (isUnique && findShared(Object.keys(key)).length > 0) {
      throw new MongoServerError({ message: "E11000 duplicate key", code: 11000 });
    }
    const name = Object.entries(key).flat().join("_");
    allIndexes ??= [{ v: 2, key: { _id: 1 }, name: "_id_" }];
    if (allIndexes.some((index) => index.name === name)) {
      throw new MongoServerError({ message: "This index already exists", code: 86 });
    }
    allIndexes.push({ v: 2, key, name, ...(isUnique && { unique: true }) });
    return name;
  };
  return queries;
};

module.exports = Object.assign(fakeCollection, { fakeTransactions });
