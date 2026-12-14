import "dotenv/config";
import http from "http";
import fs from "fs/promises";
import path from "path";
import { GoogleGenAI } from "@google/genai";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const MODELS = ["gemini-4-hydrogen", "gemini-3.8-flash"];
const undoHistory = new Map();

// --- AUTO-DETECT .JSX VS .TSX IN TARGET NEXT.JS REPO ---
async function detectProjectLanguage(projectRoot) {
  if (!projectRoot) return { isTS: false, ext: "jsx" };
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
  if (!projectRoot) return { summary: "", stats: "standalone mode" };

  const discoveredComponents = [];
  const tokenLines = [];
  const installedLibs = [];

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

  const cssCandidates = [
    path.join(projectRoot, "app", "globals.css"),
    path.join(projectRoot, "src", "app", "globals.css"),
    path.join(projectRoot, "styles", "globals.css"),
  ];

  for (const cssPath of cssCandidates) {
    try {
      const css = await fs.readFile(cssPath, "utf-8");
      const varMatches = css.match(/--[a-zA-Z0-9-_]+\s*:\s*[^;]+;/g) || [];
      tokenLines.push(...varMatches.slice(0, 35));
      break;
    } catch {}
  }

  const sections = [];
  if (installedLibs.length > 0) {
    sections.push(`INSTALLED PACKAGES: ${installedLibs.join(", ")}`);
  }
  if (tokenLines.length > 0) {
    sections.push(
      `EXISTING THEME TOKENS (from globals.css):\n${tokenLines.join("\n")}`
    );
  }
  if (discoveredComponents.length > 0) {
    sections.push(
      `EXISTING REUSABLE UI COMPONENTS:\n\n${discoveredComponents.join("\n\n---\n\n")}`
    );
  }

  return {
    summary: sections.join("\n\n"),
    stats: `${discoveredComponents.length} reusable components, ${tokenLines.length} theme tokens`,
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
8. CRITICAL ASSET RULE: Whenever a node has an "exportedAsset" property, render an <img> tag pointing to that exact src path with descriptive alt text. NEVER hand-draw <svg> paths when "exportedAsset" is provided.
9. COMPONENT & TOKEN REUSE: Reuse EXISTING REUSABLE UI COMPONENTS and THEME TOKENS listed below whenever they match elements in the Figma frame.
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

async function generateWithFallback(contents, config) {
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
  if (!configured) {
    return {
      mode: "local-output",
      projectRoot: null,
      componentsRoot: path.resolve("output", "components"),
      publicRoot: path.resolve("output", "public"),
    };
  }

  const projectRoot = path.resolve(configured);
  try {
    await fs.access(projectRoot);
  } catch {
    throw new Error(`TARGET_PROJECT folder not found: ${projectRoot}`);
  }

  let hasSrc = false;
  try {
    await fs.access(path.join(projectRoot, "src"));
    hasSrc = true;
  } catch {}

  return {
    mode: "nextjs-project",
    projectRoot,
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
  const baseDir = projectRoot || process.cwd();
  if (targetFile) {
    return path.resolve(baseDir, targetFile);
  }
  const cleanName =
    (componentName || "GeneratedSection").replace(/[^a-zA-Z0-9]/g, "") || "GeneratedSection";
  const safeName = cleanName.charAt(0).toUpperCase() + cleanName.slice(1);
  const compDir = componentFolder ? path.join(componentsRoot, componentFolder) : componentsRoot;
  return path.join(compDir, `${safeName}.${ext}`);
}

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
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

      const { mode, projectRoot, componentsRoot, publicRoot } = await resolveTargetDirs();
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

      await fs.mkdir("output", { recursive: true });
      const cleanJsonText = JSON.stringify(tree, null, 2);
      await fs.writeFile(path.join("output", "clean-node.json"), cleanJsonText);
      await fs.writeFile(
        path.join("output", "preview.png"),
        Buffer.from(pngBase64, "base64")
      );

      for (const asset of assets) {
        await fs.writeFile(
          path.join(targetImgDir, asset.fileName),
          Buffer.from(asset.base64, "base64")
        );
        console.log(`  Synced asset -> ${asset.publicUrl}`);
      }

      console.log(`Generating ${safeName}.${ext} (${mode})...`);

      const response = await generateWithFallback(
        [
          { inlineData: { mimeType: "image/png", data: pngBase64 } },
          {
            text: `Convert this Figma section into a Next.js + Tailwind CSS component:\n\n${cleanJsonText}`,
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

      const importSubpath = componentFolder ? `${componentFolder}/${safeName}` : safeName;
      const importPath = `@/components/${importSubpath}`;
      const importSnippet = `import ${safeName} from "${importPath}";`;

      console.log(`Done! Saved to ${outFile}`);
      console.log(`Use in page: ${importSnippet}\n`);

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          componentName: safeName,
          importPath,
          file: path.relative(projectRoot || process.cwd(), outFile),
          importSnippet,
          assetCount: assets.length,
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

      const { mode, projectRoot, componentsRoot, publicRoot } = await resolveTargetDirs();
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

      for (const asset of assets) {
        await fs.writeFile(
          path.join(targetImgDir, asset.fileName),
          Buffer.from(asset.base64, "base64")
        );
        console.log(`  Synced asset -> ${asset.publicUrl}`);
      }

      const response = await generateWithFallback(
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

      const importSubpath = componentFolder ? `${componentFolder}/${safeName}` : safeName;
      const importPath = `@/components/${importSubpath}`;
      const importSnippet = `import ${safeName} from "${importPath}";`;

      console.log(`Merged (${mode})! Saved to ${outFile}`);
      console.log(`Use in page: ${importSnippet}\n`);

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          componentName: safeName,
          importPath,
          file: path.relative(projectRoot || process.cwd(), outFile),
          importSnippet,
          assetCount: assets.length,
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

      const importSubpath = componentFolder
        ? `${componentFolder}/${safePageName}`
        : safePageName;
      const importSnippet = `import ${safePageName} from "@/components/${importSubpath}";`;

      console.log(`Assembled page -> ${pageFile}`);
      console.log(`Render anywhere with: ${importSnippet}\n`);

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          file: path.relative(projectRoot || process.cwd(), pageFile),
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
      console.log(`Tweaked! Updated ${outFile}\n`);

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          file: path.relative(projectRoot || process.cwd(), outFile),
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
      console.log(`Reverted last tweak -> ${outFile}\n`);

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          file: path.relative(projectRoot || process.cwd(), outFile),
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

server.listen(4000, () => {
  console.log("Figma-to-Next Sync Server running on http://localhost:4000 ...");
});