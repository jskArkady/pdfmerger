(function () {
  "use strict";

  const fileInput = document.getElementById("fileInput");
  const dropZone = document.getElementById("queuePanel");
  const fileList = document.getElementById("fileList");
  const emptyState = document.getElementById("emptyState");
  const statusNode = document.getElementById("status");
  const mergeButton = document.getElementById("mergeButton");
  const clearButton = document.getElementById("clearButton");
  const sortSelect = document.getElementById("sortSelect");
  const downloadSlot = document.getElementById("downloadSlot");
  const fileCount = document.getElementById("fileCount");
  const pageCount = document.getElementById("pageCount");
  const rowTemplate = document.getElementById("fileRowTemplate");

  let files = [];
  let dragId = "";
  let downloadUrl = "";
  let addedOrder = 0;
  let isMerging = false;
  let pendingReads = [];
  let activeReads = 0;
  const MAX_CONCURRENT_READS = 2;

  const useWorker = typeof Worker === "function" && location.protocol !== "file:";
  const pdfMessages = {
    ENCRYPTED: "비밀번호로 보호된 PDF입니다. 보호를 해제한 사본을 추가하세요.",
    UNSUPPORTED_FORM: "양식이 포함된 PDF입니다. 해당 파일을 목록에서 제거하거나 일반 PDF로 내보낸 사본을 추가하세요.",
    UNSUPPORTED_FEATURE: "지원하지 않는 기능이 포함된 PDF입니다. 해당 파일을 목록에서 제거한 뒤 다시 시도하세요.",
    INVALID_PDF: "PDF 구조를 읽을 수 없습니다. 원본 프로그램에서 PDF로 다시 저장한 뒤 추가하세요.",
    LIMIT_EXCEEDED: "PDF 처리 한도를 초과했습니다. 문서를 나누거나 한 번에 병합하는 파일 수를 줄이세요."
  };

  function pdfErrorMessage(error) {
    return pdfMessages[error?.code] || "PDF를 처리할 수 없습니다. 파일을 확인한 뒤 다시 시도하세요.";
  }

  async function runWorker(message, transfer = []) {
    const worker = new Worker("src/pdf-worker.js");
    try {
      return await new Promise((resolve, reject) => {
        worker.onmessage = ({ data }) => data.error ? reject(data.error) : resolve(data);
        worker.onerror = worker.onmessageerror = () => reject(new Error("PDF worker failed"));
        worker.postMessage(message, transfer);
      });
    } finally {
      worker.terminate();
    }
  }

  function formatBytes(bytes) {
    if (bytes < 1024) {
      return `${bytes} B`;
    }
    const units = ["KB", "MB", "GB"];
    let value = bytes / 1024;
    let unitIndex = 0;
    while (value >= 1024 && unitIndex < units.length - 1) {
      value /= 1024;
      unitIndex += 1;
    }
    return `${value.toFixed(value >= 10 ? 1 : 2)} ${units[unitIndex]}`;
  }

  function setStatus(message, type) {
    statusNode.textContent = message || "";
    statusNode.classList.toggle("is-error", type === "error");
    statusNode.classList.toggle("is-warning", type === "warning");
  }

  function revokeDownload() {
    if (downloadUrl) {
      URL.revokeObjectURL(downloadUrl);
      downloadUrl = "";
    }
    downloadSlot.replaceChildren();
  }

  function updateSummary() {
    fileCount.textContent = String(files.length);
    pageCount.textContent = String(
      files.reduce((sum, item) => sum + (item.pageCount || 0), 0)
    );
  }

  function canMerge() {
    return !isMerging && files.length > 0 && files.every((item) => item.status === "ready");
  }

  function compareFiles(sortMode, left, right) {
    const nameCompare = left.file.name.localeCompare(right.file.name, "ko", {
      numeric: true,
      sensitivity: "base"
    });
    const fallback = left.addedOrder - right.addedOrder;

    if (sortMode === "nameAsc") {
      return nameCompare || fallback;
    }
    if (sortMode === "nameDesc") {
      return -nameCompare || fallback;
    }
    if (sortMode === "sizeAsc") {
      return left.file.size - right.file.size || nameCompare || fallback;
    }
    if (sortMode === "sizeDesc") {
      return right.file.size - left.file.size || nameCompare || fallback;
    }
    if (sortMode === "pagesAsc") {
      return left.pageCount - right.pageCount || nameCompare || fallback;
    }
    if (sortMode === "pagesDesc") {
      return right.pageCount - left.pageCount || nameCompare || fallback;
    }
    if (sortMode === "addedAsc") {
      return fallback;
    }
    return 0;
  }

  function applySort(sortMode) {
    if (isMerging || sortMode === "manual" || files.length < 2) {
      return;
    }
    revokeDownload();
    sortFiles(sortMode);
    setStatus("정렬을 적용했습니다.");
    render();
  }

  function sortFiles(sortMode) {
    files.sort((left, right) => compareFiles(sortMode, left, right));
  }

  function render() {
    const button = document.activeElement;
    const oldRow = fileList.contains(button) && button.closest(".file-row");
    const oldIndex = oldRow ? Array.from(fileList.children).indexOf(oldRow) : -1;
    fileList.replaceChildren();
    emptyState.hidden = files.length > 0;
    fileList.hidden = files.length === 0;

    files.forEach((item, index) => {
      const row = rowTemplate.content.firstElementChild.cloneNode(true);
      row.dataset.id = item.id;
      row.draggable = !isMerging;
      row.classList.toggle("is-dragging", item.id === dragId);
      row.querySelector(".file-name").textContent = item.file.name;

      const meta = row.querySelector(".file-meta");
      if (item.status === "error") {
        meta.innerHTML = "";
        const error = document.createElement("span");
        error.className = "file-error";
        error.textContent = item.error;
        meta.append(error);
      } else {
        const pageLabel =
          item.status === "ready" ? `${item.pageCount}페이지` : "읽는 중";
        meta.textContent = `${formatBytes(item.file.size)} · ${pageLabel}`;
      }

      row.querySelector(".move-up").disabled = isMerging || index === 0;
      row.querySelector(".move-down").disabled = isMerging || index === files.length - 1;
      row.querySelector(".remove").disabled = isMerging;
      row.querySelector(".move-up").addEventListener("click", () => moveItem(index, index - 1));
      row
        .querySelector(".move-down")
        .addEventListener("click", () => moveItem(index, index + 1));
      row.querySelector(".remove").addEventListener("click", () => removeItem(item.id));

      row.addEventListener("dragstart", (event) => {
        if (isMerging) {
          event.preventDefault();
          return;
        }
        dragId = item.id;
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", item.id);
        requestAnimationFrame(render);
      });
      row.addEventListener("dragend", () => {
        dragId = "";
        render();
      });
      row.addEventListener("dragover", (event) => {
        event.preventDefault();
        row.classList.add("is-drop-target");
      });
      row.addEventListener("dragleave", () => {
        row.classList.remove("is-drop-target");
      });
      row.addEventListener("drop", (event) => {
        event.preventDefault();
        row.classList.remove("is-drop-target");
        reorderById(event.dataTransfer.getData("text/plain"), item.id);
      });

      fileList.append(row);
    });

    fileInput.disabled = isMerging;
    clearButton.disabled = isMerging || files.length === 0;
    sortSelect.disabled = isMerging || files.length < 2;
    mergeButton.disabled = !canMerge();
    updateSummary();

    if (oldRow && !isMerging) {
      const sameRow = Array.from(fileList.children).find(row => row.dataset.id === oldRow.dataset.id);
      const row = sameRow || fileList.children[Math.min(oldIndex, files.length - 1)];
      const action = ["move-up", "move-down", "remove"].find(name => button.classList.contains(name));
      const sameButton = sameRow && action && sameRow.querySelector(`.${action}:enabled`);
      const next = sameButton || row?.querySelector(sameRow ? "button:enabled" : ".remove");
      (next || fileInput).focus();
    }
  }

  function moveItem(fromIndex, toIndex) {
    if (isMerging || toIndex < 0 || toIndex >= files.length) {
      return;
    }
    revokeDownload();
    sortSelect.value = "manual";
    const [item] = files.splice(fromIndex, 1);
    files.splice(toIndex, 0, item);
    setStatus("");
    render();
  }

  function reorderById(sourceId, targetId) {
    if (!sourceId || sourceId === targetId) {
      return;
    }
    const fromIndex = files.findIndex((item) => item.id === sourceId);
    const toIndex = files.findIndex((item) => item.id === targetId);
    if (fromIndex === -1 || toIndex === -1) {
      return;
    }
    moveItem(fromIndex, toIndex);
  }

  function removeItem(id) {
    if (isMerging) return;
    revokeDownload();
    files = files.filter((item) => {
      if (item.id !== id) return true;
      item.snapshot = null;
      return false;
    });
    pendingReads = pendingReads.filter((item) => item.id !== id);
    setStatus("");
    render();
  }

  function addFiles(fileListObject) {
    if (isMerging) return;
    const selected = Array.from(fileListObject).filter((file) => {
      return file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
    });

    if (selected.length === 0) {
      setStatus("PDF 파일만 추가할 수 있습니다.", "warning");
      return;
    }

    const limits = PdfMerger.LIMITS;
    if (files.length + selected.length > limits.files) {
      setStatus(`파일은 최대 ${limits.files}개까지 추가할 수 있습니다.`, "error");
      return;
    }
    if (selected.some((file) => file.size > limits.fileBytes)) {
      setStatus(`각 PDF는 ${formatBytes(limits.fileBytes)} 이하여야 합니다.`, "error");
      return;
    }
    const totalBytes = files.reduce((sum, item) => sum + item.file.size, 0)
      + selected.reduce((sum, file) => sum + file.size, 0);
    if (totalBytes > limits.totalBytes) {
      setStatus(`PDF의 전체 크기는 ${formatBytes(limits.totalBytes)} 이하여야 합니다.`, "error");
      return;
    }

    revokeDownload();
    const nextItems = selected.map((file) => ({
      id: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`,
      file,
      addedOrder: addedOrder++,
      snapshot: null,
      pageCount: 0,
      status: "loading",
      error: ""
    }));
    files = files.concat(nextItems);
    setStatus("파일을 확인하는 중입니다.");
    render();

    pendingReads.push(...nextItems);
    startPendingReads();
  }

  function startPendingReads() {
    while (activeReads < MAX_CONCURRENT_READS && pendingReads.length > 0) {
      const item = pendingReads.shift();
      if (!files.includes(item)) continue;
      activeReads += 1;
      readFile(item).finally(() => {
        activeReads -= 1;
        startPendingReads();
      });
    }
  }

  async function readFile(item) {
    try {
      const arrayBuffer = await item.file.arrayBuffer();
      // Removed files must not reappear or publish a stale result.
      if (!files.includes(item)) return;
      const info = useWorker
        ? await runWorker({ operation: "analyze", name: item.file.name, buffer: arrayBuffer }, [arrayBuffer])
        : PdfMerger.analyzePdfDocument(new Uint8Array(arrayBuffer), item.file.name);
      if (!files.includes(item)) return;
      item.snapshot = useWorker ? info.snapshot : arrayBuffer;
      item.pageCount = info.pageCount;
      item.status = "ready";
    } catch (error) {
      item.snapshot = null;
      if (!files.includes(item)) return;
      item.status = "error";
      item.error = pdfErrorMessage(error);
    } finally {
      if (files.includes(item)) updateReadStatus();
    }
  }

  function updateReadStatus() {
    const failed = files.filter((item) => item.status === "error").length;
    const activeSortMode = sortSelect.value;
    const didApplySort = activeSortMode !== "manual" && files.length > 1;
    if (didApplySort) {
      sortFiles(activeSortMode);
    }

    if (files.some((item) => item.status === "loading")) {
      setStatus("파일을 확인하는 중입니다.");
    } else if (failed > 0) {
      setStatus("일부 PDF를 읽을 수 없습니다. 해당 파일을 삭제한 뒤 다시 병합하세요.", "error");
    } else if (didApplySort) {
      setStatus(`${files.length}개 파일을 확인하고 정렬을 적용했습니다.`);
    } else {
      setStatus(`${files.length}개 파일을 확인했습니다.`);
    }
    render();
  }

  async function saveWithPicker(blob, summary) {
    let handle;
    setStatus("저장 위치를 선택하세요.");
    try {
      handle = await window.showSaveFilePicker({
        suggestedName: "merged.pdf",
        types: [{ description: "PDF Document", accept: { "application/pdf": [".pdf"] } }]
      });
    } catch (error) {
      if (error?.name === "AbortError") {
        setStatus("저장이 취소되었습니다.");
      } else if (error?.name === "SecurityError") {
        // A long merge outlives the click permission required by the picker.
        offerSave(blob, summary);
      } else {
        setStatus("저장할 수 없습니다. 저장 위치와 권한을 확인한 뒤 다시 시도하세요.", "error");
      }
      return;
    }

    let writable;
    try {
      writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      revokeDownload();
      setStatus(`${summary} 병합 및 저장이 완료되었습니다.`);
    } catch (error) {
      try {
        await writable?.abort?.();
      } catch {
        // The original save error is reported below.
      }
      setStatus("저장할 수 없습니다. 선택한 파일이 비어 있을 수 있습니다. 저장 위치와 권한을 확인한 뒤 다시 시도하세요.", "error");
    }
  }

  function offerSave(blob, summary) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "download-link";
    button.textContent = "병합 결과 저장";
    button.addEventListener("click", async () => {
      if (isMerging) return;
      isMerging = true;
      render();
      try {
        await saveWithPicker(blob, summary);
      } finally {
        isMerging = false;
        render();
      }
    });
    downloadSlot.replaceChildren(button);
    setStatus("병합이 완료되었습니다. ‘병합 결과 저장’ 버튼을 눌러 저장하세요.");
    button.focus();
  }

  async function mergeFiles() {
    if (!canMerge()) {
      return;
    }

    try {
      isMerging = true;
      render();
      revokeDownload();
      setStatus("PDF를 병합하는 중입니다.");
      const result = useWorker
        ? await runWorker({ operation: "merge", files: files.map(item => ({ name: item.file.name, snapshot: item.snapshot })) })
        : PdfMerger.mergePdfDocuments(files.map(item => ({ name: item.file.name, data: new Uint8Array(item.snapshot) })));
      const blob = result.blob || new Blob([result.bytes], { type: "application/pdf" });
      const summary = `${files.length}개 파일, ${result.pageCount}페이지`;

      // The picker empties an existing file immediately, so open it only after merging succeeds.
      if (window.showSaveFilePicker) {
        await saveWithPicker(blob, summary);
      } else {
        downloadUrl = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = downloadUrl;
        link.download = "merged.pdf";
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        setStatus(`${summary} 병합이 완료되었습니다. 다운로드가 시작되었습니다.`);
      }
    } catch (error) {
      const name = error?.fileName ? error.fileName + " — " : "";
      setStatus(name + pdfErrorMessage(error), "error");
    } finally {
      isMerging = false;
      render();
    }
  }

  fileInput.addEventListener("change", async () => {
    const selected = Array.from(fileInput.files);
    fileInput.value = "";
    await addFiles(selected);
  });

  clearButton.addEventListener("click", () => {
    if (isMerging) return;
    revokeDownload();
    files.forEach((item) => { item.snapshot = null; });
    files = [];
    pendingReads = [];
    sortSelect.value = "manual";
    setStatus("");
    render();
  });

  mergeButton.addEventListener("click", mergeFiles);
  sortSelect.addEventListener("change", () => applySort(sortSelect.value));

  dropZone.addEventListener("dragover", (event) => {
    event.preventDefault();
    if (Array.from(event.dataTransfer.types).includes("Files")) {
      dropZone.classList.add("is-over");
    }
  });

  dropZone.addEventListener("dragleave", () => {
    dropZone.classList.remove("is-over");
  });

  dropZone.addEventListener("drop", async (event) => {
    event.preventDefault();
    dropZone.classList.remove("is-over");
    if (event.dataTransfer.files && event.dataTransfer.files.length > 0) {
      await addFiles(event.dataTransfer.files);
    }
  });

  render();
})();
