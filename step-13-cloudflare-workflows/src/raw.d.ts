// The widget bundles are imported as text: Vite inlines the built HTML, and
// the Worker serves the string as a ui:// resource.
declare module "*.html?raw" {
  const content: string;
  export default content;
}

// Skill instructions are versioned as Markdown next to the tools they use,
// and inlined into the Worker as text.
declare module "*.md?raw" {
  const content: string;
  export default content;
}
