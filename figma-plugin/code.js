figma.showUI(__html__, { width: 340, height: 475 });

function rgbToHex(color, opacity = 1) {
  const r = Math.round(color.r * 255);
  const g = Math.round(color.g * 255);
  const b = Math.round(color.b * 255);
  const toHex = (n) => n.toString(16).padStart(2, "0");
  const hex = `#${toHex(r)}${toHex(g)}${toHex(b)}`;
  return opacity < 0.99 ? `${hex} (opacity: ${opacity.toFixed(2)})` : hex;
}

function toPascalCase(rawName) {
  const cleaned = (rawName || "")
    .replace(/[^a-zA-Z0-9\s_-]/g, " ")
    .trim();
  if (!cleaned) return "GeneratedSection";
  const pascal = cleaned
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join("");
  return /^[0-9]/.test(pascal) ? `Section${pascal}` : pascal;
}

const VECTOR_TYPES = ["VECTOR", "BOOLEAN_OPERATION", "STAR", "ELLIPSE", "POLYGON"];

function containsText(node) {
  if (node.type === "TEXT") return true;
  if ("children" in node && Array.isArray(node.children)) {
    return node.children.some(containsText);
  }
  return false;
}

function detectAssetFormat(node, isRoot) {
  if (isRoot || node.width === 0 || node.height === 0) return null;

  if ("fills" in node && Array.isArray(node.fills)) {
    const hasImage = node.fills.some((f) => f.visible !== false && f.type === "IMAGE");
    if (hasImage) return "PNG";
  }

  if (/logo|icon|illustration|graphic|badge/i.test(node.name)) {
    return "SVG";
  }

  if (["VECTOR", "BOOLEAN_OPERATION", "STAR"].includes(node.type)) {
    return "SVG";
  }

  if (
    ["GROUP", "FRAME", "INSTANCE", "COMPONENT"].includes(node.type) &&
    Array.isArray(node.children) &&
    node.children.length > 0 &&
    !containsText(node) &&
    node.children.some((c) => VECTOR_TYPES.includes(c.type))
  ) {
    return "SVG";
  }

  return null;
}

function sanitizeSubfolder(raw) {
  return (raw || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/[^a-zA-Z0-9/_-]/g, "")
    .replace(/^\/+|\/+$/g, "");
}

// Pass assets = null when serializing the companion mobile frame to avoid duplicate file exports
async function serializeNode(node, isRoot = false, assets = [], imageSubfolder = "") {
  if (!node || node.visible === false) return null;

  const out = {
    name: node.name,
    type: node.type,
    size: { w: Math.round(node.width), h: Math.round(node.height) },
  };

  const assetFormat =
    Array.isArray(assets) && assets.length < 15 ? detectAssetFormat(node, isRoot) : null;

  if (assetFormat) {
    try {
      const safeName =
        (node.name || "asset")
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "") || "asset";
      const shortId = node.id.replace(/[^a-zA-Z0-9]/g, "-");
      const ext = assetFormat.toLowerCase();
      const fileName = `${safeName}-${shortId}.${ext}`;
      const folderPrefix = imageSubfolder ? `${imageSubfolder}/` : "";
      const publicUrl = `/images/${folderPrefix}${fileName}`;

      const bytes = await node.exportAsync(
        assetFormat === "SVG"
          ? { format: "SVG" }
          : { format: "PNG", constraint: { type: "SCALE", value: 2 } }
      );

      assets.push({ fileName, publicUrl, bytes });
      out.exportedAsset = publicUrl;
      return out;
    } catch (e) {}
  }

  if ("layoutMode" in node && node.layoutMode !== "NONE") {
    out.layout = {
      direction: node.layoutMode,
      gap: node.itemSpacing || 0,
      justify: node.primaryAxisAlignItems,
      align: node.counterAxisAlignItems,
      padding: [
        node.paddingTop || 0,
        node.paddingRight || 0,
        node.paddingBottom || 0,
        node.paddingLeft || 0,
      ],
    };
  }

  if ("fills" in node && Array.isArray(node.fills)) {
    const visible = node.fills.filter((f) => f.visible !== false);
    if (visible.length > 0) {
      out.fills = visible.map((f) =>
        f.type === "SOLID" ? rgbToHex(f.color, f.opacity ?? 1) : f.type
      );
    }
  }

  if ("cornerRadius" in node && typeof node.cornerRadius === "number" && node.cornerRadius > 0) {
    out.radius = Math.round(node.cornerRadius);
  }

  if (node.type === "TEXT") {
    out.text = node.characters;
    if (typeof node.fontSize === "number") out.fontSize = node.fontSize;
    if (typeof node.fontWeight === "number") out.fontWeight = node.fontWeight;
    if (node.fontName && typeof node.fontName === "object") out.fontFamily = node.fontName.family;
  }

  if ("children" in node && Array.isArray(node.children)) {
    const kids = [];
    for (const child of node.children) {
      const serialized = await serializeNode(child, false, assets, imageSubfolder);
      if (serialized) kids.push(serialized);
    }
    if (kids.length > 0) out.children = kids;
  }

  return out;
}

function detectResponsivePair(selection) {
  if (selection.length !== 2) return null;
  const [wider, narrower] = [...selection].sort((a, b) => b.width - a.width);
  if (wider.width >= 768 && narrower.width <= 600) {
    return { desktop: wider, mobile: narrower };
  }
  return null;
}

function buildOrderedBatchPlan(selection) {
  const sorted = [...selection].sort((a, b) => {
    const ay = a.absoluteBoundingBox ? a.absoluteBoundingBox.y : a.y;
    const by = b.absoluteBoundingBox ? b.absoluteBoundingBox.y : b.y;
    if (Math.abs(ay - by) > 10) return ay - by;
    const ax = a.absoluteBoundingBox ? a.absoluteBoundingBox.x : a.x;
    const bx = b.absoluteBoundingBox ? b.absoluteBoundingBox.x : b.x;
    return ax - bx;
  });

  const used = new Set();
  return sorted.map((node) => {
    const base = toPascalCase(node.name);
    let candidate = base;
    let counter = 2;
    while (used.has(candidate)) {
      candidate = `${base}${counter++}`;
    }
    used.add(candidate);
    return { node, componentName: candidate };
  });
}

function broadcastSelection() {
  const sel = figma.currentPage.selection;
  if (sel.length === 0) {
    figma.ui.postMessage({ type: "SELECTION_CHANGED", count: 0 });
    return;
  }

  if (sel.length === 1) {
    const primary = sel[0];
    figma.ui.postMessage({
      type: "SELECTION_CHANGED",
      count: 1,
      layerName: primary.name,
      suggestedName: toPascalCase(primary.name),
      width: Math.round(primary.width),
      height: Math.round(primary.height),
    });
    return;
  }

  const pair = detectResponsivePair(sel);
  const plan = buildOrderedBatchPlan(sel);
  const parentName =
    sel[0].parent && sel[0].parent.type !== "PAGE" ? sel[0].parent.name : "LandingPage";

  figma.ui.postMessage({
    type: "SELECTION_CHANGED",
    count: sel.length,
    isResponsivePair: Boolean(pair),
    desktopWidth: pair ? Math.round(pair.desktop.width) : null,
    mobileWidth: pair ? Math.round(pair.mobile.width) : null,
    suggestedResponsiveName: pair ? toPascalCase(pair.desktop.name) : null,
    suggestedPageName: toPascalCase(parentName),
    batchNames: plan.map((p) => p.componentName),
  });
}

figma.on("selectionchange", broadcastSelection);

(async () => {
  const saved = (await figma.clientStorage.getAsync("folderPrefs")) || {};
  figma.ui.postMessage({ type: "INIT_PREFS", prefs: saved });
  broadcastSelection();
})();

let activeBatch = null;

async function exportAndSendBatchItem(index) {
  if (!activeBatch || index >= activeBatch.plan.length) return;

  const { node, componentName } = activeBatch.plan[index];
  const assets = [];
  const tree = await serializeNode(node, true, assets, activeBatch.imageFolder);
  const pngBytes = await node.exportAsync({
    format: "PNG",
    constraint: { type: "SCALE", value: 2 },
  });

  figma.ui.postMessage({
    type: "BATCH_ITEM_READY",
    index,
    total: activeBatch.plan.length,
    componentName,
    componentFolder: activeBatch.componentFolder,
    imageFolder: activeBatch.imageFolder,
    pageName: activeBatch.pageName,
    tree,
    pngBytes,
    assets,
  });
}

figma.ui.onmessage = async (msg) => {
  if (msg.type === "CONVERT") {
    const selection = figma.currentPage.selection;
    if (selection.length === 0) {
      figma.ui.postMessage({ type: "ERROR", message: "Click a frame in Figma first!" });
      return;
    }

    const componentFolder = sanitizeSubfolder(msg.componentFolder);
    const imageFolder = sanitizeSubfolder(msg.imageFolder);
    await figma.clientStorage.setAsync("folderPrefs", { componentFolder, imageFolder });

    // Responsive Desktop + Mobile Pair mode
    const pair = msg.forceBatch ? null : detectResponsivePair(selection);
    if (pair) {
      const assets = [];
      const desktopTree = await serializeNode(pair.desktop, true, assets, imageFolder);
      const mobileTree = await serializeNode(pair.mobile, true, null, imageFolder);

      const desktopPngBytes = await pair.desktop.exportAsync({
        format: "PNG",
        constraint: { type: "SCALE", value: 2 },
      });
      const mobilePngBytes = await pair.mobile.exportAsync({
        format: "PNG",
        constraint: { type: "SCALE", value: 2 },
      });

      figma.ui.postMessage({
        type: "RESPONSIVE_PAIR_READY",
        componentName: msg.componentName || toPascalCase(pair.desktop.name),
        componentFolder,
        imageFolder,
        desktopTree,
        mobileTree,
        desktopPngBytes,
        mobilePngBytes,
        assets,
      });
      return;
    }

    // Single-frame mode
    if (selection.length === 1) {
      const target = selection[0];
      const assets = [];
      const tree = await serializeNode(target, true, assets, imageFolder);
      const pngBytes = await target.exportAsync({
        format: "PNG",
        constraint: { type: "SCALE", value: 2 },
      });

      figma.ui.postMessage({
        type: "FRAME_READY",
        componentName: msg.componentName || toPascalCase(target.name),
        componentFolder,
        imageFolder,
        tree,
        pngBytes,
        assets,
      });
      return;
    }

    // Multi-frame batch mode
    activeBatch = {
      plan: buildOrderedBatchPlan(selection),
      componentFolder,
      imageFolder,
      pageName: toPascalCase(msg.componentName || "LandingPage"),
    };
    await exportAndSendBatchItem(0);
  }

  if (msg.type === "BATCH_NEXT") {
    if (!activeBatch) return;
    await exportAndSendBatchItem(msg.nextIndex);
  }
};