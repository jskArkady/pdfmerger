const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const {
  PdfMergeError,
  LIMITS,
  analyzePdfDocument,
  mergePdfDocuments,
  _internal
} = require("../src/pdf-merger.js");

const { buildPdf, buildPdfWithRevisions, buildXrefStreamPdf, makeSinglePagePdf } = require("./pdf-fixtures.js");

function assertThrowsPdfError(action, expectedText) {
  assert.throws(
    action,
    (error) => error instanceof PdfMergeError && error.message.includes(expectedText)
  );
}

// ─── Basic merge tests ───

const firstPdf = makeSinglePagePdf("first");
const secondPdf = makeSinglePagePdf("second");

assert.equal(analyzePdfDocument(firstPdf, "first.pdf").pageCount, 1);

const merged = mergePdfDocuments([
  { name: "first.pdf", data: firstPdf },
  { name: "second.pdf", data: secondPdf }
]);
const mergedText = _internal.bytesToBinaryString(merged.bytes);

assert.equal(merged.pageCount, 2);
assert.deepEqual(
  merged.documents.map((document) => document.name),
  ["first.pdf", "second.pdf"]
);
assert.equal(analyzePdfDocument(merged.bytes, "merged.pdf").pageCount, 2);
assert.ok(mergedText.startsWith("%PDF-1.7"));
// IDs change when obsolete catalogs and unreferenced objects are excluded.
const mergedStructure = _internal.parseDocument(merged.bytes);
assert.equal(mergedStructure.objects.filter(o => /\/Type \/Catalog\b/.test(o.body)).length, 1);
assert.equal(mergedStructure.objects.filter(o => /\/Type \/Page\b/.test(o.body)).length, 2);
assert.equal(mergedStructure.objects.filter(o => /\/MediaBox \[0 0 200 200\]/.test(o.body)).length, 2);
assert.ok(mergedText.includes("(first 1 0 R literal)"));
assert.ok(mergedText.includes("(second 1 0 R literal)"));

const protectedReferenceText = [
  "<< /Next 1 0 R",
  "/Title (keep 1 0 R and (nested 1 0 R))",
  "/Code <3120302052>",
  "% keep 1 0 R",
  ">>"
].join("\n");
const rewrittenReferenceText = _internal.rewriteReferences(
  protectedReferenceText,
  new Map([["1 0", 9]])
);
assert.match(rewrittenReferenceText, /\/Next 9 0 R/);
assert.ok(rewrittenReferenceText.includes("(keep 1 0 R and (nested 1 0 R))"));
assert.ok(rewrittenReferenceText.includes("<3120302052>"));
assert.ok(rewrittenReferenceText.includes("% keep 1 0 R"));

const reversed = mergePdfDocuments([
  { name: "second.pdf", data: secondPdf },
  { name: "first.pdf", data: firstPdf }
]);
assert.deepEqual(
  reversed.documents.map((document) => document.name),
  ["second.pdf", "first.pdf"]
);

// PDF syntax inside strings and streams must not be treated as document structure.
const encryptTextPdf = makeSinglePagePdf("visible /Encrypt text");
assert.equal(analyzePdfDocument(encryptTextPdf, "encrypt-text.pdf").pageCount, 1);

const misleadingCatalogPdf = buildPdf(
  [
    "<< /Title (/Type /Catalog /Pages 99 0 R stream endobj) /Note (plain /Encrypt text) >>",
    "<< /Type /Catalog /Pages 3 0 R >>",
    "<< /Type /Pages /Kids [4 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 3 0 R >>"
  ],
  "/Info 1 0 R",
  2
);
const misleadingObjects = _internal.extractObjects(
  _internal.bytesToBinaryString(misleadingCatalogPdf),
  "syntax-in-string.pdf"
);
assert.equal(misleadingObjects.length, 4);
assert.ok(misleadingObjects[0].body.includes("stream endobj"));
assert.equal(
  analyzePdfDocument(misleadingCatalogPdf, "syntax-in-string.pdf").pageCount,
  1
);

// Incremental PDFs may contain more than one revision of the same object.
const revisedPdf = buildPdfWithRevisions([
  { id: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
  { id: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
  { id: 3, body: "<< /Type /Page /Parent 2 0 R >>" },
  { id: 2, body: "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>" },
  { id: 4, body: "<< /Type /Page /Parent 2 0 R >>" }
]);
const revisedInfo = analyzePdfDocument(revisedPdf, "revised.pdf");
assert.equal(revisedInfo.pageCount, 2);
assert.equal(revisedInfo.objectCount, 4);

const revisedMerged = mergePdfDocuments([{ name: "revised.pdf", data: revisedPdf }]);
const revisedMergedText = _internal.bytesToBinaryString(revisedMerged.bytes);
const revisedObjectIds = Array.from(
  revisedMergedText.matchAll(/^(\d+) 0 obj$/gm),
  (match) => Number(match[1])
);
assert.equal(revisedObjectIds.length, new Set(revisedObjectIds).size);
assert.equal(analyzePdfDocument(revisedMerged.bytes, "revised-merged.pdf").pageCount, 2);

const revisedRootPdf = buildPdfWithRevisions(
  [
    { id: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
    { id: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
    { id: 3, body: "<< /Type /Page /Parent 2 0 R >>" },
    { id: 4, body: "<< /Type /Catalog /Pages 5 0 R >>" },
    { id: 5, body: "<< /Type /Pages /Kids [6 0 R 7 0 R] /Count 2 >>" },
    { id: 6, body: "<< /Type /Page /Parent 5 0 R >>" },
    { id: 7, body: "<< /Type /Page /Parent 5 0 R >>" }
  ],
  4
);
assert.equal(analyzePdfDocument(revisedRootPdf, "revised-root.pdf").pageCount, 2);

// ─── Encrypted PDF test ───

const encryptedPdf = buildPdf(
  [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R >>"
  ],
  "/Encrypt 9 0 R"
);
assertThrowsPdfError(
  () => analyzePdfDocument(encryptedPdf, "encrypted.pdf"),
  "Encrypted"
);

// ─── Inflate unit test ───

const testString = "Hello, PDF Object Stream World!";
const testBytes = Buffer.from(testString, "utf-8");
const compressed = zlib.deflateSync(testBytes);
const decompressed = _internal.decompressFlateDecode(new Uint8Array(compressed));
assert.equal(
  _internal.bytesToBinaryString(decompressed),
  testString,
  "FlateDecode round-trip should produce original data"
);

// ─── Object Stream test (uncompressed) ───

const page11Body = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>";
const font12Body = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
const objStmIndex = "11 0 12 " + page11Body.length;
const objStmFirst = objStmIndex.length + 1;
const objStmStream = objStmIndex + "\n" + page11Body + font12Body;

const uncompressedObjStmPdf = buildXrefStreamPdf([
  "<< /Type /Catalog /Pages 2 0 R >>",
  "<< /Type /Pages /Kids [11 0 R] /Count 1 >>",
  `<< /Type /ObjStm /N 2 /First ${objStmFirst} /Length ${objStmStream.length} >>\nstream\n${objStmStream}\nendstream`
], {11: [3, 0], 12: [3, 1]});

const uncompressedResult = analyzePdfDocument(uncompressedObjStmPdf, "uncompressed-objstm.pdf");
assert.equal(uncompressedResult.pageCount, 1, "Uncompressed ObjStm: should find 1 page");

// ─── Object Stream test (FlateDecode compressed) ───

const compressedStreamData = zlib.deflateSync(Buffer.from(objStmStream, "binary"));
const compressedStreamStr = _internal.bytesToBinaryString(compressedStreamData);

const compressedObjStmPdf = buildXrefStreamPdf([
  "<< /Type /Catalog /Pages 2 0 R >>",
  "<< /Type /Pages /Kids [11 0 R] /Count 1 >>",
  `<< /Type /ObjStm /N 2 /First ${objStmFirst} /Filter/FlateDecode /Length ${compressedStreamData.length} >>\nstream\n${compressedStreamStr}\nendstream`
], {11: [3, 0], 12: [3, 1]});

const compressedResult = analyzePdfDocument(compressedObjStmPdf, "compressed-objstm.pdf");
assert.equal(compressedResult.pageCount, 1, "FlateDecode ObjStm: should find 1 page");

// A direct object in a later incremental revision must supersede an older ObjStm entry.
const compressedBase = _internal.bytesToBinaryString(compressedObjStmPdf);
const compressedPrev = Number(compressedBase.match(/startxref\s+(\d+)\s+%%EOF\s*$/)[1]);
const directRevision = `${compressedBase}11 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] >>\nendobj\n`;
const revisedObjStmPdf = _internal.binaryStringToBytes(`${directRevision}xref\n11 1\n${String(compressedBase.length).padStart(10, "0")} 00000 n \ntrailer\n<< /Size 14 /Root 1 0 R /Prev ${compressedPrev} >>\nstartxref\n${directRevision.length}\n%%EOF\n`);
const revisedObjStmDocument = _internal.parseDocument(
  revisedObjStmPdf,
  "revised-objstm.pdf"
);
assert.match(revisedObjStmDocument.objectMap.get("11 0").body, /\[0 0 300 300\]/);

// ─── Merge ObjStm PDF with normal PDF ───

const objStmMerged = mergePdfDocuments([
  { name: "objstm.pdf", data: compressedObjStmPdf },
  { name: "normal.pdf", data: firstPdf }
]);
assert.equal(objStmMerged.pageCount, 2, "Merging ObjStm PDF with normal PDF should produce 2 pages");
assert.equal(
  analyzePdfDocument(objStmMerged.bytes, "merged-objstm.pdf").pageCount,
  2,
  "Re-analyzing merged ObjStm output should find 2 pages"
);

// ─── Merge two ObjStm PDFs ───

const objStmMerged2 = mergePdfDocuments([
  { name: "objstm1.pdf", data: compressedObjStmPdf },
  { name: "objstm2.pdf", data: uncompressedObjStmPdf }
]);
assert.equal(objStmMerged2.pageCount, 2, "Merging two ObjStm PDFs should produce 2 pages");

// Stream data must remain opaque even when it contains PDF structure keywords.
const opaqueStream = "BT (prefix endstream 1 0 R literal\nendobj\n99 0 obj\n/Encrypt /Root 99 0 R\n\x00\xff) Tj ET";

function makeStreamPdf(payload, lengthValue, ending = "\n", lengthBefore = false) {
  const contentId = lengthBefore ? 5 : 4;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 200 200] >>",
    `<< /Type /Page /Parent 2 0 R /Contents ${contentId} 0 R >>`
  ];
  const streamObject = `<< /Note (stream /Length 1) /Nested << /Length 2 >> /Length ${lengthValue} >>${ending}stream${ending}${payload}${ending}endstream`;
  if (lengthBefore) objects.push(String(payload.length), streamObject);
  else objects.push(streamObject, String(payload.length));
  return buildPdf(objects);
}

function assertStreamPreserved(pdf, payload) {
  assert.equal(analyzePdfDocument(pdf, "opaque.pdf").pageCount, 1);
  const result = mergePdfDocuments([{ name: "opaque.pdf", data: pdf }, { name: "other.pdf", data: firstPdf }]);
  const text = _internal.bytesToBinaryString(result.bytes);
  // Locate actual stream delimiters independently of the PDF parser under test.
  const marker = /(?:\r\n|\r|\n)stream(?:\r\n|\r|\n)/.exec(text);
  assert.ok(marker);
  const start = marker.index + marker[0].length;
  assert.deepEqual(result.bytes.slice(start, start + payload.length), _internal.binaryStringToBytes(payload));
  assert.match(text.slice(0, marker.index).split("endobj").pop(), new RegExp(`/Length ${payload.length}(?:\\s|/)`));
  assert.equal(analyzePdfDocument(result.bytes, "opaque-merged.pdf").pageCount, 2);
}

for (const ending of ["\n", "\r\n", "\r"]) {
  assertStreamPreserved(makeStreamPdf(opaqueStream, opaqueStream.length, ending), opaqueStream);
  assertStreamPreserved(makeStreamPdf(opaqueStream, "5 0 R", ending), opaqueStream);
  assertStreamPreserved(makeStreamPdf(opaqueStream, "4 0 R", ending, true), opaqueStream);
}
assertStreamPreserved(makeStreamPdf("", 0), "");
assertStreamPreserved(makeStreamPdf(opaqueStream, `5 % length reference\n0 R`), opaqueStream);
assertStreamPreserved(makeStreamPdf(opaqueStream, "5 0 R/Extra true"), opaqueStream);

for (const length of [opaqueStream.length - 1, opaqueStream.length + 2, 999999, -1, "null"]) {
  assertThrowsPdfError(() => analyzePdfDocument(makeStreamPdf(opaqueStream, length), "bad-length.pdf"), "Length");
}
assertThrowsPdfError(() => analyzePdfDocument(makeStreamPdf(opaqueStream, "99 0 R"), "missing-length.pdf"), "indirect stream length");

// Follow /Prev when an incremental xref table omits the unchanged length object.
const indirectBase = _internal.bytesToBinaryString(makeStreamPdf(opaqueStream, "5 0 R"));
const previousXref = Number(indirectBase.match(/startxref\s+(\d+)/)[1]);
const incremental = indirectBase + `xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 6 /Root 1 0 R /Prev ${previousXref} >>\nstartxref\n${indirectBase.length}\n%%EOF\n`;
assertStreamPreserved(_internal.binaryStringToBytes(incremental), opaqueStream);

function appendStreamRevision(base, payload) {
  const previous = Number(base.match(/startxref\s+(\d+)\s+%%EOF\s*$/)[1]);
  let text = base;
  const streamOffset = text.length;
  text += `4 0 obj\n<< /Length 5 0 R >>\nstream\n${payload}\nendstream\nendobj\n`;
  const lengthOffset = text.length;
  text += `5 0 obj\n${payload.length}\nendobj\n`;
  const xrefOffset = text.length;
  text += `xref\n4 2\n${String(streamOffset).padStart(10, "0")} 00000 n \n${String(lengthOffset).padStart(10, "0")} 00000 n \ntrailer\n<< /Size 6 /Root 1 0 R /Prev ${previous} >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return text;
}
const changedStream = opaqueStream + " longer";
const changedRevision = appendStreamRevision(indirectBase, changedStream);
assertStreamPreserved(_internal.binaryStringToBytes(changedRevision), changedStream);
assertStreamPreserved(_internal.binaryStringToBytes(appendStreamRevision(changedRevision, "short")), "short");

const fakeLengthPayload = opaqueStream + "\nendstream\nendobj\n5 0 obj\n1\nendobj\n";
assertStreamPreserved(makeStreamPdf(fakeLengthPayload, "5 0 R"), fakeLengthPayload);
const freeLength = indirectBase.replace(/(xref[\s\S]*?)(\d{10}) 00000 n (\ntrailer)/, "$10000000000 00001 f $3");
assertThrowsPdfError(() => analyzePdfDocument(_internal.binaryStringToBytes(freeLength), "free-length.pdf"), "free or stale");

const compactStreamPdf = buildPdf([
  "<< /Type /Catalog /Pages 2 0 R >>",
  "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  "<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>",
  `<< /Type/XObject/Other 1/CustomRef 5 % reference\n0 R /Length ${opaqueStream.length}/Tag/Example >>\nstream\n${opaqueStream}\nendstream`,
  "42"
]);
assert.equal(analyzePdfDocument(compactStreamPdf).pageCount, 1);

// An ObjStm can itself contain a string with apparent stream delimiters.
const embeddedPage = "<< /Type /Page /Parent 2 0 R /Note (endstream 1 0 R endobj) >>";
const embeddedData = "11 0 " + embeddedPage;
const embeddedPdf = buildXrefStreamPdf([
  "<< /Type /Catalog /Pages 2 0 R >>",
  "<< /Type /Pages /Kids [11 0 R] /Count 1 /MediaBox [0 0 200 200] >>",
  `<< /Type /ObjStm /N 1 /First 5 /Length ${embeddedData.length} >>\nstream\n${embeddedData}\nendstream`
], {11: [3, 0]});
assert.equal(analyzePdfDocument(embeddedPdf, "embedded.pdf").pageCount, 1);
assert.ok(_internal.bytesToBinaryString(mergePdfDocuments([{data: embeddedPdf}]).bytes)
  .includes("(endstream 1 0 R endobj)"));

// Object-stream metadata must come from the outer dictionary, not literal text.
for (const prefix of [
  "/Note (/N 999) ",
  "/Note (/First 0) ",
  "/Note (/Filter /ASCII85Decode) ",
  "/Note (/N 999 /First 0 /Filter /ASCII85Decode) ",
  "/Nested << /N 999 /First 0 /Filter /ASCII85Decode >> ",
  "/Notes [(escaped \\( /N 999) << /First 0 >>] ",
  "% /N 999 /First 0 /Filter /ASCII85Decode\n",
  "/Note <2f4e20393939> "
]) {
  const pdf = buildXrefStreamPdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [11 0 R] /Count 1 >>",
    `<< ${prefix}/Type /ObjStm /N 2 /First ${objStmFirst} /Filter /FlateDecode /Length ${compressedStreamData.length} >>\nstream\n${compressedStreamStr}\nendstream`
  ], {11: [3, 0], 12: [3, 1]});
  assert.equal(analyzePdfDocument(pdf).pageCount, 1, prefix);
  assert.equal(analyzePdfDocument(mergePdfDocuments([{ data: pdf }]).bytes).pageCount, 1);
}

for (const filter of ["/FlateDecode", "[ % filter\n/FlateDecode ]", "/Flate#44ecode"]) {
  const pdf = buildXrefStreamPdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [11 0 R] /Count 1 >>",
    `<< /Type/ObjStm/#4e% count\n2/First% offset\n${objStmFirst}/Filter ${filter}/Length ${compressedStreamData.length} >>\nstream\n${compressedStreamStr}\nendstream`
  ], {11: [3, 0], 12: [3, 1]});
  assert.equal(analyzePdfDocument(pdf).pageCount, 1, filter);
}

const unsupportedFilterPipeline = buildXrefStreamPdf([
  "<< /Type /Catalog /Pages 2 0 R >>",
  "<< /Type /Pages /Kids [11 0 R] /Count 1 >>",
  `<< /Type /ObjStm /N 2 /First ${objStmFirst} /Filter [/FlateDecode /ASCII85Decode] /Length ${compressedStreamData.length} >>\nstream\n${compressedStreamStr}\nendstream`
], {11: [3, 0], 12: [3, 1]});
assertThrowsPdfError(() => analyzePdfDocument(unsupportedFilterPipeline), "filter");


for (const [data, code] of [
  [new Uint8Array(), "INVALID_PDF"],
  [buildPdf(["<< >>"], "/Encrypt 1 0 R"), "ENCRYPTED"],
  [buildPdf(["<< /Type /Catalog /AcroForm << >> >>"]), "UNSUPPORTED_FORM"],
  [new Uint8Array(LIMITS.fileBytes + 1), "LIMIT_EXCEEDED"]
]) {
  assert.throws(() => analyzePdfDocument(data, "sample.pdf"), error =>
    error instanceof PdfMergeError && error.fileName === "sample.pdf" && error.code === code);
}

console.log("pdf-merger tests passed");
