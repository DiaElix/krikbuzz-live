const { isIP } = require("node:net");

// The address of the visitor, for limits on how often somebody may do something.
//
// Behind a host's proxy, every connection seems to come from the proxy. The proxy names the visitor
// in a header, but anybody can send such a header too. So CLIENT_IP_HEADER must name one that the
// host's proxy always sets itself. On Render that is "cf-connecting-ip", from Cloudflare. Leave it
// empty if there is no such proxy. Then req.ip is used, and TRUST_PROXY in server.js applies.
const clientAddress = (req) => {
  const header = process.env.CLIENT_IP_HEADER;
  const named = header && req.get(header)?.trim();
  return named && isIP(named) ? named : req.ip;
};

module.exports = clientAddress;
