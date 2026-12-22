// Scripted players without a language model, and runs of a town with them (docs/spec/engine.md §8 E4).
export { firstTown, SHARD } from './town.ts';
export { Play, type Agent, type Command, type PlayOptions } from './play.ts';
export { look, type Business, type Election, type View } from './view.ts';
export { player, players, SOCIETIES, type Society } from './agents.ts';
export { GOODS, type Good } from './books.ts';
export { assetsOf, Diary, springNeed, type DayRow, type PersonRow } from './measure.ts';
export { passLine, summarize, type Summary, type Verdict } from './report.ts';
