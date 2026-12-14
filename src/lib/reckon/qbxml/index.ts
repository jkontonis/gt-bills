/**
 * The qbXML layer's public face. Everything outside lib/reckon/qbxml imports from here.
 *
 *   build      billAddRq(...) and friends      plain inputs -> request elements (each checked before it is returned)
 *   serialise  serializeQbxml([...])           request elements -> the document posted to Reckon
 *   check      validateRequest / validateQbxmlDocument   against the AU qbXML 6.1 specs in ./spec
 *   read       parseQbxml(xml) then to...(rs)  Reckon's answer -> typed records
 */

export type * from "./types";

export { QbxmlBuildError, QbxmlParseError, XmlSyntaxError } from "./errors";

export { QBXML_VERSION, escapeXml, serializeNode, serializeQbxml, parseXmlDocument } from "./xml";
export type { OnError, ParsedXmlDocument, XmlInstruction } from "./xml";

export {
  billAddRq,
  vendorCreditAddRq,
  billQueryRq,
  vendorCreditQueryRq,
  vendorQueryRq,
  accountQueryRq,
  itemQueryRq,
  salesTaxCodeQueryRq,
  itemSalesTaxQueryRq,
  classQueryRq,
  preferencesQueryRq,
  companyQueryRq,
  vendorAddRq,
  txnDelRq,
} from "./requests";

export { validateRequest, validateQbxmlDocument, inspectRequest, readRequestDocument, valueFormatProblem } from "./validate";
export type { ProblemKind, RequestProblem, RequestDocument } from "./validate";

export {
  parseQbxml,
  toPayableTxns,
  toVendors,
  toAccounts,
  toSalesTaxCodes,
  toItemSalesTaxes,
  toItems,
  toClasses,
  toTaxPreferences,
  toCompany,
} from "./responses";

// formatQuantity is here so that a check made before building ("can this quantity be sent?") uses the very rule the
// builder applies, instead of a copy of it that can drift.
export { centsToAmount, amountToCents, formatQuantity } from "./amounts";

export { REQUEST_NAMES, requestSpec } from "./spec";
export type { QbType, SpecElement, SpecGroup, SpecParticle } from "./spec";
