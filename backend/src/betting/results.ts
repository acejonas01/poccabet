// Where final scores come from, for settling bets. Like feed.ts, this is the one place that talks
// to the providers. Each bet's match id says which source it came from ("sim-", "fd-", "af-"),
// so bets placed before a FEED_MODE switch still settle from their own source.
import { getUpcomingAndResults } from "../providers/apifootball";
import { fdMatchResults } from "../providers/footballdata";
import { simResult } from "../providers/simulation";

export type MatchResult =
  | { status: "FINISHED"; home: number; away: number; htHome: number | null; htAway: number | null }
  | { status: "VOID" } // cancelled / abandoned / postponed for good: selections are void
  | { status: "NOT_FINISHED" }
  | { status: "UNKNOWN" }; // the source can't find it (yet)

export async function getResults(matches: { matchId: string; kickoff: Date }[], now = Date.now()): Promise<Map<string, MatchResult>> {
  const out = new Map<string, MatchResult>();
  const sim = matches.filter((m) => m.matchId.startsWith("sim-"));
  const fd = matches.filter((m) => m.matchId.startsWith("fd-"));
  const other = matches.filter((m) => !m.matchId.startsWith("sim-") && !m.matchId.startsWith("fd-"));
  for (const m of sim) out.set(m.matchId, simResult(m.matchId, m.kickoff, now));
  if (fd.length) {
    const r = await fdMatchResults(fd, now).catch(() => null);
    for (const m of fd) out.set(m.matchId, r?.get(m.matchId) ?? { status: "UNKNOWN" });
  }
  if (!other.length) return out;
  // API-Football: today's finished games (full-time score only, no half-time).
  const finished = await getUpcomingAndResults().then((r) => r.data.finished).catch(() => []);
  const byId = new Map(finished.map((f) => [f.externalId, f]));
  for (const m of other) {
    const f = byId.get(m.matchId);
    out.set(m.matchId, f && f.homeGoals !== null && f.awayGoals !== null
      ? { status: "FINISHED", home: f.homeGoals, away: f.awayGoals, htHome: null, htAway: null }
      : { status: "UNKNOWN" });
  }
  return out;
}
