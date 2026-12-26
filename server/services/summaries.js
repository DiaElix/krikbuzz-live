// The summary of each innings that has ended: a short text and exactly 3 highlights.
const mongoose = require("mongoose");
const InningsSummary = require("../models/InningsSummary");
const Match = require("../models/Match");
const describeError = require("../utils/describeError");
const { DEMO } = require("./balls");
const { gemini } = require("./gemini");
const { takeCall } = require("./aiBudget");
const { factsOf, loadMatchData } = require("./facts");
const { isFromFacts } = require("./checkText");

const TIMEOUT = 12000; // nobody waits for it
const DUPLICATE_KEY = 11000;
const TOPICS = [
  ...["score", "runRate", "topScorer", "bestBowler", "bestPartnership", "boundaries", "extras"],
  "wickets",
];

const INSTRUCTION = `You write the summary of a cricket innings that has just ended.
The input is a JSON object with "facts", a list of sentences. Write "summary": two short, lively
sentences, and "highlights": exactly 3 short sentences about three different facts. Each sentence must
repeat what one fact says, with its names and digits unchanged. Do not combine facts in a sentence, do
not calculate or compare, and do not add anything that is not in the facts.`;
const SCHEMA = {
  type: "OBJECT",
  properties: {
    summary: { type: "STRING" },
    highlights: { type: "ARRAY", items: { type: "STRING" }, minItems: 3, maxItems: 3 },
  },
  required: ["summary", "highlights"],
};

const factsAbout = (facts, number) =>
  TOPICS.flatMap((topic) => facts.filter(({ id }) => id === `${topic}${number}`)).map(({ text }) => text);

const fromCode = ([score, runRate, topScorer, bestBowler, bestPartnership]) => ({
  summary: [score, runRate].join(" "),
  highlights: [topScorer, bestBowler, bestPartnership],
  source: "template",
});

const isGood = ({ summary, highlights } = {}, facts) =>
  isFromFacts(summary, facts) &&
  Array.isArray(highlights) &&
  highlights.length === 3 &&
  new Set(highlights).size === 3 &&
  highlights.every((highlight) => isFromFacts(highlight, facts, 200));

const publicSummary = ({ matchId, team, inningsNumber, summary, highlights, source }) => ({
  matchId,
  team,
  inningsNumber,
  summary,
  highlights,
  source,
});

/** Saves the summary once for all servers: first the one made in code, then Gemini's. */
const writeSummary = async (data, number, { ask = gemini.ask, take = takeCall, useAi = true } = {}) => {
  const facts = factsAbout(factsOf(data), number);
  const _id = `${data.id}:${number}`;
  try {
    await InningsSummary.create({ _id, match: data.id, inningsNumber: number, ...fromCode(facts) });
  } catch (error) {
    if (error?.code === DUPLICATE_KEY) return; // another server writes it
    throw error;
  }
  if (!useAi || !(await take("summary"))) return;
  const reply = await ask({ instruction: INSTRUCTION, data: { facts }, schema: SCHEMA, timeout: TIMEOUT, maxTokens: 500 });
  if (!isGood(reply, facts)) return;
  const { summary, highlights } = reply;
  await InningsSummary.updateOne({ _id }, { $set: { summary, highlights, source: "ai" } });
};

// The innings of one match that have ended. One that was never saved is made in code.
const readOfMatch = async (id) => {
  const data = await loadMatchData(id);
  if (!data) return null;
  const saved = await InningsSummary.find({ match: data.id }).lean();
  const facts = factsOf(data);
  return data.innings
    .filter(({ isOver, balls }) => isOver && balls.some(({ isLegalDelivery }) => isLegalDelivery))
    .map(({ number, batting }) =>
      publicSummary({
        ...(saved.find(({ inningsNumber }) => inningsNumber === number) ?? {
          inningsNumber: number,
          ...fromCode(factsAbout(facts, number)),
        }),
        matchId: data.id,
        team: batting,
      })
    );
};

/**
 * The summaries of a match, oldest first, or null if there is no such match. The next demo match
 * starts right after the last one. So "demo" also gives those of the match before, until the
 * first innings of the new one has ended. Otherwise nobody could read the last summary.
 */
const readSummaries = async (id) => {
  if (id !== DEMO) return readOfMatch(id);
  const [current, before] = await Match.find({ isDemo: true, seqOffset: { $gte: 0 } })
    .sort({ seqOffset: -1 })
    .limit(2)
    .select("_id")
    .lean();
  if (!current) return [];
  const own = await readOfMatch(current._id);
  return own.length > 0 || !before ? own : readOfMatch(before._id);
};

// Looks after each group of balls whether an innings has ended. It never fails.
const createSummarizer = ({ logError = (line) => console.error(line), ...options } = {}) => {
  const seen = new Set(); // innings that this server has dealt with
  return async (id, { useAi }) => {
    try {
      if (mongoose.connection.readyState !== 1) return;
      const data = await loadMatchData(id);
      for (const { number, isOver } of data?.innings ?? []) {
        const key = `${id}:${number}`;
        if (!isOver || seen.has(key)) continue;
        seen.add(key);
        await writeSummary(data, number, { ...options, useAi });
      }
    } catch (error) {
      // The one made in code is saved already, or readSummaries makes it.
      // During a shutdown, the database may have been closed while Gemini was still writing.
      const isClosed = mongoose.connection.readyState !== 1;
      if (error?.name !== "GeminiError" && !isClosed) logError(`Innings summary: ${describeError(error)}`);
    }
  };
};

module.exports = { readSummaries, createSummarizer, writeSummary, factsAbout, isGood };
