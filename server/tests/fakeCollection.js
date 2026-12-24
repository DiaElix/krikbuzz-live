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

// Makes "Model" use "docs", which writes change. "unique" names a field that has a
// unique index. Returns a list that records each query made. Its "writes" property
// lists the name of each write attempted.
const fakeCollection = (Model, docs, { unique } = {}) => {
  const queries = [];
  queries.writes = [];
  const find = (filter, options = {}) => {
    queries.push(filter);
    const { sort, skip = 0, limit, collation } = options;
    if (collation && collation.strength !== 2) throw new Error("Unsupported collation");
    const same = collation ? ignoringCase : exactly;
    const found = sorted(docs.filter((doc) => matches(doc, filter, same)), sort);
    return found.slice(skip, limit ? skip + limit : undefined).map((doc) => ({ ...doc }));
  };
  const checkUnique = (changed, original) => {
    if (!unique || !docs.some((doc) => doc !== original && doc[unique] === changed[unique])) return;
    throw Object.assign(new Error("E11000 duplicate key"), {
      code: 11000,
      keyPattern: { [unique]: 1 },
    });
  };

  Model.collection.find = (filter, options) => ({
    toArray: async () => find(filter, options),
  });
  Model.collection.findOne = async (filter, options) => find(filter, options)[0] ?? null;
  Model.collection.countDocuments = async (filter) => find(filter).length;

  Model.collection.insertOne = async (doc) => {
    queries.writes.push("insertOne");
    checkUnique(doc);
    docs.push({ ...doc });
    return { acknowledged: true, insertedId: doc._id };
  };
  Model.collection.findOneAndUpdate = async (filter, { $set, ...others }, options) => {
    queries.writes.push("findOneAndUpdate");
    if (Object.keys(others).length > 0 || options.upsert || options.returnDocument !== "after") {
      throw new Error("fakeCollection does not support this update");
    }
    const doc = docs.find((candidate) => matches(candidate, filter));
    if (!doc) return null;
    checkUnique({ ...doc, ...$set }, doc);
    return { ...Object.assign(doc, $set) };
  };
  Model.collection.deleteOne = async (filter) => {
    queries.writes.push("deleteOne");
    const index = docs.findIndex((doc) => matches(doc, filter));
    if (index !== -1) docs.splice(index, 1);
    return { acknowledged: true, deletedCount: index === -1 ? 0 : 1 };
  };
  return queries;
};

module.exports = fakeCollection;
