// Used by the database tests, which create and delete data. They may only ever
// run against a MongoDB on this computer.

// The whole address must match. Logins, extra servers and options are refused,
// because "localhost" could otherwise appear in an address that is not local.
const LOCAL_ADDRESS = /^mongodb:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5})\/?$/;

const isLocalMongo = (uri) => {
  const port = Number(LOCAL_ADDRESS.exec(uri)?.[1]);
  return port >= 1 && port <= 65535;
};

// Returns the address of the test database, or undefined if none is set. The
// error leaves the address out, because it could contain a password.
const getTestMongoUri = () => {
  const uri = process.env.TEST_MONGODB_URI;
  if (!uri) return undefined;
  if (!isLocalMongo(uri)) {
    throw new Error(
      "TEST_MONGODB_URI must look like mongodb://127.0.0.1:27017 (value not shown)"
    );
  }
  return uri;
};

module.exports = { getTestMongoUri, isLocalMongo };
