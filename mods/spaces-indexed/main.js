// Workspace spaces: stable colored avatars, worktrees under their checkout,
// grouped by machine when more than one is known. After a space's name, the repo
// its first terminal is in now, only where unusual: branch, ahead/behind. Agent state lives in the agents list, not here. Click to
// switch, right-click for its menu, drag to reorder.

import { View, div, svg, image } from "gpui-kit";
import { FIGHTERS, assignFighters } from "./fighters.js";
import { initCtrlNumbers, syncCtrlNumbers, showCtrlNumbers } from "./ctrl-numbers.js";
import { HAS_COUNTRY_WASH, countryWash, flagSettings } from "./country-wash.js";
import { initSpaceMenu, renderSpaceMenu } from "./space-menus.js";
import { v_flex, h_flex } from "gpui-base";
import { checking, props, spaces, machines, panes, run, openOverlay, exec, hc, theme, shared, setShared, watchFolder, window, layout, layoutOptions, nextCommand } from "herdr";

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

// Where a space is now: its first terminal's live folder, else where it was made.
// `ps`: panes(), read once by the caller (each read copies every pane).
function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}
const rowHeight = ({ tree }) => (tree ? 28 : 30);
const RAIL_CELL = 32;
const railCell = (el) => h_flex().flex_none().justify_center().child(el);
const where = (s, ps) => JSON.stringify([s.machine ?? null, place(s, ps)]);
const base = (path) => path.replace(/\/+$/, "").split("/").pop();
// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;
const GIT_CACHE = "space-git.v1";
const GIT_CACHE_AGE = 24 * 60 * 60 * 1000;
const GIT_CACHE_LIMIT = 128;

function loadGitCache(now) {
  try {
    const rows = JSON.parse(localStorage.getItem(GIT_CACHE) ?? "[]");
    return new Map(rows.filter(([key, entry]) => typeof key === "string"
      && entry?.info?.repo && Number.isFinite(entry.at) && now - entry.at < GIT_CACHE_AGE));
  } catch {
    return new Map();
  }
}

// What a stored color name looks like on an avatar (the same in every mod
// that draws space avatars): one strong color per hue, light and dark alike.
const STRONG = { ansi6: "#1b8a7e", ansi3: "#c8653a", ansi4: "#3f74d9", ansi5: "#7461e0", ansi2: "#2f8f55", ansi1: "#c24f84" };


const EMOJI = /^(?:[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|(?=[\u{1F000}-\u{1FFFF}])\p{Extended_Pictographic}|\p{Extended_Pictographic}(?=\uFE0F)|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))\uFE0F?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)(?![\p{Grapheme_Extend}\p{Emoji_Modifier}\u200D])/u;
const luminance = hex => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const letterMark = (name, fill, size, text) => h_flex().size(uiScale(size)).flex_none().rounded(uiScale(5)).bg(fill)
  .items_center().justify_center().text_size(uiScale(text)).font_bold()
  // White on the strong colors; on a custom color, whichever of white or near-black reads better.
  .text_color(/^#[0-9a-f]{6}$/i.test(fill) && !Object.values(STRONG).includes(fill) && luminance(fill) > 0.18 ? "#1b1b1b" : "#ffffff")
  .child(EMOJI.exec(name)?.[0] ?? ([...name][0]?.toUpperCase() ?? "?"));

function spaceMark(space, t, mode, rail = false) {
  const color = shared("space.colors")?.[space.id] ?? "ansi6";
  const fill = /^#[0-9a-f]{6}$/i.test(color) ? color : t[color] ?? t.ansi6;
  if (mode === "letter") return letterMark(space.name, STRONG[color] ?? fill, 18, 10.5);
  const emoji = EMOJI.exec(space.name)?.[0];
  const dot = emoji ? div().text_size(uiScale(rail ? 14 : 13)).child(emoji)
    : div().size(uiScale(rail ? 12 : 9)).rounded(uiScale(rail ? 4 : 3)).bg(fill);
  if (rail) return dot.opacity(space.active || emoji ? 1 : 0.75);
  return h_flex().w(uiScale(15)).flex_none().items_center().justify_center().child(dot);
}

function railNumber(shortcut, space, t, ufc) {
  return h_flex().absolute().left(uiScale(0)).top(uiScale(0)).size(uiScale(15)).rounded_full().border(uiScale(1))
    .border_color(t.chrome).bg(t.selected).items_center().justify_center()
    .text_size(uiScale(10)).line_height(uiScale("12px")).font_medium()
    .text_color(ufc && space.active ? "#F5C542" : t.foreground).child(String(shortcut));
}

// A space speaks up only when something in it needs you.
export function glyph(status) {
  return status === "blocked" || status === "done" ? "●" : "·";
}

export function tone(t, status) {
  return t[status] ?? t.unknown;
}

export default class Spaces extends View {
  init(_props, cx) {
    const mode = props()?.mode;
    if (mode === "space-menu" || mode === "fighter-picker") {
      initSpaceMenu(this, cx, mode);
      return;
    }
    initCtrlNumbers(this, cx);
    // Start with the last successful git facts so switching back to this layout
    // can draw its worktree groups before the remote checks finish.
    this.gitCache = loadGitCache(Date.now());
    this.git = Object.fromEntries([...this.gitCache].map(([key, { info }]) => [key, info]));
    this.checked = Object.fromEntries([...this.gitCache].map(([key, { at }]) => [key, at]));
    this.restoreWatches = new Set([...this.gitCache.keys()].filter(key => JSON.parse(key)[0] === null));
    this.unsure = new Set(); // where()s git couldn't answer for (a machine away)
    this.pending = new Set(); // where()s to look at next
    this.scanning = new Set(); // where()s already being checked in this batch
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.ready = {}; // machine -> its layout was readable at the last look
    this.at = {}; // space -> its where() at the last look
    this.watching = new Set(); // local repos' git folders
    // Spaces made while this runs wait (at most a moment) for their git, so a
    // worktree appears under its repo instead of jumping there.
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.pressed = null;
    this.over = null;
    this.machines = [];
    this.reconnecting = JSON.parse(localStorage.getItem("machines.reconnecting") ?? "{}");
    for (const state of Object.values(this.reconnecting)) state.busy = false;
    this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]"));
    this.refreshMachines(cx);
    cx.timer.every(15000, cx => this.refreshMachines(cx));
    // Refresh only when the refs could have changed (see `due`).
    cx.timer.every(250, (cx) => this.checkNew(cx));
    cx.spawn(async () => {
      for (;;) {
        const command = await nextCommand();
        const pick = /^top-space-([1-9])$/.exec(command);
        if (pick) {
          const target = this.ordered().find(row => row.shortcut === Number(pick[1]));
          if (target) run("space.select", { id: target.w.id });
          continue;
        }
        if (command !== "new-tab") continue;
        const space = spaces().find((s) => s.active);
        openOverlay({
          mod: "prompt",
          kind: "dialog",
          width: 380,
          props: {
            title: "New Tab",
            command: { name: "tab.new", args: space ? { space: space.id } : {} },
          },
        });
      }
    });
  }

  checkNew(cx) {
    syncCtrlNumbers(this, cx);
    const now = Date.now();
    const sp = spaces();
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const due = this.due(now, sp, panes());
    if (this.restoreWatches.size) {
      for (const key of Object.values(this.at)) {
        if (this.restoreWatches.delete(key) && this.git[key]) this.watch(JSON.parse(this.git[key].repo)[1], cx);
      }
    }
    if (due.size) this.refreshGit(due, cx);
    if (sp.some((s) => !this.shown.has(s.id)) || this.orderingDue(now)) cx.notify();
  }

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, sp, ps) {
    // Moved there: what it knew of that place may be old.
    const at = {};
    for (const s of sp) at[s.id] = where(s, ps);
    const keys = new Set(Object.values(at).filter((k) => JSON.parse(k)[1]));
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const spaceOf = {};
    for (const s of sp) for (const t of s.tabs ?? []) spaceOf[t.id] = s;
    const busy = {};
    for (const p of ps) {
      if (!p.terminal || !spaceOf[p.tab]) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[spaceOf[p.tab].id], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    for (const m of machines()) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const k of keys) if (JSON.parse(k)[0] === m.name) due.add(k);
      this.ready[m.name] = ready;
    }
    if (window().active) {
      for (const k of keys) {
        const asks = this.git[k] || this.unsure.has(k);
        if (asks && !this.folded.has(JSON.parse(k)[0]) && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
      }
    }
    return new Set([...due].filter(key => !this.scanning.has(key)));
  }

  // `key` and the other places in its repo (a commit there moves their ahead/behind).
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  refreshMachines(cx) {
    cx.spawn(async cx => {
      try { const r = await hc(["machine", "ls", "--json"]); if (r.code === 0) this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary); } catch {}
      cx.notify();
    });
  }

  rebuilt(machine) {
    return machine?.state === "unreachable" && /^a different core answers there \("[^"]+"\)$/.test(machine.why ?? "");
  }

  reconnect(machine, cx) {
    const name = machine.name;
    if (this.reconnecting[name]?.busy) return;
    const state = this.reconnecting[name] ??= { machine, removed: false };
    state.busy = true;
    state.error = null;
    localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
    cx.notify();
    cx.spawn(async cx => {
      try {
        const ask = async args => {
          const r = await hc([...args, "--json"]);
          if (r.code !== 0) {
            let error;
            try { error = JSON.parse(r.stdout || r.stderr).error?.message; } catch {}
            throw new Error(error || r.stderr || r.stdout || "Couldn't connect.");
          }
        };
        if (!state.removed) {
          await ask(["machine", "rm", name]);
          state.removed = true;
          localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
        }
        const args = ["machine", "add"];
        if (machine.via) args.push("--via", machine.target);
        else args.push(machine.target);
        args.push("--name", name);
        if (machine.session) args.push("--session", machine.session);
        if (machine.temporary) args.push("--temp");
        await ask(args);
        this.folded.delete(name);
        localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
        delete this.reconnecting[name];
      } catch (e) {
        state.error = String(e.message ?? e);
        state.busy = false;
      }
      localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
      this.refreshMachines(cx);
      cx.notify();
    });
  }

  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        this.scanning = new Set(keys);
        await Promise.all(keys.map((key) => this.check(key, cx)));
        this.scanning.clear();
        this.saveGitCache();
      }
      const used = new Set(Object.values(this.git).filter(Boolean).map((g) => JSON.parse(g.repo)).filter(([on]) => !on).map(([, repo]) => repo));
      for (const repo of this.watching) if (!used.has(repo)) this.watching.delete(repo);
      this.refreshing = false;
      cx.notify();
    });
  }

  saveGitCache() {
    if (checking()) return;
    const now = Date.now();
    const entries = [...this.gitCache].filter(([, entry]) => now - entry.at < GIT_CACHE_AGE)
      .sort((a, b) => b[1].at - a[1].at).slice(0, GIT_CACHE_LIMIT);
    this.gitCache = new Map(entries);
    const serialized = JSON.stringify(entries);
    if (serialized !== localStorage.getItem(GIT_CACHE)) localStorage.setItem(GIT_CACHE, serialized);
  }

  // One place's git: branch, ahead/behind, its repo.
  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      // Ref-only reads avoid scanning the worktree or waking its index watch.
      // Two reads: a folder name may itself contain a newline.
      const [r, common] = await Promise.all([
        exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, on }),
        exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on }),
      ]);
      if (r.code !== 0 || common.code !== 0) {
        // Only git's own "no" is remembered as no repo; anything else is asked again.
        if (/not a git repository/i.test(r.code !== 0 ? r.stderr : common.stderr)) {
          this.git[key] = null;
          this.gitCache.delete(key);
        } else {
          this.git[key] ??= null;
          this.unsure.add(key);
        }
        return;
      }
      const top = r.stdout.replace(/\n$/, ""), repo = common.stdout.replace(/\n$/, "");
      let linked = repo !== `${top}/.git`;
      if (linked) {
        // A submodule or --separate-git-dir checkout also keeps metadata elsewhere.
        // Only linked worktrees have a private git dir distinct from the common dir.
        const dir = await exec("git", ["rev-parse", "--absolute-git-dir"], { cwd, on });
        if (dir.code !== 0) throw new Error(dir.stderr);
        linked = dir.stdout.replace(/\n$/, "") !== repo;
      }
      const [branch, counts] = await Promise.all([
        exec("git", ["symbolic-ref", "-q", "HEAD"], { cwd, on }),
        exec("git", ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], { cwd, on }),
      ]);
      const name = repo.endsWith("/.git") ? base(repo.slice(0, -5)) : base(repo).replace(/\.git$/, "");
      const [ahead, behind] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [0, 0];
      const info = { name, branch: branch.code === 0 ? branch.stdout.trim().replace(/^refs\/heads\//, "") : "(detached)", ahead, behind, repo: JSON.stringify([on, repo]), linked };
      this.git[key] = info;
      this.gitCache.set(key, { info, at: this.checked[key] });
      if (!on) this.watch(repo, cx);
    } catch {
      // Couldn't ask (the machine is away): keep what it showed, look again later.
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    this.watching.add(repo);
    cx.spawn(async (cx) => {
      try {
        while (this.watching.has(repo)) {
          await watchFolder(repo);
          const mine = JSON.stringify([null, repo]);
          if (this.watching.has(repo)) this.refreshGit(Object.keys(this.git).filter((k) => this.git[k]?.repo === mine), cx);
        }
      } catch { this.watching.delete(repo); }
    });
  }

  menu(w) {
    // A popup is as tall as its items; height is only the most.
    openOverlay({ mod: "spaces-indexed", kind: "popup", width: 220, height: 260, props: { mode: "space-menu", space: w.id } });
  }

  orderingDue(now) {
    return this.ordering && now - this.ordering.at >= 1000
      && this.ordering.machines.every(name => machines().some(m => m.name === name && m.layout === "ready"));
  }

  // Spaces in order, each worktree space moved under its main checkout's.
  ordered() {
    const sp = spaces(), ps = panes();
    const ready = (w) => this.shown.has(w.id) || where(w, ps) in this.git || Date.now() - (this.born[w.id] ??= Date.now()) > 1500;
    for (const w of sp) if (!this.shown.has(w.id) && ready(w)) this.shown.add(w.id);
    const list = sp.map((w, i) => ({ w, i, g: this.git[where(w, ps)] ?? null }));
    const mains = new Set(list.filter((r) => r.g && !r.g.linked).map((r) => r.g.repo));
    const nested = (r) => r.g?.linked && mains.has(r.g.repo);
    const out = [];
    const placed = new Set(); // repos whose worktrees are listed (under the first of its spaces)
    for (const r of list) {
      if (nested(r)) continue;
      out.push({ ...r, tree: null });
      if (!r.g || r.g.linked || placed.has(r.g.repo)) continue;
      placed.add(r.g.repo);
      const kids = list.filter((k) => nested(k) && k.g.repo === r.g.repo);
      kids.forEach((k, n) => out.push({ ...k, tree: n === kids.length - 1 ? "└─" : "├─" }));
    }
    // Simulate the batch so later indexes include earlier moves. An attempted
    // write can lose a sync conflict: allow the echo to settle before retrying.
    const order = sp.map(w => w.id);
    const target = out.map(r => r.w.id);
    const key = JSON.stringify([order, target, machines()]);
    if (order.every((id, i) => id === target[i])) {
      this.ordering = null;
    } else if (this.ordering?.key !== key || this.orderingDue(Date.now())) {
      const moved = new Set();
      this.ordering = { key, at: Date.now(), machines: [] };
      for (let i = 0; i < out.length; i++) {
        const from = order.indexOf(out[i].w.id);
        if (from === i) continue;
        run("space.move", { id: out[i].w.id, index: i + 1 });
        moved.add(out[i].w.machine ?? null);
        order.splice(i, 0, order.splice(from, 1)[0]);
      }
      this.ordering.machines = [...moved];
    }
    let shortcut = 0;
    return out.filter(r => this.shown.has(r.w.id)).map(r => ({
      ...r, shortcut: r.tree ? null : ++shortcut,
    }));
  }

  // The rows, under a header per machine once one isn't this computer.
  grouped(t, collapsed, marks) {
    const rows = this.ordered();
    const flags = !collapsed && marks === "ufc" ? flagSettings() : null;
    const draw = (r) => (collapsed ? this.compact(r, t, marks) : this.row(r, t, marks, flags));
    const remote = [...new Set([...rows.map(r => r.w.machine).filter(Boolean), ...this.machines.map(m => m.name), ...Object.keys(this.reconnecting)])].sort();
    const loading = m => {
      const layout = machines().find(k => k.name === m)?.layout;
      return layout === "loading" || (!layout && this.machines.some(k => k.name === m && k.state === "connected"))
        || spaces().some(s => (s.machine ?? null) === m && !this.shown.has(s.id));
    };
    const loadingRow = m => h_flex().id(`machine-loading-${m ?? "local"}`).h(uiScale(28)).flex_none().px(uiScale(collapsed ? 0 : 8)).items_center().when(collapsed, el => el.justify_center()).text_size(uiScale(12)).text_color(t.dim).child(collapsed ? "…" : "Loading…");
    if (!remote.length) return loading(null) && !rows.length ? [loadingRow(null)] : rows.map(draw);
    const machineNames = [null, ...remote];
    return machineNames.flatMap((m) => {
      const mine = rows.filter((r) => (r.w.machine ?? null) === m);
      const repair = this.reconnecting[m];
      const machine = this.machines.find(k => k.name === m) ?? repair?.machine;
      const connected = !m || machine?.state === "connected";
      const rebuilt = this.rebuilt(machine) || !!repair;
      const login = machine?.state === "needs_login" ? `hc machine login ${m}` : null;
      const folded = this.folded.has(m);
      const icon = svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(uiScale(13)).flex_none();
      const badge = div().absolute().right(uiScale(-3)).bottom(uiScale(-2)).size(uiScale(6)).rounded(uiScale(3)).border(uiScale(1)).border_color(t.chrome).bg(connected ? t.ansi2 : t.dim);
      const head = h_flex().id(`machine-${m ?? "local"}`).h(uiScale(26)).flex_none().px(uiScale(collapsed ? 0 : 8)).gap(uiScale(7)).items_center().text_size(uiScale(11)).text_color(t.dim)
        .when(collapsed, el => el.mt(uiScale(4)).w(uiScale(RAIL_CELL)).justify_center().rounded(uiScale(6)).tooltip(login ? `${m} needs a login: run ${login}. Click for Copy.` : m ? `${m} · ${connected ? "connected" : (machine?.state ?? "asleep").replace(/_/g, " ")}` : "This computer"))
        .cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => {
          if (collapsed && login) { run("app.settings", { section: "machines" }); return; }
          folded ? this.folded.delete(m) : this.folded.add(m);
          localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
          cx.notify();
        })
        .when(!collapsed, el => el.child(icon))
        .when(collapsed, el => el.child(div().relative().flex_none().child(icon).when(Boolean(m), el => el.child(badge))))
        .when(!collapsed, el => el.child(div().flex_1().truncate().child(m ?? "This computer"))
          .when(!connected && !rebuilt && !login, el => el.child(div().flex_none().child((machine?.state ?? "asleep").replace(/_/g, " "))))
          .when(rebuilt, el => el.child(h_flex().flex_none().gap(uiScale(3)).items_center()
            .child(div().max_w(uiScale(140)).truncate().child(repair?.error || "rebuilt ·"))
            .child(div().id(`machine-connect-${m}`).text_color(repair?.error ? t.blocked : t.muted)
              .hover(s => s.text_color(t.foreground))
              .tooltip(repair?.error || "This machine was rebuilt or replaced. Click to connect to the new one.")
              .on_click((_e, cx) => { cx.stop_propagation(); this.reconnect(machine, cx); })
              .child(repair?.busy ? "Connecting…" : "Connect"))))
          .when(connected, el => el.child(div().id(`machine-add-${m ?? "local"}`).flex_none().px(uiScale(4)).rounded(uiScale(4)).hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", { machine: m ?? "" }); }).child("+")))
          .child(div().size(uiScale(6)).rounded(uiScale(3)).flex_none().bg(connected ? t.ansi2 : t.dim))
          .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(uiScale(11)).flex_none()));
      const empty = h_flex().id(`machine-new-${m ?? "local"}`).h(uiScale(28)).flex_none().px(uiScale(collapsed ? 0 : 8)).gap(uiScale(7)).items_center().rounded(uiScale(7))
        .text_size(uiScale(12)).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => run("space.new", { machine: m ?? "" }))
        .when(collapsed, el => el.w(uiScale(RAIL_CELL)).rounded(uiScale(6)).justify_center().tooltip(`New space on ${m ?? "this computer"}`)
          .child(h_flex().size(uiScale(18)).rounded(uiScale(5)).border(uiScale(1)).border_color(t.dim).items_center().justify_center()
            .child(svg("mods/workspace-chrome/plus.svg").size(uiScale(10)))))
        .when(!collapsed, el => el.child(svg("mods/workspace-chrome/plus.svg").size(uiScale(12))).child("New space there"));
      if (!collapsed && rebuilt) return [head];
      const cell = collapsed ? railCell : (el) => el;
      const guidance = !collapsed && login ? [v_flex().px(uiScale(8)).pb(uiScale(6)).gap(uiScale(3)).flex_none()
        .child(div().text_size(uiScale(11)).text_color(t.blocked).child("needs a login: run"))
        .child(h_flex().gap(uiScale(5)).items_center()
          .child(div().flex_1().min_w(uiScale(0)).truncate().tooltip(login).text_size(uiScale(11)).text_color(t.muted).child(login))
          .child(div().id(`machine-login-copy-${m}`).flex_none().px(uiScale(5)).py(uiScale(2)).rounded(uiScale(4))
            .text_size(uiScale(11)).text_color(t.foreground).bg(t.raised).cursor_pointer().hover(s => s.bg(t.hover))
            .on_click((_e, cx) => { cx.stop_propagation(); cx.write_to_clipboard(login); this.copiedLogin = login; cx.notify(); })
            .child(this.copiedLogin === login ? "Copied" : "Copy")))] : [];
      return [cell(head), ...guidance, ...(folded ? [] : mine.length ? mine.map(draw) : [loading(m) ? loadingRow(m) : cell(empty)])];
    });
  }

  // Only what's unusual, after the name: "herdr \u00b7 spike \u21912 \u21931". The repo or
  // branch goes when the name already says it (a worktree is named after its branch),
  // and master/main go: nearly every space is on one.
  gitTail(g, tree, name, t) {
    const raw = g.branch ?? "detached";
    const same = (a) => a.toLowerCase() === name.toLowerCase();
    const branch = same(raw) || raw === "master" || raw === "main" ? "" : raw;
    const repo = tree || same(g.name) ? "" : g.name;
    const where = [repo, branch].filter(Boolean).join(" \u00b7 ");
    return h_flex()
      .flex_1()
      .min_w(uiScale(0))
      .gap(uiScale(5))
      .justify_end()
      .items_center()
      .text_size(uiScale(11.5))
      .text_color(t.dim)
      .when(Boolean(where), (el) => el.child(div().min_w(uiScale(0)).truncate().child(where)))
      .when(g.ahead > 0, (el) => el.child(div().flex_none().text_color(t.ansi2).child(`\u2191${g.ahead}`)))
      .when(g.behind > 0, (el) => el.child(div().flex_none().text_color(t.ansi1).child(`\u2193${g.behind}`)));
  }

  row({ w, i, g, tree, shortcut }, t, marks, flags) {
    const on = w.active;
    const fromIndex = this.pressed === null ? -1 : spaces().findIndex(s => s.id === this.pressed);
    const ufc = marks === "ufc";
    const fighter = ufc ? (FIGHTERS.find(fighter => fighter.id === this.fighterAssignments[w.id]) ?? FIGHTERS[0]) : null;
    const showNumber = shortcut !== null && shortcut <= 9 && showCtrlNumbers(this);
    const showFlag = flags?.enabled && flags.opacity > 0 && fighter && HAS_COUNTRY_WASH.has(fighter.id);
    return v_flex()
      .relative()
      .id(`space-${w.id}`)
      .tooltip(fighter ? `${w.name} · ${fighter.name}` : w.name)
      .px(uiScale(8))
      .h(uiScale(rowHeight({ tree })))
      .flex_none()
      .justify_center()
      .when(on, (el) => el.bg(t.selected))
      .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
      .when(showFlag && !on, el => el.on_hover((over, cx) => {
        if (over) this.hoveredFlag = w.id;
        else if (this.hoveredFlag === w.id) this.hoveredFlag = null;
        cx.notify();
      }))
      .when(this.pressed === w.id && this.over !== w.id, (el) => el.opacity(0.5))
      .when(this.pressed !== null && this.over === w.id && this.pressed !== w.id, (el) => el.child(
        div().absolute().left(uiScale(0)).right(uiScale(0)).h(uiScale(2)).bg(t.accent)
          .when(fromIndex < i, line => line.bottom(uiScale(0)))
          .when(fromIndex > i, line => line.top(uiScale(0))),
      ))
      .on_mouse_down("left", () => {
        this.pressed = w.id;
        this.over = w.id;
      })
      .on_mouse_move((_e, cx) => {
        const source = spaces().find(s => s.id === this.pressed);
        const over = source && (source.machine ?? null) === (w.machine ?? null) ? w.id : null;
        if (this.pressed !== null && this.over !== over) {
          this.over = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const from = this.pressed;
        const over = this.over;
        this.pressed = null;
        this.over = null;
        if (from !== null && over === w.id && from !== w.id) {
          const index = spaces().findIndex(s => s.id === w.id);
          if (index !== -1) run("space.move", { id: from, index: index + 1 });
        } else if (from === w.id) run("space.select", { id: w.id });
        cx.notify();
      })
      .on_mouse_down("right", () => this.menu(w))
      .child(
        h_flex()
          .relative()
          .min_w(uiScale(0))
          .gap(uiScale(5))
          .items_center()
          .when(Boolean(tree), el => el.pl(uiScale(22)))
          .child(h_flex().relative().flex_none().gap(uiScale(5)).items_center()
            .when(showFlag, group => group.child(div().absolute().top(uiScale(-2)).bottom(uiScale(-2)).left(uiScale(showNumber ? -5 : -2)).right(uiScale(-2))
              .child(countryWash(fighter.id, on ? t.selected : this.hoveredFlag === w.id ? t.hover : t.chrome, flags))))
            // Ctrl+1..9 counts only top-level rows, skipping nested worktrees.
            .when(showNumber, group => group.child(div().ml(uiScale(-2)).w(uiScale(10)).flex_none()
              .when(ufc, number => number.font_family("Arial").font_weight(400).italic())
              .text_size(uiScale(13)).text_color(ufc ? (on ? "#F5C542" : "#888F9A") : (on ? t.foreground : t.dim))
              .child(String(shortcut))))
            .when(Boolean(tree), group => group.child(svg("mods/workspace-chrome/branch.svg").size(uiScale(13)).flex_none().text_color(t.dim)))
            .when(Boolean(fighter), group => group.child(image(fighter.icon).size(uiScale(22)).flex_none()))
            .when(!fighter && !tree, group => group.child(spaceMark(w, t, marks))))
          .child(div().flex_initial().min_w(uiScale(0)).max_w(uiScale(150)).truncate().text_color(t.foreground).child(w.name))
          .child(g ? this.gitTail(g, tree, w.name, t) : div().flex_1()),
      );
  }

  compact({ w, shortcut }, t, marks) {
    const ufc = marks === "ufc";
    const fighter = ufc ? (FIGHTERS.find(fighter => fighter.id === this.fighterAssignments[w.id]) ?? FIGHTERS[0]) : null;
    return railCell(h_flex()
      .id(`space-${w.id}`)
      .tooltip(fighter ? `${w.name} · ${fighter.name}` : w.name)
      .relative()
      .w(uiScale(RAIL_CELL))
      .h(uiScale(26))
      .justify_center()
      .items_center()
      .when(w.active, (el) => el.bg(t.selected))
      .when(!w.active, (el) => el.hover((s) => s.bg(t.hover)))
      .on_mouse_down("right", () => this.menu(w))
      .on_click(() => run("space.select", { id: w.id }))
      .child(fighter ? image(fighter.icon).size(uiScale(22)) : spaceMark(w, t, marks, true))
      .when(shortcut !== null && shortcut <= 9 && showCtrlNumbers(this), el => el.child(railNumber(shortcut, w, t, ufc)))
      .child(div().absolute().right(uiScale(2)).text_size(uiScale(10)).text_color(tone(t, w.status)).child(glyph(w.status))));
  }

  close() {
    this.ctrlNumbersClosed = true;
    this.flagSlider?.release();
  }

  render() {
    if (this.spaceMenuMode) return renderSpaceMenu(this);
    const t = theme();
    const collapsed = narrow();
    const palette = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
    const sp = spaces();
    const options = layoutOptions();
    const ufc = (options.ufc_mode ?? shared("ufc.enabled")) !== false;
    const marks = ufc ? options.space_marks ?? "ufc" : "color";
    if (marks === "ufc") {
      const fighters = assignFighters(sp, shared("space.fighters"));
      this.fighterAssignments = fighters.assignments;
      if (fighters.changed) setShared("space.fighters", fighters.assignments);
    }
    const ids = new Set(sp.map(p => p.id));
    const kept = Object.fromEntries(Object.entries(shared("space.colors") ?? {}).filter(([id]) => ids.has(id)));
    let changed = Object.keys(kept).length !== Object.keys(shared("space.colors") ?? {}).length;
    for (const p of sp) {
      if (kept[p.id] || p.name === "~") continue;
      const uses = c => Object.values(kept).filter(v => v === c).length;
      kept[p.id] = palette.reduce((best, c) => uses(c) < uses(best) ? c : best);
      changed = true;
    }
    if (changed) setShared("space.colors", kept);
    return v_flex().size_full().min_h(uiScale(0)).bg(t.chrome).text_size(uiScale(13))
      .child(h_flex().h(uiScale(collapsed ? 31 : 21)).flex_none().pl(uiScale(16)).pr(uiScale(10)).items_center().justify_between().text_size(uiScale(11.5)).text_color(t.dim)
        .when(collapsed, el => el.pl(uiScale(0)).pr(uiScale(0)).justify_center())
        .when(!collapsed, el => el.child("Spaces"))
        .child(div().id("space-new").size(uiScale(collapsed ? 26 : 20)).flex_none().flex().items_center().justify_center().rounded(uiScale(6)).hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => run("space.new")).child(svg("mods/workspace-chrome/plus.svg").size(uiScale(14)))))
      .child(v_flex().flex_1().min_h(uiScale(0)).px(uiScale(collapsed ? 0 : 8)).pb(uiScale(14)).overflow_y_scrollbar().mode("hover")
        .on_mouse_up("left", (_e, cx) => { this.pressed = null; cx.notify(); })
        .children(this.grouped(t, collapsed, marks)));
  }
}
