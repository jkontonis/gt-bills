import { describe, expect, it } from "vitest";
import { aliasFromBill, rulesFromBill } from "@/lib/bills/learn";
import { ABN_A, ACC_FREIGHT, ACC_POULTRY, CLASS_PLANT, ITEM_CARTON, SUP, bill, billLine } from "./helpers";

describe("rulesFromBill", () => {
  it("learns one rule per kind of line from a lines bill", () => {
    const b = bill({
      lines: [
        billLine({ position: 0, description: "Freight - con note 445566 03/12/2026", account_list_id: ACC_FREIGHT, class_list_id: CLASS_PLANT, tax_code: "NCG" }),
        billLine({ position: 1, description: "Whole birds 25.5kg", account_list_id: ACC_POULTRY, tax_code: "NCF", gst_cents: 0 }),
        billLine({ position: 2, description: "Carton liners x 40", target: "item", account_list_id: null, item_list_id: ITEM_CARTON, tax_code: "NCG" }),
      ],
    });
    expect(rulesFromBill(b)).toEqual([
      { supplier_list_id: SUP, match_text: "freight con note", target: "account", account_list_id: ACC_FREIGHT, item_list_id: null, class_list_id: CLASS_PLANT, tax_code: "NCG" },
      { supplier_list_id: SUP, match_text: "whole birds", target: "account", account_list_id: ACC_POULTRY, item_list_id: null, class_list_id: null, tax_code: "NCF" },
      { supplier_list_id: SUP, match_text: "carton liners", target: "item", account_list_id: null, item_list_id: ITEM_CARTON, class_list_id: null, tax_code: "NCG" },
    ]);
  });

  it("learns nothing from a summary bill or a bill with no supplier", () => {
    expect(rulesFromBill(bill({ line_mode: "summary" }))).toEqual([]);
    expect(rulesFromBill(bill({ supplier_list_id: null }))).toEqual([]);
  });

  it("gives one rule for lines that read the same", () => {
    const b = bill({ lines: [billLine({ position: 0, description: "Whole birds 20kg" }), billLine({ position: 1, description: "WHOLE BIRDS 31.5 kg" }), billLine({ position: 2, description: "Whole birds" })] });
    const rules = rulesFromBill(b);
    expect(rules).toHaveLength(1);
    expect(rules[0].match_text).toBe("whole birds");
  });

  it("skips descriptions too short to mean anything, and lines that are not coded", () => {
    const b = bill({
      lines: [
        billLine({ position: 0, description: "12 x 15kg" }), // nothing left
        billLine({ position: 1, description: "A4" }), // two characters
        billLine({ position: 2, description: "Freight", account_list_id: null }), // no account
        billLine({ position: 3, description: "Cartons", target: "item", item_list_id: null }), // no item
        billLine({ position: 4, description: "Ice" }),
      ],
    });
    expect(rulesFromBill(b).map((r) => r.match_text)).toEqual(["ice"]);
  });

  it("learns nothing from lines that read the same but were coded to different accounts", () => {
    const b = bill({
      lines: [
        billLine({ position: 0, description: "Freight 1", account_list_id: ACC_FREIGHT }),
        billLine({ position: 1, description: "Freight 2", account_list_id: ACC_POULTRY }),
        billLine({ position: 2, description: "Freight 3", account_list_id: ACC_FREIGHT }),
        billLine({ position: 3, description: "Whole birds" }),
      ],
    });
    expect(rulesFromBill(b).map((r) => r.match_text)).toEqual(["whole birds"]);
  });

  it("keeps the account but leaves the class or tax code open when only those differ", () => {
    const b = bill({
      lines: [
        billLine({ position: 0, description: "Delivery", account_list_id: ACC_FREIGHT, class_list_id: CLASS_PLANT, tax_code: "NCG" }),
        billLine({ position: 1, description: "Delivery", account_list_id: ACC_FREIGHT, class_list_id: null, tax_code: "NCF", gst_cents: 0 }),
      ],
    });
    expect(rulesFromBill(b)).toEqual([{ supplier_list_id: SUP, match_text: "delivery", target: "account", account_list_id: ACC_FREIGHT, item_list_id: null, class_list_id: null, tax_code: null }]);
  });

  it("does not carry an account onto an item rule or an item onto an account rule", () => {
    const b = bill({ lines: [billLine({ description: "Cartons", target: "item", account_list_id: ACC_FREIGHT, item_list_id: ITEM_CARTON }), billLine({ position: 1, description: "Freight", item_list_id: ITEM_CARTON })] });
    expect(rulesFromBill(b).map((r) => [r.target, r.account_list_id, r.item_list_id])).toEqual([
      ["item", null, ITEM_CARTON],
      ["account", ACC_POULTRY, null],
    ]);
  });
});

describe("aliasFromBill", () => {
  it("remembers the printed name, normalised, with the ABN when it is a valid one", () => {
    expect(aliasFromBill(bill({ supplier_name_printed: "Hazeldene's Chicken Farm Pty Ltd", supplier_abn_printed: ABN_A }))).toEqual({ alias: "hazeldenes chicken farm", abn: ABN_A, supplier_list_id: SUP });
    expect(aliasFromBill(bill({ supplier_name_printed: "Smith Holdings P/L T/A Fresh Poultry", supplier_abn_printed: null }))).toEqual({ alias: "fresh poultry", abn: null, supplier_list_id: SUP });
    // a misread ABN is not worth remembering
    expect(aliasFromBill(bill({ supplier_abn_printed: "51824753557" }))?.abn).toBeNull();
  });

  it("gives nothing without a supplier or a printed name", () => {
    expect(aliasFromBill(bill({ supplier_list_id: null }))).toBeNull();
    expect(aliasFromBill(bill({ supplier_name_printed: null }))).toBeNull();
    expect(aliasFromBill(bill({ supplier_name_printed: "  -- " }))).toBeNull();
  });
});
