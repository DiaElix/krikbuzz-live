require("./setup");
const test = require("node:test");
const assert = require("node:assert");
const User = require("../models/User");

// Replace the lowest-level write methods, so save() runs for real
// (validation, hashing) but the result lands in "stored", not a database.
let stored;
User.collection.insertOne = async (doc) => {
  stored = { ...doc };
  return { acknowledged: true, insertedId: doc._id };
};
User.collection.updateOne = async (filter, update) => {
  stored.lastUpdate = update;
  return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
};
User.collection.findOne = async () => ({ _id: stored._id });

const valid = {
  name: "A",
  email: " Test@Example.COM ",
  password: "correct-horse",
};

test("save hashes, compares, hides password, does not rehash", async () => {
  const user = await User.create(valid);
  assert.match(stored.password, /^\$2[aby]\$10\$/);
  assert.equal(stored.email, "test@example.com");
  assert.equal(await user.comparePassword("correct-horse"), true);
  assert.equal(await user.comparePassword("wrong"), false);
  assert.ok(!("password" in user.toJSON()));

  const hash = user.password;
  user.name = "B";
  await user.save();
  assert.equal(user.password, hash);
  assert.ok(!("password" in stored.lastUpdate.$set));

  user.password = "another-pass";
  await user.save();
  assert.match(stored.lastUpdate.$set.password, /^\$2/);
  assert.equal(await user.comparePassword("another-pass"), true);
});

test("rejects bad input", async () => {
  const badInputs = [
    { email: "nope" },
    { password: "short" },
    { password: "é".repeat(40) }, // 40 characters, but 80 bytes
    { name: "  " },
    { password: undefined },
  ];
  for (const bad of badInputs) {
    await assert.rejects(
      new User({ ...valid, ...bad }).validate(),
      JSON.stringify(bad)
    );
  }
});

test("blocks unhashed write paths", async () => {
  const blocked = /hashed/;
  const password = "plaintext1";
  await assert.rejects(User.updateOne({}, { password }), blocked);
  await assert.rejects(User.updateMany({}, { $set: { password } }), blocked);
  await assert.rejects(User.findOneAndUpdate({}, { password }), blocked);
  await assert.rejects(User.replaceOne({}, valid), blocked);
  await assert.rejects(User.findOneAndReplace({}, valid), blocked);
  await assert.rejects(User.insertMany([valid]), blocked);
});

test("allows ordinary updates", async () => {
  await User.updateOne({}, { name: "C" });
});
