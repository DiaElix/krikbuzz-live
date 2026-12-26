// Decides whether a text from Gemini may be shown. It must not say anything that is not in the
// data it was given. If in doubt the answer is no, because there is always a text made in code.

const words = (text) => new Set(text.trim().split(/\s+/));

const NUMBER_WORDS = {
  zero: 0, nil: 0, one: 1, single: 1, two: 2, couple: 2, double: 2, twice: 2, pair: 2, three: 3,
  four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
  hundred: 100, century: 100, dozen: 12, half: 0.5, duck: 0, maiden: 0,
};
const isNumber = (token) => /^\d/.test(token);
const valueOf = (token) => (isNumber(token) ? Number(token) : NUMBER_WORDS[token] ?? null);

const plain = (text) =>
  text
    .normalize("NFKC")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u2010-\u2015]/g, "-");
// Words and numbers in order. "Saltmere's" is Saltmere, and "no-ball" is two words.
const tokensOf = (text) =>
  (plain(text).match(/\d+(?:[.,]\d+)*|\p{L}+(?:'\p{L}+)?/gu) ?? []).map((token) =>
    token.replace(/'s$/i, "").replace(/(?<=\d),(?=\d)/g, "")
  );
const small = (tokens) => tokens.map((token) => token.toLowerCase());

// ---- One line about one ball ----

// Words that do not say what happened. Any other word must be allowed for the event below.
// So a line cannot invent a shot, a place on the field, the crowd or another player.
const NEUTRAL = words(`
  a an the and as but by for from in into is it its of off on that this to up with at then there
  here he his him who they their against has have gets get got just well now again more what oh yes and
  ball delivery bowler batter bowls bowling delivers sends serves faces bat batting
  run runs extra extras add adds added adding score scores scored scoring total
  concedes conceding gives giving away allows facing comes good great fine superb brilliant lovely excellent
  big huge massive incredible nice solid lets while after credited facing`);
const DOT = "no dot scoreless fails quiet things tight keeps nothing zero nil without any denies denied";
const HIT = `hits hit hitting take taking takes taken picks collects makes off punches smashes smashed
  hammers hammered blasts blasted thumps slams cracks crunches powers launches finds earns grabs strike
  manages`;
const OUT = `out wicket gone departs dismissed dismisses falls strikes removes claims must go goes
  walks walk back breakthrough lost loses takes sent`;
const HOW = {
  bowled: "bowled",
  caught: "caught catch",
  lbw: "lbw leg before trapped",
  runOut: "run out short",
  stumped: "stumped",
  hitWicket: "hit wicket",
};
const BOWLERS_DO = words(`bowls delivers concedes gives strikes claims removes dismisses sends
  serves keeps denies`);
const BATTERS_DO = words(`hits picks collects makes scores smashes hammers blasts thumps slams
  cracks crunches powers launches finds earns grabs punches faces`);
const IS_OUT = words("is departs falls gone out walks goes dismissed caught lbw stumped bowled");

const allowedFor = ({ runs, extras, extraType, isWicket, wicketType }) => {
  const list = [];
  if (runs + extras === 0 && !isWicket) list.push(DOT);
  if (runs > 0) list.push(HIT);
  if (runs === 4) list.push("four boundary fence ropes");
  if (runs === 6) list.push("six maximum ropes over all way");
  if (extraType === "wide") list.push("wide strays line loses");
  if (extraType === "noBall") list.push("no oversteps");
  if (extraType === "bye") list.push("bye byes");
  if (extraType === "legBye") list.push("leg bye byes");
  if (isWicket) list.push(OUT, HOW[wicketType]);
  return words(list.join(" "));
};

// Returns why a line is refused, or null if it is fine. "ball" is as in GET .../balls.
const problemOfLine = (line, ball) => {
  if (typeof line !== "string" || line.trim() === "") return "empty";
  if (line.length > 160 || /[\n<>{}[\]@#*_\\/]/.test(line)) return "form";
  const { batter, bowler, runs, extras, extraType, isWicket, wicketType, dismissedPlayer } = ball;
  const all = runs + extras;
  const tokens = small(tokensOf(line));
  const text = ` ${tokens.join(" ")} `;
  const has = (...some) => some.some((word) => tokens.includes(word));

  const partsOf = (name) => small(tokensOf(name ?? ""));
  const names = new Set([batter, bowler, isWicket ? dismissedPlayer : ""].flatMap(partsOf));
  const numbers = new Set([runs, extras, all].filter((value) => value > 0));
  const allowed = allowedFor(ball);
  for (const token of tokens) {
    if (names.has(token) || allowed.has(token) || NEUTRAL.has(token)) continue;
    const value = valueOf(token);
    if (value === null) return "word";
    if (!numbers.has(value)) return "number";
  }

  // The line must say what happened...
  const says = (value) => tokens.some((token) => valueOf(token) === value);
  const isARun = / a run /.test(text) && !has("without");
  const isMissing =
    (isWicket && !has("out", "gone", "wicket", "departs", "dismissed", "dismisses", "falls", "caught", "stumped", "lbw", "bowled", "removes")) ||
    (runs === 4 && !says(4) && !has("boundary")) ||
    (runs === 6 && !says(6) && !has("maximum")) ||
    (runs > 0 && ![4, 6].includes(runs) && !says(runs) && !(runs === 1 && isARun)) ||
    (all === 0 && !isWicket && !has("dot", "no", "scoreless", "nothing", "zero", "nil", "without", "denies", "denied")) ||
    (extraType === "wide" && !has("wide")) ||
    (extraType === "noBall" && !text.includes(" no ball ")) ||
    (["bye", "legBye"].includes(extraType) && !has("bye", "byes")) ||
    (extraType === "legBye" && !has("leg"));
  if (isMissing || (all === 0 && isARun)) return "event";
  // ...without naming a fielder, whom the data does not know...
  if (/ (?:caught|catch|stumped|out) by /.test(text)) return "event";

  // ...and who did it.
  const after = (name) => tokens.filter((_, i) => i > 0 && tokens[i - 1] === partsOf(name).at(-1));
  const isSwapped =
    after(batter).some((word) => BOWLERS_DO.has(word)) ||
    after(bowler).some((word) => BATTERS_DO.has(word)) ||
    text.includes(` ${partsOf(batter).join(" ")} to ${partsOf(bowler)[0]} `) ||
    (!isWicket && after(bowler).some((word) => ["strikes", "claims", "takes"].includes(word)));
  if (isSwapped) return "role";
  if (isWicket) {
    if (dismissedPlayer !== batter && !has(partsOf(dismissedPlayer).at(-1))) return "role";
    const others = [batter, bowler].filter((name) => name !== dismissedPlayer);
    if (others.some((name) => after(name).some((word) => IS_OUT.has(word)))) return "role";
  }
  return null;
};

// ---- Answers and summaries made of facts ----

const UNITS = words(`run runs ball balls wicket wickets over overs four fours six sixes extra extras
  wide wides bye byes`);
// Words that may begin a sentence with a capital letter without being a name.
const STARTS = words(`the a an it its there they their he his she her this that these those so and
  but with in at on of for from after before by as yes no not currently right now both last top best
  wickets runs extras while also all only batting bowling`);
// Guesses, and what the balls of one match cannot show.
const GUESSES =
  /\b(?:will|likely|probably|expect\w*|predict\w*|favou?rites?|chances?|might|may|could|always|ever|career|records?|history|season|average)\b/i;
// These change the meaning so much that the fact must have them too.
const TELLING = words("not never lost won need needs tied highest lowest worst least most fewest");
const SAME = { needs: "need", highest: "top", most: "top" };
const EMPTY = words("the and for with are was has have off");

// Whether everything that this sentence says is in this one fact.
const isFromFact = (sentence, fact) => {
  const tokens = tokensOf(sentence);
  const source = small(tokensOf(fact));
  const known = new Set(source);

  // Numbers must be in the fact, in the same order, and belong to the same thing. So "30 runs
  // off 45 balls" is not taken for "45 runs off 30 balls".
  let from = 0;
  for (const [i, token] of tokens.entries()) {
    const word = token.toLowerCase();
    const value = isNumber(token) || !known.has(word) ? valueOf(word) : null;
    if (value === null) continue;
    const found = source.findIndex((other, at) => at >= from && isNumber(other) && Number(other) === value);
    if (found === -1) return false;
    const [unit, next] = [source[found + 1], tokens[i + 1]?.toLowerCase()];
    if (UNITS.has(next) && UNITS.has(unit) && unit !== next) return false;
    from = found + 1;
  }
  // A word with a capital letter is a name, unless it only begins the sentence.
  const areNamesRight = tokens.every((token, i) => {
    const word = token.toLowerCase();
    return !/^\p{Lu}/u.test(token) || known.has(word) || (i === 0 && (STARTS.has(word) || valueOf(word) !== null));
  });
  const own = small(tokens);
  const isToldRight = own.every((word) => !TELLING.has(word) || known.has(word) || known.has(SAME[word]));
  const isAboutIt = own.some((word) => (word.length > 2 || isNumber(word)) && known.has(word) && !EMPTY.has(word));
  return areNamesRight && isToldRight && isAboutIt;
};

/** Whether each sentence of a text repeats only what one of these facts says. */
const isFromFacts = (text, facts, maxLength = 400) => {
  if (typeof text !== "string" || text.trim() === "" || text.length > maxLength) return false;
  if (/[\n<>{}[\]@#*_\\]|https?:/.test(text) || GUESSES.test(text)) return false;
  const sentences = plain(text).trim().split(/(?<=[.!?;])\s+/);
  return sentences.every((sentence) => facts.some((fact) => isFromFact(sentence, fact)));
};

module.exports = { problemOfLine, isFromFacts };
