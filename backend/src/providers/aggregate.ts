// Combines every upcoming-games provider into one feed.
// Big leagues (The Odds API) come first, then API-Football fills the rest.
// The same match from two providers is kept once (the first provider wins).

import { getOddsProvider } from ".";
import { getUpcomingAndResults } from "./apifootball";
import { fdUpcoming } from "./footballdata";
import type { OddsEvent } from "./types";

const MAX_UPCOMING = 30;
const SAME_KICKOFF_MS = 60 * 60 * 1000;

// "Manchester United FC" / "Man. United" → "manchester united" / "man united"
function normTeam(name: string) {
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\b(fc|afc|cf|sc|ac|club|de|the)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function sameTeam(a: string, b: string) {
  const x = normTeam(a);
  const y = normTeam(b);
  return x === y || (x.length > 3 && y.length > 3 && (x.includes(y) || y.includes(x)));
}

function sameMatch(a: OddsEvent, b: OddsEvent) {
  return (
    Math.abs(new Date(a.startTime).getTime() - new Date(b.startTime).getTime()) <= SAME_KICKOFF_MS &&
    sameTeam(a.homeTeam, b.homeTeam) &&
    sameTeam(a.awayTeam, b.awayTeam)
  );
}

async function safe(load: () => Promise<OddsEvent[]>, source: string) {
  try {
    return await load();
  } catch (err) {
    console.warn(`Upcoming feed: ${source} unavailable:`, (err as Error).message);
    return [];
  }
}

export async function getUpcomingMerged() {
  const now = Date.now();
  const byKickoff = (a: OddsEvent, b: OddsEvent) =>
    new Date(a.startTime).getTime() - new Date(b.startTime).getTime();

  const [bigLeagues, apiFootball] = await Promise.all([
    safe(() => getOddsProvider().fetchEvents(), "the-odds-api"),
    safe(async () => (await getUpcomingAndResults()).data.upcoming, "api-football"),
  ]);

  const merged: OddsEvent[] = [];
  for (const list of [bigLeagues, apiFootball]) {
    for (const evt of [...list].sort(byKickoff)) {
      if (new Date(evt.startTime).getTime() <= now) continue;
      if (!evt.markets.length) continue;
      if (merged.some((m) => sameMatch(m, evt))) continue;
      merged.push(evt);
    }
  }

  return {
    events: merged.slice(0, MAX_UPCOMING),
    sources: { "the-odds-api": bigLeagues.length, "api-football": apiFootball.length },
  };
}

// FEED_MODE=fixtures: real fixtures from football-data.org with Poccabet's own odds. Where The Odds
// API has the same match (its 4 big leagues), its real bookmaker 1X2 prices replace ours; Over/Under
// stays ours (the free plan only buys 1X2). Team names differ between the two ("Leverkusen" vs
// "Bayer Leverkusen", "Man City" vs "Manchester City"), so among the games kicking off at the same
// time, the one sharing the most name words wins, and only if no other game ties with it.
const ALIAS: Record<string, string> = { man: "manchester", utd: "united", spurs: "tottenham", wolves: "wolverhampton", barca: "barcelona", atleti: "atletico" };
const words = (team: string) => new Set(normTeam(team).split(" ").filter((w) => w.length > 2 || ALIAS[w]).map((w) => ALIAS[w] ?? w));
const shared = (a: string, b: string) => { const x = words(a); let n = 0; for (const w of words(b)) if (x.has(w)) n++; return n; };
function marketMatch(f: OddsEvent, market: OddsEvent[]) {
  const at = new Date(f.startTime).getTime();
  const scored = market
    .filter((m) => Math.abs(new Date(m.startTime).getTime() - at) <= 10 * 60_000)
    .map((m) => ({ m, home: shared(m.homeTeam, f.homeTeam), away: shared(m.awayTeam, f.awayTeam) }))
    .filter((x) => x.home + x.away > 0)
    .sort((x, y) => (y.home + y.away) - (x.home + x.away));
  if (!scored.length) return null;
  const [best, next] = scored;
  if (next && next.home + next.away === best.home + best.away) return null; // two candidates: can't tell
  // One side matching is enough only when it's the only game at that time with either team.
  return best.home > 0 && best.away > 0 ? best.m : scored.length === 1 ? best.m : null;
}

export async function getFixturesUpcoming(now = Date.now()) {
  const [fixtures, market] = await Promise.all([
    fdUpcoming(now),
    safe(() => getOddsProvider().fetchEvents(), "the-odds-api"),
  ]);
  let withMarketOdds = 0;
  const events = fixtures.map((f) => {
    const real = marketMatch(f, market)?.markets.find((x) => x.type === "MATCH_WINNER");
    if (!real || real.outcomes.length !== 3 || real.outcomes.some((o) => !(o.odds > 1))) return f;
    withMarketOdds++;
    return { ...f, markets: [{ ...real, outcomes: real.outcomes.map((o, i) => ({ ...o, label: ["Home", "Draw", "Away"][i] })) }, ...f.markets.filter((x) => x.type !== "MATCH_WINNER")] };
  });
  return { events, sources: { "football-data": fixtures.length, "the-odds-api": withMarketOdds } };
}
