// The numbers of the people once a day (human-model.md §10), and trips inside the town (time.md §8).
import { toGameTime } from '@ai-nation/core';
import {
  addPractice,
  addWork,
  bodyYears,
  closeBodyDay,
  createBody,
  createPersona,
  drawBase,
  drawCreatedAge,
  eat,
  mortalityCause,
  needsOf,
  newPromiseRecord,
  newSkill,
  nextMood,
  recordExperience,
  settlePromises,
  updateBook,
  yearlyChange,
  type BodyDay,
  type Contact,
  type DeathCause,
  type DeathRisk,
  type ExperienceKind,
  type HumanRules,
  type LifeEvent,
  type MoodEventKind,
  type NeedFacts,
  type PromiseResult,
  type WorkKind,
} from '@ai-nation/rules';
import { Type } from '@sinclair/typebox';
import { accept, defineCommand, refuse, type Ctx, type Flow, type ReadCtx } from '../kernel/module.ts';
import { partOfPerson } from '../kernel/person-parts.ts';
import type { Human, Person } from '../kernel/slices/people.ts';
import { arrive, depart, die, drawNumbers, passDay, planTrip, type HumanChange } from '../state/people.ts';
import { updateSocial, type SocialUpdate } from '../state/social.ts';

/** `day` is the day that has ended. */
type Reader<T> = (ctx: ReadCtx, person_id: string, day: number) => T;

/**
 * What the owners of other slices know about the day of a person. Each reader looks at the state
 * only. Without a reader nothing is calculated from it: the numbers stay as they are.
 */
export interface DayFacts {
  /** `used_slots`: only those that went into a product or a step of the work (human-model.md §4). */
  readonly work?: Reader<readonly { kind: WorkKind; minutes: number; used_slots: number }[]>;
  /** Everything for the mood except hunger, which is known here. */
  readonly moods?: Reader<readonly MoodEventKind[]>;
  /** Over the last 30 days, this one included. */
  readonly needs?: Reader<NeedFacts>;
  /** New or changed ones; each takes the place of the one of the same kind. */
  readonly life?: Reader<readonly LifeEvent[]>;
  readonly experience?: Reader<readonly ExperienceKind[]>;
  readonly contacts?: Reader<readonly Contact[]>;
  /** Promises of this person that were settled that day, each contract once in its life. `base`: a day of living. */
  readonly promises?: Reader<{ base: bigint; results: readonly (PromiseResult & { other: string })[] }>;
  readonly risk?: Reader<DeathRisk>;
}

/** What a switch cannot do without. */
function checkSwitches(h: HumanRules, facts: DayFacts): void {
  const need = (on: boolean, given: boolean, what: string): void => {
    if (on && !given) throw new Error(`human rules: ${what}`);
  };
  need(h.skills.enabled, facts.work !== undefined, 'skills.enabled needs the work of the day');
  need(h.body.enabled, facts.work !== undefined, 'body.enabled needs the work of the day');
  need(h.mortality.enabled, h.body.enabled, 'mortality.enabled needs body.enabled');
  need(h.mortality.enabled, facts.risk !== undefined, 'mortality.enabled needs the risks of the day');
}

function firstNumbers(ctx: ReadCtx, id: string, today: number, h: HumanRules): Human {
  const age = drawCreatedAge(ctx.rng('person.age', id), h);
  return {
    age_at_creation: age,
    created_day: today,
    years: 0,
    persona: createPersona(ctx.rng('person.traits', id), age, {}, h),
    base: drawBase(ctx.rng('person.mood_base', id), h),
    mood: 0,
    life: [],
    ...(h.skills.enabled ? { skills: {} } : {}),
    ...(h.body.enabled ? { body: createBody(age, today, h) } : {}),
  };
}

const ateOn = (p: Person, day: number): boolean => p.last_ate_day === day;

export function persons(facts: DayFacts = {}): Flow {
  function practise(ctx: ReadCtx, p: Person, old: Human, day: number): Human['skills'] {
    const h = ctx.rules.human;
    if (!h.skills.enabled) return undefined;
    let skills: NonNullable<Human['skills']> | undefined;
    const used = new Map<WorkKind, number>();
    for (const w of facts.work?.(ctx, p.id, day) ?? []) used.set(w.kind, (used.get(w.kind) ?? 0) + w.used_slots);
    for (const [kind, slots] of used) {
      if (slots === 0) continue;
      skills ??= { ...old.skills };
      skills[kind] = addPractice(skills[kind] ?? newSkill(day), day, slots, h);
    }
    return skills;
  }

  /** The body at the end of the day. Its food is the bread of `person.ate`. */
  function closeBody(ctx: ReadCtx, p: Person, old: Human, day: number): BodyDay | null {
    const h = ctx.rules.human;
    if (!h.body.enabled) return null;
    let body = old.body ?? createBody(old.age_at_creation, old.created_day, h);
    for (const w of facts.work?.(ctx, p.id, day) ?? []) body = addWork(body, w.minutes, w.kind, h);
    if (ateOn(p, day)) body = eat(body, ctx.rules.economy.living.bread_per_day, 0, day, h).body;
    return closeBodyDay(body, day, h);
  }

  /** Changes of the persona once for every year of the body. */
  function grow(ctx: ReadCtx, p: Person, old: Human, day: number, today: number): HumanChange {
    const h = ctx.rules.human;
    let persona = old.persona;
    for (const kind of facts.experience?.(ctx, p.id, day) ?? []) persona = recordExperience(persona, kind);
    const years = bodyYears(old.created_day, today, h);
    for (let y = old.years + 1; y <= years; y++) persona = yearlyChange(persona, ctx.rng('person.trait_drift', p.id, `${y}`), h);
    const { moving, experience, seen, pending } = persona;
    return {
      ...(persona !== old.persona ? { persona: { moving, experience, seen, pending } } : {}),
      ...(years !== old.years ? { years } : {}),
    };
  }

  function change(ctx: ReadCtx, p: Person, old: Human, day: number, closed: BodyDay | null): HumanChange {
    const h = ctx.rules.human;
    const out: HumanChange = {};
    const skills = practise(ctx, p, old, day);
    if (skills) out.skills = skills;

    const felt = [...(facts.moods?.(ctx, p.id, day) ?? []), ...(ateOn(p, day) ? [] : (['hungry'] as const))];
    const mood = nextMood(old.mood, felt, h);
    if (mood !== old.mood) out.mood = mood;

    const counted = facts.needs?.(ctx, p.id, day);
    if (counted) {
      const n = needsOf(counted, h);
      const o = old.needs;
      if (!o || o.autonomy !== n.autonomy || o.competence !== n.competence || o.relatedness !== n.relatedness) out.needs = n;
    }

    const life = facts.life?.(ctx, p.id, day) ?? [];
    if (life.length > 0) out.life = [...new Map([...old.life, ...life].map((e) => [e.kind, e])).values()];

    if (closed) out.body = closed.body;
    return { ...out, ...grow(ctx, p, old, day, day + 1) };
  }

  function meet(ctx: ReadCtx, p: Person, day: number): SocialUpdate {
    const h = ctx.rules.human;
    const own = ctx.state.social[p.id];
    const out: SocialUpdate = { person_id: p.id };
    const contacts = facts.contacts?.(ctx, p.id, day) ?? [];
    if (contacts.length > 0) out.relations = updateBook(own?.relations ?? { friends: [], family: [] }, contacts, day, h);

    const settled = facts.promises?.(ctx, p.id, day);
    const by = new Map<string, PromiseResult[]>();
    for (const { other, ...result } of settled?.results ?? []) by.set(other, [...(by.get(other) ?? []), result]);
    const promises = [...by].flatMap(([other, results]) => {
      const old = own?.promises[other];
      const start = old ?? newPromiseRecord(day);
      const next = settlePromises(start, results, settled?.base ?? 0n, day, h);
      return next === start ? [] : [[other, next] as const];
    });
    if (promises.length > 0) out.promises = promises;
    return out;
  }

  function deathOf(ctx: ReadCtx, p: Person, day: number, closed: BodyDay | null): DeathCause | null {
    const h = ctx.rules.human;
    // The switch itself is looked at by the rules.
    const risk = facts.risk?.(ctx, p.id, day);
    if (!risk || !closed) return null;
    const rng = (purpose: string) => ctx.rng(purpose, p.id, `${day}`);
    const draws = {
      accident: rng('person.accident'),
      starvation: rng('person.starvation'),
      sickness: rng('person.sickness'),
      natural: rng('person.mortality'),
    };
    return mortalityCause(closed, risk, draws, h);
  }

  return {
    name: 'persons',
    checkRules: (rules) => checkSwitches(rules.human, facts),
    occurrences: {
      'day.person': (ctx, occ) => {
        const h = ctx.rules.human;
        const today = toGameTime(ctx.now).day;
        const day = today - 1;
        const drawn: [string, Human][] = [];
        const changes: [string, HumanChange][] = [];
        const met: SocialUpdate[] = [];
        const deaths: [string, DeathCause][] = [];
        for (const id of ctx.derived.people.ids) {
          if (partOfPerson(id) !== occ.key.no) continue;
          const p = ctx.state.people.persons[id] as Person;
          if (!p.human) {
            // Nothing to look back on: the days of the person begin now.
            drawn.push([id, firstNumbers(ctx, id, today, h)]);
            continue;
          }
          const closed = closeBody(ctx, p, p.human, day);
          const c = change(ctx, p, p.human, day, closed);
          if (Object.keys(c).length > 0) changes.push([id, c]);
          met.push(meet(ctx, p, day));
          const cause = deathOf(ctx, p, day, closed);
          if (cause) deaths.push([id, cause]);
        }
        drawNumbers(ctx, drawn);
        passDay(ctx, day, changes);
        updateSocial(ctx, day, met);
        for (const [id, cause] of deaths) die(ctx, id, cause);
      },
    },
    commands: {},
  };
}

/** `isPlace`: the list of the places in the town, which is not decided yet. */
export function travel(isPlace: (ctx: ReadCtx, place: string) => boolean): Flow {
  const traveller = (ctx: Ctx | ReadCtx, id: string | null): Person => {
    const p = ctx.state.people.persons[id ?? ''];
    if (!p) throw new Error(`no person ${id}`);
    return p;
  };
  return {
    name: 'travel',
    occurrences: {
      'travel.start': (ctx, occ) =>
        depart(ctx, traveller(ctx, occ.ref).id, occ.key.no, ctx.now + ctx.rules.time.daily.town_travel_minutes),
      'travel.end': (ctx, occ) => arrive(ctx, traveller(ctx, occ.ref).id, occ.key.no),
    },
    commands: {
      'person.travel': defineCommand(Type.Object({ to: Type.String({ minLength: 1, maxLength: 64 }) }, { additionalProperties: false }), {
        budget: 'action',
        check: (ctx, cmd) => {
          const p = traveller(ctx, cmd.person_id);
          const { to } = cmd.payload;
          if (!isPlace(ctx, to)) return refuse('NOT_FOUND', 'there is no such place in the town');
          if (p.trip) return refuse('INVALID_STATE', 'you have a trip already');
          return p.place === to ? refuse('INVALID_STATE', 'you are there already') : accept({ id: p.id, to });
        },
        // Leaves a minute later: departures come before the commands of a minute (time.md §3).
        run: (ctx, { id, to }) => planTrip(ctx, id, to, ctx.now + 1),
      }),
    },
  };
}
