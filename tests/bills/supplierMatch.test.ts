import { describe, expect, it } from "vitest";
import { matchSupplier } from "@/lib/bills/supplierMatch";
import { ABN_A, ABN_B, ABN_C, alias, invoice, supplier } from "./helpers";

const HAZ = supplier({ list_id: "S-HAZ", name: "Hazeldene's Chicken Farm", company_name: "Hazeldene's Chicken Farm Pty Ltd", abn: ABN_A });
const VISY = supplier({ list_id: "S-VISY", name: "Visy Board", abn: ABN_B });
const CLEAN = supplier({ list_id: "S-CLEAN", name: "Flemington Cleaning Supplies" });
const OLD = supplier({ list_id: "S-OLD", name: "Old Feed Co", abn: ABN_C, is_active: false });
const ALL = [HAZ, VISY, CLEAN, OLD];

describe("matchSupplier: ABN", () => {
  it("picks the one active supplier with the printed ABN, whatever the name says", () => {
    const m = matchSupplier(invoice({ supplier_name: "HCF Operations", supplier_abn: "ABN 51 824 753 556" }), ALL, []);
    expect(m.listId).toBe("S-HAZ");
    expect(m.how).toBe("abn");
    expect(m.candidates[0]).toEqual({ listId: "S-HAZ", name: "Hazeldene's Chicken Farm", score: 1 });
  });

  it("does not pick on an ABN shared by two active suppliers, but lets the name choose between them", () => {
    const fresh = supplier({ list_id: "S-FRESH", name: "Hazeldene's Fresh", abn: ABN_A });
    const frozen = supplier({ list_id: "S-FROZEN", name: "Hazeldene's Frozen", abn: ABN_A });
    const ambiguous = matchSupplier(invoice({ supplier_name: "Hazeldene's", supplier_abn: ABN_A }), [fresh, frozen, VISY], []);
    expect(ambiguous.listId).toBeNull();
    expect(ambiguous.how).toBe("none");
    expect(ambiguous.candidates.map((c) => c.listId).sort()).toEqual(["S-FRESH", "S-FROZEN"]);

    const named = matchSupplier(invoice({ supplier_name: "Hazeldene's Frozen Pty Ltd", supplier_abn: ABN_A }), [fresh, frozen, VISY], []);
    expect(named.listId).toBe("S-FROZEN");
    expect(named.how).toBe("name");

    // the reader's pick is not allowed to wander outside the suppliers that share the ABN
    const wandering = matchSupplier(invoice({ supplier_name: "Hazeldene's", supplier_abn: ABN_A, supplier_list_id: "S-CLEAN" }), [fresh, frozen, CLEAN], []);
    expect(wandering.listId).toBeNull();
  });

  it("ignores an ABN that fails the checksum and carries on with the other evidence", () => {
    const m = matchSupplier(invoice({ supplier_name: "Visy Board Pty Ltd", supplier_abn: "51 824 753 557" }), ALL, []);
    expect(m.listId).toBe("S-VISY");
    expect(m.how).toBe("name");
  });

  it("never picks an inactive supplier, even on its ABN", () => {
    const m = matchSupplier(invoice({ supplier_name: "Old Feed Co", supplier_abn: ABN_C, supplier_list_id: "S-OLD" }), ALL, [alias({ alias: "old feed", supplier_list_id: "S-OLD" })]);
    expect(m.listId).toBeNull();
    expect(m.how).toBe("none");
    expect(m.candidates.find((c) => c.listId === "S-OLD")).toBeUndefined();
  });

  it("still picks the active supplier when an inactive one shares its ABN", () => {
    const twin = supplier({ list_id: "S-TWIN", name: "Hazeldene (old record)", abn: ABN_A, is_active: false });
    expect(matchSupplier(invoice({ supplier_name: "Whoever", supplier_abn: ABN_A }), [HAZ, twin], []).listId).toBe("S-HAZ");
  });
});

describe("matchSupplier: learnt aliases", () => {
  const inv = (over = {}) => invoice({ supplier_name: "Smith Holdings Pty Ltd T/A Fresh Poultry", supplier_abn: null, ...over });

  it("uses a name a person has matched before", () => {
    const m = matchSupplier(inv(), ALL, [alias({ alias: "fresh poultry", supplier_list_id: "S-CLEAN" })]);
    expect(m.listId).toBe("S-CLEAN");
    expect(m.how).toBe("alias");
  });

  it("prefers the alias learnt with the same ABN", () => {
    const aliases = [alias({ id: "1", alias: "fresh poultry", abn: ABN_C, supplier_list_id: "S-CLEAN" }), alias({ id: "2", alias: "fresh poultry", abn: null, supplier_list_id: "S-VISY" })];
    const m = matchSupplier(inv({ supplier_abn: ABN_C }), [HAZ, VISY, CLEAN], aliases);
    expect(m.listId).toBe("S-CLEAN");
    expect(m.how).toBe("alias");
  });

  it("does not use an alias learnt with a different ABN", () => {
    const m = matchSupplier(inv({ supplier_abn: ABN_C }), [HAZ, VISY, CLEAN], [alias({ alias: "fresh poultry", abn: ABN_B, supplier_list_id: "S-CLEAN" })]);
    expect(m.listId).toBeNull();
    expect(m.how).toBe("none");
  });

  it("uses an alias learnt without an ABN unless the supplier's own ABN contradicts the document", () => {
    const fine = matchSupplier(inv({ supplier_abn: ABN_C }), [HAZ, VISY, CLEAN], [alias({ alias: "fresh poultry", supplier_list_id: "S-CLEAN" })]);
    expect(fine.listId).toBe("S-CLEAN");
    const contradicted = matchSupplier(inv({ supplier_abn: ABN_C }), [HAZ, VISY, CLEAN], [alias({ alias: "fresh poultry", supplier_list_id: "S-VISY" })]);
    expect(contradicted.listId).toBeNull();
  });

  it("does not pick when the same name has been matched to two suppliers", () => {
    const aliases = [alias({ id: "1", alias: "fresh poultry", supplier_list_id: "S-CLEAN" }), alias({ id: "2", alias: "fresh poultry", abn: ABN_B, supplier_list_id: "S-VISY" })];
    const m = matchSupplier(inv(), ALL, aliases);
    expect(m.listId).toBeNull();
    // both are offered, ahead of anything that merely looks similar
    expect(m.candidates.slice(0, 2).map((c) => c.listId).sort()).toEqual(["S-CLEAN", "S-VISY"]);
  });

  it("ignores an alias that points at a supplier that is gone or inactive", () => {
    const m = matchSupplier(inv(), ALL, [alias({ alias: "fresh poultry", supplier_list_id: "S-GONE" }), alias({ id: "2", alias: "fresh poultry", supplier_list_id: "S-OLD" })]);
    expect(m.listId).toBeNull();
  });
});

describe("matchSupplier: the reader's pick", () => {
  it("is accepted when the printed name bears it out", () => {
    const m = matchSupplier(invoice({ supplier_name: "Hazeldene's", supplier_abn: null, supplier_list_id: "S-HAZ" }), ALL, []);
    expect(m.listId).toBe("S-HAZ");
    expect(m.how).toBe("reader");
  });

  it("is not taken when no name was printed at all: it is only offered", () => {
    // with nothing printed to bear it out the pick is the reader's word alone, and that is not enough to file a bill on
    const m = matchSupplier(invoice({ supplier_name: null, supplier_abn: null, supplier_list_id: "S-VISY" }), ALL, []);
    expect(m.listId).toBeNull();
    expect(m.how).toBe("none");
    expect(m.candidates).toEqual([{ listId: "S-VISY", name: "Visy Board", score: 0 }]);
  });

  it("is refused when the printed name plainly belongs to another business", () => {
    const m = matchSupplier(invoice({ supplier_name: "Joe's Kebabs", supplier_abn: null, supplier_list_id: "S-VISY" }), ALL, []);
    expect(m.listId).toBeNull();
    expect(m.how).toBe("none");
  });

  it("is refused when the printed ABN is a different, valid one from the supplier's", () => {
    const m = matchSupplier(invoice({ supplier_name: "Visy Board", supplier_abn: ABN_C, supplier_list_id: "S-VISY" }), [HAZ, VISY, CLEAN], []);
    expect(m.listId).toBeNull();
    expect(m.how).toBe("none");
    expect(m.candidates[0].listId).toBe("S-VISY"); // still offered to the reviewer
  });

  it("is ignored when it names nothing in the list", () => {
    const m = matchSupplier(invoice({ supplier_name: "Nobody", supplier_abn: null, supplier_list_id: "made-up-id" }), ALL, []);
    expect(m.listId).toBeNull();
  });
});

describe("matchSupplier: exact names and suggestions", () => {
  it("picks on an exact normalised name", () => {
    for (const printed of ["VISY BOARD PTY LTD", "Visy Board P/L", "visy board"]) {
      const m = matchSupplier(invoice({ supplier_name: printed, supplier_abn: null }), ALL, []);
      expect(m.listId, printed).toBe("S-VISY");
      expect(m.how).toBe("name");
    }
  });

  it("matches the company name as well as the list name, and either half of a trading-as name", () => {
    const s = supplier({ list_id: "S-SMITH", name: "Fresh Poultry", company_name: "Smith Holdings Pty Ltd" });
    expect(matchSupplier(invoice({ supplier_name: "Smith Holdings", supplier_abn: null }), [s, VISY], []).listId).toBe("S-SMITH");
    expect(matchSupplier(invoice({ supplier_name: "Smith Holdings Pty Ltd t/a Fresh Poultry", supplier_abn: null }), [s, VISY], []).listId).toBe("S-SMITH");
    const legalOnly = supplier({ list_id: "S-LEGAL", name: "Smith Holdings" });
    expect(matchSupplier(invoice({ supplier_name: "Smith Holdings Pty Ltd t/a Fresh Poultry", supplier_abn: null }), [legalOnly, VISY], []).listId).toBe("S-LEGAL");
  });

  it("does not pick when two active suppliers have the same name", () => {
    const a = supplier({ list_id: "S-A", name: "Visy Board" });
    const b = supplier({ list_id: "S-B", name: "Visy Board Pty Ltd" });
    const m = matchSupplier(invoice({ supplier_name: "Visy Board", supplier_abn: null }), [a, b], []);
    expect(m.listId).toBeNull();
    expect(m.candidates).toHaveLength(2);
  });

  it("never picks on similarity alone: a near miss is only a suggestion", () => {
    const m = matchSupplier(invoice({ supplier_name: "Hazeldene Chicken Farms", supplier_abn: null }), ALL, []);
    expect(m.listId).toBeNull();
    expect(m.how).toBe("none");
    expect(m.candidates[0].listId).toBe("S-HAZ");
    expect(m.candidates[0].score).toBeGreaterThan(0.8);
    expect(m.candidates[0].score).toBeLessThan(1);
  });

  it("offers at most five suggestions, best first, active suppliers only", () => {
    const many = Array.from({ length: 12 }, (_, i) => supplier({ list_id: `S-${i}`, name: `Flemington ${["Meats", "Poultry", "Packaging", "Transport"][i % 4]} ${i}`, is_active: i !== 0 }));
    const m = matchSupplier(invoice({ supplier_name: "Flemington Poultry", supplier_abn: null }), many, []);
    expect(m.listId).toBeNull();
    expect(m.candidates).toHaveLength(5);
    for (let i = 1; i < m.candidates.length; i++) expect(m.candidates[i - 1].score).toBeGreaterThanOrEqual(m.candidates[i].score);
    expect(m.candidates[0].name).toContain("Poultry");
    expect(m.candidates.find((c) => c.listId === "S-0")).toBeUndefined();
  });

  it("offers nothing when nothing is close, and copes with an empty reading", () => {
    expect(matchSupplier(invoice({ supplier_name: "Zzyzx Qwerty", supplier_abn: null }), ALL, [])).toEqual({ listId: null, how: "none", candidates: [] });
    expect(matchSupplier(invoice({ supplier_name: null, supplier_abn: null }), ALL, [])).toEqual({ listId: null, how: "none", candidates: [] });
    expect(matchSupplier(invoice(), [], [])).toEqual({ listId: null, how: "none", candidates: [] });
  });

  it("goes in order: ABN before alias before the reader before the name", () => {
    const aliases = [alias({ alias: "visy board", supplier_list_id: "S-CLEAN" })];
    // ABN says Hazeldene, alias says Cleaning, reader says Visy, name says Visy
    expect(matchSupplier(invoice({ supplier_name: "Visy Board", supplier_abn: ABN_A, supplier_list_id: "S-VISY" }), ALL, aliases).how).toBe("abn");
    // no ABN: the alias wins over the reader and the name
    const second = matchSupplier(invoice({ supplier_name: "Visy Board", supplier_abn: null, supplier_list_id: "S-VISY" }), ALL, aliases);
    expect([second.how, second.listId]).toEqual(["alias", "S-CLEAN"]);
    // no alias: the reader's pick is reported ahead of the name
    expect(matchSupplier(invoice({ supplier_name: "Visy Board", supplier_abn: null, supplier_list_id: "S-VISY" }), ALL, []).how).toBe("reader");
    expect(matchSupplier(invoice({ supplier_name: "Visy Board", supplier_abn: null, supplier_list_id: null }), ALL, []).how).toBe("name");
  });
});
