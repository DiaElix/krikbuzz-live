// Says which web pages of other addresses may use the API from a browser. CORS_ORIGINS is a list
// with commas, for example "localhost,https://my-app.vercel.app". The word "localhost" allows this
// computer with any port, and is also what applies if the setting is empty.
//
// Requests without an Origin header, such as those of scripts and other servers, are not affected.
// Neither is the page that this server sends itself, because it has the same address as the API.
const LOCALHOST = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

const readOrigin = (text) => {
  if (text === "localhost") return LOCALHOST;
  let url;
  try {
    url = new URL(text);
  } catch {
    // Handled below.
  }
  // A browser sends only the scheme and host, so a path would never match.
  if (!["http:", "https:"].includes(url?.protocol) || url.pathname !== "/") {
    throw new Error('CORS_ORIGINS must be a list such as "localhost,https://my-app.vercel.app"');
  }
  return url.origin;
};

const corsOptions = (setting = process.env.CORS_ORIGINS) => {
  const parts = (setting || "localhost").split(",").map((part) => part.trim());
  return {
    origin: parts.filter(Boolean).map(readOrigin),
    exposedHeaders: ["Retry-After", "X-Answer-Source"],
    maxAge: 600, // seconds that a browser need not ask again
  };
};

module.exports = corsOptions;
