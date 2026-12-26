// Saves and reads chat messages. Every match has its own room, but all demo matches share the
// room "demo", so that a conversation goes on when the next demo match starts.
const ChatMessage = require("../models/ChatMessage");
const { DEMO } = require("./balls");

const DUPLICATE_KEY = 11000; // MongoDB's error code for breaking a unique index
const ATTEMPTS = 20;
const RECENT = 50; // what a new fan sees
const PAGE = 100;

const roomOf = ({ _id, isDemo }) => (isDemo ? DEMO : String(_id));

const publicMessage = ({ _id, seq, match, user, name, text, createdAt }) => ({
  _id: String(_id),
  seq,
  matchId: String(match),
  userId: String(user),
  name,
  text,
  createdAt,
});

const lastSeqOf = async (room) => {
  const last = await ChatMessage.findOne({ room }).sort({ seq: -1 }).select("seq").lean();
  return last?.seq ?? 0;
};

const lastSeqs = new Map(); // room -> the last number that this server knows
const queues = new Map(); // room -> the end of the work before

// Takes the next free number. If another server was faster, MongoDB refuses the number, and
// the one after it is tried.
const insert = async (room, values) => {
  await ChatMessage.prepare();
  let last = lastSeqs.get(room) ?? (await lastSeqOf(room));
  for (let attempt = 1; ; attempt++) {
    try {
      const saved = await ChatMessage.create({ ...values, room, seq: last + 1 });
      lastSeqs.set(room, saved.seq);
      return publicMessage(saved);
    } catch (error) {
      lastSeqs.delete(room);
      if (error?.code !== DUPLICATE_KEY || attempt === ATTEMPTS) throw error;
      last = await lastSeqOf(room);
    }
  }
};

/**
 * Saves a message and then calls `onSaved` with it. This server saves the messages of a room
 * one after the other, so they are also sent in the order of their numbers.
 */
const saveMessage = (room, values, onSaved = () => {}) => {
  const work = (queues.get(room) ?? Promise.resolve()).then(async () => {
    const message = await insert(room, values);
    onSaved(message);
    return message;
  });
  const end = work.catch(() => {}).then(() => {
    if (queues.get(room) === end) queues.delete(room);
  });
  queues.set(room, end);
  return work;
};

/** The latest messages, or those after `since`. Both have the oldest first. */
const readMessages = async (room, since) => {
  if (since === undefined) {
    const latest = await ChatMessage.find({ room }).sort({ seq: -1 }).limit(RECENT).lean();
    return { messages: latest.reverse().map(publicMessage), hasMore: false };
  }
  const found = await ChatMessage.find({ room, seq: { $gt: since } })
    .sort({ seq: 1 })
    .limit(PAGE + 1)
    .lean();
  return { messages: found.slice(0, PAGE).map(publicMessage), hasMore: found.length > PAGE };
};

module.exports = { roomOf, saveMessage, readMessages };
