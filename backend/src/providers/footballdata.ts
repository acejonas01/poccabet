// football-data.org (free tier): real fixtures, results and league tables for 12 competitions
// (Premier League, Championship, La Liga, Serie A, Bundesliga, Ligue 1, Eredivisie, Primeira Liga,
// Brazil Serie A, Champions League, World Cup, Euros). Used by FEED_MODE=fixtures.
//
// The free tier has no odds and no live scores (in-play scores arrive late), so:
// - odds are Poccabet's own, priced from each team's league table (goals scored / conceded);
// - matches in play are shown with their (delayed) score but take no bets;
// - bets settle on the real full-time results.
//
// Limits: 10 calls a minute. Everything is cached, and every call goes through one queue that
// reads the API's own counters and waits when they run out. About 15 calls an hour in total.

import { cachedFeed } from "../lib/cachedFeed";
import type { MatchResult } from "../betting/results";
import type { FinishedFixture, LiveFixture } from "./apifootball";
import type { OddsEvent, OddsMarket } from "./types";

const BASE = "https://api.football-data.org/v4";
const KEY = process.env.FOOTBALL_DATA_KEY || "";
const SCHEDULE_TTL = 5 * 60_000; // fixtures and results: every 5 minutes
const LIVE_TTL = 60_000; // scores of games in play: every minute (1 call; the free tier's scores still arrive late)
const TABLES_TTL = 12 * 3600_000; // league tables: twice a day
const DAYS_BACK = 2; // recent results (settlement, Results tab)
const DAYS_AHEAD = 7; // upcoming matches (the API allows up to 10 days in one call)

// Competition codes → the names the site uses (the site's league pages, top leagues and flags).
const LEAGUE: Record<string, { name: string; country?: string }> = {
  PL: { name: "Premier League" }, ELC: { name: "Championship" }, PD: { name: "La Liga" }, SA: { name: "Serie A" },
  BL1: { name: "Bundesliga" }, FL1: { name: "Ligue 1" }, DED: { name: "Eredivisie" }, PPL: { name: "Primeira Liga" },
  BSA: { name: "Brasileirão", country: "Brazil" }, CL: { name: "Champions League", country: "Europe" },
  WC: { name: "World Cup", country: "World" }, EC: { name: "European Championship", country: "Europe" },
};
const TABLE_LEAGUES = ["PL", "ELC", "PD", "SA", "BL1", "FL1", "DED", "PPL", "BSA"]; // the ones with a league table

// ---------- the API, one call at a time within its rate limit ----------
let available = 10;
let resetAt = 0;
let queue: Promise<unknown> = Promise.resolve();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function get<T>(path: string): Promise<T> {
  const call = async () => {
    if (!KEY) throw new Error("FOOTBALL_DATA_KEY isn't set");
    if (available <= 1 && Date.now() < resetAt) await sleep(resetAt - Date.now() + 250);
    const res = await fetch(`${BASE}${path}`, { headers: { "X-Auth-Token": KEY } });
    const left = Number(res.headers.get("x-requests-available-minute"));
    const reset = Number(res.headers.get("x-requestcounter-reset"));
    if (Number.isFinite(left)) available = left;
    if (reset > 0) resetAt = Date.now() + reset * 1000;
    if (res.status === 429) { available = 0; throw new Error("football-data.org rate limit reached"); }
    if (!res.ok) throw new Error(`football-data.org answered ${res.status}`);
    return (await res.json()) as T;
  };
  const run = queue.then(call, call);
  queue = run.catch(() => {});
  return run;
}

// ---------- the data we read ----------
interface FdTeam { id: number; name: string; shortName?: string; crest?: string }
interface FdScore { home: number | null; away: number | null }
interface FdMatch {
  id: number;
  utcDate: string;
  status: string; // SCHEDULED, TIMED, IN_PLAY, PAUSED, FINISHED, POSTPONED, SUSPENDED, CANCELLED, AWARDED
  competition: { code: string; name: string; emblem?: string };
  area: { name: string };
  homeTeam: FdTeam;
  awayTeam: FdTeam;
  score: { fullTime: FdScore; halfTime: FdScore; regularTime?: FdScore; duration?: string };
}
interface FdStanding { table: { team: FdTeam; playedGames: number; goalsFor: number; goalsAgainst: number }[]; type: string }

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const schedule = cachedFeed({
  ttl: SCHEDULE_TTL,
  backoff: 2 * 60_000,
  load: () => get<{ matches: FdMatch[] }>(`/matches?dateFrom=${day(-DAYS_BACK)}&dateTo=${day(DAYS_AHEAD)}`).then((r) => r.matches ?? []),
});

// Games in play only, refreshed every minute so goals show up as soon as the free tier has them.
const liveNow = cachedFeed({
  ttl: LIVE_TTL,
  backoff: 60_000,
  load: () => get<{ matches: FdMatch[] }>(`/matches?status=IN_PLAY,PAUSED`).then((r) => r.matches ?? []),
});

// Team strength from the league tables: how many goals a team scores and concedes compared with
// its league's average. Five "average games" are mixed in so early-season tables don't swing wildly.
type Strength = { attack: number; defence: number; avg: number };
const tables = cachedFeed({
  ttl: TABLES_TTL,
  backoff: 10 * 60_000,
  load: async () => {
    const out = new Map<number, Strength>();
    for (const code of TABLE_LEAGUES) {
      const r = await get<{ standings: FdStanding[] }>(`/competitions/${code}/standings`).catch(() => null);
      const rows = r?.standings?.find((s) => s.type === "TOTAL")?.table ?? [];
      const played = rows.reduce((n, t) => n + t.playedGames, 0);
      if (!played) continue;
      const avg = rows.reduce((n, t) => n + t.goalsFor, 0) / played; // goals per team per game
      const prior = 5;
      for (const t of rows) {
        out.set(t.team.id, {
          attack: (t.goalsFor + avg * prior) / (t.playedGames + prior) / avg,
          defence: (t.goalsAgainst + avg * prior) / (t.playedGames + prior) / avg,
          avg,
        });
      }
    }
    return out;
  },
});

// ---------- Poccabet's own odds (same model and margin as the simulation) ----------
const MARGIN = 0.06;
const MAX_ODDS = 51;
const toOdds = (p: number) => (p <= 0.001 ? MAX_ODDS : Math.min(MAX_ODDS, Math.max(1.01, Math.round((1 / (p * (1 + MARGIN))) * 100) / 100)));
function poissonPmf(lambda: number, k: number) {
  let f = 1;
  for (let i = 2; i <= k; i++) f *= i;
  return (Math.exp(-lambda) * lambda ** k) / f;
}

function marketsFor(m: FdMatch, strengths: Map<number, Strength>): OddsMarket[] {
  const h = strengths.get(m.homeTeam.id);
  const a = strengths.get(m.awayTeam.id);
  const avg = h?.avg ?? a?.avg ?? 1.35;
  const neutral = m.competition.code === "WC" || m.competition.code === "EC";
  const homeEdge = neutral ? 1 : 1.08;
  // Square roots soften the table: a third of a season says less than it seems, and prices near
  // what bookmakers offer stop extreme cases (a leaky defence against a hot attack) running away.
  const f = (x: number | undefined) => Math.sqrt(x ?? 1);
  const clamp = (x: number) => Math.min(3, Math.max(0.35, x));
  const lh = clamp(avg * f(h?.attack) * f(a?.defence) * homeEdge);
  const la = clamp(avg * f(a?.attack) * f(h?.defence) / homeEdge);
  let pH = 0, pD = 0, pA = 0, pOver = 0;
  for (let x = 0; x <= 10; x++) {
    for (let y = 0; y <= 10; y++) {
      const p = poissonPmf(lh, x) * poissonPmf(la, y);
      if (x > y) pH += p; else if (x === y) pD += p; else pA += p;
      if (x + y >= 3) pOver += p;
    }
  }
  return [
    { type: "MATCH_WINNER", name: "Match Winner", outcomes: [{ label: "Home", odds: toOdds(pH) }, { label: "Draw", odds: toOdds(pD) }, { label: "Away", odds: toOdds(pA) }] },
    { type: "OVER_UNDER", name: "Over/Under", outcomes: [{ label: "Over 2.5", odds: toOdds(pOver) }, { label: "Under 2.5", odds: toOdds(1 - pOver) }] },
  ];
}

// ---------- shapes the site already understands ----------
const fdId = (m: FdMatch) => `fd-${m.id}`;
// football-data.org's short names include local nicknames ("Barça", "Atleti", "HSV") that most
// players wouldn't search for: these get the names people know. Everything else is used as sent.
const FAMILIAR: Record<string, string> = {
  // England
  "Brighton Hove": "Brighton", Nottingham: "Nottingham Forest", Wolverhampton: "Wolves", "Preston NE": "Preston",
  // Spain
  "Barça": "Barcelona", Atleti: "Atlético Madrid", Athletic: "Athletic Bilbao", Celta: "Celta Vigo", "Sevilla FC": "Sevilla",
  Deportivo: "Deportivo La Coruña", Santander: "Racing Santander",
  // Italy
  Milan: "AC Milan", "Venezia FC": "Venezia", "Como 1907": "Como",
  // Germany
  "1. FC Köln": "FC Köln", Leverkusen: "Bayer Leverkusen", Bayern: "Bayern Munich", HSV: "Hamburg", Bremen: "Werder Bremen",
  "M'gladbach": "Gladbach", Frankfurt: "Eintracht Frankfurt", "SC Paderborn": "Paderborn",
  // France
  "Olympique Lyon": "Lyon", "Stade Rennais": "Rennes", "RC Lens": "Lens", "Angers SCO": "Angers",
  // Netherlands
  "Go Ahead": "Go Ahead Eagles", Sittard: "Fortuna Sittard", Zwolle: "PEC Zwolle", Sparta: "Sparta Rotterdam", NEC: "NEC Nijmegen", AZ: "AZ Alkmaar",
  // Portugal
  "SL Benfica": "Benfica", "Acad. Viseu": "Académico Viseu", "CD Nacional": "Nacional", "Vitória SC": "Vitória Guimarães",
  "Estoril Praia": "Estoril", Amadora: "Estrela Amadora",
  // Brazil
  Mineiro: "Atlético Mineiro", Paranaense: "Athletico Paranaense",
  // Champions League visitors
  Shaktar: "Shakhtar Donetsk", "PAE AEK": "AEK Athens", "Sl. Bratislava": "Slovan Bratislava", LASK: "LASK Linz",
  "Slavia Praha": "Slavia Prague", "Fenerbahçe": "Fenerbahce",
};
const team = (t: FdTeam) => { const n = t.shortName || t.name; return FAMILIAR[n] ?? n; };
const league = (m: FdMatch) => LEAGUE[m.competition.code]?.name ?? m.competition.name;
const country = (m: FdMatch) => LEAGUE[m.competition.code]?.country ?? m.area.name;
const LIVE = new Set(["IN_PLAY", "PAUSED", "EXTRA_TIME", "PENALTY_SHOOTOUT"]);
const UPCOMING = new Set(["SCHEDULED", "TIMED"]);

// The free tier sends no match minute: estimate it from the kickoff time (45' + 15' half-time).
function minuteOf(m: FdMatch, now: number) {
  const mins = Math.floor((now - Date.parse(m.utcDate)) / 60_000);
  return Math.max(1, Math.min(90, mins <= 45 ? mins : mins - 15));
}

// The tables take ~10 calls (a minute or more under the rate limit) to load the first time, so
// they load in the background and pages never wait more than a few seconds for them.
let lastTables = new Map<number, Strength>();
const loadTables = () => tables().then((t) => (lastTables = t.data)).catch(() => lastTables);
export const warmFootballData = () => { schedule().catch(() => {}); loadTables(); };

export async function fdUpcoming(now = Date.now()): Promise<OddsEvent[]> {
  const [{ data: matches }, strengths] = await Promise.all([
    schedule(),
    Promise.race([loadTables(), sleep(3000).then(() => lastTables)]), // not loaded yet: everyone average
  ]);
  return matches
    .filter((m) => UPCOMING.has(m.status) && Date.parse(m.utcDate) > now)
    .sort((x, y) => Date.parse(x.utcDate) - Date.parse(y.utcDate))
    .map((m) => ({
      externalId: fdId(m),
      sport: "soccer",
      league: league(m),
      country: country(m),
      homeTeam: team(m.homeTeam),
      awayTeam: team(m.awayTeam),
      homeLogo: m.homeTeam.crest,
      awayLogo: m.awayTeam.crest,
      startTime: new Date(m.utcDate),
      markets: marketsFor(m, strengths),
    }));
}

// Matches in play, with their (delayed) score. No markets: in-play betting needs live data.
export async function fdLive(now = Date.now()): Promise<{ data: LiveFixture[]; fetchedAt: number; stale: boolean }> {
  const { data: matches, fetchedAt, stale } = await liveNow();
  const data = matches.filter((m) => LIVE.has(m.status)).map((m) => ({
    externalId: fdId(m),
    league: league(m),
    country: country(m),
    leagueLogo: m.competition.emblem ?? "",
    homeTeam: team(m.homeTeam),
    awayTeam: team(m.awayTeam),
    homeLogo: m.homeTeam.crest ?? "",
    awayLogo: m.awayTeam.crest ?? "",
    homeGoals: m.score.fullTime.home ?? 0,
    awayGoals: m.score.fullTime.away ?? 0,
    status: m.status === "PAUSED" ? "HT" : "LIVE",
    minute: m.status === "PAUSED" ? 45 : minuteOf(m, now),
    startTime: new Date(m.utcDate),
    markets: [],
  }));
  return { data, fetchedAt, stale };
}

// Finished matches from the last couple of days, newest first (the Results tab).
export async function fdResults(): Promise<{ data: FinishedFixture[]; fetchedAt: number; stale: boolean }> {
  const { data: matches, fetchedAt, stale } = await schedule();
  const data = matches
    .filter((m) => m.status === "FINISHED" || m.status === "AWARDED")
    .sort((x, y) => Date.parse(y.utcDate) - Date.parse(x.utcDate))
    .map((m) => ({
      externalId: fdId(m),
      league: league(m),
      homeTeam: team(m.homeTeam),
      awayTeam: team(m.awayTeam),
      startTime: new Date(m.utcDate),
      status: "FT",
      homeGoals: m.score.fullTime.home,
      awayGoals: m.score.fullTime.away,
    }));
  return { data, fetchedAt, stale };
}

// ---------- settling bets ----------
// Markets are for 90 minutes (+ stoppage time): cup games that went to extra time settle on the
// regular-time score. Cancelled games are void; postponed ones are void if not played in 2 days.
function resultOf(m: FdMatch, now: number): MatchResult {
  if (m.status === "FINISHED" || m.status === "AWARDED") {
    const ft = m.score.regularTime ?? m.score.fullTime;
    if (ft.home === null || ft.away === null) return { status: "UNKNOWN" };
    return { status: "FINISHED", home: ft.home, away: ft.away, htHome: m.score.halfTime.home, htAway: m.score.halfTime.away };
  }
  if (m.status === "CANCELLED") return { status: "VOID" };
  if ((m.status === "POSTPONED" || m.status === "SUSPENDED") && now - Date.parse(m.utcDate) > 48 * 3600_000) return { status: "VOID" };
  return { status: "NOT_FINISHED" };
}

const single = new Map<string, { at: number; match: FdMatch | null }>();
export async function fdMatchResults(matches: { matchId: string; kickoff: Date }[], now = Date.now()): Promise<Map<string, MatchResult>> {
  const out = new Map<string, MatchResult>();
  const { data } = await schedule();
  const byId = new Map(data.map((m) => [fdId(m), m]));
  let lookups = 0;
  for (const { matchId } of matches) {
    let m = byId.get(matchId);
    // Older than the schedule window: look the match up on its own (a few per run, cached).
    if (!m && lookups < 3) {
      const hit = single.get(matchId);
      if (hit && now - hit.at < SCHEDULE_TTL) m = hit.match ?? undefined;
      else {
        lookups++;
        const found = await get<FdMatch>(`/matches/${matchId.slice(3)}`).catch(() => null);
        single.set(matchId, { at: now, match: found });
        m = found ?? undefined;
      }
    }
    out.set(matchId, m ? resultOf(m, now) : { status: "UNKNOWN" });
  }
  return out;
}
