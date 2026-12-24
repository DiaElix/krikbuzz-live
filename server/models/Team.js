
const mongoose = require("mongoose");

// "" means no logo. Only https is allowed, because browsers block or warn about
// other images on a secure page. Quotes, spaces and < > are never valid.
const isLogo = (value) =>
  value === "" || (/^https:\/\/[^\s"<>\\]+$/i.test(value) && URL.canParse(value));

const teamSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: [100, "Name must be at most 100 characters"],
    },

    shortName: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
      maxlength: [10, "Short name must be at most 10 characters"],
    },

    country: {
      type: String,
      required: true,
      trim: true,
      maxlength: [100, "Country must be at most 100 characters"],
    },

    logo: {
      type: String,
      trim: true,
      default: "",
      maxlength: [500, "Logo must be at most 500 characters"],
      validate: { validator: isLogo, message: "Logo must be empty or an https:// address" },
    },

    players: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Player",
      },
    ],
  },
  { timestamps: true }
);

module.exports = mongoose.model("Team", teamSchema);
