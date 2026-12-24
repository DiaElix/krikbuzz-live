const { isIPv6 } = require("node:net");

// The login details and server names inside MONGODB_URI, which error messages can
// mention separately from the full address.
const databaseParts = (uri) => {
  const [, login = "", hosts = ""] =
    /^mongodb(?:\+srv)?:\/\/(?:(.*)@)?([^/?@]+)/i.exec(uri) ?? [];
  const parts = [...login.split(":"), ...hosts.split(",")];
  for (const part of login.split(":")) {
    try {
      parts.push(decodeURIComponent(part)); // "p%40ss" is the password "p@ss"
    } catch {
      // Not encoded correctly, so there is no second form to hide.
    }
  }
  // Hiding very short text would garble the message.
  return parts.filter((part) => part.length >= 3);
};

const hideIPv6 = (text) =>
  text.replace(/[0-9a-f:.]{2,}/gi, (match) => {
    const address = match.replace(/\.$/, "");
    const withoutPort = address.replace(/:\d+$/, "");
    return isIPv6(address) || isIPv6(withoutPort) ? "[ip address]" : match;
  });

// Errors often name a server without its port or in different capitals, so the
// servers in MONGODB_URI are looked for again here. Whole names only: a server
// called "mongo" must not change the word "mongodb".
const hideConfiguredServers = (text, uri) => {
  const [, hosts = ""] = /^mongodb(?:\+srv)?:\/\/(?:.*@)?([^/?@]+)/i.exec(uri) ?? [];
  const names = hosts.split(",").map((host) => host.replace(/:\d+$/, ""));
  return names
    .filter((name) => name.length >= 3)
    .sort((a, b) => b.length - a.length)
    .reduce((safe, name) => {
      const exact = name.replace(/[^\w-]/g, "\\$&"); // "." means only a dot
      return safe.replace(new RegExp(`(?<![\\w-])${exact}(?![\\w-])`, "gi"), "[hidden]");
    }, text);
};

// A database can also announce servers that are not in MONGODB_URI. These are
// recognised by where they appear. (?!\[) skips text that is already hidden.
const hideOtherServers = (text) =>
  text
    // "getaddrinfo ENOTFOUND name", "querySrv ETIMEOUT name"
    .replace(/\b((?:getaddrinfo|connect|query[A-Z]\w*) E[A-Z_]+) (?!\[)\S+/g, "$1 [hidden]")
    // "connection 3 to name:27017 closed"
    .replace(/(?<![\w.:-])(?=[\w.-]*[a-z])[\w.-]+:\d{4,5}\b/gi, "[hidden]")
    // Certificate errors: "Host: name. is not in the cert's altnames: DNS:name"
    .replace(/\b(Host: |DNS:|CN: )(?!\[)[^\s,]+/g, "$1[hidden]");

// Hides sensitive values in startup error messages. Errors during requests are
// handled by errorHandler, which does not log messages at all.
const redact = (text) => {
  const { JWT_SECRET, MONGODB_URI = "" } = process.env;
  const secrets = [JWT_SECRET, MONGODB_URI, ...databaseParts(MONGODB_URI)]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length); // longest first, so none is half hidden

  let safe = String(text);
  for (const secret of secrets) safe = safe.replaceAll(secret, "[hidden]");

  safe = safe
    .replace(/mongodb(\+srv)?:\/\/\S+/gi, "[database address]")
    .replace(/[\w.-]+\.mongodb\.net(:\d+)?/gi, "[database address]")
    .replace(/\$2[aby]\$\d\d\$[./A-Za-z0-9]{53}/g, "[password hash]")
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, "[token]")
    .replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, "[ip address]");
  return hideOtherServers(hideConfiguredServers(hideIPv6(safe), MONGODB_URI));
};

module.exports = redact;
