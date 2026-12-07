"use strict";

importScripts("pdf-merger.js");

self.onmessage = async ({ data }) => {
  try {
    if (data.operation === "analyze") {
      const info = PdfMerger.analyzePdfDocument(new Uint8Array(data.buffer), data.name);
      // Keep the analyzed bytes as an immutable snapshot for repeated merges.
      self.postMessage({ pageCount: info.pageCount, snapshot: new Blob([data.buffer]) });
    } else {
      const inputs = [];
      for (const { name, snapshot } of data.files) {
        inputs.push({ name, data: new Uint8Array(await snapshot.arrayBuffer()) });
      }
      const result = PdfMerger.mergePdfDocuments(inputs);
      const blob = new Blob([result.bytes], { type: "application/pdf" });
      self.postMessage({ blob, pageCount: result.pageCount });
    }
  } catch (error) {
    self.postMessage({ error: { code: error.code, fileName: error.fileName } });
  }
};
