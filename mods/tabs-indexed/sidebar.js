import { layout, layoutOptions, run, setShared, shared, window } from "herdr";

export const SIDEBAR = { id: "sidebar" };
export const DEFAULT_SIDEBAR_WIDTH = 268;
export const expanded = width => typeof width === "number" && width >= 160;
function railWidth() {
  if (window()?.platform !== "macos") return 44;
  return (layout()?.traffic_lights?.[0] ?? 12) < 0 ? 48 : 76;
}
export const sidebarMode = () => layoutOptions().sidebar_button === "hide" ? "hide" : "rail";
export const sidebarWidthKey = (name = shared("layout")) => JSON.stringify(["sidebar.width", name]);
export const resizeSidebar = px => run("layout.resize", { ...SIDEBAR, px });
// UFCisco has no sheet margin to show when the sidebar is hidden.
export const hideSidebar = () => run("layout.hide", SIDEBAR);
export const showSidebar = () => run("layout.show", SIDEBAR);

export function rememberWidth(root, sidebar) {
  if (!sidebar || (!sidebar.hidden && expanded(sidebar.size?.px))) return;
  const key = sidebarWidthKey();
  if (expanded(shared(key))) return;
  const source = root?.cloned_from?.name;
  const inherited = [
    sidebar.size?.px,
    source ? shared(sidebarWidthKey(source)) : null,
    shared("sidebar.width"),
  ].find(expanded);
  if (inherited !== undefined) setShared(key, inherited);
}

export function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

function expandSidebar(sidebar, width) {
  const remembered = shared(sidebarWidthKey());
  resizeSidebar(expanded(width) ? width : expanded(remembered) ? remembered : DEFAULT_SIDEBAR_WIDTH);
  if (sidebar.hidden) showSidebar();
}

export function showSidebarList(id) {
  const root = layout();
  const sidebar = findNode(root, SIDEBAR.id);
  const selected = findNode(sidebar, id);
  const other = findNode(sidebar, id === "agents" ? "spaces" : "agents");
  if (!selected || !other) return;
  const width = sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
  if (sidebar.hidden || !expanded(width)) {
    rememberWidth(root, sidebar);
    expandSidebar(sidebar, width);
  } else if (!selected.hidden && other.hidden) {
    run("layout.show", { id: other.id });
    return;
  }
  if (selected.hidden) run("layout.show", { id });
  if (!other.hidden) run("layout.hide", { id: other.id });
}

export function navigateSidebar(direction) {
  const sidebar = findNode(layout(), SIDEBAR.id);
  const agentsOnly = sidebar && !sidebar.hidden
    && findNode(sidebar, "spaces")?.hidden && !findNode(sidebar, "agents")?.hidden;
  run(agentsOnly ? `agents-fighters.focus-${direction}` : `space.${direction}`);
}

export function toggleSidebar(mode) {
  const root = layout();
  const sidebar = findNode(root, SIDEBAR.id);
  if (!sidebar) return;
  const width = sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
  const current = sidebar.hidden ? "hide" : expanded(width) ? "expanded" : "rail";
  if (current === "expanded") setShared(sidebarWidthKey(), width);
  else rememberWidth(root, sidebar);

  const target = mode ?? sidebarMode();
  if (current === target || (!mode && current !== "expanded")) {
    expandSidebar(sidebar, width);
  } else if (target === "hide") {
    hideSidebar();
  } else {
    resizeSidebar(railWidth());
    if (sidebar.hidden) showSidebar();
  }
}
