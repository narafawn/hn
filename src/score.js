// Candidate scoring for the selection of stories to write about.
import { config } from './config.js';

/** Score of a candidate: real points, early momentum (comments / points while young), or the weighted prediction. */
export function scoreOf({ points = 0, comments = 0, ageH, predicted = 0 }) {
  const early = ageH <= config.earlyMaxAgeH && (comments >= config.earlyComments || points >= config.earlyPoints);
  return Math.max(
    points,
    early ? config.minScore + comments : 0,
    predicted * config.predictionWeight * Math.max(0, 1 - ageH / 4),
  );
}
