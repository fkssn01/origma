import "dotenv/config";
import fs from "fs/promises";
import path from "path";
//test
const FIGMA_URL =
  "https://www.figma.com/design/k8fxQIuuWexEzyWIna0YoZ/Scaler-Dev-Customer-landing-Page?node-id=1-1234&t=AvUkl1stZlKaz30w-4";


function parseFigmaUrl(figmaUrl) {
  const url = new URL(figmaUrl);
  const pathParts = url.pathname.split("/"); // ["", "design", "k8fxQI...", "Scaler-Dev..."]
  const fileKey = pathParts[2];

  const rawNodeId = url.searchParams.get("node-id");
  const nodeId = rawNodeId.replace("-", ":"); // Convert "1-1234" -> "1:1234"

  return { fileKey, nodeId };
}

async function run() {
  const token = process.env.FIGMA_TOKEN;
  if (!token) {
    throw new Error("Missing FIGMA_TOKEN in your .env file!");
  }

  const { fileKey, nodeId } = parseFigmaUrl(FIGMA_URL);
  console.log(`Fetching File: ${fileKey} | Node: ${nodeId}...`);

  const headers = { "X-Figma-Token": token };


  const nodeRes = await fetch(
    `https://api.figma.com/v1/files/${fileKey}/nodes?ids=${encodeURIComponent(nodeId)}`,
    { headers }
  );
  if (!nodeRes.ok) {
    throw new Error(`Figma API error (${nodeRes.status}): ${await nodeRes.text()}`);
  }
  const nodeData = await nodeRes.json();


  const imageRes = await fetch(
    `https://api.figma.com/v1/images/${fileKey}?ids=${encodeURIComponent(nodeId)}&format=png&scale=2`,
    { headers }
  );
  const imageData = await imageRes.json();
  const imageUrl = imageData.images[nodeId];

  
  const pngFile = await fetch(imageUrl);
  const pngBuffer = Buffer.from(await pngFile.arrayBuffer());

  
  await fs.mkdir("output", { recursive: true });
  await fs.writeFile(
    path.join("output", "raw-node.json"),
    JSON.stringify(nodeData, null, 2)
  );
  await fs.writeFile(path.join("output", "preview.png"), pngBuffer);

  console.log("Done! Check output/raw-node.json and output/preview.png");
}

run().catch((err) => console.error(err.message));