/**
 * PROTOTYPE. The desktop app's composer model picker (`apps/web/src/components/chat/
 * ComposerModelPicker.tsx` and its trait rows in `TraitsPicker.tsx`), rebuilt without React: a
 * trigger with the Claude mark, the model and its effort, that opens one panel above it with
 * source tabs, a search field, model rows with stars, and the selected model's option rows.
 *
 * It offers one source, Claude, because the host runs only Claude Code, and has no "Add provider"
 * button, because the extension has no settings page.
 *
 * The pick and the starred models live in this extension's localStorage, which the sidebar and
 * the pop-out tab share, so a pick in one shows in the other.
 */
import { icon } from "./icons.ts";
import {
  CLAUDE_MODELS,
  type ClaudeModel,
  DEFAULT_CHOICE,
  type Descriptor,
  findModel,
  optionValue,
  triggerLabel,
} from "./models.ts";
import { type ModelChoice } from "./protocol.ts";
import { h } from "./dom.ts";

const CHOICE_KEY = "cadsense.modelChoice";
const FAVORITES_KEY = "cadsense.favoriteModels";
/** The desktop picker's footer names effort as a level: "Reasoning level", not "Reasoning". */
const ROW_LABELS: Readonly<Record<string, string>> = { Reasoning: "Reasoning level" };

/** Reads a JSON value from localStorage. Storage can be missing or blocked, so it falls back. */
function load<T>(key: string, fallback: T, valid: (value: unknown) => value is T): T {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    return valid(value) ? value : fallback;
  } catch {
    return fallback;
  }
}
function save(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // The pick still applies to this page until it closes.
  }
}
const isChoice = (value: unknown): value is ModelChoice =>
  typeof value === "object" &&
  value !== null &&
  "slug" in value &&
  typeof value.slug === "string" &&
  findModel(value.slug) !== undefined &&
  "options" in value &&
  typeof value.options === "object" &&
  value.options !== null;
const isSlugList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((slug) => typeof slug === "string");

/**
 * Builds the picker. `current()` is the pick to send with the next prompt. `setDisabled` greys the
 * trigger out while nothing can be sent.
 */
export function mountModelPicker() {
  let choice = load(CHOICE_KEY, DEFAULT_CHOICE, isChoice);
  let favorites = load(FAVORITES_KEY, [] as string[], isSlugList);
  let tab: "favorites" | "claude" = "claude";
  let query = "";
  let showLegacy = false;

  const name = h("span", "picker-name");
  const trait = h("span", "picker-trait");
  const fast = icon("bolt", "icon small picker-fast");
  const trigger = h(
    "button",
    "picker-trigger",
    icon("claude", "claude-mark"),
    h("span", "picker-label", name, trait),
    fast,
  );
  trigger.type = "button";
  trigger.setAttribute("aria-label", "Change model and reasoning");
  trigger.setAttribute("aria-expanded", "false");

  const tabs = h("div", "picker-tabs");
  tabs.setAttribute("role", "tablist");
  const search = h("input");
  search.type = "text";
  search.setAttribute("aria-label", "Search models");
  const rows = h("div", "picker-rows");
  rows.setAttribute("role", "tabpanel");
  const traits = h("div", "picker-traits");
  const panel = h(
    "div",
    "picker-panel",
    tabs,
    h("div", "picker-search", icon("search", "icon small"), search),
    rows,
    traits,
  );
  panel.hidden = true;
  const submenu = h("div", "picker-submenu");
  submenu.hidden = true;
  const root = h("div", "picker", trigger, panel, submenu);

  const setChoice = (next: ModelChoice) => {
    choice = next;
    save(CHOICE_KEY, choice);
    draw();
  };
  const toggleStar = (slug: string) => {
    favorites = favorites.includes(slug)
      ? favorites.filter((each) => each !== slug)
      : [...favorites, slug];
    save(FAVORITES_KEY, favorites);
    draw();
  };

  function tabButton(id: typeof tab, label: string, glyph: SVGElement) {
    const active = tab === id;
    const button = h("button", active ? "picker-tab active" : "picker-tab", glyph);
    if (active) button.append(h("span", "", label));
    button.type = "button";
    button.title = active ? "" : label;
    button.setAttribute("role", "tab");
    button.setAttribute("aria-selected", String(active));
    button.addEventListener("click", () => {
      tab = id;
      query = "";
      draw();
      search.focus();
    });
    return button;
  }

  function modelRow(model: ClaudeModel) {
    const selected = model.slug === choice.slug;
    const starred = favorites.includes(model.slug);
    const star = h(
      "span",
      starred ? "picker-star starred" : "picker-star",
      icon(starred ? "star-fill" : "star", "icon small"),
    );
    star.setAttribute("role", "button");
    star.setAttribute("aria-label", `${starred ? "Unstar" : "Star"} ${model.name}`);
    star.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleStar(model.slug);
    });
    const row = h(
      "button",
      selected ? "picker-row selected" : "picker-row",
      h("span", "picker-check", selected && icon("check", "icon small")),
      tab === "favorites" && icon("claude", "claude-mark small"),
      h("span", "picker-row-name", model.name),
      star,
    );
    row.type = "button";
    row.dataset.modelPickerRow = "";
    if (selected) row.setAttribute("aria-current", "true");
    row.addEventListener("click", () => {
      // A new model keeps the options it shares with the old one, such as the effort.
      setChoice({ slug: model.slug, options: choice.options });
      close();
    });
    return row;
  }

  function optionRow(model: ClaudeModel, descriptor: Descriptor) {
    const value = optionValue(model, descriptor, choice);
    const shown =
      descriptor.type === "boolean"
        ? value === true
          ? "On"
          : "Off"
        : (descriptor.options.find((option) => option.id === value)?.label ?? "");
    const row = h(
      "button",
      "picker-row trait-row",
      h("span", "picker-row-name", ROW_LABELS[descriptor.label] ?? descriptor.label),
      h("span", "picker-trait-value", shown),
      icon("chevron-right", "icon small"),
    );
    row.type = "button";
    row.addEventListener("click", () => openSubmenu(row, model, descriptor));
    return row;
  }

  /** The option list beside the panel, on whichever side has room, as the desktop's submenu. */
  function openSubmenu(anchor: HTMLElement, model: ClaudeModel, descriptor: Descriptor) {
    const value = optionValue(model, descriptor, choice);
    const options =
      descriptor.type === "boolean"
        ? [
            { id: "on", label: "On", description: undefined, picked: value === true },
            { id: "off", label: "Off", description: undefined, picked: value !== true },
          ]
        : descriptor.options.map((option) => ({ ...option, picked: option.id === value }));
    submenu.replaceChildren(
      ...options.map((option) => {
        const item = h(
          "button",
          option.picked ? "picker-option picked" : "picker-option",
          h("span", "picker-check", option.picked && icon("check", "icon small")),
          h(
            "span",
            "picker-option-text",
            h("span", "", option.label),
            option.description && h("small", "", option.description),
          ),
        );
        item.type = "button";
        item.addEventListener("click", () => {
          setChoice({
            slug: choice.slug,
            options: {
              ...choice.options,
              [descriptor.id]: descriptor.type === "boolean" ? option.id === "on" : option.id,
            },
          });
          submenu.hidden = true;
        });
        return item;
      }),
    );
    submenu.hidden = false;
    const gap = 6;
    const box = root.getBoundingClientRect();
    const panelBox = panel.getBoundingClientRect();
    const row = anchor.getBoundingClientRect();
    const width = submenu.offsetWidth;
    const left =
      panelBox.left - gap - width >= 8
        ? panelBox.left - gap - width
        : panelBox.right + gap + width <= window.innerWidth - 8
          ? panelBox.right + gap
          : Math.max(8, panelBox.right - width);
    submenu.style.left = `${left - box.left}px`;
    submenu.style.bottom = `${Math.max(0, box.bottom - row.bottom)}px`;
  }

  function draw() {
    const label = triggerLabel(choice);
    name.textContent = label.name;
    trait.textContent = label.trait ?? "";
    trait.hidden = label.trait === null;
    fast.style.display = label.fast ? "" : "none";
    trigger.title = [label.full, label.trait].filter(Boolean).join(" · ");
    if (panel.hidden) return;

    tabs.replaceChildren(
      tabButton("favorites", "Favorites", icon("star-fill", "icon small")),
      tabButton("claude", "Claude", icon("claude", "claude-mark")),
    );
    search.placeholder = tab === "claude" ? "Search models…" : "Search favorites…";
    if (search.value !== query) search.value = query;
    const needle = query.trim().toLowerCase();
    const listed = (
      tab === "claude" ? CLAUDE_MODELS : favorites.flatMap((slug) => findModel(slug) ?? [])
    ).filter((model) => !needle || `${model.name} ${model.slug}`.toLowerCase().includes(needle));
    // Older models fold under "More models" unless searching or one of them is picked.
    const fold =
      tab === "claude" &&
      !needle &&
      !showLegacy &&
      !listed.some((model) => model.legacy && model.slug === choice.slug);
    const shown = fold ? listed.filter((model) => !model.legacy) : listed;
    const folded = listed.length - shown.length;
    const more = h(
      "button",
      "picker-row more",
      h("span", "picker-check"),
      h("span", "picker-row-name", "More models"),
      h("span", "picker-count", String(folded)),
      icon("chevron", "icon small"),
    );
    more.type = "button";
    more.addEventListener("click", () => {
      showLegacy = true;
      draw();
    });
    rows.replaceChildren(
      ...shown.map(modelRow),
      ...(folded > 0 ? [more] : []),
      ...(shown.length === 0
        ? [
            h(
              "div",
              "picker-empty",
              needle
                ? "No matching models"
                : "Star a model to keep it in Favorites, across every provider.",
            ),
          ]
        : []),
    );
    const model = findModel(choice.slug);
    traits.replaceChildren(
      ...(model ? model.descriptors.map((descriptor) => optionRow(model, descriptor)) : []),
    );
    traits.hidden = traits.childElementCount === 0;
  }

  function open() {
    tab = favorites.length > 0 ? "favorites" : "claude";
    query = "";
    showLegacy = false;
    panel.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    draw();
    requestAnimationFrame(() => search.focus());
  }
  function close() {
    panel.hidden = true;
    submenu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
  }

  trigger.addEventListener("click", () => (panel.hidden ? open() : close()));
  search.addEventListener("input", () => {
    query = search.value;
    submenu.hidden = true;
    draw();
  });
  search.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      // Nothing is highlighted while typing, so Enter takes the top hit.
      event.preventDefault();
      rows.querySelector<HTMLElement>("[data-model-picker-row]")?.click();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      rows.querySelector<HTMLElement>("[data-model-picker-row]")?.focus();
    }
  });
  root.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !panel.hidden) {
      event.preventDefault();
      close();
      trigger.focus();
    } else if (event.key === "Tab" && !panel.hidden) {
      // Tab walks the source tabs instead of leaving the panel, as on the desktop.
      event.preventDefault();
      tab = tab === "claude" ? "favorites" : "claude";
      query = "";
      draw();
      search.focus();
    }
  });
  document.addEventListener("pointerdown", (event) => {
    if (!panel.hidden && event.target instanceof Node && !root.contains(event.target)) close();
  });
  // A pick or a star in the other view.
  window.addEventListener("storage", (event) => {
    if (event.key === CHOICE_KEY) choice = load(CHOICE_KEY, DEFAULT_CHOICE, isChoice);
    else if (event.key === FAVORITES_KEY)
      favorites = load(FAVORITES_KEY, [] as string[], isSlugList);
    else return;
    draw();
  });
  draw();

  return {
    element: root,
    current: (): ModelChoice => choice,
    setDisabled(disabled: boolean) {
      trigger.disabled = disabled;
      if (disabled) close();
    },
  };
}
