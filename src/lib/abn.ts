/**
 * Australian Business Numbers. An ABN is 11 digits whose first two are check digits, so a misread or made-up number is
 * nearly always caught by the checksum (the ATO's published method: take 1 from the first digit, multiply the digits by
 * the weights 10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19 and the sum must divide by 89).
 */

const WEIGHTS = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19];

function checksumOk(digits: string): boolean {
  if (!/^\d{11}$/.test(digits)) return false;
  if (digits[0] === "0") return false; // the two check digits run from 10 to 99, so a real ABN never starts with 0
  let sum = 0;
  for (let i = 0; i < 11; i++) sum += (Number(digits[i]) - (i === 0 ? 1 : 0)) * WEIGHTS[i];
  return sum % 89 === 0;
}

/**
 * The 11 digits of an ABN as printed ("ABN: 51 824 753 556", "51-824-753-556"), or null when the text does not hold
 * exactly one 11-digit number. Says nothing about whether the number is a real ABN: see isValidAbn.
 */
export function normaliseAbn(s: string | null | undefined): string | null {
  if (typeof s !== "string") return null;
  // runs of digits held together only by spaces, dots and dashes, so a phone number or ACN beside the ABN stays separate
  const runs = s.match(/\d(?:[\s. –-]*\d)*/g);
  if (!runs) return null;
  const found = Array.from(new Set(runs.map((r) => r.replace(/\D/g, "")).filter((d) => d.length === 11)));
  if (found.length === 1) return found[0];
  if (found.length > 1) {
    // two different 11-digit numbers: only take one when exactly one of them passes the checksum
    const valid = found.filter(checksumOk);
    return valid.length === 1 ? valid[0] : null;
  }
  return null;
}

/** True when the text holds an 11-digit number that passes the ABN checksum. */
export function isValidAbn(s: string | null | undefined): boolean {
  const digits = normaliseAbn(s);
  return digits !== null && checksumOk(digits);
}

/** An ABN the way it is normally written, "51 824 753 556". Text that is not 11 digits comes back trimmed, unchanged. */
export function formatAbn(s: string | null | undefined): string {
  const digits = normaliseAbn(s);
  if (!digits) return (s ?? "").trim();
  return `${digits.slice(0, 2)} ${digits.slice(2, 5)} ${digits.slice(5, 8)} ${digits.slice(8)}`;
}
