/**
 * Reads the answers people type to a lead form's questions, the way they
 * really write them in a DM: a phone number inside a sentence, an amount with
 * a currency sign, digits in their own script.
 */

/** The zero of every digit script in use on Instagram in India, plus Arabic and full-width digits. */
const DIGIT_ZEROS = [
  0x0660, 0x06f0, 0x0966, 0x09e6, 0x0a66, 0x0ae6, 0x0b66, 0x0be6, 0x0c66, 0x0ce6, 0x0d66, 0xff10,
];

function withPlainDigits(text: string): string {
  return text.replace(/\p{Nd}/gu, (digit) => {
    const code = digit.codePointAt(0)!;
    const zero = DIGIT_ZEROS.find((start) => code >= start && code <= start + 9);
    return zero === undefined ? digit : String(code - zero);
  });
}

/** Digits with what people put between them; a slash or a comma starts something else. */
const DIGIT_RUN = /\+?\s?\(?\d(?:[\s().\u2010-\u2015-]*\d)*/g;
/** An Indian mobile number, with or without +91 or 0 in front. */
const INDIAN_MOBILE = /(?<!\d)(?:(\+)?\s?(91)[\s-]*|(0))?([6-9]\d{4})[\s-]?(\d{5})(?!\d)/;
const DATE_LIKE = /^\d{1,2}[\s.\u2010-\u2015-]\d{1,2}[\s.\u2010-\u2015-](?:\d{2}|\d{4})$|^\d{4}[\s.\u2010-\u2015-]\d{1,2}[\s.\u2010-\u2015-]\d{1,2}$/;

/**
 * One phone number out of a message: 7 to 15 digits, which covers local
 * numbers through E.164, with a leading + kept. "call after 6pm on 98765
 * 43210" gives the number alone, and a date is not a number. With two numbers
 * in one message the first is taken.
 */
export function extractPhoneNumber(text: string): string | undefined {
  const plain = withPlainDigits(text);
  const runs = [...plain.matchAll(DIGIT_RUN)]
    .map(([run]) => run.trim())
    .filter((run) => !DATE_LIKE.test(run));
  // A number somebody wrote with its country code says exactly what it is.
  const international = runs.find((run) => run.startsWith("+") && !/^\+\s?91/.test(run) && isPhoneLength(run));
  if (international) return `+${digitsOf(international)}`;

  const mobile = INDIAN_MOBILE.exec(plain);
  if (mobile) {
    const [, plus, countryCode, zero, first, last] = mobile;
    return `${plus ?? ""}${countryCode ?? zero ?? ""}${first}${last}`;
  }
  const other = runs.find(isPhoneLength);
  return other && `${other.startsWith("+") ? "+" : ""}${digitsOf(other)}`;
}

function digitsOf(run: string): string {
  return run.replace(/\D/g, "");
}

function isPhoneLength(run: string): boolean {
  const { length } = digitsOf(run);
  return length >= 7 && length <= 15;
}

const MULTIPLIERS: Record<string, number> = {
  k: 1_000, thousand: 1_000, hazar: 1_000, hazaar: 1_000, hajar: 1_000, "हज़ार": 1_000, "हजार": 1_000,
  lakh: 100_000, lakhs: 100_000, lac: 100_000, lacs: 100_000, "लाख": 100_000,
  crore: 10_000_000, crores: 10_000_000, cr: 10_000_000, "करोड़": 10_000_000,
};
const MULTIPLIER_WORDS = Object.keys(MULTIPLIERS).map((word) => word.normalize("NFC")).sort((a, b) => b.length - a.length);
/** 5000, 5,000, 5,00,000 or 12.5, then perhaps "k", "lakh" or "crore", then perhaps a currency. */
const AMOUNT = new RegExp(
  String.raw`(?<![\p{L}\p{N}.,])(\d{1,3}(?:,\d{2,3})+|\d+)(\.\d{1,4})?(?:\s?(${MULTIPLIER_WORDS.join("|")}))?(?:\s?(?:rs|inr|rupees?|/-|₹|%))?(?![\p{L}\p{M}\p{N}])`,
  "giu",
);

/**
 * One number out of a message, as plain digits: "₹5,000", "Rs. 5000/-", "50k",
 * "2 lakh" and "about 50 people" all have one. Two numbers, a time or a
 * negative number are not an answer.
 */
export function extractNumber(text: string): string | undefined {
  const plain = withPlainDigits(text).normalize("NFC").trim();
  if (/^\d{1,15}(\.\d{1,4})?$/.test(plain)) return plain;
  if (/^[-\u2212]\d/.test(plain)) return undefined;
  const readable = plain.replace(/(₹|\$|€|£|(?<!\p{L})(?:rs|inr)\.?)(?=\s?\d)/giu, " ");
  const amounts = [...readable.matchAll(AMOUNT)];
  // Every digit has to belong to the one amount, or the message says more than one thing.
  if (amounts.length !== 1 || digitsOf(readable) !== digitsOf(amounts[0][0])) return undefined;
  const [, whole, fraction = "", multiplier] = amounts[0];
  const digits = whole.replaceAll(",", "");
  if (digits.length > 15) return undefined;
  if (!multiplier) return `${digits}${fraction}`;
  const value = Number(`${digits}${fraction}`) * MULTIPLIERS[multiplier.toLowerCase()];
  return value < 1e15 ? String(Math.round(value * 10_000) / 10_000) : undefined;
}
