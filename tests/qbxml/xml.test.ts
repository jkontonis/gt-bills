import { describe, expect, it } from "vitest";
import { QbxmlBuildError, XmlSyntaxError, escapeXml, parseXmlDocument, serializeNode, serializeQbxml } from "@/lib/reckon/qbxml";
import type { XmlNode } from "@/lib/reckon/qbxml";

describe("escapeXml", () => {
  it("escapes the five special characters", () => {
    expect(escapeXml(`Smith & Sons <"quoted"> O'Brien`)).toBe("Smith &amp; Sons &lt;&quot;quoted&quot;&gt; O&apos;Brien");
  });

  it("does not double-escape what already looks like an entity", () => {
    expect(escapeXml("&amp;")).toBe("&amp;amp;");
  });

  it("writes every non-ASCII character as a numeric character reference", () => {
    expect(escapeXml("Café Délice – €5")).toBe("Caf&#233; D&#233;lice &#8211; &#8364;5");
    // outside the basic plane: one reference for the code point, not two for the surrogates
    expect(escapeXml("ok \u{1F414}")).toBe("ok &#128020;");
    expect(escapeXml("a\u007fb")).toBe("a&#127;b");
  });

  it("keeps the output pure ASCII", () => {
    const out = escapeXml("é中\u{1F414}’ plain");
    expect(/^[\x20-\x7e]*$/.test(out)).toBe(true);
  });

  it("removes characters XML 1.0 cannot carry at all", () => {
    expect(escapeXml("a\u0000b\u0001c\u0008d\u000be\u000cf\u001fg")).toBe("abcdefg");
    expect(escapeXml("x￾y￿z")).toBe("xyz");
    expect(escapeXml("lone \ud83d surrogate")).toBe("lone  surrogate");
  });

  it("keeps tabs and line breaks, as references a parser cannot normalise away", () => {
    expect(escapeXml("a\tb\nc\rd")).toBe("a&#9;b&#10;c&#13;d");
  });
});

describe("serializeQbxml", () => {
  const company: XmlNode = { name: "CompanyQueryRq", attrs: { requestID: "1" } };

  it("produces exactly the document Reckon's samples show, on one line", () => {
    expect(serializeQbxml([company])).toBe('<?xml version="1.0"?><?qbxml version="6.1"?><QBXML><QBXMLMsgsRq onError="continueOnError"><CompanyQueryRq requestID="1"/></QBXMLMsgsRq></QBXML>');
  });

  it("takes stopOnError", () => {
    expect(serializeQbxml([company], { onError: "stopOnError" })).toContain('<QBXMLMsgsRq onError="stopOnError">');
  });

  it("keeps the requests in the order given", () => {
    const xml = serializeQbxml([company, { name: "PreferencesQueryRq", attrs: { requestID: "2" } }, { name: "CompanyQueryRq", attrs: { requestID: "3" } }]);
    expect(xml.indexOf('requestID="1"')).toBeLessThan(xml.indexOf('requestID="2"'));
    expect(xml.indexOf('requestID="2"')).toBeLessThan(xml.indexOf('requestID="3"'));
  });

  it("escapes attribute values and text", () => {
    const xml = serializeQbxml([{ name: "VendorQueryRq", attrs: { requestID: 'a"b&c' }, children: [{ name: "FullName", text: "Café <A&B>" }] }]);
    expect(xml).toContain('requestID="a&quot;b&amp;c"');
    expect(xml).toContain("<FullName>Caf&#233; &lt;A&amp;B&gt;</FullName>");
  });

  it("refuses an empty document, an unknown onError and a bad element name", () => {
    expect(() => serializeQbxml([])).toThrow(QbxmlBuildError);
    expect(() => serializeQbxml([company], { onError: "rollbackOnError" as never })).toThrow(QbxmlBuildError);
    expect(() => serializeQbxml([{ name: "Bad Name" }])).toThrow(QbxmlBuildError);
    expect(() => serializeQbxml([{ name: "A", attrs: { "x y": "1" } }])).toThrow(QbxmlBuildError);
  });

  it("refuses an element that has both text and children", () => {
    expect(() => serializeNode({ name: "A", text: "x", children: [{ name: "B", text: "y" }] })).toThrow(QbxmlBuildError);
  });

  it("writes an empty text element as open and close tags, and an element with nothing as self-closing", () => {
    expect(serializeNode({ name: "Memo", text: "" })).toBe("<Memo></Memo>");
    expect(serializeNode({ name: "CompanyQueryRq" })).toBe("<CompanyQueryRq/>");
  });
});

describe("parseXmlDocument", () => {
  it("reads back what serializeQbxml wrote, text and all", () => {
    const nasty = `Smith & Sons <"x"> O'Brien café – \u{1F414}\ttab\nline`;
    const request: XmlNode = {
      name: "VendorAddRq",
      attrs: { requestID: "r&1" },
      children: [{ name: "VendorAdd", children: [{ name: "Name", text: nasty }, { name: "CompanyName", text: "" }] }],
    };
    const doc = parseXmlDocument(serializeQbxml([request]));
    expect(doc.instructions).toEqual([
      { target: "xml", attrs: { version: "1.0" } },
      { target: "qbxml", attrs: { version: "6.1" } },
    ]);
    expect(doc.root.name).toBe("QBXML");
    const set = doc.root.children?.[0] as XmlNode;
    expect(set.attrs).toEqual({ onError: "continueOnError" });
    expect(set.children?.[0]).toEqual(request);
  });

  it("keeps element order and tells an empty element from an absent value", () => {
    const doc = parseXmlDocument("<A><B>1</B><C/><B>2</B><D></D></A>");
    expect(doc.root.children).toEqual([{ name: "B", text: "1" }, { name: "C" }, { name: "B", text: "2" }, { name: "D", text: "" }]);
  });

  it("understands comments, CDATA, hex references, a byte order mark and layout white space", () => {
    const doc = parseXmlDocument('﻿<?xml version="1.0" ?>\r\n<!-- hello -->\r\n<A>\r\n  <B><![CDATA[x < y & z]]></B>\r\n  <C>&#x41;&#66;</C>\r\n</A>\r\n');
    expect(doc.root).toEqual({ name: "A", children: [{ name: "B", text: "x < y & z" }, { name: "C", text: "AB" }] });
  });

  it("keeps stray text next to child elements so the validator can object to it", () => {
    expect(parseXmlDocument("<A>oops<B>1</B></A>").root).toEqual({ name: "A", text: "oops", children: [{ name: "B", text: "1" }] });
  });

  const broken: Array<[string, string]> = [
    ["nothing at all", ""],
    ["text that is not XML", "hello"],
    ["an unclosed element", "<A><B>1</B>"],
    ["a mismatched closing tag", "<A><B>1</C></A>"],
    ["a bare ampersand", "<A>Smith & Sons</A>"],
    ["an unknown entity", "<A>&nbsp;</A>"],
    ["a reference to a forbidden character", "<A>&#0;</A>"],
    ["a raw control character", "<A>a\u0001b</A>"],
    ["an unquoted attribute", "<A b=1/>"],
    ["a repeated attribute", '<A b="1" b="2"/>'],
    ["a less-than sign in an attribute", '<A b="<"/>'],
    ["two root elements", "<A/><B/>"],
    ["text after the root", "<A/>trailing"],
    ["a DOCTYPE", '<!DOCTYPE A [<!ENTITY x "y">]><A>&x;</A>'],
    ["an XML declaration that is not first", '<?qbxml version="6.1"?><?xml version="1.0"?><A/>'],
    ["an unterminated comment", "<A><!-- oops</A>"],
    ["an unterminated tag", "<A"],
  ];
  it.each(broken)("refuses %s", (_what, xml) => {
    expect(() => parseXmlDocument(xml)).toThrow(XmlSyntaxError);
  });

  it("says where the problem is", () => {
    expect(() => parseXmlDocument("<A>\n  <B>1</C>\n</A>")).toThrow(/line 2, column 7/);
  });

  it("refuses absurdly deep nesting instead of overflowing the stack", () => {
    const deep = "<A>".repeat(5000) + "</A>".repeat(5000);
    expect(() => parseXmlDocument(deep)).toThrow(XmlSyntaxError);
  });
});
