import "dotenv/config";
import fs from "fs/promises";
import path from "path";
import { GoogleGenAI } from "@google/genai";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildSystemPrompt(componentName) {
  return `
You are an expert Next.js and Tailwind CSS frontend engineer.
Convert the provided Figma design screenshot and cleaned JSON node tree into a production-ready Next.js component.

STRICT RULES:
1. Output ONLY valid, clean JavaScript (.jsx) code—no TypeScript, no explanations, and no markdown code fences.
2. Export a default functional component named ${componentName}.
3. Use standard Tailwind CSS utility classes. Map exact colors (e.g., bg-[#003000], text-[#3dce3d]), font sizes, font weights, border radii, and spacing from the JSON.
4. Make the layout responsive (mobile-first: stack columns on small screens using flex-col or grid-cols-1, then switch to md:flex-row or md:grid-cols-* on desktop).
5. Avoid rigid fixed pixel heights on containers holding text; let content breathe naturally with padding and min-h-*.
6. Use semantic HTML (<section>, <header>, <nav>, <h1>-<h3>, <p>, <button>).
7. CRITICAL ASSET RULE: Whenever a node has an "exportedAsset" property (like "/images/logo-1-1235.svg"), you MUST render an <img> tag pointing to that exact src path with descriptive alt text and the node's width/height classes. NEVER hand-draw or guess <svg> paths when "exportedAsset" is provided.
`.trim();
}


async function figmaFetch(url, options = {}) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = await fetch(url, options);

    if (res.status === 429) {
      const retryAfter = Number(res.headers.get("retry-after") || 30);
      if (retryAfter > 25 || attempt === 2) {
        throw new Error(
          `Figma rate limit active. Wait ~${retryAfter} seconds and run again.`
        );
      }
      console.log(`  Rate limit hit—waiting ${retryAfter + 1}s before retrying...`);
      await sleep((retryAfter + 1) * 1000);
      continue;
    }

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    }
    return res;
  }
}

function parseFigmaUrl(figmaUrl) {
  const url = new URL(figmaUrl);
  const pathParts = url.pathname.split("/");
  const fileKey = pathParts[2];
  const rawNodeId = url.searchParams.get("node-id");

  if (!fileKey || !rawNodeId) {
    throw new Error("Invalid Figma URL. Make sure you copied the link to a specific frame (with ?node-id=...).");
  }

  return { fileKey, nodeId: rawNodeId.replace(/-/g, ":") };
}

function collectAssets(node, rootId, results = []) {
  if (!node || node.visible === false || results.length >= 8) return results;

  const isRoot = node.id === rootId;
  const safeName =
    (node.name || "asset")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "asset";
  const shortId = node.id.replace(":", "-");


  const vectorTypes = ["VECTOR", "BOOLEAN_OPERATION", "STAR"];
  const isPureVectorGroup =
    Array.isArray(node.children) &&
    node.children.length > 0 &&
    node.children.every((c) => vectorTypes.includes(c.type));

  const isSvgCandidate =
    !isRoot &&
    (/logo|icon/i.test(node.name) ||
      isPureVectorGroup ||
      vectorTypes.includes(node.type));

  if (isSvgCandidate) {
    results.push({
      id: node.id,
      format: "svg",
      fileName: `${safeName}-${shortId}.svg`,
    });
    return results;
  }

  const hasImageFill =
    !isRoot &&
    Array.isArray(node.fills) &&
    node.fills.some((f) => f.visible !== false && f.type === "IMAGE");

  if (hasImageFill) {
    results.push({
      id: node.id,
      format: "png",
      fileName: `${safeName}-${shortId}.png`,
    });
    return results;
  }

  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      collectAssets(child, rootId, results);
    }
  }

  return results;
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function downloadAssets(fileKey, assets, headers, imagesDir) {
  const assetMap = new Map();
  if (assets.length === 0) return assetMap;

 
  const missingAssets = [];
  for (const item of assets) {
    const localPath = path.join(imagesDir, item.fileName);
    if (await fileExists(localPath)) {
      assetMap.set(item.id, `/images/${item.fileName}`);
      console.log(`  Cached asset: public/images/${item.fileName}`);
    } else {
      missingAssets.push(item);
    }
  }

  for (const format of ["svg", "png"]) {
    const group = missingAssets.filter((a) => a.format === format);
    if (group.length === 0) continue;

    await sleep(1200); // Small pause to avoid Figma burst limits
    const idsParam = group.map((a) => a.id).join(",");
    const scaleParam = format === "png" ? "&scale=2" : "";

    const res = await figmaFetch(
      `https://api.figma.com/v1/images/${fileKey}?ids=${encodeURIComponent(idsParam)}&format=${format}${scaleParam}`,
      { headers }
    );
    const data = await res.json();

    for (const item of group) {
      const downloadUrl = data.images?.[item.id];
      if (!downloadUrl) continue;

      const fileRes = await fetch(downloadUrl);
      const buffer = Buffer.from(await fileRes.arrayBuffer());
      await fs.writeFile(path.join(imagesDir, item.fileName), buffer);

      assetMap.set(item.id, `/images/${item.fileName}`);
      console.log(`  Saved asset: public/images/${item.fileName}`);
    }
  }

  return assetMap;
}

function rgbaToHex(color, opacity = 1) {
  if (!color) return null;
  const r = Math.round(color.r * 255);
  const g = Math.round(color.g * 255);
  const b = Math.round(color.b * 255);
  const a = (color.a ?? 1) * opacity;
  const toHex = (n) => n.toString(16).padStart(2, "0");
  const hex = `#${toHex(r)}${toHex(g)}${toHex(b)}`;
  return a < 0.99 ? `${hex} (opacity: ${a.toFixed(2)})` : hex;
}

function cleanNode(node, assetMap) {
  if (!node || node.visible === false) return null;

  const cleaned = { name: node.name, type: node.type };

  if (node.absoluteBoundingBox) {
    cleaned.size = {
      w: Math.round(node.absoluteBoundingBox.width),
      h: Math.round(node.absoluteBoundingBox.height),
    };
  }

  if (assetMap.has(node.id)) {
    cleaned.exportedAsset = assetMap.get(node.id);
    return cleaned;
  }

  if (node.layoutMode && node.layoutMode !== "NONE") {
    cleaned.layout = {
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

  if (Array.isArray(node.fills)) {
    const visibleFills = node.fills.filter((f) => f.visible !== false);
    if (visibleFills.length > 0) {
      cleaned.fills = visibleFills.map((f) =>
        f.type === "SOLID" ? rgbaToHex(f.color, f.opacity) : f.type
      );
    }
  }

  if (node.cornerRadius) cleaned.radius = Math.round(node.cornerRadius);

  if (node.type === "TEXT") {
    cleaned.text = node.characters;
    if (node.style) {
      cleaned.font = {
        family: node.style.fontFamily,
        size: node.style.fontSize,
        weight: node.style.fontWeight,
        lineHeight: node.style.lineHeightPx ? Math.round(node.style.lineHeightPx) : undefined,
      };
    }
  }

  if (Array.isArray(node.children) && node.children.length > 0) {
    const kids = node.children.map((c) => cleanNode(c, assetMap)).filter(Boolean);
    if (kids.length > 0) cleaned.children = kids;
  }

  return cleaned;
}

async function run() {
  const figmaUrl = process.argv[2];
  const componentName = process.argv[3] || "GeneratedSection";

  if (!figmaUrl) {
    console.error('Usage: node convert.js "<figma-frame-url>" [ComponentName]');
    process.exit(1);
  }

  const { fileKey, nodeId } = parseFigmaUrl(figmaUrl);
  const headers = { "X-Figma-Token": process.env.FIGMA_TOKEN };

  console.log(`\n1. Fetching Figma node ${nodeId}...`);
  const nodeRes = await figmaFetch(
    `https://api.figma.com/v1/files/${fileKey}/nodes?ids=${encodeURIComponent(nodeId)}`,
    { headers }
  );
  const rawData = await nodeRes.json();
  const rootDoc = Object.values(rawData.nodes)[0].document;

  await sleep(1000);
  const previewRes = await figmaFetch(
    `https://api.figma.com/v1/images/${fileKey}?ids=${encodeURIComponent(nodeId)}&format=png&scale=2`,
    { headers }
  );
  const previewData = await previewRes.json();
  const pngBuffer = Buffer.from(
    await (await fetch(previewData.images[nodeId])).arrayBuffer()
  );

  const imagesDir = path.join("output", "public", "images");
  const componentsDir = path.join("output", "components");
  await fs.mkdir(imagesDir, { recursive: true });
  await fs.mkdir(componentsDir, { recursive: true });
  await fs.writeFile(path.join("output", "preview.png"), pngBuffer);

  console.log("2. Extracting real SVGs & images...");
  const assets = collectAssets(rootDoc, rootDoc.id);
  const assetMap = await downloadAssets(fileKey, assets, headers, imagesDir);

  console.log("3. Cleaning JSON blueprint...");
  const cleanedTree = cleanNode(rootDoc, assetMap);
  const cleanJsonText = JSON.stringify(cleanedTree, null, 2);
  await fs.writeFile(path.join("output", "clean-node.json"), cleanJsonText);

  console.log(`4. Generating ${componentName}.jsx with Gemini...`);
  const response = await ai.models.generateContent({
    model: "gemini-4-hydrogen",
    contents: [
      { inlineData: { mimeType: "image/png", data: pngBuffer.toString("base64") } },
      { text: `Convert this Figma section into a Next.js + Tailwind CSS component:\n\n${cleanJsonText}` },
    ],
    config: { systemInstruction: buildSystemPrompt(componentName), temperature: 0.2 },
  });

  const code = response.text
    .replace(/^```(?:jsx|javascript|js)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  const outFile = path.join(componentsDir, `${componentName}.jsx`);
  await fs.writeFile(outFile, code);
  console.log(`\nDone! Component saved to ${outFile}`);
}

run().catch((err) => console.error("Error:", err.message));