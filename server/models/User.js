const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");

// Higher = slower to compute, which makes stolen hashes harder to guess. Each step doubles the work.
// 10 is the usual minimum. More would hold up the live balls on a host with little CPU. A hash holds
// its own number, so passwords that were saved with 12 still work.
const SALT_ROUNDS = 10;

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: [100, "Name must be at most 100 characters"],
    },

    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      maxlength: [254, "Email must be at most 254 characters"],
      match: [/^[^\s@]+@[^\s@]+\.[^\s@]+$/, "Please enter a valid email"],
    },

    // Holds the bcrypt hash once saved, never the original password.
    password: {
      type: String,
      required: true,
      minlength: [8, "Password must be at least 8 characters"],
      validate: {
        // bcrypt ignores everything after 72 bytes, so reject longer input.
        validator: (value) => Buffer.byteLength(value, "utf8") <= 72,
        message: "Password must be at most 72 bytes",
      },
      select: false, // left out of queries unless asked for with .select("+password")
    },

    // Records saved before this field existed count as "user". Only the
    // make-admin command sets "admin"; registration ignores a submitted role.
    role: {
      type: String,
      enum: ["user", "admin"],
      default: "user",
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (doc, ret) => {
        delete ret.password;
        return ret;
      },
    },
  }
);

// Runs after validation and before writing to the database.
userSchema.pre("save", async function () {
  // Without this check, changing only the name would hash the hash again.
  if (!this.isModified("password")) return;
  this.password = await bcrypt.hash(this.password, SALT_ROUNDS);
});

// These operations skip the "save" hook above, so a password sent through them
// would be stored as plain text. Block it and require save() instead.
const changesPassword = (update) =>
  [update].flat().some((part) =>
    Object.entries(part || {}).some(
      ([key, value]) =>
        key === "password" ||
        (key.startsWith("$") &&
          value &&
          typeof value === "object" &&
          "password" in value)
    )
  );

userSchema.pre(
  ["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace"],
  function () {
    if (changesPassword(this.getUpdate())) {
      throw new Error("Change passwords with user.save() so they are hashed");
    }
  }
);

userSchema.pre("insertMany", function () {
  throw new Error("Create users with User.create() so passwords are hashed");
});

// The document must be loaded with .select("+password") first.
userSchema.methods.comparePassword = function (candidate) {
  return bcrypt.compare(candidate, this.password);
};

module.exports = mongoose.model("User", userSchema);
