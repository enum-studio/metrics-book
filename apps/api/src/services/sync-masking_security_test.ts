import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { binding } from "../../test/sync-database.js";
import {
  entry,
  MANIFEST,
  syncServiceFixture,
} from "../../test/sync-service.js";
import type { SyncEntry } from "./sync-project.js";
import { syncTagPlan } from "./sync.js";

/**
 * Spec decision 5, reverse ETL: a sync sends a tagged field in the clear only
 * when it declares the tag under `unmask` and Cerbos lets its account unmask
 * it. Every other tagged column goes on the grant with its mask, and the
 * decision is audited on the sync's own row. Real Postgres and real Cerbos.
 */
const tagged = (
  tags: Record<string, string[]>,
  overrides: Partial<SyncEntry> = {},
  unfit: Record<string, string[]> = {},
): SyncEntry =>
  entry({
    fields: entry().fields.map((each) => ({
      ...each,
      policy_tags: tags[each.column] ?? [],
      unfit: unfit[each.column] ?? [],
    })),
    policy_tags: {
      pii: { mask: "sha256", round_step: null },
      salary: { mask: "round", round_step: 1000 },
      secret: { mask: "deny", round_step: null },
      hint: { mask: "last4", round_step: null },
    },
    ...overrides,
  });

describe("sync masking", () => {
  const fixture = syncServiceFixture();
  const { admin } = fixture.database;
  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());
  const grant = async (id: string | null): Promise<unknown[]> =>
    (
      await admin.query<object>("select masks from sync_grant where id=$1", [
        id,
      ])
    ).rows;
  /** What jobs reads back for each refused request, as the jobs role. */
  const refusals = async (): Promise<unknown[]> => {
    const requests = (
      await admin.query<{ id: string }>(
        "select id from sync_authorization_request order by admitted_at",
      )
    ).rows;
    const found: unknown[] = [];
    for (const { id } of requests) {
      const [row] = (
        await fixture.database.consumer.query<{ refusal: unknown }>(
          "select public.sync_refusal($1) as refusal",
          [id],
        )
      ).rows;
      if (row?.refusal) found.push(row.refusal);
    }
    return found;
  };
  const decisions = async (): Promise<unknown[]> =>
    (
      await admin.query<object>(
        `select principal_id,decision,"after" from audit_event
          where action='sync_decision' and request_id=any(select id from sync_authorization_request)
          order by id`,
      )
    ).rows;

  it("masks a tag the sync does not unmask, without asking Cerbos", async () => {
    await fixture.reset();
    // sync_customers holds no pii_reader: an unasked tag still grants, masked.
    const outcome = await fixture.decide(
      fixture.service([tagged({ email: ["pii"] })]),
    );
    expect(outcome.code).toBeNull();
    expect(await grant(outcome.grant_id)).toEqual([
      { masks: { email: { mask: "sha256" } } },
    ]);
    expect(await decisions()).toEqual([
      {
        principal_id: "sync_customers",
        decision: "allow",
        after: { unmasked: [], masked: ["pii"] },
      },
    ]);
  });

  it("sends a tag in the clear when it is under unmask and Cerbos allows it", async () => {
    await fixture.reset();
    const outcome = await fixture.decide(
      fixture.service([
        tagged(
          { email: ["pii"] },
          { principal: "sync_unmasker", unmask: ["pii"] },
        ),
      ]),
    );
    expect(outcome.code).toBeNull();
    expect(await grant(outcome.grant_id)).toEqual([{ masks: {} }]);
    expect(await decisions()).toEqual([
      {
        principal_id: "sync_unmasker",
        decision: "allow",
        after: { unmasked: ["pii"], masked: [] },
      },
    ]);
  });

  it("refuses the whole sync when Cerbos refuses a tag under unmask", async () => {
    await fixture.reset();
    const outcome = await fixture.decide(
      fixture.service([tagged({ email: ["pii"] }, { unmask: ["pii"] })]),
    );
    expect(outcome).toMatchObject({
      grant_id: null,
      code: "sync.unmask_refused",
    });
    expect(
      (await admin.query("select count(*)::int as n from sync_grant")).rows,
    ).toEqual([{ n: 0 }]);
    const refusal = {
      code: "sync.unmask_refused",
      field: "syncs.customers.unmask",
      value: "pii",
    };
    expect(await decisions()).toEqual([
      {
        principal_id: "sync_customers",
        decision: "deny",
        after: { unmasked: [], masked: ["pii"], refusal },
      },
    ]);
    // Jobs reads the refusal back by its request, to report the code and tag.
    expect(await refusals()).toEqual([refusal]);
  });

  it("refuses a deny or unfit field the sync does not unmask, before any grant", async () => {
    for (const [sync, tag] of [
      [tagged({ email: ["secret"] }), "secret"],
      [tagged({ email: ["hint"] }, {}, { email: ["hint"] }), "hint"],
      // A tag the catalog holds no policy for reads as deny.
      [tagged({ email: ["unknown"] }), "unknown"],
    ] as const) {
      await fixture.reset();
      expect(await fixture.decide(fixture.service([sync]))).toMatchObject({
        grant_id: null,
        code: "sync.field_denied",
      });
      expect(await refusals()).toEqual([
        {
          code: "sync.field_denied",
          field: "syncs.customers.columns.email",
          value: tag,
        },
      ]);
    }
    expect(
      (await admin.query("select count(*)::int as n from sync_grant")).rows,
    ).toEqual([{ n: 0 }]);
  });

  it("refuses a column the source run's lineage step flags, whatever the sync unmasks, before the catalog has a node for it", async () => {
    // A project that skipped mb check: email derives from a pii column and
    // declares no tag, so the lineage step flags it before publish. The
    // catalog sync of that run has not run yet, so no catalog node names
    // email (the publish-to-catalog window): the run's flags decide.
    const id = "dbt_column:dim_customers.email";
    const flag = (run: string) =>
      admin.query(
        "insert into policy_tag_lineage_flag (run_id, node_id, tags, detail) values ($1, $2, $3::jsonb, $4::jsonb)",
        [
          run,
          id,
          JSON.stringify(["pii"]),
          JSON.stringify({
            pii: {
              code: "policy_tags.lineage_untagged",
              origin: "shop.customers.email",
              suggestion: "mb tags apply pii shop.customers.email --downstream",
            },
          }),
        ],
      );
    expect(
      (
        await admin.query(
          "select count(*)::int as n from catalog_node where id = $1",
          [id],
        )
      ).rows,
    ).toEqual([{ n: 0 }]);
    for (const sync of [
      tagged({}),
      // Unmasking the tag cannot send it either.
      tagged({ email: ["pii"] }, { unmask: ["pii"] }),
    ]) {
      const { source_run_id } = await fixture.reset();
      await flag(source_run_id);
      expect(await fixture.decide(fixture.service([sync]))).toMatchObject({
        grant_id: null,
        code: "policy_tags.lineage_untagged",
      });
      expect(await refusals()).toEqual([
        {
          code: "policy_tags.lineage_untagged",
          field: "syncs.customers.columns.email",
          value: "pii",
        },
      ]);
    }
    expect(
      (await admin.query("select count(*)::int as n from sync_grant")).rows,
    ).toEqual([{ n: 0 }]);
    // A run whose lineage step flags nothing, as after the tag is declared:
    // the sync is granted, masked.
    await fixture.reset();
    const outcome = await fixture.decide(
      fixture.service([tagged({ email: ["pii"] })]),
    );
    expect(outcome.code).toBeNull();
    expect(await grant(outcome.grant_id)).toEqual([
      { masks: { email: { mask: "sha256" } } },
    ]);
  });

  it("masks a column its source run declares a tag on, before the catalog has a node for it (wave 4c)", async () => {
    // A new column with a declared pii tag: the lineage step recorded it for
    // the run before publish, and neither the catalog nor this sync's git
    // entry carries the tag yet. The run's tag masks it.
    const id = "dbt_column:dim_customers.email";
    expect(
      (
        await admin.query(
          "select count(*)::int as n from catalog_node where id = $1",
          [id],
        )
      ).rows,
    ).toEqual([{ n: 0 }]);
    const { source_run_id } = await fixture.reset();
    await admin.query(
      `update policy_tag_lineage_column set tags = '["pii"]'::jsonb where run_id = $1 and node_id = $2`,
      [source_run_id, id],
    );
    const outcome = await fixture.decide(fixture.service([tagged({})]));
    expect(outcome.code).toBeNull();
    expect(await grant(outcome.grant_id)).toEqual([
      { masks: { email: { mask: "sha256" } } },
    ]);
    expect(await decisions()).toEqual([
      {
        principal_id: "sync_customers",
        decision: "allow",
        after: { unmasked: [], masked: ["pii"] },
      },
    ]);
  });

  it("refuses a column its source run did not record, before any grant (wave 4c)", async () => {
    for (const sync of [
      tagged({}),
      tagged({ email: ["pii"] }, { unmask: ["pii"] }),
    ]) {
      const { source_run_id } = await fixture.reset();
      await admin.query(
        "delete from policy_tag_lineage_column where run_id = $1 and node_id = $2",
        [source_run_id, "dbt_column:dim_customers.email"],
      );
      expect(await fixture.decide(fixture.service([sync]))).toMatchObject({
        grant_id: null,
        code: "sync.snapshot_unavailable",
      });
      // General L2: the recorded refusal names the column and the source run.
      expect(
        (
          await admin.query<{ refusal: unknown }>(
            "select refusal from sync_authorization_request where source_run_id = $1 and refusal is not null",
            [source_run_id],
          )
        ).rows,
      ).toEqual([
        {
          refusal: {
            code: "sync.snapshot_unavailable",
            field: "syncs.customers.columns.email",
            value: source_run_id,
          },
        },
      ]);
    }
    expect(
      (await admin.query("select count(*)::int as n from sync_grant")).rows,
    ).toEqual([{ n: 0 }]);
  });

  it("refuses a source run with no lineage record in a project that declares a tag", async () => {
    const tag = "policy_tag:pii";
    await admin.query(
      `insert into catalog_node (id, kind, layer, name, attrs)
       values ($1, 'policy_tag', 'semantic', 'pii', $2::jsonb)
       on conflict (id) do nothing`,
      [
        tag,
        JSON.stringify({
          name: "pii",
          mask: "sha256",
          aggregates: "count_only",
          description: "Personal data.",
          applies_when: "A column names a person.",
          examples: [],
        }),
      ],
    );
    try {
      for (const sync of [
        tagged({}),
        tagged({ email: ["pii"] }, { unmask: ["pii"] }),
      ]) {
        const { source_run_id } = await fixture.reset();
        // A run published without the policy_tag_lineage step before it.
        await admin.query("delete from policy_tag_lineage where run_id = $1", [
          source_run_id,
        ]);
        expect(await fixture.decide(fixture.service([sync]))).toMatchObject({
          grant_id: null,
          code: "sync.snapshot_unavailable",
        });
        // Round 6 general L3: the recorded refusal names the source run.
        expect(
          (
            await admin.query<{ refusal: unknown }>(
              "select refusal from sync_authorization_request where source_run_id = $1 and refusal is not null",
              [source_run_id],
            )
          ).rows,
        ).toEqual([
          {
            refusal: {
              code: "sync.snapshot_unavailable",
              field: "source_run_id",
              value: source_run_id,
            },
          },
        ]);
      }
      expect(
        (await admin.query("select count(*)::int as n from sync_grant")).rows,
      ).toEqual([{ n: 0 }]);
    } finally {
      await admin.query("delete from catalog_node where id = $1", [tag]);
    }
  });

  it("records the strictest mask and the round step per column", async () => {
    await fixture.reset();
    // Keyed on email here, so customer_id may carry a mask.
    const outcome = await fixture.decide(
      fixture.service([
        tagged({ customer_id: ["salary"] }, { primary_key: ["email"] }),
      ]),
    );
    expect(outcome.code).toBeNull();
    expect(await grant(outcome.grant_id)).toEqual([
      { masks: { customer_id: { mask: "round", round_step: 1000 } } },
    ]);
    await fixture.reset();
    const strictest = await fixture.decide(
      fixture.service([tagged({ email: ["hint", "pii"] })]),
    );
    expect(await grant(strictest.grant_id)).toEqual([
      { masks: { email: { mask: "sha256" } } },
    ]);
  });

  it("refuses a primary key the sync would send masked, before any grant", async () => {
    await fixture.reset();
    const outcome = await fixture.decide(
      fixture.service([tagged({ customer_id: ["pii"] })]),
    );
    expect(outcome).toMatchObject({ grant_id: null, code: "sync.key_masked" });
    expect(await refusals()).toEqual([
      {
        code: "sync.key_masked",
        field: "syncs.customers.primary_key.customer_id",
        value: "pii",
      },
    ]);
  });

  it("records only a valid refusal, and never on a grant", async () => {
    await fixture.reset();
    await fixture.database.request();
    const [pending] = (
      await admin.query(
        "select id from sync_authorization_request where completed_at is null",
      )
    ).rows as { id: string }[];
    for (const [allowed, refusal] of [
      [true, { code: "sync.key_masked", field: "f", value: "pii" }],
      [false, { code: "sync.unavailable", field: "f", value: "pii" }],
      [false, { code: "sync.key_masked", field: "f", value: "pii", extra: 1 }],
      [false, { code: "sync.key_masked", field: "f", value: "x".repeat(257) }],
    ] as const)
      await expect(
        fixture.database.api.query(
          "select sync_decide($1,$2,$3,$4,$5,$6,$7,'sync_customers',array['customer_id','email'],'https://recipient.example.com',$8,90,'{}','{}',null,$9)",
          [
            pending?.id,
            allowed,
            binding.repository,
            binding.branch,
            binding.git_sha,
            binding.definition_digest,
            binding.ownership_digest,
            MANIFEST,
            JSON.stringify(refusal),
          ],
        ),
      ).rejects.toMatchObject({ code: "22023" });
  });

  it("lets only the API write masks the sender can apply", async () => {
    await fixture.reset();
    await fixture.database.request();
    const [pending] = (
      await admin.query(
        "select id from sync_authorization_request where completed_at is null",
      )
    ).rows as { id: string }[];
    for (const masks of [
      { email: { mask: "deny" } },
      { other: { mask: "null" } },
      { email: { mask: "round" } },
      { email: { mask: "null", round_step: 5 } },
      { email: { mask: "sha256", extra: true } },
      ["email"],
    ])
      await expect(
        fixture.database.api.query(
          "select sync_decide($1,true,$2,$3,$4,$5,$6,'sync_customers',array['customer_id','email'],'https://recipient.example.com',$7,90,'{}',$8,null,null)",
          [
            pending?.id,
            binding.repository,
            binding.branch,
            binding.git_sha,
            binding.definition_digest,
            binding.ownership_digest,
            MANIFEST,
            JSON.stringify(masks),
          ],
        ),
      ).rejects.toMatchObject({ constraint: "sync_grant_masks_check" });
    // The jobs lane cannot rewrite a grant's masks.
    await expect(
      fixture.database.jobs.query("update sync_grant set masks='{}'"),
    ).rejects.toMatchObject({ code: "42501" });
  });
});

describe("syncTagPlan", () => {
  it("refuses a primary key carrying a tag the sync does not unmask", () => {
    expect(syncTagPlan(tagged({ customer_id: ["pii"] }))).toEqual({
      code: "sync.key_masked",
      field: "syncs.customers.primary_key.customer_id",
      value: "pii",
    });
    // A tag on another column leaves the key clear.
    expect("code" in syncTagPlan(tagged({ email: ["pii"] }))).toBe(false);
    const plan = syncTagPlan(
      tagged({ customer_id: ["pii"] }, { unmask: ["pii"] }),
    );
    if ("code" in plan) throw new Error(plan.code);
    expect(plan.asked).toEqual(["pii"]);
    expect(plan.masks(new Set(["pii"]))).toEqual({});
  });

  it("asks Cerbos only about tags under unmask", () => {
    const plan = syncTagPlan(
      tagged({ email: ["pii", "hint"] }, { unmask: ["pii"] }),
    );
    if ("code" in plan) throw new Error(plan.code);
    expect(plan.asked).toEqual(["pii"]);
    expect(plan.masked).toEqual(["hint"]);
    expect(plan.masks(new Set(["pii"]))).toEqual({
      email: { mask: "last4" },
    });
  });

  it("adds the tags the source run recorded, which can only mask or refuse more (wave 4c)", () => {
    const run = (tags: string[], unfit: string[] = []) =>
      new Map([["email", { tags, unfit }]]);
    const masked = syncTagPlan(tagged({}), run(["pii"]));
    if ("code" in masked) throw new Error(masked.code);
    expect(masked.masked).toEqual(["pii"]);
    expect(masked.masks(new Set())).toEqual({ email: { mask: "sha256" } });
    // A tag git does not publish a mask for has none: refused.
    expect(syncTagPlan(tagged({}), run(["fresh"]))).toEqual({
      code: "sync.field_denied",
      field: "syncs.customers.columns.email",
      value: "fresh",
    });
    // A tag whose mask the column cannot take: refused.
    expect(syncTagPlan(tagged({}), run(["pii"], ["pii"]))).toMatchObject({
      code: "sync.field_denied",
    });
    // A tag the run records on the key: refused unless unmasked.
    expect(
      syncTagPlan(
        tagged({}),
        new Map([["customer_id", { tags: ["pii"], unfit: [] }]]),
      ),
    ).toMatchObject({ code: "sync.key_masked" });
    // Git's tags stay when the run records none.
    const kept = syncTagPlan(tagged({ email: ["hint"] }), run([]));
    if ("code" in kept) throw new Error(kept.code);
    expect(kept.masks(new Set())).toEqual({ email: { mask: "last4" } });
  });
});
