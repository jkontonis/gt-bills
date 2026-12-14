/**
 * The three ways the qbXML layer says no.
 *
 * Each message is a complete sentence in plain English, because some of them end up in front of office staff
 * ("This bill could not be prepared for Reckon: ...").
 */

/** A request could not be built from the input it was given (too long, missing, malformed). Nothing was sent. */
export class QbxmlBuildError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QbxmlBuildError";
  }
}

/** Text that was meant to be a qbXML response from Reckon is not one, or is missing something it must have. */
export class QbxmlParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QbxmlParseError";
  }
}

/** Text that was meant to be an XML document is not well-formed. */
export class XmlSyntaxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "XmlSyntaxError";
  }
}
