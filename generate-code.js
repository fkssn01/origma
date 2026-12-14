import "dotenv/config";
import fs from "fs/promises";
import path from "path";
import { GoogleGenAI } from "@google/genai";


const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });


const SYSTEM_PROMPT = `
You are an expert Next.js and Tailwind CSS frontend engineer.
Your job is to convert the provided Figma design screenshot and cleaned JSON node tree into a production-ready Next.js component.

STRICT RULES:
1. Output ONLY valid, clean JavaScript (.jsx) code—no TypeScript, no explanations, and no markdown code fences.
2. Export a default functional component named GeneratedSection.
3. Use standard Tailwind CSS utility classes. Map exact colors (e.g., bg-[#1a1a2e], text-[#ffffff]), font sizes, font weights, border radii, and spacing from the JSON.
4. Make the layout responsive (mobile-first: stack columns on small screens using flex-col or grid-cols-1, then switch to md:flex-row or md:grid-cols-* on desktop).
5. Avoid rigid fixed pixel heights (like h-[642px]) on containers that hold text; let content breathe naturally with padding and min-h-* where needed.
6. Use semantic HTML (<section>, <header>, <nav>, <h1>-<h3>, <p>, <button>).
7. For image placeholders, use clean <div> containers or <img> tags with descriptive alt text and a subtle placeholder background.
8. For small icons/vectors, render clean inline <svg> elements or simple placeholder badges rather than importing external icon packages.
`.trim();


function stripCodeFences(rawOutput) {
  return rawOutput
    .replace(/^```(?:jsx|javascript|js)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
}

async function run() {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error("Missing GEMINI_API_KEY in your .env file!");
  }

  
  const cleanJsonPath = path.join("output", "clean-node.json");
  const previewPngPath = path.join("output", "preview.png");

  const cleanJsonText = await fs.readFile(cleanJsonPath, "utf-8");
  const imageBuffer = await fs.readFile(previewPngPath);
  const imageBase64 = imageBuffer.toString("base64");

  console.log("Sending Figma JSON + screenshot to Gemini...");


  const response = await ai.models.generateContent({
    model: "gemini-4-hydrogen",
    contents: [
      {
        inlineData: {
          mimeType: "image/png",
          data: imageBase64,
        },
      },
      {
        text: `Convert this Figma section into a Next.js + Tailwind CSS component. Here is the cleaned Figma node tree:\n\n${cleanJsonText}`,
      },
    ],
    config: {
      systemInstruction: SYSTEM_PROMPT,
      temperature: 0.2, 
    },
  });

  const finalCode = stripCodeFences(response.text);
  const outputComponentPath = path.join("output", "GeneratedSection.jsx");

  await fs.writeFile(outputComponentPath, finalCode);
  console.log(`Success! Component saved to ${outputComponentPath}`);
}

run().catch((err) => console.error("Error:", err.message));