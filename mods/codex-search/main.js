import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, ScrollHandle } from "gpui-base";
import { appHome, checking, closeOverlay, exec, machines, panes, props, run, spaces, terminals, theme } from "herdr";

const binary = "herdr-codex-search";
const resultRowHeight = 78;
const visibleResultRows = 5;
const pendingRefreshes = new Map();
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const byRank = (a, b) => b.count - a.count || b.updated - a.updated || a.id.localeCompare(b.id);

async function helper(on, mode, query = "") {
  const result = on
    ? await exec("sh", ["-c", 'exec "$HOME/.local/bin/herdr-codex-search" "$@"', binary, mode, query], { on, timeout: mode === "refresh" ? 240000 : 12000 })
    : await exec("env", [`HERDR_CODEX_SEARCH_CACHE=${appHome()}/data/codex-search/index`,
      `${appHome()}/tools/codex-search/target/release/${binary}`, mode, query], { timeout: mode === "refresh" ? 240000 : 12000 });
  if (result.code !== 0) throw new Error(result.stderr.trim() || "Search helper failed");
  return mode === "search" ? JSON.parse(result.stdout) : null;
}

function refresh(on) {
  if (!pendingRefreshes.has(on)) {
    pendingRefreshes.set(on, helper(on, "refresh").finally(() => pendingRefreshes.delete(on)));
  }
  return pendingRefreshes.get(on);
}

function terminalIndex() {
  const byAddress = new Map(terminals().filter(t => t.state === "live").map(t => [t.address, t]));
  const tabs = new Map(spaces().flatMap(s => s.tabs.map(t => [t.id, { space: s, tab: t }])));
  return panes().filter(p => p.terminal && (p.app === "codex" || byAddress.get(p.terminal)?.foreground?.name === "codex")).map(p => {
    const terminal = byAddress.get(p.terminal);
    const ctx = tabs.get(p.tab);
    const argv = terminal?.foreground?.argv ?? terminal?.argv ?? [];
    const resumeAt = argv.indexOf("resume");
    const resumeId = resumeAt >= 0 && uuid.test(argv[resumeAt + 1] ?? "") ? argv[resumeAt + 1] : null;
    const reported = terminal?.report?.agent_session_id ?? terminal?.report?.session_id;
    return {
      pane: p,
      on: ctx?.space.machine ?? null,
      location: [ctx?.space.name, ctx?.tab.name].filter(Boolean).join(" / "),
      cwd: terminal?.foreground?.cwd ?? p.cwd,
      id: reported ?? resumeId,
    };
  });
}

function plainTitle(title) {
  return (title ?? "").split(" | ")[0].replace(/^[^\p{L}\p{N}]+/u, "").trim().toLowerCase();
}

function locate(hit, live) {
  const candidates = live.filter(t => t.on === hit.on);
  const exact = candidates.find(t => t.id?.toLowerCase() === hit.id.toLowerCase());
  if (exact) return { ...exact, exact: true };
  const title = plainTitle(hit.title);
  const possible = candidates.filter(t => !t.id && t.cwd === hit.cwd && title.length >= 8 && plainTitle(t.pane.title) === title);
  return possible.length === 1 ? possible[0] : null;
}

export default class CodexSearch extends View {
  init(_props, cx) {
    this.input = InputState.new({ placeholder: "Search Codex conversations…" });
    this.scroll = ScrollHandle.new();
    this.handle = cx.focus_handle();
    this.query = "";
    this.generation = 0;
    this.selected = 0;
    this.state = new Map();
    this.input.on("change", (_e, cx) => {
      this.query = this.input.value().trim();
      this.generation += 1;
      this.selected = 0;
      this.scroll.scroll_to_item(0);
      const generation = this.generation;
      cx.timer.after(140, cx => {
        if (generation === this.generation) this.search(cx);
      });
      cx.notify();
    });
    this.input.on("submit", () => {
      const hit = this.rows()[this.selected];
      if (hit) this.activate(hit, locate(hit, terminalIndex()));
    });
    if (checking()) return;
    this.input.focus();
    cx.timer.after(180, () => this.input.focus());

    const onList = [...new Set([null, ...machines().map(m => m.name)])];
    for (const on of onList) {
      const state = { indexing: true, generation: -1, hits: [] };
      this.state.set(on, state);
      cx.spawn(async cx => {
        try {
          await refresh(on);
        } catch {
          state.refreshError = true;
        }
        state.indexing = false;
        this.search(cx, on);
        cx.notify();
      });
    }
  }

  search(cx, only) {
    const generation = this.generation;
    const query = this.query;
    if (!query) return;
    for (const [on, state] of this.state) {
      if (only !== undefined && only !== on) continue;
      const request = (state.request ?? 0) + 1;
      state.request = request;
      cx.spawn(async cx => {
        let hits, error;
        try {
          hits = await helper(on, "search", query);
        } catch {
          error = true;
        }
        if (generation !== this.generation || request !== state.request) return;
        const previous = this.rows()[this.selected]?.id;
        state.hits = (hits ?? []).map(hit => ({ ...hit, on }));
        state.queryError = error;
        state.generation = generation;
        const rows = this.rows();
        const same = rows.findIndex(hit => hit.id === previous);
        this.selected = same >= 0 ? same : Math.max(0, Math.min(this.selected, rows.length - 1));
        cx.notify();
      });
    }
  }

  rows() {
    if (!this.query) return [];
    const unique = new Map();
    for (const state of this.state.values()) {
      if (state.generation !== this.generation) continue;
      for (const hit of state.hits) {
        const previous = unique.get(hit.id);
        if (!previous || byRank(hit, previous) < 0) unique.set(hit.id, hit);
      }
    }
    return [...unique.values()].sort(byRank).slice(0, 80);
  }

  activate(hit, match) {
    if (!uuid.test(hit.id)) return;
    closeOverlay(props().overlay);
    if (match) {
      run("pane.focus", { pane: match.pane.pane });
      return;
    }
    const localSpaces = spaces().filter(s => s.machine === hit.on);
    const space = localSpaces.find(s => s.folder === hit.cwd) ?? localSpaces.find(s => s.active);
    const argv = ["env", `CODEX_HOME=${hit.root}`, "codex", "resume", hit.id];
    const folder = hit.cwd || undefined;
    if (space) run("tab.new", { space: space.id, folder, argv });
    else run("space.new", { machine: hit.on ?? "", folder, argv });
  }

  render() {
    const t = theme();
    const rows = this.rows();
    const live = terminalIndex();
    const indexing = [...this.state.values()].some(s => s.indexing);
    const searching = this.query && [...this.state.values()].some(s => s.generation !== this.generation && !(s.refreshError && !s.indexing));
    const unavailable = [...this.state].filter(([, s]) => !s.indexing && (s.refreshError || s.queryError))
      .map(([on]) => on ?? "This Mac");
    const resultsHeight = Math.min(rows.length, visibleResultRows) * resultRowHeight;
    const hint = indexing ? "Updating conversation index…"
      : searching ? "Searching…"
      : !this.query ? "Search messages from this Mac and connected machines."
      : rows.length ? `${rows.length}${rows.length === 80 ? "+" : ""} conversations · most mentions first` : "No matching conversations.";
    return v_flex().size_full().min_h(0).gap(8).p(12).bg(t.popover).text_color(t.foreground).text_size(13)
      .track_focus(this.handle).on_key_down((e, cx) => {
        if (!rows.length || !["up", "down"].includes(e.key)) return;
        this.selected = Math.max(0, Math.min(rows.length - 1, this.selected + (e.key === "up" ? -1 : 1)));
        this.scroll.scroll_to_item(this.selected);
        cx.stop_propagation();
        cx.notify();
      })
      .child(h_flex().h(36).gap(9).px(9).rounded(6).border_1().border_color(t.input).items_center()
        .child(svg("mods/workspace-chrome/search.svg").size(15).text_color(t.muted))
        .child(Input.new(this.input).flex_1().h_full().text_color(t.foreground)))
      .child(div().px(3).text_size(11.5).text_color(t.muted).child(hint))
      .when(unavailable.length > 0, el => el.child(div().px(3).text_size(11.5).text_color(t.blocked)
        .child(`Could not update or search ${unavailable.join(", ")}. Cached results may be incomplete.`)))
      .when(rows.length > 0, el => el.child(v_flex().id("codex-results").h(resultsHeight).min_h(0)
        .overflow_y_scrollbar().track_scroll(this.scroll)
        .children(rows.map((hit, index) => this.row(hit, locate(hit, live), index, t)))));
  }

  row(hit, match, index, t) {
    const day = hit.updated > 0 ? new Date(hit.updated).toISOString().slice(0, 10) : "";
    const place = hit.on ?? "This Mac";
    const project = hit.cwd.split("/").filter(Boolean).pop();
    const paneLabel = match && [match.exact ? "Open pane" : "Possible open pane", match.location]
      .filter(Boolean).join(" · ");
    return v_flex().id(`conversation-${hit.id}`).flex_none().h(resultRowHeight).min_w(0)
      .justify_center().gap(3).px(9).rounded(6)
      .bg(index === this.selected ? t.selected : t.popover).hover(s => s.bg(t.hover))
      .cursor_pointer().on_click(() => this.activate(hit, match))
      .child(h_flex().h(22).flex_none().gap(8).min_w(0).items_center().line_height("19px")
        .child(div().flex_1().min_w(0).truncate().font_semibold().child(hit.title))
        .child(div().flex_none().text_size(11.5).text_color(t.muted).child(`${hit.count} ${hit.count === 1 ? "mention" : "mentions"}`))
        .when(Boolean(match), el => el.child(div().id(`pane-${hit.id}`).flex_none().max_w(280).truncate()
          .rounded(4).px(5).text_size(11).text_color(t.accent).tooltip(paneLabel).child(paneLabel))))
      .child(div().h(20).flex_none().line_height("18px").truncate().text_color(t.muted).child(hit.snippet))
      .child(div().h(17).flex_none().line_height("16px").truncate().text_size(11).text_color(t.dim)
        .child([place, project, day].filter(Boolean).join(" · ")));
  }
}
