const latinLetterExpansions: Readonly<Record<string, string>> = {
  æ: "ae",
  œ: "oe",
  ø: "o",
  ß: "ss",
  þ: "th",
  ð: "d",
  đ: "d",
  ħ: "h",
  ı: "i",
  ł: "l",
  ŋ: "n",
  ŧ: "t",
};

const latinLetterExpansionPattern = new RegExp(
  `[${Object.keys(latinLetterExpansions).join("")}]`,
  "gu",
);

function foldToAscii(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(
      latinLetterExpansionPattern,
      (letter) => latinLetterExpansions[letter] ?? letter,
    );
}

export function slugify(text: string) {
  return foldToAscii(text)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function canonicalSpaceSlug(input: string): string {
  return input.trim().toLowerCase();
}
