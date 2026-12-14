# figma-to-next-sync

Local-first CLI bridge and Figma plugin (**Origma**) that syncs Figma frames, responsive Desktop + Mobile pairs, and full multi-section pages directly into clean Next.js (`.jsx` / `.tsx`) + Tailwind CSS components and local SVG/PNG assets.

---

## Features

- **Zero-Copy Project Sync:** Writes components straight into `components/` (or `src/components/`) and exports real `.svg` and 2x `.png` assets directly into `public/images/` so Next.js hot-reloads immediately.
- **Desktop + Mobile Responsive Merge:** `Shift + click` a Desktop frame and its Mobile companion frame together to merge both into a single responsive component with accurate mobile-first base classes and `md:` / `lg:` breakpoints.
- **Multi-Frame Batch + Auto Page Assembly:** Select multiple sections at once to generate every component in top-to-bottom canvas order and auto-assemble a ready-to-render page wrapper (`LandingPage.jsx`).
- **Unified `<Container>` & Viewport Normalization:** Automatically creates a shared `components/ui/Container` wrapper for consistent horizontal page margins and scales oversized `1440px–1728px` Figma artboards down to clean laptop proportions.
- **Codebase-Aware Context Scanning:** Inspects your existing `components/ui/` primitives, `globals.css` theme variables, and installed packages (such as `lucide-react`) to reuse your project's existing design system.
- **Auto `.jsx` / `.tsx` & Server/Client Detection:** Outputs TypeScript (`.tsx`) when `tsconfig.json` is present or clean JavaScript (`.jsx`) otherwise, adding `"use client"` and `useState` only when interactive states (mobile navs, FAQ accordions, tabs) are needed.
- **In-Plugin Quick Tweak & Undo:** Refine generated Tailwind classes or layout details directly from a prompt box inside Figma with one-click Undo.

---

## Prerequisites

1. **Node.js 18+** installed locally.
2. A free **Google Gemini API key** from [Google AI Studio](https://aistudio.google.com).
3. **Figma Desktop** with the **Origma** plugin installed.

---

## Quick Start

1. **Start the local sync bridge inside your Next.js project root:**
   ```bash
   npx figma-to-next-sync
   ```
2. **Complete first-time API key setup:**
   On your first run, paste your `GEMINI_API_KEY` when prompted in the terminal. It is saved locally to `~/.figma-to-next.json` for all future projects.
3. **Sync from Figma:**
   Open the **Origma** plugin in Figma Desktop (confirm the top-right badge reads `Connected · <your-project>`), set optional component/image subfolders, select your frame(s), and click **Convert & Sync to Next.js**.

---

## Selection Modes in Figma

| Selection in Figma | Plugin Behavior |
| :--- | :--- |
| **1 Frame** | Auto-fills a PascalCase component name and generates a single `.jsx`/`.tsx` component + assets. |
| **1 Desktop + 1 Mobile Frame** | Switches to **Merge Responsive**, combining both layouts into one mobile-first component. |
| **2+ Stacked Sections** | Switches to **Batch Convert & Assemble**, generating each section top-to-bottom plus an assembled page component. |

---

## CLI Options & Environment Variables

```bash
npx figma-to-next-sync --reset-key   # Replace your saved Gemini API key
npx figma-to-next-sync --help        # Show CLI usage
```

Optional environment variables:
- `GEMINI_API_KEY` — Overrides the key stored in `~/.figma-to-next.json`.
- `TARGET_PROJECT` — Path to a Next.js project root if running the CLI from outside that directory.

---

## Architecture & Privacy

```text
Figma Plugin (Origma)  ──►  http://localhost:4000 (Local CLI)  ──►  Your Next.js Repo
                                        │
                                        ▼
                             Google Gemini API (BYOK)
```

- **No Hosted Backend:** Nothing is routed through a third-party server. Frame metadata and exported assets travel strictly between your local Figma Desktop client, your local `localhost:4000` Node process, and your own Gemini API key.
- **No Figma Token Required:** Assets and node trees are read directly through the active Figma Plugin API session.

---

## Repository Structure

```text
├── bin/
│   └── cli.js              # Local HTTP bridge, codebase scanner, and Gemini code generator
├── figma-plugin/
│   ├── manifest.json       # Figma plugin configuration & localhost network permissions
│   ├── code.js             # Figma canvas traversal, responsive pairing, and SVG/PNG exporter
│   └── ui.html             # Plugin interface, live selection sync, and Quick Tweak controls
└── package.json
```

---

## License

MIT
