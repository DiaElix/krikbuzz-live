// Stands in for a MongoDB collection in offline tests. It supports only the
// reads the app uses, and throws on any filter it does not understand, so a test
// cannot pass by accident.
const same = (a, b) => String(a) === String(b);

const matches = (doc, filter) =>
  Object.entries(filter).every(([field, wanted]) => {
    if (wanted?.$in) return wanted.$in.some((value) => same(doc[field], value));
    if (wanted && Object.keys(wanted).some((key) => key.startsWith("$"))) {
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

// Makes "Model" read from "docs". Returns a list that records each query made.
const fakeCollection = (Model, docs) => {
  const queries = [];
  const find = (filter, options = {}) => {
    queries.push(filter);
    const { sort, skip = 0, limit } = options;
    const found = sorted(docs.filter((doc) => matches(doc, filter)), sort);
    return found.slice(skip, limit ? skip + limit : undefined).map((doc) => ({ ...doc }));
  };
  Model.collection.find = (filter, options) => ({
    toArray: async () => find(filter, options),
  });
  Model.collection.findOne = async (filter, options) => find(filter, options)[0] ?? null;
  Model.collection.countDocuments = async (filter) => find(filter).length;
  return queries;
};

module.exports = fakeCollection;
