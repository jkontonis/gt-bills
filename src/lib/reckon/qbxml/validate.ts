/**
 * Checks a request against the AU qbXML 6.1 element specs before it goes anywhere near Reckon.
 *
 * qbXML is unforgiving: one element out of order, one name too long, and the desktop SDK rejects the request (or, for
 * a structural mistake, the whole document, which the Hosted API reports as an HTTP 500). There are no Reckon
 * credentials to try things against, so this validator is the safety net: every builder's output must pass it, and
 * the fake company file runs it on everything it is handed.
 *
 * `validateRequest` returns plain sentences, each starting with the path of the element it is about, for example
 *   BillAddRq/BillAdd/RefNumber: "INV-0000000000000000001" is 23 characters long; Reckon allows 20 at most.
 */

import type { XmlNode } from "./types";
import { XmlSyntaxError } from "./errors";
import { isIsoDate, isQbDateTime } from "./amounts";
import { isGroup, requestSpec, REQUEST_NAMES, type QbType, type SpecElement, type SpecParticle } from "./spec";
import { codePointName, findNonXmlChar, isXmlChar, parseXmlDocument, QBXML_VERSION, type OnError } from "./xml";

export type ProblemKind =
  | "unknown-request" // not a request this app knows
  | "unknown-element" // an element qbXML 6.1 (AU) does not have in this place
  | "order" // a known element in the wrong position
  | "missing" // a required element (or one of a required choice) is not there
  | "too-many" // more occurrences than allowed
  | "choice" // two branches of an either/or used together
  | "max-length" // text longer than the field holds
  | "enum" // a value outside the fixed list
  | "format" // text that is not a valid amount, date, boolean ..., or a count below the least that makes sense
  | "character" // a character XML cannot carry, which would be dropped from the document on its way out
  | "content" // text where child elements belong, or the reverse
  | "attribute"; // an attribute the element does not take

export interface RequestProblem {
  kind: ProblemKind;
  /** Path of the element the problem is on, e.g. `BillAddRq/BillAdd/ExpenseLineAdd[2]/Amount`. */
  path: string;
  /** The element (or attribute) name the problem is about. */
  element: string;
  /** For `format`, `enum` and `max-length`: the type the value should have had, and the value. */
  valueType?: QbType;
  value?: string;
  /** The whole problem as one sentence, path first. */
  message: string;
}

// ---------------------------------------------------------------------------------------------------------------------
// Content models
// ---------------------------------------------------------------------------------------------------------------------
interface ChildRule {
  spec: SpecElement;
  /** Position in the content model. Branches of a repeating choice share one position: they may be mixed freely. */
  order: number;
  /** Whether more than one of this element can appear under the parent at all. */
  repeats: boolean;
}

const MODELS = new WeakMap<SpecElement, Map<string, ChildRule>>();

function contentModel(spec: SpecElement): Map<string, ChildRule> {
  let model = MODELS.get(spec);
  if (model) return model;
  const built = new Map<string, ChildRule>();
  let next = 0;
  const visit = (particle: SpecParticle, shared: number | null): void => {
    if (!isGroup(particle)) {
      built.set(particle.name, { spec: particle, order: shared ?? next++, repeats: shared !== null || particle.max !== 1 });
    } else if (particle.group === "choice" && particle.max === null) {
      const position = shared ?? next++;
      for (const child of particle.children) visit(child, position);
    } else {
      for (const child of particle.children) visit(child, shared);
    }
  };
  for (const particle of spec.children ?? []) visit(particle, null);
  model = built;
  MODELS.set(spec, model);
  return model;
}

function describe(particle: SpecParticle): string {
  if (!isGroup(particle)) return particle.name;
  const inner = particle.children.map(describe).join(particle.group === "choice" ? " | " : ", ");
  return `(${inner})`;
}

function firstPresent(particle: SpecParticle, counts: Map<string, number>): string | null {
  if (!isGroup(particle)) return (counts.get(particle.name) ?? 0) > 0 ? particle.name : null;
  for (const child of particle.children) {
    const found = firstPresent(child, counts);
    if (found) return found;
  }
  return null;
}

/** Whether a content model can be satisfied by nothing at all. */
function canBeEmpty(particle: SpecParticle): boolean {
  if (!isGroup(particle)) return particle.min === 0;
  if (particle.group === "sequence") return particle.children.every(canBeEmpty);
  // In a choice the OSR marks each branch optional because any one of them may be the one left out. Picking a branch
  // that is a single element means writing it at least once, so only a sequence branch can really be empty.
  return particle.min === 0 || particle.children.some((c) => isGroup(c) && c.group === "sequence" && canBeEmpty(c));
}

function times(n: number): string {
  return n === 1 ? "once" : `${n} times`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------------------------------------------------
const ID = /^[0-9A-Fa-f]{1,24}-[0-9]{1,16}$/;
const GUID = /^(0|\{[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\})$/;

const FORMATS: Partial<Record<QbType, { test: (v: string) => boolean; expected: string }>> = {
  IDTYPE: { test: (v) => ID.test(v), expected: "a Reckon ID such as 80000009-1643949500" },
  AMTTYPE: { test: (v) => /^-?\d{1,13}(\.\d{1,2})?$/.test(v), expected: "an amount with at most two decimals and no separators, such as 1234.50 or -12.05" },
  DATETYPE: { test: isIsoDate, expected: "a real date written yyyy-mm-dd" },
  DATETIMETYPE: { test: isQbDateTime, expected: "a date and time such as 2026-07-01T09:30:00+10:00 (or a date, yyyy-mm-dd)" },
  // Reckon's release note of 22 June 2021 spells out that a boolean "can be 1/true or 0/false"
  BOOLTYPE: { test: (v) => v === "true" || v === "false" || v === "1" || v === "0", expected: "true or false" },
  INTTYPE: { test: (v) => /^-?\d{1,9}$/.test(v), expected: "a whole number" },
  QUANTYPE: { test: (v) => /^-?\d{1,13}(\.\d{1,5})?$/.test(v), expected: "a plain number with at most five decimals, such as 12 or 0.25" },
  PRICETYPE: { test: (v) => /^-?\d{1,13}(\.\d{1,5})?$/.test(v), expected: "a plain number with at most five decimals, such as 4.125" },
  PERCENTTYPE: { test: (v) => /^-?\d{1,6}(\.\d{1,5})?%?$/.test(v), expected: "a percentage such as 10 or 12.5" },
  GUIDTYPE: { test: (v) => GUID.test(v), expected: "0 or a GUID in braces, such as {6B063959-81B0-4622-85D6-F548C8CCB517}" },
  FLOATTYPE: { test: (v) => /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(v), expected: "a number" },
};

const TYPE_WORDS: Partial<Record<QbType, string>> = {
  IDTYPE: "ID",
  AMTTYPE: "amount",
  DATETYPE: "date",
  DATETIMETYPE: "date and time",
  BOOLTYPE: "true/false value",
  INTTYPE: "whole number",
  QUANTYPE: "quantity",
  PRICETYPE: "price",
  PERCENTTYPE: "percentage",
  GUIDTYPE: "GUID",
  FLOATTYPE: "number",
};

/**
 * The least a whole-number element may hold, where qbXML's INTTYPE would take less but no request can mean it.
 * MaxReturned: "at most none" (or a negative count) is never what a caller wants, and what Reckon answers to it is not
 * documented; the fake company file used to answer "nothing matched", which reads as "there is no such bill".
 */
const MIN_VALUE: Record<string, number> = { MaxReturned: 1 };

/**
 * Checks one value against a qbXML value type. Returns null when the text is a valid value of that type, otherwise
 * a description of what the type needs. Types with no fixed format (STRTYPE, ENUMTYPE, Aggregate) always pass here;
 * their length and allowed values depend on the element and are checked by `inspectRequest`.
 */
export function valueFormatProblem(type: QbType, text: string): string | null {
  const format = FORMATS[type];
  return format && !format.test(text) ? format.expected : null;
}

/** A value quoted in a problem. Characters XML cannot carry are shown as U+FFFD so the sentence can be stored and displayed. */
function shown(value: string): string {
  let safe = value;
  if (findNonXmlChar(value) !== null) {
    safe = "";
    for (const ch of value) safe += isXmlChar(ch.codePointAt(0) as number) ? ch : "\uFFFD";
  }
  return safe.length > 60 ? `"${safe.slice(0, 57)}..."` : `"${safe}"`;
}

// ---------------------------------------------------------------------------------------------------------------------
// The walk
// ---------------------------------------------------------------------------------------------------------------------
function checkElement(spec: SpecElement, node: XmlNode, path: string, isRequest: boolean, out: RequestProblem[]): void {
  const add = (kind: ProblemKind, element: string, text: string, extra: Partial<RequestProblem> = {}): void => {
    out.push({ kind, path, element, message: `${path}: ${text}`, ...extra });
  };

  const allowed = new Set(spec.attributes ?? []);
  if (isRequest) allowed.add("requestID");
  for (const [key, value] of Object.entries(node.attrs ?? {})) {
    if (!allowed.has(key)) {
      const takes = allowed.size > 0 ? `; it takes only ${[...allowed].join(", ")}` : "; it takes no attributes";
      add("attribute", key, `attribute "${key}" is not allowed on <${spec.name}>${takes}.`);
    }
    const stray = typeof value === "string" ? findNonXmlChar(value) : null;
    if (stray !== null) {
      add("character", key, `attribute "${key}" of <${spec.name}> holds a character XML cannot carry (${codePointName(stray)}); it would be dropped on the way to Reckon.`, { value });
    }
  }

  const kids = node.children ?? [];
  const text = node.text ?? "";

  if (spec.type !== "Aggregate") {
    if (kids.length > 0) {
      add("content", spec.name, `<${spec.name}> holds a value, so it must contain text, not child elements (found <${kids[0].name}>).`);
      return;
    }
    // The serialiser leaves such a character out, so the document sent would not say what this element says.
    const stray = findNonXmlChar(text);
    if (stray !== null) {
      add("character", spec.name, `${shown(text)} holds a character XML cannot carry (${codePointName(stray)}); it would be dropped on the way to Reckon, so <${spec.name}> would not arrive as written.`, {
        valueType: spec.type,
        value: text,
      });
      return;
    }
    const format = FORMATS[spec.type];
    if (format && !format.test(text)) {
      const what = text === "" ? "is empty" : `${shown(text)} is not a valid ${TYPE_WORDS[spec.type] ?? "value"}`;
      add("format", spec.name, `${what}; <${spec.name}> needs ${format.expected}.`, { valueType: spec.type, value: text });
      return;
    }
    const least = spec.type === "INTTYPE" ? MIN_VALUE[spec.name] : undefined;
    if (least !== undefined && Number(text) < least) {
      add("format", spec.name, `${shown(text)} is too low; <${spec.name}> needs a whole number of ${least} or more.`, { valueType: spec.type, value: text });
      return;
    }
    if (spec.type === "ENUMTYPE" && !(spec.enum ?? []).includes(text)) {
      const list = spec.enum ?? [];
      const options = list.length <= 12 ? list.join(", ") : `${list.slice(0, 12).join(", ")}, ...`;
      add("enum", spec.name, `${shown(text)} is not one of the values <${spec.name}> accepts (${options}).`, { valueType: spec.type, value: text });
      return;
    }
    // counted in UTF-16 units, which is never less than the number of characters: we may refuse a string Reckon
    // would just fit, never the other way round
    if (spec.maxLength !== undefined && text.length > spec.maxLength) {
      add("max-length", spec.name, `${shown(text)} is ${text.length} characters long; Reckon allows ${spec.maxLength} at most in <${spec.name}>.`, {
        valueType: spec.type,
        value: text,
      });
    }
    return;
  }

  if (text.trim() !== "") {
    add("content", spec.name, `<${spec.name}> must contain child elements, not text (found ${shown(text.trim())}).`);
  }

  const model = contentModel(spec);
  const counts = new Map<string, number>();
  let lastOrder = -1;
  let lastName = "";
  const complained = new Set<string>();
  for (const kid of kids) {
    const rule = model.get(kid.name);
    if (!rule) {
      const near = [...model.keys()].find((k) => k.toLowerCase() === kid.name.toLowerCase());
      const hint = near ? ` Element names are case-sensitive: did you mean <${near}>?` : "";
      add("unknown-element", kid.name, `<${kid.name}> is not an element of <${spec.name}> in qbXML ${QBXML_VERSION} (AU).${hint}`);
      continue;
    }
    const seen = (counts.get(kid.name) ?? 0) + 1;
    counts.set(kid.name, seen);
    if (rule.order < lastOrder) {
      if (!complained.has(kid.name)) {
        complained.add(kid.name);
        add("order", kid.name, `<${kid.name}> is out of order; inside <${spec.name}> it must come before <${lastName}>.`);
      }
    } else if (rule.order > lastOrder) {
      lastOrder = rule.order;
      lastName = kid.name;
    }
    checkElement(rule.spec, kid, `${path}/${kid.name}${rule.repeats ? `[${seen}]` : ""}`, false, out);
  }

  const occurrences = (particle: SpecParticle, inRepeatingChoice: boolean, chosen: boolean): void => {
    if (!isGroup(particle)) {
      const count = counts.get(particle.name) ?? 0;
      const min = chosen ? Math.max(1, particle.min) : particle.min;
      const max = inRepeatingChoice ? null : particle.max;
      if (count < min) {
        const need = min === 1 ? "" : ` (it is needed at least ${times(min)})`;
        add("missing", particle.name, `required element <${particle.name}> is missing from <${spec.name}>${need}.`);
      } else if (max !== null && count > max) {
        add("too-many", particle.name, `<${particle.name}> appears ${times(count)} in <${spec.name}>; it is allowed ${max === 1 ? "only once" : `at most ${times(max)}`}.`);
      }
      return;
    }
    if (particle.group === "sequence") {
      for (const child of particle.children) occurrences(child, inRepeatingChoice, false);
      return;
    }
    const used = particle.children.filter((child) => firstPresent(child, counts) !== null);
    if (used.length === 0) {
      if (particle.min >= 1 && !canBeEmpty(particle)) {
        add("missing", spec.name, `<${spec.name}> needs one of: ${particle.children.map(describe).join(" | ")}.`);
      }
      return;
    }
    const repeating = particle.max === null;
    if (!repeating && used.length > 1) {
      const names = used.map((child) => `<${firstPresent(child, counts)}>`);
      add(
        "choice",
        firstPresent(used[1], counts) as string,
        `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]} cannot be used together in <${spec.name}>; it takes only one of: ${particle.children.map(describe).join(" | ")}.`,
      );
    }
    for (const child of used) {
      if (isGroup(child)) occurrences(child, repeating, false);
      else occurrences(child, repeating, true);
    }
  };
  for (const particle of spec.children ?? []) occurrences(particle, false, false);
}

/**
 * Everything wrong with one request element (`<BillAddRq requestID="...">...`), as structured problems.
 * An empty array means the request is valid qbXML 6.1 for the AU edition.
 */
export function inspectRequest(node: XmlNode): RequestProblem[] {
  const spec = requestSpec(node.name);
  if (!spec) {
    return [
      {
        kind: "unknown-request",
        path: node.name,
        element: node.name,
        message: `${node.name}: <${node.name}> is not a request this app sends to Reckon (known requests: ${REQUEST_NAMES.join(", ")}).`,
      },
    ];
  }
  const out: RequestProblem[] = [];
  checkElement(spec, node, node.name, true, out);
  return out;
}

/** The same check as plain sentences. Empty array = valid. */
export function validateRequest(node: XmlNode): string[] {
  return inspectRequest(node).map((p) => p.message);
}

// ---------------------------------------------------------------------------------------------------------------------
// Whole documents
// ---------------------------------------------------------------------------------------------------------------------
export interface RequestDocument {
  /** Problems with the wrapper around the requests (declaration, version, QBXML / QBXMLMsgsRq, onError). */
  envelopeProblems: string[];
  onError: OnError;
  /** The request elements in document order, each with what is wrong with it. */
  requests: Array<{ node: XmlNode; problems: RequestProblem[] }>;
}

/**
 * Reads a request document and checks it without judging what to do about the result.
 * Throws XmlSyntaxError when the text is not well-formed XML.
 */
export function readRequestDocument(xml: string): RequestDocument {
  const doc = parseXmlDocument(xml);
  const envelopeProblems: string[] = [];

  const declaration = doc.instructions.find((i) => i.target === "xml");
  if (!declaration) envelopeProblems.push(`The document must start with <?xml version="1.0"?>.`);
  else if (declaration.attrs.version !== "1.0") envelopeProblems.push(`The XML declaration must say version="1.0".`);
  const versions = doc.instructions.filter((i) => i.target === "qbxml");
  if (versions.length === 0) {
    envelopeProblems.push(`The <?qbxml version="${QBXML_VERSION}"?> instruction is missing; Reckon cannot tell which qbXML version this is.`);
  } else if (versions.length > 1) {
    envelopeProblems.push(`The <?qbxml ...?> instruction is given ${versions.length} times.`);
  } else if (versions[0].attrs.version !== QBXML_VERSION) {
    envelopeProblems.push(`The document says qbXML version "${versions[0].attrs.version ?? ""}"; Reckon Accounts speaks ${QBXML_VERSION}.`);
  }
  for (const other of doc.instructions.filter((i) => i.target !== "xml" && i.target !== "qbxml")) {
    envelopeProblems.push(`Unexpected processing instruction <?${other.target} ...?>.`);
  }

  let onError: OnError = "continueOnError";
  const requests: RequestDocument["requests"] = [];
  const root = doc.root;
  if (root.name !== "QBXML") {
    envelopeProblems.push(`The root element must be <QBXML>, not <${root.name}>.`);
    return { envelopeProblems, onError, requests };
  }
  if (root.attrs) envelopeProblems.push("<QBXML> takes no attributes.");
  if (root.text !== undefined && root.text.trim() !== "") envelopeProblems.push("<QBXML> must not contain text.");
  const sets = root.children ?? [];
  if (sets.length !== 1 || sets[0].name !== "QBXMLMsgsRq") {
    const found = sets.length === 0 ? "nothing" : sets.map((s) => `<${s.name}>`).join(", ");
    envelopeProblems.push(`<QBXML> must contain exactly one <QBXMLMsgsRq>; found ${found}.`);
    return { envelopeProblems, onError, requests };
  }
  const set = sets[0];
  const attrs = set.attrs ?? {};
  if (attrs.onError === "continueOnError" || attrs.onError === "stopOnError") onError = attrs.onError;
  else if (attrs.onError === undefined) envelopeProblems.push(`<QBXMLMsgsRq> needs onError="continueOnError" or onError="stopOnError".`);
  else envelopeProblems.push(`onError="${attrs.onError}" is not supported; use continueOnError or stopOnError.`);
  for (const key of Object.keys(attrs)) {
    if (key !== "onError") envelopeProblems.push(`Attribute "${key}" on <QBXMLMsgsRq> is not used by this app.`);
  }
  if (set.text !== undefined && set.text.trim() !== "") envelopeProblems.push("<QBXMLMsgsRq> must contain requests, not text.");
  if ((set.children ?? []).length === 0) envelopeProblems.push("<QBXMLMsgsRq> contains no requests.");
  for (const node of set.children ?? []) requests.push({ node, problems: inspectRequest(node) });
  return { envelopeProblems, onError, requests };
}

/**
 * Checks a complete request document: the wrapper and every request in it. Empty array = good to send.
 * A request type this app does not know is a problem, as is text that is not well-formed XML.
 */
export function validateQbxmlDocument(xml: string): string[] {
  let doc: RequestDocument;
  try {
    doc = readRequestDocument(xml);
  } catch (error) {
    if (error instanceof XmlSyntaxError) return [`The document is not well-formed XML: ${error.message}`];
    throw error;
  }
  const problems = [...doc.envelopeProblems];
  doc.requests.forEach((request, index) => {
    for (const problem of request.problems) problems.push(`Request ${index + 1}: ${problem.message}`);
  });
  return problems;
}
