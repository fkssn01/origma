#!/usr/bin/env node
import "dotenv/config";
import http from "http";
import fs from "fs/promises";
import path from "path";
import os from "os";
import crypto from "crypto";
import readline from "readline/promises";
import { GoogleGenAI } from "@google/genai";

const MODELS = ["gemini-4-hydrogen", "gemini-3.8-flash"];
const GLOBAL_CONFIG_PATH = path.join(os.homedir(), ".figma-to-next.json");
const undoHistory = new Map();

const CLI_ARGS = process.argv.slice(2);
const USE_NEXT_IMAGE = CLI_ARGS.includes("--next-image");

// --- CLI FLAGS & FIRST-TIME API KEY SETUP ---
async function getApiKey() {
  if (CLI_ARGS.includes("--help") || CLI_ARGS.includes("-h")) {
    console.log(`
Usage: npx figma-to-next-sync [options]

Run this command inside your Next.js project root, then open the
Origma plugin in Figma Desktop.

Options:
  --next-image   Emit next/image <Image /> components instead of <img> tags
  --reset-key    Replace your saved Gemini API key
  -h, --help     Show this help message
`);
    process.exit(0);
  }

  const resetRequested = CLI_ARGS.includes("--reset-key");

  if (!resetRequested && process.env.GEMINI_API_KEY) {
    return process.env.GEMINI_API_KEY.trim();
  }

  if (!resetRequested) {
    try {
      const saved = JSON.parse(await fs.readFile(GLOBAL_CONFIG_PATH, "utf-8"));
      if (saved.geminiApiKey) return saved.geminiApiKey.trim();
    } catch {}
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  console.log("\nFirst-time setup: Get a free Gemini API key at https://aistudio.google.com");
  const key = (await rl.question("Paste your GEMINI_API_KEY: ")).trim();
  rl.close();

  if (!key) {
    console.error("Error: A Gemini API key is required.");
    process.exit(1);
  }

  await fs.writeFile(GLOBAL_CONFIG_PATH, JSON.stringify({ geminiApiKey: key }, null, 2));
  console.log(`Saved API key to ${GLOBAL_CONFIG_PATH}\n`);
  return key;
}

// --- CONTENT-HASHED ASSET DEDUPLICATION ---
function hashBuffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function remapTreeAssetUrls(node, urlRemap) {
  if (!node || typeof node !== "object") return;
  if (node.exportedAsset && urlRemap.has(node.exportedAsset)) {
    node.exportedAsset = urlRemap.get(node.exportedAsset);
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      remapTreeAssetUrls(child, urlRemap);
    }
  }
}

async function syncAndDeduplicateAssets(assets, targetImgDir, imageFolder, trees = []) {
  const hashToPublicUrl = new Map();
  const urlPrefix = imageFolder ? `/images/${imageFolder}` : "/images";

  // Index existing files in targetImgDir so repeated assets across sections reuse existing files
  try {
    const existingEntries = await fs.readdir(targetImgDir, { withFileTypes: true });
    for (const entry of existingEntries) {
      if (!entry.isFile()) continue;
      const existingPath = path.join(targetImgDir, entry.name);
      const existingBuf = await fs.readFile(existingPath);
      hashToPublicUrl.set(hashBuffer(existingBuf), `${urlPrefix}/${entry.name}`);
    }
  } catch {}

  const urlRemap = new Map();
  let savedCount = 0;
  let reusedCount = 0;

  for (const asset of assets) {
    const buf = Buffer.from(asset.base64, "base64");
    const digest = hashBuffer(buf);

    if (hashToPublicUrl.has(digest)) {
      const canonicalUrl = hashToPublicUrl.get(digest);
      urlRemap.set(asset.publicUrl, canonicalUrl);
      reusedCount++;
      console.log(`  Reused asset  -> ${canonicalUrl} (deduped)`);
    } else {
      await fs.writeFile(path.join(targetImgDir, asset.fileName), buf);
      hashToPublicUrl.set(digest, asset.publicUrl);
      savedCount++;
      console.log(`  Synced asset  -> ${asset.publicUrl}`);
    }
  }

  if (urlRemap.size > 0) {
    for (const tree of trees) {
      remapTreeAssetUrls(tree, urlRemap);
    }
  }

  return { savedCount, reusedCount };
}

// --- AUTO-DETECT .JSX VS .TSX IN TARGET NEXT.JS REPO ---
async function detectProjectLanguage(projectRoot) {
  try {
    await fs.access(path.join(projectRoot, "tsconfig.json"));
    return { isTS: true, ext: "tsx" };
  } catch {
    return { isTS: false, ext: "jsx" };
  }
}

async function ensureSharedContainer(componentsRoot, isTS) {
  const uiDir = path.join(componentsRoot, "ui");
  const ext = isTS ? "tsx" : "jsx";
  const containerPath = path.join(uiDir, `Container.${ext}`);

  try {
    await fs.access(containerPath);
    return;
  } catch {}

  await fs.mkdir(uiDir, { recursive: true });
  const containerCode = isTS
    ? `import type { ReactNode } from "react";

interface ContainerProps {
  children: ReactNode;
  className?: string;
}

export default function Container({ children, className = "" }: ContainerProps) {
  return (
    <div className={\`mx-auto w-full max-w-7xl px-5 sm:px-8 lg:px-12 \${className}\`.trim()}>
      {children}
    </div>
  );
}
`
    : `export default function Container({ children, className = "" }) {
  return (
    <div className={\`mx-auto w-full max-w-7xl px-5 sm:px-8 lg:px-12 \${className}\`.trim()}>
      {children}
    </div>
  );
}
`;
  await fs.writeFile(containerPath, containerCode);
  console.log(`  Created shared wrapper -> components/ui/Container.${ext}`);
}

async function scanProjectContext(projectRoot, componentsRoot) {
  const discoveredComponents = [];
  const tokenLines = [];
  const installedLibs = [];
  let tailwindThemeSnippet = "";

  try {
    const pkgRaw = await fs.readFile(path.join(projectRoot, "package.json"), "utf-8");
    const pkg = JSON.parse(pkgRaw);
    const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
    for (const lib of ["lucide-react", "framer-motion", "clsx", "tailwind-merge"]) {
      if (allDeps[lib]) installedLibs.push(lib);
    }
  } catch {}

  const candidateDirs = [
    { dir: path.join(componentsRoot, "ui"), importPrefix: "@/components/ui" },
    { dir: componentsRoot, importPrefix: "@/components" },
  ];

  for (const { dir, importPrefix } of candidateDirs) {
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !/\.(jsx|js|tsx)$/.test(entry.name)) continue;
        if (/^Container\.(jsx|tsx)$/.test(entry.name)) continue;

        const filePath = path.join(dir, entry.name);
        const content = await fs.readFile(filePath, "utf-8");
        const lineCount = content.split("\n").length;

        if (importPrefix === "@/components" && lineCount > 180) continue;

        const baseName = entry.name.replace(/\.(jsx|js|tsx)$/, "");
        const compName = baseName.charAt(0).toUpperCase() + baseName.slice(1);

        discoveredComponents.push(
          `Component: ${compName} (import from "${importPrefix}/${baseName}")\n` +
            content.slice(0, 1400)
        );

        if (discoveredComponents.length >= 12) break;
      }
    } catch {}
  }

  // Extract CSS variables (supports standard :root tokens and Tailwind v4 @theme blocks)
  const cssCandidates = [
    path.join(projectRoot, "app", "globals.css"),
    path.join(projectRoot, "src", "app", "globals.css"),
    path.join(projectRoot, "styles", "globals.css"),
  ];

  for (const cssPath of cssCandidates) {
    try {
      const css = await fs.readFile(cssPath, "utf-8");
      const varMatches = css.match(/--[a-zA-Z0-9-_]+\s*:\s*[^;]+;/g) || [];
      tokenLines.push(...varMatches.slice(0, 50));
      break;
    } catch {}
  }

  // Extract custom colors/fonts from tailwind.config.* if present
  const twCandidates = [
    "tailwind.config.js",
    "tailwind.config.ts",
    "tailwind.config.mjs",
    "tailwind.config.cjs",
  ];
  for (const twFile of twCandidates) {
    try {
      const twRaw = await fs.readFile(path.join(projectRoot, twFile), "utf-8");
      tailwindThemeSnippet = twRaw.slice(0, 1600);
      break;
    } catch {}
  }

  const sections = [];
  if (installedLibs.length > 0) {
    sections.push(`INSTALLED PACKAGES: ${installedLibs.join(", ")}`);
  }
  if (tokenLines.length > 0) {
    sections.push(
      `EXISTING CSS THEME TOKENS (from globals.css):\n${tokenLines.join("\n")}`
    );
  }
  if (tailwindThemeSnippet) {
    sections.push(`TAILWIND CONFIG THEME:\n${tailwindThemeSnippet}`);
  }
  if (discoveredComponents.length > 0) {
    sections.push(
      `EXISTING REUSABLE UI COMPONENTS:\n\n${discoveredComponents.join("\n\n---\n\n")}`
    );
  }

  return {
    summary: sections.join("\n\n"),
    stats: `${discoveredComponents.length} reusable components, ${tokenLines.length} theme tokens${tailwindThemeSnippet ? ", tailwind.config" : ""}`,
  };
}

function getInteractivityInstructions(mode) {
  if (mode === "static") {
    return `10. INTERACTIVITY RULE: Do NOT add "use client" or React hooks. Output a pure Next.js Server Component.`;
  }

  const forcedNote =
    mode === "interactive"
      ? `You MUST include "use client"; at line 1 and wire up working React useState interactivity.`
      : `ONLY add "use client"; and useState when the UI naturally requires client interaction (navbars, FAQs/accordions, tabs, pricing toggles, modals, carousels, or interactive forms). Keep purely static sections as Server Components without "use client".`;

  return `
10. INTERACTIVITY & STATE RULE:
   ${forcedNote}
   - Navigation / Header: Add mobile menu drawer state (const [mobileOpen, setMobileOpen] = useState(false)), a responsive hamburger/close button (md:hidden) with aria-expanded, and a collapsible mobile menu panel.
   - FAQ / Accordion: Add accordion toggle state (const [openIndex, setOpenIndex] = useState(0)), store FAQ items in a clean array, toggle openIndex on click with aria-expanded, and rotate the chevron/plus indicator smoothly.
   - Tabs / Category Pills / Toggles: Add activeTab state (useState(0)) to switch active styling and displayed content.
`.trim();
}

function buildSystemPrompt(
  componentName,
  projectContextSummary,
  interactivityMode,
  artboardWidth,
  isTS,
  isResponsivePair = false
) {
  const langRule = isTS
    ? `1. Output ONLY valid, clean TypeScript React (.tsx) code—no explanations and no markdown code fences.`
    : `1. Output ONLY valid, clean JavaScript (.jsx) code—no TypeScript types/interfaces, no explanations, and no markdown code fences.`;

  const isOversizedArtboard = artboardWidth >= 1500;
  const scaleGuidance = isOversizedArtboard
    ? `The Desktop Figma artboard is ${artboardWidth}px wide (MacBook Pro 16" scale), which renders ~25% too big on standard laptop viewports. Normalize desktop sizes down by ~20% to clean standard Tailwind scale:
   - Hero H1: text-3xl sm:text-4xl lg:text-[42px] lg:leading-[1.15]
   - Section H2: text-2xl sm:text-3xl lg:text-[36px] lg:leading-[1.2]
   - Card H3: text-xl lg:text-2xl
   - Body / Lead text: text-sm sm:text-base lg:text-[17px]
   - Buttons: h-11 or h-12 px-6 text-sm sm:text-base rounded-xl
   - Section vertical padding: py-12 lg:py-20`
    : `Use clean, balanced Tailwind typography and spacing scale.`;

  const responsivePairRule = isResponsivePair
    ? `5. TRUE RESPONSIVE MERGE (DESKTOP + MOBILE PAIR): You are given BOTH the Mobile design (Screenshot 1) and the Desktop design (Screenshot 2) for this exact section. Use the Mobile frame's exact layout direction, stacking, font sizes, alignment, and visible elements as your default base Tailwind classes, and apply the Desktop frame's layout, grid/row arrangement, and normalized desktop sizes at the md: and lg: breakpoints.`
    : `5. Make the layout responsive (mobile-first: stack on mobile, expand cleanly on md:/lg:).`;

  const assetRule = USE_NEXT_IMAGE
    ? `8. CRITICAL ASSET RULE: Whenever a node has an "exportedAsset" property, import Image from "next/image" at the top of the file and render <Image src="..." alt="..." width={...} height={...} /> using that exact src path and the node's "size.w" and "size.h" values. NEVER hand-draw <svg> paths when "exportedAsset" is provided.`
    : `8. CRITICAL ASSET RULE: Whenever a node has an "exportedAsset" property, render an <img> tag pointing to that exact src path with descriptive alt text. NEVER hand-draw <svg> paths when "exportedAsset" is provided.`;

  return `
You are an expert Next.js and Tailwind CSS frontend engineer.
Convert the provided Figma design screenshot(s) and cleaned JSON node tree(s) into a production-ready Next.js component.

STRICT RULES:
${langRule}
2. Export a default functional component named ${componentName} (use PascalCase).
3. SHARED WRAPPER & SIDE ALIGNMENT RULE:
   - Always import Container from "@/components/ui/Container";
   - Keep the outer <section>, <header>, or <footer> full-width (w-full) for background colors/borders, and wrap inner content inside <Container>...</Container>.
   - NEVER write custom max-w-[1728px], max-w-[1440px], or px-[150px] wrappers inside sections.
4. PROPORTIONAL VIEWPORT SCALING: ${scaleGuidance}
${responsivePairRule}
6. Avoid rigid fixed pixel heights on containers holding text; let content breathe naturally.
7. Use semantic HTML (<section>, <header>, <nav>, <h1>-<h3>, <p>, <button>).
${assetRule}
9. COMPONENT & EXACT THEME TOKEN MAPPING:
   - Reuse EXISTING REUSABLE UI COMPONENTS listed below whenever they match elements in the Figma frame.
   - Compare Figma hex fills against the EXISTING CSS THEME TOKENS and TAILWIND CONFIG below. Whenever a Figma hex color matches (or is visually identical to) a defined CSS variable or Tailwind color token, use that semantic Tailwind utility (e.g., bg-primary, text-foreground, bg-[var(--brand)]) instead of raw arbitrary hex classes like bg-[#...].
${getInteractivityInstructions(interactivityMode)}
11. BUILT-IN MICRO-INTERACTIONS: Add tasteful CSS micro-interactions by default—buttons get "transition-all duration-200 hover:opacity-90 active:scale-[0.98] cursor-pointer", links get smooth hover transitions, and feature/pricing cards get subtle hover polish ("transition-all duration-300 hover:-translate-y-1 hover:shadow-md").
12. DRY DATA ARRAYS: Whenever a section has 3 or more repeated sibling cards, feature items, testimonials, or footer columns, extract their content into a clean top-level array and map over it with .map().
${projectContextSummary ? `\n${projectContextSummary}` : ""}
`.trim();
}

function buildTweakPrompt(isTS) {
  const langLine = isTS
    ? `1. Output ONLY the complete, updated TypeScript React (.tsx) file—no explanations and no markdown code fences.`
    : `1. Output ONLY the complete, updated JavaScript (.jsx) file—no TypeScript, no explanations, and no markdown code fences.`;
  return `
You are an expert Next.js and Tailwind CSS frontend engineer.
Modify the provided existing React component according to the user's requested tweak.

STRICT RULES:
${langLine}
2. Preserve the existing component name, imports (such as Container and /images/... asset paths), and structure unless the user explicitly asks to change them.
3. If the tweak introduces interactive state (useState), ensure "use client"; is at the very top of the file.
`.trim();
}

async function generateWithFallback(ai, contents, config) {
  let lastError;
  for (const model of MODELS) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        console.log(`  Calling ${model} (attempt ${attempt})...`);
        return await ai.models.generateContent({ model, contents, config });
      } catch (err) {
        lastError = err;
        const msg = err.message || "";
        const isTransient =
          msg.includes("503") || msg.includes("UNAVAILABLE") || msg.includes("429");
        if (!isTransient) throw err;
        console.log(`  ${model} busy—retrying/falling back in 1.5s...`);
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
  }
  throw lastError;
}

async function resolveTargetDirs() {
  const configured = (process.env.TARGET_PROJECT || "").trim();
  const projectRoot = configured ? path.resolve(configured) : process.cwd();

  try {
    await fs.access(projectRoot);
  } catch {
    throw new Error(`Target project folder not found: ${projectRoot}`);
  }

  let hasSrc = false;
  try {
    await fs.access(path.join(projectRoot, "src"));
    hasSrc = true;
  } catch {}

  return {
    projectRoot,
    projectName: path.basename(projectRoot),
    componentsRoot: hasSrc
      ? path.join(projectRoot, "src", "components")
      : path.join(projectRoot, "components"),
    publicRoot: path.join(projectRoot, "public"),
  };
}

function resolveComponentFilePath(
  { targetFile, componentName, componentFolder },
  projectRoot,
  componentsRoot,
  ext
) {
  if (targetFile) {
    return path.resolve(projectRoot, targetFile);
  }
  const cleanName =
    (componentName || "GeneratedSection").replace(/[^a-zA-Z0-9]/g, "") || "GeneratedSection";
  const safeName = cleanName.charAt(0).toUpperCase() + cleanName.slice(1);
  const compDir = componentFolder ? path.join(componentsRoot, componentFolder) : componentsRoot;
  return path.join(compDir, `${safeName}.${ext}`);
}

async function start() {
  const apiKey = await getApiKey();
  const ai = new GoogleGenAI({ apiKey });
  const initialTarget = await resolveTargetDirs();

  const server = http.createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      return res.end();
    }

    if (req.method === "GET" && req.url === "/health") {
      const { projectName } = await resolveTargetDirs();
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: true, project: projectName }));
    }

    // --- SINGLE / BATCH SECTION CONVERSION ---
    if (req.method === "POST" && req.url === "/convert") {
      try {
        let body = "";
        for await (const chunk of req) body += chunk;
        const {
          componentName,
          componentFolder = "",
          imageFolder = "",
          interactivityMode = "auto",
          tree,
          pngBase64,
          assets = [],
        } = JSON.parse(body);

        const cleanRawName =
          (componentName || "GeneratedSection").replace(/[^a-zA-Z0-9]/g, "") ||
          "GeneratedSection";
        const safeName = cleanRawName.charAt(0).toUpperCase() + cleanRawName.slice(1);
        const artboardWidth = tree?.size?.w || 1440;

        const { projectRoot, componentsRoot, publicRoot } = await resolveTargetDirs();
        const { isTS, ext } = await detectProjectLanguage(projectRoot);
        const targetCompDir = componentFolder
          ? path.join(componentsRoot, componentFolder)
          : componentsRoot;
        const targetImgDir = imageFolder
          ? path.join(publicRoot, "images", imageFolder)
          : path.join(publicRoot, "images");

        await fs.mkdir(targetCompDir, { recursive: true });
        await fs.mkdir(targetImgDir, { recursive: true });
        await ensureSharedContainer(componentsRoot, isTS);

        const projectContext = await scanProjectContext(projectRoot, componentsRoot);
        console.log(
          `\nArtboard: ${artboardWidth}px | Lang: .${ext} | Context: ${projectContext.stats}`
        );

        const { savedCount, reusedCount } = await syncAndDeduplicateAssets(
          assets,
          targetImgDir,
          imageFolder,
          [tree]
        );

        console.log(`Generating ${safeName}.${ext}...`);

        const response = await generateWithFallback(
          ai,
          [
            { inlineData: { mimeType: "image/png", data: pngBase64 } },
            {
              text: `Convert this Figma section into a Next.js + Tailwind CSS component:\n\n${JSON.stringify(tree, null, 2)}`,
            },
          ],
          {
            systemInstruction: buildSystemPrompt(
              safeName,
              projectContext.summary,
              interactivityMode,
              artboardWidth,
              isTS,
              false
            ),
            temperature: 0.2,
          }
        );

        const code = response.text
          .replace(/^```(?:tsx|jsx|typescript|javascript|ts|js)?\s*/i, "")
          .replace(/\s*```$/i, "")
          .trim();

        const outFile = path.join(targetCompDir, `${safeName}.${ext}`);
        await fs.writeFile(outFile, code);

        const relPath = path.relative(projectRoot, outFile);
        const importSubpath = componentFolder ? `${componentFolder}/${safeName}` : safeName;
        const importPath = `@/components/${importSubpath}`;
        const importSnippet = `import ${safeName} from "${importPath}";`;

        console.log(`Done! Saved to ${relPath}`);
        console.log(`Use in page: ${importSnippet}\n`);

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            componentName: safeName,
            importPath,
            file: relPath,
            importSnippet,
            assetCount: savedCount + reusedCount,
          })
        );
      } catch (err) {
        console.error("Error:", err.message);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    // --- RESPONSIVE DESKTOP + MOBILE PAIR MERGE ---
    if (req.method === "POST" && req.url === "/convert-responsive") {
      try {
        let body = "";
        for await (const chunk of req) body += chunk;
        const {
          componentName,
          componentFolder = "",
          imageFolder = "",
          interactivityMode = "auto",
          desktopTree,
          mobileTree,
          desktopPngBase64,
          mobilePngBase64,
          assets = [],
        } = JSON.parse(body);

        const cleanRawName =
          (componentName || "GeneratedSection").replace(/[^a-zA-Z0-9]/g, "") ||
          "GeneratedSection";
        const safeName = cleanRawName.charAt(0).toUpperCase() + cleanRawName.slice(1);
        const desktopWidth = desktopTree?.size?.w || 1440;
        const mobileWidth = mobileTree?.size?.w || 390;

        const { projectRoot, componentsRoot, publicRoot } = await resolveTargetDirs();
        const { isTS, ext } = await detectProjectLanguage(projectRoot);
        const targetCompDir = componentFolder
          ? path.join(componentsRoot, componentFolder)
          : componentsRoot;
        const targetImgDir = imageFolder
          ? path.join(publicRoot, "images", imageFolder)
          : path.join(publicRoot, "images");

        await fs.mkdir(targetCompDir, { recursive: true });
        await fs.mkdir(targetImgDir, { recursive: true });
        await ensureSharedContainer(componentsRoot, isTS);

        const projectContext = await scanProjectContext(projectRoot, componentsRoot);
        console.log(
          `\nResponsive Pair (${mobileWidth}px + ${desktopWidth}px) -> ${safeName}.${ext} | Context: ${projectContext.stats}`
        );

        const { savedCount, reusedCount } = await syncAndDeduplicateAssets(
          assets,
          targetImgDir,
          imageFolder,
          [desktopTree, mobileTree]
        );

        const response = await generateWithFallback(
          ai,
          [
            { inlineData: { mimeType: "image/png", data: mobilePngBase64 } },
            { inlineData: { mimeType: "image/png", data: desktopPngBase64 } },
            {
              text:
                `Screenshot 1 is the MOBILE layout (${mobileWidth}px) and Screenshot 2 is the DESKTOP layout (${desktopWidth}px).\n` +
                `Merge both into one responsive Next.js + Tailwind CSS component.\n\n` +
                `MOBILE JSON TREE:\n${JSON.stringify(mobileTree, null, 2)}\n\n` +
                `DESKTOP JSON TREE:\n${JSON.stringify(desktopTree, null, 2)}`,
            },
          ],
          {
            systemInstruction: buildSystemPrompt(
              safeName,
              projectContext.summary,
              interactivityMode,
              desktopWidth,
              isTS,
              true
            ),
            temperature: 0.2,
          }
        );

        const code = response.text
          .replace(/^```(?:tsx|jsx|typescript|javascript|ts|js)?\s*/i, "")
          .replace(/\s*```$/i, "")
          .trim();

        const outFile = path.join(targetCompDir, `${safeName}.${ext}`);
        await fs.writeFile(outFile, code);

        const relPath = path.relative(projectRoot, outFile);
        const importSubpath = componentFolder ? `${componentFolder}/${safeName}` : safeName;
        const importPath = `@/components/${importSubpath}`;
        const importSnippet = `import ${safeName} from "${importPath}";`;

        console.log(`Merged! Saved to ${relPath}`);
        console.log(`Use in page: ${importSnippet}\n`);

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            componentName: safeName,
            importPath,
            file: relPath,
            importSnippet,
            assetCount: savedCount + reusedCount,
          })
        );
      } catch (err) {
        console.error("Responsive merge error:", err.message);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    // --- AUTO PAGE ASSEMBLY AFTER BATCH ---
    if (req.method === "POST" && req.url === "/assemble-page") {
      try {
        let body = "";
        for await (const chunk of req) body += chunk;
        const { pageName = "LandingPage", componentFolder = "", sections = [] } = JSON.parse(body);

        const cleanPageName = pageName.replace(/[^a-zA-Z0-9]/g, "") || "LandingPage";
        const safePageName = cleanPageName.charAt(0).toUpperCase() + cleanPageName.slice(1);

        const { projectRoot, componentsRoot } = await resolveTargetDirs();
        const { ext } = await detectProjectLanguage(projectRoot);
        const targetCompDir = componentFolder
          ? path.join(componentsRoot, componentFolder)
          : componentsRoot;
        await fs.mkdir(targetCompDir, { recursive: true });

        const imports = sections
          .map((s) => `import ${s.componentName} from "${s.importPath}";`)
          .join("\n");
        const jsxTags = sections.map((s) => `      <${s.componentName} />`).join("\n");

        const pageCode = `${imports}

export default function ${safePageName}() {
  return (
    <main className="min-h-screen w-full overflow-x-clip">
${jsxTags}
    </main>
  );
}
`;

        const pageFile = path.join(targetCompDir, `${safePageName}.${ext}`);
        await fs.writeFile(pageFile, pageCode);

        const relPath = path.relative(projectRoot, pageFile);
        const importSubpath = componentFolder
          ? `${componentFolder}/${safePageName}`
          : safePageName;
        const importSnippet = `import ${safePageName} from "@/components/${importSubpath}";`;

        console.log(`Assembled page -> ${relPath}`);
        console.log(`Render anywhere with: ${importSnippet}\n`);

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            file: relPath,
            importSnippet,
          })
        );
      } catch (err) {
        console.error("Assembly error:", err.message);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    // --- QUICK TWEAK EXISTING COMPONENT ---
    if (req.method === "POST" && req.url === "/tweak") {
      try {
        let body = "";
        for await (const chunk of req) body += chunk;
        const payload = JSON.parse(body);
        const { instruction } = payload;

        const { projectRoot, componentsRoot } = await resolveTargetDirs();
        const { isTS, ext } = await detectProjectLanguage(projectRoot);
        const outFile = resolveComponentFilePath(payload, projectRoot, componentsRoot, ext);

        let currentCode;
        try {
          currentCode = await fs.readFile(outFile, "utf-8");
        } catch {
          throw new Error(
            `Component file not found yet (${path.basename(outFile)}). Convert it first!`
          );
        }

        console.log(`\nQuick Tweak on ${path.basename(outFile)}: "${instruction}"`);

        const response = await generateWithFallback(
          ai,
          [
            {
              text: `Apply this tweak to the React component below:\n\nREQUESTED TWEAK: ${instruction}\n\nEXISTING CODE:\n${currentCode}`,
            },
          ],
          { systemInstruction: buildTweakPrompt(isTS), temperature: 0.15 }
        );

        const updatedCode = response.text
          .replace(/^```(?:tsx|jsx|typescript|javascript|ts|js)?\s*/i, "")
          .replace(/\s*```$/i, "")
          .trim();

        const stack = undoHistory.get(outFile) || [];
        stack.push(currentCode);
        undoHistory.set(outFile, stack);

        await fs.writeFile(outFile, updatedCode);
        const relPath = path.relative(projectRoot, outFile);
        console.log(`Tweaked! Updated ${relPath}\n`);

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            file: relPath,
            canUndo: stack.length > 0,
          })
        );
      } catch (err) {
        console.error("Tweak error:", err.message);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    // --- UNDO LAST TWEAK ---
    if (req.method === "POST" && req.url === "/undo-tweak") {
      try {
        let body = "";
        for await (const chunk of req) body += chunk;
        const payload = JSON.parse(body);

        const { projectRoot, componentsRoot } = await resolveTargetDirs();
        const { ext } = await detectProjectLanguage(projectRoot);
        const outFile = resolveComponentFilePath(payload, projectRoot, componentsRoot, ext);
        const stack = undoHistory.get(outFile) || [];

        if (stack.length === 0) {
          throw new Error("Nothing to undo for this component.");
        }

        const previousCode = stack.pop();
        await fs.writeFile(outFile, previousCode);
        const relPath = path.relative(projectRoot, outFile);
        console.log(`Reverted last tweak -> ${relPath}\n`);

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            file: relPath,
            canUndo: stack.length > 0,
          })
        );
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    res.writeHead(404);
    res.end("Not found");
  });

  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      console.error("Port 4000 is already in use. Stop the other server first.");
      process.exit(1);
    }
    throw err;
  });

  server.listen(4000, () => {
    console.log("Figma-to-Next Sync CLI active!");
    console.log(`Target project: ${initialTarget.projectRoot}`);
    console.log(
      `Image tags: ${USE_NEXT_IMAGE ? "next/image (<Image />)" : "standard (<img>)"}`
    );
    console.log("Listening on http://localhost:4000 — open Origma in Figma Desktop to sync.\n");
  });
}

start();