"""Generate the qbXML element specs the app validates its Reckon requests against.

    python3 -I tools/gen-qbxml-spec.py <dir with Intuit OSR json> <output dir>

Reckon Accounts (desktop and Hosted) speaks qbXML 6.1, AU edition. The Intuit "On Screen Reference" (OSR) publishes
every message as a JSON element tree covering all editions and SDK versions. This script cuts each REQUEST message we
send down to what the AU edition accepts at version 6.1 or lower and writes one compact JSON file per message into
src/lib/reckon/qbxml/spec/. Those files are committed: the app never needs the OSR at runtime.

The cut is the same one scripts/osr_tree.py makes for the plain-text trees we read by eye:
  * an element (and everything under it) is dropped when its `supports` map does not list AU;
  * an element is dropped when `minVerUS` is newer than 6.1 (no `minVerUS` means "since 1.0");
  * the maximum length is the AU one (`maxAU`); the other editions' limits are ignored;
  * `xmlType: "OR"` is a choice group and `xmlType: "skip"` (xmlName "nothing") is an unnamed sequence inside a choice;
  * empty placeholder entries ({} or null) are ignored.

Reckon kept extending its SDK after it parted ways with Intuit, so a few things Reckon accepts are not in the Intuit
OSR for AU 6.1. Those are added from the OVERLAYS table below. Every overlay names the Reckon document that proves it.
Nothing goes in that table on a hunch.

Standard library only. Run with -I so nothing next to the data can be imported by accident.
"""
import json
import os
import sys

COUNTRY = "AU"
MAX_VERSION = 6.1

# The request messages the app sends. Anything else is refused by the validator as an unknown request.
MESSAGES = [
    "BillAddRq",
    "VendorCreditAddRq",
    "BillQueryRq",
    "VendorCreditQueryRq",
    "VendorQueryRq",
    "VendorAddRq",
    "AccountQueryRq",
    "ItemQueryRq",
    "SalesTaxCodeQueryRq",
    "ItemSalesTaxQueryRq",
    "ClassQueryRq",
    "PreferencesQueryRq",
    "CompanyQueryRq",
    "TxnDelRq",
]

LEAF_TYPES = {
    "STRTYPE", "IDTYPE", "AMTTYPE", "DATETYPE", "DATETIMETYPE", "BOOLTYPE", "INTTYPE", "QUANTYPE", "PRICETYPE",
    "PERCENTTYPE", "ENUMTYPE", "GUIDTYPE", "FLOATTYPE",
}

# ----------------------------------------------------------------------------------------------------------------------
# Reckon additions that the Intuit OSR does not have for AU at 6.1. Keep this table short and cite the source.
#   kind "insert-after": add `node` to the element at `parent` (a path of element names), right after the child `after`.
#   kind "enum-value":   add `value` to the enum of the element at `path`.
# `source` is the saved Reckon article (corpus/reckon/...) and `evidence` says what in it justifies the overlay.
# ----------------------------------------------------------------------------------------------------------------------
OVERLAYS = [
    {
        "message": "VendorCreditAddRq",
        "kind": "insert-after",
        "parent": ["VendorCreditAddRq", "VendorCreditAdd"],
        "after": "Memo",
        "node": {"name": "IsTaxIncluded", "type": "BOOLTYPE", "required": False, "min": 0, "max": 1},
        "source": "corpus/reckon/_article_r64rlaijen-hosted-api-22-march-2022.txt",
        "evidence": (
            "Release note 'Hosted API - 22 March 2022': 'You can now pass the Gross amount instead of the Net amount "
            "for the Bill Credit transactions ... you will need to send <IsTaxIncluded> true </IsTaxIncluded>'. Its "
            "sample VendorCreditAdd puts IsTaxIncluded straight after Memo and before the lines, which is also where "
            "Intuit placed the element when it added it for other editions (OSR minVerUS 8)."
        ),
    },
    {
        "message": "TxnDelRq",
        "kind": "enum-value",
        "path": ["TxnDelRq", "TxnDelType"],
        "value": "Transfer",
        "source": "corpus/reckon/_article_vruxe71xps-hosted-api-23-june-2020.txt",
        "evidence": (
            "Release note 'Hosted API - 23 June 2020': 'We have extended the TxnDel and TransactionDeletedQuery to add "
            "support for Transfer', with a sample <TxnDelType>Transfer</TxnDelType>. The app never deletes transfers; "
            "the value is here so the spec says what Reckon really accepts."
        ),
    },
]


class SpecError(Exception):
    pass


def min_version(entry):
    """minVerUS as a number, or None when the element has been there from the start."""
    value = entry.get("minVerUS")
    if value is None:
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        raise SpecError("unreadable minVerUS %r on %s" % (value, entry.get("xmlName")))


def supported(entry):
    """True when the AU edition has this element at 6.1 or lower (the osr_tree.py rule)."""
    supports = entry.get("supports") or {}
    if supports and not supports.get(COUNTRY, False):
        return False
    version = min_version(entry)
    return version is None or version <= MAX_VERSION


def occurrences(entry):
    """(min, max) from the OSR `count`, which reads '0 - 1', '0 - n', '1 - n', '0 - 8', '1', 1 or is missing."""
    count = entry.get("count")
    if count is None:
        return (1 if entry.get("required") else 0), 1
    text = str(count).replace(" ", "")
    if "-" in text:
        low, high = text.split("-", 1)
    else:
        low = high = text
    try:
        minimum = int(low)
        maximum = None if high == "n" else int(high)
    except ValueError:
        raise SpecError("unreadable count %r on %s" % (count, entry.get("xmlName")))
    if maximum is not None and maximum < max(minimum, 1):
        raise SpecError("impossible count %r on %s" % (count, entry.get("xmlName")))
    return minimum, maximum


def max_length(entry):
    value = entry.get("max" + COUNTRY)
    if value is None:
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        raise SpecError("unreadable max%s %r on %s" % (COUNTRY, value, entry.get("xmlName")))


def enum_values(entry):
    """Enum values without the OSR's notes. 'All [DEFAULT]' is the value 'All'; '[PRIVATE]' values are Intuit-only."""
    values = []
    for raw in entry.get("xmlEnumValues") or []:
        text = str(raw).strip()
        if text.endswith("[PRIVATE]"):
            continue
        if text.endswith("[DEFAULT]"):
            text = text[: -len("[DEFAULT]")].strip()
        if not text or " " in text or "[" in text:
            raise SpecError("unexpected enum value %r on %s" % (raw, entry.get("xmlName")))
        values.append(text)
    return values


def attribute_names(entry):
    names = []
    for attribute in entry.get("attributes") or []:
        if not isinstance(attribute, dict):
            continue
        if attribute.get("xmlType") == "skip" or attribute.get("xmlName") in (None, "nothing"):
            continue
        if not (attribute.get("supports") or {}).get(COUNTRY, True):
            continue
        version = min_version(attribute)
        if version is not None and version > MAX_VERSION:
            continue
        names.append(attribute["xmlName"])
    return names


def convert(entry, where):
    """One OSR entry to a spec particle (element, choice or sequence), or None when AU 6.1 does not have it."""
    if not isinstance(entry, dict) or not entry:
        return None
    if not supported(entry):
        return None
    name = entry.get("xmlName")
    kind = entry.get("xmlType")
    minimum, maximum = occurrences(entry)
    required = bool(entry.get("required"))
    if required != (minimum >= 1):
        raise SpecError("%s/%s: required=%r does not agree with count %r" % (where, name, required, entry.get("count")))

    children = []
    for child in entry.get("elements") or []:
        particle = convert(child, "%s/%s" % (where, name))
        if particle is not None:
            children.append(particle)

    if kind == "OR":
        if not children:
            return None  # every branch is newer than 6.1 or not AU
        return {"group": "choice", "required": required, "min": minimum, "max": maximum, "children": children}
    if kind == "skip" or name in (None, "nothing"):
        if not children:
            return None
        return {"group": "sequence", "required": required, "min": minimum, "max": maximum, "children": children}

    node = {"name": name, "type": kind, "required": required, "min": minimum, "max": maximum}
    if kind == "Aggregate":
        attributes = attribute_names(entry)
        if attributes:
            node["attributes"] = attributes
        node["children"] = children
        return node
    if kind not in LEAF_TYPES:
        raise SpecError("%s/%s: unknown xmlType %r" % (where, name, kind))
    if children:
        raise SpecError("%s/%s: a %s cannot have child elements" % (where, name, kind))
    length = max_length(entry)
    if length is not None:
        node["maxLength"] = length
    if kind == "ENUMTYPE":
        node["enum"] = enum_values(entry)
        if not node["enum"]:
            raise SpecError("%s/%s: enum without values" % (where, name))
    return node


def element_names(particles):
    """Every element name that can appear directly under a parent, looking through its groups."""
    names = []
    for particle in particles:
        if "group" in particle:
            names.extend(element_names(particle["children"]))
        else:
            names.append(particle["name"])
    return names


def check(node, where):
    """The validator relies on these properties of the content models; fail loudly if a future OSR breaks them."""
    here = "%s/%s" % (where, node["name"])
    names = element_names(node.get("children") or [])
    repeated = sorted(set(n for n in names if names.count(n) > 1))
    if repeated:
        raise SpecError("%s: element name used twice in one content model: %s" % (here, ", ".join(repeated)))

    def walk(particles, inside_choice):
        for particle in particles:
            if "group" in particle:
                if particle["group"] == "choice" and particle["max"] not in (1, None):
                    raise SpecError("%s: a choice that repeats a fixed number of times is not handled" % here)
                if particle["group"] == "choice" and particle["max"] is None:
                    if any("group" in branch for branch in particle["children"]):
                        raise SpecError("%s: a repeating choice with a group as a branch is not handled" % here)
                if particle["group"] == "sequence" and not inside_choice:
                    raise SpecError("%s: an unnamed sequence outside a choice is not handled" % here)
                if particle["group"] == "sequence" and (particle["min"], particle["max"]) != (0, 1):
                    raise SpecError("%s: a repeating unnamed sequence is not handled" % here)
                walk(particle["children"], particle["group"] == "choice")
            elif particle["type"] == "Aggregate":
                check(particle, here)

    walk(node.get("children") or [], False)


def find(node, path):
    """The element at `path` (element names from the root), looking through groups."""
    if not path or node["name"] != path[0]:
        raise SpecError("overlay path does not start at %s" % node["name"])
    current = node
    for name in path[1:]:
        found = None
        stack = list(current.get("children") or [])
        while stack:
            particle = stack.pop(0)
            if "group" in particle:
                stack = list(particle["children"]) + stack
            elif particle["name"] == name:
                found = particle
                break
        if found is None:
            raise SpecError("overlay path %s: no element %s" % ("/".join(path), name))
        current = found
    return current


def apply_overlays(message, root):
    applied = []
    for overlay in OVERLAYS:
        if overlay["message"] != message:
            continue
        note = "Reckon overlay, see %s" % overlay["source"]
        if overlay["kind"] == "insert-after":
            parent = find(root, overlay["parent"])
            name = overlay["node"]["name"]
            if name in element_names(parent["children"]):
                raise SpecError("overlay %s/%s: the OSR already has it; remove the overlay" % (message, name))
            # only a direct child can be the anchor: the position inside a group would be ambiguous
            positions = [i for i, p in enumerate(parent["children"]) if p.get("name") == overlay["after"]]
            if len(positions) != 1:
                raise SpecError("overlay %s/%s: anchor %s not found" % (message, name, overlay["after"]))
            node = dict(overlay["node"])
            node["overlay"] = note
            parent["children"].insert(positions[0] + 1, node)
            applied.append("%s: added %s after %s" % (message, name, overlay["after"]))
        elif overlay["kind"] == "enum-value":
            target = find(root, overlay["path"])
            if overlay["value"] in (target.get("enum") or []):
                raise SpecError("overlay %s: enum already has %s; remove the overlay" % (message, overlay["value"]))
            target["enum"].append(overlay["value"])
            target["overlay"] = note
            applied.append("%s: added enum value %s to %s" % (message, overlay["value"], target["name"]))
        else:
            raise SpecError("unknown overlay kind %r" % overlay["kind"])
    return applied


def count_elements(node):
    total = 1
    stack = list(node.get("children") or [])
    while stack:
        particle = stack.pop()
        if "group" in particle:
            stack.extend(particle["children"])
        else:
            total += count_elements(particle)
    return total


def main(argv):
    if len(argv) != 3:
        sys.stderr.write(__doc__)
        return 2
    source_dir, output_dir = argv[1], argv[2]
    os.makedirs(output_dir, exist_ok=True)
    for message in MESSAGES:
        with open(os.path.join(source_dir, message + ".json"), encoding="utf-8") as handle:
            raw = json.load(handle)
        if raw.get("xmlName") != message:
            raise SpecError("%s.json describes %r" % (message, raw.get("xmlName")))
        root = convert(raw, "")
        if root is None or root.get("type") != "Aggregate":
            raise SpecError("%s is not available in the %s edition at %s" % (message, COUNTRY, MAX_VERSION))
        # the request element itself is always written once per request; the OSR marks it optional
        root["required"], root["min"], root["max"] = True, 1, 1
        overlays = apply_overlays(message, root)
        check(root, "")
        spec = {
            "message": message,
            "edition": COUNTRY,
            "maxVersion": str(MAX_VERSION),
            "source": "Intuit OSR (qbXML), cut to %s <= %s by tools/gen-qbxml-spec.py" % (COUNTRY, MAX_VERSION),
            "overlays": overlays,
            "root": root,
        }
        target = os.path.join(output_dir, message + ".json")
        with open(target, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(spec, handle, ensure_ascii=True, separators=(",", ":"))
            handle.write("\n")
        print("%-22s %3d elements%s" % (message, count_elements(root), "  + " + "; ".join(overlays) if overlays else ""))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv))
    except SpecError as error:
        sys.stderr.write("gen-qbxml-spec: %s\n" % error)
        sys.exit(1)
