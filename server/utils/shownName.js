const { isAbusiveText } = require("../services/wordCheck");

// The name that other fans see. Some people type their email address as their name, and it
// must not become public. An abusive name must not be shown either.
const shownName = (name) => {
  const text = String(name ?? "").replace(/[\p{Cc}\p{DI}\s]+/gu, " ").trim();
  if (text === "" || /\S@\S/.test(text) || isAbusiveText(text, { isName: true })) return "Fan";
  return text;
};

module.exports = shownName;
