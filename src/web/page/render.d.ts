// The types of render.js, for the tests. The document is typed loosely: the project has no DOM library.
import type { View } from "./view.js";
export function render(doc: unknown, root: unknown, model: View): void;
export function fitBars(root: unknown): void;
