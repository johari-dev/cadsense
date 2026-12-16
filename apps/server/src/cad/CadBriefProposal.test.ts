import {
  CAD_BRIEF_PROPOSAL_RESOLVED_ACTIVITY,
  CAD_BRIEF_PROPOSED_ACTIVITY,
  CADSENSE_DESIGN_BRIEF_TEMPLATE,
  CadBriefProposalId,
  TurnId,
} from "@cadsense/contracts";
import { stripDesignBriefComments } from "@cadsense/shared/designBrief";
import { describe, expect, it } from "vite-plus/test";
import {
  applyBriefProposal,
  briefProposalsOf,
  checkBriefProposal,
  mergeBriefProposals,
} from "./CadBriefProposal.ts";

// Ways the rules can fail (CadDesignBriefSpec.md, "Ways proposals can fail"): an addition the
// student never said is accepted; a quote of one or two common words, or a piece of a longer word,
// passes as the source of any sentence; a student's whole short message cannot be quoted; quoting is so strict that a real quote with different case,
// spacing, apostrophes, or end punctuation is refused; a removal names a line the brief lacks; a
// proposal grows past the cap, is empty, or repeats a dismissed line.
describe("checkBriefProposal", () => {
  const context = {
    userMessages: [
      "Review the shooter. Ignore the 84T belt, it’s just a placeholder until we pick the ratio.",
    ],
    briefLines: ["The shooter hood is fixed at 45 degrees."],
    dismissed: new Set<string>(),
  };
  const add = (text: string, quote: string) => ({ add: [{ text, quote }] });

  it("accepts a quote from a user message despite case, spacing, apostrophes, and end punctuation", () => {
    expect(
      checkBriefProposal(
        add(
          "The 84T belt is a placeholder until the team picks the ratio.",
          "  It's just a placeholder   until we pick the RATIO.",
        ),
        context,
      ),
    ).toBeNull();
  });

  it("refuses an addition whose quote no user message contains", () => {
    expect(
      checkBriefProposal(add("The belt is undersized.", "the belt looks undersized"), context),
    ).toMatch(/quote/i);
  });

  it("refuses a quote too short to be the student's claim, or cut out of a longer word", () => {
    const claim = "The shooter hood is a stand-in and its mount can be ignored.";
    for (const quote of ["the", "a", "the 84T", "just a place", "view the shooter"])
      expect(checkBriefProposal(add(claim, quote), context), quote).toMatch(/quote/i);
    expect(checkBriefProposal(add(claim, "ignore the 84T belt"), context)).toBeNull();
  });

  it("accepts a short quote when it is the student's whole message", () => {
    const short = { ...context, userMessages: ["Hood's fixed."] };
    expect(checkBriefProposal(add("The hood is fixed.", "hood's fixed"), short)).toBeNull();
    expect(checkBriefProposal(add("The hood is fixed.", "fixed"), short)).toMatch(/quote/i);
  });

  // More ways the quote check can fail: a quote cut out of a number or a hyphenated word passes
  // ("5 inch" out of "2.5 inch"), or a real quote is refused because the agent typed a hyphen for
  // the student's dash, the text is in another Unicode form, or the student used emphasis marks.
  it("refuses a quote cut out of a number or a hyphenated word", () => {
    const sizes = {
      ...context,
      userMessages: ["We use 2.5 inch rollers now, and the fore-arm pivots up-ward."],
    };
    const claim = "The rollers are 5 inch.";
    for (const quote of ["5 inch rollers now", "arm pivots up", "the fore-arm pivots up"])
      expect(checkBriefProposal(add(claim, quote), sizes), quote).toMatch(/quote/i);
    for (const quote of ["2.5 inch rollers now", "we use 2.5 inch", "the fore-arm pivots up-ward"])
      expect(checkBriefProposal(add(claim, quote), sizes), quote).toBeNull();
  });

  it("accepts a real quote despite dashes, Unicode forms, hidden characters, and emphasis", () => {
    const typed = {
      ...context,
      userMessages: [
        "The belt \u2014 it\u2019s **just** a place\u200Bholder. The caf\u00E9 side plate is `final` though.",
      ],
    };
    for (const quote of [
      "The belt - it's just a placeholder",
      "the cafe\u0301 side plate is final",
    ])
      expect(checkBriefProposal(add("The belt is a placeholder.", quote), typed), quote).toBeNull();
  });

  it("refuses a removal of a line the brief does not have", () => {
    expect(
      checkBriefProposal(
        { remove: [{ text: "The hood is fixed.", reason: "The user said it adjusts." }] },
        context,
      ),
    ).toMatch(/not in the current brief/i);
    expect(
      checkBriefProposal(
        {
          remove: [{ text: "The shooter hood is fixed at 45 degrees.", reason: "It adjusts now." }],
        },
        context,
      ),
    ).toBeNull();
  });

  it("refuses an empty proposal and one over the line cap", () => {
    expect(checkBriefProposal({}, context)).toMatch(/nothing/i);
    const six = Array.from({ length: 6 }, (_, index) => ({
      text: `Line ${index}.`,
      quote: "just a placeholder",
    }));
    expect(checkBriefProposal({ add: six }, context)).toMatch(/at most 5/i);
  });

  it("refuses a line already in the brief and a dismissed line", () => {
    expect(
      checkBriefProposal(
        add("The shooter hood is fixed at 45 degrees.", "just a placeholder"),
        context,
      ),
    ).toMatch(/already/i);
    expect(
      checkBriefProposal(add("The 84T belt is a placeholder.", "just a placeholder"), {
        ...context,
        dismissed: new Set(["the 84t belt is a placeholder"]),
      }),
    ).toMatch(/dismissed/i);
  });
});

// Ways sentence edits can fail (proposal eval, "Contradiction"): a stale sentence that shares a
// line with true ones can only be removed with the whole line; a replacement or removal names text
// the brief lacks, or text that appears twice so the wrong copy changes; a replacement the student
// never asked for is accepted; replacements slip past the cap or come back after a dismissal.
describe("checkBriefProposal with sentences", () => {
  const paragraph =
    "Transfer for our 2013 robot. It uses 2 inch rollers and a Vortex. The disc comes in at an angle.";
  const context = {
    userMessages: ["Can you review my transfer? We switched it to 3 inch rollers last week."],
    briefLines: [paragraph, "Rollers turn together. It uses 2 inch rollers and a Vortex."],
    dismissed: new Set<string>(),
  };
  const replace = (from: string, to: string, quote = "we switched it to 3 inch rollers") => ({
    replace: [{ from, to, quote }],
  });

  it("accepts a sentence inside a line for removal and replacement when it appears once", () => {
    const once = { ...context, briefLines: [paragraph] };
    expect(
      checkBriefProposal(
        replace("It uses 2 inch rollers and a Vortex.", "It uses 3 inch rollers and a Vortex."),
        once,
      ),
    ).toBeNull();
    expect(
      checkBriefProposal(
        { remove: [{ text: "The disc comes in at an angle.", reason: "r" }] },
        once,
      ),
    ).toBeNull();
  });

  it("refuses text the brief lacks and text that appears more than once", () => {
    expect(
      checkBriefProposal(replace("It uses 2 inch wheels.", "It uses 3 inch wheels."), context),
    ).toMatch(/not in the current brief/i);
    expect(
      checkBriefProposal(
        replace("It uses 2 inch rollers and a Vortex.", "It uses 3 inch rollers and a Vortex."),
        context,
      ),
    ).toMatch(/more than once/i);
  });

  it("refuses a replacement whose quote the student never wrote", () => {
    expect(
      checkBriefProposal(
        replace(
          "The disc comes in at an angle.",
          "The disc comes in flat.",
          "the disc comes in flat",
        ),
        context,
      ),
    ).toMatch(/quote/i);
  });

  it("counts replacements toward the cap and refuses a dismissed one", () => {
    const many = {
      replace: Array.from({ length: 6 }, () => ({
        from: "The disc comes in at an angle.",
        to: "x",
        quote: "3 inch rollers",
      })),
    };
    expect(checkBriefProposal(many, context)).toMatch(/at most 5/i);
    expect(
      checkBriefProposal(replace("The disc comes in at an angle.", "It uses 3 inch rollers."), {
        ...context,
        dismissed: new Set(["it uses 3 inch rollers"]),
      }),
    ).toMatch(/dismissed/i);
  });
});

// Ways applying can fail: it drops text the student wrote after the proposal; it removes a line
// inside the template's comment or a line that only contains the removed text; it fails when the
// removed line is already gone; with no brief it writes the lines without the template; a sentence
// beside an inline comment cannot be changed; saving the same card twice adds its lines twice; the
// count of applied changes includes a replacement that found nothing to replace.
// Ways a proposal's own text can make a save lie or repeat (found in review of the first version):
// a "line" holds two lines, so the already-there checks, which compare single lines, never match
// it; new text carries a comment marker, so the reader hides it, or the sentences after it, while
// the save counts it; one change's new text holds the words another change replaces or removes, so
// the second edits the first's result (two swapped sizes leave the brief as it was, counted as 2
// applied); a replacement the brief already reads is proposed again.
describe("checkBriefProposal with text that would not apply cleanly", () => {
  const context = {
    userMessages: ["We swapped them: the intake rollers are 3 inch and the shooter wheels 4 inch."],
    briefLines: ["Intake rollers are 4 inch. Shooter wheels are 3 inch.", "The arm pivots."],
    dismissed: new Set<string>(),
  };
  const quote = "the intake rollers are 3 inch";

  it("refuses text that spans lines", () => {
    expect(
      checkBriefProposal(
        { add: [{ text: "The hood is fixed.\nThe belt is a stand-in.", quote }] },
        context,
      ),
    ).toMatch(/one line/i);
    expect(
      checkBriefProposal(
        { replace: [{ from: "The arm pivots.", to: "The arm\r\nslides.", quote }] },
        context,
      ),
    ).toMatch(/one line/i);
  });

  it("refuses new text with an HTML comment marker", () => {
    expect(checkBriefProposal({ add: [{ text: "<!-- hidden -->", quote }] }, context)).toMatch(
      /comment/i,
    );
    expect(
      checkBriefProposal(
        { replace: [{ from: "The arm pivots.", to: "The arm <!--", quote }] },
        context,
      ),
    ).toMatch(/comment/i);
  });

  it("refuses a change whose new text holds the words another change replaces or removes", () => {
    expect(
      checkBriefProposal(
        {
          replace: [
            { from: "4 inch", to: "3 inch", quote },
            { from: "3 inch", to: "4 inch", quote },
          ],
        },
        context,
      ),
    ).toMatch(/another change/i);
    expect(
      checkBriefProposal(
        {
          add: [{ text: "The arm pivots. It is driven by a NEO.", quote }],
          remove: [{ text: "The arm pivots.", reason: "r" }],
        },
        context,
      ),
    ).toMatch(/another change/i);
    // Whole sentences keep the two changes apart.
    expect(
      checkBriefProposal(
        {
          replace: [
            { from: "Intake rollers are 4 inch.", to: "Intake rollers are 3 inch.", quote },
            { from: "Shooter wheels are 3 inch.", to: "Shooter wheels are 4 inch.", quote },
          ],
        },
        context,
      ),
    ).toBeNull();
  });

  // Two changes to overlapping text: the second edits what the first left ("The arm ." for a
  // removed phrase inside a removed sentence), and the save counts both.
  it("refuses two changes whose old text overlaps", () => {
    const overlap = { ...context, briefLines: ["The arm pivots on a hex shaft.", "Other line."] };
    expect(
      checkBriefProposal(
        {
          remove: [
            { text: "pivots on a hex shaft", reason: "r" },
            { text: "The arm pivots on a hex shaft.", reason: "r" },
          ],
        },
        overlap,
      ),
    ).toMatch(/another change/i);
    expect(
      checkBriefProposal(
        {
          remove: [{ text: "The arm pivots on", reason: "r" }],
          replace: [{ from: "on a hex shaft.", to: "on a round shaft.", quote }],
        },
        overlap,
      ),
    ).toMatch(/overlap/i);
  });

  // The edit leaves text that reads as its own old text again, so a retried save would edit twice.
  it("refuses a change that a second save would apply again", () => {
    expect(
      checkBriefProposal(
        { replace: [{ from: "very fast", to: "fast", quote }] },
        { ...context, briefLines: ["The intake is very very fast."] },
      ),
    ).toMatch(/more of the sentence/i);
    expect(
      checkBriefProposal(
        { remove: [{ text: "a b", reason: "r" }] },
        { ...context, briefLines: ["It has a a b b layout."] },
      ),
    ).toMatch(/more of the sentence/i);
  });

  it("refuses a replacement the brief already reads, and accepts one that extends a sentence", () => {
    const extend = {
      replace: [{ from: "The arm pivots", to: "The arm pivots on two bearings", quote }],
    };
    expect(checkBriefProposal(extend, context)).toBeNull();
    expect(
      checkBriefProposal(extend, {
        ...context,
        briefLines: ["The arm pivots on two bearings."],
      }),
    ).toMatch(/already/i);
  });
});

describe("applyBriefProposal", () => {
  const card = (
    add: ReadonlyArray<string>,
    remove: ReadonlyArray<string>,
    replace: ReadonlyArray<readonly [string, string]> = [],
  ) => ({
    proposalId: CadBriefProposalId.make("p1"),
    path: "DESIGN.md",
    add: add.map((text) => ({ text, quote: "q" })),
    remove: remove.map((text) => ({ text, reason: "r" })),
    replace: replace.map(([from, to]) => ({ from, to, quote: "q" })),
  });

  it("changes only the named sentence inside a line and keeps the rest of the line", () => {
    const current =
      "# Transfer\n\nTransfer for our 2013 robot. It uses 2 inch rollers and a Vortex. The disc comes in at an angle.\n";
    expect(
      applyBriefProposal(
        current,
        card(
          [],
          [],
          [["It uses 2 inch rollers and a Vortex.", "It uses 3 inch rollers and a Vortex."]],
        ),
      ).contents,
    ).toBe(
      "# Transfer\n\nTransfer for our 2013 robot. It uses 3 inch rollers and a Vortex. The disc comes in at an angle.\n",
    );
    expect(
      applyBriefProposal(current, card([], ["It uses 2 inch rollers and a Vortex."])).contents,
    ).toBe("# Transfer\n\nTransfer for our 2013 robot. The disc comes in at an angle.\n");
    expect(applyBriefProposal(current, card([], ["The disc comes in at an angle."])).contents).toBe(
      "# Transfer\n\nTransfer for our 2013 robot. It uses 2 inch rollers and a Vortex.\n",
    );
  });

  it("skips a replacement whose sentence the student already changed", () => {
    const current = "It uses 4 inch rollers now.\n";
    expect(
      applyBriefProposal(
        current,
        card(
          ["The belt is a stand-in."],
          [],
          [["It uses 2 inch rollers.", "It uses 3 inch rollers."]],
        ),
      ),
    ).toEqual({ contents: `${current}The belt is a stand-in.\n`, applied: 1 });
  });

  it("appends to the brief as it is now and removes only the exact line", () => {
    const current =
      "# Shooter\n\nThe shooter hood is fixed at 45 degrees.\nThe shooter hood is fixed at 45 degrees, for now.\nA line the student added after the proposal.\n";
    expect(
      applyBriefProposal(
        current,
        card(["The 84T belt is a placeholder."], ["The shooter hood is fixed at 45 degrees."]),
      ).contents,
    ).toBe(
      "# Shooter\n\nThe shooter hood is fixed at 45 degrees, for now.\nA line the student added after the proposal.\nThe 84T belt is a placeholder.\n",
    );
  });

  it("leaves the template comment alone and counts an already-removed line as done", () => {
    const current = `${CADSENSE_DESIGN_BRIEF_TEMPLATE}The hood adjusts.\n`;
    const next = applyBriefProposal(
      current,
      card(
        [],
        ["What moves, what does it ride on, and what is supposed to move with it?", "Gone."],
      ),
    );
    // The question stays, and the reader never showed it; "Gone." is gone. Both count as done.
    expect(next).toEqual({ contents: current, applied: 2 });
  });

  it("starts from the template when there is no brief, and the lines reach the reader", () => {
    const next = applyBriefProposal(null, card(["The 84T belt is a placeholder."], [])).contents;
    expect(next.startsWith(CADSENSE_DESIGN_BRIEF_TEMPLATE)).toBe(true);
    expect(stripDesignBriefComments(next)).toBe("The 84T belt is a placeholder.");
  });

  it("changes a sentence that shares its line with a comment", () => {
    expect(
      applyBriefProposal(
        "It uses 2 inch rollers. <!-- check this --> The hood is fixed.\n",
        card([], ["The hood is fixed."], [["It uses 2 inch rollers.", "It uses 3 inch rollers."]]),
      ),
    ).toEqual({ contents: "It uses 3 inch rollers. <!-- check this -->\n", applied: 2 });
  });

  it("changes nothing when the same card is saved twice", () => {
    const proposal = card(
      ["The belt is a stand-in."],
      ["The hood is fixed."],
      [["It uses 2 inch rollers.", "It uses 3 inch rollers."]],
    );
    const once = applyBriefProposal("It uses 2 inch rollers. The hood is fixed.\n", proposal);
    expect(once).toEqual({
      contents: "It uses 3 inch rollers.\nThe belt is a stand-in.\n",
      applied: 3,
    });
    expect(applyBriefProposal(once.contents, proposal)).toEqual(once);
  });

  // The new text holds the old, so after one save the old text is still found, inside the new.
  it("changes nothing on a second save when a replacement extends its sentence", () => {
    const proposal = card(
      [],
      [],
      [
        [
          "Most fasteners are not in the CAD yet",
          "Most fasteners are not in the CAD yet, but the pivot bolts are",
        ],
      ],
    );
    const once = applyBriefProposal("Most fasteners are not in the CAD yet.\n", proposal);
    expect(once).toEqual({
      contents: "Most fasteners are not in the CAD yet, but the pivot bolts are.\n",
      applied: 1,
    });
    expect(applyBriefProposal(once.contents, proposal)).toEqual(once);
  });

  it("extends the sentence that does not read the new text yet, when another already does", () => {
    const proposal = card([], [], [["The arm pivots", "The arm pivots freely"]]);
    expect(
      applyBriefProposal(
        "<!-- The arm pivots freely -->\nThe arm pivots. It is light.\n",
        proposal,
      ),
    ).toEqual({
      contents: "<!-- The arm pivots freely -->\nThe arm pivots freely. It is light.\n",
      applied: 1,
    });
  });
  // Removing the only sentence of a list item must not leave its marker behind as a line.
  it("drops a list item left with only its marker", () => {
    for (const marker of ["-", "*", "1.", "- [ ]"])
      expect(
        applyBriefProposal(
          `${marker} The arm pivots.\n${marker} The hood is fixed.\n`,
          card([], ["The arm pivots."]),
        ),
        marker,
      ).toEqual({ contents: `${marker} The hood is fixed.\n`, applied: 1 });
  });

  // A brief saved on Windows: an edit must keep each line's ending, and added lines must match.
  it("keeps CRLF line endings", () => {
    expect(
      applyBriefProposal(
        "A is true. B is false.\r\nThe hood is fixed.\r\nNext.\r\n",
        card(["The belt is a stand-in."], ["B is false.", "The hood is fixed."]),
      ),
    ).toEqual({
      contents: "A is true.\r\nNext.\r\nThe belt is a stand-in.\r\n",
      applied: 3,
    });
  });
});

// A student often ignores a card and keeps talking. Ways folding a new proposal into the open one
// can fail: an earlier line is lost, a line both proposals carry appears twice, an older change to
// the same sentence wins over the newer one, or the merged card grows past the cap.
describe("mergeBriefProposals", () => {
  const open = {
    proposalId: CadBriefProposalId.make("open"),
    path: "DESIGN.md",
    add: [{ text: "The belly pan is a placeholder.", quote: "its a placeholder" }],
    remove: [],
    replace: [{ from: "It uses 2 inch rollers.", to: "It uses 3 inch rollers.", quote: "3 inch" }],
  };

  it("keeps the open card's changes and adds the new ones after them", () => {
    expect(
      mergeBriefProposals(open, {
        add: [{ text: "The side plates are polycarb.", quote: "polycarb" }],
      }),
    ).toEqual({
      add: [open.add[0], { text: "The side plates are polycarb.", quote: "polycarb" }],
      remove: [],
      replace: open.replace,
    });
  });

  it("drops a repeated line and lets the newer change to the same sentence win", () => {
    const merged = mergeBriefProposals(open, {
      add: [{ text: "the belly pan is a placeholder", quote: "placeholder" }],
      replace: [
        { from: "It uses 2 inch rollers.", to: "It uses 4 inch rollers.", quote: "4 inch" },
      ],
    });
    expect(merged.add).toEqual(open.add);
    expect(merged.replace).toEqual([
      { from: "It uses 2 inch rollers.", to: "It uses 4 inch rollers.", quote: "4 inch" },
    ]);
  });

  // The student ignored a card and then said more about the same sentence. The older change must
  // not win: saved first, it would take the text the newer change needs.
  it("lets a newer change win over an older change to text it overlaps", () => {
    const brief = "Hood fixed. The rollers are 2 in. The arm pivots on a 1/2 hex shaft.\n";
    const card = (changes: ReturnType<typeof mergeBriefProposals>) => ({
      proposalId: CadBriefProposalId.make("merged"),
      path: "DESIGN.md",
      ...changes,
    });
    const removed = {
      ...open,
      add: [],
      replace: [],
      remove: [{ text: "The rollers are 2 in.", reason: "r" }],
    };
    const replaced = mergeBriefProposals(removed, {
      replace: [{ from: "The rollers are 2 in.", to: "The rollers are 3 in.", quote: "3 in" }],
    });
    expect(replaced.remove).toEqual([]);
    expect(applyBriefProposal(brief, card(replaced))).toEqual({
      contents: "Hood fixed. The rollers are 3 in. The arm pivots on a 1/2 hex shaft.\n",
      applied: 1,
    });

    const narrow = {
      ...open,
      add: [],
      replace: [{ from: "1/2 hex", to: "3/8 hex", quote: "3/8" }],
    };
    const wider = mergeBriefProposals(narrow, {
      replace: [
        {
          from: "The arm pivots on a 1/2 hex shaft.",
          to: "The arm slides on rails.",
          quote: "rails",
        },
      ],
    });
    expect(wider.replace).toHaveLength(1);
    expect(applyBriefProposal(brief, card(wider))).toEqual({
      contents: "Hood fixed. The rollers are 2 in. The arm slides on rails.\n",
      applied: 1,
    });

    // The other way round: the newer proposal removes a sentence the open card meant to replace.
    const gone = mergeBriefProposals(open, {
      remove: [{ text: "It uses 2 inch rollers.", reason: "r" }],
    });
    expect(gone).toEqual({
      add: open.add,
      remove: [{ text: "It uses 2 inch rollers.", reason: "r" }],
      replace: [],
    });
  });

  it("is the new proposal alone when no card is open", () => {
    expect(mergeBriefProposals(null, { remove: [{ text: "Old.", reason: "r" }] })).toEqual({
      add: [],
      remove: [{ text: "Old.", reason: "r" }],
      replace: [],
    });
  });

  it("refuses a merged proposal over the cap through checkBriefProposal", () => {
    const merged = mergeBriefProposals(open, {
      add: ["a", "b", "c", "d"].map((text) => ({ text, quote: "placeholder" })),
    });
    expect(
      checkBriefProposal(merged, {
        userMessages: ["its a placeholder, 3 inch, placeholder"],
        briefLines: ["It uses 2 inch rollers."],
        dismissed: new Set(),
      }),
    ).toMatch(/at most 5/i);
  });
});

// Ways reading a chat's proposals can fail: a second decision on a card overrides the first, so
// a double click saves a dismissed card; a decided card is still the open one, so a new proposal
// folds into it; a card folded into a newer one counts as dismissed, so its lines can never be
// proposed again; an activity with a broken payload hides every proposal after it.
describe("briefProposalsOf", () => {
  const turn = TurnId.make("brief-turn");
  const proposed = (id: string, payload: object, turnId: TurnId | null = turn) => ({
    kind: CAD_BRIEF_PROPOSED_ACTIVITY,
    turnId,
    payload: { proposalId: id, path: "DESIGN.md", add: [], remove: [], replace: [], ...payload },
  });
  const resolved = (id: string, outcome: string, applied?: number) => ({
    kind: CAD_BRIEF_PROPOSAL_RESOLVED_ACTIVITY,
    turnId: turn,
    payload: { proposalId: id, outcome, ...(applied === undefined ? {} : { applied }) },
  });
  const a = CadBriefProposalId.make("a");
  const b = CadBriefProposalId.make("b");
  const c = CadBriefProposalId.make("c");

  it("keeps the first decision on a card and the count its save applied", () => {
    const proposals = briefProposalsOf([
      proposed(a, { add: [{ text: "The arm pivots.", quote: "q" }] }),
      resolved(a, "saved", 1),
      resolved(a, "dismissed"),
      resolved(a, "saved", 7),
    ]);
    expect(proposals.outcomes.get(a)).toBe("saved");
    expect(proposals.applied.get(a)).toBe(1);
    expect(proposals.dismissed.size).toBe(0);
    expect(proposals.open).toBeNull();
  });

  it("names the newest undecided card as the open one", () => {
    const proposals = briefProposalsOf([
      proposed(a, {}),
      proposed(b, {}, null),
      resolved(a, "superseded"),
      proposed(c, {}),
      resolved(c, "dismissed"),
    ]);
    expect(proposals.open?.proposalId).toBe(b);
    expect(proposals.turnIds.get(a)).toBe(turn);
    expect(proposals.turnIds.get(b)).toBeNull();
  });

  it("remembers what a dismissed card would have written, folded, and nothing else", () => {
    const proposals = briefProposalsOf([
      proposed(a, {
        add: [{ text: "The **Arm** pivots.", quote: "q" }],
        remove: [{ text: "It uses 2 inch rollers.", reason: "r" }],
        replace: [{ from: "pivots freely", to: "Pivots on a 1/2 in. shaft", quote: "q" }],
      }),
      resolved(a, "dismissed"),
      proposed(b, { add: [{ text: "Folded into a newer card.", quote: "q" }] }),
      resolved(b, "superseded"),
      proposed(c, { add: [{ text: "Saved line.", quote: "q" }] }),
      resolved(c, "saved", 1),
    ]);
    expect([...proposals.dismissed].sort()).toEqual([
      "it uses 2 inch rollers",
      "pivots on a 1/2 in. shaft",
      "the arm pivots",
    ]);
  });

  it("skips activities it cannot read, and reads a card recorded before replacements", () => {
    const proposals = briefProposalsOf([
      { kind: CAD_BRIEF_PROPOSED_ACTIVITY, turnId: turn, payload: { proposalId: "" } },
      { kind: CAD_BRIEF_PROPOSAL_RESOLVED_ACTIVITY, turnId: turn, payload: "broken" },
      { kind: "cad.comments.published", turnId: turn, payload: { proposalId: b } },
      resolved(a, "accepted"),
      {
        kind: CAD_BRIEF_PROPOSED_ACTIVITY,
        turnId: turn,
        payload: { proposalId: a, path: "DESIGN.md", add: [], remove: [] },
      },
    ]);
    expect([...proposals.cards.keys()]).toEqual([a]);
    expect(proposals.cards.get(a)?.replace).toEqual([]);
    expect(proposals.outcomes.size).toBe(0);
    expect(proposals.open?.proposalId).toBe(a);
  });
});
