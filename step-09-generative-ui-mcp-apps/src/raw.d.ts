// The widget bundles are imported as text: Vite inlines the built HTML, and
// the Worker serves the string as a ui:// resource.
declare module "*.html?raw" {
  const content: string;
  export default content;
}
