/**
 * XML out and in for the qbXML layer.
 *
 * Out: `serializeQbxml` writes the request document exactly the way Reckon's own samples do, as one line of pure ASCII.
 * The document travels inside a JSON string to the Hosted API and is then handed to the Windows desktop SDK, which is
 * not reliably UTF-8, so every character outside plain ASCII goes out as a numeric character reference (&#233;).
 *
 * In: `parseXmlDocument` is a small strict reader for REQUEST documents (ours, on their way out, and whatever the fake
 * company file is handed). It keeps element order, which qbXML cares about, and refuses anything that is not
 * well-formed instead of repairing it. Responses from Reckon are read in responses.ts.
 */

import type { XmlNode } from "./types";
import { QbxmlBuildError, XmlSyntaxError } from "./errors";

export const QBXML_VERSION = "6.1";

export type OnError = "continueOnError" | "stopOnError";

const NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

/** XML 1.0 "Char": what a document may contain at all, even as a character reference. */
export function isXmlChar(codePoint: number): boolean {
  return (
    codePoint === 0x9 ||
    codePoint === 0xa ||
    codePoint === 0xd ||
    (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
    (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
    (codePoint >= 0x10000 && codePoint <= 0x10ffff)
  );
}

/**
 * The first character in `value` that XML 1.0 cannot carry at all (most control characters, half of a surrogate pair,
 * U+FFFE, U+FFFF), as a code point, or null when every character can be written.
 */
export function findNonXmlChar(value: string): number | null {
  for (const ch of value) {
    const cp = ch.codePointAt(0) as number;
    if (!isXmlChar(cp)) return cp;
  }
  return null;
}

/** `value` without the characters XML 1.0 cannot carry. Everything else, line breaks included, is kept. */
export function stripNonXmlChars(value: string): string {
  if (findNonXmlChar(value) === null) return value;
  let out = "";
  for (const ch of value) if (isXmlChar(ch.codePointAt(0) as number)) out += ch;
  return out;
}

/** A code point the way Unicode charts name it: U+FFFE, U+1F600. */
export function codePointName(codePoint: number): string {
  return `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
}

/**
 * Makes text safe inside an element or an attribute value.
 *   - & < > " ' become entities;
 *   - characters XML 1.0 forbids outright (most control characters, lone surrogates) are removed: there is no way to
 *     write them, and a document containing one is rejected whole. This is the last line of defence only. The request
 *     builders never get this far with one (a reference number or a name holding one is refused, a memo has them
 *     taken out before it is checked) and the validator reports one as a problem, so that what was checked is
 *     character for character what is sent;
 *   - tab, line feed and carriage return become &#9; &#10; &#13; so a parser cannot normalise them away;
 *   - everything outside printable ASCII becomes a numeric character reference, keeping the document pure ASCII.
 */
export function escapeXml(value: string): string {
  let out = "";
  for (const ch of value) {
    const cp = ch.codePointAt(0) as number;
    if (!isXmlChar(cp)) continue;
    if (ch === "&") out += "&amp;";
    else if (ch === "<") out += "&lt;";
    else if (ch === ">") out += "&gt;";
    else if (ch === '"') out += "&quot;";
    else if (ch === "'") out += "&apos;";
    else if (cp < 0x20 || cp > 0x7e) out += `&#${cp};`;
    else out += ch;
  }
  return out;
}

/** One element as compact XML. An element with neither text nor children is written `<Name/>`. */
export function serializeNode(node: XmlNode): string {
  if (!NAME.test(node.name)) throw new QbxmlBuildError(`"${node.name}" is not a valid XML element name.`);
  let open = `<${node.name}`;
  for (const [key, value] of Object.entries(node.attrs ?? {})) {
    if (!NAME.test(key)) throw new QbxmlBuildError(`"${key}" is not a valid XML attribute name (on <${node.name}>).`);
    open += ` ${key}="${escapeXml(value)}"`;
  }
  const hasChildren = node.children !== undefined && node.children.length > 0;
  if (hasChildren && node.text !== undefined && node.text !== "") {
    throw new QbxmlBuildError(`<${node.name}> has both text and child elements; qbXML allows one or the other.`);
  }
  if (hasChildren) return `${open}>${(node.children as XmlNode[]).map(serializeNode).join("")}</${node.name}>`;
  if (node.text !== undefined) return `${open}>${escapeXml(node.text)}</${node.name}>`;
  return `${open}/>`;
}

/**
 * The complete request document for the Hosted API's `Operation` field:
 * `<?xml version="1.0"?><?qbxml version="6.1"?><QBXML><QBXMLMsgsRq onError="...">...</QBXMLMsgsRq></QBXML>`.
 *
 * `continueOnError` (the default, as in Reckon's samples) means every request in the document is attempted and gets
 * its own status; `stopOnError` stops at the first request that fails. Nothing is ever rolled back either way.
 */
export function serializeQbxml(requests: XmlNode[], opts: { onError?: OnError } = {}): string {
  const onError = opts.onError ?? "continueOnError";
  if (onError !== "continueOnError" && onError !== "stopOnError") {
    throw new QbxmlBuildError(`onError must be continueOnError or stopOnError, not "${String(onError)}".`);
  }
  if (requests.length === 0) throw new QbxmlBuildError("A qbXML document needs at least one request.");
  return (
    `<?xml version="1.0"?><?qbxml version="${QBXML_VERSION}"?>` +
    `<QBXML><QBXMLMsgsRq onError="${onError}">${requests.map(serializeNode).join("")}</QBXMLMsgsRq></QBXML>`
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------------------------------
export interface XmlInstruction {
  target: string; // "xml", "qbxml"
  attrs: Record<string, string>;
}

export interface ParsedXmlDocument {
  /** The processing instructions in front of the root element, in order. */
  instructions: XmlInstruction[];
  root: XmlNode;
}

const MAX_DEPTH = 64;
const PREDEFINED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

class Reader {
  pos = 0;
  constructor(readonly src: string) {}

  fail(message: string, at: number = this.pos): never {
    const before = this.src.slice(0, at);
    const line = before.split("\n").length;
    const column = at - before.lastIndexOf("\n");
    throw new XmlSyntaxError(`${message} (line ${line}, column ${column})`);
  }

  startsWith(text: string): boolean {
    return this.src.startsWith(text, this.pos);
  }

  eof(): boolean {
    return this.pos >= this.src.length;
  }

  skipSpace(): boolean {
    const start = this.pos;
    while (this.pos < this.src.length && " \t\r\n".includes(this.src[this.pos])) this.pos++;
    return this.pos > start;
  }

  expect(text: string): void {
    if (!this.startsWith(text)) this.fail(`expected "${text}"`);
    this.pos += text.length;
  }

  name(): string {
    const m = /^[A-Za-z_][A-Za-z0-9_.-]*/.exec(this.src.slice(this.pos, this.pos + 256));
    if (!m) this.fail("expected an element or attribute name");
    this.pos += m[0].length;
    return m[0];
  }

  /** Skips to just past `terminator`, returning what was in between. */
  until(terminator: string, what: string): string {
    const end = this.src.indexOf(terminator, this.pos);
    if (end < 0) this.fail(`${what} is never closed`);
    const text = this.src.slice(this.pos, end);
    this.pos = end + terminator.length;
    return text;
  }

  /** Raw text (between tags, or an attribute value) to what it means: entities resolved, illegal characters refused. */
  decode(raw: string, at: number, attribute: boolean): string {
    // XML reads a literal CR LF or CR as one line feed; inside an attribute literal whitespace becomes a space
    const text = attribute ? raw.replace(/\r\n|[\r\n\t]/g, " ") : raw.replace(/\r\n?/g, "\n");
    let out = "";
    let i = 0;
    while (i < text.length) {
      const ch = text[i];
      if (ch === "&") {
        const end = text.indexOf(";", i);
        const body = end < 0 ? "" : text.slice(i + 1, end);
        let value: string | undefined;
        if (/^#\d{1,7}$/.test(body)) value = fromCodePoint(Number(body.slice(1)));
        else if (/^#x[0-9A-Fa-f]{1,6}$/.test(body)) value = fromCodePoint(parseInt(body.slice(2), 16));
        else value = Object.prototype.hasOwnProperty.call(PREDEFINED, body) ? PREDEFINED[body] : undefined;
        if (value === undefined) {
          this.fail(`"&" must start one of &amp; &lt; &gt; &quot; &apos; or a character reference such as &#233;`, at + i);
        }
        out += value;
        i = end + 1;
        continue;
      }
      const cp = text.codePointAt(i) as number;
      if (!isXmlChar(cp)) this.fail(`character ${codePointName(cp)} is not allowed in XML`, at + i);
      const width = cp > 0xffff ? 2 : 1;
      out += text.slice(i, i + width);
      i += width;
    }
    return out;
  }

  attributes(endings: string[], owner: string): Record<string, string> {
    const attrs: Record<string, string> = {};
    for (;;) {
      const spaced = this.skipSpace();
      if (endings.some((e) => this.startsWith(e))) return attrs;
      if (this.eof()) this.fail(`<${owner}> is never closed`);
      if (!spaced) this.fail("expected a space before the attribute");
      const key = this.name();
      this.skipSpace();
      this.expect("=");
      this.skipSpace();
      const quote = this.src[this.pos];
      if (quote !== '"' && quote !== "'") this.fail("an attribute value must be in quotes");
      this.pos++;
      const at = this.pos;
      const raw = this.until(quote, `the value of attribute ${key}`);
      if (raw.includes("<")) this.fail(`"<" is not allowed inside an attribute value`, at + raw.indexOf("<"));
      if (Object.prototype.hasOwnProperty.call(attrs, key)) this.fail(`attribute ${key} is given twice on <${owner}>`, at);
      attrs[key] = this.decode(raw, at, true);
    }
  }

  instruction(): XmlInstruction {
    this.expect("<?");
    const target = this.name();
    const attrs = this.attributes(["?>"], `?${target}`);
    this.expect("?>");
    return { target, attrs };
  }

  comment(): void {
    this.expect("<!--");
    const at = this.pos;
    const body = this.until("-->", "a comment");
    if (body.includes("--")) this.fail(`"--" is not allowed inside a comment`, at + body.indexOf("--"));
  }

  element(depth: number): XmlNode {
    if (depth > MAX_DEPTH) this.fail("the document is nested too deeply");
    this.expect("<");
    const name = this.name();
    const node: XmlNode = { name };
    const attrs = this.attributes([">", "/>"], name);
    if (Object.keys(attrs).length > 0) node.attrs = attrs;
    if (this.startsWith("/>")) {
      this.pos += 2;
      return node;
    }
    this.expect(">");

    let text = "";
    const children: XmlNode[] = [];
    for (;;) {
      if (this.eof()) this.fail(`<${name}> is never closed`);
      if (this.startsWith("</")) {
        const at = this.pos;
        this.pos += 2;
        const closing = this.name();
        if (closing !== name) this.fail(`</${closing}> closes <${name}>`, at);
        this.skipSpace();
        this.expect(">");
        break;
      }
      if (this.startsWith("<!--")) this.comment();
      else if (this.startsWith("<![CDATA[")) {
        this.pos += 9;
        const at = this.pos;
        const raw = this.until("]]>", "a CDATA section");
        for (const ch of raw) {
          if (!isXmlChar(ch.codePointAt(0) as number)) this.fail("a CDATA section holds a character that is not allowed in XML", at);
        }
        text += raw.replace(/\r\n?/g, "\n");
      } else if (this.startsWith("<?")) this.until("?>", "a processing instruction");
      else if (this.startsWith("<!")) this.fail("markup declarations are not allowed inside an element");
      else if (this.startsWith("<")) children.push(this.element(depth + 1));
      else {
        const at = this.pos;
        const next = this.src.indexOf("<", this.pos);
        const end = next < 0 ? this.src.length : next;
        text += this.decode(this.src.slice(at, end), at, false);
        this.pos = end;
      }
    }

    if (children.length > 0) {
      node.children = children;
      // white space between child elements is layout, not content; anything else is kept so the validator can object
      if (text.trim() !== "") node.text = text.trim();
    } else {
      node.text = text;
    }
    return node;
  }
}

function fromCodePoint(cp: number): string | undefined {
  return isXmlChar(cp) ? String.fromCodePoint(cp) : undefined;
}

/**
 * Reads a whole XML document, strictly. Throws XmlSyntaxError when it is not well-formed.
 * Only what qbXML uses is supported: processing instructions before the root, elements, attributes, text, the five
 * predefined entities, character references, comments and CDATA. A DOCTYPE is refused (no entity tricks).
 */
export function parseXmlDocument(xml: string): ParsedXmlDocument {
  if (typeof xml !== "string") throw new XmlSyntaxError("The document is not text.");
  const reader = new Reader(xml);
  if (xml.charCodeAt(0) === 0xfeff) reader.pos = 1; // byte order mark
  const instructions: XmlInstruction[] = [];
  const start = reader.pos;
  for (;;) {
    const before = reader.pos;
    reader.skipSpace();
    if (reader.startsWith("<?")) {
      const instruction = reader.instruction();
      if (instruction.target.toLowerCase() === "xml" && before !== start) {
        reader.fail("the <?xml ...?> declaration must be the very first thing in the document", before);
      }
      instructions.push(instruction);
    } else if (reader.startsWith("<!--")) reader.comment();
    else if (reader.startsWith("<!")) reader.fail("a DOCTYPE or other markup declaration is not allowed");
    else break;
  }
  if (reader.eof()) reader.fail("the document has no root element");
  if (!reader.startsWith("<")) reader.fail("expected the root element");
  const root = reader.element(0);
  for (;;) {
    reader.skipSpace();
    if (reader.eof()) break;
    if (reader.startsWith("<!--")) reader.comment();
    else if (reader.startsWith("<?")) reader.until("?>", "a processing instruction");
    else reader.fail("there is content after the end of the root element");
  }
  return { instructions, root };
}
