// FEED_MODE picks where the games come from, and whether money is real:
// - "simulation" (default): generated games, play money.
// - "fixtures": real matches and results from football-data.org (free tier) with Poccabet's own
//   odds; still play money. No live scores on the free tier, so no in-play betting.
// - "live": real data providers and real money.
const MODE = process.env.FEED_MODE || "simulation";

// Play money / demo: payments only in test mode, demo SMS and email codes, demo welcome bonus.
export const SIMULATE = MODE !== "live";

// Where the games come from.
export const GAMES: "simulation" | "fixtures" | "live" = MODE === "live" ? "live" : MODE === "fixtures" ? "fixtures" : "simulation";
export const SIM_GAMES = GAMES === "simulation";
