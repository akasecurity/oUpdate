// Reads the status once and draws it. Reload the page to read again.
import { render, fitBars } from "./render.js";
import { view } from "./view.js";

const page = document.getElementById("page");

function say(text) {
  const p = document.createElement("p");
  p.className = "load";
  p.textContent = text;
  page.replaceChildren(p);
}

async function load() {
  let status;
  try {
    const res = await fetch("status.json", { cache: "no-store" });
    if (res.status === 404) return say("There is no status to show yet. oUpdate writes it at each real run.");
    if (!res.ok) return say("The status could not be read.");
    status = await res.json();
  } catch {
    return say("The status could not be read.");
  }
  try {
    const model = view(status, new Date());
    if (!model) return say("This page cannot read this version of the status.");
    render(document, page, model);
    fitBars(page);
  } catch {
    say("The status could not be shown.");
  }
}

load();
