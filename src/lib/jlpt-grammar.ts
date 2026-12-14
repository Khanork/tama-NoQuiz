import { QUIZ_BLANK_REGEX } from "@/lib/quiz-quality";
import type { JLPTLevel, QuizQuestion } from "@/types";

export interface JlptGrammarPattern {
  id: string;
  label: string;
  regex: RegExp;
}

export const N4_GRAMMAR_PATTERNS: readonly JlptGrammarPattern[] = [
  { id: "n4-younisuru", label: "〜ようにする / 〜ようになる", regex: /ように(?:し|す|なっ|なり|なる|でき)/u },
  { id: "n4-souda", label: "〜そうだ (様態・伝聞)", regex: /(?:い|き|し|ち|に|び|み|り|え|け|せ|て|ね|べ|め|れ|降|楽|難|寒|暑|高|安|おいし|美味し|面白|おもしろ|良さ|よさ|なさ)そう(?:だ|です|な|に)/u },
  { id: "n4-youda-mitai", label: "〜ようだ / 〜みたいだ", regex: /(?:よう(?:だ|です|な|に)|みたい(?:だ|です|な|に))/u },
  { id: "n4-rashii", label: "〜らしい", regex: /らしい|らしく/u },
  { id: "n4-temiru", label: "〜てみる", regex: /[てで](?:み(?:る|ます|た|ました|て|よう|たい)|見(?:る|ます|た|ました|て))/u },
  { id: "n4-teshimau", label: "〜てしまう", regex: /(?:[てで]しま(?:う|います|った|いました|って)|ちゃっ(?:た|て)|じゃっ(?:た|て))/u },
  { id: "n4-teoku", label: "〜ておく", regex: /[てで]お(?:く|きます|いた|いました|いて)/u },
  { id: "n4-giving-receiving", label: "〜てあげる / 〜てくれる / 〜てもらう", regex: /[てで](?:あげ(?:る|ます|た|ました)|くれ(?:る|ます|た|ました)|もら(?:う|います|った|いました)|いただ(?:く|きます|いた|いました)|くださ(?:る|います|った))/u },
  { id: "n4-conditional", label: "〜たら / 〜ば / 〜なら", regex: /(?:たら(?:[、,]|$)|(?:けれ|え|け|せ|て|ね|べ|め|れ)ば[、,]|なら[、,])/u },
  { id: "n4-concessive", label: "〜ても / 〜のに", regex: /(?:[てで]も[、,]|のに(?:[、,。]|$))/u },
  { id: "n4-potential", label: "可能形 / 〜ことができる", regex: /(?:ことができ|話せ(?:る|ます|ない)|読め(?:る|ます|ない)|書け(?:る|ます|ない)|行け(?:る|ます|ない)|飲め(?:る|ます|ない)|買え(?:る|ます|ない)|泳げ(?:る|ます|ない)|作れ(?:る|ます|ない)|使え(?:る|ます|ない)|食べられ|見られ)/u },
  { id: "n4-passive-causative", label: "受身・使役", regex: /(?:され(?:る|ます|た|ました|ない|て)|させ(?:る|ます|た|ました|ない|て)|[あかさたなはまやらわがざだばぱ]れ(?:る|ます|た|ました|ない|て)|[あかさたなはまやらわがざだばぱ]せ(?:る|ます|た|ました|ない|て))/u },
  { id: "n4-modality", label: "〜かもしれない / 〜はずだ", regex: /(?:かもしれ(?:ない|ません)|はず(?:だ|です|が)|に(?:ちがい|違い)(?:ない|ありません))/u },
  { id: "n4-intention-decision", label: "〜つもり / 〜ことにする / 〜ことになる", regex: /(?:つもり(?:だ|です)|予定(?:だ|です)|ことに(?:し|す|なっ|なり|なる))/u },
  { id: "n4-nagara", label: "〜ながら", regex: /ながら/u },
  { id: "n4-sugiru", label: "〜すぎる", regex: /すぎ(?:る|ます|た|ました|て)/u },
  { id: "n4-yasui-nikui", label: "〜やすい / 〜にくい", regex: /(?:やす|にく)(?:い|かった|く|くて)/u },
  { id: "n4-prohibition-non-obligation", label: "〜てはいけない / 〜なくてもいい", regex: /(?:[てで]は(?:いけ|だめ|なりません)|なくても(?:いい|かまわない|大丈夫))/u },
  { id: "n4-tameni", label: "〜ために", regex: /ために/u },
  { id: "n4-experience-tari", label: "〜たことがある / 〜たり〜たり", regex: /(?:[ただ]ことが(?:あり|ある|ない|ありません)|[ただ]り.+[ただ]り)/u },
  { id: "n4-tokoro-bakari", label: "〜ところだ / 〜ばかりだ", regex: /(?:ところ(?:だ|です)|ばかり(?:だ|です))/u },
  { id: "n4-tehoshii", label: "〜てほしい", regex: /[てで](?:ほし|欲し)(?:い|かった|く)/u },
  { id: "n4-keigo", label: "敬語 (お〜になる・いらっしゃる・おっしゃる等)", regex: /(?:いらっしゃ|おっしゃ|ご存じ|ご覧|召し上が|お[\u4e00-\u9fff]+にな(?:る|り|っ)|お[\u4e00-\u9fff]+ください)/u },
];

export const N3_GRAMMAR_PATTERNS: readonly JlptGrammarPattern[] = [
  ...N4_GRAMMAR_PATTERNS,
  { id: "n3-wake", label: "〜わけだ / 〜わけではない", regex: /わけ(?:だ|です|では|じゃ|には)/u },
  { id: "n3-koto-ni", label: "〜ことになっている / 〜ことにしている", regex: /ことに(?:なって|して)い/u },
  { id: "n3-kawari-ni", label: "〜かわりに / 〜おかげで / 〜せいで", regex: /(?:かわりに|代わりに|おかげで|お陰で|せいで)/u },
  { id: "n3-toshite", label: "〜として / 〜について / 〜にとって / 〜によって", regex: /(?:として|にとって|によって|に関して|に対して)/u },
  { id: "n3-uchi-ni", label: "〜うちに / 〜最中に / 〜たびに", regex: /(?:うちに|最中に|たびに|途中に)/u },
  { id: "n3-beki", label: "〜べきだ / 〜ざるを得ない / 〜きり", regex: /(?:べき(?:だ|です|では)|っぱなし|がち(?:だ|です))/u },
];

export function detectRequestedJlptLevel(
  request: string,
  title?: string
): JLPTLevel | null {
  const combined = `${request} ${title ?? ""}`.normalize("NFKC").toUpperCase();
  const match = combined.match(/\bN([1-5])\b/);
  if (!match) return null;
  return `N${match[1]}` as JLPTLevel;
}

export function getRecommendedGrammarHintForLevel(level: JLPTLevel): string | null {
  if (level === "N4") {
    return "N4 grammar targets (use at least 3 distinct patterns, NOT just N5 昨日〜ました): 〜ようにする/ようになる, 〜そうだ (looks like/heard), 〜てみる, 〜てしまう, 〜ておく, 〜てあげる/てくれる/てもらう, 〜たら/〜ば/〜なら, 〜ても/〜のに, 可能形/〜ことができる, 受身/使役, 〜かもしれない/〜はずだ, 〜すぎる, 〜やすい/にくい, 〜ながら, 敬語.";
  }
  if (level === "N3") {
    return "N3 grammar targets (use at least 3 distinct N3 patterns): 〜わけではない, 〜おかげで/〜せいで, 〜かわりに, 〜にとって/〜によって/〜として, 〜うちに/〜たびに, 〜べきだ, 〜がちだ, 〜っぱなし, 〜ように言う/頼む.";
  }
  return null;
}

export interface QuizJlptCoverageReport {
  targetLevel: JLPTLevel;
  matchedQuestionCount: number;
  totalQuestions: number;
  recommendedMinimum: number;
  meetsMinimumCoverage: boolean;
  matchedPatternsByQuestion: Array<{
    index: number;
    filledSentence: string;
    patterns: string[];
  }>;
}

function fillPromptWithAnswer(prompt: string, correctAnswer: string): string {
  QUIZ_BLANK_REGEX.lastIndex = 0;
  if (QUIZ_BLANK_REGEX.test(prompt)) {
    QUIZ_BLANK_REGEX.lastIndex = 0;
    return prompt.replace(QUIZ_BLANK_REGEX, correctAnswer);
  }
  return `${prompt} ${correctAnswer}`;
}

export function evaluateQuizJlptLevelCoverage(
  questions: readonly Pick<QuizQuestion, "prompt" | "correctAnswer">[],
  targetLevel: JLPTLevel
): QuizJlptCoverageReport {
  const patterns =
    targetLevel === "N4"
      ? N4_GRAMMAR_PATTERNS
      : targetLevel === "N3"
        ? N3_GRAMMAR_PATTERNS
        : [];

  const totalQuestions = questions.length;
  if (patterns.length === 0 || totalQuestions === 0) {
    return {
      targetLevel,
      matchedQuestionCount: totalQuestions,
      totalQuestions,
      recommendedMinimum: 0,
      meetsMinimumCoverage: true,
      matchedPatternsByQuestion: questions.map((q, index) => ({
        index,
        filledSentence: fillPromptWithAnswer(q.prompt, q.correctAnswer),
        patterns: [],
      })),
    };
  }

  const matchedPatternsByQuestion = questions.map((q, index) => {
    const filledSentence = fillPromptWithAnswer(q.prompt, q.correctAnswer);
    const matched = patterns
      .filter((pattern) => pattern.regex.test(filledSentence))
      .map((pattern) => pattern.label);
    return { index, filledSentence, patterns: matched };
  });

  const matchedQuestionCount = matchedPatternsByQuestion.filter(
    (entry) => entry.patterns.length > 0
  ).length;
  const recommendedMinimum = Math.ceil(totalQuestions * 0.6);

  return {
    targetLevel,
    matchedQuestionCount,
    totalQuestions,
    recommendedMinimum,
    meetsMinimumCoverage: matchedQuestionCount >= recommendedMinimum,
    matchedPatternsByQuestion,
  };
}
