// Agents in grouped or priority views; parents take their most urgent sub-agent's place.

import { View, div, image, svg } from "gpui-kit";
import { idleScene } from "./idle-scene.js";
import { workingScene } from "./working-scene.js";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { agents, terminals, panes, focused, spaces, run, theme, shared, setShared, setAgentOrder, openOverlay, closeOverlay, props, layout, layoutOptions, nextCommand } from "herdr";

const uiScale = (value) => {
  const configured = Number(layoutOptions().sidebar_scale ?? 1);
  const factor = Number.isFinite(configured) ? Math.min(1.1, Math.max(0.8, configured)) : 1;
  if (typeof value === "string") {
    const px = /^(\-?\d+(?:\.\d+)?)px$/.exec(value);
    return px ? `${Number(px[1]) * factor}px` : value;
  }
  return typeof value === "number" ? value * factor : value;
};

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();

function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    // First agent, else first focused terminal, else first terminal in the tab.
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

function title(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((l?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}
const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
const kidStatus = (k, listed) => {
  const s = listed.get(k.address) ?? k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
const SORTS = [
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
];
const sortOf = () => SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[0];
const ufcEnabled = () => (layoutOptions().ufc_mode ?? shared("ufc.enabled")) !== false;
const SECTION = { 4: "Needs you", 3: "Done", 2: "Working", 1: "Idle" };
const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working" };

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(uiScale(size)).flex_none().text_color(color) : image(p.icon).w(uiScale(size)).h(uiScale(size)).flex_none();
}

export default class Agents extends View {
  init(_props, cx) {
    if (props()?.sortMenu || props()?.characterMenu) return;
    this.folded = new Set();
    this.scroll = ScrollHandle.new();
    this.visibleAgents = [];
    // Each agent's last state and when it changed (ms), kept across restarts.
    this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}");
    this.pendingPins = JSON.parse(localStorage.getItem("pins") ?? "[]");
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    this.migratingPins = new Set();
    cx.timer.every(30000, (cx) => cx.notify());
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "focus-next") this.moveFocus(1, cx);
        if (command === "focus-prev") this.moveFocus(-1, cx);
      }
    });
  }

  moveFocus(step, cx) {
    const address = focused()?.terminal;
    const current = this.visibleAgents.findIndex((a) => a.address === address);
    const next = current < 0 ? (step > 0 ? 0 : this.visibleAgents.length - 1) : current + step;
    const target = this.visibleAgents.at(next === this.visibleAgents.length ? 0 : next);
    if (!target) return;

    // Focusing a Done agent marks it seen. Hold its place while stepping through the list.
    this.browseOrder ??= this.priorityOrder;
    this.browseTimer?.cancel();
    this.browseTimer = cx.timer.after(1200, (cx) => {
      this.browseOrder = null;
      this.browseTimer = null;
      cx.notify();
    });
    this.scroll.scroll_to_item(target.index);
    run("pane.focus", { pane: target.pane });
    cx.notify();
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  // Keep offline pins until their terminal returns, and keep each pending until
  // core echoes the label so a failed write doesn't erase the old pin.
  migratePins(all) {
    const listed = new Map(all.filter((t) => t.state === "live").map((t) => [t.address, t]));
    const pending = this.pendingPins.filter((address) => {
      const terminal = listed.get(address);
      if (!terminal) return true;
      if (terminal.labels?.["herdr.pinned"]) return false;
      if (!this.migratingPins.has(address)) {
        this.migratingPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    if (pending.length) localStorage.setItem("pins", JSON.stringify(pending));
    else localStorage.removeItem("pins");
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  rank(a) {
    return RANK[a.status] ?? 0;
  }

  characterMenu(t) {
    const hidden = { dc: true, ...(shared("agents.hidden-characters") ?? {}) };
    return v_flex().w_full().p(5).bg(t.popover).text_size(uiScale(12.8))
      .children([["dc", "DC"], ["carlos", "Carlos"]].map(([key, name]) =>
        div().id(`character-${key}`).h(uiScale(31)).px(uiScale(8)).rounded(uiScale(7)).flex().items_center()
          .text_color(t.foreground).cursor_pointer().hover(el => el.bg(t.hover))
          .on_click(() => {
            setShared("agents.hidden-characters", { ...(shared("agents.hidden-characters") ?? {}), [key]: !hidden[key] });
            closeOverlay(props().overlay);
          })
          .child(`${hidden[key] ? "Show" : "Hide"} ${name}`)));
  }

  openCharacterMenu() {
    if (!ufcEnabled()) return;
    openOverlay({ mod: "agents-fighters", kind: "popup", width: 180, height: 90, props: { characterMenu: true } });
  }

  sortMenu(t) {
    const on = sortOf().id;
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(uiScale(12.8))
      .child(div().px(uiScale(8)).pt(uiScale(4)).pb(uiScale(6)).text_size(uiScale(11)).text_color(t.dim).child("Sort agents"))
      .children(SORTS.map((s) => h_flex()
        .id(`sort-${s.id}`)
        .h(uiScale(31))
        .px(uiScale(8))
        .gap(uiScale(9))
        .rounded(uiScale(7))
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          setShared("agents.sort", s.id);
          closeOverlay(props().overlay);
        })
        .child(svg(`mods/workspace-chrome/${s.icon}.svg`).size(uiScale(14)).flex_none().text_color(t.muted))
        .child(div().flex_1().child(s.label))
        .when(s.id === on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(uiScale(14)).flex_none().text_color(t.foreground)))));
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it.
  tree(all, addr, lead = []) {
    const kids = all.filter((k) => k.parent === addr && k.state === "live");
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(all, k.address, [...lead, last ? "" : "│"]),
      ];
    });
  }

  subRow(t, s, shown, compact) {
    const k = s.t;
    const st = kidStatus(k, this.listed);
    const pic = icon(k.program, 14, t.foreground);
    const on = k.address === shown;
    return h_flex()
      .id(`sub-${k.address}`)
      .pl(uiScale(39))
      .pr(uiScale(8))
      .h(uiScale(26))
      .flex_none()
      .gap(uiScale(0))
      .items_center()
      .text_size(uiScale(12.5))
      .when(on, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      .on_click(() => (this.listed.has(k.address) ? run("pane.focus", { terminal: k.address }) : this.peek(k.address)))
      .children(s.lines.map(l => div().self_start().mt(uiScale(-4)).w(uiScale(9)).h(uiScale(17)).mr(uiScale(4)).flex_none()
        .when(Boolean(l), el => el.border_l(uiScale(1.5)).border_color(t.input))
        .when(l === "└" || l === "├", el => el.border_b(uiScale(1.5)).rounded_bl(uiScale(6)))))
      .when(Boolean(pic), el => el.child(div().mr(uiScale(8)).child(pic)))
      .child(div().flex_1().truncate().text_color(on ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(this.status(t, { status: st }, compact));
  }

  // compact: a ! for blocked where a header already says "Needs you".
  status(t, a, compact = false) {
    const color = t[a.status] ?? t.dim;
    if (a.status === "working") return svg("mods/workspace-chrome/spinner.svg").size(uiScale(12)).mx(uiScale(1)).flex_none().text_color(t.working).spin(900);
    if (a.status === "blocked" && compact) return div().size(uiScale(14)).flex_none().rounded(uiScale(4)).bg(t.blocked + "26").text_size(uiScale(10.5)).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!");
    if (a.status === "blocked") return div().flex_none().px(uiScale(6)).h(uiScale(18)).rounded(uiScale(5)).bg(t.blocked + "26").text_size(uiScale(10.5)).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you");
    // Idle: a ring; done: a dot.
    if (a.status === "idle") return div().size(uiScale(7)).mx(uiScale(3)).flex_none().rounded(uiScale(4)).border(uiScale(1.5)).border_color(t.idle ?? t.dim);
    return div().size(uiScale(7)).mx(uiScale(3)).flex_none().rounded(uiScale(4)).bg(a.status === "done" ? color : t.dim + "00");
  }

  render(cx) {
    const t = theme();
    if (props()?.sortMenu) return this.sortMenu(t);
    if (props()?.characterMenu) return this.characterMenu(t);
    const hiddenCharacters = !ufcEnabled()
      ? { dc: true, carlos: true }
      : { dc: true, ...(shared("agents.hidden-characters") ?? {}) };
    const compactHeaders = hiddenCharacters.dc;
    const compactGroupHeight = 22;
    const collapsed = narrow();
    const sort = sortOf();
    let list = agents();
    const agentsByAddress = new Map(list.map((a) => [a.address, a]));
    this.listed = new Map(list.map((a) => [a.address, a.status]));
    const all = terminals();
    this.migratePins(all);
    const shown = focused()?.agent;
    const now = Date.now();
    this.track(list, now);
    // A kept sub-agent (one with a pane) is in agents() too: where a tree shows
    // it, it gets no row of its own, unless it's pinned.
    const nested = new Set(collapsed ? [] : list.flatMap((a) => this.tree(all, a.address).map((s) => s.t.address)));
    list = list.filter((a) => a.pinned || !nested.has(a.address));
    const tabCounts = new Map();
    for (const a of list) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);
    const byPriority = sort.id === "priority";
    const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...this.tree(all, a.address).map((s) => RANK[kidStatus(s.t, this.listed)] ?? 0))]));
    const browseOrder = byPriority ? this.browseOrder : null;
    const rankOf = (a) => browseOrder?.get(a.address)?.rank ?? urgency.get(a.address);
    const orderOf = (a) => browseOrder?.get(a.address)?.index ?? Number.MAX_SAFE_INTEGER;
    if (byPriority) list = [...list].sort((x, y) => rankOf(y) - rankOf(x)
      || orderOf(x) - orderOf(y)
      || this.since(y) - this.since(x) || y.seq - x.seq);
    this.priorityOrder = byPriority ? new Map(list.map((a, index) => [a.address, { index, rank: rankOf(a) }])) : null;
    const pinned = list.filter((a) => a.pinned);
    const rest = list.filter((a) => !a.pinned);
    list = [...pinned, ...rest];
    setAgentOrder(list.map((a) => a.address));

    const withKids = (a, i) => {
      const subs = collapsed ? [] : this.tree(all, a.address);
      const r = { element: row(a, i, subs), agent: a };
      if (this.folded.has(a.address)) return [r];
      return [r, ...subs.map((s) => ({ element: this.subRow(t, s, shown, byPriority), agent: agentsByAddress.get(s.t.address) }))];
    };

    // The fold chevron; folded, the count too, colored by the most urgent one.
    const fold = (a, subs) => {
      const sts = subs.map((s) => kidStatus(s.t, this.listed));
      const top = sts.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
      const open = !this.folded.has(a.address);
      return div()
        .id(`fold-${a.address}`)
        .h(uiScale(18))
        .px(uiScale(3))
        .gap(uiScale(3))
        .flex()
        .items_center()
        .rounded(uiScale(4))
        .text_size(uiScale(11))
        .text_color(open ? t.dim : (t[top] ?? t.dim))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          open ? this.folded.add(a.address) : this.folded.delete(a.address);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(uiScale(11)).flex_none())
        .when(!open, (el) => el.child(String(subs.length)));
    };

    // A row reads "space \u00b7 detail": the detail is a tab someone named or the
    // agent's own title, never an automatic tab number unless two rows would
    // otherwise read the same.
    // Read the pane snapshot once: every host read copies the whole list into JS.
    const leads = leadPanes(panes());
    const tabs = new Map(spaces().flatMap(s => s.tabs).map(tab => [tab.id, tab]));
    const labels = new Map(list.map(a => {
      const tab = tabs.get(a.tab);
      const many = tabCounts.get(a.tab) > 1;
      return [a.address, tab ? title(many ? { ...tab, named: false } : tab, many ? a : leads.get(a.tab)) : (a.title || a.program?.name || "")];
    }));
    const label = (a) => labels.get(a.address);
    const detail = new Map(list.map(a => [a.address, /^\d+$/.test(label(a)) ? null : label(a)]));
    const seen = {};
    for (const a of list) { const k = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`; seen[k] = (seen[k] ?? 0) + 1; }
    for (const a of list) {
      if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) detail.set(a.address, label(a));
    }

    const row = (a, i, subs = []) => {
      const pic = icon(a.program, 16, t.foreground);
      const more = detail.get(a.address);
      // An agent on another machine (`vps/t7`) says which.
      const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
      if (collapsed) {
        return h_flex().flex_none().justify_center().child(h_flex().id(`ag-${a.address}`).w(uiScale(36)).h(uiScale(26)).px(uiScale(1)).gap(uiScale(3))
          .flex_none().items_center().when(a.focused, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
          .tooltip(`${a.space_name} · ${a.tab_name}`)
          .on_click(() => run("pane.focus", { pane: a.pane }))
          .child(h_flex().flex_1().min_w(uiScale(0)).justify_end().child(pic ?? div().text_color(a.focused ? t.foreground : t.muted).child(String(i + 1))))
          .child(this.status(t, a, true)));
      }
      const when = this.since(a);
      const idle = a.status === "idle" && !a.focused;
      const isPinned = a.pinned;
      const pin = div()
        .id(`pin-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(uiScale(4))
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(isPinned ? "Unpin" : "Pin to the top")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("terminal.pin", { terminal: a.address, pinned: !isPinned });
          // The row moves away from under the pointer, and no hover-out comes.
          this.hovered = null;
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(uiScale(13)));
      // Under a space header the space goes without saying; an automatic tab number says nothing.
      // Without a space header above (priority, pinned) the row names its space.
      const full = byPriority || isPinned;
      const name = full ? a.space_name || label(a) : more ?? (/^\d+$/.test(label(a)) ? a.program?.name || label(a) : label(a));
      return h_flex()
        .id(`ag-${a.address}`)
        .px(uiScale(8))
        .h(uiScale(30))
        .flex_none()
        .items_center()
        .gap(uiScale(9))
        .when(a.focused, (el) => el.bg(t.selected))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_hover((on, cx) => {
          if (on) this.hovered = a.address;
          else if (this.hovered === a.address) this.hovered = null;
          cx.notify();
        })
        .on_click(() => run("pane.focus", { pane: a.pane }))
        .when(Boolean(pic), el => el.child(div().id(`agent-fold-${a.address}`)
          .when(subs.length > 0, el => el.on_click((_e, cx) => {
            cx.stop_propagation();
            this.folded.has(a.address) ? this.folded.delete(a.address) : this.folded.add(a.address);
            cx.notify();
          })).child(pic)))
        .child(h_flex().flex_1().min_w(uiScale(0)).gap(uiScale(5)).items_center()
          .child(div().min_w(uiScale(0)).max_w(uiScale(full && more ? 120 : 200)).truncate().text_color(idle ? t.muted : t.foreground).child(name))
          .when(full && Boolean(more), el => el.child(div().flex_1().min_w(uiScale(0)).truncate().text_color(t.dim).child(`\u00b7 ${more}`))))
        .when(Boolean(machine), el => el.child(div().text_size(uiScale(10)).text_color(t.dim).child(machine)))
        .when(subs.length > 0, el => el.child(fold(a, subs)))
        .when(this.hovered === a.address, el => el.child(pin))
        .when(this.hovered !== a.address && Boolean(when), el => el.child(div().flex_none().text_size(uiScale(11)).text_color(t.dim).child(duration(now - when))))
        .child(this.status(t, a, byPriority && !isPinned));
    };

    // Groups in list order: spaces (grouped) or priority sections. Agents of a
    // space are next to each other in agents(), so neighbours make a group.
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : [];
    for (const a of rest) {
      const r = rankOf(a) || RANK.idle;
      const id = byPriority ? `sec-${r}` : `sp-${a.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(a);
      else groups.push({ id, label: byPriority ? SECTION[r] : a.space_name || "", status: byPriority ? SECTION_STATUS[r] : null, members: [a] });
    }

    // A group's header; it folds the group. Folded, it says how many and the most urgent state.
    const header = (g) => {
      const open = !this.folded.has(g.id);
      const top = g.members.reduce((m, a) => ((RANK[a.status] ?? 0) > (RANK[m] ?? 0) ? a.status : m), null);
      if (g.id === "sec-2") {
        return h_flex().id(g.id).h(uiScale(compactHeaders ? compactGroupHeight : 38)).px(uiScale(8)).gap(uiScale(6)).flex_none().items_center()
          .on_mouse_down("right", () => this.openCharacterMenu())
          .text_size(uiScale(11)).cursor_pointer()
          .on_click((_e, cx) => {
            open ? this.folded.add(g.id) : this.folded.delete(g.id);
            cx.notify();
          })
          .child(div().when(!hiddenCharacters.dc, el => el.self_end().mb(uiScale(-1))).text_color(t.working).child("Working"))
          .child(div().when(!hiddenCharacters.dc, el => el.self_end().mb(uiScale(-1))).text_color(t.dim).child(String(g.members.length)))
          .when(!hiddenCharacters.dc, el => el.child(workingScene()))
          .child(div().flex_1())
          .when(!open, el => el.child(svg("mods/workspace-chrome/chevron-right.svg").size(uiScale(11)).text_color(t.dim)));
      }
      if (g.id === "sec-1") {
        const compactIdle = compactHeaders && hiddenCharacters.carlos;
        return h_flex().id(g.id).h(uiScale(compactIdle ? compactGroupHeight : hiddenCharacters.carlos ? 26 : 28))
          .px(uiScale(8)).gap(uiScale(6)).flex_none().items_center()
          .on_mouse_down("right", () => this.openCharacterMenu())
          .text_size(uiScale(11)).text_color(t.dim).cursor_pointer()
          .on_click((_e, cx) => {
            open ? this.folded.add(g.id) : this.folded.delete(g.id);
            cx.notify();
          })
          .child(div().when(!compactIdle, el => el.self_end().mb(uiScale(-1))).child("Idle"))
          .child(div().when(!compactIdle, el => el.self_end().mb(uiScale(-1))).child(String(g.members.length)))
          .when(!hiddenCharacters.carlos, el => el.child(idleScene(t)))
          .child(div().flex_1())
          .when(!open, el => el.child(svg("mods/workspace-chrome/chevron-right.svg").size(uiScale(11))));
      }
      return h_flex()
        .id(g.id)
        .px(uiScale(8))
        .h(uiScale(compactHeaders ? compactGroupHeight : 30))
        .when(!compactHeaders, el => el.pt(uiScale(8)))
        .flex_none()
        .gap(uiScale(6))
        .items_center()
        .text_size(uiScale(11))
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => {
          open ? this.folded.add(g.id) : this.folded.delete(g.id);
          cx.notify();
        })
        .child(div().truncate().text_color(t[g.status] ?? t.dim).child(g.label))
        .when(byPriority || !open, (el) => el.child(div().text_color(t.dim).child(String(g.members.length))))
        .child(div().flex_1())
        .when(!open, (el) => el
          .when(!byPriority && top && top !== "idle", (el) => el.child(this.status(t, { status: top }, true)))
          .child(svg("mods/workspace-chrome/chevron-right.svg").size(uiScale(11)).flex_none().text_color(t.dim)));
    };
    const rows = collapsed
      ? list.flatMap(withKids)
      : groups.flatMap((g) => [{ element: header(g) }, ...(this.folded.has(g.id) ? [] : g.members.flatMap(withKids))]);
    const seenAgents = new Set();
    this.visibleAgents = rows.flatMap(({ agent }, index) => {
      if (!agent?.pane || seenAgents.has(agent.address)) return [];
      seenAgents.add(agent.address);
      return [{ address: agent.address, pane: agent.pane, index }];
    });

    return v_flex()
      .size_full()
      .min_h(uiScale(0))
      .bg(t.chrome)
      .border_t(uiScale(1))
      .border_color(t.border)
      .text_size(uiScale(13))
      .when(!collapsed, (el) =>
        el.child(
          h_flex()
            .px(uiScale(16))
            .h(uiScale(compactHeaders ? 29 : 41))
            .pt(uiScale(compactHeaders ? 4 : 14))
            .pb(uiScale(compactHeaders ? 3 : 5))
            .flex_none()
            .items_center()
            .justify_between()
            .child(div().id("agents-character-options").text_size(uiScale(11.5)).font_medium().text_color(t.dim)
              .on_mouse_down("right", () => this.openCharacterMenu()).child("Agents"))
            .child(
              div()
                .id("ag-sort")
                .text_size(uiScale(11))
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(() => openOverlay({ mod: "agents-fighters", kind: "popup", width: 200, height: 140, props: { sortMenu: true } }))
                .tooltip(`Sort agents: ${sort.label}`)
                .child(svg(`mods/workspace-chrome/${sort.icon}.svg`).size(uiScale(14))),
            ),
        ),
      )
      .when(list.length === 0 && !collapsed, (el) =>
        el.child(div().px(uiScale(12)).text_size(uiScale(12)).text_color(t.dim).child("No agent status yet. Agents show up here when they report their status. Older versions and agents inside tmux may not.")),
      )
      // Extend the scroll viewport upward so DC fits without clipping his head.
      .child(v_flex().id("ag-list").flex_1().min_h(uiScale(0)).when(byPriority && !collapsed && !hiddenCharacters.dc && groups[0]?.id === "sec-2", el => el.mt(uiScale(-12))).px(uiScale(collapsed ? 0 : 8))
        .overflow_y_scrollbar().mode("hover").track_scroll(this.scroll).children(rows.map((r) => r.element)))
      .when(collapsed, (el) =>
        el.child(
          h_flex()
            .h(uiScale(28))
            .items_center()
            .justify_center()
            .child(
              div()
                .id("collapse")
                .text_size(uiScale(13))
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(() => run("tabs-indexed.toggle-sidebar"))
                .child("»"),
            ),
        ),
      );
  }
}
