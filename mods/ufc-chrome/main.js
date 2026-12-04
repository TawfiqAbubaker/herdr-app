import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { appHome, checking, layout, layoutOptions, notify, props, readTextFile, run, setShared, shared, theme, updates, window, writeTextFile } from "herdr";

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
const ufcEnabled = () => (layoutOptions().ufc_mode ?? shared("ufc.enabled")) !== false;

// The next UFC card, from ESPN's public (unofficial, keyless) schedule. Its calendar
// covers one year and starts each event at the main card.
const SCHEDULE = "https://site.api.espn.com/apis/site/v2/sports/mma/ufc/scoreboard";
const REFRESH = 6 * 3600e3, RETRY = 5 * 60e3;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// Country names as ESPN writes them.
const FLAGS = {
  "USA": "US", "Canada": "CA", "Mexico": "MX", "Brazil": "BR", "Argentina": "AR", "Chile": "CL", "Puerto Rico": "PR",
  "England": "GB-ENG", "Scotland": "GB-SCT", "Wales": "GB-WLS", "United Kingdom": "GB", "Northern Ireland": "GB", "Ireland": "IE",
  "France": "FR", "Germany": "DE", "Spain": "ES", "Italy": "IT", "Portugal": "PT", "Netherlands": "NL", "Belgium": "BE",
  "Sweden": "SE", "Denmark": "DK", "Norway": "NO", "Poland": "PL", "Czechia": "CZ", "Czech Republic": "CZ", "Croatia": "HR",
  "Serbia": "RS", "Austria": "AT", "Switzerland": "CH", "Russia": "RU", "Georgia": "GE", "Azerbaijan": "AZ", "Kazakhstan": "KZ",
  "Türkiye": "TR", "Turkey": "TR", "United Arab Emirates": "AE", "Saudi Arabia": "SA", "Qatar": "QA", "Bahrain": "BH", "Morocco": "MA",
  "South Africa": "ZA", "Nigeria": "NG", "China": "CN", "Macau": "MO", "Hong Kong": "HK", "Japan": "JP", "South Korea": "KR",
  "Singapore": "SG", "Philippines": "PH", "Thailand": "TH", "India": "IN", "Australia": "AU", "New Zealand": "NZ",
  // Fighters' countries.
  "Lithuania": "LT", "Cameroon": "CM", "Dominican Republic": "DO", "Tajikistan": "TJ", "Ukraine": "UA", "Iraq": "IQ", "Cuba": "CU",
  "Panama": "PA", "Jamaica": "JM", "Moldova": "MD", "Aruba": "AW", "Venezuela": "VE", "Colombia": "CO", "Bolivia": "BO", "Peru": "PE",
  "Ecuador": "EC", "Mongolia": "MN", "Kyrgyzstan": "KG", "Palestine": "PS", "Zimbabwe": "ZW", "Hungary": "HU", "Senegal": "SN",
  "Myanmar": "MM", "Romania": "RO", "Albania": "AL", "Guyana": "GY", "Armenia": "AM", "Uzbekistan": "UZ", "Finland": "FI",
  "Slovakia": "SK", "Montenegro": "ME", "Democratic Republic of Congo": "CD", "Indonesia": "ID", "Lebanon": "LB", "Haiti": "HT",
  "El Salvador": "SV", "Nepal": "NP", "Iceland": "IS", "Bulgaria": "BG", "Greece": "GR", "Israel": "IL", "Iran": "IR", "Afghanistan": "AF",
  "Suriname": "SR", "Uruguay": "UY", "Paraguay": "PY", "Angola": "AO", "Ghana": "GH", "Bosnia and Herzegovina": "BA", "Slovenia": "SI",
};

function flag(country) {
  const code = FLAGS[country];
  if (!code) return "";
  if (code.length === 2) return [...code].map(c => String.fromCodePoint(0x1f1a5 + c.charCodeAt(0))).join("");
  return "\u{1f3f4}" + [...code.replace("-", "").toLowerCase()].map(c => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("") + "\u{e007f}";
}

// ESPN's dates have no seconds ("2026-12-05T18:00Z").
const time = date => Date.parse(date.replace(/T(\d\d:\d\d)Z$/, "T$1:00Z"));

// Between the names: how and when a fight ended, or the round it's in.
function result(f) {
  const { state } = f.status?.type ?? {}, round = `R${f.status?.period ?? ""}`;
  if (state === "in") return f.status.period ? round : "Live";
  if (state !== "post") return "";
  if (!f.competitors?.some(c => c.winner)) return "D/NC";
  const how = (f.details ?? []).map(d => d.type?.text ?? "").find(text => text.startsWith("Unofficial Winner ")) ?? "";
  const short = { Kotko: "KO", Submission: "SUB", Decision: "DEC" }[how.slice(18)] ?? "W";
  return short === "DEC" ? short : `${short} ${round}`;
}

// ESPN times fights by section of the card, not one by one: the latest start is the
// main card, the one before it the prelims. Main event first.
function sections(card) {
  const fights = card?.competitions ?? [];
  const starts = [...new Set(fights.map(f => time(f.date)))].sort((a, b) => b - a);
  const names = ["Main card", "Prelims", "Early prelims"];
  return starts.map((start, i) => ({
    name: names[i] ?? "Early prelims", start,
    fights: fights.filter(f => time(f.date) === start).reverse().map(f => ({
      weight: f.type?.abbreviation ?? "", rounds: f.format?.regulation?.periods,
      state: f.status?.type?.state, result: result(f),
      fighters: [...(f.competitors ?? [])].sort((a, b) => a.order - b.order)
        .map(c => ({ name: c.athlete?.displayName ?? "TBA", short: c.athlete?.shortName, country: c.athlete?.flag?.alt ?? "",
          record: c.records?.[0]?.summary, winner: c.winner === true })),
    })),
  }));
}

// What a card adds to its calendar entry.
function details(card) {
  const venue = card?.venues?.[0] ?? card?.competitions?.[0]?.venue;
  return {
    arena: venue?.fullName, city: venue?.address?.city, country: venue?.address?.country,
    tv: card?.competitions?.at(-1)?.broadcast, sections: sections(card),
  };
}

// year omitted: only the current card, a far smaller download.
async function scoreboard(year) {
  const response = await fetch(year ? `${SCHEDULE}?dates=${year}` : SCHEDULE);
  if (!response.ok) throw new Error(`UFC schedule: HTTP ${response.status}`);
  return response.json();
}

async function schedule(year) {
  const data = await scoreboard(year);
  const cards = data.events ?? [];
  return (data.leagues ?? []).flatMap(l => l.calendar ?? [])
    .filter(e => e.label && e.startDate && e.endDate && !e.label.includes("Contender Series"))
    .map(e => {
      const start = time(e.startDate);
      // A card's own date is its prelims, hours before the calendar's.
      const card = cards.find(c => c.name === e.label) ?? cards.find(c => Math.abs(time(c.date) - start) < 12 * 3600e3);
      return { name: e.label, start, end: time(e.endDate), ...details(card) };
    })
    .filter(e => e.start && e.end)
    .sort((a, b) => a.start - b.start);
}

// In this computer's time zone.
function clock(ms) {
  const d = new Date(ms), h = d.getHours();
  return `${h % 12 || 12}${d.getMinutes() ? `:${String(d.getMinutes()).padStart(2, "0")}` : ""} ${h < 12 ? "AM" : "PM"}`;
}
// From the first prelim.
const begins = e => Math.min(e.start, ...(e.sections ?? []).map(s => s.start));
const over = e => Boolean(e.sections?.length) && e.sections.every(s => s.fights.every(f => f.state === "post"));
function when(e) {
  if (over(e)) return "Finished";
  if (begins(e) <= Date.now()) return "Live now";
  const d = new Date(e.start);
  return `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${d.getDate()}, ${clock(e.start)}`;
}

// The layout's collapsible block under the header, with this mod's fights in it.
const CARD = "fight-card", ROW = 19, HEAD = 22, TITLE = 36, SUB = 14;
function toggleCard(e) {
  const node = find(layout(), CARD);
  if (!node) return;
  if (!node.hidden) return run("layout.hide", { id: CARD });
  const rows = (e.sections ?? []).reduce((sum, s) => sum + HEAD + s.fights.length * ROW, 0);
  run("layout.resize", { id: CARD, px: Math.min(380, TITLE + (rows ? rows + SUB : ROW) + 10) });
  run("layout.show", { id: CARD });
}

export default class WorkspaceChrome extends View {
  init(props, cx) {
    this.fetched = 0;
    this.tried = 0;
    this.wasEnabled = ufcEnabled();
    if (props?.footer || checking()) return;
    if (!props?.card && this.wasEnabled) this.refresh(cx);
    // Rolls over to the next card, shows "Live now", keeps a live card's results
    // fresh, and retries a failed fetch.
    cx.timer.every(60e3, cx => {
      if (!ufcEnabled()) return;
      if (!props?.card) {
        const now = Date.now();
        if (now - this.fetched > REFRESH && now - this.tried > RETRY) this.refresh(cx);
        else if (window()?.visible) this.live(cx);
      }
      if (this.shown !== this.label()) cx.notify();
    });
  }

  // The current card's fights, while it's on.
  live(cx) {
    const e = this.next();
    if (!e || over(e) || begins(e) > Date.now()) return;
    cx.spawn(async () => {
      try {
        const card = (await scoreboard()).events?.find(c => c.name === e.name);
        if (!card?.competitions?.length) return;
        const before = shared("ufc.events") ?? [];
        const after = before.map(x => x.name === e.name && x.start === e.start ? { ...x, ...details(card) } : x);
        if (JSON.stringify(before) !== JSON.stringify(after)) setShared("ufc.events", after);
      } catch (error) {
        console.log(String(error));
      }
    });
  }

  next() {
    return (shared("ufc.events") ?? []).find(e => e.end > Date.now());
  }

  label() {
    const e = this.next();
    return e ? `${e.name} ${when(e)}` : "";
  }

  refresh(cx) {
    this.tried = Date.now();
    cx.spawn(async cx => {
      try {
        const year = new Date().getFullYear();
        let events = await schedule(year);
        if (!events.some(e => e.end > Date.now())) events = await schedule(year + 1);
        this.fetched = Date.now();
        // Shared with the fight card, and there after a restart without network.
        setShared("ufc.events", events.filter(e => e.end > Date.now()).slice(0, 4));
      } catch (error) {
        console.log(String(error));
      }
    });
  }

  toggleBrand(cx) {
    const enabled = ufcEnabled();
    if (typeof layoutOptions().ufc_mode === "boolean") {
      if (this.savingBrand) return;
      this.savingBrand = true;
      const name = shared("layout");
      cx.spawn(async () => {
        try {
          await this.saveBrand(name, !enabled);
        } catch (error) {
          notify({ title: "Could not change UFC mode", body: String(error?.message ?? error), level: "error" });
        } finally {
          this.savingBrand = false;
        }
      });
      return;
    }
    const card = find(layout(), CARD);
    setShared("ufc.enabled", !enabled);
    if (enabled) {
      setShared("ufc.card-was-open", Boolean(card && !card.hidden));
      if (card && !card.hidden) run("layout.hide", { id: CARD });
    } else {
      if (card?.hidden && !narrow() && shared("ufc.card-was-open") && this.next()) {
        toggleCard(this.next());
      }
    }
  }

  async saveBrand(name, enabled) {
    const path = `${appHome()}/settings.json`;
    const object = (value) => value && typeof value === "object" && !Array.isArray(value);
    for (let attempt = 0; ; attempt++) {
      const raw = await readTextFile(path);
      const settings = JSON.parse(raw ?? "{}");
      if (!object(settings) || (settings.layouts !== undefined && !object(settings.layouts))) {
        throw new Error("Invalid layout settings");
      }
      const previous = settings.layouts?.[name];
      if (previous !== undefined && !object(previous)) throw new Error("Invalid settings for this layout");
      settings.layouts = { ...settings.layouts, [name]: { ...previous, ufc_mode: enabled } };
      try {
        await writeTextFile(path, JSON.stringify(settings, null, 2) + "\n", raw);
        return;
      } catch (error) {
        if (attempt === 2) throw error;
      }
    }
  }

  // Which card and when, right of the logo. The logo already says UFC.
  nextEvent(t) {
    const e = this.next();
    this.shown = this.label();
    if (!e) return div();
    const live = when(e) === "Live now";
    const where = [e.arena, e.city, e.country].filter(Boolean).join(", ");
    return v_flex().id("next-ufc").flex_1().min_w(0).items_end().line_height(1.05).text_size(8.5)
      .cursor_pointer().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => { toggleCard(e); this.live(cx); })
      .tooltip([e.name, when(e), where].filter(Boolean).join(" · "))
      .child(div().max_w_full().truncate().text_color(t.muted).child(e.name.replace(/^UFC Fight Night: /, "")))
      .child(h_flex().max_w_full().gap(3).items_center().text_color(t.dim)
        .when(Boolean(e.city), el => el.child(div().min_w(0).truncate().child(e.city)).child(div().flex_none().child("·")))
        .child(div().flex_none().text_color(live ? "#F5C542" : t.dim).child(when(e))));
  }

  // The whole card, between the header and Spaces.
  fightCard(t) {
    const e = this.next();
    this.shown = this.label();
    const root = v_flex().id("fight-card").size_full().bg(t.chrome)
      // No room for names on the rail.
      .on_size_change(() => { if (narrow()) run("layout.hide", { id: CARD }); });
    if (!ufcEnabled() || !e || narrow()) return root;
    const where = [e.arena, e.city, e.country].filter(Boolean).join(", ");
    const fighter = (f, right, color) => {
      const icon = flag(f?.country);
      return h_flex().flex_1().min_w(0).gap(4).items_center().text_color(color).when(right, el => el.justify_end())
        .when(!right && Boolean(icon), el => el.child(div().flex_none().child(icon)))
        .child(div().min_w(0).truncate().child(f?.short || f?.name || "TBA"))
        .when(right && Boolean(icon), el => el.child(div().flex_none().child(icon)));
    };
    // One fight shows its details at a time, the main event's by default, so the list keeps its height.
    const detailed = this.hovered ?? "fight-0-0";
    const fight = (f, id, main) => {
      const [a, b] = f.fighters, live = f.state === "in", decided = f.fighters.some(x => x.winner);
      const color = x => decided ? (x?.winner ? t.foreground : t.dim) : main || live ? t.foreground : t.muted;
      return v_flex().id(id).flex_none().px(6).rounded(4).text_size(10).hover(el => el.bg(t.hover))
        .on_hover((over, cx) => {
          // Entering a fight can come before leaving the last one.
          if (over) this.hovered = id;
          else if (this.hovered === id) this.hovered = null;
          cx.notify();
        })
        .child(h_flex().h(ROW).flex_none().gap(5).items_center()
          .child(fighter(a, false, color(a)))
          .child(div().flex_none().text_size(9).text_color(live ? "#F5C542" : decided ? t.muted : t.dim).child(f.result || "vs"))
          .child(fighter(b, true, color(b))))
        // Records, weight class and distance.
        .when(id === detailed, el => el.child(h_flex().h(SUB).flex_none().gap(5).items_center().text_size(9).text_color(t.dim)
          .child(div().flex_none().child(a?.record ?? ""))
          .child(div().flex_1().min_w(0).truncate().text_center().child([f.weight, f.rounds && `${f.rounds} rounds`].filter(Boolean).join(" · ")))
          .child(div().flex_none().child(b?.record ?? ""))));
    };
    const list = v_flex().id("fights").flex_1().min_h(0).px(8).pb(6).overflow_y_scroll();
    (e.sections ?? []).forEach((s, i) => {
      list.child(h_flex().h(HEAD).flex_none().px(6).items_center().justify_between().text_size(10)
        .child(div().text_color(i ? t.dim : "#F5C542").child(s.name)).child(div().text_color(t.dim).child(clock(s.start))));
      s.fights.forEach((f, j) => list.child(fight(f, `fight-${i}-${j}`, !i && !j)));
    });
    if (!e.sections?.length) list.child(div().px(6).text_size(10).text_color(t.dim).child("No fights announced yet"));
    return root
      .child(v_flex().h(TITLE).flex_none().px(14).justify_center().line_height(1.3)
        .child(h_flex().gap(6).items_center().justify_between()
          .child(div().min_w(0).truncate().text_size(10.5).text_color(t.foreground).child(e.name.split(": ")[0]))
          .child(div().flex_none().text_size(9.5).text_color(t.muted).child(e.tv ?? "")))
        .child(div().truncate().text_size(9.5).text_color(t.dim).child(where)))
      .child(list);
  }

  render(cx) {
    const t = theme();
    if (props()?.card) return this.fightCard(t);
    const collapsed = narrow();
    if (props()?.footer) {
      const row = (id, icon, label, dim, action) => h_flex().id(id).h(28).px(8).gap(9).items_center().rounded(8)
        .when(collapsed, el => el.relative().w(32).px(0).justify_center().tooltip(label))
        .text_color(dim ? t.dim : t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
        .on_click(action).child(svg(`mods/ufc-chrome/${icon}.svg`).size(14))
        .when(!collapsed, el => el.child(label));
      const ready = div().size(6).rounded_full().bg(t.accent);
      return v_flex().size_full().bg(t.chrome).border_t(1).border_color(t.border).px(8).pt(4).pb(8).text_size(13)
        .when(collapsed, el => el.px(0).items_center())
        .child(row("settings", "settings", "Settings", false, () => run("app.settings"))
          .when(Boolean(updates().app.ready), el => el.child(collapsed ? ready.absolute().top(5).right(6) : ready)))
        .child(row("machine", "plus", "Add machine", true, () => run("mod.open", { name: "machine-add" })));
    }
    const ufc = ufcEnabled();
    if (ufc && !this.wasEnabled && !checking() && Date.now() - this.fetched > REFRESH && Date.now() - this.tried > RETRY) {
      this.refresh(cx);
    }
    this.wasEnabled = ufc;
    const trafficLights = window()?.platform === "macos" && !window()?.fullscreen && (layout()?.traffic_lights?.[0] ?? 12) >= 0;
    return h_flex().size_full().bg(t.chrome).gap(4).items_center().text_size(13.5)
      .when(collapsed, el => el.justify_center())
      .when(!collapsed, el => el.pl(14).pr(10).pt(3))
      .when(trafficLights && !collapsed, el => el.pl(76))
      .when(!collapsed || !trafficLights, el => el.child(
        h_flex().id("switch-brand").h(24).flex_none().gap(6).items_center().cursor_pointer()
          .tooltip(ufc ? "Switch to Herdr" : "Switch to UFC")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => this.toggleBrand(cx))
          .when(ufc, button => button.child(svg("mods/ufc-chrome/ufc.svg").w(collapsed ? 32 : 44).h(collapsed ? 17 : 15).text_color("#D20A0A")))
          .when(!ufc, button => button.child(image("frame/welcome/herdr.png").size(18).rounded(4))
            .when(!collapsed, button => button.child(div().font_semibold().text_color(t.foreground).child("Herdr"))))
      ))
      .when(ufc && !collapsed, el => el.child(this.nextEvent(t)));
  }
}
