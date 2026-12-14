/**
 * The qbXML element specs for the requests this app sends (AU edition, qbXML 6.1 or lower).
 *
 * The JSON files in `spec/` are generated from Intuit's On Screen Reference by tools/gen-qbxml-spec.py, with a short
 * overlay of things Reckon added to its own SDK afterwards (each one cited in that script). Do not edit them by hand:
 * change the generator and run it again.
 */

import AccountQueryRq from "./spec/AccountQueryRq.json";
import BillAddRq from "./spec/BillAddRq.json";
import BillQueryRq from "./spec/BillQueryRq.json";
import ClassQueryRq from "./spec/ClassQueryRq.json";
import CompanyQueryRq from "./spec/CompanyQueryRq.json";
import ItemQueryRq from "./spec/ItemQueryRq.json";
import ItemSalesTaxQueryRq from "./spec/ItemSalesTaxQueryRq.json";
import PreferencesQueryRq from "./spec/PreferencesQueryRq.json";
import SalesTaxCodeQueryRq from "./spec/SalesTaxCodeQueryRq.json";
import TxnDelRq from "./spec/TxnDelRq.json";
import VendorAddRq from "./spec/VendorAddRq.json";
import VendorCreditAddRq from "./spec/VendorCreditAddRq.json";
import VendorCreditQueryRq from "./spec/VendorCreditQueryRq.json";
import VendorQueryRq from "./spec/VendorQueryRq.json";

/** The OSR's own type names. `Aggregate` holds child elements; every other type holds text. */
export type QbType =
  | "Aggregate"
  | "STRTYPE"
  | "IDTYPE"
  | "AMTTYPE"
  | "DATETYPE"
  | "DATETIMETYPE"
  | "BOOLTYPE"
  | "INTTYPE"
  | "QUANTYPE"
  | "PRICETYPE"
  | "PERCENTTYPE"
  | "ENUMTYPE"
  | "GUIDTYPE"
  | "FLOATTYPE";

export interface SpecElement {
  name: string;
  type: QbType;
  required: boolean;
  min: number;
  max: number | null; // null = any number of times
  maxLength?: number; // characters
  enum?: string[];
  attributes?: string[]; // besides requestID, which every request element takes
  children?: SpecParticle[]; // in the order qbXML demands; only on an Aggregate
  overlay?: string; // set when Reckon's documentation, not the Intuit OSR, is the source
}

/**
 * A group inside a content model. A `choice` is the OSR's "OR": one of its children is used (each time round, when
 * the choice repeats). A `sequence` only occurs as one branch of a choice: a run of elements that belong together.
 */
export interface SpecGroup {
  group: "choice" | "sequence";
  required: boolean;
  min: number;
  max: number | null;
  children: SpecParticle[];
}

export type SpecParticle = SpecElement | SpecGroup;

export interface SpecMessage {
  message: string;
  edition: string;
  maxVersion: string;
  source: string;
  overlays: string[];
  root: SpecElement;
}

export function isGroup(particle: SpecParticle): particle is SpecGroup {
  return (particle as SpecGroup).group !== undefined;
}

const MESSAGES = [
  AccountQueryRq,
  BillAddRq,
  BillQueryRq,
  ClassQueryRq,
  CompanyQueryRq,
  ItemQueryRq,
  ItemSalesTaxQueryRq,
  PreferencesQueryRq,
  SalesTaxCodeQueryRq,
  TxnDelRq,
  VendorAddRq,
  VendorCreditAddRq,
  VendorCreditQueryRq,
  VendorQueryRq,
] as unknown as SpecMessage[];

const BY_NAME = new Map<string, SpecMessage>(MESSAGES.map((m) => [m.message, m]));

/** The request messages this app knows how to send, e.g. "BillAddRq". */
export const REQUEST_NAMES: readonly string[] = MESSAGES.map((m) => m.message);

/** The spec of a request element, or null when it is not one of ours. */
export function requestSpec(name: string): SpecElement | null {
  return BY_NAME.get(name)?.root ?? null;
}

/** The whole generated file for a request, including where it came from and which overlays were applied. */
export function requestSpecMessage(name: string): SpecMessage | null {
  return BY_NAME.get(name) ?? null;
}
