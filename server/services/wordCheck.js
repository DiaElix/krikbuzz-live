// Finds abuse in English, Hindi and Hinglish without asking anyone. Chat uses it before
// Gemini, and alone if Gemini does not answer.
//
// It must be careful in both directions. Much cricket talk looks bad at first sight, such as
// "kill it", "maar dala", "gandi bowling" (bad bowling), "catch chod diya" and "catch chhut
// gaya" (dropped a catch), "chakka" (a six), "chinaman", or the names Cockburn and Harshit. So whole words are
// compared where a part of a word would be too much, and mild or unclear words are left to
// Gemini. A list can never know every insult.

// ---- Undoing disguises ----

const LOOKALIKES = new Map(
  Object.entries({
    // Cyrillic and Greek letters that look like Latin ones
    а: "a", в: "b", е: "e", ё: "e", и: "u", і: "i", ј: "j", к: "k", м: "m", н: "h", о: "o",
    р: "p", с: "c", ѕ: "s", т: "t", у: "y", х: "x", ԁ: "d", ո: "n",
    α: "a", β: "b", ε: "e", ι: "i", κ: "k", ν: "v", ο: "o", ρ: "p", τ: "t", υ: "u", χ: "x",
    ı: "i", ł: "l", ø: "o", đ: "d", ƒ: "f", ɡ: "g",
  })
);
const DIGITS = { 0: "o", 1: "i", 3: "e", 4: "a", 5: "s", 7: "t", "@": "a", $: "s" };

// Small letters, without accents, invisible characters and lookalikes.
const simplify = (text) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f\p{DI}\p{Cf}]/gu, "")
    .replace(/./gu, (letter) => LOOKALIKES.get(letter) ?? letter)
    // Hindi has several spellings for the same sound.
    .replace(/\u093c/g, "") // the dot below
    .replace(/\u0901/g, "\u0902")
    .replace(/[णन]्(?=[डद])/g, "\u0902")
    .replace(/([\u0900-\u097f])\1+/g, "$1");

// "4 off 2" stays as it is, but in "g4ndu" the digit stands for a letter.
const readDigits = (word, one) =>
  /[a-z]/.test(word)
    ? word
        .replace(/\d+$/, "") // "idiot99"
        .replace(/[03457@$]/g, (sign) => DIGITS[sign])
        .replace(/1/g, one)
        .replace(/(?<=[a-z])[!|](?=[a-z])/g, "i")
        .replace(/(?<=[a-z])\+(?=[a-z])/g, "t")
    : word;

const NOT_LETTERS = /[^\p{L}\p{M}\p{N}]+/gu;
// "f.u.c.k" is one word, but "nice,idiot" is two. Both ways of reading are checked.
const splitWords = (text, one) => {
  const words = text.split(/\s+/).map((word) => readDigits(word, one));
  const joined = words.map((word) => word.replace(NOT_LETTERS, "")).filter(Boolean);
  const pieces = words.flatMap((word) => word.split(NOT_LETTERS)).filter(Boolean);
  return [joined, pieces];
};

// "f u c k" and "मा द र": three or more very short pieces in a row.
const joinSpacedLetters = (words) => {
  const found = [];
  let run = [];
  for (const word of [...words, ""]) {
    if (/^(?:[a-z]|\p{L}\p{M}?)$/u.test(word)) {
      run.push(word);
    } else {
      if (run.length > 2) found.push(run.join(""));
      run = [];
    }
  }
  return found;
};

// ---- What counts as abuse ----

// "fuck" also finds "fuuuckk".
const long = (letters) => letters.replace(/[a-z]/g, "$&+");
const anyOf = (list) => list.trim().split(/\s+/).map(long).join("|");

// Bad wherever they are in a word. No ordinary word contains them.
const PARTS = new RegExp(
  [
    anyOf("fuck fcuk motherfk"),
    // chutiya and its spellings. "chutti" with two t is a holiday, and "choti" means small.
    "c+h+(?:u+|oo+)t(?:tt+)?(?:i+y*|y+)(?:a+|e+|u+|o+)",
    "(?:m+a+d+a*r+|m+a+d+e+r+|b+h*e+h*e*n+|b+h+a+i*n+|b+a+h+[ae]+n+)c+h*[ou]+d+",
    anyOf("bhosd bhosad bhonsd"),
    anyOf("bakchod"),
    anyOf("haramzad haramjad haramkhor"),
    "चूति(?:य|ए)|चुति(?:य|ए)|चोद|भोसड|हरामजाद|हरामखोर",
  ].join("|"),
  "u"
);

// Bad only as a whole word.
const NAMES_TOO = ["randi", "lund", "rundi"]; // also names of people, so allowed in a name
const WORDS = `
  asshole assholes arsehole arseholes bitch bitches bastard bastards cunt cunts whore whores
  slut sluts dickhead dickheads cocksucker cocksuckers wanker wankers twat twats
  retard retards retarded faggot faggots fagot kys
  gandu gaandu gandoo gaandoo gand gaand gandmasti chutmarike
  lauda lavda lawda loda lodu lavde lawde laude lund randi rundi randwa raand randibaaz
  harami haraami haramipana kamina kaminey kamine kameena kameene kutiya kuttiya
  bhadwa bhadwe bhadva bhadve bhadua jhatu jhaatu jhantu jhaat jhaant chinal chinaal
  bkl bsdk bhsdk tmkc mkc hijra hijda hijde katua katue katwa bhangi chamar`;
const WHOLE = new RegExp(
  `^(?:${anyOf(WORDS)}|(?:p+h+|f+)(?:[uv]+c*|c+[uv]*)k+(?:u+|e+r+s*|e+d+|i+n+g*|o+f+)?` +
    // Exact, because other letters make other words: Niger, pakki (sure), chhodu (leave)
    "|n+[i1]+gg+(?:e+r+|a+h*)s*|paki|pakis|chinki|chinkis|chodu|chudai|chudwa" +
    "|गांड[ुू]?|गांडमस्ती|चूत|लंड|लौड[ाेी]|लवड[ाेी]|रंडी|रांड|हरामी|कमीन[ाेी]|कुतिया|हिजड[ाेी]" +
    "|भडव[ाेी]|भडु[आए]|झां?टू?|मादरचोद|चुदाई)$",
  "u"
);

const INSULTS = `(?:${anyOf(`idiot idiots moron morons stupid dumb dumbass loser losers scum pathetic
  worthless trash garbage disgusting ugly fool imbecile`)}|piece of shit|shit|crap)`;
const HINDI_INSULTS =
  `(?:${anyOf(`bewakoof bewkoof bevkoof bewaqoof bewakuf gadha gadhe gadhey nalayak nikamma ghatiya
  kutta kutte kuttey suar suwar suwwar`)}` +
  "|बेवकूफ|गधा|गधे|गधी|नालायक|निकम्मा|निकमा|घटिया|कुता|कुते|कुत्ता|कुत्ते|सूअर|सुअर)";

// Several words. They are compared with the words of the message, with one space between.
const PHRASES = [
  // "you are an idiot", but not "you are watching a stupid shot"
  `(?:you|u|ur|youre|you re)(?: (?:are|r|all|guys|such|so|really|just|nothing|but|a|an|the|total|complete|bloody|big|absolute|utter|fat|old|freaking)){0,6} ${INSULTS}`,
  `${INSULTS} (?:you|u)(?: are)?$`,
  `^(?:idiots?|morons?|loser)$`,
  "(?:go|just|please|should|must)(?: and)? (?:die|kill (?:yourself|urself|your self))",
  "kill (?:yourself|urself|your self)",
  "hope (?:you|u|your \\w+|ur \\w+) (?:die|dies|get cancer|gets cancer)",
  // Not "we will kill your bowling" or "we will beat you"
  "(?:i|ill)(?: ll|ll| will| am going to| m going to|m gonna| m gonna| gonna| shall)* (?:kill|murder|rape|stab|shoot) (?:you|u|your (?:family|mother|sister|wife|kids))",
  "rape (?:you|u|your|her)",
  "dick head|mother f+ \\w+|son of a b",
  "ass hole",
  // "tu bewakoof hai"
  `(?:tu|tum|aap|tere|tera|teri|abe|abbe|saale|sale|oye)(?: (?:ek|to|toh|bhi|sab|log|bahut|bada|bade|kitna|kitne|hai|ho|sala|saala|saale|bilkul|number|1|one)){0,4} ${HINDI_INSULTS}`,
  "(?:mc bc|bc mc)",
  "(?:madar|mader|behen|bhen|behan|bahen|bahan|bhain|behn) (?:chod|chodd|chood|chot|ch0d|ke l\\w+|ka l\\w+|ki ch\\w+|ki gand)",
  "ma+a* (?:ki|ka) (?:ch\\w*t|bhos\\w*|aankh|ankh|lauda|loda)",
  "teri (?:ma+|ma+n|behen|bhen|behan|bahan) ki(?! (?:jai|kasam|dua|wajah|baat))",
  // "catch chhut gaya" is a dropped catch
  "(?<!catch )(?:chut|choot)(?! (?:ga|gy|ja|ra|ta|ti|te|na|ne|hi|bhi))",
  "(?:tu|ja|jaa|jaake|jake) mar ja+o*",
  // Not "tujhe chhakka maar dunga" (I will hit you for six)
  "(?:tujhe|tujhko|tumhe|tumhen|tumko|tereko|tere ko|tujhey)(?: (?:main|mai|mein|pakad ke|ghar aake|bahut))? (?:maar|mar|kaat) (?:dunga|doonga|dungi|dalunga|dalenge|daalunga|denge|daalenge|dalega)",
  "ja+n se ma+r",
  // The same in Hindi letters
  `(?:तू|तु|तुम|आप|अबे|साले|ओए|तेरा|तेरी)(?: (?:एक|तो|भी|सब|लोग|बहुत|बडा|बडे|कितना|है|हो|साला|साले|बिल्कुल)){0,4} ${HINDI_INSULTS}`,
  "(?:मादर|मदर|बहन|भेन|बहेन) (?:चोद|के ल\\S+)",
  "तेरी (?:मां|मा|बहन|भेन) की(?! (?:जय|कसम|दुआ|वजह|बात))",
  "(?:तू|तु|जा|जाके|जाकर) मर जा",
  "(?:तुझे|तुझको|तुम्हें|तुमको)(?: (?:मैं|पकड के|बहुत))? (?:मार|काट) (?:दूंगा|दूंगी|डालूंगा|देंगे|डालेंगे|दुंगा)",
  "जान से मार",
];
const PHRASE = new RegExp(`(?:^| )(?:${PHRASES.join("|")})(?= |$)`, "u");

// "f**k" and "ch*tiya": each star stands for one letter or two.
const STARRED = `
  fuck fucks fucker fucking fucked motherfucker bitch asshole bastard cunt chutiya chutiye
  madarchod bhenchod behenchod bhosdike bhosdi gandu gaandu gaand randi harami lauda lund`
  .trim()
  .split(/\s+/);
const isStarredAbuse = (word) => {
  if (/^f[*#]{2,}$/.test(word)) return true;
  const inner = word.replace(/^[^a-z]+|[^a-z]+$/g, "");
  if (!/^[a-z*#]*[*#][a-z*#]*$/.test(inner)) return false;
  if (inner.replace(/[*#]/g, "").length < 2) return false;
  const pattern = inner.replace(/[*#]+/g, (stars) => `[a-z]{1,${stars.length + 1}}`);
  const isLike = new RegExp(`^${pattern}$`);
  return STARRED.some((bad) => isLike.test(bad));
};

// Split in two: "fu ck", "chu tiya". Only what begins like one of these.
const SPLIT = new RegExp(
  `^(?:${anyOf("fuck")}|c+h+u+t+i+y+[ae]+|m+a+d+a+r+c+h+o+d+|b+h*e+h*e*n+c+h+o+d+|g+a+n+d+u+$|b+i+t+c+h+$|b+h+o+s+d+|चूतिय|मादरचोद|भोसड)`,
  "u"
);
const isSplitAbuse = (words) =>
  words.some((word, i) => i > 0 && words[i - 1].length > 1 && SPLIT.test(words[i - 1] + word));

/** Whether a text is certainly abusive. With `isName`, words that are also names may pass. */
const isAbusiveText = (text, { isName = false } = {}) => {
  const simple = simplify(text);
  if (simple.split(/\s+/).some((word) => isStarredAbuse(readDigits(word, "i")))) return true;
  for (const one of ["i", "l"]) {
    for (const words of splitWords(simple, one)) {
      const isBad = (word) =>
        PARTS.test(word) || (WHOLE.test(word) && !(isName && NAMES_TOO.includes(word)));
      if (words.some(isBad) || joinSpacedLetters(words).some(isBad)) return true;
      if (isSplitAbuse(words) || PHRASE.test(words.join(" "))) return true;
    }
  }
  return false;
};

module.exports = { isAbusiveText };
