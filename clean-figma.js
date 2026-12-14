import fs from "fs/promises";
import path from "path";


function rgbaToHex(color, opacity = 1) {
  if (!color) return null;
  const r = Math.round(color.r * 255);
  const g = Math.round(color.g * 255);
  const b = Math.round(color.b * 255);
  const a = (color.a ?? 1) * opacity;

  const toHex = (num) => num.toString(16).padStart(2, "0");
  const hex = `#${toHex(r)}${toHex(g)}${toHex(b)}`;

  return a < 0.99 ? `${hex} (opacity: ${a.toFixed(2)})` : hex;
}


function extractFills(fills) {
  if (!Array.isArray(fills)) return undefined;
  const visible = fills.filter((f) => f.visible !== false);
  if (visible.length === 0) return undefined;

  return visible.map((fill) => {
    if (fill.type === "SOLID") return rgbaToHex(fill.color, fill.opacity);
    if (fill.type === "IMAGE") return "IMAGE_PLACEHOLDER";
    return fill.type; // e.g., GRADIENT_LINEAR
  });
}


function cleanNode(node) {
  // Ignore hidden layers
  if (!node || node.visible === false) return null;

  const cleaned = {
    name: node.name,
    type: node.type,
  };

  // Width and height
  if (node.absoluteBoundingBox) {
    cleaned.size = {
      w: Math.round(node.absoluteBoundingBox.width),
      h: Math.round(node.absoluteBoundingBox.height),
    };
  }

  // Flexbox / Auto-Layout rules
  if (node.layoutMode && node.layoutMode !== "NONE") {
    cleaned.layout = {
      direction: node.layoutMode, // HORIZONTAL or VERTICAL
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

  // Colors, borders, and rounded corners
  const fills = extractFills(node.fills);
  if (fills) cleaned.fills = fills;

  const strokes = extractFills(node.strokes);
  if (strokes) {
    cleaned.border = {
      colors: strokes,
      width: node.strokeWeight || 1,
    };
  }

  if (node.cornerRadius) {
    cleaned.radius = Math.round(node.cornerRadius);
  }

  // Text content and typography
  if (node.type === "TEXT") {
    cleaned.text = node.characters;
    if (node.style) {
      cleaned.font = {
        family: node.style.fontFamily,
        size: node.style.fontSize,
        weight: node.style.fontWeight,
        lineHeight: node.style.lineHeightPx
          ? Math.round(node.style.lineHeightPx)
          : undefined,
        align: node.style.textAlignHorizontal,
      };
    }
  }

  
  const vectorTypes = ["VECTOR", "BOOLEAN_OPERATION", "STAR", "LINE"];
  if (vectorTypes.includes(node.type)) {
    cleaned.isVector = true;
    return cleaned;
  }

 
  if (Array.isArray(node.children) && node.children.length > 0) {
    const cleanChildren = node.children.map(cleanNode).filter(Boolean);
    if (cleanChildren.length > 0) {
      cleaned.children = cleanChildren;
    }
  }

  return cleaned;
}

async function run() {
  const rawPath = path.join("output", "raw-node.json");
  const rawText = await fs.readFile(rawPath, "utf-8");
  const rawData = JSON.parse(rawText);

  
  const rootDocument = Object.values(rawData.nodes)[0].document;
  const cleanedTree = cleanNode(rootDocument);

  const cleanPath = path.join("output", "clean-node.json");
  const cleanText = JSON.stringify(cleanedTree, null, 2);
  await fs.writeFile(cleanPath, cleanText);

  const rawLines = rawText.split("\n").length;
  const cleanLines = cleanText.split("\n").length;
  const reduction = Math.round(((rawLines - cleanLines) / rawLines) * 100);

  console.log(`Raw JSON:   ${rawLines} lines`);
  console.log(`Clean JSON: ${cleanLines} lines (${reduction}% smaller!)`);
  console.log("Saved to output/clean-node.json");
}

run().catch((err) => console.error(err.message));